import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runtimes } from "../../src/runtime/registry.ts";
import { activityDetails } from "../../src/runtime/codex.ts";
import { runRuntimeChat } from "../../src/desktop/runtime-chat.ts";
import { chatTimeline } from "../../src/desktop/chat.ts";
import { conversationActivity } from "../../src/desktop/activity.ts";
import { loadSession } from "../../src/sessions/index.ts";

const options = (root, runtime, events, extra = {}) => ({ runtime, prompt: "research", workspace: root, penguinHome: root, projectId: "project",
  attachments: [], messageAttachments: [], signal: new AbortController().signal, claimSession: async () => {},
  responseId: () => "id", send: (type, data) => events.push({ type, data }), ...extra });

test("Codex item details become activity displays that survive reload", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-activity-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const events = [];
  const secret = "sk-mcp-SECRET-value-0001";
  const runtime = { ...runtimes.codex, async run(turn) {
    await turn.onThread("fixture");
    turn.onEvent({ type: "activity", id: "ws_1", name: "webSearch", status: "completed",
      details: activityDetails("webSearch", { query: "tokio", action: { type: "openPage", url: "https://docs.rs/tokio" } }) });
    turn.onEvent({ type: "activity", id: "mcp_1", name: "search", status: "completed",
      details: activityDetails("mcpToolCall", { server: "exa", tool: "search", arguments: { query: `find ${secret}` },
        result: { content: [{ type: "text", text: JSON.stringify([{ title: "Exa result", url: "https://exa.ai/result" }]) }] } }) });
    turn.onEvent({ type: "text", delta: "done" });
    return { state: "completed", code: 0 };
  } };
  await runRuntimeChat(options(root, runtime, events, { secrets: [secret] }));

  const live = events.filter(({ type }) => type === "runtime_activity").map(({ data }) => data);
  assert.deepEqual(live.map(({ id, display }) => [id, display.category, display.sources?.map(({ url }) => url)]), [
    ["ws_1", "web", ["https://docs.rs/tokio"]],
    ["mcp_1", "web", ["https://exa.ai/result"]],
  ]);
  assert.ok(live.every(({ turnId }) => typeof turnId === "string"));
  assert.doesNotMatch(JSON.stringify(events), /SECRET-value/);

  const sessionId = events.find(({ type }) => type === "session").data;
  const session = await loadSession({ penguinHome: root, id: sessionId });
  const saved = session.events.find(({ type, activities }) => type === "tool" && activities);
  assert.deepEqual(saved.activities.map(({ id }) => id), ["ws_1", "mcp_1"]);
  assert.ok(saved.activities.every(({ display }) => display.output === undefined));
  assert.doesNotMatch(JSON.stringify(session.events), /SECRET-value/);

  const timeline = chatTimeline(sessionId, session.events);
  const activity = conversationActivity(timeline, session.events);
  assert.deepEqual(activity.sources.map(({ id, toolCallId }) => [id, toolCallId]),
    live.map(({ id, display }) => [display.sources[0].id, id]));
  // The live message for the saved summary carries the same activities.
  const message = events.find(({ type, data }) => type === "message" && data.role === "tool").data;
  assert.deepEqual(message.activities.map(({ id }) => id), ["ws_1", "mcp_1"]);
});

test("Codex webSearch details report the query and only pages it opened", () => {
  assert.deepEqual(activityDetails("webSearch", { query: "q", action: { type: "search", query: "q" } }), { kind: "webSearch", query: "q" });
  assert.deepEqual(activityDetails("webSearch", { query: "", action: { type: "findInPage", url: "https://a.example/", pattern: "x" } }),
    { kind: "webSearch", url: "https://a.example/" });
  assert.deepEqual(activityDetails("webSearch", {}), { kind: "webSearch" });
  assert.deepEqual(activityDetails("fileChange", { changes: [] }), { kind: "fileChange" });
});

test("helper lifecycle events from the native runtime carry the conversation turn", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-activity-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const events = [];
  const runtime = { ...runtimes.codex, async run(turn) {
    await turn.onThread("fixture");
    turn.onEvent({ type: "activity", id: "call-1", name: "explore", status: "in progress",
      nativeEvent: { type: "agent_started", data: { id: "call-1", name: "explore", status: "running", startedAt: new Date().toISOString() } } });
    turn.onEvent({ type: "activity", id: "call-1", name: "explore", status: "completed",
      nativeEvent: { type: "agent_finished", data: { id: "call-1", name: "explore", status: "completed" } } });
    return { state: "completed", code: 0 };
  } };
  await runRuntimeChat(options(root, runtime, events));
  const agents = events.filter(({ type }) => type.startsWith("agent_"));
  assert.deepEqual(agents.map(({ type, data }) => [type, data.id, typeof data.turnId]),
    [["agent_started", "call-1", "string"], ["agent_finished", "call-1", "string"]]);
});
