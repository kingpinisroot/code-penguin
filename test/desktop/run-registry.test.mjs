import assert from "node:assert/strict";
import { test } from "node:test";

import { RUN_LIMITS, RunRegistry } from "../../src/desktop/run-registry.ts";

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
