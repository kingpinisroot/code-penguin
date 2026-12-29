// A command starts with the whole sandbox or not at all, whatever happens to the application in between.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";

const skip = process.platform !== "linux" || process.arch !== "x64";
const HIDDEN = "private placeholder";
const hostEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const host = (cwd, ...args) => execFileSync("git", args, { cwd, env: hostEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function setup(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-start-")));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const workspace = path.join(temp, "project");
  fs.mkdirSync(workspace);
  const probe = await new SandboxManager("workspace-write", [], workspace).diagnose();
  if (probe.status !== "available") t.skip(probe.detail);
  fs.writeFileSync(path.join(workspace, ".env"), HIDDEN);
  return { temp, workspace, ran: () => fs.existsSync(path.join(workspace, "ran")) };
}
const COMMAND = "echo started > /workspace/ran; cat /workspace/.env";

test("a command never runs with a part of the sandbox options", { skip }, async (t) => {
  const { workspace, ran } = await setup(t);
  const { end } = net.Socket.prototype;
  let options = 0, keep;
  t.mock.method(net.Socket.prototype, "end", function (content, ...rest) {
    const text = content?.toString?.("latin1") ?? "";
    if (!text.includes("--unshare-user\0")) return end.call(this, content, ...rest);
    const parts = text.split("\0").slice(0, -1);
    options = parts.length;
    return end.call(this, keep === undefined ? content : Buffer.from(keep(parts), "latin1"), ...rest);
  });
  const run = () => bash({ command: COMMAND }, { workspace }).catch((error) => ({ error, stdout: "" }));
  await run();
  assert.ok(ran() && options > 40, "the untouched options work");
  fs.rmSync(path.join(workspace, "ran"));
  // After every few options, after each of the last ones, and in the middle of one.
  const cuts = Array.from({ length: options }, (_, count) => count).filter((count) => count % 9 === 0 || count > options - 10);
  const kept = [...cuts.map((count) => (parts) => parts.slice(0, count).map((part) => `${part}\0`).join("")),
    (parts) => parts.join("\0").slice(0, -4)];
  for (const [index, part] of kept.entries()) {
    keep = part;
    const { stdout, exitCode, error } = await run();
    assert.equal(stdout, "", `cut ${index}`);
    assert.equal(ran(), false, `cut ${index}`);
    assert.ok(error || exitCode !== 0, `cut ${index} is reported`);
  }
});

/** The command carries the test's own name, so what a kill leaves of Bubblewrap can be told apart and ended. */
const launcher = (source, name) => `
  import net from "node:net";
  import { bash } from "./src/tools/bash.ts";
  import { WorkspaceScanner } from "./src/sandbox/workspace-scanner.ts";
  const die = () => process.kill(process.pid, "SIGKILL");
  ${source}
  await bash({ command: ${JSON.stringify(`${COMMAND} # ${name}`)} }, { workspace: process.argv[1] });`;
const moments = {
  "while it sends the options": `
    const { end } = net.Socket.prototype;
    net.Socket.prototype.end = function (content, ...rest) {
      const at = content?.toString?.("latin1").lastIndexOf("--ro-bind\\0/dev/null\\0") ?? -1;
      return at < 0 ? end.call(this, content, ...rest) : this.write(content.subarray ? content.subarray(0, at) : content.slice(0, at), die);
    };`,
  "after the options": `
    const { end } = net.Socket.prototype;
    net.Socket.prototype.end = function (content, ...rest) {
      const last = content?.toString?.("latin1").includes("--unshare-user\\0");
      return end.call(this, content, ...(last ? [die] : rest));
    };`,
  "while the mounts are checked": `
    WorkspaceScanner.prototype.check = die;`,
};

for (const [moment, source] of Object.entries(moments)) {
  test(`a command does not run when the application is killed ${moment}`, { skip }, async (t) => {
    const { temp, workspace, ran } = await setup(t);
    const name = path.basename(temp);
    // Bubblewrap's inner process can wait forever for an outer one that was killed before it asked to end with it.
    t.after(() => spawnSync("pkill", ["-KILL", "-f", `^/usr/bin/bwrap .*${name}`]));
    const app = spawn(process.execPath, ["--import", "tsx", "-e", launcher(source, name), workspace],
      { cwd: fileURLToPath(new URL("../../", import.meta.url)), stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    app.stdout.on("data", (chunk) => { output += chunk; });
    const [, signal] = await once(app, "exit");
    assert.equal(signal, "SIGKILL");
    // Whatever is left of the sandbox gets time to do harm.
    await delay(400);
    assert.deepEqual([ran(), output], [false, ""]);
  });
}

test("the start changes neither arguments, environment nor the exit code", { skip }, async (t) => {
  const { workspace } = await setup(t);
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  const run = async (command, args, env = {}, input) => {
    const { child, completion } = await sandbox.execute(command, args, workspace, {}, input === undefined ? "ignore" : "pipe", undefined, env);
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin?.end(input);
    return { ...await completion, stdout, stderr };
  };
  const odd = ["", " two  words ", "$HOME `x` \"quoted\" 'single'", "line\nbreak", "*", "-e", "--", "ü🌲"];
  const shown = await run("/usr/bin/python3", ["-c", "import json, os, sys; print(json.dumps([sys.argv[1:], os.getpid() > 1, sys.stdin.read(), sorted(os.listdir('/proc/self/fd'))]))", ...odd], {}, "typed");
  const [args, , input, descriptors] = JSON.parse(shown.stdout);
  assert.deepEqual([args, input], [odd, "typed"]);
  // The standard streams and the listing itself; any inherited parent descriptors are closed before exec.
  assert.deepEqual(descriptors, ["0", "1", "2", "3"]);
  const env = Object.fromEntries((await run("/usr/bin/env", [], { SOME_VALUE: "a b\"c" })).stdout.trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
  assert.deepEqual([env.SOME_VALUE, env.PWD, env.HOME], ["a b\"c", "/workspace", "/tmp/penguin-home"]);
  assert.deepEqual(Object.keys(env).filter((name) => !["SOME_VALUE", "PWD", "HOME", "PATH", "LANG", "TMPDIR", "SHLVL", "OLDPWD", "_"].includes(name)), []);
  assert.equal((await run("sh", ["-c", "exit 41"])).code, 41);
  assert.equal((await run("sh", ["-c", "kill -9 $$"])).code, 137);
  const missing = await run("no-such-program", []);
  assert.equal(missing.code, 127);
  assert.match(missing.stderr, /no-such-program: not found/);
  assert.notEqual((await run("sh", ["-c", "touch /file"])).code, 0, "the root stays read-only");
});

test("objects shared with a repository outside the project cannot be changed", { skip }, async (t) => {
  const { temp, workspace } = await setup(t);
  const source = path.join(temp, "source");
  host(temp, "init", "-q", "-b", "main", source);
  fs.writeFileSync(path.join(source, "file"), "content\n");
  host(source, "add", "file");
  host(source, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "base");
  // One clone inside the project, and one whose linked worktree is the project.
  host(workspace, "clone", "-q", "--local", source, "clone");
  const outside = path.join(temp, "outside"), linked = path.join(temp, "linked");
  host(temp, "clone", "-q", "--local", source, outside);
  host(outside, "worktree", "add", "-q", linked);
  const files = fs.readdirSync(path.join(source, ".git/objects"), { recursive: true }).filter((name) => /^..\/.{38}$/.test(name));
  const contents = () => files.map((name) => fs.readFileSync(path.join(source, ".git/objects", name), "base64"));
  const before = contents();
  assert.ok(files.length > 0 && fs.statSync(path.join(source, ".git/objects", files[0])).nlink === 3, "the clones share their objects");
  for (const [project, objects] of [[workspace, "/workspace/clone/.git/objects"], [linked, path.join(outside, ".git/objects")]]) {
    const command = files.map((name) => `o='${objects}/${name}'; chmod u+w "$o"; echo changed >> "$o"; : > "$o"; dd if=/dev/zero of="$o" bs=1 count=1 conv=notrunc`).join("; ");
    await bash({ command: `(${command}) 2>/dev/null; true` }, { workspace: project });
    assert.deepEqual(contents(), before, project);
  }
});
