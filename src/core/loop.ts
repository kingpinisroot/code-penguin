// PENGUIN: provider-agnostic agent loop.
// One turn = one model completion plus all requested tool executions. Permission
// checks, sandbox confinement, hooks and UI events are applied to every call.
import { runTiming, type RunTiming } from "./run-timing.js";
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
import { backgroundMarker, type BackgroundMarker, type BackgroundSource, type GuidanceItem, type GuidanceSource } from "./guidance.js";
import { redactSecretsInString } from "../sessions/index.js";
import { attachInlineImages } from "../llm/images.js";
import { BROWSER_PLAN_TOOLS, type BrowserToolHost } from "../browser/agent.js";
import type { ConversationScope } from "../tools/types.js";
import { PermissionEngine } from "../permissions/engine.js";
import { buildPromptLayers, promptMessages, type RuntimeSkill } from "../runtime/prompt.js";
import type { AgentSettings, ProjectContext } from "../runtime/settings.js";
import { SandboxManager } from "../sandbox/manager.js";
import { HookManager } from "../hooks/manager.js";
import { MemoryFileManager } from "../memory/filesystem.js";
import { PlanMode } from "../plan/index.js";
import type { Ui } from "../ui/index.js";
import type { McpManager } from "../mcp/client.js";
import type { SubagentDef } from "../subagents/index.js";
import type { SubagentManager } from "../subagents/manager.js";
import type { SubagentTranscript } from "../subagents/transcript.js";
import type { SubagentControls } from "../subagents/control.js";
import type { AgentSource, SourceReference } from "../sources.js";
import "../llm/registry.js";
import { CHANGE_TOOLS, newChangeBudget, type ChangeArtifact } from "./changes.js";
import { loadRules, pathScopeMatches, selectRules, touchedPaths, workspaceRelative, type InstructionRule } from "../context/rules.js";
import { buildRepoMap, defaultRepoMapCache, identifiersFromText, type RepoMapCache } from "../context/repomap.js";
import { noopTelemetry, type Telemetry, type TelemetrySpan } from "../telemetry/otel.js";
import { toolCapability, UsageAttributor, type CapabilityKind, type RunAttribution } from "../usage/attribution.js";
import { CostAccumulator, priceFor, type CostEstimate } from "../usage/cost.js";
import { rateLimitRegistry, type RateLimitRegistry } from "../usage/rateLimits.js";
import { cacheHitRate, type ProviderCacheUsage, type RateLimitSnapshot } from "../llm/usage.js";
import { isContextLimitError } from "../llm/errors.js";
import { isRetryableProviderError, providerRetryDelay } from "../llm/routing.js";
import type { ModelPrice } from "../config/index.js";
import {
  LOOP_GUARD_SKIPPED_RESULT,
  TRUNCATION_RECOVERY_GUIDANCE,
  TURN_LIMIT_SKIPPED_RESULT,
  TURN_PAUSED_SKIPPED_RESULT,
  TURN_STEERED_SKIPPED_RESULT,
  TURN_TRUNCATED_SKIPPED_RESULT,
  abortableDelay,
  canonicalJson,
  isTruncatedFinish,
  normalizeHistory,
  resolveRecoveryPolicy,
  withLoopGuardHint,
  type RecoveryPolicy,
  type RecoveryStats,
} from "./recovery.js";
import {
  COMPACTION_TASK_OVERFLOW_LIMIT,
  buildCompactionDigest,
  compactionMarker,
  estimateMessageTokens,
  estimateTokens,
  jsonLength,
  mergeCompactionSummaries,
  planCompaction,
  taskLimitFor,
  type CompactionInfo,
  type CompactionOptions,
  type CompactionPlan,
  type CompactionStats,
  type PriorCompaction,
} from "./compaction.js";

export {
  COMPACTION_SUMMARY_LIMIT,
  COMPACTION_TASK_LIMIT,
  compactMessages,
  compactionMarker,
  estimateMessageTokens,
  mergeCompactionSummaries,
  planCompaction,
  summarizeDroppedMessages,
  type CompactionInfo,
  type CompactionPlan,
  type CompactionStats,
  type PriorCompaction,
} from "./compaction.js";

export {
  LOOP_GUARD_SKIPPED_RESULT,
  TRUNCATION_RECOVERY_GUIDANCE,
  TURN_LIMIT_SKIPPED_RESULT,
  TURN_PAUSED_SKIPPED_RESULT,
  TURN_STEERED_SKIPPED_RESULT,
  TURN_TRUNCATED_SKIPPED_RESULT,
  normalizeHistory,
  type RecoveryPolicy,
  type RecoveryStats,
} from "./recovery.js";
import {
  EDIT_TOOLS,
  emit,
  prepareTools,
  runOneTool,
  runStartHook,
  type HostToolProvider,
  type PermissionMode,
  type ToolApprover,
} from "./tool-runner.js";

export {
  SUBAGENT_EVENT_LIMITS,
  providerActivity,
  runStandaloneTool,
  type HostToolContext,
  type HostToolParent,
  type HostToolProvider,
  type PermissionMode,
  type ToolApprovalRequest,
  type ToolApprover,
} from "./tool-runner.js";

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
  /**
   * Model turns per segment, an optional application safety bound. When
   * omitted, no artificial turn limit applies: the run continues until the
   * model finishes, the response is truncated, an error occurs or the signal
   * aborts it.
   */
  maxTurns?: number;
  /**
   * Automatic continuation when a segment reaches `maxTurns` (default 0: stop).
   * Each continuation grants another `maxTurns` turns at a safe boundary, after
   * the model proposed tool calls and before they run. See
   * src/desktop/TURN_LIMIT_CONTRACT.md.
   */
  autoContinue?: number;
  systemPrompt?: string;
  agentSettings?: AgentSettings;
  projectContext?: ProjectContext;
  penguinHome?: string;
  /**
   * The project whose earlier conversations this run may search. Adds the
   * conversationSearch tool; permission rules can deny it or require approval.
   * Helper agents never receive it.
   */
  conversations?: ConversationScope;
  temperature?: number;
  /** Completion budget per provider request; unset leaves the provider's own setting. */
  maxTokens?: number;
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
   * The desktop's embedded browser, bound to this run. Adds the browser tools.
   * Helper agents never receive it. See src/desktop/BROWSER_AGENT_CONTRACT.md.
   */
  browser?: BrowserToolHost;
  /**
   * Tools supplied by the desktop host for this run, such as artifacts and
   * project-memory drafts. They write only application-managed records the
   * user reviews, so they are allowed by default and in plan mode; permission
   * rules can still deny them or require approval. Helper agents never
   * receive them. See src/desktop/ARTIFACTS_CONTRACT.md and
   * src/desktop/MEMORY_DRAFTS_CONTRACT.md.
   */
  hostTools?: HostToolProvider;
  /**
   * Queued user guidance for this run (desktop). Waiting items are delivered as
   * user messages before the next provider call, never during one or during a
   * tool. The loop closes the queue when it ends, so undelivered items are
   * reported. See src/desktop/RUN_TURNS_CONTRACT.md.
   */
  guidance?: GuidanceSource;
  /**
   * Background delegated tasks of this run (desktop). Finished results reach the model as a
   * message from Code Penguin at the next safe boundary, and the run waits for running tasks
   * before it ends, unless it is stopped or paused. See src/desktop/RUN_TURNS_CONTRACT.md.
   */
  background?: BackgroundSource;
  /**
   * When provided together with `subagents`, the model can delegate focused
   * work through the `task` tool. Helpers never receive the manager again.
   */
  subagentManager?: Pick<SubagentManager, "spawn">;
  subagents?: SubagentDef[];
  /** Delegation depth of this run: 0 for the top-level agent, 1 inside a helper. */
  subagentDepth?: number;
  allowedTools?: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /**
   * Called for every appended non-system message (session persistence). Tool
   * messages from writeFile/editFile/applyPatch carry `changes` when
   * `captureChanges` is set; it never enters the provider history.
   */
  onMessage?: (message: ChatMessage, response?: { turn: number; reasoning?: string; changes?: ChangeArtifact; guidance?: { id: string };
    background?: BackgroundMarker; interrupted?: true }) =>
    void | PersistedMessage | Promise<void | PersistedMessage>;
  /** Record bounded change artifacts for built-in file-writing tools. */
  captureChanges?: boolean;
  onAssistantStart?: (turn: number) => void;
  onDelta?: (content: string, turn: number) => void;
  onReasoning?: (turn: number, text: string) => void;
  /** Readable reasoning as appended deltas (O(1) per chunk). */
  onReasoningDelta?: (turn: number, delta: string) => void;
  /** Provider attempt/retry progress. */
  onStatus?: (status: ProviderStatus) => void;
  onResponse?: (metadata: ResponseMetadata) => void | Promise<void>;
  trackAgents?: boolean;
  /** Lets the desktop stop one helper of this run (see src/subagents/control.ts). */
  subagentControls?: SubagentControls;
  /**
   * Persists a finished helper's bounded transcript (desktop runs with a
   * session). Resolves true when it was saved; agent_finished reports that as
   * `hasTranscript`.
   */
  onSubagentTranscript?: (transcript: SubagentTranscript) => Promise<boolean>;
  /**
   * Compact once the conversation exceeds this many messages. Without it, more
   * than 80 messages compact only when they also take up real context.
   */
  compactionThreshold?: number;
  /** Recent non-system messages kept after a compaction (default 30). */
  compactionKeep?: number;
  /** Enabled skills to inject into the system prompt. */
  skills?: RuntimeSkill[];
  selectedSkill?: string;
  /** Load `.penguin/rules` and `<penguinHome>/rules` (default true). */
  rules?: boolean;
  /** Load user memory files (`<penguinHome>/AGENTS.md` / `CLAUDE.md`, default true). */
  loadUserInstructionFiles?: boolean;
  /** Rule IDs the user explicitly requested for this run (manual activation). */
  manualRules?: string[];
  /** Workspace paths that seed path-scoped rule and skill activation. */
  activePaths?: string[];
  /** Add a ranked repository map to the project context. Disabled when omitted. */
  repoMap?: { tokenBudget?: number; exclude?: string[]; cache?: RepoMapCache };
  /** Compact once the estimated request size exceeds this many tokens. */
  compactionTokenThreshold?: number;
  /** Focus instructions recorded in the compaction marker. */
  compactionFocus?: string;
  /** Idle compaction already applied to `history` before this run. */
  priorCompaction?: PriorCompaction;
  /** Optional span sink; defaults to a no-op. */
  telemetry?: Telemetry;
  /** Runtime ID for usage attribution (default "penguin"). */
  runtimeId?: string;
  /** Maps capability keys ("skill:x", "mcp:y", "subagent:z") to the plugin that contributed them. */
  attributionOrigins?: Record<string, string>;
  /** User-configured prices. Costs stay unknown without them. */
  prices?: Record<string, ModelPrice>;
  /** Registry that receives provider rate-limit headers (default: process-wide registry). */
  rateLimitRegistry?: RateLimitRegistry;
  /**
   * Known context window of the model, in tokens. Without an explicit
   * `compactionTokenThreshold`, compaction triggers at 80% of the window
   * (updated from provider-reported windows as responses arrive).
   */
  contextWindow?: number;
  /**
   * Ask the model for a short tool-free summary of compacted messages
   * (`maxTokens: 600`). Off by default; the deterministic digest is used when
   * disabled or when the summary request fails.
   */
  summarizeCompaction?: boolean;
  /** Called after each in-run compaction pass (session persistence of the boundary). */
  onCompaction?: (info: CompactionInfo) => void | Promise<void>;
  /** Self-healing recovery limits. See RecoveryPolicy for defaults. */
  recovery?: RecoveryPolicy;
  /**
   * Polled at safe boundaries: before each provider request and before each
   * proposed tool call starts. A running tool always finishes; remaining
   * calls are recorded as not run and the run stops with `paused`.
   */
  pauseRequested?: () => boolean;
}

export interface TurnUsage {
  turn: number;
  model?: string;
  reported: TokenUsage;
  estimated: TokenUsage;
  finishReason?: string;
  cacheHitRate?: number;
}

export interface CacheStats {
  /** Sum of provider-reported cache reads; undefined when no response reported cache data. */
  readTokens?: number;
  writeTokens?: number;
  /** Responses whose provider reported cache fields, and those that did not. */
  reportedResponses: number;
  unreportedResponses: number;
  /** Read share of reported input across responses that reported cache data. */
  hitRate?: number;
}

/** What onMessage may report back about a persisted message. */
export interface PersistedMessage { eventIndex?: number }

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
  timing?: RunTiming;
  stopReason: "complete" | "max-turns" | "aborted" | "truncated" | "paused" | "loop-guard";
  /** Per-response usage, newest last (bounded to 500 entries). */
  turnUsage: TurnUsage[];
  cache: CacheStats;
  cost: CostEstimate;
  attribution: RunAttribution;
  compaction: CompactionStats;
  /** Rate-limit headers from the last response that carried them. */
  rateLimits?: RateLimitSnapshot;
  /** Rule IDs that were inline in the system prompt at the end of the run. */
  activeRules: string[];
  /** Turn-limit accounting for this run. */
  turnLimit: TurnLimitStats;
  /** Self-healing recoveries applied during this run. */
  recovery: RecoveryStats;
}

/** Hard ceiling for automatic continuations of one run. */
export const MAX_AUTO_CONTINUE = 10;

export interface TurnLimitStats {
  /** Model turns per segment. */
  segmentTurns: number;
  /** Total turn budget after automatic continuations. */
  maxTurns: number;
  /** Automatic continuations that were used, and the configured allowance. */
  autoContinued: number;
  autoContinueLimit: number;
  /** True when the run stopped at the limit. */
  reached: boolean;
  /** Proposed tool calls that were recorded as not run because of the limit. */
  skippedToolCalls: number;
}

export interface TokenUsage {
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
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
  /** Prompt-cache details of this response, exactly as the provider reported them. */
  cache?: ProviderCacheUsage;
  rateLimits?: RateLimitSnapshot;
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<LoopResult> {
  const timing = { providerMs: 0, toolMs: 0, sandboxSetupMs: 0 };
  return runTiming.run(timing, () => runMeasuredLoop(opts, timing));
}

async function runMeasuredLoop(opts: AgentLoopOptions, timing: RunTiming): Promise<LoopResult> {
  const startedAt = Date.now();
  const workspace = opts.workspace;
  if (!workspace) throw new Error("AgentLoop: workspace is required");
  const history = normalizeHistory(opts.history ?? []);
  if (!opts.prompt.trim() && !opts.attachments?.length && history.length === 0) {
    throw new Error("AgentLoop: a prompt or prior history is required");
  }
  let maxTurns = 0;
  let turnLimit = Infinity;
  if (opts.maxTurns !== undefined) {
    if (!Number.isFinite(opts.maxTurns)) throw new Error("AgentLoop: maxTurns must be finite");
    maxTurns = Math.max(1, Math.floor(opts.maxTurns));
    turnLimit = maxTurns;
  }
  const requestedContinue = opts.autoContinue ?? 0;
  if (!Number.isFinite(requestedContinue)) throw new Error("AgentLoop: autoContinue must be finite");
  const autoContinueLimit = Math.min(MAX_AUTO_CONTINUE, Math.max(0, Math.floor(requestedContinue)));
  let autoContinued = 0;
  let skippedToolCalls = 0;
  const permissionMode = opts.permissionMode ?? "default";
  const permissions = opts.permissionEngine ?? new PermissionEngine();
  const sandbox = opts.sandboxManager ?? new SandboxManager("workspace-write", [], workspace);
  const env = { ...process.env, ...(opts.env ?? {}) };
  const hooks = opts.hookManager ?? new HookManager({ workspace, sandbox, env: sandbox.sanitizeEnv(env) });
  const memory = opts.memoryManager ?? new MemoryFileManager(opts.memoryDirectory);
  const plan = new PlanMode();

  const readProject = opts.projectContext?.loadInstructionFiles !== false;
  const readUser = opts.loadUserInstructionFiles !== false;
  const isDenied = (file: string) => sandbox.isToolPathDenied(file);
  const loadRuleSet = () => opts.rules === false ? Promise.resolve([] as InstructionRule[])
    : loadRules({ workspace, penguinHome: opts.penguinHome, readProject, isPathDenied: isDenied }).catch(() => [] as InstructionRule[]);
  let rules = await loadRuleSet();
  const activePaths = new Set<string>();
  for (const file of [...(opts.activePaths ?? []), ...(opts.attachments ?? []).map((source) => source.path)]) {
    const relative = workspaceRelative(workspace, file);
    if (relative) activePaths.add(relative);
  }
  // Instruction files of the folders the run works in join the prompt as those folders become active.
  const loadFiles = () => memory.loadPromptFiles(workspace, opts.penguinHome, readProject, readUser, [...activePaths], isDenied);
  const folderOf = (file: string) => file.slice(0, Math.max(0, file.lastIndexOf("/")));
  const instructionFolders = new Set([...activePaths].map(folderOf));
  let files = await loadFiles();
  const repoMapCache = opts.repoMap?.cache ?? defaultRepoMapCache;
  const renderRepoMap = async () => {
    if (!opts.repoMap) return "";
    try {
      const map = await buildRepoMap({
        workspace, tokenBudget: opts.repoMap.tokenBudget, exclude: opts.repoMap.exclude, cache: repoMapCache,
        isPathDenied: isDenied, focusPaths: [...activePaths], mentionedIdentifiers: identifiersFromText(opts.prompt), signal: opts.signal,
      });
      return map.text;
    } catch {
      // The map is an optimization; failing to build it never blocks a run.
      return "";
    }
  };
  let repoMapText = await renderRepoMap();
  const telemetry = opts.telemetry ?? noopTelemetry;
  const runtimeId = opts.runtimeId ?? "penguin";
  const attributor = new UsageAttributor(runtimeId, opts.attributionOrigins);
  const costs = new CostAccumulator();
  const limits = opts.rateLimitRegistry ?? rateLimitRegistry;
  const provider = await resolveLoopProvider(opts, env);
  const availableTools = async () => {
    const allTools = (await prepareTools(opts, sandbox))
      .filter(({ spec }) => spec.name !== "loadRule" || rules.some((rule) => rule.activation === "agent"));
    const tools =
      permissionMode === "plan"
        ? allTools.filter(({ spec, source }) => (source === "host" && !EDIT_TOOLS.has(spec.name)) || (source === "browser" ? BROWSER_PLAN_TOOLS.has(spec.name) : plan.isAllowed(spec.name, "plan")))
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
  let selectedRules = selectRules(rules, activePaths, opts.manualRules);
  let hookContext: string | undefined;
  const systemMessage = () => {
    selectedRules = selectRules(rules, activePaths, opts.manualRules);
    return promptMessages(buildPromptLayers({
      workspace, permission: permissionMode,
      isolation: sandbox.getMode() === "off"
        ? "Shells run on the host by explicit configuration."
        : `Bubblewrap required for shell tools. Project mount /workspace (${sandbox.getMode()}). Shell network: ${sandbox.network}. Setup failure blocks shell execution.`,
      tools: toolSpecs.map(({ name }) => name), request: opts.prompt, history: history.length > 0, goal: opts.goal,
      role: opts.systemPrompt, agent: opts.agentSettings, project: opts.projectContext,
      projectFiles: files.project, userFiles: files.user, memoryDirectory: opts.memoryDirectory,
      sources: opts.sources, skills: opts.skills, selectedSkill: opts.selectedSkill,
      rules: selectedRules, activePaths: [...activePaths].sort(), repoMap: repoMapText, hookContext,
    }));
  };
  const messages: ChatMessage[] = [systemMessage(), ...history];
  /** Rebuild the system prompt in place; returns true when its content changed. */
  const refreshSystem = (): boolean => {
    const next = systemMessage();
    if (next.content === messages[0].content) return false;
    messages[0] = next;
    return true;
  };
  /** Instructions injected into the prompt, for usage attribution. */
  const injectedInstructions = () => {
    const items: Array<{ kind: CapabilityKind; id: string; chars: number }> = [];
    for (const rule of selectedRules.inline) items.push({ kind: "rule", id: rule.id, chars: rule.body.length });
    for (const rule of selectedRules.requestable) items.push({ kind: "rule", id: rule.id, chars: rule.description.length + 16 });
    for (const skill of opts.skills ?? []) {
      if (skill.id !== opts.selectedSkill && !pathScopeMatches(skill.paths, activePaths)) continue;
      if (!skill.sourcePath || skill.id === opts.selectedSkill) items.push({ kind: "skill", id: skill.id, chars: skill.instructions.length });
      else if (skill.allowImplicit) items.push({ kind: "skill", id: skill.id, chars: (skill.description ?? "").length + 64 });
    }
    return items;
  };
  /** Re-establish invariants from their current sources (after compaction). */
  const reloadInvariants = async (): Promise<string[]> => {
    files = await loadFiles();
    rules = await loadRuleSet();
    repoMapText = await renderRepoMap();
    ({ tools, toolSpecs } = await availableTools());
    refreshSystem();
    return [...Object.keys(files.project).map((name) => `project:${name}`), ...Object.keys(files.user).map((name) => `user:${name}`),
      ...selectedRules.inline.map((rule) => `rule:${rule.id}`), ...(opts.skills?.length ? ["skills"] : []), ...(repoMapText ? ["repo-map"] : [])];
  };
  const runSpan = telemetry.startSpan("penguin.run", { "penguin.runtime": runtimeId, "gen_ai.request.model": opts.model });
  await emit(opts.ui, { type: "log", data: `workspace: ${workspace}` });
  if (opts.prompt || opts.attachments?.length) {
    const message: ChatMessage = {
      role: "user", content: opts.prompt,
      ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
    };
    messages.push(message);
    await notify(opts.onMessage, message);
  }
  const startContext = await runStartHook(hooks, { workspace, prompt: opts.prompt }, opts.signal);
  // Session context is for the lead; a helper follows its own instructions and the lead's task.
  if (startContext && !opts.subagentDepth) {
    hookContext = startContext;
    refreshSystem();
    await emit(opts.ui, { type: "log", data: `session_start hooks added ${startContext.length} characters of context` });
  }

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
  let firstTokenAt: number | undefined;
  const noteToken = () => { firstTokenAt ??= Date.now(); };
  let turns = 0;
  let stopReason: LoopResult["stopReason"] = "complete";
  const changeBudget = opts.captureChanges ? newChangeBudget() : undefined;
  const turnUsage: TurnUsage[] = [];
  const cacheTotals = { read: 0, write: 0, input: 0, reported: 0, unreported: 0, rated: false };
  const compaction: CompactionStats = { passes: 0, droppedMessages: 0, reloads: 0 };
  const recoveryPolicy = resolveRecoveryPolicy(opts.recovery);
  const recovery: RecoveryStats = { contextCompactions: 0, truncationContinuations: 0, providerRetries: 0, loopGuardInterventions: 0 };
  const initialContextWindow = positiveInteger(opts.contextWindow);
  let knownContextWindow = initialContextWindow;
  /** Set after a compaction so a stale reported context size cannot force another pass before the next response. */
  let compactedSinceResponse = false;
  // Doom-loop guard: consecutive identical failing tool calls (same tool and canonical arguments).
  let failingKey: string | undefined;
  let failingCount = 0;
  let loopGuardTripped = false;
  let lastRateLimits: RateLimitSnapshot | undefined;
  /** Execute a call without touching the conversation; commitCall records the outcome. */
  const executeCall = async (call: ProviderToolCall) => {
    const prepared = tools.find((item) => item.spec.name === call.name);
    const toolSpan = telemetry.startSpan("penguin.tool", { "penguin.tool.name": call.name, "penguin.tool.source": prepared?.source ?? "unknown", "penguin.turn": turns }, runSpan);
    const started = Date.now();
    const toolResult = await runOneTool(call, {
      opts, workspace, permissionMode, permissions, plan, sandbox, hooks, env, tools, turns, provider, memory, changes: changeBudget, rules,
    });
    const durationMs = Date.now() - started;
    timing.toolMs += durationMs;
    toolSpan.setAttributes({ "penguin.tool.outcome": toolResult.error ? "error" : "ok", "penguin.duration_ms": durationMs });
    toolSpan.end();
    return { call, prepared, toolResult, durationMs };
  };
  const commitCall = async ({ call, prepared, toolResult, durationMs }: Awaited<ReturnType<typeof executeCall>>) => {
    if (prepared) {
      const capability = toolCapability(call.name, prepared.source === "browser" || prepared.source === "host" ? "builtin" : prepared.source, toolResult.args ?? call.args, prepared.server);
      attributor.recordToolCall(capability.kind, capability.id, { resultChars: toolResult.content.length, durationMs, error: Boolean(toolResult.error) });
    }
    if (!toolResult.error && prepared?.source === "builtin") {
      const touched = touchedPaths(call.name, toolResult.args ?? call.args, workspace);
      if (CHANGE_TOOLS.has(call.name) && touched.length) repoMapCache.invalidate(workspace, touched);
      let grew = false;
      for (const file of touched) if (!activePaths.has(file)) { activePaths.add(file); grew = true; }
      if (grew) {
        const folders = touched.map(folderOf).filter((folder) => !instructionFolders.has(folder));
        if (folders.length && readProject) {
          for (const folder of folders) instructionFolders.add(folder);
          files = await loadFiles();
        }
        const before = new Set(selectedRules.inline.map((rule) => rule.id));
        if (refreshSystem()) {
          const activated = selectedRules.inline.map((rule) => rule.id).filter((id) => !before.has(id));
          if (activated.length) {
            await emit(opts.ui, { type: "context", data: { kind: "rules_activated", rules: activated, message: `Rules activated: ${activated.join(", ")}` } });
          }
        }
      }
    }
    let content = toolResult.content;
    // A stopped run ends its calls with "Run stopped"; that is no repeated failure.
    if (toolResult.error && !opts.signal?.aborted) {
      const key = `${call.name}:${canonicalJson(call.args)}`;
      failingCount = key === failingKey ? failingCount + 1 : 1;
      failingKey = key;
      if (failingCount >= 3) content = withLoopGuardHint(content, failingCount, recoveryPolicy.maxIdenticalErrors);
      if (failingCount >= recoveryPolicy.maxIdenticalErrors) {
        loopGuardTripped = true;
        recovery.loopGuardInterventions++;
        await emit(opts.ui, { type: "recovery", data: { kind: "loop_guard_stop", tool: call.name, count: failingCount } });
      } else if (failingCount >= 3) {
        recovery.loopGuardInterventions++;
        await emit(opts.ui, { type: "recovery", data: { kind: "loop_guard", tool: call.name, count: failingCount } });
      }
    } else {
      failingKey = undefined;
      failingCount = 0;
    }
    const message: ChatMessage = { role: "tool", content, toolCallId: call.id };
    // Screenshot bytes go to the model for this run only; the transcript keeps the text.
    if (toolResult.images) attachInlineImages(message, toolResult.images);
    messages.push(message);
    await opts.onMessage?.(message, { turn: turns, ...(toolResult.changes ? { changes: toolResult.changes } : {}) });
  };
  const runCall = async (call: ProviderToolCall) => commitCall(await executeCall(call));
  /**
   * Calls from `index` that may start together: one, unless the host allows adjacent calls of its tool in parallel.
   * A call that needs approval runs alone, so a denial with guidance or a pause still skips the calls after it.
   */
  const batchSize = (pending: readonly ProviderToolCall[], index: number): number => {
    const parallel = opts.hostTools?.parallel;
    if (!parallel || tools.find((item) => item.spec.name === pending[index].name)?.source !== "host") return 1;
    let size = 0;
    const startsUnasked = (call: ProviderToolCall | undefined) => call?.name === parallel.tool &&
      (permissionMode === "bypass" || permissions.checkTool(call.name, call.args, true) !== "ask");
    while (size < parallel.limit && startsUnasked(pending[index + size])) size++;
    return Math.max(1, size);
  };
  let preTakenGuidance: GuidanceItem[] = [];
  /** Commit waiting guidance as user messages for the next model turn. */
  const deliverGuidance = async () => {
    const queue = opts.guidance;
    const pendingItems = [...preTakenGuidance, ...(queue ? queue.take() : [])];
    preTakenGuidance = [];
    if (!queue || !pendingItems.length) return;
    for (const item of pendingItems) {
      const message: ChatMessage = { role: "user", content: item.text };
      messages.push(message);
      const saved = await opts.onMessage?.(message, { turn: turns + 1, guidance: { id: item.id } });
      const eventIndex = saved && typeof saved === "object" && Number.isInteger(saved.eventIndex) ? saved.eventIndex : undefined;
      queue.delivered(item.id, { turn: turns + 1, eventIndex });
    }
  };
  /** Commit finished background results as one message for the next model turn. */
  const deliverBackground = async () => {
    const delivery = opts.background?.take();
    if (!delivery) return;
    const message: ChatMessage = { role: "user", content: delivery.text };
    messages.push(message);
    await opts.onMessage?.(message, { turn: turns + 1, background: backgroundMarker(delivery) });
    await emit(opts.ui, { type: "background", data: { action: "delivered", taskIds: delivery.taskIds } });
  };
  /**
   * The model ended its turn while background tasks run: wait for a result, new guidance,
   * a pause or a stop. True when the run continues with another model turn.
   */
  const awaitBackground = async (): Promise<boolean> => {
    const tasks = opts.background;
    if (!tasks || (!tasks.ready && !tasks.running) || opts.signal?.aborted || opts.pauseRequested?.()) return false;
    if (!tasks.ready) {
      await emit(opts.ui, { type: "background", data: { action: "waiting", running: tasks.running } });
      let settled = tasks.settled(opts.signal);
      let done = false;
      settled.then(() => { done = true; }, () => { done = true; });
      // Guidance and pause requests are checked every second while the tasks work.
      while (!tasks.ready && tasks.running && !opts.signal?.aborted && !opts.guidance?.hasPending() && !opts.pauseRequested?.()) {
        await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, 1000))]);
        if (done) {
          done = false;
          settled = tasks.settled(opts.signal);
          settled.then(() => { done = true; }, () => { done = true; });
        }
      }
    }
    if (opts.signal?.aborted || opts.pauseRequested?.()) return false;
    return (tasks.ready || Boolean(opts.guidance?.hasPending())) && (turns < turnLimit || await continueSegment());
  };
  const turnLimitState = () => ({ turns, maxTurns: Number.isFinite(turnLimit) ? turnLimit : 0, segmentTurns: maxTurns, autoContinued, autoContinueLimit });
  /**
   * Grant another segment at the turn limit when automatic continuation allows
   * it. Runs at a safe boundary: the proposed calls have not started yet and
   * run normally afterwards, so nothing is repeated or dropped.
   */
  const continueSegment = async (): Promise<boolean> => {
    if (!Number.isFinite(turnLimit) || autoContinued >= autoContinueLimit || opts.signal?.aborted) return false;
    autoContinued++;
    turnLimit += maxTurns;
    await emit(opts.ui, { type: "turn_limit", data: { action: "continued", ...turnLimitState() } });
    return true;
  };
  let loopFailed = false;
  const compactionOptions: CompactionOptions = {
    prompt: opts.prompt, compactionThreshold: opts.compactionThreshold, compactionKeep: opts.compactionKeep,
    compactionTokenThreshold: opts.compactionTokenThreshold, compactionFocus: opts.compactionFocus, priorCompaction: opts.priorCompaction,
  };
  /** Explicit threshold, else 80% of the known context window. */
  const effectiveTokenThreshold = () => opts.compactionTokenThreshold ??
    (knownContextWindow ? Math.floor(knownContextWindow * 0.8) : undefined);
  /**
   * Apply a compaction pass: reload invariants, drop the oldest messages from
   * `messages` in place, carry a bounded digest of the dropped work in the
   * marker, and report it. Returns the plan the next request uses.
   */
  const applyCompaction = async (planOptions: CompactionOptions, reason: "threshold" | "context_overflow"): Promise<CompactionPlan> => {
    // Compaction is lossy; invariant instructions are re-read from their
    // current sources instead of trusting whatever survived the window.
    const compactionSpan = telemetry.startSpan("penguin.compaction", { "penguin.turn": turns }, runSpan);
    const planned = planCompaction(messages, planOptions);
    if (planned.compactedNow === 0) {
      compactionSpan.end();
      return planned;
    }
    compaction.passes++;
    const reloaded = await reloadInvariants().catch(() => [] as string[]);
    compaction.reloads++;
    compaction.droppedMessages += planned.compactedNow;
    const system = messages.filter((message) => message.role === "system");
    const keptNonSystem = planned.messages.filter((message) => message.role !== "system");
    const keptSet = new Set(keptNonSystem);
    const droppedMessages = messages.filter((message) => message.role !== "system" && !keptSet.has(message));
    const focus = compactionOptions.compactionFocus ?? compactionOptions.priorCompaction?.focus;
    const digest = await buildCompactionDigest(droppedMessages, {
      workspace, summarizeCompaction: opts.summarizeCompaction, provider, model: opts.model, signal: opts.signal,
    });
    const summary = mergeCompactionSummaries(compactionOptions.priorCompaction?.summary, digest);
    // Shrink messages in place so long unlimited runs neither re-compact every
    // turn nor retain dropped tool outputs and inline images in memory.
    messages.splice(0, messages.length, ...system, ...keptNonSystem);
    compactionOptions.priorCompaction = {
      droppedMessages: planned.dropped,
      ...(focus ? { focus } : {}),
      ...(summary ? { summary } : {}),
    };
    compactedSinceResponse = true;
    compactionSpan.setAttributes({ "penguin.compaction.dropped": planned.dropped, "penguin.compaction.kept": planned.kept,
      "penguin.compaction.reloaded": reloaded.length });
    compactionSpan.end();
    await emit(opts.ui, { type: "context", data: {
      kind: "compaction", dropped: planned.dropped, kept: planned.kept, reloaded, focus: Boolean(opts.compactionFocus),
      ...(summary ? { summary } : {}), ...(reason === "context_overflow" ? { reason } : {}),
      message: `Compacted ${planned.dropped} earlier messages; reloaded ${reloaded.length} instruction sources.`,
    } });
    await opts.onCompaction?.({ dropped: planned.dropped, kept: planned.kept, ...(summary ? { summary } : {}), ...(focus ? { focus } : {}),
      ...(keptNonSystem[0] ? { firstKept: keptNonSystem[0] } : {}) });
    return { ...planned, messages: [...system, compactionMarker(planned.dropped, opts.prompt, focus, summary, taskLimitFor(keptNonSystem, planOptions)), ...keptNonSystem] };
  };
  /**
   * Self-healing after a failed provider request. Returns true when the turn
   * should be retried (the caller decrements `turns`).
   */
  const recoverFromProviderError = async (error: unknown, visible: boolean): Promise<boolean> => {
    if (opts.signal?.aborted) return false;
    if (isContextLimitError(error)) {
      if (recovery.contextCompactions >= recoveryPolicy.maxContextRecoveries) return false;
      const nonSystem = messages.filter((message) => message.role !== "system");
      if (nonSystem.length <= 2) return false;
      const keep = Math.max(2, Math.floor(nonSystem.length / 2));
      compactionOptions.taskLimit = COMPACTION_TASK_OVERFLOW_LIMIT;
      const planned = await applyCompaction({ ...compactionOptions, compactionKeep: keep, compactionTokenThreshold: undefined, force: true },
        "context_overflow");
      if (planned.compactedNow === 0) return false;
      recovery.contextCompactions++;
      await emit(opts.ui, { type: "recovery", data: { kind: "context_overflow", attempt: recovery.contextCompactions, dropped: planned.compactedNow } });
      return true;
    }
    if (visible || !isRetryableProviderError(error) || recovery.providerRetries >= recoveryPolicy.maxProviderRecoveries) return false;
    recovery.providerRetries++;
    const delayMs = providerRetryDelay(recovery.providerRetries - 1, recoveryPolicy.providerBackoffMs, error);
    await emit(opts.ui, { type: "recovery", data: { kind: "provider_backoff", attempt: recovery.providerRetries,
      maxAttempts: recoveryPolicy.maxProviderRecoveries, delayMs, nextRetryAt: Date.now() + delayMs,
      message: redactSecretsInString(error instanceof Error ? error.message : String(error)).slice(0, 500) } });
    await abortableDelay(delayMs, opts.signal);
    return true;
  };
  /** Record a definite "not run" result for each call, keeping the transcript well-formed. */
  const closeCalls = async (pending: readonly ProviderToolCall[], content: string) => {
    for (const call of pending) {
      const message: ChatMessage = { role: "tool", content, toolCallId: call.id };
      messages.push(message);
      await opts.onMessage?.(message, { turn: turns });
    }
  };

  try {
    if (opts.initialTool && !opts.signal?.aborted) {
      const delegation: ChatMessage = { role: "assistant", content: "", toolCalls: [opts.initialTool] };
      messages.push(delegation);
      await opts.onMessage?.(delegation, { turn: turns });
      await runCall(opts.initialTool);
    }
    while (turns < turnLimit) {
      if (opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      // Safe pause: no provider call or tool is running.
      if (opts.pauseRequested?.()) {
        stopReason = "paused";
        await emit(opts.ui, { type: "run_paused", data: { turns, skippedToolCalls: 0 } });
        break;
      }
      // Safe boundary: no provider call or tool is running.
      if (preTakenGuidance.length || opts.guidance?.hasPending()) await deliverGuidance();
      if (opts.background?.ready) await deliverBackground();
      turns++;
      if (turns > 1 && opts.mcpManager) ({ tools, toolSpecs } = await availableTools());
      // Run compact hook before compaction
      await hooks.run("compact", { turns, messageCount: messages.length, workspace, prompt: opts.prompt }, opts.signal).catch(() => undefined);
      if (opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      // Proactive compaction: message count, estimated size, or the size the
      // provider reported for the previous request against the known window.
      const tokenThreshold = effectiveTokenThreshold();
      compactionOptions.compactionTokenThreshold = tokenThreshold;
      const overReported = !compactedSinceResponse && tokenThreshold !== undefined && contextTokens !== undefined && contextTokens > tokenThreshold;
      const planOptions: CompactionOptions = overReported ? { ...compactionOptions, force: true } : compactionOptions;
      let planned = planCompaction(messages, planOptions);
      if (planned.compactedNow > 0) planned = await applyCompaction(planOptions, "threshold");
      const requestMessages = planned.messages.map((message) => message.attachments?.length
        ? { ...message, attachments: message.attachments.filter((source) => !sandbox.isToolPathDenied(source.path)) }
        : message);
      attributor.recordRequest(tools.map(({ spec, source, server }) => ({
        ...toolCapability(spec.name, source === "browser" || source === "host" ? "builtin" : source, {}, server), schemaChars: jsonLength(spec, SCHEMA_KEYS),
      })), injectedInstructions());
      opts.onAssistantStart?.(turns);
      const requestSpan: TelemetrySpan = telemetry.startSpan("penguin.llm.request", {
        "gen_ai.operation.name": "chat", "gen_ai.system": provider.id, "gen_ai.request.model": opts.model, "penguin.turn": turns,
      }, runSpan);
      // Visible output on this turn makes a transparent provider retry unsafe.
      let streamed = false;
      // The answer streamed so far: kept as an interrupted message when the request stops or fails midway.
      let partial = "";
      const keepPartial = async () => {
        const content = partial.trim() ? partial : "";
        partial = "";
        if (!content) return;
        const message: ChatMessage = { role: "assistant", content };
        messages.push(message);
        await opts.onMessage?.(message, { turn: turns, interrupted: true });
      };
      let response: Awaited<ReturnType<LlmProvider["chat"]>> | undefined;
      const requestStart = performance.now();
      try {
        response = await provider.chat({
          messages: requestMessages,
          tools: toolSpecs.length > 0 ? toolSpecs : undefined,
          model: opts.model,
          temperature: opts.temperature,
          ...(opts.maxTokens === undefined ? {} : { maxTokens: opts.maxTokens }),
          reasoning: opts.reasoning,
          requireReasoningEffort: opts.requireReasoningEffort,
          signal: opts.signal,
          onDelta: opts.onDelta ? (text) => { streamed = true; partial += text; noteToken(); opts.onDelta?.(text, turns); } : undefined,
          onReasoning: opts.onReasoning ? (text) => { streamed = true; noteToken(); opts.onReasoning?.(turns, text); } : undefined,
          onReasoningDelta: opts.onReasoningDelta ? (delta) => { streamed = true; noteToken(); opts.onReasoningDelta?.(turns, delta); } : undefined,
          onStatus: opts.onStatus,
        });
        timing.providerMs += Math.round(performance.now() - requestStart);
      } catch (error) {
        timing.providerMs += Math.round(performance.now() - requestStart);
        if (!opts.signal?.aborted) {
          requestSpan.fail(error);
          requestSpan.end();
          if (await recoverFromProviderError(error, streamed)) {
            // The failed request does not count as a model turn.
            turns--;
            continue;
          }
          await keepPartial().catch(() => undefined);
          throw error;
        }
        response = undefined;
      }
      if (!response || opts.signal?.aborted) {
        requestSpan.end();
        // Storage trouble must not turn a stop into a failure.
        await keepPartial().catch(() => undefined);
        stopReason = "aborted";
        break;
      }
      const reportedPrompt = response.usage?.promptTokens;
      const reportedCompletion = response.usage?.completionTokens;
      const turnReported: TokenUsage = {};
      const turnEstimated: TokenUsage = {};
      addUsage(turnReported, "promptTokens", reportedPrompt);
      addUsage(turnReported, "completionTokens", reportedCompletion);
      addUsage(turnReported, "totalTokens", response.usage?.totalTokens);
      addUsage(turnReported, "cachedInputTokens", response.usage?.cachedInputTokens);
      addUsage(turnReported, "cacheCreationInputTokens", response.usage?.cacheCreationInputTokens);
      addUsage(turnReported, "reasoningOutputTokens", response.usage?.reasoningOutputTokens);
      if (reportedPrompt === undefined) {
        addUsage(turnEstimated, "promptTokens", estimateMessageTokens(requestMessages));
      }
      if (reportedCompletion === undefined) {
        addUsage(turnEstimated, "completionTokens", estimateTokens(response.content + JSON.stringify(response.toolCalls.map(({ name, args }) => ({ name, args })))));
      }
      for (const [key, value] of Object.entries(turnReported)) addUsage(usageDetails.reported, key as keyof TokenUsage, value);
      for (const [key, value] of Object.entries(turnEstimated)) addUsage(usageDetails.estimated, key as keyof TokenUsage, value);
      const turnHitRate = cacheHitRate(reportedPrompt, response.cache);
      if (response.cache) {
        cacheTotals.reported++;
        cacheTotals.read += response.cache.readTokens ?? 0;
        cacheTotals.write += response.cache.writeTokens ?? 0;
        if (reportedPrompt !== undefined && response.cache.readTokens !== undefined) {
          cacheTotals.rated = true;
          cacheTotals.input += response.cache.promptIncludesCache ? reportedPrompt
            : reportedPrompt + response.cache.readTokens + (response.cache.writeTokens ?? 0);
        }
      } else cacheTotals.unreported++;
      const pricedModel = response.model ?? response.route?.model ?? opts.model;
      costs.add({ promptTokens: reportedPrompt, completionTokens: reportedCompletion, cache: response.cache },
        priceFor(opts.prices, response.route?.id ?? provider.id, pricedModel));
      if (response.rateLimits) {
        lastRateLimits = response.rateLimits;
        limits.record({ providerId: response.route?.id ?? provider.id, providerProfileId: response.route?.profileId, model: pricedModel }, response.rateLimits);
      }
      if (turnUsage.length >= 500) turnUsage.shift();
      turnUsage.push({ turn: turns, ...(response.model ? { model: response.model } : {}), reported: turnReported, estimated: turnEstimated,
        ...(response.finishReason ? { finishReason: response.finishReason } : {}), ...(turnHitRate === undefined ? {} : { cacheHitRate: turnHitRate }) });
      requestSpan.setAttributes({
        "gen_ai.response.model": response.model, "gen_ai.response.finish_reasons": response.finishReason,
        "gen_ai.usage.input_tokens": reportedPrompt, "gen_ai.usage.output_tokens": reportedCompletion,
        "gen_ai.usage.cache_read_input_tokens": response.cache?.readTokens, "gen_ai.usage.cache_creation_input_tokens": response.cache?.writeTokens,
        "penguin.provider": response.route?.id ?? provider.id, "penguin.usage.source": reportedPrompt === undefined ? "estimated" : "reported",
      });
      requestSpan.end();
      usage.promptTokens += reportedPrompt ?? 0;
      usage.completionTokens += reportedCompletion ?? 0;
      if (route && (route.id !== response.route?.id || route.profileId !== response.route?.profileId ||
          route.model !== response.route?.model)) contextWindow = undefined;
      route = response.route;
      actualModel = response.model;
      modelSource = actualModel ? "reported" : "requested";
      contextWindow = response.contextWindow ?? contextWindow;
      knownContextWindow = positiveInteger(contextWindow) ?? initialContextWindow;
      compactedSinceResponse = false;
      const requestContextTokens = response.contextTokens ?? reportedPrompt;
      contextTokens = requestContextTokens ?? estimateMessageTokens(requestMessages);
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
        ...(response.cache ? { cache: response.cache } : {}),
        ...(response.rateLimits ? { rateLimits: response.rateLimits } : {}),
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
        ...(response.reasoning ? { reasoning: response.reasoning } : {}),
      };
      messages.push(assistant);
      await opts.onMessage?.(assistant, { turn: turns, reasoning: response.reasoning });
      if (assistant.content) await emit(opts.ui, { type: "agent_thought", data: assistant.content });

      if (truncated) {
        // Tool arguments from a truncated completion may be incomplete, and the
        // model never finished its turn. Do not execute them, and always close them
        // so history/session replay sees a definite "not run" result.
        if (calls.size) await closeCalls([...calls.values()], TURN_TRUNCATED_SKIPPED_RESULT);
        if (recovery.truncationContinuations < recoveryPolicy.maxTruncationRecoveries && !opts.signal?.aborted &&
            !opts.pauseRequested?.() && (turns < turnLimit || await continueSegment())) {
          recovery.truncationContinuations++;
          // Steering for the next request only; it is not saved as a user message.
          messages.push({ role: "user", content: TRUNCATION_RECOVERY_GUIDANCE });
          await emit(opts.ui, { type: "recovery", data: { kind: "truncated", attempt: recovery.truncationContinuations,
            skippedToolCalls: calls.size, finishReason: finishReason ?? null } });
          continue;
        }
        stopReason = "truncated";
        await emit(opts.ui, {
          type: "log",
          data: `Response truncated by the model output limit (${finishReason ?? "unknown"}).`,
        });
        break;
      }
      if (!calls.size) {
        // Guidance that arrived during the final answer gets its own model turn.
        if ((preTakenGuidance.length || opts.guidance?.hasPending()) && !opts.signal?.aborted && (turns < turnLimit || await continueSegment())) continue;
        // Background tasks still work: their results get their own model turn.
        if (await awaitBackground()) continue;
        if (opts.signal?.aborted) {
          stopReason = "aborted";
          break;
        }
        // Paused while helpers still work: a safe pause, like one between model turns.
        if (opts.pauseRequested?.() && (opts.background?.running || opts.background?.ready)) {
          stopReason = "paused";
          await emit(opts.ui, { type: "run_paused", data: { turns, skippedToolCalls: 0 } });
          break;
        }
        if (!assistant.content.trim()) {
          await emit(opts.ui, { type: "log", data: "The model ended its turn without an answer or a tool call. Send the message again or choose another model." });
        }
        break;
      }

      if (turns >= turnLimit && !await continueSegment()) {
        // Do not run tools whose results the model can no longer consume. Each
        // proposed call gets a definite "not run" result, so the saved history
        // stays well-formed and a later /continue never mistakes it for an
        // interrupted call that may have had side effects.
        stopReason = "max-turns";
        for (const call of calls.values()) {
          const message: ChatMessage = { role: "tool", content: TURN_LIMIT_SKIPPED_RESULT, toolCallId: call.id };
          messages.push(message);
          skippedToolCalls++;
          await opts.onMessage?.(message, { turn: turns });
        }
        await emit(opts.ui, { type: "turn_limit", data: { action: "stopped", ...turnLimitState(), skippedToolCalls } });
        break;
      }
      const pending = [...calls.values()];
      for (let index = 0, size = 1; index < pending.length; index += size) {
        // Safe pause: a running tool finishes; unstarted calls are recorded as not run.
        if (opts.pauseRequested?.() && !opts.signal?.aborted) {
          const skipped = pending.slice(index);
          await closeCalls(skipped, TURN_PAUSED_SKIPPED_RESULT);
          stopReason = "paused";
          await emit(opts.ui, { type: "run_paused", data: { turns, skippedToolCalls: skipped.length } });
          break;
        }
        // Steering guidance: take first so it cannot be cancelled after skipping, then skip unstarted calls.
        if (opts.guidance?.hasSteerPending?.() && !opts.signal?.aborted) {
          preTakenGuidance.push(...opts.guidance.take());
          const skipped = pending.slice(index);
          await emit(opts.ui, { type: "recovery", data: { kind: "steered", skippedToolCalls: skipped.length } });
          await closeCalls(skipped, TURN_STEERED_SKIPPED_RESULT);
          break;
        }
        size = batchSize(pending, index);
        // Results are recorded in call order, whichever finishes first.
        for (const outcome of await Promise.all(pending.slice(index, index + size).map(executeCall))) await commitCall(outcome);
        if (loopGuardTripped) {
          await closeCalls(pending.slice(index + size), LOOP_GUARD_SKIPPED_RESULT);
          stopReason = "loop-guard";
          break;
        }
      }
      if (opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      if (stopReason === "paused" || stopReason === "loop-guard") break;
    }
  } catch (error) {
    loopFailed = true;
    runSpan.fail(error);
    throw error;
  } finally {
    opts.guidance?.close(opts.signal?.aborted ? "stopped" : loopFailed ? "failed"
      : stopReason === "max-turns" || (opts.guidance.hasPending() && turns >= turnLimit) ? "max_turns"
        : stopReason === "truncated" ? "truncated" : stopReason === "loop-guard" ? "failed" : "completed");
    await hooks.run("stop", { turns, workspace }, opts.signal).catch(() => undefined);
    runSpan.setAttributes({ "penguin.turns": turns, "penguin.stop_reason": opts.signal?.aborted ? "aborted" : stopReason, "penguin.truncated": truncated,
      "penguin.provider": route?.id ?? provider.id, "gen_ai.response.model": actualModel,
      "gen_ai.usage.input_tokens": usageDetails.reported.promptTokens, "gen_ai.usage.output_tokens": usageDetails.reported.completionTokens,
      "gen_ai.usage.cache_read_input_tokens": usageDetails.reported.cachedInputTokens, "penguin.cost.status": costs.snapshot().status });
    runSpan.end();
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
    turnUsage,
    cache: {
      ...(cacheTotals.reported ? { readTokens: cacheTotals.read, writeTokens: cacheTotals.write } : {}),
      reportedResponses: cacheTotals.reported, unreportedResponses: cacheTotals.unreported,
      ...(cacheTotals.rated && cacheTotals.input > 0 ? { hitRate: Math.min(1, cacheTotals.read / cacheTotals.input) } : {}),
    },
    cost: costs.snapshot(),
    attribution: attributor.snapshot(),
    compaction,
    ...(lastRateLimits ? { rateLimits: lastRateLimits } : {}),
    activeRules: selectedRules.inline.map((rule) => rule.id),
    turnLimit: { segmentTurns: maxTurns, maxTurns: Number.isFinite(turnLimit) ? turnLimit : 0, autoContinued, autoContinueLimit,
      reached: stopReason === "max-turns", skippedToolCalls },
    recovery,
    timing: { ...timing },
    durationMs: Date.now() - startedAt,
    ...(firstTokenAt === undefined ? {} : { firstTokenMs: firstTokenAt - startedAt }) };
}

function addUsage(target: TokenUsage, key: keyof TokenUsage, value: number | undefined): void {
  if (value !== undefined && Number.isFinite(value) && value >= 0) {
    target[key] = (target[key] ?? 0) + value;
  }
}

const SCHEMA_KEYS = ["name", "description", "inputSchema"];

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

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

async function notify(
  sink: AgentLoopOptions["onMessage"],
  message: ChatMessage,
): Promise<void> {
  if (sink) await sink(message);
}
