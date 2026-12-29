import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";

import { handleApprovalCacheRoute } from "../../src/desktop/approval-cache-api.ts";
import { createRunApprovalCache } from "../../src/desktop/approval-cache.ts";
import { RequestError } from "../../src/desktop/request.ts";
import { handleRunControlRoute, RUN_CONTROL_ROUTES } from "../../src/desktop/runs-api-control.ts";
import { createRunApprovals } from "../../src/desktop/runs-api-interaction.ts";
import { RunRegistry } from "../../src/desktop/run-registry.ts";

function responseRecorder() {
  const state = { status: null, headers: null, body: "" };
  const response = {
    writeHead(status, headers) { state.status = status; state.headers = headers; return response; },
    end(chunk) { state.body += chunk ?? ""; return response; },
  };
  return { response, state };
}

function routeRequest(method, path, { body, contentType } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))];
  const request = Readable.from(chunks);
  request.method = method;
  request.headers = contentType === null ? {} : { "content-type": contentType ?? "application/json" };
  const { response, state } = responseRecorder();
  const url = new URL(path, "http://localhost");
  return { request, response, state, url };
}

async function callCacheRoute(runs, method, path, options) {
  const { request, response, state, url } = routeRequest(method, path, options);
  const handled = await handleApprovalCacheRoute(request, response, url, { runs });
  const parsed = state.body ? JSON.parse(state.body) : undefined;
  return { handled, status: state.status, headers: state.headers, body: parsed, raw: state.body };
}

const clear = (runs, body, options = {}) => callCacheRoute(runs, "POST", "/api/approvals/cache/clear", { body, ...options });

const scrub = (text) => text.replace(/sk-[A-Za-z0-9-]+/g, "[redacted]");
const hex = (char) => char.repeat(64);

function attachCache(slot, clock) {
  const cache = createRunApprovalCache(undefined, { scrub, now: () => clock.now });
  slot.approvalCache = cache;
  return cache;
}

test("GET /api/approvals/cache lists active runs oldest first with metadata, uses, caller/match and redacted labels", async () => {
  const runs = new RunRegistry();
  const clock = { now: 1000 };
  const first = runs.begin({ id: "run-1", kind: "chat", projectId: "proj-a", sessionId: "sess-1" });
  const second = runs.begin({ id: "run-2", kind: "tool", projectId: "proj-b", sessionId: "sess-2" });
  const third = runs.begin({ id: "run-3", kind: "chat" });
  first.info.label = "Fix login";
  second.info.label = "Check token";
  const cache1 = attachCache(first, clock);
  const cache2 = attachCache(second, clock);
  const cache3 = attachCache(third, clock);

  const commandKey = "caller:lead\0execute-exact:bash\0cwd:\0net:\0cmd:ls -la";
  const filesKey = "caller:delegate:d-1\0tool:writeFile\0kind:edit\0paths:src/a.ts\0op:deadbeef";
  const originKey = "caller:subagent:s-1\0fetch:WebFetch\0origin:https://docs.example.test";
  const argsKey = "caller:lead\0tool:mcp__github__create_issue\0kind:\0args:" + hex("a");
  const lazyKey = "caller:lead\0mcp-lazy:github\0create_issue\0args:" + hex("b");

  clock.now = 800;
  cache2.remember(originKey, { tool: "WebFetch", label: "WebFetch: https://docs.example.test" });
  clock.now = 900;
  const longLabel = `writeFile: sk-secret-abc   ${"x".repeat(300)}`;
  cache1.remember(filesKey, { tool: "writeFile", label: longLabel });
  clock.now = 1000;
  cache1.remember(commandKey, { tool: "bash", label: "bash: ls -la" });
  clock.now = 1050;
  cache3.remember(lazyKey, { tool: "call_mcp_tool", label: "Create issue" });
  clock.now = 1100;
  cache2.remember(argsKey, { tool: "mcp__github__create_issue", label: "" });
  clock.now = 1500;
  assert.equal(cache1.use(commandKey), true);

  const before = Date.now();
  const listed = await callCacheRoute(runs, "GET", "/api/approvals/cache");
  const after = Date.now();
  assert.equal(listed.handled, true);
  assert.equal(listed.status, 200);
  assert.match(listed.headers["Content-Type"], /^application\/json/);
  assert.deepEqual(Object.keys(listed.body).sort(), ["entries", "now"]);
  assert.equal(typeof listed.body.now, "number");
  assert.ok(listed.body.now >= before && listed.body.now <= after);

  const entries = listed.body.entries;
  assert.deepEqual(entries.map((entry) => entry.createdAt), [800, 900, 1000, 1050, 1100]);
  assert.deepEqual(entries.map((entry) => entry.runId), ["run-2", "run-1", "run-1", "run-3", "run-2"]);
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), [
      "caller", "createdAt", "id", "label", "lastUsedAt", "match", "projectId", "runId", "sessionId", "title", "tool", "uses",
    ]);
    assert.equal(Object.hasOwn(entry, "key"), false);
    assert.equal(typeof entry.id, "string");
    assert.ok(entry.id.length > 0);
    assert.ok(entry.label.length <= 200);
    assert.ok(entry.tool.length <= 200);
  }

  const [origin, file, command, lazy, args] = entries;
  assert.deepEqual({
    runId: origin.runId, sessionId: origin.sessionId, projectId: origin.projectId, title: origin.title,
    caller: origin.caller, match: origin.match, tool: origin.tool, label: origin.label,
    uses: origin.uses, createdAt: origin.createdAt, lastUsedAt: origin.lastUsedAt,
  }, {
    runId: "run-2", sessionId: "sess-2", projectId: "proj-b", title: "Check token",
    caller: "subagent", match: "origin", tool: "WebFetch", label: "WebFetch: https://docs.example.test",
    uses: 0, createdAt: 800, lastUsedAt: null,
  });
  assert.equal(file.caller, "delegate");
  assert.equal(file.match, "files");
  assert.equal(file.tool, "writeFile");
  assert.equal(file.label.length, 200);
  assert.equal(file.label.endsWith("…"), true);
  assert.equal(file.label.includes("sk-secret"), false);
  assert.match(file.label, /\[redacted\]/);
  assert.equal(/[\r\n]/.test(file.label), false);
  assert.equal(command.caller, "lead");
  assert.equal(command.match, "command");
  assert.equal(command.tool, "bash");
  assert.equal(command.uses, 1);
  assert.equal(command.lastUsedAt, 1500);
  assert.equal(lazy.caller, "lead");
  assert.equal(lazy.match, "arguments");
  assert.equal(lazy.runId, "run-3");
  assert.equal(lazy.sessionId, null);
  assert.equal(lazy.projectId, null);
  assert.equal(lazy.title, null);
  assert.equal(lazy.label, "Create issue");
  assert.equal(args.caller, "lead");
  assert.equal(args.match, "arguments");
  assert.equal(args.label, "mcp__github__create_issue", "an empty label falls back to the tool name");
  assert.equal(args.uses, 0);

  // Raw cache keys never leave the server: no key field, caller prefix, NUL or digest.
  const raw = JSON.stringify(listed.body);
  for (const key of [commandKey, filesKey, originKey, argsKey, lazyKey]) assert.equal(raw.includes(key), false);
  for (const part of ["caller:", "execute-exact:", "mcp-lazy:", "fetch:", "paths:", "op:", "args:" + hex("a")]) {
    assert.equal(raw.includes(part), false, part);
  }
  assert.equal(raw.includes("\u0000"), false);

  async function filtered(query, expectedCreatedAt) {
    const result = await callCacheRoute(runs, "GET", `/api/approvals/cache${query}`);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.entries.map((entry) => entry.createdAt), expectedCreatedAt, query);
    return result.body.entries;
  }
  assert.deepEqual((await filtered("?runId=run-1", [900, 1000])).map((entry) => entry.runId), ["run-1", "run-1"]);
  assert.deepEqual((await filtered("?sessionId=sess-2", [800, 1100])).map((entry) => entry.sessionId), ["sess-2", "sess-2"]);
  await filtered("?projectId=proj-a", [900, 1000]);
  await filtered("?projectId=proj-b&sessionId=sess-2", [800, 1100]);
  await filtered("?runId=run-1&sessionId=sess-1&projectId=proj-a", [900, 1000]);
  await filtered("?runId=run-1&projectId=proj-b", []);
  await filtered("?runId=unknown", []);
  await filtered("?sessionId=unknown&projectId=unknown", []);

  clock.now = 1600;
  assert.equal(cache1.use(commandKey), true);
  const updated = await callCacheRoute(runs, "GET", "/api/approvals/cache?runId=run-1");
  assert.deepEqual(updated.body.entries.map((entry) => [entry.uses, entry.lastUsedAt]), [[0, null], [2, 1600]]);

  // Ended runs forget everything and disappear from the list.
  runs.end("run-2");
  const remaining = await callCacheRoute(runs, "GET", "/api/approvals/cache");
  assert.deepEqual(remaining.body.entries.map((entry) => entry.runId), ["run-1", "run-1", "run-3"]);
  await filtered("?sessionId=sess-2", []);
});

test("POST /api/approvals/cache/clear forgets one entry, run, session, project or all runs", async () => {
  const runs = new RunRegistry();
  const clock = { now: 1 };
  const populate = (id, projectId, sessionId, labels) => {
    const slot = runs.begin({ id, kind: "chat", ...(projectId ? { projectId } : {}), ...(sessionId ? { sessionId } : {}) });
    const cache = attachCache(slot, clock);
    for (const label of labels) cache.remember(`caller:lead\0tool:${label}\0kind:\0args:${label}`, { tool: label, label });
    return slot;
  };
  populate("run-1", "proj-a", "sess-1", ["entry-a1", "entry-a2"]);
  populate("run-2", "proj-a", "sess-2", ["entry-b1"]);
  populate("run-3", "proj-b", "sess-3", ["entry-c1"]);

  const listed = await callCacheRoute(runs, "GET", "/api/approvals/cache");
  const labels = (body) => body.entries.map((entry) => entry.label).sort();
  assert.deepEqual(labels(listed.body), ["entry-a1", "entry-a2", "entry-b1", "entry-c1"]);
  const idA1 = listed.body.entries.find((entry) => entry.label === "entry-a1").id;

  const clearedEntry = await clear(runs, { scope: "entry", id: idA1 });
  assert.equal(clearedEntry.handled, true);
  assert.equal(clearedEntry.status, 200);
  assert.deepEqual(Object.keys(clearedEntry.body).sort(), ["cleared", "entries"]);
  assert.equal(clearedEntry.body.cleared, 1);
  assert.deepEqual(labels(clearedEntry.body), ["entry-a2", "entry-b1", "entry-c1"]);
  const repeatedEntry = await clear(runs, { scope: "entry", id: idA1 });
  assert.equal(repeatedEntry.body.cleared, 0);
  assert.deepEqual(labels(repeatedEntry.body), ["entry-a2", "entry-b1", "entry-c1"]);
  assert.equal((await clear(runs, { scope: "entry", id: "missing-id" })).body.cleared, 0);

  const clearedRun = await clear(runs, { scope: "run", id: "run-2" });
  assert.equal(clearedRun.status, 200);
  assert.equal(clearedRun.body.cleared, 1);
  assert.deepEqual(labels(clearedRun.body), ["entry-a2", "entry-c1"]);
  assert.equal((await clear(runs, { scope: "run", id: "run-2" })).body.cleared, 0);

  const clearedSession = await clear(runs, { scope: "session", id: "sess-1" });
  assert.equal(clearedSession.body.cleared, 1);
  assert.deepEqual(labels(clearedSession.body), ["entry-c1"]);
  assert.equal((await callCacheRoute(runs, "GET", "/api/approvals/cache")).body.entries.length, 1);

  // Project and all scopes on another registry.
  const other = new RunRegistry();
  const addRun = (id, projectId, label) => {
    const slot = other.begin({ id, kind: "chat", projectId, sessionId: `sess-${id}` });
    const cache = attachCache(slot, clock);
    cache.remember(`caller:lead\0tool:${label}\0kind:\0args:${label}`, { tool: label, label });
  };
  addRun("p1", "proj-x", "p-one");
  addRun("p2", "proj-x", "p-two");
  addRun("p3", "proj-y", "p-three");
  const clearedProject = await clear(other, { scope: "project", id: "proj-x" });
  assert.equal(clearedProject.body.cleared, 2);
  assert.deepEqual(labels(clearedProject.body), ["p-three"]);
  assert.equal((await clear(other, { scope: "project", id: "proj-missing" })).body.cleared, 0);
  const clearedAll = await clear(other, { scope: "all" });
  assert.equal(clearedAll.body.cleared, 1);
  assert.deepEqual(clearedAll.body.entries, []);
  const clearedAgain = await clear(other, { scope: "all", id: "ignored" });
  assert.equal(clearedAgain.body.cleared, 0);

  // Ended runs already forgot their entries; naming them clears nothing and is not an error.
  const ended = new RunRegistry();
  const slot = ended.begin({ id: "ended-run", kind: "chat", projectId: "proj-z", sessionId: "sess-e" });
  const cache = attachCache(slot, clock);
  cache.remember("caller:lead\0tool:tool-x\0kind:\0args:x", { tool: "tool-x", label: "gone" });
  const goneId = (await callCacheRoute(ended, "GET", "/api/approvals/cache")).body.entries[0].id;
  ended.end("ended-run");
  for (const body of [
    { scope: "entry", id: goneId },
    { scope: "run", id: "ended-run" },
    { scope: "session", id: "sess-e" },
    { scope: "project", id: "proj-z" },
    { scope: "all" },
  ]) {
    const response = await clear(ended, body);
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(response.body.cleared, 0, JSON.stringify(body));
    assert.deepEqual(response.body.entries, []);
  }
});

test("cache clear validates JSON, content type, scope and the id each scope needs", async () => {
  const runs = new RunRegistry();
  const invalidScope = "Choose what to clear: entry, run, session, project or all.";
  async function rejects(body, expected, options) {
    const { request, response, state, url } = routeRequest("POST", "/api/approvals/cache/clear", { body, ...options });
    await assert.rejects(
      handleApprovalCacheRoute(request, response, url, { runs }),
      (error) => {
        assert.ok(error instanceof RequestError, "expected a RequestError");
        assert.equal(error.status, expected.status);
        assert.equal(error.code, expected.code);
        assert.equal(error.message, expected.message);
        assert.deepEqual(error.details, expected.details);
        return true;
      },
    );
    assert.deepEqual(state, { status: null, headers: null, body: "" });
  }

  for (const body of [
    {}, { scope: null }, { scope: "bogus" }, { scope: "entryy" }, { scope: "entries" }, { scope: "project " },
    { scope: 1 }, { scope: true }, { scope: ["all"] }, { scope: { name: "all" } }, { id: "run-1" },
    { scope: "bogus", id: "run-1" },
  ]) {
    await rejects(body, { status: 400, code: "invalid_scope", message: invalidScope, details: undefined });
  }

  for (const scope of ["entry", "run", "session", "project"]) {
    const message = `Name the ${scope} to clear.`;
    for (const body of [
      { scope }, { scope, id: "" }, { scope, id: null }, { scope, id: 0 }, { scope, id: false },
      { scope, id: ["id"] }, { scope, id: {} },
    ]) {
      await rejects(body, { status: 400, code: "invalid_scope_id", message, details: { scope } });
    }
  }
  // A whitespace-only id is a string the registry simply will not find.
  assert.equal((await clear(runs, { scope: "entry", id: "   " })).body.cleared, 0);

  for (const contentType of [null, "text/plain", "application/x-www-form-urlencoded"]) {
    await rejects({ scope: "all" }, { status: 415, code: undefined, message: "Use application/json.", details: undefined }, { contentType });
    await rejects({ scope: "all" }, { status: 415, code: undefined, message: "Use application/json.", details: undefined }, {
      body: JSON.stringify({ scope: "all" }), contentType,
    });
  }
  for (const body of ["{not json", "", "[]", "\"all\"", "1", "null", "true"]) {
    await rejects(body, { status: 400, code: undefined, message: "Expected a valid JSON object.", details: undefined });
  }
  // A JSON content type with parameters is accepted.
  const accepted = await clear(runs, { scope: "all" }, { contentType: "application/json; charset=utf-8" });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.cleared, 0);
});

test("only GET cache and POST cache/clear are handled; there is no route that adds a remembered approval", async () => {
  const runs = new RunRegistry();
  const unhandled = [
    ["POST", "/api/approvals/cache"],
    ["PUT", "/api/approvals/cache"],
    ["DELETE", "/api/approvals/cache"],
    ["PATCH", "/api/approvals/cache"],
    ["GET", "/api/approvals/cache/clear"],
    ["PUT", "/api/approvals/cache/clear"],
    ["DELETE", "/api/approvals/cache/clear"],
    ["POST", "/api/approvals/cache/add"],
    ["GET", "/api/approvals/cache/add"],
    ["PUT", "/api/approvals/cache/add"],
    ["GET", "/api/approvals/cache/entry"],
    ["GET", "/api/approvals/cache/"],
    ["GET", "/api/approvals"],
    ["POST", "/api/approval"],
  ];
  for (const [method, path] of unhandled) {
    const { request, response, state, url } = routeRequest(method, path);
    assert.equal(await handleApprovalCacheRoute(request, response, url, { runs }), false, `${method} ${path}`);
    assert.deepEqual(state, { status: null, headers: null, body: "" }, `${method} ${path}`);
  }

  assert.equal(RUN_CONTROL_ROUTES.test("/api/approvals/cache"), true);
  assert.equal(RUN_CONTROL_ROUTES.test("/api/approvals/cache/clear"), true);
  for (const path of ["/api/approvals/cache/add", "/api/approvals/cache/extra", "/api/approvals/cacheclear", "/api/approvals/cache/clear/all"]) {
    assert.equal(RUN_CONTROL_ROUTES.test(path), false, path);
  }

  for (const [method, path] of [["POST", "/api/approvals/cache"], ["GET", "/api/approvals/cache/clear"], ["POST", "/api/approvals/cache/add"]]) {
    const { request, response, state, url } = routeRequest(method, path);
    assert.equal(await handleRunControlRoute(request, response, url, { runs }), false, `${method} ${path}`);
    assert.deepEqual(state, { status: null, headers: null, body: "" }, `${method} ${path}`);
  }
  assert.equal(runs.list().length, 0);
});

test("a remembered approval never answers for a stopped, closed or stopping-helper request", async () => {
  const makeRequest = (scope = "lead") => ({ tool: "bash", args: { command: "ls -la" }, reason: "", turn: 1, scope });
  const approvalsFor = (slot) => createRunApprovals({
    id: slot.id, ctx: { notify() {} }, plan: { requestedSession: null, projectId: null, runWorkspace: "/workspace" },
    slot, signal: slot.abort.signal, knownSecrets: [], send: () => 1, scrub: (text) => String(text),
  });
  const remember = (slot, request) => {
    const key = slot.approvalCache.key(request);
    assert.equal(typeof key, "string");
    slot.approvalCache.remember(key, { tool: request.tool, label: `${request.tool}: ls -la` });
    return key;
  };

  // Control: an active run answers from the remembered entry and counts the use without opening a card.
  const activeRuns = new RunRegistry();
  const activeSlot = activeRuns.begin({ id: "active-run", kind: "chat" });
  const activeApprovals = approvalsFor(activeSlot);
  const activeRequest = makeRequest();
  remember(activeSlot, activeRequest);
  assert.equal(await activeApprovals.approve(activeRequest), true);
  assert.equal(activeSlot.pending.size, 0);
  assert.equal(activeSlot.approvals.size, 0);
  assert.deepEqual(activeSlot.approvalCache.list().map(({ uses }) => uses), [1]);

  // A stopped run refuses before reading the cache.
  const stoppedSlot = new RunRegistry().begin({ id: "stopped-run", kind: "chat" });
  const stoppedApprovals = approvalsFor(stoppedSlot);
  const stoppedRequest = makeRequest();
  remember(stoppedSlot, stoppedRequest);
  stoppedSlot.abort.abort();
  assert.equal(await stoppedApprovals.approve(stoppedRequest), false);
  assert.deepEqual(stoppedSlot.approvalCache.list().map(({ uses, lastUsedAt }) => [uses, lastUsedAt]), [[0, null]]);
  assert.equal(stoppedSlot.pending.size, 0);
  assert.deepEqual(await stoppedApprovals.interact({ ...stoppedRequest, tool: "writeFile", args: { path: "x" } }), { allow: false });
  assert.equal(stoppedSlot.pending.size, 0);

  // A closed approvals endpoint (the runtime returned) refuses before reading the cache.
  const closedSlot = new RunRegistry().begin({ id: "closed-run", kind: "chat" });
  const closedApprovals = approvalsFor(closedSlot);
  const closedRequest = makeRequest();
  remember(closedSlot, closedRequest);
  closedApprovals.close();
  assert.equal(await closedApprovals.approve(closedRequest), false);
  assert.deepEqual(closedSlot.approvalCache.list().map(({ uses, lastUsedAt }) => [uses, lastUsedAt]), [[0, null]]);
  assert.equal(closedSlot.pending.size, 0);

  // A helper being stopped refuses before reading the cache, and its own earlier hit still works.
  const helperRuns = new RunRegistry();
  const helperSlot = helperRuns.begin({ id: "helper-run", kind: "chat" });
  const helperApprovals = approvalsFor(helperSlot);
  for (const id of ["helper-1", "helper-2"]) {
    helperSlot.subagents.track("agent_started", { id, name: id });
    helperSlot.subagents.controls.register(id);
  }
  const stoppedHelperRequest = makeRequest("subagent:helper-1");
  remember(helperSlot, stoppedHelperRequest);
  helperSlot.subagents.controls.stop("helper-1");
  assert.equal(await helperApprovals.approve(stoppedHelperRequest), false);
  assert.deepEqual(
    helperSlot.approvalCache.list().map(({ caller, uses, lastUsedAt }) => [caller, uses, lastUsedAt]),
    [["subagent", 0, null]],
  );
  const activeHelperRequest = makeRequest("subagent:helper-2");
  remember(helperSlot, activeHelperRequest);
  assert.equal(await helperApprovals.approve(activeHelperRequest), true);
  assert.deepEqual(
    helperSlot.approvalCache.list().map(({ caller, uses }) => [caller, uses]),
    [["subagent", 0], ["subagent", 1]],
  );
  assert.equal(helperSlot.pending.size, 0);
});
