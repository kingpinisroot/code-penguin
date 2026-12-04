// PENGUIN: provider-agnostic agent loop.
// One turn = one model completion plus all requested tool executions. Permission
// checks, sandbox confinement, hooks and UI events are applied to every call.
import {
  PROVIDER_REGISTRY,
  resolveProvider,
  type ChatMessage,
  type LlmProvider,
  type ProviderToolCall,
  type ProviderToolSpec,
} from "../llm/provider.js";
import { executeTool, TOOL_REGISTRY } from "../tools/index.js";
import type { ToolContext, ToolSpec } from "../tools/types.js";
import { PermissionEngine } from "../permissions/engine.js";
import type { PermissionDecision, PermissionRule } from "../permissions/index.js";
import { SandboxManager } from "../sandbox/manager.js";
import { HookManager } from "../hooks/manager.js";
import { MemoryFileManager } from "../memory/filesystem.js";
import { PlanMode, type PlanPermissionMode } from "../plan/index.js";
import type { Ui, UiEvent } from "../ui/index.js";
import type { McpManager } from "../mcp/client.js";
import type { SubagentDef } from "../subagents/index.js";
import type { SubagentManager } from "../subagents/manager.js";
import "../llm/registry.js";

const READ_ONLY_TOOLS = new Set(["readFile", "glob", "grep", "listFiles"]);
const EDIT_TOOLS = new Set(["writeFile", "editFile", "applyPatch"]);

export type PermissionMode = PlanPermissionMode | "bypass";

export interface ToolApprovalRequest {
  tool: string;
  args: Record<string, unknown>;
  reason: string;
  turn: number;
}

export type ToolApprover = (request: ToolApprovalRequest) => Promise<boolean>;

export interface AgentLoopOptions {
  prompt: string;
  workspace: string;
  /**
   * Prior conversation messages. The system prompt is always rebuilt by the
   * loop; history therefore may contain user, assistant and tool messages only.
   */
  history?: ChatMessage[];
  providerName?: string;
  /** Inject a provider (tests and embedders). Takes precedence over providerName. */
  provider?: LlmProvider;
  model?: string;
  maxTurns?: number;
  systemPrompt?: string;
  temperature?: number;
  permissionMode?: PermissionMode;
  permissionEngine?: PermissionEngine;
  sandboxManager?: SandboxManager;
  hookManager?: HookManager;
  memoryManager?: MemoryFileManager;
  approveTool?: ToolApprover;
  ui?: Ui;
  mcpManager?: Pick<McpManager, "tools" | "callTool">;
  /**
   * When provided together with `subagents`, the model can delegate focused
   * work through the `task` tool. Helpers never receive the manager again.
   */
  subagentManager?: Pick<SubagentManager, "spawn">;
  subagents?: SubagentDef[];
  allowedTools?: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Called for every appended non-system message (session persistence). */
  onMessage?: (message: ChatMessage) => void | Promise<void>;
  /** Keep only the most recent N non-system messages once the conversation grows. */
  compactionThreshold?: number;
  compactionKeep?: number;
}

export interface LoopResult {
  messages: ChatMessage[];
  turns: number;
  finalContent: string;
  usage: { promptTokens: number; completionTokens: number };
  stopReason: "complete" | "max-turns" | "aborted";
}

interface PreparedTool {
  spec: ToolSpec;
  source: "builtin" | "mcp" | "subagent";
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<LoopResult> {
  const workspace = opts.workspace;
  if (!workspace) throw new Error("AgentLoop: workspace is required");
  const history = normalizeHistory(opts.history ?? []);
  if (!opts.prompt.trim() && history.length === 0) {
    throw new Error("AgentLoop: a prompt or prior history is required");
  }
  const requestedTurns = opts.maxTurns ?? 20;
  if (!Number.isFinite(requestedTurns)) throw new Error("AgentLoop: maxTurns must be finite");
  const maxTurns = Math.max(1, Math.floor(requestedTurns));
  const permissionMode = opts.permissionMode ?? "default";
  const permissions = opts.permissionEngine ?? new PermissionEngine();
  const sandbox = opts.sandboxManager ?? new SandboxManager("workspace-write", [], workspace);
  const hooks = opts.hookManager ?? new HookManager();
  const memory = opts.memoryManager ?? new MemoryFileManager();
  const plan = new PlanMode();
  const env = { ...process.env, ...(opts.env ?? {}) };

  const memoryFiles = await memory.loadMemoryFiles(workspace);
  let memoryContext = "";
  for (const [name, content] of Object.entries(memoryFiles)) {
    memoryContext += `\n\n--- ${name} ---\n${content}`;
  }

  const provider = await resolveLoopProvider(opts, env);
  const allTools = await prepareTools(opts);
  const tools =
    permissionMode === "plan"
      ? allTools.filter(({ spec }) => plan.isAllowed(spec.name, "plan"))
      : allTools;
  const toolSpecs: ProviderToolSpec[] = tools.map(({ spec }) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
  }));

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        opts.systemPrompt ??
        `You are Code Penguin, a careful terminal coding agent. Workspace: ${workspace}. ` +
          `Use tools to inspect before editing. Never claim a test passed unless you ran it. ` +
          `Prefer applyPatch for precise edits and keep changes small.${memoryContext}`,
    },
    ...history,
  ];
  if (opts.prompt) {
    messages.push({ role: "user", content: opts.prompt });
  }
  await emit(opts.ui, { type: "log", data: `workspace: ${workspace}` });
  if (opts.prompt) {
    await notify(opts.onMessage, { role: "user", content: opts.prompt });
  }
  await runStartHook(hooks, { workspace, prompt: opts.prompt });

  const usage = { promptTokens: 0, completionTokens: 0 };
  let turns = 0;
  let stopReason: LoopResult["stopReason"] = "complete";

  try {
    while (turns < maxTurns) {
      if (opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      turns++;
      const response = await provider.chat({
        messages: compactMessages(messages, opts),
        tools: toolSpecs.length > 0 ? toolSpecs : undefined,
        model: opts.model,
        temperature: opts.temperature,
      });
      if (response.usage?.promptTokens) usage.promptTokens += response.usage.promptTokens;
      if (response.usage?.completionTokens) usage.completionTokens += response.usage.completionTokens;

      const assistant: ChatMessage = {
        role: "assistant",
        content: response.content ?? "",
        toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
      };
      messages.push(assistant);
      await notify(opts.onMessage, assistant);
      if (assistant.content) await emit(opts.ui, { type: "agent_thought", data: assistant.content });

      if (response.toolCalls.length === 0) break;

      for (const call of response.toolCalls) {
        const toolResult = await runOneTool(call, {
          opts,
          workspace,
          permissionMode,
          permissions,
          plan,
          sandbox,
          hooks,
          env,
          tools,
          turns,
          provider,
          memory,
        });
        const message: ChatMessage = {
          role: "tool",
          content: toolResult.content,
          toolCallId: call.id,
        };
        messages.push(message);
        await notify(opts.onMessage, message);
      }
      if (turns >= maxTurns) {
        stopReason = "max-turns";
        break;
      }
    }
  } finally {
    await hooks.run("stop", { turns, workspace }).catch(() => undefined);
  }

  let finalContent = "";
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === "assistant") {
      finalContent = messages[index].content;
      break;
    }
  }
  return { messages, turns, finalContent, usage, stopReason };
}

/**
 * Validate a resumed transcript before handing it to a provider. Providers
 * reject tool results without their matching assistant call, so loading a
 * damaged session must fail early with an actionable message rather than
 * producing a confusing upstream 400 response.
 */
export function normalizeHistory(history: readonly ChatMessage[]): ChatMessage[] {
  const output: ChatMessage[] = [];
  let openCalls = new Set<string>();
  for (const [index, message] of history.entries()) {
    if (!message || typeof message !== "object" || typeof message.content !== "string") {
      throw new Error(`AgentLoop: history[${index}] is not a valid chat message`);
    }
    if (message.role === "system") {
      throw new Error("AgentLoop: history must not contain system messages");
    }
    if (message.role === "assistant") {
      if (openCalls.size > 0) {
        throw new Error(
          `AgentLoop: history[${index}] starts a new assistant turn before tool results were supplied`,
        );
      }
      const calls = message.toolCalls?.map((call) => {
        if (!call.id || !call.name || !call.args || typeof call.args !== "object") {
          throw new Error(`AgentLoop: history[${index}] contains an invalid tool call`);
        }
        if (openCalls.has(call.id)) {
          throw new Error(`AgentLoop: history[${index}] repeats tool call id "${call.id}"`);
        }
        openCalls.add(call.id);
        return { id: call.id, name: call.name, args: { ...call.args } };
      });
      output.push({
        role: "assistant",
        content: message.content,
        toolCalls: calls && calls.length > 0 ? calls : undefined,
      });
      continue;
    }
    if (message.role === "tool") {
      if (!message.toolCallId || !openCalls.has(message.toolCallId)) {
        throw new Error(
          `AgentLoop: history[${index}] is a tool result without a matching assistant call`,
        );
      }
      openCalls.delete(message.toolCallId);
      output.push({
        role: "tool",
        content: message.content,
        toolCallId: message.toolCallId,
      });
      continue;
    }
    if (message.role !== "user") {
      throw new Error(`AgentLoop: history[${index}] has unknown role "${String(message.role)}"`);
    }
    if (openCalls.size > 0) {
      throw new Error(
        `AgentLoop: history[${index}] is a user message before pending tool results`,
      );
    }
    output.push({ role: "user", content: message.content });
  }
  if (openCalls.size > 0) {
    throw new Error(
      `AgentLoop: history ends with ${openCalls.size} unresolved tool call(s); ` +
        `resume after the tool results are recorded or start a new session`,
    );
  }
  return output;
}

async function resolveLoopProvider(
  opts: AgentLoopOptions,
  env: NodeJS.ProcessEnv,
): Promise<LlmProvider> {
  if (opts.provider) {
    if (!opts.provider.id) throw new Error("Injected provider has no id");
    return opts.provider;
  }
  const providerName = opts.providerName ?? "mock";
  if (!PROVIDER_REGISTRY[providerName]) {
    throw new Error(
      `Provider not found: ${providerName}. Available: ${Object.keys(PROVIDER_REGISTRY).join(", ")}`,
    );
  }
  // Resolve validates aliases; factories read env at call time.
  const resolved = await resolveProvider({ provider: providerName, name: opts.model }, env);
  return resolved.provider;
}

async function prepareTools(opts: AgentLoopOptions): Promise<PreparedTool[]> {
  const byName = new Map<string, PreparedTool>();
  for (const spec of TOOL_REGISTRY.values()) {
    byName.set(spec.name, { spec, source: "builtin" });
  }
  if (opts.mcpManager) {
    for (const tool of await opts.mcpManager.tools()) {
      byName.set(tool.name, { spec: tool, source: "mcp" });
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
  const allowed = opts.allowedTools ? new Set(opts.allowedTools) : undefined;
  return [...byName.values()].filter(({ spec }) => !allowed || allowed.has(spec.name));
}

interface ToolRunContext {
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
  provider: LlmProvider;
  memory: MemoryFileManager;
}

async function runOneTool(
  call: ProviderToolCall,
  ctx: ToolRunContext,
): Promise<{ content: string }> {
  const started = Date.now();
  await emit(ctx.opts.ui, { type: "tool_start", data: { name: call.name, args: call.args } });
  try {
    const tool = ctx.tools.find((item) => item.spec.name === call.name);
    if (!tool) return toolError(call, `Unknown or disallowed tool: ${call.name}`);

    const pre = await ctx.hooks.run("pre_tool", {
      toolName: call.name,
      args: call.args,
      turn: ctx.turns,
    });
    if (!pre.allowed) return toolError(call, `Blocked by hook: ${pre.error ?? "denied"}`);
    const effective = extractTransformedArgs(pre.transformedData) ?? call.args;

    const permission = await checkPermission(call.name, effective, ctx);
    if (permission !== "allow") return toolError(call, permission);

    const sandboxError = validateSandbox(call.name, effective, ctx.workspace, ctx.sandbox);
    if (sandboxError) return toolError(call, sandboxError);

    const context: ToolContext = {
      workspace: ctx.workspace,
      readOnly: ctx.sandbox.getMode() === "read-only" || ctx.permissionMode === "plan",
      env: ctx.sandbox.sanitizeEnv(ctx.env),
      isPathDenied: (absolutePath: string) => ctx.sandbox.isPathDenied(absolutePath),
    };

    let result: unknown;
    if (tool.source === "subagent") {
      result = await runSubagentTask(effective, ctx);
    } else if (tool.source === "mcp" && ctx.opts.mcpManager) {
      result = await ctx.opts.mcpManager.callTool(call.name, effective);
    } else {
      result = await executeTool(call.name, effective, context);
    }
    const encoded = typeof result === "string" ? result : JSON.stringify(result);
    await ctx.hooks.run("post_tool", {
      toolName: call.name,
      args: effective,
      result,
      turn: ctx.turns,
    });
    await emit(ctx.opts.ui, {
      type: "tool_end",
      data: { tool: call.name, result, durationMs: Date.now() - started },
    });
    return { content: encoded };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await emit(ctx.opts.ui, { type: "tool_error", data: { tool: call.name, error: message } });
    return toolError(call, message);
  }
}

async function runSubagentTask(
  args: Record<string, unknown>,
  ctx: ToolRunContext,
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
  const result = await manager.spawn(def, args.prompt, {
    workspace: ctx.workspace,
    provider: ctx.provider,
    model: ctx.opts.model,
    maxTurns: def.maxTurns ?? Math.min(ctx.opts.maxTurns ?? 20, 20),
    temperature: ctx.opts.temperature,
    permissionMode: def.permissionMode ?? ctx.permissionMode,
    permissionEngine: ctx.permissions,
    sandboxManager: ctx.sandbox,
    hookManager: ctx.hooks,
    memoryManager: ctx.memory,
    approveTool: ctx.opts.approveTool,
    ui: ctx.opts.ui,
    mcpManager: ctx.opts.mcpManager,
    allowedTools: def.allowedTools,
    env: ctx.opts.env,
    signal: ctx.opts.signal,
  });
  return {
    agent: result.name,
    success: result.success,
    output: result.output.slice(0, 50_000),
    toolsUsed: result.toolsUsed,
    turns: result.turns,
    ...(result.error ? { error: result.error } : {}),
  };
}

async function checkPermission(
  tool: string,
  args: Record<string, unknown>,
  ctx: ToolRunContext,
): Promise<string> {
  if (ctx.permissionMode === "plan" && !ctx.plan.isAllowed(tool, "plan")) {
    return `Permission denied: ${tool} is not available in plan mode`;
  }
  if (ctx.sandbox.getMode() === "read-only" && (EDIT_TOOLS.has(tool) || tool === "bash")) {
    return `Permission denied: ${tool} can modify the workspace but the sandbox is read-only`;
  }

  const decision: PermissionDecision = ctx.permissions.checkTool(tool, args);
  if (decision === "deny") return `Permission denied for tool: ${tool}`;
  if (decision === "allow") return "allow";
  if (ctx.permissionMode === "bypass") return "allow";
  if (READ_ONLY_TOOLS.has(tool)) return "allow";
  if (ctx.permissionMode === "accept-edits" && EDIT_TOOLS.has(tool)) return "allow";

  const request: ToolApprovalRequest = {
    tool,
    args,
    reason: `Tool "${tool}" requires approval`,
    turn: ctx.turns,
  };
  if (!ctx.opts.approveTool) {
    return `Permission required for ${tool}; no interactive approver is available (use --permission-mode accept-edits or --yolo explicitly)`;
  }
  return (await ctx.opts.approveTool(request))
    ? "allow"
    : `Permission denied by user for tool: ${tool}`;
}

function validateSandbox(
  tool: string,
  args: Record<string, unknown>,
  workspace: string,
  sandbox: SandboxManager,
): string | undefined {
  try {
    if (typeof args.path === "string") {
      sandbox.validatePath(resolveInside(workspace, args.path));
    }
    if (typeof args.cwd === "string") {
      sandbox.validatePath(resolveInside(workspace, args.cwd));
    }
    if (tool === "applyPatch" && typeof args.patch === "string") {
      // Include Move to destinations: a move is still a write to the target.
      for (const match of args.patch.matchAll(
        /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm,
      )) {
        const target = match[1].trim();
        if (target) sandbox.validatePath(resolveInside(workspace, target));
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

async function runStartHook(
  hooks: HookManager,
  data: { workspace: string; prompt: string },
): Promise<void> {
  const result = await hooks.run("session_start", data);
  if (!result.allowed) throw new Error(`session_start hook failed: ${result.error ?? "denied"}`);
}

export function compactMessages(
  messages: ChatMessage[],
  opts: Pick<AgentLoopOptions, "prompt" | "compactionThreshold" | "compactionKeep">,
): ChatMessage[] {
  const threshold = opts.compactionThreshold ?? 80;
  if (messages.length <= threshold) return messages;
  const keep = Math.max(2, Math.floor(opts.compactionKeep ?? 30));
  const system = messages.filter((message) => message.role === "system");
  const nonSystem = messages.filter((message) => message.role !== "system");
  let recent = nonSystem.slice(-keep);
  // A compacted window must never start with tool results whose assistant
  // tool_calls were dropped; providers reject that as an invalid transcript.
  while (recent[0]?.role === "tool") recent = recent.slice(1);
  recent = removeOrphanToolResults(recent);
  return [
    ...system,
    {
      role: "system",
      content:
        `[Earlier ${Math.max(0, messages.length - system.length - recent.length)} messages were compacted. ` +
        `Original task: ${opts.prompt.slice(0, 4000)}\n` +
        `Re-inspect files before relying on old details. Continue the original task.]`,
    },
    ...recent,
  ];
}

function removeOrphanToolResults(messages: ChatMessage[]): ChatMessage[] {
  const activeCalls = new Set<string>();
  const kept: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      activeCalls.clear();
      for (const call of message.toolCalls ?? []) activeCalls.add(call.id);
      kept.push(message);
      continue;
    }
    if (message.role === "tool") {
      if (!message.toolCallId || !activeCalls.has(message.toolCallId)) continue;
      activeCalls.delete(message.toolCallId);
    }
    kept.push(message);
  }
  return kept;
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

function toolError(call: ProviderToolCall, reason: string): { content: string } {
  return { content: JSON.stringify({ error: reason, tool: call.name }) };
}

async function notify(
  sink: AgentLoopOptions["onMessage"],
  message: ChatMessage,
): Promise<void> {
  if (sink) await sink(message);
}

async function emit(ui: Ui | undefined, event: UiEvent): Promise<void> {
  if (ui) await ui.onEvent(event);
}
