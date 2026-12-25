import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { testProvider } from "../fixtures/providerServer.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const hostModule = pathToFileURL(path.resolve(root, "../../src/application/host.ts")).href;
const { runApplicationHost } = await import(hostModule);
const { main } = await import("../../src/cli.ts");
const { appendSessionEvent, createSession } = await import("../../src/sessions/index.ts");

test("application host speaks NDJSON without requiring a terminal", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-host-"));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-workspace-"));
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => { text += chunk.toString(); });
  try {
    const host = runApplicationHost({ stdin: input, stdout: output, stderr: new PassThrough(), cwd, env: process.env, penguinHome: home }, async () => 0);
    input.write(JSON.stringify({ id: "req-1", type: "init" }) + "\n");
    input.write(JSON.stringify({ id: "removed", type: "createSession" }) + "\n");
    input.write(JSON.stringify({ id: "req-2", type: "shutdown" }) + "\n");
    await host;
    const replies = text.trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(replies.some((item) => item.event === "ready"));
    assert.ok(replies.some((item) => item.id === "req-1" && item.type === "result" && item.data.version === 1));
    assert.ok(replies.some((item) => item.id === "removed" && item.type === "error" && /Unknown TUI operation/.test(item.error)));
    assert.ok(replies.some((item) => item.id === "req-2" && item.type === "result"));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("a damaged session file neither breaks the terminal UI's list nor prints over its screen", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-host-damaged-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, "sessions"));
  await fs.writeFile(path.join(home, "sessions", "healthy.jsonl"), `${JSON.stringify({ workspace: "/repo", title: "Healthy" })}\n`);
  await fs.writeFile(path.join(home, "sessions", "damaged.jsonl"), "{");
  // The UI starts its backend with stderr inherited, so this process must not write there.
  const warn = t.mock.method(console, "warn", () => undefined);
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => { text += chunk.toString(); });
  const host = runApplicationHost({ stdin: input, stdout: output, stderr: new PassThrough(), cwd: home, env: process.env, penguinHome: home }, async () => 0);
  input.write(JSON.stringify({ id: "list", type: "listSessions" }) + "\n");
  input.write(JSON.stringify({ id: "stop", type: "shutdown" }) + "\n");
  await host;
  const reply = text.trim().split("\n").map((line) => JSON.parse(line)).find((item) => item.id === "list");
  assert.deepEqual(reply.data.map((session) => session.id), ["healthy"]);
  assert.equal(warn.mock.callCount(), 0);
});

test("operation IDs and backend run IDs deduplicate reconnect retries, including new sessions", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-run-host-"));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-run-workspace-"));
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = [];
  let text = "";
  output.on("data", (chunk) => {
    text += chunk.toString();
    const lines = text.split("\n");
    text = lines.pop() ?? "";
    for (const line of lines) if (line) replies.push(JSON.parse(line));
  });
  let calls = 0;
  const host = runApplicationHost({ stdin: input, stdout: output, stderr: new PassThrough(), cwd, env: process.env, penguinHome: home }, async (options) => {
    calls++;
    const target = await options.desktop.providerTarget.resolve();
    assert.equal(target.provider.id, "openai-compatible");
    assert.equal(target.model, "fixture-model");
    options.stderr.write("Provider refused the fixture model. Select another model.\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
    return 1;
  });
  const waitFor = async (predicate) => {
    for (let count = 0; count < 200; count++) {
      const value = replies.find(predicate);
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Timed out waiting for the host response.");
  };
  try {
    input.write(JSON.stringify({ id: "req-init", type: "init" }) + "\n");
    const initialized = await waitFor((item) => item.id === "req-init");
    const request = {
      type: "startRun",
      payload: { projectId: initialized.data.activeProjectId, operationId: "operation-12345678", prompt: "hello", provider: "openai-compatible", model: "fixture-model" },
    };
    input.write(JSON.stringify({ ...request, id: "req-run-1" }) + "\n");
    input.write(JSON.stringify({ ...request, id: "req-run-2" }) + "\n");
    const first = await waitFor((item) => item.id === "req-run-1");
    const second = await waitFor((item) => item.id === "req-run-2");
    assert.equal(first.data.runId, second.data.runId);
    assert.equal(first.data.sessionId, second.data.sessionId);
    assert.equal(second.data.alreadyRunning, true);
    const finished = await waitFor((item) => item.event === "runFinished");
    assert.equal(calls, 1);
    assert.equal(finished.data.value.status, "failed");
    assert.match(finished.data.value.error, /Provider refused the fixture model/);
    input.write(JSON.stringify({ id: "load", type: "loadSession", payload: { sessionId: first.data.sessionId } }) + "\n");
    const loaded = await waitFor((item) => item.id === "load");
    assert.deepEqual(loaded.data.modelSelection, { provider: "openai-compatible", model: "fixture-model" });
    input.write(JSON.stringify({ id: "req-stop", type: "shutdown" }) + "\n");
    await host;
  } finally {
    input.destroy();
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("a run in the terminal UI keeps the chat's Read Only and says so", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "penguin-host-preset-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const [home, cwd] = [path.join(root, "home"), path.join(root, "workspace")];
  await Promise.all([fs.mkdir(home), fs.mkdir(cwd)]);
  await fs.writeFile(path.join(home, "penguin.json"), JSON.stringify({ version: 1, permissions: { mode: "accept-edits" },
    model: { provider: "openai-compatible", name: "fixture-model", baseUrl: await testProvider(t) }, sandbox: { mode: "off" } }));
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = [];
  const waiting = [];
  let text = "";
  output.on("data", (chunk) => {
    const lines = (text + chunk.toString()).split("\n");
    text = lines.pop();
    for (const line of lines) if (line) replies.push(JSON.parse(line));
    for (const check of waiting) check();
  });
  const waitFor = (predicate) => new Promise((resolve) => {
    const check = () => { const found = replies.find(predicate); if (found) resolve(found); };
    waiting.push(check);
    check();
  });
  const env = { ...process.env, HOME: root, PENGUIN_HOME: home };
  const host = runApplicationHost({ stdin: input, stdout: output, stderr: new PassThrough(), cwd, env, penguinHome: home }, main);
  const run = async (permissionPreset, file) => {
    const session = await createSession({ workspace: cwd, penguinHome: home, model: "fixture-model", title: file });
    await appendSessionEvent(session, { type: "meta", chatSettings: { permissionPreset } });
    input.write(JSON.stringify({ id: file, type: "startRun", payload: { sessionId: session.id, operationId: "operation-" + file,
      prompt: `write to "${file}.txt" with penguin` } }) + "\n");
    const { data } = await waitFor((item) => item.event === "runFinished" && item.data.value.sessionId === session.id);
    input.write(JSON.stringify({ id: "status-" + file, type: "status", payload: { sessionId: session.id } }) + "\n");
    const status = await waitFor((item) => item.id === "status-" + file);
    return { status: data.value.status, view: status.data.message,
      notices: replies.filter((item) => item.event === "notice" && item.data.runId === data.runId).map((item) => item.data.value),
      wrote: await fs.access(path.join(cwd, file + ".txt")).then(() => true, () => false) };
  };
  const open = await run("full-access", "open");
  assert.equal(open.wrote, true, JSON.stringify(replies));
  assert.deepEqual(open.notices, []);
  assert.doesNotMatch(open.view, /This chat is set to/);
  const limited = await run("read-only", "limited");
  assert.equal(limited.wrote, false);
  assert.equal(limited.notices.length, 1);
  assert.match(limited.notices[0], /^This chat is set to Read Only, so runs in it cannot change files\. .*desktop app\.$/);
  assert.match(limited.view, /This chat is set to Read Only/);
  input.write(JSON.stringify({ id: "stop", type: "shutdown" }) + "\n");
  await host;
});
