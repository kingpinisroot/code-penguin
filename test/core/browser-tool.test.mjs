import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runAgentLoop } from "../../src/core/loop.ts";
import { PermissionEngine } from "../../src/permissions/engine.ts";
import { BrowserAgent, PAGE_SCRIPTS } from "../../src/browser/agent.ts";

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "penguin-browser-tool-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Replays tool calls, then finishes; records the tools advertised on each request. */
function provider(calls, advertised = []) {
  let turn = 0;
  return {
    id: "scripted",
    async chat(request) {
      advertised.push((request.tools ?? []).map((tool) => tool.name ?? tool.function?.name));
      const call = calls[turn++];
      return call ? { content: "", toolCalls: [call], finishReason: "tool_calls" } : { content: "done", toolCalls: [], finishReason: "stop" };
    },
  };
}

/** A host that records what reaches it and confirms consequential calls. */
function recordingHost() {
  const executed = [];
  return {
    executed,
    async execute(name, args, context) {
      executed.push(name);
      if (name === "browserClick") {
        if (!await context.confirm({ reason: "Submit a form on https://shop.example: “Pay”", args: { ref: args.ref } })) {
          throw new Error("Declined by the user.");
        }
      }
      return { ok: true, state: { url: "https://shop.example/", title: "", loading: false, canGoBack: false, canGoForward: false } };
    },
  };
}

const toolResults = (messages) => messages.filter((message) => message.role === "tool").map((message) => message.content);

test("browser tools are offered only with a browser host and never to helper agents", async (t) => {
  const dir = await workspace(t);
  const without = [];
  await runAgentLoop({ prompt: "hi", workspace: dir, provider: provider([], without) });
  assert.equal(without[0].some((name) => name.startsWith("browser")), false);

  const advertised = [];
  const spawned = [];
  const host = recordingHost();
  await runAgentLoop({
    prompt: "delegate", workspace: dir, provider: provider([{ id: "t", name: "task", args: { agent: "explore", prompt: "look" } }], advertised),
    browser: host, permissionMode: "bypass",
    subagentManager: { async spawn(_def, _task, options) { spawned.push(options); return { name: "explore", success: true, output: "ok", toolsUsed: [], turns: 1 }; } },
    subagents: [{ name: "explore", description: "helper", prompt: "Inspect.", permissionMode: "plan", allowedTools: ["readFile"] }],
  });
  for (const name of ["browserNavigate", "browserSnapshot", "browserClick", "browserFill", "browserWait", "browserState"]) {
    assert.ok(advertised[0].includes(name), name);
  }
  assert.equal(spawned.length, 1);
  assert.equal("browser" in spawned[0], false);
});

test("consequential browser actions ask the user even in bypass mode", async (t) => {
  const dir = await workspace(t);
  const approvals = [];
  const host = recordingHost();
  const messages = [];
  await runAgentLoop({
    prompt: "pay", workspace: dir, browser: host, permissionMode: "bypass",
    provider: provider([{ id: "c1", name: "browserClick", args: { ref: "e1" } }, { id: "c2", name: "browserClick", args: { ref: "e1" } }]),
    approveTool: async (request) => { approvals.push(request); return approvals.length === 2; },
    onMessage: (message) => { messages.push(message); },
  });
  assert.deepEqual(approvals.map(({ tool, reason }) => [tool, reason]), [
    ["browserClick", "Submit a form on https://shop.example: “Pay”"], ["browserClick", "Submit a form on https://shop.example: “Pay”"]]);
  const [declined, allowed] = toolResults(messages);
  assert.match(declined, /Declined by the user/);
  assert.match(allowed, /"ok":true/);

  // Without an approver, consequential actions are refused rather than allowed.
  const silent = [];
  await runAgentLoop({ prompt: "pay", workspace: dir, browser: recordingHost(), permissionMode: "bypass",
    provider: provider([{ id: "c3", name: "browserClick", args: { ref: "e1" } }]), onMessage: (message) => { silent.push(message); } });
  assert.match(toolResults(silent)[0], /Declined by the user/);
});

test("plan mode, ask mode and permission rules apply to browser tools", async (t) => {
  const dir = await workspace(t);
  const plan = recordingHost();
  const planMessages = [];
  await runAgentLoop({
    // Plan mode removes clicks and fills before any approval is asked.
    prompt: "look", workspace: dir, browser: plan, permissionMode: "plan", approveTool: async () => true,
    provider: provider([{ id: "n", name: "browserNavigate", args: { url: "https://example.com" } },
      { id: "s", name: "browserSnapshot", args: {} }, { id: "c", name: "browserClick", args: { ref: "e1" } },
      { id: "f", name: "browserFill", args: { ref: "e1", value: "x" } }]),
    onMessage: (message) => { planMessages.push(message); },
  });
  assert.deepEqual(plan.executed, ["browserNavigate", "browserSnapshot"]);
  assert.match(toolResults(planMessages)[2], /disallowed tool: browserClick/);
  assert.match(toolResults(planMessages)[3], /disallowed tool: browserFill/);

  // Ask mode: reads run without a prompt, navigation asks.
  const ask = recordingHost();
  const prompts = [];
  await runAgentLoop({
    prompt: "look", workspace: dir, browser: ask,
    provider: provider([{ id: "s", name: "browserSnapshot", args: {} }, { id: "n", name: "browserNavigate", args: { url: "https://example.com" } }]),
    approveTool: async (request) => { prompts.push(request.tool); return false; },
  });
  assert.deepEqual(ask.executed, ["browserSnapshot"]);
  assert.deepEqual(prompts, ["browserNavigate"]);

  // Deny rules name browser tools like any other tool.
  const denied = recordingHost();
  await runAgentLoop({
    prompt: "go", workspace: dir, browser: denied, permissionMode: "bypass",
    permissionEngine: new PermissionEngine([{ tool: "browserNavigate", decision: "deny" }]),
    provider: provider([{ id: "n", name: "browserNavigate", args: { url: "https://example.com" } }, { id: "s", name: "browserState", args: {} }]),
  });
  assert.deepEqual(denied.executed, ["browserState"]);
});

test("the loop drives a real controller and stops it with the run", async (t) => {
  const dir = await workspace(t);
  const calls = [];
  const page = {
    state: () => ({ url: "https://example.com/", title: "Example", loading: false, canGoBack: false, canGoForward: false, visible: true }),
    async load(url) { calls.push(["load", url]); },
    history() {},
    stop() { calls.push(["stop"]); },
    async evaluate(source) {
      calls.push(["evaluate"]);
      return source === PAGE_SCRIPTS.snapshot() ? { text: "Hello", textTruncated: false, elements: [{ ref: "e1", role: "link", name: "More" }] } : null;
    },
    async click() {},
    async pressEnter() {},
    blockedOrigins: () => [],
  };
  const agent = new BrowserAgent({ page, pollMs: 5 });
  const host = agent.bind("run-1");
  const controller = new AbortController();
  const messages = [];
  const ui = [];
  const result = await runAgentLoop({
    prompt: "browse", workspace: dir, browser: host, permissionMode: "bypass", signal: controller.signal,
    provider: provider([{ id: "n", name: "browserNavigate", args: { url: "example.com" } }, { id: "s", name: "browserSnapshot", args: {} },
      { id: "w", name: "browserWait", args: { for: "time", timeoutMs: 30_000 } }]),
    onMessage: (message) => {
      messages.push(message);
      if (message.role === "tool" && message.content.includes("Hello")) setTimeout(() => controller.abort(), 30);
    },
    ui: { onEvent: async (event) => { ui.push(event.type); } },
  });
  assert.equal(result.stopReason, "aborted");
  assert.deepEqual(calls[0], ["load", "https://example.com/"]);
  const [navigated, snapshot] = toolResults(messages);
  assert.match(navigated, /"url":"https:\/\/example\.com\/"/);
  assert.match(snapshot, /"untrusted":true/);
  assert.ok(ui.includes("tool_start") && ui.includes("tool_end"));
  assert.equal(agent.agentState().activity.at(-1).outcome, "cancelled");
  host.end();
  assert.equal(agent.agentState(), null);
});
