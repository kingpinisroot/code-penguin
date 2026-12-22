import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  createWorktree, removeWorktree, WORKTREE_LIMIT, worktreeBranch, worktreeCount, worktreeFolder, worktreeRoot, activeWorktreePath,
} from "../../src/desktop/worktrees.ts";

const hostEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: hostEnv, encoding: "utf8" }).trim();

async function setup(t, { commit = true } = {}) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "penguin-worktrees-")));
  const project = join(temp, "project");
  await mkdir(project);
  const env = { ...process.env, XDG_DATA_HOME: join(temp, "data") };
  t.after(() => rm(temp, { recursive: true, force: true }));
  git(project, "init", "-q", "-b", "main");
  git(project, "config", "user.name", "Pen Guin");
  git(project, "config", "user.email", "pen@example.invalid");
  if (commit) {
    await writeFile(join(project, "a.txt"), "a\n");
    git(project, "add", "a.txt");
    git(project, "commit", "-q", "-m", "first");
  }
  const scope = { workspace: project, isDenied: () => false, trusted: true };
  return { temp, project, env, scope };
}

test("worktree folders derive from the IDs and never leave the root", () => {
  const env = { XDG_DATA_HOME: "/data" };
  assert.equal(worktreeRoot(env), "/data/code-penguin/worktrees");
  assert.equal(worktreeFolder("proj-1", "abc-123", env), "/data/code-penguin/worktrees/proj-1/abc-123");
  for (const [project, chat] of [["../x", "a"], ["p", "../a"], ["p", "A/B"], ["", "a"], ["p", ".."]]) {
    assert.throws(() => worktreeFolder(project, chat, env), /Invalid project or chat ID/);
  }
  assert.match(worktreeRoot({ XDG_DATA_HOME: "relative" }), /\.local\/share\/code-penguin\/worktrees$/);
  assert.equal(worktreeBranch("abc-123"), "penguin/abc-123");
});

test("a chat worktree starts on its own branch, runs no checkout hook and is removed only when clean", async (t) => {
  const { project, env, scope } = await setup(t);
  await writeFile(join(project, ".git", "hooks", "post-checkout"), "#!/bin/sh\ntouch HOOK-RAN\n");
  await chmod(join(project, ".git", "hooks", "post-checkout"), 0o755);
  const worktree = await createWorktree({ scope, projectId: "proj", chatId: "chat-1", env });
  assert.equal(worktree.branch, "penguin/chat-1");
  assert.equal(worktree.base, "main");
  assert.equal(worktree.projectWorkspace, project);
  assert.equal(worktree.path, await realpath(worktreeFolder("proj", "chat-1", env)));
  assert.equal(await readFile(join(worktree.path, "a.txt"), "utf8"), "a\n");
  await assert.rejects(stat(join(worktree.path, "HOOK-RAN")), { code: "ENOENT" }, "no hook ran during the checkout");
  assert.equal(git(worktree.path, "branch", "--show-current"), "penguin/chat-1");
  assert.match(git(project, "worktree", "list", "--porcelain"), /locked Code Penguin chat chat-1/);
  assert.equal(activeWorktreePath({ id: "chat-1", worktree }, "proj", env), worktree.path);
  assert.equal(activeWorktreePath({ id: "chat-2", worktree }, "proj", env), undefined, "another chat's record is refused");
  assert.equal(await worktreeCount("proj", env), 1);

  await writeFile(join(worktree.path, "b.txt"), "b\n");
  await assert.rejects(removeWorktree({ scope, projectId: "proj", chatId: "chat-1", env }),
    (error) => error.code === "worktree_dirty" && error.details.changes === 1);
  assert.equal(await readFile(join(worktree.path, "b.txt"), "utf8"), "b\n", "nothing was deleted");

  git(worktree.path, "add", "b.txt");
  git(worktree.path, "commit", "-q", "-m", "b");
  assert.deepEqual(await removeWorktree({ scope, projectId: "proj", chatId: "chat-1", env }), { removed: true, branch: "penguin/chat-1" });
  await assert.rejects(stat(worktree.path), { code: "ENOENT" });
  assert.equal(git(project, "log", "-1", "--format=%s", "penguin/chat-1"), "b", "the branch and its commit stay");
  assert.equal(activeWorktreePath({ id: "chat-1", worktree }, "proj", env), undefined);
  assert.equal(await worktreeCount("proj", env), 0);
});

test("ignored files such as .env also hold a worktree back until confirmed", async (t) => {
  const { env, scope } = await setup(t);
  const worktree = await createWorktree({ scope, projectId: "proj", chatId: "chat-3", env });
  await writeFile(join(worktree.path, ".gitignore"), ".env\nnode_modules/\n");
  git(worktree.path, "add", ".gitignore");
  git(worktree.path, "commit", "-q", "-m", "ignore");
  await writeFile(join(worktree.path, ".env"), "TOKEN=placeholder\n");
  await mkdir(join(worktree.path, "node_modules", "x"), { recursive: true });
  await writeFile(join(worktree.path, "node_modules", "x", "index.js"), "\n");
  await assert.rejects(removeWorktree({ scope, projectId: "proj", chatId: "chat-3", env }),
    (error) => error.code === "worktree_dirty" && error.details.changes === 0 && error.details.ignored === 2
      && /2 ignored files or folders/.test(error.message));
  assert.equal(await readFile(join(worktree.path, ".env"), "utf8"), "TOKEN=placeholder\n", "nothing was deleted");
  await removeWorktree({ scope, projectId: "proj", chatId: "chat-3", force: true, env });
  await assert.rejects(stat(worktree.path), { code: "ENOENT" });
});

test("the limit counts only worktrees whose chat still exists", async (t) => {
  const { env, scope } = await setup(t);
  for (let index = 0; index < WORKTREE_LIMIT; index++) await mkdir(join(worktreeRoot(env), "proj", `gone-${index}`), { recursive: true });
  const live = async (chatId) => !chatId.startsWith("gone-");
  assert.equal(await worktreeCount("proj", env, live), 0);
  const worktree = await createWorktree({ scope, projectId: "proj", chatId: "fresh", live, env });
  assert.equal(worktree.branch, "penguin/fresh");
});

test("a confirmed removal deletes uncommitted changes", async (t) => {
  const { env, scope } = await setup(t);
  const worktree = await createWorktree({ scope, projectId: "proj", chatId: "chat-2", env });
  await writeFile(join(worktree.path, "c.txt"), "c\n");
  await removeWorktree({ scope, projectId: "proj", chatId: "chat-2", force: true, env });
  await assert.rejects(stat(worktree.path), { code: "ENOENT" });
});

test("worktree creation is refused when unsafe, untrusted, empty, full or taken", async (t) => {
  const { project, env, scope } = await setup(t);
  await assert.rejects(createWorktree({ scope: { ...scope, trusted: false }, projectId: "proj", chatId: "c1", env }),
    (error) => error.code === "not_trusted");
  await assert.rejects(createWorktree({ scope, projectId: "proj", chatId: "c1", base: "--orphan", env }),
    (error) => error.code === "invalid_parameter");
  await assert.rejects(createWorktree({ scope, projectId: "proj", chatId: "c1", base: "nope", env }),
    (error) => error.code === "worktree_failed" && /no commit named nope/.test(error.message));
  git(project, "branch", "penguin/c1");
  await assert.rejects(createWorktree({ scope, projectId: "proj", chatId: "c1", env }), /penguin\/c1 already exists/);
  git(project, "config", "core.sshCommand", "touch /tmp/never");
  await assert.rejects(createWorktree({ scope, projectId: "proj", chatId: "c2", env }),
    (error) => error.code === "unsafe_repository_config");
  git(project, "config", "--unset", "core.sshCommand");
  for (let index = 0; index < WORKTREE_LIMIT; index++) await mkdir(join(worktreeRoot(env), "proj", `full-${index}`), { recursive: true });
  await assert.rejects(createWorktree({ scope, projectId: "proj", chatId: "c3", env }), (error) => error.code === "worktree_limit");

  const empty = await setup(t, { commit: false });
  await assert.rejects(createWorktree({ scope: empty.scope, projectId: "proj", chatId: "c4", env: empty.env }), /no commit yet/);
});

test("a project in a subfolder keeps working in the same subfolder of its worktree", async (t) => {
  const { project, env } = await setup(t);
  await mkdir(join(project, "app"));
  await writeFile(join(project, "app", "main.txt"), "app\n");
  git(project, "add", "app");
  git(project, "commit", "-q", "-m", "app");
  const scope = { workspace: join(project, "app"), isDenied: () => false, trusted: true };
  const worktree = await createWorktree({ scope, projectId: "proj", chatId: "sub-1", env });
  assert.equal(worktree.path, join(await realpath(worktreeFolder("proj", "sub-1", env)), "app"));
  assert.equal(await readFile(join(worktree.path, "main.txt"), "utf8"), "app\n");
  assert.equal(activeWorktreePath({ id: "sub-1", worktree }, "proj", env), worktree.path);
});

test("Git writes and worktree changes refuse a Git folder with a planted link", async (t) => {
  const { project, env, scope, temp } = await setup(t);
  const { symlink } = await import("node:fs/promises");
  await mkdir(join(temp, "elsewhere"));
  await symlink(join(temp, "elsewhere"), join(project, ".git", "objects", "zz"));
  await assert.rejects(createWorktree({ scope, projectId: "proj", chatId: "c1", env }),
    (error) => error.code === "unsafe_repository_config" && /objects\/zz/.test(error.message));
});
