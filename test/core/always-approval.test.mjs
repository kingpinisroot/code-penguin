import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runAgentLoop } from "../../src/core/loop.ts";
import { PermissionEngine } from "../../src/permissions/engine.ts";

const workspace = path.dirname(fileURLToPath(import.meta.url));

/** One call of `deploy_site` (an always-ask host tool), then a final answer. */
async function push({ rules = [], permissionMode, approve } = {}) {
  let turn = 0;
  const asked = [];
  const ran = [];
  const result = await runAgentLoop({
    prompt: "ship it", workspace, maxTurns: 3, permissionEngine: new PermissionEngine(rules),
    ...(permissionMode ? { permissionMode } : {}),
    provider: { id: "scripted", async chat() {
      return turn++ === 0
        ? { content: "", toolCalls: [{ id: "c1", name: "deploy_site", args: { remote: "origin" } }], finishReason: "stop" }
        : { content: "done", toolCalls: [], finishReason: "stop" };
    } },
    hostTools: {
      specs: [{ name: "deploy_site", description: "Push the branch", inputSchema: { type: "object", properties: {} }, approval: "always" }],
      async execute(name, args) { ran.push(name); return "pushed"; },
    },
    ...(approve ? { approveTool: async (request) => { asked.push(request); return approve(request); } } : {}),
  });
  const tool = result.messages.find(({ role }) => role === "tool")?.content;
  return { asked, ran, tool };
}

test("an always-ask tool asks even in Full Access and with an allow rule", async () => {
  const bypass = await push({ permissionMode: "bypass", approve: () => true });
  assert.equal(bypass.asked.length, 1);
  assert.equal(bypass.asked[0].always, true);
  assert.match(bypass.asked[0].reason, /asks every time/);
  assert.deepEqual(bypass.ran, ["deploy_site"]);

  const ruled = await push({ rules: [{ tool: "deploy_site", decision: "allow" }], permissionMode: "bypass", approve: () => false });
  assert.equal(ruled.asked.length, 1, "an allow rule does not answer for the user");
  assert.deepEqual(ruled.ran, []);
  assert.match(ruled.tool, /denied by user/i);
});

test("a deny rule still denies an always-ask tool without asking", async () => {
  const denied = await push({ rules: [{ tool: "deploy_site", decision: "deny" }], permissionMode: "bypass", approve: () => true });
  assert.equal(denied.asked.length, 0);
  assert.deepEqual(denied.ran, []);
  assert.match(denied.tool, /Permission denied for tool/);
});

test("without an approver an always-ask tool does not run", async () => {
  const none = await push({ permissionMode: "bypass" });
  assert.deepEqual(none.ran, []);
  assert.match(none.tool, /no interactive approver/);
});

/** One call of a self-confirming Git tool that asks through `confirm` with the arguments it computed. */
async function selfConfirming(name, { rules = [], permissionMode, approve, always = false, sandboxMode } = {}) {
  let turn = 0;
  const asked = [];
  const ran = [];
  const result = await runAgentLoop({
    prompt: "commit it", workspace, maxTurns: 3, permissionEngine: new PermissionEngine(rules),
    ...(permissionMode ? { permissionMode } : {}),
    ...(sandboxMode ? { sandbox: { mode: sandboxMode } } : {}),
    provider: { id: "scripted", async chat({ tools }) {
      if (turn++ === 0 && tools.some((tool) => tool.name === name)) {
        return { content: "", toolCalls: [{ id: "c1", name, args: { message: "x" } }], finishReason: "stop" };
      }
      return { content: "done", toolCalls: [], finishReason: "stop" };
    } },
    hostTools: {
      specs: [{ name, description: "Git", inputSchema: { type: "object", properties: {} } }],
      async execute(called, _args, { confirm }) {
        const ok = await confirm({ reason: "Commit these changes?", args: { message: "x", files: [{ path: "a.txt", status: "M" }] }, always });
        ran.push(ok ? "done" : "declined");
        return ok ? "committed" : "declined";
      },
    },
    ...(approve ? { approveTool: async (request) => { asked.push(request); return approve(request); } } : {}),
  });
  const tool = result.messages.find(({ role }) => role === "tool")?.content;
  return { asked, ran, tool };
}

test("a self-confirming Git tool asks once, with the arguments it computed", async () => {
  const asked = await selfConfirming("git_commit", { approve: () => true });
  assert.equal(asked.asked.length, 1, "the loop does not ask a second time");
  assert.deepEqual(asked.asked[0].args.files, [{ path: "a.txt", status: "M" }]);
  assert.equal(asked.asked[0].tool, "git_commit");
  assert.deepEqual(asked.ran, ["done"]);

  const full = await selfConfirming("git_commit", { permissionMode: "bypass", approve: () => false });
  assert.equal(full.asked.length, 0, "Full Access answers a normal commit");
  assert.deepEqual(full.ran, ["done"]);

  const push = await selfConfirming("git_push", { permissionMode: "bypass", always: true, approve: () => false });
  assert.equal(push.asked.length, 1, "a push asks even in Full Access");
  assert.equal(push.asked[0].always, true);
  assert.deepEqual(push.ran, ["declined"]);

  const denied = await selfConfirming("git_commit", { rules: [{ tool: "git_commit", decision: "deny" }], approve: () => true });
  assert.equal(denied.asked.length, 0);
  assert.deepEqual(denied.ran, []);
});

test("Git tools are not offered in plan mode", async () => {
  const plan = await selfConfirming("git_commit", { permissionMode: "plan", approve: () => true });
  assert.deepEqual(plan.ran, []);
  assert.equal(plan.asked.length, 0);
});
