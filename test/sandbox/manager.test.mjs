import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";

import { SandboxManager } from "../../src/sandbox/manager.ts";

const workspace = "/home/leon211/project";

test("workspace modes constrain file paths to the workspace", () => {
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  assert.doesNotThrow(() => sandbox.validatePath(join(workspace, "src/index.ts")));
  assert.throws(() => sandbox.validatePath("/etc/passwd"), /outside workspace/);
  assert.doesNotThrow(() => sandbox.validatePath(join(workspace, "anything")));
  const off = new SandboxManager("off", [], workspace);
  assert.doesNotThrow(() => off.validatePath("/etc/passwd"));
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
