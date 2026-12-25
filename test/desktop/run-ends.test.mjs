// The end of a run as the app reports it live, as the chat keeps it and as the app shows it after a restart or a crash.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startDesktop } from "../../dist/desktop/server.mjs";
import { chatRunEnd } from "../../src/application/runEnds.ts";
import { main } from "../../src/cli.ts";
import { runRuntimeChat } from "../../src/desktop/runtime-chat.ts";
import { defineRuntime } from "../../src/runtime/agent.ts";
import { listSessions, loadSession } from "../../src/sessions/index.ts";

const KEY = "sk-invented0123456789abcdef";

/** A model that answers by the last user message: CONTEXT and KEY are refused, the first SLOW never ends, everything else gets an answer. */
async function setup(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "penguin-run-ends-")));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  await Promise.all([mkdir(home), mkdir(project)]);
  let slow;
  const waiting = new Promise((resolve) => { slow = resolve; });
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const asked = JSON.parse(raw).messages.findLast(({ role }) => role === "user").content;
    if (asked.includes("CONTEXT")) {
      return response.writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length is 1000 tokens" } }));
    }
    if (asked.includes("KEY")) {
      return response.writeHead(401, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { code: "invalid_api_key", message: `Incorrect API key provided: ${KEY}.` } }));
    }
    if (asked.includes("SLOW") && !slow.asked) {
      slow.asked = true;
      return slow();
    }
    response.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ choices: [{ message: { content: "Done." }, finish_reason: "stop" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await writeFile(path.join(home, "penguin.json"), JSON.stringify({ version: 1,
    model: { provider: "openai-compatible", name: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1` } }));
  return { home, project, waiting };
}

function client(url) {
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = (route, method = "GET", body) => fetch(origin + route, { method, headers, body: body && JSON.stringify(body) });
  return {
    call,
    async run(prompt, session) {
      const events = (await (await call("/api/run", "POST", { prompt, session })).text()).trim().split("\n").map((line) => JSON.parse(line));
      return { finished: events.at(-1).data, error: events.find(({ type }) => type === "error")?.data, session: events.find(({ type }) => type === "session").data };
    },
    /** What the opened chat and its row in the list say. */
    async saved(id) {
      const [chat, page] = await Promise.all([`/api/sessions/${id}`, "/api/threads"].map(async (route) => (await call(route)).json()));
      return [chat.runEnd, page.items.find((item) => item.id === id).runEnd];
    },
  };
}

async function desktop(t, project) {
  const { url, server } = await startDesktop({ cwd: project });
  const close = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  t.after(close);
  return { ...client(url), close };
}

/** The app in a process of its own, so that it can really be killed. */
async function separateDesktop(t, home, project) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { startDesktop } from ${JSON.stringify(new URL("../../dist/desktop/server.mjs", import.meta.url).href)};
    console.log((await startDesktop({ cwd: ${JSON.stringify(project)} })).url);`],
  { env: { ...process.env, PENGUIN_HOME: home }, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  const [line] = await once(child.stdout, "data");
  return { ...client(String(line).trim()), async kill() {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  } };
}

test("a restart shows the end and the reason of the run before it", { timeout: 30_000 }, async (t) => {
  const { home, project } = await setup(t);
  const first = await desktop(t, project);
  const good = await first.run("Hello");
  assert.deepEqual(good.finished, { code: 0, stopped: false });
  const full = await first.run("CONTEXT");
  const { end } = full.finished;
  assert.deepEqual({ ...end, error: undefined }, { state: "failed", reason: "context", error: undefined,
    limit: { kind: "context", source: "provider", continuable: false } });
  assert.match(end.error, /context/);
  await first.close();

  const second = await desktop(t, project);
  assert.deepEqual(await second.saved(good.session), [{ state: "completed" }, { state: "completed" }]);
  assert.deepEqual(await second.saved(full.session), [end, { state: "failed", reason: "context" }]);
  // The field that older versions read is unchanged.
  const { events } = await loadSession({ id: full.session, penguinHome: home });
  assert.equal(events.findLast((event) => event.runtimeState).runtimeState, "failed");
  // The next good turn replaces it.
  await second.run("Hello again", full.session);
  assert.deepEqual(await second.saved(full.session), [{ state: "completed" }, { state: "completed" }]);
});

test("a rejected key keeps its reason over a restart, and neither the key nor the response body is kept", { timeout: 30_000 }, async (t) => {
  const { home, project } = await setup(t);
  const first = await desktop(t, project);
  const { finished: { end }, error, session } = await first.run("KEY");
  assert.deepEqual(end, { state: "failed", reason: "error", failure: { kind: "key" },
    error: "Provider returned HTTP 401: Incorrect API key provided: [REDACTED]." });
  assert.equal(error, "The provider rejected the API key. Check the key under Models & Providers, then retry.");
  await first.close();

  const second = await desktop(t, project);
  assert.deepEqual(await second.saved(session), [end, { state: "failed", reason: "error" }]);
  const file = await readFile(path.join(home, "sessions", `${session}.jsonl`), "utf8");
  assert.doesNotMatch(file, new RegExp(`${KEY}|invalid_api_key`));
});

test("a run that was killed is interrupted, and one that another process still works on is not", { timeout: 30_000 }, async (t) => {
  const { home, project, waiting } = await setup(t);
  const other = await separateDesktop(t, home, project);
  const { session } = await other.run("Hello");
  const cut = other.call("/api/run", "POST", { prompt: "SLOW", session }).then((response) => response.text()).catch(() => undefined);
  await waiting;
  const here = await desktop(t, project);
  assert.deepEqual(await here.saved(session), [undefined, undefined]);

  await other.kill();
  await cut;
  assert.deepEqual(await here.saved(session), [{ state: "interrupted" }, { state: "interrupted" }]);
  // Continuing without a new message is a run of its own.
  assert.deepEqual((await here.run("/continue", session)).finished.stopped, false);
});

test("a run of the plain terminal records its end too", { timeout: 30_000 }, async (t) => {
  const { home, project } = await setup(t);
  const quiet = { write: () => true };
  const run = (...args) => main({ argv: ["run", "--json", `--cwd=${project}`, ...args], penguinHome: home, env: { ...process.env, HOME: home },
    stdout: quiet, stderr: quiet });
  assert.equal(await run("--", "Hello"), 0);
  const [{ id }] = await listSessions({ penguinHome: home });
  const end = async () => chatRunEnd(home, await loadSession({ id, penguinHome: home }));
  assert.deepEqual(await end(), { state: "completed" });
  assert.equal(await run(`--session=${id}`, "--", "CONTEXT"), 1);
  assert.equal((await end()).reason, "context");
});

test("every external runtime leaves the same end in the chat that it reports live", async (t) => {
  const { home, project } = await setup(t);
  const terminals = [
    [{ state: "completed", code: 0 }, { state: "completed" }],
    [{ state: "cancelled", code: 0 }, { state: "cancelled" }],
    [{ state: "failed", code: 1, error: "Usage limit reached. It resets at 14:00." },
      { state: "failed", reason: "error", error: "Usage limit reached. It resets at 14:00." }],
    [{ state: "failed", code: 1, error: 'unexpected status 401 Unauthorized: {"error":{"message":"Session expired","code":"x"}}' },
      { state: "failed", reason: "error", error: "unexpected status 401 Unauthorized: Session expired" }],
    ...[["max-turns", "turns", true], ["truncated", "output", true], [undefined, "context", false]].map(([stopReason, kind, continuable]) => {
      const limit = { kind, source: "provider", continuable };
      return [{ state: "failed", code: 1, stopReason, limit }, { state: "failed", reason: kind, limit }];
    }),
  ];
  for (const [id, label] of [["codex", "Codex"], ["claude", "Claude Code"], ["opencode", "OpenCode"], ["antigravity", "Antigravity"]]) {
    for (const [terminal, end] of terminals) {
      let session;
      const during = [];
      const runtime = defineRuntime({ id, label, session: "vendor", modelSource: "catalog", mcp: "vendor", steering: false, steeringMode: null,
        capabilities: {}, features: {}, async models() { return []; },
        async run(turn) {
          await turn.onThread("thread");
          await turn.onTurnId?.("turn");
          during.push(await chatRunEnd(home, await loadSession({ id: session, penguinHome: home })));
          turn.onEvent({ type: "text", delta: "Working" });
          return terminal;
        } });
      const result = await runRuntimeChat({ runtime, prompt: "Go", workspace: project, penguinHome: home, projectId: "project", trusted: async () => true,
        attachments: [], messageAttachments: [], mcpServers: [], secrets: [], policy: "read-only", signal: new AbortController().signal,
        responseId: (turn) => `run:${turn}`, claimSession: async (claimed) => { session = claimed; }, send() {}, canEdit: async () => false,
        approve: async () => false, interact: async () => ({ allow: false }) });
      assert.deepEqual(result.end, end, `${id} live`);
      const saved = await loadSession({ id: session, penguinHome: home });
      assert.deepEqual(await chatRunEnd(home, saved), end, `${id} reopened`);
      assert.equal(saved.events.findLast((event) => event.runtimeState).runtimeState, terminal.state, `${id} for older versions`);
      // Nothing held the chat in this test, so a run without an end reads as cut off.
      assert.deepEqual(during, [{ state: "interrupted" }]);
    }
  }
});
