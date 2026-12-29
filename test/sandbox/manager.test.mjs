import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { SandboxManager } from "../../src/sandbox/manager.ts";

const workspace = realpathSync(mkdtempSync(join(tmpdir(), "penguin-manager-")));
after(() => rmSync(workspace, { recursive: true, force: true }));

test("workspace modes constrain writes while reads may leave the workspace", () => {
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  assert.doesNotThrow(() => sandbox.validateWritePath(join(workspace, "src/index.ts")));
  assert.throws(() => sandbox.validateWritePath("/etc/passwd"), /outside workspace/);
  assert.doesNotThrow(() => sandbox.validateWritePath(join(workspace, "anything")));
  assert.doesNotThrow(() => sandbox.validateReadPath("/etc/passwd"));
  assert.doesNotThrow(() => sandbox.validateReadPath(join(workspace, "src/index.ts")));
  const off = new SandboxManager("off", [], workspace);
  assert.doesNotThrow(() => off.validateWritePath("/etc/passwd"));
  assert.doesNotThrow(() => off.validateReadPath("/etc/passwd"));
});

test("deny paths expand home and basename patterns at any depth", () => {
  const sandbox = new SandboxManager("workspace-write", ["~/.ssh", ".env"], workspace);
  const ssh = join(homedir(), ".ssh/id_rsa");
  assert.throws(() => sandbox.validatePath(ssh), /protected path/);
  assert.throws(() => sandbox.validatePath(join(workspace, "nested/.env")), /protected file/);
  assert.throws(() => sandbox.validatePath(join(workspace, "nested/.env/child")), /protected path/);
  assert.doesNotThrow(() => sandbox.validatePath(join(workspace, "nested/.env.example")));
  assert.ok(new SandboxManager("off", ["/"], workspace).isPathDenied("/etc/passwd"));
});

test("the sign-ins of the agent CLIs are denied to file tools in every mode, but a project's .claude folder is not", () => {
  for (const mode of ["read-only", "workspace-write", "off"]) {
    const sandbox = new SandboxManager(mode, [], workspace);
    for (const file of [".claude/.credentials.json", ".claude.json", ".codex/auth.json", ".gemini/oauth_creds.json",
      ".gemini/antigravity/state.json", ".local/share/opencode/auth.json", ".config/gcloud/credentials.db",
      ".config/muse/auth.json", ".local/share/muse/session.json"]) {
      assert.ok(sandbox.isPathDenied(join(homedir(), file)), `${mode}: ${file}`);
    }
    assert.equal(sandbox.isPathDenied(join(workspace, ".claude/settings.json")), false, mode);
  }
});

test("sandbox environment strips credentials, including unknown providers", () => {
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  const cleaned = sandbox.sanitizeEnv({
    HOME: "/home/user",
    PATH: "/usr/bin",
    PENGUIN_API_KEY: "secret123",
    DEEPSEEK_API_KEY: "sk-xxx",
    OPENROUTER_API_KEY: "or-xxx",
    NPM_TOKEN: "npm-xxx",
    AWS_SECRET_ACCESS_KEY: "aws-xxx",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    GITHUB_TOKEN: "gh-xxx",
    PASSWORD: "pw",
    USER: "testuser",
  });
  assert.equal(cleaned.HOME, "/home/user");
  assert.equal(cleaned.USER, "testuser");
  for (const key of [
    "PENGUIN_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "NPM_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "SSH_AUTH_SOCK",
    "GITHUB_TOKEN",
    "PASSWORD",
  ]) {
    assert.equal(cleaned[key], undefined, key);
  }
});

test("environment allowlist can deliberately pass a named variable", () => {
  const sandbox = new SandboxManager("off", [], workspace, ["NPM_TOKEN"]);
  const cleaned = sandbox.sanitizeEnv({ TEST_KEY: "1", NPM_TOKEN: "allowed" });
  assert.equal(cleaned.TEST_KEY, undefined);
  assert.equal(cleaned.NPM_TOKEN, "allowed");
});

test("canWrite reflects the sandbox mode", () => {
  assert.equal(new SandboxManager("workspace-write", [], workspace).canWrite(), true);
  assert.equal(new SandboxManager("off", [], workspace).canWrite(), true);
  assert.equal(new SandboxManager("read-only", [], workspace).canWrite(), false);
});


test("enforcement reports are structured and host mode is visibly partial", async () => {
  const host = new SandboxManager("off", [], process.cwd());
  const report = host.enforcement();
  assert.equal(report.provider, "host");
  assert.equal(report.status, "partial");
  assert.deepEqual(report.missing, ["process isolation", "workspace filesystem policy", "network isolation"]);

  const execution = await host.execute(process.execPath, ["-e", "process.exit(7)"], process.cwd(), process.env, "ignore");
  assert.deepEqual(await execution.completion, { status: "exited", code: 7, signal: null });
});

test("an unavailable provider fails closed without trying a host process", async () => {
  let observedPolicy;
  const provider = {
    name: "unavailable-fixture",
    enforcement(policy) {
      observedPolicy = policy;
      return { provider: "unavailable-fixture", status: "unavailable", mode: "workspace-write", network: "blocked",
        required: ["filesystem policy"], enforced: [], missing: ["filesystem policy"], limitations: ["fixture unavailable"] };
    },
    async execute() { throw new Error("must not execute"); },
  };
  const sandbox = new SandboxManager("workspace-write", ["private"], process.cwd(), [], "blocked", undefined, false,
    ["~/bin/tool"], [], provider);
  await assert.rejects(sandbox.execute("echo", ["unsafe"], process.cwd(), {}, "ignore"), (error) => {
    assert.equal(error.kind, "backend-unavailable");
    assert.equal(error.enforcement.status, "unavailable");
    return true;
  });
  assert.ok(Object.isFrozen(observedPolicy));
  assert.ok(Object.isFrozen(observedPolicy.denyPaths));
  assert.ok(Object.isFrozen(observedPolicy.runtimeExecutables));
});

test("an unavailable provider is reported before MCP runtime resolution", async () => {
  const provider = {
    name: "offline-fixture",
    enforcement() {
      return { provider: "offline-fixture", status: "unavailable", mode: "workspace-write", network: "blocked",
        required: ["process isolation"], enforced: [], missing: ["process isolation"], limitations: ["backend unavailable"] };
    },
    async execute() { throw new Error("must not execute"); },
  };
  const sandbox = new SandboxManager("workspace-write", [], process.cwd(), [], "blocked", undefined, true, [], [], provider);
  await assert.rejects(sandbox.executeMcp("/missing/runtime", [], undefined, {}, {}), (error) => {
    assert.equal(error.kind, "backend-unavailable");
    return true;
  });
});

test("explicit denyPaths on stateDirectory override pluginReadRoots exception", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "penguin-state-deny-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const pluginDir = join(stateDir, "plugins", "demo");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, "SKILL.md"), "ok");

  const allowed = new SandboxManager("workspace-write", [], workspace, [], "blocked", stateDir, false, [], [], undefined, [pluginDir]);
  assert.equal(allowed.isPathDenied(join(pluginDir, "SKILL.md")), false);
  assert.deepEqual(allowed.policy.pluginReadRoots, [pluginDir]);

  const explicitlyDenied = new SandboxManager("workspace-write", [stateDir], workspace, [], "blocked", stateDir, false, [], [], undefined, [pluginDir]);
  assert.equal(explicitlyDenied.isPathDenied(join(pluginDir, "SKILL.md")), true);
  assert.deepEqual(explicitlyDenied.policy.pluginReadRoots, []);
});
