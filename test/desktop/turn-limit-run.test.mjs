import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

/** Scripted OpenAI-compatible provider; `{ status, error }` entries answer with an HTTP error. */
async function provider(t) {
  const script = [];
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    requests.push(JSON.parse(raw).messages);
    const step = script.shift() ?? { content: "Done." };
    if (step.status) {
      response.writeHead(step.status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: step.error } }));
      return;
    }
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

async function desktop(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-turn-limit-run-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(home);
  await mkdir(project);
  await writeFile(join(project, "notes.txt"), "hello\n");
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const fake = await provider(t);
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, model: { provider: "openai-compatible", name: "fixture", baseUrl: fake.baseUrl } }));
  const { url, server } = await startDesktop({ cwd: project });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = (path, method = "GET", body) => fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const run = async (body) => {
    const response = await call("/api/run", "POST", body);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return text.trim().split("\n").map((line) => JSON.parse(line));
  };
  const get = async (path) => (await call(path)).json();
  return { fake, run, get };
}

/** The server's own final `result` event (the last one in the stream). */
const finalResult = (events) => events.findLast(({ type }) => type === "result").data;

test("the turn limit stops with a typed limit, a closed tool call and a working /continue", { timeout: 60_000 }, async (t) => {
  const { fake, run, get } = await desktop(t);
  fake.script.push({ toolCalls: [["c1", "listFiles", { path: "." }]] });
  const events = await run({ prompt: "inspect the project", options: { "max-turns": "1" } });
  const sessionId = events.find(({ type }) => type === "session").data;
  const result = finalResult(events);
  assert.equal(result.stopReason, "max-turns");
  assert.deepEqual(result.limit, { kind: "turns", source: "application", continuable: true, turns: 1, maxTurns: 1, segmentTurns: 1,
    autoContinued: 0, autoContinueLimit: 0, skippedToolCalls: 1 });
  assert.deepEqual(events.find(({ type }) => type === "turn_limit").data,
    { action: "stopped", turns: 1, maxTurns: 1, segmentTurns: 1, autoContinued: 0, autoContinueLimit: 0, skippedToolCalls: 1 });
  assert.ok(!events.some(({ type }) => type === "tool_start" || type === "tool_end"), "the proposed call never ran");

  // The saved transcript closes the call with a definite "not run" result.
  const saved = await get(`/api/sessions/${sessionId}`);
  const tool = saved.events.find(({ type }) => type === "tool");
  assert.equal(tool.tool_call_id, "c1");
  assert.equal(JSON.parse(tool.content).notRun, true);

  // Manual /continue resumes from the saved history without a synthetic prompt.
  fake.script.push({ content: "Finished after continuing." });
  const continued = await run({ prompt: "/continue", session: sessionId, options: { "max-turns": "1" } });
  assert.equal(finalResult(continued).stopReason, "complete");
  assert.equal(finalResult(continued).limit, undefined);
  const resumed = fake.requests.at(-1).filter(({ role }) => role !== "system");
  assert.deepEqual(resumed.map(({ role }) => role), ["user", "assistant", "tool"]);
  assert.ok(!JSON.stringify(resumed).includes("interrupted"), "a skipped call is never reported as possibly run");
  const after = await get(`/api/sessions/${sessionId}`);
  assert.equal(after.events.filter(({ type }) => type === "user").length, 1, "continuing adds no user message");
  assert.match(JSON.stringify(after.timeline), /Finished after continuing\./);
});

test("automatic continuation keeps working past the segment limit with unique response IDs", { timeout: 60_000 }, async (t) => {
  const { fake, run } = await desktop(t);
  fake.script.push({ toolCalls: [["c1", "listFiles", { path: "." }]] }, { toolCalls: [["c2", "listFiles", { path: "." }]] }, { content: "All checked." });
  const events = await run({ prompt: "inspect twice", options: { "max-turns": "2", "auto-continue": "1" } });
  const result = finalResult(events);
  assert.equal(result.stopReason, "complete");
  assert.equal(result.limit, undefined);
  assert.deepEqual(events.filter(({ type }) => type === "turn_limit").map(({ data }) => [data.action, data.maxTurns]), [["continued", 4]]);
  const responseIds = events.filter(({ type }) => type === "message_start").map(({ data }) => data.responseId);
  assert.equal(responseIds.length, 3);
  assert.equal(new Set(responseIds).size, 3);
  assert.equal(events.filter(({ type }) => type === "tool_start").length, 2, "each call ran exactly once");
});

test("a provider context rejection is reported as a non-continuable limit", { timeout: 60_000 }, async (t) => {
  const { fake, run } = await desktop(t);
  fake.script.push({ status: 400, error: "This model's maximum context length is 8192 tokens. Your messages resulted in 9000 tokens." });
  const events = await run({ prompt: "too much" });
  const result = finalResult(events);
  assert.equal(result.stopReason, "failed");
  assert.deepEqual(result.limit, { kind: "context", source: "provider", continuable: false });
  assert.match(events.find(({ type }) => type === "error").data, /maximum context length/);
});

test("no configured turn limit bootstraps empty and a run past 50 turns completes", { timeout: 60_000 }, async (t) => {
  const { fake, run, get } = await desktop(t);
  const boot = await get("/api/bootstrap");
  assert.equal(boot.defaults.maxTurns, "");

  for (let turn = 1; turn <= 51; turn++) fake.script.push({ toolCalls: [[`c${turn}`, "listFiles", { path: "." }]] });
  fake.script.push({ content: "Finished after 51 tool turns." });
  const events = await run({ prompt: "long unlimited run" });
  assert.equal(fake.requests.length, 52);
  const result = finalResult(events);
  assert.equal(result.stopReason, "complete");
  assert.equal(result.limit, undefined);
  assert.deepEqual(events.filter(({ type }) => type === "turn_limit"), []);
  assert.ok(events.some(({ type, data }) => type === "message" && data.role === "assistant" && data.content === "Finished after 51 tool turns."));
});
