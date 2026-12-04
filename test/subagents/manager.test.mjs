// Integration tests for the production SubagentManager
// (src/subagents/manager.ts) driven by an injected fake LlmProvider. Each
// subagent runs the real agent loop against a temp workspace; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  SubagentManager,
  getSubagent,
  registerSubagent,
} from "../../src/subagents/manager.ts";

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-subagent-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Fake LlmProvider that replays scripted responses and records requests. */
function providerWith(steps, requests = []) {
  let calls = 0;
  return {
    id: "fake",
    get callCount() {
      return calls;
    },
    async chat(request) {
      requests.push(request);
      const step = steps[calls];
      calls++;
      if (!step) throw new Error(`fake provider exhausted after ${calls - 1} calls`);
      return step(request, calls);
    },
  };
}

function lastUserMessage(request) {
  return request.messages.findLast((message) => message.role === "user")?.content ?? "";
}

test("spawn runs the real loop with an injected provider and returns a structured result", async (t) => {
  const ws = await workspace(t);
  await fs.writeFile(path.join(ws, "note.txt"), "hello note\n", "utf8");
  const requests = [];
  const provider = providerWith(
    [
      () => ({
        content: "Reading the note",
        toolCalls: [
          { id: "r1", name: "readFile", args: { path: "note.txt" } },
          { id: "r2", name: "readFile", args: { path: "note.txt" } },
        ],
      }),
      () => ({ content: "The note says hello note", toolCalls: [] }),
    ],
    requests,
  );
  const def = {
    name: "reader",
    description: "Reads files.",
    prompt: "Read the note carefully.",
    model: "fake-model",
  };

  const result = await new SubagentManager().spawn(def, "Read note.txt", {
    provider,
    workspace: ws,
    permissionMode: "bypass",
    maxTurns: 5,
  });

  assert.equal(result.name, "reader");
  assert.equal(result.success, true);
  assert.equal(result.turns, 2);
  assert.deepEqual(result.toolsUsed, ["readFile"]);
  assert.equal(result.output, "The note says hello note");
  assert.equal(result.summary, "The note says hello note");
  assert.equal(result.error, undefined);

  const system = requests[0].messages[0];
  assert.equal(system.role, "system");
  assert.match(system.content, /Penguin helper agent named "reader"/);
  assert.match(system.content, /Reads files\./);
  assert.match(system.content, /Read the note carefully\./);
  assert.match(system.content, /isolated from the parent conversation/);
  assert.equal(requests[0].model, "fake-model");

  const toolMessages = requests[1].messages.filter((message) => message.role === "tool");
  assert.equal(toolMessages.length, 2);
  assert.equal(toolMessages[0].toolCallId, "r1");
  assert.equal(toolMessages[1].toolCallId, "r2");
  assert.match(toolMessages[0].content, /hello note/);
});

test("an unknown tool call is fed back as an error and the subagent recovers", async (t) => {
  const ws = await workspace(t);
  const requests = [];
  const provider = providerWith(
    [
      () => ({ content: "", toolCalls: [{ id: "u1", name: "notARealTool", args: { x: 1 } }] }),
      () => ({ content: "recovered after tool error", toolCalls: [] }),
    ],
    requests,
  );

  const result = await new SubagentManager().spawn(
    { name: "explorer", description: "Explores.", prompt: "Try things." },
    "use a bogus tool",
    { provider, workspace: ws, permissionMode: "bypass" },
  );

  assert.equal(result.success, true);
  assert.equal(result.turns, 2);
  assert.deepEqual(result.toolsUsed, ["notARealTool"]);
  assert.equal(result.output, "recovered after tool error");
  const toolMessage = requests[1].messages.find((message) => message.role === "tool");
  assert.match(toolMessage.content, /Unknown or disallowed tool: notARealTool/);
  assert.deepEqual(JSON.parse(toolMessage.content), {
    error: "Unknown or disallowed tool: notARealTool",
    tool: "notARealTool",
  });
});

test("maxTurns from the definition and from options both bound the loop", async (t) => {
  const ws = await workspace(t);
  await fs.writeFile(path.join(ws, "note.txt"), "loop\n", "utf8");

  let calls = 0;
  const alwaysTool = {
    id: "fake",
    async chat() {
      calls++;
      return {
        content: `turn ${calls}`,
        toolCalls: [{ id: `t${calls}`, name: "readFile", args: { path: "note.txt" } }],
      };
    },
  };
  const manager = new SubagentManager();

  const fromDef = await manager.spawn(
    { name: "looper", description: "Loops.", prompt: "Never finish.", maxTurns: 2 },
    "loop forever",
    { provider: alwaysTool, workspace: ws, permissionMode: "bypass" },
  );
  assert.equal(calls, 2);
  assert.equal(fromDef.turns, 2);
  assert.equal(fromDef.success, true);
  assert.equal(fromDef.output, "turn 2");
  assert.deepEqual(fromDef.toolsUsed, ["readFile"]);

  calls = 0;
  const fromOptions = await manager.spawn(
    { name: "looper2", description: "Loops.", prompt: "Never finish." },
    "loop forever",
    { provider: alwaysTool, workspace: ws, permissionMode: "bypass", maxTurns: 1 },
  );
  assert.equal(calls, 1);
  assert.equal(fromOptions.turns, 1);
});

test("a provider failure becomes a failed SubagentResult instead of throwing", async (t) => {
  const ws = await workspace(t);
  const provider = {
    id: "fake",
    async chat() {
      throw new Error("provider exploded");
    },
  };

  const result = await new SubagentManager().spawn(
    { name: "doomed", description: "Fails.", prompt: "Do it." },
    "run",
    { provider, workspace: ws, permissionMode: "bypass" },
  );

  assert.equal(result.name, "doomed");
  assert.equal(result.success, false);
  assert.equal(result.error, "provider exploded");
  assert.equal(result.turns, 0);
  assert.equal(result.output, "");
  assert.deepEqual(result.toolsUsed, []);
  assert.match(result.summary, /Subagent "doomed" failed: provider exploded/);
});

test("runParallel caps concurrency and returns results in task order", async (t) => {
  const ws = await workspace(t);
  let active = 0;
  let maxActive = 0;
  const provider = {
    id: "fake",
    async chat(request) {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { content: `done:${lastUserMessage(request)}`, toolCalls: [] };
      } finally {
        active--;
      }
    },
  };
  const tasks = Array.from({ length: 5 }, (_, index) => ({
    def: { name: `agent-${index}`, description: "d", prompt: "p" },
    task: `task-${index}`,
  }));

  const results = await new SubagentManager().runParallel(
    tasks,
    { provider, workspace: ws, permissionMode: "bypass" },
    2,
  );

  assert.equal(results.length, 5);
  assert.deepEqual(results.map((result) => result.name), tasks.map((task) => task.def.name));
  assert.deepEqual(
    results.map((result) => result.output),
    tasks.map((_, index) => `done:task-${index}`),
  );
  assert.deepEqual(results.map((result) => result.turns), [1, 1, 1, 1, 1]);
  assert.ok(results.every((result) => result.success));
  assert.equal(maxActive, 2);
});

test("runParallel isolates a failing task without disturbing the others", async (t) => {
  const ws = await workspace(t);
  const provider = {
    id: "fake",
    async chat(request) {
      const prompt = lastUserMessage(request);
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (prompt.includes("explode")) throw new Error("planned failure");
      return { content: `ok:${prompt}`, toolCalls: [] };
    },
  };
  const tasks = [
    { def: { name: "a0", description: "d", prompt: "p" }, task: "ok-0" },
    { def: { name: "a1", description: "d", prompt: "p" }, task: "explode-1" },
    { def: { name: "a2", description: "d", prompt: "p" }, task: "ok-2" },
  ];

  const results = await new SubagentManager().runParallel(
    tasks,
    { provider, workspace: ws, permissionMode: "bypass" },
    2,
  );

  assert.deepEqual(results.map((result) => result.name), ["a0", "a1", "a2"]);
  assert.equal(results[0].success, true);
  assert.equal(results[0].output, "ok:ok-0");
  assert.equal(results[1].success, false);
  assert.equal(results[1].error, "planned failure");
  assert.deepEqual(results[1].toolsUsed, []);
  assert.equal(results[2].success, true);
  assert.equal(results[2].output, "ok:ok-2");
});

test("runParallel with no tasks returns an empty array without calling the provider", async (t) => {
  const ws = await workspace(t);
  let called = false;
  const provider = {
    id: "fake",
    async chat() {
      called = true;
      return { content: "unexpected", toolCalls: [] };
    },
  };

  const results = await new SubagentManager().runParallel([], { provider, workspace: ws });

  assert.deepEqual(results, []);
  assert.equal(called, false);
});

test("subagent registry stores and resolves definitions", () => {
  const def = { name: "registry-test-agent", description: "d", prompt: "p" };
  registerSubagent(def);
  assert.equal(getSubagent("registry-test-agent"), def);
  assert.equal(getSubagent("registry-test-missing"), undefined);
});
