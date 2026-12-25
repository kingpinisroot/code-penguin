// Delegate execution of a run's orchestrator (see orchestrator.ts): runs one
// resolved target, as a Penguin helper or on an external runtime, with the
// lead's policy, sandbox and approvals. The async scope that keeps delegation
// at depth one lives here too.
import { AsyncLocalStorage } from "node:async_hooks";
import type { PenguinConfig } from "../config/index.js";
import { providerActivity, type ToolApprovalRequest } from "../core/loop.js";
import { runtimeActivityDisplay, type ToolDisplay } from "../core/tool-display.js";
import { HookManager } from "../hooks/manager.js";
import { HOOK_EVENTS, type HookEvent } from "../hooks/index.js";
import type { LlmProvider } from "../llm/provider.js";
import { isReasoningMode } from "../llm/reasoning.js";
import { PermissionEngine } from "../permissions/engine.js";
import type { PermissionRule } from "../permissions/index.js";
import type { AgentRuntime, ExternalRuntimeId, RuntimeEvent, RuntimeInteraction, RuntimeMcpHttpServer, RuntimePolicy,
  RuntimeSelection } from "../runtime/agent.js";
import { isReservedOrchestratorName } from "../runtime/orchestrator-tools.js";
import { externalAgentPreferences } from "../runtime/prompt.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import { redactEvent, redactSecretsInString, redactStreamingReasoning } from "../sessions/index.js";
import { activityPulse } from "../subagents/control.js";
import type { SubagentDef } from "../subagents/index.js";
import { SubagentManager, type SubagentLoopOptions } from "../subagents/manager.js";
import type { SubagentTranscriptEntry } from "../subagents/transcript.js";
import type { Ui, UiEvent } from "../ui/index.js";
import { ORCHESTRATOR_LIMITS, plain } from "./orchestrator-mcp.js";
import type { DelegateArgs, ResolvedTarget } from "./orchestrator-targets.js";
import type { DelegateContext, DelegateEmitter, DelegateStatus, NativeChildSecurity, OrchestratorOptions } from "./orchestrator.js";
import type { ApprovalMode } from "./permissions.js";

/** The helper a Penguin delegate runs as when no agent is named. */
const DELEGATE_AGENT: SubagentDef = Object.freeze({
  name: "delegate",
  description: "Delegated task from the lead agent",
  prompt: "Complete only the delegated task. Inspect first, make minimal changes, and verify them. " +
    "Report what you found or changed, with file paths, commands run and any remaining risk.",
  maxTurns: 30,
});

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

export interface Execution {
  status: DelegateStatus;
  output: string;
  error?: string;
  toolsUsed: string[];
  turns?: number;
  entries: SubagentTranscriptEntry[];
  truncated: boolean;
}

/** Marks the async context of a running delegate: anything it calls cannot delegate again. */
export const delegateScope = new AsyncLocalStorage<string>();

/** True inside a delegated task's async context. */
export function insideDelegate(): boolean {
  return delegateScope.getStore() !== undefined;
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  })]).finally(() => clearTimeout(timer));
}

/** One signal that aborts when any of the given signals does. */
export function linkedSignal(signals: ReadonlyArray<AbortSignal | undefined>) {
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

/** What running a delegate uses of its run. */
export interface DelegateExecutorContext {
  options: OrchestratorOptions;
  /** Adds secrets every scrubber of the run redacts from then on. */
  registerSecrets(extra: readonly string[]): void;
  /** Redacts the run's secrets and `extra`. */
  scrubber(extra: readonly string[]): { scrub(value: string): string; scrubValue(value: unknown): unknown };
}

/** The Penguin and external delegate runners of one run. Callers run them inside `delegateScope`. */
export function createDelegateExecutor({ options, registerSecrets, scrubber }: DelegateExecutorContext) {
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
    await options.assertReviewed?.();
    registerSecrets(shared.secrets);
    const scrub = scrubber(shared.secrets);
    const requests = delegateRequests(label, `delegate:${id}`, scrub);
    // Like a chat on Claude Code, OpenCode or Antigravity, the delegate runs commands in Penguin's sandbox.
    const shell = await options.penguinShell?.(runtime, signal, requests.approve);
    try {
      if (shell) registerSecrets([shell.mcp.token, `Bearer ${shell.mcp.token}`]);
      const transcript = new ExternalTranscript(args.task);
      const pulse = activityPulse((activity) => { void emit("agent_status", { id, activity }); });
      const toolsUsed = new Set<string>();
      let answer = "";
      const selection: RuntimeSelection | undefined = resolved.model || resolved.effort
        ? { ...(resolved.model ? { model: resolved.model } : {}), ...(resolved.effort ? { effort: resolved.effort } : {}) } : undefined;
      const terminal = await runtime.run({
        cwd: options.workspace, trusted: options.trusted, threadId: undefined, policy: options.policy, selection,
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
      });
      const status: DelegateStatus = signal.aborted || terminal.state === "cancelled" ? "stopped"
        : terminal.state === "completed" ? "completed" : "failed";
      const error = status === "stopped" ? "Run stopped"
        : status === "failed" ? scrub.scrub(terminal.error ?? `${runtime.label} could not complete the delegated task.`) : undefined;
      return { status, output: scrub.scrub(answer), ...(error ? { error } : {}), toolsUsed: [...toolsUsed],
        entries: transcript.entries.map((entry) => entry.kind === "assistant"
          ? { ...entry, text: scrub.scrub(entry.text), ...(entry.reasoning ? { reasoning: scrub.scrub(entry.reasoning) } : {}) }
          : entry.kind === "task" ? { ...entry, text: scrub.scrub(entry.text) } : entry),
        truncated: transcript.truncated };
    } finally {
      shell?.revoke();
    }
  }

  return { executeNative, executeExternal };
}
