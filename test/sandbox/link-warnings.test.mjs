import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createMcpClient } from "../../src/mcp/client.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";

const skip = process.platform !== "linux" || !fs.existsSync("/usr/bin/bwrap");

/** A project next to a store folder and an empty home. `files` are paths below the folder that holds all of them. */
function setup(t, files) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-links-")));
  const saved = process.env.HOME;
  process.env.HOME = path.join(temp, "account");
  t.after(() => {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  for (const folder of ["account", "project"]) fs.mkdirSync(path.join(temp, folder));
  write(temp, { "store/file": "from the store", ...files });
  return { temp, workspace: path.join(temp, "project") };
}

/** `{ link }` is a hard link to another path below `root`. */
function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (typeof content === "string") fs.writeFileSync(target, content);
    else fs.linkSync(path.join(root, content.link), target);
  }
}

const sandboxFor = (workspace, { read = [], mcp = false } = {}) =>
  new SandboxManager("workspace-write", [], workspace, [], "blocked", undefined, mcp, [], read);
const outcome = async (command, workspace, sandbox = sandboxFor(workspace)) => {
  const { exitCode, stderr } = await bash({ command }, { workspace, sandbox });
  return [exitCode, ...stderr.split("\n").filter(Boolean)];
};
const linked = { link: "store/file" };

test("a failed command explains which project files an outside hard link hides and how to install copies", { skip }, async (t) => {
  const { temp, workspace } = setup(t, { "project/node_modules/one/index.js": linked, "project/node_modules/two/index.js": linked });
  assert.deepEqual(await outcome("true", workspace), [0]);
  const node = 'files in the project are hidden because they have hard links outside it or in a protected folder, for example "/workspace/node_modules/';
  const [code, line, ...more] = await outcome("exit 3", workspace);
  assert.deepEqual([code, more], [3, []]);
  assert.ok(line.startsWith(`Sandbox: 2 ${node}`), line);
  assert.match(line, /pnpm install --package-import-method=copy.*bun install --backend=copyfile/);
  assert.doesNotMatch(line, /readPaths|uv /);

  write(temp, { "project/.venv/lib/python3/site-packages/one.py": linked, "project/data": linked });
  const lines = (await outcome("exit 3", workspace)).slice(1);
  assert.equal(lines.length, 3);
  assert.match(lines.find((text) => text.includes("site-packages")), /^Sandbox: 1 file in the project is hidden because it has .*uv sync --link-mode=copy/);
  assert.match(lines.find((text) => text.includes("data")), /^Sandbox: 1 file in the project is hidden .* "\/workspace\/data"\. Replace it with a copy outside the sandbox\.$/);
  assert.doesNotMatch(lines.join("\n"), /readPaths/);
});

test("another name of a protected project file is not explained by an installation", { skip }, async (t) => {
  const { workspace } = setup(t, { "project/.env": "placeholder", "project/node_modules/alias": { link: "project/.env" } });
  assert.deepEqual(await outcome("test -s node_modules/alias", workspace), [1]);
});

test("hints for folders next to the project name the cause that applies there", { skip }, async (t) => {
  const { temp, workspace } = setup(t, { "project/.env": "placeholder", "tools/linked": linked, "tools/alias": { link: "project/.env" } });
  const tools = path.join(temp, "tools");
  const sandbox = sandboxFor(workspace, { read: [tools] });
  assert.deepEqual(await outcome("exit 3", workspace, sandbox), [3,
    `Sandbox: 1 file below ${JSON.stringify(tools)} is hidden because it is another name (hard link) of a protected file. If commands may read it, replace it with a copy.`]);
  if (process.getuid() === 0) return;
  fs.mkdirSync(path.join(tools, ".ssh"), { mode: 0o000 });
  const [, line] = await outcome("exit 3", workspace, sandbox);
  fs.chmodSync(path.join(tools, ".ssh"), 0o700);
  assert.ok(line.startsWith(`Sandbox: 2 files below ${JSON.stringify(tools)} are hidden because the protected folder ${JSON.stringify(path.join(tools, ".ssh"))} could not be looked through`), line);
});

test("a linked worktree's hint asks for copies in the repository's Git folder", { skip }, async (t) => {
  const { temp, workspace } = setup(t, {});
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" });
  const main = path.join(temp, "main");
  git(temp, "init", "-q", main);
  git(main, "commit", "-q", "--allow-empty", "-m", "first");
  git(main, "worktree", "add", "-q", path.join(workspace, "tree"));
  write(temp, { "main/.git/lfs/objects/large": linked });
  const tree = path.join(workspace, "tree");
  assert.deepEqual(await outcome("exit 3", tree), [3, `Sandbox: 1 file in the Git folder ${JSON.stringify(path.join(main, ".git"))} is hidden ` +
    "because it has hard links outside it or in a protected folder. Replace it with a copy outside the sandbox."]);
});

test("a failed MCP server start carries the same explanation", { skip }, async (t) => {
  const { temp, workspace } = setup(t, { "project/node_modules/dep/index.js": linked });
  const sandbox = sandboxFor(workspace, { mcp: true });
  const start = (script, timeoutMs = 10_000) => createMcpClient({ name: "local", transport: "stdio", command: "/bin/bash", args: ["-c", script] },
    { sandbox, timeoutMs });
  await assert.rejects(start('test -s node_modules/dep/index.js || { echo "dep is empty" >&2; sleep 0.2; exit 4; }'),
    /exited \(4\): dep is empty\nSandbox: 1 file in the project is hidden .*pnpm install --package-import-method=copy/);
  await assert.rejects(start("sleep 30", 300), /timed out[^\n]*\nSandbox: 1 file in the project is hidden /);
  fs.rmSync(path.join(temp, "store"), { recursive: true });
  await assert.rejects(start("sleep 0.2; exit 4"), { message: 'MCP server "local" exited (4)' });
});
