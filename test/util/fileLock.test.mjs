import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { spawn } from "node:child_process";
import { promisify } from "node:util";
import { killableEnv } from "../fixtures/childProcess.mjs";

const execFileAsync = promisify(execFile);
const root = path.dirname(fileURLToPath(import.meta.url));
const fileLockModule = pathToFileURL(path.resolve(root, "../../src/util/fileLock.ts")).href;

test("the lock path is not visible until its owner record is complete", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-owner-publish-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const lockPath = path.join(directory, "state.lock");
  const { withFileLock } = await import(fileLockModule);
  for (const method of ["open", "writeFile"]) {
    const original = fs[method];
    t.mock.method(fs, method, async (file, ...args) => {
      if (path.basename(file) === "owner.json") await assert.rejects(fs.stat(lockPath), { code: "ENOENT" });
      return original(file, ...args);
    });
  }
  await withFileLock(lockPath, async () => {
    const owner = JSON.parse(await fs.readFile(path.join(lockPath, "owner.json"), "utf8"));
    assert.equal(owner.pid, process.pid);
    assert.ok(owner.token);
  });
});

const waitForFile = async (file, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { await fs.access(file); return true; }
    catch { await new Promise((resolve) => setTimeout(resolve, 5)); }
  }
  return false;
};

test("cross-process file locks prevent concurrent read-modify-write loss", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-lock-test-"));
  const lockPath = path.join(directory, "state.lock");
  const dataPath = path.join(directory, "state.txt");
  await fs.writeFile(dataPath, "");

  const worker = `
    import { withFileLock } from ${JSON.stringify(fileLockModule)};
    import { readFile, writeFile } from "node:fs/promises";
    const [lockPath, dataPath, value] = process.argv.slice(1);
    await withFileLock(lockPath, async () => {
      const current = await readFile(dataPath, "utf8");
      await new Promise((resolve) => setTimeout(resolve, 25));
      await writeFile(dataPath, current + value + "\\n");
    });
  `;

  try {
    await Promise.all(Array.from({ length: 8 }, (_, index) => execFileAsync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", worker, lockPath, dataPath, String(index)],
      { env: killableEnv(), timeout: 10_000 },
    )));
    assert.deepEqual((await fs.readFile(dataPath, "utf8")).trim().split("\n").sort(), [
      "0", "1", "2", "3", "4", "5", "6", "7",
    ]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("competing stale-lock reapers do not delete a replacement live lock", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-stale-lock-test-"));
  const lockPath = path.join(directory, "state.lock");
  const markers = path.join(directory, "markers");
  await fs.mkdir(markers);
  await fs.mkdir(lockPath);
  await fs.writeFile(path.join(lockPath, "owner.json"), JSON.stringify({ pid: 2147483647, token: "stale" }));

  const worker = `
    import promises from "node:fs/promises";
    import { existsSync } from "node:fs";
    import path from "node:path";
    const [lockPath, role, markers] = process.argv.slice(1);
    const marker = (name) => path.join(markers, name);
    const pause = async (name) => { while (!existsSync(marker(name))) await new Promise((resolve) => setTimeout(resolve, 5)); };
    const originalRm = promises.rm.bind(promises);
    const originalRename = promises.rename.bind(promises);
    const reaping = async (operation) => {
      if (role === "first") {
        await promises.writeFile(marker("first-reaper"), "1");
        await pause("allow-first-rm");
        await operation();
        await promises.writeFile(marker("first-removed"), "1");
        await pause("release-first");
        return;
      }
      await promises.writeFile(marker("second-reaper"), "1");
      await pause("release-second");
      await operation();
      await promises.writeFile(marker("second-removed"), "1");
      await pause("release-second-return");
    };
    promises.rm = async (target, options) => {
      if (target !== lockPath) return originalRm(target, options);
      return reaping(() => originalRm(target, options));
    };
    promises.rename = async (source, destination) => {
      if (source !== lockPath) return originalRename(source, destination);
      return reaping(() => originalRename(source, destination));
    };
    const { withFileLock } = await import(${JSON.stringify(fileLockModule)});
    await withFileLock(lockPath, async () => {
      await promises.writeFile(marker(role + "-entered"), "1");
      await pause("release-actions");
    });
  `;

  const children = [];
  const startWorker = (role) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", worker, lockPath, role, markers],
      { env: killableEnv(), stdio: "ignore" });
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(`${role} exited with ${signal ?? code}`)));
    });
    children.push({ child, exited });
  };
  startWorker("first");
  try {
    assert.equal(await waitForFile(path.join(markers, "first-reaper")), true, "first reaper observes the stale lock");
    startWorker("second");
    const secondObservedStaleLock = await waitForFile(path.join(markers, "second-reaper"), 1000);
    await fs.writeFile(path.join(markers, "allow-first-rm"), "1");
    assert.equal(await waitForFile(path.join(markers, "first-removed")), true, "first reaper moves the stale lock");
    await fs.mkdir(lockPath);
    await fs.writeFile(path.join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, token: "live" }));
    await fs.writeFile(path.join(markers, "release-first"), "1");
    await fs.writeFile(path.join(markers, "release-second"), "1");
    if (secondObservedStaleLock) {
      assert.equal(await waitForFile(path.join(markers, "second-removed"), 1000), true, "second reaper finishes stale cleanup");
      await fs.writeFile(path.join(markers, "release-second-return"), "1");
    }

    const lockEntries = await fs.readdir(directory);
    const owners = await Promise.all(lockEntries.filter((name) => name === "state.lock" || name.startsWith("state.lock.stale-")).map(async (name) => {
      try { return JSON.parse(await fs.readFile(path.join(directory, name, "owner.json"), "utf8")); }
      catch { return undefined; }
    }));
    assert.ok(owners.some((owner) => owner?.token === "live"), "a reaper must preserve the replacement owner's lock");
  } finally {
    for (const name of ["allow-first-rm", "release-first", "release-second", "release-second-return", "release-actions"]) {
      await fs.writeFile(path.join(markers, name), "1").catch(() => undefined);
    }
    for (const name of await fs.readdir(directory)) {
      if (name !== "state.lock" && !name.startsWith("state.lock.stale-")) continue;
      try {
        const owner = JSON.parse(await fs.readFile(path.join(directory, name, "owner.json"), "utf8"));
        if (owner.token === "live") await fs.rm(path.join(directory, name), { recursive: true, force: true });
      } catch {}
    }
    await Promise.all(children.map(({ exited }) => exited.catch(() => undefined)));
    await fs.rm(directory, { recursive: true, force: true });
  }
});

const DEAD_PID = 2147483647;

async function lockFixture(t, prefix) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const lockPath = path.join(directory, "state.lock");
  const { withFileLock, processIdentity } = await import(fileLockModule);
  const identity = await processIdentity(process.pid);
  const liveOwner = (token) => ({ pid: process.pid, token, ...(identity ?? {}) });
  const install = async (target, owner, raw = JSON.stringify(owner)) => {
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "owner.json"), raw);
  };
  const tokenAt = async (target) => {
    try { return JSON.parse(await fs.readFile(path.join(target, "owner.json"), "utf8"))?.token; }
    catch { return undefined; }
  };
  return { directory, lockPath, withFileLock, liveOwner, install, tokenAt };
}

test("a reaper gives a lock back when its owner changed after the stale check", async (t) => {
  const { lockPath, withFileLock, liveOwner, install, tokenAt } = await lockFixture(t, "penguin-reap-race-");
  await install(lockPath, { pid: DEAD_PID, token: "dead" });
  const original = fs.rename;
  let swapped = false;
  t.mock.method(fs, "rename", async (source, destination) => {
    // Between the reaper's stale check and its rename, the dead owner's lock
    // is released and a live process acquires the lock.
    if (!swapped && source === lockPath && destination.includes(".stale-")) {
      swapped = true;
      await fs.rm(lockPath, { recursive: true, force: true });
      await install(lockPath, liveOwner("live"));
    }
    return original(source, destination);
  });
  await assert.rejects(withFileLock(lockPath, async () => assert.fail("acquired a live lock"), 150), { code: "LOCKED" });
  assert.equal(swapped, true);
  assert.equal(await tokenAt(lockPath), "live");
});

test("release never removes a lock that another owner installed", async (t) => {
  const { directory, lockPath, withFileLock, liveOwner, install, tokenAt } = await lockFixture(t, "penguin-release-race-");
  const original = fs.rename;
  let swapped = false;
  await withFileLock(lockPath, async () => {
    t.mock.method(fs, "rename", async (source, destination) => {
      // Between release reading its token and moving the lock, the lock
      // directory is replaced by another owner's.
      if (!swapped && source === lockPath && destination.includes(".stale-")) {
        swapped = true;
        await original(lockPath, `${lockPath}.stale-displaced`);
        await install(lockPath, liveOwner("other"));
      }
      return original(source, destination);
    });
  });
  assert.equal(swapped, true);
  assert.equal(await tokenAt(lockPath), "other");
  // The releasing owner's own lock, wherever it went, is cleaned up.
  assert.deepEqual((await fs.readdir(directory)).filter((name) => name.includes(".stale-")), []);
});

test("a live lock is never reclaimed and acquisition times out", async (t) => {
  const { directory, lockPath, withFileLock, liveOwner, install, tokenAt } = await lockFixture(t, "penguin-live-lock-");
  await install(lockPath, liveOwner("holder"));
  const started = Date.now();
  await assert.rejects(withFileLock(lockPath, async () => assert.fail("entered"), 120), { code: "LOCKED" });
  assert.ok(Date.now() - started >= 100);
  assert.equal(await tokenAt(lockPath), "holder");
  assert.deepEqual((await fs.readdir(directory)).sort(), ["state.lock"]);
});

test("the lock is released when the action throws", async (t) => {
  const { directory, lockPath, withFileLock } = await lockFixture(t, "penguin-release-error-");
  await assert.rejects(withFileLock(lockPath, async () => { throw new Error("boom"); }), /boom/);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.equal(await withFileLock(lockPath, async () => "again", 200), "again");
});

test("malformed owner records are recovered after the grace period without crashing", async (t) => {
  const { directory, lockPath, withFileLock, install } = await lockFixture(t, "penguin-malformed-owner-");
  const old = new Date(Date.now() - 60_000);
  for (const raw of ["null", "[]", "42", "{\"pid\":\"1\",\"token\":5}", "{", ""]) {
    await install(lockPath, undefined, raw);
    await fs.utimes(lockPath, old, old);
    await fs.writeFile(`${lockPath}.stale-junk`, "not a directory");
    assert.equal(await withFileLock(lockPath, async () => "ok", 1_000), "ok", JSON.stringify(raw));
    await fs.rm(`${lockPath}.stale-junk`, { force: true });
  }
  // A malformed record that is still fresh may be a lock being installed.
  await install(lockPath, undefined, "null");
  await assert.rejects(withFileLock(lockPath, async () => "entered", 100), { code: "LOCKED" });
  await fs.rm(lockPath, { recursive: true, force: true });
  // Malformed reaper markers and quarantines do not break acquisition or release.
  await fs.writeFile(`${lockPath}.reap-old`, "null");
  await fs.utimes(`${lockPath}.reap-old`, old, old);
  await install(`${lockPath}.stale-old`, undefined, "{");
  await fs.utimes(`${lockPath}.stale-old`, old, old);
  assert.equal(await withFileLock(lockPath, async () => "clean", 1_000), "clean");
  assert.deepEqual(await fs.readdir(directory), []);
});

test("abandoned pending directories of dead acquirers are removed during recovery", async (t) => {
  const { directory, lockPath, withFileLock, install } = await lockFixture(t, "penguin-pending-");
  await install(lockPath, { pid: DEAD_PID, token: "dead" });
  await install(`${lockPath}.pending-abandoned`, { pid: DEAD_PID, token: "pending" });
  assert.equal(await withFileLock(lockPath, async () => "ok", 1_000), "ok");
  assert.deepEqual(await fs.readdir(directory), []);
});

test("a direct attempt takes the lock only while nobody has it or puts it in order", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-lock-sync-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const lockPath = path.join(directory, "state.lock");
  const { processIdentity, tryFileLockSync, withFileLock } = await import(fileLockModule);
  const owner = { pid: process.pid, ...await processIdentity(process.pid) };
  let ran = 0;
  const attempt = () => tryFileLockSync(lockPath, owner, () => { ran++; });
  assert.equal(attempt(), true);
  await withFileLock(lockPath, async () => assert.equal(attempt(), false));
  await fs.writeFile(`${lockPath}.reap-other`, "");
  assert.equal(attempt(), false);
  await fs.rm(`${lockPath}.reap-other`);
  // Whoever waits meanwhile gets it afterwards, also when the action fails.
  let waiting;
  assert.throws(() => tryFileLockSync(lockPath, owner, () => {
    waiting = withFileLock(lockPath, async () => { ran++; });
    throw new Error("failed");
  }), /failed/);
  await waiting;
  assert.equal(ran, 2);
  assert.deepEqual(await fs.readdir(directory), []);
});
