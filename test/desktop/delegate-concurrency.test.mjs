import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startDesktop } from "../../src/desktop/server.ts";
import { readRuntimeSettings } from "../../src/runtime/settings.ts";

test("agent.maxConcurrentDelegates defaults to four and accepts whole numbers from one to four", () => {
  assert.equal(readRuntimeSettings({ autonomy: 10 }, undefined).agent.maxConcurrentDelegates, 4);
  for (const value of [1, 2, 3, 4]) assert.equal(readRuntimeSettings({ maxConcurrentDelegates: value }, undefined).agent.maxConcurrentDelegates, value);
  for (const value of [0, 5, 2.5, -1, NaN, "2", null]) assert.throws(() => readRuntimeSettings({ maxConcurrentDelegates: value }, undefined));
});

test("the runtime settings API reads, saves and validates the delegate limit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-delegates-"));
  const [home, workspace] = [join(root, "home"), join(root, "workspace")];
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  const { server, url } = await startDesktop({ cwd: workspace });
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const call = async (method, agent) => {
    const response = await fetch(`${origin}/api/runtime/settings`, { method, ...(agent ? { body: JSON.stringify({ agent }) } : {}),
      headers: { Origin: origin, "Content-Type": "application/json", "X-Penguin-Token": hash.slice(1) } });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call("GET")).body.agent.maxConcurrentDelegates, 4);
  await call("PATCH", { autonomy: 12 });
  const saved = await call("PATCH", { maxConcurrentDelegates: 2 });
  assert.deepEqual([saved.status, saved.body.agent.maxConcurrentDelegates, saved.body.agent.autonomy], [200, 2, 12]);
  assert.equal((await call("PATCH", { maxConcurrentDelegates: 5 })).status, 400);
  assert.equal((await call("GET")).body.agent.maxConcurrentDelegates, 2);
  assert.equal(JSON.parse(await readFile(join(home, "penguin.json"), "utf8")).agent.maxConcurrentDelegates, 2);
});
