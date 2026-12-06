import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = path.dirname(fileURLToPath(import.meta.url));
const protocolModule = pathToFileURL(path.resolve(root, "../../src/tui/protocol.ts")).href;
const tuiProtocolModule = pathToFileURL(path.resolve(root, "../../tui/src/protocol.ts")).href;
const { parseTuiRequest } = await import(protocolModule);
const { runStartOutcome } = await import(tuiProtocolModule);

test("TUI protocol validates request IDs, types, payloads, and line bounds", () => {
  assert.deepEqual(parseTuiRequest('{"id":"req-1","type":"hello"}'), { id: "req-1", type: "hello" });
  assert.throws(() => parseTuiRequest('{"id":"../x","type":"hello"}'), /Invalid TUI protocol request/);
  assert.throws(() => parseTuiRequest('{"id":"req-2","type":"hello","payload":[]}'), /Invalid TUI protocol request/);
  assert.throws(() => parseTuiRequest(JSON.stringify({ id: "req-3", type: "hello", payload: { text: "x".repeat(1024 * 1024) } })), /1 MiB/);
});

test("an already-running session is reported as busy without claiming this UI owns the run", () => {
  assert.equal(runStartOutcome({ alreadyRunning: true, status: "running" }), "busy");
  assert.equal(runStartOutcome({ duplicate: true, status: "complete" }), "handled");
  assert.equal(runStartOutcome({ status: "running" }), "started");
});
