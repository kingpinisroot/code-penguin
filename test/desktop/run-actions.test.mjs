import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BrowserAgent, startDesktop } from "../../dist/desktop/server.mjs";

/** Scripted OpenAI-compatible provider: each entry answers one request with tool calls or text. */
async function provider(t) {
  const script = [];
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    const step = script.shift() ?? { content: "Done." };
    const toolCalls = (step.toolCalls ?? []).map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } }));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: step.content ?? "", tool_calls: toolCalls.length ? toolCalls : undefined },
      finish_reason: toolCalls.length ? "tool_calls" : "stop",
    }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { script, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

/** A page whose snapshot script blocks until released, ignoring the run's abort like a slow tool. */
function blockingPage() {
  const page = {
    entered: undefined, release: undefined, finishedAt: 0,
    onFinish: () => {},
    state: () => ({ url: "https://example.com/", title: "Example", loading: false, canGoBack: false, canGoForward: false, visible: true }),
    async load() {},
    history() {},
    stop() {},
    async evaluate() {
      page.entered?.();
      await new Promise((resolve) => { page.release = resolve; });
      page.finishedAt = Date.now();
      page.onFinish();
      return { text: "Example page", textTruncated: false, elements: [], elementsTruncated: false };
    },
    async click() {},
    async pressEnter() {},
    blockedOrigins: () => [],
  };
  page.ready = new Promise((resolve) => { page.entered = resolve; });
  return page;
}

async function desktop(t, page) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-run-actions-")));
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
  const agent = new BrowserAgent({ page, pollMs: 5 });
  const { url, server } = await startDesktop({ cwd: project, browser: () => agent });
  t.after(() => { server.closeAllConnections(); server.close(); });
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
    assert.equal(response.status, 200);
    const events = [];
    let notify = () => {};
    const done = (async () => {
      let buffer = "";
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) { events.push(JSON.parse(line)); notify(); }
      }
      return events;
    })();
    const next = (type) => new Promise((resolve) => {
      const check = () => { const found = events.find((event) => event.type === type); if (found) resolve(found.data); };
      notify = check;
      check();
    });
    return { events, done, next };
  };
  return { home, agent, fake, call, expect, run };
}

test("safe chat actions work during a run and keep the running transcript", { timeout: 30_000 }, async (t) => {
  const page = blockingPage();
  const { agent, fake, expect, run } = await desktop(t, page);
  const other = await expect("/api/sessions", "POST", { title: "Unrelated" }, 201);
  fake.script.push({ toolCalls: [["snap", "browserSnapshot", {}]] }, { content: "All done." });
  const active = await run({ prompt: "read the page" });
  const started = await active.next("started");
  assert.deepEqual(started.browser, { available: true, reason: null });
  const id = await active.next("session");
  await page.ready;

  // The browser shows that this run controls it.
  assert.equal(agent.agentState().runId, started.id);
  assert.equal(agent.agentState().status, "acting");

  // Rename this chat and an unrelated one, change metadata, read details, export a snapshot.
  assert.deepEqual(await expect(`/api/sessions/${id}`, "PATCH", { title: "Renamed live" }, 200), { id, title: "Renamed live", titleSource: "user" });
  await expect(`/api/sessions/${other.id}`, "PATCH", { title: "Other renamed" }, 200);
  await expect(`/api/threads/${id}`, "PATCH", { pinned: true }, 200);
  await expect(`/api/threads/${id}/read`, "POST", {}, 200);
  const preview = await expect(`/api/threads/${id}/preview`, "GET", undefined, 200);
  assert.equal(preview.summary.title, "Renamed live");
  const exported = await expect(`/api/sessions/${id}/export`, "GET", undefined, 200);
  assert.match(exported, /- \*\*Status:\*\* Exported during a run; the last turn may be incomplete\./);
  assert.match(exported, /read the page/);
  assert.match(exported, /- \*\*Title:\*\* Renamed live/);

  // History changes and other runs of this chat still wait for this run.
  for (const [path, method, body] of [[`/api/threads/${id}?descendants=detach`, "DELETE"], [`/api/threads/${id}/revert`, "POST", { eventIndex: 0 }],
    [`/api/threads/${id}`, "PATCH", { archived: true }], [`/api/sessions/${id}`, "DELETE"], ["/api/run", "POST", { prompt: "again", session: id }]]) {
    assert.equal((await expect(path, method, body, 409)).code, "session_busy");
  }

  page.release();
  const events = await active.done;
  assert.deepEqual(events.at(-1).data, { code: 0, stopped: false });
  assert.equal(agent.agentState(), null);
  const saved = await expect(`/api/sessions/${id}`, "GET", undefined, 200);
  assert.equal(saved.title, "Renamed live");
  const text = JSON.stringify(saved.timeline);
  assert.match(text, /read the page/);
  assert.match(text, /Example page/);
  assert.match(text, /All done\./);
  const thread = (await expect(`/api/threads/${id}/preview`, "GET", undefined, 200)).summary;
  assert.equal(thread.pinned, true);
  assert.equal((await expect(`/api/sessions/${other.id}`, "GET", undefined, 200)).title, "Other renamed");
  // Exports after the run carry no in-progress marker.
  assert.doesNotMatch(await expect(`/api/sessions/${id}/export`, "GET", undefined, 200), /Exported during a run/);
});

test("Stop and delete stops the run, waits for its tool and lease, then deletes", { timeout: 30_000 }, async (t) => {
  const page = blockingPage();
  const { home, agent, fake, expect, run } = await desktop(t, page);
  const other = await expect("/api/sessions", "POST", { title: "Bystander" }, 201);
  fake.script.push({ toolCalls: [["snap", "browserSnapshot", {}]] }, { content: "Should not be reached." });
  const active = await run({ prompt: "slow tool" });
  const started = await active.next("started");
  const id = await active.next("session");
  await page.ready;
  const file = join(home, "sessions", `${id}.jsonl`);
  const lease = join(home, "runs", `${id}.json`);
  assert.ok(existsSync(file) && existsSync(lease));

  // Stop and delete only stops a run in an affected chat: deleting another chat
  // leaves this run untouched.
  const bystander = await expect(`/api/threads/${other.id}?descendants=detach&stopRun=true`, "DELETE", undefined, 200);
  assert.deepEqual(bystander.deleted, [other.id]);
  assert.equal(agent.agentState().runId, started.id);
  await expect(`/api/threads/${id}?descendants=detach&stopRun=maybe`, "DELETE", undefined, 400);

  // The tool keeps running for a while after the stop; the session must outlive it.
  let fileAtToolEnd;
  page.onFinish = () => { fileAtToolEnd = existsSync(file); };
  setTimeout(() => page.release(), 300);
  const requested = Date.now();
  const deleted = await expect(`/api/threads/${id}?descendants=detach&stopRun=true`, "DELETE", undefined, 200);
  const answered = Date.now();
  assert.deepEqual(deleted.deleted, [id]);
  assert.ok(page.finishedAt > 0 && page.finishedAt <= answered, "the tool finished before the delete answered");
  assert.ok(page.finishedAt - requested >= 250, "the delete waited for the running tool");
  assert.equal(fileAtToolEnd, true, "the session still existed when the tool returned");
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(lease), false);

  const events = await active.done;
  assert.deepEqual(events.at(-1).data, { code: 0, stopped: true });
  assert.equal(agent.agentState(), null);
  await expect(`/api/sessions/${id}`, "GET", undefined, 404);
  await expect(`/api/sessions/${other.id}`, "GET", undefined, 404);

  // The slot is free again.
  fake.script.push({ content: "Fresh run." });
  const next = await run({ prompt: "hello again" });
  assert.equal((await next.done).at(-1).data.code, 0);
  assert.ok(existsSync(join(home, "sessions", `${await next.next("session")}.jsonl`)));
});

test("agent browser actions use the run's approval prompts, including consequential confirmations", { timeout: 30_000 }, async (t) => {
  const calls = [];
  const page = {
    state: () => ({ url: "https://shop.example/cart", title: "Cart", loading: false, canGoBack: false, canGoForward: false, visible: true }),
    async load(url) { calls.push(["load", url]); },
    history() {},
    stop() {},
    async evaluate(source) {
      if (source.includes("elementFromPoint")) {
        return { x: 5, y: 5, covered: false, info: { tag: "button", role: "button", name: "Place order", inForm: true, submits: true, fillable: false } };
      }
      return null;
    },
    async click(x, y) { calls.push(["click", x, y]); },
    async pressEnter() {},
    blockedOrigins: () => [],
  };
  const { fake, call, run } = await desktop(t, page);
  fake.script.push({ toolCalls: [["nav", "browserNavigate", { url: "shop.example/cart" }]] },
    { toolCalls: [["buy", "browserClick", { ref: "e3" }]] }, { content: "Stopped before ordering." });
  const active = await run({ prompt: "order it" });
  const approvals = [];
  let seen = 0;
  for (;;) {
    const events = active.events.filter((event) => event.type === "approval");
    if (events.length > seen) {
      const { data } = events[seen++];
      approvals.push({ tool: data.tool, reason: data.reason });
      // Allow navigation and the generic click prompt; decline the order.
      const allow = !/Place order/.test(data.reason);
      assert.equal((await call("/api/approval", "POST", { id: data.id, allow })).status, 200);
      continue;
    }
    if (active.events.some((event) => event.type === "finished")) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await active.done;
  assert.deepEqual(calls, [["load", "https://shop.example/cart"]]);
  assert.deepEqual(approvals.map(({ tool }) => tool), ["browserNavigate", "browserClick", "browserClick"]);
  assert.equal(approvals.at(-1).reason, "Submit a form on https://shop.example: “Place order”");
});
