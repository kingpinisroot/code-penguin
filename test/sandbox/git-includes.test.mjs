// A Git configuration that includes a folder by mistake: Git on the host refuses every command until the user corrects
// it. Commands in the sandbox work, and what decides about hooks stays protected for the time after.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { clearGitExecutionCache, gitExecution, gitExecutionPaths, sandboxGitExecution } from "../../src/sandbox/git-execution.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";
import { clearGitIdentityCache } from "../../src/tools/git-identity.ts";

const hostEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const host = (cwd, ...args) => execFileSync("git", args, { cwd, env: hostEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const IDENTITY = "[user]\n\tname = Pen Guin\n\temail = pen@example.invalid\n";
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

function setup(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-includes-")));
  const workspace = path.join(temp, "project"), home = path.join(temp, "home");
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const forget = () => { clearGitIdentityCache(); clearGitExecutionCache(); };
  fs.mkdirSync(workspace);
  write(path.join(home, ".gitconfig"), IDENTITY);
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  forget();
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    forget();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  host(workspace, "init", "-q", "-b", "main");
  return { temp, workspace, home };
}

test("commands work although the repository includes a folder, and nobody can take its place", { skip: process.platform !== "linux" }, async (t) => {
  const { temp, workspace, home } = setup(t);
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  const probe = await sandbox.diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  const run = (command) => bash({ command }, { workspace, sandbox });
  write(path.join(home, ".gitconfig"), `${IDENTITY}[core]\n\thooksPath = .githooks\n`);
  fs.mkdirSync(path.join(temp, "outside"));
  // Git reads the configuration around the folder it is started in, and Penguin itself can run in the project.
  const before = process.cwd();
  process.chdir(workspace);
  t.after(() => process.chdir(before));
  fs.mkdirSync(path.join(workspace, ".git", "own"));
  const replaced = { "../conf": ["mv conf other", "rm -rf conf"], own: ["mv .git/own .git/other", "rmdir .git/own"] };
  for (const target of ["../conf", "../conf/nested", "..", ".", "hooks", "logs", "own", path.join(temp, "outside")]) {
    fs.rmSync(path.join(workspace, "conf"), { recursive: true, force: true });
    write(path.join(workspace, "conf", "file"), "1\n");
    write(path.join(workspace, "conf", ".env"), "HIDDEN_VALUE=1\n");
    // The folder's own mount must not cover what is mounted inside it.
    host(path.join(workspace, "conf"), "init", "-q", "nested");
    host("/", "config", "--file", path.join(workspace, ".git", "config"), "include.path", target);
    assert.throws(() => host(workspace, "status"), target);
    clearGitExecutionCache();
    const used = await run("echo 2 > conf/file && date +%N > new && git add new && git -c user.name=t -c user.email=t@example.invalid commit -qm 'made inside' && git log --format=%s -1");
    assert.equal(used.exitCode, 0, `${target}: ${used.stderr}`);
    assert.equal(used.stdout, "made inside\n");
    for (const command of ["mkdir -p .githooks && echo x > .githooks/pre-commit", "echo x > conf/nested/.git/hooks/pre-commit",
      "echo x > .git/config", ...(replaced[target] ?? [])]) {
      const planted = await run(command);
      assert.notEqual(planted.exitCode, 0, `${target}: ${command}`);
    }
    assert.ok(fs.statSync(path.join(workspace, "conf")).isDirectory());
    assert.doesNotMatch((await run("cat conf/.env")).stdout, /HIDDEN_VALUE/);
    assert.throws(() => sandbox.validateWritePath(path.join(workspace, ".githooks", "pre-commit")), /Git runs the hooks/);
    assert.doesNotThrow(() => sandbox.validateWritePath(path.join(workspace, "conf", "file")));
    host("/", "config", "--file", path.join(workspace, ".git", "config"), "--unset-all", "include.path");
    host(workspace, "rm", "-q", "--cached", "new");
  }
});

test("an included folder stays read-only when the project itself lies in a hooks folder", { skip: process.platform !== "linux" }, async (t) => {
  const { workspace: repository } = setup(t);
  const workspace = path.join(repository, "tools", "hooks");
  write(path.join(workspace, "conf", "file"), "1\n");
  host(repository, "config", "core.hooksPath", "tools/hooks");
  host(repository, "config", "include.path", "../tools/hooks/conf");
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  const probe = await sandbox.diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  const result = await bash({ command: "cat conf/file; echo x > conf/pre-commit || echo x > pre-commit || echo refused" }, { workspace, sandbox });
  assert.equal(result.stdout, "1\nrefused\n", result.stderr);
});

test("an external runtime's read-only paths include such a folder, but never the whole project", (t) => {
  const { workspace } = setup(t);
  fs.mkdirSync(path.join(workspace, "conf"));
  host(workspace, "config", "core.hooksPath", ".husky");
  host(workspace, "config", "include.path", "../conf");
  assert.deepEqual(gitExecutionPaths(workspace), [path.join(workspace, ".husky"), path.join(workspace, "conf")]);
  host("/", "config", "--file", path.join(workspace, ".git", "config"), "include.path", "..");
  clearGitExecutionCache();
  assert.deepEqual(gitExecutionPaths(workspace), [path.join(workspace, ".husky")]);
});

/** Each prepares a repository and returns the folder to ask about, and the file in which the mistake is made. */
const layouts = {
  "the repository's own hooks folder": ({ workspace }) => ({ directory: workspace }),
  "a folder below the working tree": ({ workspace }) => {
    host(workspace, "config", "core.hooksPath", ".husky/_");
    fs.mkdirSync(path.join(workspace, "packages", "a"), { recursive: true });
    return { directory: path.join(workspace, "packages", "a") };
  },
  "hooks from the user's configuration": ({ workspace, home }) => {
    write(path.join(home, ".config", "git", "config"), "[core]\n\thooksPath = first\n");
    write(path.join(home, ".gitconfig"), "[core]\n\thooksPath = ~/hooks dir\n");
    return { directory: workspace, broken: path.join(home, ".gitconfig") };
  },
  "a relative hooks folder from the user's configuration": ({ workspace, home, temp }) => {
    process.env.XDG_CONFIG_HOME = path.join(temp, "xdg");
    write(path.join(temp, "xdg", "git", "config"), "[core]\n\thooksPath = .githooks\n");
    write(path.join(home, ".gitconfig"), IDENTITY);
    return { directory: workspace };
  },
  "hooks from included files": ({ workspace, home }) => {
    host(workspace, "config", "core.hooksPath", "early");
    host(workspace, "config", "include.path", "../team/config");
    write(path.join(workspace, "team", "config"), "[include]\n\tpath = more/config\n\tpath = missing\n[core]\n\tbare = false\n");
    write(path.join(workspace, "team", "more", "config"), "[core]\n\thooksPath = late\n");
    write(path.join(home, ".gitconfig"), `[includeIf "gitdir:/nowhere/"]\n\tpath = work\n${IDENTITY}`);
    write(path.join(home, "work"), "[user]\n\tname = Work\n");
    return { directory: workspace };
  },
  "a linked worktree with its own configuration": ({ workspace, temp }) => {
    host(workspace, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    host(workspace, "worktree", "add", "-q", path.join(temp, "side"));
    host(workspace, "config", "extensions.worktreeConfig", "true");
    host(path.join(temp, "side"), "config", "--worktree", "core.hooksPath", "side-hooks");
    return { directory: path.join(temp, "side") };
  },
  "the main checkout next to it": (context) => {
    layouts["a linked worktree with its own configuration"](context);
    return { directory: context.workspace };
  },
  "a separate Git folder": ({ workspace, temp }) => {
    host(workspace, "init", "-q", "--separate-git-dir", path.join(temp, "store"));
    return { directory: workspace, broken: path.join(temp, "store", "config") };
  },
  "a bare repository": ({ temp }) => {
    host(temp, "init", "-q", "--bare", "mirror.git");
    return { directory: path.join(temp, "mirror.git"), broken: path.join(temp, "mirror.git", "config") };
  },
  "no repository": ({ temp, home }) => {
    write(path.join(home, ".gitconfig"), "[core]\n\thooksPath = .githooks\n");
    return { directory: temp, broken: path.join(home, ".gitconfig") };
  },
};

for (const [name, prepare] of Object.entries(layouts)) {
  test(`the answer without Git's help is Git's own: ${name}`, async (t) => {
    const context = setup(t);
    const { directory, broken = path.join(context.workspace, ".git", "config") } = prepare(context);
    const expected = gitExecution(directory);
    assert.equal(expected.hooks === undefined, name === "no repository");
    const folder = path.join(context.temp, "folder");
    fs.mkdirSync(folder);
    fs.appendFileSync(broken, `[include]\n\tpath = ${folder}\n`);
    assert.throws(() => execFileSync("git", ["config", "--list"], { cwd: directory, stdio: "ignore" }), "Git itself gives up");
    clearGitExecutionCache();
    const actual = gitExecution(directory);
    assert.deepEqual({ ...actual, includes: actual.includes.filter((file) => file !== folder) }, expected);
    assert.ok(actual.includes.includes(folder));
    assert.deepEqual(await sandboxGitExecution(directory), actual);
  });
}

test("a configuration that leaves the hooks folder open is refused with the file to correct", async (t) => {
  const { workspace, home, temp } = setup(t);
  const config = path.join(workspace, ".git", "config"), clean = fs.readFileSync(config, "utf8");
  const refused = async (file, reason) => {
    clearGitExecutionCache();
    const expected = (error) => error.message.includes(JSON.stringify(file)) && reason.test(error.message) && /folder with this project's hooks is unknown/.test(error.message);
    assert.throws(() => gitExecution(workspace), expected);
    await assert.rejects(sandboxGitExecution(workspace), expected);
  };
  fs.mkdirSync(path.join(workspace, "conf"));
  const broken = `${clean}[include]\n\tpath = ../conf\n`;
  // Only Git could say whether the condition is met.
  write(path.join(home, "work"), "[core]\n\thooksPath = .work-hooks\n");
  write(path.join(home, ".gitconfig"), `[includeIf "gitdir:${temp}/"]\n\tpath = work\n`);
  fs.writeFileSync(config, broken);
  await refused(path.join(home, "work"), /under a condition/);
  write(path.join(home, ".gitconfig"), IDENTITY);
  // A mistake in a file that could name another folder, and in one that could not.
  write(path.join(workspace, "extra"), "[core]\n\thooksPath = .husky\n[mistake\n");
  fs.writeFileSync(config, `${clean}[include]\n\tpath = ../extra\n`);
  await refused(path.join(workspace, "extra"), /has a mistake/);
  write(path.join(workspace, "extra"), "[alias]\n\tx = status\n[mistake\n");
  clearGitExecutionCache();
  assert.equal(gitExecution(workspace).hooks.path, path.join(workspace, ".git", "hooks"));
  // A file that includes itself ends, and a great many files do not take forever.
  write(path.join(workspace, "extra"), "[include]\n\tpath = extra\n[core]\n\thooksPath = .husky\n");
  clearGitExecutionCache();
  assert.equal(gitExecution(workspace).hooks.path, path.join(workspace, ".husky"));
  write(path.join(workspace, "extra"), "[include]\n\tpath = small\n".repeat(101));
  write(path.join(workspace, "small"), "[a]\n\tb = c\n");
  fs.writeFileSync(config, `${clean}[include]\n\tpath = ../extra\n\tpath = ../conf\n`);
  await refused(path.join(workspace, "small"), /too many/);
});
