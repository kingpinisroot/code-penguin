import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { nodeLauncher } from "../fixtures/childProcess.mjs";
import { MUSE_EFFORTS, MUSE_SIGN_IN, museModels, museProfile, museRuntime, resetMuseModelCache } from "../../src/runtime/muse.ts";
import { runtimes } from "../../src/runtime/registry.ts";
import { runtimeEnvironment } from "../../src/runtime/rpc.ts";

test("Muse Code uses vendor sessions, a shared ACP catalog and opt-in configured skills", () => {
  assert.equal(runtimes.muse, museRuntime);
  const { id, label, command, loginCommand, session, modelSource, mcp, steering, steeringMode, features, capabilities } = museRuntime;
  assert.deepEqual([id, label, command, loginCommand, session, modelSource, mcp, steering, steeringMode],
    ["muse", "Muse Code", "muse", "muse login", "vendor", "catalog", "shared-https", false, null]);
  assert.deepEqual(features, { requiresWorkspace: true, localTools: false, commands: false, regenerate: false });
  assert.equal(capabilities({ type: "skill", origin: "configured" }), "opt-in");
  assert.equal(capabilities({ type: "mcp", supportedRuntimes: ["muse"] }), "default");
  assert.equal(capabilities({ type: "mcp", supportedRuntimes: ["opencode"] }), "unsupported");
});

test("Muse flags enforce the policy, require explicit trust and accept only known effort values", () => {
  const args = museProfile.args;
  assert.deepEqual(args("read-only"), ["acp", "--disable-write", "--disable-shell"]);
  assert.deepEqual(args("workspace-write", { trusted: false }), ["acp"]);
  assert.deepEqual(args("workspace-write", { trusted: true, penguinShell: true }), ["acp", "--disable-shell", "--trust-workspace"]);
  assert.deepEqual(args("full-access", { trusted: false, penguinShell: true }), ["acp", "--disable-sandbox"]);
  assert.deepEqual(args("full-access", { trusted: true }), ["acp", "--disable-sandbox", "--trust-workspace"]);
  for (const effort of MUSE_EFFORTS) {
    assert.deepEqual(args("workspace-write", { selection: { effort } }), ["acp", "-c", `reasoning_effort="${effort}"`]);
  }
  for (const effort of ["default", "LOW", "low ", "low\"\nfoo=true", "--disable-sandbox", "", undefined]) {
    assert.deepEqual(args("workspace-write", { trusted: "true", selection: { effort } }), ["acp"]);
  }
  assert.deepEqual(args("workspace-write", { selection: { model: "muse-spark-1.2", effort: "max" } }), ["acp"]);
  for (const [policy, allowed] of [["read-only", ["read", "search", "think"]],
    ["workspace-write", ["read", "search", "think", "edit", "delete", "move"]], ["full-access", []]]) {
    for (const kind of ["read", "search", "think", "edit", "delete", "move", "execute", "fetch", "other"]) {
      assert.equal(museProfile.autoAllow(policy, kind), allowed.includes(kind), `${policy}: ${kind}`);
    }
  }
});

test("Muse gets only its vendor variables and never auto-updates or prompts for login", (t) => {
  const vars = ["META_API_KEY", "MUSE_AUTH_PATH", "MUSE_LOGIN", "MUSE_NO_AUTO_UPDATE", "MUSE_OTHER", "OPENAI_API_KEY", "AWS_REGION"];
  for (const name of vars) {
    const before = process.env[name];
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
    process.env[name] = "fixture";
  }
  assert.deepEqual(museProfile.env(), { MUSE_NO_AUTO_UPDATE: "1", MUSE_LOGIN: "0" });
  assert.deepEqual(vars.filter((name) => name in runtimeEnvironment("muse")), ["META_API_KEY", "MUSE_AUTH_PATH"]);
  for (const runtime of ["codex", "claude", "antigravity", "opencode"]) {
    assert.equal(runtimeEnvironment(runtime).META_API_KEY, undefined);
    assert.equal(runtimeEnvironment(runtime).MUSE_AUTH_PATH, undefined);
  }
});

async function setup(t) {
  const cwd = await mkdtemp(join(tmpdir(), "penguin-muse-"));
  const before = process.env.PATH;
  t.after(async () => {
    process.env.PATH = before;
    resetMuseModelCache();
    await rm(cwd, { force: true, recursive: true });
  });
  await writeFile(join(cwd, "muse"), nodeLauncher(fileURLToPath(new URL("./muse-peer.mjs", import.meta.url))), { mode: 0o700 });
  process.env.PATH = cwd;
  const events = [];
  const approvals = [];
  return {
    cwd, events, approvals,
    log: async () => (await readFile(join(cwd, ".muse-peer.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)),
    run: (extra) => museRuntime.run({ cwd, trusted: true, policy: "workspace-write", prompt: "hello", attachments: [],
      signal: AbortSignal.timeout(8000), canEdit: async () => true, onSteer() {}, async onThread(id) { assert.equal(id, "muse-session"); },
      onEvent: (event) => events.push(event), approve: async (request) => { approvals.push(request); return false; }, ...extra }),
  };
}

test("Muse catalog gates untrusted folders, shares memory-only probes, preserves advertised efforts and retries failures", async (t) => {
  const { cwd, log } = await setup(t);
  const list = () => museRuntime.models(cwd, { trusted: true });
  assert.deepEqual(await museRuntime.models(cwd, { trusted: false }), []);
  const [models] = await Promise.all([list(), list()]);
  assert.deepEqual(await list(), models);
  assert.deepEqual(models.map(({ efforts }) => efforts), [MUSE_EFFORTS, MUSE_EFFORTS.slice(0, -1), MUSE_EFFORTS]);
  const entries = await log();
  assert.deepEqual(entries[0], { args: ["acp", "--no-session-log", "--disable-write", "--disable-shell"], update: "1", login: "0" });
  assert.deepEqual(entries.slice(1).map(({ method }) => method), ["initialize", "session/new", "session/close"]);
  assert.deepEqual(entries[2].params, { cwd, mcpServers: [] });
  const config = { model: models[1].id, models, effort: "low", efforts: [{ id: "low", name: "Low" }] };
  assert.deepEqual(museModels(config)[1].efforts, ["low"]);
  assert.deepEqual((await museRuntime.models(cwd, { trusted: true, configuration: config }))[1].efforts, ["low"]);
  assert.deepEqual(await museRuntime.models(cwd, { trusted: false }), []);
  resetMuseModelCache();
  await writeFile(join(cwd, "signed-out"), "");
  await assert.rejects(list(), { message: MUSE_SIGN_IN });
  await rm(join(cwd, "signed-out"));
  assert.deepEqual(await list(), models);
});

test("Muse sends MCP servers, uses launch effort without thought_level, and checks ACP permissions", async (t) => {
  const { run, log, approvals, events } = await setup(t);
  const shared = { type: "http", name: "docs", url: "https://example.test", headers: [] };
  const orchestratorMcp = { name: "penguin_orchestrator", url: "http://127.0.0.1:9/mcp", token: "fixture", toolNames: ["shell"] };
  const result = await run({ prompt: "permissions", selection: { model: "muse-ember-1.1", effort: "low" }, mcpServers: [shared], orchestratorMcp });
  assert.equal(result.state, "completed", result.error);
  const entries = await log();
  assert.deepEqual(entries[0].args, ["acp", "--disable-shell", "--trust-workspace", "-c", 'reasoning_effort="low"']);
  assert.deepEqual(entries.find(({ method }) => method === "session/new").params.mcpServers,
    [shared, { type: "http", name: orchestratorMcp.name, url: orchestratorMcp.url, headers: [{ name: "Authorization", value: "Bearer fixture" }] }]);
  assert.deepEqual(entries.filter(({ method }) => method === "session/set_config_option").map(({ params }) => params.value),
    ["promptUnmatched", "muse-ember-1.1"]);
  assert.deepEqual(entries.filter(({ result }) => result?.outcome).sort((a, b) => a.id.localeCompare(b.id))
    .map(({ result: { outcome } }) => outcome.optionId ?? outcome.outcome), ["allow", "allow", "deny", "deny", "cancelled", "allow", "deny"]);
  assert.deepEqual(approvals.map(({ args }) => args.kind).sort(), ["fetch", "other"]);
  assert.equal(events.find(({ details }) => details?.kind === "mcpToolCall")?.details.tool, "shell");
});

test("revoked trust drops a previously attached Penguin shell before a follow-up starts", async (t) => {
  const { run, log } = await setup(t);
  const result = await run({ trusted: false, threadId: "muse-session", orchestratorMcp: {
    name: "penguin_orchestrator", url: "http://127.0.0.1:9/mcp", token: "fixture", toolNames: ["shell"] } });
  assert.equal(result.state, "completed", result.error);
  const entries = await log();
  assert.deepEqual(entries[0].args, ["acp"]);
  assert.deepEqual(entries.find(({ method }) => method === "session/resume").params.mcpServers, []);
  assert.deepEqual(entries.find(({ method }) => method === "session/prompt").params.prompt, [{ type: "text", text: "hello" }]);
});

test("Muse resumes by ID, selects allowAll and uses thought_level if it appears after switching models", async (t) => {
  const { run, log, cwd } = await setup(t);
  await writeFile(join(cwd, "dynamic"), "");
  const result = await run({ policy: "full-access", trusted: false, threadId: "muse-session", selection: { model: "muse-ember-1.1", effort: "high" } });
  assert.equal(result.state, "completed", result.error);
  const entries = await log();
  assert.deepEqual(entries[0].args, ["acp", "--disable-sandbox", "-c", 'reasoning_effort="high"']);
  assert.equal(entries.find(({ method }) => method === "session/resume").params.sessionId, "muse-session");
  assert.deepEqual(entries.filter(({ method }) => method === "session/set_config_option").map(({ params }) => params.value),
    ["allowAll", "muse-ember-1.1", "high"]);
  const failed = await run({ selection: { model: "muse-ember-1.1", effort: "max" } });
  assert.match(failed.error, /does not advertise that reasoning level/);
});
