import { test } from "node:test";
import assert from "node:assert/strict";

import { PermissionEngine } from "../../src/permissions/engine.ts";

test("classifies dangerous shell commands as deny", () => {
  const engine = new PermissionEngine();
  for (const command of [
    "sudo apt install curl",
    "rm -rf /",
    "rm -rf /*",
    "rm -rf ~",
    "dd if=/dev/zero of=/dev/sda",
    "mkfs.ext4 /dev/sda1",
    "shutdown now",
    "chmod 777 /",
    "echo oops > /dev/sda",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "deny", command);
  }
});

test("classifies common read-only inspection commands as safe", () => {
  const engine = new PermissionEngine();
  for (const command of ["ls -la", "git status --short", "rg TODO src", "pwd", "wc -l a.txt"]) {
    assert.equal(engine.classifyBashCommand(command), "safe", command);
  }
  for (const command of ["npm install express", "git push origin main", "touch new.txt"]) {
    assert.equal(engine.classifyBashCommand(command), "ask", command);
  }
});

test("ordered rules allow specific tools and fall back to the configured default", () => {
  const engine = new PermissionEngine(
    [
      { tool: "readFile", decision: "allow" },
      { tool: "writeFile", decision: "deny" },
    ],
    "ask",
  );
  assert.equal(engine.checkTool("readFile", { path: "a.txt" }), "allow");
  assert.equal(engine.checkTool("writeFile", { path: "a.txt" }), "deny");
  assert.equal(engine.checkTool("bash", { command: "touch x" }), "ask");
  assert.equal(new PermissionEngine([], "allow").checkTool("glob", {}), "allow");
});

test("patterns match command/path context and invalid patterns fail closed", () => {
  const engine = new PermissionEngine([
    { tool: "bash", decision: "allow", pattern: "^npm test" },
    { tool: "readFile", decision: "deny", pattern: "secret" },
  ]);
  assert.equal(engine.checkTool("bash", { command: "npm test -- --watch=false" }), "allow");
  assert.equal(engine.checkTool("bash", { command: "npm install" }), "ask");
  assert.equal(engine.checkTool("readFile", { path: "/tmp/secret.txt" }), "deny");
  const invalid = new PermissionEngine([
    { tool: "bash", decision: "allow", pattern: "[" },
  ]);
  assert.equal(invalid.checkTool("bash", { command: "anything" }), "ask");
});

test("dangerous shell commands cannot be allowed by a wildcard rule", () => {
  const engine = new PermissionEngine([{ tool: "*", decision: "allow" }]);
  assert.equal(engine.checkTool("bash", { command: "sudo id" }), "deny");
  assert.equal(engine.checkTool("bash", { command: "ls" }), "allow");
});

test("cat is not treated as automatically safe", () => {
  assert.equal(new PermissionEngine().checkTool("bash", { command: "cat .env" }), "ask");
});
