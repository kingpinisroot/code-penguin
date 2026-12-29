import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gitCommit, gitCommitPreview, gitPullRequest, gitPush, gitStage, gitStageHunks, gitUnstage, redactUrlCredentials, remoteWeb } from "../../src/desktop/git-write.ts";
import { gitDiff } from "../../src/desktop/workbench.ts";

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

async function repo(t, name = "repo") {
  const root = await mkdtemp(join(tmpdir(), "penguin-git-write-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, name);
  await mkdir(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.name", "Penguin Test");
  sh(dir, "config", "user.email", "penguin@example.invalid");
  return { root, dir, scope: { workspace: dir, isDenied: (file) => file.endsWith(".env"), trusted: true } };
}

const code = (expected) => (error) => error.code === expected || assert.fail(`expected ${expected}, got ${error.code}: ${error.message}`);

/** A fake `gh` first on PATH, so no test ever reaches GitHub. */
async function fakeGh(t, root, { signedIn, url = "https://github.com/o/r/pull/7" }) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const log = join(root, "gh.log");
  await writeFile(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nif [ "$1" = auth ]; then exit ${signedIn ? 0 : 1}; fi\nif [ "$1" = pr ]; then echo '${url}'; exit 0; fi\nexit 1\n`);
  await chmod(join(bin, "gh"), 0o755);
  const { PATH: saved, HOME } = process.env;
  process.env.HOME = root;
  process.env.PATH = `${bin}:${saved}`;
  t.after(() => { process.env.PATH = saved; process.env.HOME = HOME; });
  return { calls: async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean) };
}

test("an untrusted project cannot be changed", async (t) => {
  const { scope } = await repo(t);
  await assert.rejects(gitStage({ ...scope, trusted: false }, { paths: ["a"] }), code("not_trusted"));
  await assert.rejects(gitPush({ ...scope, trusted: false }, {}), code("not_trusted"));
});

test("stage, unstage and commit from the workbench, with paths checked", async (t) => {
  const { dir, scope } = await repo(t);
  await writeFile(join(dir, "a.txt"), "one\n");
  await writeFile(join(dir, "b.txt"), "two\n");
  assert.deepEqual((await gitStage(scope, { paths: ["a.txt", "./b.txt", "a.txt"] })).staged, ["a.txt", "b.txt"]);
  assert.equal(sh(dir, "diff", "--cached", "--name-only"), "a.txt\nb.txt");
  // Before the first commit, unstaging removes the index entry.
  await gitUnstage(scope, { paths: ["b.txt"] });
  assert.equal(sh(dir, "diff", "--cached", "--name-only"), "a.txt");

  await assert.rejects(gitStage(scope, { paths: [".git/config"] }), code("denied"));
  await assert.rejects(gitStage(scope, { paths: ["../x"] }), code("outside_workspace"));
  await assert.rejects(gitStage(scope, { paths: ["secret.env"] }), code("denied"));
  await assert.rejects(gitStage(scope, { paths: [] }), code("invalid_parameter"));
  await assert.rejects(gitCommit(scope, { message: "  " }), code("invalid_parameter"));

  const { commit } = await gitCommit(scope, { message: "#1 add a\n\nBody line" });
  assert.equal(commit.branch, "main");
  assert.equal(commit.subject, "#1 add a", "a message starting with # is kept");
  assert.equal(sh(dir, "log", "-1", "--format=%s"), "#1 add a");
  await assert.rejects(gitCommit(scope, { message: "again" }), code("nothing_to_commit"));

  // After the first commit, unstaging restores from HEAD.
  await writeFile(join(dir, "a.txt"), "changed\n");
  await gitStage(scope, { paths: ["a.txt"] });
  await gitUnstage(scope, { paths: ["a.txt"] });
  assert.equal(sh(dir, "diff", "--cached", "--name-only"), "");
});

test("hooks run like in a terminal, and a rejecting hook shows its output", async (t) => {
  const { dir, scope } = await repo(t);
  await writeFile(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho 'lint failed: token=sk-test-1234567890abcdefghij' >&2\nexit 1\n");
  await chmod(join(dir, ".git", "hooks", "pre-commit"), 0o755);
  await writeFile(join(dir, "a.txt"), "one\n");
  await gitStage(scope, { paths: ["a.txt"] });
  const error = await gitCommit(scope, { message: "add" }).catch((caught) => caught);
  assert.equal(error.code, "hook_failed");
  assert.match(error.details.output, /lint failed/);
  assert.doesNotMatch(error.details.output, /sk-test-1234567890abcdefghij/, "hook output is redacted");
  assert.equal(sh(dir, "rev-list", "--all", "--count"), "0", "the hook was not skipped");
});

test("repository config that runs programs, signing and unfinished operations are refused", async (t) => {
  const { dir, scope } = await repo(t);
  await writeFile(join(dir, "a.txt"), "one\n");
  sh(dir, "config", "core.sshCommand", "touch /tmp/pwned");
  await assert.rejects(gitStage(scope, { paths: ["a.txt"] }), (error) => error.code === "unsafe_repository_config" &&
    error.details.keys.includes("core.sshcommand"));
  sh(dir, "config", "--unset", "core.sshCommand");
  sh(dir, "config", "core.hooksPath", "/tmp/elsewhere");
  await assert.rejects(gitStage(scope, { paths: ["a.txt"] }), code("unsafe_repository_config"));
  // A hooks folder inside the repository (husky) is fine.
  sh(dir, "config", "core.hooksPath", ".husky/_");
  await gitStage(scope, { paths: ["a.txt"] });
  sh(dir, "config", "commit.gpgsign", "true");
  await assert.rejects(gitCommit(scope, { message: "x" }), code("unsafe_repository_config"));
  sh(dir, "config", "--unset", "commit.gpgsign");
  sh(dir, "config", "filter.lfs.process", "git-lfs filter-process");
  await gitCommit(scope, { message: "first" });

  await writeFile(join(dir, ".git", "MERGE_HEAD"), sh(dir, "rev-parse", "HEAD") + "\n");
  await assert.rejects(gitStage(scope, { paths: ["a.txt"] }), code("operation_in_progress"));
  await rm(join(dir, ".git", "MERGE_HEAD"));
  sh(dir, "checkout", "-q", "--detach");
  await writeFile(join(dir, "a.txt"), "two\n");
  await gitStage(scope, { paths: ["a.txt"] });
  await assert.rejects(gitCommit(scope, { message: "x" }), code("detached_head"));
});

test("unsafe settings in the repository worktree config are refused", async (t) => {
  const { dir, scope } = await repo(t);
  await writeFile(join(dir, "a.txt"), "one\n");
  sh(dir, "config", "extensions.worktreeConfig", "true");
  sh(dir, "config", "--worktree", "core.hooksPath", "/tmp/elsewhere");
  await assert.rejects(gitStage(scope, { paths: ["a.txt"] }), (error) => error.code === "unsafe_repository_config" &&
    error.details.keys.includes("core.hookspath"));
});

test("push previews first, sets the upstream once, never forces and reports a rejection", async (t) => {
  const { root, dir, scope } = await repo(t);
  const remote = join(root, "remote.git");
  sh(root, "init", "-q", "--bare", "-b", "main", remote);
  await writeFile(join(dir, "a.txt"), "one\n");
  sh(dir, "add", "a.txt");
  sh(dir, "commit", "-q", "-m", "first");
  await assert.rejects(gitPush(scope, {}), code("no_remote"));
  sh(dir, "remote", "add", "origin", remote);

  const { preview } = await gitPush(scope, {});
  assert.deepEqual([preview.remote, preview.branch, preview.setsUpstream, preview.ahead, preview.commits.map(({ subject }) => subject)],
    ["origin", "main", true, 1, ["first"]]);
  assert.equal(sh(remote, "rev-list", "--all", "--count"), "0", "a preview pushes nothing");
  assert.equal((await gitPush(scope, { confirm: true })).pushed, true);
  assert.equal(sh(dir, "rev-parse", "--abbrev-ref", "main@{u}"), "origin/main");
  assert.deepEqual([(await gitPush(scope, {})).preview.ahead, (await gitPush(scope, {})).preview.setsUpstream], [0, false]);

  // Someone else pushed first: the push is rejected, not forced.
  const other = join(root, "other");
  sh(root, "clone", "-q", remote, other);
  sh(other, "config", "user.name", "Other");
  sh(other, "config", "user.email", "other@example.invalid");
  await writeFile(join(other, "b.txt"), "theirs\n");
  sh(other, "add", "b.txt");
  sh(other, "commit", "-q", "-m", "theirs");
  sh(other, "push", "-q", "origin", "main");
  await writeFile(join(dir, "c.txt"), "mine\n");
  sh(dir, "add", "c.txt");
  sh(dir, "commit", "-q", "-m", "mine");
  await assert.rejects(gitPush(scope, { confirm: true }), code("push_rejected"));
  assert.equal(sh(remote, "log", "-1", "--format=%s", "main"), "theirs");
});

test("pull requests open through gh when it is signed in, else on the host's compare page, never with credentials", async (t) => {
  const { root, dir, scope } = await repo(t);
  const remote = join(root, "remote.git");
  sh(root, "init", "-q", "--bare", "-b", "main", remote);
  await writeFile(join(dir, "a.txt"), "one\n");
  sh(dir, "add", "a.txt");
  sh(dir, "commit", "-q", "-m", "first");
  sh(dir, "remote", "add", "origin", remote);
  sh(dir, "push", "-q", "-u", "origin", "main");
  sh(dir, "remote", "set-head", "origin", "main");
  sh(dir, "checkout", "-q", "-b", "feature/login-form");
  await writeFile(join(dir, "b.txt"), "two\n");
  sh(dir, "add", "b.txt");
  sh(dir, "commit", "-q", "-m", "Add the login form", "-m", "Closes #3.");
  await gitPush(scope, { confirm: true });
  sh(dir, "remote", "set-url", "origin", "https://someone:ghp_secretsecretsecretsecretsecret12@github.com/o/r.git");

  const offline = await fakeGh(t, root, { signedIn: false });
  const { preview } = await gitPullRequest(scope, {});
  assert.deepEqual([preview.via, preview.base, preview.head, preview.title, preview.body, preview.needsPush],
    ["browser", "main", "feature/login-form", "Add the login form", "Closes #3.", false]);
  assert.equal(preview.compareUrl, "https://github.com/o/r/compare/main...feature%2Flogin-form?expand=1");
  assert.doesNotMatch(JSON.stringify(await gitPush(scope, {})), /ghp_secret|someone/);
  const opened = await gitPullRequest(scope, { confirm: true });
  assert.deepEqual([opened.created, opened.via, opened.url], [false, "browser", preview.compareUrl]);
  assert.ok((await offline.calls()).every((line) => line.startsWith("auth")), "gh was only asked whether it is signed in");
  await assert.rejects(gitPullRequest(scope, { base: "feature/login-form" }), code("same_branch"));
  await assert.rejects(gitPullRequest(scope, { base: "../main" }), code("invalid_parameter"));

  const online = await fakeGh(t, join(root, "online"), { signedIn: true });
  const created = await gitPullRequest(scope, { confirm: true, title: "Login form", body: "Adds it." });
  assert.deepEqual([created.created, created.via, created.url], [true, "gh", "https://github.com/o/r/pull/7"]);
  assert.ok((await online.calls()).some((line) => line === "pr create --title Login form --body Adds it. --base main --head feature/login-form"));

  // An unpushed commit must be pushed first.
  await writeFile(join(dir, "c.txt"), "three\n");
  sh(dir, "add", "c.txt");
  sh(dir, "commit", "-q", "-m", "More");
  await assert.rejects(gitPullRequest(scope, { confirm: true }), code("push_first"));
});

test("remote URLs lose their credentials and map to their web pages", () => {
  assert.equal(redactUrlCredentials("fatal: https://me:tok@github.com/o/r.git denied"), "fatal: https://github.com/o/r.git denied");
  assert.deepEqual(remoteWeb("git@github.com:o/r.git"), { host: "github.com", web: "https://github.com/o/r", kind: "github" });
  assert.deepEqual(remoteWeb("https://gitlab.example.com/group/sub/r.git"),
    { host: "gitlab.example.com", web: "https://gitlab.example.com/group/sub/r", kind: "gitlab" });
  assert.equal(remoteWeb("/srv/git/r.git"), undefined);
  assert.equal(remoteWeb("https://example.com/o/r.git"), undefined);
  assert.equal(remoteWeb("https://evil.github.com/o/r.git"), undefined, "only github.com itself goes through gh");
});

test("a repository cannot redirect writes outside the workspace or past what was previewed", async (t) => {
  const { root, dir, scope } = await repo(t);
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "leak.txt"), "secret\n");
  await writeFile(join(dir, "leak.txt"), "harmless\n");

  // core.worktree moves the working tree out of the workspace.
  sh(dir, "config", "core.worktree", outside);
  await assert.rejects(gitStage(scope, { paths: ["leak.txt"] }), code("unsafe_repository_config"));
  sh(dir, "config", "--unset", "core.worktree");
  // ~user in core.hooksPath expands to another home.
  sh(dir, "config", "core.hooksPath", "~root/hooks");
  await assert.rejects(gitStage(scope, { paths: ["leak.txt"] }), code("unsafe_repository_config"));
  sh(dir, "config", "--unset", "core.hooksPath");
  sh(dir, "config", "remote.origin.mirror", "true");
  await assert.rejects(gitStage(scope, { paths: ["leak.txt"] }), code("unsafe_repository_config"));
  sh(dir, "config", "--unset", "remote.origin.mirror");

  // A .git file that names an unrelated repository.
  const victim = join(root, "victim");
  await mkdir(victim);
  sh(victim, "init", "-q", "-b", "main");
  const ws = join(root, "ws");
  await mkdir(ws);
  await writeFile(join(ws, ".git"), `gitdir: ${join(victim, ".git")}\n`);
  await writeFile(join(ws, "n.txt"), "n\n");
  await assert.rejects(gitStage({ ...scope, workspace: ws }, { paths: ["n.txt"] }), code("unsafe_repository_config"));
  assert.equal(sh(victim, "status", "--porcelain"), "", "nothing reached the other repository");

  // A linked worktree points back at itself and works.
  sh(dir, "add", "leak.txt");
  sh(dir, "commit", "-q", "-m", "first");
  const linked = join(root, "linked");
  sh(dir, "worktree", "add", "-q", "-b", "side", linked);
  await writeFile(join(linked, "w.txt"), "w\n");
  assert.deepEqual((await gitStage({ ...scope, workspace: linked }, { paths: ["w.txt"] })).staged, ["w.txt"]);

  // A folder that holds a protected file is staged back out.
  await mkdir(join(dir, "conf"));
  await writeFile(join(dir, "conf", "app.txt"), "a\n");
  await writeFile(join(dir, "conf", "prod.env"), "TOKEN=x\n");
  const error = await gitStage(scope, { paths: ["conf"] }).catch((caught) => caught);
  assert.equal(error.code, "denied");
  assert.deepEqual(error.details.paths, ["conf/prod.env"]);
  assert.doesNotMatch(sh(dir, "diff", "--cached", "--name-only"), /prod\.env/);

  // Push sends the branch only: no tags, and a confirm must match its preview.
  const remote = join(root, "remote.git");
  sh(root, "init", "-q", "--bare", "-b", "main", remote);
  sh(dir, "remote", "add", "origin", remote);
  sh(dir, "tag", "-a", "v1", "-m", "v1");
  sh(dir, "config", "push.followTags", "true");
  const { preview } = await gitPush(scope, {});
  await writeFile(join(dir, "late.txt"), "late\n");
  sh(dir, "add", "late.txt");
  sh(dir, "commit", "-q", "-m", "late");
  await assert.rejects(gitPush(scope, { confirm: true, sha: preview.sha }), code("preview_changed"));
  const fresh = (await gitPush(scope, {})).preview;
  assert.equal((await gitPush(scope, { confirm: true, sha: fresh.sha })).pushed, true);
  assert.equal(sh(remote, "tag"), "", "tags stay local");
});

test("hunks and single lines are staged and unstaged from the diff the user saw", async (t) => {
  const { dir, scope } = await repo(t);
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
  await writeFile(join(dir, "f.txt"), lines.join("\n") + "\n");
  sh(dir, "add", "f.txt");
  sh(dir, "commit", "-q", "-m", "base");
  const changed = [...lines];
  changed[1] = "line 2 changed";
  changed.splice(4, 0, "added after 4");
  changed[27] = "line 27 changed";
  await writeFile(join(dir, "f.txt"), changed.join("\n") + "\n");

  let diff = await gitDiff(scope, "f.txt", false);
  assert.match(diff.hash, /^[0-9a-f]{64}$/);
  await assert.rejects(gitStageHunks(scope, { path: "f.txt", staged: false, diffHash: "0".repeat(64), hunks: [{ index: 0 }] }), code("diff_changed"));
  await assert.rejects(gitStageHunks(scope, { path: "f.txt", staged: false, diffHash: diff.hash, hunks: [{ index: 9 }] }), code("invalid_parameter"));
  await assert.rejects(gitStageHunks({ ...scope, trusted: false }, { path: "f.txt", staged: false, diffHash: diff.hash, hunks: [{ index: 0 }] }),
    code("not_trusted"));

  // The second hunk (line 27) as a whole.
  const second = await gitStageHunks(scope, { path: "f.txt", staged: false, diffHash: diff.hash, hunks: [{ index: 1 }] });
  assert.equal(second.staged, true);
  assert.equal(sh(dir, "diff", "--cached", "--numstat"), "1\t1\tf.txt");
  assert.match(sh(dir, "diff", "--cached"), /\+line 27 changed/);

  // From the first hunk, only the added line: changes 0 and 1 are the line 2 edit, 2 is the addition.
  diff = await gitDiff(scope, "f.txt", false);
  await gitStageHunks(scope, { path: "f.txt", staged: false, diffHash: diff.hash, hunks: [{ index: 0, lines: [2] }] });
  const cached = sh(dir, "diff", "--cached");
  assert.match(cached, /\+added after 4/);
  assert.doesNotMatch(cached, /line 2 changed/);
  assert.match(sh(dir, "diff"), /\+line 2 changed/, "the unchosen edit is still unstaged");

  // Unstage the line 27 hunk again; the addition stays staged.
  const staged = await gitDiff(scope, "f.txt", true);
  const index = staged.patch.split("\n").filter((line) => line.startsWith("@@")).findIndex((line) => /\+2[0-9],/.test(line));
  assert.ok(index >= 0, staged.patch);
  await gitStageHunks(scope, { path: "f.txt", staged: true, diffHash: staged.hash, hunks: [{ index }] });
  const after = sh(dir, "diff", "--cached");
  assert.match(after, /\+added after 4/);
  assert.doesNotMatch(after, /line 27 changed/);
  assert.equal(await readFile(join(dir, "f.txt"), "utf8"), changed.join("\n") + "\n", "the working tree never changes");
});

test("hunk staging refuses protected files and works for a new file", async (t) => {
  const { dir, scope } = await repo(t);
  await writeFile(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "a.txt");
  sh(dir, "commit", "-q", "-m", "base");
  await assert.rejects(gitStageHunks(scope, { path: "x.env", staged: false, diffHash: "0".repeat(64), hunks: [{ index: 0 }] }), code("denied"));
  await writeFile(join(dir, "new.txt"), "one\ntwo\nthree\n");
  const diff = await gitDiff(scope, "new.txt", false);
  await gitStageHunks(scope, { path: "new.txt", staged: false, diffHash: diff.hash, hunks: [{ index: 0, lines: [0, 2] }] });
  assert.equal(sh(dir, "show", ":new.txt"), "one\nthree");
});

test("a commit preview lists staged files and the files it will stage", async (t) => {
  const { dir, scope } = await repo(t);
  await writeFile(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "a.txt");
  sh(dir, "commit", "-q", "-m", "base");
  await writeFile(join(dir, "a.txt"), "a\nb\n");
  sh(dir, "add", "a.txt");
  await writeFile(join(dir, "n.txt"), "1\n2\n3\n");
  await writeFile(join(dir, "x.env"), "SECRET=1\n");
  const preview = await gitCommitPreview(scope, { paths: ["n.txt"] });
  assert.deepEqual(preview, { branch: "main", files: [{ path: "a.txt", status: "M" }, { path: "n.txt", status: "A" }],
    stat: { files: 2, additions: 4, deletions: 0 } });
  await assert.rejects(gitCommitPreview(scope, { paths: ["x.env"] }), code("denied"));
});

test("a commit preview refuses staged files the card could not show", async (t) => {
  const { dir, scope } = await repo(t);
  await writeFile(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "a.txt");
  sh(dir, "commit", "-q", "-m", "base");
  await writeFile(join(dir, "a.txt"), "a\nb\n");
  await writeFile(join(dir, "secret.env"), "S=1\n");
  sh(dir, "add", "a.txt", "secret.env");
  await assert.rejects(gitCommitPreview(scope, {}), (error) => error.code === "hidden_staged_files" && error.details.count === 1);

  // A project in a subfolder: a file staged at the repository root is outside it.
  sh(dir, "restore", "--staged", "secret.env");
  await mkdir(join(dir, "sub"));
  await writeFile(join(dir, "sub", "inside.txt"), "in\n");
  const sub = { ...scope, workspace: join(dir, "sub") };
  sh(dir, "add", "sub/inside.txt");
  await assert.rejects(gitCommitPreview(sub, {}), code("hidden_staged_files"), "a.txt is staged outside sub/");
  sh(dir, "restore", "--staged", "a.txt");
  assert.deepEqual((await gitCommitPreview(sub, {})).files, [{ path: "inside.txt", status: "A" }]);

  // Whole folder names decide: sub-evil/ is outside sub/, a name that only starts with two dots is inside.
  await mkdir(join(dir, "sub", "..notes"));
  await writeFile(join(dir, "sub", "..notes", "todo.txt"), "in\n");
  sh(dir, "add", "sub/..notes/todo.txt");
  assert.deepEqual((await gitCommitPreview(sub, {})).files.map((file) => file.path).sort(), ["..notes/todo.txt", "inside.txt"]);
  await mkdir(join(dir, "sub-evil"));
  await writeFile(join(dir, "sub-evil", "x.txt"), "out\n");
  sh(dir, "add", "sub-evil/x.txt");
  await assert.rejects(gitCommitPreview(sub, {}), code("hidden_staged_files"));
});

test("partial hunk staging refuses splits Git cannot represent and leaves mode changes out", async (t) => {
  const { dir, scope } = await repo(t);
  await writeFile(join(dir, "end.txt"), "a\nb");
  await writeFile(join(dir, "del.txt"), "1\n2\n3\n4\n");
  await writeFile(join(dir, "m.sh"), Array.from({ length: 12 }, (_, i) => `l${i}`).join("\n") + "\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-q", "-m", "base");

  await writeFile(join(dir, "end.txt"), "a\nc");
  let diff = await gitDiff(scope, "end.txt", false);
  await assert.rejects(gitStageHunks(scope, { path: "end.txt", staged: false, diffHash: diff.hash, hunks: [{ index: 0, lines: [1] }] }),
    (error) => error.code === "patch_failed" && /no newline/.test(error.message));
  await gitStageHunks(scope, { path: "end.txt", staged: false, diffHash: diff.hash, hunks: [{ index: 0 }] });
  assert.equal(sh(dir, "show", ":end.txt"), "a\nc", "the whole hunk still stages");

  await rm(join(dir, "del.txt"));
  diff = await gitDiff(scope, "del.txt", false);
  await assert.rejects(gitStageHunks(scope, { path: "del.txt", staged: false, diffHash: diff.hash, hunks: [{ index: 0, lines: [0, 1] }] }),
    (error) => error.code === "patch_failed" && /as a whole/.test(error.message));

  await chmod(join(dir, "m.sh"), 0o755);
  const changed = Array.from({ length: 12 }, (_, i) => i === 0 ? "first" : i === 11 ? "last" : `l${i}`).join("\n") + "\n";
  await writeFile(join(dir, "m.sh"), changed);
  diff = await gitDiff(scope, "m.sh", false);
  await gitStageHunks(scope, { path: "m.sh", staged: false, diffHash: diff.hash, hunks: [{ index: 0 }] });
  assert.doesNotMatch(sh(dir, "diff", "--cached", "--summary", "--", "m.sh"), /mode change/, "a part leaves the mode change out");
  assert.match(sh(dir, "diff", "--cached", "--", "m.sh"), /\+first/);
});
