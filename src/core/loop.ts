// PENGUIN: provider-agnostic agent loop.
// One turn = one model completion plus all requested tool executions. Permission
// checks, sandbox confinement, hooks and UI events are applied to every call.
import {
  PROVIDER_REGISTRY,
  resolveProvider,
  type ChatMessage,
  type ChatRequest,
  type LlmProvider,
  type ProviderToolCall,
  type ProviderToolSpec,
  type ProviderRoute,
  type ProviderStatus,
} from "../llm/provider.js";
import { executeTool, TOOL_REGISTRY } from "../tools/index.js";
import type { ToolContext, ToolSpec } from "../tools/types.js";
import { PermissionEngine } from "../permissions/engine.js";
import type { PermissionDecision, PermissionRule } from "../permissions/index.js";
import { buildPromptLayers, promptMessages, type RuntimeSkill } from "../runtime/prompt.js";
import type { AgentSettings, ProjectContext } from "../runtime/settings.js";
import { SandboxManager } from "../sandbox/manager.js";
import { HookManager } from "../hooks/manager.js";
import { MemoryFileManager } from "../memory/filesystem.js";
import { PlanMode, type PlanPermissionMode } from "../plan/index.js";
import type { Ui, UiEvent } from "../ui/index.js";
import type { McpManager } from "../mcp/client.js";
import { subagentPolicy, type SubagentDef } from "../subagents/index.js";
import type { SubagentManager } from "../subagents/manager.js";
import type { AgentSource, SourceReference } from "../sources.js";
import "../llm/registry.js";

const READ_ONLY_TOOLS = new Set(["readFile", "glob", "grep", "listFiles", "memorySearch", "memoryRead", "sourceList", "sourceRead", "loadSkill"]);
const EDIT_TOOLS = new Set(["writeFile", "editFile", "applyPatch", "memoryWrite"]);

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
  attachments?: SourceReference[];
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
  sources?: AgentSource[];
  memoryDirectory?: string;
  maxTurns?: number;
  systemPrompt?: string;
  agentSettings?: AgentSettings;
  projectContext?: ProjectContext;
  penguinHome?: string;
  temperature?: number;
  reasoning?: ChatRequest["reasoning"];
  requireReasoningEffort?: boolean;
  goal?: string;
  initialTool?: ProviderToolCall;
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
  onMessage?: (message: ChatMessage, response?: { turn: number; reasoning?: string }) => void | Promise<void>;
  onAssistantStart?: (turn: number) => void;
  onDelta?: (content: string, turn: number) => void;
  onReasoning?: (turn: number, text: string) => void;
  /** Provider attempt/retry progress. */
  onStatus?: (status: ProviderStatus) => void;
  onResponse?: (metadata: ResponseMetadata) => void | Promise<void>;
  trackAgents?: boolean;
  /** Keep only the most recent N non-system messages once the conversation grows. */
  compactionThreshold?: number;
  compactionKeep?: number;
  /** Enabled skills to inject into the system prompt. */
  skills?: RuntimeSkill[];
  selectedSkill?: string;
}

export interface LoopResult {
  messages: ChatMessage[];
  turns: number;
  finalContent: string;
  usage: { promptTokens: number; completionTokens: number };
  usageDetails: { reported: TokenUsage; estimated: TokenUsage };
  providerId: string;
  providerName?: string;
  providerProfileId?: string;
  requestedModel?: string;
  actualModel?: string;
  modelSource: "reported" | "requested";
  contextWindow?: number;
  contextTokens?: number;
  contextTokensSource?: "reported" | "estimated";
  /** Provider stop reason for the last response (for example stop, length, max_tokens). */
  finishReason?: string;
  /** True when the provider stopped because the output/token budget was reached. */
  truncated: boolean;
  /** Wall time for the whole run, including tool execution. */
  durationMs: number;
  /** Time until the first streamed token or reasoning chunk, when one arrived. */
  firstTokenMs?: number;
  stopReason: "complete" | "max-turns" | "aborted" | "truncated";
}

export interface TokenUsage {
  cachedInputTokens?: number;
  reasoningOutputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ResponseMetadata {
  providerId: string;
  providerName?: string;
  providerProfileId?: string;
  requestedModel?: string;
  actualModel?: string;
  modelSource: "reported" | "requested";
  contextWindow?: number;
  contextTokens: number;
  contextTokensSource: "reported" | "estimated";
  finishReason?: string;
  truncated?: boolean;
  usage: { reported: TokenUsage; estimated: TokenUsage };
}

interface PreparedTool {
  spec: ToolSpec;
  source: "builtin" | "mcp" | "subagent";
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<LoopResult> {
  const workspace = opts.workspace;
  if (!workspace) throw new Error("AgentLoop: workspace is required");
  const history = normalizeHistory(opts.history ?? []);
  if (!opts.prompt.trim() && !opts.attachments?.length && history.length === 0) {
    throw new Error("AgentLoop: a prompt or prior history is required");
  }
  const requestedTurns = opts.maxTurns ?? 50;
  if (!Number.isFinite(requestedTurns)) throw new Error("AgentLoop: maxTurns must be finite");
  const maxTurns = Math.max(1, Math.floor(requestedTurns));
  const permissionMode = opts.permissionMode ?? "default";
  const permissions = opts.permissionEngine ?? new PermissionEngine();
  const sandbox = opts.sandboxManager ?? new SandboxManager("workspace-write", [], workspace);
  const env = { ...process.env, ...(opts.env ?? {}) };
  const hooks = opts.hookManager ?? new HookManager({ workspace, sandbox, env: sandbox.sanitizeEnv(env) });
  const memory = opts.memoryManager ?? new MemoryFileManager(opts.memoryDirectory);
  const plan = new PlanMode();

  const files = await memory.loadPromptFiles(workspace, opts.penguinHome, opts.projectContext?.loadInstructionFiles !== false);
  const provider = await resolveLoopProvider(opts, env);
  const availableTools = async () => {
    const allTools = await prepareTools(opts, sandbox);
    const tools =
      permissionMode === "plan"
        ? allTools.filter(({ spec }) => plan.isAllowed(spec.name, "plan"))
        // A read-only sandbox can still run read-only shell commands, but there
        // is no reason to advertise mutation tools that are guaranteed to fail.
        : sandbox.getMode() === "read-only"
          ? allTools.filter(({ spec }) => !EDIT_TOOLS.has(spec.name))
          : allTools;
    const toolSpecs: ProviderToolSpec[] = tools.map(({ spec }) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
    }));
    return { tools, toolSpecs };
  };
  let { tools, toolSpecs } = await availableTools();
  const layers = buildPromptLayers({
    workspace, permission: permissionMode,
    isolation: sandbox.getMode() === "off"
      ? "Shells run on the host by explicit configuration."
      : `Bubblewrap required for shell tools. Project mount /workspace (${sandbox.getMode()}). Shell network: ${sandbox.network}. Setup failure blocks shell execution.`,
    tools: toolSpecs.map(({ name }) => name), request: opts.prompt, history: history.length > 0, goal: opts.goal,
    role: opts.systemPrompt, agent: opts.agentSettings, project: opts.projectContext,
    projectFiles: files.project, userFiles: files.user, memoryDirectory: opts.memoryDirectory,
    sources: opts.sources, skills: opts.skills, selectedSkill: opts.selectedSkill,
  });
  const messages: ChatMessage[] = [promptMessages(layers), ...history];
  await emit(opts.ui, { type: "log", data: `workspace: ${workspace}` });
  if (opts.prompt || opts.attachments?.length) {
    const message: ChatMessage = {
      role: "user", content: opts.prompt,
      ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
    };
    messages.push(message);
    await notify(opts.onMessage, message);
  }
  await runStartHook(hooks, { workspace, prompt: opts.prompt }, opts.signal);

  const usage = { promptTokens: 0, completionTokens: 0 };
  const usageDetails: { reported: TokenUsage; estimated: TokenUsage } = { reported: {}, estimated: {} };
  let actualModel: string | undefined;
  let route: ProviderRoute | undefined;
  let modelSource: ResponseMetadata["modelSource"] = "requested";
  let contextWindow: number | undefined;
  let contextTokens: number | undefined;
  let contextTokensSource: ResponseMetadata["contextTokensSource"] | undefined;
  let finishReason: string | undefined;
  let truncated = false;
  const startedAt = Date.now();
  let firstTokenAt: number | undefined;
  const noteToken = () => { firstTokenAt ??= Date.now(); };
  let turns = 0;
  let stopReason: LoopResult["stopReason"] = "complete";
  const runCall = async (call: ProviderToolCall) => {
    const toolResult = await runOneTool(call, {
      opts, workspace, permissionMode, permissions, plan, sandbox, hooks, env, tools, turns, provider, memory,
    });
    const message: ChatMessage = { role: "tool", content: toolResult.content, toolCallId: call.id };
    messages.push(message);
    await opts.onMessage?.(message, { turn: turns });
  };

  try {
    if (opts.initialTool && !opts.signal?.aborted) {
      const delegation: ChatMessage = { role: "assistant", content: "", toolCalls: [opts.initialTool] };
      messages.push(delegation);
      await opts.onMessage?.(delegation, { turn: turns });
      await runCall(opts.initialTool);
    }
    while (turns < maxTurns) {
      if (opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      turns++;
      if (turns > 1 && opts.mcpManager) ({ tools, toolSpecs } = await availableTools());
      // Run compact hook before compaction
      await hooks.run("compact", { turns, messageCount: messages.length, workspace, prompt: opts.prompt }, opts.signal).catch(() => undefined);
      if (opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      const requestMessages = compactMessages(messages, opts).map((message) => message.attachments?.length
        ? { ...message, attachments: message.attachments.filter((source) => !sandbox.isToolPathDenied(source.path)) }
        : message);
      opts.onAssistantStart?.(turns);
      const response = await provider.chat({
        messages: requestMessages,
        tools: toolSpecs.length > 0 ? toolSpecs : undefined,
        model: opts.model,
        temperature: opts.temperature,
        reasoning: opts.reasoning,
        requireReasoningEffort: opts.requireReasoningEffort,
        signal: opts.signal,
        onDelta: opts.onDelta ? (text) => { noteToken(); opts.onDelta?.(text, turns); } : undefined,
        onReasoning: opts.onReasoning ? (text) => { noteToken(); opts.onReasoning?.(turns, text); } : undefined,
        onStatus: opts.onStatus,
      }).catch((error: unknown) => {
        if (!opts.signal?.aborted) throw error;
        return undefined;
      });
      if (!response || opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      const reportedPrompt = response.usage?.promptTokens;
      const reportedCompletion = response.usage?.completionTokens;
      addUsage(usageDetails.reported, "promptTokens", reportedPrompt);
      addUsage(usageDetails.reported, "completionTokens", reportedCompletion);
      addUsage(usageDetails.reported, "totalTokens", response.usage?.totalTokens);
      if (reportedPrompt === undefined) {
        addUsage(usageDetails.estimated, "promptTokens", estimateTokens(JSON.stringify(requestMessages)));
      }
      if (reportedCompletion === undefined) {
        addUsage(usageDetails.estimated, "completionTokens", estimateTokens(response.content + JSON.stringify(response.toolCalls)));
      }
      usage.promptTokens += reportedPrompt ?? 0;
      usage.completionTokens += reportedCompletion ?? 0;
      if (route && (route.id !== response.route?.id || route.profileId !== response.route?.profileId ||
          route.model !== response.route?.model)) contextWindow = undefined;
      route = response.route;
      actualModel = response.model;
      modelSource = actualModel ? "reported" : "requested";
      contextWindow = response.contextWindow ?? contextWindow;
      const requestContextTokens = response.contextTokens ?? reportedPrompt;
      contextTokens = requestContextTokens ?? estimateTokens(JSON.stringify(requestMessages));
      contextTokensSource = requestContextTokens === undefined ? "estimated" : "reported";
      finishReason = response.finishReason;
      truncated = isTruncatedFinish(finishReason);
      await opts.onResponse?.({
        providerId: route?.id ?? provider.id,
        providerName: route?.name,
        providerProfileId: route?.profileId,
        requestedModel: route?.model ?? opts.model,
        actualModel,
        modelSource,
        contextWindow,
        contextTokens,
        contextTokensSource,
        finishReason,
        truncated,
        usage: structuredClone(usageDetails),
      });

      const calls = new Map<string, ProviderToolCall>();
      for (const call of response.toolCalls) {
        const previous = calls.get(call.id);
        if (previous && (previous.name !== call.name || JSON.stringify(previous.args) !== JSON.stringify(call.args))) {
          throw new Error("Provider returned conflicting calls with the same tool call ID.");
        }
        calls.set(call.id, call);
      }
      const assistant: ChatMessage = {
        role: "assistant",
        content: response.content ?? "",
        toolCalls: calls.size ? [...calls.values()] : undefined,
      };
      messages.push(assistant);
      await opts.onMessage?.(assistant, { turn: turns, reasoning: response.reasoning });
      if (assistant.content) await emit(opts.ui, { type: "agent_thought", data: assistant.content });

      if (truncated) {
        // Tool arguments from a truncated completion may be incomplete, and the
        // model never finished its turn. Do not execute them.
        stopReason = "truncated";
        await emit(opts.ui, {
          type: "log",
          data: `Response truncated by the model output limit (${finishReason ?? "unknown"}).`,
        });
        break;
      }
      if (!calls.size) break;

      if (turns >= maxTurns) {
        // Do not run tools whose results the model can no longer consume.
        stopReason = "max-turns";
        break;
      }
      for (const call of calls.values()) await runCall(call);
      if (opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
    }
  } finally {
    await hooks.run("stop", { turns, workspace }, opts.signal).catch(() => undefined);
  }

  if (opts.signal?.aborted) stopReason = "aborted";
  let finalContent = "";
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === "assistant") {
      finalContent = messages[index].content;
      break;
    }
  }
  return { messages, turns, finalContent, usage, usageDetails,
    providerId: route?.id ?? provider.id, providerName: route?.name, providerProfileId: route?.profileId,
    requestedModel: route?.model ?? opts.model, actualModel, modelSource, contextWindow, contextTokens, contextTokensSource,
    finishReason, truncated, stopReason,
    durationMs: Date.now() - startedAt,
    ...(firstTokenAt === undefined ? {} : { firstTokenMs: firstTokenAt - startedAt }) };
}

function isTruncatedFinish(reason: string | undefined): boolean {
  return reason === "length" || reason === "max_tokens" || reason === "max_output_tokens";
}

function addUsage(target: TokenUsage, key: keyof TokenUsage, value: number | undefined): void {
  if (value !== undefined && Number.isFinite(value) && value >= 0) {
    target[key] = (target[key] ?? 0) + value;
  }
}

function estimateTokens(value: string): number {
  return Math.ceil(value.length / 4);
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
    output.push({ role: "user", content: message.content, ...(message.attachments?.length ? { attachments: message.attachments } : {}) });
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
  const providerName = opts.providerName ?? "openai-compatible";
  if (!PROVIDER_REGISTRY[providerName]) {
    throw new Error(
      `Provider not found: ${providerName}. Available: ${Object.keys(PROVIDER_REGISTRY).join(", ")}`,
    );
  }
  // Resolve validates aliases; factories read env at call time.
  const resolved = await resolveProvider({ provider: providerName, name: opts.model }, env);
  return resolved.provider;
}

async function prepareTools(opts: AgentLoopOptions, sandbox: SandboxManager): Promise<PreparedTool[]> {
  const byName = new Map<string, PreparedTool>();
  for (const spec of TOOL_REGISTRY.values()) {
    if ((spec.name === "sourceList" || spec.name === "sourceRead") && !opts.sources?.length) continue;
    if (spec.name === "loadSkill" && !opts.skills?.some((skill) => skill.sourcePath && skill.allowImplicit)) continue;
    byName.set(spec.name, { spec, source: "builtin" });
  }
  if (opts.mcpManager && sandbox.permitsExternalMcp()) {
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
  provider?: LlmProvider;
  memory: MemoryFileManager;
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

async function runOneTool(
  call: ProviderToolCall,
  ctx: ToolRunContext,
): Promise<{ content: string; error?: string }> {
  const { signal } = ctx.opts;
  if (signal?.aborted) return toolError(call, "Run stopped");
  const started = Date.now();
  await emit(ctx.opts.ui, { type: "tool_start", data: { id: call.id, name: call.name, args: call.args } });
  // Run tool_start hook
  await ctx.hooks.run("tool_start", { toolName: call.name, args: call.args, callId: call.id, turn: ctx.turns, workspace: ctx.workspace }, signal).catch(() => undefined);
  if (signal?.aborted) return toolError(call, "Run stopped");
  try {
    const tool = ctx.tools.find((item) => item.spec.name === call.name);
    if (!tool) return toolError(call, `Unknown or disallowed tool: ${call.name}`);

    const pre = await ctx.hooks.run("pre_tool", {
      toolName: call.name,
      args: call.args,
      turn: ctx.turns,
    }, signal);
    if (signal?.aborted) return toolError(call, "Run stopped");
    if (!pre.allowed) return toolError(call, `Blocked by hook: ${pre.error ?? "denied"}`);
    const effective = extractTransformedArgs(pre.transformedData) ?? call.args;

    // Validate the target before asking for approval: a path the sandbox
    // rejects must not prompt the user first.
    if (tool.source === "builtin" && !["sourceList", "sourceRead"].includes(call.name)) {
      await ctx.sandbox.validateWorkspace();
    }
    if (signal?.aborted) return toolError(call, "Run stopped");
    const sandboxError = validateSandbox(call.name, effective, ctx.workspace, ctx.sandbox, ctx.opts.memoryDirectory);
    if (sandboxError) return toolError(call, sandboxError);
    if (signal?.aborted) return toolError(call, "Run stopped");

    const permission = await checkPermission(call.name, effective, ctx);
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
      memoryDirectory: ctx.opts.memoryDirectory,
    };

    let result: unknown;
    if (tool.source === "subagent") {
      result = await runSubagentTask(effective, ctx, call.id);
    } else if (tool.source === "mcp" && ctx.opts.mcpManager) {
      result = await ctx.opts.mcpManager.callTool(call.name, effective);
    } else {
      result = await executeTool(call.name, effective, context);
    }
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
    // Run tool_end hook
    await ctx.hooks.run("tool_end", { toolName: call.name, args: effective, result, callId: call.id, turn: ctx.turns, workspace: ctx.workspace }, signal).catch(() => undefined);
    if (signal?.aborted) return toolError(call, "Run stopped");
    const encoded = typeof result === "string" ? result : JSON.stringify(result);
    await emit(ctx.opts.ui, {
      type: "tool_end",
      data: { id: call.id, tool: call.name, result, durationMs: Date.now() - started },
    });
    return { content: encoded };
  } catch (error) {
    if (signal?.aborted) return toolError(call, "Run stopped");
    const message = error instanceof Error ? error.message : String(error);
    await emit(ctx.opts.ui, { type: "tool_error", data: { id: call.id, tool: call.name, error: message } });
    return toolError(call, message);
  }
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
  if (ctx.opts.trackAgents) await emit(ctx.opts.ui, { type: "agent_started", data: { id, name: def.name, prompt: args.prompt } });
  const result = await manager.spawn(def, args.prompt, {
    workspace: ctx.workspace,
    provider: ctx.provider,
    sources: ctx.opts.sources,
    memoryDirectory: ctx.opts.memoryDirectory,
    agentSettings: ctx.opts.agentSettings,
    projectContext: ctx.opts.projectContext,
    penguinHome: ctx.opts.penguinHome,
    model: ctx.opts.model,
    maxTurns: Math.min(ctx.opts.maxTurns ?? 20, 20),
    temperature: ctx.opts.temperature,
    reasoning: ctx.opts.reasoning,
    ...subagentPolicy(def, ctx.permissionMode, ctx.opts.allowedTools),
    permissionEngine: ctx.permissions,
    sandboxManager: ctx.sandbox,
    hookManager: ctx.hooks,
    memoryManager: ctx.memory,
    approveTool: ctx.opts.approveTool,
    ui: ctx.opts.trackAgents ? {
      onEvent: (event) => emit(ctx.opts.ui, { type: "agent_event", data: { id, event } }),
    } : ctx.opts.ui,
    onDelta: ctx.opts.trackAgents ? (text) => {
      void emit(ctx.opts.ui, { type: "agent_delta", data: { id, text } });
    } : undefined,
    mcpManager: ctx.opts.mcpManager,
    env: ctx.opts.env,
    signal: ctx.opts.signal,
  });
  const detail = {
    agent: result.name,
    success: result.success,
    output: result.output.slice(0, 50_000),
    toolsUsed: result.toolsUsed,
    turns: result.turns,
    ...(result.error ? { error: result.error } : {}),
  };
  // Run agent_end hook
  await ctx.hooks.run("agent_end", { agent: def.name, result: detail, workspace: ctx.workspace }, ctx.opts.signal).catch(() => undefined);
  ctx.opts.signal?.throwIfAborted();
  if (ctx.opts.trackAgents) await emit(ctx.opts.ui, { type: "agent_finished", data: { id, ...detail } });
  return detail;
}

async function checkPermission(
  tool: string,
  args: Record<string, unknown>,
  ctx: ToolRunContext,
): Promise<string> {
  if (ctx.permissionMode === "plan" && !ctx.plan.isAllowed(tool, "plan")) {
    return `Permission denied: ${tool} is not available in plan mode`;
  }
  if (ctx.sandbox.getMode() === "read-only" && EDIT_TOOLS.has(tool)) {
    return `Permission denied: ${tool} can modify the workspace but the sandbox is read-only`;
  }

  const allowByDefault = READ_ONLY_TOOLS.has(tool) ||
    (ctx.permissionMode === "accept-edits" && EDIT_TOOLS.has(tool));
  const decision: PermissionDecision = ctx.permissions.checkTool(tool, args, allowByDefault);
  if (decision === "deny") return `Permission denied for tool: ${tool}`;
  if (decision === "allow") return "allow";
  if (ctx.permissionMode === "bypass") return "allow";

  const request: ToolApprovalRequest = {
    tool,
    args,
    reason: `Tool "${tool}" requires approval`,
    turn: ctx.turns,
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
      // A shell working directory must stay inside the writable workspace.
      sandbox.validateWritePath(resolveInside(workspace, args.cwd));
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

async function runStartHook(
  hooks: HookManager,
  data: { workspace: string; prompt: string },
  signal?: AbortSignal,
): Promise<void> {
  const result = await hooks.run("session_start", data, signal);
  if (signal?.aborted) return;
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

function toolError(call: ProviderToolCall, reason: string) {
  return { content: JSON.stringify({ error: reason, tool: call.name }), error: reason };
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
