import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runAgentLoop, SUBAGENT_EVENT_LIMITS } from "../../src/core/loop.ts";
import { PermissionEngine } from "../../src/permissions/engine.ts";
import { NullUI } from "../../src/ui/index.ts";

const workspace = path.dirname(fileURLToPath(import.meta.url));

function scriptedProvider(contents) {
  let turn = 0;
  return {
    id: "scripted",
    async chat(request) {
      const index = Math.min(turn++, contents.length - 1);
      return {
        content: contents[index].content ?? "",
        toolCalls: contents[index].toolCalls ?? [],
        finishReason: "stop",
      };
    },
  };
}

const helpers = [
  {
    name: "explore",
    description: "read only helper",
    prompt: "Inspect only.",
    permissionMode: "plan",
    allowedTools: ["readFile", "grep"],
  },
];

test("model-facing task tool delegates through the injected manager", async () => {
  const seen = [];
  let advertised;
  const provider = scriptedProvider([
    {
      toolCalls: [
        {
          id: "call-1",
          name: "task",
          args: { agent: "explore", prompt: "Find the entry point", extra: "ignored" },
        },
      ],
    },
    { content: "Parent finished." },
  ]);
  const wrappedProvider = {
    id: provider.id,
    async chat(request) {
      advertised = request.tools;
      return provider.chat(request);
    },
  };
  const manager = {
    async spawn(def, task, options) {
      seen.push({ def, task, options });
      return {
        name: def.name,
        output: "src/cli.ts contains main().",
        toolsUsed: ["grep"],
        summary: "found",
        success: true,
        turns: 1,
      };
    },
  };

  const result = await runAgentLoop({
    prompt: "delegate",
    workspace,
    provider: wrappedProvider,
    subagentManager: manager,
    subagents: helpers,
    approveTool: async () => true,
    ui: new NullUI(),
    maxTurns: 3,
  });

  assert.equal(result.finalContent, "Parent finished.");
  assert.equal(result.stopReason, "complete");
  const names = advertised.map((tool) => tool.name);
  for (const expected of ["bash", "readFile", "writeFile", "editFile", "applyPatch", "glob", "grep", "task"]) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }
  const taskSchema = advertised.find((tool) => tool.name === "task").inputSchema;
  assert.deepEqual(taskSchema.properties.agent.enum, ["explore"]);
  assert.equal(taskSchema.additionalProperties, false);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].task, "Find the entry point");
  assert.equal(seen[0].options.permissionMode, "plan");
  assert.deepEqual(seen[0].options.allowedTools, ["readFile", "grep"]);
  assert.equal(seen[0].options.workspace, workspace);
  assert.equal(seen[0].options.provider, wrappedProvider);
  assert.equal(seen[0].options.subagentManager, undefined);
  assert.match(result.messages.at(-1).content, /Parent finished/);
  assert.match(result.messages.find((message) => message.role === "tool").content, /src\/cli\.ts/);
});

test("plan mode does not advertise or execute task tools", async () => {
  let spawned = 0;
  let advertised;
  const provider = {
    id: "scripted",
    async chat(request) {
      if (!advertised) advertised = request.tools;
      if (request.messages.some((message) => message.role === "tool")) {
        return { content: "done", toolCalls: [], finishReason: "stop" };
      }
      return {
        content: "",
        toolCalls: [{ id: "call-1", name: "task", args: { agent: "explore", prompt: "x" } }],
        finishReason: "stop",
      };
    },
  };
  const result = await runAgentLoop({
    prompt: "plan",
    workspace,
    provider,
    permissionMode: "plan",
    subagentManager: { async spawn() { spawned++; throw new Error("must not spawn"); } },
    subagents: helpers,
    ui: new NullUI(),
    maxTurns: 2,
  });

  assert.equal(spawned, 0);
  assert.ok(!advertised.some((tool) => tool.name === "task"));
  const toolMessage = result.messages.find((message) => message.role === "tool");
  assert.match(toolMessage.content, /Unknown or disallowed tool: task/);
});

test("invalid task arguments fail as a tool result, not a crash", async () => {
  let spawned = 0;
  const provider = {
    id: "scripted",
    async chat(request) {
      if (request.messages.some((message) => message.role === "tool")) {
        return { content: "recovered", toolCalls: [], finishReason: "stop" };
      }
      return {
        content: "",
        toolCalls: [{ id: "call-1", name: "task", args: { agent: "missing", prompt: "x" } }],
        finishReason: "stop",
      };
    },
  };
  const result = await runAgentLoop({
    prompt: "bad task",
    workspace,
    provider,
    subagentManager: { async spawn() { spawned++; throw new Error("must not spawn"); } },
    subagents: helpers,
    approveTool: async () => true,
    ui: new NullUI(),
    maxTurns: 2,
  });
  assert.equal(spawned, 0);
  assert.equal(result.finalContent, "recovered");
  const toolResult = JSON.parse(
    result.messages.find((message) => message.role === "tool").content,
  );
  assert.match(toolResult.error, /Unknown subagent "missing"/);
});

const defaultHelper = [{ name: "general", description: "general helper", prompt: "Help." }];

function delegatingProvider() {
  return {
    id: "scripted",
    async chat(request) {
      if (request.messages.some((message) => message.role === "tool")) {
        return { content: "done", toolCalls: [], finishReason: "stop" };
      }
      return {
        content: "",
        toolCalls: [{ id: "call-1", name: "task", args: { agent: "general", prompt: "Edit the file" } }],
        finishReason: "stop",
      };
    },
  };
}

function recordingManager(seen) {
  return {
    async spawn(def, task, options) {
      seen.push({ def, task, options });
      return { name: def.name, output: "ok", toolsUsed: [], summary: "ok", success: true, turns: 1 };
    },
  };
}

test("task starts a helper without prompting in default mode; the helper keeps the inherited policy and approver", async () => {
  const seen = [];
  const approvals = [];
  const approveTool = async (request) => { approvals.push(request.tool); return false; };
  const permissionEngine = new PermissionEngine([], "ask");
  const result = await runAgentLoop({
    prompt: "delegate", workspace, provider: delegatingProvider(), permissionMode: "default", permissionEngine,
    subagentManager: recordingManager(seen), subagents: defaultHelper, approveTool, ui: new NullUI(), maxTurns: 3,
  });
  assert.equal(result.finalContent, "done");
  assert.deepEqual(approvals, []);
  assert.equal(seen.length, 1);
  // The helper's own non-read-only tools still go through the same policy and approver with an isolated caller scope.
  assert.equal(seen[0].options.permissionMode, "default");
  assert.equal(seen[0].options.permissionEngine, permissionEngine);
  const childApproved = await seen[0].options.approveTool({ tool: "writeFile", args: { path: "a.txt" }, reason: "write", turn: 1 });
  assert.equal(childApproved, false);
  assert.deepEqual(approvals, ["writeFile"]);
  assert.equal(permissionEngine.checkTool("writeFile", {}, false), "ask");
});

test("native task subagents isolate approval scope across helpers and away from the lead", async () => {
  const seenScopes = [];
  let callCount = 0;
  const result = await runAgentLoop({
    prompt: "delegate twice",
    workspace,
    provider: {
      id: "scripted",
      async chat(request) {
        callCount += 1;
        if (callCount === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "sub-1", name: "task", args: { agent: "general", prompt: "one" } },
              { id: "sub-2", name: "task", args: { agent: "general", prompt: "two" } },
            ],
            finishReason: "stop",
          };
        }
        return { content: "done", toolCalls: [], finishReason: "stop" };
      },
    },
    permissionMode: "default",
    permissionEngine: new PermissionEngine([], "ask"),
    subagentManager: {
      async spawn(def, _task, options) {
        await options.approveTool({ tool: "writeFile", args: {}, reason: "write", turn: 1 });
        return { name: def.name, output: "ok", toolsUsed: [], summary: "ok", success: true, turns: 1 };
      },
    },
    subagents: defaultHelper,
    approveTool: async (request) => { seenScopes.push(request.scope); return true; },
    ui: new NullUI(),
    maxTurns: 3,
  });
  assert.equal(result.finalContent, "done");
  assert.deepEqual(seenScopes, ["subagent:sub-1", "subagent:sub-2"]);
});

test("explicit task deny rules and a deny fallback still block helpers", async () => {
  for (const permissionEngine of [new PermissionEngine([{ tool: "task", decision: "deny" }], "ask"), new PermissionEngine([], "deny")]) {
    const seen = [];
    const result = await runAgentLoop({
      prompt: "delegate", workspace, provider: delegatingProvider(), permissionMode: "default", permissionEngine,
      subagentManager: recordingManager(seen), subagents: defaultHelper, approveTool: async () => true, ui: new NullUI(), maxTurns: 3,
    });
    assert.equal(seen.length, 0);
    assert.match(result.messages.find((message) => message.role === "tool").content, /Permission denied for tool: task/);
  }
});

test("an explicit task ask rule still asks before starting a helper", async () => {
  const seen = [];
  const approvals = [];
  const result = await runAgentLoop({
    prompt: "delegate", workspace, provider: delegatingProvider(), permissionMode: "default",
    permissionEngine: new PermissionEngine([{ tool: "task", decision: "ask" }], "ask"),
    subagentManager: recordingManager(seen), subagents: defaultHelper,
    approveTool: async (request) => { approvals.push(request.tool); return false; }, ui: new NullUI(), maxTurns: 3,
  });
  assert.deepEqual(approvals, ["task"]);
  assert.equal(seen.length, 0);
  assert.equal(result.finalContent, "done");
});

async function trackedRun(spawn, { signal } = {}) {
  const events = [];
  const provider = scriptedProvider([
    { toolCalls: [{ id: "call-9", name: "task", args: { agent: "explore", prompt: "Map it. token=abcdefgh1234" } }] },
    { content: "Parent finished." },
  ]);
  const result = await runAgentLoop({
    prompt: "delegate", workspace, provider, subagentManager: { spawn }, subagents: helpers,
    approveTool: async () => true, trackAgents: true, maxTurns: 3, signal,
    ui: { onEvent: (event) => { events.push(event); } },
  });
  const agents = events.filter(({ type }) => type === "agent_started" || type === "agent_finished");
  return { result, events, agents };
}

test("tracked helpers report start and finish with timing, status and a bounded summary", async () => {
  const { agents, events } = await trackedRun(async (def) => ({
    name: def.name, output: "Done. " + "x".repeat(SUBAGENT_EVENT_LIMITS.summary + 500), toolsUsed: ["grep"], summary: "s", success: true, turns: 2,
  }));
  assert.deepEqual(agents.map(({ type }) => type), ["agent_started", "agent_finished"]);
  const [started, finished] = agents.map(({ data }) => data);
  assert.deepEqual([started.id, started.name, started.status, started.task], ["call-9", "explore", "running", "Map it. token=[redacted]"]);
  assert.equal(started.prompt, started.task);
  assert.doesNotMatch(JSON.stringify(started), /abcdefgh1234/);
  assert.ok(!Number.isNaN(Date.parse(started.startedAt)));
  assert.deepEqual([finished.id, finished.name, finished.status, finished.success, finished.turns], ["call-9", "explore", "completed", true, 2]);
  assert.equal(finished.startedAt, started.startedAt);
  assert.ok(Date.parse(finished.finishedAt) >= Date.parse(started.startedAt));
  assert.equal(typeof finished.durationMs, "number");
  assert.equal(finished.summary.length, SUBAGENT_EVENT_LIMITS.summary);
  assert.equal(finished.summaryTruncated, true);
  // The saved tool result carries the duration, so reloaded history can show it.
  const end = events.find(({ type, data }) => type === "tool_end" && data.id === "call-9").data;
  assert.equal(typeof end.result.durationMs, "number");
  assert.deepEqual([end.display.subagent.status, end.display.subagent.durationMs], ["completed", end.result.durationMs]);
});

test("a helper that throws still finishes exactly once, as failed", async () => {
  const { agents } = await trackedRun(async () => { throw new Error("provider exploded"); });
  assert.deepEqual(agents.map(({ type }) => type), ["agent_started", "agent_finished"]);
  assert.deepEqual([agents[1].data.status, agents[1].data.error, agents[1].data.success], ["failed", "provider exploded", false]);
});

test("stopping the run while a helper works finishes it as stopped", async () => {
  const controller = new AbortController();
  const { agents, result } = await trackedRun(async (def) => {
    controller.abort();
    return { name: def.name, output: "", toolsUsed: [], summary: "", success: false, turns: 1, error: "Run stopped" };
  }, { signal: controller.signal });
  assert.equal(result.stopReason, "aborted");
  assert.deepEqual(agents.map(({ type, data }) => [type, data.status]), [["agent_started", "running"], ["agent_finished", "stopped"]]);
});

test("adjacent calls of the host's parallel tool run together up to its limit and are recorded in order", async () => {
  const run = async (limit, names) => {
    let active = 0;
    let peak = 0;
    const provider = scriptedProvider([
      { toolCalls: names.map((name, index) => ({ id: `c${index}`, name, args: { index } })) },
      { content: "done" },
    ]);
    const spec = (name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
    const result = await runAgentLoop({
      prompt: "go", workspace, provider, maxTurns: 3, approveTool: async () => true,
      hostTools: { specs: [spec("delegate_task"), spec("other")], parallel: { tool: "delegate_task", limit },
        async execute(name, args) {
          peak = Math.max(peak, ++active);
          // Later calls finish first.
          await new Promise((resolve) => setTimeout(resolve, 40 - args.index * 8));
          active--;
          return { name, index: args.index };
        } },
    });
    const ids = result.messages.filter(({ role }) => role === "tool").map(({ toolCallId }) => toolCallId);
    assert.deepEqual(ids, names.map((_, index) => `c${index}`));
    return peak;
  };
  const four = Array(4).fill("delegate_task");
  assert.equal(await run(4, four), 4);
  assert.equal(await run(2, four), 2);
  assert.equal(await run(1, four), 1);
  assert.equal(await run(4, ["other", "other", "delegate_task", "other"]), 1);
});

/** Three adjacent delegate_task calls. Returns tool results by call, the order of asks and starts, and the peak overlap. */
async function delegateBatch({ rules = [], execute = async () => "ok", ...options } = {}) {
  const log = [];
  let active = 0;
  let peak = 0;
  const result = await runAgentLoop({
    prompt: "go", workspace, maxTurns: 3, permissionEngine: new PermissionEngine(rules),
    provider: scriptedProvider([
      { toolCalls: [0, 1, 2].map((index) => ({ id: `c${index}`, name: "delegate_task", args: { index } })) }, { content: "done" }]),
    hostTools: { specs: [{ name: "delegate_task", description: "d", inputSchema: { type: "object", properties: {} } }],
      parallel: { tool: "delegate_task", limit: 4 },
      async execute(_name, { index }, context) {
        log.push(`start ${index}`);
        peak = Math.max(peak, ++active);
        try { await new Promise((resolve) => setTimeout(resolve, 10)); return await execute(index, context); }
        finally { active--; }
      } },
    ...options,
    ...(options.approve ? { approveTool: async ({ args }) => { log.push(`ask ${args.index}`); return options.approve(args.index); } } : {}),
  });
  return { result, log, peak, results: result.messages.filter(({ role }) => role === "tool").map(({ content }) => content) };
}
const ASK = [{ tool: "delegate_task", decision: "ask" }];

test("parallel delegates that need approval are asked and run one at a time", async () => {
  const asked = await delegateBatch({ rules: ASK, approve: (index) => index !== 1 });
  assert.deepEqual(asked.log, ["ask 0", "start 0", "ask 1", "ask 2", "start 2"]);
  assert.equal(asked.peak, 1);
  assert.match(asked.results[1], /Permission denied by user/);

  // Nothing to ask: bypass and allowed calls overlap, denied ones never start.
  const never = () => assert.fail("must not ask");
  assert.equal((await delegateBatch({ rules: ASK, permissionMode: "bypass", approve: never })).peak, 3);
  assert.equal((await delegateBatch({ approve: never })).peak, 3);
  const denied = await delegateBatch({ rules: [{ tool: "delegate_task", decision: "deny" }], approve: never });
  assert.deepEqual(denied.log, []);
  assert.ok(denied.results.every((content) => /Permission denied/.test(content)));
});

test("denying one delegate with guidance, or pausing, skips the delegates after it", async () => {
  let steer = false;
  const guidance = { hasPending: () => steer, hasSteerPending: () => steer, delivered() {}, close() {},
    take() { steer = false; return [{ id: "g", text: "Do it yourself", submittedAt: 0 }]; } };
  const steered = await delegateBatch({ rules: ASK, guidance, approve: () => { steer = true; return false; } });
  assert.deepEqual(steered.log, ["ask 0"]);
  assert.equal(steered.results.length, 3);

  let paused = false;
  const pause = await delegateBatch({ rules: ASK, pauseRequested: () => paused, approve: () => { paused = true; return true; } });
  assert.deepEqual(pause.log, ["ask 0", "start 0"]);
  assert.equal(pause.result.stopReason, "paused");
});

test("stopping the run ends every parallel delegate and records one result for each", async () => {
  const controller = new AbortController();
  const signals = [];
  const { result, results } = await delegateBatch({ signal: controller.signal, execute: async (index, { signal }) => {
    signals.push(signal.aborted);
    if (index === 0) controller.abort();
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    throw new Error("stopped");
  } });
  assert.equal(result.stopReason, "aborted");
  assert.equal(signals.length, 3);
  assert.equal(results.length, 3);
  assert.ok(results.every((content) => /Run stopped/.test(content)));
});

test("a long helper task reaches the helper whole but is bounded in agent_started", async () => {
  const prompt = "x".repeat(SUBAGENT_EVENT_LIMITS.task + 500);
  const events = [];
  let received;
  await runAgentLoop({
    prompt: "go", workspace, subagents: helpers, approveTool: async () => true, trackAgents: true, maxTurns: 3,
    provider: scriptedProvider([{ toolCalls: [{ id: "c", name: "task", args: { agent: "explore", prompt } }] }, { content: "done" }]),
    subagentManager: { async spawn(def, task) { received = task; return { name: def.name, output: "ok", toolsUsed: [], summary: "ok", success: true, turns: 1 }; } },
    ui: { onEvent: (event) => { events.push(event); } },
  });
  const { data } = events.find(({ type }) => type === "agent_started");
  assert.equal(received, prompt);
  assert.deepEqual([data.prompt.length, data.task.length, data.taskTruncated], [SUBAGENT_EVENT_LIMITS.task, SUBAGENT_EVENT_LIMITS.task, true]);
});
