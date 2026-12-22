import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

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

const toolResult = (request, id) => request.messages.find((message) => message.role === "tool" && message.tool_call_id === id)?.content ?? "";

test("Penguin's agent commits after the card, asks questions and cannot push without a remote", { timeout: 60_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-agent-git-")));
  const saved = { home: process.env.PENGUIN_HOME, trust: process.env.PENGUIN_TRUST_PROJECT };
  process.env.PENGUIN_HOME = join(root, "home");
  delete process.env.PENGUIN_TRUST_PROJECT;
  t.after(async () => {
    for (const [key, value] of [["PENGUIN_HOME", saved.home], ["PENGUIN_TRUST_PROJECT", saved.trust]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const project = join(root, "project");
  await mkdir(process.env.PENGUIN_HOME);
  await mkdir(project);
  sh(project, "init", "-q", "-b", "main");
  sh(project, "config", "user.name", "Penguin Test");
  sh(project, "config", "user.email", "penguin@example.invalid");
  await writeFile(join(project, "a.txt"), "one\n");
  sh(project, "add", "a.txt");
  sh(project, "commit", "-q", "-m", "first");
  await writeFile(join(project, "b.txt"), "two\nthree\n");

  const fake = await provider(t);
  await writeFile(join(process.env.PENGUIN_HOME, "penguin.json"),
    JSON.stringify({ version: 1, model: { provider: "openai-compatible", name: "fixture", baseUrl: fake.baseUrl } }));
  const { url, server } = await startDesktop({ cwd: project });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = async (path, method, body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };
  await call("/api/trust", "PATCH", { path: project, trusted: true, confirm: true });

  const question = { header: "Colour", question: "Which colour should the button use?",
    options: [{ label: "Blue", description: "Matches the logo" }, { label: "Green" }] };
  fake.script.push(
    { toolCalls: [["c1", "git_commit", { message: "feat: add b", paths: ["b.txt"] }]] },
    { toolCalls: [["c2", "ask_user", { questions: [question] }]] },
    { toolCalls: [["c3", "git_push", {}]] },
    { content: "Done." },
  );

  // Answer each card while the run streams.
  const cards = [];
  const response = await fetch(origin + "/api/run", { method: "POST", headers, body: JSON.stringify({ prompt: "Commit b.txt and ask me." }) });
  assert.equal(response.status, 200);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const event = JSON.parse(line);
      if (event.type !== "approval") continue;
      cards.push(event.data);
      const answers = event.data.form === "questions" ? { q1: ["Blue"] } : undefined;
      await call("/api/approval", "POST", { id: event.data.id, allow: true, ...(answers ? { answers } : {}) });
    }
  }

  assert.deepEqual(cards.map(({ tool }) => tool), ["git_commit", "Question"], "the push without a remote asks nothing");
  const [commitCard, questionCard] = cards;
  assert.equal(commitCard.args.message, "feat: add b");
  assert.deepEqual(commitCard.args.files, [{ path: "b.txt", status: "A" }]);
  assert.equal(commitCard.args.branch, "main");
  assert.deepEqual(commitCard.args.stat, { files: 1, additions: 2, deletions: 0 });
  assert.equal(commitCard.canRemember, false, "a commit is never remembered");
  assert.equal(questionCard.kind, "input");
  assert.equal(questionCard.canRemember, false);
  assert.deepEqual(questionCard.args.questions[0].options.map(({ label }) => label), ["Blue", "Green"]);
  assert.equal(questionCard.args.questions[0].isOther, true);

  assert.equal(sh(project, "log", "-1", "--format=%s"), "feat: add b");
  assert.equal(sh(project, "status", "--porcelain"), "");
  assert.match(toolResult(fake.requests[1], "c1"), /feat: add b/);
  assert.match(toolResult(fake.requests[2], "c2"), /"answers":\["Blue"\]/);
  assert.match(toolResult(fake.requests[3], "c3"), /no_remote/);

  const offered = fake.requests[0].tools.map(({ function: fn }) => fn.name);
  for (const name of ["ask_user", "git_commit", "git_push", "git_pull_request"]) assert.ok(offered.includes(name), name);
});

test("every push asks, also in Full Access, and a declined push sends nothing", { timeout: 60_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-agent-push-")));
  const saved = { home: process.env.PENGUIN_HOME, trust: process.env.PENGUIN_TRUST_PROJECT };
  process.env.PENGUIN_HOME = join(root, "home");
  delete process.env.PENGUIN_TRUST_PROJECT;
  t.after(async () => {
    for (const [key, value] of [["PENGUIN_HOME", saved.home], ["PENGUIN_TRUST_PROJECT", saved.trust]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const project = join(root, "project");
  const remote = join(root, "remote.git");
  await mkdir(process.env.PENGUIN_HOME);
  await mkdir(project);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  sh(project, "init", "-q", "-b", "main");
  sh(project, "config", "user.name", "Penguin Test");
  sh(project, "config", "user.email", "penguin@example.invalid");
  await writeFile(join(project, "a.txt"), "one\n");
  sh(project, "add", "a.txt");
  sh(project, "commit", "-q", "-m", "first");
  sh(project, "remote", "add", "origin", remote);

  const fake = await provider(t);
  await writeFile(join(process.env.PENGUIN_HOME, "penguin.json"),
    JSON.stringify({ version: 1, model: { provider: "openai-compatible", name: "fixture", baseUrl: fake.baseUrl } }));
  const { url, server } = await startDesktop({ cwd: project });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = async (path, method, body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };
  await call("/api/trust", "PATCH", { path: project, trusted: true, confirm: true });
  const { projectId } = await call("/api/bootstrap", "GET");

  fake.script.push({ toolCalls: [["p1", "git_push", {}]] }, { toolCalls: [["p2", "git_push", {}]] }, { content: "Done." });
  const decisions = [false, true];
  const cards = [];
  const response = await fetch(origin + "/api/run", { method: "POST", headers,
    body: JSON.stringify({ prompt: "Push it.", projectId, permissionPreset: "full-access", confirmFullAccess: true }) });
  assert.equal(response.status, 200);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const event = JSON.parse(line);
      if (event.type !== "approval") continue;
      cards.push(event.data);
      await call("/api/approval", "POST", { id: event.data.id, allow: decisions.shift() ?? false });
    }
  }
  assert.equal(cards.length, 2, "both pushes asked");
  for (const card of cards) {
    assert.equal(card.tool, "git_push");
    assert.equal(card.always, true);
    assert.equal(card.canRemember, false);
    assert.deepEqual([card.args.remote, card.args.branch, card.args.ahead, card.args.setsUpstream], ["origin", "main", 1, true]);
    assert.equal(card.args.sha, undefined, "the card shows the commits, not the internal check");
  }
  assert.match(toolResult(fake.requests[1], "p1"), /declined/);
  assert.match(toolResult(fake.requests[2], "p2"), /"pushed":true/);
  assert.equal(execFileSync("git", ["--git-dir", remote, "log", "-1", "--format=%s", "main"], { encoding: "utf8" }).trim(), "first");
});
