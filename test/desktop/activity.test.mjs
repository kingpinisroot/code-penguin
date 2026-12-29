import assert from "node:assert/strict";
import { test } from "node:test";

import { chatTimeline } from "../../src/desktop/chat.ts";
import { conversationActivity, ACTIVITY_LIMITS } from "../../src/desktop/activity.ts";
import { runtimeActivityDisplay, storedActivities, toolEndDisplay } from "../../src/core/tool-display.ts";

const at = (seconds) => new Date(Date.UTC(2026, 11, 15, 10, 0, seconds)).toISOString();
const search = "mcp__brave-search__brave_web_search";
const searchResult = { content: [{ type: "text", text: JSON.stringify([
  { title: "Tokio", url: "https://tokio.rs/" }, { title: "Async book", url: "https://rust-lang.github.io/async-book/" },
]) }] };

function transcript() {
  return [
    { type: "user", role: "user", content: "research tokio", timestamp: at(0) },
    // The assistant's own text mentions a URL; it never becomes a source.
    { type: "assistant", role: "assistant", content: "See https://made-up.example.com", timestamp: at(1), tool_calls: [
      { id: "c1", name: search, args: { query: "tokio" } },
      { id: "c2", name: "task", args: { agent: "explore", prompt: "Map the runtime" } },
      { id: "c3", name: "readFile", args: { path: "README.md" } },
    ] },
    { type: "tool", role: "tool", content: JSON.stringify(searchResult), tool_call_id: "c1", timestamp: at(2) },
    { type: "tool", role: "tool", tool_call_id: "c2", timestamp: at(10), content: JSON.stringify({
      agent: "explore", success: true, output: "Runtime lives in src/rt.", toolsUsed: ["grep"], turns: 3, durationMs: 4000 }) },
    { type: "tool", role: "tool", content: "Links: https://not-a-source.example.com", tool_call_id: "c3", timestamp: at(11) },
    { type: "user", role: "user", content: "again", timestamp: at(20) },
    { type: "assistant", role: "assistant", content: "", timestamp: at(21), tool_calls: [
      { id: "c4", name: search, args: { query: "tokio again" } },
      // Older transcript entry without a duration.
      { id: "c5", name: "task", args: { agent: "general", prompt: "Stop" } },
    ] },
    { type: "tool", role: "tool", content: JSON.stringify(searchResult), tool_call_id: "c4", timestamp: at(22) },
    { type: "tool", role: "tool", tool_call_id: "c5", timestamp: at(30), content: JSON.stringify({
      agent: "general", success: false, output: "", toolsUsed: [], turns: 1, error: "Run stopped" }) },
    // A Codex segment's saved activity summary.
    { type: "tool", role: "tool", name: "Codex", content: "webSearch (completed)", timestamp: at(40), activities: [
      { id: "ws_1", display: runtimeActivityDisplay({ name: "webSearch", status: "completed", details: { kind: "webSearch", url: "https://docs.rs/tokio" } }) },
      { id: "ws_2", display: runtimeActivityDisplay({ name: "webSearch", status: "completed", details: { kind: "webSearch", query: "tokio" } }) },
    ] },
  ];
}

test("sources and helpers are derived from the saved timeline with live-event identities", () => {
  const events = transcript();
  const timeline = chatTimeline("s1", events);
  const activity = conversationActivity(timeline, events);
  assert.equal(activity.version, 1);
  assert.deepEqual(activity.sources.map(({ url, toolCallId, messageId, turnId, at: when }) => [url, toolCallId, messageId, turnId, when]), [
    ["https://tokio.rs/", "c1", "s1:2", "s1:0", at(2)],
    ["https://rust-lang.github.io/async-book/", "c1", "s1:2", "s1:0", at(2)],
    ["https://docs.rs/tokio", "ws_1", "s1:9", "s1:5", at(40)],
  ]);
  assert.doesNotMatch(JSON.stringify(activity), /made-up|not-a-source/);
  // Same ID as the source in the live tool_end display.
  const live = toolEndDisplay(search, { query: "tokio" }, searchResult);
  assert.equal(activity.sources[0].id, live.sources[0].id);

  assert.deepEqual(activity.subagents.map(({ id, name, status, startedAt, finishedAt, durationMs, summary, turnId }) =>
    [id, name, status, startedAt, finishedAt, durationMs, summary, turnId]), [
    ["c2", "explore", "completed", at(6), at(10), 4000, "Runtime lives in src/rt.", "s1:0"],
    ["c5", "general", "stopped", at(21), at(30), undefined, undefined, "s1:5"],
  ]);
  assert.equal(activity.subagents[0].task, "Map the runtime");
  assert.deepEqual(activity.truncated, { sources: false, subagents: false });
});

test("conversations without research or helpers report none", () => {
  const events = [
    { type: "user", role: "user", content: "hi https://example.com", timestamp: at(0) },
    { type: "assistant", role: "assistant", content: "Read https://example.org", timestamp: at(1) },
  ];
  const activity = conversationActivity(chatTimeline("s2", events), events);
  assert.deepEqual([activity.sources, activity.subagents], [[], []]);
});

test("saved Codex activities are revalidated when the timeline loads", () => {
  const events = [{ type: "tool", role: "tool", name: "Codex", content: "x", timestamp: at(0), activities: [
    { id: "a", display: { version: 1, kind: "tool", title: "webSearch", status: "completed", category: "web", summary: "s",
      sources: [{ url: "http://169.254.169.254/latest", kind: "page", origin: "codex" }, { url: "https://ok.example.com/", kind: "page", origin: "codex" }] } },
  ] }];
  const timeline = chatTimeline("s3", events);
  assert.deepEqual(timeline[0].activities.map(({ display }) => display.sources.map(({ url }) => url)), [["https://ok.example.com/"]]);
  assert.deepEqual(conversationActivity(timeline, events).sources.map(({ url }) => url), ["https://ok.example.com/"]);
  assert.deepEqual(storedActivities(events[0].activities)[0].display.sources.length, 1);
});

test("the aggregate is bounded", () => {
  const events = [{ type: "user", role: "user", content: "x", timestamp: at(0) }];
  for (let index = 0; index < 15; index++) {
    events.push({ type: "assistant", role: "assistant", content: "", timestamp: at(1), tool_calls: [{ id: `m${index}`, name: search, args: {} }] });
    events.push({ type: "tool", role: "tool", tool_call_id: `m${index}`, timestamp: at(2), content: JSON.stringify({ content: [{ type: "text",
      text: JSON.stringify(Array.from({ length: 20 }, (_, item) => ({ title: "t", url: `https://example.com/${index}/${item}` }))) }] }) });
  }
  const activity = conversationActivity(chatTimeline("s4", events), events);
  assert.equal(activity.sources.length, ACTIVITY_LIMITS.sources);
  assert.equal(activity.truncated.sources, true);
});

test("cross-runtime delegates and external subagent activities are extracted and deduplicated", () => {
  const delegatedDisplay = {
    id: "ses-child", name: "Explore files", status: "completed", task: "Find references",
    summary: "Found 2 files", runtime: "opencode", runtimeLabel: "OpenCode", model: "subq/subq-savant-1.4", provider: "opencode", delegated: true,
  };
  const events = [
    { type: "user", role: "user", content: "run delegates", timestamp: at(0) },
    { type: "assistant", role: "assistant", content: "", timestamp: at(1), tool_calls: [
      { id: "call-del", name: "delegate_task", args: { task: "Audit auth", target: { provider: "faik", model: "gpt-6.2-sol" } } },
    ] },
    { type: "tool", role: "tool", tool_call_id: "call-del", timestamp: at(5), content: JSON.stringify({
      subagentId: "delegate-abc", name: "GPT 6.2 Sol", status: "completed", runtime: "penguin", runtimeLabel: "Penguin",
      provider: "faik", model: "gpt-6.2-sol", output: "Looks clean", toolsUsed: ["readFile"], durationMs: 1200,
    }) },
    { type: "tool", role: "tool", name: "OpenCode", content: "Explore", timestamp: at(10), activities: [
      { id: "ses-child", display: runtimeActivityDisplay({ name: "Explore files", status: "completed",
        details: { kind: "subagent", agent: "Explore files", subagent: delegatedDisplay } }) },
      { id: "dup-row", display: runtimeActivityDisplay({ name: "Explore files", status: "completed",
        details: { kind: "subagent", agent: "Explore files", subagent: { ...delegatedDisplay, provider: "extra-provider" } } }) },
    ] },
  ];
  const activity = conversationActivity(chatTimeline("s5", events), events, (id) => id === "delegate-abc" || id === "ses-child");
  assert.deepEqual(activity.subagents.map(({ id, name, runtime, runtimeLabel, model, provider, delegated, hasTranscript }) =>
    [id, name, runtime, runtimeLabel, model, provider, delegated, hasTranscript]), [
    ["delegate-abc", "GPT 6.2 Sol", "penguin", "Penguin", "gpt-6.2-sol", "faik", true, true],
    ["ses-child", "Explore files", "opencode", "OpenCode", "subq/subq-savant-1.4", "opencode", true, true],
  ]);
});

test("a background helper takes its outcome from the message that delivered it, or counts as stopped", () => {
  const start = (taskId) => JSON.stringify({ taskId, name: "Audit", status: "running", runtime: "codex", runtimeLabel: "Codex",
    model: "gpt-x", provider: "codex", next: "Running in the background." });
  const events = [
    { type: "user", role: "user", content: "audit both", timestamp: at(0) },
    { type: "assistant", role: "assistant", content: "", timestamp: at(1), tool_calls: [
      { id: "c1", name: "delegate_task", args: { task: "audit a", target: { runtime: "codex", model: "gpt-x", effort: "high" }, title: "Audit" } },
      { id: "c2", name: "delegate_task", args: { task: "audit b", target: { runtime: "codex" } } },
    ] },
    { type: "tool", role: "tool", tool_call_id: "c1", timestamp: at(2), content: start("delegate-a") },
    { type: "tool", role: "tool", tool_call_id: "c2", timestamp: at(2), content: start("delegate-b") },
    { type: "assistant", role: "assistant", content: "Both started.", timestamp: at(3) },
    { type: "user", role: "user", content: "[Code Penguin] A background task has finished.", timestamp: at(30),
      background: { taskIds: ["delegate-a"], outcomes: [{ id: "delegate-a", status: "completed", summary: "No issues.", durationMs: 27000 }] } },
  ];
  const timeline = chatTimeline("s1", events);
  const started = timeline.find(({ toolCallId }) => toolCallId === "c1").display;
  assert.deepEqual([started.status, started.subagent.status, started.subagent.background, started.subagent.id, started.subagent.effort],
    ["completed", "running", true, "delegate-a", "high"]);
  assert.deepEqual(timeline.at(-1).background.taskIds, ["delegate-a"]);
  const activity = conversationActivity(timeline, events);
  assert.deepEqual(activity.subagents.map(({ id, status, summary, durationMs, finishedAt, background }) =>
    [id, status, summary, durationMs, finishedAt, background]), [
    ["delegate-a", "completed", "No issues.", 27000, at(30), true],
    ["delegate-b", "stopped", undefined, undefined, at(2), true],
  ]);
  // Wake messages are Code Penguin's: no edit or fork as if the user wrote them.
  assert.deepEqual(timeline.at(-1).actions, ["copy"]);

  // A result the lead read with task_status counts as delivered there.
  const read = [...events.slice(0, -1),
    { type: "assistant", role: "assistant", content: "", timestamp: at(20), tool_calls: [{ id: "c3", name: "task_status", args: { taskId: "delegate-b" } }] },
    { type: "tool", role: "tool", tool_call_id: "c3", timestamp: at(21),
      content: JSON.stringify({ taskId: "delegate-b", status: "failed", output: "", error: "Tests broke.", durationMs: 5000 }) }];
  const fromStatus = conversationActivity(chatTimeline("s1", read), read).subagents.find(({ id }) => id === "delegate-b");
  assert.deepEqual([fromStatus.status, fromStatus.error, fromStatus.durationMs, fromStatus.finishedAt], ["failed", "Tests broke.", 5000, at(21)]);
});

test("a helper whose result had to wait for an earlier call keeps the time it really ended", () => {
  const result = (agent) => JSON.stringify({ agent, success: true, output: "Done", toolsUsed: [], turns: 1, durationMs: 4000 });
  const events = [
    { type: "user", role: "user", content: "Look", timestamp: at(0) },
    { type: "assistant", role: "assistant", content: "", timestamp: at(1), tool_calls: ["a", "b", "c", "d"].map((id) => ({ id, name: "task", args: { agent: "explore", prompt: id } })) },
    { type: "tool", role: "tool", tool_call_id: "a", timestamp: at(20), content: result("explore"), completedAt: at(20) },
    { type: "tool", role: "tool", tool_call_id: "b", timestamp: at(20), content: result("explore"), completedAt: at(6) },
    { type: "tool", role: "tool", tool_call_id: "c", timestamp: at(20), content: result("explore"), completedAt: "soon" },
    // The earliest date there is: valid, but no helper can have started before it.
    { type: "tool", role: "tool", tool_call_id: "d", timestamp: at(20), content: result("explore"), completedAt: "-271821-04-20T00:00:00.000Z" },
  ];
  const { subagents } = conversationActivity(chatTimeline("s1", events), events);
  assert.deepEqual(subagents.map(({ id, startedAt, finishedAt }) => [id, startedAt, finishedAt]), [["a", at(16), at(20)], ["b", at(2), at(6)], ["c", at(16), at(20)], ["d", at(16), at(20)]]);
});
