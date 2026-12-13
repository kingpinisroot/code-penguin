import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

/** OpenAI-compatible provider; a step may hold its answer until `gate` resolves or fail with `status`. */
async function provider(t) {
  const script = [];
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    const step = script.shift() ?? { content: "Done." };
    step.started?.(parsed);
    if (step.gate) await step.gate;
    if (step.status) {
      response.writeHead(step.status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "upstream refused" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: step.content ?? "" }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 4 }, model: step.model }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { script, requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

function gated(extra = {}) {
  let open;
  let started;
  const step = { ...extra, gate: new Promise((resolve) => { open = resolve; }), entered: new Promise((resolve) => { started = resolve; }) };
  step.started = started;
  step.open = open;
  return step;
}

async function desktop(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-sidechat-run-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(home);
  await mkdir(project);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const fake = await provider(t);
  const backup = await provider(t);
  // A configured fallback must never answer a sidechat.
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, model: { provider: "openai-compatible", name: "fixture",
    baseUrl: fake.baseUrl, fallbacks: [{ provider: "openai-compatible", name: "backup", baseUrl: backup.baseUrl }] } }));
  const { url, server } = await startDesktop({ cwd: project });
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
  const stream = async (path, body) => {
    const response = await call(path, "POST", body);
    assert.equal(response.status, 200, await (response.status === 200 ? "" : response.clone().text()));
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
    const next = (type) => new Promise((resolve) => {
      const check = () => {
        const found = events.find((event) => event.type === type);
        if (found) { waiters.delete(check); resolve(found.data); }
      };
      waiters.add(check);
      check();
    });
    return { events, done, next };
  };
  return { home, fake, backup, server, expect, stream };
}

test("a sidechat answers from a snapshot while the main run continues, without touching it", { timeout: 30_000 }, async (t) => {
  const { home, fake, backup, expect, stream } = await desktop(t);
  // Main run, held inside its provider call.
  const main = gated({ content: "Main run finished." });
  fake.script.push(main);
  const run = await stream("/api/run", { prompt: "Refactor the login form." });
  const sessionId = await run.next("session");
  await main.entered;
  const transcript = join(home, "sessions", `${sessionId}.jsonl`);
  const before = await readFile(transcript, "utf8");

  const opened = await expect(`/api/sessions/${sessionId}/sidechat`, "POST", {}, 201);
  assert.equal(opened.version, 1);
  assert.match(opened.sidechat.id, /^sc_[0-9a-f]{24}$/);
  assert.deepEqual([opened.sidechat.messages, opened.active, opened.transient], [[], null, false]);
  assert.deepEqual(opened.model, { provider: "openai-compatible", providerLabel: "openai-compatible", model: "fixture", displayName: opened.model.displayName });
  assert.equal(opened.limits.messageChars, 8000);
  assert.equal((await expect(`/api/sessions/${sessionId}/sidechat`, "POST", {}, 200)).sidechat.id, opened.sidechat.id);

  fake.script.push({ content: "The agent is refactoring the login form.", model: "fixture-2026" });
  const side = await stream(`/api/sessions/${sessionId}/sidechat/messages`, { text: "What is it doing?" });
  const started = await side.next("sidechat_started");
  const events = await side.done;
  assert.deepEqual(events.map(({ type }) => type), ["sidechat_started", "sidechat_status", "sidechat_completed", "sidechat_finished"]);
  assert.match(started.runId, /^scr_[0-9a-f]{24}$/);
  assert.equal(started.sidechatId, opened.sidechat.id);
  assert.equal(started.userMessage.content, "What is it doing?");
  assert.equal(started.snapshot.mainRunActive, true);
  assert.equal(started.snapshot.throughEventIndex, started.snapshot.eventCount - 1);
  const completed = events.find(({ type }) => type === "sidechat_completed").data;
  assert.equal(completed.persisted, true);
  assert.equal(completed.message.content, "The agent is refactoring the login form.");
  assert.deepEqual([completed.message.status, completed.message.model.model, completed.message.model.responseModel], ["completed", "fixture", "fixture-2026"]);
  assert.deepEqual(completed.message.usage, { promptTokens: 11, completionTokens: 4 });

  // The sidechat request: text only, with the snapshot of the running conversation.
  const sideRequest = fake.requests[1];
  assert.equal(sideRequest.tools, undefined);
  assert.equal(sideRequest.model, "fixture");
  assert.match(sideRequest.messages[0].content, /You have no tools/);
  assert.match(sideRequest.messages[1].content, /User: Refactor the login form\./);
  assert.match(sideRequest.messages[1].content, /Main run: in progress/);
  assert.equal(sideRequest.messages.at(-1).content, "What is it doing?");

  // The main run was not steered, paused or extended, and its transcript did not change.
  assert.equal(await readFile(transcript, "utf8"), before);
  main.open();
  const mainEvents = await run.done;
  assert.equal(mainEvents.at(-1).type, "finished");
  assert.equal(fake.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(fake.requests[0]), /What is it doing/);
  const after = await readFile(transcript, "utf8");
  assert.doesNotMatch(after, /What is it doing|refactoring the login form\./);
  assert.equal(backup.requests.length, 0);

  // History is a separate, bounded record with usage.
  const history = await expect(`/api/sessions/${sessionId}/sidechat?limit=1`, "GET", undefined, 200);
  assert.deepEqual(history.sidechat.messages.map(({ role }) => role), ["assistant"]);
  assert.deepEqual([history.sidechat.totalMessages, history.sidechat.hasMore], [2, true]);
  assert.deepEqual(history.sidechat.usage, { responses: 1, failed: 0, cancelled: 0, promptTokens: 11, completionTokens: 4 });
  const file = join(home, "sidechats", `${sessionId}.json`);
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  // A later message sees the finished run and the earlier exchange, and a fixed snapshot point.
  // Event indexes exclude the transcript's header line.
  const userIndex = after.trim().split("\n").slice(1).map((line) => JSON.parse(line)).findIndex(({ type }) => type === "user");
  fake.script.push({ content: "Earlier: only your request." });
  const fixed = await stream(`/api/sessions/${sessionId}/sidechat/messages`, { text: "And at the start?", throughEventIndex: userIndex });
  const fixedStart = await fixed.next("sidechat_started");
  await fixed.done;
  assert.deepEqual([fixedStart.snapshot.throughEventIndex, fixedStart.snapshot.messages, fixedStart.snapshot.mainRunActive], [userIndex, 1, false]);
  const contextRequest = fake.requests.at(-1);
  assert.doesNotMatch(contextRequest.messages[1].content, /Main run finished/);
  assert.deepEqual(contextRequest.messages.slice(2).map(({ role, content }) => [role, content]), [
    ["user", "What is it doing?"], ["assistant", "The agent is refactoring the login form."], ["user", "And at the start?"]]);
  assert.equal(await readFile(transcript, "utf8"), after);
});

test("sidechat requests are validated, limited, stoppable and cleaned up with the conversation", { timeout: 30_000 }, async (t) => {
  const { home, fake, backup, server, expect, stream } = await desktop(t);
  fake.script.push({ content: "Hello." });
  const run = await stream("/api/run", { prompt: "hi" });
  const sessionId = await run.next("session");
  await run.done;
  const base = `/api/sessions/${sessionId}/sidechat`;

  const errors = [
    [{ text: " " }, 400, "invalid_parameter"],
    [{ text: "x".repeat(8001) }, 413, "message_too_large"],
    [{ text: "q", extra: true }, 400, "invalid_parameter"],
    [{ text: "q", provider: "openai-compatible" }, 400, "invalid_model"],
    [{ text: "q", provider: "nope", model: "m" }, 400, "invalid_model"],
    [{ text: "q", throughEventIndex: 99 }, 400, "invalid_snapshot_point"],
  ];
  for (const [body, status, code] of errors) assert.equal((await expect(`${base}/messages`, "POST", body, status)).code, code, JSON.stringify(body));
  await expect("/api/sessions/missing-chat/sidechat", "GET", undefined, 404);
  assert.equal((await expect(`${base}?limit=0`, "GET", undefined, 400)).code, "invalid_parameter");
  assert.equal((await expect(`${base}/stop`, "POST", {}, 409)).code, "sidechat_not_running");
  assert.equal((await expect(base, "GET", undefined, 200)).sidechat, null);

  // Provider failure: reported with a stable code, never answered by the fallback.
  fake.script.push({ status: 400 });
  const failed = await (await stream(`${base}/messages`, { text: "Fail please" })).done;
  const error = failed.find(({ type }) => type === "sidechat_error").data;
  assert.equal(error.code, "provider_error");
  assert.equal(error.answer.status, "failed");
  assert.equal(failed.at(-1).data.status, "failed");
  assert.equal(backup.requests.length, 0);

  // One response per conversation; stopping keeps the user's message and marks the answer.
  const slow = gated({ content: "too late" });
  fake.script.push(slow);
  const active = await stream(`${base}/messages`, { text: "Long question" });
  const { runId } = await active.next("sidechat_started");
  await slow.entered;
  assert.equal((await expect(`${base}/messages`, "POST", { text: "Another" }, 409)).code, "sidechat_busy");
  assert.equal((await expect(base, "DELETE", undefined, 409)).code, "sidechat_busy");
  assert.deepEqual((await expect(base, "GET", undefined, 200)).active.runId, runId);
  assert.deepEqual(await expect(`${base}/stop`, "POST", { runId }, 200), { version: 1, sessionId, stopped: true, runId });
  const cancelled = (await active.done).find(({ type }) => type === "sidechat_cancelled").data;
  assert.deepEqual([cancelled.reason, cancelled.message.status, cancelled.message.cancelReason, cancelled.persisted], ["user", "cancelled", "user", true]);
  slow.open();
  const saved = await expect(base, "GET", undefined, 200);
  assert.deepEqual(saved.sidechat.messages.map(({ role, content }) => [role, content]).slice(-2), [["user", "Long question"], ["assistant", ""]]);
  assert.deepEqual([saved.sidechat.usage.failed, saved.sidechat.usage.cancelled], [1, 1]);
  assert.equal(saved.active, null);

  // Deleting the conversation stops its sidechat and removes the record.
  const pending = gated({ content: "never stored" });
  fake.script.push(pending);
  const doomed = await stream(`${base}/messages`, { text: "Still there?" });
  await pending.entered;
  await expect(`/api/sessions/${sessionId}`, "DELETE", undefined, 200);
  const deleted = (await doomed.done).find(({ type }) => type === "sidechat_cancelled").data;
  assert.deepEqual([deleted.reason, deleted.persisted], ["conversation_deleted", false]);
  pending.open();
  await assert.rejects(stat(join(home, "sidechats", `${sessionId}.json`)), { code: "ENOENT" });
  await expect(base, "GET", undefined, 404);

  // Thread deletion stops and removes sidechats too.
  fake.script.push({ content: "Thread." });
  const threadRun = await stream("/api/run", { prompt: "thread" });
  const thread = await threadRun.next("session");
  await threadRun.done;
  const held = gated({ content: "never" });
  fake.script.push(held);
  const threadSide = await stream(`/api/sessions/${thread}/sidechat/messages`, { text: "Hold on" });
  await held.entered;
  await expect(`/api/threads/${thread}?descendants=delete`, "DELETE", undefined, 200);
  assert.equal((await threadSide.done).find(({ type }) => type === "sidechat_cancelled").data.reason, "conversation_deleted");
  held.open();
  await assert.rejects(stat(join(home, "sidechats", `${thread}.json`)), { code: "ENOENT" });

  // Shutdown stops what is still running.
  fake.script.push({ content: "Again." });
  const second = await stream("/api/run", { prompt: "again" });
  const other = await second.next("session");
  await second.done;
  const last = gated({ content: "late" });
  fake.script.push(last);
  const closing = await stream(`/api/sessions/${other}/sidechat/messages`, { text: "Before closing?" });
  await last.entered;
  server.close();
  const shutdown = (await closing.done).find(({ type }) => type === "sidechat_cancelled").data;
  assert.equal(shutdown.reason, "shutdown");
  last.open();
});
