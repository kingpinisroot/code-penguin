import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BrowserAgent, startDesktop } from "../../dist/desktop/server.mjs";

/** OpenAI-compatible provider; a step may hold its answer until `gate` resolves. */
async function provider(t) {
  const script = [];
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const step = script.shift() ?? { content: "Done." };
    step.started?.();
    if (step.gate) await step.gate;
    const toolCalls = (step.toolCalls ?? []).map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } }));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: step.content ?? "", tool_calls: toolCalls.length ? toolCalls : undefined },
      finish_reason: toolCalls.length ? "tool_calls" : "stop",
    }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { script, requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

function gated() {
  let open;
  let started;
  const step = { gate: new Promise((resolve) => { open = resolve; }), entered: new Promise((resolve) => { started = resolve; }) };
  step.started = started;
  step.open = open;
  return step;
}

const page = {
  state: () => ({ url: "https://example.com/", title: "Example", loading: false, canGoBack: false, canGoForward: false, visible: true, error: null }),
  async load() {}, history() {}, stop() {}, async evaluate() { return null; }, async click() {}, async pressEnter() {}, blockedOrigins: () => [],
};

async function desktop(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-guidance-run-")));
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
    return text ? JSON.parse(text) : text;
  };
  const run = async (body) => {
    const response = await call("/api/run", "POST", body);
    assert.equal(response.status, 200);
    const events = [];
    const waiters = new Set();
    const done = (async () => {
      let buffer = "";
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) { events.push(JSON.parse(line)); for (const waiter of waiters) waiter(); }
      }
      return events;
    })();
    const next = (type, test = () => true) => new Promise((resolve) => {
      const check = () => {
        const found = events.find((event) => event.type === type && test(event.data));
        if (found) { waiters.delete(check); resolve(found.data); }
      };
      waiters.add(check);
      check();
    });
    return { events, done, next };
  };
  return { fake, expect, run };
}

test("native runs queue guidance and deliver it as a user turn at the next boundary", { timeout: 30_000 }, async (t) => {
  const { fake, expect, run } = await desktop(t);
  const runtimes = (await expect("/api/runtimes", "GET", undefined, 200)).descriptors;
  assert.deepEqual(runtimes.filter(({ id }) => id === "penguin" || id === "codex").map(({ id, steering, steeringMode }) => [id, steering, steeringMode]),
    [["penguin", true, "queued"], ["codex", true, "immediate"]]);

  const first = gated();
  fake.script.push({ ...first, toolCalls: [["s1", "browserState", {}]] }, { content: "Checked with your guidance." });
  const active = await run({ prompt: "check the page" });
  const started = await active.next("started");
  assert.deepEqual(started.guidance, { mode: "queued", maxPending: 5 });
  assert.deepEqual(await active.next("steer_ready"), { id: started.id, mode: "queued" });
  const sessionId = await active.next("session");
  await first.entered; // the provider call is in flight

  // Concurrent submissions are all accepted, in a stable order.
  const [a, b, c] = await Promise.all(["Use the mobile layout.", "Also check the title.", "Never mind that."].map((text) =>
    expect("/api/steer", "POST", { id: started.id, text }, 200)));
  assert.deepEqual([a, b, c].map(({ steered, delivery, position }) => [steered, delivery, position]).sort((x, y) => x[2] - y[2]),
    [[true, "queued", 1], [true, "queued", 2], [true, "queued", 3]]);
  const byText = Object.fromEntries((await Promise.all([a, b, c].map(({ guidanceId }) =>
    active.next("guidance", (data) => data.id === guidanceId && data.status === "queued")))).map((data) => [data.text, data.id]));
  assert.deepEqual(await expect("/api/steer/cancel", "POST", { id: started.id, guidanceId: byText["Never mind that."] }, 200),
    { cancelled: true, guidanceId: byText["Never mind that."] });
  await expect("/api/steer/cancel", "POST", { id: started.id, guidanceId: "missing" }, 404);
  await expect("/api/steer", "POST", { id: started.id, text: " " }, 400);
  first.open();
  await active.done;

  // The provider call that was running never saw the guidance; the next one did, after the tool result.
  const conversation = (request) => request.messages.filter(({ role }) => role !== "system").map(({ role, content }) => [role, content ?? ""]);
  assert.deepEqual(conversation(fake.requests[0]), [["user", "check the page"]]);
  const order = Object.entries(byText).filter(([text]) => text !== "Never mind that.").sort((x, y) =>
    [a, b, c].find(({ guidanceId }) => guidanceId === x[1]).position - [a, b, c].find(({ guidanceId }) => guidanceId === y[1]).position).map(([text]) => text);
  const second = conversation(fake.requests[1]);
  assert.equal(second[2][0], "tool");
  assert.deepEqual(second.slice(3), order.map((text) => ["user", text]));

  // Stream contract: statuses, turn boundaries and the continuation that follows guidance.
  const events = active.events;
  const statuses = events.filter(({ type }) => type === "guidance").map(({ data }) => [data.id, data.status, data.reason]);
  assert.deepEqual(statuses.filter(([, status]) => status !== "queued"), [
    [byText["Never mind that."], "cancelled", "user"],
    ...order.map((text) => [byText[text], "delivered", undefined]),
  ]);
  const turns = events.filter(({ type }) => type === "turn_start").map(({ data }) => data);
  assert.deepEqual(turns.map(({ cause, userEventIndex }) => [cause, typeof userEventIndex]), [["prompt", "number"], ["guidance", "number"], ["guidance", "number"]]);
  const delivered = events.filter(({ type, data }) => type === "guidance" && data.status === "delivered").map(({ data }) => data);
  for (const [index, item] of delivered.entries()) {
    const message = events.find(({ type, data }) => type === "message" && data.guidance?.id === item.id).data;
    assert.equal(message.role, "user");
    assert.equal(message.id, item.messageId);
    assert.equal(item.turnId, message.id);
    assert.equal(turns[index + 1].turnId, message.id);
    assert.equal(item.responseId, `${started.id}:2`);
  }
  const continuation = events.find(({ type, data }) => type === "message_start" && data.responseId === `${started.id}:2`).data;
  assert.equal(continuation.turnId, delivered.at(-1).turnId);
  // Messages before the guidance belong to the prompt's turn.
  const tool = events.find(({ type }) => type === "tool_start").data;
  assert.equal(tool.turnId, turns[0].turnId);
  assert.deepEqual(events.filter(({ type }) => type === "steer_closed").map(({ data }) => data), [{ id: started.id }]);
  await expect("/api/steer", "POST", { id: started.id, text: "too late" }, 409);

  // Persisted with the session and replayed with the same turn IDs.
  const saved = await expect(`/api/sessions/${sessionId}`, "GET", undefined, 200);
  const replayed = saved.timeline.filter((item) => item.guidance);
  assert.deepEqual(replayed.map(({ content, guidance, turnId, id }) => [content, guidance.id, turnId === id]),
    order.map((text) => [text, byText[text], true]));
  const final = saved.timeline.at(-1);
  assert.equal(final.role, "assistant");
  assert.equal(final.turnId, replayed.at(-1).id);
});

test("guidance still waiting when the run is stopped is reported as cancelled", { timeout: 30_000 }, async (t) => {
  const { fake, expect, run } = await desktop(t);
  const first = gated();
  fake.script.push(first);
  const active = await run({ prompt: "slow work" });
  const started = await active.next("started");
  await first.entered;
  const { guidanceId } = await expect("/api/steer", "POST", { id: started.id, text: "Please hurry." }, 200);
  for (let index = 1; index < 5; index++) await expect("/api/steer", "POST", { id: started.id, text: `note ${index}` }, 200);
  await expect("/api/steer", "POST", { id: started.id, text: "sixth" }, 429);
  await expect("/api/stop", "POST", { id: started.id }, 200);
  first.open();
  await active.done;
  const final = active.events.filter(({ type, data }) => type === "guidance" && data.status !== "queued").map(({ data }) => data);
  assert.equal(final.length, 5);
  assert.ok(final.every(({ status, reason }) => status === "cancelled" && reason === "run_stopped"));
  assert.equal(final[0].id, guidanceId);
  assert.equal(active.events.at(-1).type, "finished");
});
