import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { codexRuntime } from "../../src/runtime/codex.ts";
import { codexRequest } from "../../src/runtime/codex-interactions.ts";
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

    // Check serialized adapter messages against generated vendor types, including
    // required nested fields. No authenticated vendor thread is opened.
    const peer = fileURLToPath(new URL("./peer.mjs", import.meta.url));
    await writeFile(join(directory, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${peer}" "$@"\n`, { mode: 0o700 });
    const old = process.env.PATH;
    process.env.PATH = directory + ":" + old;
    t.after(() => { process.env.PATH = old; });
    const turn = { cwd: directory, policy: "workspace-write", prompt: "schema",
      skills: [{ name: "test", instructions: "fixture" }], attachments: [], signal: new AbortController().signal,
      onThread: async () => {}, onSteer() {}, onEvent() {}, canEdit: async () => true, approve: async () => true,
      interact: async () => ({ allow: true, answers: { choice: ["yes"] }, content: { ok: true } }) };
    const result = await codexRuntime.run(turn);
    assert.equal(result.state, "completed", result.error);
    const outgoing = { TurnStartParams: JSON.parse(await read("turn.json")),
      PermissionsRequestApprovalResponse: await codexRequest(turn, "item/permissions/requestApproval",
        { permissions: { fileSystem: { write: [directory] } } }, true, new Map()),
      ToolRequestUserInputResponse: await codexRequest(turn, "item/tool/requestUserInput",
        { questions: [{ id: "choice" }] }, true, new Map()),
      McpServerElicitationRequestResponse: await codexRequest(turn, "mcpServer/elicitation/request",
        { mode: "form" }, true, new Map()) };
    const check = Object.entries(outgoing).map(([type, value]) =>
      `const test${type}: import("./v2/${type}").${type} = ${JSON.stringify(value)};`).join("\n");
    await writeFile(join(directory, "check.ts"), check);
    const compiler = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));
    await execFileAsync(process.execPath, [compiler, "--strict", "--noEmit", "--skipLibCheck", "--target", "es2022",
      "--moduleResolution", "bundler", "check.ts"], { cwd: directory }).catch((error) => assert.fail(error.stdout || error.message));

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
    for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval",
      "item/permissions/requestApproval", "mcpServer/elicitation/request", "item/tool/requestUserInput"]) {
      assert.ok(serverRequests.includes(method), method);
    }
    for (const [file, fields] of Object.entries({
      PermissionsRequestApprovalResponse: ["permissions", "scope"],
      ToolRequestUserInputResponse: ["answers"],
      McpServerElicitationRequestResponse: ["action", "content", "_meta"],
      AdditionalFileSystemPermissions: ["read", "write", "entries"],
    })) {
      const type = await read(`v2/${file}.ts`);
      for (const field of fields) assert.ok(type.includes(field), `${file}.${field}`);
    }
    const notifications = await read("ServerNotification.ts");
    for (const method of ["turn/started", "turn/completed", "item/agentMessage/delta",
      "item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/started", "item/completed", "thread/tokenUsage/updated"]) {
      assert.ok(notifications.includes(method), method);
    }
    const usage = await read("v2/TokenUsageBreakdown.ts");
    for (const field of ["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "reasoningOutputTokens"]) {
      assert.match(usage, new RegExp(`\\b${field}\\b`), field);
    }
    assert.match(await read("v2/FileChangeRequestApprovalParams.ts"), /grantRoot/);
    assert.match(await read("v2/Model.ts"), /supportedReasoningEfforts/);
  });
