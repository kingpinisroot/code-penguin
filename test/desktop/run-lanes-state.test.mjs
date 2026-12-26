import assert from "node:assert/strict";
import { test } from "node:test";

import { FIRST_TURNS, turnCuts } from "../../src/desktop/chat-window.ts";
import { createRequestDock } from "../../src/desktop/request-dock-state.ts";
import {
  LANE_BATCH_TURNS,
  LANE_LIMIT,
  LANE_TAIL_TURNS,
  canReply,
  createRunLanes,
  jumpWindow,
  laneDomId,
  olderBatch,
  tailWindow,
} from "../../src/desktop/run-lanes-state.ts";

const user = (id, rest = {}) => ({ role: "user", id, ...rest });
const answer = (turnId, rest = {}) => ({ role: "assistant", turnId, ...rest });
const toolResult = (toolCallId, rest = {}) => ({ role: "tool", toolCallId, ...rest });
const indexed = timeline => timeline.map((item, eventIndex) => ({ ...item, eventIndex }));

const approval = (id, extra = {}) => ({
  id, runId: "run-1", sessionId: "sess-1", projectId: "proj-1", kind: "tool", tool: "bash",
  reason: "Run a command", summary: `summary ${id}`, args: { command: `echo ${id}` }, canRemember: true,
  createdAt: 10, expiresAt: 10_000, batchIndex: 1, batchCount: 1, eventSeq: 1, redacted: true, ...extra,
});

test("lane constants keep the focused chat's FIRST_TURNS window untouched", () => {
  assert.equal(LANE_LIMIT, 3);
  assert.equal(LANE_TAIL_TURNS, 3);
  assert.equal(LANE_BATCH_TURNS, 10);
  assert.equal(FIRST_TURNS, 50);
  assert.ok(LANE_TAIL_TURNS < LANE_BATCH_TURNS && LANE_BATCH_TURNS < FIRST_TURNS);
});

test("tailWindow, olderBatch and jumpWindow start at turn cuts and keep tool call/result pairs together", () => {
  // Turn t1 has a tool call whose result arrives after the question of t2, so no cut may fall between them.
  const timeline = indexed([
    user("t0"), answer("t0"),
    user("t1"), answer("t1", { toolCalls: [{ id: "call_1" }] }),
    user("t2"), toolResult("call_1", { turnId: "t2" }), answer("t2"),
    user("t3"), answer("t3"),
  ]);
  assert.deepEqual(turnCuts(timeline), [0, 2, 7]);

  // The last two turns start at the cut before t1 and include both the call (3) and its result (5).
  assert.deepEqual(tailWindow(timeline, 2), { from: 2, complete: false });
  assert.deepEqual(tailWindow(timeline), { from: 0, complete: true });
  assert.deepEqual(tailWindow(timeline, 3), { from: 0, complete: true });
  assert.ok(turnCuts(timeline).includes(tailWindow(timeline, 2).from));
  const tail = timeline.slice(tailWindow(timeline, 2).from);
  assert.ok(tail.some(item => item.toolCalls?.some(call => call.id === "call_1")));
  assert.ok(tail.some(item => item.toolCallId === "call_1"));

  // One more turn above `from`, and everything above it when there is less.
  assert.deepEqual(olderBatch(timeline, 7, 1), { from: 2, complete: false });
  assert.deepEqual(olderBatch(timeline, 2, 1), { from: 0, complete: true });
  assert.deepEqual(olderBatch(timeline, 0), { from: 0, complete: true });

  // Jumping widens the window only as far as needed and never removes turns already drawn.
  assert.deepEqual(jumpWindow(timeline, 7, 5), { from: 2, complete: false });
  assert.deepEqual(jumpWindow(timeline, 7, 8), { from: 7, complete: false });
  assert.deepEqual(jumpWindow(timeline, 2, 3), { from: 2, complete: false });
  assert.deepEqual(jumpWindow(timeline, 7, 0), { from: 0, complete: true });
});

test("laneDomId never returns a canonical ID and stays unique per key and part", () => {
  const parts = ["messages", "scroll", "approval", "run-status", "run-timing"];
  const canonical = new Set(parts);
  const keys = ["run-1", "run:2", "a_b", "a:b", "with space", "unicode-ü", "x/y", "__proto__"];
  const seen = new Set();
  for (const key of keys) {
    for (const part of parts) {
      const id = laneDomId(key, part);
      assert.ok(id.startsWith("lane-"));
      assert.ok(!canonical.has(id), `${id} must not shadow a canonical ID`);
      assert.match(id, /^[A-Za-z0-9_-]+$/);
      assert.ok(!seen.has(id), `${id} is not unique`);
      seen.add(id);
    }
  }
  // Characters that are not alphanumeric or "-" are escaped, so keys cannot collide.
  assert.notEqual(laneDomId("a_b", "messages"), laneDomId("a:b", "messages"));
  assert.notEqual(laneDomId("a b", "scroll"), laneDomId("a-b", "scroll"));
  assert.equal(laneDomId("run-1", "messages"), "lane-run-1-messages");
});

test("canReply requires the focused lane, matching run/request, an open blocking item and 500 ms", () => {
  const dock = createRequestDock({ runId: "run-1", sessionId: "sess-1", projectId: "proj-1" }, { now: () => 1000 });
  assert.equal(dock.open(approval("req-1")), true);
  const snapshot = dock.snapshot();
  assert.equal(snapshot.active.blocking, true);
  assert.equal(snapshot.active.phase, "open");
  assert.equal(snapshot.activeSince, 1000);

  const reply = (overrides = {}) => canReply({
    focusedKey: "sess-1", laneKey: "sess-1", runId: "run-1", requestId: "req-1", dock: snapshot, now: 1500,
    ...overrides,
  });

  assert.equal(reply(), true, "exactly 500 ms later is allowed");
  assert.equal(reply({ now: 1501 }), true);
  assert.equal(reply({ now: 1499 }), false, "less than 500 ms is ignored");
  assert.equal(reply({ focusedKey: "sess-2" }), false, "another lane has the focus");
  assert.equal(reply({ focusedKey: null }), false);
  assert.equal(reply({ laneKey: "sess-2" }), false);
  assert.equal(reply({ runId: null }), false, "idle lanes have no run to answer");
  assert.equal(reply({ runId: "run-2" }), false, "the dock belongs to another run");
  assert.equal(reply({ requestId: "req-2" }), false, "another request is active");

  // A request that is being sent or expired cannot be answered again.
  dock.setPhase("req-1", "deciding");
  assert.equal(reply({ dock: dock.snapshot() }), false);
  dock.setPhase("req-1", "open");
  assert.equal(reply({ dock: dock.snapshot() }), true);
  dock.setPhase("req-1", "expired");
  assert.equal(reply({ dock: dock.snapshot() }), false);

  // A non-blocking active item (trust/setup/continuation) never counts as a request.
  const trustDock = createRequestDock({ runId: "run-1", sessionId: "sess-1", projectId: "proj-1" }, { now: () => 1000 });
  trustDock.setTrust({ projectId: "proj-1", state: "untrusted" });
  const trustSnapshot = trustDock.snapshot();
  assert.equal(trustSnapshot.active.kind, "trust");
  assert.equal(trustSnapshot.active.blocking, false);
  assert.equal(canReply({
    focusedKey: "sess-1", laneKey: "sess-1", runId: "run-1", requestId: "trust", dock: trustSnapshot, now: 5000,
  }), false);

  // No active item at all.
  const emptyDock = createRequestDock({ runId: "run-1", sessionId: "sess-1", projectId: "proj-1" }, { now: () => 0 });
  assert.equal(canReply({
    focusedKey: "sess-1", laneKey: "sess-1", runId: "run-1", requestId: "req-1", dock: emptyDock.snapshot(), now: 5000,
  }), false);
});

test("createRunLanes syncs up to 3 lanes, keeps idle open chats and reports overflow in order", () => {
  const lanes = createRunLanes();
  const updates = [];
  const stop = lanes.subscribe(snapshot => updates.push(snapshot));
  assert.deepEqual(lanes.snapshot(), { lanes: [], overflow: [], focusedKey: null });

  const runs = [
    { runId: "run-1", sessionId: "sess-1", projectId: "p1" },
    { runId: "run-2", sessionId: null, projectId: "p2" },
    { runId: null, sessionId: "sess-idle", projectId: "p1" },
    { runId: "run-3", sessionId: "sess-3", projectId: "p1" },
    { runId: "run-4", sessionId: "sess-4", projectId: "p2" },
  ];
  lanes.sync(runs);

  let snapshot = lanes.snapshot();
  assert.deepEqual(snapshot.lanes.map(lane => lane.key), ["sess-1", "run-2", "sess-idle"]);
  assert.deepEqual(snapshot.lanes[2], {
    key: "sess-idle", runId: null, sessionId: "sess-idle", projectId: "p1",
    from: 0, complete: false, focused: false,
  });
  assert.equal(snapshot.lanes.every(lane => lane.from === 0 && lane.complete === false && lane.focused === false), true);
  assert.deepEqual(snapshot.overflow, [
    { runId: "run-3", sessionId: "sess-3", projectId: "p1" },
    { runId: "run-4", sessionId: "sess-4", projectId: "p2" },
  ]);
  assert.equal(snapshot.focusedKey, null);
  assert.equal(updates.length, 1);

  // Polling the same runs does not notify again.
  lanes.sync(runs);
  assert.equal(updates.length, 1);

  stop();
  lanes.focus("sess-1");
  assert.equal(updates.length, 1, "unsubscribed listener is not called");
});

test("createRunLanes focus, setWindow, rekey and lane removal follow the lane contract", () => {
  const lanes = createRunLanes();
  const idle = { runId: null, sessionId: "sess-idle", projectId: "p1" };
  lanes.sync([
    { runId: "run-1", sessionId: "sess-1", projectId: "p1" },
    { runId: "run-2", sessionId: null, projectId: "p2" },
    idle,
    { runId: "run-3", sessionId: "sess-3", projectId: "p1" },
    { runId: "run-4", sessionId: "sess-4", projectId: "p2" },
  ]);

  assert.equal(lanes.focus("unknown"), false);
  assert.equal(lanes.focus("sess-1"), true);
  assert.equal(lanes.snapshot().focusedKey, "sess-1");
  assert.deepEqual(lanes.snapshot().lanes.filter(lane => lane.focused).map(lane => lane.key), ["sess-1"]);

  // Focusing an overflow run puts it in the last unfocused place and moves the evicted lane to overflow.
  assert.equal(lanes.focus("sess-3"), true);
  let snapshot = lanes.snapshot();
  assert.deepEqual(snapshot.lanes.map(lane => lane.key), ["sess-1", "run-2", "sess-3"]);
  assert.equal(snapshot.focusedKey, "sess-3");
  assert.equal(snapshot.lanes.find(lane => lane.key === "sess-3").focused, true);
  assert.equal(snapshot.lanes.filter(lane => lane.focused).length, 1);
  assert.deepEqual(snapshot.overflow, [
    { runId: null, sessionId: "sess-idle", projectId: "p1" },
    { runId: "run-4", sessionId: "sess-4", projectId: "p2" },
  ]);

  // Windows are set only for shown lanes.
  assert.equal(lanes.setWindow("run-2", { from: 4, complete: false }), true);
  assert.equal(lanes.setWindow("run-4", { from: 1, complete: true }), false);
  assert.deepEqual(lanes.snapshot().lanes.find(lane => lane.key === "run-2"),
    { key: "run-2", runId: "run-2", sessionId: null, projectId: "p2", from: 4, complete: false, focused: false });

  // A lane that is gone loses the focus, and no other lane takes it.
  lanes.sync([
    { runId: "run-1", sessionId: "sess-1", projectId: "p1" },
    { runId: "run-2", sessionId: null, projectId: "p2" },
    idle,
    { runId: "run-4", sessionId: "sess-4", projectId: "p2" },
  ]);
  snapshot = lanes.snapshot();
  assert.equal(snapshot.focusedKey, null);
  assert.equal(snapshot.lanes.every(lane => lane.focused === false), true);
  assert.equal(snapshot.lanes.some(lane => lane.key === "sess-3"), false);
});

test("rekey keeps a lane's place, focus and window and refills from overflow when two lanes merge", () => {
  const lanes = createRunLanes();
  lanes.sync([
    { runId: "run-a", sessionId: null, projectId: "p1" },
    { runId: "run-b", sessionId: null, projectId: "p1" },
    { runId: "run-c", sessionId: null, projectId: "p1" },
    { runId: "run-d", sessionId: null, projectId: "p1" },
  ]);
  assert.equal(lanes.snapshot().lanes.map(lane => lane.key).join(","), "run-a,run-b,run-c");
  assert.equal(lanes.focus("run-b"), true);
  assert.equal(lanes.setWindow("run-b", { from: 2, complete: false }), true);

  assert.equal(lanes.rekey("missing", "sess-x"), false);
  assert.equal(lanes.rekey("run-b", "run-b"), true);

  // Rekeying a lane that is not focused keeps the order and fills no place.
  assert.equal(lanes.rekey("run-a", "sess-a"), true);
  let snapshot = lanes.snapshot();
  assert.deepEqual(snapshot.lanes.map(lane => lane.key), ["sess-a", "run-b", "run-c"]);
  assert.equal(snapshot.lanes[0].sessionId, "sess-a");
  assert.deepEqual(snapshot.overflow.map(run => run.runId), ["run-d"]);

  // Rekeying the focused lane moves the focus with it and keeps its window.
  assert.equal(lanes.rekey("run-b", "sess-b"), true);
  snapshot = lanes.snapshot();
  assert.equal(snapshot.focusedKey, "sess-b");
  assert.deepEqual(snapshot.lanes[1], {
    key: "sess-b", runId: "run-b", sessionId: "sess-b", projectId: "p1",
    from: 2, complete: false, focused: true,
  });

  // Two lanes that turn out to be one chat leave a place for the next run from overflow.
  assert.equal(lanes.rekey("sess-a", "sess-b"), true);
  snapshot = lanes.snapshot();
  assert.deepEqual(snapshot.lanes.map(lane => lane.key), ["sess-b", "run-c", "run-d"]);
  assert.deepEqual(snapshot.overflow, []);
  assert.equal(snapshot.focusedKey, "sess-b");
  assert.equal(snapshot.lanes.filter(lane => lane.key === "sess-b").length, 1);
});

test("idle open chat keeps a lane with runId null", () => {
  const lanes = createRunLanes();
  lanes.sync([{ runId: null, sessionId: "idle-chat", projectId: null }]);
  const snapshot = lanes.snapshot();
  assert.deepEqual(snapshot.lanes, [{
    key: "idle-chat", runId: null, sessionId: "idle-chat", projectId: null,
    from: 0, complete: false, focused: false,
  }]);
  assert.deepEqual(snapshot.overflow, []);
  assert.equal(lanes.focus("idle-chat"), true);
  assert.equal(lanes.snapshot().focusedKey, "idle-chat");
  // Removing the only chat clears the focus.
  lanes.sync([]);
  assert.deepEqual(lanes.snapshot(), { lanes: [], overflow: [], focusedKey: null });
});
