// GET /api/sessions/:id/subagents/:subagentId and activity.subagents[].hasTranscript.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { runtimes } from "../../src/runtime/registry.ts";
import { runRuntimeChat } from "../../src/desktop/runtime-chat.ts";
import { appendSessionEvent, createSession } from "../../src/sessions/index.ts";
import { SubagentTranscriptStore } from "../../src/subagents/transcript.ts";

const SECRET = "sk-routeSECRET000001";

test("finished helpers expose saved transcripts, an older-chat fallback and a typed 404", { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-subagent-route-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { force: true, recursive: true });
  });
  const session = await createSession({ workspace, penguinHome: home, model: "fixture" });
  await appendSessionEvent(session, { type: "user", role: "user", content: "Investigate" });
  await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "", tool_calls: [
    { id: "call:1", name: "task", args: { agent: "explore", prompt: "Map the runtime" } },
    { id: "call-old", name: "task", args: { agent: "general", prompt: "Check the docs" } },
  ] });
  await appendSessionEvent(session, { type: "tool", role: "tool", tool_call_id: "call:1", content: JSON.stringify({
    agent: "explore", success: true, output: "Runtime lives in src/rt.", toolsUsed: ["grep"], turns: 2, durationMs: 1500 }) });
  await appendSessionEvent(session, { type: "tool", role: "tool", tool_call_id: "call-old", content: JSON.stringify({
    agent: "general", success: false, output: "", toolsUsed: [], turns: 1, error: "Run stopped" }) });
  const store = new SubagentTranscriptStore(home);
  assert.equal(await store.save(session.id, {
    id: "call:1", name: "explore", status: "completed", task: "Map the runtime", taskTruncated: false,
    summary: "Runtime lives in src/rt.", summaryTruncated: false, error: null, turns: 2, toolsUsed: ["grep"], durationMs: 1500,
    startedAt: "2026-12-15T10:00:00.000Z", finishedAt: "2026-12-15T10:00:01.500Z", truncated: false,
    entries: [{ kind: "task", text: "Map the runtime" }, { kind: "assistant", text: `Searching with ${SECRET}`, reasoning: "Look in src" },
      { kind: "tool", toolCallId: "g1", name: "grep", display: { version: 1, kind: "tool", title: "grep", status: "completed",
        category: "search", summary: "Searched for “rt”", input: [{ name: "pattern", label: "Pattern", value: "rt" }] } }],
  }), true);

  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const request = (path, method = "GET") => fetch(origin + path, { method,
    headers: { Origin: origin, "X-Penguin-Token": hash.slice(1), "Content-Type": "application/json" } });

  const payload = await (await request(`/api/sessions/${session.id}`)).json();
  assert.deepEqual(payload.activity.subagents.map(({ id, hasTranscript }) => [id, hasTranscript]), [["call:1", true], ["call-old", false]]);

  const saved = await (await request(`/api/sessions/${session.id}/subagents/${encodeURIComponent("call:1")}`)).json();
  assert.equal(saved.subagent.id, "call:1");
  assert.equal(saved.subagent.hasTranscript, true);
  assert.equal(saved.subagent.status, "completed");
  assert.equal(saved.subagent.summary, "Runtime lives in src/rt.");
  assert.deepEqual(saved.subagent.entries.map(({ kind }) => kind), ["task", "assistant", "tool"]);
  assert.equal(saved.subagent.entries[2].display.summary, "Searched for “rt”");
  assert.doesNotMatch(JSON.stringify(saved), /routeSECRET/);
  for (const key of ["id", "name", "status", "task", "taskTruncated", "summary", "summaryTruncated", "error", "turns", "toolsUsed",
    "durationMs", "startedAt", "finishedAt", "truncated", "entries"]) assert.ok(Object.hasOwn(saved.subagent, key), key);

  // An older chat without a saved file: details from the timeline, no entries.
  const fallback = await (await request(`/api/sessions/${session.id}/subagents/call-old`)).json();
  assert.deepEqual({ ...fallback.subagent, startedAt: undefined, finishedAt: undefined }, {
    id: "call-old", name: "general", status: "stopped", task: "Check the docs", taskTruncated: false, summary: null,
    summaryTruncated: false, error: "Run stopped", turns: 1, toolsUsed: [], durationMs: null, startedAt: undefined,
    finishedAt: undefined, hasTranscript: false, truncated: false, entries: [],
  });
  assert.equal(typeof fallback.subagent.finishedAt, "string");

  const missing = await request(`/api/sessions/${session.id}/subagents/nope`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "subagent_not_found");
  assert.equal((await request(`/api/sessions/${session.id}/subagents/%E0%A4%A`)).status, 404);
  assert.equal((await request("/api/sessions/missing-session/subagents/call-old")).status, 404);

  assert.equal((await request(`/api/sessions/${session.id}`, "DELETE")).status, 200);
  await assert.rejects(stat(join(home, "subagent-transcripts", session.id)), { code: "ENOENT" });
});

test("nested helper events reach the run stream with the conversation turn", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-subagent-live-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const events = [];
  const display = { version: 1, kind: "tool", title: "readFile", status: "running", category: "read", summary: "Read a.ts" };
  const runtime = { ...runtimes.codex, async run(turn) {
    await turn.onThread("fixture");
    turn.onEvent({ type: "activity", id: "call-1", name: "agent_event", status: "in progress", nativeEvent: { type: "agent_event",
      data: { id: "call-1", event: { type: "tool_start", data: { id: "r1", name: "readFile", tool: "readFile", display } } } } });
    turn.onEvent({ type: "activity", id: "call-1", name: "agent_delta", status: "in progress",
      nativeEvent: { type: "agent_delta", data: { id: "call-1", text: "Reading" } } });
    return { state: "completed", code: 0 };
  } };
  await runRuntimeChat({ runtime, prompt: "go", workspace: root, penguinHome: root, projectId: "project", attachments: [],
    messageAttachments: [], signal: new AbortController().signal, claimSession: async () => {}, responseId: () => "id",
    send: (type, data) => events.push({ type, data }) });
  const nested = events.find(({ type }) => type === "agent_event").data;
  assert.equal(typeof nested.turnId, "string");
  assert.deepEqual(nested.event.data.display, display);
  assert.equal(events.find(({ type }) => type === "agent_delta").data.turnId, nested.turnId);
});
