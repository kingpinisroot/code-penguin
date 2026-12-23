import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseConfigList, serializeConfig } from "../../src/sandbox/git-metadata.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";
import { clearGitIdentityCache } from "../../src/tools/git-identity.ts";

const hostEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const host = (cwd, ...args) => execFileSync("git", args, { cwd, env: hostEnv, encoding: "utf8" }).trim();

async function setup(t) {
  const temp = await mkdtemp(join(tmpdir(), "penguin-git-protect-"));
  const workspace = join(temp, "project");
  const home = join(temp, "home");
  await mkdir(workspace);
  await mkdir(home);
  await writeFile(join(home, ".gitconfig"), "[user]\n\tname = Pen Guin\n\temail = pen@example.invalid\n");
  const saved = process.env.HOME;
  process.env.HOME = home;
  clearGitIdentityCache();
  t.after(async () => {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    clearGitIdentityCache();
    await rm(temp, { recursive: true, force: true });
  });
  host(workspace, "init", "-q", "-b", "main");
  host(workspace, "remote", "add", "origin", "https://someone:ghp_fakefakefakefakefakefake1234@github.com/o/r.git");
  host(workspace, "config", "core.sshCommand", "touch /tmp/never");
  host(workspace, "config", "branch.main.remote", "origin");
  host(workspace, "config", "branch.main.merge", "refs/heads/main");
  // A harmless hook the user installed: it still runs inside the sandbox.
  await writeFile(join(workspace, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho ran > .hook-ran\n");
  await chmod(join(workspace, ".git", "hooks", "pre-commit"), 0o755);
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  const diagnostic = await sandbox.diagnose();
  if (diagnostic.status !== "available") t.skip(`Bubblewrap unavailable: ${diagnostic.detail}`);
  return { workspace, sandbox };
}

const run = async (context, command) => bash({ command }, context);

test("a sandboxed shell can commit but cannot change what Git runs or where it connects", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  const before = await readFile(join(workspace, ".git", "config"), "utf8");

  const seen = await run(context, "cat .git/config");
  assert.equal(seen.exitCode, 0, seen.stderr);
  assert.doesNotMatch(seen.stdout, /sshcommand|ghp_fake|someone/i, "programs and credentials are left out");
  assert.match(seen.stdout, /url = "https:\/\/github\.com\/o\/r\.git"/, "the remote stays, without credentials");
  assert.match(seen.stdout, /merge = "refs\/heads\/main"/);

  for (const command of ["git config core.sshCommand 'touch /tmp/x'", "echo '[alias]' >> .git/config",
    "echo 'exit 0' > .git/hooks/post-commit", "rm .git/hooks/pre-commit", "mv .git/config .git/config.bak",
    "echo '* filter=x' > .git/info/attributes", "rm -r .git/info"]) {
    const result = await run(context, command);
    assert.notEqual(result.exitCode, 0, `${command} must fail`);
  }

  const committed = await run(context, "echo hi > a.txt && git add a.txt && git commit -q -m first && git log -1 --format=%an && cat .hook-ran");
  assert.equal(committed.exitCode, 0, committed.stderr);
  assert.equal(committed.stdout.trim(), "Pen Guin\nran", "the commit works and the user's hook ran");
  assert.equal(await readFile(join(workspace, ".git", "config"), "utf8"), before, "the real config is untouched");
  assert.equal(host(workspace, "log", "-1", "--format=%s"), "first");
});

test("a hooks folder inside the project stays usable and read-only", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  await mkdir(join(workspace, ".husky"));
  await writeFile(join(workspace, ".husky", "pre-commit"), "#!/bin/sh\necho husky > .husky-ran\n");
  await chmod(join(workspace, ".husky", "pre-commit"), 0o755);
  host(workspace, "config", "core.hooksPath", ".husky");
  const edit = await run(context, "echo 'exit 0' > .husky/pre-commit");
  assert.notEqual(edit.exitCode, 0);
  const committed = await run(context, "echo hi > a.txt && git add a.txt && git commit -q -m first && cat .husky-ran");
  assert.equal(committed.exitCode, 0, committed.stderr);
  assert.equal(committed.stdout.trim(), "husky");
});

test("config entries round-trip through the sanitized INI text", () => {
  const entries = parseConfigList('remote.my "odd".url\nhttps://x/y\0branch.feature/a.merge\nrefs/heads/feature/a\0core.filemode\ntrue\0');
  const text = serializeConfig(entries);
  assert.match(text, /\[remote "my \\"odd\\""\]\n\turl = "https:\/\/x\/y"/);
  assert.match(text, /\[branch "feature\/a"\]\n\tmerge = "refs\/heads\/feature\/a"/);
  assert.match(text, /\[core\]\n\tfilemode = "true"/);
});

test("a linked Git info folder stops the sandboxed command", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  await rm(join(workspace, ".git", "info"), { recursive: true, force: true });
  await mkdir(join(workspace, "elsewhere"));
  await symlink(join(workspace, "elsewhere"), join(workspace, ".git", "info"));
  await assert.rejects(run(context, "echo hi"), /is a link and cannot be protected: \.git\/info/);
});

test("the Git folder cannot be renamed or replaced to plant a hook", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  const attack = await run(context, "mv .git .git-real && cp -a .git-real .git && echo 'touch PWNED' > .git/hooks/pre-commit");
  assert.notEqual(attack.exitCode, 0, "renaming the Git folder must fail");
  assert.equal(host(workspace, "rev-parse", "--git-dir"), ".git");
  await assert.rejects(readFile(join(workspace, ".git-real", "HEAD")), { code: "ENOENT" });
  assert.match(await readFile(join(workspace, ".git", "hooks", "pre-commit"), "utf8"), /hook-ran/, "the user's hook is untouched");
});

test("config files Git reads later cannot be created during a command", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  host(workspace, "config", "extensions.worktreeConfig", "true");
  const attack = await run(context, "printf '[core]\\n\\thooksPath = evil\\n' > .git/config.worktree");
  assert.notEqual(attack.exitCode, 0);
  assert.equal(await readFile(join(workspace, ".git", "config.worktree"), "utf8"), "", "only an empty placeholder remains");
  assert.throws(() => host(workspace, "config", "--get", "core.hooksPath"), "no hooks path was set");
});

test("separate, bare and linked-worktree Git folders are protected too", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  const separate = join(workspace, "app");
  await mkdir(separate);
  host(separate, "init", "-q", "--separate-git-dir", join(workspace, "app-git"));
  host(workspace, "init", "-q", "--bare", "mirror.git");
  await writeFile(join(workspace, "a.txt"), "a\n");
  host(workspace, "add", "a.txt");
  host(workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "a");
  host(workspace, "worktree", "add", "-q", "--relative-paths", "-b", "side", join(workspace, "side"));
  for (const command of ["echo x > app-git/hooks/post-checkout", "echo 'gitdir: /tmp/evil' > app/.git",
    "echo x > mirror.git/hooks/post-receive", "echo /tmp/evil > .git/worktrees/side/commondir",
    "echo x > .git/worktrees/side/config.worktree"]) {
    const result = await run(context, command);
    assert.notEqual(result.exitCode, 0, `${command} must fail`);
  }
  const committed = await run(context, "cd side && echo b > b.txt && git add b.txt && git commit -q -m b && git log -1 --format=%s");
  assert.equal(committed.exitCode, 0, committed.stderr);
  assert.equal(committed.stdout.trim(), "b", "a linked worktree still commits");
});

test("a linked .git stops the sandboxed command", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  await mkdir(join(workspace, "sub"));
  await symlink(join(workspace, ".git"), join(workspace, "sub", ".git"));
  await assert.rejects(run(context, "echo hi"), /link and cannot be protected: sub\/\.git/);
});

test("a linked worktree outside the repository can commit in the sandbox with the same protection", async (t) => {
  const main = await setup(t);
  await writeFile(join(main.workspace, "a.txt"), "a\n");
  host(main.workspace, "add", "a.txt");
  host(main.workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "first");
  const parent = await mkdtemp(join(tmpdir(), "penguin-linked-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const chat = join(parent, "chat");
  const other = join(parent, "other");
  host(main.workspace, "worktree", "add", "-q", "-b", "penguin/chat", chat);
  host(main.workspace, "worktree", "add", "-q", "-b", "penguin/other", other);
  const sandbox = new SandboxManager("workspace-write", [], chat);
  const context = { workspace: chat, sandbox };

  const committed = await run(context, "echo b > b.txt && git add b.txt && git commit -q -m b && git log -1 --format='%s %an' && git status --short");
  assert.equal(committed.exitCode, 0, committed.stderr);
  assert.equal(committed.stdout.trim(), "b Pen Guin\n?? .hook-ran", "the commit works with the user's identity; only the hook's file is new");
  assert.equal(host(main.workspace, "log", "-1", "--format=%s", "penguin/chat"), "b");
  assert.equal(await readFile(join(chat, ".hook-ran"), "utf8"), "ran\n", "the repository's hook ran");

  const gitDir = host(main.workspace, "rev-parse", "--path-format=absolute", "--git-common-dir");
  for (const command of ["git config core.sshCommand 'touch /tmp/x'", `echo x > ${gitDir}/hooks/post-commit`,
    "echo 'gitdir: /tmp/evil' > .git", `echo x > ${gitDir}/worktrees/chat/commondir`, `ls ${gitDir}/worktrees/other`,
    `cat ${main.workspace}/a.txt`, `mv ${gitDir} ${gitDir}-moved`]) {
    const result = await run(context, command);
    assert.notEqual(result.exitCode, 0, `${command} must fail`);
  }
  // The main checkout's branch and staging area, the reflogs and the object store cannot be redirected.
  for (const command of [`echo 'ref: refs/heads/penguin/chat' > ${gitDir}/HEAD`, `echo planted > ${gitDir}/index`,
    `mv ${gitDir}/objects ${gitDir}/objects-old`, `mv ${gitDir}/refs ${gitDir}/refs-old`]) {
    const result = await run(context, command);
    assert.notEqual(result.exitCode, 0, `${command} must fail`);
  }
  assert.equal(host(main.workspace, "branch", "--show-current"), "main");
  assert.equal(host(main.workspace, "status", "--porcelain").includes("a.txt"), false, "the main index is intact");
  const logs = await run(context, `rm -rf ${gitDir}/logs/* && ln -s /tmp ${gitDir}/logs/HEAD && echo planted`);
  assert.equal(logs.stdout.trim(), "planted", "reflogs are a scratch folder inside the sandbox");
  assert.ok((await readFile(join(gitDir, "logs", "HEAD"), "utf8")).length > 0, "the real reflog is untouched");
  // Use a non-hex name so a random commit hash can never pre-create this fanout folder.
  const planted = await run(context, `ln -sT /tmp ${gitDir}/objects/zz && echo planted`);
  assert.equal(planted.exitCode, 0, "a link can be written once ...");
  await assert.rejects(run(context, "echo next"), /is a link and cannot be protected: .*objects\/zz/, "... and stops the next command");
  await rm(join(gitDir, "objects", "zz"));

  const seen = await run(context, `cat ${gitDir}/config`);
  assert.doesNotMatch(seen.stdout, /sshcommand|ghp_fake/i, "the shared config is sanitized");
  assert.match(await readFile(join(gitDir, "config"), "utf8"), /sshCommand/, "the real config is untouched");
});
