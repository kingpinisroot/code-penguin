import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });

/**
 * A scripted OpenAI-compatible provider. Each entry of `script` handles one
 * request: it returns { content, toolCalls, sse?, hang? }. `hang` keeps the
 * response open until the client goes away.
 */
async function provider(t) {
  const script = [];
  const received = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push(body);
    const step = script.shift();
    const reply = step ? await step(body) : { content: "REVIEW_COMPLETE {\"summary\":\"Nothing else.\"}" };
    if (reply.status) {
      response.writeHead(reply.status, { "content-type": "application/json" })
        .end(JSON.stringify(reply.body ?? { error: { message: reply.error ?? "" } }));
      return;
    }
    const toolCalls = (reply.toolCalls ?? []).map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } }));
    if (reply.sse) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const piece of reply.sse) response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
      if (reply.hang) { await once(response, "close"); return; }
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    if (reply.hang) { await once(response, "close"); return; }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: reply.content ?? "", tool_calls: toolCalls.length ? toolCalls : undefined },
      finish_reason: toolCalls.length ? "tool_calls" : "stop",
    }], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { script, received, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

async function fixture(t, { repository = true, projects = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-review-api-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(root, "project");
  const home = join(root, "home");
  await mkdir(project);
  await mkdir(home);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const fake = await provider(t);
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, model: { provider: "openai-compatible", name: "review-model", baseUrl: fake.baseUrl } }));
  if (repository) git(project, "init", "-q", "-b", "main");
  const other = join(root, "other");
  await mkdir(other);
  // Two projects need a preferences store, as in the installed app.
  const prefs = { activeProjectId: "main", projects: [
    { id: "main", name: "Main", workspace: project, sources: [] }, { id: "other", name: "Other", workspace: other, sources: [] },
  ] };
  const preferences = projects ? { get: () => structuredClone(prefs), save: async () => {}, key: async () => undefined,
    keyStorage: () => false, mcpAuthToken: async () => undefined } : undefined;
  const start = async () => {
    const { url, server } = await startDesktop({ cwd: project, ...(preferences ? { preferences } : {}) });
    t.after(() => { server.closeAllConnections(); server.close(); });
    const { origin, hash } = new URL(url);
    const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
    const call = (path, method = "GET", body) => fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const get = async (path, status = 200) => {
      const response = await call(path);
      const body = await response.json();
      assert.equal(response.status, status, `${path}: ${JSON.stringify(body)}`);
      return body;
    };
    const post = async (path, body, status = 200) => {
      const response = await call(path, "POST", body);
      const data = await response.json();
      assert.equal(response.status, status, `${path}: ${JSON.stringify(data)}`);
      return data;
    };
    /** Start a review; resolves with the response and an event reader. */
    const review = async (body) => {
      const response = await call("/api/review/run", "POST", body);
      if (response.status !== 200) return { status: response.status, body: await response.json() };
      const events = [];
      const waiters = [];
      const done = (async () => {
        let buffer = "";
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          buffer += chunk;
          const lines = buffer.split("\n");
          buffer = lines.pop();
          for (const line of lines) {
            events.push(JSON.parse(line));
            for (const waiter of [...waiters]) waiter();
          }
        }
        return events;
      })();
      const next = (predicate) => new Promise((resolve, reject) => {
        const check = () => {
          const found = events.find(predicate);
          if (found) { waiters.splice(waiters.indexOf(check), 1); resolve(found); }
        };
        waiters.push(check);
        check();
        done.then(() => { if (!events.some(predicate)) reject(new Error("stream ended before the expected event")); });
      });
      return { status: 200, events, done, next };
    };
    const projects = await get("/api/projects");
    const projectId = projects.find(({ active }) => active).id;
    return { url, origin, call, get, post, review, projectId,
      session: async (id = projectId) => (await post("/api/sessions", { title: "Review chat", projectId: id }, 201)).id,
      fingerprint: async (id = projectId) => (await get(`/api/git/changes?projectId=${id}`)).fingerprint };
  };
  return { root, project, home, start, ...fake };
}

const reviewCodexPeer = `import process from "node:process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = process.argv.find((arg) => arg.startsWith("--log=")).slice(6);
const emit = (message) => console.log(JSON.stringify(message));
const threadId = "review-thread";
let currentPrompt = "";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") emit({ id, result: {} });
  else if (method === "account/read") emit({ id, result: { account: { type: "chatgpt" } } });
  else if (method === "model/list") emit({ id, result: { data: [{ model: "fixture-codex", displayName: "Fixture", isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: "low" }], defaultReasoningEffort: "low" }] } });
  else if (method === "thread/start" || method === "thread/resume") {
    appendFileSync(log, JSON.stringify({ method, params }) + "\\n");
    const mode = params.permissions ? (params.permissions === "code-penguin-read-only" ? "read-only" : "workspace-write") : params.sandbox;
    emit({ id, result: { thread: { id: threadId }, model: "fixture-codex",
      sandbox: { type: mode === "read-only" ? "readOnly" : mode === "danger-full-access" ? "dangerFullAccess" : "workspaceWrite" },
      ...(params.permissions ? { activePermissionProfile: { id: params.permissions }, runtimeWorkspaceRoots: params.runtimeWorkspaceRoots } : {}) } });
  } else if (method === "turn/start") {
    currentPrompt = params.input[0].text;
    appendFileSync(log, JSON.stringify({ method, params }) + "\\n");
    emit({ id, result: { turn: { id: "turn-1" } } });
    emit({ method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
    const answer = currentPrompt.startsWith("You are Penguin's code reviewer")
      ? 'FINDING {"path":"a.js","diff":"unstaged","side":"new","startLine":2,"endLine":2,"severity":"high","cwe":null,"title":"Codex review finding","scenario":"The changed line returns the wrong value.","suggestedFix":"Return the expected value."}\\nREVIEW_COMPLETE {"summary":"Codex reviewed the change."}'
      : "Codex chat answer.";
    emit({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-1", itemId: "answer", delta: answer } });
    emit({ method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed" } } });
  } else if (method === "thread/unsubscribe") emit({ id, result: { status: "unsubscribed" } });
  else if (id !== undefined) emit({ id, result: {} });
}
`;

const finding = (fields) => `FINDING ${JSON.stringify({ severity: "high", title: "Problem", scenario: "Input breaks it.", ...fields })}`;
const types = (events) => events.map(({ type }) => type);

test("a review streams validated findings from a read-only reviewer, persists them and reloads them", { timeout: 60_000 }, async (t) => {
  const { project, home, script, received, start } = await fixture(t);
  await mkdir(join(project, "src"));
  await mkdir(join(project, "lib"));
  await writeFile(join(project, "src", "app.js"), Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n") + "\n");
  await writeFile(join(project, "lib", "util.js"), "export const a = 1;\n");
  await writeFile(join(project, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  await writeFile(join(project, "REVIEW.md"), "ROOT-REVIEW-MARKER: check error handling.\n");
  await writeFile(join(project, "src", "REVIEW.md"), "SRC-REVIEW-MARKER: prefer early returns.\n");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  await writeFile(join(project, "src", "app.js"), (await readFile(join(project, "src", "app.js"), "utf8")).replace("line 3", "CHANGED-LINE-MARKER"));
  await writeFile(join(project, "lib", "util.js"), "export const a = 2;\n");
  git(project, "add", "lib/util.js");
  await writeFile(join(project, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 9, 9]));
  await writeFile(join(project, ".env"), "API_KEY=SECRET-ENV-VALUE\n");
  const api = await start();
  const session = await api.session();
  const fingerprint = await api.fingerprint();

  script.push(() => ({ content: "Let me look around.", toolCalls: [
    ["r1", "readFile", { path: "src/app.js" }],
    ["w1", "writeFile", { path: "pwned.txt", content: "x" }],
    ["b1", "bash", { command: "touch pwned-shell.txt" }],
    ["p1", "applyPatch", { patch: "*** Begin Patch\n*** Add File: pwned-patch.txt\n+x\n*** End Patch" }],
    ["e1", "editFile", { path: "src/app.js", oldString: "line 1", newString: "hacked" }],
    ["t1", "task", { agent: "general", prompt: "write files" }],
    ["m1", "memoryWrite", { name: "x.md", content: "x" }],
    ["d1", "readFile", { path: ".env" }],
  ] }));
  script.push(() => ({ content: [
    "Looking at the changes.",
    finding({ path: "src/app.js", diff: "unstaged", side: "new", startLine: 3, endLine: 40, cwe: "CWE-20", title: "Unvalidated marker",
      suggestedFix: "Validate it. password = hunter2hunter2" }),
    finding({ path: "lib/util.js", diff: "staged", side: "new", startLine: 1, severity: "low", title: "Magic number" }),
    finding({ path: ".env", diff: "unstaged", side: "new", startLine: 1 }),
    finding({ path: "src/app.js", diff: "unstaged", side: "new", startLine: 9 }),
    finding({ path: "image.png", startLine: 1 }),
    "FINDING {broken",
    "REVIEW_COMPLETE {\"summary\":\"Two issues found.\"}",
  ].join("\n") }));
  const run = await api.review({ projectId: api.projectId, session, fingerprint, focus: "FOCUS-MARKER" });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const events = await run.done;
  assert.equal(events[0].type, "started");
  assert.deepEqual(types(events).slice(-2), ["review", "finished"]);
  assert.ok(!types(events).includes("approval"), "the reviewer never asks for approval");
  const started = events[0].data;
  assert.match(started.reviewId, /^rev_[0-9a-f]{24}$/);
  assert.deepEqual(started.reviewer, { id: "default", name: "Code review", scope: "builtin" });
  assert.deepEqual(started.files.map(({ path, review, reason, diffs }) => [path, review, reason, diffs.staged, diffs.unstaged]), [
    ["image.png", "skipped", "binary", false, false],
    ["lib/util.js", "reviewed", null, true, false],
    ["src/app.js", "reviewed", null, false, true],
  ], "binary files are skipped and protected files are never part of the changeset");
  assert.deepEqual(started.instructions, [{ source: "REVIEW.md", files: 2 }, { source: "src/REVIEW.md", files: 1 }]);
  assert.deepEqual(events.filter(({ type }) => type === "activity").map(({ data }) => data), [{ tool: "readFile", path: "src/app.js" }],
    "only completed reads are reported");

  const findings = events.filter(({ type }) => type === "finding").map(({ data }) => data.finding);
  assert.deepEqual(findings.map(({ path, diff, startLine, endLine, severity, cwe }) => [path, diff, startLine, endLine, severity, cwe]), [
    ["src/app.js", "unstaged", 3, 6, "high", "CWE-20"],
    ["lib/util.js", "staged", 1, 1, "low", null],
  ], "endLine is clamped to the hunk");
  assert.equal(findings[0].redacted, true);
  assert.ok(!JSON.stringify(findings).includes("hunter2hunter2"));
  assert.deepEqual(events.filter(({ type }) => type === "finding_rejected").map(({ data }) => [data.reason, data.path]),
    [["unknown_file", null], ["outside_diff", "src/app.js"], ["file_not_reviewed", "image.png"], ["invalid_json", null]]);

  const final = events.at(-2).data;
  assert.equal(final.persisted, true);
  assert.equal(final.stale, false);
  const record = final.review;
  assert.deepEqual([record.status, record.reason, record.coverage, record.summary], ["completed", null, "partial", "Two issues found."]);
  assert.deepEqual(record.findings, findings, "the record holds exactly the streamed findings");
  assert.deepEqual(record.rejected, { total: 4, reasons: { unknown_file: 1, outside_diff: 1, file_not_reviewed: 1, invalid_json: 1 } });
  assert.deepEqual(record.toolCalls, { completed: 1, refused: 7 }, "every write, shell, helper and protected read is refused");
  assert.equal(record.model.provider, "openai-compatible");
  assert.deepEqual(events.at(-1).data, { code: 0, stopped: false });

  // Read-only: nothing was written, and the provider only saw read tools.
  for (const file of ["pwned.txt", "pwned-shell.txt", "pwned-patch.txt"]) await assert.rejects(stat(join(project, file)));
  assert.match(await readFile(join(project, "src", "app.js"), "utf8"), /^line 1\n/);
  assert.deepEqual(received[0].tools.map(({ function: spec }) => spec.name).sort(), ["glob", "grep", "listFiles", "readFile"]);
  const prompt = JSON.stringify(received[0].messages);
  for (const marker of ["ROOT-REVIEW-MARKER", "SRC-REVIEW-MARKER", "FOCUS-MARKER", "CHANGED-LINE-MARKER", "cannot modify files"]) assert.ok(prompt.includes(marker), marker);
  const toolResults = JSON.stringify(received[1].messages.filter(({ role }) => role === "tool"));
  assert.ok(!toolResults.includes("SECRET-ENV-VALUE"), "protected files cannot be read");
  assert.ok(!JSON.stringify(received).includes("SECRET-ENV-VALUE"));

  // Only the bounded record is stored: no prompt, transcript, patches or REVIEW.md text.
  const [file] = (await readdir(join(home, "sessions"))).filter((name) => name.endsWith(".jsonl"));
  const disk = await readFile(join(home, "sessions", file), "utf8");
  assert.ok(disk.includes(record.id));
  for (const marker of ["ROOT-REVIEW-MARKER", "FOCUS-MARKER", "CHANGED-LINE-MARKER", "Looking at the changes", "<changeset>", "Let me look around", "hunter2hunter2"]) {
    assert.ok(!disk.includes(marker), marker);
  }

  // After a restart the review is still there and current.
  const reopened = await start();
  const listed = await reopened.get(`/api/review?session=${session}`);
  assert.equal(listed.projectId, api.projectId);
  assert.deepEqual(listed.reviewers.map(({ id }) => id), ["default"]);
  assert.deepEqual(listed.reviews, [{ ...record, stale: false, staleReason: null }]);
  assert.equal(listed.limits.maxFindings, 50);
  const details = await reopened.get(`/api/sessions/${session}`);
  assert.equal(details.timeline.length, 0, "reviews are not chat messages");
  assert.ok(details.events.some((event) => event.review?.id === record.id));

  // Content edits and file-list changes make it stale.
  await writeFile(join(project, "src", "app.js"), (await readFile(join(project, "src", "app.js"), "utf8")).replace("line 1", "line one"));
  assert.deepEqual((await reopened.get(`/api/review?session=${session}`)).reviews.map(({ stale, staleReason }) => [stale, staleReason]), [[true, "content"]]);
  await writeFile(join(project, "src", "added.js"), "new\n");
  assert.equal((await reopened.get(`/api/review?session=${session}`)).reviews[0].staleReason, "changeset");
});

test("review requests are validated before anything runs", { timeout: 60_000 }, async (t) => {
  const { project, script, received, start } = await fixture(t, { repository: false, projects: true });
  await writeFile(join(project, "a.txt"), "a\n");
  const api = await start();
  const session = await api.session();
  const body = { projectId: api.projectId, session, fingerprint: "0".repeat(64) };
  assert.deepEqual(await api.post("/api/review/run", body, 409), { error: "The workspace is not a Git repository.", code: "not_a_git_repository" });

  git(project, "init", "-q", "-b", "main");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  const clean = await api.fingerprint();
  assert.equal((await api.post("/api/review/run", { ...body, fingerprint: clean }, 409)).code, "empty_changeset");

  for (const [change, parameter] of [[{ fingerprint: "nothex" }, "fingerprint"], [{ fingerprint: undefined }, "fingerprint"],
    [{ session: "../x" }, "session"], [{ projectId: 3 }, "projectId"], [{ focus: "x".repeat(4001) }, "focus"], [{ reviewer: 5 }, "reviewer"]]) {
    const error = await api.post("/api/review/run", { ...body, ...change }, 400);
    assert.deepEqual([error.code, error.details.parameter], ["invalid_parameter", parameter], JSON.stringify(change));
  }
  assert.equal((await api.post("/api/review/run", { ...body, session: "missing-session" }, 404)).error, "Session not found.");

  // Stale fingerprints are refused with a conflict.
  await writeFile(join(project, "a.txt"), "changed\n");
  const fingerprint = await api.fingerprint();
  await writeFile(join(project, "b.txt"), "new\n");
  assert.equal((await api.post("/api/review/run", { ...body, fingerprint }, 409)).code, "changeset_changed");
  const current = await api.fingerprint();

  // Reviewer selection.
  assert.equal((await api.post("/api/review/run", { ...body, fingerprint: current, reviewer: "project:nope" }, 400)).code, "unknown_reviewer");
  await mkdir(join(project, ".penguin", "reviewers"), { recursive: true });
  await writeFile(join(project, ".penguin", "reviewers", "shell.md"), "---\ntools: [bash]\n---\nRun it.\n");
  const invalid = await api.post("/api/review/run", { ...body, fingerprint: await api.fingerprint(), reviewer: "project:shell" }, 400);
  assert.equal(invalid.code, "invalid_reviewer");
  assert.match(invalid.details.error, /bash is not allowed/);
  const listed = await api.get(`/api/review?projectId=${api.projectId}`);
  assert.deepEqual([listed.sessionId, listed.reviews], [null, []]);
  assert.deepEqual(listed.invalidReviewers.map(({ id, source }) => [id, source]), [["project:shell", ".penguin/reviewers/shell.md"]]);

  // A chat from another project is refused.
  assert.equal(api.projectId, "main");
  const otherSession = await api.session("other");
  assert.equal((await api.post("/api/review/run", { ...body, session: otherSession, fingerprint: current }, 409)).code, "project_mismatch");
  assert.equal((await api.get(`/api/review?projectId=${api.projectId}&session=${otherSession}`, 409)).code, "project_mismatch");

  // Only binary changes leave nothing to review.
  await rm(join(project, ".penguin"), { recursive: true });
  await rm(join(project, "b.txt"));
  git(project, "checkout", "--", "a.txt");
  await writeFile(join(project, "data.bin"), Buffer.from([0, 1, 2, 3]));
  const nothing = await api.post("/api/review/run", { ...body, fingerprint: await api.fingerprint() }, 422);
  assert.equal(nothing.code, "nothing_to_review");
  assert.deepEqual(nothing.details.files.map(({ path, reason }) => [path, reason]), [["data.bin", "binary"]]);
  assert.equal(received.length, 0, "no model request was made");
  assert.equal(script.length, 0);
});

test("stopping a streaming review keeps accepted findings and frees the run slot", { timeout: 60_000 }, async (t) => {
  const { project, script, start } = await fixture(t);
  await writeFile(join(project, "a.js"), "one\ntwo\n");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  await writeFile(join(project, "a.js"), "one\nTWO\n");
  const api = await start();
  const session = await api.session();
  const fingerprint = await api.fingerprint();
  // The finding streams, then the model keeps the response open.
  script.push(() => ({ sse: ["Checking.\nFIND", `${finding({ path: "a.js", startLine: 2 }).slice(4)}\n`, "Still thinking"], hang: true }));
  const run = await api.review({ projectId: api.projectId, session, fingerprint });
  assert.equal(run.status, 200);
  const accepted = await run.next(({ type }) => type === "finding");
  assert.equal(accepted.data.finding.path, "a.js");
  const { id } = run.events[0].data;

  // The conversation's run slot is taken while the review runs.
  assert.equal((await api.post("/api/review/run", { projectId: api.projectId, session, fingerprint }, 409)).code, "session_busy");
  const blocked = await api.call("/api/run", "POST", { prompt: "hello", projectId: api.projectId, session });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).code, "session_busy");
  assert.deepEqual((await api.get("/api/runs")).runs.map(({ id: runId, kind, sessionId }) => [runId, kind, sessionId]), [[id, "review", session]]);

  assert.deepEqual(await api.post("/api/stop", { id }), { stopping: true, id, sessionId: session });
  const events = await run.done;
  const final = events.find(({ type }) => type === "review").data;
  assert.deepEqual([final.review.status, final.review.reason, final.persisted], ["cancelled", "stopped", true]);
  assert.deepEqual(final.review.findings.map(({ id: findingId }) => findingId), [accepted.data.finding.id]);
  assert.deepEqual(events.at(-1), { ...events.at(-1), type: "finished", data: { code: 0, stopped: true } });
  const saved = (await api.get(`/api/review?session=${session}`)).reviews;
  assert.deepEqual(saved.map(({ status, findings }) => [status, findings.length]), [["cancelled", 1]]);

  // The slot is free again.
  script.push(() => ({ content: "REVIEW_COMPLETE {\"summary\":\"Done.\"}" }));
  const again = await api.review({ projectId: api.projectId, session, fingerprint });
  const done = await again.done;
  assert.deepEqual([done.at(-2).data.review.status, done.at(-2).data.review.findings.length], ["completed", 0]);
  assert.equal((await api.get(`/api/review?session=${session}`)).reviews.length, 2);
});

test("large and truncated changesets are bounded and custom reviewers narrow scope and tools", { timeout: 120_000 }, async (t) => {
  const { project, script, received, start } = await fixture(t);
  await mkdir(join(project, "src"));
  await writeFile(join(project, "a-huge.txt"), Array.from({ length: 3000 }, (_, index) => `original ${index}`).join("\n") + "\n");
  for (let index = 0; index < 130; index++) await writeFile(join(project, "src", `f${String(index).padStart(3, "0")}.txt`), "a\n");
  await writeFile(join(project, "notes.md"), "n\n");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  await writeFile(join(project, "a-huge.txt"), Array.from({ length: 3000 }, (_, index) => `rewritten line ${index} ${"x".repeat(20)}`).join("\n") + "\n");
  for (let index = 0; index < 130; index++) await writeFile(join(project, "src", `f${String(index).padStart(3, "0")}.txt`), "b\n");
  await writeFile(join(project, "notes.md"), "m\n");
  const api = await start();
  const session = await api.session();

  script.push(() => ({ content: [
    finding({ path: "a-huge.txt", startLine: 1 }),
    finding({ path: "a-huge.txt", startLine: 2900, title: "Beyond the cut" }),
    finding({ path: "src/f120.txt", startLine: 1 }),
    "REVIEW_COMPLETE",
  ].join("\n") }));
  const run = await api.review({ projectId: api.projectId, session, fingerprint: await api.fingerprint() });
  const events = await run.done;
  const started = events[0].data;
  const coverage = [...started.files];
  assert.equal(coverage.length + started.filesOmitted, 132);
  assert.deepEqual(coverage[0], { path: "a-huge.txt", previousPath: null, kind: "modified", diffs: { staged: false, unstaged: true },
    review: "partial", reason: "truncated" });
  assert.equal(coverage.filter(({ review }) => review !== "skipped").length, 100, "at most 100 files go to the reviewer");
  assert.deepEqual([...new Set(coverage.filter(({ review }) => review === "skipped").map(({ reason }) => reason))], ["budget"]);
  const prompt = received[0].messages.map(({ content }) => content).join("\n");
  assert.ok(Buffer.byteLength(prompt) < 256 * 1024, "the prompt stays bounded");
  assert.ok(!prompt.includes("src/f120.txt"));
  const record = events.at(-2).data.review;
  assert.deepEqual(record.findings.map(({ path }) => path), ["a-huge.txt"]);
  assert.deepEqual(record.rejected.reasons, { outside_diff: 1, file_not_reviewed: 1 });
  assert.deepEqual([record.status, record.coverage], ["completed", "partial"]);
  assert.ok(Buffer.byteLength(JSON.stringify(record)) <= 60 * 1024);

  // A project reviewer limited to src/** with only readFile.
  await mkdir(join(project, ".penguin", "reviewers"), { recursive: true });
  await writeFile(join(project, ".penguin", "reviewers", "src.md"), "---\nname: Source\npaths: [\"src/f00*.txt\"]\ntools: [readFile]\nmaxTurns: 3\n---\nOnly source.\n");
  const reviewers = (await api.get(`/api/review?session=${session}`)).reviewers;
  assert.deepEqual(reviewers.find(({ id }) => id === "project:src"), { id: "project:src", name: "Source", description: "", scope: "project",
    source: ".penguin/reviewers/src.md", paths: ["src/f00*.txt"], tools: ["readFile"], maxTurns: 3 });
  script.push(() => ({ content: "", toolCalls: [["g1", "grep", { pattern: "a" }]] }));
  script.push(() => ({ content: "", toolCalls: [["r1", "readFile", { path: "src/f001.txt" }]] }));
  // The last turn's tools are never run: the reviewer is out of turns.
  script.push(() => ({ content: "", toolCalls: [["r2", "readFile", { path: "src/f002.txt" }]] }));
  const scoped = await api.review({ projectId: api.projectId, session, fingerprint: await api.fingerprint(), reviewer: "project:src" });
  const scopedEvents = await scoped.done;
  const files = scopedEvents[0].data.files;
  assert.deepEqual(files.filter(({ review }) => review === "reviewed").map(({ path }) => path),
    Array.from({ length: 10 }, (_, index) => `src/f00${index}.txt`));
  assert.ok(files.filter(({ review }) => review === "skipped").every(({ reason }) => reason === "reviewer_scope"));
  assert.deepEqual(received.at(-1).tools.map(({ function: spec }) => spec.name), ["readFile"]);
  const scopedRecord = scopedEvents.at(-2).data.review;
  assert.deepEqual([scopedRecord.status, scopedRecord.reason], ["partial", "max_turns"]);
  assert.deepEqual(scopedRecord.toolCalls, { completed: 1, refused: 1 }, "grep is refused for a readFile-only reviewer");
});


test("a file over the review budget does not drop the smaller files after it", { timeout: 60_000 }, async (t) => {
  const { project, script, received, start } = await fixture(t);
  await mkdir(join(project, "src"));
  await writeFile(join(project, "src", "app.js"), "one\ntwo\nthree\n");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  await writeFile(join(project, "src", "app.js"), "one\ntwo\nTRACKED-SRC-MARKER\n");
  // Five notes exceed the 192 KiB patch budget together; the small file after them still fits.
  for (let index = 1; index <= 5; index++) {
    const lines = Array.from({ length: 1000 }, (_, line) => `note ${index} line ${String(line).padStart(4, "0")} ${"x".repeat(40)}`);
    await writeFile(join(project, `notes-${String(index).padStart(2, "0")}.txt`), lines.join("\n") + "\n");
  }
  await writeFile(join(project, "small.txt"), "SMALL-FILE-MARKER\n");
  const api = await start();
  const session = await api.session();
  const fingerprint = await api.fingerprint();

  script.push(() => ({ content: "REVIEW_COMPLETE {\"summary\":\"Budgeted.\"}" }));
  const run = await api.review({ projectId: api.projectId, session, fingerprint });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const events = await run.done;
  const coverage = events[0].data.files;

  assert.deepEqual(coverage.map(({ path }) => path),
    ["src/app.js", "notes-01.txt", "notes-02.txt", "notes-03.txt", "notes-04.txt", "notes-05.txt", "small.txt"]);
  assert.deepEqual(coverage.find(({ path }) => path === "src/app.js"),
    { path: "src/app.js", previousPath: null, kind: "modified", diffs: { staged: false, unstaged: true },
      review: "reviewed", reason: null });
  const prompt = received[0].messages.map(({ content }) => content).join("\n");
  assert.ok(prompt.includes("TRACKED-SRC-MARKER"));
  assert.ok(prompt.includes("SMALL-FILE-MARKER"));
  assert.equal(coverage.at(-1).review, "reviewed");
  const notes = coverage.filter(({ path }) => path.startsWith("notes-"));
  assert.ok(notes.some(({ review }) => review === "reviewed"), "the first notes still fit");
  const skipped = notes.filter(({ review }) => review === "skipped");
  assert.ok(skipped.length > 0, "the notes together exceed the budget");
  assert.deepEqual([...new Set(skipped.map(({ reason }) => reason))], ["budget"]);
});

test("a file over the review budget is skipped without blocking smaller later files", { timeout: 60_000 }, async (t) => {
  const { project, script, received, start } = await fixture(t);
  const huge = (label) => Array.from({ length: 3000 }, (_, index) => `${label} ${index} ${"x".repeat(20)}`).join("\n") + "\n";
  for (const name of ["a-huge.txt", "b-huge.txt", "d-huge.txt", "c-medium.txt", "e-small.txt"]) {
    await writeFile(join(project, name), "base\n");
  }
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  for (const name of ["a-huge.txt", "b-huge.txt", "d-huge.txt"]) await writeFile(join(project, name), huge(name));
  await writeFile(join(project, "c-medium.txt"),
    Array.from({ length: 600 }, (_, index) => `medium ${index} ${"y".repeat(30)}`).join("\n") + "\n");
  await writeFile(join(project, "d-huge.txt"), "D-HUGE-CONTENT-MARKER\n" + huge("d-huge.txt"));
  await writeFile(join(project, "e-small.txt"), "base\nSMALL-LATE-MARKER\n");
  const api = await start();
  const session = await api.session();
  const fingerprint = await api.fingerprint();

  script.push(() => ({ content: "REVIEW_COMPLETE {\"summary\":\"Skipped one.\"}" }));
  const run = await api.review({ projectId: api.projectId, session, fingerprint });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const events = await run.done;
  assert.deepEqual(events[0].data.files.map(({ path, review, reason }) => [path, review, reason]), [
    ["a-huge.txt", "partial", "truncated"],
    ["b-huge.txt", "partial", "truncated"],
    ["c-medium.txt", "reviewed", null],
    ["d-huge.txt", "skipped", "budget"],
    ["e-small.txt", "reviewed", null],
  ]);
  const prompt = received[0].messages.map(({ content }) => content).join("\n");
  assert.ok(prompt.includes("SMALL-LATE-MARKER"));
  assert.ok(!prompt.includes("D-HUGE-CONTENT-MARKER"));
});

test("a review uses the chat's saved model, honours an explicit override and requires a usable model", { timeout: 60_000 }, async (t) => {
  const { project, script, received, start } = await fixture(t);
  await writeFile(join(project, "a.js"), "one\ntwo\n");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  await writeFile(join(project, "a.js"), "one\nTWO\n");
  const api = await start();
  const session = await api.session();
  const fingerprint = await api.fingerprint();

  // The chat's saved provider/model is used instead of the workspace default.
  const saved = await api.call(`/api/sessions/${session}/model-selection`, "PATCH", { provider: "openai-compatible", model: "chat-chosen-model" });
  assert.equal(saved.status, 200, await saved.clone().text());
  script.push(() => ({ content: "REVIEW_COMPLETE {\"summary\":\"Saved model.\"}" }));
  const waitIdle = async () => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (!(await api.get("/api/runs")).runs.some((run) => run.sessionId === session)) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("the review did not release its run");
  };
  const first = await api.review({ projectId: api.projectId, session, fingerprint });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const firstEvents = await first.done;
  await waitIdle();
  assert.equal(received[0].model, "chat-chosen-model");
  assert.equal(Object.hasOwn(received[0], "temperature"), false, "the reviewer does not force temperature: 0");
  assert.equal(firstEvents.find(({ type }) => type === "review").data.review.model.model, "chat-chosen-model");
  const statuses = firstEvents.filter(({ type }) => type === "run_status").map(({ data }) => data);
  assert.ok(statuses.some(({ phase, attempt, maxAttempts }) => phase === "request" && attempt === 1 && maxAttempts === 6));

  // An explicit request model overrides the chat's saved one.
  script.push(() => ({ content: "REVIEW_COMPLETE {\"summary\":\"Override model.\"}" }));
  const second = await api.review({ projectId: api.projectId, session, fingerprint,
    model: { provider: "openai-compatible", model: "override-model" } });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const secondEvents = await second.done;
  await waitIdle();
  assert.equal(received[1].model, "override-model");
  assert.equal(secondEvents.find(({ type }) => type === "review").data.review.model.model, "override-model");

  // Malformed overrides and unknown providers are validation errors.
  for (const model of [{ provider: "openai-compatible" }, { provider: "nope", model: "x" }]) {
    const error = await api.post("/api/review/run", { projectId: api.projectId, session, fingerprint, model }, 400);
    assert.deepEqual([error.code, error.details?.parameter], ["invalid_parameter", "model"], JSON.stringify(model));
  }

  // A saved provider whose key is missing is an error, never another provider.
  const previousKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  t.after(() => { if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = previousKey; });
  const deepseek = await api.call(`/api/sessions/${session}/model-selection`, "PATCH", { provider: "deepseek", model: "deepseek-chat" });
  assert.equal(deepseek.status, 200);
  const required = await api.post("/api/review/run", { projectId: api.projectId, session, fingerprint }, 409);
  assert.equal(required.code, "chat_model_required");
  assert.match(required.error, /model|key/i);
  assert.equal(received.length, 2, "no fallback provider was called");

  // A non-object model is also a malformed parameter with the stable error shape.
  const malformed = await api.post("/api/review/run", { projectId: api.projectId, session, fingerprint, model: "bad" }, 400);
  assert.deepEqual([malformed.code, malformed.details?.parameter], ["invalid_parameter", "model"], JSON.stringify(malformed));
});

test("a provider failure streams a redacted reason and does not save it in the record", { timeout: 60_000 }, async (t) => {
  const { project, script, start } = await fixture(t);
  await writeFile(join(project, "a.js"), "one\ntwo\n");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  await writeFile(join(project, "a.js"), "one\nTWO\n");
  const api = await start();
  const session = await api.session();
  const fingerprint = await api.fingerprint();
  script.push(() => ({ status: 400, error: "upstream rejected Bearer review-secret-token sk-reviewsecret1234567890" }));
  const run = await api.review({ projectId: api.projectId, session, fingerprint });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const events = await run.done;
  const error = events.find(({ type }) => type === "error").data;
  assert.match(error, /^The model provider failed during the review\./);
  assert.match(error, /upstream rejected/);
  assert.doesNotMatch(error, /review-secret-token|sk-reviewsecret/);
  assert.ok(error.length <= 350, "provider detail is bounded");
  const final = events.find(({ type }) => type === "review").data;
  assert.deepEqual([final.review.status, final.review.reason], ["failed", "provider_error"]);
  assert.equal(Object.hasOwn(final.review, "detail"), false);
  assert.deepEqual(events.at(-1).data, { code: 1, stopped: false });
  const saved = (await api.get(`/api/review?session=${session}`)).reviews[0];
  assert.equal(Object.hasOwn(saved, "detail"), false);
  assert.doesNotMatch(JSON.stringify(saved), /upstream rejected|review-secret/);
});

test("a chat on an external runtime is reviewed by that runtime read-only", { timeout: 60_000 }, async (t) => {
  const { root, project, received, start } = await fixture(t);
  await writeFile(join(project, "a.js"), "one\ntwo\n");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "base");
  await writeFile(join(project, "a.js"), "one\nTWO\n");
  const bin = join(root, "bin");
  const log = join(root, "codex.log");
  await mkdir(bin);
  await writeFile(join(root, "peer.mjs"), reviewCodexPeer);
  await writeFile(join(bin, "codex"), nodeLauncher(join(root, "peer.mjs"), `--log=${log}`), { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });

  const api = await start();
  const chat = await api.call("/api/run", "POST", { projectId: api.projectId, runtime: "codex", prompt: "hello",
    permissionPreset: "read-only", runtimeSelection: { model: "fixture-codex", effort: "low" } });
  assert.equal(chat.status, 200, chat.status === 200 ? "" : await chat.clone().text());
  const chatEvents = [];
  let buffer = "";
  for await (const chunk of chat.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines.filter(Boolean)) chatEvents.push(JSON.parse(line));
  }
  assert.deepEqual(chatEvents.at(-1).data, { code: 0, stopped: false });
  const session = chatEvents.find(({ type }) => type === "session").data;
  const saved = await api.get(`/api/sessions/${session}`);
  assert.equal(saved.runtime, "codex");
  assert.deepEqual(saved.settings.runtimeSelection, { model: "fixture-codex", effort: "low" });

  const fingerprint = await api.fingerprint();
  const run = await api.review({ projectId: api.projectId, session, fingerprint });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const events = await run.done;
  assert.deepEqual(types(events).filter((type) => ["started", "finding", "review", "finished"].includes(type)),
    ["started", "finding", "review", "finished"]);
  assert.equal(types(events).includes("run_status"), false, "external runtime reviews have no native provider status");
  const findingEvent = events.find(({ type }) => type === "finding").data.finding;
  assert.deepEqual([findingEvent.path, findingEvent.startLine, findingEvent.title], ["a.js", 2, "Codex review finding"]);
  const final = events.find(({ type }) => type === "review").data;
  assert.equal(final.review.status, "completed");
  assert.deepEqual(final.review.model, { provider: "codex", model: "fixture-codex" });
  assert.deepEqual(final.review.findings.map(({ id }) => id), [findingEvent.id]);
  assert.equal(final.persisted, true);
  assert.equal(received.length, 0, "the configured Penguin provider was not used");
  assert.deepEqual((await api.get(`/api/review?session=${session}`)).reviews.map(({ status }) => status), ["completed"]);

  const lines = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const reviewTurnIndex = lines.findIndex(({ method, params }) =>
    method === "turn/start" && params.input[0].text.startsWith("You are Penguin's code reviewer"));
  assert.ok(reviewTurnIndex > 0);
  const reviewTurn = lines[reviewTurnIndex].params;
  const reviewThread = lines.slice(0, reviewTurnIndex).reverse().find(({ method }) => method === "thread/start").params;
  assert.equal(reviewThread.permissions, "code-penguin-read-only");
  assert.equal(reviewThread.dynamicTools, undefined, "external reviews get no delegation or desktop tools");
  assert.equal(reviewTurn.permissions, "code-penguin-read-only");
  assert.equal(reviewTurn.sandboxPolicy, undefined);
  assert.match(reviewTurn.input[0].text, /REVIEWED FILES/);
  assert.match(reviewTurn.input[0].text, /a\.js/);
  assert.match(reviewTurn.input[0].text, /diff "unstaged"/);
  assert.doesNotMatch(reviewTurn.input[0].text, /Delegation is available/);
});
