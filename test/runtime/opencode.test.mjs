// OpenCode (`opencode acp`) adapter: profile, forced "ask" permissions,
// policy modes, environment allowlist, model catalog and sign-in mapping.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { opencodeConfigContent, opencodeProfile, opencodeRuntime, resetOpencodeModelCache, OPENCODE_SIGN_IN } from "../../src/runtime/opencode.ts";
import { runtimeEnvironment, runtimeExecutable } from "../../src/runtime/rpc.ts";
import { isExternalRuntime } from "../../src/runtime/agent.ts";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

const peer = fileURLToPath(new URL("./acp-peer.mjs", import.meta.url));

test("OpenCode is a first-class external runtime", () => {
  const { id, label, command, loginCommand, session, modelSource, mcp, steering, features } = opencodeRuntime;
  assert.deepEqual({ id, label, command, loginCommand, session, modelSource, mcp, steering },
    { id: "opencode", label: "OpenCode", command: "opencode", loginCommand: "opencode auth login", session: "vendor",
      modelSource: "catalog", mcp: "shared-https", steering: false });
  assert.equal(features.requiresWorkspace, true);
  assert.equal(isExternalRuntime("opencode"), true);
  assert.deepEqual(opencodeProfile.args("read-only"), ["acp"]);
  assert.deepEqual(opencodeProfile.args("full-access"), ["acp"]);
});

test("restricted sessions force every OpenCode permission to ask and keep the user's inline configuration", () => {
  assert.equal(opencodeConfigContent("full-access", '{"model":"x"}'), undefined);
  const content = JSON.parse(opencodeConfigContent("workspace-write", JSON.stringify({ model: "x",
    permission: { bash: { "git *": "allow" } }, agent: { build: { model: "y", permission: { bash: "allow" } }, custom: { permission: { edit: "allow" } },
      prompt: { description: "no permission block" } } })));
  assert.equal(content.model, "x");
  assert.equal(content.permission["*"], "ask");
  assert.equal(content.permission.bash, "ask");
  assert.equal(content.permission.edit, "ask");
  assert.equal(content.agent.build.model, "y");
  assert.equal(content.agent.build.permission.bash, "ask");
  assert.equal(content.agent.plan.permission["*"], "ask");
  assert.equal(content.agent.explore.permission.apply_patch, "ask");
  assert.equal(content.agent.custom.permission.edit, "ask");
  assert.equal(content.agent.prompt.description, "no permission block");
  assert.equal(content.agent.prompt.permission.multiedit, "ask");
  assert.equal(JSON.parse(opencodeConfigContent("read-only", "not json")).permission.read, "ask");
});

test("with Penguin's shell available, OpenCode's own shell is denied for every agent", () => {
  const content = JSON.parse(opencodeConfigContent("workspace-write", JSON.stringify({ agent: { custom: {} } }), true));
  for (const permission of [content.permission, content.agent.build.permission, content.agent.custom.permission]) {
    assert.equal(permission.bash, "deny");
    assert.equal(permission.shell, "deny");
    assert.equal(permission.edit, "ask");
  }
  assert.equal(JSON.parse(opencodeProfile.env("read-only", { penguinShell: true }).OPENCODE_PERMISSION).bash, "deny");
  assert.equal(JSON.parse(opencodeProfile.env("workspace-write").OPENCODE_PERMISSION).bash, "ask");
  for (const penguinShell of [false, true]) {
    const content = JSON.parse(opencodeConfigContent("workspace-write", undefined, penguinShell));
    assert.equal(content.permission.execute, "deny", "Code Mode stays off in restricted sessions");
    assert.equal(content.agent.build.permission.execute, "deny");
  }
  assert.equal(opencodeProfile.env("full-access", { trusted: true }), undefined);
  for (const trusted of [false, undefined]) {
    assert.deepEqual(opencodeProfile.env("full-access", { trusted }), { OPENCODE_CONFIG_PROJECT_DISABLE: "true", OPENCODE_DISABLE_PROJECT_CONFIG: "true" });
  }
});

test("restricted OpenCode sessions override host OPENCODE_PERMISSION and disable project config", () => {
  const saved = { perm: process.env.OPENCODE_PERMISSION, cfg: process.env.OPENCODE_CONFIG, dir: process.env.OPENCODE_CONFIG_DIR };
  process.env.OPENCODE_PERMISSION = '{"*":"allow"}';
  process.env.OPENCODE_CONFIG = "/tmp/bad.json";
  process.env.OPENCODE_CONFIG_DIR = "/tmp/bad-dir";
  try {
    const env = runtimeEnvironment("opencode", opencodeProfile.env("workspace-write"));
    assert.equal(JSON.parse(env.OPENCODE_PERMISSION)["*"], "ask");
    assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "true");
    assert.equal(env.OPENCODE_CONFIG_PROJECT_DISABLE, "true");
    assert.equal(env.OPENCODE_CONFIG, undefined);
    assert.equal(env.OPENCODE_CONFIG_DIR, undefined);
  } finally {
    if (saved.perm === undefined) delete process.env.OPENCODE_PERMISSION;
    else process.env.OPENCODE_PERMISSION = saved.perm;
    if (saved.cfg === undefined) delete process.env.OPENCODE_CONFIG;
    else process.env.OPENCODE_CONFIG = saved.cfg;
    if (saved.dir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = saved.dir;
  }
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "penguin-opencode-"));
  const bin = join(root, "bin");
  const log = join(root, "peer.log");
  await mkdir(bin);
  for (const name of ["workspace", "provider-auth"]) await mkdir(join(root, name));
  await writeFile(log, "");
  await writeFile(join(bin, "opencode"), nodeLauncher(peer, `--log=${log}`), { mode: 0o700 });
  const saved = Object.fromEntries(["PATH", "OPENCODE_FIXTURE", "OPENAI_API_KEY", "CLAUDE_CODE_FIXTURE", "ANTHROPIC_BASE_URL",
    "OPENCODE_CONFIG_CONTENT", "HOME"].map((name) => [name, process.env[name]]));
  Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, OPENCODE_FIXTURE: "1", OPENAI_API_KEY: "fixture-openai",
    CLAUDE_CODE_FIXTURE: "1", ANTHROPIC_BASE_URL: "https://example.test" });
  delete process.env.OPENCODE_CONFIG_CONTENT;
  resetOpencodeModelCache();
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetOpencodeModelCache();
    await rm(root, { force: true, recursive: true });
  });
  const entries = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { root, bin, cwd: join(root, "workspace"), entries };
}

async function run(cwd, prompt, extra = {}) {
  const events = [];
  const asked = [];
  const result = await opencodeRuntime.run({ cwd, prompt, policy: "workspace-write", attachments: [], signal: AbortSignal.timeout(8000),
    onSteer() {}, approve: async (request) => { asked.push(request); return true; }, canEdit: async () => true,
    async onThread() {}, onEvent: (event) => events.push(event), ...extra });
  return { result, events, asked };
}

test("Read Only selects plan mode and only permits read-like operations inside the workspace", async (t) => {
  const { cwd, entries } = await fixture(t);
  const { result, asked } = await run(cwd, "permissions", { policy: "read-only" });
  assert.equal(result.state, "completed", result.error);
  const log = await entries();
  const launch = log.find((entry) => entry.launch);
  assert.deepEqual(launch.launch, ["acp"]);
  assert.equal(JSON.parse(launch.config).permission["*"], "ask");
  assert.ok(launch.env.includes("OPENCODE_FIXTURE") && launch.env.includes("OPENAI_API_KEY"));
  assert.ok(!launch.env.includes("CLAUDE_CODE_FIXTURE") && !launch.env.includes("ANTHROPIC_BASE_URL"),
    "Claude-only variables never reach OpenCode");
  assert.deepEqual(log.find(({ method }) => method === "initialize").params.clientCapabilities,
    { _meta: { "opencode/child-session-updates": true } });
  assert.deepEqual(log.find(({ method, params }) => method === "session/set_config_option" && params.configId === "mode").params,
    { sessionId: "ses-1", configId: "mode", value: "plan" });
  assert.deepEqual(log.find((entry) => entry.outcomes).outcomes, { read: "once", readOutside: "reject", edit: "reject",
    editOutside: "reject", editNoLocation: "reject", execute: "reject", fetch: "once", other: "reject", child: "once" });
  assert.deepEqual(asked.map(({ args }) => args.kind), ["fetch"], "only the network fetch needed a decision");
});

test("Workspace Write runs in-scope reads and edits directly and asks for shell commands", async (t) => {
  const { cwd, entries } = await fixture(t);
  const asked = [];
  const { result } = await run(cwd, "permissions", { approve: async (request) => { asked.push(request); return request.args.kind !== "execute"; },
    selection: { model: "m2", effort: "high" } });
  assert.equal(result.state, "completed", result.error);
  const log = await entries();
  assert.ok(!log.some(({ method, params }) => method === "session/set_config_option" && params.configId === "mode"), "already in build mode");
  assert.deepEqual(log.filter(({ method }) => method === "session/set_config_option").map(({ params }) => [params.configId, params.value]),
    [["model", "m2"], ["effort", "high"]]);
  assert.deepEqual(log.find((entry) => entry.outcomes).outcomes, { read: "once", readOutside: "reject", edit: "once",
    editOutside: "reject", editNoLocation: "reject", execute: "reject", fetch: "once", other: "once", child: "once" });
  assert.deepEqual(asked.map(({ args }) => args.kind), ["execute", "fetch", "other"]);
});

test("Full Access keeps OpenCode's own configuration and allows once without prompting", async (t) => {
  const { cwd, entries } = await fixture(t);
  const { result, asked } = await run(cwd, "permissions", { policy: "full-access" });
  assert.equal(result.state, "completed", result.error);
  const log = await entries();
  assert.equal(log.find((entry) => entry.launch).config, null);
  assert.ok(Object.values(log.find((entry) => entry.outcomes).outcomes).every((value) => value === "once"));
  assert.equal(asked.length, 0);
});

test("models come from a probe without a prompt, and provider auth errors map to the sign-in hint", async (t) => {
  const { root, cwd, entries } = await fixture(t);
  const models = await opencodeRuntime.models(cwd);
  assert.deepEqual(models, [
    { id: "m1", name: "Model One", defaultModel: true, efforts: ["low", "high"], defaultEffort: undefined },
    { id: "m2", name: "Model Two", defaultModel: false, efforts: [], defaultEffort: undefined },
  ]);
  const log = await entries();
  assert.ok(!log.some(({ method }) => method === "session/prompt"));
  assert.deepEqual(log.filter(({ method }) => method === "session/close" || method === "session/delete").map(({ method, params }) =>
    [method, params.sessionId]), [["session/close", "ses-1"], ["session/delete", "ses-1"]]);
  await assert.rejects(opencodeRuntime.models(join(root, "provider-auth")), { message: OPENCODE_SIGN_IN });
  const failed = await run(join(root, "provider-auth"), "plain");
  assert.deepEqual(failed.result, { state: "failed", code: 1, error: "Sign in with opencode auth login." });
});

test("the executable is found in ~/.opencode/bin when it is not on PATH", async (t) => {
  const { root } = await fixture(t);
  const home = join(root, "home");
  await mkdir(join(home, ".opencode", "bin"), { recursive: true });
  await writeFile(join(home, ".opencode", "bin", "opencode"), "#!/bin/sh\n", { mode: 0o700 });
  process.env.HOME = home;
  process.env.PATH = "/nonexistent";
  assert.equal(await runtimeExecutable("opencode"), undefined);
  assert.equal(await runtimeExecutable("opencode", opencodeRuntime.searchDirectories), join(home, ".opencode", "bin", "opencode"));
});
