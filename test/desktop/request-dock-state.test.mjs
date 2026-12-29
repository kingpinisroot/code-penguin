import assert from "node:assert/strict";
import { test } from "node:test";

import {
  continuationKind,
  continuationOf,
  createRequestDock,
  requestKind,
} from "../../src/desktop/request-dock-state.ts";

const OWNER = { runId: "run-1", sessionId: "sess-1", projectId: "proj-1" };

const request = (id, extra = {}) => ({
  id, runId: "run-1", sessionId: "sess-1", projectId: "proj-1", kind: "tool",
  title: "Chat", tool: "bash", reason: "Run a command", summary: `summary ${id}`,
  args: { command: `echo ${id}` }, canRemember: true, createdAt: 10, expiresAt: 10_000,
  batchIndex: 1, batchCount: 1, eventSeq: 1, redacted: true, ...extra,
});

const closedRecord = (requestExtra, closed) => {
  const dock = createRequestDock(OWNER, { now: () => 777 });
  const req = request("x", { createdAt: 1, ...requestExtra });
  assert.equal(dock.open(req), true);
  const record = dock.close({ id: "x", tool: req.tool, ...closed });
  assert.ok(record);
  return { dock, record };
};

test("requestKind classifies run requests and continuationKind classifies run ends", () => {
  assert.equal(requestKind({ kind: "tool" }), "approval");
  assert.equal(requestKind({ kind: "input", form: "secrets" }), "secrets");
  assert.equal(requestKind({ kind: "input", form: "questions" }), "questions");
  assert.equal(requestKind({ kind: "input" }), "questions");
  assert.equal(requestKind({ kind: "elicitation" }), "elicitation");
  assert.equal(requestKind({ kind: "permission" }), "permission");
  assert.equal(requestKind({}), "approval");

  assert.equal(continuationKind({ state: "paused" }), "paused");
  assert.equal(continuationKind({ state: "paused", reason: "turns" }), "paused");
  assert.equal(continuationKind({ state: "failed", reason: "turns" }), "turn-limit");
  assert.equal(continuationKind({ state: "failed", reason: "loop-guard" }), "loop-guard");
  assert.equal(continuationKind({ state: "failed", reason: "context" }), null);
  assert.equal(continuationKind({ state: "failed" }), null);
  assert.equal(continuationKind({ state: "completed" }), null);
  assert.equal(continuationKind(null), null);
  assert.equal(continuationKind(undefined), null);
});

test("continuationOf reports turns, skipped tool calls and the actions the runtime can offer", () => {
  assert.equal(continuationOf(null), null);
  assert.equal(continuationOf({ state: "completed" }), null);
  assert.equal(continuationOf({ state: "failed", reason: "error" }), null);

  assert.deepEqual(continuationOf({ state: "paused" }, "codex", 2), {
    kind: "paused", runtime: "codex", skippedToolCalls: 2, actions: ["continue", "instruct"],
  });

  const application = {
    state: "failed", reason: "turns", turns: 4,
    limit: { kind: "turns", source: "application", turns: 3, maxTurns: 12, skippedToolCalls: 1 },
  };
  assert.deepEqual(continuationOf(application, "penguin"), {
    kind: "turn-limit", runtime: "penguin", skippedToolCalls: 1, turns: 4, maxTurns: 12,
    actions: ["continue", "settings"],
  });
  assert.deepEqual(continuationOf({ state: "failed", reason: "turns", limit: application.limit }, "penguin", 5), {
    kind: "turn-limit", runtime: "penguin", skippedToolCalls: 5, turns: 3, maxTurns: 12,
    actions: ["continue", "settings"],
  });

  // A provider's turn limit is not Penguin's setting: continuing is offered, settings are not.
  const provider = {
    state: "failed", reason: "turns", turns: 5,
    limit: { kind: "turns", source: "provider", turns: 9, maxTurns: 20, skippedToolCalls: 2 },
  };
  assert.deepEqual(continuationOf(provider, "codex"), {
    kind: "turn-limit", runtime: "codex", skippedToolCalls: 0, turns: 5, actions: ["continue"],
  });
  assert.deepEqual(continuationOf({ state: "failed", reason: "turns", limit: provider.limit }, "codex", 1), {
    kind: "turn-limit", runtime: "codex", skippedToolCalls: 1, actions: ["continue"],
  });
  // A limit that is not counted in turns is ignored.
  assert.deepEqual(continuationOf({
    state: "failed", reason: "turns", turns: 2, limit: { kind: "tokens", source: "application", turns: 8 },
  }), { kind: "turn-limit", runtime: null, skippedToolCalls: 0, turns: 2, actions: ["continue", "settings"] });

  assert.deepEqual(continuationOf({ state: "failed", reason: "loop-guard" }, "claude-code", 3), {
    kind: "loop-guard", runtime: "claude-code", skippedToolCalls: 3, actions: ["continue"],
  });
  assert.deepEqual(continuationOf({ state: "failed", reason: "loop-guard" }), {
    kind: "loop-guard", runtime: null, skippedToolCalls: 0, actions: ["continue"],
  });
});

test("dock orders blocking requests before continuation, trust and setup, keeping the active request pinned", () => {
  let now = 100;
  const dock = createRequestDock(OWNER, { now: () => now });
  const seen = [];
  const unsubscribe = dock.subscribe((snapshot) => seen.push(snapshot));

  assert.equal(dock.open(request("a", { createdAt: 20 })), true);
  let snapshot = dock.snapshot();
  assert.deepEqual(snapshot.owner, OWNER);
  assert.equal(snapshot.active.key, "a");
  assert.deepEqual(snapshot.waiting, []);
  assert.equal(snapshot.activeSince, 100);
  assert.equal(snapshot.blocking, 1);

  // An older request arrives after the active one: swapping under the pointer could allow the wrong request.
  now = 150;
  assert.equal(dock.open(request("b", { createdAt: 10 })), true);
  snapshot = dock.snapshot();
  assert.equal(snapshot.active.key, "a");
  assert.deepEqual(snapshot.waiting.map((item) => item.key), ["b"]);
  assert.equal(snapshot.activeSince, 100);
  assert.equal(snapshot.blocking, 2);

  assert.equal(dock.open(request("c", { createdAt: 30 })), true);
  assert.deepEqual(dock.snapshot().waiting.map((item) => item.key), ["b", "c"]);

  now = 200;
  dock.showContinuation({ kind: "paused", runtime: "codex", skippedToolCalls: 0, actions: ["continue", "instruct"] });
  dock.setTrust({ projectId: "proj-1", state: "untrusted" });
  dock.setSetup({ needs: "provider" });
  snapshot = dock.snapshot();
  assert.equal(snapshot.active.key, "a", "requests stay ahead of everything else");
  assert.deepEqual(snapshot.waiting.map((item) => item.key), ["b", "c", "continuation", "trust", "setup"]);
  assert.deepEqual(snapshot.waiting.map((item) => item.kind), ["approval", "approval", "paused", "trust", "setup"]);
  assert.deepEqual(snapshot.waiting.map((item) => item.blocking), [true, true, false, false, false]);
  assert.equal(snapshot.blocking, 3);

  // Closing the pinned request lets the oldest open request take over and resets activeSince.
  dock.close({ id: "a", allow: true, by: "user", tool: "bash" });
  snapshot = dock.snapshot();
  assert.equal(snapshot.active.key, "b");
  assert.deepEqual(snapshot.waiting.map((item) => item.key), ["c", "continuation", "trust", "setup"]);
  assert.equal(snapshot.activeSince, 200);
  assert.equal(snapshot.blocking, 2);

  now = 250;
  dock.close({ id: "b", allow: false, by: "user", tool: "bash" });
  dock.close({ id: "c", allow: null, tool: "bash" });
  snapshot = dock.snapshot();
  assert.equal(snapshot.active.key, "continuation");
  assert.equal(snapshot.active.kind, "paused");
  assert.deepEqual(snapshot.waiting.map((item) => item.key), ["trust", "setup"]);
  assert.equal(snapshot.activeSince, 250);
  assert.equal(snapshot.blocking, 0);

  now = 300;
  dock.clearContinuation();
  assert.equal(dock.snapshot().active.key, "trust");
  assert.equal(dock.snapshot().activeSince, 300);
  dock.setTrust(null);
  assert.equal(dock.snapshot().active.key, "setup");
  dock.setSetup(null);
  snapshot = dock.snapshot();
  assert.equal(snapshot.active, null);
  assert.equal(snapshot.activeSince, null);
  assert.deepEqual(snapshot.waiting, []);
  assert.equal(seen.length, 12);
  assert.equal(seen.at(-1), snapshot);

  // A continuation shown before a request is still below it.
  const second = createRequestDock(OWNER, { now: () => 400 });
  second.showContinuation({ kind: "loop-guard", runtime: null, skippedToolCalls: 0, actions: ["continue"] });
  assert.equal(second.snapshot().active.kind, "loop-guard");
  second.open(request("later", { createdAt: 1 }));
  assert.equal(second.snapshot().active.key, "later");
  assert.deepEqual(second.snapshot().waiting.map((item) => item.key), ["continuation"]);
  second.setTrust({ projectId: "proj-1", state: "review" });
  second.setSetup({ needs: "runtime" });
  assert.deepEqual(second.snapshot().waiting.map((item) => item.kind), ["loop-guard", "trust", "setup"]);
  second.showContinuation({ kind: "turn-limit", runtime: "penguin", skippedToolCalls: 0, actions: ["continue", "settings"] });
  assert.equal(second.snapshot().waiting[0].key, "continuation");
  assert.equal(second.snapshot().waiting[0].kind, "turn-limit");

  unsubscribe();
  dock.open(request("after-unsubscribe"));
  assert.equal(seen.length, 12, "unsubscribed listeners hear nothing");
});

test("unchanged trust and setup values keep the same snapshot without notifying", () => {
  const dock = createRequestDock(OWNER);
  const seen = [];
  dock.subscribe(snapshot => seen.push(snapshot));

  for (const [set, value] of [
    [dock.setTrust, { projectId: OWNER.projectId, state: "review" }],
    [dock.setSetup, { needs: "provider" }],
  ]) {
    const empty = dock.snapshot();
    const before = seen.length;
    set(null);
    assert.strictEqual(dock.snapshot(), empty);
    assert.equal(seen.length, before);

    set(value);
    const populated = dock.snapshot();
    assert.notStrictEqual(populated, empty);
    assert.equal(seen.length, before + 1);
    set({ ...value });
    assert.strictEqual(dock.snapshot(), populated);
    assert.equal(seen.length, before + 1);

    set(null);
    const cleared = dock.snapshot();
    assert.notStrictEqual(cleared, populated);
    assert.equal(seen.length, before + 2);
    set(null);
    assert.strictEqual(dock.snapshot(), cleared);
    assert.equal(seen.length, before + 2);
  }
});

test("reopening a known request only updates its batch position; foreign runs are ignored", () => {
  const dock = createRequestDock(OWNER, { now: () => 1 });
  const seen = [];
  dock.subscribe((snapshot) => seen.push(snapshot));
  assert.equal(dock.open(request("a")), true);
  assert.equal(seen.length, 1);

  assert.equal(dock.open(request("a")), false, "a redacted copy does not replace the first one");
  assert.equal(seen.length, 1, "an unchanged copy does not notify");

  const updated = dock.open(request("a", { batchIndex: 2, batchCount: 3 }));
  assert.equal(updated, false);
  assert.equal(seen.length, 2);
  assert.equal(dock.snapshot().active.request.batchIndex, 2);
  assert.equal(dock.snapshot().active.request.batchCount, 3);
  assert.equal(dock.open(request("a", { batchIndex: 2, batchCount: 3 })), false);
  assert.equal(seen.length, 2);

  assert.equal(dock.open(request("foreign", { runId: "run-2" })), false);
  assert.equal(seen.length, 2);
  assert.equal(dock.snapshot().blocking, 1);

  // A dock without a run yet accepts the first run it hears about.
  const fresh = createRequestDock({}, { now: () => 1 });
  assert.equal(fresh.open(request("r1", { runId: "run-9" })), true);
  assert.equal(fresh.snapshot().active.request.runId, "run-9");
});

test("setPhase marks deciding and expired once; withdrawn requests can be offered again", () => {
  const dock = createRequestDock(OWNER, { now: () => 42 });
  assert.equal(dock.setPhase("missing", "deciding"), false);
  assert.equal(dock.open(request("a")), true);
  let changes = 0;
  dock.subscribe(() => changes++);

  assert.equal(dock.setPhase("a", "deciding"), true);
  assert.equal(dock.snapshot().active.phase, "deciding");
  assert.equal(changes, 1);
  assert.equal(dock.setPhase("a", "deciding"), false);
  assert.equal(dock.setPhase("a", "open"), true);
  assert.equal(dock.snapshot().active.phase, "open");
  assert.equal(dock.setPhase("a", "expired"), true);
  assert.equal(dock.snapshot().active.phase, "expired");
  assert.equal(changes, 3);
  assert.equal(dock.setPhase("a", "deciding"), false, "expired is final");
  assert.equal(dock.setPhase("a", "open"), false);
  assert.equal(dock.snapshot().active.phase, "expired");

  // Withdrawn is only a guess: the server may still offer the request again.
  const second = createRequestDock(OWNER, { now: () => 42 });
  assert.equal(second.open(request("b")), true);
  const withdrawn = second.close({ id: "b", allow: null, tool: "bash" });
  assert.equal(withdrawn.outcome, "withdrawn");
  assert.equal(second.open(request("b", { summary: "again", createdAt: 99 })), true);
  assert.equal(second.snapshot().active.phase, "open");
  assert.equal(second.snapshot().active.request.summary, "again");
  assert.deepEqual(second.resolvedFor({ turnId: "turn-1" }), []);

  // A decided request stays closed and cannot be reopened.
  second.close({ id: "b", allow: true, by: "user", tool: "bash" });
  assert.equal(second.open(request("b")), false);
  assert.equal(second.snapshot().active, null);
});

test("close records attributed outcomes once and keeps no raw answers, arguments or secrets", () => {
  const dock = createRequestDock(OWNER, { now: () => 500 });
  const rawSecret = "sk-live-secret-1234";
  const rawAnswer = "my-secret-answer";
  assert.equal(dock.open(request("x", {
    args: { command: `curl -H 'Authorization: Bearer ${rawSecret}' https://example.test` },
    summary: "bash: curl",
  })), true);
  let changes = 0;
  dock.subscribe(() => changes++);

  const record = dock.close({
    id: "x", allow: true, by: "user", tool: "bash", summary: "bash: curl", kind: "tool",
    callId: "call-1", turnId: "turn-1", requester: "delegate", subagentId: "sub-1",
    remembered: true, decidedAt: 555,
    // Fields an older or hostile sender might attach are never copied into the record.
    args: { command: "rm -rf /" }, answers: { q1: [rawAnswer] }, secrets: [rawSecret], content: { raw: rawAnswer },
  });
  assert.ok(record);
  assert.deepEqual(Object.keys(record).sort(), [
    "by", "callId", "decidedAt", "id", "kind", "outcome", "requester", "runId", "subagentId", "summary", "tool", "turnId",
  ]);
  assert.equal(record.id, "x");
  assert.equal(record.runId, "run-1");
  assert.equal(record.kind, "approval");
  assert.equal(record.outcome, "allowed-run");
  assert.equal(record.by, "user");
  assert.equal(record.tool, "bash");
  assert.equal(record.summary, "bash: curl");
  assert.equal(record.callId, "call-1");
  assert.equal(record.turnId, "turn-1");
  assert.equal(record.requester, "delegate");
  assert.equal(record.subagentId, "sub-1");
  assert.equal(record.decidedAt, 555);
  assert.doesNotMatch(JSON.stringify(record), new RegExp(rawSecret));
  assert.doesNotMatch(JSON.stringify(record), new RegExp(rawAnswer));
  assert.equal("args" in record, false);
  assert.equal("answers" in record, false);
  assert.equal(changes, 1);

  // Repeating a closure returns the very same record and changes nothing.
  assert.equal(dock.close({ id: "x", allow: false, by: "user", tool: "bash" }), record);
  assert.equal(dock.close({ id: "x", allow: null, tool: "bash" }), record);
  assert.equal(changes, 1);
  assert.deepEqual(dock.resolvedFor({ callId: "call-1" }), [record]);

  // An unknown request needs a tool to be recorded; without one it is refused.
  assert.equal(dock.close({ id: "unknown", allow: true, by: "user" }), null);
  const bare = dock.close({ id: "unknown", allow: false, by: "user", tool: "writeFile" });
  assert.equal(bare.kind, "approval");
  assert.equal(bare.outcome, "denied");
  assert.equal(bare.runId, "run-1");
  assert.equal(dock.close({ id: "unknown", allow: true, by: "user", tool: "writeFile" }), bare);
});

test("outcomes distinguish allow-for-run, forms, expiry, cancellation and withdrawal", () => {
  const cases = [
    [{ kind: "tool" }, { allow: true, by: "user" }, "allowed"],
    [{ kind: "tool" }, { allow: true, by: "user", remembered: true }, "allowed-run"],
    [{ kind: "tool" }, { allow: false, by: "user" }, "denied"],
    [{ kind: "tool" }, { allow: false, by: "expired" }, "expired"],
    [{ kind: "tool" }, { allow: false, by: "user", reason: "expired" }, "expired"],
    [{ kind: "tool" }, { allow: false, by: "aborted" }, "cancelled"],
    [{ kind: "tool" }, { allow: false, by: "user", reason: "aborted" }, "cancelled"],
    [{ kind: "tool" }, { allow: false, by: "run_ended" }, "cancelled"],
    [{ kind: "tool" }, { allow: false, by: "subagent_stopped" }, "cancelled"],
    [{ kind: "input", form: "questions" }, { allow: true, by: "user" }, "answered"],
    [{ kind: "input", form: "questions" }, { allow: false, by: "user" }, "declined"],
    [{ kind: "input", form: "questions" }, { allow: false, by: "expired" }, "expired"],
    [{ kind: "input", form: "secrets" }, { allow: true, by: "user" }, "answered"],
    [{ kind: "input", form: "secrets" }, { allow: false, by: "user" }, "declined"],
    [{ kind: "elicitation" }, { allow: true, by: "user" }, "answered"],
    [{ kind: "elicitation" }, { allow: false, by: "user" }, "declined"],
    [{ kind: "permission" }, { allow: true, by: "user" }, "allowed"],
    [{ kind: "permission" }, { allow: false, by: "user" }, "denied"],
    [{ kind: "tool" }, { allow: null, by: "user", reason: "expired" }, "withdrawn"],
    [{ kind: "tool" }, { allow: null, by: "expired" }, "withdrawn"],
    [{ kind: "input", form: "questions" }, { allow: null, by: "user" }, "withdrawn"],
  ];
  for (const [extra, closed, expected] of cases) {
    const { record } = closedRecord({ ...extra, tool: "tool" }, closed);
    assert.equal(record.outcome, expected, JSON.stringify({ extra, closed }));
    assert.equal(record.by, closed.by ?? null, JSON.stringify({ extra, closed }));
    assert.equal("reason" in record, false);
    assert.equal("remembered" in record, false);
  }

  // A withdrawal followed by the real outcome replaces the guess; later closures never do.
  const dock = createRequestDock(OWNER, { now: () => 9 });
  dock.open(request("w", { kind: "tool", callId: "cw", turnId: "tw", createdAt: 1 }));
  const guess = dock.close({ id: "w", allow: null, tool: "bash" });
  assert.equal(guess.outcome, "withdrawn");
  assert.equal(dock.resolvedFor({ callId: "cw" })[0], guess);
  const real = dock.close({ id: "w", allow: false, by: "user", tool: "bash", callId: "cw", turnId: "tw" });
  assert.notEqual(real, guess);
  assert.equal(real.outcome, "denied");
  assert.equal(dock.resolvedFor({ callId: "cw" })[0], real);
  assert.equal(dock.close({ id: "w", allow: true, by: "user", tool: "bash" }), real);
  assert.equal(dock.resolvedFor({ callId: "cw" })[0], real);
});

test("retain and endRun withdraw what is no longer open while control items stay", () => {
  const dock = createRequestDock(OWNER, { now: () => 10 });
  for (const [id, createdAt] of [["a", 1], ["b", 2], ["c", 3]]) {
    assert.equal(dock.open(request(id, { createdAt, callId: `call-${id}`, turnId: "turn-1" })), true);
  }
  dock.showContinuation({ kind: "paused", runtime: null, skippedToolCalls: 0, actions: ["continue", "instruct"] });
  dock.setTrust({ projectId: "proj-1", state: "untrusted" });

  let changes = 0;
  dock.subscribe(() => changes++);
  dock.retain(["a", "c"]);
  assert.equal(changes, 1);
  assert.deepEqual(dock.snapshot().waiting.map((item) => item.key), ["c", "continuation", "trust"]);
  assert.equal(dock.snapshot().blocking, 2);
  assert.equal(dock.resolvedFor({ callId: "call-b" })[0].outcome, "withdrawn");
  dock.retain(["a", "c"]);
  assert.equal(changes, 1, "retaining the same set does not notify again");

  dock.endRun();
  assert.equal(changes, 2);
  assert.equal(dock.snapshot().blocking, 0);
  assert.equal(dock.snapshot().active.key, "continuation");
  assert.deepEqual(dock.snapshot().waiting.map((item) => item.key), ["trust"]);
  assert.equal(dock.resolvedFor({ callId: "call-a" })[0].outcome, "withdrawn");
  assert.equal(dock.resolvedFor({ callId: "call-c" })[0].outcome, "withdrawn");
  assert.equal(changes, 2);
  dock.endRun();
  assert.equal(changes, 2, "nothing open, nothing to withdraw");
});

test("bindRun withdraws open requests and clears continuation while bindSession keeps the conversation", () => {
  const dock = createRequestDock(OWNER, { now: () => 20 });
  assert.equal(dock.open(request("a", { callId: "call-a", turnId: "turn-1" })), true);
  dock.showContinuation({ kind: "paused", runtime: null, skippedToolCalls: 0, actions: ["continue", "instruct"] });
  dock.setTrust({ projectId: "proj-1", state: "untrusted" });
  dock.setSetup({ needs: "project" });
  let changes = 0;
  dock.subscribe(() => changes++);

  dock.bindRun("run-1");
  assert.equal(changes, 0);
  dock.bindRun("run-2");
  assert.equal(changes, 1);
  const snapshot = dock.snapshot();
  assert.deepEqual(snapshot.owner, { runId: "run-2", sessionId: "sess-1", projectId: "proj-1" });
  assert.equal(snapshot.blocking, 0);
  assert.equal(snapshot.active.key, "trust");
  assert.deepEqual(snapshot.waiting.map((item) => item.key), ["setup"]);
  assert.equal(dock.resolvedFor({ callId: "call-a" })[0].outcome, "withdrawn");
  assert.equal(dock.close({ id: "a", allow: null, tool: "bash" }).outcome, "withdrawn");
  assert.equal(dock.open(request("old-run")), false);
  assert.equal(dock.open(request("new-run", { runId: "run-2" })), true);
  assert.equal(dock.snapshot().owner.runId, "run-2");
  assert.equal(dock.snapshot().blocking, 1);
  assert.equal(changes, 2);

  dock.bindSession("sess-1", "proj-1");
  assert.equal(changes, 2);
  dock.bindSession("sess-2");
  assert.equal(changes, 3);
  assert.deepEqual(dock.snapshot().owner, { runId: "run-2", sessionId: "sess-2", projectId: "proj-1" });
  dock.bindSession("sess-2", "proj-2");
  assert.equal(changes, 4);
  assert.deepEqual(dock.snapshot().owner, { runId: "run-2", sessionId: "sess-2", projectId: "proj-2" });
  dock.bindSession(null, null);
  assert.equal(changes, 5);
  assert.deepEqual(dock.snapshot().owner, { runId: "run-2", sessionId: null, projectId: null });
});

test("resolvedFor matches call and turn boundaries and keeps only the newest 200 records", () => {
  const dock = createRequestDock(OWNER, { now: () => 1 });
  const add = (id, extra, closed = { allow: true, by: "user" }) => {
    assert.equal(dock.open(request(id, { tool: "bash", ...extra })), true);
    const record = dock.close({ id, tool: "bash", ...closed });
    assert.ok(record);
    return record;
  };
  assert.deepEqual(dock.resolvedFor({}), []);
  const first = add("first", { callId: "c1", turnId: "t1" }, { allow: true, by: "user", callId: "c1", turnId: "t1" });
  const second = add("second", { callId: "c2" }, { allow: false, by: "user", callId: "c2" });
  const third = add("third", { callId: "c2", turnId: "t3" }, { allow: false, by: "user", callId: "c2", turnId: "t3" });

  assert.deepEqual(dock.resolvedFor({ callId: "c1" }), [first]);
  assert.deepEqual(dock.resolvedFor({ callId: "c2" }), [second, third]);
  assert.deepEqual(dock.resolvedFor({ turnId: "t1" }), [first]);
  assert.deepEqual(dock.resolvedFor({ turnId: "t3" }), [third]);
  assert.deepEqual(dock.resolvedFor({ turnId: "t2", callId: "c2" }), [second], "a call recorded before turns belongs to its call");
  assert.deepEqual(dock.resolvedFor({ turnId: "t1", callId: "c2" }), [second]);
  assert.deepEqual(dock.resolvedFor({ turnId: "missing", callId: "c1" }), []);

  const bounded = createRequestDock(OWNER, { now: () => 2 });
  for (let index = 0; index < 205; index++) {
    const id = `r${index}`;
    assert.equal(bounded.open(request(id, { tool: "bash", callId: `c${index}`, turnId: "turn-x" })), true);
    bounded.close({ id, tool: "bash", allow: true, by: "user", callId: `c${index}`, turnId: "turn-x" });
  }
  const kept = bounded.resolvedFor({ turnId: "turn-x" });
  assert.equal(kept.length, 200);
  assert.equal(kept[0].id, "r5");
  assert.equal(kept.at(-1).id, "r204");
  assert.deepEqual(bounded.resolvedFor({ callId: "c0" }), []);
  assert.deepEqual(bounded.resolvedFor({ callId: "c204" }).map((record) => record.id), ["r204"]);
});
