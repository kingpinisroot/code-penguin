import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { RunSubagents } from "../../src/desktop/run-subagents.ts";
import { activityPulse, SUBAGENT_STOPPED, SubagentControls } from "../../src/subagents/control.ts";

test("live helper state follows the stream: queued, working, waiting for approval, stopping", () => {
  let now = 1000;
  const run = new RunSubagents(() => now);
  const state = () => run.list().map(({ status, activity, lastActivityAt }) => [status, activity, lastActivityAt]);
  run.track("agent_started", { id: "a", name: "explore", status: "queued", canStop: true });
  assert.deepEqual(state(), [["queued", null, 1000]]);
  now = 2000;
  run.track("agent_status", { id: "a", status: "running", activity: "starting" });
  assert.equal(run.get("a").startedAt, 2000, "waiting does not count as working time");
  now = 3000;
  run.track("agent_event", { id: "a", event: { type: "tool_start", data: { name: "grep" } } });
  assert.deepEqual(state(), [["running", "grep", 3000]]);
  now = 4000;
  run.track("agent_event", { id: "a", event: { type: "tool_end", data: { name: "grep" } } });
  assert.deepEqual(state(), [["running", "thinking", 4000]]);
  run.track("agent_delta", { id: "a", text: "x" });
  assert.equal(run.get("a").activity, "writing");

  // Two open approvals are one waiting period.
  const changes = [run.approval("a", 1), run.approval("a", 1), run.approval("a", -1), run.approval("a", -1)];
  assert.deepEqual(changes, ["waiting_approval", undefined, undefined, "running"]);
  run.approval("a", 1);
  run.track("agent_status", { id: "a", status: "stopping" });
  assert.equal(run.approval("a", -1), undefined, "a denied approval does not read as working again");
  run.track("agent_status", { id: "a", status: "running" });
  assert.equal(run.get("a").status, "stopping");
  run.track("agent_finished", { id: "a", status: "stopped" });
  run.track("agent_delta", { id: "a", text: "late" });
  assert.deepEqual(run.list(), []);
});

test("controls stop one registered helper, and a pulse repeats an unchanged phase only once per interval", async () => {
  const controls = new SubagentControls();
  const first = controls.register("a");
  const second = controls.register("b");
  assert.equal(controls.stop("a"), true);
  assert.deepEqual([first.signal.aborted, second.signal.aborted, controls.isStopping("a"), controls.isStopping("b")], [true, false, true, false]);
  first.dispose();
  assert.equal(controls.stop("a"), false);

  const seen = [];
  const pulse = activityPulse((activity) => seen.push(activity), 30);
  pulse("thinking"); pulse("thinking"); pulse("waiting for the model");
  await new Promise((resolve) => setTimeout(resolve, 40));
  pulse("waiting for the model");
  assert.deepEqual(seen, ["thinking", "waiting for the model", "waiting for the model"]);
});

/** Scripted OpenAI-compatible provider. A step with `hold` never answers. */
async function provider(t) {
  const script = [];
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    requests.push(JSON.parse(raw));
    const step = script.shift() ?? { content: "Done." };
    if (step.hold) return;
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

/**
 * A public name for the fake provider. Only such a server gets the requests of several helpers at once. The name exists in this
 * process alone: nothing is looked up or sent anywhere else.
 */
function publicName(t, baseUrl) {
  const name = "https://models.example/v1";
  const send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) => send(typeof url === "string" ? url.replace(name, baseUrl) : url, init));
  return name;
}

async function desktop(t, { remote = false, permissions } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-subagent-stop-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(home);
  await mkdir(project);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const fake = await provider(t);
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, permissions, model: { provider: "openai-compatible", name: "fixture", baseUrl: remote ? publicName(t, fake.baseUrl) : fake.baseUrl } }));
  const { url, server } = await startDesktop({ cwd: project });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = async (path, method = "GET", body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  /** Start a run; `until` resolves with the first event that matches. */
  async function run(body) {
    const response = await fetch(origin + "/api/run", { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    const events = [];
    const waiting = new Set();
    const done = (async () => {
      let buffer = "";
      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines.filter(Boolean)) {
          events.push(JSON.parse(line));
          for (const check of [...waiting]) check();
        }
      }
    })();
    const until = (match) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No such event. Saw: " + events.map(({ type }) => type).join(", "))), 10_000);
      const check = () => {
        const found = events.find(match);
        if (!found) return;
        clearTimeout(timer);
        waiting.delete(check);
        resolve(found);
      };
      waiting.add(check);
      check();
    });
    return { events, done, until };
  }
  return { ...fake, call, run };
}

const delegateTask = ["helper-1", "task", { agent: "explore", prompt: "Look around" }];

test("stopping one helper ends only that helper; the run goes on and the transcript says why", { timeout: 60_000 }, async (t) => {
  const app = await desktop(t);
  app.script.push({ toolCalls: [delegateTask] }, { hold: true }, { content: "Carried on alone." });
  const run = await app.run({ prompt: "Delegate this" });
  const started = await run.until(({ type }) => type === "agent_started");
  assert.deepEqual([started.data.status, started.data.canStop], ["running", true]);
  await run.until(({ type, data }) => type === "agent_status" && data.activity === "waiting for the model");
  const id = (await run.until(({ type }) => type === "started")).data.id;
  const { body: { runs: [summary] } } = await app.call("/api/runs");
  assert.deepEqual([summary.phase, summary.subagents.map(({ id, status, activity, canStop }) => [id, status, activity, canStop])],
    ["delegating", [["helper-1", "running", "waiting for the model", true]]]);

  assert.equal((await app.call("/api/subagent/stop", "POST", { id, subagentId: "nope" })).body.code, "subagent_ended");
  assert.deepEqual((await app.call("/api/subagent/stop", "POST", { id, subagentId: "helper-1" })).body,
    { stopping: true, id, subagentId: "helper-1" });
  await run.done;

  const lifecycle = run.events.filter(({ type, data }) => ["agent_status", "agent_finished"].includes(type) && data.status);
  assert.deepEqual(lifecycle.map(({ data }) => data.status), ["stopping", "stopped"]);
  assert.equal(lifecycle[1].data.error, SUBAGENT_STOPPED);
  assert.deepEqual(run.events.at(-1).data, { code: 0, stopped: false });
  const end = run.events.find(({ type }) => type === "tool_end").data;
  assert.deepEqual([end.display.status, end.display.subagent.status, end.display.subagent.error], ["stopped", "stopped", SUBAGENT_STOPPED]);

  // The lead learns what happened and that it should not simply retry.
  const result = JSON.parse(app.requests[2].messages.find(({ role }) => role === "tool").content);
  assert.deepEqual([result.success, result.error], [false, SUBAGENT_STOPPED]);
  assert.match(result.note, /Do not start it again/);

  const sessionId = run.events.find(({ type }) => type === "session").data;
  const { body: { subagent } } = await app.call(`/api/sessions/${sessionId}/subagents/helper-1`);
  assert.deepEqual([subagent.status, subagent.error], ["stopped", SUBAGENT_STOPPED]);
  assert.equal((await app.call(`/api/sessions/${sessionId}`)).body.activity.subagents[0].status, "stopped");
  assert.equal((await app.call("/api/subagent/stop", "POST", { id, subagentId: "helper-1" })).body.code, "run_ended");
});

test("a helper that waits for an approval can be stopped, which denies the request", { timeout: 60_000 }, async (t) => {
  const app = await desktop(t);
  app.script.push({ toolCalls: [["helper-1", "task", { agent: "general", prompt: "Run it" }]] },
    { toolCalls: [["w", "writeFile", { path: "a.txt", content: "x" }]] }, { content: "Moving on." });
  const run = await app.run({ prompt: "Delegate this" });
  const approval = (await run.until(({ type }) => type === "approval")).data;
  assert.deepEqual([approval.requester, approval.subagentId], ["subagent", "helper-1"]);
  const { body: { runs: [summary] } } = await app.call("/api/runs");
  assert.equal(summary.subagents[0].status, "waiting_approval");
  await app.call("/api/subagent/stop", "POST", { id: approval.runId, subagentId: "helper-1" });
  await run.done;
  assert.equal(run.events.find(({ type }) => type === "approval_closed").data.allow, false);
  assert.deepEqual(run.events.filter(({ type, data }) => /^agent_(status|finished)$/.test(type) && data.status).map(({ data }) => data.status),
    ["waiting_approval", "stopping", "stopped"]);
  assert.equal(run.events.at(-1).data.stopped, false);
});

test("read-only helpers work side by side: all are listed, one can be stopped alone, and the run waits for the last", { timeout: 60_000 }, async (t) => {
  const app = await desktop(t, { remote: true });
  const ids = ["helper-1", "helper-2"];
  app.script.push({ toolCalls: ids.map((id) => [id, "task", { agent: "explore", prompt: `Look around for ${id}` }]) }, { hold: true }, { hold: true },
    { content: "Carried on alone." });
  const run = await app.run({ prompt: "Delegate this" });
  for (const id of ids) await run.until(({ type, data }) => type === "agent_status" && data.id === id && data.activity === "waiting for the model");
  const id = (await run.until(({ type }) => type === "started")).data.id;
  const live = async () => {
    const { body: { runs: [summary] } } = await app.call("/api/runs");
    return [summary.phase, summary.subagents.map((agent) => agent.id)];
  };
  assert.deepEqual(await live(), ["delegating", ids]);

  await app.call("/api/subagent/stop", "POST", { id, subagentId: "helper-1" });
  await run.until(({ type, data }) => type === "tool_end" && data.id === "helper-1");
  assert.deepEqual(await live(), ["delegating", ["helper-2"]]);
  assert.equal(app.requests.length, 3, "the lead waits for both results");
  // The first result is safe while the second helper still works.
  await run.until(({ type, data }) => type === "message" && data.toolCallId === "helper-1");
  const sessionId = run.events.find(({ type }) => type === "session").data;
  const { body: early } = await app.call(`/api/sessions/${sessionId}`);
  assert.deepEqual(early.activity.subagents.map((agent) => agent.id), ["helper-1"]);
  await app.call("/api/subagent/stop", "POST", { id, subagentId: "helper-2" });
  await run.done;

  assert.deepEqual(app.requests[3].messages.filter(({ role }) => role === "tool").map((message) => message.tool_call_id), ids);
  const lifecycle = run.events.filter(({ type }) => /^agent_(started|finished)$/.test(type)).map(({ type, data }) => [type, data.id]);
  assert.deepEqual(lifecycle, [["agent_started", "helper-1"], ["agent_started", "helper-2"], ["agent_finished", "helper-1"], ["agent_finished", "helper-2"]]);
  for (const helper of ids) {
    const { body: { subagent } } = await app.call(`/api/sessions/${sessionId}/subagents/${helper}`);
    assert.deepEqual([subagent.status, subagent.task], ["stopped", `Look around for ${helper}`]);
  }
  const { body: session } = await app.call(`/api/sessions/${sessionId}`);
  assert.deepEqual(session.activity.subagents.map((agent) => [agent.id, agent.status]), ids.map((helper) => [helper, "stopped"]));
});

test("with a model on this computer the next read-only helper starts after the one before it", { timeout: 60_000 }, async (t) => {
  const app = await desktop(t);
  app.script.push({ toolCalls: ["helper-1", "helper-2"].map((id) => [id, "task", { agent: "explore", prompt: "Look around" }]) });
  const run = await app.run({ prompt: "Delegate this" });
  await run.done;
  const lifecycle = run.events.filter(({ type }) => /^agent_(started|finished)$/.test(type)).map(({ type, data }) => [type, data.id]);
  assert.deepEqual(lifecycle, [["agent_started", "helper-1"], ["agent_finished", "helper-1"], ["agent_started", "helper-2"], ["agent_finished", "helper-2"]]);
});

test("the second helper's result waits for the first, and keeps the time it ended", { timeout: 60_000 }, async (t) => {
  const app = await desktop(t, { remote: true });
  const ids = ["helper-1", "helper-2"];
  app.script.push({ toolCalls: ids.map((id) => [id, "task", { agent: "explore", prompt: `Look around for ${id}` }]) }, { hold: true }, { hold: true });
  const run = await app.run({ prompt: "Delegate this" });
  for (const id of ids) await run.until(({ type, data }) => type === "agent_status" && data.id === id && data.activity === "waiting for the model");
  const id = (await run.until(({ type }) => type === "started")).data.id;
  await app.call("/api/subagent/stop", "POST", { id, subagentId: "helper-2" });
  const { data: live } = await run.until(({ type, data }) => type === "agent_finished" && data.id === "helper-2");
  await new Promise((resolve) => setTimeout(resolve, 400));
  await app.call("/api/subagent/stop", "POST", { id, subagentId: "helper-1" });
  await run.done;
  const { body: session } = await app.call(`/api/sessions/${run.events.find(({ type }) => type === "session").data}`);
  assert.deepEqual(session.activity.subagents.map((agent) => agent.id), ids);
  const difference = Date.parse(session.activity.subagents[1].finishedAt) - Date.parse(live.finishedAt);
  assert.ok(Math.abs(difference) < 200, `${difference} ms`);
});

test("steering at the question of one helper skips the next one, also with a rule that has no decision", { timeout: 60_000 }, async (t) => {
  const rules = [{ tool: "readFile", action: "allow" }, { tool: "readFile", decision: "ask", pattern: "note" }];
  const app = await desktop(t, { remote: true, permissions: { rules } });
  app.script.push({ toolCalls: ["helper-1", "helper-2"].map((id) => [id, "task", { agent: "explore", prompt: "Look around" }]) },
    { toolCalls: [["inner", "readFile", { path: "note.txt" }]] }, { content: "I may not read it." }, { content: "Finished." });
  const run = await app.run({ prompt: "Delegate this" });
  const { data: approval } = await run.until(({ type }) => type === "approval");
  const { body } = await app.call("/api/approval", "POST", { id: approval.id, allow: false, instruction: "Stop delegating and report." });
  assert.equal(body.instruction.status, "queued");
  await run.done;
  assert.deepEqual(run.events.filter(({ type }) => type === "approval" || type === "agent_started").map(({ type, data }) => [type, data.subagentId ?? data.id]),
    [["agent_started", "helper-1"], ["approval", "helper-1"]]);
  const second = app.requests.at(-1).messages.find((message) => message.tool_call_id === "helper-2");
  assert.equal(JSON.parse(second.content).reason, "steered");
});
