import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

test("a worktree chat gets its own folder and branch for every workbench route, and leaves it cleanly", { timeout: 60_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-worktree-routes-")));
  const saved = { home: process.env.PENGUIN_HOME, trust: process.env.PENGUIN_TRUST_PROJECT, data: process.env.XDG_DATA_HOME };
  process.env.PENGUIN_HOME = join(root, "state");
  process.env.XDG_DATA_HOME = join(root, "data");
  delete process.env.PENGUIN_TRUST_PROJECT;
  t.after(async () => {
    for (const [key, value] of [["PENGUIN_HOME", saved.home], ["PENGUIN_TRUST_PROJECT", saved.trust], ["XDG_DATA_HOME", saved.data]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const workspace = join(root, "project");
  await mkdir(process.env.PENGUIN_HOME);
  await mkdir(workspace);
  sh(workspace, "init", "-q", "-b", "main");
  sh(workspace, "config", "user.name", "Penguin Test");
  sh(workspace, "config", "user.email", "penguin@example.invalid");
  await writeFile(join(workspace, "a.txt"), "one\n");
  sh(workspace, "add", "a.txt");
  sh(workspace, "commit", "-q", "-m", "first");

  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const call = async (path, method, body, expected) => {
    const response = await fetch(origin + path, {
      method, headers: { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };

  const { projectId } = await call("/api/bootstrap", "GET", undefined, 200);
  assert.equal((await call("/api/sessions", "POST", { projectId, worktree: true }, 403)).code, "not_trusted");
  assert.equal((await call("/api/sessions", "POST", { projectId, worktree: "yes" }, 400)).code, "invalid_parameter");
  const before = (await call(`/api/sessions?projectId=${projectId}`, "GET", undefined, 200)).length;
  assert.equal(before, 0, "a refused worktree chat leaves no chat behind");

  await call("/api/trust", "PATCH", { path: workspace, trusted: true, confirm: true }, 200);
  const created = await call("/api/sessions", "POST", { projectId, worktree: true, title: "Feature" }, 201);
  const folder = join(root, "data", "code-penguin", "worktrees", projectId, created.id);
  assert.deepEqual({ ...created.worktree, createdAt: undefined },
    { branch: `penguin/${created.id}`, base: "main", path: folder, createdAt: undefined });
  assert.equal(created.workspace, folder);

  // The chat's own changes: invisible to the project, visible with the chat.
  await writeFile(join(folder, "b.txt"), "two\n");
  const projectStatus = await call(`/api/git/status?projectId=${projectId}`, "GET", undefined, 200);
  const chatStatus = await call(`/api/git/status?projectId=${projectId}&session=${created.id}`, "GET", undefined, 200);
  assert.equal(JSON.stringify(projectStatus).includes("b.txt"), false);
  assert.equal(JSON.stringify(chatStatus).includes("b.txt"), true);
  assert.equal(chatStatus.branch.head, `penguin/${created.id}`);
  assert.equal(projectStatus.branch.head, "main");
  const file = await call(`/api/workspace/file?projectId=${projectId}&session=${created.id}&path=b.txt`, "GET", undefined, 200);
  assert.match(JSON.stringify(file), /two/);

  // Git writes in the chat land on its branch; the project's branch stays.
  await call("/api/git/stage", "POST", { projectId, session: created.id, paths: ["b.txt"] }, 200);
  await call("/api/git/commit", "POST", { projectId, session: created.id, message: "add b" }, 200);
  assert.equal(sh(workspace, "log", "-1", "--format=%s", `penguin/${created.id}`), "add b");
  assert.equal(sh(workspace, "log", "-1", "--format=%s", "main"), "first");

  const payload = await call(`/api/sessions/${created.id}`, "GET", undefined, 200);
  assert.equal(payload.workspaceFolder, folder);
  assert.equal(payload.worktree.branch, `penguin/${created.id}`);
  assert.equal(payload.worktree.missing, undefined);
  assert.equal(payload.worktree.projectWorkspace, undefined, "the renderer view leaves out internal fields");
  const listed = await call(`/api/sessions?projectId=${projectId}`, "GET", undefined, 200);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].worktree.branch, `penguin/${created.id}`);

  // Runs and file mentions of the chat use its folder (chatContext), the project's chats the project folder.
  await writeFile(join(folder, "only-in-chat.txt"), "x\n");
  const mentions = await call(`/api/mentions?projectId=${projectId}&session=${created.id}&q=only-in`, "GET", undefined, 200);
  assert.match(JSON.stringify(mentions), /only-in-chat\.txt/);
  const plain = await call("/api/sessions", "POST", { projectId }, 201);
  const projectMentions = await call(`/api/mentions?projectId=${projectId}&session=${plain.id}&q=only-in`, "GET", undefined, 200);
  assert.doesNotMatch(JSON.stringify(projectMentions), /only-in-chat/);
  await rm(join(folder, "only-in-chat.txt"));

  // Removal refuses uncommitted work until confirmed; the branch stays.
  await writeFile(join(folder, "c.txt"), "three\n");
  const dirty = await call(`/api/sessions/${created.id}/worktree/remove`, "POST", {}, 409);
  assert.equal(dirty.code, "worktree_dirty");
  assert.equal(dirty.details.changes, 1);
  assert.equal(await readFile(join(folder, "c.txt"), "utf8"), "three\n");
  const removed = await call(`/api/sessions/${created.id}/worktree/remove`, "POST", { force: true }, 200);
  assert.deepEqual([removed.removed, removed.branch], [true, `penguin/${created.id}`]);
  assert.equal(removed.session.workspaceFolder, workspace);
  assert.equal(removed.session.worktree, undefined);
  await assert.rejects(stat(folder), { code: "ENOENT" });
  assert.equal(sh(workspace, "log", "-1", "--format=%s", `penguin/${created.id}`), "add b");
  assert.equal((await call(`/api/sessions/${created.id}/worktree/remove`, "POST", {}, 409)).code, "worktree_failed");

  // Deleting a chat keeps its worktree and says where it is.
  const kept = await call("/api/sessions", "POST", { projectId, worktree: true }, 201);
  const deleted = await call(`/api/threads/${kept.id}?descendants=detach`, "DELETE", undefined, 200);
  assert.deepEqual(deleted.keptWorktrees, [{ sessionId: kept.id, path: kept.worktree.path, branch: kept.worktree.branch }]);
  assert.ok((await stat(kept.worktree.path)).isDirectory());
});
