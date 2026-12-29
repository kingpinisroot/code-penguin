// PENGUIN: provider-agnostic agent loop.
// One turn = one model completion plus all requested tool executions. Permission
// checks, sandbox confinement, hooks and UI events are applied to every call.
//
// This is the loop's public face: callers and tests import it from here, never from its parts. Each part imports only parts
// above it in this list:
//   loop-types.ts     contracts: options, result, reported metadata (types only)
//   loop-context.ts   what a run works with: policy, instructions, rules, tools and the system prompt
//   loop-requests.ts  the provider side of a turn: compaction, the request, its recovery, usage and cost
//   parallel-calls.ts which calls of one response may run side by side
//   loop-tools.ts     the tool side of a turn: calls, their results and the guard against repeated failures
//   loop-run.ts       the turn loop: limits, truncation, guidance, background results, pause, stop and the result
import { runMeasuredLoop } from "./loop-run.js";
import type { AgentLoopOptions, LoopResult } from "./loop-types.js";
import { runTiming } from "./run-timing.js";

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
export { MAX_AUTO_CONTINUE } from "./loop-run.js";
export type {
  AgentLoopOptions,
  CacheStats,
  LoopResult,
  PersistedMessage,
  ResponseMetadata,
  TokenUsage,
  TurnLimitStats,
  TurnUsage,
} from "./loop-types.js";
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

export async function runAgentLoop(opts: AgentLoopOptions): Promise<LoopResult> {
  const timing = { providerMs: 0, toolMs: 0, sandboxSetupMs: 0 };
  return runTiming.run(timing, () => runMeasuredLoop(opts, timing));
}
