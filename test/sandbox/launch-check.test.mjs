// Folders that are moved while the sandbox is prepared never take a protected file out from under its mask.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LinuxBubblewrapProvider } from "../../src/sandbox/linux.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { WorkspaceScanner } from "../../src/sandbox/workspace-scanner.ts";
import { bash } from "../../src/tools/bash.ts";
import { inlineScanner } from "../fixtures/inline-scanner.mjs";

const skip = process.platform !== "linux" || process.arch !== "x64";
const HIDDEN = "private placeholder";

/** Runs `steps[n]` between the n-th scan and its mounts. */
class InterruptedScanner extends WorkspaceScanner {
  scans = 0;
  constructor(steps) {
    super();
    this.steps = steps;
  }
  async scan(...args) {
    const hardlinks = await super.scan(...args);
    this.steps[this.scans++]?.();
    return hardlinks;
  }
}

async function setup(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-moved-")));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const workspace = path.join(temp, "project");
  fs.mkdirSync(workspace);
  const probe = await new SandboxManager("workspace-write", [], workspace).diagnose();
  if (probe.status !== "available") t.skip(probe.detail);
  const at = (...names) => path.join(workspace, ...names);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), text);
  };
  return { temp, workspace, at, write };
}

const sandboxWith = (workspace, scanner, { mode = "workspace-write", read = [] } = {}) =>
  new SandboxManager(mode, [], workspace, [], "blocked", undefined, false, [], read, new LinuxBubblewrapProvider(scanner));
const show = "find /workspace -name '.env*' -exec cat {} +; find /workspace -name alias -exec cat {} +; true";

test("a folder renamed between the scan and the mounts keeps its protected files hidden", { skip }, async (t) => {
  for (const mode of ["workspace-write", "read-only"]) {
    const { temp, workspace, at, write } = await setup(t);
    write("a/deep/.env", HIDDEN);
    write("a/plain", "ordinary");
    fs.writeFileSync(path.join(temp, "elsewhere"), HIDDEN);
    fs.mkdirSync(at("linked"));
    fs.linkSync(path.join(temp, "elsewhere"), at("linked/alias"));
    const scanner = new InterruptedScanner([() => {
      fs.renameSync(at("a"), at("b"));
      fs.renameSync(at("linked"), at("b/linked"));
    }]);
    const result = await bash({ command: `${show}; cat b/plain` }, { workspace, sandbox: sandboxWith(workspace, scanner, { mode }) });
    assert.deepEqual([result.exitCode, result.stdout], [0, "ordinary"], `${mode}: ${result.stderr}`);
    assert.equal(scanner.scans, 2);
  }
});

test("folders swapped or replaced between the scan and the mounts are found", { skip }, async (t) => {
  const { workspace, at, write } = await setup(t);
  // Both have the name the mask is for, so every mount succeeds.
  write("a/x/.env", HIDDEN);
  write("a/y/.env", "");
  write("b/plain", "ordinary");
  const swap = () => {
    fs.renameSync(at("a/x"), at("a/z"));
    fs.renameSync(at("a/y"), at("a/x"));
    fs.renameSync(at("a/z"), at("b/z"));
  };
  const scanner = new InterruptedScanner([swap]);
  const result = await bash({ command: show }, { workspace, sandbox: sandboxWith(workspace, scanner) });
  assert.deepEqual([result.exitCode, result.stdout, scanner.scans], [0, "", 2], result.stderr);
});

test("a folder the scan missed because it moved ahead of it is found", { skip }, async (t) => {
  const { workspace, at, write } = await setup(t);
  for (const folder of ["one", "two"]) write(`${folder}/${folder}`, "ordinary");
  write("one/x/.env", HIDDEN);
  const { readdirSync } = fs;
  let missed = false;
  t.mock.method(fs, "readdirSync", (folder, options) => {
    const first = missed ? undefined : readdirSync(folder, options).find((name) => name === "one" || name === "two" ? fs.statSync(`${folder}/${name}`).isFile() : false);
    if (!first) return readdirSync(folder, options);
    // While the first of the two folders is listed, x is in the other one. When that is listed, x has moved to the first.
    missed = true;
    const other = first === "one" ? "two" : "one";
    if (other === "two") fs.renameSync(at("one/x"), at("two/x"));
    const names = readdirSync(folder, options);
    fs.renameSync(at(other, "x"), at(first, "x"));
    return names;
  });
  const result = await bash({ command: show }, { workspace, sandbox: sandboxWith(workspace, inlineScanner()) });
  assert.deepEqual([result.exitCode, result.stdout, missed], [0, "", true], result.stderr);
});

test("a command is refused when folders keep moving, and it never ran", { skip }, async (t) => {
  const { workspace, at, write } = await setup(t);
  write("0/.env", HIDDEN);
  const steps = [0, 1, 2, 3, 4].map((step) => () => fs.renameSync(at(String(step)), at(String(step + 1))));
  const scanner = new InterruptedScanner(steps);
  await assert.rejects(bash({ command: `touch ran; ${show}` }, { workspace, sandbox: sandboxWith(workspace, scanner) }),
    (error) => error.kind === "setup-failed" && /moved or replaced while the sandbox was being prepared.*"\/.*\/project\/\d/.test(error.message));
  assert.equal(scanner.scans, 3);
  assert.equal(fs.existsSync(at("ran")), false);
});

test("ordinary changes between the scan and the command do not hold it up", { skip }, async (t) => {
  const { temp, workspace, at, write } = await setup(t);
  execFileSync("git", ["init", "-q", workspace], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  for (const name of ["src/one", "old/deep/file", "gone/file", ".env"]) write(name, "ordinary");
  const scanner = new InterruptedScanner([() => {
    write("src/two", "new");
    write("node_modules/package/lib/index.js", "new");
    fs.linkSync(at("node_modules/package/lib/index.js"), path.join(temp, "store"));
    fs.renameSync(at("old"), at("src/moved"));
    fs.rmSync(at("gone"), { recursive: true });
    write(".git/refs/heads/new", "");
  }]);
  const result = await bash({ command: "cat src/two src/moved/deep/file node_modules/package/lib/index.js; test ! -s .env" },
    { workspace, sandbox: sandboxWith(workspace, scanner) });
  assert.deepEqual([result.exitCode, result.stdout, scanner.scans], [0, "newordinarynew", 1], result.stderr);
});

test("a protected file that appears during the setup is hidden", { skip }, async (t) => {
  const { temp, workspace, write } = await setup(t);
  const shared = path.join(temp, "shared");
  fs.mkdirSync(shared);
  write("new/plain", "ordinary");
  const scanner = new InterruptedScanner([() => write("new/.env", HIDDEN), () => fs.writeFileSync(path.join(shared, ".env"), HIDDEN)]);
  const result = await bash({ command: `${show}; cat '${shared}/.env'; true` }, { workspace, sandbox: sandboxWith(workspace, scanner, { read: [shared] }) });
  assert.deepEqual([result.exitCode, result.stdout, scanner.scans], [0, "", 3], result.stderr);
});

test("another name of a protected file that appears during the setup is found", { skip }, async (t) => {
  const { temp, workspace, at, write } = await setup(t);
  const shared = path.join(temp, "shared"), denied = path.join(temp, "denied");
  for (const folder of [shared, denied]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(denied, "key"), HIDDEN);
  fs.writeFileSync(path.join(temp, "elsewhere"), HIDDEN);
  write(".env", HIDDEN);
  write(".ssh/key", HIDDEN);
  write("src/plain", "ordinary");
  const link = (from, to) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.linkSync(from, to);
  };
  const cases = {
    "in a folder the scan has listed": () => link(at(".env"), at("src/alias")),
    "in a folder made since": () => link(at(".env"), at("made/deep/alias")),
    "of a file in a protected folder": () => link(at(".ssh/key"), at("made/alias")),
    "of a file outside the project": () => link(path.join(temp, "elsewhere"), at("src/alias")),
    "of a protected file outside every visible folder": () => link(path.join(denied, "key"), at("made/alias")),
    "in a read root": () => link(at(".env"), path.join(shared, "alias")),
    "in a read root, of a file in a protected folder": () => link(at(".ssh/key"), path.join(shared, "made/alias")),
    "in place of an ordinary file": () => { fs.rmSync(at("src/plain")); link(at(".env"), at("src/plain")); },
    "after the protected name has gone": () => { fs.renameSync(at(".env"), at("src/alias")); write(".env", ""); link(at("src/alias"), at("made/.env")); },
  };
  const shown = `for root in /workspace '${workspace}' '${shared}'; do find "$root" -type f -exec grep -l private {} +; done; true`;
  for (const [name, step] of Object.entries(cases)) {
    for (const mode of ["workspace-write", "read-only"]) {
      const scanner = new InterruptedScanner([step]);
      const sandbox = new SandboxManager(mode, [denied], workspace, [], "blocked", undefined, false, [], [shared], new LinuxBubblewrapProvider(scanner));
      const result = await bash({ command: shown }, { workspace, sandbox });
      assert.deepEqual([result.exitCode, result.stdout, scanner.scans], [0, "", 2], `${name}, ${mode}: ${result.stderr}`);
      for (const made of [at("src/alias"), at("made"), path.join(shared, "alias"), path.join(shared, "made")]) fs.rmSync(made, { recursive: true, force: true });
      write(".env", HIDDEN);
      fs.rmSync(at("src/plain"));
      write("src/plain", "ordinary");
    }
  }
});

test("hard links that builds and installations make during the setup do not hold a command up", { skip }, async (t) => {
  const { temp, workspace, at, write } = await setup(t);
  const shared = path.join(temp, "shared");
  fs.mkdirSync(path.join(shared, "bin"), { recursive: true });
  fs.writeFileSync(path.join(temp, "store"), "package");
  write(".ssh/key", HIDDEN);
  write("out/one", "ordinary");
  fs.linkSync(at("out/one"), at("out/two"));
  const scanner = new InterruptedScanner([() => {
    // A listed folder with links the scan has already judged, a new folder, and an update of a read root.
    write("out/three", "ordinary");
    fs.mkdirSync(at("node_modules/package"), { recursive: true });
    fs.linkSync(path.join(temp, "store"), at("node_modules/package/index.js"));
    fs.linkSync(path.join(temp, "store"), path.join(shared, "bin/tool"));
  }]);
  const result = await bash({ command: `cat out/two node_modules/package/index.js '${shared}/bin/tool'` }, { workspace, sandbox: sandboxWith(workspace, scanner, { read: [shared] }) });
  assert.deepEqual([result.exitCode, result.stdout, scanner.scans], [0, "ordinarypackagepackage", 1], result.stderr);
});

test("a cancelled run ends while the sandbox is held", { skip }, async (t) => {
  const { workspace, at, write } = await setup(t);
  write("a/.env", HIDDEN);
  const cancel = new AbortController();
  class Cancelled extends WorkspaceScanner {
    check(...args) {
      cancel.abort(new Error("stopped by the user"));
      return super.check(...args);
    }
  }
  const sandbox = sandboxWith(workspace, new Cancelled());
  await assert.rejects(bash({ command: "touch ran" }, { workspace, sandbox, signal: cancel.signal }));
  assert.equal(fs.existsSync(at("ran")), false);
});

test("a program that keeps moving a folder never uncovers its protected file", { skip }, async (t) => {
  let mover;
  // Runs before the cleanup of `setup`: the program would put folders back while they are removed.
  t.after(async () => {
    if (!mover?.kill("SIGKILL")) return;
    await once(mover, "exit");
  });
  const { workspace, write } = await setup(t);
  for (const folder of ["a", "b", "c"]) write(`${folder}/plain`, "ordinary");
  write("a/x/.env", HIDDEN);
  mover = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    // Bubblewrap leaves an empty placeholder where a mount point has gone.
    const clear = (name) => { try { if (!fs.statSync(name + "/.env").size) { fs.unlinkSync(name + "/.env"); fs.rmdirSync(name); } } catch {} };
    const places = ["a/x", "b/x", "c/x"], pause = new Int32Array(new SharedArrayBuffer(4));
    for (let at = 0, turn = 1, end = Date.now() + 60_000; Date.now() < end; turn++) {
      // In bursts, so that commands also start between two of them, or while one begins or ends.
      if (turn % 400 === 0) Atomics.wait(pause, 0, 0, Math.random() * 200);
      const next = (at + 1) % 3;
      try { fs.renameSync(places[at], places[next]); at = next; } catch { clear(places[next]); if (!fs.existsSync(places[at])) at = next; }
      for (let wait = Math.random() * 20_000; wait > 0; wait--);
    }`], { cwd: workspace, stdio: "ignore" });
  await once(mover, "spawn");
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  let ran = 0;
  for (let run = 0; run < 30; run++) {
    // A masked folder may still move during the command; its mask moves with it.
    const command = "for turn in 1 2 3 4 5 6 7 8 9 10; do cat a/x/.env b/x/.env c/x/.env 2>/dev/null; done; true";
    const result = await bash({ command }, { workspace, sandbox }).catch((error) => {
      assert.equal(error.kind, "setup-failed", error.message);
    });
    if (!result) continue;
    ran++;
    assert.equal(result.stdout, "", `run ${run}`);
  }
  assert.ok(ran > 0, "every command was refused");
});
