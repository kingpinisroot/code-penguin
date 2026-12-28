// What an application that was killed during a command left in projects is gone once Penguin has started again.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { main } from "../../src/cli.ts";
import { startDesktop } from "../../src/desktop/server.ts";
import { removeLeftovers } from "../../src/sandbox/stand-ins.ts";
import { ownerIsAlive, processIdentity } from "../../src/util/fileLock.ts";

const skip = process.platform !== "linux" || !fs.existsSync("/usr/bin/bwrap");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } }).trim();
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const present = (file) => !!fs.lstatSync(file, { throwIfNoEntry: false });

/** A project whose configuration includes a file that only the branch `topic` has. */
function setup(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-leftovers-")));
  const names = ["HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "PENGUIN_HOME"], saved = names.map((name) => [name, process.env[name]]);
  Object.assign(process.env, { HOME: path.join(temp, "home"), XDG_RUNTIME_DIR: path.join(temp, "runtime"), PENGUIN_HOME: path.join(temp, "state") });
  delete process.env.XDG_CONFIG_HOME;
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(temp, { recursive: true, force: true });
  });
  fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { mode: 0o700 });
  write(path.join(process.env.HOME, ".gitconfig"), "[user]\n\tname = t\n\temail = t@example.invalid\n");
  const workspace = path.join(temp, "project"), elsewhere = path.join(temp, "elsewhere");
  for (const folder of [workspace, elsewhere]) fs.mkdirSync(folder);
  git(workspace, "init", "-q", "-b", "main");
  git(workspace, "commit", "-q", "--allow-empty", "-m", "one");
  git(workspace, "checkout", "-q", "-b", "topic");
  write(path.join(workspace, "tools/git/team.config"), "[alias]\n\tteam = status\n");
  git(workspace, "add", ".");
  git(workspace, "commit", "-qm", "two");
  git(workspace, "checkout", "-q", "main");
  git(workspace, "config", "include.path", "../tools/git/team.config");
  const included = path.join(workspace, "tools/git/team.config"), commondir = path.join(workspace, ".git/commondir");
  return { temp, workspace, elsewhere, included, commondir, record: path.join(process.env.XDG_RUNTIME_DIR, "penguin-sandbox/stand-ins.json") };
}

/** Another Penguin, in the middle of a command. */
async function application(t, temp, workspace) {
  const program = path.join(temp, "application.mjs");
  write(program, `
    import { SandboxManager } from ${JSON.stringify(new URL("../../src/sandbox/manager.ts", import.meta.url).href)};
    const [workspace] = process.argv.slice(2);
    const { child } = await new SandboxManager("workspace-write", [], workspace).execute("/bin/sh", ["-c", "echo ready; sleep 60"], workspace, {}, "ignore");
    child.stdout.once("data", () => console.log("running"));`);
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), program, workspace],
    { stdio: ["ignore", "pipe", "inherit"], cwd: path.dirname(path.dirname(import.meta.dirname)) });
  t.after(() => child.kill("SIGKILL"));
  await once(child.stdout, "data");
  return { kill: async () => {
    child.kill("SIGKILL");
    await once(child, "exit");
  } };
}

const starts = {
  "the CLI": async (_t, folder) => {
    assert.equal(await main({ argv: ["session", "list"], cwd: folder, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }), 0);
  },
  "the desktop app": async (t, folder) => {
    const { server } = await startDesktop({ cwd: folder });
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  },
};
/** Starting does not wait for it. */
async function gone(file) {
  for (let attempt = 0; attempt < 100 && present(file); attempt++) await delay(20);
  return !present(file);
}

for (const [name, start] of Object.entries(starts)) {
  test(`starting ${name} puts away what a killed application left in any project`, { skip }, async (t) => {
    const { temp, workspace, elsewhere, included, commondir, record } = setup(t);
    const { kill } = await application(t, temp, workspace);
    await kill();
    assert.deepEqual([present(included), present(commondir)], [true, true]);
    assert.throws(() => git(workspace, "checkout", "-q", "topic"), /would be overwritten by checkout/);
    await start(t, elsewhere);
    assert.equal(await gone(record), true, "nothing is left on record");
    assert.deepEqual([present(included), present(path.join(workspace, "tools")), present(commondir)], [false, false, false]);
    git(workspace, "checkout", "-q", "topic");
    assert.equal(git(workspace, "status", "--porcelain"), "");
  });
}

test("starting removes neither what somebody has changed nor what another application still uses", { skip }, async (t) => {
  const { temp, workspace, elsewhere, included, commondir, record } = setup(t);
  const { kill } = await application(t, temp, workspace);
  const own = "[alias]\n\tmine = status\n";
  for (const start of Object.values(starts)) {
    await start(t, elsewhere);
    await delay(300);
    assert.deepEqual([present(included), present(commondir)], [true, true], "in use");
  }
  await kill();
  fs.writeFileSync(included, own);
  // Files that merely look like ours are on no record.
  const foreign = path.join(elsewhere, "commondir");
  fs.writeFileSync(foreign, ".\n");
  await starts["the CLI"](t, elsewhere);
  assert.equal(await gone(record), true);
  assert.deepEqual([fs.readFileSync(included, "utf8"), present(commondir), present(foreign)], [own, false, true]);
});

test("a number that another process had before this one does not keep its files", { skip }, async (t) => {
  const { elsewhere, commondir, record } = setup(t);
  const { bootId, startTime } = await processIdentity(process.pid);
  // In a container every start of the application can have the same number.
  fs.mkdirSync(path.dirname(record), { mode: 0o700 });
  fs.writeFileSync(commondir, ".\n");
  fs.writeFileSync(record, JSON.stringify([[commondir, { content: ".\n", folders: [], users: [{ pid: process.pid, bootId, startTime: `${Number(startTime) - 1}`, id: "x" }] }]]));
  await starts["the CLI"](t, elsewhere);
  assert.equal(await gone(commondir), true);
});

test("a killed process releases its stand-ins before its parent reaps it", { skip: process.platform !== "linux" }, async (t) => {
  const { commondir, record } = setup(t);
  // Keep the parent's event loop from reaping its child until we close stdin.
  const parent = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const child = require("node:child_process").spawn("/usr/bin/sleep", ["60"]);
    fs.writeSync(1, String(child.pid));
    fs.readSync(0, Buffer.alloc(1));
    child.kill("SIGKILL");
  `], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(parent, "exit");
  t.after(async () => { parent.stdin.end(); await exited; });
  const pid = Number((await once(parent.stdout, "data"))[0]);
  const owner = { pid, ...await processIdentity(pid), id: "x" };
  fs.mkdirSync(path.dirname(record), { mode: 0o700 });
  fs.writeFileSync(commondir, ".\n");
  fs.writeFileSync(record, JSON.stringify([[commondir, { content: ".\n", folders: [], users: [owner] }]]));
  await removeLeftovers();
  assert.equal(present(commondir), true);

  process.kill(pid, "SIGKILL");
  const state = () => fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2];
  for (let attempt = 0; attempt < 100 && state() !== "Z"; attempt++) await delay(10);
  assert.equal(state(), "Z");
  await removeLeftovers();
  assert.equal(present(commondir), false);
  assert.equal(present(record), false);
  assert.equal(await ownerIsAlive({ pid }), false, "owner without boot ID or start time");
});

test("starting leaves no trace where there is nothing to put away", { skip }, async (t) => {
  const { elsewhere, record } = setup(t);
  for (const start of Object.values(starts)) await start(t, elsewhere);
  await delay(100);
  assert.equal(present(path.dirname(record)), false);
});
