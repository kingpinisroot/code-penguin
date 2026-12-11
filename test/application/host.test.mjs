import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const hostModule = pathToFileURL(path.resolve(root, "../../src/application/host.ts")).href;
const { runApplicationHost } = await import(hostModule);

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
