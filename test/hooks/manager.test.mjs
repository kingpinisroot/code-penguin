// Integration tests for the production HookManager (src/hooks/manager.ts).
// Hooks are real child processes spawned through `sh -c`, so the wire format
// (event/data as JSON on stdin, JSON reply on stdout) is exercised end to end.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { HookManager } from "../../src/hooks/manager.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixture-hook.mjs");

function hook(event, mode, extraArgs = [], extra = {}) {
  const args = [fixture, mode, ...extraArgs]
    .map((value) => JSON.stringify(value))
    .join(" ");
  return { event, command: `${JSON.stringify(process.execPath)} ${args}`, ...extra };
}

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-hooks-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("run passes data through when no hooks are registered", async () => {
  const manager = new HookManager();
  const data = { toolName: "bash", args: { command: "ls" } };
  const result = await manager.run("pre_tool", data);

  assert.deepEqual(result, { allowed: true, transformedData: data });
  assert.equal(manager.hasHooks("pre_tool"), false);
});

test("loadHooks groups hooks by event and clears the previous registry", async () => {
  const manager = new HookManager();
  await manager.loadHooks([
    hook("pre_tool", "deny"),
    hook("pre_tool", "fail"),
    hook("post_tool", "deny"),
  ]);

  assert.equal(manager.hasHooks("pre_tool"), true);
  assert.equal(manager.hasHooks("post_tool"), true);
  assert.equal(manager.hasHooks("session_start"), false);

  await manager.loadHooks([]);
  assert.equal(manager.hasHooks("pre_tool"), false);
  assert.equal(manager.hasHooks("post_tool"), false);

  const result = await manager.run("pre_tool", { toolName: "bash" });
  assert.deepEqual(result, { allowed: true, transformedData: { toolName: "bash" } });
});

test("run sends {event,data} as JSON on stdin and applies transformed data", async () => {
  const manager = new HookManager();
  await manager.loadHooks([hook("pre_tool", "transform")]);
  const data = { toolName: "bash", args: { command: "ls" }, turn: 1 };

  const result = await manager.run("pre_tool", data);

  assert.equal(result.allowed, true);
  assert.equal(result.error, undefined);
  // The fixture parsed the payload, so both fields arrived over stdin.
  assert.equal(result.transformedData.sawEvent, "pre_tool");
  assert.equal(result.transformedData.toolName, "bash");
  assert.equal(result.transformedData.turn, 1);
  assert.deepEqual(result.transformedData.args, { command: "ls", transformed: true });
});

test("hooks receive only the explicitly supplied credential-scrubbed environment", async () => {
  const manager = new HookManager({
    env: { PATH: process.env.PATH },
  });
  await manager.loadHooks([hook("pre_tool", "env")]);
  const result = await manager.run("pre_tool", { toolName: "readFile", args: {} });
  assert.equal(result.allowed, true);
  assert.equal(result.transformedData.leakedKey, null);
  assert.equal(result.transformedData.leakedGithub, null);
});

test("a JSON decision after diagnostic output still fails closed", async () => {
  const manager = new HookManager();
  await manager.loadHooks([hook("pre_tool", "diagnostic-deny")]);
  const result = await manager.run("pre_tool", { toolName: "bash", args: {} });
  assert.equal(result.allowed, false);
  assert.match(result.error, /denied after diagnostic/);
});

test("sequential hooks receive each other's transformed data", async () => {
  const manager = new HookManager();
  await manager.loadHooks([hook("pre_tool", "transform"), hook("pre_tool", "transform-second")]);

  const result = await manager.run("pre_tool", { toolName: "bash", args: { command: "ls" } });

  assert.equal(result.allowed, true);
  assert.equal(result.transformedData.args.transformed, true);
  assert.equal(result.transformedData.args.secondSawTransformed, true);
});

test("matcher filters hooks by event data", async () => {
  const manager = new HookManager();
  await manager.loadHooks([hook("pre_tool", "deny", [], { matcher: "bash" })]);

  const readResult = await manager.run("pre_tool", { toolName: "readFile", args: {} });
  assert.equal(readResult.allowed, true);

  const bashResult = await manager.run("pre_tool", { toolName: "bash", args: { command: "ls" } });
  assert.equal(bashResult.allowed, false);
  assert.equal(bashResult.error, "blocked by fixture");
});

test("matchers see original string values with quotes before JSON escaping", async () => {
  const manager = new HookManager();
  await manager.loadHooks([hook("pre_tool", "deny", [], { matcher: '^rm "file name"$' })]);
  assert.equal((await manager.run("pre_tool", { args: { command: 'rm "file name"' } })).allowed, false);
  assert.equal((await manager.run("pre_tool", { args: { command: 'ls "file name"' } })).allowed, true);
});

test("an invalid matcher regex is rejected when hooks are loaded", async () => {
  const manager = new HookManager();
  await assert.rejects(
    manager.loadHooks([hook("pre_tool", "deny", [], { matcher: "[" })]),
    /Invalid hook matcher/,
  );
});

test("pre_tool denial fails closed with the hook error", async () => {
  const manager = new HookManager();
  await manager.loadHooks([hook("pre_tool", "deny")]);
  const result = await manager.run("pre_tool", { toolName: "bash", args: {} });
  assert.equal(result.allowed, false);
  assert.equal(result.error, "blocked by fixture");

  const defaultManager = new HookManager();
  await defaultManager.loadHooks([hook("pre_tool", "deny-no-error")]);
  const defaultResult = await defaultManager.run("pre_tool", { toolName: "bash", args: {} });
  assert.equal(defaultResult.allowed, false);
  assert.equal(defaultResult.error, "Hook denied");
});

test("a nonzero hook exit fails closed and reports stderr", async () => {
  const manager = new HookManager();
  await manager.loadHooks([hook("pre_tool", "fail")]);

  const result = await manager.run("pre_tool", { toolName: "bash", args: {} });

  assert.equal(result.allowed, false);
  assert.match(result.error, /Hook failed \(exit 3\): fixture exploded/);
});

test("a hook timeout kills the process group and fails closed promptly", async () => {
  const manager = new HookManager();
  await manager.loadHooks([hook("pre_tool", "slow", [], { timeoutMs: 100 })]);
  const started = Date.now();

  const result = await manager.run("pre_tool", { toolName: "bash", args: {} });
  const elapsed = Date.now() - started;

  assert.equal(result.allowed, false);
  assert.match(result.error, /Hook timed out after 100ms/);
  assert.ok(elapsed >= 90, `hook returned before the timeout window: ${elapsed}ms`);
  assert.ok(elapsed < 1_000, `hook timeout took ${elapsed}ms`);
});

test("malformed hook stdout is ignored and the original data is preserved", async () => {
  // Current implementation treats non-JSON stdout as noise, not as a failure.
  const manager = new HookManager();
  await manager.loadHooks([hook("pre_tool", "bad-stdout")]);
  const data = { toolName: "bash", args: { command: "ls" } };

  const result = await manager.run("pre_tool", data);

  assert.equal(result.allowed, true);
  assert.deepEqual(result.transformedData, data);
});

test("session, post-tool and compact events dispatch only their registered hooks", async (t) => {
  const dir = await tempDir(t);
  const log = path.join(dir, "events.log");
  const manager = new HookManager();
  await manager.loadHooks([
    hook("session_start", "record", [log]),
    hook("post_tool", "record", [log]),
    hook("compact", "record", [log]),
  ]);

  await manager.run("session_start", { workspace: "/ws", prompt: "hello" });
  await manager.run("post_tool", { toolName: "readFile", args: { path: "a.txt" }, result: "ok" });
  await manager.run("compact", { before: 10, after: 2 });
  const unchanged = await manager.run("pre_tool", { toolName: "bash", args: {} });

  assert.equal(unchanged.allowed, true);
  assert.deepEqual((await fs.readFile(log, "utf8")).trim().split("\n"), [
    "session_start",
    "post_tool",
    "compact",
  ]);
});
