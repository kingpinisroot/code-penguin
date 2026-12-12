import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const codexAvailable = spawnSync("codex", ["--version"], { stdio: "ignore" }).status === 0;

// Generate the protocol from the installed Codex version instead of trusting
// the hand-written fixture. The output goes to a temporary directory only.
test("the Codex adapter uses methods and fields present in the official App Server schema",
  { skip: !codexAvailable && "codex is not installed", timeout: 60_000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "penguin-codex-schema-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await execFileAsync("codex", ["app-server", "generate-ts", "--out", directory]);
    const read = (file) => readFile(join(directory, file), "utf8");

    const threadStart = await read("v2/ThreadStartParams.ts");
    for (const field of ["sandbox", "approvalPolicy", "approvalsReviewer", "cwd", "model"]) {
      assert.match(threadStart, new RegExp(`\\b${field}\\b`), `ThreadStartParams.${field}`);
    }
    const threadResume = await read("v2/ThreadResumeParams.ts");
    for (const field of ["threadId", "excludeTurns", "sandbox", "approvalPolicy"]) {
      assert.match(threadResume, new RegExp(`\\b${field}\\b`), `ThreadResumeParams.${field}`);
    }
    const turnStart = await read("v2/TurnStartParams.ts");
    for (const field of ["threadId", "input", "model", "effort"]) {
      assert.match(turnStart, new RegExp(`\\b${field}\\b`), `TurnStartParams.${field}`);
    }
    const userInput = await read("v2/UserInput.ts");
    assert.match(userInput, /"type": "text"/);
    assert.match(userInput, /text_elements/);
    assert.match(userInput, /"type": "image"/);

    const serverRequests = await read("ServerRequest.ts");
    for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"]) {
      assert.ok(serverRequests.includes(method), method);
    }
    const notifications = await read("ServerNotification.ts");
    for (const method of ["turn/started", "turn/completed", "item/agentMessage/delta",
      "item/reasoning/summaryTextDelta", "item/started", "item/completed", "thread/tokenUsage/updated"]) {
      assert.ok(notifications.includes(method), method);
    }
    const usage = await read("v2/TokenUsageBreakdown.ts");
    for (const field of ["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "reasoningOutputTokens"]) {
      assert.match(usage, new RegExp(`\\b${field}\\b`), field);
    }
    assert.match(await read("v2/FileChangeRequestApprovalParams.ts"), /grantRoot/);
    assert.match(await read("v2/Model.ts"), /supportedReasoningEfforts/);
  });
