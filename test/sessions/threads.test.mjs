import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appendSessionEvent, createSession, loadSession, messagesFromEvents } from "../../src/sessions/index.ts";
import {
  archiveThread, compactedMessages, compactThreadIdle, decodeCursor, deleteThread, forkThread, injectThreadMessage, isTurnBoundary,
  listThreadPage, readThreadSummaries, revertThread, searchThreads, threadPickerDetail, threadUsageBreakdown, updateThreadMetadata,
  validateMetadataPatch, validatePageOptions, childThreadIds,
} from "../../src/sessions/threads.ts";
import { claimSessionRun } from "../../src/application/sessionRunLease.ts";
import { startDesktop } from "../../dist/desktop/server.mjs";

async function home(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-threads-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function chat(penguinHome, title, turns = 2) {
  const session = await createSession({ workspace: "/tmp/project", model: "m", penguinHome, title });
  for (let index = 0; index < turns; index++) {
    await appendSessionEvent(session, { type: "user", role: "user", content: `${title} question ${index}` });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: `${title} answer ${index}` });
  }
  return session;
}

test("page validation accepts query/parentSessionId aliases and boolean archived values", () => {
  assert.equal(validatePageOptions({ query: "needle" }).query, "needle");
  assert.equal(validatePageOptions({ q: "needle" }).query, "needle");
  assert.equal(validatePageOptions({ q: "needle", query: "needle" }).query, "needle");
  assert.equal(validatePageOptions({ query: "" }).query, undefined);
  assert.equal(validatePageOptions({ parent: "session-abc" }).parentSessionId, "session-abc");
  assert.equal(validatePageOptions({ parentSessionId: "session-abc" }).parentSessionId, "session-abc");
  assert.equal(validatePageOptions({ parent: "session-abc", parentSessionId: "session-abc" }).parentSessionId, "session-abc");
  assert.equal(validatePageOptions({ archived: "true" }).archived, "only");
  assert.equal(validatePageOptions({ archived: "false" }).archived, "exclude");
  assert.equal(validatePageOptions({}).archived, "exclude");
  assert.equal(validatePageOptions({ archived: "include" }).archived, "include");
  assert.throws(() => validatePageOptions({ q: "a", query: "b" }),
    (error) => error.status === 400 && error.code === "invalid_parameter" && error.details?.parameter === "query");
  assert.throws(() => validatePageOptions({ parent: "session-a", parentSessionId: "session-b" }),
    (error) => error.status === 400 && error.code === "invalid_parameter" && error.details?.parameter === "parentSessionId");
  assert.throws(() => validatePageOptions({ query: "x".repeat(201) }), /query/);
  assert.throws(() => validatePageOptions({ parentSessionId: "not a session" }), /parentSessionId/);
  assert.throws(() => validatePageOptions({ archived: "maybe" }), /archived/);
  assert.throws(() => validatePageOptions({ archived: "1" }), /archived/);
});

test("pagination is keyset-stable, validated and filter-bound", async (t) => {
  const penguinHome = await home(t);
  for (let index = 0; index < 5; index++) await chat(penguinHome, `chat ${index}`, 1);
  const first = await listThreadPage({ penguinHome, limit: 2 });
  assert.equal(first.items.length, 2);
  assert.equal(first.total, 5);
  // A thread created between pages appears at the top and never shifts later pages.
  await chat(penguinHome, "newcomer", 1);
  const second = await listThreadPage({ penguinHome, limit: 2, cursor: first.nextCursor });
  const third = await listThreadPage({ penguinHome, limit: 2, cursor: second.nextCursor });
  const seen = [...first.items, ...second.items, ...third.items].map((item) => item.id);
  assert.equal(new Set(seen).size, 5);
  assert.equal(third.nextCursor, null);
  assert.ok(!seen.includes((await listThreadPage({ penguinHome, limit: 1 })).items[0].id));
  assert.throws(() => decodeCursor("not-a-cursor!", {}), /cursor/);
  await assert.rejects(listThreadPage({ penguinHome, limit: 2, cursor: first.nextCursor, query: "chat" }), /different query/);
  assert.throws(() => validatePageOptions({ limit: "1000" }), /limit/);
  assert.throws(() => validatePageOptions({ archived: "maybe" }), /archived/);
  const search = await listThreadPage({ penguinHome, query: "newcomer question" });
  assert.deepEqual(search.items.map((item) => item.title), ["newcomer"]);
  assert.equal(search.items[0].preview.firstPrompt, "newcomer question 0");
  assert.equal(search.items[0].preview.lastMessage, "newcomer answer 0");
});

test("metadata: archive, pin, tags and unread state", async (t) => {
  const penguinHome = await home(t);
  const session = await chat(penguinHome, "meta", 1);
  let [summary] = await readThreadSummaries({ penguinHome });
  // A run appended events after creation, so the thread is unread until marked read.
  assert.equal(summary.unread, true);
  await updateThreadMetadata(session, { read: true });
  [summary] = await readThreadSummaries({ penguinHome });
  assert.equal(summary.unread, false);
  await updateThreadMetadata(session, { read: false, pinned: true, tags: ["review", "slice a"] });
  [summary] = await readThreadSummaries({ penguinHome });
  assert.deepEqual([summary.unread, summary.pinned, summary.tags], [true, true, ["review", "slice a"]]);
  await archiveThread({ id: session.id, archived: true, penguinHome });
  assert.equal((await listThreadPage({ penguinHome })).total, 0);
  assert.equal((await listThreadPage({ penguinHome, archived: "only" })).items[0].archived, true);
  assert.throws(() => validateMetadataPatch({ tags: ["bad/tag"] }), /tags/);
  assert.throws(() => validateMetadataPatch({ owner: "x" }), /Unknown field/);
  // Writing events keeps header metadata.
  await appendSessionEvent(session, { type: "user", role: "user", content: "later" });
  [summary] = await readThreadSummaries({ penguinHome });
  assert.deepEqual([summary.archived, summary.pinned, summary.preview.lastMessage], [true, true, "later"]);
});

test("fork copies a verbatim prefix at a turn boundary and records the checkpoint", async (t) => {
  const penguinHome = await home(t);
  const source = await chat(penguinHome, "source", 2);
  await appendSessionEvent(source, { type: "assistant", role: "assistant", content: "", tool_calls: [{ id: "t1", name: "readFile", args: { path: "a" } }] });
  // Indexes exclude the header line, as in every API.
  const events = source.events.filter((event) => !(event.type === "meta" && event.id === source.id));
  assert.equal(isTurnBoundary(events, 3), true);
  assert.equal(isTurnBoundary(events, 4), false);
  await assert.rejects(forkThread(source, { penguinHome, eventIndex: 4 }), /tool calls/);
  const branch = await forkThread(source, { penguinHome, eventIndex: 1, checkpointId: "cp-1" });
  const loaded = await loadSession({ id: branch.id, penguinHome });
  assert.deepEqual(loaded.messages.map((message) => message.content), ["source question 0", "source answer 0"]);
  const summaries = await readThreadSummaries({ penguinHome });
  const summary = summaries.find((item) => item.id === branch.id);
  assert.deepEqual([summary.parentSessionId, summary.branchType, summary.checkpointId, summary.unread], [source.id, "fork", "cp-1", false]);
  assert.deepEqual(childThreadIds(source.id, summaries), [branch.id]);
  // Whole-chat fork stops before the unresolved tool call.
  const whole = await loadSession({ id: (await forkThread(source, { penguinHome })).id, penguinHome });
  assert.equal(whole.messages.length, 4);
  await assert.rejects(forkThread(source, { penguinHome, eventIndex: 0, checkpointId: "../etc" }), /checkpoint/);
});

test("revert hides later turns non-destructively; inject appends without a run", async (t) => {
  const penguinHome = await home(t);
  const session = await chat(penguinHome, "revert", 3);
  await assert.rejects(revertThread(session, 1), /visible user message/);
  const result = await revertThread(session, 2);
  assert.deepEqual(result, { revertedEvents: 4, prompt: "revert question 1" });
  const reloaded = await loadSession({ id: session.id, penguinHome });
  assert.equal(reloaded.events.length, 6);
  // Reverted turns stay in the file but leave the visible transcript.
  assert.equal(reloaded.messages.filter((message) => message.role === "user").length, 1);
  const detail = threadPickerDetail(reloaded, (await readThreadSummaries({ penguinHome }))[0], []);
  assert.deepEqual(detail.recent.map((item) => item.text), ["revert question 0", "revert answer 0"]);
  assert.equal(detail.canRedo, true);
  const injected = await injectThreadMessage(reloaded, { role: "user", content: "Context: the API is frozen." });
  assert.equal(injected.eventIndex, 6);
  assert.equal(reloaded.events.at(-1).injected.source, "api");
  await appendSessionEvent(reloaded, { type: "assistant", role: "assistant", content: "", tool_calls: [{ id: "t", name: "grep", args: {} }] });
  await assert.rejects(injectThreadMessage(reloaded, { role: "user", content: "x" }), /tool calls/);
  await assert.rejects(injectThreadMessage(reloaded, { role: "system", content: "x" }), /role/);
});

test("idle compaction records a safe boundary that resumed runs honor", async (t) => {
  const penguinHome = await home(t);
  const session = await chat(penguinHome, "idle", 6);
  const notIdle = await compactThreadIdle(session, { penguinHome, keepMessages: 4, idleMinutes: 10 });
  assert.deepEqual(notIdle, { status: "skipped", reason: "not-idle" });
  const later = new Date(Date.now() + 60 * 60_000);
  const result = await compactThreadIdle(session, { penguinHome, keepMessages: 3, idleMinutes: 10, now: later, focus: "keep decisions" });
  assert.equal(result.status, "compacted");
  // keep=3 starts mid-turn; the boundary moves forward to the next user message.
  assert.equal(result.boundary.boundaryEventIndex, 10);
  assert.equal(result.boundary.droppedMessages, 10);
  const reloaded = await loadSession({ id: session.id, penguinHome });
  const compacted = compactedMessages(messagesFromEvents, reloaded.events, 0);
  assert.deepEqual(compacted.messages.map((message) => message.content), ["idle question 5", "idle answer 5"]);
  assert.deepEqual(compacted.prior, { droppedMessages: 10, focus: "keep decisions" });
  // The transcript itself is unchanged.
  assert.equal(reloaded.messages.length, 12);
  assert.deepEqual(await compactThreadIdle(reloaded, { penguinHome, keepMessages: 3, now: later }), { status: "skipped", reason: "already-compacted" });
  const lease = await claimSessionRun(penguinHome, session.id, "busy-run");
  try {
    await assert.rejects(compactThreadIdle(reloaded, { penguinHome, keepMessages: 2, force: true }), /active run/);
  } finally { await lease.release(); }
});

test("delete requires explicit descendant semantics and refuses busy threads", async (t) => {
  const penguinHome = await home(t);
  const root = await chat(penguinHome, "root", 1);
  const child = await forkThread(root, { penguinHome, eventIndex: 1 });
  const grandchild = await forkThread(await loadSession({ id: child.id, penguinHome }), { penguinHome, eventIndex: 1 });
  const other = await chat(penguinHome, "other", 1);
  await assert.rejects(deleteThread({ id: root.id, descendants: "maybe", penguinHome }), /descendants/);
  const lease = await claimSessionRun(penguinHome, grandchild.id, "running");
  await assert.rejects(deleteThread({ id: root.id, descendants: "delete", penguinHome }), /active run/);
  await lease.release();
  assert.equal((await readThreadSummaries({ penguinHome })).length, 4);
  const detached = await deleteThread({ id: root.id, descendants: "detach", penguinHome });
  assert.deepEqual(detached, { deleted: [root.id], detached: [child.id] });
  const childSummary = (await readThreadSummaries({ penguinHome })).find((item) => item.id === child.id);
  assert.equal(childSummary.parentSessionDeleted, true);
  const cascade = await deleteThread({ id: child.id, descendants: "delete", penguinHome });
  assert.deepEqual(cascade.deleted, [child.id, grandchild.id]);
  assert.deepEqual((await readThreadSummaries({ penguinHome })).map((item) => item.id), [other.id]);
  const runs = await fs.readdir(path.join(penguinHome, "runs")).catch(() => []);
  assert.deepEqual(runs.filter((name) => name.includes(grandchild.id)), []);
  await assert.rejects(deleteThread({ id: root.id, descendants: "detach", penguinHome }), /not found/);
});

test("thread API query/parentSessionId aliases, conflicts and archived booleans", { timeout: 30_000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-threads-aliases-"));
  const penguinHome = path.join(root, "home");
  const workspace = path.join(root, "project");
  await fs.mkdir(penguinHome, { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = penguinHome;
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { origin, hash } = new URL(url);
  const get = async (pathname, expected = 200) => {
    const response = await fetch(origin + pathname, { headers: { "X-Penguin-Token": hash.slice(1) } });
    const body = await response.json();
    assert.equal(response.status, expected, `${pathname}: ${JSON.stringify(body)}`);
    return body;
  };

  const rootSession = await createSession({ workspace, model: "m", penguinHome, title: "needle root" });
  await appendSessionEvent(rootSession, { type: "user", role: "user", content: "needle question" });
  await appendSessionEvent(rootSession, { type: "assistant", role: "assistant", content: "needle answer" });
  const child = await forkThread(rootSession, { penguinHome, eventIndex: 1, title: "needle branch" });
  const archived = await chat(penguinHome, "archived other", 1);
  await archiveThread({ id: archived.id, archived: true, penguinHome });

  const expected = [rootSession.id, child.id].sort();
  assert.deepEqual((await get("/api/threads?query=needle")).items.map((item) => item.id).sort(), expected);
  assert.deepEqual((await get("/api/threads?q=needle")).items.map((item) => item.id).sort(), expected);
  assert.deepEqual((await get(`/api/threads?parentSessionId=${rootSession.id}`)).items.map((item) => item.id), [child.id]);
  assert.deepEqual((await get(`/api/threads?parent=${rootSession.id}`)).items.map((item) => item.id), [child.id]);
  assert.deepEqual((await get(`/api/threads?q=needle&query=needle&parent=${rootSession.id}&parentSessionId=${rootSession.id}`)).items.map((item) => item.id), [child.id]);

  const queryConflict = await get("/api/threads?q=needle&query=other", 400);
  assert.equal(queryConflict.code, "invalid_parameter");
  assert.deepEqual(queryConflict.details, { parameter: "query" });
  const parentConflict = await get(`/api/threads?parent=${rootSession.id}&parentSessionId=${child.id}`, 400);
  assert.equal(parentConflict.code, "invalid_parameter");
  assert.deepEqual(parentConflict.details, { parameter: "parentSessionId" });
  const badArchived = await get("/api/threads?archived=maybe", 400);
  assert.equal(badArchived.code, "invalid_parameter");
  assert.deepEqual(badArchived.details, { parameter: "archived" });

  assert.deepEqual((await get("/api/threads")).items.map((item) => item.id).sort(), expected);
  assert.deepEqual((await get("/api/threads?archived=false")).items.map((item) => item.id).sort(), expected);
  assert.deepEqual((await get("/api/threads?archived=true")).items.map((item) => item.id), [archived.id]);
  assert.equal((await get("/api/threads?archived=true")).items[0].archived, true);
});

test("thread search ranks a title with the whole phrase above scattered or longer words", async (t) => {
  const penguinHome = await home(t);
  const titles = ["Review PR 5 again", "Notes: PR 5", "Fix PR 50", "PR 51", "PR notes 5", "PR\u00a05x and 5 more", "PR 5"];
  for (const title of titles) {
    const session = await createSession({ workspace: "/tmp/alpha", model: "m", penguinHome, title, projectId: "alpha" });
    await appendSessionEvent(session, { type: "user", role: "user", content: "go" });
    // The newest and pinned chats must not win over the phrase.
    if (title === "PR 51" || title === "PR notes 5") await updateThreadMetadata(session, { pinned: true });
  }
  const search = async (query) => (await searchThreads({ penguinHome, projectId: "alpha", query, limit: 10 })).hits
    .filter((hit) => hit.field === "title")
    .map((hit) => hit.summary.title);
  const ranked = await search("pr  5");
  assert.equal(ranked[0], "PR 5");
  assert.deepEqual(ranked.slice(1, 3).sort(), ["Notes: PR 5", "Review PR 5 again"]);
  assert.deepEqual(ranked.slice(3, 6).sort(), ["Fix PR 50", "PR 51", "PR\u00a05x and 5 more"]);
  assert.equal(ranked[6], "PR notes 5");
  // One word: the whole word before the beginning of a longer one.
  assert.deepEqual((await search("50")), ["Fix PR 50"]);
  assert.ok((await search("5")).indexOf("Review PR 5 again") < (await search("5")).indexOf("PR 51"));
});

test("ranked thread search uses header fields, favors pinned and recent threads and redacts snippets", async (t) => {
  const penguinHome = await home(t);
  const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
  const titleHit = await createSession({ workspace: "/tmp/alpha", model: "m", penguinHome, title: "Penguin release", projectId: "alpha" });
  await appendSessionEvent(titleHit, { type: "user", role: "user", content: "ship it" });
  const pinned = await createSession({ workspace: "/tmp/alpha", model: "m", penguinHome, title: "Penguin pinned", projectId: "alpha" });
  await appendSessionEvent(pinned, { type: "user", role: "user", content: "pinned" });
  await updateThreadMetadata(pinned, { pinned: true });
  const archived = await createSession({ workspace: "/tmp/alpha", model: "m", penguinHome, title: "Penguin archived", projectId: "alpha" });
  await appendSessionEvent(archived, { type: "user", role: "user", content: "old" });
  await archiveThread({ id: archived.id, archived: true, penguinHome });
  const previewHit = await createSession({ workspace: "/tmp/alpha", model: "m", penguinHome, title: "Deploy notes", projectId: "alpha" });
  await appendSessionEvent(previewHit, { type: "user", role: "user", content: "placeholder" });
  await appendSessionEvent(previewHit, { type: "assistant", role: "assistant", content: "done" });
  // A stored header preview can be stale or unredacted; the search excerpt must still redact it.
  const lines = (await fs.readFile(previewHit.filePath, "utf8")).split("\n");
  const header = JSON.parse(lines[0]);
  header.preview = { firstPrompt: `Use token ${secret} during needle rollout`, lastMessage: "done" };
  lines[0] = JSON.stringify(header);
  await fs.writeFile(previewHit.filePath, lines.join("\n"));
  const beta = await createSession({ workspace: "/tmp/beta", model: "m", penguinHome, title: "Penguin beta", projectId: "beta" });
  await appendSessionEvent(beta, { type: "user", role: "user", content: "beta" });

  const result = await searchThreads({ penguinHome, projectId: "alpha", query: "penguin", limit: 10 });
  assert.equal(result.total, 3);
  assert.ok(result.hits.every((hit) => hit.summary.projectId === "alpha"));
  assert.deepEqual(result.hits.map((hit) => hit.summary.id), [pinned.id, titleHit.id, archived.id]);
  assert.ok(result.hits.find((hit) => hit.summary.id === titleHit.id).score >
    result.hits.find((hit) => hit.summary.id === archived.id).score);
  const titleEntry = result.hits.find((hit) => hit.summary.id === titleHit.id);
  assert.equal(titleEntry.field, "title");
  assert.equal(titleEntry.snippet, undefined);
  assert.equal(result.hits.find((hit) => hit.summary.id === pinned.id).summary.pinned, true);
  assert.equal(result.hits.find((hit) => hit.summary.id === archived.id).summary.archived, true);

  const needle = await searchThreads({ penguinHome, projectId: "alpha", query: "needle", limit: 5 });
  assert.equal(needle.total, 1);
  const previewResult = needle.hits[0];
  assert.equal(previewResult.summary.id, previewHit.id);
  assert.equal(previewResult.field, "firstPrompt");
  assert.match(previewResult.snippet, /needle/);
  assert.match(previewResult.snippet, /\[redacted\]/);
  assert.ok(!previewResult.snippet.includes(secret));
  assert.equal((await searchThreads({ penguinHome, projectId: "alpha", query: "penguin zzz" })).total, 0);

  // An empty query lists recent non-archived threads with pinned ones first.
  const recent = await searchThreads({ penguinHome, projectId: "alpha", query: "", limit: 10 });
  assert.equal(recent.hits[0].summary.id, pinned.id);
  assert.ok(recent.hits.every((hit) => !hit.summary.archived));
  assert.ok(!recent.hits.some((hit) => hit.summary.id === archived.id));

  // Limits are clamped and total still counts every match.
  assert.equal((await searchThreads({ penguinHome, projectId: "alpha", query: "penguin", limit: 1 })).hits.length, 1);
  assert.equal((await searchThreads({ penguinHome, projectId: "alpha", query: "penguin", limit: 0 })).hits.length, 1);
  const scoped = await searchThreads({ penguinHome, projectId: "beta", query: "penguin" });
  assert.deepEqual(scoped.hits.map((hit) => hit.summary.id), [beta.id]);
});

test("usage breakdown keeps reported, estimated, cache, cost and attribution separate", () => {
  const events = [
    { type: "user", role: "user", content: "q", timestamp: "t0" },
    { type: "meta", timestamp: "t1", provider: "anthropic", model: "m1", runtime: "penguin",
      runUsageDetails: { reported: { promptTokens: 100, completionTokens: 10, cachedInputTokens: 80 }, estimated: {} },
      runCache: { readTokens: 80, writeTokens: 0, reportedResponses: 1, unreportedResponses: 0, hitRate: 0.44 },
      runCost: { status: "priced", currency: "USD", amount: 0.5, pricedResponses: 1, unpricedResponses: 0, reasons: [], priceSource: "user-config" },
      runAttribution: { version: 1, basis: "estimated-context", runtime: "penguin", requests: 1,
        entries: [{ key: "mcp:github", kind: "mcp", id: "github", calls: 2, errors: 0, durationMs: 5, schemaTokens: 10, instructionTokens: 0, resultTokens: 50 }] } },
    { type: "meta", timestamp: "t2", provider: "codex", runtime: "codex", runUsageDetails: { reported: {}, estimated: { promptTokens: 40 } } },
    { type: "meta", timestamp: "t3", runUsage: { promptTokens: 7 } },
  ];
  const breakdown = threadUsageBreakdown(events);
  assert.equal(breakdown.runs.length, 3);
  assert.deepEqual(breakdown.runs.map((run) => run.runtime), ["penguin", "codex", "penguin"]);
  assert.deepEqual(breakdown.cache, { readTokens: 80, writeTokens: 0, reportedRuns: 1, unreportedRuns: 2 });
  assert.deepEqual(breakdown.cost, { status: "partial", currency: "USD", amount: 0.5, pricedRuns: 1, unpricedRuns: 2 });
  assert.equal(breakdown.attribution[0].resultTokens, 50);
  assert.equal(breakdown.totals.reported.promptTokens, 100);
  assert.equal(breakdown.totals.legacy.promptTokens, 7);
});
