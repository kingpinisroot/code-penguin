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
  const bodies = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    bodies.push(body);
    requests.push(body.messages);
    const step = script.shift() ?? { content: "Done." };
    if (step.gate) await step.gate;
    if (step.status) {
      response.writeHead(step.status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: step.error } }));
      return;
    }
    const toolCalls = (step.toolCalls ?? []).map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } }));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: step.content ?? "", ...(step.reasoning === undefined ? {} : { reasoning_content: step.reasoning }),
        tool_calls: toolCalls.length ? toolCalls : undefined },
      finish_reason: toolCalls.length ? "tool_calls" : "stop",
    }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { script, requests, bodies, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

async function desktop(t, config = {}) {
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
  const resolvedConfig = typeof config === "function" ? config(fake.baseUrl) : config;
  await writeFile(join(home, "penguin.json"), JSON.stringify(
    { version: 1, model: { provider: "openai-compatible", name: "fixture", baseUrl: fake.baseUrl }, ...resolvedConfig }));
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
  /** Start a run and read its NDJSON events as they arrive. */
  const stream = async (body) => {
    const response = await call("/api/run", "POST", body);
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const events = [];
    let buffer = "";
    const next = async (type) => {
      for (;;) {
        const found = events.find((event) => event.type === type);
        if (found) return found;
        const { done, value } = await reader.read();
        if (done) throw new Error(`stream ended before ${type}`);
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) if (line.trim()) events.push(JSON.parse(line));
      }
    };
    return { events, next };
  };
  return { fake, run, get, call, stream };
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

test("POST /api/pause stops a native run at a safe boundary and /continue resumes it", { timeout: 60_000 }, async (t) => {
  const { fake, call, get, stream, run } = await desktop(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  fake.script.push({ gate, toolCalls: [["p1", "listFiles", { path: "." }], ["p2", "listFiles", { path: "." }]] });

  const missing = await call("/api/pause", "POST", { id: "no-such-run" });
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).code, "run_ended");

  const live = await stream({ prompt: "inspect and pause" });
  const started = (await live.next("started")).data;
  assert.equal(started.canPause, true);
  assert.ok("model" in started && "reasoning" in started);
  await live.next("turn_progress");
  const before = (await get("/api/runs")).runs.find(({ id }) => id === started.id);
  assert.deepEqual([before.canPause, before.pauseRequested], [true, false]);

  const paused = await call("/api/pause", "POST", { id: started.id });
  assert.equal(paused.status, 200);
  const reply = await paused.json();
  assert.equal(reply.pausing, true);
  assert.equal(reply.id, started.id);
  assert.equal((await get("/api/runs")).runs.find(({ id }) => id === started.id).pauseRequested, true);
  release();

  const finished = (await live.next("finished")).data;
  assert.deepEqual(finished, { code: 0, stopped: false, paused: true, stopReason: "paused" });
  const events = live.events;
  assert.equal(finalResult(events).stopReason, "paused");
  assert.equal(finalResult(events).paused, true);
  assert.equal(events.find(({ type }) => type === "run_paused").data.skippedToolCalls, 2);
  assert.ok(!events.some(({ type }) => type === "tool_start"), "no proposed call started after the pause");
  assert.ok(!events.some(({ type }) => type === "error"));

  const sessionId = events.find(({ type }) => type === "session").data;
  const saved = await get(`/api/sessions/${sessionId}`);
  const tools = saved.events.filter(({ type }) => type === "tool");
  assert.deepEqual(tools.map((event) => JSON.parse(event.content).reason), ["paused", "paused"]);
  assert.equal(saved.events.findLast((event) => event.runtimeState)?.runtimeState, "completed");

  fake.script.push({ content: "Resumed after the pause." });
  const continued = await run({ prompt: "/continue", session: sessionId });
  assert.equal(finalResult(continued).stopReason, "complete");
  const resumed = fake.requests.at(-1).filter(({ role }) => role !== "system");
  assert.deepEqual(resumed.map(({ role }) => role), ["user", "assistant", "tool", "tool"]);
});

test("an in-run compaction saves a boundary with its summary that /continue inherits", { timeout: 60_000 }, async (t) => {
  const { fake, run, get } = await desktop(t, { compaction: { thresholdMessages: 6, keepMessages: 2 } });
  for (let turn = 1; turn <= 4; turn++) fake.script.push({ content: `Step ${turn} done.`, toolCalls: [[`c${turn}`, "readFile", { path: "notes.txt" }]] });
  fake.script.push({ content: "All read." });
  const events = await run({ prompt: "read notes repeatedly" });
  assert.equal(finalResult(events).stopReason, "complete");
  const compaction = events.find(({ type, data }) => type === "context" && data?.kind === "compaction");
  assert.match(compaction.data.summary, /Files read: notes\.txt/);

  const sessionId = events.find(({ type }) => type === "session").data;
  const saved = await get(`/api/sessions/${sessionId}`);
  const boundaries = saved.events.filter((event) => event.type === "meta" && event.compaction).map(({ compaction: value }) => value);
  assert.ok(boundaries.length >= 1);
  const latest = boundaries.at(-1);
  assert.equal(latest.mode, "auto");
  assert.match(latest.summary, /Files read: notes\.txt/);
  assert.equal(saved.events[latest.boundaryEventIndex].type, "assistant");

  fake.script.push({ content: "Continued with the digest." });
  await run({ prompt: "/continue", session: sessionId });
  const marker = fake.requests.at(-1).find(({ role, content }) => role === "system" && content.startsWith("[Earlier "));
  assert.ok(marker, "the resumed run starts at the saved boundary");
  assert.match(marker.content, /Summary of compacted work[\s\S]*Files read: notes\.txt/);
});

test("DeepSeek reasoning_content survives /continue after a pause but is not resent after a new user message", { timeout: 60_000 }, async (t) => {
  const { fake, run, call, stream } = await desktop(t, (baseUrl) => ({
    model: { provider: "openai-compatible", name: "deepseek-chat", baseUrl },
  }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  fake.script.push({ gate, reasoning: "I should inspect the project first.",
    toolCalls: [["d1", "listFiles", { path: "." }]] });

  const live = await stream({ prompt: "inspect the project" });
  const started = (await live.next("started")).data;
  await live.next("turn_progress");
  const paused = await call("/api/pause", "POST", { id: started.id });
  assert.equal(paused.status, 200);
  release();
  const finished = (await live.next("finished")).data;
  assert.equal(finished.paused, true);
  const sessionId = live.events.find(({ type }) => type === "session").data;

  fake.script.push({ content: "Finished after continuing." });
  const continued = await run({ prompt: "/continue", session: sessionId });
  assert.equal(finalResult(continued).stopReason, "complete");
  const resumeBody = fake.bodies.at(-1);
  const resumeLastUser = resumeBody.messages.findLastIndex(({ role }) => role === "user");
  const resumedAssistants = resumeBody.messages.slice(resumeLastUser + 1).filter(({ role }) => role === "assistant");
  assert.equal(resumedAssistants.length, 1);
  assert.equal(resumedAssistants[0].reasoning_content, "I should inspect the project first.");

  fake.script.push({ content: "Followed up normally." });
  const followed = await run({ prompt: "continue", session: sessionId });
  assert.equal(finalResult(followed).stopReason, "complete");
  const followBody = fake.bodies.at(-1);
  const followLastUser = followBody.messages.findLastIndex(({ role }) => role === "user");
  assert.equal(followBody.messages[followLastUser].content, "continue");
  assert.ok(followBody.messages.slice(followLastUser + 1).filter(({ role }) => role === "assistant")
    .every((message) => !Object.hasOwn(message, "reasoning_content")));
  assert.doesNotMatch(JSON.stringify(followBody.messages), /I should inspect the project first/);
});

test("in-run compaction redacts secrets in the saved CompactionBoundary summary and resumed marker", { timeout: 60_000 }, async (t) => {
  const { fake, run, get } = await desktop(t, { compaction: { thresholdMessages: 6, keepMessages: 2 } });
  const secrets = ["boundary-assistant-secret-123456", "boundary-tool-secret-123456", "sk-boundaryargsecret1234567890"];
  fake.script.push(
    { content: `Inspecting Bearer ${secrets[0]}`, toolCalls: [["c1", "readFile", { path: `missing-${secrets[2]}.txt` }]] },
    { content: "Next.", toolCalls: [["c2", "listFiles", { path: "." }]] },
    { content: `Status token=${secrets[1]} and Bearer ${secrets[0]}`, toolCalls: [["c3", "readFile", { path: `missing-${secrets[2]}.txt` }]] },
    { content: "Step four done.", toolCalls: [["c4", "listFiles", { path: "." }]] },
    { content: "All checked." },
  );
  const events = await run({ prompt: "inspect secret-bearing work" });
  assert.equal(finalResult(events).stopReason, "complete");
  const compaction = events.find(({ type, data }) => type === "context" && data?.kind === "compaction");
  assert.ok(compaction);
  for (const secret of secrets) assert.ok(!compaction.data.summary.includes(secret), `event summary leaked ${secret}`);
  assert.match(compaction.data.summary, /\[redacted\]/);

  const sessionId = events.find(({ type }) => type === "session").data;
  const saved = await get(`/api/sessions/${sessionId}`);
  const boundaries = saved.events.filter((event) => event.type === "meta" && event.compaction).map(({ compaction: value }) => value);
  assert.ok(boundaries.length >= 1);
  const latest = boundaries.at(-1);
  assert.match(latest.summary, /\[redacted\]/);
  for (const secret of secrets) assert.ok(!latest.summary.includes(secret), `CompactionBoundary.summary leaked ${secret}`);

  fake.script.push({ content: "Continued with the redacted digest." });
  await run({ prompt: "/continue", session: sessionId });
  const marker = fake.requests.at(-1).find(({ role, content }) => role === "system" && content.startsWith("[Earlier "));
  assert.ok(marker, "the resumed run starts at the saved boundary");
  assert.match(marker.content, /Summary of compacted work[\s\S]*\[redacted\]/);
  for (const secret of secrets) assert.ok(!marker.content.includes(secret), `compactionMarker leaked ${secret}`);
});

test("POST /api/sessions/:id/regenerate cannot be paused cleanly and rejects POST /api/pause with 400", { timeout: 60_000 }, async (t) => {
  const { fake, call, get, run, stream } = await desktop(t);
  fake.script.push({ content: "Initial reply." });
  const first = await run({ prompt: "say hi" });
  assert.equal(finalResult(first).stopReason, "complete");
  const sessionId = first.find(({ type }) => type === "session").data;
  const saved = await get(`/api/sessions/${sessionId}`);
  const assistantIndex = saved.events.findIndex(({ type }) => type === "assistant");
  assert.ok(assistantIndex > 0);

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  fake.script.push({ gate, content: "Regenerated reply." });
  const callStream = async () => {
    const response = await call(`/api/sessions/${sessionId}/regenerate`, "POST", { eventIndex: assistantIndex });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const events = [];
    let buffer = "";
    const next = async (type) => {
      for (;;) {
        const found = events.find((event) => event.type === type);
        if (found) return found;
        const { done, value } = await reader.read();
        if (done) throw new Error(`stream ended before ${type}`);
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) if (line.trim()) events.push(JSON.parse(line));
      }
    };
    return { events, next };
  };
  const live = await callStream();
  const started = (await live.next("started")).data;
  assert.equal(started.canPause, false);
  const runEntry = (await get("/api/runs")).runs.find(({ id }) => id === started.id);
  assert.equal(runEntry.canPause, false);
  const paused = await call("/api/pause", "POST", { id: started.id });
  assert.equal(paused.status, 400);
  assert.equal((await paused.json()).code, "pause_unsupported");
  release();
  await live.next("finished");
  void stream;
});
