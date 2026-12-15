import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { gitStatus, WORKBENCH_LIMITS } from "../../src/desktop/workbench.ts";

const gitEnv = {
  ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Penguin Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Penguin Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const git = (cwd, ...args) => execFileSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, env: gitEnv, encoding: "utf8" });

async function fixture(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(root, "state");
  await mkdir(process.env.PENGUIN_HOME);
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return root;
}

async function desktop(t, workspace) {
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  return async (path, expected = 200) => {
    const response = await fetch(origin + path, { headers: { "X-Penguin-Token": hash.slice(1) } });
    const text = await response.text();
    assert.equal(response.status, expected, `${path}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };
}

const names = (entries) => entries.map((entry) => entry.name);

test("workspace tree and file endpoints stay inside the workspace and enforce limits", { timeout: 30_000 }, async (t) => {
  const root = await fixture(t, "penguin-workbench-files-");
  const workspace = join(root, "project");
  const outside = join(root, "outside");
  await mkdir(join(workspace, "src", "nested", "deep"), { recursive: true });
  await mkdir(join(workspace, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(workspace, "dist"));
  await mkdir(join(workspace, ".git"));
  await mkdir(join(workspace, "many"));
  await mkdir(outside);
  await Promise.all([
    writeFile(join(workspace, "README.md"), "# Title\r\nline two\r\n"),
    writeFile(join(workspace, "src", "a.ts"), "export const a = 1;\n"),
    writeFile(join(workspace, "src", "nested", "b.js"), "b\n"),
    writeFile(join(workspace, "src", "nested", "deep", "c.txt"), "c"),
    writeFile(join(workspace, ".env"), "SECRET=1\n"),
    writeFile(join(workspace, ".git", "config"), "[core]\n"),
    writeFile(join(workspace, "node_modules", "pkg", "index.js"), "x"),
    writeFile(join(workspace, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x47])),
    writeFile(join(workspace, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9])),
    writeFile(join(workspace, "big.txt"), "x".repeat(WORKBENCH_LIMITS.fileMaxBytes + 1)),
    writeFile(join(workspace, "Dockerfile"), "FROM scratch\n"),
    writeFile(join(outside, "secret.txt"), "outside secret"),
    ...Array.from({ length: WORKBENCH_LIMITS.treeMaxEntries + 25 }, (_, index) =>
      writeFile(join(workspace, "many", `f${String(index).padStart(4, "0")}.txt`), "")),
  ]);
  await symlink(join(workspace, "src"), join(workspace, "link-in"));
  await symlink(outside, join(workspace, "link-out"));
  await symlink(join(outside, "secret.txt"), join(workspace, "link-secret.txt"));
  await symlink(join(workspace, ".env"), join(workspace, "env-alias"));
  await symlink(join(workspace, "missing"), join(workspace, "dangling"));
  await link(join(outside, "secret.txt"), join(workspace, "hardlink.txt"));
  const get = await desktop(t, workspace);

  // Root listing: excluded, sensitive and escaping entries are absent.
  const tree = await get("/api/workspace/tree");
  assert.equal(tree.path, "");
  assert.equal(tree.depth, WORKBENCH_LIMITS.treeDefaultDepth);
  assert.equal(tree.truncated, false);
  assert.deepEqual(tree.limits, { maxDepth: WORKBENCH_LIMITS.treeMaxDepth, maxEntries: WORKBENCH_LIMITS.treeMaxEntries });
  assert.equal(typeof tree.projectId, "string");
  assert.deepEqual(names(tree.entries), ["link-in", "many", "src", "Dockerfile", "README.md", "big.txt", "hardlink.txt", "image.bin", "latin1.txt"]);
  const linkIn = tree.entries.find((entry) => entry.name === "link-in");
  assert.deepEqual(linkIn, { name: "link-in", path: "link-in", type: "directory", symlink: true });
  const readme = tree.entries.find((entry) => entry.name === "README.md");
  assert.deepEqual(readme, { name: "README.md", path: "README.md", type: "file", symlink: false, size: 19 });
  assert.equal(tree.entries.find((entry) => entry.name === "src").children, undefined, "depth 1 does not expand folders");
  assert.ok(!JSON.stringify(tree).includes(root), "no absolute paths");

  // Depth expansion and sub-directory listing.
  const deep = await get("/api/workspace/tree?path=src&depth=2");
  assert.equal(deep.path, "src");
  assert.deepEqual(deep.entries.map(({ path, children }) => [path, children?.map((child) => child.path)]),
    [["src/nested", ["src/nested/deep", "src/nested/b.js"]], ["src/a.ts", undefined]]);
  assert.equal(deep.entries[0].children[0].children, undefined, "beyond depth stays unloaded");
  const viaLink = await get("/api/workspace/tree?path=link-in/nested");
  assert.deepEqual(viaLink.entries.map((entry) => entry.path), ["link-in/nested/deep", "link-in/nested/b.js"]);

  // Entry limit.
  const many = await get("/api/workspace/tree?path=many");
  assert.equal(many.truncated, true);
  assert.equal(many.entries.length, WORKBENCH_LIMITS.treeMaxEntries);

  // Tree errors are typed and never echo absolute paths.
  for (const [query, status, code] of [
    ["path=../outside", 403, "outside_workspace"],
    ["path=src/../../outside", 403, "outside_workspace"],
    [`path=${encodeURIComponent(outside)}`, 400, "invalid_path"],
    ["path=link-out", 403, "outside_workspace"],
    ["path=node_modules", 403, "excluded"],
    ["path=dist", 403, "excluded"],
    ["path=.git", 403, "excluded"],
    ["path=README.md", 400, "not_a_directory"],
    ["path=nope", 404, "not_found"],
    ["path=a%00b", 400, "invalid_path"],
    ["depth=0", 400, "invalid_parameter"],
    [`depth=${WORKBENCH_LIMITS.treeMaxDepth + 1}`, 400, "invalid_parameter"],
    ["depth=1.5", 400, "invalid_parameter"],
  ]) {
    const body = await get(`/api/workspace/tree?${query}`, status);
    assert.equal(body.code, code, query);
    assert.equal(typeof body.error, "string");
    assert.ok(!JSON.stringify(body).includes(root), `${query} leaks no absolute path`);
  }

  // File reads.
  const file = await get("/api/workspace/file?path=README.md");
  assert.equal(file.path, "README.md");
  assert.equal(file.name, "README.md");
  assert.equal(file.content, "# Title\r\nline two\r\n");
  assert.equal(file.size, 19);
  assert.equal(file.language, "markdown");
  assert.equal(file.encoding, "utf-8");
  assert.equal(file.eol, "crlf");
  assert.equal(file.lineCount, 2);
  assert.ok(!Number.isNaN(Date.parse(file.modifiedAt)));
  assert.deepEqual(file.limits, { maxBytes: WORKBENCH_LIMITS.fileMaxBytes });
  assert.equal((await get("/api/workspace/file?path=./src//a.ts")).path, "src/a.ts");
  assert.equal((await get("/api/workspace/file?path=src/a.ts")).language, "typescript");
  assert.equal((await get("/api/workspace/file?path=Dockerfile")).language, "dockerfile");
  const linked = await get("/api/workspace/file?path=link-in/a.ts");
  assert.equal(linked.path, "link-in/a.ts");
  assert.equal(linked.content, "export const a = 1;\n");
  assert.ok(!JSON.stringify(linked).includes(root));

  for (const [query, status, code] of [
    ["", 400, "invalid_path"],
    ["path=", 400, "invalid_path"],
    ["path=.", 400, "invalid_path"],
    ["path=src", 400, "not_a_file"],
    ["path=.env", 403, "denied"],
    ["path=env-alias", 403, "denied"],
    ["path=.git/config", 403, "denied"],
    ["path=link-secret.txt", 403, "outside_workspace"],
    ["path=link-out/secret.txt", 403, "outside_workspace"],
    ["path=../outside/secret.txt", 403, "outside_workspace"],
    ["path=hardlink.txt", 403, "denied"],
    ["path=dangling", 404, "not_found"],
    ["path=missing.txt", 404, "not_found"],
    ["path=image.bin", 415, "binary_file"],
    ["path=latin1.txt", 415, "binary_file"],
    ["path=big.txt", 413, "file_too_large"],
    [`path=${encodeURIComponent("/etc/passwd")}`, 400, "invalid_path"],
    [`path=${encodeURIComponent("~/.ssh/id_rsa")}`, 400, "invalid_path"],
  ]) {
    const body = await get(`/api/workspace/file?${query}`, status);
    assert.equal(body.code, code, query);
    assert.ok(!JSON.stringify(body).includes(root), `${query} leaks no absolute path`);
    assert.ok(!JSON.stringify(body).includes("outside secret"), `${query} leaks no content`);
  }
  const big = await get("/api/workspace/file?path=big.txt", 413);
  assert.deepEqual(big.details, { size: WORKBENCH_LIMITS.fileMaxBytes + 1, limit: WORKBENCH_LIMITS.fileMaxBytes });
});

test("workbench endpoints reject requests without the desktop token", { timeout: 15_000 }, async (t) => {
  const root = await fixture(t, "penguin-workbench-auth-");
  const { url, server } = await startDesktop({ cwd: root });
  t.after(() => server.close());
  const { origin } = new URL(url);
  for (const path of ["/api/workspace/tree", "/api/workspace/file?path=a", "/api/git/status", "/api/git/diff?path=a"]) {
    assert.equal((await fetch(origin + path)).status, 401, path);
  }
});

test("git status and diff report changes without modifying the repository", { timeout: 60_000 }, async (t) => {
  const root = await fixture(t, "penguin-workbench-git-");
  const workspace = join(root, "repo");
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(join(workspace, "tracked.txt"), "one\ntwo\nthree\n");
  await writeFile(join(workspace, "staged.txt"), "before\n");
  await writeFile(join(workspace, "both.txt"), "base\n");
  await writeFile(join(workspace, "gone.txt"), "delete me\n");
  await writeFile(join(workspace, "old-name.txt"), "rename me\n".repeat(20));
  await writeFile(join(workspace, "image.bin"), Buffer.from([0, 1, 2, 3]));
  await writeFile(join(workspace, "large.txt"), "small\n");
  await writeFile(join(workspace, "*.txt"), "literal star\n");
  await writeFile(join(workspace, ".gitignore"), "ignored.log\n");
  git(workspace, "init", "-q");
  git(workspace, "add", "-A");
  git(workspace, "commit", "-q", "-m", "initial");
  await writeFile(join(workspace, "tracked.txt"), "one\n2\nthree\nfour\n");
  await writeFile(join(workspace, "staged.txt"), "after\n");
  git(workspace, "add", "staged.txt");
  await writeFile(join(workspace, "both.txt"), "base\nstaged\n");
  git(workspace, "add", "both.txt");
  await writeFile(join(workspace, "both.txt"), "base\nstaged\nworktree\n");
  await rm(join(workspace, "gone.txt"));
  git(workspace, "mv", "old-name.txt", "new-name.txt");
  await writeFile(join(workspace, "image.bin"), Buffer.from([0, 9, 9, 9]));
  await writeFile(join(workspace, "large.txt"), `${"0123456789abcdef".repeat(4)}\n`.repeat(12_000));
  await writeFile(join(workspace, "src", "new file.ts"), "export {};\n");
  await writeFile(join(workspace, ".env"), "TOKEN=secret\n");
  await writeFile(join(workspace, "ignored.log"), "noise\n");
  await writeFile(join(workspace, "*.txt"), "literal star changed\n");
  // Repository config that would run programs if Git honoured it.
  const fsmonitorMarker = join(root, "fsmonitor-ran");
  const externalMarker = join(root, "external-diff-ran");
  git(workspace, "config", "core.fsmonitor", `touch ${fsmonitorMarker}; false`);
  git(workspace, "config", "diff.external", `sh -c 'touch ${externalMarker}'`);

  const indexHash = async () => createHash("sha256").update(await readFile(join(workspace, ".git", "index"))).digest("hex");
  const porcelain = git(workspace, "-c", "core.fsmonitor=false", "status", "--porcelain=v1");
  const before = { porcelain, index: await indexHash() };
  const get = await desktop(t, workspace);

  const status = await get("/api/git/status");
  assert.equal(status.repository, true);
  assert.equal(status.branch.head, "main");
  assert.match(status.branch.oid, /^[0-9a-f]{40,64}$/);
  assert.equal(status.branch.upstream, null);
  assert.equal(status.truncated, false);
  assert.deepEqual(status.limits, { maxFiles: WORKBENCH_LIMITS.gitStatusMaxFiles });
  const byPath = Object.fromEntries(status.files.map((entry) => [entry.path, entry]));
  assert.deepEqual(Object.keys(byPath).sort(),
    ["*.txt", "both.txt", "gone.txt", "image.bin", "large.txt", "new-name.txt", "src/new file.ts", "staged.txt", "tracked.txt"]);
  assert.deepEqual(byPath["tracked.txt"], { path: "tracked.txt", origPath: null, index: ".", worktree: "M", kind: "modified",
    staged: false, unstaged: true, untracked: false, conflicted: false, submodule: false });
  assert.deepEqual([byPath["staged.txt"].index, byPath["staged.txt"].worktree, byPath["staged.txt"].staged, byPath["staged.txt"].unstaged],
    ["M", ".", true, false]);
  assert.deepEqual([byPath["both.txt"].staged, byPath["both.txt"].unstaged], [true, true]);
  assert.deepEqual([byPath["gone.txt"].worktree, byPath["gone.txt"].kind], ["D", "deleted"]);
  assert.deepEqual([byPath["new-name.txt"].index, byPath["new-name.txt"].kind, byPath["new-name.txt"].origPath],
    ["R", "renamed", "old-name.txt"]);
  assert.deepEqual([byPath["src/new file.ts"].index, byPath["src/new file.ts"].kind, byPath["src/new file.ts"].untracked],
    ["?", "untracked", true]);
  assert.deepEqual(status.counts, { staged: 3, unstaged: 6, untracked: 1, conflicted: 0 });
  assert.ok(!JSON.stringify(status).includes(root));

  const unstaged = await get("/api/git/diff?path=tracked.txt");
  assert.equal(unstaged.staged, false);
  assert.equal(unstaged.binary, false);
  assert.equal(unstaged.truncated, false);
  assert.match(unstaged.patch, /^diff --git a\/tracked.txt b\/tracked.txt/);
  assert.match(unstaged.patch, /^-two$/m);
  assert.match(unstaged.patch, /^\+four$/m);
  assert.deepEqual([unstaged.additions, unstaged.deletions], [2, 1]);
  assert.equal(unstaged.status.path, "tracked.txt");
  assert.deepEqual(unstaged.limits, { maxBytes: WORKBENCH_LIMITS.gitDiffMaxBytes });

  const stagedDiff = await get("/api/git/diff?path=both.txt&staged=true");
  assert.match(stagedDiff.patch, /^\+staged$/m);
  assert.doesNotMatch(stagedDiff.patch, /worktree/);
  const worktreeDiff = await get("/api/git/diff?path=both.txt&staged=false");
  assert.match(worktreeDiff.patch, /^\+worktree$/m);
  assert.doesNotMatch(worktreeDiff.patch, /^\+staged$/m);
  const noStaged = await get("/api/git/diff?path=tracked.txt&staged=1");
  assert.equal(noStaged.patch, "");
  assert.deepEqual([noStaged.additions, noStaged.deletions], [0, 0]);

  const deleted = await get("/api/git/diff?path=gone.txt");
  assert.match(deleted.patch, /^deleted file mode/m);
  assert.match(deleted.patch, /^-delete me$/m);
  const untracked = await get(`/api/git/diff?path=${encodeURIComponent("src/new file.ts")}`);
  assert.match(untracked.patch, /^new file mode/m);
  assert.match(untracked.patch, /^\+export \{\};$/m);
  assert.equal(untracked.status.untracked, true);
  assert.ok(!untracked.patch.includes(root));
  assert.equal((await get(`/api/git/diff?path=${encodeURIComponent("src/new file.ts")}&staged=true`)).patch, "");
  const binary = await get("/api/git/diff?path=image.bin");
  assert.equal(binary.binary, true);
  assert.equal(binary.additions, null);
  const large = await get("/api/git/diff?path=large.txt");
  assert.equal(large.truncated, true);
  assert.ok(Buffer.byteLength(large.patch) <= WORKBENCH_LIMITS.gitDiffMaxBytes);
  assert.ok(large.patch.endsWith("\n"));
  assert.equal(large.additions, null);
  const renamed = await get("/api/git/diff?path=new-name.txt&staged=true");
  assert.match(renamed.patch, /^rename from old-name.txt$/m);
  const clean = await get("/api/git/diff?path=.gitignore");
  assert.deepEqual([clean.status, clean.patch], [null, ""]);
  // Pathspec characters are literal: "*.txt" is one file, not a glob.
  const star = await get(`/api/git/diff?path=${encodeURIComponent("*.txt")}`);
  assert.match(star.patch, /^\+literal star changed$/m);
  assert.doesNotMatch(star.patch, /tracked\.txt|both\.txt/);

  for (const [query, status, code] of [
    ["", 400, "invalid_path"],
    ["path=../x", 403, "outside_workspace"],
    ["path=.env", 403, "denied"],
    ["path=.git/config", 403, "denied"],
    ["path=src", 400, "not_a_file"],
    ["path=never-existed.txt", 404, "not_found"],
    ["path=tracked.txt&staged=yes", 400, "invalid_parameter"],
    [`path=${encodeURIComponent("/etc/passwd")}`, 400, "invalid_path"],
  ]) {
    const body = await get(`/api/git/diff?${query}`, status);
    assert.equal(body.code, code, query);
  }

  assert.equal(existsSync(fsmonitorMarker), false, "core.fsmonitor never runs");
  assert.equal(existsSync(externalMarker), false, "diff.external never runs");
  assert.equal(await indexHash(), before.index, "the index is not rewritten");
  assert.equal(git(workspace, "-c", "core.fsmonitor=false", "status", "--porcelain=v1"), before.porcelain);
});

test("git status is scoped to a workspace inside a larger repository and handles non-repositories", { timeout: 30_000 }, async (t) => {
  const root = await fixture(t, "penguin-workbench-scope-");
  const repo = join(root, "repo");
  await mkdir(join(repo, "app", "lib"), { recursive: true });
  await writeFile(join(repo, "outside.txt"), "a\n");
  await writeFile(join(repo, "app", "inside.txt"), "a\n");
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  await writeFile(join(repo, "outside.txt"), "b\n");
  await writeFile(join(repo, "app", "inside.txt"), "b\n");
  await writeFile(join(repo, "app", "lib", "new.txt"), "n\n");

  const get = await desktop(t, join(repo, "app"));
  const status = await get("/api/git/status");
  assert.deepEqual(status.files.map((entry) => entry.path).sort(), ["inside.txt", "lib/new.txt"]);
  // Line totals follow the same scope: outside.txt is not counted.
  assert.equal(status.repoName, "repo");
  assert.deepEqual(status.stats, { additions: 2, deletions: 1, truncated: false });
  assert.match((await get("/api/git/diff?path=inside.txt")).patch, /^\+b$/m);
  assert.equal((await get("/api/git/diff?path=../outside.txt", 403)).code, "outside_workspace");

  const plain = join(root, "plain");
  await mkdir(plain);
  await writeFile(join(plain, "file.txt"), "x\n");
  const getPlain = await desktop(t, plain);
  assert.deepEqual(await getPlain("/api/git/status").then(({ projectId, ...rest }) => rest), {
    repository: false, repoName: null, branch: null, files: [], counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
    stats: null, truncated: false, limits: { maxFiles: WORKBENCH_LIMITS.gitStatusMaxFiles },
  });
  assert.equal((await getPlain("/api/git/diff?path=file.txt", 409)).code, "not_a_git_repository");
});

test("git endpoints report a missing git executable as a typed error", async (t) => {
  const root = await fixture(t, "penguin-workbench-nogit-");
  const previous = process.env.PATH;
  process.env.PATH = join(root, "empty-bin");
  t.after(() => { process.env.PATH = previous; });
  await assert.rejects(gitStatus({ workspace: root, isDenied: () => false }),
    (error) => error.code === "git_unavailable" && error.status === 503);
});
