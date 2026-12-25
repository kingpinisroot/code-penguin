// A real repository, the desktop server, a scripted model and a fake `claude` for the Git safety tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

export const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Whether this computer can start Penguin's sandbox; tests that need it skip themselves otherwise. */
export async function sandboxProblem(workspace) {
  const probe = await new SandboxManager("workspace-write", [], workspace).diagnose();
  return probe.status === "available" ? undefined : probe.detail;
}

/**
 * Runs the calls listed as JSON in the prompt, one after another, and writes the decisions to `.claude-decisions.json`:
 * `write` and `wait` act on a file without asking, as a command could, `mcp` calls one of Penguin's own tools, and any
 * other name is a tool Claude Code asks permission for. Every start is noted in `claude-starts.jsonl`, and the kinds of
 * content in every message in `claude-messages.jsonl`.
 */
const CLAUDE = `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const flag = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const session_id = flag("--session-id") ?? flag("--resume");
const send = (frame) => console.log(JSON.stringify(frame));
const pending = new Map();
const mcp = flag("--mcp-config") ? Object.values(JSON.parse(readFileSync(flag("--mcp-config"), "utf8")).mcpServers)[0] : undefined;
appendFileSync(new URL("claude-starts.jsonl", import.meta.url), JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
const own = {
  write: ({ path, content }) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); },
  wait: async ({ path }) => { while (!existsSync(path)) await new Promise((resolve) => setTimeout(resolve, 20)); },
  mcp: async (params) => (await fetch(mcp.url, { method: "POST", headers: { ...mcp.headers, "content-type": "application/json",
    accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) })).text(),
};
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request.subtype === "initialize") {
    send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id,
      response: { models: [{ value: "default", resolvedModel: "fixture-opus", displayName: "Default" }], account: {} } } });
  } else if (frame.type === "control_response") pending.get(frame.response.request_id)?.(frame.response.response);
  else if (frame.type === "user") {
    const { content } = frame.message;
    appendFileSync(new URL("claude-messages.jsonl", import.meta.url), JSON.stringify(content.map(({ type }) => type)) + "\\n");
    void turn(content.find(({ type }) => type === "text").text);
  }
}
async function turn(prompt) {
  send({ type: "system", subtype: "init", cwd: process.cwd(), session_id, model: "fixture-claude" });
  const calls = JSON.parse(/\\[\\[.*\\]\\]/s.exec(prompt)?.[0] ?? "[]");
  const replies = [];
  for (const [index, [tool_name, input]] of calls.entries()) {
    replies.push(own[tool_name] ? { behavior: tool_name, message: await own[tool_name](input) } : await new Promise((resolve) => {
      pending.set("p" + index, resolve);
      send({ type: "control_request", request_id: "p" + index, request: { subtype: "can_use_tool", tool_name, input } });
    }));
  }
  writeFileSync(".claude-decisions.json", JSON.stringify(replies.map(({ behavior, message }) => [behavior, message ?? ""])));
  send({ type: "assistant", message: { id: "m1", model: "fixture-claude", content: [{ type: "text", text: "done" }] }, session_id, parent_tool_use_id: null });
  send({ type: "result", subtype: "success", is_error: false, session_id, stop_reason: "end_turn", result: "done",
    usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { "fixture-claude": { contextWindow: 200000 } } });
}
`;

/** Scripted OpenAI-compatible provider: `script` holds `{ toolCalls: [[id, name, args]] }` or `{ content }` steps. */
async function provider(t) {
  const script = [];
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    requests.push(JSON.parse(raw));
    const step = script.shift() ?? { content: "Done." };
    await step.before?.();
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
 * `prepare` changes the project folder before the server starts. HOME is a private folder, so the developer's own Git
 * configuration cannot change a result; `userConfig` adds to the one the tests use. `open` names another folder below the
 * test's root to open as the project.
 */
export async function setup(t, { prepare, userConfig = "", trust = true, config = {}, open } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-git-safety-")));
  const [project, bin, state, home] = ["project", "bin", "state", "home"].map((name) => join(root, name));
  await Promise.all([project, bin, state, home].map((folder) => mkdir(folder)));
  await writeFile(join(home, ".gitconfig"),
    `[user]\n\tname = Pen Guin\n\temail = pen@example.invalid\n[init]\n\tdefaultBranch = main\n${userConfig.replaceAll("$HOME", home)}`);
  await writeFile(join(root, "claude.mjs"), CLAUDE);
  await writeFile(join(bin, "claude"), nodeLauncher(join(root, "claude.mjs")), { mode: 0o700 });
  const names = ["PATH", "HOME", "XDG_CONFIG_HOME", "PENGUIN_HOME", "PENGUIN_TRUST_PROJECT", "XDG_DATA_HOME", "GIT_CONFIG_GLOBAL"];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, HOME: home, PENGUIN_HOME: state, XDG_DATA_HOME: join(root, "data") });
  for (const name of ["PENGUIN_TRUST_PROJECT", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"]) delete process.env[name];
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  git(project, "init", "-q", "-b", "main");
  await writeFile(join(project, ".gitignore"), ".claude-decisions.json\n.hook-*\n.penguin/\n");
  await writeFile(join(project, "a.txt"), "one\n");
  git(project, "add", ".gitignore", "a.txt");
  git(project, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "first");
  await prepare?.({ project, home, root });

  const model = await provider(t);
  await writeFile(join(state, "penguin.json"),
    JSON.stringify({ version: 1, model: { provider: "openai-compatible", name: "fixture", baseUrl: model.baseUrl }, ...config }));
  const workspace = open ? join(root, open) : project;
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const request = async (path, method = "GET", body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const call = async (path, method, body) => {
    const reply = await request(path, method, body);
    assert.ok(reply.status < 400, `${method ?? "GET"} ${path}: ${JSON.stringify(reply.body).slice(0, 400)}`);
    return reply.body;
  };
  if (trust) await call("/api/trust", "PATCH", { path: workspace, trusted: true, confirm: true });
  const { projectId } = await call("/api/bootstrap");

  /** One turn. `answer(card)` decides each approval; returns the cards, all events and the tool results by call ID. */
  const run = async (input, answer = () => true) => {
    const cards = [];
    const events = [];
    const before = model.requests.length;
    const response = await fetch(origin + "/api/run", { method: "POST", headers, body: JSON.stringify({ projectId, ...input }) });
    assert.equal(response.status, 200, await (response.ok ? "" : response.text()));
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const event = JSON.parse(line);
        events.push(event);
        if (event.type !== "approval") continue;
        cards.push(event.data);
        await call("/api/approval", "POST", { id: event.data.id, allow: await answer(event.data, cards.length - 1) });
      }
    }
    const results = {};
    for (const { messages } of model.requests.slice(before)) {
      for (const message of messages) if (message.role === "tool") results[message.tool_call_id] = message.content;
    }
    return { cards, events, results, sessionId: events.find(({ type }) => type === "session")?.data };
  };
  return { root, project, home, state, projectId, origin, headers, model, request, call, run };
}
