import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

/** Scripted OpenAI-compatible provider. */
async function provider(t) {
  const script = [];
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    requests.push(JSON.parse(raw));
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
  return { script, requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

async function open(t, project) {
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
  return { run, get: async (path) => (await call(path)).json() };
}

test("a native run creates and updates artifacts and proposes memory drafts without writing project memory", { timeout: 60_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-agent-tools-")));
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
  const desktop = await open(t, project);

  const note = { title: "Test command", content: "Run `npm test` before committing.", reason: "The user asked for it twice." };
  fake.script.push({ toolCalls: [
    ["c1", "artifactWrite", { title: "Release plan", content: "# Release plan\n\n1. Build\n2. Ship" }],
    ["c2", "proposeMemory", note],
  ] }, { content: "Wrote the plan and proposed a note." });
  const events = await desktop.run({ prompt: "Write a release plan and remember the test command." });
  const sessionId = events.find(({ type }) => type === "session").data;
  const tools = fake.requests[0].tools.map(({ function: fn }) => fn.name);
  assert.ok(tools.includes("artifactWrite") && tools.includes("proposeMemory"));
  assert.ok(!tools.some((name) => /accept|dismiss/i.test(name)), "the agent has no way to accept its own drafts");
  const systemPrompt = fake.requests[0].messages.find(({ role }) => role === "system").content;
  assert.match(systemPrompt, /propose it with proposeMemory without being asked/);
  assert.match(systemPrompt, /substantial standalone document .* artifactWrite/);

  // Streamed while the run works, with the conversation and run that produced them.
  const runId = events.find(({ type }) => type === "started").data.id;
  const created = events.find(({ type }) => type === "artifact").data;
  assert.deepEqual([created.action, created.runId, created.sessionId, created.toolCallId, created.artifact.title, created.artifact.revision],
    ["created", runId, sessionId, "c1", "Release plan", 1]);
  assert.equal(created.content, "# Release plan\n\n1. Build\n2. Ship");
  assert.equal(created.artifact.content, undefined, "metadata and content are separate fields");
  const proposed = events.find(({ type }) => type === "memory_draft").data;
  assert.deepEqual([proposed.action, proposed.duplicate, proposed.draft.status, proposed.draft.title, proposed.sessionId],
    ["proposed", false, "pending", "Test command", sessionId]);
  assert.equal(await stat(join(project, ".penguin")).catch(() => null), null, "proposing never touches project memory");
  const results = fake.requests[1].messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content));
  assert.equal(results[0].artifactId, created.artifact.id);
  assert.equal(results[1].draftId, proposed.draft.id);

  // A later run updates the same artifact; repeating a suggestion returns the pending draft.
  fake.script.push({ toolCalls: [
    ["c3", "artifactWrite", { artifactId: created.artifact.id, title: "Release plan v2", content: "# Release plan\n\nShip on Friday." }],
    ["c4", "proposeMemory", note],
  ] }, { content: "Updated." });
  const second = await desktop.run({ prompt: "Update the plan.", session: sessionId });
  const updated = second.find(({ type }) => type === "artifact").data;
  assert.deepEqual([updated.action, updated.artifact.id, updated.artifact.revision, updated.artifact.updatedBy], ["updated", created.artifact.id, 2, "agent"]);
  assert.equal(second.find(({ type }) => type === "memory_draft").data.duplicate, true);

  // Artifacts survive a reload and stay out of the transcript payload.
  const reopened = await open(t, project);
  const listed = await reopened.get(`/api/sessions/${sessionId}/artifacts`);
  assert.deepEqual(listed.artifacts.map(({ title, revision }) => [title, revision]), [["Release plan v2", 2]]);
  const read = await reopened.get(`/api/sessions/${sessionId}/artifacts/${created.artifact.id}`);
  assert.equal(read.artifact.content, "# Release plan\n\nShip on Friday.");
  const drafts = await reopened.get("/api/memory/drafts");
  assert.deepEqual(drafts.drafts.map(({ title, status }) => [title, status]), [["Test command", "pending"]]);
  const session = await reopened.get(`/api/sessions/${sessionId}`);
  assert.equal(session.artifacts, undefined);
  const transcript = await readFile(join(home, "sessions", `${sessionId}.jsonl`), "utf8");
  assert.doesNotMatch(transcript, /"revision":2/, "artifact records are not transcript events");
});

test("plan mode still offers the artifact and draft tools, and the run limit on drafts holds", { timeout: 60_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-agent-tools-plan-")));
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
  const desktop = await open(t, project);
  const calls = Array.from({ length: 6 }, (_, index) => [`m${index}`, "proposeMemory",
    { title: `Fact ${index}`, content: `Fact number ${index}.`, reason: "Durable." }]);
  fake.script.push({ toolCalls: calls }, { content: "Proposed." });
  const events = await desktop.run({ prompt: "/plan remember facts" });
  assert.ok(fake.requests[0].tools.some(({ function: fn }) => fn.name === "proposeMemory"));
  assert.equal(events.filter(({ type }) => type === "memory_draft").length, 5);
  const results = fake.requests[1].messages.filter(({ role }) => role === "tool").map(({ content }) => content);
  assert.match(results.at(-1), /run_draft_limit/);
});


test("a chat run automatically keeps substantial answers and new document files as artifacts", { timeout: 60_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-auto-artifacts-")));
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
  const desktop = await open(t, project);
  const code = Array.from({ length: 20 }, (_, index) => `export const value${index} = ${index};`).join("\n");
  const answer = `## Summary\n\nHere is the implementation:\n\n\`\`\`ts\n${code}\n\`\`\``;
  const guide = "# Guide\n\nKeep this document. OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789\n";
  fake.script.push({ toolCalls: [["w1", "writeFile", { path: "docs/guide.md", content: guide }]] }, { content: answer });
  const events = await desktop.run({ prompt: "Write the guide.", permissionPreset: "workspace-write" });
  const sessionId = events.find(({ type }) => type === "session").data;
  const artifacts = events.filter(({ type }) => type === "artifact").map(({ data }) => data);
  assert.deepEqual(artifacts.map(({ action, toolCallId, artifact: { origin } }) => [action, toolCallId, origin.kind, origin.source]),
    [["created", null, "auto", "file"], ["created", null, "auto", "response"]]);
  assert.equal(artifacts[0].artifact.origin.path, "docs/guide.md");
  assert.doesNotMatch(artifacts[0].content, /abcdefghijklmnopqrstuvwxyz0123456789/, "run secrets are redacted");
  assert.equal(artifacts[1].content, code);
  assert.deepEqual([artifacts[1].artifact.format, artifacts[1].artifact.language, artifacts[1].artifact.title], ["code", "ts", "Summary"]);
  const listed = await desktop.get(`/api/sessions/${sessionId}/artifacts`);
  assert.deepEqual(listed.artifacts.map(({ origin: { kind, source } }) => [kind, source]), [["auto", "file"], ["auto", "response"]]);
  const read = await desktop.get(`/api/sessions/${sessionId}/artifacts/${artifacts[0].artifact.id}`);
  assert.match(read.artifact.content, /Keep this document/);
  // A stopped or repeated run does not duplicate already stored content.
  fake.script.push({ content: answer });
  const second = await desktop.run({ prompt: "Say it again.", session: sessionId });
  assert.equal(second.filter(({ type }) => type === "artifact").length, 0);
  assert.equal((await desktop.get(`/api/sessions/${sessionId}/artifacts`)).artifacts.length, 2);
});
