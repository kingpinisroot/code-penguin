import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CODEX_PROFILES, codexInstallRoot, codexNativeExecutable, codexPermissionProfile, codexRuntime, codexUntrustedProjects } from "../../src/runtime/codex.ts";
import { codexRequest } from "../../src/runtime/codex-interactions.ts";
import { ORCHESTRATOR_TOOL_SPECS } from "../../src/runtime/orchestrator-tools.ts";
import { ARTIFACT_TOOL_SPEC, MEMORY_DRAFT_TOOL_SPEC } from "../../src/desktop/agent-tools.ts";
import { promisify } from "node:util";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

const execFileAsync = promisify(execFile);
const codexAvailable = spawnSync("codex", ["--version"], { stdio: "ignore" }).status === 0;
// The scheduled schema workflow sets this: a missing Codex CLI is a failure there, never a skip.
const requireCodex = process.env.PENGUIN_REQUIRE_CODEX === "1";

// Generate the protocol from the installed Codex version instead of trusting
// the hand-written fixture. The output goes to a temporary directory only.
test("the Codex adapter uses methods and fields present in the official App Server schema",
  { skip: !codexAvailable && !requireCodex && "codex is not installed", timeout: 60_000 }, async (t) => {
    assert.ok(codexAvailable, "codex is not installed");
    const directory = await mkdtemp(join(tmpdir(), "penguin-codex-schema-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await execFileAsync("codex", ["app-server", "generate-ts", "--out", directory]);
    const experimental = join(directory, "experimental");
    await execFileAsync("codex", ["app-server", "generate-ts", "--experimental", "--out", experimental]);
    const read = (file) => readFile(join(directory, file), "utf8");

    // Check serialized adapter messages against generated vendor types, including
    // required nested fields. No authenticated vendor thread is opened.
    const peer = fileURLToPath(new URL("./peer.mjs", import.meta.url));
    await writeFile(join(directory, "codex"), nodeLauncher(peer), { mode: 0o700 });
    const old = process.env.PATH;
    process.env.PATH = directory + ":" + old;
    t.after(() => { process.env.PATH = old; });
    const turn = { cwd: directory, policy: "workspace-write", prompt: "schema",
      skills: [{ name: "test", instructions: "fixture" }], attachments: [], signal: new AbortController().signal,
      onThread: async () => {}, onSteer() {}, onEvent() {}, canEdit: async () => true, approve: async () => true,
      interact: async () => ({ allow: true, answers: { choice: ["yes"] }, content: { ok: true } }) };
    const result = await codexRuntime.run(turn);
    assert.equal(result.state, "completed", result.error);
    // Turns select Penguin's permission profile, an experimental field: TurnStartParams is checked below.
    const turnStart = JSON.parse(await read("turn.json"));
    assert.equal(turnStart.permissions, "code-penguin-workspace");
    assert.equal(turnStart.sandboxPolicy, undefined, "a profile cannot be combined with sandboxPolicy");
    const outgoing = {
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
    const turnStartType = await read("v2/TurnStartParams.ts");
    for (const field of ["threadId", "input", "model", "effort", "serviceTierForTurn"]) {
      assert.match(turnStartType, new RegExp(`\\b${field}\\b`), `TurnStartParams.${field}`);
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
    // Permission profiles: selected per thread and turn, confirmed in the thread response.
    for (const [file, fields] of Object.entries({
      ThreadStartParams: ["permissions", "runtimeWorkspaceRoots", "config"],
      ThreadResumeParams: ["permissions", "runtimeWorkspaceRoots", "config"],
      TurnStartParams: ["permissions"],
      ThreadStartResponse: ["activePermissionProfile", "runtimeWorkspaceRoots"],
      ThreadResumeResponse: ["activePermissionProfile", "runtimeWorkspaceRoots"],
    })) {
      const type = await readExperimental(`v2/${file}.ts`);
      for (const field of fields) assert.match(type, new RegExp(`\\b${field}\\b`), `${file}.${field}`);
    }
    const dynamicCheck = [
      `const turn: import("./v2/TurnStartParams").TurnStartParams = ${JSON.stringify(turnStart)};`,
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
  await writeFile(join(bin, "codex"), nodeLauncher(peer), { mode: 0o700 });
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
    ORCHESTRATOR_TOOL_SPECS.map(({ name }) => ["function", name]));
  assert.equal(start.permissions, "code-penguin-read-only", "delegation does not change the session policy");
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

test("Codex turns without an orchestrator offer no dynamic tools, and Full Access keeps the stable API", async (t) => {
  const cwd = await codexFixture(t);
  const result = await codexRuntime.run(codexTurn(cwd, "orchestrator", { policy: "full-access" }));
  assert.equal(result.state, "completed", result.error);
  await assert.rejects(readFile(join(cwd, "initialize.jsonl")), { code: "ENOENT" });
  await assert.rejects(readFile(join(cwd, "thread-start.jsonl")), { code: "ENOENT" });
  const responses = JSON.parse(await readFile(join(cwd, "tool-calls.json"), "utf8"));
  for (const response of Object.values(responses)) assert.equal(response.success, false);
  // Read Only opts into the experimental API for its permission profile, still without dynamic tools.
  assert.equal((await codexRuntime.run(codexTurn(cwd, "orchestrator"))).state, "completed");
  assert.equal((await readFile(join(cwd, "initialize.jsonl"), "utf8")).trim().split("\n").length, 1);
  await assert.rejects(readFile(join(cwd, "thread-start.jsonl")), { code: "ENOENT" });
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
    [...ORCHESTRATOR_TOOL_SPECS.map(({ name }) => name), "artifactWrite", "proposeMemory"]);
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

test("Read Only and Workspace Write run Codex under Penguin's profiles, which hide everything outside the workspace", async (t) => {
  const cwd = await codexFixture(t);
  const options = async () => (await readFile(join(cwd, "thread-options.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  for (const [policy, profile] of Object.entries(CODEX_PROFILES)) {
    const result = await codexRuntime.run(codexTurn(cwd, "start", { policy }));
    assert.equal(result.state, "completed", result.error);
    const start = (await options()).at(-1);
    assert.equal(start.permissions, profile);
    assert.equal(start.sandbox, undefined);
    assert.deepEqual(start.runtimeWorkspaceRoots, [cwd]);
    const { filesystem, extends: parent } = start.config.permissions[profile];
    assert.equal(parent, policy === "read-only" ? ":read-only" : ":workspace");
    assert.equal(filesystem[":root"], "deny", "the rest of the disk is hidden");
    assert.equal(filesystem[":minimal"], "read");
    // The fake app server is node behind a shell script, so the install root comes from the command on PATH.
    assert.equal(filesystem[join(await realpath(cwd), "bin")], "read", "Codex's install stays readable");
    if (policy === "read-only") {
      assert.deepEqual(filesystem[":workspace_roots"], { ".": "read" });
      assert.equal(start.tmpdir, process.env.TMPDIR);
    } else {
      // Commands get a private temp folder; the shared /tmp stays hidden. The folder is gone after the run.
      assert.deepEqual([filesystem[":tmpdir"], filesystem[":slash_tmp"]], ["write", "deny"]);
      assert.match(start.tmpdir, /penguin-codex-/);
      assert.equal(existsSync(start.tmpdir), false);
    }
  }
  // A resumed thread is switched to the profile too.
  assert.equal((await codexRuntime.run(codexTurn(cwd, "start", { threadId: "thread", policy: "workspace-write" }))).state, "completed");
  assert.deepEqual([(await options()).at(-1).method, (await options()).at(-1).permissions], ["thread/resume", CODEX_PROFILES["workspace-write"]]);
  // Full Access keeps the legacy sandbox setting.
  assert.equal((await codexRuntime.run(codexTurn(cwd, "start", { policy: "full-access" }))).state, "completed");
  assert.deepEqual([(await options()).at(-1).sandbox, (await options()).at(-1).permissions], ["danger-full-access", undefined]);

  // Fail closed: another workspace root, or a Codex that does not confirm the profile, never gets the prompt.
  await writeFile(join(cwd, "other-root"), "");
  const other = await codexRuntime.run(codexTurn(cwd, "start", { policy: "workspace-write" }));
  assert.equal(other.state, "failed");
  assert.match(other.error, /different workspace root/);
  await rm(join(cwd, "other-root"));
  await writeFile(join(cwd, "old-codex"), "");
  const old = await codexRuntime.run(codexTurn(cwd, "schema", { policy: "read-only" }));
  assert.equal(old.state, "failed");
  assert.match(old.error, /did not confirm Penguin's permission profile/);
  const resumed = await codexRuntime.run(codexTurn(cwd, "schema", { policy: "workspace-write", threadId: "thread" }));
  assert.equal(resumed.state, "failed", "a resumed thread fails closed too");
  assert.match(resumed.error, /did not confirm Penguin's permission profile/);
  await assert.rejects(readFile(join(cwd, "turn.json")), { code: "ENOENT" }, "the prompt was not sent");
});

test("Codex is told not to trust a project Penguin does not trust, in every preset and on resume", async (t) => {
  const cwd = await codexFixture(t);
  const started = async (extra) => {
    const result = await codexRuntime.run(codexTurn(cwd, "start", extra));
    assert.equal(result.state, "completed", result.error);
    return JSON.parse((await readFile(join(cwd, "thread-options.jsonl"), "utf8")).trim().split("\n").at(-1));
  };
  for (const policy of ["read-only", "workspace-write", "full-access"]) {
    const trusted = await started({ policy, trusted: true });
    assert.equal(trusted.config?.projects, undefined, `${policy}: a trusted project leaves the decision to Codex`);
    if (policy === "full-access") assert.equal(trusted.config, undefined);
    // A caller that names no trust gets the safe answer.
    for (const extra of [{ trusted: false }, {}, { trusted: false, threadId: "thread" }]) {
      const thread = await started({ policy, ...extra });
      assert.equal(thread.method, extra.threadId ? "thread/resume" : "thread/start");
      assert.deepEqual(thread.config.projects[await realpath(cwd)], { trust_level: "untrusted" }, `${policy} ${JSON.stringify(extra)}`);
      assert.deepEqual(thread.config.permissions, trusted.config?.permissions, "the permission profile stays as it was");
    }
  }
});

test("the untrusted folders cover every one Codex could have saved as trusted", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-codex-trust-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd });
  const main = join(root, "main");
  const nested = join(main, "a", "b");
  await mkdir(nested, { recursive: true });
  await writeFile(join(nested, "file"), "x");
  await git(main, "init", "-q");
  await git(main, "add", ".");
  await git(main, "commit", "-qm", "x");
  const linked = join(root, "elsewhere", "linked");
  await git(main, "worktree", "add", "-q", linked);
  await symlink(nested, join(root, "shortcut"));

  const untrusted = async (cwd) => {
    const projects = await codexUntrustedProjects(cwd);
    for (const entry of Object.values(projects)) assert.deepEqual(entry, { trust_level: "untrusted" });
    return Object.keys(projects);
  };
  const parents = (folder) => dirname(folder) === folder ? [folder] : [folder, ...parents(dirname(folder))];
  // The folder, the folders between it and the Git root, the Git root, and anything above.
  assert.deepEqual(await untrusted(nested), parents(nested));
  assert.deepEqual(await untrusted(join(root, "shortcut")), parents(nested), "by real path");
  // A linked worktree shares the trust of its main repository, wherever that is.
  assert.deepEqual((await untrusted(join(linked, "a", "b"))).sort(), [...parents(join(linked, "a", "b")), main].sort());
  // Git can write that pointer as a relative path.
  await writeFile(join(linked, ".git"), "gitdir: ../../main/.git/worktrees/linked\n");
  assert.ok((await untrusted(linked)).includes(main));
  // Other `.git` files, such as a submodule's or a damaged one, name no further folder.
  for (const pointer of ["gitdir: ../../main/.git/modules/linked\n", "gitdir:\n", ""]) {
    await writeFile(join(linked, ".git"), pointer);
    assert.deepEqual(await untrusted(linked), parents(linked), JSON.stringify(pointer));
  }
  // A folder that is gone still gets an answer.
  assert.deepEqual(await untrusted(join(root, "missing")), parents(join(root, "missing")));
});

test("the Codex install stays readable inside the profile, but never the home folder", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-codex-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const packageRoot = join(home, ".local", "lib", "node_modules", "@openai", "codex");
  await mkdir(join(packageRoot, "bin"), { recursive: true });
  await mkdir(join(home, ".local", "bin"), { recursive: true });
  await writeFile(join(packageRoot, "bin", "codex.js"), "");
  await symlink(join(packageRoot, "bin", "codex.js"), join(home, ".local", "bin", "codex"));
  assert.equal(await codexInstallRoot(join(home, ".local", "bin", "codex"), home), packageRoot);
  const standalone = join(root, "opt", "codex");
  await mkdir(standalone, { recursive: true });
  await writeFile(join(standalone, "codex"), "");
  assert.equal(await codexInstallRoot(join(standalone, "codex"), home), standalone);
  await writeFile(join(home, "codex"), "");
  assert.equal(await codexInstallRoot(join(home, "codex"), home), undefined, "the home folder itself");
  assert.equal(await codexInstallRoot(join(root, "missing"), home), undefined);
  assert.deepEqual(codexPermissionProfile("workspace-write", { installRoot: packageRoot }).filesystem[packageRoot], "read");

  const guarded = { readOnly: ["/work/.husky"] };
  assert.equal(codexPermissionProfile("workspace-write", guarded).filesystem["/work/.husky"], "read");
  assert.equal(codexPermissionProfile("read-only", guarded).filesystem["/work/.husky"], undefined, "read-only already covers it");

  // The native executable of an npm install, wherever npm or pnpm put the platform package: its vendor/<target> folder.
  const target = join(root, "store", "@openai", "codex-linux-x64", "vendor", "x86_64-unknown-linux-musl");
  await mkdir(join(target, "bin"), { recursive: true });
  await writeFile(join(target, "bin", "codex"), "");
  assert.equal(await codexInstallRoot(join(target, "bin", "codex"), home), target);
  // A symlinked home: the real home folder is never granted either.
  const realHome = join(root, "data", "user");
  await mkdir(realHome, { recursive: true });
  await writeFile(join(realHome, "codex"), "");
  const linkedHome = join(root, "linked-home");
  await symlink(realHome, linkedHome);
  assert.equal(await codexInstallRoot(join(realHome, "codex"), linkedHome), undefined);
  assert.equal(await codexInstallRoot(join(realHome, "codex"), realHome), undefined);

  // /proc: a launcher (node, a shell shim) whose child is the native executable.
  const proc = join(root, "proc");
  await mkdir(join(proc, "100", "task", "100"), { recursive: true });
  await mkdir(join(proc, "101", "task", "101"), { recursive: true });
  await symlink(process.execPath, join(proc, "100", "exe"));
  await writeFile(join(proc, "100", "task", "100", "children"), "101 ");
  await symlink(join(target, "bin", "codex"), join(proc, "101", "exe"));
  await writeFile(join(proc, "101", "task", "101", "children"), "");
  assert.equal(await codexNativeExecutable(100, proc), join(target, "bin", "codex"));
  assert.equal(await codexNativeExecutable(101, proc), join(target, "bin", "codex"));
  assert.equal(await codexNativeExecutable(999, proc), undefined);
  assert.equal(await codexNativeExecutable(undefined, proc), undefined);

  // A workspace that is /tmp keeps it; elsewhere /tmp is hidden.
  assert.equal(codexPermissionProfile("workspace-write", { cwd: "/tmp" }).filesystem[":slash_tmp"], undefined);
  assert.equal(codexPermissionProfile("workspace-write", { cwd: "/tmp/project" }).filesystem[":slash_tmp"], "deny");
});

test("Codex Fast mode asks for the advertised tier for one message only", async (t) => {
  const cwd = await codexFixture(t);
  const catalog = await codexRuntime.models(cwd);
  assert.deepEqual(catalog.map(({ id, fast }) => [id, fast?.note]), [["fixture", undefined], ["fixture-fast", "2x speed, increased usage"]]);
  const turn = async (selection) => {
    const events = [];
    await rm(join(cwd, "turn.json"), { force: true });
    const result = await codexRuntime.run(codexTurn(cwd, "schema", { selection, onEvent: (event) => events.push(event) }));
    assert.equal(result.state, "completed", result.error);
    return { params: JSON.parse(await readFile(join(cwd, "turn.json"), "utf8")), events };
  };
  const fast = await turn({ model: "fixture-fast", effort: "default", fast: true });
  assert.equal(fast.params.serviceTierForTurn, "priority");
  assert.ok(!("serviceTier" in fast.params), "the thread's own tier stays as it is");
  assert.ok(!("serviceTierForTurn" in (await turn({ model: "fixture-fast", effort: "default" })).params));
  const plain = await turn({ model: "fixture", effort: "default", fast: true });
  assert.ok(!("serviceTierForTurn" in plain.params));
  assert.ok(plain.events.some(({ type, data }) => type === "notice" && /does not offer Fast mode/.test(data)));
});
