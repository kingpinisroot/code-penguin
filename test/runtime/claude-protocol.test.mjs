// Claude Code stream-json transport (src/runtime/claude-protocol.ts).
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CLAUDE_LINE_LIMIT, ClaudeControlError, claudeTransport, lineSplitter } from "../../src/runtime/claude-protocol.ts";
import { killableServerEnv } from "../fixtures/childProcess.mjs";

const script = `import { createInterface } from "node:readline";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const seen = [];
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === "control_response") { seen.push(frame.response); send({ type: "seen", response: frame.response }); continue; }
  if (frame.type === "env") { send({ type: "env", names: Object.keys(process.env).sort() }); continue; }
  if (frame.type !== "control_request") continue;
  const { request_id, request } = frame;
  if (request.subtype === "echo") {
    // Answer out of order: an unrelated response first, then the real one.
    send({ type: "control_response", response: { subtype: "success", request_id: "someone-else", response: { wrong: true } } });
    send({ type: "control_response", response: { subtype: "success", request_id, response: { echo: request.value } } });
  } else if (request.subtype === "fail") {
    send({ type: "control_response", response: { subtype: "error", request_id, error: "Not logged in" } });
  } else if (request.subtype === "big") {
    send({ type: "big", text: "x".repeat(request.size) });
  } else if (request.subtype === "ask") {
    send({ type: "control_request", request_id: "c1", request: { subtype: "can_use_tool", tool_name: "Read" } });
    send({ type: "control_request", request_id: "c2", request: { subtype: "can_use_tool", tool_name: "Bash" } });
    send({ type: "control_cancel_request", request_id: "c2" });
    send({ type: "control_request", request_id: "c3", request: { subtype: "mystery" } });
  }
}
`;

async function transport(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "penguin-claude-protocol-"));
  await writeFile(join(root, "peer.mjs"), script);
  const saved = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  Object.assign(process.env, { OPENAI_API_KEY: "fixture-openai", ANTHROPIC_API_KEY: "fixture-anthropic" });
  const connection = claudeTransport({ command: process.execPath, args: [join(root, "peer.mjs")], cwd: root, ...options,
    env: { ...killableServerEnv, ...options.env } });
  t.after(async () => {
    connection.stop();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { force: true, recursive: true });
  });
  const frames = [];
  const waiters = [];
  connection.frames((frame) => {
    frames.push(frame);
    for (const waiter of waiters.splice(0)) waiter();
  });
  const next = async (type) => {
    for (;;) {
      const found = frames.find((frame) => frame.type === type);
      if (found) { frames.splice(frames.indexOf(found), 1); return found; }
      await new Promise((resolve) => waiters.push(resolve));
    }
  };
  return { connection, next };
}

test("lines are split across chunks, keep multi-byte characters and enforce the bound", () => {
  const lines = [];
  const split = lineSplitter(10, (line) => lines.push(line));
  const bytes = Buffer.from("ab\n€x\n\n", "utf8");
  for (const byte of bytes) split.write(Buffer.from([byte]));
  split.write("tail");
  split.end();
  assert.deepEqual(lines, ["ab", "€x", "tail"]);
  assert.throws(() => lineSplitter(4, () => {}).write("12345"), /too long/);
  assert.throws(() => lineSplitter(4, () => {}).write("12345\n"), /too long/);
  assert.equal(CLAUDE_LINE_LIMIT, 16 * 1024 * 1024);
});

test("control requests correlate on the nested request_id and surface errors", async (t) => {
  const { connection } = await transport(t);
  const [first, second] = await Promise.all([connection.request("echo", { value: 1 }), connection.request("echo", { value: 2 })]);
  assert.deepEqual([first, second], [{ echo: 1 }, { echo: 2 }]);
  await assert.rejects(connection.request("fail"), (error) => error instanceof ClaudeControlError && error.detail === "Not logged in");
});

test("frames larger than the JSON-RPC cap are accepted up to the bound; larger ones close the transport", async (t) => {
  const { connection, next } = await transport(t);
  const size = 5 * 1024 * 1024;
  void connection.request("big", { size }).catch(() => undefined);
  assert.equal((await next("big")).text.length, size);
  const small = await transport(t, { lineLimit: 1024 });
  const closed = new Promise((resolve) => small.connection.disconnected(resolve));
  void small.connection.request("big", { size: 4096 }).catch(() => undefined);
  assert.match((await closed).message, /invalid runtime data/);
});

test("incoming requests are answered, cancelled ones are not, and failures reply with an error", async (t) => {
  const { connection, next } = await transport(t);
  const handled = [];
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  connection.controls(async (request, { cancelled }) => {
    handled.push(request.tool_name ?? request.subtype);
    if (request.tool_name === "Read") return { behavior: "allow", updatedInput: {} };
    if (request.tool_name === "Bash") { await blocked; assert.equal(cancelled.aborted, true); return { behavior: "allow" }; }
    throw new Error("Unsupported control request.");
  });
  void connection.request("ask", {}, 500).catch(() => undefined);
  const responses = [(await next("seen")).response, (await next("seen")).response];
  release();
  assert.deepEqual(responses.find(({ request_id }) => request_id === "c1"),
    { subtype: "success", request_id: "c1", response: { behavior: "allow", updatedInput: {} } });
  assert.deepEqual(responses.find(({ request_id }) => request_id === "c3"),
    { subtype: "error", request_id: "c3", error: "Unsupported control request." });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(!responses.some(({ request_id }) => request_id === "c2"));
  assert.deepEqual(handled, ["Read", "Bash", "mystery"]);
});

test("settlePending answers undecided requests immediately and drops the late decision", async (t) => {
  const { connection, next } = await transport(t);
  let release;
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });
  const late = new Promise((resolve) => { release = resolve; });
  connection.controls(async (request) => {
    if (request.tool_name === "Read") markReady();
    if (request.subtype === "mystery") return {};
    await late;
    return { behavior: "allow" };
  });
  void connection.request("ask", {}, 500).catch(() => undefined);
  const [, mysterySeen] = await Promise.all([ready, next("seen")]);
  connection.settlePending((request) => request.subtype === "can_use_tool" ? { behavior: "deny", message: "stopped", interrupt: true } : undefined);
  const settled = (await next("seen")).response;
  release();
  assert.equal(mysterySeen.response.request_id, "c3");
  assert.equal(settled.request_id, "c1");
  assert.deepEqual(settled.response, { behavior: "deny", message: "stopped", interrupt: true });
  assert.equal(connection.pendingControls(), 0);
});

test("the child receives the base environment plus Claude variables only", async (t) => {
  const { connection, next } = await transport(t, { env: { EXPLICIT: "1" } });
  connection.send({ type: "env" });
  const { names } = await next("env");
  assert.ok(names.includes("ANTHROPIC_API_KEY"));
  assert.ok(names.includes("EXPLICIT"));
  assert.ok(!names.includes("OPENAI_API_KEY"));
  assert.ok(names.includes("PATH"));
});
