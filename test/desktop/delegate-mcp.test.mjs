import assert from "node:assert/strict";
import { test } from "node:test";

import { delegateMcpLoader } from "../../src/desktop/delegate-mcp.ts";

function fakeManager() {
  const manager = { closed: 0, async closeAll() { manager.closed++; } };
  return manager;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("delegate MCP connects once on first use and closes with the run", async () => {
  const loader = delegateMcpLoader(new AbortController().signal);
  const manager = fakeManager();
  let loads = 0;
  const load = async () => { loads++; return { manager, secrets: ["s"] }; };
  const [first, second] = await Promise.all([loader.ensure(load), loader.ensure(load)]);
  assert.equal(loads, 1, "single flight");
  assert.equal(first.manager, manager);
  assert.equal(second, first);
  assert.deepEqual(first.secrets, ["s"]);
  await loader.close();
  assert.equal(manager.closed, 1);
  assert.equal(loader.closed, true);
  await loader.close();
  assert.equal(manager.closed, 2, "closing again is harmless");
});

test("nothing connects before first use or after the run ended", async () => {
  const unused = delegateMcpLoader(new AbortController().signal);
  await unused.close();
  let loads = 0;
  assert.deepEqual(await unused.ensure(async () => { loads++; return { manager: fakeManager(), secrets: [] }; }), { secrets: [] });
  const controller = new AbortController();
  const aborted = delegateMcpLoader(controller.signal);
  controller.abort();
  assert.deepEqual(await aborted.ensure(async () => { loads++; return { manager: fakeManager(), secrets: [] }; }), { secrets: [] });
  assert.equal(loads, 0);
});

test("a connection still in flight when the run ends is closed and never handed out", async () => {
  for (const end of ["close", "abort"]) {
    const controller = new AbortController();
    const loader = delegateMcpLoader(controller.signal);
    const manager = fakeManager();
    const gate = deferred();
    const loading = loader.ensure(async () => { await gate.promise; return { manager, secrets: ["s"] }; });
    const closing = end === "close" ? loader.close() : (controller.abort(), undefined);
    gate.resolve();
    const loaded = await loading;
    await closing;
    assert.equal(loaded.manager, undefined, end);
    assert.deepEqual(loaded.secrets, ["s"], "its credentials are still redacted");
    assert.equal(manager.closed >= 1, true, end);
  }
});

test("a failed connection does not make closing fail", async () => {
  const loader = delegateMcpLoader(new AbortController().signal);
  await assert.rejects(loader.ensure(async () => { throw new Error("connect failed"); }), /connect failed/);
  await loader.close();
});

test("ensure after close or abort never hands out a previously resolved manager", async () => {
  for (const mode of ["close", "abort"]) {
    const controller = new AbortController();
    const loader = delegateMcpLoader(controller.signal);
    const manager = fakeManager();
    const first = await loader.ensure(async () => ({ manager, secrets: ["s"] }));
    assert.equal(first.manager, manager);
    if (mode === "close") await loader.close();
    else controller.abort();
    const after = await loader.ensure(async () => assert.fail("must not reload"));
    assert.equal(after.manager, undefined, mode);
    assert.deepEqual(after.secrets, ["s"], mode);
  }
});
