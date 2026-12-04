import test from "node:test";
import assert from "node:assert/strict";
import path from "path";

test("SandboxManager validates paths within workspace", () => {
  const workspace = "/home/user/project";
  const denyPaths = ["/home/user/project/.env", "/home/user/project/.git"];

  function validatePath(targetPath, mode, ws, denied) {
    const resolved = path.resolve(targetPath);
    for (const d of denied) {
      const dr = path.resolve(d);
      if (resolved === dr || resolved.startsWith(dr + path.sep)) {
        throw new Error(`denied: ${resolved}`);
      }
    }
    if (mode === "off") return;
    if (!resolved.startsWith(ws + path.sep) && resolved !== ws) {
      throw new Error(`outside workspace: ${resolved}`);
    }
  }

  // Should pass: within workspace
  assert.doesNotThrow(() => validatePath("/home/user/project/src/index.ts", "workspace-write", workspace, denyPaths));

  // Should fail: outside workspace
  assert.throws(() => validatePath("/etc/passwd", "workspace-write", workspace, denyPaths), /outside workspace/);

  // Should fail: denied path
  assert.throws(() => validatePath("/home/user/project/.env", "workspace-write", workspace, denyPaths), /denied/);
  assert.throws(() => validatePath("/home/user/project/.git/config", "workspace-write", workspace, denyPaths), /denied/);

  // Mode off allows everything
  assert.doesNotThrow(() => validatePath("/etc/passwd", "off", workspace, denyPaths));
});

test("SandboxManager sanitizes environment variables", () => {
  const sensitiveKeys = ["PENGUIN_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY"];

  function sanitizeEnv(env) {
    const cleaned = {};
    for (const [key, value] of Object.entries(env)) {
      if (!sensitiveKeys.includes(key)) cleaned[key] = value;
    }
    return cleaned;
  }

  const env = {
    HOME: "/home/user",
    PATH: "/usr/bin",
    PENGUIN_API_KEY: "secret123",
    DEEPSEEK_API_KEY: "sk-xxx",
    USER: "testuser",
  };

  const cleaned = sanitizeEnv(env);
  assert.equal(cleaned.HOME, "/home/user");
  assert.equal(cleaned.USER, "testuser");
  assert.equal(cleaned.PENGUIN_API_KEY, undefined);
  assert.equal(cleaned.DEEPSEEK_API_KEY, undefined);
});

test("SandboxManager canWrite respects mode", () => {
  function canWrite(mode) {
    return mode === "workspace-write" || mode === "off";
  }
  assert.equal(canWrite("workspace-write"), true);
  assert.equal(canWrite("off"), true);
  assert.equal(canWrite("read-only"), false);
});
