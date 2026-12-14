import assert from "node:assert/strict";
import { test } from "node:test";
import { activityTitle, conversationActivity } from "../../src/desktop/chat-activity.js";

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
