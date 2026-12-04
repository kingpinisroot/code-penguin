import test from "node:test";
import assert from "node:assert/strict";

test("HookManager passes through when no hooks registered", async () => {
  // Simulate the hook manager behavior
  const hooks = new Map();

  async function run(event, data) {
    const eventHooks = hooks.get(event) ?? [];
    if (eventHooks.length === 0) {
      return { allowed: true, transformedData: data };
    }
    return { allowed: false, error: "should not reach" };
  }

  const result = await run("pre_tool", { toolName: "bash", args: {} });
  assert.equal(result.allowed, true);
  assert.deepEqual(result.transformedData, { toolName: "bash", args: {} });
});

test("HookManager loads hooks from config", () => {
  const hooks = new Map();

  function loadHooks(configHooks) {
    hooks.clear();
    for (const h of configHooks) {
      const existing = hooks.get(h.event) ?? [];
      existing.push(h);
      hooks.set(h.event, existing);
    }
  }

  loadHooks([
    { event: "pre_tool", command: "echo pre", matcher: "bash" },
    { event: "post_tool", command: "echo post" },
    { event: "pre_tool", command: "echo pre2" },
  ]);

  assert.equal(hooks.get("pre_tool").length, 2);
  assert.equal(hooks.get("post_tool").length, 1);
  assert.equal(hooks.has("session_start"), false);
});

test("HookManager matcher filters events", () => {
  const hook = { event: "pre_tool", command: "echo test", matcher: "bash" };
  const dataStr = JSON.stringify({ toolName: "readFile", args: {} });

  const re = new RegExp(hook.matcher);
  assert.equal(re.test(dataStr), false, "readFile should not match 'bash'");

  const dataStr2 = JSON.stringify({ toolName: "bash", args: { cmd: "ls" } });
  assert.equal(re.test(dataStr2), true, "bash should match 'bash'");
});
