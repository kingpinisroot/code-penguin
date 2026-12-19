import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { GUIDANCE_LIMITS, GuidanceQueue } from "../../src/core/guidance.ts";
import { runAgentLoop } from "../../src/core/loop.ts";

function queue() {
  const updates = [];
  let next = 0;
  const guidance = new GuidanceQueue({ onUpdate: (update) => updates.push(update), id: () => `g${++next}`, now: () => 1 });
  return { guidance, updates, statuses: () => updates.map(({ id, status, reason }) => [id, status, ...(reason ? [reason] : [])]) };
}

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "penguin-guidance-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const roles = (messages) => messages.filter(({ role }) => role !== "system").map(({ role, content }) => `${role}:${content}`);

test("the queue bounds, orders, cancels and always reports a terminal status", () => {
  const { guidance, updates, statuses } = queue();
  assert.deepEqual(guidance.submit("  "), { accepted: false, reason: "invalid" });
  assert.deepEqual(guidance.submit(42), { accepted: false, reason: "invalid" });
  assert.deepEqual(guidance.submit("x".repeat(GUIDANCE_LIMITS.textBytes + 1)), { accepted: false, reason: "invalid" });
  for (let index = 1; index <= GUIDANCE_LIMITS.pending; index++) {
    assert.deepEqual(guidance.submit(` note ${index} `), { accepted: true, id: `g${index}`, position: index });
  }
  assert.deepEqual(guidance.submit("one too many"), { accepted: false, reason: "full" });
  assert.deepEqual(updates[0], { id: "g1", status: "queued", text: "note 1", position: 1, at: 1 });

  assert.equal(guidance.cancel("g2"), "cancelled");
  assert.equal(guidance.cancel("g2"), "closed");
  assert.equal(guidance.cancel("nope"), "unknown");
  const taken = guidance.take();
  assert.deepEqual(taken.map(({ id, text }) => [id, text]), [["g1", "note 1"], ["g3", "note 3"], ["g4", "note 4"], ["g5", "note 5"]]);
  assert.equal(guidance.cancel("g1"), "delivering");
  guidance.delivered("g1", { turn: 2, eventIndex: 7 });
  guidance.delivered("g1", { turn: 3 }); // reported once
  assert.equal(guidance.cancel("g1"), "delivered");
  guidance.submit("late but before the end");
  guidance.close("completed");
  guidance.close("stopped"); // idempotent
  assert.deepEqual(guidance.submit("after the end"), { accepted: false, reason: "closed" });
  assert.deepEqual(guidance.take(), []);
  assert.deepEqual(statuses().filter(([, status]) => status !== "queued"), [
    ["g2", "cancelled", "user"], ["g1", "delivered"],
    // Taken but unconfirmed items and waiting items are reported, never dropped.
    ["g3", "not_delivered", "run_completed"], ["g4", "not_delivered", "run_completed"], ["g5", "not_delivered", "run_completed"],
    ["g6", "not_delivered", "run_completed"],
  ]);
  assert.deepEqual(updates.find((update) => update.status === "delivered"), { id: "g1", status: "delivered", turn: 2, eventIndex: 7, at: 1 });

  const stopped = queue();
  stopped.guidance.submit("stop me");
  stopped.guidance.close("stopped");
  assert.deepEqual(stopped.statuses(), [["g1", "queued"], ["g1", "cancelled", "run_stopped"]]);
});

test("guidance waits for the model-turn boundary and follows the tool results", async (t) => {
  const dir = await workspace(t);
  const { guidance, statuses, updates } = queue();
  const requests = [];
  const persisted = [];
  let call = 0;
  const result = await runAgentLoop({
    prompt: "list files", workspace: dir, permissionMode: "bypass", guidance,
    provider: { id: "scripted", async chat(request) {
      requests.push(roles(request.messages));
      if (call++ === 0) {
        // Arrives while the provider call is running: it must not change it.
        assert.equal(guidance.submit("Only the top level, please.").accepted, true);
        assert.equal(guidance.submit("And sort them.").accepted, true);
        return { content: "", toolCalls: [{ id: "t1", name: "listFiles", args: { path: "." } }], finishReason: "tool_calls" };
      }
      return { content: "Sorted top-level files.", toolCalls: [], finishReason: "stop" };
    } },
    onMessage: (message, meta) => {
      persisted.push([message.role, message.content.slice(0, 40), meta?.guidance?.id]);
      return { eventIndex: persisted.length - 1 };
    },
  });
  assert.equal(result.stopReason, "complete");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], ["user:list files"]);
  const second = requests[1];
  assert.match(second[2], /^tool:/);
  assert.deepEqual(second.slice(3), ["user:Only the top level, please.", "user:And sort them."]);
  assert.deepEqual(persisted.filter(([role]) => role === "user"),
    [["user", "list files", undefined], ["user", "Only the top level, please.", "g1"], ["user", "And sort them.", "g2"]]);
  assert.deepEqual(statuses(), [["g1", "queued"], ["g2", "queued"], ["g1", "delivered"], ["g2", "delivered"]]);
  assert.deepEqual(updates.filter(({ status }) => status === "delivered").map(({ turn, eventIndex }) => [turn, eventIndex]), [[2, 3], [2, 4]]);
  assert.equal(guidance.closed, true);
});

test("guidance sent during the final answer gets its own model turn", async (t) => {
  const dir = await workspace(t);
  const { guidance, statuses } = queue();
  const requests = [];
  const result = await runAgentLoop({
    prompt: "summarize", workspace: dir, permissionMode: "bypass", guidance,
    provider: { id: "scripted", async chat(request) {
      requests.push(roles(request.messages));
      if (requests.length === 1) guidance.submit("Make it shorter.");
      return { content: requests.length === 1 ? "A long summary." : "Short.", toolCalls: [], finishReason: "stop" };
    } },
  });
  assert.equal(result.finalContent, "Short.");
  assert.deepEqual(requests[1], ["user:summarize", "assistant:A long summary.", "user:Make it shorter."]);
  assert.deepEqual(statuses(), [["g1", "queued"], ["g1", "delivered"]]);
});

test("guidance the run can no longer deliver is reported with the reason", async (t) => {
  const dir = await workspace(t);
  const scripted = (submit, answer) => ({ id: "scripted", async chat() { submit(); return answer(); } });

  // The turn limit is reached.
  const limited = queue();
  await runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", guidance: limited.guidance, maxTurns: 1,
    provider: scripted(() => limited.guidance.submit("one more thing"), () => ({ content: "done", toolCalls: [], finishReason: "stop" })) });
  assert.deepEqual(limited.statuses(), [["g1", "queued"], ["g1", "not_delivered", "max_turns"]]);

  // The provider fails.
  const failed = queue();
  await assert.rejects(runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", guidance: failed.guidance,
    provider: scripted(() => failed.guidance.submit("hint"), () => { throw new Error("provider down"); }) }), /provider down/);
  assert.deepEqual(failed.statuses(), [["g1", "queued"], ["g1", "not_delivered", "run_failed"]]);

  // The user stops the run.
  const stopped = queue();
  const controller = new AbortController();
  const result = await runAgentLoop({ prompt: "go", workspace: dir, permissionMode: "bypass", guidance: stopped.guidance, signal: controller.signal,
    provider: scripted(() => { stopped.guidance.submit("hint"); controller.abort(); },
      () => ({ content: "", toolCalls: [{ id: "t", name: "listFiles", args: { path: "." } }], finishReason: "tool_calls" })) });
  assert.equal(result.stopReason, "aborted");
  assert.deepEqual(stopped.statuses(), [["g1", "queued"], ["g1", "cancelled", "run_stopped"]]);
});

test("steer priority skips unstarted tool calls in the current batch and starts the next turn", async (t) => {
  const dir = await workspace(t);
  await import("node:fs/promises").then(({ writeFile }) => writeFile(join(dir, "kept.txt"), "hello"));
  const { guidance, updates, statuses } = queue();
  assert.equal(guidance.hasSteerPending(), false);
  const requests = [];
  const executedTools = [];
  let turn = 0;
  const result = await runAgentLoop({
    prompt: "inspect workspace", workspace: dir, permissionMode: "bypass", guidance,
    ui: {
      onEvent(event) {
        if (event.type === "tool_start" && event.data.id === "t1") {
          assert.deepEqual(guidance.submit("Stop scanning and read only kept.txt", "steer"),
            { accepted: true, id: "g1", position: 1 });
          assert.equal(guidance.hasSteerPending(), true);
        }
        if (event.type === "tool_end") executedTools.push(event.data.id);
      },
    },
    provider: {
      id: "scripted",
      async chat(request) {
        requests.push(roles(request.messages));
        if (turn++ === 0) {
          return {
            content: "",
            toolCalls: [
              { id: "t1", name: "listFiles", args: { path: "." } },
              { id: "t2", name: "readFile", args: { path: "kept.txt" } },
            ],
            finishReason: "tool_calls",
          };
        }
        return { content: "Steered response.", toolCalls: [], finishReason: "stop" };
      },
    },
  });
  assert.equal(result.finalContent, "Steered response.");
  assert.equal(updates[0].priority, "steer");
  assert.deepEqual(executedTools, ["t1"]);
  assert.equal(requests.length, 2);
  const skippedMsg = requests[1].find((line) => line.startsWith("tool:") && /notRun|steered/i.test(line));
  assert.ok(skippedMsg, "skipped tool message must still close the tool call");
  assert.equal(requests[1].at(-1), "user:Stop scanning and read only kept.txt");
  assert.deepEqual(statuses(), [["g1", "queued"], ["g1", "delivered"]]);
});

test("steer guidance cannot be cancelled once tool calls were skipped for it", async (t) => {
  const dir = await workspace(t);
  await import("node:fs/promises").then(({ writeFile }) => writeFile(join(dir, "kept.txt"), "hello"));
  const { guidance, statuses } = queue();
  let cancelResult;
  const requests = [];
  let turn = 0;
  const result = await runAgentLoop({
    prompt: "inspect workspace", workspace: dir, permissionMode: "bypass", guidance,
    ui: {
      onEvent(event) {
        if (event.type === "tool_start" && event.data.id === "t1") {
          guidance.submit("Only kept.txt matters", "steer");
        }
      },
    },
    onMessage(message) {
      if (message.role === "tool" && message.toolCallId === "t2") {
        cancelResult = guidance.cancel("g1");
      }
    },
    provider: {
      id: "scripted",
      async chat(request) {
        requests.push(roles(request.messages));
        if (turn++ === 0) {
          return {
            content: "",
            toolCalls: [
              { id: "t1", name: "listFiles", args: { path: "." } },
              { id: "t2", name: "readFile", args: { path: "kept.txt" } },
            ],
            finishReason: "tool_calls",
          };
        }
        return { content: "Redirected.", toolCalls: [], finishReason: "stop" };
      },
    },
  });
  assert.equal(result.finalContent, "Redirected.");
  assert.equal(cancelResult, "delivering");
  assert.equal(requests[1].at(-1), "user:Only kept.txt matters");
  assert.deepEqual(statuses(), [["g1", "queued"], ["g1", "delivered"]]);
});
