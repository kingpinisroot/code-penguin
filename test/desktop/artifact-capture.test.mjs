import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ARTIFACT_LIMITS, ArtifactStore } from "../../src/desktop/artifacts.ts";
import { ArtifactCapture, CAPTURE_LIMITS, documentsInAnswer } from "../../src/desktop/artifact-capture.ts";

const lines = (count, prefix = "const line") => Array.from({ length: count }, (_, index) => `${prefix}${index + 1} = ${index + 1};`).join("\n");

test("documentsInAnswer keeps only substantial closed code and Markdown blocks", () => {
  const named = ["# Deploy", "", "```typescript:src/deploy.ts", lines(8), "```"].join("\n");
  const namedDocs = documentsInAnswer(named);
  assert.equal(namedDocs.length, 1);
  assert.deepEqual([namedDocs[0].key, namedDocs[0].title, namedDocs[0].format, namedDocs[0].language, namedDocs[0].source],
    ["name:src/deploy.ts", "src/deploy.ts", "code", "typescript", "response"]);

  // 20 non-empty code lines are needed without a file name; 19 are not enough.
  const unnamed = `## Helper\n\n\`\`\`js\n${lines(20)}\n\`\`\``;
  const [code] = documentsInAnswer(unnamed);
  assert.deepEqual([code.title, code.format, code.language, code.key.startsWith("content:")], ["Helper", "code", "js", true]);
  assert.deepEqual(documentsInAnswer(`\`\`\`js\n${lines(19)}\n\`\`\``), []);

  // Diffs, logs, console output and plain text are not documents.
  for (const fence of ["diff", "patch", "log", "console", "shell-session", "output", "text", "plaintext", ""]) {
    assert.deepEqual(documentsInAnswer(`\`\`\`${fence}\n${lines(30)}\n\`\`\``), [], fence);
  }
  // Named diff blocks are still skipped.
  assert.deepEqual(documentsInAnswer(`\`\`\`diff:changes.patch\n${lines(30)}\n\`\`\``), []);

  // Markdown fences need 8 non-empty lines or 400 characters.
  const markdown = `# Guide\n\n\`\`\`markdown\n${lines(7)}\n\`\`\``;
  assert.deepEqual(documentsInAnswer(markdown), [], "7 non-empty lines and under 400 chars is too small");
  const longMarkdown = `\`\`\`md\n${"long paragraph ".repeat(30)}\n\`\`\``;
  const [longDoc] = documentsInAnswer(longMarkdown);
  assert.equal(longDoc.format, "markdown");
  assert.ok(longDoc.content.length >= CAPTURE_LIMITS.documentChars);

  // A whole substantial answer starting with a level-1 heading is one Markdown document.
  const whole = `# Architecture\n\n${"A durable explanation of the design. ".repeat(60)}`;
  assert.ok(whole.length >= CAPTURE_LIMITS.wholeAnswerChars);
  const wholeDocs = documentsInAnswer(whole);
  assert.equal(wholeDocs.length, 1);
  assert.deepEqual([wholeDocs[0].format, wholeDocs[0].title, wholeDocs[0].content], ["markdown", "Architecture", whole.trim()]);
  assert.deepEqual(documentsInAnswer(`## Architecture\n\n${"Text. ".repeat(300)}`), [], "must open with a level-1 heading");

  // An interrupted fence is never captured.
  assert.deepEqual(documentsInAnswer(`\`\`\`ts\n${lines(30)}`), []);
});

test("ArtifactStore.capture keeps stable ids, updates revisions, skips duplicates and respects the user", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "penguin-capture-store-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ArtifactStore(home);
  const session = "capture-session";
  const origin = { kind: "auto", runId: "run-1", source: "response" };
  const input = { title: "Script", format: "code", language: "TS", content: "first version\n" };

  const first = await store.capture(session, "content:script", input, origin);
  assert.equal(first.action, "created");
  assert.match(first.artifact.id, /^art_[a-f0-9]{24}$/);
  assert.deepEqual([first.artifact.revision, first.artifact.origin, first.artifact.updatedBy, first.artifact.language],
    [1, origin, "agent", "ts"]);

  const updated = await store.capture(session, "content:script", { ...input, content: "second version\n" },
    { kind: "auto", runId: "run-2", source: "response" });
  assert.equal(updated.action, "updated");
  assert.equal(updated.artifact.id, first.artifact.id, "the id is derived from the conversation and key");
  assert.deepEqual([updated.artifact.revision, updated.artifact.content, updated.artifact.origin.runId],
    [2, "second version\n", "run-2"]);

  // Content already stored by another path is not stored again.
  const same = await store.create(session, { title: "Copied", format: "markdown", content: "stored elsewhere\n" }, { kind: "user" });
  assert.equal(await store.capture(session, "content:copied", { title: "Copied again", format: "markdown", content: "stored elsewhere\n\n" }, origin), undefined);
  assert.equal((await store.list(session)).filter(({ content: _c, ...meta }) => meta.id === same.id).length, 1);

  // User edits are never overwritten by an automatic update.
  const edited = await store.update(session, first.artifact.id, { content: "user edited\n" }, "user");
  assert.equal(edited.revision, 3);
  assert.equal(await store.capture(session, "content:script", { ...input, content: "agent overwrite\n" }, origin), undefined);
  assert.deepEqual([(await store.read(session, first.artifact.id)).content, (await store.read(session, first.artifact.id)).revision],
    ["user edited\n", 3]);

  // A removed automatic artifact never returns.
  const fresh = await store.capture(session, "content:removable", { title: "Removable", content: "keep me once\n" }, origin);
  await store.remove(session, fresh.artifact.id);
  assert.equal(await store.capture(session, "content:removable", { title: "Removable", content: "keep me once\n" }, origin), undefined);
  assert.equal(await store.capture(session, "content:removable", { title: "Removable", content: "new body\n" }, origin), undefined);
  assert.equal((await store.list(session)).some(({ id }) => id === fresh.artifact.id), false);

  // createNew=false only refreshes an artifact an earlier run already made for this key.
  assert.equal(await store.capture(session, "file:docs/old.md", { title: "docs/old.md", content: "old\n" },
    { kind: "auto", runId: "run-1", source: "file", path: "docs/old.md" }, false), undefined);
  const fileOrigin = { kind: "auto", runId: "run-1", source: "file", path: "docs/old.md" };
  const file = await store.capture(session, "file:docs/old.md", { title: "docs/old.md", content: "old\n" }, fileOrigin, true);
  const refreshed = await store.capture(session, "file:docs/old.md", { title: "docs/old.md", content: "refreshed\n" },
    { ...fileOrigin, runId: "run-2" }, false);
  assert.deepEqual([refreshed.action, refreshed.artifact.id, refreshed.artifact.revision, refreshed.artifact.origin.path],
    ["updated", file.artifact.id, 2, "docs/old.md"]);

  // Recognizable secrets are redacted on capture.
  const secret = await store.capture(session, "content:secret", { title: "Secret", format: "markdown",
    content: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789\n" }, origin);
  assert.doesNotMatch(secret.artifact.content, /abcdefghijklmnopqrstuvwxyz0123456789/);
});

test("automatic capture stops at 30 saved artifacts so explicit ones still fit", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "penguin-capture-limit-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ArtifactStore(home);
  const session = "limit-session";
  for (let index = 0; index < ARTIFACT_LIMITS.automaticPerConversation; index++) {
    await store.create(session, { title: `Existing ${index}`, content: `unique explicit ${index}` }, { kind: "user" });
  }
  const origin = { kind: "auto", runId: "run-1", source: "response" };
  assert.equal(await store.capture(session, "content:new", { title: "New", content: "new automatic content" }, origin), undefined);
  const explicit = await store.create(session, { title: "Explicit", content: "explicit after the automatic cap" }, { kind: "user" });
  assert.equal(explicit.revision, 1);
  assert.equal((await store.list(session)).length, ARTIFACT_LIMITS.automaticPerConversation + 1);
});

async function captureFixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "penguin-capture-run-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const home = join(workspace, "home");
  await mkdir(home);
  const store = new ArtifactStore(home);
  const events = [];
  const options = (runId = "run-1") => ({
    runId, store, workspace, isDenied: () => false, sessionId: () => "session-1",
    scrub: (text) => text.replaceAll("RUNSECRET", "[run-secret]"),
    onArtifact: (action, artifact) => events.push({ action, artifact }),
  });
  return { workspace, store, events, options };
}

test("ArtifactCapture saves native answers and created document files when the runtime returns", async (t) => {
  const { workspace, store, events, options } = await captureFixture(t);
  await mkdir(join(workspace, "docs"), { recursive: true });
  const changes = { version: 1, tool: "writeFile", toolCallId: "call-1", omittedFiles: 0, files: [
    { path: "docs/guide.md", previousPath: null, status: "added", additions: 2, deletions: 0, binary: false, patch: null, omitted: null, truncated: false, redacted: false },
    { path: "docs/modified.md", previousPath: null, status: "modified", additions: 1, deletions: 0, binary: false, patch: null, omitted: null, truncated: false, redacted: false },
    { path: "src/code.ts", previousPath: null, status: "added", additions: 1, deletions: 0, binary: false, patch: null, omitted: null, truncated: false, redacted: false },
  ] };
  const answer = `## Deploy\n\n\`\`\`ts:src/deploy.ts\n${lines(8, "export const value")}\n\`\`\``;
  const runtime = {
    id: "penguin", session: "local",
    async run(turn) {
      await mkdir(join(workspace, "docs"), { recursive: true });
      await mkdir(join(workspace, "src"), { recursive: true });
      await writeFile(join(workspace, "docs", "guide.md"), "# Guide\n\nRUNSECRET text\n");
      await writeFile(join(workspace, "docs", "modified.md"), "# Modified\n\npre-existing file changed\n");
      await writeFile(join(workspace, "src", "code.ts"), "export {};\n");
      turn.onEvent({ type: "message", eventIndex: 1, hasPreviousUser: false, event: { type: "assistant", content: answer } });
      turn.onEvent({ type: "message", eventIndex: 2, hasPreviousUser: true, event: { type: "tool", changes } });
      return { state: "completed", code: 0 };
    },
  };
  const observed = new ArtifactCapture(options()).observe(runtime);
  assert.deepEqual(await observed.run({ onEvent() {} }), { state: "completed", code: 0 });
  assert.ok(events.every(({ action }) => action === "created"));
  const stored = await store.list("session-1");
  assert.deepEqual(stored.map(({ origin, title }) => [origin.kind, origin.source, origin.path ?? null, title]), [
    ["auto", "file", "docs/guide.md", "docs/guide.md"],
    ["auto", "response", null, "src/deploy.ts"],
  ]);
  const file = await store.read("session-1", stored[0].id);
  assert.doesNotMatch(file.content, /RUNSECRET/);
  assert.match(file.content, /\[run-secret\]/);
  const code = await store.read("session-1", stored[1].id);
  assert.deepEqual([code.format, code.language], ["code", "ts"]);
  const again = new ArtifactCapture(options("run-2")).observe(runtime);
  await again.run({ onEvent() {} });
  assert.equal((await store.list("session-1")).length, 2, "repeating the same output does not add copies");
});

test("ArtifactCapture streams vendor answers and file changes through the activity stream", async (t) => {
  const { workspace, store, events, options } = await captureFixture(t);
  await mkdir(join(workspace, "notes"), { recursive: true });
  const answer = `\`\`\`markdown\n${"A durable note. ".repeat(40)}\n\`\`\``;
  const runtime = {
    id: "codex", session: "vendor",
    async run(turn) {
      turn.onEvent({ type: "text", delta: answer });
      // Reported before it exists: the run created it, so it is kept even if the filesystem has no birth time.
      turn.onEvent({ type: "activity", id: "w1", name: "write", status: "completed", details: { kind: "fileChange", paths: ["notes/new.md"] } });
      await writeFile(join(workspace, "notes", "new.md"), "Brand new notes.\n");
      return { state: "completed", code: 0 };
    },
  };
  await new ArtifactCapture(options("run-vendor")).observe(runtime).run({ onEvent() {} });
  const stored = await store.list("session-1");
  assert.deepEqual(stored.map(({ origin, format }) => [origin.kind, origin.source, format]),
    [["auto", "file", "markdown"], ["auto", "response", "markdown"]]);
  assert.equal(events.length, 2);
  assert.equal((await store.read("session-1", stored[0].id)).content, "Brand new notes.\n");
});

test("ArtifactCapture keeps at most five answer blocks and ten files per run", async (t) => {
  const { workspace, store, options } = await captureFixture(t);
  await mkdir(join(workspace, "many"), { recursive: true });
  const files = [];
  for (let index = 0; index < CAPTURE_LIMITS.filesPerRun + 1; index++) {
    const path = `many/file-${index}.md`;
    await writeFile(join(workspace, path), `file ${index}\n`);
    files.push({ path, previousPath: null, status: "added", additions: 1, deletions: 0, binary: false, patch: null, omitted: null, truncated: false, redacted: false });
  }
  const answer = Array.from({ length: CAPTURE_LIMITS.blocksPerRun + 1 }, (_, index) =>
    `\`\`\`ts\n${lines(20, `const block${index}_line`)}\n\`\`\``).join("\n\n");
  const runtime = {
    id: "penguin", session: "local",
    async run(turn) {
      turn.onEvent({ type: "message", eventIndex: 1, hasPreviousUser: false, event: { type: "assistant", content: answer } });
      turn.onEvent({ type: "message", eventIndex: 2, hasPreviousUser: true,
        event: { type: "tool", changes: { version: 1, tool: "writeFile", toolCallId: "c1", omittedFiles: 0, files } } });
      return { state: "completed", code: 0 };
    },
  };
  await new ArtifactCapture(options("run-limits")).observe(runtime).run({ onEvent() {} });
  const stored = await store.list("session-1");
  assert.equal(stored.filter(({ origin }) => origin.source === "file").length, CAPTURE_LIMITS.filesPerRun);
  assert.equal(stored.filter(({ origin }) => origin.source === "response").length, CAPTURE_LIMITS.blocksPerRun);
  assert.equal(stored.length, CAPTURE_LIMITS.filesPerRun + CAPTURE_LIMITS.blocksPerRun);
});

test("ArtifactCapture failures never fail the run", async (t) => {
  const { workspace, options } = await captureFixture(t);
  const broken = { ...options(), store: { async capture() { throw new Error("disk full"); } } };
  const runtime = {
    id: "penguin", session: "local",
    async run(turn) {
      turn.onEvent({ type: "message", eventIndex: 1, hasPreviousUser: false,
        event: { type: "assistant", content: `\`\`\`js\n${lines(25)}\n\`\`\`` } });
      return { state: "completed", code: 0 };
    },
  };
  assert.deepEqual(await new ArtifactCapture(broken).observe(runtime).run({ onEvent() {} }), { state: "completed", code: 0 });
  assert.equal(await stat(join(workspace, "home")).then((info) => info.isDirectory()), true);
});
