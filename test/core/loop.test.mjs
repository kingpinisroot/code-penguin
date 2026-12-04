// PENGUIN: core loop smoke test via built bundle.
import test from "node:test";
import assert from "node:assert/strict";

// The built bundle exports main + parseArgs; loop is internal.
// Test that the bundle loads and the CLI entry works end-to-end.
test("dist bundle loads without errors", async () => {
  const mod = await import("../../dist/penguin.mjs");
  assert.ok(mod.main, "main export exists");
  assert.ok(mod.parseArgs, "parseArgs export exists");
});

test("CLI run command shows not-implemented (loop needs real provider)", async () => {
  const mod = await import("../../dist/penguin.mjs");
  const chunks = [];
  const stdout = { write: (s) => { chunks.push(s); } };
  const stderr = { write: () => {} };
  const code = await mod.main({ argv: ["run", "hello"], stdout, stderr });
  assert.equal(code, 0);
  assert.ok(chunks.join("").includes("not implemented"));
});
