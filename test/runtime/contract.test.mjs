import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { runtimes } from "../../src/runtime/registry.ts";
import { codexRequest } from "../../src/runtime/codex-interactions.ts";
import { runRuntimeChat } from "../../src/desktop/runtime-chat.ts";
import { loadSession } from "../../src/sessions/index.ts";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

test("every adapter shares the turn contract", { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-contract-"));
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(cwd)]);
  const old = process.env.PATH;
  t.after(async () => { process.env.PATH = old; await rm(root, { force: true, recursive: true }); });
  const peer = fileURLToPath(new URL("./peer.mjs", import.meta.url));
  const claudePeer = fileURLToPath(new URL("./claude-peer.mjs", import.meta.url));
  // Every external CLI is a fixture: the real installations are never started.
  for (const exe of ["codex", "agy", "opencode", "claude", "muse"]) {
    await writeFile(join(root, exe), nodeLauncher(exe === "claude" ? claudePeer : peer), { mode: 0o700 });
  }
  process.env.PATH = root + ":" + old;
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const prompt = JSON.parse(body).messages.at(-1).content;
    if (prompt === "fail") { res.writeHead(400).end("failed"); return; }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const delta of [{ reasoning_content: "thinking" }, { content: "answer" }]) {
      res.write("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n");
    }
    if (prompt !== "wait") res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  await writeFile(join(home, "penguin.json"), JSON.stringify({ model: { name: "fixture",
    provider: "openai-compatible", baseUrl: `http://127.0.0.1:${provider.address().port}/v1` } }));
  for (const runtime of Object.values(runtimes)) await t.test(runtime.id, async () => {
    let threadId;
    async function run(prompt, extra = {}) {
      const events = [];
      const controller = new AbortController();
      const result = await runtime.run({
        cwd, prompt, native: { penguinHome: home }, threadId, policy: "workspace-write", attachments: [],
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]), onSteer() {}, approve: async () => false, canEdit: async () => false,
        async onThread(id) { assert.ok(id); if (threadId) assert.equal(id, threadId); threadId = id; },
        onEvent(event) {
          events.push(event);
          if (event.type === "text" && prompt === "wait") controller.abort();
        }, ...extra,
      });
      assert.deepEqual(events.filter(({ type }) => type === "terminal"), [{ type: "terminal", result }]);
      assert.equal(events.at(-1).type, "terminal");
      return { result, events };
    }
    for (const prompt of ["start", "resume"]) {
      const { result, events } = await run(prompt);
      assert.equal(result.state, "completed", result.error);
      assert.ok(threadId);
      assert.deepEqual(events.find(({ type }) => type === "session").session, { runtime: runtime.id, threadId });
      assert.equal(events.filter(({ type }) => type === "start").length, 1);
      assert.equal(events.filter(({ type }) => type === "text").map(({ delta }) => delta).join(""), "answer");
      assert.ok(events.some(({ type, delta }) => type === "reasoning" && delta === "thinking"));
      const usage = events.find(({ type }) => type === "usage").metadata;
      assert.ok(usage.contextTokens > 0);
      if (runtime.id === "codex" || runtime.id === "claude") {
        assert.equal(usage.usage.reported.cachedInputTokens, 4);
        assert.equal(usage.usage.reported.reasoningOutputTokens, 2);
      }
      if (runtime.id === "claude") {
        assert.equal(usage.usage.reported.cacheCreationInputTokens, 2);
        assert.equal(usage.contextWindow, 200000);
        assert.equal(usage.contextTokens, 16);
      }
    }
    const stopped = await run("wait");
    assert.deepEqual(stopped.result, { state: "cancelled", code: 0 });
    const failed = await run("fail");
    assert.equal(failed.result.state, "failed");
    if (runtime.id === "codex") {
      assert.match(failed.result.error, /fixture error token=\[redacted\]/);
      const active = await run("skill", { skills: [{ name: "fixture", instructions: "skill contents" }] });
      assert.ok(active.events.some(({ delta }) => delta?.includes("skill contents")));
      const interactive = await run("interactive", { interact: async ({ kind }) => kind === "input"
        ? { allow: true, answers: { q: ["blue"], unexpected: ["ignored"] } } : { allow: true, content: { yes: true } } });
      assert.equal(interactive.result.state, "completed", interactive.result.error);
    }
    if (runtime.id === "antigravity") {
      // Restricted sessions never persist a vendor grant, even if the user would.
      const prompts = [];
      const interact = async (request) => { prompts.push(request); return { allow: true, remember: true }; };
      assert.equal((await run("always", { interact })).result.state, "completed");
      assert.equal((await run("always", { policy: "read-only", interact })).result.state, "completed");
      // Full Access selects allow_always without a further prompt.
      const remembered = await run("remember", { policy: "full-access", interact });
      assert.equal(remembered.result.state, "completed");
      assert.equal(prompts.length, 0);
      assert.equal((await readFile(join(cwd, "closed"), "utf8")).trim().split("\n").length, 7);
    }
    if (runtime.session === "vendor") {
      const disconnected = await run("disconnect");
      assert.equal(disconnected.result.state, "failed");
      assert.match(disconnected.result.error, /fixture disconnected/);
      assert.doesNotMatch(disconnected.result.error, /private-diagnostic/);
      assert.ok(disconnected.result.error.length < 1500);
    }
  });
});

test("Codex scoped grants reject root, deny paths, stale turns, broad entries and read-only writes", async () => {
  const seen = [];
  const turn = { cwd: "/project", policy: "workspace-write", signal: new AbortController().signal,
    approve: async (request) => { seen.push(request); return true; }, canEdit: async (file) => file !== "/project/private",
    onEvent: (event) => seen.push(event) };
  const request = (fileSystem, active = true) => codexRequest(turn, "item/permissions/requestApproval",
    { permissions: { fileSystem } }, active, new Map());
  const safe = { read: null, write: ["/project/docs"] };
  assert.deepEqual(await request(safe), { scope: "turn", permissions: { fileSystem: safe } });
  for (const fs of [{ write: ["/"] }, { write: ["/project/private"] }, { read: ["/project/../outside"] },
    { entries: [{ path: { type: "special", value: "root" }, access: "write" }] }]) {
    assert.deepEqual((await request(fs)).permissions, {});
  }
  assert.deepEqual((await request(safe, false)).permissions, {});
  const guarded = codexRequest({ ...turn, canEdit: async (file, access = "write") => access === "read" || !file.includes("/.git") },
    "item/permissions/requestApproval", { permissions: { fileSystem: { read: ["/project/.git"], write: ["/project/.git/hooks"] } } }, true, new Map());
  assert.deepEqual((await guarded).permissions, {}, "Git metadata may be read, never granted for writing");
  turn.policy = "read-only";
  assert.deepEqual((await request(safe)).permissions, {});
  assert.equal(seen.length, 1);
  const command = () => codexRequest(turn, "item/commandExecution/requestApproval", { command: "pwd", cwd: "/project" }, true, new Map());
  assert.equal((await command()).decision, "decline");
  assert.equal(seen.at(-1).status, "declined");
  turn.policy = "full-access";
  const before = seen.length;
  assert.equal((await command()).decision, "accept");
  assert.equal(seen.length, before, "Full Access accepts the command without a prompt");
});

test("Codex approvals under Full Access accept validated requests without prompting", async () => {
  const approvals = [];
  const turn = { cwd: "/project", policy: "full-access", signal: new AbortController().signal,
    approve: async (request) => { approvals.push(request); return false; }, canEdit: async () => false,
    onEvent: () => {} };
  const files = new Map([["edit", ["/elsewhere/a.txt"]]]);
  const call = (method, params, active = true) => codexRequest(turn, method, params, active, files);
  const command = (params, active) => call("item/commandExecution/requestApproval", { command: "rm -rf build", cwd: "/tmp", ...params }, active);
  assert.equal((await command({})).decision, "accept");
  assert.equal((await command({ cwd: undefined })).decision, "accept");
  for (const params of [{ command: " " }, { environmentId: "remote" }, { grantRoot: "/" }, { cwd: "relative" }]) {
    assert.equal((await command(params)).decision, "decline", JSON.stringify(params));
  }
  assert.equal((await command({}, false)).decision, "decline");
  const fileChange = (params, active) => call("item/fileChange/requestApproval", { itemId: "edit", ...params }, active);
  assert.equal((await fileChange({})).decision, "accept");
  assert.equal((await fileChange({ grantRoot: "/" })).decision, "decline");
  assert.equal((await fileChange({ itemId: "unknown" })).decision, "decline");
  assert.equal((await fileChange({}, false)).decision, "decline");
  const grant = (params, active) => call("item/permissions/requestApproval", params, active);
  const fileSystem = { read: ["/etc/hosts"], write: ["/elsewhere"] };
  assert.deepEqual(await grant({ permissions: { fileSystem, network: { enabled: true } } }),
    { permissions: { network: { enabled: true }, fileSystem }, scope: "turn" });
  for (const params of [{ permissions: { fileSystem }, environmentId: "remote" }, { permissions: { fileSystem }, grantRoot: "/" },
    { permissions: { fileSystem }, cwd: "/other" }, { permissions: { fileSystem: { write: ["/project/../x"] } } },
    { permissions: { fileSystem: { write: Array.from({ length: 65 }, (_, index) => `/f${index}`) } } }, { permissions: {} }]) {
    assert.deepEqual(await grant(params), { permissions: {}, scope: "turn" }, JSON.stringify(params));
  }
  assert.deepEqual(await grant({ permissions: { fileSystem } }, false), { permissions: {}, scope: "turn" });
  const aborted = new AbortController();
  aborted.abort();
  turn.signal = aborted.signal;
  assert.equal((await command({})).decision, "decline");
  assert.equal((await fileChange({})).decision, "decline");
  assert.equal(approvals.length, 0);

  // Restricted policies keep prompting exactly as before.
  turn.signal = new AbortController().signal;
  turn.policy = "workspace-write";
  turn.canEdit = async () => true;
  files.set("inside", ["/project/a.txt"]);
  assert.equal((await fileChange({ itemId: "inside" })).decision, "decline");
  assert.equal(approvals.at(-1).tool, "Codex file changes");
  assert.deepEqual(await grant({ permissions: { fileSystem: { read: null, write: ["/project/docs"] } } }),
    { permissions: {}, scope: "turn" });
  assert.equal(approvals.at(-1).tool, "Codex permissions");
  assert.equal((await command({ cwd: "/project" })).decision, "decline");
  assert.equal(approvals.length, 2);
});

test("large text and reasoning are complete live and explicitly bounded in the session", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-mirror-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const events = [];
  const answer = "a".repeat(60000);
  const reasoning = "r".repeat(30000);
  const runtime = { ...runtimes.codex, async run(turn) {
    await turn.onThread("fixture");
    turn.onEvent({ type: "text", delta: answer });
    turn.onEvent({ type: "reasoning", delta: reasoning });
    return { state: "completed", code: 0 };
  } };
  await runRuntimeChat({ runtime, prompt: "long", workspace: root, penguinHome: root, projectId: "project",
    attachments: [], messageAttachments: [], signal: new AbortController().signal, claimSession: async () => {},
    responseId: () => "id", send: (type, data) => events.push({ type, data }) });
  const get = (name) => events.find(({ type }) => type === name).data;
  assert.equal(get("message_delta").text, answer);
  assert.equal(get("message_reasoning").text, reasoning);
  assert.equal(events.find(({ type, data }) => type === "message" && data.role === "assistant").data.reasoning, reasoning);
  const session = await loadSession({ penguinHome: root, id: get("session") });
  const saved = session.events.find(({ type }) => type === "assistant");
  assert.equal(saved.content, answer);
  assert.match(saved.reasoning, /reasoning truncated/);
  assert.ok(Buffer.byteLength(JSON.stringify(saved)) <= 65536);
});

test("run_status withholds dynamic secret prefixes truncated at target length", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-status-scrub-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const events = [];
  const secret = "SECRET-DYNAMIC-TOKEN-9999";
  const prefix = `${"d/".repeat(55)}SECRET-DYN`; // 120-char target ending mid-secret
  const runtime = { ...runtimes.codex, async run(turn) {
    await turn.onThread("fixture");
    turn.onEvent({ type: "status", status: { phase: "tool_args", attempt: 1, maxAttempts: 1, toolName: "writeFile", target: prefix, bytes: 1024 } });
    return { state: "completed", code: 0 };
  } };
  await runRuntimeChat({ runtime, prompt: "status", workspace: root, penguinHome: root, projectId: "project",
    secrets: [secret], attachments: [], messageAttachments: [], signal: new AbortController().signal, claimSession: async () => {},
    responseId: () => "id", send: (type, data) => events.push({ type, data }) });
  const status = events.find(({ type }) => type === "run_status").data;
  assert.equal(status.target, "d/".repeat(55));
  assert.doesNotMatch(JSON.stringify(status), /SECRET-DYN/);
});

test("run_status keeps its field names and phase when a secret starts with their last letter", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-status-fields-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const events = [];
  const status = { phase: "retry", attempt: 1, maxAttempts: 3, delayMs: 500, message: "Provider returned HTTP 503" };
  const runtime = { ...runtimes.codex, async run(turn) {
    await turn.onThread("fixture");
    turn.onEvent({ type: "status", status });
    return { state: "completed", code: 0 };
  } };
  // "retry" ends like the first secret starts, "phase" and "message" like the second.
  await runRuntimeChat({ runtime, prompt: "status", workspace: root, penguinHome: root, projectId: "project",
    secrets: ["y-secret-token-1234", "e-secret-token-5678"], attachments: [], messageAttachments: [], signal: new AbortController().signal,
    claimSession: async () => {}, responseId: () => "id", send: (type, data) => events.push({ type, data }) });
  assert.deepEqual(events.find(({ type }) => type === "run_status").data, status);
});
