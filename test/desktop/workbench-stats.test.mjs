// Aggregate line counts (`stats`) and `repoName` in GET /api/git/status.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { test } from "node:test";

import { countTextLines, gitStatus, parseNumstat, WORKBENCH_LIMITS } from "../../src/desktop/workbench.ts";

const gitEnv = {
  ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Penguin Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Penguin Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const git = (cwd, ...args) => execFileSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, env: gitEnv, encoding: "utf8" });

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), "penguin-git-stats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "my-repo");
  await mkdir(repo);
  git(repo, "init", "-q");
  return repo;
}

const scope = (workspace, denied = []) => ({
  workspace, isDenied: (file) => denied.some((name) => file === join(workspace, name) || file.startsWith(join(workspace, name) + sep)),
});

test("parseNumstat sums visible text changes and marks binary or cut-off records", () => {
  const visible = (file) => !file.startsWith("secret");
  const output = "3\t1\tapp/a.ts\0" + "-\t-\tapp/logo.png\0" + "5\t5\tapp/secret.txt\0" + "9\t9\tother/b.ts\0" + "2\t0\tapp/c";
  assert.deepEqual(parseNumstat(output, "app/", false, visible), { additions: 3, deletions: 1, truncated: true });
  assert.deepEqual(parseNumstat("1\t2\ta\0", "", false, () => true), { additions: 1, deletions: 2, truncated: false });
  // A truncated listing drops its partial last record and reports it.
  assert.deepEqual(parseNumstat("1\t2\ta\0" + "7\t7\tb", "", true, () => true), { additions: 1, deletions: 2, truncated: true });
});

test("countTextLines counts like numstat and refuses binary data", () => {
  assert.equal(countTextLines(Buffer.from("")), 0);
  assert.equal(countTextLines(Buffer.from("a\nb\n")), 2);
  assert.equal(countTextLines(Buffer.from("a\nb")), 2);
  assert.equal(countTextLines(Buffer.from("a\0b\n")), null);
});

test("before the first commit, staged, unstaged and untracked lines are counted; denied files are not", async (t) => {
  const repo = await repository(t);
  await writeFile(join(repo, "a.txt"), "1\n2\n3\n");
  git(repo, "add", "a.txt");
  await writeFile(join(repo, "a.txt"), "1\nX\n3\n");
  await writeFile(join(repo, "b.txt"), "x\ny");
  await writeFile(join(repo, "secret.env"), "TOKEN=1\nTOKEN=2\n");
  const status = await gitStatus(scope(repo, ["secret.env"]));
  assert.equal(status.branch.oid, null);
  assert.equal(status.repoName, "my-repo");
  // a.txt: +3 staged, +1/-1 unstaged; b.txt: 2 untracked lines.
  assert.deepEqual(status.stats, { additions: 6, deletions: 1, truncated: false });
  assert.ok(!status.files.some(({ path }) => path === "secret.env"));
});

test("against HEAD, binary changes and refused untracked files mark the totals as a lower bound", async (t) => {
  const repo = await repository(t);
  await mkdir(join(repo, "private"));
  await writeFile(join(repo, "tracked.txt"), "a\nb\n");
  await writeFile(join(repo, "private", "key.txt"), "k\n");
  await writeFile(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 3]));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");

  await writeFile(join(repo, "tracked.txt"), "a\nc\nd\n");
  await writeFile(join(repo, "private", "key.txt"), "changed\nmore\n");
  git(repo, "add", "tracked.txt");
  const clean = await gitStatus(scope(repo, ["private"]));
  assert.deepEqual(clean.stats, { additions: 2, deletions: 1, truncated: false }, "denied tracked changes are not counted");

  await writeFile(join(repo, "bin.dat"), Buffer.from([0, 9, 9, 9]));
  assert.deepEqual((await gitStatus(scope(repo, ["private"]))).stats, { additions: 2, deletions: 1, truncated: true });
});

test("untracked symlinks and binary files are skipped and reported as truncated", async (t) => {
  const repo = await repository(t);
  await writeFile(join(repo, "base.txt"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  await writeFile(join(repo, "one.txt"), "1\n");
  await symlink("/etc/hostname", join(repo, "link.txt"));
  let status = await gitStatus(scope(repo));
  assert.deepEqual(status.stats, { additions: 1, deletions: 0, truncated: true });
  await rm(join(repo, "link.txt"));
  await writeFile(join(repo, "image.bin"), Buffer.from("PNG\0data"));
  status = await gitStatus(scope(repo));
  assert.deepEqual(status.stats, { additions: 1, deletions: 0, truncated: true });
  await rm(join(repo, "image.bin"));
  assert.deepEqual((await gitStatus(scope(repo))).stats, { additions: 1, deletions: 0, truncated: false });
});

test("untracked line counting stops at the file cap", { timeout: 30_000 }, async (t) => {
  const repo = await repository(t);
  const count = WORKBENCH_LIMITS.gitStatsMaxUntrackedFiles + 1;
  await Promise.all(Array.from({ length: count }, (_, index) => writeFile(join(repo, `f${index}.txt`), "line\n")));
  const status = await gitStatus(scope(repo));
  assert.equal(status.counts.untracked, count);
  assert.deepEqual(status.stats, { additions: WORKBENCH_LIMITS.gitStatsMaxUntrackedFiles, deletions: 0, truncated: true });
  assert.equal(status.repoName, basename(repo));
});
