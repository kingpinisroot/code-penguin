// Claude Code adapter: flags, permission callback, model catalog, stream
// mapping and a full turn against a stream-json fixture.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { claudeArgs, claudeModels, claudePermission, claudePermissionArgs, claudeRuntime, CLAUDE_BACKGROUND, resetClaudeModelCache } from "../../src/runtime/claude.ts";
import { claudeStream, claudeTerminal, claudeToolDetails, CLAUDE_SIGN_IN } from "../../src/runtime/claude-stream.ts";
import { claudeCapabilities } from "../../src/runtime/capabilities.ts";
import { isExternalRuntime } from "../../src/runtime/agent.ts";
import { runtimeActivityDisplay } from "../../src/core/tool-display.ts";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

const peer = fileURLToPath(new URL("./claude-peer.mjs", import.meta.url));
const ID = "0b7c2a5e-5d0f-4c1e-9b3a-2f6d8e1a4c7b";

test("Claude Code is a first-class external runtime with vendor-managed MCP", () => {
  const { id, label, command, loginCommand, session, modelSource, mcp, steering } = claudeRuntime;
  assert.deepEqual({ id, label, command, loginCommand, session, modelSource, mcp, steering }, { id: "claude", label: "Claude Code",
    command: "claude", loginCommand: "claude auth login", session: "vendor", modelSource: "catalog", mcp: "vendor", steering: false });
  assert.equal(isExternalRuntime("claude"), true);
  assert.equal(claudeCapabilities({ type: "skill", origin: "configured" }), "opt-in");
  assert.equal(claudeCapabilities({ type: "mcp", supportedRuntimes: ["penguin"] }), "vendor-managed");
});

test("turn flags use an explicit session UUID, the selected model and effort, and policy permissions", () => {
  const fresh = claudeArgs({ trusted: true, policy: "workspace-write", selection: { model: "opus", effort: "high" } }, { id: ID, resume: false });
  assert.deepEqual(fresh, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--session-id", ID, "--model", "opus", "--effort", "high", "--permission-mode", "default", "--permission-prompt-tool", "stdio"]);
  const resumed = claudeArgs({ policy: "read-only", selection: { model: "default", effort: "default" } }, { id: ID, resume: true });
  assert.deepEqual(resumed.slice(7, 9), ["--resume", ID]);
  assert.ok(!resumed.includes("--model") && !resumed.includes("--effort") && !resumed.includes("--continue"));
  assert.deepEqual(claudePermissionArgs("read-only"),
    ["--permission-mode", "plan", "--disallowedTools", "Edit,Write,MultiEdit,NotebookEdit,Bash", "--permission-prompt-tool", "stdio"]);
  assert.deepEqual(claudePermissionArgs("full-access"), ["--permission-mode", "bypassPermissions", "--dangerously-skip-permissions"]);
  assert.deepEqual(claudePermissionArgs("full-access", true), ["--permission-mode", "bypassPermissions", "--dangerously-skip-permissions"]);
  // With Penguin's sandboxed shell offered, Claude Code's own Bash is off and the shell tool needs no prompt.
  const orchestratorMcp = { name: "penguin_orchestrator", url: "http://127.0.0.1:9/x", token: "t",
    toolNames: ["orchestrator_capabilities", "delegate_task", "shell"] };
  const shelled = claudeArgs({ policy: "workspace-write", orchestratorMcp }, { id: ID, resume: false }, "/tmp/mcp.json");
  assert.deepEqual(shelled.slice(shelled.indexOf("--disallowedTools"), shelled.indexOf("--disallowedTools") + 2), ["--disallowedTools", "Bash"]);
  assert.match(shelled[shelled.indexOf("--allowedTools") + 1], /mcp__penguin_orchestrator__shell/);
  assert.ok(!claudeArgs({ policy: "workspace-write", orchestratorMcp: { ...orchestratorMcp, toolNames: ["delegate_task"] } },
    { id: ID, resume: false }, "/tmp/mcp.json").includes("--disallowedTools"));
  assert.throws(() => claudeArgs({ policy: "read-only" }, { id: "not-a-uuid", resume: true }), /Invalid saved/);
  assert.throws(() => claudeArgs({ policy: "read-only", selection: { model: "bad model; rm" } }, { id: ID, resume: false }), /valid Claude Code model/);
});

test("a Bash request is refused without a prompt when Penguin's shell replaces it", async () => {
  const asked = [];
  const orchestratorMcp = { name: "penguin_orchestrator", url: "http://127.0.0.1:9/x", token: "t", toolNames: ["shell"] };
  const turn = { cwd: "/work", policy: "workspace-write", signal: new AbortController().signal, canEdit: async () => true,
    approve: async (request) => { asked.push(request.tool); return true; }, orchestratorMcp };
  const reply = await claudePermission(turn, { tool_name: "Bash", input: { command: "ls" } });
  assert.equal(reply.behavior, "deny");
  assert.match(reply.message, /shell tool/);
  assert.equal((await claudePermission(turn, { tool_name: "mcp__penguin_orchestrator__shell", input: { command: "ls" } })).behavior, "allow");
  assert.deepEqual(asked, []);
});

test("the permission callback fails closed under each policy", async () => {
  const asked = [];
  const turn = (policy, approve = true) => ({ cwd: "/work", policy, signal: new AbortController().signal,
    canEdit: async (file) => !file.endsWith(".env"), approve: async (request) => { asked.push(request.tool); return approve; } });
  const decide = async (policy, tool_name, input, extra = {}, approve) =>
    (await claudePermission(turn(policy, approve), { tool_name, input, ...extra })).behavior;
  // Read Only
  assert.equal(await decide("read-only", "Read", { file_path: "/work/a.ts" }), "allow");
  assert.equal(await decide("read-only", "Read", { file_path: "/home/user/.ssh/id_rsa" }), "deny");
  assert.equal(await decide("read-only", "Grep", { pattern: "x" }), "allow");
  for (const tool of ["Edit", "Write", "Bash", "NotebookEdit", "ExitPlanMode", "mcp__github__create_issue"]) {
    assert.equal(await decide("read-only", tool, { file_path: "/work/a.ts", command: "ls" }), "deny", tool);
  }
  assert.equal(await decide("read-only", "WebFetch", { url: "https://example.test" }), "allow");
  // Workspace Write
  assert.equal(await decide("workspace-write", "Edit", { file_path: "/work/src/a.ts" }), "allow");
  assert.equal(await decide("workspace-write", "Edit", { file_path: "src/a.ts" }), "allow", "relative paths resolve inside the workspace");
  assert.equal(await decide("workspace-write", "Edit", { file_path: "/work/../etc/passwd" }), "deny");
  assert.equal(await decide("workspace-write", "Write", { file_path: "/work/.env" }), "deny");
  assert.equal(await decide("workspace-write", "Write", {}), "deny");
  assert.equal(await decide("workspace-write", "Read", {}, { blocked_path: "/etc/hosts" }), "deny");
  assert.equal(await decide("read-only", "Read", { file_path: "~/.bashrc" }), "deny");
  assert.equal(await decide("workspace-write", "Write", { file_path: "~/.config/gh/hosts.yml" }), "deny");
  assert.equal(await decide("workspace-write", "Read", {}, { blocked_path: 123 }), "deny");
  assert.equal(await decide("read-only", "Glob", { pattern: "../../etc/*" }), "deny");
  assert.equal(await decide("read-only", "Glob", { pattern: "/etc/*" }), "deny");
  assert.equal(await decide("read-only", "Agent", { mode: "bypassPermissions" }), "deny");
  assert.equal(await decide("read-only", "Agent", { isolation: "worktree" }), "deny");
  assert.equal(await decide("workspace-write", "Task", { mode: "acceptEdits" }), "deny");
  assert.equal(await decide("workspace-write", "Agent", { isolation: "worktree" }, {}, false), "deny");
  asked.length = 0;
  assert.equal(await decide("workspace-write", "Bash", { command: "ls" }), "allow");
  assert.equal(await decide("workspace-write", "Bash", { command: "ls" }, {}, false), "deny");
  assert.deepEqual(asked, ["Bash", "Bash"]);
  assert.equal(await decide("workspace-write", "Bash", { command: "ls", dangerouslyDisableSandbox: true }), "deny");
  assert.equal(await decide("workspace-write", "Bash", { command: "ls", cwd: "/tmp" }), "deny");
  assert.equal(await decide("workspace-write", "mcp__github__create_issue", { title: "x" }), "allow");
  assert.equal(asked.at(-1), "mcp__github__create_issue");
  // Git metadata and hooks: canEdit tells reading from writing.
  const guarded = (policy) => ({ ...turn(policy), canEdit: async (file, access = "write") => access === "read" || !file.includes("/.git/") });
  const git = async (tool_name, input) => claudePermission(guarded("workspace-write"), { tool_name, input });
  assert.equal((await git("Read", { file_path: "/work/.git/HEAD" })).behavior, "allow");
  for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit", "mcp__files__write"]) {
    const reply = await git(tool, { file_path: "/work/.git/hooks/pre-commit" });
    assert.equal(reply.behavior, "deny", tool);
    assert.match(reply.message, /Git metadata, hooks/, tool);
  }
  // Full Access and abort
  assert.equal(await decide("full-access", "Bash", { command: "rm -rf /tmp/x" }), "allow");
  const aborted = new AbortController();
  aborted.abort();
  const stopped = await claudePermission({ ...turn("full-access"), signal: aborted.signal }, { tool_name: "Read", input: {} });
  assert.deepEqual(stopped, { behavior: "deny", message: "The turn was stopped.", interrupt: true });
  const allowed = await claudePermission(turn("workspace-write"), { tool_name: "Edit", input: { file_path: "/work/a" } });
  assert.deepEqual(allowed, { behavior: "allow", updatedInput: { file_path: "/work/a" } });
});

test("model rows map the default pseudo-row onto the model it resolves to", () => {
  const models = claudeModels({ models: [
    { value: "default", resolvedModel: "x-opus", displayName: "Default (recommended)", supportedEffortLevels: ["low", "max"] },
    { value: "opus", resolvedModel: "x-opus", displayName: "Opus", supportedEffortLevels: ["low", "max", "BAD VALUE"] },
    { value: "haiku", resolvedModel: "x-haiku", displayName: "Haiku" },
    { value: "claude-x[1m]", resolvedModel: "claude-x[1m]", displayName: "Long context" },
    { value: "bad id with spaces" },
  ] });
  assert.deepEqual(models, [
    { id: "opus", name: "Opus", defaultModel: true, efforts: ["low", "max"] },
    { id: "haiku", name: "Haiku", defaultModel: false, efforts: [] },
    { id: "claude-x[1m]", name: "Long context", defaultModel: false, efforts: [] },
  ]);
  assert.deepEqual(claudeModels({ models: [{ value: "default", resolvedModel: "unique", displayName: "Default", supportedEffortLevels: ["high"] }] }),
    [{ id: "default", name: "Default", defaultModel: true, efforts: ["high"] }]);
});

test("tool names translate into activity details", () => {
  assert.deepEqual(claudeToolDetails("Bash", { command: "npm test" }), { command: "npm test" });
  assert.deepEqual(claudeToolDetails("Edit", { file_path: "/w/a" }).details, { kind: "fileChange", paths: ["/w/a"] });
  assert.deepEqual(claudeToolDetails("Grep", { pattern: "todo", path: "/w" }).details, { kind: "search", query: "todo", paths: ["/w"] });
  assert.deepEqual(claudeToolDetails("WebSearch", { query: "acp" }).details, { kind: "webSearch", query: "acp" });
  assert.deepEqual(claudeToolDetails("Task", { subagent_type: "explorer" }).details, { kind: "subagent", agent: "explorer" });
  assert.deepEqual(claudeToolDetails("mcp__github__list", { a: 1 }).details,
    { kind: "mcpToolCall", server: "github", tool: "list", arguments: { a: 1 } });
  assert.deepEqual(claudeToolDetails("Read", { file_path: "/w/a" }, { parentToolUseId: "t1", agent: "explorer" }).details,
    { kind: "read", paths: ["/w/a"], parentToolUseId: "t1", agent: "explorer" });
  assert.equal(runtimeActivityDisplay({ name: "Read", status: "completed", details: { kind: "read", paths: ["/w/a"] } }).summary, "Read /w/a");
  assert.equal(runtimeActivityDisplay({ name: "Task", status: "completed", details: { kind: "subagent", agent: "explorer" } }).category, "agent");
});

test("streamed partials are not duplicated by full assistant frames; subagent text stays out of the answer", () => {
  const events = [];
  const stream = claudeStream((event) => events.push(event));
  const frame = (value) => stream.frame({ parent_tool_use_id: null, ...value });
  frame({ type: "stream_event", event: { type: "message_start", message: { id: "m", model: "fixture", usage: { input_tokens: 5 } } } });
  frame({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  frame({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } } });
  frame({ type: "assistant", message: { id: "m", content: [{ type: "text", text: "Hello" }] } });
  frame({ type: "assistant", message: { id: "other", content: [{ type: "text", text: " unstreamed" }] } });
  frame({ type: "assistant", parent_tool_use_id: "task", message: { id: "sub", content: [{ type: "text", text: "SUBAGENT" },
    { type: "tool_use", id: "nested", name: "Read", input: { file_path: "/w/x" } }] } });
  frame({ type: "stream_event", parent_tool_use_id: "task", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SUB" } } });
  assert.equal(events.filter(({ type }) => type === "text").map(({ delta }) => delta).join(""), "Hello unstreamed");
  const nested = events.find(({ type, id }) => type === "activity" && id === "nested");
  assert.equal(nested.details.parentToolUseId, "task");
  const { result } = frame({ type: "result", subtype: "success", is_error: false, result: "Hello unstreamed",
    usage: { input_tokens: 5, output_tokens: 2 }, modelUsage: { fixture: { contextWindow: 1000 } } });
  assert.ok(result);
  assert.equal(events.find(({ type }) => type === "usage").metadata.contextWindow, 1000);
  assert.equal(events.filter(({ type }) => type === "text").length, 3, "the result text is not repeated");
});

test("result frames map to terminal states, provider limits and the sign-in hint", () => {
  assert.deepEqual(claudeTerminal({ subtype: "success", is_error: false }), { state: "completed", code: 0 });
  assert.equal(claudeTerminal({ subtype: "error_max_turns", is_error: true }).limit.kind, "turns");
  assert.deepEqual(claudeTerminal({ subtype: "success", is_error: true, result: "Not logged in · Please run /login" }),
    { state: "failed", code: 1, error: CLAUDE_SIGN_IN });
  assert.match(claudeTerminal({ subtype: "error_during_execution", errors: ["boom token=secret-value"] }).error, /boom token=\[redacted\]/);
  assert.equal(claudeTerminal({ subtype: "success", is_error: true, result: "Prompt is too long" }).limit.kind, "context");
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "penguin-claude-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  for (const name of ["workspace", "unsigned"]) await mkdir(join(root, name));
  await writeFile(join(bin, "claude"), nodeLauncher(peer), { mode: 0o700 });
  const saved = Object.fromEntries(["PATH", "ANTHROPIC_BASE_URL", "OPENCODE_FIXTURE", "OPENAI_API_KEY"]
    .map((name) => [name, process.env[name]]));
  Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, ANTHROPIC_BASE_URL: "https://example.test", OPENCODE_FIXTURE: "1",
    OPENAI_API_KEY: "fixture-openai" });
  resetClaudeModelCache();
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetClaudeModelCache();
    await rm(root, { force: true, recursive: true });
  });
  return { root, cwd: join(root, "workspace") };
}

test("models come from one shared initialize request and never expose account details", async (t) => {
  const { root, cwd } = await fixture(t);
  const [first, second] = await Promise.all([claudeRuntime.models(cwd), claudeRuntime.models(cwd)]);
  assert.deepEqual(first, second);
  assert.deepEqual(first.map(({ id, defaultModel, efforts }) => [id, defaultModel, efforts]),
    [["opus", true, ["low", "high"]], ["haiku", false, []]]);
  assert.doesNotMatch(JSON.stringify(first), /private@example/);
  await assert.rejects(claudeRuntime.models(join(root, "unsigned")), { message: CLAUDE_SIGN_IN });
});

/** The --setting-sources value of every Claude Code process started in `cwd`; undefined when it loads all settings. */
async function settingSources(cwd) {
  const launches = (await readFile(join(cwd, ".claude-peer.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line).args);
  return launches.map((args) => args.includes("--setting-sources") ? args[args.indexOf("--setting-sources") + 1] : undefined);
}

test("only a trusted project's own Claude Code settings are loaded, under every policy", () => {
  const args = (turn, resume = false) => claudeArgs(turn, { id: ID, resume });
  for (const policy of ["read-only", "workspace-write", "full-access"]) {
    for (const resume of [false, true]) {
      const trusted = args({ policy, trusted: true }, resume);
      assert.ok(!trusted.includes("--setting-sources"), `${policy}: a trusted project keeps its settings`);
      // A caller that states no trust is treated like an untrusted project.
      for (const turn of [{ policy, trusted: false }, { policy }]) {
        const untrusted = args(turn, resume);
        const at = untrusted.indexOf("--setting-sources");
        assert.deepEqual(untrusted.slice(at, at + 2), ["--setting-sources", "user"], policy);
        assert.deepEqual(untrusted.toSpliced(at, 2), trusted, "nothing else changes, the user's own MCP servers included");
      }
    }
  }
});

test("the model list follows the project's trust and never answers from the other cache", async (t) => {
  const { cwd } = await fixture(t);
  // At the same time: two probes, not one shared answer.
  await Promise.all([claudeRuntime.models(cwd, { trusted: true }), claudeRuntime.models(cwd, { trusted: false })]);
  assert.deepEqual((await settingSources(cwd)).sort(), ["user", undefined]);
  // From the cache: each answer serves its own trust, and a missing value uses the untrusted one.
  await claudeRuntime.models(cwd, { trusted: true });
  await claudeRuntime.models(cwd, { trusted: false });
  await claudeRuntime.models(cwd);
  assert.equal((await settingSources(cwd)).length, 2);
  resetClaudeModelCache();
  await claudeRuntime.models(cwd);
  await claudeRuntime.models(cwd, { trusted: true });
  assert.deepEqual((await settingSources(cwd)).slice(2), ["user", undefined], "an untrusted answer does not serve a trusted project");
});

test("a turn reaches Claude Code with the project's trust, also when it resumes a session", async (t) => {
  const { cwd } = await fixture(t);
  const [threadId] = (await run(cwd, "start")).threads;
  await run(cwd, "start", { trusted: true, threadId });
  await run(cwd, "start", { trusted: false, threadId });
  assert.deepEqual(await settingSources(cwd), ["user", undefined, "user"]);
});

async function run(cwd, prompt, extra = {}) {
  const events = [];
  const threads = [];
  const result = await claudeRuntime.run({ cwd, prompt, policy: "workspace-write", attachments: [], signal: AbortSignal.timeout(8000),
    onSteer() {}, approve: async () => false, canEdit: async () => true, async onThread(id) { threads.push(id); },
    onEvent: (event) => events.push(event), ...extra });
  return { result, events, threads };
}

test("Fast mode and Ultracode are settings of one process, offered only by models that support them", async (t) => {
  const settings = (selection, policy = "workspace-write") => {
    const args = claudeArgs({ policy, selection: { model: "opus", effort: "high", ...selection } }, { id: ID, resume: false });
    return args.includes("--settings") ? JSON.parse(args[args.indexOf("--settings") + 1]) : undefined;
  };
  assert.equal(settings({}), undefined);
  assert.equal(settings({ fast: false, ultracode: false }), undefined);
  assert.deepEqual(settings({ fast: true }), { fastMode: true });
  assert.deepEqual(settings({ ultracode: true }), { ultracode: true, enableWorkflows: true });
  assert.deepEqual(settings({ fast: true, ultracode: true }, "read-only"), { fastMode: true }, "Ultracode stays off under Read Only");

  const rows = [{ value: "opus", supportedEffortLevels: ["high", "xhigh"], supportsFastMode: true }, { value: "haiku", supportedEffortLevels: ["high"] }];
  const [opus, haiku] = claudeModels({ models: rows, fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" });
  assert.match(opus.fast.note, /usage credits/);
  assert.match(opus.fast.unavailable, /credits, which are off/);
  assert.equal(opus.ultracode, true);
  assert.ok(!("fast" in haiku) && !("ultracode" in haiku));
  const [ready] = claudeModels({ models: rows, fast_mode_state: "on" });
  assert.equal(ready.fast.unavailable, undefined);
  assert.match(claudeModels({ models: rows, fast_mode_state: "off", fast_mode_disabled_reason: "new_reason" })[0].fast.unavailable, /not available/);

  const { root, cwd } = await fixture(t);
  const credits = join(root, "credits");
  await mkdir(credits);
  assert.match((await claudeRuntime.models(credits))[0].fast.unavailable, /credits/, "the late answer about credits counts");
  const readOnly = await run(cwd, "start", { policy: "read-only", selection: { model: "opus", effort: "low", ultracode: true } });
  assert.ok(readOnly.events.some(({ type, data }) => type === "notice" && /Read Only/.test(data)));
});

test("a new workflow needs no prompt with Ultracode, but its agents' tools and other workflows do", async () => {
  const asked = [];
  const decide = async (tool_name, input, { policy = "workspace-write", ultracode = true } = {}) => (await claudePermission({ cwd: "/work", policy,
    selection: { ultracode }, signal: new AbortController().signal, canEdit: async () => true,
    approve: async ({ tool }) => { asked.push(tool); return false; } }, { tool_name, input, agent_id: "agent-1" })).behavior;
  const script = "await agent('Review a.txt')";
  assert.equal(await decide("Workflow", { script }), "allow");
  assert.deepEqual(asked, []);
  assert.equal(await decide("Workflow", { script }, { ultracode: false }), "deny");
  assert.equal(await decide("Workflow", { name: "saved" }), "deny");
  assert.equal(await decide("Workflow", { script, scriptPath: "/work/x.js" }), "deny");
  assert.equal(await decide("Workflow", { script: "agent('x', { isolation: 'worktree' })" }), "deny");
  assert.deepEqual(asked, ["Workflow", "Workflow", "Workflow", "Workflow"]);
  assert.equal(await decide("Workflow", { script }, { policy: "read-only" }), "deny");
  assert.equal(await decide("Write", { file_path: "/etc/passwd" }), "deny");
  assert.equal(asked.length, 4);
});

test("a turn waits for its workflow and the answer that follows, but not for shell commands", async (t) => {
  const { cwd } = await fixture(t);
  const text = (events) => events.filter(({ type }) => type === "text").map(({ delta }) => delta).join("");
  const { result, events } = await run(cwd, "workflow", { selection: { model: "opus", effort: "low", ultracode: true } });
  assert.equal(result.state, "completed", result.error);
  assert.equal(text(events), "answer\n\nAll reviewed.");
  assert.equal((await readFile(join(cwd, "decisions.jsonl"), "utf8")).trim(), '["deny"]', "Penguin still decides after the first result");
  const lifecycle = events.filter(({ nativeEvent }) => nativeEvent).map(({ nativeEvent }) => nativeEvent);
  assert.deepEqual(lifecycle.map(({ type }) => type), ["agent_started", "agent_delta", "agent_finished"]);
  assert.equal(lifecycle[0].data.name, "review-all");
  assert.deepEqual([lifecycle[2].data.status, lifecycle[2].data.summary], ["completed", "2 agents finished"]);

  // Without a follow-up answer the held result ends the turn after a short wait.
  const wait = CLAUDE_BACKGROUND.settleMs;
  CLAUDE_BACKGROUND.settleMs = 50;
  t.after(() => { CLAUDE_BACKGROUND.settleMs = wait; });
  const quiet = await run(cwd, "workflow-quiet");
  assert.equal(quiet.result.state, "completed", quiet.result.error);
  assert.equal(text(quiet.events), "answer");

  // Stop also works while only the workflow is left.
  const controller = new AbortController();
  const stopped = await run(cwd, "workflow", { signal: controller.signal,
    onEvent: (event) => { if (event.nativeEvent?.type === "agent_delta") controller.abort(); } });
  assert.deepEqual(stopped.result, { state: "cancelled", code: 0 });
});

test("a turn opens a new UUID session, resumes it by ID, and keeps other runtimes' variables out", async (t) => {
  const { cwd } = await fixture(t);
  const first = await run(cwd, "start", { selection: { model: "opus", effort: "low" } });
  assert.equal(first.result.state, "completed", first.result.error);
  const [thread] = first.threads;
  assert.match(thread, /^[0-9a-f-]{36}$/);
  const resumed = await run(cwd, "again", { threadId: thread });
  assert.equal(resumed.result.state, "completed", resumed.result.error);
  const launches = (await readFile(join(cwd, ".claude-peer.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(launches[0].args.slice(7, 13), ["--session-id", thread, "--model", "opus", "--effort", "low"]);
  assert.deepEqual(launches[1].args.slice(7, 9), ["--resume", thread]);
  assert.ok(launches.every(({ args }) => !args.includes("--continue")));
  assert.equal(launches[0].cwd, cwd);
  assert.equal(launches.length, 2);
  assert.ok(launches[0].env.includes("ANTHROPIC_BASE_URL"));
  assert.ok(!launches[0].env.includes("OPENCODE_FIXTURE") && !launches[0].env.includes("OPENAI_API_KEY"));
  assert.equal(first.events.filter(({ type }) => type === "text").map(({ delta }) => delta).join(""), "answer");
});

test("tool permissions, nested subagent activity and unknown control requests", async (t) => {
  const { cwd } = await fixture(t);
  const { result, events } = await run(cwd, "tools");
  assert.equal(result.state, "completed", result.error);
  assert.deepEqual((await readFile(join(cwd, "decisions.jsonl"), "utf8")).trim(), JSON.stringify(["allow", "deny", "deny"]));
  const text = events.filter(({ type }) => type === "text").map(({ delta }) => delta).join("");
  assert.doesNotMatch(text, /SUBAGENT/);
  const activity = (id) => events.filter((event) => event.type === "activity" && event.id === id).at(-1);
  assert.equal(activity("t-edit").status, "completed");
  assert.deepEqual(activity("t-edit").details.paths, [`${cwd}/a.txt`]);
  assert.equal(activity("t-bash").status, "declined");
  assert.equal(activity("t-bash").command, "ls");
  assert.equal(activity("t-sub").details.agent, "explorer");
  assert.equal(activity("t-nested").details.parentToolUseId, "t-sub");
  assert.equal(activity("t-nested").details.agent, "explorer");
  assert.ok(events.some(({ type, name }) => type === "notice" && name === "log"));
});

test("stop interrupts the turn; failures and disconnects are reported", async (t) => {
  const { root, cwd } = await fixture(t);
  const controller = new AbortController();
  const stopped = await run(cwd, "wait", { signal: controller.signal,
    onEvent: (event) => { if (event.type === "text") controller.abort(); } });
  assert.deepEqual(stopped.result, { state: "cancelled", code: 0 });
  const failed = await run(cwd, "fail");
  assert.equal(failed.result.state, "failed");
  assert.match(failed.result.error, /fixture error token=\[redacted\]/);
  const unsigned = await run(join(root, "workspace"), "unsigned");
  assert.equal(unsigned.result.error, CLAUDE_SIGN_IN);
  const disconnected = await run(cwd, "disconnect");
  assert.equal(disconnected.result.state, "failed");
  assert.match(disconnected.result.error, /fixture disconnected/);
  assert.doesNotMatch(disconnected.result.error, /private-diagnostic/);
  const invalid = await run(cwd, "start", { threadId: "not-a-uuid" });
  assert.equal(invalid.result.state, "failed");
});

test("cumulative assistant snapshots on one message ID do not duplicate thinking or text, and symlinked cwd allows realpath targets", async (t) => {
  const events = [];
  const stream = claudeStream((event) => events.push(event));
  const frame = (value) => stream.frame({ parent_tool_use_id: null, ...value });
  frame({ type: "assistant", message: { id: "snap", content: [{ type: "thinking", thinking: "Step 1" }] } });
  frame({ type: "assistant", message: { id: "snap", content: [{ type: "thinking", thinking: "Step 1" }, { type: "text", text: "Answer" }] } });
  frame({ type: "assistant", message: { id: "snap", content: [{ type: "thinking", thinking: "Step 1" }, { type: "text", text: "Answer" }] } });
  assert.equal(events.filter(({ type }) => type === "reasoning").map(({ delta }) => delta).join(""), "Step 1");
  assert.equal(events.filter(({ type }) => type === "text").map(({ delta }) => delta).join(""), "Answer");

  const root = await mkdtemp(join(tmpdir(), "penguin-claude-sym-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "real"));
  await symlink(join(root, "real"), join(root, "link"));
  const res = await claudePermission({ cwd: join(root, "link"), policy: "workspace-write", signal: new AbortController().signal,
    canEdit: async () => true, approve: async () => false }, { tool_name: "Edit", input: { file_path: join(root, "real", "a.ts") } });
  assert.equal(res.behavior, "allow");
});

const orchestratorMcp = { name: "penguin_orchestrator", url: "http://127.0.0.1:9/api/internal/orchestrator-mcp",
  token: "c".repeat(64), toolNames: ["orchestrator_capabilities", "delegate_task"] };

test("delegation reaches Claude Code through a private --mcp-config file that is always removed", async (t) => {
  const { cwd } = await fixture(t);
  const args = claudeArgs({ policy: "read-only", orchestratorMcp }, { id: ID, resume: false }, "/tmp/x/mcp.json");
  assert.deepEqual(args.slice(-4), ["--mcp-config", "/tmp/x/mcp.json", "--allowedTools",
    "mcp__penguin_orchestrator__orchestrator_capabilities,mcp__penguin_orchestrator__delegate_task"]);
  assert.ok(!args.includes("--strict-mcp-config"));
  assert.ok(!claudeArgs({ policy: "read-only" }, { id: ID, resume: false }, "/tmp/x/mcp.json").includes("--mcp-config"));
  for (const prompt of ["start", "fail"]) {
    const { result } = await run(cwd, prompt, { orchestratorMcp });
    assert.equal(result.state, prompt === "start" ? "completed" : "failed", result.error);
  }
  const launches = (await readFile(join(cwd, ".claude-peer.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  for (const launch of launches) {
    assert.equal(launch.mcp.mode, 0o600);
    assert.equal(launch.mcp.directoryMode, 0o700);
    assert.deepEqual(launch.mcp.content, { mcpServers: { penguin_orchestrator: { type: "http", url: orchestratorMcp.url,
      headers: { Authorization: `Bearer ${"c".repeat(64)}` } } } });
    assert.ok(!launch.args.some((arg) => arg.includes("c".repeat(64))), "the token never reaches argv");
    await assert.rejects(readFile(launch.mcp.file), { code: "ENOENT" });
    await assert.rejects(readFile(dirname(launch.mcp.file)), { code: "ENOENT" });
  }
  const messages = (await readFile(join(cwd, ".claude-messages.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(messages[0][0], "start");
  assert.match(messages[0].at(-1), /delegate_task/);
  const plain = await run(cwd, "start");
  assert.equal(plain.result.state, "completed");
  const last = (await readFile(join(cwd, ".claude-messages.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)).at(-1);
  assert.deepEqual(last, ["start"], "no delegation hint without the tools");
});

test("only the exact delegation tools skip the permission prompt", async () => {
  const asked = [];
  const turn = (extra = {}) => ({ cwd: "/work", policy: "read-only", signal: new AbortController().signal, canEdit: async () => true,
    approve: async (request) => { asked.push(request.tool); return false; }, ...extra });
  const decide = async (name, extra) => (await claudePermission(turn(extra), { tool_name: name, input: { task: "x" } })).behavior;
  assert.equal(await decide("mcp__penguin_orchestrator__delegate_task", { orchestratorMcp }), "allow");
  assert.equal(await decide("mcp__penguin_orchestrator__orchestrator_capabilities", { orchestratorMcp }), "allow");
  assert.equal(await decide("mcp__penguin_orchestrator__delegate_task"), "deny", "no orchestrator in this turn");
  for (const name of ["mcp__penguin_orchestrator__other", "mcp__penguin_orchestrator_x__delegate_task", "mcp__github__delegate_task",
    "delegate_task", "MCP__penguin_orchestrator__delegate_task"]) {
    assert.equal(await decide(name, { orchestratorMcp }), "deny", name);
  }
  assert.equal(await decide("mcp__github__create_issue", { orchestratorMcp, policy: "workspace-write" }), "deny");
  assert.deepEqual(asked, ["mcp__github__create_issue"], "other MCP tools still need approval");
  // Misconfigured or wildcard toolNames/server names cannot broaden --allowedTools or auto-approval.
  const broadened = { ...orchestratorMcp, toolNames: ["delegate_task", "Bash(*)", "*"] };
  assert.deepEqual(claudeArgs({ policy: "read-only", orchestratorMcp: broadened }, { id: ID, resume: false }, "/tmp/x/mcp.json").slice(-4),
    ["--mcp-config", "/tmp/x/mcp.json", "--allowedTools", "mcp__penguin_orchestrator__delegate_task"]);
  assert.equal(await decide("mcp__penguin_orchestrator__Bash(*)", { orchestratorMcp: broadened }), "deny");
  assert.ok(!claudeArgs({ policy: "read-only", orchestratorMcp: { ...orchestratorMcp, name: "evil" } },
    { id: ID, resume: false }, "/tmp/x/mcp.json").includes("--allowedTools"));
  assert.ok(!claudeArgs({ policy: "read-only", orchestratorMcp: { ...orchestratorMcp, toolNames: ["not_a_tool"] } },
    { id: ID, resume: false }, "/tmp/x/mcp.json").includes("--allowedTools"));
});

test("claudeStream redacts helper failure errors and bounds tracked helpers", () => {
  const events = [];
  const stream = claudeStream((event) => events.push(event));
  for (let i = 0; i < 70; i++) {
    stream.frame({ type: "assistant", parent_tool_use_id: null, message: { id: `m-${i}`, content: [
      { type: "tool_use", id: `h-${i}`, name: "Agent", input: { description: `task ${i}` } },
    ] } });
  }
  const started = events.filter((event) => event.type === "activity" && event.nativeEvent?.type === "agent_started");
  assert.equal(started.length, 64, "tracked helpers are bounded");
  stream.frame({ type: "user", parent_tool_use_id: null, message: { content: [
    { type: "tool_result", tool_use_id: "h-0", content: "failed token=secret-helper-err", is_error: true },
  ] } });
  const finished = events.find((event) => event.type === "activity" && event.nativeEvent?.type === "agent_finished");
  assert.doesNotMatch(finished.nativeEvent.data.error, /secret-helper-err/);
});

test("Task and Agent calls report helper lifecycle events", async (t) => {
  const { cwd } = await fixture(t);
  const lifecycle = (events, type) => events.filter((event) => event.type === "activity" && event.nativeEvent?.type === type)
    .map(({ nativeEvent }) => nativeEvent.data);
  const done = await run(cwd, "helper");
  assert.equal(done.result.state, "completed", done.result.error);
  const [started] = lifecycle(done.events, "agent_started");
  assert.deepEqual([started.id, started.name, started.task, started.status], ["t-helper", "reviewer", "Review a.txt", "running"]);
  assert.equal(lifecycle(done.events, "agent_delta").map(({ text }) => text).join(""), "HELPER DONE");
  assert.deepEqual(lifecycle(done.events, "agent_event").map(({ event }) => [event.type, event.data.id]),
    [["tool_start", "t-helper-read"], ["tool_end", "t-helper-read"]]);
  const [finished] = lifecycle(done.events, "agent_finished");
  assert.deepEqual([finished.id, finished.status, finished.summary, finished.toolsUsed], ["t-helper", "completed", "HELPER DONE", ["Read"]]);
  assert.equal(done.events.filter(({ type }) => type === "text").map(({ delta }) => delta).join(""), "answer", "helper text stays out of the answer");
  // A helper that never returns is reported with a reason when the turn ends.
  const open = await run(cwd, "tools");
  const [unfinished] = lifecycle(open.events, "agent_finished");
  assert.equal(unfinished.id, "t-sub");
  assert.equal(unfinished.status, "failed");
  assert.match(unfinished.error, /ended the turn while this helper agent was still running/);
});

test("Claude Code receives and auto-approves the run's desktop tools only when they are advertised", async () => {
  const mcp = { ...orchestratorMcp, toolNames: [...orchestratorMcp.toolNames, "artifactWrite", "proposeMemory"] };
  const args = claudeArgs({ policy: "read-only", orchestratorMcp: mcp }, { id: ID, resume: false }, "/tmp/x/mcp.json");
  assert.deepEqual(args.slice(-4), ["--mcp-config", "/tmp/x/mcp.json", "--allowedTools",
    "mcp__penguin_orchestrator__orchestrator_capabilities,mcp__penguin_orchestrator__delegate_task," +
    "mcp__penguin_orchestrator__artifactWrite,mcp__penguin_orchestrator__proposeMemory"]);
  const turn = { cwd: "/work", policy: "read-only", signal: new AbortController().signal, canEdit: async () => true,
    approve: async () => false, orchestratorMcp: mcp };
  for (const tool of ["artifactWrite", "proposeMemory"]) {
    const allowed = await claudePermission(turn, { tool_name: `mcp__penguin_orchestrator__${tool}`, input: { title: "T" } });
    assert.equal(allowed.behavior, "allow", tool);
  }
  const limited = { ...orchestratorMcp, toolNames: ["orchestrator_capabilities"] };
  for (const tool of ["artifactWrite", "proposeMemory"]) {
    const denied = await claudePermission({ ...turn, orchestratorMcp: limited },
      { tool_name: `mcp__penguin_orchestrator__${tool}`, input: {} });
    assert.equal(denied.behavior, "deny", `${tool} is not advertised by this turn`);
  }
  const lookalike = await claudePermission(turn,
    { tool_name: "mcp__penguin_orchestrator_x__artifactWrite", input: { title: "T" } });
  assert.equal(lookalike.behavior, "deny");
});
