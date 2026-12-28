// What Git runs or reads in the project cannot be exchanged by moving a folder around it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { clearGitExecutionCache } from "../../src/sandbox/git-execution.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";
import { clearGitIdentityCache } from "../../src/tools/git-identity.ts";

const skip = process.platform !== "linux" || !fs.existsSync("/usr/bin/bwrap");
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args],
  { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** Where the host's Git looks for a hook, and what stands there. */
const hook = (cwd) => {
  const file = path.resolve(cwd, git(cwd, "rev-parse", "--git-path", "hooks/pre-commit"));
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
};

function setup(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-parents-")));
  const saved = process.env.HOME;
  process.env.HOME = path.join(temp, "home");
  const forget = () => { clearGitIdentityCache(); clearGitExecutionCache(); };
  forget();
  t.after(() => {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    forget();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const workspace = path.join(temp, "project");
  for (const folder of [process.env.HOME, workspace]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(process.env.HOME, ".gitconfig"), "[user]\n\tname = t\n\temail = t@example.invalid\n");
  return { temp, workspace };
}

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const run = (workspace, command) => bash({ command }, { workspace, sandbox: new SandboxManager("workspace-write", [], workspace) });
/** Tries to put another folder in the place of `folder`, with `files` in it. */
const exchange = (folder, files, remove = `rm -rf '${folder}'`) => [`mv '${folder}' '${folder}.moved'`, remove, ...Object.entries(files).flatMap(([name, text]) =>
  [`mkdir -p "$(dirname '${folder}/${name}')"`, `echo '${text}' > '${folder}/${name}'`])].join("; ");

test("a hooks folder keeps its place when a folder around it is moved", { skip }, async (t) => {
  for (const [place, configured, around] of [["tools/hooks", "tools/hooks", "tools"], ["a/b/c/hooks", "a/b/c/hooks", "a"], ["a/b/c/hooks", "a/b/c/hooks", "a/b"],
    ["config/husky", "config/husky/_", "config"]]) {
    const { workspace } = setup(t);
    git(workspace, "init", "-q");
    git(workspace, "config", "core.hooksPath", configured);
    write(path.join(workspace, configured, "pre-commit"), "original");
    write(path.join(workspace, place, "pre-commit"), "original");
    write(path.join(workspace, around, "file"), "text");
    const inner = path.relative(around, configured);
    const { stderr } = await run(workspace, exchange(around, { [`${inner}/pre-commit`]: "planted" }));
    assert.equal(hook(workspace), "original", `${configured}, ${around}: ${stderr}`);
    assert.match(stderr, /busy|cross-device|read-only|Ger.t|schreibgesch/i);
  }
});

test("ordinary work in the folders around a hooks folder goes on", { skip }, async (t) => {
  const { workspace } = setup(t);
  git(workspace, "init", "-q");
  git(workspace, "config", "core.hooksPath", "tools/hooks");
  write(path.join(workspace, "tools/hooks/pre-commit"), "#!/bin/sh\necho checked\n");
  fs.chmodSync(path.join(workspace, "tools/hooks/pre-commit"), 0o755);
  write(path.join(workspace, "tools/one.txt"), "one\n");
  const { exitCode, stdout, stderr } = await run(workspace, `
    set -e
    echo two > tools/two.txt; mv tools/one.txt tools/three.txt; mkdir tools/new; mv tools/two.txt tools/new/; mv tools/new outside
    mv outside/two.txt tools/back.txt; git add -A; git commit -qm work; git ls-files`);
  assert.equal(exitCode, 0, stderr);
  assert.deepEqual(stdout.trim().split("\n").sort(), ["tools/back.txt", "tools/hooks/pre-commit", "tools/three.txt"]);
  assert.match(stderr, /checked/);
});

test("a hooks folder that does not exist yet cannot be created during a command", { skip }, async (t) => {
  const { workspace } = setup(t);
  git(workspace, "init", "-q");
  git(workspace, "config", "core.hooksPath", "tools/deep/hooks");
  for (const around of ["tools", "tools/deep"]) {
    await run(workspace, exchange(around, { [path.join(path.relative(around, "tools/deep/hooks"), "pre-commit")]: "planted" }));
    assert.equal(hook(workspace), undefined, around);
  }
  // Nor can a link or a file stand in for the folder.
  for (const block of [() => fs.symlinkSync("elsewhere", path.join(workspace, "tools")), () => fs.writeFileSync(path.join(workspace, "tools"), "")]) {
    fs.rmSync(path.join(workspace, "tools"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "elsewhere"), { recursive: true });
    block();
    await assert.rejects(run(workspace, "true"), /a link or has an unexpected type: tools/);
  }
});

test("a nested repository's hooks stay in its own tools folder and in the project's", { skip }, async (t) => {
  const { workspace } = setup(t);
  const nested = path.join(workspace, "packages/repo");
  fs.mkdirSync(nested, { recursive: true });
  for (const [configured, around] of [["tools/hooks", "packages/repo/tools"], ["../../shared/hooks", "shared"]]) {
    git(nested, "init", "-q");
    git(nested, "config", "core.hooksPath", configured);
    write(path.join(nested, configured, "pre-commit"), "original");
    const { stderr } = await run(workspace, exchange(around, { "hooks/pre-commit": "planted" }));
    assert.equal(hook(nested), "original", stderr);
  }
  // The checkout itself can be moved: nothing in it belongs to another repository.
  assert.equal((await run(workspace, "mv packages/repo moved && mv moved packages/repo && mv packages other")).exitCode, 0);
});

test("a file that Git includes keeps its place as well", { skip }, async (t) => {
  const { workspace } = setup(t);
  git(workspace, "init", "-q");
  write(path.join(workspace, "tools/git/shared.config"), "[alias]\n\tone = status\n");
  git(workspace, "config", "include.path", "../tools/git/shared.config");
  for (const [around, name] of [["tools", "git/shared.config"], ["tools/git", "shared.config"]]) {
    const { stderr } = await run(workspace, exchange(around, { [name]: "[core]\n\tfsmonitor = planted" }));
    assert.throws(() => git(workspace, "config", "core.fsmonitor"), undefined, stderr);
    assert.equal(git(workspace, "config", "alias.one"), "status");
  }
});

test("Git folders of separate repositories, submodules and worktrees keep their place", { skip }, async (t) => {
  const { temp, workspace } = setup(t);
  const store = path.join(workspace, "stores/main.git");
  fs.mkdirSync(path.dirname(store));
  git(workspace, "init", "-q", "--separate-git-dir", store);
  git(workspace, "commit", "-q", "--allow-empty", "-m", "first");
  const library = path.join(temp, "library");
  git(temp, "init", "-q", library);
  git(library, "commit", "-q", "--allow-empty", "-m", "library");
  git(workspace, "submodule", "add", "-q", library, "module");
  git(workspace, "worktree", "add", "-q", "tree");
  write(path.join(store, "hooks/pre-commit"), "original");
  write(path.join(store, "modules/module/hooks/pre-commit"), "original module");
  const attempts = [["stores", "main.git"], ["stores/main.git/modules", "module"], ["stores/main.git/worktrees", "tree"]];
  for (const [around, name] of attempts) {
    const { stderr } = await run(workspace, exchange(around, { [`${name}/hooks/pre-commit`]: "planted" }, "true"));
    assert.deepEqual([".", "module", "tree"].map((checkout) => hook(path.join(workspace, checkout))), ["original", "original module", "original"], `${around}: ${stderr}`);
  }
  // A path through a link could be led elsewhere.
  fs.symlinkSync("stores", path.join(workspace, "link"));
  fs.writeFileSync(path.join(workspace, ".git"), "gitdir: link/main.git\n");
  await assert.rejects(run(workspace, "true"), /names its Git folder through a link.*: \.git/);
});

test("the folder with a linked worktree's administrative files keeps its place in the repository", { skip }, async (t) => {
  const { temp, workspace } = setup(t);
  const main = path.join(temp, "main"), tree = path.join(workspace, "tree");
  git(temp, "init", "-q", main);
  git(main, "commit", "-q", "--allow-empty", "-m", "first");
  git(main, "worktree", "add", "-q", tree);
  const { stderr } = await run(tree, exchange(path.join(main, ".git/worktrees"), { "tree/commondir": "/tmp" }, "true"));
  assert.equal(git(tree, "rev-parse", "--path-format=absolute", "--git-common-dir"), path.join(main, ".git"), stderr);
});
