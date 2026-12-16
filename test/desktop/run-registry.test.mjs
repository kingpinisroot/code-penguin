import assert from "node:assert/strict";
import { test } from "node:test";

import { recordRunUsage, RUN_LIMITS, RunEventLog, RunRegistry } from "../../src/desktop/run-registry.ts";

const code = (fn) => { try { fn(); } catch (error) { return [error.status, error.code, error.details]; } return undefined; };

test("runs are limited per window and per conversation", () => {
  const runs = new RunRegistry(2);
  runs.begin({ id: "r1", kind: "chat", sessionId: "s1" });
  assert.deepEqual(code(() => runs.begin({ id: "r2", kind: "chat", sessionId: "s1" })), [409, "session_busy", { runId: "r1" }]);
  runs.begin({ id: "r2", kind: "chat" });
  assert.deepEqual(code(() => runs.begin({ id: "r3", kind: "tool" })), [429, "run_limit", { limit: 2, active: 2 }]);
  // A new chat binds its session once known; a second binding is refused.
  runs.attachSession("r2", "s2");
  assert.deepEqual(code(() => runs.attachSession("r1", "s2")), [409, "session_busy", { runId: "r2" }]);
  assert.equal(runs.bySession("s2").id, "r2");
  runs.end("r1");
  runs.end("r1");
  assert.equal(runs.size, 1);
  assert.equal(RUN_LIMITS.perWindow, new RunRegistry().limit);
});

test("ending a run denies its open approvals; approvals resolve only within their run", () => {
  const runs = new RunRegistry();
  const a = runs.begin({ id: "a", kind: "chat" });
  const b = runs.begin({ id: "b", kind: "chat" });
  const replies = [];
  a.approvals.set("ap-1", (reply) => replies.push(["a", reply.allow]));
  b.approvals.set("ap-2", (reply) => replies.push(["b", reply.allow]));
  assert.equal(runs.byApproval("ap-2").slot.id, "b");
  assert.equal(runs.byApproval("nope"), undefined);
  assert.deepEqual(runs.list().map(({ id, pendingApprovals }) => [id, pendingApprovals]), [["a", 1], ["b", 1]]);
  runs.end("a");
  assert.deepEqual(replies, [["a", false]]);
  assert.equal(runs.byApproval("ap-1"), undefined);
});

test("pending approvals carry requester only for delegates and subagents", () => {
  const runs = new RunRegistry();
  const slot = runs.begin({ id: "r1", kind: "chat", sessionId: "s1" });
  const base = {
    runId: "r1", sessionId: "s1", projectId: null, kind: "tool", tool: "bash", reason: "",
    summary: "bash: ls", args: { command: "ls" }, canRemember: true, expiresAt: 10,
    batchIndex: 1, batchCount: 1, eventSeq: 1, redacted: true,
  };
  const add = (id, createdAt, extra = {}) => {
    slot.approvals.set(id, () => {});
    slot.pending.set(id, { ...base, id, createdAt, ...extra });
  };
  add("lead", 1);
  add("delegate", 2, { requester: "delegate" });
  add("subagent", 3, { requester: "subagent" });

  const pending = runs.pendingApprovals({ runId: "r1" });
  assert.deepEqual(pending.map(({ id }) => id), ["lead", "delegate", "subagent"]);
  assert.equal("requester" in pending[0], false, "lead approvals omit requester");
  assert.equal(pending[0].requester, undefined);
  assert.equal(pending[1].requester, "delegate");
  assert.equal(pending[2].requester, "subagent");
  assert.equal(runs.pendingApprovals({ sessionId: "s1" }).length, 3);
  assert.deepEqual(runs.pendingApprovals({ runId: "other" }), []);
});

test("duplicate request IDs are refused while active and for a while after", () => {
  let now = 0;
  const runs = new RunRegistry(3, () => now);
  runs.begin({ id: "r1", kind: "chat", clientRequestId: "req-1" });
  assert.deepEqual(code(() => runs.begin({ id: "r2", kind: "chat", clientRequestId: "req-1" })), [409, "duplicate_request", { runId: "r1", active: true }]);
  runs.end("r1");
  assert.deepEqual(code(() => runs.begin({ id: "r2", kind: "chat", clientRequestId: "req-1" })), [409, "duplicate_request", { runId: "r1", active: false }]);
  now += RUN_LIMITS.requestMemoryMs;
  assert.equal(runs.begin({ id: "r2", kind: "chat", clientRequestId: "req-1" }).id, "r2");
  assert.deepEqual(code(() => runs.begin({ id: "r3", kind: "chat", clientRequestId: "x".repeat(129) })), [400, "invalid_request_id", undefined]);
});

test("stopSessions aborts only the affected runs and waits for them to end", async () => {
  const runs = new RunRegistry();
  const a = runs.begin({ id: "a", kind: "chat", sessionId: "s1" });
  const b = runs.begin({ id: "b", kind: "chat", sessionId: "s2" });
  a.abort.signal.addEventListener("abort", () => setTimeout(() => runs.end("a"), 20));
  const started = Date.now();
  await runs.stopSessions(["s1"]);
  assert.ok(Date.now() - started >= 15);
  assert.equal(b.abort.signal.aborted, false);
  assert.deepEqual(runs.list().map(({ id }) => id), ["b"]);
  // A run that never ends times out with a stable code.
  await assert.rejects(runs.stopSessions(["s2"], 30), { code: "stop_timeout" });
  assert.equal(b.abort.signal.aborted, true);
  runs.abortAll();
});

test("pause requests reach only runs that can pause", () => {
  const runs = new RunRegistry(3);
  const chat = runs.begin({ id: "chat", kind: "chat", sessionId: "s1" });
  chat.canPause = true;
  runs.begin({ id: "tool", kind: "tool" });
  assert.deepEqual(runs.list().map(({ id, canPause, pauseRequested }) => [id, canPause, pauseRequested]),
    [["chat", true, false], ["tool", false, false]]);
  assert.deepEqual(code(() => runs.requestPause("tool")), [400, "pause_unsupported", undefined]);
  assert.deepEqual(code(() => runs.requestPause("gone")), [409, "run_ended", undefined]);
  assert.deepEqual(code(() => runs.requestPause(42)), [409, "run_ended", undefined]);
  assert.equal(runs.requestPause("chat").pauseRequested, true);
  assert.equal(runs.requestPause("chat").id, "chat", "idempotent while active");
  assert.equal(runs.list().find(({ id }) => id === "chat").pauseRequested, true);
  runs.end("chat");
  assert.deepEqual(code(() => runs.requestPause("chat")), [409, "run_ended", undefined]);
});

test("run telemetry folds model_usage events and carries cost only when priced", () => {
  const runs = new RunRegistry();
  const slot = runs.begin({ id: "r1", kind: "chat" });
  assert.equal("telemetry" in runs.summary(slot), false);
  recordRunUsage(slot, null, () => undefined, 100);
  recordRunUsage(slot, { usage: {} }, () => undefined, 100);
  assert.equal(slot.telemetry, undefined);

  // A context-only update creates telemetry without counting a model response.
  recordRunUsage(slot, { providerId: "prov", requestedModel: "m1", contextTokens: 25, contextTokensSource: "estimated", contextWindow: 100 },
    () => undefined, 110);
  assert.equal(slot.telemetry.responses, 0);
  assert.deepEqual(slot.telemetry.tokens, { reported: {}, estimated: {} });
  assert.deepEqual(slot.telemetry.context, { tokens: 25, source: "estimated", window: 100, percent: 25 });
  assert.deepEqual(slot.telemetry.model, { provider: "prov", model: "m1" });
  assert.equal(slot.telemetry.cost, undefined);

  const prices = [];
  const price = (provider, model) => {
    prices.push([provider, model]);
    return { currency: "USD", inputPerMillion: 1_000_000, outputPerMillion: 2_000_000 };
  };
  recordRunUsage(slot, {
    providerId: "prov", requestedModel: "m1", contextTokens: 20, contextTokensSource: "reported", contextWindow: 100,
    usage: { reported: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, estimated: { promptTokens: 3 } },
  }, price, 120);
  assert.deepEqual(prices, [["prov", "m1"]]);
  assert.equal(slot.telemetry.responses, 1);
  assert.deepEqual(slot.telemetry.tokens, {
    reported: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, estimated: { promptTokens: 3 },
  });
  assert.deepEqual(slot.telemetry.context, { tokens: 20, source: "reported", window: 100, percent: 20 });
  assert.equal(slot.telemetry.updatedAt, 120);
  assert.deepEqual(slot.telemetry.cost, {
    status: "priced", currency: "USD", amount: 20, pricedResponses: 1, unpricedResponses: 0,
    reasons: [], priceSource: "user-config",
  });

  // A later context-only update moves context and keeps model/window, without a new response.
  recordRunUsage(slot, { contextTokens: 50, contextTokensSource: "reported" }, price, 130);
  assert.equal(slot.telemetry.responses, 1);
  assert.deepEqual(slot.telemetry.context, { tokens: 50, source: "reported", window: 100, percent: 50 });
  assert.deepEqual(slot.telemetry.model, { provider: "prov", model: "m1" });
  assert.equal(prices.length, 1, "a context-only update is not priced");

  // A second response sums counters and changes the model; unpriced makes cost partial.
  recordRunUsage(slot, {
    providerId: "other", actualModel: "m2", contextTokens: 10, contextTokensSource: "reported", contextWindow: 200,
    usage: { reported: { promptTokens: 4, completionTokens: 2 } },
  }, () => undefined, 140);
  assert.equal(slot.telemetry.responses, 2);
  assert.deepEqual(slot.telemetry.tokens.reported, { promptTokens: 14, completionTokens: 7, totalTokens: 15 });
  assert.deepEqual(slot.telemetry.model, { provider: "other", model: "m2" });
  assert.deepEqual(slot.telemetry.context, { tokens: 10, source: "reported", window: 200, percent: 5 });
  assert.deepEqual(slot.telemetry.cost, {
    status: "partial", currency: "USD", amount: 20, pricedResponses: 1, unpricedResponses: 1,
    reasons: ["no-price"], priceSource: "user-config",
  });

  // Summary and ended copies are snapshots, not live references.
  const summary = runs.summary(slot);
  assert.ok(summary.telemetry);
  summary.telemetry.tokens.reported.promptTokens = 999;
  assert.equal(slot.telemetry.tokens.reported.promptTokens, 14);
  runs.end("r1");
  const ended = runs.ended("r1");
  assert.deepEqual(ended.telemetry, slot.telemetry);

  // Without a configured price there is no cost, even with reported counters.
  const unpriced = runs.begin({ id: "r2", kind: "chat" });
  recordRunUsage(unpriced, {
    providerId: "prov", requestedModel: "m2", usage: { reported: { promptTokens: 4, completionTokens: 2 } },
  }, () => undefined, 200);
  assert.equal(unpriced.telemetry.responses, 1);
  assert.deepEqual(unpriced.telemetry.tokens, {
    reported: { promptTokens: 4, completionTokens: 2 }, estimated: {},
  });
  assert.equal("cost" in unpriced.telemetry, false);
  assert.equal(unpriced.telemetry.context, null);
  assert.deepEqual(unpriced.telemetry.model, { provider: "prov", model: "m2" });
});

test("run event logs number events, keep a bounded replay, flag gaps and broadcast unnumbered lines", () => {
  let now = 1000;
  const log = new RunEventLog({ events: 3, bytes: 100_000 }, () => now += 5);
  const counts = [];
  log.onSubscribers = (count) => counts.push(count);
  const live = [];
  let liveEnded = false;
  const liveSink = {
    write(line) { live.push(JSON.parse(line)); },
    end() { liveEnded = true; },
  };
  assert.equal(log.attach(liveSink, 0, () => []), true);
  assert.deepEqual(counts, [1]);
  assert.equal(log.push("one", { a: 1 }), 1);
  assert.equal(log.push("two", { b: 2 }, { b: "redacted" }), 2);
  assert.equal(log.push("three", { c: 3 }), 3);
  assert.equal(log.push("four", { d: 4 }), 4);
  assert.equal(log.lastSeq, 4);
  assert.equal(log.firstSeq, 2, "the oldest event beyond the bound is dropped");
  // Live subscribers see the original payload; replay keeps the stored copy.
  assert.deepEqual(live.map(({ type, data, seq }) => [type, data, seq]), [
    ["one", { a: 1 }, 1], ["two", { b: 2 }, 2], ["three", { c: 3 }, 3], ["four", { d: 4 }, 4],
  ]);
  assert.equal(log.retains(1), false);
  assert.equal(log.retains(2), true);
  log.broadcast("ping", { seq: 4 });
  const ping = live.at(-1);
  assert.deepEqual(ping, { type: "ping", data: { seq: 4 }, at: now });
  assert.equal("seq" in ping, false);
  assert.equal(log.lastSeq, 4, "broadcast lines are not numbered or kept");

  const replay = (after) => {
    const lines = [];
    const sink = {
      write(line) { lines.push(JSON.parse(line)); },
      end() {},
    };
    assert.equal(log.attach(sink, after, (range) => [
      JSON.stringify({ type: "attached", data: { replay: range } }) + "\n",
    ]), true);
    return { lines, sink };
  };

  const gap = replay(0);
  assert.deepEqual(gap.lines[0].data.replay, { from: 2, to: 4, gap: true });
  assert.deepEqual(gap.lines.slice(1).map(({ type, seq }) => [type, seq]), [["two", 2], ["three", 3], ["four", 4]]);
  assert.deepEqual(gap.lines[1].data, { b: "redacted" }, "replay uses the stored copy, not the live payload");
  assert.equal(counts.at(-1), 2);
  log.detach(gap.sink);
  assert.equal(counts.at(-1), 1);

  const exact = replay(1);
  assert.deepEqual(exact.lines[0].data.replay, { from: 2, to: 4, gap: false });
  assert.deepEqual(exact.lines.slice(1).map(({ seq }) => seq), [2, 3, 4]);
  log.detach(exact.sink);

  const tail = replay(3);
  assert.deepEqual(tail.lines[0].data.replay, { from: 4, to: 4, gap: false });
  assert.deepEqual(tail.lines.slice(1).map(({ type, seq }) => [type, seq]), [["four", 4]]);
  log.detach(tail.sink);

  const ended = [];
  const endSink = { write() {}, end() { ended.push("ended"); } };
  assert.equal(log.attach(endSink, 4, () => []), true);
  log.close();
  assert.equal(log.closed, true);
  assert.equal(log.attach(endSink, 0, () => []), false, "closed logs accept no new streams");
  assert.deepEqual(ended, ["ended"]);
  assert.equal(liveEnded, true);
});
