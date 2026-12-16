import assert from "node:assert/strict";
import { test } from "node:test";
import { activityTitle, conversationActivity, helperDetail } from "../../src/desktop/chat-activity.js";

test("activity headings keep the first occurrence of each phrase", () => {
  assert.equal(activityTitle(["command", "web", "command", "mcp", "other"]), "Ran commands, searched the web, used tools");
  assert.equal(activityTitle(["read", "search", "edit"]), "Read files, searched files, edited files");
});

test("activity merges bounded displays and helper events independently for each chat", () => {
  const page = { id: "s1", url: "https://example.org/" };
  const saved = { sources: [page], subagents: [], limits: { sources: 2 }, truncated: { sources: false } };
  const chat = conversationActivity(saved);
  const other = conversationActivity(saved);
  assert.equal(chat.receive("message", { content: "https://ignored.example.org/" }), false);
  assert.equal(chat.receive("tool_end", { display: { sources: [page] } }), false);
  assert.equal(chat.receive("runtime_activity", { display: { sources: [{ id: "s2" }, { id: "s3" }] } }), true);
  assert.deepEqual([...chat.sources.keys()], ["s1", "s2"]);
  assert.equal(chat.truncated.sources, true);
  chat.receive("agent_started", { id: "a", name: "explore", task: "Find calls", prompt: "RAW" });
  assert.equal(chat.agents.get("a").status, "running");
  chat.receive("agent_finished", { id: "a", name: "explore", status: "completed", summary: "Found two", output: "RAW" });
  assert.equal(chat.agents.size, 1);
  assert.equal(chat.agents.get("a").task, "Find calls");
  assert.equal(chat.agents.get("a").summary, "Found two");
  assert.doesNotMatch(JSON.stringify(chat.agents.get("a")), /RAW/);
  assert.equal(other.agents.size, 0);
  assert.equal(other.sources.size, 1);
  assert.equal(other.truncated.sources, false);
});

test("saved and streaming helpers keep target metadata across partial finishes", () => {
  const target = { runtime: "penguin", runtimeLabel: "Penguin", provider: "faik", providerLabel: "Faik",
    model: "gpt-6.2-sol", effort: "high", delegated: true };
  const chat = conversationActivity({ subagents: [{ id: "saved", status: "completed", ...target }] });
  chat.receive("agent_started", { id: "live", name: "Review", turnId: "t", prompt: "Check changes", ...target });
  const started = chat.agents.get("live");
  assert.deepEqual(started.entries, [{ kind: "task", text: "Check changes" }]);
  chat.receive("agent_finished", { id: "live", status: "failed", error: "No access", output: "RAW", model: null });
  const finished = chat.agents.get("live");
  for (const agent of [chat.agents.get("saved"), started, finished]) {
    for (const [key, value] of Object.entries(target)) assert.equal(agent[key], value, key);
  }
  assert.deepEqual([finished.name, finished.task, finished.turnId, finished.error, finished.output],
    ["Review", "Check changes", "t", "No access", undefined]);
  chat.receive("agent_started", { id: "external", task: "Search" });
  chat.receive("agent_finished", { id: "external", ...target, status: "completed" });
  assert.equal(chat.agents.get("external").providerLabel, "Faik");
});

test("helper details show the target, metrics and literal failure reason without requiring metadata", () => {
  const el = (tag, text, cls) => ({ tag, text, cls, children: [], append(...items) { this.children.push(...items); } });
  const agent = { runtimeLabel: "OpenCode", model: "subq/subq-savant-1.4", status: "stopped",
    task: "Read", summary: "Partial", error: "<img src=x> denied", toolsUsed: ["grep"], durationMs: 200, turns: 1 };
  const [meta, ...sections] = helperDetail(el, agent, ms => ms + " ms").children;
  assert.equal(meta.children[0].text, "OpenCode · subq/subq-savant-1.4");
  assert.equal(meta.children[1], "stopped · 1 turn · 200 ms · grep");
  assert.deepEqual(sections.map(item => item.text), ["Task", "Read", "Result", "Partial", "Error", agent.error]);
  assert.equal(sections.at(-1).cls, "danger");
  assert.deepEqual(helperDetail(el, { status: "completed" }, () => "").children[0].children, ["completed"]);
});
