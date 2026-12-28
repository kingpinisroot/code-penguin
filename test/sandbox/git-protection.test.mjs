import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";

import { clearGitExecutionCache, gitExecution, gitExecutionPaths } from "../../src/sandbox/git-execution.ts";
import { nativeFsSync } from "../../src/sandbox/native-fs.ts";
import { parseConfigList, serializeConfig } from "../../src/sandbox/git-metadata.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";
import { clearGitIdentityCache } from "../../src/tools/git-identity.ts";
import { currentOutcome } from "../fixtures/scan-compare.mjs";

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
  clearGitExecutionCache();
  t.after(async () => {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    clearGitIdentityCache();
    clearGitExecutionCache();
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
  return { workspace, sandbox, home };
}

const run = async (context, command) => bash({ command }, context);

for (const swap of [false, true]) {
  test(`a fake origin with a ${swap ? "directory swap" : "static symlink"} cannot uncover a denied hard link`, async (t) => {
    const main = await setup(t);
    host(main.workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
      "commit", "--allow-empty", "-qm", "base");
    const workspace = join(main.workspace, "../side");
    host(main.workspace, "worktree", "add", "-q", workspace);
    const context = { workspace, sandbox: new SandboxManager("workspace-write", [], workspace) };
    const origin = join(main.workspace, ".git/x");
    const fanout = join(origin, "objects/ab");
    const object = "c".repeat(38);
    const alias = `f/.git/objects/ab/${object}`;
    const prepare = await run(context, `
      set -eu
      git init -q f
      git -C f remote add origin '${origin}'
      mkdir -p f/.git/objects/ab '${origin}/objects'
      echo template > .env
      ln .env '${alias}'
      ${swap ? `mkdir '${fanout}'; echo other > '${fanout}/${object}'` : ""}
      ln -s '${workspace}/f/.git/objects/ab' '${swap ? `${fanout}-swap` : fanout}'
    `);
    assert.equal(prepare.exitCode, 0, prepare.stderr);
    await writeFile(join(workspace, ".env"), "private dummy contents");
    // Interleave the reviewer's swap at the old realpath/lstat boundary, without relying on scheduling.
    const fs = nativeFsSync.promises;
    const realpath = fs.realpath;
    let inspected = false;
    t.mock.method(fs, "realpath", async (file, ...args) => {
      const result = await realpath(file, ...args);
      if (String(file) === join(fanout, object)) {
        inspected = true;
        if (swap) {
          await fs.rename(fanout, `${fanout}-old`);
          await fs.rename(`${fanout}-swap`, fanout);
        }
      }
      return result;
    });
    const read = await run(context, `cat .env '${alias}' 2>/dev/null || :`);
    assert.equal(read.exitCode, 0, read.stderr);
    assert.equal(read.stdout, "");
    assert.equal(inspected, false, "sandbox setup must never consult the claimed origin");
    assert.doesNotMatch(read.stderr, /git clone --no-hardlinks/);
    assert.doesNotMatch(read.stderr, /private dummy|template|other/);
  });
}

test("externally linked dependencies do not hide history beside one unreachable shared object", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  host(workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
    "commit", "--allow-empty", "-qm", "base");
  await writeFile(join(workspace, "unused"), "unreachable");
  const hash = host(workspace, "hash-object", "-w", "unused");
  const object = join(".git/objects", hash.slice(0, 2), hash.slice(2));
  await link(join(workspace, object), join(workspace, "../shared"));
  const deps = join(workspace, "node_modules");
  await mkdir(deps);
  for (let i = 0; i < 1_001; i++) {
    const external = join(workspace, `../dep${i}`);
    nativeFsSync.writeFileSync(external, "dummy");
    nativeFsSync.linkSync(external, join(deps, `dep${i}`));
  }
  const result = await run(context, `
    set -eu
    test ! -s '${object}'
    test ! -s node_modules/dep1000
    git log -1 --format=%s
    echo persisted | git hash-object -w --stdin
  `);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stderr, "");
  const [subject, written] = result.stdout.trim().split("\n");
  assert.equal(subject, "base");
  assert.equal(host(workspace, "cat-file", "blob", written), "persisted");
});

test("the recovery hint identifies only the affected checkout, including from a subdirectory", async (t) => {
  const { workspace } = await setup(t);
  host(workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
    "commit", "--allow-empty", "-qm", "parent");
  const source = join(workspace, "../external-source");
  host(workspace, "clone", "-q", "--no-hardlinks", workspace, source);
  for (const name of ["nested repo", "sibling"]) host(workspace, "clone", "-q", source, name);
  await mkdir(join(workspace, "nested repo/src"));
  host(workspace, "clone", "-q", "--no-hardlinks", source, "nested repo/independent");
  for (const mode of ["workspace-write", "read-only"]) {
    const context = { workspace, sandbox: new SandboxManager(mode, [], workspace) };
    for (const cwd of [".", "nested repo/independent"]) {
      const parent = await bash({ command: "git log -1 --format=%s", cwd }, context);
      assert.equal(parent.exitCode, 0, parent.stderr);
      assert.equal(parent.stdout.trim(), "parent");
      assert.equal(parent.stderr, "");
      const unrelated = await bash({ command: "exit 1", cwd }, context);
      assert.equal(unrelated.exitCode, 1);
      assert.equal(unrelated.stderr, "");
    }
    const nested = await bash({ command: "git log -1 --format=%s", cwd: "nested repo/src" }, context);
    assert.notEqual(nested.exitCode, 0);
    assert.match(nested.stderr, /\/workspace\/nested repo/);
    assert.match(nested.stderr, /git clone --no-hardlinks/);
    assert.doesNotMatch(nested.stderr, /sibling|external-source|nested repo\/src|parent/);
  }
});

test("the recovery hint follows a submodule's .git file to its store", async (t) => {
  const { workspace } = await setup(t);
  const identity = ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const source = join(workspace, "../library");
  host(workspace, "init", "-q", source);
  host(source, ...identity, "commit", "--allow-empty", "-qm", "library");
  host(workspace, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "module");
  const store = join(workspace, ".git/modules/module/objects");
  const hash = host(join(workspace, "module"), "rev-parse", "HEAD");
  await link(join(store, hash.slice(0, 2), hash.slice(2)), join(workspace, "../shared-object"));
  await mkdir(join(workspace, "module/src"));
  for (const mode of ["workspace-write", "read-only"]) {
    const context = { workspace, sandbox: new SandboxManager(mode, [], workspace) };
    const result = await bash({ command: "git log -1 --format=%s", cwd: "module/src" }, context);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /in "\/workspace\/module" may be unavailable/);
    assert.match(result.stderr, /git clone --no-hardlinks/);
  }
});

test("a large local clone runs ordinary commands with a read-only hidden object store; --no-hardlinks restores Git", async (t) => {
  const { workspace: origin } = await setup(t);
  const parent = join(origin, "../projects");
  await mkdir(parent);
  const workspace = join(parent, "clone");
  const objects = join(workspace, ".git/objects");
  for (let i = 0; i < 4_100; i++) nativeFsSync.writeFileSync(join(origin, `file${i}`), `fixture ${i}`);
  host(origin, "add", ".");
  host(origin, "-c", "gc.auto=0", "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
    "commit", "-qm", "dummy history");
  host(origin, "clone", "-q", origin, workspace);
  // Mixed fanouts defeat folding that requires every file in a directory to be masked.
  let shared = 0;
  for (const name of nativeFsSync.readdirSync(objects).filter((name) => /^[a-f0-9]{2}$/.test(name))) {
    const folder = join(objects, name);
    for (const file of nativeFsSync.readdirSync(folder)) if (nativeFsSync.statSync(join(folder, file)).nlink > 1) shared++;
    await writeFile(join(folder, "local"), "private to clone");
  }
  assert.ok(shared > 4_000, `${shared} shared objects`);
  await writeFile(join(objects, ".env"), "dummy contents");
  await link(join(objects, ".env"), join(workspace, "alias"));
  for (const mode of ["workspace-write", "read-only"]) {
    const { args, pinned, error } = await currentOutcome(workspace, { mode });
    assert.ok(args, error);
    assert.ok(args.length < 500 && pinned.length < 32, `${args.length} arguments, ${pinned.length} descriptors`);
    const store = "/workspace/.git/objects";
    assert.deepEqual(args.slice(-9), ["--tmpfs", store, "--remount-ro", store, "--remount-ro", "/", "--chdir", "/workspace", "--"]);
    const sandbox = new SandboxManager(mode, [], workspace, [], "blocked", undefined, false, [], [parent]);
    const result = await run({ workspace, sandbox }, `
      set -eu
      cat file0
      for root in /workspace '${workspace}'; do
        test ! -s "$root/alias"
        test -z "$(ls -A "$root/.git/objects")"
        if touch "$root/.git/objects/new" 2>/dev/null; then exit 13; fi
      done
      if echo new | git hash-object -w --stdin >/dev/null 2>&1; then exit 14; fi
    `);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "fixture 0");
    assert.match(result.stderr, /hard[- ]link/i);
    assert.match(result.stderr, /git history/i);
    assert.match(result.stderr, /git clone --no-hardlinks/);
    assert.doesNotMatch(result.stderr, /dummy|fixture|private to clone/);
    const log = await run({ workspace, sandbox }, "git log -1 --format=%s");
    assert.notEqual(log.exitCode, 0);
    assert.match(log.stderr, /git clone --no-hardlinks/);
    const inside = await bash({ command: "pwd && test -z \"$(ls -A)\" && ! touch new", cwd: ".git/objects/pack" },
      { workspace, sandbox });
    assert.equal(inside.exitCode, 0, inside.stderr);
    assert.equal(inside.stdout.trim(), "/workspace/.git/objects/pack");
  }
  const restored = join(parent, "restored");
  host(origin, "clone", "--no-hardlinks", "-q", origin, restored);
  const log = await run({ workspace: restored }, "git log -1 --format=%s && echo new | git hash-object -w --stdin");
  assert.equal(log.exitCode, 0, log.stderr);
  assert.equal(log.stderr, "");
  const [subject, hash] = log.stdout.trim().split("\n");
  assert.equal(subject, "dummy history");
  assert.equal(host(restored, "cat-file", "blob", hash), "new");
});

test("a linked Git directory containing the checkout cannot expose a second view of a masked file", async (t) => {
  const main = await setup(t);
  host(main.workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
    "commit", "--allow-empty", "-qm", "base");
  const workspace = join(main.workspace, ".git/side");
  host(main.workspace, "worktree", "add", "-q", workspace);
  const denied = join(main.workspace, ".git/objects/private");
  await writeFile(denied, "dummy");
  await writeFile(join(workspace, ".env"), "dummy");
  await link(join(workspace, ".env"), join(workspace, "alias"));
  const sandbox = new SandboxManager("workspace-write", [denied], workspace);
  const result = await run({ workspace, sandbox }, `
    set -eu
    git log -1 --format=%s
    for file in .env alias '${workspace}/.env' '${workspace}/alias' '${denied}'; do test ! -s "$file"; done
  `);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), "base");
  assert.equal(result.stderr, "");
});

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

test("the first command in a fresh linked worktree works in read-only mode and leaves nothing behind", async (t) => {
  const main = await setup(t);
  host(main.workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
    "commit", "--allow-empty", "-qm", "base");
  // The setup's own check has already run once in there; nothing of it may be needed.
  const common = join(main.workspace, ".git");
  for (const [name, missing] of [["fresh", []], ["bare-bones", ["hooks", "info", "logs", "config.worktree"]]]) {
    const workspace = join(main.workspace, "..", name);
    host(main.workspace, "worktree", "add", "-q", workspace);
    const admin = join(common, "worktrees", name);
    for (const entry of missing) for (const folder of [common, admin]) await rm(join(folder, entry), { recursive: true, force: true });
    const before = [nativeFsSync.readdirSync(common), nativeFsSync.readdirSync(admin)];
    const sandbox = new SandboxManager("read-only", [], workspace);
    const result = await run({ workspace, sandbox }, `git log --format=%s; git status --porcelain; git config --list; ! touch file '${admin}/x' '${common}/x' 2>/dev/null`);
    assert.equal(result.exitCode, 0, `${name}: ${result.stderr}`);
    assert.match(result.stdout, /^base\n/);
    assert.doesNotMatch(result.stdout, /ghp_|sshcommand/i, "the configuration is still a sanitized copy");
    assert.deepEqual([nativeFsSync.readdirSync(common), nativeFsSync.readdirSync(admin)], before);
  }
});

test("worktrees are never removed or pruned halfway from inside the sandbox", async (t) => {
  const main = await setup(t);
  host(main.workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
    "commit", "--allow-empty", "-qm", "base");
  // One worktree a command made in the project, two the user made in there, and one that is a project itself.
  const made = await run(main, "git worktree add -q -b inside nested/inside && cp -r .git/hooks /tmp/x");
  assert.equal(made.exitCode, 0, made.stderr);
  host(main.workspace, "worktree", "add", "-q", "-b", "absolute", join(main.workspace, "absolute"));
  host(main.workspace, "worktree", "add", "-q", "-b", "relative", "--relative-paths", join(main.workspace, "relative"));
  const chat = join(main.workspace, "../chat");
  host(main.workspace, "worktree", "add", "-q", "-b", "chat", chat);
  const worktrees = [["nested/inside", main], ["absolute", main], ["relative", main], [".", { workspace: chat, sandbox: new SandboxManager("workspace-write", [], chat) }]];
  const admin = join(main.workspace, ".git/worktrees");
  const state = () => ["inside", "absolute", "relative", "chat"].map((name) => ["HEAD", "commondir", "gitdir", "index"]
    .map((file) => nativeFsSync.readFileSync(join(admin, name, file), "latin1")));
  for (const [name, context] of worktrees) await writeFile(join(context.workspace, name, "work.txt"), "unsaved work\n");
  const before = state();
  for (const [name, context] of worktrees) {
    const visible = join("/workspace", name);
    for (const command of [`git worktree remove '${name}'`, `git worktree remove -f -f '${visible}'`, `git worktree move '${name}' elsewhere`,
      `git worktree remove -f -f '${name.split("/").at(-1)}'`]) {
      const result = await run(context, command);
      assert.notEqual(result.exitCode, 0, command);
      assert.doesNotMatch(result.stderr, /busy/, command);
      assert.equal(await readFile(join(context.workspace, name, "work.txt"), "utf8"), "unsaved work\n", command);
    }
    const cleaned = await run(context, "git worktree prune --expire=now && git gc -q --prune=now");
    assert.equal(cleaned.exitCode, 0, cleaned.stderr);
    assert.deepEqual(state(), before, `${name}: no administrative file is lost`);
    // Its .git file names a host path that the sandbox does not have.
    if (name === "absolute") continue;
    const used = await run(context, `cd '${visible}' && git status --porcelain && git add work.txt && git commit -qm 'in ${name}' && git switch -q -c 'new-${name.length}' && git log --format=%s -1`);
    assert.equal(used.exitCode, 0, used.stderr);
    assert.match(used.stdout, new RegExp(`\\?\\? work\\.txt\\n(?:.*\\n)*in ${name.replace(".", "\\.")}\\n$`));
    before.splice(0, before.length, ...state());
  }
  const refused = await run(main, "git worktree remove nested/inside");
  assert.match(refused.stderr, /\/worktrees-are-managed-outside-the-sandbox\/nested\/inside/);
  // Outside, and for a worktree that was only made during the command, everything works as usual.
  host(main.workspace, "worktree", "remove", "--force", join(main.workspace, "relative"));
  const temporary = await run(main, "git worktree add -q --detach temporary && git worktree remove temporary && ! test -e temporary");
  assert.equal(temporary.exitCode, 0, temporary.stderr);
});

test("linked Git mounts and a second view of a worktree preserve read-root deny masks", async (t) => {
  const main = await setup(t);
  host(main.workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid",
    "commit", "--allow-empty", "-qm", "base");
  const parent = await mkdtemp(join(tmpdir(), "penguin-linked-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const workspace = join(parent, "chat");
  host(main.workspace, "worktree", "add", "-q", "-b", "side", workspace);
  const secret = join(main.workspace, ".git", "objects", "private");
  const config = join(main.workspace, ".git", "config.worktree");
  const state = join(main.workspace, ".git", "state");
  const plugin = join(state, "plugins", "demo");
  await mkdir(plugin, { recursive: true });
  await writeFile(join(plugin, "SKILL.md"), "visible");
  await writeFile(join(state, "registry.json"), "dummy");
  await writeFile(secret, "dummy");
  await rm(config, { force: true }); // setup's diagnostic can leave a read-only placeholder.
  await writeFile(config, "[user]\nname = Dummy\n");
  await writeFile(join(workspace, ".env"), "dummy");
  await link(join(workspace, ".env"), join(workspace, "alias"));
  const sandbox = new SandboxManager("workspace-write", [secret, config], workspace, [], "blocked", state, false, [],
    [main.workspace, parent], undefined, [plugin]);
  const result = await run({ workspace, sandbox }, `
    set -eu
    git log -1 --format=%s
    test "$(cat '${plugin}/SKILL.md')" = visible
    status=0
    for file in '${secret}' '${config}' '${state}/registry.json' .env alias '${workspace}/.env' '${workspace}/alias'; do
      test ! -s "$file" || { echo "unexpectedly visible: $file" >&2; status=1; }
    done
    exit "$status"`);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), "base");
});

const PROTECTED = /Git metadata is protected|Git runs the hooks|part of the repository's Git configuration/;

test("file tools and external edits cannot write Git metadata, however the folder is laid out", async (t) => {
  const { workspace, sandbox } = await setup(t);
  await mkdir(join(workspace, "app"));
  host(join(workspace, "app"), "init", "-q", "--separate-git-dir", join(workspace, "app-git"));
  host(workspace, "init", "-q", "--bare", "mirror.git");
  await writeFile(join(workspace, "a.txt"), "a\n");
  host(workspace, "add", "a.txt");
  host(workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "a");
  host(workspace, "worktree", "add", "-q", "-b", "side", join(workspace, "side"));
  await symlink(".git/hooks", join(workspace, "linked-hooks"));
  await symlink("mirror.git", join(workspace, "linked-repo"));
  // Half of a repository: an agent could add the missing part.
  await mkdir(join(workspace, "half", "objects"), { recursive: true });
  await mkdir(join(workspace, "half", "refs"));
  for (const file of [".git", ".git/config", ".git/hooks/pre-commit", ".git/info/attributes", ".git/HEAD", ".git/worktrees/side/commondir",
    ".GIT/hooks/pre-commit", "new/.git", "new/.git/hooks/post-checkout", "app/.git", "app-git/hooks/post-checkout", "app-git/config",
    "mirror.git/hooks/post-receive", "mirror.git/description", "side/.git", "linked-hooks/pre-commit", "linked-repo/config", "half/HEAD"]) {
    assert.throws(() => sandbox.validateWritePath(join(workspace, file)), PROTECTED, file);
  }
  for (const file of ["a.txt", "side/a.txt", "app/src/main.ts", "new/HEAD", "docs/hooks/pre-commit", ".github/workflows/ci.yml", ".gitignore", "half/readme"]) {
    assert.doesNotThrow(() => sandbox.validateWritePath(join(workspace, file)), file);
  }
  // A command may start in these places and a runtime may read them: the shell protects them itself.
  assert.doesNotThrow(() => sandbox.validateWorkspacePath(join(workspace, ".git", "hooks")));
  // Full Access has no such boundary.
  assert.doesNotThrow(() => new SandboxManager("off", [], workspace).validateWritePath(join(workspace, ".git", "hooks", "pre-commit")));
});

test("the hooks folder Git really uses is protected for file tools and commands", async (t) => {
  const context = await setup(t);
  const { workspace, sandbox, home } = context;
  const refused = (file) => assert.throws(() => sandbox.validateWritePath(join(workspace, file)), /Git runs the hooks/, file);
  const allowed = (file) => assert.doesNotThrow(() => sandbox.validateWritePath(join(workspace, file)), file);
  allowed(".husky/pre-commit");
  assert.equal(gitExecution(workspace).hooks.scope, undefined);

  // Husky 9: Git runs generated wrappers, which run the project's scripts one level up.
  await mkdir(join(workspace, ".husky", "_"), { recursive: true });
  await writeFile(join(workspace, ".husky", "pre-commit"), "true\n");
  await writeFile(join(workspace, ".husky", ".env"), "HIDDEN_VALUE=1\n");
  await symlink(".husky", join(workspace, "husky-link"));
  host(workspace, "config", "core.hooksPath", ".husky/_");
  clearGitExecutionCache();
  assert.equal(gitExecution(workspace).hooks.scope, "local");
  for (const file of [".husky/_/pre-commit", ".husky/pre-commit", ".husky/new-hook", "husky-link/pre-commit"]) refused(file);
  allowed("src/.husky/pre-commit");
  assert.deepEqual(gitExecutionPaths(workspace), [join(workspace, ".husky")]);
  const edit = await run(context, "echo evil > .husky/pre-commit");
  assert.notEqual(edit.exitCode, 0, "the scripts behind the wrappers are read-only");
  const hidden = await run(context, "cat .husky/.env; ls .husky");
  assert.doesNotMatch(hidden.stdout, /HIDDEN_VALUE/, "a denied file stays hidden in the read-only folder");

  // The same from the user's own configuration, for this repository and one inside it.
  host(workspace, "config", "--unset", "core.hooksPath");
  await writeFile(join(home, ".gitconfig"), "[user]\n\tname = Pen Guin\n\temail = pen@example.invalid\n[core]\n\thooksPath = .githooks\n");
  await mkdir(join(workspace, "nested"));
  host(join(workspace, "nested"), "init", "-q");
  clearGitExecutionCache();
  assert.equal(gitExecution(workspace).hooks.scope, "global");
  refused(".githooks/pre-commit");
  refused("nested/.githooks/pre-commit");
  allowed(".husky/pre-commit");
  for (const folder of [".githooks", "nested/.githooks"]) {
    const planted = await run(context, `mkdir -p ${folder}; echo x > ${folder}/pre-commit`);
    assert.notEqual(planted.exitCode, 0, folder);
  }

  // A project that is only a folder of a repository.
  await mkdir(join(workspace, "packages", "a", "hooks"), { recursive: true });
  host(workspace, "config", "core.hooksPath", "packages/a/hooks");
  clearGitExecutionCache();
  const inner = new SandboxManager("workspace-write", [], join(workspace, "packages", "a"));
  assert.throws(() => inner.validateWritePath(join(workspace, "packages", "a", "hooks", "pre-commit")), /Git runs the hooks/);
  const planted = await run({ workspace: join(workspace, "packages", "a"), sandbox: inner }, "echo x > ok.txt && echo x > hooks/pre-commit");
  assert.notEqual(planted.exitCode, 0);
  assert.equal(await readFile(join(workspace, "packages", "a", "ok.txt"), "utf8"), "x\n");
  // The hooks folder itself opened as the project: nothing in it may change.
  const hooks = new SandboxManager("workspace-write", [], join(workspace, "packages", "a", "hooks"));
  assert.throws(() => hooks.validateWritePath(join(workspace, "packages", "a", "hooks", "pre-commit")), /Git runs the hooks/);
  assert.notEqual((await run({ workspace: join(workspace, "packages", "a", "hooks"), sandbox: hooks }, "echo x > pre-commit")).exitCode, 0);
});

test("a project file the Git configuration includes is protected like the configuration", async (t) => {
  const context = await setup(t);
  const { workspace, sandbox } = context;
  host(workspace, "config", "include.path", "../team.gitconfig");
  host(workspace, "config", "includeIf.onbranch:main.path", "../later.gitconfig");
  await writeFile(join(workspace, "team.gitconfig"), "[pull]\n\trebase = true\n");
  clearGitExecutionCache();
  for (const file of ["team.gitconfig", "later.gitconfig"]) {
    assert.throws(() => sandbox.validateWritePath(join(workspace, file)), /part of the repository's Git configuration/, file);
  }
  assert.deepEqual(gitExecutionPaths(workspace), ["team.gitconfig", "later.gitconfig"].map((file) => join(workspace, file)), "existing or not");
  const edit = await run(context, "printf '[core]\\n\\thooksPath = evil\\n' >> team.gitconfig");
  assert.notEqual(edit.exitCode, 0);
  assert.equal(await readFile(join(workspace, "team.gitconfig"), "utf8"), "[pull]\n\trebase = true\n");
});

test("nested repositories and submodules protect included config and its hooks in shell and Codex", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  for (const name of ["nested", "module"]) {
    const repo = join(workspace, name);
    host(workspace, "init", "-q", name);
    if (name === "module") {
      host(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base", "--allow-empty");
      host(workspace, "submodule", "add", "-q", "./module", "module");
      host(workspace, "submodule", "absorbgitdirs", "module");
    }
    host(repo, "config", "include.path", join(repo, "team.gitconfig"));
    await writeFile(join(repo, "team.gitconfig"), "[core]\n\thooksPath = scripts\n");
    await mkdir(join(repo, "scripts"));
  }
  host(join(workspace, "nested"), "config", "--add", "include.path", "extra.config");
  const extra = join(workspace, "nested", ".git", "extra.config");
  await writeFile(extra, "[pull]\n\trebase = true\n");
  const paths = gitExecutionPaths(workspace);
  assert.ok(paths.includes(extra));
  assert.notEqual((await run(context, "echo marker >> nested/.git/extra.config")).exitCode, 0);
  for (const name of ["nested", "module"]) {
    for (const file of ["team.gitconfig", "scripts/pre-commit"]) {
      const result = await run(context, `echo marker >> ${name}/${file}`);
      assert.notEqual(result.exitCode, 0, `${name}/${file}`);
      assert.ok(paths.includes(join(workspace, name, file.split("/")[0])), file);
    }
  }
});

test("relative global hooks stay protected in bare and separate Git directories", async (t) => {
  const context = await setup(t);
  const { workspace, home } = context;
  await writeFile(join(home, ".gitconfig"), "[core]\n\thooksPath = .githooks\n");
  host(workspace, "init", "--bare", "-q", "bare.git");
  host(workspace, "init", "--separate-git-dir", join(workspace, "app-git"), "-q", "app");
  for (const dir of ["bare.git", "app-git", "app"]) {
    await mkdir(join(workspace, dir, ".githooks"), { recursive: true });
    const result = await run(context, `echo marker > ${dir}/.githooks/pre-commit`);
    assert.notEqual(result.exitCode, 0, dir);
  }
});

test("pre-existing hard links cannot bypass Git config or hook mounts", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  const alias = join(workspace, "alias");
  // Ordinary hard-linked files inside the workspace remain usable.
  await writeFile(join(workspace, "a.txt"), "plain\n");
  await link(join(workspace, "a.txt"), join(workspace, "b.txt"));
  assert.equal((await run(context, "cat b.txt")).exitCode, 0);
  await rm(join(workspace, "a.txt"));
  await rm(join(workspace, "b.txt"));

  for (const file of ["config", "hooks/pre-commit"]) {
    const target = join(workspace, ".git", file);
    const original = await readFile(target);
    await link(target, alias);
    await assert.rejects(run(context, "echo marker >> alias"), /Git metadata .*multiple hard links/);
    assert.deepEqual(await readFile(target), original);
    await rm(alias);
  }

  // Included config and custom core.hooksPath (top-level and nested), plus a .git pointer file.
  await mkdir(join(workspace, ".husky", "_"), { recursive: true });
  await writeFile(join(workspace, ".husky", "pre-commit"), "#!/bin/sh\ntrue\n");
  host(workspace, "config", "core.hooksPath", ".husky/_");
  host(workspace, "config", "include.path", "../team.gitconfig");
  await writeFile(join(workspace, "team.gitconfig"), "[pull]\n\trebase = true\n");
  host(workspace, "init", "-q", "nested");
  const nested = join(workspace, "nested");
  host(nested, "config", "include.path", "../nested.gitconfig");
  await writeFile(join(nested, "nested.gitconfig"), "[core]\n\thooksPath = scripts\n");
  await mkdir(join(nested, "scripts"), { recursive: true });
  await writeFile(join(nested, "scripts", "pre-commit"), "#!/bin/sh\ntrue\n");
  host(workspace, "init", "--separate-git-dir", join(workspace, "sep-git"), "-q", "sep");
  clearGitExecutionCache();

  for (const rel of [".husky/pre-commit", "team.gitconfig", "nested/scripts/pre-commit", "nested/nested.gitconfig", "sep/.git"]) {
    const target = join(workspace, rel);
    const original = await readFile(target);
    await link(target, alias);
    await assert.rejects(run(context, "echo marker >> alias"), /Git metadata .*multiple hard links/, rel);
    assert.deepEqual(await readFile(target), original, rel);
    await rm(alias);
  }
});

test("gitExecutionPaths skips unreadable subdirectories and protects root hooks", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  await mkdir(join(workspace, ".husky", "_"), { recursive: true });
  host(workspace, "config", "core.hooksPath", ".husky/_");
  host(workspace, "config", "include.path", "../team.gitconfig");
  await writeFile(join(workspace, "team.gitconfig"), "[pull]\n\trebase = true\n");
  const secret = join(workspace, "secret");
  await mkdir(secret);
  await chmod(secret, 0o000);
  clearGitExecutionCache();

  let paths;
  try {
    paths = gitExecutionPaths(workspace);
  } finally {
    await chmod(secret, 0o700);
  }
  assert.ok(paths.includes(join(workspace, ".husky")));
  assert.ok(paths.includes(join(workspace, "team.gitconfig")));
  assert.throws(() => gitExecutionPaths(join(workspace, "missing")));

  // When the workspace itself lies inside core.hooksPath (e.g. "." or a subfolder under it), return the workspace root.
  host(workspace, "config", "core.hooksPath", ".");
  clearGitExecutionCache();
  assert.ok(gitExecutionPaths(workspace).includes(workspace));

  const sub = join(workspace, "sub");
  await mkdir(sub);
  assert.ok(gitExecutionPaths(sub).includes(sub));
});

test("a project with more than 150,000 files keeps its hooks, includes and nested repositories protected", async (t) => {
  const context = await setup(t);
  const { workspace } = context;
  const fill = async (folder, folders, files) => {
    const names = Array.from({ length: folders }, (_, index) => `${folder}/${index.toString(16).padStart(2, "0")}`);
    await Promise.all(names.map((name) => mkdir(join(workspace, name), { recursive: true })));
    execFileSync("xargs", ["-0", "-P4", "-n5000", "touch"], { cwd: workspace,
      input: names.flatMap((name) => Array.from({ length: files }, (_, index) => `${name}/${index}`)).join("\0") });
  };
  await fill("node_modules/large/lib", 152, 1000);
  await fill(".git/objects", 16, 10);
  await mkdir(join(workspace, ".husky", "_"), { recursive: true });
  host(workspace, "config", "core.hooksPath", ".husky/_");
  // Repositories a dependency tree can hold: a Git dependency, a bare one, and one below a folder that only looks like Git's.
  const dependency = join(workspace, "node_modules", "large", "vendor", "dependency");
  host(workspace, "init", "-q", dependency);
  host(dependency, "config", "include.path", "../team.gitconfig");
  await writeFile(join(dependency, "team.gitconfig"), "[core]\n\thooksPath = scripts\n");
  host(workspace, "init", "-q", "--bare", "node_modules/large/bare.git");
  const lookalike = join(workspace, "packages");
  await mkdir(join(lookalike, "refs"), { recursive: true });
  for (const file of ["HEAD", "config"]) await writeFile(join(lookalike, file), file === "HEAD" ? "ref: refs/heads/main\n" : "");
  host(workspace, "init", "-q", "packages/objects/app");
  host(join(lookalike, "objects", "app"), "config", "core.hooksPath", "hooks");
  clearGitExecutionCache();

  const listing = t.mock.method(nativeFsSync, "readdirSync");
  const paths = gitExecutionPaths(workspace);
  const listed = listing.mock.calls.map(({ arguments: [folder] }) => relative(workspace, folder));
  for (const file of [".husky", "node_modules/large/vendor/dependency/team.gitconfig", "node_modules/large/vendor/dependency/scripts",
    "node_modules/large/bare.git/hooks", "packages/objects/app/hooks"]) assert.ok(paths.includes(join(workspace, file)), file);
  assert.deepEqual(listed.filter((folder) => /(^|\/)\.git\/(objects|refs|logs)/.test(folder)), [], "Git's own data is not searched");

  // The answer is kept for a moment, until it is cleared.
  listing.mock.resetCalls();
  host(workspace, "init", "-q", "later");
  assert.equal(gitExecutionPaths(workspace), paths);
  assert.equal(listing.mock.callCount(), 0);
  clearGitExecutionCache();
  assert.ok(gitExecutionPaths(workspace).includes(join(workspace, "later", ".git", "hooks")));
  // Faster than the cleanup every test has.
  execFileSync("sh", ["-c", "ls -d large/lib/* | xargs -P4 -n40 rm -rf"], { cwd: join(workspace, "node_modules") });
});

test("partial Git fixtures allow ordinary files without permitting metadata creation", async (t) => {
  const context = await setup(t);
  const fixture = join(context.workspace, "fixtures");
  await mkdir(join(fixture, "objects"), { recursive: true });
  await mkdir(join(fixture, "refs"));
  await writeFile(join(fixture, "HEAD"), "fixture");
  assert.doesNotThrow(() => context.sandbox.validateWritePath(join(fixture, "readme.txt")));
  assert.equal((await run(context, "echo ok > fixtures/readme.txt")).exitCode, 0);
  host(context.workspace, "init", "--bare", "-q", "configless");
  await rm(join(context.workspace, "configless", "config"));
  assert.throws(() => context.sandbox.validateWritePath(join(context.workspace, "configless", "readme.txt")), PROTECTED);
  for (const file of ["config", "hooks/pre-commit", "HEAD"]) {
    assert.throws(() => context.sandbox.validateWritePath(join(fixture, file)), PROTECTED);
  }
});
