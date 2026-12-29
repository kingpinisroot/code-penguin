import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readlinkSync, rmSync, mkdirSync, statSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import { bundleScanWorkerPlugin } from "../../scripts/bundle-scan-worker.js";
import { LinuxBubblewrapProvider } from "../../src/sandbox/linux.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { WorkspaceScanner } from "../../src/sandbox/workspace-scanner.ts";
import { bash } from "../../src/tools/bash.ts";
import { killableEnv } from "../fixtures/childProcess.mjs";
import { currentOutcome, sandboxFor } from "../fixtures/scan-compare.mjs";

const skip = process.platform !== "linux" || process.arch !== "x64";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function project(t) {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "penguin-scanner-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspace = path.join(temp, "project");
  await mkdir(path.join(workspace, "a"), { recursive: true });
  await writeFile(path.join(workspace, "a/.env"), "secret");
  await writeFile(path.join(workspace, "a/plain"), "plain");
  return { temp, workspace };
}
const requestFor = (workspace) => {
  const { dev, ino } = statSync(workspace, { bigint: true });
  return { workspace, dev, ino, cwd: workspace, rules: sandboxFor(workspace).denyRules, home: homedir(), protectGit: true, maxEntries: 150_000, maxGitFolders: 128 };
};
/** Files and folders below `workspace` this process has open, on any thread. */
const openBelow = (workspace) => readdirSync("/proc/self/fd").flatMap((fd) => {
  try { return [readlinkSync(`/proc/self/fd/${fd}`)]; } catch { return []; }
}).filter((target) => target.startsWith(workspace));

/** By a real command with the usual scanner. */
const bubblewrapWorks = (workspace) => bash({ command: "true" }, { workspace }).then(({ exitCode }) => exitCode === 0, () => false);

/** A scanner that starts these workers, one per start; the real one once they are used up. */
function scannerWith(...sources) {
  const started = [];
  const scanner = new WorkspaceScanner(() => {
    const source = sources.shift();
    const worker = source === undefined ? new Worker(new URL("../../src/sandbox/workspace-scan-worker.ts", import.meta.url), { env: {} })
      : typeof source === "function" ? source() : new Worker(source, { eval: true, execArgv: [] });
    started.push(worker);
    return worker;
  });
  return { scanner, started };
}
const answer = (value) => `const { parentPort } = require("node:worker_threads"); parentPort.on("message", () => parentPort.postMessage(${value}));`;

const broken = {
  "cannot start": [() => { throw new Error("no more threads"); }, /no more threads/],
  "exits without an answer": ["process.exit(0)", /inspection ended unexpectedly/],
  "exits when asked": [`require("node:worker_threads").parentPort.on("message", () => process.exit(0))`, /inspection ended unexpectedly/],
  "throws": [`require("node:worker_threads").parentPort.on("message", () => { throw new Error("broken worker"); })`, /inspection failed: broken worker/],
  "does not compile": ["this is not JavaScript", /inspection failed/],
  "runs out of memory": [() => new Worker(`const { parentPort } = require("node:worker_threads"); parentPort.on("message", () => { const all = []; for (;;) all.push(new Array(1e5).fill(all.length + 0.5)); })`,
    { eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 16 } }), /inspection failed/],
  "answers nothing": [answer("undefined"), /invalid answer/],
  "answers without a result": [answer("{ events: [] }"), /invalid answer/],
  "answers with another version's result": [answer("{ events: [], hardlinks: [] }"), /invalid answer/],
  "answers without events": [answer("{ hardlinks: new Map() }"), /invalid answer/],
  "reports success and failure": [answer(`{ events: [], hardlinks: new Map(), failure: { message: "x" } }`), /invalid answer/],
  "reports a failure": [answer(`{ events: [], failure: { message: "disk error", code: "EIO" } }`), /disk error/],
  "reports an empty failure": [answer(`{ events: [], failure: { message: "" } }`), /Sandbox setup failed/],
};

for (const [name, [source, expected]] of Object.entries(broken)) {
  test(`no command runs when the scan worker ${name}`, { skip }, async (t) => {
    const { workspace } = await project(t);
    const { scanner } = scannerWith(source);
    const sandbox = new SandboxManager("workspace-write", [], workspace, [], "blocked", undefined, false, [], [], new LinuxBubblewrapProvider(scanner));
    const run = async () => {
      const result = await bash({ command: "touch ran; cat a/.env 2>/dev/null || true" }, { workspace, sandbox });
      if (result.exitCode !== 0) throw new Error(result.stderr);
      return result;
    };
    await assert.rejects(run(), expected);
    assert.equal(existsSync(path.join(workspace, "ran")), false, "the command did not run");
    assert.deepEqual(openBelow(workspace), []);
    // The next command gets a new worker and full protection.
    if (!await bubblewrapWorks(workspace)) return t.skip("Bubblewrap unavailable");
    assert.equal((await run()).stdout, "");
    assert.equal(existsSync(path.join(workspace, "ran")), true);
  });
}

const unchecked = {
  "exits": [`require("node:worker_threads").parentPort.on("message", () => process.exit(0))`, /inspection ended unexpectedly/],
  "answers nothing": [answer("undefined"), /invalid answer/],
  "answers like a scan": [answer("{ events: [], hardlinks: new Map() }"), /invalid answer/],
  "reports a failure": [answer(`{ checked: true, failure: "disk error" }`), /disk error/],
  "finds a change every time": [answer(`{ checked: true, moved: "/somewhere" }`), /moved or replaced while the sandbox was being prepared.*"\/somewhere"/],
};

for (const [name, [source, expected]] of Object.entries(unchecked)) {
  test(`no command runs when the worker that checks the mounts ${name}`, { skip }, async (t) => {
    const { workspace } = await project(t);
    if (!await bubblewrapWorks(workspace)) return t.skip("Bubblewrap unavailable");
    // The first worker scans, the second one checks.
    const { scanner } = scannerWith(undefined, source);
    const sandbox = new SandboxManager("workspace-write", [], workspace, [], "blocked", undefined, false, [], [], new LinuxBubblewrapProvider(scanner));
    await assert.rejects(bash({ command: "touch ran" }, { workspace, sandbox }), expected);
    assert.equal(existsSync(path.join(workspace, "ran")), false, "the command did not run");
    assert.deepEqual(openBelow(workspace), []);
  });
}

test("a worker that fails between two scans is replaced and does not end the application", { skip }, async (t) => {
  const { workspace } = await project(t);
  const { scanner, started } = scannerWith(`const { parentPort } = require("node:worker_threads"); parentPort.on("message", (message) => {
    if (message === "release") throw new Error("too late"); parentPort.postMessage({ events: [], hardlinks: new Map() }); });`);
  await scanner.scan(requestFor(workspace), undefined, () => {});
  await new Promise((resolve) => started[0].once("exit", resolve));
  const events = [];
  await scanner.scan(requestFor(workspace), undefined, (event) => { events.push(event); });
  assert.deepEqual(events, [{ kind: "mask", relative: "a/.env", directory: false }]);
  assert.equal(started.length, 2);
});

test("a worker that ends while its findings are mounted refuses the command and is not used again", { skip }, async (t) => {
  const { workspace } = await project(t);
  const { scanner, started } = scannerWith();
  // The report is complete, but the Git folders the worker kept open are not held any more.
  await assert.rejects(scanner.scan(requestFor(workspace), undefined, () => started[0].terminate()), /inspection ended unexpectedly/);
  const events = [];
  // A parked dead worker would never answer; the signal ends the test instead of hanging it.
  await scanner.scan(requestFor(workspace), AbortSignal.timeout(10_000), (event) => { events.push(event.relative); });
  assert.deepEqual(events, ["a/.env"]);
  assert.equal(started.length, 2);
});

test("the worker is reused, but every scan sees the current files", { skip }, async (t) => {
  const { temp, workspace } = await project(t);
  const { scanner, started } = scannerWith();
  const masks = async () => {
    const found = [];
    await scanner.scan(requestFor(workspace), undefined, (event) => { if (event.kind === "mask") found.push(event.relative); });
    return found;
  };
  assert.deepEqual(await masks(), ["a/.env"]);
  await writeFile(path.join(workspace, "a/.env.new"), "secret");
  assert.deepEqual(await masks(), ["a/.env", "a/.env.new"]);
  await link(path.join(workspace, "a/plain"), path.join(temp, "outside"));
  assert.deepEqual(await masks(), ["a/.env", "a/.env.new", "a/plain"]);
  await rm(path.join(workspace, "a/.env"));
  await symlink("plain", path.join(workspace, "a/.env"));
  await assert.rejects(masks(), { message: "Protected workspace path is a symlink: a/.env" });
  await rm(path.join(workspace, "a/.env"));
  assert.deepEqual(await masks(), ["a/.env.new", "a/plain"]);
  assert.equal(started.length, 2, "only the failed scan cost its worker");
});

test("an unused worker ends after five minutes", { skip }, async (t) => {
  const { workspace } = await project(t);
  const { scanner, started } = scannerWith();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await scanner.scan(requestFor(workspace), undefined, () => {});
  const ended = new Promise((resolve) => started[0].once("exit", resolve));
  t.mock.timers.tick(5 * 60_000);
  await ended;
  await scanner.scan(requestFor(workspace), undefined, () => {});
  assert.equal(started.length, 2);
  t.mock.timers.tick(5 * 60_000);
});

test("the five minutes start again with every use, and never end a running scan", { skip }, async (t) => {
  const { workspace } = await project(t);
  const { scanner, started } = scannerWith();
  let ended = false;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await scanner.scan(requestFor(workspace), undefined, () => {});
  started[0].once("exit", () => { ended = true; });
  t.mock.timers.tick(4 * 60_000);
  // Longer than what was left of the first five minutes.
  await scanner.scan(requestFor(workspace), undefined, () => { t.mock.timers.tick(4 * 60_000); });
  t.mock.timers.tick(4 * 60_000);
  await scanner.scan(requestFor(workspace), undefined, () => {});
  assert.deepEqual([started.length, ended], [1, false]);
  t.mock.timers.tick(5 * 60_000);
});

test("Git folders and files stay open until they are mounted, so no other can take their inode number", { skip }, async (t) => {
  const { workspace } = await project(t);
  for (const folder of ["sub/.git/objects", "sub/.git/refs", "linked"]) await mkdir(path.join(workspace, folder), { recursive: true });
  await writeFile(path.join(workspace, "sub/.git/HEAD"), "ref: refs/heads/main\n");
  await writeFile(path.join(workspace, "sub/.git/config"), "");
  await writeFile(path.join(workspace, "linked/.git"), "gitdir: ../nowhere\n");
  const { scanner } = scannerWith();
  const seen = [];
  await scanner.scan(requestFor(workspace), undefined, (event) => {
    if (event.kind === "mask") return;
    const target = path.join(workspace, event.relative);
    assert.ok(openBelow(workspace).includes(target), `${event.relative} is open`);
    rmSync(target, { recursive: true });
    mkdirSync(target);
    assert.notEqual(statSync(target, { bigint: true }).ino, event.ino);
    seen.push(event.relative);
  });
  assert.deepEqual(seen, ["linked/.git", "sub/.git"]);
  // Closed with the next message at the latest, also after a finding that could not be applied.
  await scanner.scan(requestFor(workspace), undefined, () => {}).catch(() => {});
  assert.deepEqual(openBelow(workspace), []);
  await assert.rejects(scanner.scan(requestFor(workspace), undefined, () => { throw new Error("not mounted"); }), /not mounted/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(openBelow(workspace), []);
});

test("stopping a run ends its scan at once with the caller's reason", { skip }, async (t) => {
  const { workspace } = await project(t);
  const reason = new Error("stopped by the user");
  // Never answers, like a scan of a slow disk.
  const { scanner, started } = scannerWith("setInterval(() => {}, 1000)");
  const controller = new AbortController();
  const scan = scanner.scan(requestFor(workspace), controller.signal, () => {});
  setTimeout(() => controller.abort(reason), 50);
  await assert.rejects(scan, (error) => error === reason);
  await new Promise((resolve) => started[0].once("exit", resolve));
  await assert.rejects(scanner.scan(requestFor(workspace), controller.signal, () => {}), (error) => error === reason);
  assert.equal(started.length, 1, "a stopped run starts no worker");
  const outcome = await currentOutcome(workspace, { signal: controller.signal });
  assert.equal(outcome.error, reason.message);

  // Through the tool, in the middle of a real scan.
  const running = new AbortController();
  const result = bash({ command: "touch ran" }, { workspace, signal: running.signal });
  setImmediate(() => running.abort(reason));
  await assert.rejects(result);
  assert.equal(existsSync(path.join(workspace, "ran")), false);
});

test("at most four scans run at once; the others wait their turn or leave when they are stopped", { skip }, async (t) => {
  const { workspace } = await project(t);
  const { scanner, started } = scannerWith();
  let running = 0, most = 0;
  const one = async (signal) => {
    const found = [];
    await scanner.scan(requestFor(workspace), signal, async (event) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      found.push(event.relative);
    });
    return found;
  };
  const controller = new AbortController();
  const scans = Array.from({ length: 12 }, () => one());
  const stopped = [one(controller.signal), one(controller.signal)];
  scans.push(one());
  controller.abort(new Error("stopped while waiting"));
  for (const scan of stopped) await assert.rejects(scan, /stopped while waiting/);
  for (const found of await Promise.all(scans)) assert.deepEqual(found, ["a/.env"]);
  assert.ok(started.length <= 4 && most <= 4, `${started.length} workers, ${most} at once`);
});

test("a new scan does not overtake one that was just given its turn", { skip }, async (t) => {
  const { workspace } = await project(t);
  const { scanner, started } = scannerWith();
  // After a failed assertion too, no scan may keep the process alive.
  const finishes = [];
  t.after(() => finishes.forEach((finish) => finish()));
  /** A scan that stays in its place until `finish` is called. */
  const hold = () => {
    let finish, enter;
    const finished = new Promise((resolve) => { finish = resolve; });
    finishes.push(finish);
    const entered = new Promise((resolve) => { enter = resolve; });
    return { finish, entered, done: scanner.scan(requestFor(workspace), undefined, () => { enter(); return finished; }) };
  };
  // One more caller at every possible moment of the handover: `ticks` microtasks after the first scan returned its worker.
  for (let ticks = 0; ticks < 6; ticks++) {
    const scans = [hold(), hold(), hold(), hold()];
    await Promise.all(scans.map(({ entered }) => entered));
    scans.push(hold());
    const late = new Promise((resolve) => {
      const restore = started.map((worker) => {
        const send = worker.postMessage;
        worker.postMessage = async (message) => {
          send.call(worker, message);
          if (message !== "release") return;
          restore.forEach((undo) => undo());
          for (let tick = 0; tick < ticks; tick++) await null;
          resolve(hold());
        };
        return () => { worker.postMessage = send; };
      });
    });
    scans[0].finish();
    scans.push(await late);
    await new Promise((resolve) => setImmediate(resolve));
    // Three still run and one worker is free again: a fifth scan at the same time would have started a fifth worker.
    assert.equal(started.length, 4, `a caller ${ticks} microtasks later`);
    for (const scan of scans) scan.finish();
    await Promise.all(scans.map(({ done }) => done));
  }
});

test("a failed scan and a caller that stops waiting both give their place back", { skip, timeout: 30_000 }, async (t) => {
  const { workspace } = await project(t);
  const { scanner } = scannerWith();
  const finishes = [];
  t.after(() => finishes.forEach((finish) => finish()));
  /** A scan that stays in its place until `finish` is called. */
  const hold = (signal) => {
    let finish, enter;
    const finished = new Promise((resolve) => { finish = resolve; });
    finishes.push(finish);
    const entered = new Promise((resolve) => { enter = resolve; });
    return { finish, entered, done: scanner.scan(requestFor(workspace), signal, () => { enter(); return finished; }) };
  };
  for (let failed = 0; failed < 5; failed++) {
    await assert.rejects(scanner.scan(requestFor(workspace), undefined, () => { throw new Error("cannot mount"); }), /cannot mount/);
  }
  const first = [hold(), hold(), hold(), hold()];
  await Promise.all(first.map(({ entered }) => entered));
  const controller = new AbortController();
  const waiting = hold(controller.signal);
  controller.abort(new Error("stopped while waiting"));
  await assert.rejects(waiting.done, /stopped while waiting/);
  for (const scan of first) scan.finish();
  await Promise.all(first.map(({ done }) => done));
  // All four places are free again.
  const again = [hold(), hold(), hold(), hold()];
  await Promise.all(again.map(({ entered }) => entered));
  for (const scan of again) scan.finish();
  await Promise.all(again.map(({ done }) => done));
});

async function run(script, cwd) {
  const child = spawn(process.execPath, [script], { cwd, env: killableEnv(), stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(code, 0, stderr);
  return stdout;
}

test("a bundle carries its worker: it scans from any folder and lets the process end", { skip }, async (t) => {
  const { temp, workspace } = await project(t);
  const alone = path.join(temp, "alone");
  await mkdir(alone);
  await build({ entryPoints: [path.join(ROOT, "src/sandbox/linux.ts")], outfile: path.join(alone, "sandbox.mjs"),
    bundle: true, platform: "node", target: "node20", format: "esm", logLevel: "silent", plugins: [bundleScanWorkerPlugin] });
  await writeFile(path.join(alone, "main.mjs"), `
    import { linuxSandboxArgs } from "./sandbox.mjs";
    const workspace = ${JSON.stringify(workspace)};
    const options = { workspace, cwd: workspace, mode: "read-only", network: "blocked",
      denyRules: { workspaceRoot: workspace, basenames: new Set([".env"]), paths: [], statePaths: new Set(), pluginRoots: [] } };
    await linuxSandboxArgs(options);
    console.log((await linuxSandboxArgs(options)).join(" "));`);
  const started = performance.now();
  // No process.exit in there: neither the idle worker nor its timer may keep it alive.
  assert.match(await run(path.join(alone, "main.mjs"), "/"), /--ro-bind \/dev\/null \/workspace\/a\/\.env/);
  assert.ok(performance.now() - started < 20_000);
});

test("the built command line and server carry the worker of the current sources", { skip }, async (t) => {
  const files = ["dist/penguin.mjs", "dist/desktop/server.mjs"].map((file) => path.join(ROOT, file));
  if (!files.every((file) => existsSync(file))) return t.skip("Run npm run build first.");
  const { outputFiles } = await build({ stdin: { contents: `export { scanWorkerSource } from "./src/sandbox/workspace-scan-worker-source.ts";`, resolveDir: ROOT },
    bundle: true, format: "esm", write: false, logLevel: "silent", plugins: [bundleScanWorkerPlugin] });
  const { scanWorkerSource } = await import(`data:text/javascript,${encodeURIComponent(outputFiles[0].text)}`);
  assert.match(scanWorkerSource, /inspection limit/);
  for (const file of files) {
    const text = await readFile(file, "utf8");
    const declaration = /^var scanWorkerSource = (.*);$/m.exec(text);
    assert.ok(declaration, `${file} has no scan worker`);
    const { default: bundled } = await import(`data:text/javascript,${encodeURIComponent(`export default ${declaration[1]}`)}`);
    assert.equal(bundled, scanWorkerSource, `${file} carries another worker`);
  }
});
