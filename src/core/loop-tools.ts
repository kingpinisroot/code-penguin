// PENGUIN: The tool side of a turn: run the calls the model proposed, record every result in the conversation, and stop a model
// that repeats the same failing call.
//
// Whether a call may run is decided in tool-runner.ts. Running (executeCall) and recording (commitCall) are separate, so calls
// that ran in parallel are still recorded in the order the model proposed them.
import { attachInlineImages } from "../llm/images.js";
import type { ChatMessage, ProviderToolCall } from "../llm/provider.js";
import { toolCapability } from "../usage/attribution.js";
import { newChangeBudget, type ChangeArtifact } from "./changes.js";
import type { LoopContext } from "./loop-context.js";
import type { LoopRun } from "./loop-types.js";
import { callOverlap } from "./parallel-calls.js";
import { canonicalJson, INTERRUPTED_RESULT, RUN_FAILED_SKIPPED_RESULT, withLoopGuardHint } from "./recovery.js";
import { emit, runOneTool } from "./tool-runner.js";

export function createToolCalls(context: LoopContext, run: LoopRun) {
  const { opts, workspace, permissionMode, permissions, sandbox, env, hooks, memory, plan, telemetry, attributor, provider, messages } = context;
  const { timing, recovery, recoveryPolicy } = run;
  const changeBudget = opts.captureChanges ? newChangeBudget() : undefined;
  // Doom-loop guard: consecutive identical failing tool calls (same tool and canonical arguments).
  let failingKey: string | undefined;
  let failingCount = 0;
  let loopGuardTripped = false;
  const callKey = (call: ProviderToolCall) => `${call.name}:${canonicalJson(call.args)}`;

  /** Proposed calls that have no result yet. */
  let open: readonly ProviderToolCall[] = [];
  let saveFailed = false;
  /** The calls of an assistant message that has just been saved. Each of them gets exactly one result. */
  const propose = (calls: readonly ProviderToolCall[]) => { open = calls; };
  /** Append one result. After a failed save nothing more is saved: a later result must not take the place of the missing one. */
  const record = async (message: ChatMessage, details: { changes?: ChangeArtifact; completedAt?: string } = {}) => {
    messages.push(message);
    open = open.filter(({ id }) => id !== message.toolCallId);
    try { await opts.onMessage?.(message, { turn: run.turns, ...details }); }
    catch (error) {
      saveFailed = true;
      throw error;
    }
  };

  /** Execute a call without touching the conversation; commitCall records the outcome. */
  const executeCall = async (call: ProviderToolCall, overlapping: boolean) => {
    const prepared = context.tools.find((item) => item.spec.name === call.name);
    const toolSpan = telemetry.startSpan("penguin.tool", { "penguin.tool.name": call.name, "penguin.tool.source": prepared?.source ?? "unknown", "penguin.turn": run.turns }, run.span);
    const started = Date.now();
    const toolResult = await runOneTool(call, {
      opts, workspace, permissionMode, permissions, plan, sandbox, hooks, env, tools: context.tools, turns: run.turns, provider, memory,
      changes: changeBudget, rules: context.rules, overlapping,
    });
    const ended = Date.now();
    const durationMs = ended - started;
    timing.toolMs += durationMs;
    toolSpan.setAttributes({ "penguin.tool.outcome": toolResult.error ? "error" : "ok", "penguin.duration_ms": durationMs });
    toolSpan.end();
    return { call, prepared, toolResult, durationMs, ...(overlapping ? { completedAt: new Date(ended).toISOString() } : {}) };
  };
  const commitCall = async ({ call, prepared, toolResult, durationMs, completedAt }: Awaited<ReturnType<typeof executeCall>>) => {
    if (prepared) {
      const capability = toolCapability(call.name, prepared.source === "browser" || prepared.source === "host" ? "builtin" : prepared.source, toolResult.args ?? call.args, prepared.server);
      attributor.recordToolCall(capability.kind, capability.id, { resultChars: toolResult.content.length, durationMs, error: Boolean(toolResult.error) });
    }
    let content = toolResult.content;
    let guard: "loop_guard" | "loop_guard_stop" | undefined;
    // A stopped run ends its calls with "Run stopped"; that is no repeated failure.
    if (toolResult.error && !opts.signal?.aborted) {
      const key = callKey(call);
      failingCount = key === failingKey ? failingCount + 1 : 1;
      failingKey = key;
      if (failingCount >= 3) content = withLoopGuardHint(content, failingCount, recoveryPolicy.maxIdenticalErrors);
      if (failingCount >= recoveryPolicy.maxIdenticalErrors) {
        loopGuardTripped = true;
        guard = "loop_guard_stop";
      } else if (failingCount >= 3) guard = "loop_guard";
      if (guard) recovery.loopGuardInterventions++;
    } else {
      failingKey = undefined;
      failingCount = 0;
    }
    const message: ChatMessage = { role: "tool", content, toolCallId: call.id };
    // Screenshot bytes go to the model for this run only; the transcript keeps the text.
    if (toolResult.images) attachInlineImages(message, toolResult.images);
    // Recorded before anything is reported: a renderer that fails ends the run, but must not cost the result.
    await record(message, { ...(toolResult.changes ? { changes: toolResult.changes } : {}), ...(completedAt ? { completedAt } : {}) });
    if (!toolResult.error && prepared?.source === "builtin") await context.activatePaths(call.name, toolResult.args ?? call.args);
    if (guard) await emit(opts.ui, { type: "recovery", data: { kind: guard, tool: call.name, count: failingCount } });
  };
  /**
   * Run calls side by side. A result is recorded as soon as every call before it has one, so a crash only costs what had to wait
   * for an earlier call. Returns when all of them have ended: none keeps working unseen. A call that breaks the run, while it works
   * or before its result is recorded, gets an "interrupted" result in its place. The others keep theirs, and then the error is thrown.
   */
  const runCalls = async (calls: readonly ProviderToolCall[]) => {
    const failures: unknown[] = [];
    // A later call may fail while an earlier one still works, so every outcome is handled from the start.
    const running = calls.map((call) => executeCall(call, calls.length > 1)
      .then((ended) => ({ ended }), (error: unknown) => ({ error, ended: undefined })));
    for (const [index, work] of running.entries()) {
      const outcome = await work;
      try {
        if (!outcome.ended) throw outcome.error;
        if (!saveFailed) await commitCall(outcome.ended);
      } catch (error) { failures.push(error); }
      // It started, so it must not stay open: closeOpenCalls would say that it had no effect.
      if (saveFailed || !open.some(({ id }) => id === calls[index].id)) continue;
      await record({ role: "tool", content: INTERRUPTED_RESULT, toolCallId: calls[index].id }).catch((error: unknown) => { failures.push(error); });
    }
    if (failures.length) throw failures[0];
  };
  /**
   * Calls from `index` that may start together: one, unless adjacent calls of its tool may overlap (parallel-calls.ts).
   * A call that needs approval runs alone, so a denial with guidance or a pause still skips the calls after it. Nothing starts
   * beside a call after which the doom-loop guard could stop the run, so it skips the same calls as without overlap.
   */
  const batchSize = (pending: readonly ProviderToolCall[], index: number): number => {
    const { name } = pending[index];
    const overlap = callOverlap(name, context);
    if (!overlap) return 1;
    const mayJoin = (call: ProviderToolCall | undefined): call is ProviderToolCall => call?.name === name && overlap.allows(call);
    let size = 0;
    // The failures in a row if every call of the batch failed.
    let key = failingKey;
    let failures = failingCount;
    for (let call = pending[index]; size < overlap.limit && mayJoin(call); call = pending[index + size]) {
      size++;
      failures = callKey(call) === key ? failures + 1 : 1;
      key = callKey(call);
      if (failures >= recoveryPolicy.maxIdenticalErrors) break;
    }
    return Math.max(1, size);
  };
  /** Record a definite "not run" result for each call, keeping the transcript well-formed. */
  const closeCalls = async (pending: readonly ProviderToolCall[], content: string) => {
    for (const call of pending) await record({ role: "tool", content, toolCallId: call.id });
  };
  /** An error ends the run: no proposed call may stay without a result in the saved chat. */
  const closeOpenCalls = async () => {
    if (!saveFailed) await closeCalls(open, RUN_FAILED_SKIPPED_RESULT);
  };
  return {
    propose, runCalls, batchSize, closeCalls, closeOpenCalls,
    /** The same call failed too often in a row: the run must stop. */
    get loopGuardTripped() { return loopGuardTripped; },
  };
}
