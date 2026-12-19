import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { codexRuntime } from "../../src/runtime/codex.ts";
import { codexRequest } from "../../src/runtime/codex-interactions.ts";
import { ORCHESTRATOR_TOOL_SPECS } from "../../src/runtime/orchestrator-tools.ts";
import { ARTIFACT_TOOL_SPEC, MEMORY_DRAFT_TOOL_SPEC } from "../../src/desktop/agent-tools.ts";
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
    const experimental = join(directory, "experimental");
    await execFileAsync("codex", ["app-server", "generate-ts", "--experimental", "--out", experimental]);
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

    // Delegation uses experimental dynamic tools; check them against the experimental schema.
    const readExperimental = (file) => readFile(join(experimental, file), "utf8");
    assert.match(await readExperimental("v2/ThreadStartParams.ts"), /\bdynamicTools\b/);
    assert.match(await readExperimental("InitializeCapabilities.ts"), /\bexperimentalApi\b/);
    assert.ok((await readExperimental("ServerRequest.ts")).includes("item/tool/call"));
    for (const field of ["callId", "threadId", "turnId", "tool", "arguments", "namespace"]) {
      assert.match(await readExperimental("v2/DynamicToolCallParams.ts"), new RegExp(`\\b${field}\\b`), `DynamicToolCallParams.${field}`);
    }
    const dynamicCheck = [
      `const spec: import("./v2/DynamicToolSpec").DynamicToolSpec = ${JSON.stringify({ type: "function",
        name: ORCHESTRATOR_TOOL_SPECS[1].name, description: ORCHESTRATOR_TOOL_SPECS[1].description,
        inputSchema: ORCHESTRATOR_TOOL_SPECS[1].inputSchema })};`,
      `const response: import("./v2/DynamicToolCallResponse").DynamicToolCallResponse = ${JSON.stringify(
        await codexRequest({ ...turn, orchestrator: { capabilities: async () => ({ runtimes: [] }), delegate: async () => ({}) } },
          "item/tool/call", { tool: "orchestrator_capabilities", arguments: {} }, true, new Map()))};`,
    ].join("\n");
    await writeFile(join(experimental, "check.ts"), dynamicCheck);
    await execFileAsync(process.execPath, [compiler, "--strict", "--noEmit", "--skipLibCheck", "--target", "es2022",
      "--moduleResolution", "bundler", "check.ts"], { cwd: experimental }).catch((error) => assert.fail(error.stdout || error.message));
  });

async function codexFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "penguin-codex-tools-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const peer = fileURLToPath(new URL("./peer.mjs", import.meta.url));
  const bin = join(directory, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${peer}" "$@"\n`, { mode: 0o700 });
  const old = process.env.PATH;
  process.env.PATH = bin + ":" + old;
  t.after(() => { process.env.PATH = old; });
  return directory;
}

const codexTurn = (cwd, prompt, extra = {}) => ({ cwd, policy: "read-only", prompt, attachments: [], signal: AbortSignal.timeout(8000),
  onThread: async () => {}, onSteer() {}, onEvent() {}, canEdit: async () => true, approve: async () => false, ...extra });

test("delegation reaches Codex as dynamic tools that only run for the active turn", async (t) => {
  const cwd = await codexFixture(t);
  const calls = [];
  const orchestrator = {
    async capabilities(args) { calls.push(["capabilities", args]); return { runtimes: [{ id: "codex" }], note: "token=secret-capability" }; },
    async delegate(args, callId) {
      calls.push(["delegate", args, callId]);
      if (args.task === "fail") throw new Error("delegate broke password=secret-delegate");
      return { subagentId: "sub-1", status: "completed", output: "done" };
    },
  };
  const result = await codexRuntime.run(codexTurn(cwd, "orchestrator", { orchestrator }));
  assert.equal(result.state, "completed", result.error);
  const [initialize] = (await readFile(join(cwd, "initialize.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(initialize.capabilities, { experimentalApi: true });
  const [start] = (await readFile(join(cwd, "thread-start.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(start.dynamicTools.map(({ type, name }) => [type, name]),
    [["function", "orchestrator_capabilities"], ["function", "delegate_task"]]);
  assert.equal(start.sandbox, "read-only", "delegation does not change the session policy");
  assert.equal(start.dynamicTools[1].inputSchema.additionalProperties, false);
  const [input] = (await readFile(join(cwd, "orchestrator-input.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(input[0].text, "orchestrator");
  assert.match(input.at(-1).text, /delegate_task/);

  const responses = JSON.parse(await readFile(join(cwd, "tool-calls.json"), "utf8"));
  assert.equal(responses.capabilities.success, true);
  assert.deepEqual(JSON.parse(responses.capabilities.contentItems[0].text).runtimes, [{ id: "codex" }]);
  assert.doesNotMatch(responses.capabilities.contentItems[0].text, /secret-capability/);
  assert.equal(responses.delegate.success, true);
  assert.equal(JSON.parse(responses.delegate.contentItems[0].text).output, "done");
  assert.equal(responses.failed.success, false);
  assert.doesNotMatch(responses.failed.contentItems[0].text, /secret-delegate/);
  for (const name of ["namespaced", "unknown", "stale"]) {
    assert.deepEqual(responses[name], { success: false, contentItems: [{ type: "inputText", text: "This tool is not available in this turn." }] }, name);
  }
  assert.deepEqual(calls.map(([kind, args, callId]) => [kind, args, callId]), [
    ["capabilities", { search: "fixture" }, undefined],
    ["delegate", { task: "Summarize a.txt" }, "call-delegate"],
    ["delegate", { task: "fail" }, "call-failed"],
  ]);
});

test("Codex turns without an orchestrator keep the stable API and refuse dynamic tool calls", async (t) => {
  const cwd = await codexFixture(t);
  const result = await codexRuntime.run(codexTurn(cwd, "orchestrator"));
  assert.equal(result.state, "completed", result.error);
  await assert.rejects(readFile(join(cwd, "initialize.jsonl")), { code: "ENOENT" });
  await assert.rejects(readFile(join(cwd, "thread-start.jsonl")), { code: "ENOENT" });
  const responses = JSON.parse(await readFile(join(cwd, "tool-calls.json"), "utf8"));
  for (const response of Object.values(responses)) assert.equal(response.success, false);
  // A resumed thread keeps the tools it started with; resume cannot add them.
  const resumed = await codexRuntime.run(codexTurn(cwd, "start", { threadId: "thread",
    orchestrator: { capabilities: async () => ({}), delegate: async () => ({}) } }));
  assert.equal(resumed.state, "completed", resumed.error);
  await assert.rejects(readFile(join(cwd, "thread-start.jsonl")), { code: "ENOENT" });
});

test("Codex item/tool/call fails closed on non-object arguments and inactive turns", async () => {
  let called = false;
  const turn = codexTurn("/work", "x", {
    orchestrator: {
      capabilities: async () => { called = true; return { targets: [] }; },
      delegate: async () => { called = true; return { status: "completed" }; },
    },
  });
  for (const badArgs of [[], "bad", 42, true]) {
    const cap = await codexRequest(turn, "item/tool/call", { tool: "orchestrator_capabilities", arguments: badArgs }, true, new Map());
    assert.equal(cap.success, false);
    assert.match(cap.contentItems[0].text, /must be an object/);
    const del = await codexRequest(turn, "item/tool/call", { tool: "delegate_task", arguments: badArgs }, true, new Map());
    assert.equal(del.success, false);
  }
  assert.equal(called, false, "invalid arguments never reach orchestrator handlers");
  const inactive = await codexRequest(turn, "item/tool/call", { tool: "orchestrator_capabilities", arguments: {} }, false, new Map());
  assert.equal(inactive.success, false);
});

test("Codex dynamic tools include the desktop tools of the turn and fail closed when one is not offered", async (t) => {
  const cwd = await codexFixture(t);
  const calls = [];
  const tools = {
    specs: [ARTIFACT_TOOL_SPEC, MEMORY_DRAFT_TOOL_SPEC],
    async call(name, args, callId) {
      calls.push([name, args, callId]);
      return { artifactId: "art_test", action: "created" };
    },
  };
  const orchestrator = {
    capabilities: async () => ({ targets: [] }),
    delegate: async () => ({}),
    tools,
  };
  const result = await codexRuntime.run(codexTurn(cwd, "desktop tools", { orchestrator }));
  assert.equal(result.state, "completed", result.error);
  const [start] = (await readFile(join(cwd, "thread-start.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(start.dynamicTools.map(({ name }) => name),
    ["orchestrator_capabilities", "delegate_task", "artifactWrite", "proposeMemory"]);
  const artifactSpec = start.dynamicTools.find(({ name }) => name === "artifactWrite");
  assert.equal(artifactSpec.type, "function");
  assert.equal(artifactSpec.inputSchema.additionalProperties, false);

  const turn = codexTurn(cwd, "x", { orchestrator });
  const created = await codexRequest(turn, "item/tool/call",
    { tool: "artifactWrite", arguments: { title: "Plan", content: "Body" }, callId: "call-7" }, true, new Map());
  assert.equal(created.success, true);
  assert.deepEqual(calls, [["artifactWrite", { title: "Plan", content: "Body" }, "call-7"]]);
  assert.deepEqual(JSON.parse(created.contentItems[0].text), { artifactId: "art_test", action: "created" });
  const proposed = await codexRequest(turn, "item/tool/call",
    { tool: "proposeMemory", arguments: { title: "T", content: "C", reason: "R" } }, true, new Map());
  assert.equal(proposed.success, true);
  assert.deepEqual(calls.at(-1), ["proposeMemory", { title: "T", content: "C", reason: "R" }, undefined]);

  // Only the tools attached to this turn are callable, and an inactive or tool-less turn refuses them.
  const partial = { ...orchestrator, tools: { specs: [ARTIFACT_TOOL_SPEC], call: tools.call } };
  const notOffered = await codexRequest(codexTurn(cwd, "x", { orchestrator: partial }), "item/tool/call",
    { tool: "proposeMemory", arguments: {} }, true, new Map());
  assert.equal(notOffered.success, false);
  assert.match(notOffered.contentItems[0].text, /not available/);
  const noTools = { capabilities: async () => ({}), delegate: async () => ({}) };
  for (const [active, policyTurn] of [[true, codexTurn(cwd, "x", { orchestrator: noTools })],
    [false, codexTurn(cwd, "x", { orchestrator })]]) {
    const refused = await codexRequest(policyTurn, "item/tool/call", { tool: "artifactWrite", arguments: {} }, active, new Map());
    assert.equal(refused.success, false);
    assert.match(refused.contentItems[0].text, /not available/);
  }
  const badArgs = await codexRequest(turn, "item/tool/call", { tool: "artifactWrite", arguments: [] }, true, new Map());
  assert.equal(badArgs.success, false);
  assert.match(badArgs.contentItems[0].text, /must be an object/);
});
