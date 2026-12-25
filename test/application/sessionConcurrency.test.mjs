import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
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

test("Terminal commands and the desktop exclude each other's runs, and no way out leaves a lease behind", { timeout: 60_000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-terminal-lease-"));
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
  // Holds the answer to every prompt with HOLD, so a run stays active until its request is dropped or released.
  const held = [];
  const waiting = [];
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const answer = () => response.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ choices: [{ message: { content: "Done." }, finish_reason: "stop" }] }));
    if (!String(JSON.parse(body).messages.at(-1).content).includes("HOLD")) return answer();
    if (waiting.length) waiting.shift()(answer);
    else held.push(answer);
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); }));
  const nextHeld = () => held.length ? Promise.resolve(held.shift()) : new Promise((resolve) => waiting.push(resolve));
  await writeFile(join(home, "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "fixture-model", baseUrl: `http://127.0.0.1:${provider.address().port}/v1` },
  }));
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const { origin, hash } = new URL(url);
  const send = (session, prompt) => fetch(origin + "/api/run", { method: "POST", body: JSON.stringify({ session, prompt }),
    headers: { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" } });
  const penguin = (...argv) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../../bin/penguin.js", import.meta.url)), ...argv],
      { cwd: workspace, env: killableEnv(), stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    t.after(() => child.kill("SIGKILL"));
    return { child, done: once(child, "close").then(([code]) => ({ code, stderr })) };
  };
  const sessions = async () => (await readdir(join(home, "sessions"))).filter((name) => name.endsWith(".jsonl")).map((name) => name.slice(0, -6));
  const leases = async () => (await readdir(join(home, "runs"))).filter((name) => name.endsWith(".json"));
  const transcript = (id) => readFile(join(home, "sessions", `${id}.jsonl`), "utf8");

  // The desktop runs: the terminal neither writes into the chat nor deletes it.
  const desktopRun = await send(undefined, "HOLD desktop");
  const finishDesktop = await nextHeld();
  const [id] = await sessions();
  const before = await transcript(id);
  for (const argv of [["run", "--continue", "from the terminal"], ["resume", id, "again"], ["plan", "--session", id, "plan"], ["session", "delete", id, "--yes"]]) {
    const refused = await penguin(...argv).done;
    assert.equal(refused.code, 1, argv.join(" "));
    assert.match(refused.stderr, new RegExp(`Session ${id} is in use by a run in the desktop app or another terminal\\. Wait for that run to finish or stop it there`), argv.join(" "));
  }
  assert.equal(await transcript(id), before);
  finishDesktop();
  await desktopRun.text();
  assert.deepEqual(await leases(), []);

  // The terminal runs in a new chat: the desktop is refused at once, and Ctrl-C gives the chat back.
  const fresh = penguin("run", "HOLD new chat");
  await nextHeld();
  const newId = (await sessions()).find((item) => item !== id);
  const busy = await send(newId, "from the desktop");
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).code, "session_busy");
  fresh.child.kill("SIGINT");
  assert.equal((await fresh.done).code, 130);
  assert.deepEqual(await leases(), []);

  // The same for a continued chat, and after a terminal that was killed.
  const continued = penguin("run", "--session", id, "HOLD continue");
  const finishTerminal = await nextHeld();
  assert.equal((await send(id, "from the desktop")).status, 409);
  finishTerminal();
  assert.equal((await continued.done).code, 0);
  assert.deepEqual(await leases(), []);
  const killed = penguin("run", "--session", id, "HOLD killed");
  await nextHeld();
  killed.child.kill("SIGKILL");
  await killed.done;
  const after = await send(id, "from the desktop");
  assert.equal(after.status, 200);
  await after.text();

  // Errors before the first turn, a missing chat and a delete leave nothing behind either.
  assert.match((await penguin("run", "--session", id, "--temperature", "9", "x").done).stderr, /--temperature must be between/);
  assert.equal((await penguin("run", "--session", "missing", "x").done).code, 1);
  assert.equal((await penguin("session", "delete", id, "--yes").done).code, 0);
  assert.deepEqual(await leases(), []);
  assert.deepEqual(await sessions(), [newId]);
});

async function nextEvent(events, match) {
  for (;;) {
    const { done, value } = await events.next();
    assert.equal(done, false, "event stream closed before the expected reply");
    const event = JSON.parse(value);
    if (match(event)) return event;
  }
}
