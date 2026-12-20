import assert from "node:assert/strict";
import { test } from "node:test";
import { ORCHESTRATOR_HINT, ORCHESTRATOR_TOOL_NAMES, orchestratorHint, orchestratorInstructions, SHELL_GUIDANCE }
  from "../../src/runtime/orchestrator-tools.ts";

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
