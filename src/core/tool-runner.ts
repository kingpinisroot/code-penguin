// PENGUIN: tool preparation, permission checks, sandbox validation, hooks, host tools and subagent execution.
import type { LlmProvider, ProviderStatus, ProviderToolCall } from "../llm/provider.js";
import { executeTool, TOOL_REGISTRY } from "../tools/index.js";
import { toolEndDisplay, toolErrorDisplay, toolStartDisplay } from "./tool-display.js";
import { redactSecretsInString } from "../sessions/index.js";
import { SECRETS_PROPERTY } from "../runtime/orchestrator-tools.js";
import type { InlineImage } from "../llm/images.js";
import { BROWSER_PLAN_TOOLS, BROWSER_READ_TOOLS, BROWSER_TOOL_SPECS, browserErrorData } from "../browser/agent.js";
import type { ToolContext, ToolSpec } from "../tools/types.js";
import { PermissionEngine } from "../permissions/engine.js";
import type { PermissionDecision } from "../permissions/index.js";
import { SandboxManager } from "../sandbox/manager.js";
import { HookManager } from "../hooks/manager.js";
import { MemoryFileManager } from "../memory/filesystem.js";
import { PlanMode, type PlanPermissionMode } from "../plan/index.js";
import type { Ui, UiEvent } from "../ui/index.js";
import { subagentPolicy } from "../subagents/index.js";
import { activityPulse, isStoppedError, SUBAGENT_STOPPED, SUBAGENT_STOPPED_NOTE } from "../subagents/control.js";
import { captureAfter, captureBefore, CHANGE_TOOLS, type ChangeArtifact, type ChangeBudget } from "./changes.js";
import type { InstructionRule } from "../context/rules.js";
import type { AgentLoopOptions } from "./loop.js";

/** Built-in tools that change nothing and run no command of the caller's choice. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["readFile", "glob", "grep", "listFiles", "memorySearch", "memoryRead",
  "conversationSearch", "sourceList", "sourceRead", "loadSkill", "loadRule"]);
export const EDIT_TOOLS = new Set(["writeFile", "editFile", "applyPatch", "memoryWrite", "git_commit", "git_push", "git_pull_request"]);
/**
 * Host tools that ask the user themselves, through HostToolContext.confirm, with what they will really do (files, branch,
 * commits). The loop only applies deny rules and plan or read-only mode to them, so the user is not asked twice.
 */
const SELF_CONFIRMING_TOOLS = new Set(["git_commit", "git_push", "git_pull_request"]);

export type PermissionMode = PlanPermissionMode | "bypass";

export interface ToolApprovalRequest {
  tool: string;
  args: Record<string, unknown>;
  reason: string;
  turn: number;
  /** The tool call waiting for this decision (matches tool_start.id), when there is one. */
  callId?: string;
  /** Internal caller identity for run-scoped approval caching (stripped before UI delivery). */
  scope?: string;
  /** Set by the desktop when the user may allow this request for the rest of the run. */
  canRemember?: boolean;
  /** The tool asks every time (ToolSpec.approval "always"): never auto-allowed, never remembered. */
  always?: boolean;
}

export type ToolApprover = (request: ToolApprovalRequest) => Promise<boolean>;

/** Desktop-supplied tools; see AgentLoopOptions.hostTools. */
export interface HostToolProvider {
  specs: readonly ToolSpec[];
  /** Adjacent calls of `tool` in one response may run together, up to `limit`. Other tools always run one by one. */
  parallel?: { tool: string; limit: number };
  execute(name: string, args: Record<string, unknown>, context: HostToolContext): Promise<unknown>;
  /**
   * Secrets the user entered for this chat (request_secret). With it, bash takes a `secrets`
   * argument, and every tool result and error is scrubbed of the values before hooks, the UI,
   * the transcript or the model see it.
   */
  secrets?: {
    environment(names: readonly string[]): Record<string, string>;
    scrub(value: unknown): unknown;
  };
}

/**
 * The run a host tool was called from. `parent` is this run's own permission
 * engine, sandbox, hooks, approver, provider and MCP connections, so a host
 * tool that starts a helper (delegate_task) reuses them and cannot widen
 * them. `emit` reports helper lifecycle events on the run's event stream.
 */
export interface HostToolContext {
  signal?: AbortSignal;
  callId: string;
  parent?: HostToolParent;
  /**
   * Ask the user before a consequential step, with arguments the tool computed. Without `always`, an allow rule or
   * Full Access answers instead, like any tool approval; with it, the user is asked every time. Resolves false when
   * nobody can be asked.
   */
  confirm?(request: { reason: string; args: Record<string, unknown>; always?: boolean }): Promise<boolean>;
}

export type HostToolParent = Pick<AgentLoopOptions, "provider" | "model" | "sources" | "memoryDirectory" | "agentSettings" |
  "projectContext" | "penguinHome" | "temperature" | "maxTokens" | "reasoning" | "approveTool" | "mcpManager" | "env" | "allowedTools" |
  "onSubagentTranscript" | "signal"> & {
  workspace: string;
  permissionMode: PermissionMode;
  permissionEngine: PermissionEngine;
  sandboxManager: SandboxManager;
  hookManager: HookManager;
  memoryManager: MemoryFileManager;
  emit(event: UiEvent): Promise<void>;
};

export interface PreparedTool {
  spec: ToolSpec;
  source: "builtin" | "mcp" | "subagent" | "browser" | "host";
  server?: string;
}

export interface ToolRunContext {
  opts: AgentLoopOptions;
  workspace: string;
  permissionMode: PermissionMode;
  permissions: PermissionEngine;
  plan: PlanMode;
  sandbox: SandboxManager;
  hooks: HookManager;
  env: NodeJS.ProcessEnv;
  tools: PreparedTool[];
  turns: number;
  provider?: LlmProvider;
  memory: MemoryFileManager;
  /** Per-run patch budget; set only when change artifacts are captured. */
  changes?: ChangeBudget;
  /** Loaded rules served by loadRule. */
  rules?: InstructionRule[];
  /** Other calls run beside this one. */
  overlapping?: boolean;
}

export async function prepareTools(opts: AgentLoopOptions, sandbox: SandboxManager): Promise<PreparedTool[]> {
  const byName = new Map<string, PreparedTool>();
  for (const spec of TOOL_REGISTRY.values()) {
    if ((spec.name === "sourceList" || spec.name === "sourceRead") && !opts.sources?.length) continue;
    if (spec.name === "conversationSearch" && !opts.conversations) continue;
    if (spec.name === "loadSkill" && !opts.skills?.some((skill) => skill.sourcePath && skill.allowImplicit)) continue;
    byName.set(spec.name, { spec, source: "builtin" });
  }
  if (opts.mcpManager && sandbox.permitsExternalMcp()) {
    for (const tool of await opts.mcpManager.tools()) {
      const server = (tool as { server?: unknown }).server;
      byName.set(tool.name, { spec: tool, source: "mcp", ...(typeof server === "string" ? { server } : {}) });
    }
  }
  if (opts.subagentManager && opts.subagents && opts.subagents.length > 0) {
    const names = opts.subagents.map((agent) => agent.name);
    byName.set("task", {
      source: "subagent",
      spec: {
        name: "task",
        description:
          "Delegate one focused, self-contained task to an isolated helper agent and return its result. " +
          `Available agents: ${opts.subagents
            .map((agent) => `${agent.name} (${agent.description})`)
            .join("; ")}. ` +
          "The helper cannot delegate further and does not share your conversation, so include all needed context.",
        inputSchema: {
          type: "object",
          properties: {
            agent: { type: "string", enum: names, description: "Helper agent name" },
            prompt: {
              type: "string",
              description: "Complete instructions and context for the helper",
            },
          },
          required: ["agent", "prompt"],
          additionalProperties: false,
        },
      },
    });
  }
  // Added last, so a same-named MCP tool can never stand in for them.
  if (opts.browser) for (const spec of BROWSER_TOOL_SPECS) byName.set(spec.name, { spec, source: "browser" });
  if (opts.hostTools) for (const spec of opts.hostTools.specs) byName.set(spec.name, { spec, source: "host" });
  // The desktop's secrets reach bash by name only (ToolContext.secretEnvironment).
  const bashTool = byName.get("bash");
  if (opts.hostTools?.secrets && bashTool?.source === "builtin") {
    const schema = bashTool.spec.inputSchema as { properties?: Record<string, unknown> };
    byName.set("bash", { ...bashTool, spec: { ...bashTool.spec,
      inputSchema: { ...schema, properties: { ...schema.properties, secrets: SECRETS_PROPERTY } } } });
  }
  const allowed = opts.allowedTools ? new Set(opts.allowedTools) : undefined;
  return [...byName.values()].filter(({ spec }) => !allowed || allowed.has(spec.name));
}

export async function runStandaloneTool(call: ProviderToolCall, opts: AgentLoopOptions) {
  const { workspace } = opts;
  const sandbox = opts.sandboxManager ?? new SandboxManager("workspace-write", [], workspace);
  const env = { ...process.env, ...(opts.env ?? {}) };
  const hooks = opts.hookManager ?? new HookManager({ workspace, sandbox, env: sandbox.sanitizeEnv(env) });
  const tools = await prepareTools(opts, sandbox);
  await runStartHook(hooks, { workspace, prompt: opts.prompt }, opts.signal);
  try {
    return await runOneTool(call, {
      opts,
      workspace,
      permissionMode: opts.permissionMode ?? "default",
      permissions: opts.permissionEngine ?? new PermissionEngine(),
      plan: new PlanMode(),
      sandbox,
      hooks,
      env,
      tools,
      turns: 1,
      provider: opts.provider,
      memory: opts.memoryManager ?? new MemoryFileManager(opts.memoryDirectory),
    });
  } finally {
    await hooks.run("stop", { turns: 1, workspace }, opts.signal).catch(() => undefined);
  }
}

export async function runOneTool(
  call: ProviderToolCall,
  ctx: ToolRunContext,
): Promise<{ content: string; error?: string; changes?: ChangeArtifact; args?: Record<string, unknown>; images?: InlineImage[] }> {
  const { signal } = ctx.opts;
  if (signal?.aborted) return toolError(call, "Run stopped");
  const started = Date.now();
  if (ctx.hooks.has("tool_start") || ctx.hooks.has("pre_tool")) ctx.opts.onToolPrepare?.(call);
  // Run tool_start hook
  await ctx.hooks.run("tool_start", { toolName: call.name, args: call.args, callId: call.id, turn: ctx.turns, workspace: ctx.workspace }, signal).catch(() => undefined);
  if (signal?.aborted) return toolError(call, "Run stopped");
  try {
    const tool = ctx.tools.find((item) => item.spec.name === call.name);
    if (!tool) {
      await emit(ctx.opts.ui, { type: "tool_start", data: { id: call.id, name: call.name, args: call.args,
        display: toolStartDisplay(call.name, call.args) } });
      return toolError(call, `Unknown or disallowed tool: ${call.name}`);
    }

    const pre = await ctx.hooks.run("pre_tool", {
      toolName: call.name,
      args: call.args,
      turn: ctx.turns,
    }, signal);
    // The pre_tool hook may redirect a path (for example writeFile a.txt -> b.txt). Report the
    // effective arguments before the tool runs, so the turn checkpoint also snapshots the real target.
    const effective = extractTransformedArgs(pre.transformedData) ?? call.args;
    await emit(ctx.opts.ui, { type: "tool_start", data: { id: call.id, name: call.name, args: effective,
      display: toolStartDisplay(call.name, effective) } });
    if (signal?.aborted) return toolError(call, "Run stopped");
    if (!pre.allowed) return toolError(call, `Blocked by hook: ${pre.error ?? "denied"}`);

    // Validate the target before asking for approval: a path the sandbox
    // rejects must not prompt the user first.
    if (tool.source === "builtin" && !["sourceList", "sourceRead"].includes(call.name)) {
      await ctx.sandbox.validateWorkspace();
    }
    if (signal?.aborted) return toolError(call, "Run stopped");
    // Host tools take no workspace paths; their records live in application storage.
    const sandboxError = tool.source === "host" ? undefined
      : validateSandbox(call.name, effective, ctx.workspace, ctx.sandbox, ctx.opts.memoryDirectory);
    if (sandboxError) return toolError(call, sandboxError);
    if (signal?.aborted) return toolError(call, "Run stopped");

    const permission = await checkPermission(call.name, effective, ctx, tool.source, call.id, tool.spec.approval === "always");
    if (signal?.aborted) return toolError(call, "Run stopped");
    if (permission !== "allow") return toolError(call, permission);

    const context: ToolContext = {
      workspace: ctx.workspace,
      sandbox: ctx.sandbox,
      signal: ctx.opts.signal,
      readOnly: ctx.sandbox.getMode() === "read-only" || ctx.permissionMode === "plan",
      env: ctx.sandbox.sanitizeEnv(ctx.env),
      isPathDenied: (absolutePath: string) => ctx.sandbox.isToolPathDenied(absolutePath),
      sources: ctx.opts.sources,
      skills: ctx.opts.skills,
      conversations: ctx.opts.conversations,
      rules: ctx.rules,
      memoryDirectory: ctx.opts.memoryDirectory,
      ...(ctx.opts.hostTools?.secrets ? { secretEnvironment: ctx.opts.hostTools.secrets.environment } : {}),
    };

    let result: unknown;
    let changes: ChangeArtifact | undefined;
    let images: InlineImage[] | undefined;
    if (tool.source === "subagent") {
      result = await runSubagentTask(effective, ctx, call.id);
    } else if (tool.source === "browser" && ctx.opts.browser) {
      const approve = ctx.opts.approveTool;
      // Consequential actions always ask, whatever the permission mode.
      const browserResult = await ctx.opts.browser.execute(call.name, effective, {
        signal,
        confirm: async ({ reason, args }) => Boolean(approve && !signal?.aborted &&
          await approve({ tool: call.name, args, reason, turn: ctx.turns, callId: call.id })),
      });
      // Image bytes never reach hooks, UI events or the transcript.
      const { image, ...rest } = browserResult;
      if (image && image.mimeType === "image/jpeg" && typeof image.data === "string" && image.data) {
        images = [{ mimeType: image.mimeType, data: image.data }];
      }
      result = rest;
    } else if (tool.source === "host" && ctx.opts.hostTools) {
      result = await ctx.opts.hostTools.execute(call.name, effective, { signal, callId: call.id, parent: hostToolParent(ctx),
        confirm: (request) => confirmHostStep(call.name, call.id, request, ctx) });
    } else if (tool.source === "mcp" && ctx.opts.mcpManager) {
      result = await ctx.opts.mcpManager.callTool(call.name, effective);
    } else {
      // Capture failures never affect the tool call itself.
      const isDenied = context.isPathDenied!;
      const captured = ctx.changes && CHANGE_TOOLS.has(call.name)
        ? await captureBefore(call.name, effective, ctx.workspace, isDenied).catch(() => undefined) : undefined;
      result = await executeTool(call.name, effective, context);
      if (captured && ctx.changes) {
        changes = await captureAfter(call.name, call.id, captured, isDenied, ctx.changes).catch(() => undefined);
      }
    }
    // The user's secrets never reach hooks, the UI, the transcript or the model.
    if (ctx.opts.hostTools?.secrets) result = ctx.opts.hostTools.secrets.scrub(result);
    if (signal?.aborted) return toolError(call, "Run stopped");
    const post = await ctx.hooks.run("post_tool", {
      toolName: call.name,
      args: effective,
      result,
      turn: ctx.turns,
    }, signal);
    if (signal?.aborted) return toolError(call, "Run stopped");
    if (!post.allowed) throw new Error(`Result blocked by hook: ${post.error ?? "denied"}`);
    const postData = post.transformedData;
    if (!postData || typeof postData !== "object" || !Object.hasOwn(postData, "result")) {
      throw new Error("Invalid post_tool hook response: expected data.result");
    }
    result = (postData as { result: unknown }).result;
    // A hook that rewrote the result never saw a secret; scrub again in case it added one.
    if (ctx.opts.hostTools?.secrets) result = ctx.opts.hostTools.secrets.scrub(result);
    // Run tool_end hook
    await ctx.hooks.run("tool_end", { toolName: call.name, args: effective, result, callId: call.id, turn: ctx.turns, workspace: ctx.workspace }, signal).catch(() => undefined);
    if (signal?.aborted) return toolError(call, "Run stopped");
    // A host tool may return nothing, which has no JSON. Readers of a saved result look up fields in it.
    const encoded = typeof result === "string" ? result : JSON.stringify(result) ?? "{}";
    const durationMs = Date.now() - started;
    await emit(ctx.opts.ui, {
      type: "tool_end",
      data: { id: call.id, tool: call.name, result, durationMs, display: toolEndDisplay(call.name, effective, result, durationMs) },
    });
    return { content: encoded, args: effective, ...(changes ? { changes } : {}), ...(images ? { images } : {}) };
  } catch (error) {
    if (signal?.aborted) return toolError(call, "Run stopped");
    const raw = error instanceof Error ? error.message : String(error);
    const scrubbed = ctx.opts.hostTools?.secrets?.scrub(raw);
    const message = typeof scrubbed === "string" ? scrubbed : raw;
    // Browser failures carry a typed outcome (connection_refused, timeout, …) and the page state.
    const details = browserErrorData(error);
    await emit(ctx.opts.ui, { type: "tool_error", data: { id: call.id, tool: call.name, error: message, ...(details ? { details } : {}),
      display: toolErrorDisplay(call.name, call.args, message, details, Date.now() - started) } });
    return toolError(call, message, details);
  }
}

/** This run's own context for a host tool (see HostToolContext). */
function hostToolParent(ctx: ToolRunContext): HostToolParent {
  const { opts } = ctx;
  return {
    workspace: ctx.workspace, provider: ctx.provider, model: opts.model, sources: opts.sources,
    memoryDirectory: opts.memoryDirectory, agentSettings: opts.agentSettings, projectContext: opts.projectContext,
    penguinHome: opts.penguinHome, temperature: opts.temperature, maxTokens: opts.maxTokens, reasoning: opts.reasoning,
    permissionMode: ctx.permissionMode, permissionEngine: ctx.permissions, sandboxManager: ctx.sandbox, hookManager: ctx.hooks,
    memoryManager: ctx.memory, approveTool: opts.approveTool, mcpManager: opts.mcpManager, env: opts.env,
    allowedTools: opts.allowedTools, onSubagentTranscript: opts.onSubagentTranscript, signal: opts.signal,
    emit: (event) => emit(opts.ui, event),
  };
}

async function runSubagentTask(
  args: Record<string, unknown>,
  ctx: ToolRunContext,
  id: string,
): Promise<Record<string, unknown>> {
  const manager = ctx.opts.subagentManager;
  const defs = ctx.opts.subagents ?? [];
  if (!manager) throw new Error("Subagent delegation is not configured");
  if (typeof args.agent !== "string" || !args.agent) {
    throw new Error("task requires string argument: agent");
  }
  if (typeof args.prompt !== "string" || !args.prompt.trim()) {
    throw new Error("task requires non-empty string argument: prompt");
  }
  const def = defs.find((item) => item.name === args.agent);
  if (!def) {
    throw new Error(
      `Unknown subagent "${args.agent}". Available: ${defs.map((item) => item.name).join(", ")}`,
    );
  }
  // Run agent_start hook
  await ctx.hooks.run("agent_start", { agent: def.name, prompt: args.prompt, workspace: ctx.workspace }, ctx.opts.signal).catch(() => undefined);
  ctx.opts.signal?.throwIfAborted();
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  // The helper's own signal: the user can stop it while this run continues.
  const handle = ctx.opts.subagentControls?.register(id);
  const signal = handle && ctx.opts.signal ? AbortSignal.any([ctx.opts.signal, handle.signal]) : handle?.signal ?? ctx.opts.signal;
  const stoppedAlone = () => handle?.signal.aborted === true && !ctx.opts.signal?.aborted;
  // Nothing waits for these events, so nothing could handle their failure either.
  const report = (event: UiEvent) => { emit(ctx.opts.ui, event).catch(() => undefined); };
  const pulse = activityPulse((activity) => report({ type: "agent_status", data: { id, activity } }));
  // Exactly one agent_finished follows agent_started, including when the run stops, the helper throws or a renderer fails.
  // A renderer that fails here costs neither the helper's result nor the reason why it ended.
  let finished = false;
  const finish = async (data: Record<string, unknown>) => {
    if (!ctx.opts.trackAgents || finished) return;
    finished = true;
    const finishedAt = Date.now();
    await emit(ctx.opts.ui, { type: "agent_finished", data: { id, name: def.name, startedAt,
      finishedAt: new Date(finishedAt).toISOString(), durationMs: finishedAt - started, ...data } }).catch(() => undefined);
  };
  try {
    if (ctx.opts.trackAgents) {
      const prompt = redactSecretsInString(args.prompt);
      const task = prompt.slice(0, SUBAGENT_EVENT_LIMITS.task);
      await emit(ctx.opts.ui, { type: "agent_started", data: { id, name: def.name, prompt: task, task,
        ...(task.length < prompt.length ? { taskTruncated: true } : {}), status: "running", startedAt,
        ...(handle ? { canStop: true } : {}) } });
    }
    const result = await manager.spawn(def, args.prompt, {
      workspace: ctx.workspace,
      provider: ctx.provider,
      sources: ctx.opts.sources,
      memoryDirectory: ctx.opts.memoryDirectory,
      agentSettings: ctx.opts.agentSettings,
      projectContext: ctx.opts.projectContext,
      penguinHome: ctx.opts.penguinHome,
      rules: ctx.opts.rules,
      loadUserInstructionFiles: ctx.opts.loadUserInstructionFiles,
      model: ctx.opts.model,
      maxTurns: Math.min(ctx.opts.maxTurns ?? 20, 20),
      temperature: ctx.opts.temperature,
      maxTokens: ctx.opts.maxTokens,
      reasoning: ctx.opts.reasoning,
      ...subagentPolicy(def, ctx.permissionMode, ctx.opts.allowedTools),
      permissionEngine: ctx.permissions,
      sandboxManager: ctx.sandbox,
      hookManager: ctx.hooks,
      memoryManager: ctx.memory,
      approveTool: ctx.opts.approveTool ? (request) => ctx.opts.approveTool!({ ...request, scope: `subagent:${id}` }) : undefined,
      ui: { onEvent: (event) => emit(ctx.opts.ui, ctx.opts.trackAgents ? { type: "agent_event", data: { id, event: helperEvent(event) } }
        : { ...event, agent: event.agent ?? { id, name: def.name } }) },
      onDelta: ctx.opts.trackAgents ? (text) => {
        report({ type: "agent_delta", data: { id, text } });
      } : undefined,
      ...(ctx.opts.trackAgents ? { onReasoningDelta: () => pulse("thinking"), onStatus: (status) => pulse(providerActivity(status)) } : {}),
      // Servers are asked for their tools again on every turn. A helper beside others keeps to the built-in tools it was admitted with.
      mcpManager: ctx.overlapping ? undefined : ctx.opts.mcpManager,
      env: ctx.opts.env,
      signal,
      // A helper marked canDelegate may hand work to these helpers, one level down.
      subagents: ctx.opts.subagents,
      subagentDepth: ctx.opts.subagentDepth ?? 0,
    });
    const alone = !result.success && stoppedAlone();
    const error = alone ? SUBAGENT_STOPPED : result.error;
    const detail = {
      agent: result.name,
      success: result.success,
      output: result.output.slice(0, 50_000),
      toolsUsed: result.toolsUsed,
      turns: result.turns,
      durationMs: Date.now() - started,
      ...(error ? { error } : {}),
      ...(alone ? { note: SUBAGENT_STOPPED_NOTE } : {}),
    };
    const status = result.success ? "completed" : isStoppedError(error) ? "stopped" : "failed";
    const summary = redactSecretsInString(result.output.trim() || (alone ? error! : result.summary));
    const finishedAt = Date.now();
    const task = redactSecretsInString(args.prompt);
    const hasTranscript = Boolean(result.transcript && ctx.opts.onSubagentTranscript && await ctx.opts.onSubagentTranscript({
      id, name: def.name, status,
      task: task.slice(0, SUBAGENT_EVENT_LIMITS.task), taskTruncated: task.length > SUBAGENT_EVENT_LIMITS.task,
      summary: summary.slice(0, SUBAGENT_EVENT_LIMITS.summary) || null, summaryTruncated: summary.length > SUBAGENT_EVENT_LIMITS.summary,
      error: error ? redactSecretsInString(error).slice(0, 1000) : null,
      turns: result.turns, toolsUsed: result.toolsUsed.slice(0, 20), durationMs: finishedAt - started,
      startedAt, finishedAt: new Date(finishedAt).toISOString(),
      truncated: result.transcript.truncated, entries: result.transcript.entries,
    }).catch(() => false));
    await finish({ ...detail, status, hasTranscript,
      summary: summary.slice(0, SUBAGENT_EVENT_LIMITS.summary), ...(summary.length > SUBAGENT_EVENT_LIMITS.summary ? { summaryTruncated: true } : {}) });
    // Run agent_end hook
    await ctx.hooks.run("agent_end", { agent: def.name, result: detail, workspace: ctx.workspace }, ctx.opts.signal).catch(() => undefined);
    ctx.opts.signal?.throwIfAborted();
    return detail;
  } catch (error) {
    const alone = stoppedAlone();
    const stopped = alone || ctx.opts.signal?.aborted === true;
    const message = alone ? SUBAGENT_STOPPED : stopped ? "Run stopped" : error instanceof Error ? error.message : String(error);
    await finish({ agent: def.name, success: false, status: stopped ? "stopped" : "failed", hasTranscript: false,
      error: redactSecretsInString(message).slice(0, 1000) });
    throw error;
  } finally {
    handle?.dispose();
  }
}

/** A helper's provider progress in the words of its status line. */
export function providerActivity({ phase, toolName }: ProviderStatus): string {
  return phase === "retry" ? "retrying the model" : phase === "tool_args" ? `preparing ${toolName || "a tool"}` : "waiting for the model";
}

/**
 * A helper's nested event as forwarded in `agent_event`: tool events carry the
 * renderer display and identity only, never raw arguments or results (file
 * contents, command output beyond the display bounds). Other events pass as-is.
 */
function helperEvent(event: UiEvent): UiEvent {
  if (event.type !== "tool_start" && event.type !== "tool_end" && event.type !== "tool_error") return event;
  const data = (event.data && typeof event.data === "object" ? event.data : {}) as Record<string, unknown>;
  const name = typeof data.name === "string" ? data.name : typeof data.tool === "string" ? data.tool : undefined;
  return { type: event.type, data: {
    id: data.id, name, tool: name, display: data.display,
    ...(typeof data.durationMs === "number" ? { durationMs: data.durationMs } : {}),
    ...(typeof data.error === "string" ? { error: redactSecretsInString(data.error).slice(0, 1000) } : {}),
  } };
}

/** Bounds for helper-agent lifecycle events; the tool result keeps its own limits. */
export const SUBAGENT_EVENT_LIMITS = Object.freeze({ task: 16_000, summary: 32_000 });

async function checkPermission(
  tool: string,
  args: Record<string, unknown>,
  ctx: ToolRunContext,
  source: PreparedTool["source"] = "builtin",
  callId?: string,
  always = false,
): Promise<string> {
  const browser = source === "browser";
  const host = source === "host";
  if (ctx.permissionMode === "plan" && host && EDIT_TOOLS.has(tool)) return `Permission denied: ${tool} is not available in plan mode`;
  if (ctx.permissionMode === "plan" && !host && !(browser ? BROWSER_PLAN_TOOLS.has(tool) : ctx.plan.isAllowed(tool, "plan"))) {
    return `Permission denied: ${tool} is not available in plan mode`;
  }
  if (ctx.sandbox.getMode() === "read-only" && EDIT_TOOLS.has(tool)) {
    return `Permission denied: ${tool} can modify the workspace but the sandbox is read-only`;
  }

  // A helper inherits this run's policy for every tool it calls, so starting
  // one needs no prompt by default. Explicit task rules still apply.
  const subagent = source === "subagent";
  const allowByDefault = host || subagent || (browser ? BROWSER_READ_TOOLS.has(tool) : READ_ONLY_TOOLS.has(tool)) ||
    (ctx.permissionMode === "accept-edits" && EDIT_TOOLS.has(tool));
  const decision: PermissionDecision = ctx.permissions.checkTool(tool, args, allowByDefault);
  if (decision === "deny") return `Permission denied for tool: ${tool}`;
  // The tool asks through confirmHostStep once it knows what it will do.
  if (host && SELF_CONFIRMING_TOOLS.has(tool)) return "allow";
  // An always-ask tool skips both shortcuts: no allow rule or approval mode answers for the user.
  if (!always && decision === "allow") return "allow";
  if (!always && ctx.permissionMode === "bypass") return "allow";

  const request: ToolApprovalRequest = {
    tool,
    args,
    reason: always ? `Tool "${tool}" asks every time` : `Tool "${tool}" requires approval`,
    turn: ctx.turns,
    ...(callId ? { callId } : {}),
    ...(always ? { always: true } : {}),
  };
  // Run approval_request hook
  const approvalHook = await ctx.hooks.run("approval_request", { tool, args, turn: ctx.turns, workspace: ctx.workspace }, ctx.opts.signal);
  if (ctx.opts.signal?.aborted) return "Run stopped";
  if (approvalHook && !approvalHook.allowed) {
    return `Blocked by hook: ${approvalHook.error ?? "denied"}`;
  }
  if (!ctx.opts.approveTool) {
    return `Permission required for ${tool}; no interactive approver is available (use --permission-mode accept-edits or --yolo explicitly)`;
  }
  return (await ctx.opts.approveTool(request))
    ? "allow"
    : `Permission denied by user for tool: ${tool}`;
}

/** HostToolContext.confirm: the approval path of checkPermission, with the tool's own arguments. */
async function confirmHostStep(tool: string, callId: string,
  request: { reason: string; args: Record<string, unknown>; always?: boolean }, ctx: ToolRunContext): Promise<boolean> {
  const always = request.always === true;
  if (ctx.opts.signal?.aborted) return false;
  const decision = ctx.permissions.checkTool(tool, request.args, false);
  if (decision === "deny") return false;
  if (!always && (decision === "allow" || ctx.permissionMode === "bypass")) return true;
  const approvalHook = await ctx.hooks.run("approval_request", { tool, args: request.args, turn: ctx.turns, workspace: ctx.workspace },
    ctx.opts.signal);
  if (ctx.opts.signal?.aborted || (approvalHook && !approvalHook.allowed) || !ctx.opts.approveTool) return false;
  return ctx.opts.approveTool({ tool, args: request.args, reason: request.reason, turn: ctx.turns, callId, ...(always ? { always: true } : {}) });
}

function validateSandbox(
  tool: string,
  args: Record<string, unknown>,
  workspace: string,
  sandbox: SandboxManager,
  memoryDirectory?: string,
): string | undefined {
  try {
    // Reads may leave the workspace; mutations stay confined to it.
    const validate = (target: string, write: boolean) =>
      write ? sandbox.validateWritePath(target) : sandbox.validateReadPath(target);
    const mutating = EDIT_TOOLS.has(tool);
    if (typeof args.path === "string" && tool !== "sourceList" && tool !== "sourceRead") {
      validate(resolveInside(workspace, args.path), mutating);
    }
    if (tool.startsWith("memory")) {
      const directory = memoryDirectory ?? ".penguin/memory";
      const target = typeof args.name === "string" ? `${directory}/${args.name}` : directory;
      validate(resolveInside(workspace, target), tool === "memoryWrite");
    }
    if (typeof args.cwd === "string") {
      // A shell working directory must stay inside the writable workspace. The shell protects Git metadata itself.
      sandbox.validateWorkspacePath(resolveInside(workspace, args.cwd));
    }
    if (tool === "applyPatch" && typeof args.patch === "string") {
      // Include Move to destinations: a move is still a write to the target.
      for (const match of args.patch.matchAll(
        /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm,
      )) {
        const target = match[1].trim();
        if (target) sandbox.validateWritePath(resolveInside(workspace, target));
      }
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return undefined;
}

function resolveInside(workspace: string, target: string): string {
  return target.startsWith("/") ? target : `${workspace.replace(/\/+$/, "")}/${target}`;
}

export async function runStartHook(
  hooks: HookManager,
  data: { workspace: string; prompt: string },
  signal?: AbortSignal,
): Promise<string | undefined> {
  const result = await hooks.run("session_start", data, signal);
  if (signal?.aborted) return undefined;
  if (!result.allowed) throw new Error(`session_start hook failed: ${result.error ?? "denied"}`);
  return result.additionalContext;
}

function extractTransformedArgs(data: unknown): Record<string, unknown> | undefined {
  if (data && typeof data === "object" && "args" in data) {
    const args = (data as { args?: unknown }).args;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      return args as Record<string, unknown>;
    }
  }
  return undefined;
}

function toolError(call: ProviderToolCall, reason: string, details?: object) {
  return { content: JSON.stringify({ error: reason, tool: call.name, ...(details ? { details } : {}) }), error: reason };
}

export async function emit(ui: Ui | undefined, event: UiEvent): Promise<void> {
  if (ui) await ui.onEvent(event);
}
