// PENGUIN: Contracts of the agent loop: the options of a run, its result and what it reports on the way.
//
// Types only: this module emits no code and imports no other part of the loop. loop.ts re-exports all of it but LoopRun, which
// the parts of the loop share among themselves. They import these types from here, never from loop.ts.
import type { BrowserToolHost } from "../browser/agent.js";
import type { ModelPrice } from "../config/index.js";
import type { RepoMapCache } from "../context/repomap.js";
import type { HookManager } from "../hooks/manager.js";
import type { ChatMessage, ChatRequest, LlmProvider, ProviderStatus, ProviderToolCall } from "../llm/provider.js";
import type { ProviderCacheUsage, RateLimitSnapshot } from "../llm/usage.js";
import type { McpManager } from "../mcp/client.js";
import type { MemoryFileManager } from "../memory/filesystem.js";
import type { PermissionEngine } from "../permissions/engine.js";
import type { RuntimeSkill } from "../runtime/prompt.js";
import type { AgentSettings, ProjectContext } from "../runtime/settings.js";
import type { SandboxManager } from "../sandbox/manager.js";
import type { AgentSource, SourceReference } from "../sources.js";
import type { SubagentControls } from "../subagents/control.js";
import type { SubagentDef } from "../subagents/index.js";
import type { SubagentManager } from "../subagents/manager.js";
import type { SubagentTranscript } from "../subagents/transcript.js";
import type { Telemetry, TelemetrySpan } from "../telemetry/otel.js";
import type { ConversationScope } from "../tools/types.js";
import type { Ui } from "../ui/index.js";
import type { RunAttribution } from "../usage/attribution.js";
import type { CostEstimate } from "../usage/cost.js";
import type { RateLimitRegistry } from "../usage/rateLimits.js";
import type { ChangeArtifact } from "./changes.js";
import type { CompactionInfo, CompactionStats, PriorCompaction } from "./compaction.js";
import type { BackgroundMarker, BackgroundSource, GuidanceSource } from "./guidance.js";
import type { RecoveryPolicy, RecoveryStats } from "./recovery.js";
import type { RunTiming } from "./run-timing.js";
import type { HostToolProvider, PermissionMode, ToolApprover } from "./tool-runner.js";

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
    background?: BackgroundMarker; interrupted?: true;
    /** When a call that ran beside others ended (ISO time). Its result may be saved later: results keep the order of the calls. */
    completedAt?: string }) =>
    void | PersistedMessage | Promise<void | PersistedMessage>;
  /** Record bounded change artifacts for built-in file-writing tools. */
  captureChanges?: boolean;
  onAssistantStart?: (turn: number) => void;
  /**
   * A call as the model proposed it, before its hooks run. Only called when hooks are configured: they may change the call's
   * files, and a turn checkpoint keeps the state before that. Not called for the calls of a helper.
   */
  onToolPrepare?: (call: ProviderToolCall) => void;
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
  /**
   * Workspace paths, oldest first, whose folder instructions, path-scoped rules and skills apply from the first request on.
   * A continued chat passes the paths of its earlier runs, so its system prompt stays the same and providers can reuse it.
   */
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
  /** Workspace paths the run started with or worked on, oldest first, for the `activePaths` of the chat's next run. */
  activePaths: string[];
  /** Turn-limit accounting for this run. */
  turnLimit: TurnLimitStats;
  /** Self-healing recoveries applied during this run. */
  recovery: RecoveryStats;
}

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

/** Progress of one run, shared by the parts of the loop that work on it. Internal: loop.ts does not export it. */
export interface LoopRun {
  /** Model turns started so far. Only the turn loop changes it; a failed request that is sent again does not count. */
  turns: number;
  readonly timing: RunTiming;
  /** The span of the whole run, parent of every request, tool and compaction span. */
  readonly span: TelemetrySpan;
  readonly recoveryPolicy: Required<RecoveryPolicy>;
  /** Self-healing recoveries applied so far. */
  readonly recovery: RecoveryStats;
}
