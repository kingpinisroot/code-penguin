import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { killableEnv } from "../fixtures/childProcess.mjs";
import { testProvider } from "../fixtures/providerServer.mjs";
import { startDesktop } from "../../dist/desktop/server.mjs";

test("Desktop and the TUI child exclude each other's runs until the session lease is released", { timeout: 15_000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-run-lease-"));
  const workspace = join(temp, "workspace");
  const home = join(temp, "home");
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  });
  await Promise.all([mkdir(workspace), mkdir(home)]);
  await writeFile(join(home, "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "fixture-model", baseUrl: await testProvider(t) }, sandbox: { mode: "off" },
  }));
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const desktop = (route, body, method = "POST") => fetch(origin + route, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });

  const child = spawn(process.execPath, [fileURLToPath(new URL("../../bin/penguin.js", import.meta.url)), "tui-backend"], {
    cwd: workspace, env: killableEnv(), stdio: ["pipe", "pipe", "inherit"],
  });
  const childDone = once(child, "exit");
  t.after(async () => { child.kill(); await childDone; });
  const childEvents = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const nextChild = (match) => nextEvent(childEvents, match);
  const waitForApproval = async () => {
    const event = await nextChild((event) => ["approvalRequired", "runFinished"].includes(event.event));
    assert.equal(event.event, "approvalRequired", JSON.stringify(event.data));
  };
  const request = async (id, type, payload) => {
    child.stdin.write(JSON.stringify({ id, type, payload }) + "\n");
    const result = await nextChild((event) => event.id === id);
    assert.equal(result.type, "result", result.error);
    return result.data;
  };
  const prompt = 'write to "approval.txt" with penguin';
  const desktopRun = await desktop("/api/run", { prompt });
  assert.equal(desktopRun.status, 200);
  // Keep the new Desktop session active at its tool approval.
  const desktopEvents = createInterface({ input: Readable.fromWeb(desktopRun.body) })[Symbol.asyncIterator]();
  let sessionId, desktopRunId;
  await nextEvent(desktopEvents, (event) => {
    if (event.type === "started") desktopRunId = event.data.id;
    if (event.type === "session") sessionId = event.data;
    return event.type === "approval";
  });
  const busy = await request("busy", "startRun", { sessionId, operationId: "desktop-owns-session", prompt, model: "fixture-model" });
  assert.equal(busy.alreadyRunning, true);
  assert.equal(busy.runId, desktopRunId);
  assert.equal((await desktop("/api/stop", { id: desktopRunId })).status, 200);
  const desktopStopped = await nextEvent(desktopEvents, (event) => event.type === "finished");
  assert.equal(desktopStopped.data.stopped, true);

  const started = await request("started", "startRun", { sessionId, operationId: "tui-owns-session", prompt, model: "fixture-model" });
  assert.equal(started.status, "running");
  await waitForApproval();
  assert.equal((await desktop("/api/run", { session: sessionId, prompt })).status, 409);
  assert.equal((await desktop(`/api/sessions/${sessionId}`, undefined, "DELETE")).status, 409);
  assert.equal((await request("stale-abort", "abortRun", { runId: desktopRunId })).aborted, false);
  assert.equal((await request("abort", "abortRun", { runId: started.runId })).aborted, true);
  const stopped = await nextChild((event) => event.event === "runFinished");
  assert.equal(stopped.data.value.status, "aborted");
  const crashed = await request("crash-start", "startRun", { sessionId, operationId: "tui-crash-session", prompt, model: "fixture-model" });
  assert.equal(crashed.status, "running");
  await waitForApproval();
  child.kill("SIGKILL");
  await childDone;
  assert.equal((await desktop(`/api/sessions/${sessionId}`, undefined, "DELETE")).status, 200);
});

async function nextEvent(events, match) {
  for (;;) {
    const { done, value } = await events.next();
    assert.equal(done, false, "event stream closed before the expected reply");
    const event = JSON.parse(value);
    if (match(event)) return event;
  }
}
