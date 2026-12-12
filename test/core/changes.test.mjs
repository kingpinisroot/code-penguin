import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runAgentLoop } from "../../src/core/loop.ts";
import { CHANGE_LIMITS, changeTargets, isChangeArtifact, redactChangeText } from "../../src/core/changes.ts";
import { startDesktop } from "../../dist/desktop/server.mjs";

async function workspace(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "penguin-changes-")));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function providerFrom(steps, requests = []) {
  return {
    id: "fake",
    async chat(request) {
      requests.push(structuredClone(request));
      const step = steps.shift();
      if (!step) throw new Error("fake provider ran out of steps");
      return step(request);
    },
  };
}

const calls = (list) => () => ({ content: "", toolCalls: list.map(([id, name, args]) => ({ id, name, args })), finishReason: "tool_calls" });
const final = () => ({ content: "done", toolCalls: [], finishReason: "stop" });

async function run(dir, toolCalls, options = {}) {
  const requests = [];
  const changes = new Map();
  const toolMessages = [];
  await runAgentLoop({
    prompt: "edit files", workspace: dir, permissionMode: "accept-edits", captureChanges: true, ...options,
    provider: providerFrom([...toolCalls.map(calls), final], requests),
    onMessage: (message, response) => {
      if (message.role !== "tool") return;
      toolMessages.push(message);
      if (response?.changes) changes.set(message.toolCallId, response.changes);
    },
  });
  return { requests, changes, toolMessages };
}

const patchFile = (lines) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");

test("change targets, redaction and artifact validation", () => {
  assert.deepEqual(changeTargets("writeFile", { path: "a.txt", content: "" }), [{ from: "a.txt", to: "a.txt" }]);
  assert.deepEqual(changeTargets("applyPatch", { patch: patchFile([
    "*** Add File: new.txt", "+x", "*** Update File: old.txt", "*** Move to: moved.txt", "@@ ", "-a", "+b",
    "*** Delete File: gone.txt"]) }), [
    { from: "new.txt", to: "new.txt" }, { from: "old.txt", to: "moved.txt" }, { from: "gone.txt", to: "gone.txt" }]);
  assert.deepEqual(changeTargets("bash", { command: "echo > x" }), []);

  const secret = redactChangeText([
    "+api_key = sk-abcdefghijklmnopqrstuv", "+aws AKIAABCDEFGHIJKLMNOP", "+gh ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "+-----BEGIN RSA PRIVATE KEY-----", "+MIIEowIBAAKCAQEA", "+-----END RSA PRIVATE KEY-----", "+plain line"].join("\n"));
  assert.equal(secret.redacted, true);
  for (const leaked of ["sk-abcdefghijklmnopqrstuv", "AKIAABCDEFGHIJKLMNOP", "ghp_abcdefghij", "MIIEowIBAAKCAQEA"]) {
    assert.ok(!secret.text.includes(leaked), leaked);
  }
  assert.match(secret.text, /\+plain line/);
  assert.deepEqual(redactChangeText("+nothing here\n"), { text: "+nothing here\n", redacted: false });

  const valid = { version: 1, tool: "writeFile", toolCallId: "c", omittedFiles: 0,
    files: [{ path: "a.txt", previousPath: null, status: "added", additions: 1, deletions: 0, binary: false, patch: "", omitted: null, truncated: false, redacted: false }] };
  assert.equal(isChangeArtifact(valid), true);
  assert.equal(isChangeArtifact({ ...valid, files: [{ ...valid.files[0], path: "/etc/passwd" }] }), false);
  assert.equal(isChangeArtifact({ ...valid, files: [{ ...valid.files[0], path: "../x" }] }), false);
  assert.equal(isChangeArtifact({ ...valid, tool: "bash" }), false);
  assert.equal(isChangeArtifact({ ...valid, version: 2 }), false);
});

test("writeFile, editFile and applyPatch produce bounded, redacted change artifacts", { timeout: 30_000 }, async (t) => {
  const dir = await workspace(t);
  await writeFile(join(dir, "existing.txt"), "alpha\nbeta\ngamma\n");
  await writeFile(join(dir, "move-me.txt"), "keep\nchange me\n");
  await writeFile(join(dir, "doomed.txt"), "bye\n");
  const secretValue = "sk-livesecretvalue1234567890";
  const { requests, changes, toolMessages } = await run(dir, [[
    ["w1", "writeFile", { path: "new.txt", content: "hello\nworld\n" }],
    ["e1", "editFile", { path: "existing.txt", oldString: "beta", newString: "BETA" }],
    ["p1", "applyPatch", { patch: patchFile([
      "*** Add File: added.txt", "+added line",
      "*** Update File: move-me.txt", "*** Move to: moved.txt", "@@ ", " keep", "-change me", "+changed",
      "*** Delete File: doomed.txt"]) }],
    ["env", "writeFile", { path: ".env", content: "TOKEN=x\n" }],
    ["bin", "writeFile", { path: "bin.dat", content: "a\u0000b" }],
    ["big", "writeFile", { path: "big.txt", content: "x".repeat(CHANGE_LIMITS.snapshotMaxBytes + 10) }],
    ["sec", "writeFile", { path: "config.js", content: `const apiKey = "${secretValue}";\nexport const api_key = ${secretValue};\n` }],
    ["long", "writeFile", { path: "long.txt", content: `${"z".repeat(99)}\n`.repeat(300) }],
    ["same", "writeFile", { path: "new.txt", content: "hello\nworld\n" }],
    ["sh", "bash", { command: "echo hi > from-shell.txt" }],
  ]]);

  const added = changes.get("w1");
  assert.deepEqual({ ...added, files: undefined }, { version: 1, tool: "writeFile", toolCallId: "w1", omittedFiles: 0, files: undefined });
  assert.deepEqual(added.files, [{ path: "new.txt", previousPath: null, status: "added", additions: 2, deletions: 0, binary: false,
    patch: "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n", omitted: null, truncated: false, redacted: false }]);

  const edited = changes.get("e1").files[0];
  assert.deepEqual([edited.status, edited.additions, edited.deletions], ["modified", 1, 1]);
  assert.equal(edited.patch, "--- a/existing.txt\n+++ b/existing.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n");

  const patched = changes.get("p1");
  assert.equal(patched.tool, "applyPatch");
  const byPath = Object.fromEntries(patched.files.map((file) => [file.path, file]));
  assert.equal(byPath["added.txt"].status, "added");
  assert.deepEqual([byPath["moved.txt"].status, byPath["moved.txt"].previousPath], ["renamed", "move-me.txt"]);
  assert.match(byPath["moved.txt"].patch, /^--- a\/move-me.txt\n\+\+\+ b\/moved.txt\n/);
  assert.match(byPath["moved.txt"].patch, /^-change me$/m);
  assert.deepEqual([byPath["doomed.txt"].status, byPath["doomed.txt"].deletions], ["deleted", 1]);
  assert.match(byPath["doomed.txt"].patch, /^\+\+\+ \/dev\/null$/m);

  assert.equal(changes.has("env"), false, "a refused write has no artifact");
  assert.match(toolMessages.find(({ toolCallId }) => toolCallId === "env").content, /error/);
  assert.deepEqual(changes.get("bin").files.map(({ binary, patch, omitted }) => ({ binary, patch, omitted })),
    [{ binary: true, patch: null, omitted: "binary" }]);
  assert.deepEqual(changes.get("big").files.map(({ patch, omitted, additions }) => ({ patch, omitted, additions })),
    [{ patch: null, omitted: "too_large", additions: null }]);

  const secret = changes.get("sec").files[0];
  assert.equal(secret.redacted, true);
  assert.ok(!secret.patch.includes(secretValue));

  const long = changes.get("long").files[0];
  assert.equal(long.omitted, "file_limit");
  assert.equal(long.truncated, true);
  assert.equal(long.additions, 300, "counts cover the whole change");
  assert.ok(Buffer.byteLength(long.patch) <= CHANGE_LIMITS.patchMaxBytesPerFile);
  assert.ok(long.patch.endsWith("\n"));

  assert.equal(changes.has("same"), false, "an identical rewrite records no change");
  assert.equal(changes.has("sh"), false, "shell writes are not captured");

  // Artifacts never reach the model.
  const sent = JSON.stringify(requests);
  assert.ok(!sent.includes('"changes"'));
  assert.ok(!sent.includes("+++ b/new.txt"));
});

test("change artifacts respect per-call file, per-call byte and per-run byte budgets", { timeout: 30_000 }, async (t) => {
  const dir = await workspace(t);
  const block = Array.from({ length: 120 }, (_, index) => `+${String(index).padStart(3, "0")}${"q".repeat(96)}`);
  const addFiles = (prefix, count) => patchFile(Array.from({ length: count }, (_, index) => [`*** Add File: ${prefix}-${index}.txt`, ...block]).flat());
  const { changes } = await run(dir, [
    [["many", "applyPatch", { patch: patchFile(Array.from({ length: 25 }, (_, index) => [`*** Add File: tiny-${index}.txt`, "+t"]).flat()) }]],
    [["call", "applyPatch", { patch: addFiles("call", 4) }]],
    ...Array.from({ length: 8 }, (_, index) => [[`run${index}`, "applyPatch", { patch: addFiles(`run${index}`, 3) }]]),
  ]);
  const many = changes.get("many");
  assert.equal(many.files.length, CHANGE_LIMITS.filesPerCall);
  assert.equal(many.omittedFiles, 5);

  const call = changes.get("call");
  const kept = call.files.filter(({ omitted }) => omitted === null);
  assert.equal(kept.length, 3);
  assert.equal(call.files[3].omitted, "call_limit");
  const callBytes = call.files.reduce((total, { patch }) => total + Buffer.byteLength(patch ?? ""), 0);
  assert.ok(callBytes <= CHANGE_LIMITS.patchMaxBytesPerCall);

  const all = [...changes.values()].flatMap(({ files }) => files);
  const runBytes = all.reduce((total, { patch }) => total + Buffer.byteLength(patch ?? ""), 0);
  assert.ok(runBytes <= CHANGE_LIMITS.patchMaxBytesPerRun, `${runBytes} bytes kept`);
  const exhausted = all.filter(({ omitted }) => omitted === "run_limit");
  assert.ok(exhausted.length > 0);
  assert.ok(exhausted.every(({ additions }) => additions === 120), "counts remain without the patch");
});

test("capture is opt-in", async (t) => {
  const dir = await workspace(t);
  const { changes } = await run(dir, [[["w", "writeFile", { path: "a.txt", content: "a\n" }]]], { captureChanges: false });
  assert.equal(changes.size, 0);
});

/** A scripted OpenAI-compatible endpoint. */
async function scriptedProvider(t, replies, received) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString()));
    const reply = replies.shift() ?? { content: "done", toolCalls: [] };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: reply.content, tool_calls: reply.toolCalls.map(({ id, name, args }) => ({
        id, type: "function", function: { name, arguments: JSON.stringify(args) } })) },
      finish_reason: reply.toolCalls.length ? "tool_calls" : "stop",
    }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

test("desktop runs persist change artifacts on tool events and replay them when a chat is reopened", { timeout: 60_000 }, async (t) => {
  const root = await workspace(t);
  const project = join(root, "project");
  const home = join(root, "state");
  await mkdir(project);
  await mkdir(home);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const secretValue = "sk-persistsecret1234567890";
  const received = [];
  const baseUrl = await scriptedProvider(t, [
    { content: "Writing", toolCalls: [{ id: "call-write", name: "writeFile",
      args: { path: "notes/plan.md", content: `# Plan\napi_key = ${secretValue}\n` } }] },
    { content: "Wrote the plan.", toolCalls: [] },
  ], received);
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1,
    model: { provider: "openai-compatible", name: "fixture-model", baseUrl } }));

  const startServer = async () => {
    const started = await startDesktop({ cwd: project });
    t.after(() => { started.server.closeAllConnections(); started.server.close(); });
    const { origin, hash } = new URL(started.url);
    const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
    return (path, method = "GET", body) => fetch(origin + path, { method, headers, body: body && JSON.stringify(body) });
  };
  const send = await startServer();
  const response = await send("/api/run", "POST", { prompt: "write the plan" });
  assert.equal(response.status, 200);
  const events = [];
  let buffer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      events.push(event);
      if (event.type === "approval") await send("/api/approval", "POST", { id: event.data.id, allow: true });
    }
  }
  assert.equal(events.at(-1).type, "finished");
  assert.equal(await readFile(join(project, "notes", "plan.md"), "utf8"), `# Plan\napi_key = ${secretValue}\n`);

  const live = events.find((event) => event.type === "message" && event.data.role === "tool")?.data;
  assert.ok(live?.changes, "the live tool message carries the artifact");
  assert.equal(live.changes.toolCallId, "call-write");
  assert.equal(live.toolCallId, "call-write");
  assert.equal(live.changes.files[0].path, "notes/plan.md");
  assert.equal(live.changes.files[0].redacted, true);
  assert.ok(!JSON.stringify(live.changes).includes(secretValue), "no secret in the live artifact");

  const sessionId = events.find((event) => event.type === "session").data;
  // Reopen through a fresh server, as after an app restart.
  const reopened = await startServer();
  const saved = await (await reopened(`/api/sessions/${sessionId}`)).json();
  const toolEvent = saved.events.find((event) => event.type === "tool");
  assert.deepEqual(toolEvent.changes, live.changes);
  const timelineTool = saved.timeline.find((item) => item.role === "tool");
  assert.deepEqual(timelineTool.changes, live.changes);
  assert.equal(timelineTool.toolCallId, "call-write");
  assert.equal(typeof timelineTool.assistantEventIndex, "number");
  assert.match(timelineTool.changes.files[0].patch, /^\+# Plan$/m);

  const [file] = (await readdir(join(home, "sessions"))).filter((name) => name.endsWith(".jsonl"));
  const disk = await readFile(join(home, "sessions", file), "utf8");
  assert.ok(disk.includes('"changes"'));
  assert.ok(!disk.includes(secretValue), "the session file holds only redacted patch text");
  assert.ok(!JSON.stringify(received).includes("+++ b/notes/plan.md"), "artifacts never reach the provider");
});
