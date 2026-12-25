import assert from "node:assert/strict";
import { test } from "node:test";
import { turnCuts, windowStart } from "../../src/desktop/chat-window.ts";

const user = (id, rest) => ({ role: "user", id, ...rest });
const answer = (turnId, rest) => ({ role: "assistant", turnId, ...rest });
const result = (toolCallId, rest) => ({ role: "tool", toolCallId, ...rest });

test("a chat is cut only at a new question", () => {
  assert.deepEqual(turnCuts([user("a"), answer("a"), user("b"), answer("b")]), [0, 2]);
  assert.deepEqual(turnCuts([user("a"), answer("a"), user("g", { guidance: { id: "g" } }), user("d", { background: {} }),
    user("h", { runtimeHandoff: true }), user("b")]), [0, 5]);
  assert.deepEqual(turnCuts([answer(), user(undefined), answer(), user(undefined)]), [1, 3], "old chats have no turn IDs");
  assert.deepEqual(turnCuts([]), []);
});

test("nothing before a cut reaches across it", () => {
  // Turn a goes on after question b, and the call of question c is answered after question d.
  assert.deepEqual(turnCuts([user("a"), answer("a"), user("b"), answer("a"), user("c"), answer("c", { toolCalls: [{ id: "x" }] }),
    user("d"), result("x"), user("e")]), [0, 4, 8]);
  // Some agents count their calls from one again in every turn, and a call can stay without a result.
  const step = id => [user(id), answer(id, { toolCalls: [{ id: "call_1" }] }), result("call_1", { turnId: id })];
  assert.deepEqual(turnCuts([...step("a"), ...step("b"), user("c"), answer("c", { toolCalls: [{ id: "lost" }] }), user("d")]), [0, 3, 6, 8]);
});

test("the drawn part starts so many turns above a message", () => {
  const timeline = Array.from({ length: 10 }, (_, turn) => [user("t" + turn), answer("t" + turn)]).flat()
    .map((item, index) => ({ ...item, eventIndex: index * 10 }));
  assert.equal(windowStart(timeline, 3), 14, "the latest three turns");
  assert.equal(windowStart(timeline, 50), 0);
  assert.equal(windowStart(timeline, 1, 140), 14);
  assert.equal(windowStart(timeline, 1, 50), 4, "message 50 answers the question at 40");
  assert.equal(windowStart(timeline, 3, 50), 0);
  assert.equal(windowStart(timeline, 1, 0), 0);
  assert.equal(windowStart([answer(), ...timeline].map((item, index) => ({ ...item, eventIndex: index })), 1, 0), 0,
    "text before the first question belongs to the top");
});
