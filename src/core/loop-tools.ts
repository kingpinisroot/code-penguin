// PENGUIN: The tool side of a turn: run the calls the model proposed, record every result in the conversation, and stop a model
// that repeats the same failing call.
//
// Whether a call may run is decided in tool-runner.ts. Running (executeCall) and recording (commitCall) are separate, so calls
// that ran in parallel are still recorded in the order the model proposed them.
import { attachInlineImages } from "../llm/images.js";
import type { ChatMessage, ProviderToolCall } from "../llm/provider.js";
import { toolCapability } from "../usage/attribution.js";
import { newChangeBudget } from "./changes.js";
import type { LoopContext } from "./loop-context.js";
import type { LoopRun } from "./loop-types.js";
import { canonicalJson, withLoopGuardHint } from "./recovery.js";
import { emit, runOneTool } from "./tool-runner.js";

export function createToolCalls(context: LoopContext, run: LoopRun) {
  const { opts, workspace, permissionMode, permissions, sandbox, env, hooks, memory, plan, telemetry, attributor, provider, messages } = context;
  const { timing, recovery, recoveryPolicy } = run;
  const changeBudget = opts.captureChanges ? newChangeBudget() : undefined;
  // Doom-loop guard: consecutive identical failing tool calls (same tool and canonical arguments).
  let failingKey: string | undefined;
  let failingCount = 0;
  let loopGuardTripped = false;

  /** Execute a call without touching the conversation; commitCall records the outcome. */
  const executeCall = async (call: ProviderToolCall) => {
    const prepared = context.tools.find((item) => item.spec.name === call.name);
    const toolSpan = telemetry.startSpan("penguin.tool", { "penguin.tool.name": call.name, "penguin.tool.source": prepared?.source ?? "unknown", "penguin.turn": run.turns }, run.span);
    const started = Date.now();
    const toolResult = await runOneTool(call, {
      opts, workspace, permissionMode, permissions, plan, sandbox, hooks, env, tools: context.tools, turns: run.turns, provider, memory,
      changes: changeBudget, rules: context.rules,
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
    if (!toolResult.error && prepared?.source === "builtin") await context.activatePaths(call.name, toolResult.args ?? call.args);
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
    await opts.onMessage?.(message, { turn: run.turns, ...(toolResult.changes ? { changes: toolResult.changes } : {}) });
  };
  const runCall = async (call: ProviderToolCall) => commitCall(await executeCall(call));
  /**
   * Calls from `index` that may start together: one, unless the host allows adjacent calls of its tool in parallel.
   * A call that needs approval runs alone, so a denial with guidance or a pause still skips the calls after it.
   */
  const batchSize = (pending: readonly ProviderToolCall[], index: number): number => {
    const parallel = opts.hostTools?.parallel;
    if (!parallel || context.tools.find((item) => item.spec.name === pending[index].name)?.source !== "host") return 1;
    let size = 0;
    const startsUnasked = (call: ProviderToolCall | undefined) => call?.name === parallel.tool &&
      (permissionMode === "bypass" || permissions.checkTool(call.name, call.args, true) !== "ask");
    while (size < parallel.limit && startsUnasked(pending[index + size])) size++;
    return Math.max(1, size);
  };
  /** Record a definite "not run" result for each call, keeping the transcript well-formed. */
  const closeCalls = async (pending: readonly ProviderToolCall[], content: string) => {
    for (const call of pending) {
      const message: ChatMessage = { role: "tool", content, toolCallId: call.id };
      messages.push(message);
      await opts.onMessage?.(message, { turn: run.turns });
    }
  };
  return {
    executeCall, commitCall, runCall, batchSize, closeCalls,
    /** The same call failed too often in a row: the run must stop. */
    get loopGuardTripped() { return loopGuardTripped; },
  };
}
