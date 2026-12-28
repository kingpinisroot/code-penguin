import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { WatcherRegistry, WATCH_LIMITS, WorkspaceWatcher } from "../../src/desktop/workbench-watch.ts";

const denyEnv = (file) => file.split("/").some((part) => part === ".env" || part.startsWith(".env."));

async function temp(t, prefix) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

/** Collect watcher events; `next(predicate)` resolves with the first match. */
function collector(watcher) {
  const events = [];
  const waiters = [];
  watcher.subscribe((event) => {
    events.push(event);
    for (const waiter of [...waiters]) if (waiter.match(event)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(event); }
  });
  return {
    events,
    next(match, timeout = 4000) {
      const found = events.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for watch event")), timeout);
        waiters.push({ match, resolve: (event) => { clearTimeout(timer); resolve(event); } });
      });
    },
    clear() { events.length = 0; },
  };
}

const changed = (path) => (event) => event.type === "workspace_changed" && event.paths.includes(path);

test("watcher reports debounced changes, follows new and removed folders, and ignores protected paths", { timeout: 30_000 }, async (t) => {
  const root = await temp(t, "penguin-watch-");
  const outside = await temp(t, "penguin-watch-outside-");
  await mkdir(join(root, "src"));
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await symlink(outside, join(root, "linked"));
  const watcher = new WorkspaceWatcher(root, denyEnv, { debounceMs: 50, maxDelayMs: 300 });
  t.after(() => watcher.close());
  await watcher.start();
  assert.equal(watcher.watchedDirectories, 2, "root and src; node_modules and symlinks are not watched");
  const events = collector(watcher);

  await writeFile(join(root, "a.txt"), "a");
  const first = await events.next(changed("a.txt"));
  assert.ok(first.directories.includes(""));
  assert.equal(first.overflow, false);
  await events.next((event) => event.type === "git_changed");

  // A burst is coalesced.
  await delay(200);
  events.clear();
  for (let index = 0; index < 40; index++) await writeFile(join(root, "src", `burst-${index}.txt`), String(index));
  await events.next(changed("src/burst-39.txt"));
  await delay(400);
  const bursts = events.events.filter((event) => event.type === "workspace_changed");
  assert.ok(bursts.length <= 3, `burst delivered as ${bursts.length} events`);

  // New folders are watched; files inside them are reported.
  await mkdir(join(root, "src", "new", "deeper"), { recursive: true });
  await events.next(changed("src/new"));
  await delay(150);
  await writeFile(join(root, "src", "new", "deeper", "inside.txt"), "x");
  await events.next(changed("src/new/deeper/inside.txt"));
  assert.equal(watcher.watchedDirectories, 4);

  // Removed folders stop being watched.
  await rm(join(root, "src", "new"), { recursive: true });
  await events.next(changed("src/new"));
  await delay(200);
  assert.equal(watcher.watchedDirectories, 2);
  assert.ok(!events.events.some((event) => event.type === "workspace_changed" && event.paths.some((path) => path.startsWith("src/new/new"))),
    "a removed folder's own watcher does not invent a child path");

  // Protected, generated and outside-symlink changes are never reported.
  await delay(200);
  events.clear();
  await writeFile(join(root, ".env"), "SECRET=1");
  await writeFile(join(root, ".env.local"), "SECRET=1");
  await writeFile(join(root, "node_modules", "pkg", "index.js"), "x");
  await writeFile(join(outside, "secret.txt"), "x");
  await delay(500);
  assert.deepEqual(events.events.filter((event) => event.type === "workspace_changed"), []);

  watcher.close();
  assert.equal(watcher.watchedDirectories, 0);
  assert.deepEqual(events.events.at(-1), { type: "closed", reason: "shutdown" });
  events.clear();
  await writeFile(join(root, "after-close.txt"), "x");
  await delay(300);
  assert.deepEqual(events.events, []);
});

test("files that Git or the sandbox only hold for a moment are not a change of the repository", { timeout: 30_000 }, async (t) => {
  const root = await temp(t, "penguin-watch-git-");
  const gitDirectory = join(root, ".git");
  await mkdir(gitDirectory);
  const watcher = new WorkspaceWatcher(root, denyEnv, { debounceMs: 50, maxDelayMs: 300, gitDirectory });
  t.after(() => watcher.close());
  await watcher.start();
  const events = collector(watcher);
  for (const name of ["index.lock", "commondir"]) {
    await writeFile(join(gitDirectory, name), ".\n");
    await rm(join(gitDirectory, name));
  }
  await delay(300);
  assert.deepEqual(events.events, []);
  await writeFile(join(gitDirectory, "HEAD"), "ref: refs/heads/topic\n");
  await events.next((event) => event.type === "git_changed");
});

test("watcher enforces directory and path limits and closes when the workspace is removed", { timeout: 30_000 }, async (t) => {
  const parent = await temp(t, "penguin-watch-limits-");
  const root = join(parent, "workspace");
  for (let index = 0; index < 5; index++) await mkdir(join(root, `d${index}`), { recursive: true });
  const watcher = new WorkspaceWatcher(root, () => false, { debounceMs: 30, maxDelayMs: 200, maxDirectories: 3, maxPathsPerEvent: 5 });
  t.after(() => watcher.close());
  const events = collector(watcher);
  await watcher.start();
  assert.equal(watcher.watchedDirectories, 3);
  assert.equal(watcher.limited, true);
  assert.deepEqual(events.events[0], { type: "watch_status", watchedDirectories: 3, limited: true, degraded: false });

  for (let index = 0; index < 12; index++) await writeFile(join(root, `f${index}.txt`), "x");
  const overflow = await events.next((event) => event.type === "workspace_changed" && event.overflow);
  assert.equal(overflow.paths.length, 5);

  await rm(root, { recursive: true });
  const closed = await events.next((event) => event.type === "closed");
  assert.equal(closed.reason, "workspace_removed");
  assert.equal(watcher.isClosed, true);
});

test("watcher registry shares one watcher per key and closes it with the last release", async (t) => {
  const root = await temp(t, "penguin-watch-registry-");
  const registry = new WatcherRegistry();
  let created = 0;
  const create = async () => { created++; const watcher = new WorkspaceWatcher(root, () => false); await watcher.start(); return watcher; };
  const [one, two] = await Promise.all([registry.acquire("k", create), registry.acquire("k", create)]);
  assert.equal(created, 1);
  assert.equal(one.watcher, two.watcher);
  one.release();
  one.release();
  assert.equal(one.watcher.isClosed, false);
  two.release();
  assert.equal(two.watcher.isClosed, true);
  assert.equal(registry.size, 0);
  const three = await registry.acquire("k", create);
  assert.equal(created, 2);
  await registry.closeAll("shutdown");
  assert.equal(three.watcher.isClosed, true);
});

/** Open the NDJSON event stream and read events as they arrive. */
async function openStream(origin, token, query = "") {
  const controller = new AbortController();
  const response = await fetch(`${origin}/api/workbench/events${query}`, { headers: { "X-Penguin-Token": token }, signal: controller.signal });
  if (response.status !== 200) return { status: response.status, body: await response.json() };
  const events = [];
  const waiters = [];
  let ended = false;
  const done = (async () => {
    let buffer = "";
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          const event = JSON.parse(line);
          events.push(event);
          for (const waiter of [...waiters]) if (waiter.match(event)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(event); }
        }
      }
    } catch { /* aborted */ }
    ended = true;
  })();
  return {
    status: 200, events, done, get ended() { return ended; },
    next(match, timeout = 5000) {
      const found = events.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out; got ${JSON.stringify(events.map(({ type }) => type))}`)), timeout);
        waiters.push({ match, resolve: (event) => { clearTimeout(timer); resolve(event); } });
      });
    },
    close: () => controller.abort(),
  };
}

test("event stream is authenticated, reports workspace and git changes, and ends on shutdown", { timeout: 40_000 }, async (t) => {
  const root = await temp(t, "penguin-watch-stream-");
  const workspace = join(root, "project");
  await mkdir(workspace);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(root, "state");
  await mkdir(process.env.PENGUIN_HOME);
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: workspace, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const token = hash.slice(1);

  assert.equal((await fetch(`${origin}/api/workbench/events`)).status, 401);
  assert.equal((await openStream(origin, token, "?projectId=unknown-project")).status, 404);

  const stream = await openStream(origin, token);
  const ready = await stream.next((event) => event.type === "ready");
  assert.equal(typeof ready.projectId, "string");
  assert.equal(ready.seq, 1);
  assert.equal(ready.git, true);
  assert.equal(ready.watchedDirectories, 1, "the workspace root; .git is not walked");
  assert.deepEqual(ready.limits, { ...WATCH_LIMITS });

  await writeFile(join(workspace, "hello.txt"), "hi");
  const change = await stream.next((event) => event.type === "workspace_changed");
  assert.deepEqual([change.directories, change.paths, change.projectId], [[""], ["hello.txt"], ready.projectId]);
  assert.ok(change.seq > ready.seq);
  await stream.next((event) => event.type === "git_changed");
  assert.ok(!JSON.stringify(stream.events).includes(root), "no absolute paths in events");

  // Staging touches only .git: reported as a Git change, not a tree change.
  await delay(400);
  const before = stream.events.length;
  execFileSync("git", ["add", "hello.txt"], { cwd: workspace, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  await stream.next((event, index = stream.events.indexOf(event)) => event.type === "git_changed" && index >= before);
  await delay(400);
  assert.ok(!stream.events.slice(before).some((event) => event.type === "workspace_changed"));

  // The stream cap counts open streams and frees slots when clients disconnect.
  const extra = [];
  for (let index = 1; index < WATCH_LIMITS.maxStreams; index++) extra.push(await openStream(origin, token));
  const refused = await openStream(origin, token);
  assert.equal(refused.status, 429);
  assert.equal(refused.body.code, "too_many_streams");
  extra.pop().close();
  await delay(200);
  const replacement = await openStream(origin, token);
  assert.equal(replacement.status, 200);
  extra.push(replacement);
  // Streams still starting count toward the cap, so a concurrent burst cannot exceed it.
  extra.pop().close();
  extra.pop().close();
  await delay(200);
  const burst = await Promise.all(Array.from({ length: 4 }, () => openStream(origin, token)));
  assert.deepEqual(burst.map(({ status }) => status).sort(), [200, 200, 429, 429]);
  extra.push(...burst.filter(({ status }) => status === 200));

  // Closing the server ends every stream with a final event.
  server.close();
  await stream.done;
  assert.deepEqual(stream.events.at(-1).type, "closed");
  assert.equal(stream.events.at(-1).reason, "shutdown");
  for (const other of extra) { await other.done; assert.equal(other.ended, true); }
});

test("event streams follow project activation, removal and workspace changes", { timeout: 30_000 }, async (t) => {
  const root = await temp(t, "penguin-watch-projects-");
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(root, "state");
  await mkdir(process.env.PENGUIN_HOME);
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const [one, two] = [join(root, "one"), join(root, "two")];
  await mkdir(one);
  await mkdir(two);
  const prefs = { activeProjectId: "one", projects: [
    { id: "one", name: "One", workspace: one, sources: [] },
    { id: "two", name: "Two", workspace: two, sources: [] },
  ] };
  const preferences = {
    get: () => structuredClone(prefs), save: async () => {}, key: async () => undefined, keyStorage: () => false,
    mcpAuthToken: async () => undefined,
  };
  const { url, server } = await startDesktop({ cwd: one, preferences });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const token = hash.slice(1);
  // Any settings request triggers revalidation; this one is harmless.
  const poke = () => fetch(`${origin}/api/stop`, { method: "POST", headers: { "X-Penguin-Token": token, Origin: origin } });

  const first = await openStream(origin, token);
  const second = await openStream(origin, token, "?projectId=two");
  assert.equal((await first.next((event) => event.type === "ready")).projectId, "one");
  assert.equal((await second.next((event) => event.type === "ready")).projectId, "two");
  await writeFile(join(two, "only-two.txt"), "x");
  await second.next(changed("only-two.txt"));
  await delay(300);
  assert.ok(!first.events.some(changed("only-two.txt")), "streams are scoped to their project");

  prefs.activeProjectId = "two";
  await poke();
  assert.equal((await first.next((event) => event.type === "active_project_changed")).activeProjectId, "two");

  prefs.projects[0].workspace = two;
  await poke();
  assert.equal((await first.next((event) => event.type === "closed")).reason, "workspace_changed");
  prefs.projects.pop();
  await poke();
  assert.equal((await second.next((event) => event.type === "closed")).reason, "project_removed");
  await Promise.all([first.done, second.done]);
});
