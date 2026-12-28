import assert from "node:assert/strict";
import test from "node:test";
import { RunActivity } from "../../tui/src/runActivity.ts";

test("the activity line stays until the last of several subagents is done", () => {
  const activity = new RunActivity();
  const line = (kind, data) => activity.update(kind, data);
  assert.equal(line("tool_start", { id: "a", name: "task" }), "Running task…");
  assert.equal(line("agent_started", { id: "a" }), "Subagent: started");
  line("agent_started", { id: "b" });
  line("agent_started", { id: "c" });
  assert.equal(line("agent_event", { id: "b" }), "Subagent: event");
  assert.equal(line("agent_finished", { id: "b" }), "2 subagents running");
  assert.equal(line("tool_end", { id: "b", tool: "task" }), "2 subagents running");
  assert.equal(line("agent_finished", { id: "a" }), "1 subagent running");
  assert.equal(line("agent_finished", { id: "c" }), "");
  assert.equal(line("tool_error", { id: "c", tool: "task" }), "");
  assert.equal(line("log", "text"), undefined);
  assert.equal(line(undefined, undefined), undefined);

  line("agent_started", { id: "d" });
  activity.clear();
  assert.equal(line("tool_end", {}), "", "a stopped run leaves nothing behind");
});
