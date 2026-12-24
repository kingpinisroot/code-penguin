import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { attachmentProblem, copyOutsideAttachments, removeAttachmentCopies } from "../../src/sessions/attachment-copies.ts";
import { createSession, deleteSession, setSessionWorktree } from "../../src/sessions/index.ts";
import { createRuntimeSandbox } from "../../src/sandbox/manager.ts";

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-copies-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  const source = (name, kind = "file") => ({ id: name.replace(/\W/g, "-"), name, path: join(outside, name), kind });
  return { root, workspace, outside, source };
}

test("copies keep the name and content, also of empty files, and stay apart per chat", async (t) => {
  const { workspace, outside, source } = await setup(t);
  await writeFile(join(outside, "clip.mp4"), Buffer.alloc(300_000, 7));
  await writeFile(join(outside, "empty.txt"), "");
  const attachments = [source("clip.mp4"), source("empty.txt"), source("gone.txt")];
  const first = await copyOutsideAttachments({ workspace, sessionId: "chat-1", attachments });
  assert.deepEqual(first.map(({ name }) => name), ["clip.mp4", "empty.txt"]);
  assert.deepEqual(await readFile(first[0].path), Buffer.alloc(300_000, 7));
  assert.equal(await readFile(first[1].path, "utf8"), "");
  const second = await copyOutsideAttachments({ workspace, sessionId: "chat-2", attachments });
  assert.notEqual(second[0].path, first[0].path);

  await removeAttachmentCopies(workspace, "chat-1");
  assert.deepEqual((await readdir(join(workspace, ".penguin/attachments"))).sort(), [".gitignore", "chat-2"]);
  await removeAttachmentCopies(workspace, "chat-1");
  await removeAttachmentCopies(outside, "chat-1");
  await assert.rejects(removeAttachmentCopies(workspace, ".."), /Invalid session id/);
  assert.equal((await readFile(second[0].path)).length, 300_000);

  // Two files with the same name from different folders.
  await mkdir(join(outside, "b"));
  await writeFile(join(outside, "b", "empty.txt"), "b");
  const same = await copyOutsideAttachments({ workspace, sessionId: "chat-2",
    attachments: [source("empty.txt"), { ...source("empty.txt"), id: "b", path: join(outside, "b", "empty.txt") }] });
  assert.deepEqual(await Promise.all(same.map(({ path }) => readFile(path, "utf8"))), ["", "b"]);
});

test("a stopped copy leaves no partial file and the next one starts over", async (t) => {
  const { workspace, outside, source } = await setup(t);
  await writeFile(join(outside, "movie.mp4"), "");
  await truncate(join(outside, "movie.mp4"), 600 * 1024 * 1024);
  const abort = new AbortController();
  const attachments = [source("movie.mp4")];
  setTimeout(() => abort.abort(), 30);
  await assert.rejects(copyOutsideAttachments({ workspace, sessionId: "chat", attachments, signal: abort.signal }), { name: "AbortError" });
  const files = await readdir(join(workspace, ".penguin/attachments"), { recursive: true, withFileTypes: true });
  assert.deepEqual(files.filter((entry) => entry.isFile()).map(({ name }) => name), [".gitignore"]);

  await truncate(join(outside, "movie.mp4"), 5);
  const [copy] = await copyOutsideAttachments({ workspace, sessionId: "chat", attachments });
  assert.equal((await readFile(copy.path)).length, 5);
});

test("a file that became a link after its check is not copied", async (t) => {
  const { root, workspace, outside, source } = await setup(t);
  await writeFile(join(root, "secret"), "secret");
  await symlink(join(root, "secret"), join(outside, "notes.txt"));
  await assert.rejects(copyOutsideAttachments({ workspace, sessionId: "chat", attachments: [source("notes.txt")] }), /Could not copy “notes\.txt”/);
  await rm(join(outside, "notes.txt"));
  await link(join(root, "secret"), join(outside, "notes.txt"));
  await assert.rejects(copyOutsideAttachments({ workspace, sessionId: "chat", attachments: [source("notes.txt")] }), /The file is a link/);
  await rm(outside, { recursive: true });
  await mkdir(join(root, "other"));
  await writeFile(join(root, "other", "notes.txt"), "secret");
  await symlink(join(root, "other"), outside);
  await assert.rejects(copyOutsideAttachments({ workspace, sessionId: "chat", attachments: [source("notes.txt")] }), /The file moved/);
});

test("a project whose .penguin folder is Code Penguin's own gets no copies", async (t) => {
  const { root, workspace, outside, source } = await setup(t);
  await writeFile(join(outside, "notes.txt"), "notes");
  const problem = (home) => {
    const sandbox = createRuntimeSandbox(undefined, workspace, home, true);
    return attachmentProblem(source("notes.txt"), { workspace, runtime: "Codex", isDenied: (file) => sandbox.isToolPathDenied(file) });
  };
  assert.equal(await problem(join(root, "home")), undefined);
  assert.match(await problem(join(workspace, ".penguin")), /\.penguin folder is protected/);
});

test("deleting a chat that moved to a worktree removes the copies in both folders", async (t) => {
  const { root, workspace, outside, source } = await setup(t);
  const home = join(root, "home");
  const worktree = join(root, "worktree");
  await mkdir(worktree);
  await writeFile(join(outside, "notes.txt"), "notes");
  const session = await createSession({ workspace, penguinHome: home, model: "codex" });
  await setSessionWorktree(session, { path: worktree, branch: "penguin/chat", base: "main", projectWorkspace: workspace,
    createdAt: new Date().toISOString() });
  for (const folder of [workspace, worktree]) {
    await copyOutsideAttachments({ workspace: folder, sessionId: session.id, attachments: [source("notes.txt")] });
  }
  await assert.rejects(createSession({ id: session.id, workspace, penguinHome: home, model: "codex" }), /already exists/);
  await deleteSession({ id: session.id, penguinHome: home });
  for (const folder of [workspace, worktree]) assert.deepEqual(await readdir(join(folder, ".penguin/attachments")), [".gitignore"]);
});
