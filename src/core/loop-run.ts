// PENGUIN: The turn loop of one run: request a completion, run the tools it proposed, repeat until the model finishes.
//
// Everything that ends or redirects a run is decided here, always at a safe boundary (no provider call and no tool is running):
// stop, pause, the turn limit and its continuations, truncated answers, repeated failures, user guidance and background results.
import type { ChatMessage, ProviderToolCall } from "../llm/provider.js";
import { backgroundMarker, type GuidanceItem } from "./guidance.js";
import { createLoopContext } from "./loop-context.js";
import { createRequests } from "./loop-requests.js";
import { createToolCalls } from "./loop-tools.js";
import type { AgentLoopOptions, LoopResult, LoopRun } from "./loop-types.js";
import {
  LOOP_GUARD_SKIPPED_RESULT,
  TRUNCATION_RECOVERY_GUIDANCE,
  TURN_LIMIT_SKIPPED_RESULT,
  TURN_PAUSED_SKIPPED_RESULT,
  TURN_STEERED_SKIPPED_RESULT,
  TURN_TRUNCATED_SKIPPED_RESULT,
  normalizeHistory,
  resolveRecoveryPolicy,
} from "./recovery.js";
import type { RunTiming } from "./run-timing.js";
import { emit, runStartHook } from "./tool-runner.js";

/** Hard ceiling for automatic continuations of one run. */
export const MAX_AUTO_CONTINUE = 10;

/** One run, measured in `timing`. Callers use runAgentLoop (loop.ts), which also provides `timing` to the sandbox. */
export async function runMeasuredLoop(opts: AgentLoopOptions, timing: RunTiming): Promise<LoopResult> {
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

  const context = await createLoopContext(opts, history);
  const { hooks, messages } = context;
  const span = context.telemetry.startSpan("penguin.run", { "penguin.runtime": context.runtimeId, "gen_ai.request.model": opts.model });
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
    context.addHookContext(startContext);
    await emit(opts.ui, { type: "log", data: `session_start hooks added ${startContext.length} characters of context` });
  }

  const run: LoopRun = {
    turns: 0, timing, span, recoveryPolicy: resolveRecoveryPolicy(opts.recovery),
    recovery: { contextCompactions: 0, truncationContinuations: 0, providerRetries: 0, loopGuardInterventions: 0 },
  };
  const { recovery, recoveryPolicy } = run;
  const requests = createRequests(context, run);
  const toolCalls = createToolCalls(context, run);
  const { executeCall, commitCall, runCall, batchSize, closeCalls } = toolCalls;
  let stopReason: LoopResult["stopReason"] = "complete";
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
      const saved = await opts.onMessage?.(message, { turn: run.turns + 1, guidance: { id: item.id } });
      const eventIndex = saved && typeof saved === "object" && Number.isInteger(saved.eventIndex) ? saved.eventIndex : undefined;
      queue.delivered(item.id, { turn: run.turns + 1, eventIndex });
    }
  };
  /** Commit finished background results as one message for the next model turn. */
  const deliverBackground = async () => {
    const delivery = opts.background?.take();
    if (!delivery) return;
    const message: ChatMessage = { role: "user", content: delivery.text };
    messages.push(message);
    await opts.onMessage?.(message, { turn: run.turns + 1, background: backgroundMarker(delivery) });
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
    return (tasks.ready || Boolean(opts.guidance?.hasPending())) && (run.turns < turnLimit || await continueSegment());
  };
  const turnLimitState = () => ({ turns: run.turns, maxTurns: Number.isFinite(turnLimit) ? turnLimit : 0, segmentTurns: maxTurns, autoContinued, autoContinueLimit });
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

  try {
    if (opts.initialTool && !opts.signal?.aborted) {
      const delegation: ChatMessage = { role: "assistant", content: "", toolCalls: [opts.initialTool] };
      messages.push(delegation);
      await opts.onMessage?.(delegation, { turn: run.turns });
      await runCall(opts.initialTool);
    }
    while (run.turns < turnLimit) {
      if (opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      // Safe pause: no provider call or tool is running.
      if (opts.pauseRequested?.()) {
        stopReason = "paused";
        await emit(opts.ui, { type: "run_paused", data: { turns: run.turns, skippedToolCalls: 0 } });
        break;
      }
      // Safe boundary: no provider call or tool is running.
      if (preTakenGuidance.length || opts.guidance?.hasPending()) await deliverGuidance();
      if (opts.background?.ready) await deliverBackground();
      run.turns++;
      if (run.turns > 1 && opts.mcpManager) await context.refreshTools();
      // Run compact hook before compaction
      await hooks.run("compact", { turns: run.turns, messageCount: messages.length, workspace, prompt: opts.prompt }, opts.signal).catch(() => undefined);
      if (opts.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      const response = await requests.send();
      if (response === "retry") {
        // The failed request does not count as a model turn.
        run.turns--;
        continue;
      }
      if (response === "stopped") {
        stopReason = "aborted";
        break;
      }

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
      await opts.onMessage?.(assistant, { turn: run.turns, reasoning: response.reasoning });
      if (assistant.content) await emit(opts.ui, { type: "agent_thought", data: assistant.content });

      if (requests.truncated) {
        const { finishReason } = requests;
        // Tool arguments from a truncated completion may be incomplete, and the
        // model never finished its turn. Do not execute them, and always close them
        // so history/session replay sees a definite "not run" result.
        if (calls.size) await closeCalls([...calls.values()], TURN_TRUNCATED_SKIPPED_RESULT);
        if (recovery.truncationContinuations < recoveryPolicy.maxTruncationRecoveries && !opts.signal?.aborted &&
            !opts.pauseRequested?.() && (run.turns < turnLimit || await continueSegment())) {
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
        if ((preTakenGuidance.length || opts.guidance?.hasPending()) && !opts.signal?.aborted && (run.turns < turnLimit || await continueSegment())) continue;
        // Background tasks still work: their results get their own model turn.
        if (await awaitBackground()) continue;
        if (opts.signal?.aborted) {
          stopReason = "aborted";
          break;
        }
        // Paused while helpers still work: a safe pause, like one between model turns.
        if (opts.pauseRequested?.() && (opts.background?.running || opts.background?.ready)) {
          stopReason = "paused";
          await emit(opts.ui, { type: "run_paused", data: { turns: run.turns, skippedToolCalls: 0 } });
          break;
        }
        if (!assistant.content.trim()) {
          await emit(opts.ui, { type: "log", data: "The model ended its turn without an answer or a tool call. Send the message again or choose another model." });
        }
        break;
      }

      if (run.turns >= turnLimit && !await continueSegment()) {
        // Do not run tools whose results the model can no longer consume. Each
        // proposed call gets a definite "not run" result, so the saved history
        // stays well-formed and a later /continue never mistakes it for an
        // interrupted call that may have had side effects.
        stopReason = "max-turns";
        for (const call of calls.values()) {
          const message: ChatMessage = { role: "tool", content: TURN_LIMIT_SKIPPED_RESULT, toolCallId: call.id };
          messages.push(message);
          skippedToolCalls++;
          await opts.onMessage?.(message, { turn: run.turns });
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
          await emit(opts.ui, { type: "run_paused", data: { turns: run.turns, skippedToolCalls: skipped.length } });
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
        if (toolCalls.loopGuardTripped) {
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
    span.fail(error);
    throw error;
  } finally {
    opts.guidance?.close(opts.signal?.aborted ? "stopped" : loopFailed ? "failed"
      : stopReason === "max-turns" || (opts.guidance.hasPending() && run.turns >= turnLimit) ? "max_turns"
        : stopReason === "truncated" ? "truncated" : stopReason === "loop-guard" ? "failed" : "completed");
    await hooks.run("stop", { turns: run.turns, workspace }, opts.signal).catch(() => undefined);
    span.setAttributes({ "penguin.turns": run.turns, "penguin.stop_reason": opts.signal?.aborted ? "aborted" : stopReason, ...requests.spanAttributes() });
    span.end();
  }

  if (opts.signal?.aborted) stopReason = "aborted";
  let finalContent = "";
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === "assistant") {
      finalContent = messages[index].content;
      break;
    }
  }
  return { messages, turns: run.turns, finalContent, ...requests.summary(), stopReason, ...requests.accounts(),
    activeRules: context.activeRules(),
    activePaths: context.activePaths(),
    turnLimit: { segmentTurns: maxTurns, maxTurns: Number.isFinite(turnLimit) ? turnLimit : 0, autoContinued, autoContinueLimit,
      reached: stopReason === "max-turns", skippedToolCalls },
    recovery,
    timing: { ...timing },
    durationMs: Date.now() - startedAt,
    ...(requests.firstTokenAt === undefined ? {} : { firstTokenMs: requests.firstTokenAt - startedAt }) };
}

async function notify(
  sink: AgentLoopOptions["onMessage"],
  message: ChatMessage,
): Promise<void> {
  if (sink) await sink(message);
}
