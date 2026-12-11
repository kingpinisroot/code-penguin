// PENGUIN: JSONL session store tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createSession,
  createSessionBranch,
  appendSessionEvent,
  loadSession,
  listSessions,
  exportSessionMarkdown,
  updateSessionAttachments,
  summarizeTokenUsage,
} from "../../src/sessions/index.ts";

const tmpDirs = [];
function tmpDir(prefix = "penguin-session-test-") {
  const d = path.join(os.tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  tmpDirs.push(d);
  return d;
}

test.after(async () => {
  for (const d of tmpDirs) {
    await fs.rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeSession(penguinHome, workspace) {
  return createSession({ workspace, model: "mock", penguinHome, title: "Test Session" });
}

test("createSession writes meta line and returns session shape", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const session = await makeSession(home, workspace);
  assert.equal(typeof session.id, "string");
  assert.equal(session.id.length > 0, true);
  assert.equal(session.workspace, workspace);
  assert.equal(session.model, "mock");
  assert.equal(session.title, "Test Session");
  assert.equal(session.createdAt, session.updatedAt);
  assert.deepEqual(session.messages, []);
  assert.equal(session.events.length, 1);
  assert.equal(session.events[0].type, "meta");
  const file = path.join(home, "sessions", `${session.id}.jsonl`);
  assert.equal(await fs.access(file).then(() => true, () => false), true);
});

test("appendSessionEvent appends event and loadSession reconstructs messages", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const session = await makeSession(home, workspace);

  await appendSessionEvent(session, { type: "user", role: "user", content: "hello" });
  await appendSessionEvent(session, {
    type: "assistant",
    role: "assistant",
    content: "hi there",
    tool_calls: [{ name: "bash", args: { cmd: "echo hi" } }],
  });
  await appendSessionEvent(session, {
    type: "tool",
    role: "tool",
    content: "hi",
    tool_call_id: "tc-1",
  });

  assert.equal(session.events.length, 4);
  assert.equal(session.usage.messageCount, 3);
  assert.equal(session.usage.toolCallCount, 1);
  assert.notEqual(session.updatedAt, session.createdAt);

  const loaded = await loadSession({ id: session.id, penguinHome: home });
  assert.equal(loaded.messages.length, 3);
  assert.equal(loaded.messages[0].role, "user");
  assert.equal(loaded.messages[0].content, "hello");
  assert.equal(loaded.messages[1].role, "assistant");
  assert.deepEqual(loaded.messages[1].tool_calls, [{ name: "bash", args: { cmd: "echo hi" } }]);
  assert.equal(loaded.messages[2].role, "tool");
  assert.equal(loaded.messages[2].tool_call_id, "tc-1");
});

test("conversation attachments persist in session metadata and remain editable", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const attachments = [{ id: "source-1", name: "shared", path: tmpDir(), kind: "folder" }];
  const session = await createSession({ workspace, model: "mock", penguinHome: home, attachments });
  assert.deepEqual((await loadSession({ id: session.id, penguinHome: home })).attachments, attachments);
  assert.equal((await listSessions({ penguinHome: home }))[0].attachmentCount, 1);

  await updateSessionAttachments(session, []);
  const updated = await loadSession({ id: session.id, penguinHome: home });
  assert.deepEqual(updated.attachments, []);
  assert.equal((await listSessions({ penguinHome: home }))[0].attachmentCount, 0);
});

test("project chats are filterable and keep conversation attachments separate", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const source = { id: "chat-only", name: "note", path: tmpDir(), kind: "file" };
  const first = await createSession({ workspace, model: "mock", penguinHome: home, projectId: "project-one", attachments: [source] });
  const second = await createSession({ workspace, model: "mock", penguinHome: home, projectId: "project-two" });

  assert.equal((await loadSession({ id: first.id, penguinHome: home })).projectId, "project-one");
  assert.deepEqual((await loadSession({ id: first.id, penguinHome: home })).attachments, [source]);
  assert.deepEqual((await loadSession({ id: second.id, penguinHome: home })).attachments, []);
  assert.deepEqual((await listSessions({ penguinHome: home, projectId: "project-one" })).map(({ id }) => id), [first.id]);
  assert.deepEqual((await listSessions({ penguinHome: home, projectId: "project-two" })).map(({ id }) => id), [second.id]);
});

test("session branches copy only a selected prefix and preserve parent metadata", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const source = await createSession({ workspace, model: "mock", penguinHome: home, projectId: "project-one", title: "Parent" });
  await appendSessionEvent(source, { type: "user", role: "user", content: "First prompt" });
  await appendSessionEvent(source, { type: "assistant", role: "assistant", content: "First answer" });
  await appendSessionEvent(source, { type: "user", role: "user", content: "Original second prompt" });
  await appendSessionEvent(source, { type: "assistant", role: "assistant", content: "Original second answer" });

  const branch = await createSessionBranch({ source, eventCount: 2, branchType: "edit", branchFromEventIndex: 2, penguinHome: home });
  await appendSessionEvent(branch, { type: "user", role: "user", content: "Edited second prompt" });
  const saved = await loadSession({ id: branch.id, penguinHome: home });
  assert.deepEqual(saved.messages.map(({ content }) => content), ["First prompt", "First answer", "Edited second prompt"]);
  assert.equal(saved.parentSessionId, source.id);
  assert.equal(saved.branchType, "edit");
  assert.equal(saved.branchFromEventIndex, 2);
  assert.deepEqual((await listSessions({ penguinHome: home })).find(({ id }) => id === branch.id).parentSessionId, source.id);
  assert.deepEqual((await loadSession({ id: source.id, penguinHome: home })).messages.map(({ content }) => content), [
    "First prompt", "First answer", "Original second prompt", "Original second answer",
  ]);
  await assert.rejects(createSessionBranch({ source, eventCount: 99, branchType: "fork", branchFromEventIndex: 2, penguinHome: home }), /Invalid session branch position/);
});

test("token usage keeps historical provenance unknown and reports unavailable separately", () => {
  assert.deepEqual(summarizeTokenUsage([
    { type: "meta", timestamp: "2026-01-01", runUsage: { promptTokens: 7, completionTokens: 2 } },
    { type: "meta", timestamp: "2026-01-02", runUsageDetails: {
      reported: { promptTokens: 11 }, estimated: { completionTokens: 3 },
    } },
  ]), {
    reported: { promptTokens: 11 }, estimated: { completionTokens: 3 }, legacy: { promptTokens: 7, completionTokens: 2 }, availability: "available",
  });
  assert.deepEqual(summarizeTokenUsage([{ type: "user", timestamp: "2026-01-01", content: "hi" }]), {
    reported: {}, estimated: {}, legacy: {}, availability: "unavailable",
  });
});

test("listSessions returns metas sorted by updatedAt", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const s1 = await createSession({ workspace, model: "m1", penguinHome: home, title: "first" });
  const s2 = await createSession({ workspace, model: "m2", penguinHome: home, title: "second" });
  const timestamp = new Date(Date.parse(s2.createdAt) + 1_000).toISOString();
  await appendSessionEvent(s2, { type: "user", role: "user", content: "later", timestamp });

  const metas = await listSessions({ penguinHome: home });
  assert.equal(metas.length, 2);
  assert.equal(metas[0].id, s2.id); // most recently updated first
  assert.equal(metas[0].title, "second");
  assert.equal(metas[0].messageCount, 1);
  assert.ok(metas[0].updatedAt > metas[0].createdAt);
  assert.equal(metas[1].id, s1.id);
  assert.equal(metas[1].messageCount, 0);

  const wsMetas = await listSessions({ penguinHome: home, workspace });
  assert.equal(wsMetas.length, 2);
});

test("exportSessionMarkdown contains session details and redacted content", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const session = await makeSession(home, workspace);
  await appendSessionEvent(session, {
    type: "user",
    role: "user",
    content: "my key is sk-1234567890abcdef",
  });

  const md = exportSessionMarkdown(session);
  assert.ok(md.includes(session.id));
  assert.ok(md.includes(workspace));
  assert.ok(md.includes("mock"));
  assert.ok(md.includes("[redacted]"));
  assert.ok(!md.includes("sk-1234567890abcdef"));
});

test("session storage redacts bearer tokens and secret-bearing tool arguments", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const session = await makeSession(home, workspace);
  const secret = "SUPERSECRET_ABC1234567890";
  await appendSessionEvent(session, {
    type: "assistant",
    role: "assistant",
    content: `Authorization: Bearer ${secret}\ntoken=another-secret-value`,
    tool_calls: [
      {
        name: "bash",
        args: {
          command: `curl -H 'Authorization: Bearer ${secret}' https://example.test`,
          nested: { password: "nested-password-value" },
        },
      },
    ],
  });

  const file = path.join(home, "sessions", `${session.id}.jsonl`);
  const raw = await fs.readFile(file, "utf8");
  assert.ok(!raw.includes(secret));
  assert.ok(!raw.includes("another-secret-value"));
  assert.ok(!raw.includes("nested-password-value"));
  assert.ok(raw.includes("[redacted]"));
  const mode = (await fs.stat(file)).mode & 0o777;
  assert.equal(mode, 0o600);

  const loaded = await loadSession({ id: session.id, penguinHome: home });
  const md = exportSessionMarkdown(loaded);
  assert.ok(!md.includes(secret));
  assert.ok(md.includes("[redacted]"));
});

test("loadSession resumes prior provider-compatible messages", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const session = await makeSession(home, workspace);
  await appendSessionEvent(session, {
    type: "user",
    role: "user",
    content: "remember this",
  });
  await appendSessionEvent(session, {
    type: "assistant",
    role: "assistant",
    content: "I remember",
  });

  const resumed = await loadSession({ id: session.id, penguinHome: home });
  const msgs = resumed.messages;
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, "user");
  assert.equal(msgs[1].role, "assistant");
});

test("session file path is safe filename (no slashes)", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  assert.ok(!session.id.includes("/"));
  assert.ok(!session.id.includes(path.sep));
});

test("loadSession rejects ids that could escape the sessions directory", async () => {
  const home = tmpDir();
  await assert.rejects(
    loadSession({ id: "../../outside", penguinHome: home }),
    /Invalid session id/,
  );
  await assert.rejects(
    loadSession({ id: "..", penguinHome: home }),
    /Invalid session id/,
  );
});

test("committed event positions match disk across handles and optional reasoning respects the event limit", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  const secondHandle = await loadSession({ id: session.id, penguinHome: home });
  const first = await appendSessionEvent(session, { type: "user", role: "user", content: "Hello" });
  const second = await appendSessionEvent(secondHandle, {
    type: "assistant", role: "assistant", content: "x".repeat(60 * 1024), reasoning: "\n".repeat(8000),
  });
  const saved = await loadSession({ id: session.id, penguinHome: home });
  assert.equal(first.eventIndex, 0);
  assert.equal(second.eventIndex, 1);
  // Reasoning is bounded but never dropped silently: the transcript carries a marker.
  assert.match(second.event.reasoning, /reasoning truncated to fit the session event limit/);
  assert.ok(Buffer.byteLength(JSON.stringify(second.event)) <= 64 * 1024);
  assert.deepEqual(saved.events[second.eventIndex], second.event);
});
