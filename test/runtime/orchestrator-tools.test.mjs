import assert from "node:assert/strict";
import { test } from "node:test";
import { callOrchestratorTool, failedDelegation, isRunTool, ORCHESTRATOR_HINT, ORCHESTRATOR_TOOL_NAMES, orchestratorHint, orchestratorInstructions, REQUEST_SECRET_TOOL_SPEC,
  SECRET_GUIDANCE, SHELL_GUIDANCE, SHELL_TOOL_SPEC } from "../../src/runtime/orchestrator-tools.ts";
import { capabilityGuidance } from "../../src/runtime/prompt.ts";

test("the turn hint and server instructions describe only the tools that are served", () => {
  const lead = [...ORCHESTRATOR_TOOL_NAMES, "artifactWrite"];
  assert.equal(orchestratorHint(), ORCHESTRATOR_HINT);
  assert.equal(orchestratorHint(lead), ORCHESTRATOR_HINT);
  assert.equal(orchestratorHint([...lead, "shell"]), `${ORCHESTRATOR_HINT}\n[Code Penguin] ${SHELL_GUIDANCE}`);
  // A delegate's endpoint serves the shell alone: no delegation lines.
  assert.equal(orchestratorHint(["shell"]), `[Code Penguin] ${SHELL_GUIDANCE}`);

  assert.ok(orchestratorInstructions(["artifactWrite"]).startsWith(ORCHESTRATOR_HINT));
  assert.doesNotMatch(orchestratorInstructions(["artifactWrite"]), /penguin_orchestrator server instead/);
  assert.equal(orchestratorInstructions(["shell"], false), `[Code Penguin] ${SHELL_GUIDANCE}`);
});

test("request_secret is a served desktop tool with its own guidance, and the shell takes secret names", () => {
  assert.equal(isRunTool("request_secret"), true);
  assert.equal(REQUEST_SECRET_TOOL_SPEC.name, "request_secret");
  assert.deepEqual(SHELL_TOOL_SPEC.inputSchema.properties.secrets.items, { type: "string" });
  assert.equal(orchestratorHint(["shell", "request_secret"]), `[Code Penguin] ${SHELL_GUIDANCE}\n[Code Penguin] ${SECRET_GUIDANCE}`);
  assert.match(orchestratorInstructions(["shell", "request_secret"], false), /request_secret instead of asking/);
  assert.doesNotMatch(orchestratorHint(["shell"]), /request_secret/);
  assert.ok(capabilityGuidance(["bash", "request_secret"]).includes(SECRET_GUIDANCE));
  assert.ok(!capabilityGuidance(["bash"]).includes(SECRET_GUIDANCE));
});

test("every runtime reaches the four delegation tools the same way, and a background start is no failure", async () => {
  const calls = [];
  const orchestrator = Object.fromEntries(["capabilities", "delegate", "taskStatus", "taskCancel"].map((name) =>
    [name, async (args, callId) => { calls.push([name, args, callId]); return { status: "running" }; }]));
  for (const name of ORCHESTRATOR_TOOL_NAMES) await callOrchestratorTool(orchestrator, name, { taskId: "t" }, "call");
  assert.deepEqual(calls.map(([name, , callId]) => [name, callId]),
    [["capabilities", undefined], ["delegate", "call"], ["taskStatus", undefined], ["taskCancel", undefined]]);
  assert.deepEqual(["running", "queued", "completed", "failed", "stopped"].map((status) => failedDelegation("delegate_task", { status })),
    [false, false, false, true, true]);
  assert.equal(failedDelegation("task_status", { status: "failed" }), false);
});
