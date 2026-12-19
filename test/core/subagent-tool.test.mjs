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
