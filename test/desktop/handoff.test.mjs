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
  const text = buildHandoff(events, ["private-credential-across-the-boundary"], { title: "Staging rollout" });
  assert.ok(Buffer.byteLength(text) <= HANDOFF_BYTES);
  for (const value of [
    "Goal\nRelease safely",
    "Conversation title\nStaging rollout",
    "Task summary\nTODO: test rollout",
    "Current state\nDecisions:",
    "use staging",
    "Open tasks:\nTODO: test rollout",
    "Tool outcomes:",
    "Success",
    "Recent messages",
    "[truncated]",
  ]) {
    assert.ok(text.includes(value), value);
  }
  assert.doesNotMatch(text, /private|discarded|\uFFFD/);
});

test("handoff keeps Goal as None recorded when no /goal is set", () => {
  const events = [
    { type: "user", role: "user", content: "Build the billing webhook" },
    { type: "assistant", role: "assistant", content: "Implemented handler verification." },
  ];
  const text = buildHandoff(events, [], { title: "Webhook work" });
  assert.match(text, /Goal\nNone recorded\./);
  assert.match(text, /Conversation title\nWebhook work/);
  assert.match(text, /Task summary\nBuild the billing webhook/);
  assert.match(text, /Current state\nDecisions:\nImplemented handler verification\./);
  assert.doesNotMatch(text, /Goal\nBuild the billing webhook/);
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
