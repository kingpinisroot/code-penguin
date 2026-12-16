import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { MAX_AUTO_CONTINUE, TURN_LIMIT_SKIPPED_RESULT, runAgentLoop } from "../../src/core/loop.ts";
import { ProviderHttpError, isContextLimitError } from "../../src/llm/errors.ts";
import { sessionHistory } from "../../src/cli.ts";
import { nativeLimit } from "../../src/runtime/penguin.ts";

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "penguin-turn-limit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A provider that requests one listFiles call per turn until `answerAt`. */
function scripted({ answerAt = Infinity, onTurn } = {}) {
  let turn = 0;
  return {
    get turns() { return turn; },
    provider: { id: "scripted", async chat(request) {
      turn++;
      await onTurn?.(turn, request);
      if (turn >= answerAt) return { content: "done", toolCalls: [], finishReason: "stop" };
      return { content: "", toolCalls: [{ id: `call-${turn}`, name: "listFiles", args: { path: "." } }], finishReason: "tool_calls" };
    } },
  };
}

function recorder() {
  const events = [];
  const persisted = [];
  return {
    events, persisted,
    ui: { async onEvent(event) { events.push(event); } },
    onMessage: (message, response) => { persisted.push({ message, turn: response?.turn }); },
    limits: () => events.filter(({ type }) => type === "turn_limit").map(({ data }) => data),
  };
}

/** Every tool call has exactly one result, and every result has a call. */
function assertWellFormed(messages) {
  const calls = messages.flatMap((message) => message.toolCalls?.map(({ id }) => id) ?? []);
  const results = messages.filter(({ role }) => role === "tool").map(({ toolCallId }) => toolCallId);
  assert.deepEqual([...results].sort(), [...calls].sort());
  assert.equal(new Set(calls).size, calls.length, "no duplicate tool calls");
}

test("reaching the limit records proposed calls as not run and stops", async (t) => {
  const dir = await workspace(t);
  const script = scripted();
  const record = recorder();
  const result = await runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", maxTurns: 2,
    provider: script.provider, ui: record.ui, onMessage: record.onMessage });

  assert.equal(result.stopReason, "max-turns");
  assert.equal(result.turns, 2);
  assert.deepEqual(result.turnLimit, { segmentTurns: 2, maxTurns: 2, autoContinued: 0, autoContinueLimit: 0, reached: true, skippedToolCalls: 1 });
  const ran = record.events.filter(({ type }) => type === "tool_start").length;
  assert.equal(ran, 1, "the call proposed at the limit never starts");
  const last = record.persisted.at(-1);
  assert.equal(last.message.role, "tool");
  assert.equal(last.message.toolCallId, "call-2");
  assert.equal(last.message.content, TURN_LIMIT_SKIPPED_RESULT);
  assert.equal(JSON.parse(last.message.content).notRun, true);
  assertWellFormed(result.messages);
  assert.deepEqual(record.limits(), [{ action: "stopped", turns: 2, maxTurns: 2, segmentTurns: 2, autoContinued: 0, autoContinueLimit: 0, skippedToolCalls: 1 }]);
});

test("automatic continuation runs the pending calls once and keeps turn numbers unique", async (t) => {
  const dir = await workspace(t);
  const script = scripted({ answerAt: 4 });
  const record = recorder();
  const result = await runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", maxTurns: 2, autoContinue: 1,
    provider: script.provider, ui: record.ui, onMessage: record.onMessage });

  assert.equal(result.stopReason, "complete");
  assert.equal(result.turns, 4);
  assert.equal(result.finalContent, "done");
  assert.deepEqual(result.turnLimit, { segmentTurns: 2, maxTurns: 4, autoContinued: 1, autoContinueLimit: 1, reached: false, skippedToolCalls: 0 });
  assert.deepEqual(record.limits(), [{ action: "continued", turns: 2, maxTurns: 4, segmentTurns: 2, autoContinued: 1, autoContinueLimit: 1 }]);
  // Three proposed calls, three executions, none skipped or repeated.
  assert.equal(record.events.filter(({ type }) => type === "tool_start").length, 3);
  assert.ok(!result.messages.some(({ content }) => content === TURN_LIMIT_SKIPPED_RESULT));
  assertWellFormed(result.messages);
  const assistantTurns = record.persisted.filter(({ message }) => message.role === "assistant").map(({ turn }) => turn);
  assert.deepEqual(assistantTurns, [1, 2, 3, 4]);
});

test("repeated limits continue up to the allowance, then stop cleanly", async (t) => {
  const dir = await workspace(t);
  const script = scripted();
  const record = recorder();
  const result = await runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", maxTurns: 1, autoContinue: 2,
    provider: script.provider, ui: record.ui, onMessage: record.onMessage });

  assert.equal(result.stopReason, "max-turns");
  assert.equal(result.turns, 3);
  assert.deepEqual(record.limits().map(({ action, maxTurns }) => [action, maxTurns]), [["continued", 2], ["continued", 3], ["stopped", 3]]);
  assert.equal(result.turnLimit.skippedToolCalls, 1);
  assertWellFormed(result.messages);
});

test("the allowance is bounded and validated", async (t) => {
  const dir = await workspace(t);
  const script = scripted();
  const result = await runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", maxTurns: 1, autoContinue: 1_000,
    provider: script.provider });
  assert.equal(result.turnLimit.autoContinueLimit, MAX_AUTO_CONTINUE);
  assert.equal(result.turns, MAX_AUTO_CONTINUE + 1);
  await assert.rejects(runAgentLoop({ prompt: "go", workspace: dir, autoContinue: Infinity, provider: script.provider }), /autoContinue must be finite/);
});

test("cancellation at the limit never continues and still closes the call", async (t) => {
  const dir = await workspace(t);
  const controller = new AbortController();
  const script = scripted({ onTurn: (turn) => { if (turn === 2) controller.abort(); } });
  const record = recorder();
  const result = await runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", maxTurns: 2, autoContinue: 3,
    provider: script.provider, ui: record.ui, onMessage: record.onMessage, signal: controller.signal });

  assert.equal(result.stopReason, "aborted");
  assert.equal(result.turnLimit.autoContinued, 0);
  assert.ok(!record.limits().some(({ action }) => action === "continued"));
  assert.equal(script.turns, 2);
  assertWellFormed(result.messages);
});

test("cancellation during a continued segment stops before more provider calls", async (t) => {
  const dir = await workspace(t);
  const controller = new AbortController();
  const script = scripted();
  const record = recorder();
  const ui = { async onEvent(event) {
    await record.ui.onEvent(event);
    if (event.type === "turn_limit" && event.data.action === "continued") controller.abort();
  } };
  const result = await runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", maxTurns: 1, autoContinue: 3,
    provider: script.provider, ui, onMessage: record.onMessage, signal: controller.signal });

  assert.equal(result.stopReason, "aborted");
  assert.equal(script.turns, 1, "no provider call after the cancellation");
  assert.equal(result.turnLimit.autoContinued, 1);
});

test("a provider context rejection during continuation is reported as a non-continuable limit", async (t) => {
  const dir = await workspace(t);
  const script = scripted({ onTurn: (turn) => {
    if (turn === 2) throw new ProviderHttpError(400, "This model's maximum context length is 8192 tokens.");
  } });
  // Emergency compaction is disabled here so the rejection itself is surfaced
  // (default recovery is covered in loop-recovery.test.mjs).
  await assert.rejects(runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", maxTurns: 1, autoContinue: 2,
    provider: script.provider, recovery: { maxContextRecoveries: 0 } }), (error) => isContextLimitError(error));

  assert.equal(isContextLimitError(new ProviderHttpError(413, "Request too large")), true);
  assert.equal(isContextLimitError(new ProviderHttpError(400, "prompt is too long: 210000 tokens > 200000 maximum")), true);
  assert.equal(isContextLimitError(new ProviderHttpError(400, "invalid tool schema")), false);
  assert.equal(isContextLimitError(new ProviderHttpError(500, "context length")), false);
  assert.equal(isContextLimitError(new Error("context length")), false);
  assert.deepEqual(nativeLimit(undefined, "context_limit"), { limit: { kind: "context", source: "provider", continuable: false } });
});

test("the native runtime maps the CLI result to the run limit", () => {
  assert.deepEqual(nativeLimit({ stopReason: "complete" }), {});
  assert.deepEqual(nativeLimit({ stopReason: "truncated" }), { stopReason: "truncated", limit: { kind: "output", source: "provider", continuable: true } });
  assert.deepEqual(nativeLimit({ stopReason: "max-turns", turns: 6, turnLimit: { segmentTurns: 3, maxTurns: 6, autoContinued: 1, autoContinueLimit: 1, reached: true, skippedToolCalls: 2 } }), {
    stopReason: "max-turns",
    limit: { kind: "turns", source: "application", continuable: true, turns: 6, maxTurns: 6, segmentTurns: 3, autoContinued: 1, autoContinueLimit: 1, skippedToolCalls: 2 },
  });
});

test("saved history after the limit continues without an interrupted-call warning", async (t) => {
  const dir = await workspace(t);
  const record = recorder();
  const first = await runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", maxTurns: 1,
    provider: scripted().provider, onMessage: record.onMessage });
  assert.equal(first.stopReason, "max-turns");

  // Persisted form, as the session store saves it.
  const saved = record.persisted.map(({ message }) => ({
    role: message.role, content: message.content,
    ...(message.toolCalls ? { tool_calls: message.toolCalls.map(({ id, name, args }) => ({ id, name, args })) } : {}),
    ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
  }));
  const history = sessionHistory(saved);
  assert.equal(history.at(-1).role, "tool");
  assert.equal(history.at(-1).content, TURN_LIMIT_SKIPPED_RESULT);
  assert.ok(!history.some(({ content }) => content.includes("interrupted")));

  // Manual /continue: an empty prompt resumes from the saved history.
  const seen = [];
  const next = await runAgentLoop({ prompt: "", history, workspace: dir, permissionMode: "bypass", maxTurns: 2,
    provider: { id: "scripted", async chat(request) {
      seen.push(request.messages.filter(({ role }) => role !== "system").map(({ role }) => role));
      return { content: "resumed", toolCalls: [], finishReason: "stop" };
    } } });
  assert.equal(next.stopReason, "complete");
  assert.deepEqual(seen[0], ["user", "assistant", "tool"]);
  assertWellFormed(next.messages);
});

test("omitting maxTurns leaves the loop unlimited across more than 50 turns", async (t) => {
  const dir = await workspace(t);
  const script = scripted({ answerAt: 56 });
  const record = recorder();
  const result = await runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass",
    provider: script.provider, ui: record.ui, onMessage: record.onMessage });

  assert.equal(result.stopReason, "complete");
  assert.equal(result.turns, 56);
  assert.equal(script.turns, 56);
  assert.equal(result.finalContent, "done");
  assert.deepEqual(result.turnLimit, { segmentTurns: 0, maxTurns: 0, autoContinued: 0, autoContinueLimit: 0, reached: false, skippedToolCalls: 0 });
  assert.deepEqual(record.limits(), []);
  assert.equal(record.events.filter(({ type }) => type === "tool_start").length, 55);
  assertWellFormed(result.messages);
});

test("long unlimited run compacts periodically in place without per-turn thrashing", async (t) => {
  const dir = await workspace(t);
  const script = scripted({ answerAt: 56 });
  const record = recorder();
  const result = await runAgentLoop({
    prompt: "go", workspace: dir, permissionMode: "bypass", compactionThreshold: 14, compactionKeep: 4,
    provider: script.provider, ui: record.ui, onMessage: record.onMessage,
  });

  assert.equal(result.stopReason, "complete");
  assert.equal(result.turns, 56);
  assert.ok(result.compaction.passes >= 4 && result.compaction.passes < 20, `expected periodic compaction, got ${result.compaction.passes}`);
  assert.equal(result.compaction.reloads, result.compaction.passes);
  assert.ok(result.messages.length <= 20, `expected bounded messages[], got ${result.messages.length}`);
  assertWellFormed(result.messages);
});
