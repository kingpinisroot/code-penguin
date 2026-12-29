// Project trust on its way to an external runtime: every request that starts a CLI in a project folder has to pass the
// project's current trust. A fake `claude` records its arguments; `--setting-sources user` marks an untrusted start.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { createRunTools } from "../../src/desktop/runs-api-tools.ts";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

const peer = fileURLToPath(new URL("../runtime/claude-peer.mjs", import.meta.url));

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-runtime-trust-")));
  const [workspace, bin, state] = ["project", "bin", "state"].map((name) => join(root, name));
  await Promise.all([workspace, bin, state].map((folder) => mkdir(folder)));
  await writeFile(join(bin, "claude"), nodeLauncher(peer), { mode: 0o700 });
  await writeFile(join(bin, "muse"), nodeLauncher(fileURLToPath(new URL("../runtime/muse-peer.mjs", import.meta.url))), { mode: 0o700 });
  const saved = Object.fromEntries(["PATH", "PENGUIN_HOME", "PENGUIN_TRUST_PROJECT", "XDG_DATA_HOME"].map((name) => [name, process.env[name]]));
  Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, PENGUIN_HOME: state, XDG_DATA_HOME: join(root, "data") });
  delete process.env.PENGUIN_TRUST_PROJECT;
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Penguin Test", "-c", "user.email=penguin@example.invalid", ...args],
    { cwd: workspace, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  await writeFile(join(workspace, ".gitignore"), ".claude-*\n");
  await writeFile(join(workspace, "a.txt"), "one\n");
  git("add", ".gitignore", "a.txt");
  git("commit", "-q", "-m", "first");

  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const call = async (path, method = "GET", body, expected = 200) => {
    const response = await fetch(origin + path, {
      method, headers: { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text.slice(0, 300)}`);
    return text;
  };
  const json = async (...args) => JSON.parse(await call(...args));
  const { projectId } = await json("/api/bootstrap");
  let seen = 0;
  return {
    workspace, projectId, call, json,
    models: () => call(`/api/runtimes/claude/models?projectId=${projectId}`),
    /** One chat turn; returns the chat's ID. */
    async send(input) {
      const events = (await call("/api/run", "POST", { projectId, runtime: "claude", prompt: "start", permissionPreset: "read-only", ...input }))
        .trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(events.at(-1).data.code, 0, JSON.stringify(events.slice(-3)));
      return events.find(({ type }) => type === "session").data;
    },
    trust: (trusted) => call("/api/trust", "PATCH", { path: workspace, trusted, confirm: true }),
    /** Whether each new CLI start in `folder` loaded the project's own settings. */
    async starts(folder = workspace, from = seen) {
      const launches = (await readFile(join(folder, ".claude-peer.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line).args);
      if (folder === workspace) seen = launches.length;
      return launches.slice(from).map((args) => !args.includes("--setting-sources"));
    },
  };
}

test("model list, turns, runtime switch and AI review use the project's current trust", { timeout: 60_000 }, async (t) => {
  const { workspace, projectId, json, call, models, send, trust, starts } = await setup(t);
  await writeFile(join(workspace, "a.txt"), "two\n");
  /** Each way a CLI starts in the project, except the model list, whose answer is cached per trust. */
  const everyCaller = async (chat) => {
    const session = await send(chat ? { session: chat } : {});
    const { fingerprint } = await json(`/api/git/changes?projectId=${projectId}`);
    await call("/api/review/run", "POST", { projectId, session, fingerprint });
    const other = await json("/api/sessions", "POST", { projectId }, 201);
    await call(`/api/sessions/${other.id}/runtime`, "POST", { runtime: "claude", permissionPreset: "read-only" });
    return session;
  };
  await models();
  const session = await everyCaller();
  assert.deepEqual(await starts(), [false, false, false, false], "an untrusted project is never loaded");

  await trust(true);
  await models();
  await everyCaller(session);
  assert.deepEqual(await starts(), [true, true, true, true], "granting trust counts from the next model list and turn");

  await trust(false);
  await send({ session });
  assert.deepEqual(await starts(), [false], "revoking trust counts from the next turn");

  process.env.PENGUIN_TRUST_PROJECT = "1";
  await send({ session });
  assert.deepEqual(await starts(), [true], "the environment override counts here too");
});

test("untrusted Muse chats skip orchestrator setup and loopback registration", async () => {
  const run = {
    ctx: { assertReviewed: async () => false, orchestrators: { register: () => assert.fail("unexpected registration") } },
    plan: { isChatRun: true, runtime: { id: "muse", mcp: "shared-https" }, turn: { policy: "workspace-write" } },
    signal: new AbortController().signal,
  };
  const tools = createRunTools(run);
  assert.deepEqual(await tools.open({}, { forms: () => [] }), {});
  assert.equal(run.orchestrator, undefined);
  await tools.close();
});

test("untrusted Muse turns keep their workspace shell and never promise Penguin's replacement", async (t) => {
  const { workspace, send, trust } = await setup(t);
  const turn = { runtime: "muse", permissionPreset: "workspace-write" };
  const session = await send(turn);
  await trust(true);
  await send({ ...turn, session });
  await trust(false);
  await send({ ...turn, session });
  const log = (await readFile(join(workspace, ".muse-peer.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const starts = log.filter(({ args }) => args && !args.includes("--no-session-log")).map(({ args }) => args);
  assert.deepEqual(starts.map((args) => args.includes("--trust-workspace")), [false, true, false]);
  const prompts = log.filter(({ method }) => method === "session/prompt").map(({ params }) => JSON.stringify(params.prompt));
  for (const i of [0, 2]) {
    assert.deepEqual(starts[i], ["acp"]);
    assert.doesNotMatch(prompts[i], /your built-in shell is turned off|Delegation is available/);
  }
  assert.match(prompts[1], /Delegation is available/);
  assert.equal(starts[1].includes("--disable-shell"), prompts[1].includes("your built-in shell is turned off"));
});

test("a chat in its own worktree follows the trust of its project", { timeout: 60_000 }, async (t) => {
  const { projectId, json, send, trust, starts } = await setup(t);
  await trust(true);
  const chat = await json("/api/sessions", "POST", { projectId, worktree: true }, 201);
  await send({ session: chat.id });
  await trust(false);
  await send({ session: chat.id });
  assert.deepEqual(await starts(chat.workspace, 0), [true, false]);
});
