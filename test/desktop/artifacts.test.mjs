import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ARTIFACT_LIMITS, ArtifactStore, startDesktop } from "../../dist/desktop/server.mjs";
import { appendSessionEvent, loadSession } from "../../src/sessions/index.ts";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-artifacts-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  await Promise.all([mkdir(home), mkdir(project)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const { url, server } = await startDesktop({ cwd: project });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = async (path, method = "GET", body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, type: response.headers.get("content-type"), body: await response.json() };
  };
  const session = async (title) => (await call("/api/sessions", "POST", { title })).body.id;
  return { home, call, session };
}

test("artifacts persist beside the transcript with validated titles, formats and revisions", { timeout: 30_000 }, async (t) => {
  const { home, call, session } = await fixture(t);
  const id = await session("Docs");
  const transcriptFile = join(home, "sessions", `${id}.jsonl`);
  const before = await readFile(transcriptFile, "utf8");

  const empty = await call(`/api/sessions/${id}/artifacts`);
  assert.deepEqual([empty.body.version, empty.body.artifacts, empty.body.formats, empty.body.reservedFormats],
    [1, [], ["markdown", "code"], ["html", "svg", "image"]]);
  assert.equal(empty.body.limits.contentBytes, ARTIFACT_LIMITS.contentBytes);

  const created = await call(`/api/sessions/${id}/artifacts`, "POST", { title: "  Design\nnotes ", content: "# Design\n\n<script>alert(1)</script>" });
  assert.equal(created.status, 201);
  const artifact = created.body.artifact;
  assert.match(artifact.id, /^art_[a-f0-9]{24}$/);
  assert.deepEqual([artifact.title, artifact.format, artifact.revision, artifact.origin.kind, artifact.updatedBy], ["Design notes", "markdown", 1, "user", "user"]);
  // Stored as text and returned as JSON only: nothing is ever served as a page.
  assert.match(created.type, /application\/json/);
  assert.equal(artifact.content, "# Design\n\n<script>alert(1)</script>");

  const code = await call(`/api/sessions/${id}/artifacts`, "POST", { title: "Script", format: "code", language: "TypeScript", content: "export {};\n" });
  assert.deepEqual([code.body.artifact.format, code.body.artifact.language], ["code", "typescript"]);

  // Formats, titles, content and unknown fields are validated with stable codes.
  const rejected = async (body, status, codeName) => {
    const result = await call(`/api/sessions/${id}/artifacts`, "POST", body);
    assert.deepEqual([result.status, result.body.code], [status, codeName], JSON.stringify(body).slice(0, 80));
  };
  await rejected({ title: "x", format: "html", content: "<p>" }, 400, "format_unavailable");
  await rejected({ title: "x", format: "exe", content: "x" }, 400, "invalid_format");
  await rejected({ title: "x".repeat(121), content: "x" }, 400, "title_too_long");
  await rejected({ title: " ", content: "x" }, 400, "invalid_title");
  await rejected({ title: "x", content: 42 }, 400, "invalid_content");
  await rejected({ title: "x", content: "a\u0000b" }, 400, "invalid_content");
  await rejected({ title: "x", content: "x".repeat(ARTIFACT_LIMITS.contentBytes + 1) }, 413, "content_too_large");
  await rejected({ title: "x", format: "markdown", language: "js", content: "x" }, 400, "invalid_language");
  await rejected({ title: "x", content: "x", path: "/etc/passwd" }, 400, "invalid_parameter");

  // Recognizable secrets are redacted, as in transcripts.
  const secret = await call(`/api/sessions/${id}/artifacts`, "POST", { title: "Env", content: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789" });
  assert.doesNotMatch(secret.body.artifact.content, /abcdefghijklmnopqrstuvwxyz0123456789/);

  // Edits carry the revision they started from.
  const path = `/api/sessions/${id}/artifacts/${artifact.id}`;
  const edited = await call(path, "PATCH", { content: "# Design v2", baseRevision: 1 });
  assert.deepEqual([edited.status, edited.body.artifact.revision, edited.body.artifact.title], [200, 2, "Design notes"]);
  const stale = await call(path, "PATCH", { title: "Old tab", baseRevision: 1 });
  assert.deepEqual([stale.status, stale.body.code, stale.body.details?.revision ?? stale.body.revision], [409, "revision_conflict", 2]);
  assert.equal((await call(path, "PATCH", { format: "code" })).body.code, "invalid_parameter");

  // Persistence: a new store over the same folder reads the same records.
  const reread = await new ArtifactStore(home).read(id, artifact.id);
  assert.deepEqual([reread.content, reread.revision], ["# Design v2", 2]);
  const files = await readdir(join(home, "artifacts", id));
  assert.ok(files.includes("index.json") && files.includes(`${artifact.id}.txt`));
  assert.equal((await stat(join(home, "artifacts", id, `${artifact.id}.txt`))).mode & 0o777, 0o600);

  // Transcript separation: no artifact operation touched the conversation.
  assert.equal(await readFile(transcriptFile, "utf8"), before);
  assert.equal((await call(`/api/sessions/${id}`)).body.artifacts, undefined);

  const removed = await call(path, "DELETE");
  assert.deepEqual([removed.status, removed.body.removed], [200, true]);
  assert.equal((await call(path)).body.code, "artifact_not_found");
  assert.equal((await call(path, "DELETE")).body.code, "artifact_not_found");
});

test("artifacts are isolated per conversation, bounded in number and size, and deleted with their conversation", { timeout: 30_000 }, async (t) => {
  const { home, call, session } = await fixture(t);
  const one = await session("One");
  const two = await session("Two");
  const mine = (await call(`/api/sessions/${one}/artifacts`, "POST", { title: "Private", content: "only one" })).body.artifact;
  // Another conversation cannot list, read, change or remove it.
  assert.deepEqual((await call(`/api/sessions/${two}/artifacts`)).body.artifacts, []);
  for (const method of ["GET", "PATCH", "DELETE"]) {
    const result = await call(`/api/sessions/${two}/artifacts/${mine.id}`, method, method === "PATCH" ? { title: "Taken" } : undefined);
    assert.deepEqual([result.status, result.body.code], [404, "artifact_not_found"], method);
  }
  assert.equal((await call(`/api/sessions/missing-session/artifacts`)).body.code, "session_not_found");
  assert.equal((await call(`/api/sessions/${one}/artifacts/..%2F..%2Fsessions`)).body.code, "artifact_not_found");

  // Count limit.
  const store = new ArtifactStore(home);
  for (let index = 1; index < ARTIFACT_LIMITS.perConversation; index++) {
    await store.create(two, { title: `A${index}`, content: "x" }, { kind: "user" });
  }
  await store.create(two, { title: "last", content: "x" }, { kind: "user" });
  const over = await call(`/api/sessions/${two}/artifacts`, "POST", { title: "Too many", content: "x" });
  assert.deepEqual([over.status, over.body.code, over.body.details?.limit ?? over.body.limit], [409, "artifact_limit", ARTIFACT_LIMITS.perConversation]);

  // Total size limit per conversation.
  const big = "x".repeat(ARTIFACT_LIMITS.contentBytes);
  const three = await session("Three");
  let failure;
  for (let index = 0; index < 20 && !failure; index++) {
    const result = await call(`/api/sessions/${three}/artifacts`, "POST", { title: `Big ${index}`, content: big });
    if (result.status !== 201) failure = result;
  }
  assert.deepEqual([failure.status, failure.body.code], [413, "storage_limit"]);
  assert.equal((await call(`/api/sessions/${three}/artifacts`)).body.artifacts.length, ARTIFACT_LIMITS.conversationBytes / ARTIFACT_LIMITS.contentBytes);

  // Deleting the conversation removes its artifacts and nothing else.
  const deleted = await call(`/api/threads/${one}?descendants=detach`, "DELETE");
  assert.equal(deleted.status, 200);
  assert.equal(await stat(join(home, "artifacts", one)).catch(() => null), null);
  assert.equal((await call(`/api/sessions/${two}/artifacts`)).body.artifacts.length, ARTIFACT_LIMITS.perConversation);
});

test("an assistant message can be saved as a Markdown artifact on request", { timeout: 30_000 }, async (t) => {
  const { home, call, session } = await fixture(t);
  const id = await session("Answers");
  const chat = await loadSession({ id, penguinHome: home });
  await appendSessionEvent(chat, { type: "user", role: "user", content: "Explain the cache." });
  await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "## Cache design\n\nEntries expire after an hour." });
  const loaded = await loadSession({ id, penguinHome: home });
  const assistantIndex = loaded.events.findIndex(({ type }) => type === "assistant");
  const userIndex = loaded.events.findIndex(({ type }) => type === "user");
  const before = await readFile(join(home, "sessions", `${id}.jsonl`), "utf8");

  const saved = await call(`/api/sessions/${id}/artifacts`, "POST", { messageId: `${id}:${assistantIndex}` });
  assert.equal(saved.status, 201);
  assert.deepEqual([saved.body.artifact.title, saved.body.artifact.format, saved.body.artifact.origin],
    ["Cache design", "markdown", { kind: "message", messageId: `${id}:${assistantIndex}` }]);
  assert.equal(saved.body.artifact.content, "## Cache design\n\nEntries expire after an hour.");
  const titled = await call(`/api/sessions/${id}/artifacts`, "POST", { messageId: `${id}:${assistantIndex}`, title: "Cache" });
  assert.equal(titled.body.artifact.title, "Cache");

  for (const messageId of [`${id}:${userIndex}`, `${id}:999`, `other:${assistantIndex}`, 7]) {
    const result = await call(`/api/sessions/${id}/artifacts`, "POST", { messageId });
    assert.deepEqual([result.status, result.body.code], [400, "invalid_message"], String(messageId));
  }
  assert.equal((await call(`/api/sessions/${id}/artifacts`, "POST", { messageId: `${id}:${assistantIndex}`, content: "x" })).body.code, "invalid_parameter");
  assert.equal(await readFile(join(home, "sessions", `${id}.jsonl`), "utf8"), before, "the transcript is unchanged");
});
