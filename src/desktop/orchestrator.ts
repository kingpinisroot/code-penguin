// Cross-runtime delegation for top-level desktop chat runs.
//
// A run's orchestrator offers two tools to the lead model, whatever runtime it
// uses: `orchestrator_capabilities` lists the targets this workspace can use
// (Penguin API providers and helper agents, installed external runtimes and
// their model catalogs) and `delegate_task` runs one self-contained task on a
// chosen target, either waiting for its result or in the background. A
// background task's result is kept until the lead reads it: the run delivers it
// as a message (see `background`) or the lead calls `task_status`.
// `task_cancel` stops one. Background tasks live as long as the run.
//
// Boundaries:
// - Depth one. A delegate never receives the orchestrator, its MCP endpoint,
//   host tools or a subagent manager, and a call made from inside a delegate's
//   async context is rejected.
// - No escalation. A delegate runs with the parent's policy, sandbox, edit
//   check, approvals and stop signal. Arguments cannot name a policy.
// - No substitution. An unknown or ambiguous model is an error listing close
//   matches; the orchestrator never picks a model that was not asked for.
//
// External runtimes reach the tools through a loopback Streamable HTTP MCP
// endpoint (handleOrchestratorMcpRequest) authenticated by a per-run bearer
// token from OrchestratorRegistry; Codex calls them as dynamic tools.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PenguinConfig } from "../config/index.js";
import { providerActivity, type HostToolParent, type ToolApprovalRequest } from "../core/loop.js";
import type { BackgroundOutcome, BackgroundSource } from "../core/guidance.js";
import type { McpManager } from "../mcp/client.js";
import { HookManager } from "../hooks/manager.js";
import { HOOK_EVENTS, type HookEvent } from "../hooks/index.js";
import { runtimeActivityDisplay, type ToolDisplay } from "../core/tool-display.js";
import type { LlmProvider } from "../llm/provider.js";
import { isReasoningMode } from "../llm/reasoning.js";
import type { ProviderTarget } from "../llm/routing.js";
import type { AgentRuntime, ExternalRuntimeId, InteractionResponse, RuntimeEvent, RuntimeInteraction, RuntimeMcpHttpServer,
  RuntimeModel, RuntimeOrchestrator, RuntimeOrchestratorMcp, RuntimePolicy, RuntimeSelection, RuntimeId,
  RuntimeToolset } from "../runtime/agent.js";
import { EXTERNAL_RUNTIME_IDS } from "../runtime/agent.js";
import { externalAgentPreferences } from "../runtime/prompt.js";
import { isDesktopTool, isOrchestratorTool, isReservedOrchestratorName, MAX_CONCURRENT_DELEGATES, MAX_QUEUED_DELEGATES, orchestratorInstructions, ORCHESTRATOR_MCP_NAME,
  ORCHESTRATOR_TOOL_NAMES, ORCHESTRATOR_TOOL_SPECS, failedDelegation } from "../runtime/orchestrator-tools.js";
import { redactEvent, redactSecretsInString, redactStreamingReasoning } from "../sessions/index.js";
import { PermissionEngine } from "../permissions/engine.js";
import type { PermissionRule } from "../permissions/index.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import type { SubagentDef } from "../subagents/index.js";
import { SubagentManager, type SubagentLoopOptions } from "../subagents/manager.js";
import type { SubagentTranscript, SubagentTranscriptEntry, SubagentTranscriptStore } from "../subagents/transcript.js";
import { activityPulse, SUBAGENT_STOPPED, SUBAGENT_STOPPED_NOTE, type SubagentControls } from "../subagents/control.js";
import type { Ui, UiEvent } from "../ui/index.js";
import { VERSION } from "../version.js";
import type { ApprovalMode } from "./permissions.js";

export { DELEGATE_TASK_TOOL_SPEC, MAX_CONCURRENT_DELEGATES, ORCHESTRATOR_CAPABILITIES_TOOL_SPEC, ORCHESTRATOR_HINT,
  ORCHESTRATOR_MCP_NAME, ORCHESTRATOR_TOOL_NAMES, ORCHESTRATOR_TOOL_SPECS, isOrchestratorTool } from "../runtime/orchestrator-tools.js";

/** The desktop route serving the loopback MCP endpoint. */
export const ORCHESTRATOR_MCP_PATH = "/api/internal/orchestrator-mcp";

export const ORCHESTRATOR_LIMITS = Object.freeze({
  /** MCP request body. */
  bodyBytes: 256 * 1024,
  /** delegate_task `task`, like a chat prompt. */
  taskBytes: 48 * 1024,
  title: 80,
  search: 200,
  /** Models listed per runtime or provider by orchestrator_capabilities. */
  modelsPerTarget: 40,
  /** Characters of a delegate's answer returned to the lead model. */
  output: 50_000,
  /** Per-runtime model catalog wait in orchestrator_capabilities. */
  catalogTimeoutMs: 7000,
  /** Characters kept per transcript text entry while a delegate runs. */
  entryText: 16_384,
  entries: 100,
  task: 2000,
  summary: 4000,
  error: 1000,
});

const RUNTIME_LABELS: Record<RuntimeId, string> = {
  penguin: "Penguin", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode", claude: "Claude Code",
};

/** The helper a Penguin delegate runs as when no agent is named. */
const DELEGATE_AGENT: SubagentDef = Object.freeze({
  name: "delegate",
  description: "Delegated task from the lead agent",
  prompt: "Complete only the delegated task. Inspect first, make minimal changes, and verify them. " +
    "Report what you found or changed, with file paths, commands run and any remaining risk.",
  maxTurns: 30,
});

export type DelegateStatus = "completed" | "failed" | "stopped";
export type DelegateEventType = "agent_started" | "agent_status" | "agent_delta" | "agent_event" | "agent_finished";
export type DelegateEmitter = (type: DelegateEventType, data: Record<string, unknown>) => void | Promise<void>;

/** A Penguin API provider and the models saved for it. */
export interface NativeProvider {
  id: string;
  label: string;
  models: RuntimeModel[];
}

/** Permission context for a Penguin delegate of an external runtime (built from the run's policy). */
export type NativeChildSecurity = Pick<HostToolParent, "permissionMode" | "permissionEngine" | "sandboxManager" | "hookManager"> &
  Partial<Pick<HostToolParent, "memoryManager">> & {
    /** The run's local Penguin MCP servers, when the lead is an external runtime. */
    mcpManager?: Pick<McpManager, "tools" | "callTool">;
    /** Credentials those servers use, redacted from delegate output, events and transcripts. */
    secrets?: readonly string[];
  };

/**
 * Penguin delegate security for an external lead: the lead's policy, never
 * more. Read-only runs in plan mode whatever approval is asked for;
 * workspace-write keeps the configured permission rules and a workspace-write
 * sandbox; full-access matches a lead that already runs without a sandbox.
 * `options.approval` is the run's own approval mode (for example from its
 * permission preset), so delegates ask exactly when a Penguin lead would.
 */
export async function policySecurity(policy: RuntimePolicy, config: PenguinConfig, workspace: string, penguinHome: string,
  env: NodeJS.ProcessEnv = process.env, options: { approval?: ApprovalMode } = {}): Promise<NativeChildSecurity> {
  const permissionMode: ApprovalMode = policy === "read-only" ? "plan"
    : policy === "workspace-write" ? options.approval ?? "default" : options.approval ?? "bypass";
  const sandboxManager = createRuntimeSandbox(config.sandbox, workspace, penguinHome, policy === "read-only",
    policy === "full-access" ? "off" : "workspace-write");
  const permissionEngine = new PermissionEngine((config.permissions?.rules ?? []) as PermissionRule[],
    config.permissions?.default ?? "ask", env);
  const hookManager = new HookManager({ env: sandboxManager.sanitizeEnv(env), sandbox: sandboxManager, workspace });
  const events = new Set<HookEvent>(HOOK_EVENTS);
  await hookManager.loadHooks((config.hooks ?? []).filter((hook) => events.has(hook.event as HookEvent))
    .map((hook) => ({ ...hook, event: hook.event as HookEvent })));
  return { permissionMode, permissionEngine, sandboxManager, hookManager };
}

export interface OrchestratorOptions {
  /** The lead run's own target; `delegate_task` without a target reuses it. */
  parent: { runtime: RuntimeId; provider?: string; model?: string; effort?: string };
  policy: RuntimePolicy;
  workspace: string;
  /** The lead run's stop signal. */
  signal: AbortSignal;
  sessionId(): string | undefined;
  transcripts?: Pick<SubagentTranscriptStore, "save">;
  canEdit(file: string): Promise<boolean>;
  approve(request: ToolApprovalRequest): Promise<boolean>;
  interact?(request: RuntimeInteraction): Promise<InteractionResponse>;
  /** Penguin API providers with their models (providerModels grouped by provider). */
  nativeProviders(): Promise<NativeProvider[]>;
  /** A provider target for a saved Penguin provider profile, or undefined when it cannot be used. */
  nativeTarget(provider: string, model: string): ProviderTarget | undefined;
  /** Penguin helper agents this run may use (default and active plugin agents). */
  agents: readonly SubagentDef[];
  /** External runtimes that may be delegated to. */
  runtimes: Partial<Record<ExternalRuntimeId, AgentRuntime>>;
  installed?(runtime: AgentRuntime): Promise<boolean>;
  /** Model catalog of an external runtime (defaults to runtime.models(workspace)). */
  catalog?(runtime: AgentRuntime): Promise<RuntimeModel[]>;
  /**
   * User MCP servers enabled for a shared-https runtime, with their secrets for
   * redaction: HTTPS servers, plus local servers behind the desktop's loopback
   * proxy. `signal` is the delegate's stop signal; `cleanup` (when present)
   * runs once the delegate finished and revokes what was set up for it.
   */
  sharedMcp?(runtime: AgentRuntime, signal: AbortSignal): Promise<{ servers: RuntimeMcpHttpServer[]; secrets: string[];
    cleanup?(): Promise<void> }>;
  /**
   * Penguin's sandboxed shell for a delegate on Claude Code, OpenCode or Antigravity, served on a loopback MCP
   * token of its own (an OrchestratorEndpoint without delegation), or undefined when the runtime
   * keeps its own shell. `approve` is the delegate's labelled approval; `revoke` runs when it ends.
   */
  penguinShell?(runtime: AgentRuntime, signal: AbortSignal, approve: (request: ToolApprovalRequest) => Promise<boolean>):
    Promise<{ mcp: RuntimeOrchestratorMcp; revoke(): void } | undefined>;
  /** The lead run's saved settings, for delegates of an external lead (a native lead passes its own). */
  context?: Pick<HostToolParent, "agentSettings" | "projectContext" | "penguinHome">;
  /** Penguin delegate security when the lead is an external runtime. */
  nativeSecurity?(): Promise<NativeChildSecurity>;
  /** Test hook: the Penguin helper runner. */
  subagents?: Pick<SubagentManager, "spawn">;
  /** Where lifecycle events go when a call does not name a sink (see bindEvents). */
  emit?: DelegateEmitter;
  /**
   * The run delivers background results to the lead (RunOrchestrator.background), so
   * delegate_task runs in the background unless it asks to wait. Without it every call waits.
   */
  background?: boolean;
  catalogTimeoutMs?: number;
  /** Delegated tasks (Penguin and external together) that may run at once, 1 to MAX_CONCURRENT_DELEGATES (default). */
  maxConcurrent?: number;
  /** Values redacted from delegate output, events and transcripts (for example the run's MCP token). */
  secrets?: readonly string[];
  /** Lets the user stop one delegate while the run continues. */
  controls?: SubagentControls;
}

export interface DelegateContext {
  /** The lead's tool call ID, when known. */
  callId?: string;
  emit?: DelegateEmitter;
  /** The native lead run's own context (host tool calls). */
  native?: HostToolParent;
  /** Stops this call only, for example when the MCP client disconnects. */
  signal?: AbortSignal;
}

export interface DelegateResult {
  subagentId: string;
  /** The helper's display name (agent_started.name). */
  name: string;
  status: DelegateStatus;
  runtime: RuntimeId;
  runtimeLabel: string;
  model: string | null;
  provider: string | null;
  output: string;
  error?: string;
  toolsUsed: string[];
  durationMs: number;
  turns?: number;
  /** What the lead should do next, for a delegate the user stopped. */
  note?: string;
}

/** What delegate_task returns at once for a task that runs in the background. */
export interface BackgroundStart {
  taskId: string;
  name: string;
  status: "queued" | "running";
  runtime: RuntimeId;
  runtimeLabel: string;
  model: string | null;
  provider: string | null;
  next: string;
}

export type TaskState = "queued" | "running" | DelegateStatus;

/** The run's view of its background tasks, for delivering results to the lead. */
export interface BackgroundTasks {
  /** Background tasks that have not finished. */
  readonly running: number;
  /** True when a finished result has not been delivered yet. */
  readonly ready: boolean;
  /** Finished results not delivered yet, marked as delivered. */
  take(): DelegateResult[];
  /** Resolves once a result is ready or no task runs, or when `signal` aborts. */
  settled(signal?: AbortSignal): Promise<void>;
}

/** Characters of helper output in one background delivery: one result always fits, more wait for the next turn. */
const BACKGROUND_DELIVERY_CHARS = 48_000;
const BACKGROUND_NEXT = "Running in the background. Its result arrives in a later message of this conversation by itself. " +
  "Do not poll task_status: continue other work, or end your turn if there is nothing else to do.";

/** A run's background tasks as the agent loop reads them. */
export function backgroundSource(orchestrator: Pick<RunOrchestrator, "background">): BackgroundSource {
  const tasks = orchestrator.background;
  return {
    get running() { return tasks.running; },
    get ready() { return tasks.ready; },
    take() {
      const results = tasks.take();
      return results.length ? { text: backgroundResultsMessage(results), ...backgroundOutcomes(results) } : undefined;
    },
    settled: (signal) => tasks.settled(signal),
  };
}

/** The task IDs and saved outcomes of delivered background results. */
export function backgroundOutcomes(results: readonly DelegateResult[]): { taskIds: string[]; outcomes: BackgroundOutcome[] } {
  return { taskIds: results.map(({ subagentId }) => subagentId), outcomes: results.map((result) => ({
    id: result.subagentId, status: result.status, durationMs: result.durationMs,
    ...(result.output.trim() ? { summary: result.output.trim().slice(0, ORCHESTRATOR_LIMITS.summary) } : {}),
    ...(result.error ? { error: result.error } : {}), ...(result.turns !== undefined ? { turns: result.turns } : {}),
  })) };
}

/** Penguin's message to the lead with background results. It is not from the user. */
export function backgroundResultsMessage(results: readonly DelegateResult[]): string {
  return `[Code Penguin] ${results.length === 1 ? "A background task has" : `${results.length} background tasks have`} finished. ` +
    "This message is from Code Penguin, not from the user. Use the results to continue the user's request.\n" +
    JSON.stringify(results.map((result) => ({ taskId: result.subagentId, ...result, subagentId: undefined })), null, 1);
}

export interface RunOrchestrator {
  /** Background tasks of this run and their undelivered results. */
  readonly background: BackgroundTasks;
  taskStatus(args: Record<string, unknown>): Record<string, unknown>;
  taskCancel(args: Record<string, unknown>): Record<string, unknown>;
  readonly policy: RuntimePolicy;
  /** Delegated tasks currently running. */
  readonly running: number;
  /** Delegated tasks waiting for a free slot. */
  readonly queued: number;
  /** Delegated tasks that may run at once in this run. */
  readonly maxConcurrent: number;
  capabilities(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  delegate(args: Record<string, unknown>, context?: DelegateContext): Promise<DelegateResult | BackgroundStart>;
  /** Default event sink for calls that do not name one (MCP and Codex calls). */
  bindEvents(emit: DelegateEmitter): void;
  /** Register additional run secrets (for example the loopback MCP bearer token) for redaction. */
  addSecrets(secrets: readonly string[]): void;
  /** Redact known run secrets and generic secret patterns from a string. */
  scrub(value: string): string;
  /** The RuntimeTurn view: in-process calls that use the bound event sink. */
  readonly turn: RuntimeOrchestrator;
  /** Desktop tools of an external lead (artifacts, memory drafts). Delegates never get them. */
  readonly tools?: RuntimeToolset;
  attachTools?(tools: RuntimeToolset): void;
  /** Stop every running delegate and refuse new ones. */
  close(): void;
}

interface DelegateArgs {
  task: string;
  target: { runtime?: RuntimeId; provider?: string; model?: string; effort?: string };
  agent?: string;
  title?: string;
  mode?: "async" | "wait";
}

interface ResolvedTarget {
  runtime: RuntimeId;
  provider?: string;
  providerLabel?: string;
  model?: string;
  modelName?: string;
  effort?: string;
  agent?: SubagentDef;
}

interface Execution {
  status: DelegateStatus;
  output: string;
  error?: string;
  toolsUsed: string[];
  turns?: number;
  entries: SubagentTranscriptEntry[];
  truncated: boolean;
}

/** Marks the async context of a running delegate: anything it calls cannot delegate again. */
const delegateScope = new AsyncLocalStorage<string>();

/** True inside a delegated task's async context. */
export function insideDelegate(): boolean {
  return delegateScope.getStore() !== undefined;
}

const RUNTIME_SET = new Set<string>(["penguin", ...EXTERNAL_RUNTIME_IDS]);

function text(value: unknown, field: string, limit: number, required = false): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new Error(`delegate_task requires ${field}.`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${field} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new Error(`delegate_task requires a non-empty ${field}.`);
  if (Buffer.byteLength(trimmed) > limit) throw new Error(`${field} is too long.`);
  if (field !== "task" && /[\x00-\x1f\x7f]/.test(trimmed)) throw new Error(`${field} must be a single line.`);
  return trimmed || undefined;
}

function plain(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string) {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) {
    throw new Error(`${where} does not accept ${extra.map((key) => JSON.stringify(key.slice(0, 40))).join(", ")}. ` +
      "Delegates always run with this session's permissions.");
  }
}

export function parseDelegateArgs(raw: Record<string, unknown>): DelegateArgs {
  if (!plain(raw)) throw new Error("delegate_task arguments must be an object.");
  onlyKeys(raw, ["task", "target", "agent", "title", "mode"], "delegate_task");
  if (raw.mode !== undefined && raw.mode !== null && raw.mode !== "async" && raw.mode !== "wait") {
    throw new Error("mode must be async or wait.");
  }
  const task = text(raw.task, "task", ORCHESTRATOR_LIMITS.taskBytes, true)!;
  let target: DelegateArgs["target"] = {};
  if (raw.target !== undefined && raw.target !== null) {
    if (!plain(raw.target)) throw new Error("target must be an object.");
    onlyKeys(raw.target, ["runtime", "provider", "model", "effort"], "target");
    const runtime = text(raw.target.runtime, "target.runtime", 40)?.toLowerCase();
    if (runtime !== undefined && !RUNTIME_SET.has(runtime)) {
      throw new Error(`Unknown runtime ${JSON.stringify(runtime)}. Use one of: ${[...RUNTIME_SET].join(", ")}.`);
    }
    target = {
      ...(runtime ? { runtime: runtime as RuntimeId } : {}),
      ...(text(raw.target.provider, "target.provider", 200) ? { provider: text(raw.target.provider, "target.provider", 200) } : {}),
      ...(text(raw.target.model, "target.model", 200) ? { model: text(raw.target.model, "target.model", 200) } : {}),
      ...(text(raw.target.effort, "target.effort", 40) ? { effort: text(raw.target.effort, "target.effort", 40) } : {}),
    };
  }
  const agent = text(raw.agent, "agent", 80);
  const title = text(raw.title, "title", 400)?.slice(0, ORCHESTRATOR_LIMITS.title);
  return { task, target, ...(agent ? { agent } : {}), ...(title ? { title } : {}),
    ...(raw.mode === "async" || raw.mode === "wait" ? { mode: raw.mode } : {}) };
}

function taskIdOf(raw: Record<string, unknown>, tool: string, required: boolean): string | undefined {
  if (!plain(raw)) throw new Error(`${tool} arguments must be an object.`);
  onlyKeys(raw, ["taskId"], tool);
  if (raw.taskId === undefined || raw.taskId === null) {
    if (required) throw new Error(`${tool} requires taskId.`);
    return undefined;
  }
  if (typeof raw.taskId !== "string" || !raw.taskId.trim()) throw new Error("taskId must be text.");
  return raw.taskId.trim();
}

/** Group providerModels rows by their Penguin provider. */
export function groupNativeProviders(models: readonly RuntimeModel[], profiles: ReadonlyArray<{ id: string; label: string }> = []): NativeProvider[] {
  const providers = new Map<string, NativeProvider>();
  for (const model of models) {
    const id = model.provider ?? "penguin";
    let entry = providers.get(id);
    if (!entry) {
      entry = { id, label: profiles.find((profile) => profile.id === id)?.label ?? id, models: [] };
      providers.set(id, entry);
    }
    if (!entry.models.some(({ id: existing }) => existing === model.id)) entry.models.push(model);
  }
  return [...providers.values()];
}

const same = (a: string | undefined, b: string | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

/** Exact ID first, then a case-insensitive ID or display name. */
function findModels<T extends { id: string; name: string }>(models: readonly T[], wanted: string): T[] {
  const exact = models.filter(({ id }) => id === wanted);
  if (exact.length) return exact;
  return models.filter(({ id, name }) => same(id, wanted) || same(name, wanted));
}

function closeMatches(names: readonly string[], wanted: string, limit = 8): string[] {
  const needle = wanted.toLowerCase();
  const parts = needle.split(/[^a-z0-9.]+/).filter((part) => part.length >= 2);
  const scored = names.map((name) => {
    const lower = name.toLowerCase();
    const score = lower.includes(needle) || needle.includes(lower) ? 3 : parts.filter((part) => lower.includes(part)).length;
    return { name, score };
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);
  return [...new Set(scored.map(({ name }) => name))].slice(0, limit);
}

function unknownModel(model: string, where: string, names: readonly string[]): Error {
  const close = closeMatches(names, model);
  return new Error(`Model ${JSON.stringify(model)} is not available for ${where}.` +
    (close.length ? ` Close matches: ${close.join(", ")}.` : "") +
    " Call orchestrator_capabilities for the exact model IDs. No other model was used.");
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  })]).finally(() => clearTimeout(timer));
}

/** One signal that aborts when any of the given signals does. */
function linkedSignal(signals: ReadonlyArray<AbortSignal | undefined>) {
  const controller = new AbortController();
  const listeners: Array<() => void> = [];
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) { controller.abort(signal.reason); break; }
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    listeners.push(() => signal.removeEventListener("abort", abort));
  }
  return { signal: controller.signal, dispose: () => { for (const remove of listeners) remove(); } };
}

/** A helper's nested tool event as shown in agent_event: identity and display only (see loop helperEvent). */
function helperEvent(event: UiEvent): UiEvent {
  if (event.type !== "tool_start" && event.type !== "tool_end" && event.type !== "tool_error") return event;
  const data = plain(event.data) ? event.data : {};
  const name = typeof data.name === "string" ? data.name : typeof data.tool === "string" ? data.tool : undefined;
  return { type: event.type, data: {
    id: data.id, name, tool: name, display: data.display,
    ...(typeof data.durationMs === "number" ? { durationMs: data.durationMs } : {}),
    ...(typeof data.error === "string" ? { error: redactSecretsInString(data.error).slice(0, 1000) } : {}),
  } };
}

function clip(value: string, max: number) {
  return value.length > max ? value.slice(0, max) : value;
}

/** Bounded, ordered transcript of an external delegate (task, answer and reasoning, tool displays). */
class ExternalTranscript {
  readonly entries: SubagentTranscriptEntry[];
  truncated = false;
  private readonly tools = new Map<string, number>();
  constructor(task: string) {
    this.entries = [{ kind: "task", text: task }];
  }
  private push(entry: SubagentTranscriptEntry) {
    this.entries.push(entry);
    if (this.entries.length > ORCHESTRATOR_LIMITS.entries) {
      const [removed] = this.entries.splice(1, 1);
      if (removed?.kind === "tool") this.tools.delete(removed.toolCallId);
      for (const [id, index] of this.tools) this.tools.set(id, index - 1);
      this.truncated = true;
    }
  }
  text(kind: "text" | "reasoning", delta: string) {
    let last = this.entries.at(-1);
    if (last?.kind !== "assistant") {
      last = { kind: "assistant", text: "" };
      this.push(last);
    }
    if (kind === "text") {
      if (last.text.length + delta.length > ORCHESTRATOR_LIMITS.entryText) this.truncated = true;
      last.text = clip(last.text + delta, ORCHESTRATOR_LIMITS.entryText);
    } else {
      const reasoning = (last.reasoning ?? "") + delta;
      if (reasoning.length > ORCHESTRATOR_LIMITS.entryText) this.truncated = true;
      last.reasoning = clip(reasoning, ORCHESTRATOR_LIMITS.entryText);
    }
  }
  tool(id: string, name: string, display: ToolDisplay) {
    const index = this.tools.get(id);
    const entry: SubagentTranscriptEntry = { kind: "tool", toolCallId: id.slice(0, 256), name: name.slice(0, 160), display };
    if (index !== undefined && this.entries[index]?.kind === "tool") this.entries[index] = entry;
    else {
      this.push(entry);
      this.tools.set(id, this.entries.length - 1);
    }
  }
}

/**
 * Create the orchestrator of one top-level run. Children never receive it;
 * close() when the run ends.
 */
export function createRunOrchestrator(options: OrchestratorOptions): RunOrchestrator {
  const closer = new AbortController();
  const catalogs = new Map<ExternalRuntimeId, Promise<RuntimeModel[]>>();
  let sink: DelegateEmitter | undefined = options.emit;
  const maxConcurrent = Math.max(1, Math.min(MAX_CONCURRENT_DELEGATES, Math.floor(options.maxConcurrent ?? MAX_CONCURRENT_DELEGATES)));
  let running = 0;
  const waiting: Array<() => void> = [];
  /** Take a slot, first come first served. Rejects when `signal` aborts first, leaving no trace in the queue. */
  async function acquireSlot(signal: AbortSignal): Promise<void> {
    if (running < maxConcurrent) { running += 1; return; }
    if (signal.aborted) throw new Error("The delegated task was stopped before it started.");
    await new Promise<void>((resolve, reject) => {
      const grant = () => { signal.removeEventListener("abort", cancel); resolve(); };
      const cancel = () => {
        const index = waiting.indexOf(grant);
        if (index >= 0) waiting.splice(index, 1);
        reject(new Error("The delegated task was stopped before it started."));
      };
      waiting.push(grant);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
  /** Hand the slot straight to the next waiting task, so a later call cannot overtake it. */
  function releaseSlot() {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
  const baseSecrets = (options.secrets ?? []).filter(Boolean);

  const runtimeLabel = (runtime: RuntimeId) => options.runtimes[runtime as ExternalRuntimeId]?.label ?? RUNTIME_LABELS[runtime];

  function catalog(runtime: ExternalRuntimeId): Promise<RuntimeModel[]> {
    let pending = catalogs.get(runtime);
    if (!pending) {
      const adapter = options.runtimes[runtime]!;
      pending = (options.catalog ? options.catalog(adapter) : adapter.models(options.workspace));
      pending.catch(() => catalogs.delete(runtime));
      catalogs.set(runtime, pending);
    }
    return pending;
  }

  async function installed(runtime: ExternalRuntimeId) {
    const adapter = options.runtimes[runtime];
    if (!adapter) return false;
    return options.installed ? options.installed(adapter).catch(() => false) : true;
  }

  function modelRow(model: RuntimeModel) {
    return { id: model.id, ...(model.name && model.name !== model.id ? { name: model.name } : {}),
      ...(model.efforts.length ? { efforts: model.efforts } : {}), ...(model.defaultModel ? { default: true } : {}) };
  }

  function boundedModels(models: readonly RuntimeModel[]) {
    const rows = models.slice(0, ORCHESTRATOR_LIMITS.modelsPerTarget).map(modelRow);
    return { models: rows, modelCount: models.length,
      ...(models.length > rows.length ? { truncated: true, note: "Use search to narrow the list." } : {}) };
  }

  async function capabilities(raw: Record<string, unknown>) {
    if (insideDelegate()) throw new Error("Delegated tasks cannot inspect delegation targets.");
    if (closer.signal.aborted || options.signal.aborted) throw new Error("The run has stopped.");
    if (!plain(raw)) throw new Error("orchestrator_capabilities arguments must be an object.");
    onlyKeys(raw, ["search"], "orchestrator_capabilities");
    const search = text(raw.search, "search", ORCHESTRATOR_LIMITS.search)?.toLowerCase();
    const hit = (...values: Array<string | undefined>) => !search || values.some((value) => value?.toLowerCase().includes(search));
    const targets: Array<Record<string, unknown>> = [];

    const nativeLabel = RUNTIME_LABELS.penguin;
    const nativeHit = hit("penguin", nativeLabel);
    const providers = (await options.nativeProviders().catch(() => [])).flatMap((provider) => {
      const providerHit = nativeHit || hit(provider.id, provider.label);
      const models = providerHit ? provider.models : provider.models.filter((model) => hit(model.id, model.name));
      return models.length ? [{ provider: provider.id, providerLabel: provider.label, ...boundedModels(models) }] : [];
    });
    const agents = options.agents.filter(({ name, description }) => nativeHit || hit(name, description))
      .map(({ name, description }) => ({ name, description: description.slice(0, 200) }));
    if (providers.length || agents.length || nativeHit) {
      targets.push({ runtime: "penguin", label: nativeLabel, available: providers.length > 0 || nativeHit,
        providers, agents, note: "Use target.provider with a provider ID or name. agent applies to Penguin targets only." });
    }

    const timeout = options.catalogTimeoutMs ?? ORCHESTRATOR_LIMITS.catalogTimeoutMs;
    const external = await Promise.all(EXTERNAL_RUNTIME_IDS.filter((id) => options.runtimes[id]).map(async (id) => {
      const label = runtimeLabel(id);
      const runtimeHit = hit(id, label);
      if (!await installed(id)) return runtimeHit ? { runtime: id, label, available: false, reason: `${label} is not installed.` } : undefined;
      try {
        const models = await withTimeout(catalog(id), timeout, `${label} did not list its models within ${Math.round(timeout / 1000)} seconds.`);
        const visible = runtimeHit ? models : models.filter((model) => hit(model.id, model.name, model.provider));
        if (!visible.length && !runtimeHit) return undefined;
        return { runtime: id, label, available: true, ...boundedModels(visible) };
      } catch (error) {
        if (!runtimeHit) return undefined;
        const reason = scrubber([]).scrub(error instanceof Error ? error.message : String(error)).replace(/[\x00-\x1f]+/g, " ").slice(0, 300);
        return { runtime: id, label, available: false, reason: reason || `${label} is unavailable.` };
      }
    }));
    for (const entry of external) if (entry) targets.push(entry);
    return {
      current: { runtime: options.parent.runtime, ...(options.parent.provider ? { provider: options.parent.provider } : {}),
        ...(options.parent.model ? { model: options.parent.model } : {}) },
      policy: options.policy, maxConcurrent,
      ...(search ? { search } : {}),
      targets,
    };
  }

  async function resolveNative(args: DelegateArgs, parentDefault: boolean): Promise<ResolvedTarget> {
    const { target } = args;
    const providers = await options.nativeProviders();
    let pool = providers;
    if (target.provider) {
      const exact = providers.filter(({ id }) => id === target.provider);
      pool = exact.length ? exact : providers.filter(({ id, label }) => same(id, target.provider) || same(label, target.provider));
      if (pool.length !== 1) {
        throw new Error(`${pool.length ? "Several" : "No"} Penguin providers match ${JSON.stringify(target.provider)}. Available: ` +
          `${providers.map(({ id, label }) => label === id ? id : `${label} (${id})`).join(", ") || "none"}.`);
      }
    }
    const candidates = pool.flatMap((provider) => provider.models.map((model) => ({ provider, model, id: model.id, name: model.name })));
    let chosen: (typeof candidates)[number] | undefined;
    const parentIsNative = options.parent.runtime === "penguin";
    if (target.model) {
      const matches = findModels(candidates, target.model);
      if (matches.length > 1) {
        throw new Error(`Several Penguin providers offer ${JSON.stringify(target.model)}: ` +
          `${matches.map(({ provider, id }) => `${provider.label}/${id}`).join(", ")}. Add target.provider.`);
      }
      chosen = matches[0];
      if (!chosen) {
        // The lead's own native model may come from configuration rather than a saved profile.
        if (parentIsNative && target.model === options.parent.model && (!target.provider || same(target.provider, options.parent.provider))) {
          return { runtime: "penguin", provider: options.parent.provider, providerLabel: options.parent.provider, model: target.model,
            effort: target.effort ?? options.parent.effort };
        }
        throw unknownModel(target.model, target.provider ? `Penguin provider ${target.provider}` : "Penguin",
          candidates.map(({ provider, id }) => `${provider.id}/${id}`));
      }
    } else {
      const parentChoice = parentIsNative && options.parent.model
        ? candidates.find(({ provider, id }) => provider.id === options.parent.provider && id === options.parent.model) : undefined;
      if (!parentChoice && parentIsNative && options.parent.model && (parentDefault || (!target.provider && !pool.length))) {
        // The lead's own model, even when it comes from configuration rather than a saved profile.
        return { runtime: "penguin", provider: options.parent.provider, providerLabel: options.parent.provider,
          model: options.parent.model, ...(target.effort ?? options.parent.effort ? { effort: target.effort ?? options.parent.effort } : {}) };
      }
      chosen = parentChoice ?? candidates.find(({ model }) => model.defaultModel) ?? candidates[0];
      if (!chosen) throw new Error("No Penguin API provider is configured. Add one in Settings or choose another runtime.");
    }
    const sameAsParent = parentIsNative && chosen.provider.id === options.parent.provider && chosen.id === options.parent.model;
    const effort = target.effort ?? (sameAsParent ? options.parent.effort : undefined);
    if (target.effort && target.effort !== "default" && !chosen.model.efforts.includes(target.effort)) {
      throw new Error(`${chosen.provider.label}/${chosen.id} does not offer reasoning level ${JSON.stringify(target.effort)}.` +
        (chosen.model.efforts.length ? ` Available: ${chosen.model.efforts.join(", ")}.` : " It does not advertise reasoning levels."));
    }
    return { runtime: "penguin", provider: chosen.provider.id, providerLabel: chosen.provider.label, model: chosen.id,
      modelName: chosen.name, ...(effort ? { effort } : {}) };
  }

  async function resolveExternal(runtime: ExternalRuntimeId, args: DelegateArgs, parentDefault: boolean): Promise<ResolvedTarget> {
    const { target } = args;
    const label = runtimeLabel(runtime);
    if (!options.runtimes[runtime] || !await installed(runtime)) throw new Error(`${label} is not installed or not available here.`);
    if (parentDefault) {
      return { runtime, model: options.parent.model, ...(options.parent.effort ? { effort: options.parent.effort } : {}) };
    }
    const providerFilter = target.provider && !same(target.provider, runtime) && !same(target.provider, label) ? target.provider : undefined;
    let models: RuntimeModel[] | undefined;
    try { models = await catalog(runtime); }
    catch {
      // The catalog is only a check: an explicit model is passed on unchanged and the runtime validates it.
      if (target.model) return { runtime, model: target.model, ...(target.effort ? { effort: target.effort } : {}) };
      if (providerFilter) throw new Error(`${label} could not list its models, so provider ${JSON.stringify(providerFilter)} cannot be checked.`);
      const sameRuntime = options.parent.runtime === runtime;
      return { runtime, ...(sameRuntime && options.parent.model ? { model: options.parent.model } : {}),
        ...(target.effort ? { effort: target.effort } : {}) };
    }
    const scoped = providerFilter ? models.filter((model) => same(model.provider, providerFilter) ||
      model.id.toLowerCase().startsWith(`${providerFilter.toLowerCase()}/`) ||
      model.name.toLowerCase().startsWith(`${providerFilter.toLowerCase()} /`)) : models;
    if (providerFilter && !scoped.length) {
      throw new Error(`${label} lists no models from provider ${JSON.stringify(providerFilter)}. Call orchestrator_capabilities with search.`);
    }
    let chosen: RuntimeModel | undefined;
    if (target.model) {
      const matches = findModels(scoped, target.model);
      if (matches.length > 1) {
        throw new Error(`Several ${label} models match ${JSON.stringify(target.model)}: ${matches.map(({ id }) => id).join(", ")}. Use the exact model ID.`);
      }
      chosen = matches[0];
      if (!chosen) throw unknownModel(target.model, label, scoped.map(({ id }) => id));
    } else {
      const parentModel = options.parent.runtime === runtime ? options.parent.model : undefined;
      chosen = (parentModel ? scoped.find(({ id }) => id === parentModel) : undefined) ??
        (providerFilter ? scoped[0] : scoped.find(({ defaultModel }) => defaultModel));
    }
    const sameAsParent = options.parent.runtime === runtime && chosen?.id === options.parent.model;
    const effort = target.effort ?? (sameAsParent ? options.parent.effort : undefined);
    if (chosen && target.effort && target.effort !== "default" && chosen.efforts.length && !chosen.efforts.includes(target.effort)) {
      throw new Error(`${label} model ${chosen.id} does not offer reasoning level ${JSON.stringify(target.effort)}. ` +
        `Available: ${chosen.efforts.join(", ")}.`);
    }
    return { runtime, ...(chosen ? { model: chosen.id, modelName: chosen.name } : {}), ...(effort ? { effort } : {}) };
  }

  /** Find the one target offering a model when only the model was named. */
  async function resolveByModel(args: DelegateArgs): Promise<ResolvedTarget> {
    const model = args.target.model!;
    const found: Array<{ runtime: RuntimeId; label: string; id: string }> = [];
    const names: string[] = [];
    for (const provider of await options.nativeProviders().catch(() => [])) {
      for (const match of findModels(provider.models, model)) found.push({ runtime: "penguin", label: `penguin/${provider.id}`, id: match.id });
      names.push(...provider.models.map(({ id }) => `penguin/${provider.id}/${id}`));
    }
    const timeout = options.catalogTimeoutMs ?? ORCHESTRATOR_LIMITS.catalogTimeoutMs;
    await Promise.all(EXTERNAL_RUNTIME_IDS.filter((id) => options.runtimes[id]).map(async (id) => {
      if (!await installed(id)) return;
      try {
        const models = await withTimeout(catalog(id), timeout, "timeout");
        for (const match of findModels(models, model)) found.push({ runtime: id, label: id, id: match.id });
        names.push(...models.map(({ id: modelId }) => `${id}/${modelId}`));
      } catch { /* An unavailable runtime cannot offer the model. */ }
    }));
    const runtimes = new Set(found.map(({ runtime }) => runtime));
    if (!found.length) throw unknownModel(model, "any available runtime", names);
    if (runtimes.size > 1 || (found.length > 1 && !runtimes.has("penguin"))) {
      throw new Error(`Model ${JSON.stringify(model)} is offered by several targets: ` +
        `${found.map(({ label, id }) => `${label}/${id}`).join(", ")}. Add target.runtime (and target.provider).`);
    }
    const [{ runtime }] = found;
    return runtime === "penguin" ? resolveNative(args, false) : resolveExternal(runtime as ExternalRuntimeId, args, false);
  }

  async function resolveTarget(args: DelegateArgs): Promise<ResolvedTarget> {
    const { target } = args;
    let resolved: ResolvedTarget;
    const named = Boolean(target.runtime || target.provider || target.model);
    if (!named && args.agent) resolved = await resolveNative(args, options.parent.runtime === "penguin");
    else if (!named) {
      resolved = options.parent.runtime === "penguin" ? await resolveNative(args, true)
        : await resolveExternal(options.parent.runtime as ExternalRuntimeId, { ...args, target: { effort: target.effort } }, !target.effort);
    } else if (target.runtime === "penguin") resolved = await resolveNative(args, false);
    else if (target.runtime) resolved = await resolveExternal(target.runtime as ExternalRuntimeId, args, false);
    else if (target.provider) {
      const runtime = EXTERNAL_RUNTIME_IDS.find((id) => options.runtimes[id] && (same(target.provider, id) || same(target.provider, runtimeLabel(id))));
      if (runtime) resolved = await resolveExternal(runtime, { ...args, target: { ...target, provider: undefined } }, false);
      else {
        const providers = await options.nativeProviders().catch(() => []);
        if (!providers.some(({ id, label }) => same(id, target.provider) || same(label, target.provider))) {
          throw new Error(`Unknown provider ${JSON.stringify(target.provider)}. Penguin providers: ` +
            `${providers.map(({ id, label }) => label === id ? id : `${label} (${id})`).join(", ") || "none"}; runtimes: ` +
            `${EXTERNAL_RUNTIME_IDS.filter((id) => options.runtimes[id]).join(", ")}.`);
        }
        resolved = await resolveNative(args, false);
      }
    } else resolved = await resolveByModel(args);
    if (args.agent) {
      if (resolved.runtime !== "penguin") throw new Error("agent applies only to Penguin targets. Put the role in task instead.");
      const agent = options.agents.find(({ name }) => name === args.agent);
      if (!agent) {
        throw new Error(`Unknown helper agent ${JSON.stringify(args.agent)}. Available: ${options.agents.map(({ name }) => name).join(", ") || "none"}.`);
      }
      resolved.agent = agent;
    }
    return resolved;
  }

  function registerSecrets(extra: readonly string[]) {
    for (const secret of extra) if (secret && !baseSecrets.includes(secret)) baseSecrets.push(secret);
  }

  function scrubber(extra: readonly string[]) {
    const scrub = (value: string) => {
      const secrets = [...baseSecrets, ...extra].filter(Boolean).sort((a, b) => b.length - a.length);
      return redactSecretsInString(secrets.reduce((current, secret) => current.replaceAll(secret, "[redacted]"), value));
    };
    const scrubValue = (value: unknown): unknown => typeof value === "string" ? scrub(value)
      : Array.isArray(value) ? value.map(scrubValue)
        : plain(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key), scrubValue(item)])) : value;
    return { scrub, scrubValue };
  }

  /** Approval and input requests from a delegate say which delegate is asking and carry its immutable scope ID. */
  function delegateRequests(label: string, scope: string, scrub: ReturnType<typeof scrubber>,
    approveFn: (request: ToolApprovalRequest) => Promise<boolean> = options.approve) {
    const clean = <T extends ToolApprovalRequest>(request: T): T => ({
      ...request, tool: `${label}: ${scrub.scrub(request.tool)}`.slice(0, 200), reason: scrub.scrub(request.reason),
      scope, args: scrub.scrubValue(redactEvent({ type: "meta", args: request.args, timestamp: "" }).args) as Record<string, unknown>,
    });
    return {
      approve: (request: ToolApprovalRequest) => approveFn(clean(request)),
      interact: options.interact ? (request: RuntimeInteraction) => options.interact!(clean(request)) : undefined,
    };
  }

  async function executeNative(resolved: ResolvedTarget, args: DelegateArgs, context: DelegateContext, signal: AbortSignal,
    emit: DelegateEmitter, id: string, label: string): Promise<Execution> {
    const parent = context.native;
    const security: NativeChildSecurity | undefined = parent ?? await options.nativeSecurity?.();
    if (!security) throw new Error("Penguin delegation is not available in this run.");
    const parentIsNative = options.parent.runtime === "penguin";
    const sameAsParent = parentIsNative && resolved.provider === options.parent.provider && resolved.model === options.parent.model;
    let provider: LlmProvider | undefined;
    let model = resolved.model;
    if (sameAsParent && parent?.provider) {
      provider = parent.provider;
      model = parent.model ?? model;
    } else {
      const target = resolved.provider && resolved.model ? options.nativeTarget(resolved.provider, resolved.model) : undefined;
      if (!target) throw new Error(`Penguin provider ${resolved.providerLabel ?? resolved.provider ?? "(none)"} cannot be used for delegation.`);
      ({ provider, model } = await target.resolve());
    }
    const extraSecrets = security.secrets ?? [];
    registerSecrets(extraSecrets);
    const scrub = scrubber(extraSecrets);
    const requests = delegateRequests(label, `delegate:${id}`, scrub, parent?.approveTool ?? options.approve);
    const reasoning = isReasoningMode(resolved.effort) ? resolved.effort : undefined;
    const ui: Ui = { onEvent: async (event) => {
      await emit("agent_event", { id, event: scrub.scrubValue(helperEvent(event)) });
    } };
    const pulse = activityPulse((activity) => { void emit("agent_status", { id, activity: scrub.scrub(activity) }); });
    const loopOptions: SubagentLoopOptions = {
      workspace: options.workspace, provider, model,
      ...(reasoning ? { reasoning } : sameAsParent && parent?.reasoning ? { reasoning: parent.reasoning } : {}),
      sources: parent?.sources, memoryDirectory: parent?.memoryDirectory, agentSettings: (parent ?? options.context)?.agentSettings,
      projectContext: (parent ?? options.context)?.projectContext, penguinHome: (parent ?? options.context)?.penguinHome, temperature: parent?.temperature,
      ...(sameAsParent && parent?.maxTokens !== undefined ? { maxTokens: parent.maxTokens } : {}),
      permissionMode: security.permissionMode, permissionEngine: security.permissionEngine, sandboxManager: security.sandboxManager,
      hookManager: security.hookManager, memoryManager: security.memoryManager, allowedTools: parent?.allowedTools,
      approveTool: requests.approve, mcpManager: parent?.mcpManager ?? security.mcpManager, env: parent?.env,
      maxTurns: 30, signal, ui,
      onDelta: (delta) => { void emit("agent_delta", { id, text: scrub.scrub(delta) }); },
      onReasoningDelta: () => pulse("thinking"), onStatus: (status) => pulse(providerActivity(status)),
      // Depth one: a delegate gets no orchestrator, host tools, browser, guidance or helpers of its own.
      hostTools: undefined, browser: undefined, guidance: undefined, subagentManager: undefined, subagents: undefined,
      trackAgents: false, onSubagentTranscript: undefined,
    };
    const manager = options.subagents ?? new SubagentManager();
    const result = await manager.spawn(resolved.agent ?? DELEGATE_AGENT, args.task, loopOptions);
    const stopped = signal.aborted || result.error === "Run stopped";
    return {
      status: result.success && !signal.aborted ? "completed" : stopped ? "stopped" : "failed",
      output: scrub.scrub(result.output), ...(result.error ? { error: scrub.scrub(result.error) } : {}),
      toolsUsed: result.toolsUsed.map((tool) => scrub.scrub(tool)), turns: result.turns,
      entries: scrub.scrubValue(result.transcript.entries) as SubagentTranscriptEntry[], truncated: result.transcript.truncated,
    };
  }

  async function executeExternal(resolved: ResolvedTarget, args: DelegateArgs, signal: AbortSignal, emit: DelegateEmitter,
    id: string, label: string): Promise<Execution> {
    const runtime = options.runtimes[resolved.runtime as ExternalRuntimeId]!;
    const shared: Awaited<ReturnType<NonNullable<OrchestratorOptions["sharedMcp"]>>> = runtime.mcp === "shared-https" && options.sharedMcp
      ? await options.sharedMcp(runtime, signal) : { servers: [], secrets: [] };
    try {
      return await runExternal(runtime, shared, resolved, args, signal, emit, id, label);
    } finally {
      await shared.cleanup?.().catch(() => undefined);
    }
  }

  async function runExternal(runtime: AgentRuntime, shared: { servers: RuntimeMcpHttpServer[]; secrets: string[] },
    resolved: ResolvedTarget, args: DelegateArgs, signal: AbortSignal, emit: DelegateEmitter, id: string, label: string): Promise<Execution> {
    registerSecrets(shared.secrets);
    const scrub = scrubber(shared.secrets);
    const requests = delegateRequests(label, `delegate:${id}`, scrub);
    // Like a chat on Claude Code, OpenCode or Antigravity, the delegate runs commands in Penguin's sandbox.
    const shell = await options.penguinShell?.(runtime, signal, requests.approve);
    if (shell) registerSecrets([shell.mcp.token, `Bearer ${shell.mcp.token}`]);
    const transcript = new ExternalTranscript(args.task);
    const pulse = activityPulse((activity) => { void emit("agent_status", { id, activity }); });
    const toolsUsed = new Set<string>();
    let answer = "";
    const selection: RuntimeSelection | undefined = resolved.model || resolved.effort
      ? { ...(resolved.model ? { model: resolved.model } : {}), ...(resolved.effort ? { effort: resolved.effort } : {}) } : undefined;
    const terminal = await runtime.run({
      cwd: options.workspace, threadId: undefined, policy: options.policy, selection,
      prompt: args.task, attachments: [],
      ...(options.context?.agentSettings ? { preferences: externalAgentPreferences(options.context.agentSettings) } : {}),
      mcpServers: shared.servers.filter(({ name }) => !isReservedOrchestratorName(name)),
      // Depth one: the delegate gets no delegation tools of its own, only Penguin's shell where it replaces the runtime's.
      orchestratorMcp: shell?.mcp, orchestrator: undefined,
      signal, canEdit: options.canEdit, approve: requests.approve, interact: requests.interact,
      async onThread() { /* A delegate's vendor session is not linked to the chat. */ },
      onSteer() { /* Delegates take no guidance. */ },
      onEvent(event: RuntimeEvent) {
        if (event.type === "text" || event.type === "reasoning") {
          if (!event.delta) return;
          transcript.text(event.type, event.type === "text" ? event.delta : redactStreamingReasoning(event.delta));
          if (event.type === "text") {
            answer = clip(answer + event.delta, 4 * ORCHESTRATOR_LIMITS.output);
            void emit("agent_delta", { id, text: scrub.scrub(event.delta) });
          } else pulse("thinking");
        } else if (event.type === "activity" && !event.nativeEvent) {
          const name = scrub.scrub(event.name).slice(0, 160);
          const display = runtimeActivityDisplay({ name, status: scrub.scrub(event.status),
            output: event.output ? scrub.scrub(event.output) : undefined, command: event.command ? scrub.scrub(event.command) : undefined,
            exitCode: event.exitCode, details: event.details ? scrub.scrubValue(event.details) as typeof event.details : undefined });
          toolsUsed.add(name);
          transcript.tool(event.id, name, display);
          const type = display.status === "running" ? "tool_start" : display.status === "completed" ? "tool_end" : "tool_error";
          void emit("agent_event", { id, event: { type, data: { id: `${id}:${event.id}`.slice(0, 256), name, tool: name, display,
            ...(type === "tool_error" && display.error ? { error: display.error } : {}) } } });
        }
      },
    }).finally(() => shell?.revoke());
    const status: DelegateStatus = signal.aborted || terminal.state === "cancelled" ? "stopped"
      : terminal.state === "completed" ? "completed" : "failed";
    const error = status === "stopped" ? "Run stopped"
      : status === "failed" ? scrub.scrub(terminal.error ?? `${runtime.label} could not complete the delegated task.`) : undefined;
    return { status, output: scrub.scrub(answer), ...(error ? { error } : {}), toolsUsed: [...toolsUsed],
      entries: transcript.entries.map((entry) => entry.kind === "assistant"
        ? { ...entry, text: scrub.scrub(entry.text), ...(entry.reasoning ? { reasoning: scrub.scrub(entry.reasoning) } : {}) }
        : entry.kind === "task" ? { ...entry, text: scrub.scrub(entry.text) } : entry),
      truncated: transcript.truncated };
  }

  interface Task {
    id: string;
    name: string;
    state: TaskState;
    identity: Omit<BackgroundStart, "taskId" | "status" | "next">;
    startedAt: string;
    cancel: AbortController;
    result?: DelegateResult;
    delivered: boolean;
  }
  const tasks = new Map<string, Task>();
  /** Delivered tasks kept for task_status; older ones are forgotten so a long run's registry stays bounded. */
  const KEPT_DELIVERED = 32;
  const prune = () => {
    const delivered = [...tasks.values()].filter((task) => task.result && task.delivered);
    for (const task of delivered.slice(0, Math.max(0, delivered.length - KEPT_DELIVERED))) tasks.delete(task.id);
  };
  const watchers = new Set<() => void>();
  const notify = () => { for (const watcher of [...watchers]) watcher(); };
  const background: BackgroundTasks = {
    // A task the lead cancelled is not waited for: it ends on its own and sends no result.
    get running() { return [...tasks.values()].filter((task) => !task.result && !task.cancel.signal.aborted).length; },
    get ready() { return [...tasks.values()].some((task) => task.result && !task.delivered); },
    take() {
      // One delivery stays within a prompt's size; the rest follow in the next turn.
      const ready = [...tasks.values()].filter((task) => task.result && !task.delivered);
      const taken: Task[] = [];
      let size = 0;
      for (const task of ready) {
        const length = task.result!.output.length + (task.result!.error?.length ?? 0);
        if (taken.length && size + length > BACKGROUND_DELIVERY_CHARS) break;
        size += length;
        taken.push(task);
      }
      for (const task of taken) task.delivered = true;
      prune();
      return taken.map((task) => task.result!);
    },
    settled(signal) {
      if (background.ready || !background.running || signal?.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          if (!background.ready && background.running && !signal?.aborted) return;
          watchers.delete(done);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        watchers.add(done);
        signal?.addEventListener("abort", done, { once: true });
      });
    },
  };
  const taskView = (task: Task) => ({ taskId: task.id, name: task.name, status: task.state, runtime: task.identity.runtime,
    runtimeLabel: task.identity.runtimeLabel, model: task.identity.model, startedAt: task.startedAt });

  function taskStatus(raw: Record<string, unknown>): Record<string, unknown> {
    const id = taskIdOf(raw, "task_status", false);
    if (id === undefined) {
      return { tasks: [...tasks.values()].map((task) => ({ ...taskView(task), ...(task.result ? { delivered: task.delivered } : {}) })),
        ...(background.running ? { next: "Results arrive by themselves when the tasks finish. Do not poll." } : {}) };
    }
    const task = tasks.get(id);
    if (!task) throw new Error(`No background task ${JSON.stringify(id.slice(0, 80))} in this session. Call task_status without taskId to list them.`);
    if (!task.result) return { ...taskView(task), next: BACKGROUND_NEXT };
    task.delivered = true;
    prune();
    return { ...taskView(task), ...task.result, subagentId: undefined };
  }

  function taskCancel(raw: Record<string, unknown>): Record<string, unknown> {
    const id = taskIdOf(raw, "task_cancel", true)!;
    const task = tasks.get(id);
    if (!task) throw new Error(`No background task ${JSON.stringify(id.slice(0, 80))} in this session.`);
    if (task.result) return { ...taskView(task), note: "The task had already finished." };
    // The lead asked for it, so it needs no result message.
    task.delivered = true;
    task.cancel.abort();
    notify();
    return { ...taskView(task), status: "stopping" };
  }

  async function delegate(raw: Record<string, unknown>, context: DelegateContext = {}): Promise<DelegateResult | BackgroundStart> {
    if (insideDelegate()) throw new Error("Delegated tasks cannot delegate further.");
    if (closer.signal.aborted || options.signal.aborted || context.native?.signal?.aborted) throw new Error("The run has stopped.");
    const args = parseDelegateArgs(raw);
    if (running >= maxConcurrent && waiting.length >= MAX_QUEUED_DELEGATES) {
      throw new Error(`${maxConcurrent} delegated tasks are running and ${MAX_QUEUED_DELEGATES} are waiting. Wait for one to finish, then delegate again.`);
    }
    const inBackground = Boolean(options.background) && (args.mode ?? "async") === "async";
    const subagentId = `delegate-${randomUUID()}`;
    const handle = options.controls?.register(subagentId);
    const cancel = new AbortController();
    // A background task outlives the call that started it (and its MCP request), never the run.
    const run = linkedSignal([options.signal, closer.signal, inBackground ? undefined : context.signal, context.native?.signal]);
    const links = linkedSignal([run.signal, handle?.signal, cancel.signal]);
    let announce: (start: BackgroundStart) => void = () => undefined;
    const announced = new Promise<BackgroundStart>((resolve) => { announce = resolve; });
    // A queued call can get its slot before the task below is recorded; the record then starts as running.
    let slotTaken = false;
    const work = execute();
    if (!inBackground) return work;
    // A call that fails before its helper is announced (an unknown model, say) fails as usual.
    const start = await Promise.race([announced, work.then(() => { throw new Error("The delegated task ended before it started."); },
      (error: unknown) => { throw links.signal.aborted ? new Error("The run has stopped.") : error; })]);
    const task: Task = { id: subagentId, name: start.name, state: slotTaken ? "running" : start.status, cancel, delivered: false,
      identity: { name: start.name, runtime: start.runtime, runtimeLabel: start.runtimeLabel, model: start.model, provider: start.provider },
      startedAt: new Date().toISOString() };
    tasks.set(subagentId, task);
    work.then((result) => { task.result = result; }, (error: unknown) => {
      const stopped = links.signal.aborted;
      task.result = { subagentId, name: start.name, status: stopped ? "stopped" : "failed", runtime: start.runtime,
        runtimeLabel: start.runtimeLabel, model: start.model, provider: start.provider, output: "", toolsUsed: [], durationMs: 0,
        error: stopped ? "Run stopped" : scrubber([]).scrub(error instanceof Error ? error.message : String(error)).slice(0, ORCHESTRATOR_LIMITS.error) };
    }).finally(() => {
      task.state = task.result!.status;
      notify();
    });
    return start;

    async function execute(): Promise<DelegateResult> {
      // The place in the queue is taken before the target is resolved, so calls start in the order they were made.
      const leave = new AbortController();
      const wait = linkedSignal([links.signal, leave.signal]);
      const mustWait = running >= maxConcurrent;
      const slot = acquireSlot(wait.signal);
      slot.catch(() => undefined);
      try {
        if (!mustWait) {
          links.signal.throwIfAborted();
          await slot;
        }
        const resolved = await resolveTarget(args);
        // A queued call that waits for its result reports a stopped result; a background call must not announce a stopped task.
        if (!mustWait || inBackground) links.signal.throwIfAborted();
        let started = Date.now();
        const label = runtimeLabel(resolved.runtime);
        const modelLabel = resolved.modelName || resolved.model || label;
        const scrub = scrubber([]);
        const name = scrub.scrub(args.title || resolved.agent?.name || modelLabel).slice(0, ORCHESTRATOR_LIMITS.title);
        const emit: DelegateEmitter = context.emit ?? sink ?? (() => undefined);
        const identity = { id: subagentId, name, runtime: resolved.runtime, runtimeLabel: label, model: resolved.model ?? null,
          provider: resolved.provider ?? (resolved.runtime === "penguin" ? null : resolved.runtime),
          ...(resolved.providerLabel ? { providerLabel: resolved.providerLabel } : {}),
          ...(resolved.effort ? { effort: resolved.effort } : {}) };
        const task = scrub.scrub(args.task);
        await emit("agent_started", { ...identity, task: task.slice(0, ORCHESTRATOR_LIMITS.task),
          ...(task.length > ORCHESTRATOR_LIMITS.task ? { taskTruncated: true } : {}), status: mustWait ? "queued" : "running",
          startedAt: new Date(started).toISOString(), delegated: true, ...(handle ? { canStop: true } : {}),
          ...(inBackground ? { background: true } : {}), ...(context.callId ? { parentToolCallId: context.callId } : {}) });
        announce({ taskId: subagentId, name, status: mustWait ? "queued" : "running", runtime: resolved.runtime, runtimeLabel: label,
          model: resolved.model ?? null, provider: identity.provider, next: BACKGROUND_NEXT });
        let execution: Execution;
        let neverStarted: unknown;
        try {
          if (mustWait) {
            try { await slot; }
            catch (error) { neverStarted = error; throw error; }
            slotTaken = true;
            started = Date.now();
            const task = tasks.get(subagentId);
            if (task) task.state = "running";
            await emit("agent_status", { id: subagentId, status: "running", activity: "starting", startedAt: new Date(started).toISOString() });
          }
          execution = await delegateScope.run(subagentId, () => resolved.runtime === "penguin"
            ? executeNative(resolved, args, context, links.signal, emit, subagentId, `${name} (delegate)`)
            : executeExternal(resolved, args, links.signal, emit, subagentId, `${name} (delegate)`));
        } catch (error) {
          const stopped = links.signal.aborted;
          execution = { status: stopped ? "stopped" : "failed", output: "", toolsUsed: [], entries: [{ kind: "task", text: task }], truncated: false,
            error: stopped ? "Run stopped" : scrub.scrub(error instanceof Error ? error.message : String(error)) };
        }
        // Stopped alone: the lead keeps working and learns why this result is missing.
        const alone = execution.status === "stopped" && (handle?.signal.aborted === true || cancel.signal.aborted) && !run.signal.aborted;
        if (alone) execution.error = SUBAGENT_STOPPED;
        const startedAt = new Date(started).toISOString();
        const finished = Date.now();
        const finishedAt = new Date(finished).toISOString();
        const output = execution.output.slice(0, ORCHESTRATOR_LIMITS.output);
        const error = execution.error?.replace(/[\x00-\x08\x0b-\x1f]+/g, " ").slice(0, ORCHESTRATOR_LIMITS.error);
        const summary = output.trim() || error || "";
        const record: SubagentTranscript = {
          id: subagentId, name, status: execution.status, task: task.slice(0, ORCHESTRATOR_LIMITS.task),
          taskTruncated: task.length > ORCHESTRATOR_LIMITS.task, summary: summary.slice(0, ORCHESTRATOR_LIMITS.summary) || null,
          summaryTruncated: summary.length > ORCHESTRATOR_LIMITS.summary, error: error ?? null, turns: execution.turns ?? null,
          toolsUsed: execution.toolsUsed.slice(0, 20), durationMs: finished - started, startedAt, finishedAt,
          truncated: execution.truncated, entries: execution.entries,
          runtime: resolved.runtime, runtimeLabel: label, ...(resolved.model ? { model: resolved.model } : {}),
          ...(identity.provider ? { provider: identity.provider } : {}), delegated: true,
        };
        const sessionId = options.sessionId();
        const hasTranscript = await (sessionId && options.transcripts ? options.transcripts.save(sessionId, record)
          : context.native?.onSubagentTranscript ? context.native.onSubagentTranscript(record) : Promise.resolve(false)).catch(() => false);
        await emit("agent_finished", { ...identity, status: execution.status, summary: summary.slice(0, ORCHESTRATOR_LIMITS.summary),
          ...(summary.length > ORCHESTRATOR_LIMITS.summary ? { summaryTruncated: true } : {}), ...(error ? { error } : {}),
          ...(execution.turns !== undefined ? { turns: execution.turns } : {}), toolsUsed: execution.toolsUsed.slice(0, 20),
          durationMs: finished - started, hasTranscript, startedAt, finishedAt, delegated: true,
          ...(context.callId ? { parentToolCallId: context.callId } : {}) });
        // A call that ended while it waited has no result to report, unless the user stopped just this one.
        if (neverStarted && !alone) throw neverStarted;
        return { subagentId, name, status: execution.status, runtime: resolved.runtime, runtimeLabel: label, model: resolved.model ?? null,
          provider: identity.provider, output, ...(error ? { error } : {}), toolsUsed: execution.toolsUsed,
          durationMs: finished - started, ...(execution.turns !== undefined ? { turns: execution.turns } : {}),
          ...(alone ? { note: SUBAGENT_STOPPED_NOTE } : {}) };
      } finally {
        leave.abort();
        await slot.then(releaseSlot, () => undefined);
        handle?.dispose();
        for (const signals of [wait, links, run]) signals.dispose();
      }
    }
  }

  let toolset: RuntimeToolset | undefined;
  const orchestrator: RunOrchestrator = {
    policy: options.policy,
    get running() { return running; },
    get queued() { return waiting.length; },
    maxConcurrent,
    capabilities,
    delegate,
    background,
    taskStatus,
    taskCancel,
    bindEvents(emit) { sink = emit; },
    addSecrets(extra) {
      registerSecrets(extra);
    },
    scrub(value) { return scrubber([]).scrub(value); },
    turn: {
      capabilities: (args) => capabilities(args),
      delegate: (args, callId) => delegate(args, callId ? { callId } : {}),
      taskStatus: async (args) => taskStatus(args),
      taskCancel: async (args) => taskCancel(args),
      get tools() { return toolset; },
    },
    get tools() { return toolset; },
    attachTools(tools) { toolset = tools; },
    close() {
      closer.abort();
      notify();
    },
  };
  return orchestrator;
}

/**
 * What the loopback MCP endpoint serves for one token: a run's orchestrator (delegation and the
 * lead's desktop tools), or a delegate's Penguin shell alone, without delegate or capabilities.
 */
export type OrchestratorEndpoint = Pick<RunOrchestrator, "tools" | "addSecrets" | "scrub">
  & Partial<Pick<RunOrchestrator, "delegate" | "capabilities" | "taskStatus" | "taskCancel">>;

/**
 * Per-run bearer tokens for the loopback MCP endpoint. A token is 32 random
 * bytes (hex), compared in constant time, and revoked when its run ends.
 */
export class OrchestratorRegistry {
  private readonly entries = new Map<string, { token: Buffer; orchestrator: OrchestratorEndpoint; dispose(): void }>();

  register(orchestrator: OrchestratorEndpoint, signal?: AbortSignal): { token: string; revoke(): void } {
    const token = randomBytes(32).toString("hex");
    orchestrator.addSecrets?.([token, `Bearer ${token}`]);
    const key = createHash("sha256").update(token).digest("hex");
    const revoke = () => {
      const entry = this.entries.get(key);
      if (!entry) return;
      this.entries.delete(key);
      entry.dispose();
    };
    const dispose = () => signal?.removeEventListener("abort", revoke);
    this.entries.set(key, { token: Buffer.from(token), orchestrator, dispose });
    if (signal?.aborted) revoke();
    else signal?.addEventListener("abort", revoke, { once: true });
    return { token, revoke };
  }

  /** The run for an `Authorization: Bearer <token>` header, if the token is live. */
  lookup(authorization: unknown): OrchestratorEndpoint | undefined {
    if (typeof authorization !== "string") return undefined;
    const match = /^Bearer ([a-f0-9]{64})$/.exec(authorization.trim());
    if (!match) return undefined;
    const entry = this.entries.get(createHash("sha256").update(match[1]).digest("hex"));
    const given = Buffer.from(match[1]);
    return entry && entry.token.length === given.length && timingSafeEqual(entry.token, given) ? entry.orchestrator : undefined;
  }

  get size() { return this.entries.size; }
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (response.headersSent || response.destroyed) return;
  const data = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...headers });
  response.end(data);
}

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id: typeof id === "string" || typeof id === "number" ? id : null, error: { code, message } };
}

async function readBody(request: IncomingMessage, limit: number): Promise<string | undefined> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) return undefined;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer;
    size += buffer.length;
    if (size > limit) return undefined;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The MCP `tools/call` result for an orchestrator call. */
function toolResult(value: unknown, isError: boolean) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], isError };
}

/**
 * Streamable HTTP MCP (JSON responses only) for the delegation tools. The
 * caller has already checked the Host header. Requests carrying an Origin
 * header are refused: the runtimes' MCP clients never send one, browsers do.
 */
export async function handleOrchestratorMcpRequest(request: IncomingMessage, response: ServerResponse,
  registry: OrchestratorRegistry): Promise<void> {
  if (request.method !== "POST") {
    sendJson(response, 405, rpcError(null, -32000, "Method not allowed."), { Allow: "POST" });
    return;
  }
  if (request.headers.origin !== undefined) {
    sendJson(response, 403, rpcError(null, -32000, "Browser requests are not accepted."));
    return;
  }
  const orchestrator = registry.lookup(request.headers.authorization);
  if (!orchestrator) {
    sendJson(response, 401, rpcError(null, -32000, "Unauthorized."));
    return;
  }
  const delegation = Boolean(orchestrator.delegate && orchestrator.capabilities);
  const rawType = request.headers["content-type"];
  const mediaType = typeof rawType === "string" ? rawType.split(";", 1)[0].trim().toLowerCase() : "";
  if (mediaType !== "application/json") {
    sendJson(response, 415, rpcError(null, -32000, "Send application/json."));
    return;
  }
  let body: string | undefined;
  try { body = await readBody(request, ORCHESTRATOR_LIMITS.bodyBytes); }
  catch {
    if (!response.destroyed && !response.headersSent) sendJson(response, 400, rpcError(null, -32700, "Request body read failed."));
    return;
  }
  if (body === undefined) {
    sendJson(response, 413, rpcError(null, -32000, "Request too large."), { Connection: "close" });
    request.resume();
    return;
  }
  let message: unknown;
  try { message = JSON.parse(body); }
  catch {
    sendJson(response, 400, rpcError(null, -32700, "Parse error."));
    return;
  }
  if (Array.isArray(message)) {
    sendJson(response, 400, rpcError(null, -32600, "Batch requests are not supported."));
    return;
  }
  if (!plain(message) || message.jsonrpc !== "2.0") {
    sendJson(response, 400, rpcError(null, -32600, "Invalid request."));
    return;
  }
  const { id, method } = message;
  if (typeof method !== "string") {
    // A response to a server request: none are ever sent, so there is nothing to correlate.
    response.writeHead(202).end();
    return;
  }
  if (id === undefined || id === null) {
    response.writeHead(202).end();
    return;
  }
  if (typeof id !== "string" && typeof id !== "number") {
    sendJson(response, 400, rpcError(null, -32600, "Invalid request ID."));
    return;
  }
  const params = plain(message.params) ? message.params : {};
  const reply = (result: unknown) => sendJson(response, 200, { jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    const requested = typeof params.protocolVersion === "string" && /^\d{4}-\d{2}-\d{2}$/.test(params.protocolVersion)
      ? params.protocolVersion : "2025-06-18";
    reply({ protocolVersion: requested, capabilities: { tools: { listChanged: false } },
      serverInfo: { name: ORCHESTRATOR_MCP_NAME, title: "Code Penguin orchestrator", version: VERSION },
      instructions: orchestratorInstructions(orchestrator.tools?.specs.map(({ name }) => name), delegation) });
  } else if (method === "ping") reply({});
  else if (method === "tools/list") {
    // Antigravity loads MCP tools lazily behind `call_mcp_tool` unless a tool asks to be loaded eagerly.
    reply({
      tools: [...(delegation ? ORCHESTRATOR_TOOL_SPECS : []), ...(orchestrator.tools?.specs ?? [])].map(({ name, description, inputSchema }) => ({
        name, description, inputSchema, _meta: { "antigravity/alwaysLoad": true },
      })),
    });
  } else if (method === "tools/call") {
    const name = params.name;
    const desktopTools = orchestrator.tools?.specs.map((spec) => spec.name) ?? [];
    if (!(delegation && isOrchestratorTool(name)) && !(isDesktopTool(name) && desktopTools.includes(name))) {
      sendJson(response, 200, rpcError(id, -32602,
        `Unknown tool. Available: ${[...(delegation ? ORCHESTRATOR_TOOL_NAMES : []), ...desktopTools].join(", ")}.`));
      return;
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!plain(args)) {
      reply(toolResult("Tool arguments must be an object.", true));
      return;
    }
    // A client that disconnects stops its own delegated task, unless the task runs in the background.
    const controller = new AbortController();
    const disconnect = () => { if (!response.writableEnded) controller.abort(); };
    response.once("close", disconnect);
    const presentedToken = typeof request.headers.authorization === "string"
      ? /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization.trim())?.[1] : undefined;
    const scrubText = (raw: string) => {
      const stripped = presentedToken ? raw.replaceAll(`Bearer ${presentedToken}`, "[redacted]").replaceAll(presentedToken, "[redacted]") : raw;
      return orchestrator.scrub ? orchestrator.scrub(stripped) : redactSecretsInString(stripped);
    };
    try {
      const value = isDesktopTool(name) ? await orchestrator.tools!.call(name, args, undefined, controller.signal) : name === "delegate_task"
        ? await orchestrator.delegate!(args, { signal: controller.signal })
        : name === "task_status" ? orchestrator.taskStatus!(args) : name === "task_cancel" ? orchestrator.taskCancel!(args)
          : await orchestrator.capabilities!(args);
      const serialized = scrubText(typeof value === "string" ? value : JSON.stringify(value));
      reply(toolResult(serialized, failedDelegation(name, value)));
    } catch (error) {
      reply(toolResult(scrubText(error instanceof Error ? error.message : String(error)), true));
    } finally {
      response.off("close", disconnect);
    }
  } else sendJson(response, 200, rpcError(id, -32601, "Method not found."));
}
