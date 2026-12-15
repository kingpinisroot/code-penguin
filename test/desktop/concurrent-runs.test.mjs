import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BrowserAgent, BrowserPool, startDesktop } from "../../dist/desktop/server.mjs";

const KEYS = ["alpha", "beta", "gamma"];

/**
 * OpenAI-compatible provider that answers per conversation. A request belongs
 * to the conversation whose "task <key>" prompt it carries; `hold(key)` keeps
 * its responses open until `release(key)`, and `fail(key)` answers HTTP 400.
 */
async function provider(t) {
  const gates = new Map();
  const failing = new Set();
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const text = JSON.stringify(JSON.parse(raw).messages);
    const key = KEYS.find((item) => text.includes(`task ${item}`));
    requests.push({ key, text });
    if (failing.has(key)) {
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "upstream exploded" } }));
      return;
    }
    await gates.get(key)?.promise;
    if (response.destroyed) return;
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: `${key} answer` }, finish_reason: "stop",
    }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const gate of gates.values()) gate.release();
    return new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  });
  return {
    requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    hold(key) {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      gates.set(key, { promise, release });
    },
    release(key) { gates.get(key)?.release(); gates.delete(key); },
    fail(key) { failing.add(key); },
    /** Resolves once a request of `key` reached the provider. */
    async reached(key) {
      while (!requests.some((item) => item.key === key)) await new Promise((resolve) => setTimeout(resolve, 5));
    },
  };
}

async function desktop(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-concurrent-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(home);
  await mkdir(project);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const fake = await provider(t);
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, model: { provider: "openai-compatible", name: "fixture", baseUrl: fake.baseUrl } }));
  const { url, server } = await startDesktop({ cwd: project, ...options });
  let closed = false;
  t.after(() => { if (!closed) { server.closeAllConnections(); server.close(); } });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = (path, method = "GET", body) => fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const expect = async (path, method, body, status) => {
    const response = await call(path, method, body);
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return text && /json/.test(response.headers.get("content-type") ?? "") ? JSON.parse(text) : text;
  };
  /** Start a chat run; `events` fills as the stream arrives and `done` resolves at the end. */
  const run = async (body) => {
    const response = await call("/api/run", "POST", body);
    assert.equal(response.status, 200, await (response.status === 200 ? "" : response.clone().text()));
    const events = [];
    const listeners = new Set();
    const done = (async () => {
      let buffer = "";
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) { events.push(JSON.parse(line)); for (const listener of listeners) listener(); }
      }
      return events;
    })();
    const next = (type) => new Promise((resolve) => {
      const check = () => {
        const found = events.find((event) => event.type === type);
        if (found) { listeners.delete(check); resolve(found.data); }
      };
      listeners.add(check);
      check();
    });
    return { events, done, next };
  };
  const session = async (title) => (await expect("/api/sessions", "POST", { title }, 201)).id;
  const runs = async () => (await expect("/api/runs", "GET", undefined, 200)).runs;
  const close = () => new Promise((resolve) => { closed = true; server.close(() => resolve()); });
  return { home, fake, call, expect, run, session, runs, close, server };
}

const mentions = (events, text) => JSON.stringify(events).includes(text);

test("two conversations run concurrently with isolated events, guidance and transcripts", { timeout: 60_000 }, async (t) => {
  const { fake, expect, run, session, runs } = await desktop(t);
  const a = await session("A");
  fake.hold("alpha");
  const first = await run({ prompt: "task alpha", session: a });
  const startedA = await first.next("started");
  assert.equal(startedA.sessionId, a);
  assert.equal(startedA.kind, "chat");
  await fake.reached("alpha");

  // Ctrl+N while A runs: a new conversation opens and runs on its own.
  const b = await session("B");
  const second = await run({ prompt: "task beta", session: b });
  const startedB = await second.next("started");
  assert.notEqual(startedB.id, startedA.id);
  assert.equal(startedB.sessionId, b);
  assert.deepEqual((await runs()).map(({ id, sessionId }) => [id, sessionId]).sort(),
    [[startedA.id, a], [startedB.id, b]].sort());

  // Guidance names its run: it reaches A only.
  const steered = await expect("/api/steer", "POST", { id: startedA.id, text: "guidance for alpha only" }, 200);
  assert.equal(steered.delivery, "queued");

  const eventsB = await second.done;
  assert.deepEqual(eventsB.at(-1).data, { code: 0, stopped: false });
  assert.ok(mentions(eventsB, "beta answer"));
  assert.ok(!mentions(eventsB, "alpha"), "B's stream never carries A's content");
  // B ended; A is still running, untouched.
  assert.deepEqual((await runs()).map(({ id }) => id), [startedA.id]);
  assert.equal((await expect("/api/steer", "POST", { id: startedB.id, text: "late" }, 409)).code, "run_ended");

  fake.release("alpha");
  const eventsA = await first.done;
  assert.deepEqual(eventsA.at(-1).data, { code: 0, stopped: false });
  assert.ok(mentions(eventsA, "alpha answer"));
  assert.ok(!mentions(eventsA, "beta"), "A's stream never carries B's content");
  assert.ok(eventsA.some(({ type, data }) => type === "guidance" && data.status === "delivered"));
  assert.ok(fake.requests.filter(({ key }) => key === "beta").every(({ text }) => !text.includes("guidance for alpha")));

  const savedA = JSON.stringify((await expect(`/api/sessions/${a}`, "GET", undefined, 200)).timeline);
  const savedB = JSON.stringify((await expect(`/api/sessions/${b}`, "GET", undefined, 200)).timeline);
  assert.match(savedA, /alpha answer/);
  assert.match(savedA, /guidance for alpha only/);
  assert.doesNotMatch(savedA, /beta/);
  assert.match(savedB, /beta answer/);
  assert.doesNotMatch(savedB, /alpha/);
  assert.deepEqual(await runs(), []);
});

test("stopping or deleting one conversation leaves the other running", { timeout: 60_000 }, async (t) => {
  const { home, fake, expect, run, session, runs } = await desktop(t);
  const [a, b, c] = [await session("A"), await session("B"), await session("C")];
  fake.hold("alpha");
  fake.hold("beta");
  fake.hold("gamma");
  const runA = await run({ prompt: "task alpha", session: a });
  const runB = await run({ prompt: "task beta", session: b });
  const runC = await run({ prompt: "task gamma", session: c });
  const [idA, idB, idC] = [(await runA.next("started")).id, (await runB.next("started")).id, (await runC.next("started")).id];
  await Promise.all(["alpha", "beta", "gamma"].map((key) => fake.reached(key)));

  // Stop A only.
  assert.deepEqual(await expect("/api/stop", "POST", { id: idA }, 200), { stopping: true, id: idA, sessionId: a });
  assert.deepEqual((await runA.done).at(-1).data, { code: 0, stopped: true });
  assert.deepEqual((await runs()).map(({ id }) => id).sort(), [idB, idC].sort());
  assert.equal((await expect("/api/stop", "POST", { id: idA }, 409)).code, "run_ended");

  // Stop and delete B only: its run ends first, then its transcript and lease go.
  const deleted = await expect(`/api/threads/${b}?descendants=detach&stopRun=true`, "DELETE", undefined, 200);
  assert.deepEqual(deleted.deleted, [b]);
  assert.deepEqual((await runB.done).at(-1).data, { code: 0, stopped: true });
  assert.equal(existsSync(join(home, "sessions", `${b}.jsonl`)), false);
  assert.equal(existsSync(join(home, "runs", `${b}.json`)), false);

  // C was never touched and finishes normally.
  assert.deepEqual((await runs()).map(({ id }) => id), [idC]);
  assert.ok(existsSync(join(home, "runs", `${c}.json`)));
  fake.release("gamma");
  const eventsC = await runC.done;
  assert.deepEqual(eventsC.at(-1).data, { code: 0, stopped: false });
  assert.match(JSON.stringify((await expect(`/api/sessions/${c}`, "GET", undefined, 200)).timeline), /gamma answer/);
  assert.ok(JSON.stringify((await expect(`/api/sessions/${a}`, "GET", undefined, 200)).timeline).includes("task alpha"));
});

test("window and conversation limits and duplicate submissions return stable errors", { timeout: 60_000 }, async (t) => {
  const { fake, call, expect, run, session, runs } = await desktop(t, { runLimit: 2 });
  const [a, b, c] = [await session("A"), await session("B"), await session("C")];
  fake.hold("alpha");
  fake.hold("beta");
  const runA = await run({ prompt: "task alpha", session: a, clientRequestId: "send-a-1" });
  const idA = (await runA.next("started")).id;

  // Duplicate submission of the same message.
  const duplicate = await expect("/api/run", "POST", { prompt: "task alpha", session: a, clientRequestId: "send-a-1" }, 409);
  assert.equal(duplicate.code, "duplicate_request");
  assert.deepEqual(duplicate.details ?? { runId: duplicate.runId, active: duplicate.active }, { runId: idA, active: true });
  assert.equal((await expect("/api/run", "POST", { prompt: "x", session: c, clientRequestId: "bad id!" }, 400)).code, "invalid_request_id");

  // One run per conversation.
  const sameChat = await expect("/api/run", "POST", { prompt: "task alpha again", session: a }, 409);
  assert.equal(sameChat.code, "session_busy");

  const runB = await run({ prompt: "task beta", session: b });
  await runB.next("started");
  // The window limit.
  const full = await expect("/api/run", "POST", { prompt: "task gamma", session: c }, 429);
  assert.equal(full.code, "run_limit");
  assert.deepEqual(full.details ?? { limit: full.limit, active: full.active }, { limit: 2, active: 2 });
  assert.equal((await expect("/api/runs", "GET", undefined, 200)).limit, 2);
  // A new conversation can still be created while the window is full.
  await session("D");

  fake.release("alpha");
  await runA.done;
  // The finished request ID still refuses a resubmission.
  assert.equal((await expect("/api/run", "POST", { prompt: "task alpha", session: a, clientRequestId: "send-a-1" }, 409)).code, "duplicate_request");
  const runC = await run({ prompt: "task gamma", session: c });
  assert.deepEqual((await runC.done).at(-1).data, { code: 0, stopped: false });
  fake.release("beta");
  await runB.done;
  assert.deepEqual(await runs(), []);
  assert.equal((await call("/api/runs")).status, 200);
});

test("a failing run does not affect another conversation's run", { timeout: 60_000 }, async (t) => {
  const { fake, expect, run, session, runs } = await desktop(t);
  const [a, b] = [await session("A"), await session("B")];
  fake.hold("beta");
  fake.fail("alpha");
  const runB = await run({ prompt: "task beta", session: b });
  const idB = (await runB.next("started")).id;
  await fake.reached("beta");
  const runA = await run({ prompt: "task alpha", session: a });
  const eventsA = await runA.done;
  assert.notEqual(eventsA.at(-1).data.code, 0);
  assert.ok(eventsA.some(({ type }) => type === "error"));
  assert.deepEqual((await runs()).map(({ id }) => id), [idB]);
  // A's conversation is free again after its failure.
  assert.equal((await expect("/api/runs", "GET", undefined, 200)).runs.some(({ sessionId }) => sessionId === a), false);

  fake.release("beta");
  const eventsB = await runB.done;
  assert.deepEqual(eventsB.at(-1).data, { code: 0, stopped: false });
  assert.ok(!mentions(eventsB, "upstream exploded"));
});

test("shutdown stops every run, denies nothing twice and releases every lease", { timeout: 60_000 }, async (t) => {
  const { home, fake, run, session, close } = await desktop(t);
  const [a, b] = [await session("A"), await session("B")];
  fake.hold("alpha");
  fake.hold("beta");
  const runA = await run({ prompt: "task alpha", session: a });
  const runB = await run({ prompt: "task beta", session: b });
  await Promise.all([runA.next("started"), runB.next("started"), fake.reached("alpha"), fake.reached("beta")]);
  assert.equal((await readdir(join(home, "runs"))).filter((name) => name.endsWith(".json")).length, 2);

  const closing = close();
  const [eventsA, eventsB] = await Promise.all([runA.done, runB.done]);
  await closing;
  assert.deepEqual(eventsA.at(-1).data, { code: 0, stopped: true });
  assert.deepEqual(eventsB.at(-1).data, { code: 0, stopped: true });
  assert.deepEqual((await readdir(join(home, "runs"))).filter((name) => name.endsWith(".json")), []);
});

/** A BrowserPage/slot adapter that never touches a real view. */
function fakeSlot({ id, isVisible }) {
  const current = { url: "", title: "", loading: false, canGoBack: false, canGoForward: false, error: null, httpStatus: null };
  const page = {
    state: () => ({ ...current, visible: isVisible() }),
    async load(url) { current.url = url; },
    history() {}, stop() {}, async evaluate() { return {}; }, async click() {}, async pressEnter() {},
    blockedOrigins: () => [],
  };
  return { id, page, getState: () => ({ ...current }), ensureView() {}, setVisible() {}, layout() {},
    async navigate(url) { current.url = url; }, back() {}, forward() {}, reload() {}, destroy() {} };
}

test("concurrent native runs each get a pooled browser slot; a single browser still serves one run", { timeout: 60_000 }, async (t) => {
  const pool = new BrowserPool({ createSlot: fakeSlot });
  const pooled = await desktop(t, { browser: () => pool });
  const [a, b] = [await pooled.session("A"), await pooled.session("B")];
  pooled.fake.hold("alpha");
  pooled.fake.hold("beta");
  const runA = await pooled.run({ prompt: "task alpha", session: a });
  const startedA = await runA.next("started");
  const runB = await pooled.run({ prompt: "task beta", session: b });
  const startedB = await runB.next("started");
  await Promise.all([pooled.fake.reached("alpha"), pooled.fake.reached("beta")]);
  assert.deepEqual(startedA.browser, { available: true, reason: null });
  assert.deepEqual(startedB.browser, { available: true, reason: null });
  assert.deepEqual(pool.getState().slots.map(({ id, kind, runId, sessionId, label }) => ({ id, kind, runId, sessionId, label })), [
    { id: "primary", kind: "primary", runId: startedA.id, sessionId: a, label: "A" },
    { id: `run:${startedB.id}`, kind: "run", runId: startedB.id, sessionId: b, label: "B" },
  ]);
  pooled.fake.release("beta");
  assert.deepEqual((await runB.done).at(-1).data, { code: 0, stopped: false });
  assert.deepEqual(pool.getState().slots.map(({ id }) => id), ["primary"], "a background slot closes with its run");
  pooled.fake.release("alpha");
  assert.deepEqual((await runA.done).at(-1).data, { code: 0, stopped: false });
  assert.deepEqual(pool.getState().slots.map(({ id, runId }) => [id, runId]), [["primary", null]]);
  await pooled.close();

  const agent = new BrowserAgent({ page: fakeSlot({ id: "single", isVisible: () => false }).page });
  const single = await desktop(t, { browser: () => agent });
  const [c, d] = [await single.session("C"), await single.session("D")];
  single.fake.hold("gamma");
  const runC = await single.run({ prompt: "task gamma", session: c });
  const startedC = await runC.next("started");
  await single.fake.reached("gamma");
  const runD = await single.run({ prompt: "task alpha", session: d });
  const startedD = await runD.next("started");
  assert.deepEqual(startedC.browser, { available: true, reason: null });
  assert.equal(startedD.browser.available, false);
  assert.match(startedD.browser.reason, /Another conversation is using the workbench browser/);
  assert.deepEqual((await runD.done).at(-1).data, { code: 0, stopped: false });
  single.fake.release("gamma");
  assert.deepEqual((await runC.done).at(-1).data, { code: 0, stopped: false });
});
