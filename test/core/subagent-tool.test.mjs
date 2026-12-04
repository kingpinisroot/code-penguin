import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runAgentLoop } from "../../src/core/loop.ts";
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
