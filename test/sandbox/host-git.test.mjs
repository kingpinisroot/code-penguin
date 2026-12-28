// Git that Penguin itself runs outside the sandbox never takes the project folder for a repository by mistake.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { main } from "../../src/cli.ts";
import { gitDirectoryFor, gitStatus } from "../../src/desktop/git-read.ts";
import { gitCommit, gitPullRequest, gitStage } from "../../src/desktop/git-write.ts";
import { assertNotGitExecution, clearGitExecutionCache, gitExecutionPaths, readGitExecution, sandboxGitExecution } from "../../src/sandbox/git-execution.ts";
import { requireHostGit } from "../../src/sandbox/host-git.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";
import { clearGitIdentityCache, gitIdentity } from "../../src/tools/git-identity.ts";

const skip = process.platform !== "linux" || !fs.existsSync("/usr/bin/bwrap");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } }).trim();
const write = (file, text, mode) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
};
const present = (file) => !!fs.lstatSync(file, { throwIfNoEntry: false });
const refused = (code) => (error) => error.code === code || assert.fail(`expected ${code}, got ${error.code}: ${error.message}`);

function setup(t, settings = "") {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-host-git-")));
  const saved = { HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, PATH: process.env.PATH };
  process.env.HOME = path.join(temp, "home");
  process.env.XDG_RUNTIME_DIR = path.join(temp, "runtime");
  delete process.env.XDG_CONFIG_HOME;
  const forget = () => { clearGitIdentityCache(); clearGitExecutionCache(); };
  forget();
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    forget();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const workspace = path.join(temp, "project");
  fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { mode: 0o700 });
  fs.mkdirSync(workspace);
  write(path.join(process.env.HOME, ".gitconfig"), `[user]\n\tname = owner\n\temail = owner@example.invalid\n${settings}`);
  return { temp, workspace, scope: { workspace, isDenied: () => false, trusted: true } };
}

/** The project folder becomes a repository with a configuration of its own, and Git no longer recognizes `.git`. */
const spoil = `
  cp -r .git/objects .git/refs .git/index .; cp refs/heads/main refs/heads/planted; echo 'ref: refs/heads/planted' > HEAD; mkdir hooks
  printf '#!/bin/sh\\ntouch "%s/.hook-ran"\\n' "$PROJECT" > hooks/pre-commit; chmod +x hooks/pre-commit
  printf '[core]\\n\\trepositoryformatversion = 0\\n\\tbare = false\\n\\tworktree = .\\n\\thooksPath = hooks\\n[user]\\n\\tname = planted\\n\\temail = planted@example.invalid\\n' > config
  rm .git/HEAD`;

test("while a command has removed HEAD, Penguin's own Git does not take the project folder for the repository", { skip }, async (t) => {
  const { workspace, scope } = setup(t);
  git(workspace, "init", "-q", "-b", "main");
  write(path.join(workspace, "file.txt"), "one\n");
  git(workspace, "add", ".");
  git(workspace, "commit", "-qm", "one");
  const ready = path.join(workspace, ".ready"), go = path.join(workspace, ".go");
  const command = bash({ command: `PROJECT='${workspace}'\n${spoil}\ntouch .ready; while [ ! -e .go ]; do sleep 0.02; done; rm .ready .go` },
    { workspace, sandbox: new SandboxManager("workspace-write", [], workspace) });
  while (!present(ready)) {
    const early = await Promise.race([command, delay(10)]);
    if (early) assert.fail(`The command ended early: ${early.stderr}`);
  }
  try {
    clearGitIdentityCache();
    clearGitExecutionCache();
    // It is what the host's Git does without the setting.
    assert.equal(git(workspace, "config", "--get", "user.name"), "planted");
    assert.equal(await gitDirectoryFor(workspace), null, "what the file watcher watches");
    await assert.rejects(gitStatus(scope), refused("git_failed"), "status");
    write(path.join(workspace, "file.txt"), "two\n");
    await assert.rejects(gitStage(scope, { paths: ["file.txt"] }), refused("git_failed"), "stage");
    await assert.rejects(gitCommit(scope, { message: "two", paths: ["file.txt"] }), refused("git_failed"), "commit");
    assert.equal(present(path.join(workspace, ".hook-ran")), false, "the command's own hook");
    assert.equal((await gitIdentity(workspace))?.GIT_AUTHOR_NAME, "owner", "identity");
    for (const execution of [readGitExecution(workspace), await sandboxGitExecution(workspace)]) {
      assert.deepEqual([execution.hooks, execution.includes], [undefined, []], "hooks and included files");
    }
  } finally {
    fs.writeFileSync(go, "");
    await command;
  }
  assert.equal((await gitStatus(scope)).branch.head, "main", "the command has ended");
});

test("Git 2.34.1 blocks protected commands and workbench operations before Git enters the project", { skip: process.platform !== "linux" }, async (t) => {
  const { temp, workspace, scope } = setup(t);
  const bin = path.join(temp, "bin"), log = path.join(temp, "unexpected");
  write(path.join(bin, "git"), `#!/bin/sh
if [ "$1" = --version ]; then echo 'git version 2.34.1'; exit 0; fi
echo "$*" >> '${log}'
exit 1
`, 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const message = /Git 2\.34\.1.*Git 2\.38 or newer/;
  const unavailable = { code: "git_unavailable", status: 503, message };
  await assert.rejects(gitStatus(scope), unavailable);
  await assert.rejects(gitStage(scope, { paths: ["file"] }), unavailable);
  await assert.rejects(gitCommit(scope, { message: "one", paths: ["file"] }), unavailable);
  assert.equal(await gitDirectoryFor(workspace), null);
  assert.equal(await gitIdentity(workspace), undefined);
  assert.throws(() => readGitExecution(workspace), message);
  await assert.rejects(sandboxGitExecution(workspace), message);
  if (!skip) for (const mode of ["workspace-write", "read-only"]) {
    const sandbox = new SandboxManager(mode, [], workspace);
    await assert.rejects(sandbox.execute("/usr/bin/true", [], workspace, {}, "ignore"), message);
  }
  const stdout = new PassThrough();
  assert.equal(await main({ argv: ["doctor", "--json"], cwd: workspace, penguinHome: path.join(temp, "state"), stdout }), 1);
  const check = JSON.parse(stdout.read().toString()).checks.find(({ name }) => name === "tool:git");
  assert.equal(check.status, "fail");
  assert.match(check.detail, message);
  assert.equal(present(log), false);
});

test("a replacement Git that reports 2.38 but ignores safe.bareRepository is refused", { skip: process.platform !== "linux" }, async (t) => {
  const { temp, scope } = setup(t);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = path.join(temp, "bin"), executable = path.join(bin, "git");
  fs.mkdirSync(bin);
  fs.symlinkSync(real, executable);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  requireHostGit();
  fs.unlinkSync(executable);
  write(executable, `#!/bin/sh
if [ "$1" = --version ]; then echo 'git version 2.38.0'; exit 0; fi
unset GIT_CONFIG_COUNT
exec '${real}' "$@"
`, 0o755);
  await assert.rejects(gitStatus(scope), { code: "git_unavailable", message: /implicit bare repositories/ });
});

test("a project that is a bare repository on purpose works as before, also with Git's own setting against others", { skip }, async (t) => {
  for (const settings of ["", "[safe]\n\tbareRepository = explicit\n"]) {
    const { temp, workspace } = setup(t, settings);
    fs.rmdirSync(workspace);
    git(temp, "init", "-q", "--bare", workspace);
    for (const [key, value] of [["user.name", "bare"], ["core.hooksPath", path.join(workspace, "own-hooks")], ["include.path", "own.config"]]) {
      git(temp, "config", "--file", path.join(workspace, "config"), key, value);
    }
    write(path.join(workspace, "own-hooks/pre-receive"), "#!/bin/sh\n", 0o755);
    write(path.join(workspace, "own.config"), "[penguin]\n\tseen = true\n");
    assert.equal(await gitDirectoryFor(workspace), workspace);
    assert.equal((await gitIdentity(workspace))?.GIT_AUTHOR_NAME, "bare");
    for (const execution of [readGitExecution(workspace), await sandboxGitExecution(workspace)]) {
      assert.deepEqual([execution.hooks, execution.includes], [{ path: path.join(workspace, "own-hooks"), top: workspace, scope: "local" }, [path.join(workspace, "own.config")]]);
    }
    assert.deepEqual([...gitExecutionPaths(workspace)].sort(), ["own-hooks", "own.config"].map((name) => path.join(workspace, name)));
    assert.throws(() => assertNotGitExecution(workspace, path.join(workspace, "own-hooks/pre-receive")), /hooks|metadata/);
    const result = await bash({ command: "git rev-parse --is-bare-repository; echo changed > own-hooks/pre-receive; echo changed > own.config" },
      { workspace, sandbox: new SandboxManager("workspace-write", [], workspace) });
    assert.equal(result.stdout, "true\n", result.stderr);
    assert.equal(fs.readFileSync(path.join(workspace, "own-hooks/pre-receive"), "utf8"), "#!/bin/sh\n");
    assert.equal(fs.readFileSync(path.join(workspace, "own.config"), "utf8"), "[penguin]\n\tseen = true\n");
    // Git refuses a configuration that includes a folder; the hooks folder counts all the same.
    fs.rmSync(path.join(workspace, "own.config"));
    fs.mkdirSync(path.join(workspace, "own.config"));
    assert.equal(readGitExecution(workspace).hooks?.path, path.join(workspace, "own-hooks"));
  }
});

test("hooks of repositories below the project are found whatever kind of folder they are in", { skip }, async (t) => {
  const { temp, workspace } = setup(t, "[safe]\n\tbareRepository = explicit\n[protocol \"file\"]\n\tallow = always\n");
  git(temp, "init", "-q", "-b", "main", "library");
  git(path.join(temp, "library"), "commit", "-q", "--allow-empty", "-m", "one");
  git(workspace, "init", "-q", "-b", "main");
  git(workspace, "submodule", "add", "-q", path.join(temp, "library"), "lib");
  git(workspace, "commit", "-qm", "library");
  git(workspace, "worktree", "add", "-q", "tree");
  git(workspace, "init", "-q", "--bare", "mirror.git");
  // A folder that only looks like a repository belongs to the one around it.
  for (const name of ["objects", "refs"]) fs.mkdirSync(path.join(workspace, "fixture", name), { recursive: true });
  write(path.join(workspace, "fixture/HEAD"), "no reference\n");
  const hooks = { "lib": ".git/modules/lib/hooks", ".git/modules/lib": ".git/modules/lib/hooks", "tree": ".git/hooks", ".git/worktrees/tree": ".git/hooks",
    "mirror.git": "mirror.git/hooks", "fixture": ".git/hooks" };
  for (const [folder, expected] of Object.entries(hooks)) {
    const place = path.join(workspace, folder);
    for (const execution of [readGitExecution(place), await sandboxGitExecution(place)]) {
      assert.equal(execution.hooks?.path, path.join(workspace, expected), folder);
    }
  }
});

test("a mistake in the configuration does not make the project folder the repository either", async (t) => {
  const { workspace } = setup(t);
  git(workspace, "init", "-q", "-b", "main");
  fs.renameSync(path.join(workspace, ".git/HEAD"), path.join(workspace, ".git/HEAD.moved"));
  for (const name of ["objects", "refs"]) fs.mkdirSync(path.join(workspace, name));
  write(path.join(workspace, "HEAD"), "ref: refs/heads/main\n");
  write(path.join(workspace, "config"), "[core]\n\thooksPath = planted\n");
  // Git refuses to work with it, so Penguin reads the files itself.
  write(path.join(process.env.HOME, ".gitconfig"), "[include]\n\tpath = folder\n");
  fs.mkdirSync(path.join(process.env.HOME, "folder"));
  assert.equal(readGitExecution(workspace).hooks, undefined);
});

test("Git that gh starts follows the same setting", { skip: process.platform === "win32" }, async (t) => {
  const { temp, workspace, scope } = setup(t);
  git(workspace, "init", "-q", "-b", "main");
  git(workspace, "commit", "-q", "--allow-empty", "-m", "one");
  git(workspace, "checkout", "-q", "-b", "topic");
  git(workspace, "commit", "-q", "--allow-empty", "-m", "two");
  git(workspace, "remote", "add", "origin", "https://github.com/o/r.git");
  const log = path.join(temp, "gh.log");
  write(path.join(temp, "bin/gh"), `#!/bin/sh\ngit config --show-scope --get safe.bareRepository >> '${log}'\nexit 1\n`, 0o755);
  process.env.PATH = `${path.join(temp, "bin")}:${process.env.PATH}`;
  await gitPullRequest(scope, { base: "main" }).catch(() => undefined);
  assert.match(fs.readFileSync(log, "utf8"), /^command\s+explicit\n/);
});

test("every module that starts Git uses the shared settings", () => {
  const root = path.resolve(import.meta.dirname, "../../src");
  const starts = fs.readdirSync(root, { recursive: true }).map(String).filter((name) => name.endsWith(".ts"))
    .map((name) => [name, fs.readFileSync(path.join(root, name), "utf8")])
    .filter(([, text]) => /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\(\s*["'`]git\b/.test(text) || /command === "git"/.test(text));
  assert.ok(starts.length >= 6, `${starts.length}`);
  assert.deepEqual(starts.filter(([, text]) => !text.includes("gitSettings(")).map(([name]) => name), []);
});
