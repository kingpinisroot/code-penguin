import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHandoff, HANDOFF_BYTES } from "../../src/desktop/handoff.ts";
import { runtimeMessages, runtimeSegments } from "../../src/sessions/index.ts";

test("handoff bounds each section by bytes and omits reasoning, internal calls and inactive messages", () => {
  const events = [
    { type: "meta", chatSettings: { goal: "Release safely" } },
    { type: "user", role: "user", content: "TODO: test rollout" },
    { type: "assistant", content: "Decision: use staging", reasoning: "private reasoning",
      tool_calls: [{ name: "bash", id: "private-id", args: { command: "private command" } }] },
    { type: "tool", content: "Success token=private-key" },
    { type: "tool", content: "x".repeat(575) + "private-credential-across-the-boundary" },
    { type: "user", content: "discarded", reverted: "undo" },
    ...Array.from({ length: 20 }, () => ({ type: "assistant", content: "🐧".repeat(9000) })),
  ];
  const text = buildHandoff(events, ["private-credential-across-the-boundary"]);
  assert.ok(Buffer.byteLength(text) <= HANDOFF_BYTES);
  for (const value of ["Release safely", "use staging", "test rollout", "Recent messages", "Success", "[truncated]"]) {
    assert.ok(text.includes(value), value);
  }
  assert.doesNotMatch(text, /private|discarded|�/);
});

test("legacy ownership becomes a single segment and native history begins at its handoff", () => {
  const events = [{ type: "meta", runtimeLink: { runtime: "codex", threadId: "old" } },
    { type: "tool", role: "tool", content: "vendor output" }];
  const legacy = runtimeSegments(events);
  assert.deepEqual(legacy, [{ runtime: "codex", threadId: "old", startEventIndex: 0, label: "Codex" }]);
  events.push({ type: "system", role: "system", runtimeHandoff: true, content: "Summary" },
    { type: "meta", runtimeSegments: [...legacy, { runtime: "penguin", threadId: "local", startEventIndex: 2, label: "Penguin" }] });
  assert.deepEqual(runtimeMessages(events), [{ role: "user", content: "Summary" }]);
});
