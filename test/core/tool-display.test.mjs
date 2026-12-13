import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runAgentLoop } from "../../src/core/loop.ts";
import {
  historyToolDisplay, runtimeActivityDisplay, TOOL_DISPLAY_LIMITS, toolEndDisplay, toolErrorDisplay, toolStartDisplay,
} from "../../src/core/tool-display.ts";
import { chatTimeline } from "../../src/desktop/chat.ts";

const enforcement = { provider: "bubblewrap", status: "enforced", mode: "workspace-write", network: "blocked", required: [], enforced: [], missing: [], limitations: [] };
const bashResult = (extra) => ({ stdout: "built\n", stderr: "", exitCode: 0, timedOut: false, isolation: "bubblewrap-required", enforcement, ...extra });

test("bash calls get one canonical command, a status, an exit code and separate streams", () => {
  const args = { command: "npm run build", cwd: "packages/app", timeoutMs: 60000 };
  assert.deepEqual(toolStartDisplay("bash", args),
    { version: 1, kind: "command", title: "Bash", status: "running", command: "npm run build", cwd: "packages/app" });
  const done = toolEndDisplay("bash", args, bashResult({ stderr: "warning\n" }), 1234);
  assert.deepEqual(done, { version: 1, kind: "command", title: "Bash", status: "completed", command: "npm run build", cwd: "packages/app",
    durationMs: 1234, exitCode: 0, stdout: { text: "built\n", bytes: 6, truncated: false }, stderr: { text: "warning\n", bytes: 8, truncated: false } });
  // No serialized arguments or enforcement metadata.
  assert.doesNotMatch(JSON.stringify(done), /enforcement|bubblewrap|timeoutMs|isolation/);

  assert.equal(toolEndDisplay("bash", args, bashResult({ exitCode: 2 })).status, "failed");
  assert.deepEqual(Object.entries(toolEndDisplay("bash", args, bashResult({ exitCode: 124, timedOut: true })))
    .filter(([key]) => ["status", "exitCode", "timedOut"].includes(key)), [["status", "failed"], ["exitCode", 124], ["timedOut", true]]);
  assert.equal(toolEndDisplay("bash", args, bashResult({ exitCode: 130 })).status, "stopped");
  const big = toolEndDisplay("bash", { command: "x".repeat(TOOL_DISPLAY_LIMITS.command + 5) },
    bashResult({ stdout: "y".repeat(TOOL_DISPLAY_LIMITS.output + 10) + "\n[output truncated]" }));
  assert.equal(big.command.length, TOOL_DISPLAY_LIMITS.command);
  assert.equal(big.commandTruncated, true);
  assert.equal(big.stdout.text.length, TOOL_DISPLAY_LIMITS.output);
  assert.equal(big.stdout.truncated, true);
  assert.equal("stderr" in big, false);

  assert.deepEqual(toolErrorDisplay("bash", args, "Run stopped"),
    { version: 1, kind: "command", title: "Bash", status: "stopped", command: "npm run build", cwd: "packages/app", error: "Run stopped" });
  assert.deepEqual(toolErrorDisplay("browserNavigate", { url: "http://localhost:3000" }, "Navigation failed", { outcome: "connection_refused" }),
    { version: 1, kind: "tool", title: "browserNavigate", status: "failed", error: "Navigation failed", outcome: "connection_refused" });
  assert.deepEqual(toolEndDisplay("readFile", { path: "a" }, { content: "x" }), { version: 1, kind: "tool", title: "readFile", status: "completed" });
});

test("saved history gets the same display, including transcripts written before it existed", () => {
  assert.equal(historyToolDisplay("bash", { command: "ls" }, JSON.stringify(bashResult({ exitCode: 1, stderr: "nope" }))).status, "failed");
  assert.equal(historyToolDisplay("bash", { command: "ls" }, JSON.stringify({ error: "Denied by user", tool: "bash" })).error, "Denied by user");
  assert.deepEqual(historyToolDisplay("bash", { command: "ls" }, "legacy plain text"),
    { version: 1, kind: "command", title: "Bash", status: "completed", command: "ls" });
  assert.equal(historyToolDisplay(undefined, {}, "x"), undefined);

  const at = "2026-12-13T00:00:00.000Z";
  const timeline = chatTimeline("s", [
    { type: "user", role: "user", content: "build", timestamp: at },
    { type: "assistant", role: "assistant", content: "", timestamp: at, tool_calls: [{ id: "c1", name: "bash", args: { command: "npm run build" } }] },
    { type: "tool", role: "tool", content: JSON.stringify(bashResult()), tool_call_id: "c1", timestamp: at },
    // Legacy transcript without call IDs.
    { type: "assistant", role: "assistant", content: "", timestamp: at, tool_calls: [{ name: "bash", args: { command: "ls" } }] },
    { type: "tool", role: "tool", content: "a\nb", timestamp: at },
  ]);
  const tools = timeline.filter(({ role }) => role === "tool");
  assert.deepEqual(tools.map(({ display }) => [display.command, display.status, display.exitCode]),
    [["npm run build", "completed", 0], ["ls", "completed", undefined]]);
  assert.equal(tools[0].content, JSON.stringify(bashResult()));
});

test("Codex command activity maps to the same display", () => {
  assert.deepEqual(runtimeActivityDisplay({ name: "commandExecution", status: "inProgress", command: "cargo test" }),
    { version: 1, kind: "command", title: "Command", status: "running", command: "cargo test" });
  assert.deepEqual(runtimeActivityDisplay({ name: "commandExecution", status: "completed", command: "cargo test", exitCode: 101, output: "FAILED" }),
    { version: 1, kind: "command", title: "Command", status: "failed", command: "cargo test", exitCode: 101,
      output: { text: "FAILED", bytes: 6, truncated: false } });
  assert.equal(runtimeActivityDisplay({ name: "commandExecution", status: "declined", command: "rm -rf x" }).status, "stopped");
  assert.deepEqual(runtimeActivityDisplay({ name: "webSearch", status: "completed" }),
    { version: 1, kind: "tool", title: "webSearch", status: "completed" });
});

test("the loop adds display to tool events and keeps the raw fields", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "penguin-tool-display-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let turn = 0;
  const provider = { id: "scripted", async chat() {
    return turn++ === 0 ? { content: "", toolCalls: [{ id: "b1", name: "bash", args: { command: "printf hi; printf err >&2" } },
      { id: "b2", name: "readFile", args: { path: "missing.txt" } }], finishReason: "tool_calls" }
      : { content: "done", toolCalls: [], finishReason: "stop" };
  } };
  const events = [];
  await runAgentLoop({ prompt: "run", workspace: dir, permissionMode: "bypass", sandbox: "off", provider,
    ui: { onEvent: (event) => { events.push(event); } } });
  const of = (type, id) => events.find((event) => event.type === type && event.data.id === id)?.data;
  const start = of("tool_start", "b1");
  assert.deepEqual(start.args, { command: "printf hi; printf err >&2" });
  assert.deepEqual(start.display, { version: 1, kind: "command", title: "Bash", status: "running", command: "printf hi; printf err >&2" });
  const end = of("tool_end", "b1");
  assert.equal(end.result.exitCode, 0);
  assert.deepEqual([end.display.status, end.display.exitCode, end.display.stdout.text, end.display.stderr.text], ["completed", 0, "hi", "err"]);
  assert.equal(typeof end.display.durationMs, "number");
  const failed = of("tool_error", "b2");
  assert.deepEqual([failed.display.kind, failed.display.status, failed.display.title], ["tool", "failed", "readFile"]);
  assert.equal(failed.display.error, failed.error);
});
