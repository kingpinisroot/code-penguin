import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { RunEventLog, RunRegistry } from "../../src/desktop/run-registry.ts";
import { PAYLOAD_TRUNCATED_MARKER } from "../../src/sessions/index.ts";

const SECRETS = /sk-live-secret-1234|env-secret-value|header-secret-value|pw-secret-value|live-env-value|live-header-value/;

/** Scripted OpenAI-compatible provider; a step may hold its answer until its gate opens. */
async function provider(t) {
  const script = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const step = script.shift() ?? { content: "Done." };
    step.started?.();
    if (step.gate) await step.gate;
    if (response.destroyed) return;
    const toolCalls = (step.toolCalls ?? []).map(([id, name, args]) => ({
      id, type: "function", function: { name, arguments: JSON.stringify(args) },
    }));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: step.content ?? "", tool_calls: toolCalls.length ? toolCalls : undefined },
      finish_reason: toolCalls.length ? "tool_calls" : "stop",
    }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    for (const step of script) step.open?.();
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { script, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

function gated() {
  let open;
  let entered;
  const step = {
    gate: new Promise((resolve) => { open = resolve; }),
    entered: new Promise((resolve) => { entered = resolve; }),
  };
  step.started = entered;
  step.open = open;
  return step;
}

async function waitFor(check, description, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

/** Read an NDJSON response incrementally, keeping parsed lines and allowing cancellation. */
function openNdjson(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  const waiters = new Set();
  let buffer = "";
  let ended = false;
  const done = (async () => {
    try {
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          events.push(JSON.parse(line));
          for (const waiter of [...waiters]) waiter();
        }
      }
    } catch {
      // Cancelled or closed by the test.
    } finally {
      ended = true;
      for (const waiter of [...waiters]) waiter();
    }
    return events;
  })();
  const next = (predicate, timeoutMs = 5000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(check);
      reject(new Error(`Timed out waiting for a stream event; saw: ${events.map((event) => event.type).join(", ") || "none"}`));
    }, timeoutMs);
    function check() {
      const found = events.find(predicate);
      if (found) {
        clearTimeout(timer);
        waiters.delete(check);
        resolve(found);
        return;
      }
      if (ended) {
        clearTimeout(timer);
        waiters.delete(check);
        reject(new Error("Stream ended before the expected event."));
      }
    }
    waiters.add(check);
    check();
  });
  const cancel = async () => {
    try { await reader.cancel(); } catch { /* already closed */ }
    await done;
  };
  return { response, events, next, cancel, done };
}

async function desktop(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-run-recovery-")));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(home);
  await mkdir(project);
  const previous = process.env.PENGUIN_HOME;
  const previousTrust = process.env.PENGUIN_TRUST_PROJECT;
  process.env.PENGUIN_HOME = home;
  delete process.env.PENGUIN_TRUST_PROJECT;
  const fake = await provider(t);
  await writeFile(join(home, "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "fixture", baseUrl: fake.baseUrl },
  }));
  const { url, server } = await startDesktop({ cwd: project, ...options });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    if (previousTrust === undefined) delete process.env.PENGUIN_TRUST_PROJECT;
    else process.env.PENGUIN_TRUST_PROJECT = previousTrust;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = (path, method = "GET", body) => fetch(origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const expect = async (path, method, body, status) => {
    const response = await call(path, method, body);
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return text && /json/.test(response.headers.get("content-type") ?? "") ? JSON.parse(text) : text;
  };
  const startRun = async (body) => {
    const response = await call("/api/run", "POST", body);
    if (response.status !== 200) assert.fail(`POST /api/run: ${response.status} ${await response.text()}`);
    return openNdjson(response);
  };
  const attach = async (runId, after) => {
    const response = await call(`/api/runs/${runId}/events?after=${after}`);
    if (response.status !== 200) assert.fail(`GET /api/runs/${runId}/events?after=${after}: ${response.status} ${await response.text()}`);
    return openNdjson(response);
  };
  return { root, home, project, fake, call, expect, startRun, attach };
}

test("approval streams are redacted in the API and replay, re-delivered after a drop, and decided by ID", { timeout: 30_000 }, async (t) => {
  const { project, fake, expect, startRun, attach } = await desktop(t);
  const boot = await expect("/api/bootstrap", "GET", undefined, 200);
  const created = await expect("/api/sessions", "POST", { title: "Recovery", projectId: boot.projectId }, 201);
  const sessionId = created.id;
  const secretArgs = {
    path: "out.txt", content: "ok",
    apiKey: "sk-live-secret-1234",
    env: { API_TOKEN: "env-secret-value", GREETING: "live-env-value" },
    headers: { Authorization: "Bearer header-secret-value", "X-Note": "live-header-value" },
    nested: { password: "pw-secret-value" },
  };
  // The live event keeps environment/header map values that are not secret-looking.
  // Secret-looking keys and credential-shaped strings are already redacted upstream.
  const liveArgs = {
    path: "out.txt", content: "ok",
    apiKey: "[redacted]",
    env: { API_TOKEN: "[redacted]", GREETING: "live-env-value" },
    headers: { Authorization: "[redacted]", "X-Note": "live-header-value" },
    nested: { password: "[redacted]" },
  };
  const redactedArgs = {
    path: "out.txt", content: "ok",
    apiKey: "[redacted]",
    env: { API_TOKEN: "[redacted]", GREETING: "[redacted]" },
    headers: { Authorization: "[redacted]", "X-Note": "[redacted]" },
    nested: { password: "[redacted]" },
  };
  fake.script.push({ toolCalls: [["w1", "writeFile", secretArgs]] }, { content: "All done." });
  const active = await startRun({ prompt: "write it", session: sessionId, projectId: boot.projectId });
  const started = await active.next((event) => event.type === "started");
  assert.equal(started.data.sessionId, sessionId);
  assert.equal(started.data.projectId, boot.projectId);
  assert.equal(started.data.detachGraceMs, 120000);
  const liveApproval = await active.next((event) => event.type === "approval");
  const id = liveApproval.data.id;
  const runId = started.data.id;
  assert.equal(liveApproval.data.sessionId, sessionId);
  assert.equal(liveApproval.data.projectId, boot.projectId);
  assert.equal(typeof liveApproval.data.createdAt, "number");
  assert.equal(liveApproval.data.expiresAt, liveApproval.data.createdAt + 300_000);
  assert.equal(liveApproval.data.batchIndex, 1);
  assert.equal(liveApproval.data.batchCount, 1);
  assert.equal(liveApproval.data.summary, "writeFile: out.txt");
  // Only the original live event carries the raw environment/header values.
  assert.deepEqual(liveApproval.data.args, liveArgs);
  assert.equal(typeof liveApproval.seq, "number");

  // The pending-approval API returns the redacted copy and supports every filter.
  const list = await expect(`/api/approvals?session=${encodeURIComponent(sessionId)}`, "GET", undefined, 200);
  assert.equal(list.timeoutMs, 300_000);
  assert.equal(typeof list.now, "number");
  assert.equal(list.approvals.length, 1);
  const pending = list.approvals[0];
  assert.equal(pending.id, id);
  assert.equal(pending.runId, runId);
  assert.equal(pending.sessionId, sessionId);
  assert.equal(pending.projectId, boot.projectId);
  assert.equal(pending.kind, "tool");
  assert.equal(pending.tool, "writeFile");
  assert.equal(pending.summary, "writeFile: out.txt");
  assert.equal(pending.redacted, true);
  assert.equal(pending.eventSeq, liveApproval.seq);
  assert.equal(pending.createdAt, liveApproval.data.createdAt);
  assert.equal(pending.expiresAt, liveApproval.data.expiresAt);
  assert.equal(pending.batchIndex, 1);
  assert.equal(pending.batchCount, 1);
  assert.deepEqual(pending.args, redactedArgs);
  assert.doesNotMatch(JSON.stringify(pending), SECRETS);
  assert.equal((await expect(`/api/approvals?sessionId=${sessionId}`, "GET", undefined, 200)).approvals.length, 1);
  assert.equal((await expect("/api/approvals?session=unknown", "GET", undefined, 200)).approvals.length, 0);
  assert.equal((await expect(`/api/approvals?projectId=${encodeURIComponent(boot.projectId)}`, "GET", undefined, 200)).approvals.length, 1);
  assert.equal((await expect("/api/approvals?projectId=other", "GET", undefined, 200)).approvals.length, 0);
  assert.equal((await expect(`/api/approvals?runId=${runId}`, "GET", undefined, 200)).approvals.length, 1);
  assert.equal((await expect("/api/approvals?runId=other", "GET", undefined, 200)).approvals.length, 0);

  const runsBody = await expect("/api/runs", "GET", undefined, 200);
  assert.equal(runsBody.detachGraceMs, 120000);
  assert.equal(runsBody.pendingApprovals, 1);
  const summary = runsBody.runs.find((item) => item.id === runId);
  assert.ok(summary);
  assert.equal(summary.status, "awaiting_approval");
  assert.equal(summary.phase, "approval");
  assert.equal(summary.pendingApprovals, 1);
  assert.deepEqual(summary.approvalIds, [id]);
  assert.equal(summary.nextApprovalExpiresAt, pending.expiresAt);
  assert.equal(summary.sessionId, sessionId);
  assert.equal(summary.projectId, boot.projectId);
  assert.equal(summary.runtime, "penguin");
  assert.equal(summary.attached, 1);
  assert.equal(summary.detachedAt, null);
  assert.equal(summary.abortAt, null);
  assert.equal(summary.stopRequested, false);
  assert.equal(summary.firstSeq, 1);
  assert.ok(summary.lastSeq >= liveApproval.seq);
  assert.equal(typeof summary.lastEventAt, "number");

  const detail = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
  assert.equal(detail.active, true);
  assert.equal(detail.run.id, runId);
  assert.equal(detail.run.status, "awaiting_approval");
  assert.equal(detail.run.started.id, runId);
  assert.equal(detail.run.started.detachGraceMs, 120000);
  assert.deepEqual(detail.run.approvals, [pending]);

  assert.equal((await expect("/api/runs/unknown-run", "GET", undefined, 404)).code, "run_not_found");
  assert.equal((await expect("/api/runs/unknown-run/events?after=0", "GET", undefined, 404)).code, "run_not_found");
  for (const bad of ["abc", "-1", "1.5", ""]) {
    const invalid = await expect(`/api/runs/${runId}/events?after=${encodeURIComponent(bad)}`, "GET", undefined, 400);
    assert.equal(invalid.code, "invalid_parameter");
    assert.deepEqual(invalid.details, { parameter: "after" });
  }

  // Reattach from the start replays every numbered event with the stored redacted approval.
  const current = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
  const lastSeq = current.run.lastSeq;
  const replay = await attach(runId, 0);
  const replayAttached = await replay.next((event) => event.type === "attached");
  assert.equal(replayAttached.data.detachGraceMs, 120000);
  assert.equal(replayAttached.data.run.id, runId);
  assert.equal(replayAttached.data.started.id, runId);
  assert.deepEqual(replayAttached.data.replay, { from: 1, to: lastSeq, gap: false });
  const replayedApproval = await replay.next((event) => event.type === "approval");
  assert.equal(replayedApproval.data.id, id);
  assert.equal(replayedApproval.data.redacted, true);
  assert.deepEqual(replayedApproval.data.args, redactedArgs);
  assert.doesNotMatch(JSON.stringify(replayedApproval), SECRETS);
  assert.equal(replayedApproval.seq, liveApproval.seq);
  await waitFor(() => replay.events.some((event) => event.seq === lastSeq), "replay end");
  const replayedSeqs = replay.events.filter((event) => typeof event.seq === "number").map((event) => event.seq);
  assert.deepEqual(replayedSeqs, Array.from({ length: lastSeq }, (_, index) => index + 1));
  await replay.cancel();

  // Reattaching after the approval event re-delivers the open approval, redacted.
  const redeliver = await attach(runId, lastSeq);
  const redeliverAttached = await redeliver.next((event) => event.type === "attached");
  assert.deepEqual(redeliverAttached.data.replay, { from: lastSeq + 1, to: lastSeq, gap: false });
  const redelivered = await redeliver.next((event) => event.type === "approval");
  assert.equal(redelivered.data.id, id);
  assert.equal(redelivered.data.redelivered, true);
  assert.equal(redelivered.data.redacted, true);
  assert.deepEqual(redelivered.data.args, redactedArgs);
  assert.doesNotMatch(JSON.stringify(redelivered), SECRETS);
  await redeliver.cancel();

  // The origin stream plus four reattached streams are allowed; the next is refused.
  const extras = [];
  for (let index = 0; index < 4; index++) extras.push(await attach(runId, lastSeq));
  for (const stream of extras) await stream.next((event) => event.type === "attached");
  const tooMany = await expect(`/api/runs/${runId}/events?after=${lastSeq}`, "GET", undefined, 429);
  assert.equal(tooMany.code, "too_many_streams");
  assert.deepEqual(tooMany.details, { limit: 4 });
  for (const stream of extras) await stream.cancel();
  const settled = await waitFor(async () => {
    const state = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
    return state.run.attached === 1 ? state : undefined;
  }, "subscribers to drop back to the origin");
  assert.equal(settled.run.attached, 1);

  // Drop the origin stream. With the default grace the run stays detached and keeps the approval.
  await active.cancel();
  const detached = await waitFor(async () => {
    const state = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
    return state.active && state.run.attached === 0 ? state : undefined;
  }, "the run to detach");
  assert.equal(detached.run.status, "awaiting_approval");
  assert.equal(typeof detached.run.detachedAt, "number");
  assert.equal(detached.run.abortAt, detached.run.detachedAt + 120000);
  assert.equal((await expect("/api/approvals", "GET", undefined, 200)).approvals.length, 1);

  // A reattached client gets the open approval again (redacted) and receives the live continuation.
  const resumed = await attach(runId, lastSeq);
  const resumedAttached = await resumed.next((event) => event.type === "attached");
  assert.equal(resumedAttached.data.detachGraceMs, 120000);
  const redeliveredAgain = await resumed.next((event) => event.type === "approval");
  assert.equal(redeliveredAgain.data.id, id);
  assert.equal(redeliveredAgain.data.redelivered, true);
  assert.deepEqual(redeliveredAgain.data.args, redactedArgs);
  assert.doesNotMatch(JSON.stringify(redeliveredAgain), SECRETS);
  const resumedState = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
  assert.equal(resumedState.run.attached, 1);
  assert.equal(resumedState.run.detachedAt, null);
  assert.equal(resumedState.run.abortAt, null);

  // Approvals are decided by global ID; a wrong run ID is refused and a second decision expires.
  assert.equal((await expect("/api/approval", "POST", { id, allow: true, runId: "wrong" }, 409)).code, "approval_expired");
  await expect("/api/approval", "POST", { id, allow: true, runId }, 200);
  assert.equal((await expect("/api/approval", "POST", { id, allow: true }, 409)).code, "approval_expired");
  const finishedEvents = await resumed.done;
  const finished = finishedEvents.find((event) => event.type === "finished");
  assert.deepEqual(finished.data, { code: 0, stopped: false });
  assert.ok(finishedEvents.some((event) => event.type === "approval_closed" && event.data.id === id && event.data.allow === true));
  assert.equal(await readFile(join(project, "out.txt"), "utf8"), "ok");

  // Recently ended runs stay queryable; their replay stream is gone.
  const ended = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
  assert.equal(ended.active, false);
  assert.equal(ended.run.status, "ended");
  assert.deepEqual(ended.run.outcome, { code: 0, stopped: false });
  assert.equal(ended.run.sessionId, sessionId);
  assert.equal(ended.run.lastSeq, finished.seq);
  assert.equal(ended.run.reattachable, false);
  const endedEvents = await expect(`/api/runs/${runId}/events?after=0`, "GET", undefined, 409);
  assert.equal(endedEvents.code, "run_ended");
  assert.equal(endedEvents.details.run.id, runId);
  const after = await expect("/api/runs", "GET", undefined, 200);
  assert.deepEqual(after.runs, []);
  assert.equal(after.pendingApprovals, 0);
  assert.deepEqual((await expect("/api/approvals", "GET", undefined, 200)).approvals, []);
});

test("the default detach grace keeps a run alive until a client reattaches and receives live events", { timeout: 30_000 }, async (t) => {
  const { fake, expect, startRun, attach } = await desktop(t);
  const step = gated();
  fake.script.push({ ...step, content: "After reattach." });
  const active = await startRun({ prompt: "hold open" });
  const started = await active.next((event) => event.type === "started");
  assert.equal(started.data.detachGraceMs, 120000);
  const runId = started.data.id;
  await step.entered;
  const listed = await expect("/api/runs", "GET", undefined, 200);
  assert.equal(listed.detachGraceMs, 120000);
  assert.equal(listed.runs.find((run) => run.id === runId).attached, 1);

  await active.cancel();
  const detached = await waitFor(async () => {
    const state = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
    return state.active && state.run.attached === 0 ? state : undefined;
  }, "the run to detach");
  assert.equal(detached.run.status, "detached");
  assert.equal(typeof detached.run.detachedAt, "number");
  assert.equal(detached.run.abortAt, detached.run.detachedAt + 120000);
  await delay(80);
  const stillActive = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
  assert.equal(stillActive.active, true);
  assert.equal(stillActive.run.status, "detached");

  const lastSeq = stillActive.run.lastSeq;
  const resumed = await attach(runId, lastSeq);
  const attachedLine = await resumed.next((event) => event.type === "attached");
  assert.deepEqual(attachedLine.data.replay, { from: lastSeq + 1, to: lastSeq, gap: false });
  const live = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
  assert.equal(live.run.attached, 1);
  assert.equal(live.run.detachedAt, null);
  assert.equal(live.run.abortAt, null);

  step.open();
  const events = await resumed.done;
  assert.ok(JSON.stringify(events).includes("After reattach."));
  assert.deepEqual(events.find((event) => event.type === "finished").data, { code: 0, stopped: false });
  const ended = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
  assert.equal(ended.active, false);
  assert.deepEqual(ended.run.outcome, { code: 0, stopped: false });
});

test("detachGraceMs: 0 restores stop-on-close for a detached run", { timeout: 30_000 }, async (t) => {
  const { project, fake, expect, startRun } = await desktop(t, { detachGraceMs: 0 });
  fake.script.push({ toolCalls: [["w", "writeFile", { path: "never.txt", content: "x" }]] }, { content: "Unreached." });
  const active = await startRun({ prompt: "stop on drop" });
  const started = await active.next((event) => event.type === "started");
  assert.equal(started.data.detachGraceMs, 0);
  const listed = await expect("/api/runs", "GET", undefined, 200);
  assert.equal(listed.detachGraceMs, 0);
  const runId = started.data.id;
  const approval = await active.next((event) => event.type === "approval");
  assert.equal(approval.data.tool, "writeFile");

  await active.cancel();
  const ended = await waitFor(async () => {
    const state = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
    return !state.active && state.run.outcome ? state : undefined;
  }, "the run to stop after its stream closed");
  assert.equal(ended.run.status, "ended");
  assert.deepEqual(ended.run.outcome, { code: 0, stopped: true });
  assert.deepEqual((await expect("/api/runs", "GET", undefined, 200)).runs, []);
  await assert.rejects(readFile(join(project, "never.txt")), { code: "ENOENT" });
});

test("pending approvals carry truncation markers and truncated: true when redaction cuts content", { timeout: 30_000 }, async (t) => {
  const { fake, expect, startRun, attach } = await desktop(t);
  const boot = await expect("/api/bootstrap", "GET", undefined, 200);
  const created = await expect("/api/sessions", "POST", { title: "Big write", projectId: boot.projectId }, 201);
  const content = "x".repeat(5000);
  fake.script.push({ toolCalls: [["big", "writeFile", { path: "big.txt", content }]] }, { content: "Done." });
  const active = await startRun({ prompt: "write big", session: created.id, projectId: boot.projectId });
  const started = await active.next((event) => event.type === "started");
  const runId = started.data.id;
  const liveApproval = await active.next((event) => event.type === "approval");
  assert.equal(liveApproval.data.tool, "writeFile");

  const list = await expect("/api/approvals", "GET", undefined, 200);
  assert.equal(list.approvals.length, 1);
  const pending = list.approvals[0];
  assert.equal(pending.redacted, true);
  assert.equal(pending.truncated, true);
  assert.equal(pending.args.path, "big.txt");
  assert.equal(pending.args.content.length, 4096 + PAYLOAD_TRUNCATED_MARKER.length);
  assert.ok(pending.args.content.endsWith(PAYLOAD_TRUNCATED_MARKER));
  assert.ok(pending.args.content.startsWith("x".repeat(4096)));

  // Reattaching after the approval event re-delivers the stored, truncated copy.
  const current = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
  const replay = await attach(runId, current.run.lastSeq);
  const attached = await replay.next((event) => event.type === "attached");
  assert.ok(attached);
  const redelivered = await replay.next((event) => event.type === "approval");
  assert.equal(redelivered.data.id, pending.id);
  assert.equal(redelivered.data.redelivered, true);
  assert.equal(redelivered.data.truncated, true);
  assert.equal(redelivered.data.args.content, pending.args.content);
  await replay.cancel();

  await expect("/api/approval", "POST", { id: pending.id, allow: false }, 200);
  const events = await active.done;
  assert.deepEqual(events.find((event) => event.type === "finished").data, { code: 0, stopped: false });
});

test("run labels are redacted and bounded in the run API", { timeout: 30_000 }, async (t) => {
  const { fake, expect, startRun } = await desktop(t);
  const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
  const step = gated();
  fake.script.push({ ...step, content: "Done." });
  const active = await startRun({ prompt: `Fix ${secret} now` });
  const started = await active.next((event) => event.type === "started");
  const runId = started.data.id;

  const listed = await expect("/api/runs", "GET", undefined, 200);
  const summary = listed.runs.find((run) => run.id === runId);
  assert.ok(summary);
  assert.equal(summary.label, "Fix [redacted] now");
  assert.doesNotMatch(JSON.stringify(summary), new RegExp(secret));
  const detail = await expect(`/api/runs/${runId}`, "GET", undefined, 200);
  assert.equal(detail.run.label, "Fix [redacted] now");
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(secret));

  step.open();
  await active.done;

  // Long labels are cut with a marker after redaction, so a credential at the head never leaks.
  const longStep = gated();
  fake.script.push({ ...longStep, content: "Done." });
  const longActive = await startRun({ prompt: `${secret} ${"a".repeat(200)}` });
  const longStarted = await longActive.next((event) => event.type === "started");
  const longDetail = await expect(`/api/runs/${longStarted.data.id}`, "GET", undefined, 200);
  assert.equal(longDetail.run.label.length, 120);
  assert.ok(longDetail.run.label.endsWith("…"));
  assert.ok(longDetail.run.label.startsWith("[redacted] "));
  assert.doesNotMatch(longDetail.run.label, new RegExp(secret));
  longStep.open();
  await longActive.done;
});

test("stopAll aborts every run and resolves within its bound", async () => {
  const runs = new RunRegistry();
  assert.equal(await runs.stopAll(50), true, "an empty registry resolves immediately");

  const first = runs.begin({ id: "r1", kind: "chat", sessionId: "s1" });
  const second = runs.begin({ id: "r2", kind: "tool" });
  const stopping = runs.stopAll(1_000);
  assert.equal(first.abort.signal.aborted, true);
  assert.equal(second.abort.signal.aborted, true);
  runs.end("r1");
  runs.end("r2");
  assert.equal(await stopping, true);

  // A run that does not finish is bounded by the timeout and resolves false.
  const stuck = runs.begin({ id: "r3", kind: "chat" });
  const startedAt = Date.now();
  assert.equal(await runs.stopAll(30), false);
  assert.equal(stuck.abort.signal.aborted, true);
  assert.ok(Date.now() - startedAt < 1_000, "stopAll resolves when its timeout expires");
  runs.end("r3");
});

test("a run event sink that fails to write is dropped and a later stream can reattach and replay", () => {
  // The HTTP response sink cuts a client whose socket stops draining once 16 MB is buffered
  // (STREAM_BUFFER_LIMIT in src/desktop/server.ts) and throws when the log writes to it. Driving a
  // real socket to that threshold needs a 16 MB payload, so this test covers the drop-and-reattach
  // contract of RunEventLog that the HTTP sink relies on.
  const log = new RunEventLog();
  let stalled = false;
  const first = {
    write(line) {
      if (stalled) throw new Error("The client is not reading its run stream.");
    },
    end() {},
  };
  assert.equal(log.attach(first, 0, () => [`${JSON.stringify({ type: "attached" })}\n`]), true);
  assert.equal(log.subscribers, 1);
  log.push("message", { text: "first" });
  assert.equal(log.subscribers, 1);
  stalled = true;
  log.push("message", { text: "while stalled" });
  assert.equal(log.subscribers, 0, "a sink that throws is detached");

  // The run keeps its events; a new stream attaches, replays and receives live events.
  const replayed = [];
  const second = { write(line) { replayed.push(JSON.parse(line)); }, end() {} };
  assert.equal(log.attach(second, 0, () => [`${JSON.stringify({ type: "attached" })}\n`]), true);
  assert.equal(log.subscribers, 1);
  log.push("message", { text: "after reattach" });
  assert.deepEqual(replayed.map((event) => event.type), ["attached", "message", "message", "message"]);
  assert.deepEqual(replayed.slice(1).map((event) => event.data.text), ["first", "while stalled", "after reattach"]);

  // A sink that fails during replay is not attached and does not count as a subscriber.
  const failing = { write() { throw new Error("stalled"); }, end() {} };
  assert.equal(log.attach(failing, 0, () => ["{}\n"]), false);
  assert.equal(log.subscribers, 1);
});
