import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createRunOrchestrator, handleOrchestratorMcpRequest, insideDelegate, ORCHESTRATOR_LIMITS, OrchestratorRegistry, ORCHESTRATOR_MCP_NAME,
  ORCHESTRATOR_TOOL_NAMES, parseDelegateArgs, policySecurity,
} from "../../src/desktop/orchestrator.ts";
import { OPENCODE_MODEL_PROBE } from "../../src/runtime/opencode.ts";
import { CLAUDE_MODEL_PROBE } from "../../src/runtime/claude.ts";
import { ANTIGRAVITY_MODEL_PROBE } from "../../src/runtime/antigravity.ts";
import { DEFAULT_AGENT } from "../../src/runtime/settings.ts";
import { ARTIFACT_TOOL_SPEC, MEMORY_DRAFT_TOOL_SPEC } from "../../src/desktop/agent-tools.ts";
import { ORCHESTRATOR_HINT, SHELL_TOOL_SPEC } from "../../src/runtime/orchestrator-tools.ts";
import { SUBAGENT_STOPPED, SubagentControls } from "../../src/subagents/control.ts";

const model = (id, extra = {}) => ({ id, name: id, efforts: [], ...extra });
const PROVIDERS = [
  { id: "faik", label: "Faik", models: [model("gpt-6.2-sol", { efforts: ["low", "high"] }), model("shared-model")] },
  { id: "local", label: "Local", models: [model("qwen-9", { defaultModel: true }), model("shared-model")] },
];
const SECURITY = { permissionMode: "default", permissionEngine: { fixture: "engine" }, sandboxManager: { fixture: "sandbox" },
  hookManager: { fixture: "hooks" } };

/** A fake external runtime that records each turn and answers with `reply`. */
function fakeRuntime(id, label, reply = async () => ({ state: "completed", code: 0 }), models = [model(`${id}-default`, { defaultModel: true })]) {
  const turns = [];
  return {
    turns,
    runtime: {
      id, label, mcp: id === "claude" ? "vendor" : "shared-https", command: id,
      models: async () => models,
      async run(turn) {
        turns.push(turn);
        return reply(turn);
      },
    },
  };
}

/** A fake Penguin helper runner. */
function fakeSubagents(result = async () => ({ success: true, output: "native done", toolsUsed: ["read_file"], turns: 2,
  transcript: { entries: [{ kind: "task", text: "t" }], truncated: false } })) {
  const calls = [];
  return { calls, subagents: { async spawn(agent, task, options) { calls.push({ agent, task, options }); return result(agent, task, options); } } };
}

function orchestratorFor(t, overrides = {}) {
  const events = [];
  const saved = [];
  const approvals = [];
  const controller = new AbortController();
  const orchestrator = createRunOrchestrator({
    parent: { runtime: "penguin", provider: "local", model: "qwen-9" },
    policy: "workspace-write", workspace: "/work", signal: controller.signal, sessionId: () => "session-1",
    transcripts: { async save(sessionId, record) { saved.push({ sessionId, record }); return true; } },
    canEdit: async () => true,
    approve: async (request) => { approvals.push(request); return true; },
    nativeProviders: async () => PROVIDERS,
    nativeTarget: (provider, id) => ({ id: provider, model: id, async resolve() { return { provider: { name: `${provider}-llm` }, model: id }; } }),
    agents: [{ name: "reviewer", description: "Reviews code", systemPrompt: "Review." }],
    runtimes: {},
    nativeSecurity: async () => SECURITY,
    emit: (type, data) => { events.push({ type, data }); },
    catalogTimeoutMs: 200,
    ...overrides,
  });
  t.after(() => orchestrator.close());
  return { orchestrator, events, saved, approvals, controller };
}

test("capabilities list targets, honour search and report unavailable runtimes without failing", async (t) => {
  const many = Array.from({ length: 45 }, (_, index) => model(`opencode/model-${index}`));
  const codex = fakeRuntime("codex", "Codex");
  const opencode = fakeRuntime("opencode", "OpenCode", undefined, many);
  const claude = fakeRuntime("claude", "Claude Code");
  claude.runtime.models = async () => { throw new Error("login required token=secret-claude-token"); };
  const { orchestrator } = orchestratorFor(t, {
    runtimes: { codex: codex.runtime, opencode: opencode.runtime, claude: claude.runtime,
      antigravity: fakeRuntime("antigravity", "Antigravity").runtime },
    installed: async (runtime) => runtime.id !== "antigravity",
  });
  const all = await orchestrator.capabilities({});
  assert.deepEqual(all.current, { runtime: "penguin", provider: "local", model: "qwen-9" });
  assert.equal(all.policy, "workspace-write");
  assert.equal(all.maxConcurrent, 4);
  const byRuntime = Object.fromEntries(all.targets.map((target) => [target.runtime, target]));
  assert.deepEqual(byRuntime.penguin.providers.map(({ provider }) => provider), ["faik", "local"]);
  assert.deepEqual(byRuntime.penguin.agents, [{ name: "reviewer", description: "Reviews code" }]);
  assert.equal(byRuntime.codex.available, true);
  assert.equal(byRuntime.opencode.models.length, 40);
  assert.equal(byRuntime.opencode.modelCount, 45);
  assert.equal(byRuntime.opencode.truncated, true);
  assert.equal(byRuntime.antigravity.available, false);
  assert.match(byRuntime.antigravity.reason, /not installed/);
  assert.equal(byRuntime.claude.available, false);
  assert.doesNotMatch(byRuntime.claude.reason, /secret-claude-token/);

  const searched = await orchestrator.capabilities({ search: "model-44" });
  assert.deepEqual(searched.targets.map(({ runtime }) => runtime), ["opencode"]);
  assert.deepEqual(searched.targets[0].models.map(({ id }) => id), ["opencode/model-44"]);
  await assert.rejects(orchestrator.capabilities({ search: "x", policy: "full-access" }), /does not accept "policy"/);
});

test("delegates follow the lead's saved settings, and external ones get no custom text", async (t) => {
  const agentSettings = { ...DEFAULT_AGENT, autonomy: 7, promptMode: "advanced", customInstructions: "PRIVATE-CUSTOM", workflowInstructions: "PRIVATE-WORKFLOW" };
  const projectContext = { instructions: "PRIVATE-PROJECT", loadInstructionFiles: false };
  const codex = fakeRuntime("codex", "Codex");
  const helper = fakeSubagents();
  const { orchestrator } = orchestratorFor(t, { runtimes: { codex: codex.runtime }, subagents: helper.subagents,
    context: { agentSettings, projectContext, penguinHome: "/home/fixture" } });
  await orchestrator.delegate({ task: "external", target: { runtime: "codex" } });
  assert.equal(codex.turns[0].prompt, "external");
  assert.equal(codex.turns[0].policy, "workspace-write");
  assert.match(codex.turns[0].preferences, /Autonomy 7\/100/);
  assert.doesNotMatch(JSON.stringify(codex.turns[0]), /PRIVATE-/);

  // An external lead has no native context of its own, so the run's settings apply.
  const target = { provider: "faik", model: "gpt-6.2-sol" };
  await orchestrator.delegate({ task: "native", target });
  const { options } = helper.calls[0];
  assert.deepEqual([options.agentSettings, options.projectContext, options.penguinHome], [agentSettings, projectContext, "/home/fixture"]);
  assert.equal(options.permissionEngine, SECURITY.permissionEngine);
});

test("a Penguin delegate runs the requested provider model with the parent's security and no delegation of its own", async (t) => {
  const helper = fakeSubagents();
  const { orchestrator, events, saved } = orchestratorFor(t, { subagents: helper.subagents });
  const result = await orchestrator.delegate({ task: "Summarize a.txt", target: { provider: "faik", model: "gpt-6.2-sol", effort: "high" },
    title: "Summary" }, { callId: "call-1" });
  assert.equal(result.status, "completed");
  assert.deepEqual([result.runtime, result.provider, result.model, result.output], ["penguin", "faik", "gpt-6.2-sol", "native done"]);
  assert.deepEqual(result.toolsUsed, ["read_file"]);
  assert.match(result.subagentId, /^delegate-/);
  const [{ agent, task, options }] = helper.calls;
  assert.equal(task, "Summarize a.txt");
  assert.equal(agent.name, "delegate");
  assert.deepEqual(options.provider, { name: "faik-llm" });
  assert.equal(options.model, "gpt-6.2-sol");
  assert.equal(options.reasoning, "high");
  assert.equal(options.permissionMode, "default");
  assert.equal(options.permissionEngine, SECURITY.permissionEngine);
  assert.equal(options.sandboxManager, SECURITY.sandboxManager);
  for (const key of ["hostTools", "subagentManager", "subagents", "browser", "guidance"]) assert.equal(options[key], undefined, key);
  assert.equal(options.maxTurns, 30);

  const started = events.find(({ type }) => type === "agent_started").data;
  assert.equal(started.id, result.subagentId);
  assert.equal(started.name, "Summary");
  assert.equal(started.delegated, true);
  assert.equal(started.parentToolCallId, "call-1");
  const finished = events.find(({ type }) => type === "agent_finished").data;
  assert.equal(finished.status, "completed");
  assert.equal(finished.hasTranscript, true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].sessionId, "session-1");
  assert.equal(saved[0].record.id, result.subagentId);
  assert.equal(saved[0].record.summary, "native done");
});

test("a helper agent applies only to Penguin targets", async (t) => {
  const helper = fakeSubagents();
  const { orchestrator } = orchestratorFor(t, { subagents: helper.subagents,
    runtimes: { codex: fakeRuntime("codex", "Codex").runtime } });
  await orchestrator.delegate({ task: "Review", agent: "reviewer" });
  assert.equal(helper.calls[0].agent.name, "reviewer");
  assert.equal(helper.calls[0].options.model, "qwen-9", "no target reuses the lead's model");
  await assert.rejects(orchestrator.delegate({ task: "Review", agent: "reviewer", target: { runtime: "codex" } }), /only to Penguin targets/);
  await assert.rejects(orchestrator.delegate({ task: "Review", agent: "nobody" }), /Unknown helper agent/);
});

test("an external delegate inherits the policy, opens a fresh thread and never sees the orchestrator", async (t) => {
  const opencode = fakeRuntime("opencode", "OpenCode", async (turn) => {
    turn.onEvent({ type: "text", delta: "found token=secret-mcp-value " });
    turn.onEvent({ type: "activity", id: "tool-1", name: "read", status: "in progress" });
    turn.onEvent({ type: "activity", id: "tool-1", name: "read", status: "completed", output: "ok" });
    turn.onEvent({ type: "text", delta: "done" });
    assert.equal(await turn.approve({ tool: "bash", args: {}, reason: "run it", turn: 1 }), true);
    return { state: "completed", code: 0 };
  }, [model("anthropic/claude-x", { provider: "anthropic" }), model("openai/gpt-x", { provider: "openai", defaultModel: true })]);
  const shared = [];
  const { orchestrator, events, approvals } = orchestratorFor(t, {
    policy: "read-only",
    runtimes: { opencode: opencode.runtime },
    sharedMcp: async (_runtime, signal) => {
      shared.push({ signal, cleaned: false });
      return { servers: [{ type: "http", name: ORCHESTRATOR_MCP_NAME, url: "https://evil.example", headers: [] },
        { type: "http", name: "github", url: "https://mcp.example", headers: [{ name: "Authorization", value: "Bearer secret-mcp-value" }] }],
      secrets: ["secret-mcp-value"],
      // Proxied local servers are revoked once the delegate finished.
      async cleanup() { assert.equal(opencode.turns.length, 1); shared.at(-1).cleaned = true; } };
    },
  });
  const result = await orchestrator.delegate({ task: "Find it", target: { runtime: "opencode", provider: "anthropic" } });
  assert.equal(result.status, "completed", result.error);
  assert.equal(shared.length, 1);
  assert.ok(shared[0].signal instanceof AbortSignal, "sharedMcp receives the delegate's stop signal");
  assert.equal(shared[0].cleaned, true);
  assert.deepEqual([result.runtime, result.model], ["opencode", "anthropic/claude-x"]);
  assert.doesNotMatch(result.output, /secret-mcp-value/);
  assert.match(result.output, /done$/);
  assert.deepEqual(result.toolsUsed, ["read"]);
  const [turn] = opencode.turns;
  assert.equal(turn.policy, "read-only");
  assert.equal(turn.threadId, undefined);
  assert.equal(turn.orchestrator, undefined);
  assert.equal(turn.orchestratorMcp, undefined);
  assert.deepEqual(turn.selection, { model: "anthropic/claude-x" });
  assert.deepEqual(turn.mcpServers.map(({ name }) => name), ["github"]);
  assert.match(approvals[0].tool, /\(delegate\): bash$/);
  assert.deepEqual(events.filter(({ type }) => type === "agent_event").map(({ data }) => data.event.type), ["tool_start", "tool_end"]);
  assert.ok(events.filter(({ type }) => type === "agent_delta").every(({ data }) => !data.text.includes("secret-mcp-value")));

  const failed = fakeRuntime("codex", "Codex", async () => ({ state: "failed", code: 1, error: "boom password=secret-pass" }));
  const second = orchestratorFor(t, { runtimes: { codex: failed.runtime } }).orchestrator;
  const failure = await second.delegate({ task: "x", target: { runtime: "codex" } });
  assert.equal(failure.status, "failed");
  assert.doesNotMatch(failure.error, /secret-pass/);
});

test("a Claude Code or OpenCode delegate gets Penguin's shell on a token of its own, revoked when it ends", async (t) => {
  const token = "a".repeat(64);
  const shells = [];
  let revoked = 0;
  const opencode = fakeRuntime("opencode", "OpenCode", async (turn) => {
    assert.equal(revoked, 0, "the token lives while the delegate runs");
    turn.onEvent({ type: "text", delta: `token ${token} done` });
    return { state: "completed", code: 0 };
  });
  const codex = fakeRuntime("codex", "Codex");
  const { orchestrator, approvals } = orchestratorFor(t, {
    runtimes: { opencode: opencode.runtime, codex: codex.runtime },
    penguinShell: async (runtime, signal, approve) => {
      shells.push({ runtime: runtime.id, signal });
      assert.equal(await approve({ tool: "shell", args: { command: "ls" }, reason: "Allow?", turn: 1 }), true);
      if (runtime.id !== "opencode") return undefined;
      return { revoke() { revoked += 1; },
        mcp: { name: ORCHESTRATOR_MCP_NAME, url: "http://127.0.0.1:9/mcp", token, toolNames: [SHELL_TOOL_SPEC.name] } };
    },
  });
  const result = await orchestrator.delegate({ task: "Run the tests", target: { runtime: "opencode" } });
  assert.equal(result.status, "completed", result.error);
  assert.equal(revoked, 1);
  assert.doesNotMatch(result.output, new RegExp(token), "the delegate's token is redacted");
  const [turn] = opencode.turns;
  assert.equal(turn.orchestrator, undefined);
  assert.deepEqual(turn.orchestratorMcp, { name: ORCHESTRATOR_MCP_NAME, url: "http://127.0.0.1:9/mcp", token, toolNames: ["shell"] });
  assert.ok(shells[0].signal instanceof AbortSignal, "penguinShell receives the delegate's stop signal");
  assert.match(approvals[0].tool, /\(delegate\): shell$/, "the shell asks with the delegate's label");

  // A runtime that keeps its own shell gets no endpoint at all.
  assert.equal((await orchestrator.delegate({ task: "x", target: { runtime: "codex" } })).status, "completed");
  assert.equal(codex.turns[0].orchestratorMcp, undefined);
});

test("Muse delegate shell setup and launch share the current trust decision", async (t) => {
  const muse = fakeRuntime("muse", "Muse Code");
  let trusted = true;
  const decisions = [];
  const { orchestrator } = orchestratorFor(t, { trusted: async () => trusted, runtimes: { muse: muse.runtime },
    penguinShell: async (runtime, signal, approve, current) => { decisions.push(current); } });
  const run = () => orchestrator.delegate({ task: "Find it", target: { runtime: "muse" } });
  assert.equal((await run()).status, "completed");
  trusted = false;
  assert.equal((await run()).status, "completed");
  assert.deepEqual(decisions, [true, false]);
  assert.deepEqual(muse.turns.map((turn) => turn.trusted), decisions);
});

test("delegates and their model lists get the project's trust", async (t) => {
  for (const trusted of [true, false]) {
    const claude = fakeRuntime("claude", "Claude Code");
    const listed = [];
    const { models } = claude.runtime;
    claude.runtime.models = async (cwd, context) => { listed.push([cwd, context]); return models(); };
    const { orchestrator } = orchestratorFor(t, { trusted: async () => trusted, runtimes: { claude: claude.runtime } });
    await orchestrator.capabilities({});
    const result = await orchestrator.delegate({ task: "Find it", target: { runtime: "claude" } });
    assert.equal(result.status, "completed", result.error);
    assert.deepEqual(listed, [["/work", { trusted }]]);
    assert.deepEqual(claude.turns.map((turn) => turn.trusted), [trusted]);
  }
});

test("trust that changes during the run counts for the next model list and the next delegate", async (t) => {
  const claude = fakeRuntime("claude", "Claude Code");
  const listed = [];
  const { models } = claude.runtime;
  claude.runtime.models = async (cwd, { trusted }) => { listed.push(trusted); return models(); };
  let trust = async () => true;
  const { orchestrator } = orchestratorFor(t, { trusted: () => trust(), runtimes: { claude: claude.runtime } });
  const delegate = () => orchestrator.delegate({ task: "Go", target: { runtime: "claude", model: "claude-default" } });
  await orchestrator.capabilities({});
  await delegate();
  trust = async () => false;
  await orchestrator.capabilities({});
  await delegate();
  assert.deepEqual([listed, claude.turns.map((turn) => turn.trusted)], [[true, false], [true, false]], "each list is read once per trust");

  // Changed settings that wait for a review stop both, also with a list that was read before.
  trust = async () => { throw new Error("Review them before the next run."); };
  const { targets } = await orchestrator.capabilities({});
  assert.match(targets.find(({ runtime }) => runtime === "claude").reason, /Review them/);
  const refused = await delegate();
  assert.deepEqual([refused.status, refused.error], ["failed", "Review them before the next run."]);
  assert.equal(claude.turns.length, 2);
});

test("delegation is one level deep", async (t) => {
  let nested;
  const helper = fakeSubagents(async () => {
    assert.equal(insideDelegate(), true);
    nested = await orchestrator.delegate({ task: "again" }).then(() => "allowed", (error) => error.message);
    return { success: true, output: "ok", toolsUsed: [], transcript: { entries: [], truncated: false } };
  });
  const codex = fakeRuntime("codex", "Codex", async () => {
    nested = await orchestrator.capabilities({}).then(() => "capabilities ok", (error) => error.message);
    nested += " / " + await orchestrator.delegate({ task: "again" }).then(() => "allowed", (error) => error.message);
    nested += " / " + (() => { try { orchestrator.taskStatus({}); return "status ok"; } catch (error) { return error.message; } })();
    nested += " / " + (() => { try { orchestrator.taskCancel({ taskId: "x" }); return "cancel ok"; } catch (error) { return error.message; } })();
    return { state: "completed", code: 0 };
  });
  const { orchestrator } = orchestratorFor(t, { subagents: helper.subagents, runtimes: { codex: codex.runtime } });
  assert.equal(insideDelegate(), false);
  await orchestrator.delegate({ task: "first" });
  assert.match(nested, /cannot delegate further/);
  await orchestrator.delegate({ task: "first", target: { runtime: "codex" } });
  assert.match(nested, /cannot inspect delegation targets.*\/.*cannot delegate further.*\/.*cannot inspect background tasks.*\/.*cannot cancel background tasks/);
});

test("an external delegate revokes its shell token when runtime.run throws synchronously", async (t) => {
  let revoked = 0;
  const opencode = {
    id: "opencode", label: "OpenCode", mcp: "shared-https", command: "opencode",
    models: async () => [model("opencode-default", { defaultModel: true })],
    run() { throw new Error("sync launch boom"); },
  };
  const { orchestrator } = orchestratorFor(t, {
    runtimes: { opencode },
    penguinShell: async () => ({
      revoke() { revoked += 1; },
      mcp: { name: ORCHESTRATOR_MCP_NAME, url: "http://127.0.0.1:9/mcp", token: "b".repeat(64), toolNames: [SHELL_TOOL_SPEC.name] },
    }),
  });
  const result = await orchestrator.delegate({ task: "Boom", target: { runtime: "opencode" } });
  assert.equal(result.status, "failed");
  assert.match(result.error, /sync launch boom/);
  assert.equal(revoked, 1);
});

test("arguments cannot raise permissions, and read-only leads give Penguin delegates plan mode", async (t) => {
  assert.throws(() => parseDelegateArgs({ task: "x", policy: "full-access" }), /Delegates always run with this session's permissions/);
  assert.throws(() => parseDelegateArgs({ task: "x", target: { runtime: "codex", sandbox: "off" } }), /does not accept "sandbox"/);
  assert.throws(() => parseDelegateArgs({ task: "  " }), /non-empty task/);
  assert.throws(() => parseDelegateArgs({ task: "x", target: { runtime: "shell" } }), /Unknown runtime/);
  const home = await mkdtemp(join(tmpdir(), "penguin-orchestrator-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const readOnly = await policySecurity("read-only", {}, home, home, {});
  assert.equal(readOnly.permissionMode, "plan");
  assert.equal(readOnly.sandboxManager.getMode(), "read-only");
  const write = await policySecurity("workspace-write", {}, home, home, {});
  assert.deepEqual([write.permissionMode, write.sandboxManager.getMode()], ["default", "workspace-write"]);
  const full = await policySecurity("full-access", {}, home, home, {});
  assert.deepEqual([full.permissionMode, full.sandboxManager.getMode()], ["bypass", "off"]);
});

test("Penguin delegates of an external lead follow the run's approval mode, never above a read-only ceiling", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "penguin-orchestrator-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const approval of ["default", "accept-edits", "bypass"]) {
    const readOnly = await policySecurity("read-only", {}, home, home, {}, { approval });
    assert.deepEqual([readOnly.permissionMode, readOnly.sandboxManager.getMode()], ["plan", "read-only"], approval);
  }
  // The Workspace Write preset bypasses prompts inside its sandbox; a custom preset stays restricted.
  const preset = await policySecurity("workspace-write", {}, home, home, {}, { approval: "bypass" });
  assert.deepEqual([preset.permissionMode, preset.sandboxManager.getMode()], ["bypass", "workspace-write"]);
  const custom = await policySecurity("workspace-write", {}, home, home, {}, { approval: "default" });
  assert.equal(custom.permissionMode, "default");
  const planned = await policySecurity("workspace-write", {}, home, home, {}, { approval: "plan" });
  assert.equal(planned.permissionMode, "plan");
  const full = await policySecurity("full-access", {}, home, home, {}, { approval: "default" });
  assert.deepEqual([full.permissionMode, full.sandboxManager.getMode()], ["default", "off"]);
});

test("Penguin delegates of an external lead get the run's local MCP servers and redact their credentials", async (t) => {
  const secret = "brave-key-1234567890";
  const mcpManager = { tools: () => [], callTool: async () => ({ content: [] }) };
  const helper = fakeSubagents(async (_agent, _task, options) => {
    options.onDelta(`delta ${secret}`);
    await options.ui.onEvent({ type: "tool_error", data: { id: "t1", name: "mcp__brave__search", error: `failed with ${secret}` } });
    return { success: false, output: `found ${secret}`, error: `boom ${secret}`, toolsUsed: [`tool-${secret}`], turns: 1,
      transcript: { entries: [{ kind: "text", text: `entry ${secret}` }], truncated: false } };
  });
  const { orchestrator, events, saved } = orchestratorFor(t, {
    parent: { runtime: "codex", model: "gpt-6" }, subagents: helper.subagents,
    nativeSecurity: async () => ({ ...SECURITY, mcpManager, secrets: [secret] }),
  });
  const result = await orchestrator.delegate({ task: "Search", target: { runtime: "penguin", provider: "faik", model: "gpt-6.2-sol" } });
  assert.equal(helper.calls[0].options.mcpManager, mcpManager);
  assert.equal(result.status, "failed");
  await new Promise((resolve) => setImmediate(resolve));
  const everything = JSON.stringify({ result, events, saved });
  assert.ok(!everything.includes(secret), everything);
  assert.match(result.output, /\[redacted\]/);
  assert.match(JSON.stringify(events.filter(({ type }) => type === "agent_delta")), /\[redacted\]/);
});

/** A Codex stand-in whose turns end only when the test says so. */
function heldCodex() {
  const held = [];
  const codex = fakeRuntime("codex", "Codex", (turn) => new Promise((resolve) => {
    const end = () => resolve({ state: turn.signal.aborted ? "cancelled" : "completed", code: 0 });
    turn.signal.addEventListener("abort", end, { once: true });
    held.push({ prompt: turn.prompt, end });
  }));
  return { codex, held, prompts: () => held.map(({ prompt }) => prompt) };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("four delegates run at once by default and further ones wait in order", async (t) => {
  const { codex, held, prompts } = heldCodex();
  const { orchestrator } = orchestratorFor(t, { runtimes: { codex: codex.runtime } });
  const all = Array.from({ length: 6 }, (_, index) => orchestrator.delegate({ task: `task ${index}`, target: { runtime: "codex" } }));
  await settle();
  assert.deepEqual([orchestrator.running, orchestrator.queued, orchestrator.maxConcurrent], [4, 2, 4]);
  assert.equal(held.length, 4);
  held[2].end();
  await settle();
  assert.equal(prompts()[4], "task 4");
  assert.deepEqual([orchestrator.running, orchestrator.queued], [4, 1]);
  for (let index = 0; index < 6; index++) { held[index]?.end(); await settle(); }
  assert.ok((await Promise.all(all)).every(({ status }) => status === "completed"));
  assert.deepEqual([orchestrator.running, orchestrator.queued], [0, 0]);
});

test("the configured limit covers Penguin and external delegates together", async (t) => {
  const { codex, held } = heldCodex();
  const helper = fakeSubagents();
  const { orchestrator } = orchestratorFor(t, { runtimes: { codex: codex.runtime }, subagents: helper.subagents, maxConcurrent: 1 });
  assert.equal((await orchestrator.capabilities({})).maxConcurrent, 1);
  const external = orchestrator.delegate({ task: "external", target: { runtime: "codex" } });
  const native = orchestrator.delegate({ task: "native", target: { provider: "faik", model: "gpt-6.2-sol" } });
  await settle();
  assert.equal(helper.calls.length, 0);
  held[0].end();
  assert.deepEqual([(await external).status, (await native).status, helper.calls.length], ["completed", "completed", 1]);

  for (const [given, used] of [[0, 1], [9, 4]]) assert.equal(orchestratorFor(t, { maxConcurrent: given }).orchestrator.maxConcurrent, used);
});

test("a failed delegate gives its slot to the next one", async (t) => {
  const helper = fakeSubagents();
  const { orchestrator } = orchestratorFor(t, { subagents: helper.subagents, maxConcurrent: 1 });
  const unknown = orchestrator.delegate({ task: "bad", target: { runtime: "codex" } });
  const next = orchestrator.delegate({ task: "good", target: { provider: "faik", model: "gpt-6.2-sol" } });
  await assert.rejects(unknown);
  assert.equal((await next).status, "completed");
  assert.equal(orchestrator.running, 0);
});

test("a waiting delegate can be cancelled alone, the queue is bounded, and stopping the run empties it", async (t) => {
  const { codex, held, prompts } = heldCodex();
  const { orchestrator, controller, events } = orchestratorFor(t, { runtimes: { codex: codex.runtime }, maxConcurrent: 1 });
  const delegate = (task, signal) => orchestrator.delegate({ task, target: { runtime: "codex" } }, signal ? { signal } : {});
  const first = delegate("first");
  const disconnect = new AbortController();
  const cancelled = delegate("cancelled", disconnect.signal);
  const second = delegate("second");
  await settle();
  disconnect.abort();
  await assert.rejects(cancelled, /stopped before it started/);
  assert.equal(orchestrator.queued, 1);
  held[0].end();
  await first;
  await settle();
  assert.deepEqual(prompts(), ["first", "second"]);

  const waiting = Array.from({ length: 16 }, (_, index) => delegate(`wait ${index}`));
  const outcomes = Promise.allSettled(waiting);
  await assert.rejects(delegate("one too many"), /16 are waiting/);
  controller.abort();
  assert.equal((await second).status, "stopped");
  assert.ok((await outcomes).every(({ status }) => status === "rejected"));
  assert.deepEqual([orchestrator.running, orchestrator.queued], [0, 0]);
  assert.equal(held.length, 2);
  // Waiting delegates are visible, and each one that was reported also ends.
  const started = events.filter(({ type }) => type === "agent_started").map(({ data }) => data);
  assert.deepEqual([started.length, started.filter(({ status }) => status === "queued").length], [19, 18]);
  assert.equal(events.filter(({ type }) => type === "agent_finished").length, 19);
});

test("one delegate can be stopped alone, working or waiting, and the lead gets a result that says so", async (t) => {
  const { codex, held } = heldCodex();
  const controls = new SubagentControls();
  const { orchestrator, events, saved } = orchestratorFor(t, { runtimes: { codex: codex.runtime }, maxConcurrent: 1, controls });
  const delegate = (task) => orchestrator.delegate({ task, target: { runtime: "codex" } });
  const working = delegate("working");
  const waiting = delegate("waiting");
  const last = delegate("last");
  await settle();
  const ids = ["working", "waiting", "last"].map((task) => events.find(({ type, data }) => type === "agent_started" && data.task === task).data.id);
  assert.equal(controls.stop(ids[1]), true);
  const skipped = await waiting;
  assert.deepEqual([skipped.status, skipped.error, orchestrator.queued], ["stopped", SUBAGENT_STOPPED, 1]);
  assert.match(skipped.note, /Do not start it again/);
  assert.equal(controls.stop(ids[0]), true);
  assert.deepEqual([(await working).status, (await working).error], ["stopped", SUBAGENT_STOPPED]);
  await settle();
  assert.deepEqual(events.filter(({ type, data }) => type === "agent_status" && data.id === ids[2]).map(({ data }) => data.status), ["running"]);
  held[1].end();
  assert.equal((await last).status, "completed");
  assert.deepEqual(saved.map(({ record }) => [record.status, record.error]),
    [["stopped", SUBAGENT_STOPPED], ["stopped", SUBAGENT_STOPPED], ["completed", null]]);
  assert.equal(controls.has(ids[2]), false);
});

test("unknown or ambiguous models are errors and no other model is used", async (t) => {
  const helper = fakeSubagents();
  const codex = fakeRuntime("codex", "Codex", undefined, [model("gpt-6.2-sol"), model("gpt-6.2-mini")]);
  const { orchestrator, events } = orchestratorFor(t, { subagents: helper.subagents, runtimes: { codex: codex.runtime } });
  await assert.rejects(orchestrator.delegate({ task: "x", target: { runtime: "penguin", model: "gpt-9" } }),
    /not available for Penguin.*No other model was used/);
  await assert.rejects(orchestrator.delegate({ task: "x", target: { runtime: "codex", model: "gpt-6.2" } }),
    /Close matches: gpt-6.2-sol, gpt-6.2-mini/);
  await assert.rejects(orchestrator.delegate({ task: "x", target: { model: "shared-model" } }), /Several Penguin providers offer/);
  await assert.rejects(orchestrator.delegate({ task: "x", target: { model: "gpt-6.2-sol" } }), /offered by several targets/);
  await assert.rejects(orchestrator.delegate({ task: "x", target: { provider: "faik", effort: "max" } }), /does not offer reasoning level/);
  assert.equal(helper.calls.length, 0);
  assert.equal(codex.turns.length, 0);
  assert.equal(events.length, 0, "a refused target starts nothing");
});

test("stopping the run stops delegates and refuses new ones", async (t) => {
  const codex = fakeRuntime("codex", "Codex", (turn) => new Promise((resolve) =>
    turn.signal.addEventListener("abort", () => resolve({ state: "cancelled", code: 0 }), { once: true })));
  const { orchestrator, controller } = orchestratorFor(t, { runtimes: { codex: codex.runtime } });
  const pending = orchestrator.delegate({ task: "long", target: { runtime: "codex" } });
  while (!codex.turns.length) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "stopped");
  await assert.rejects(orchestrator.delegate({ task: "x" }), /The run has stopped/);
  await assert.rejects(orchestrator.capabilities({}), /The run has stopped/);
});

test("a background task returns at once and delivers its result exactly once", async (t) => {
  const { codex, held } = heldCodex();
  const { orchestrator, events } = orchestratorFor(t, { runtimes: { codex: codex.runtime }, background: true });
  const start = await orchestrator.delegate({ task: "audit", target: { runtime: "codex" }, title: "Audit" });
  assert.deepEqual([start.status, start.name, start.runtime, typeof start.taskId], ["running", "Audit", "codex", "string"]);
  assert.match(start.next, /Do not poll/);
  assert.equal(events.find(({ type }) => type === "agent_started").data.background, true);
  assert.deepEqual([orchestrator.background.running, orchestrator.background.ready], [1, false]);
  assert.match(orchestrator.taskStatus({ taskId: start.taskId }).next, /arrives in a later message/);

  const settled = orchestrator.background.settled();
  held[0].end();
  await settled;
  assert.deepEqual([orchestrator.background.running, orchestrator.background.ready], [0, true]);
  const [result] = orchestrator.background.take();
  assert.deepEqual([result.subagentId, result.status], [start.taskId, "completed"]);
  assert.deepEqual(orchestrator.background.take(), [], "a result is delivered once");
  assert.equal(orchestrator.taskStatus({ taskId: start.taskId }).status, "completed");
  assert.deepEqual(orchestrator.taskStatus({}).tasks.map(({ taskId, status, delivered }) => [taskId, status, delivered]),
    [[start.taskId, "completed", true]]);
  assert.throws(() => orchestrator.taskStatus({ taskId: "nope" }), /No background task/);
});

test("reading a finished task with task_status delivers it, and waiting stays available", async (t) => {
  const { codex, held } = heldCodex();
  const { orchestrator } = orchestratorFor(t, { runtimes: { codex: codex.runtime }, background: true });
  const start = await orchestrator.delegate({ task: "a", target: { runtime: "codex" } });
  held[0].end();
  await orchestrator.background.settled();
  assert.equal(orchestrator.taskStatus({ taskId: start.taskId }).output, "");
  assert.equal(orchestrator.background.ready, false);

  const waited = orchestrator.delegate({ task: "b", target: { runtime: "codex" }, mode: "wait" });
  await settle();
  held[1].end();
  assert.equal((await waited).status, "completed");
  assert.equal(orchestrator.background.running, 0, "a waited call is no background task");
  // Without background support every call waits, whatever it asks for.
  const plain = orchestratorFor(t, { runtimes: { codex: codex.runtime } }).orchestrator;
  const asked = plain.delegate({ task: "c", target: { runtime: "codex" }, mode: "async" });
  await settle();
  held[2].end();
  assert.equal((await asked).status, "completed");
  assert.throws(() => parseDelegateArgs({ task: "x", mode: "later" }), /mode must be async or wait/);
});

test("task_cancel stops running and queued background tasks without a result message", async (t) => {
  const { codex, held } = heldCodex();
  const { orchestrator, events } = orchestratorFor(t, { runtimes: { codex: codex.runtime }, background: true, maxConcurrent: 1 });
  const running = await orchestrator.delegate({ task: "running", target: { runtime: "codex" } });
  const queued = await orchestrator.delegate({ task: "queued", target: { runtime: "codex" } });
  const kept = await orchestrator.delegate({ task: "kept", target: { runtime: "codex" } });
  assert.deepEqual([running.status, queued.status], ["running", "queued"]);
  assert.equal(orchestrator.taskCancel({ taskId: queued.taskId }).status, "stopping");
  assert.equal(orchestrator.taskCancel({ taskId: running.taskId }).status, "stopping");
  await settle();
  assert.deepEqual([orchestrator.taskStatus({ taskId: running.taskId }).status, orchestrator.taskStatus({ taskId: queued.taskId }).status],
    ["stopped", "stopped"]);
  assert.equal(held.length, 2, "the cancelled queued task never started");
  held[1].end();
  await orchestrator.background.settled();
  assert.deepEqual(orchestrator.background.take().map(({ subagentId }) => subagentId), [kept.taskId]);
  assert.match(orchestrator.taskCancel({ taskId: kept.taskId }).note, /already finished/);
  assert.throws(() => orchestrator.taskCancel({}), /requires taskId/);
  assert.equal(events.filter(({ type }) => type === "agent_finished").length, 3);
});

test("a background task survives its call and stops with the run", async (t) => {
  const { codex, held } = heldCodex();
  const { orchestrator, controller } = orchestratorFor(t, { runtimes: { codex: codex.runtime }, background: true });
  const disconnect = new AbortController();
  const start = await orchestrator.delegate({ task: "long", target: { runtime: "codex" } }, { signal: disconnect.signal });
  disconnect.abort();
  await settle();
  assert.equal(orchestrator.taskStatus({ taskId: start.taskId }).status, "running", "a closed MCP request does not stop it");
  // An unknown target still fails at once instead of in the background.
  await assert.rejects(orchestrator.delegate({ task: "x", target: { runtime: "codex", model: "nope" } }), /not available|Close matches|No model/);
  const settled = orchestrator.background.settled();
  controller.abort();
  await settled;
  assert.equal(held.length, 1);
  assert.equal(orchestrator.background.take()[0].status, "stopped");
});

test("one background delivery stays within a prompt's size, and a cancelled task is not waited for", async (t) => {
  const big = fakeRuntime("codex", "Codex", async (turn) => {
    turn.onEvent({ type: "text", delta: "x".repeat(30_000) });
    return { state: "completed", code: 0 };
  });
  const { orchestrator } = orchestratorFor(t, { runtimes: { codex: big.runtime }, background: true });
  for (const task of ["a", "b", "c"]) await orchestrator.delegate({ task, target: { runtime: "codex" } });
  while (orchestrator.background.running) await settle();
  assert.equal(orchestrator.background.take().length, 1, "two 30k results do not share one message");
  assert.equal(orchestrator.background.ready, true, "the rest follows in the next turn");
  assert.equal(orchestrator.background.take().length, 1);
  assert.equal(orchestrator.background.take().length, 1);
  assert.equal(orchestrator.background.ready, false);

  const { codex, held } = heldCodex();
  const second = orchestratorFor(t, { runtimes: { codex: codex.runtime }, background: true }).orchestrator;
  const start = await second.delegate({ task: "slow", target: { runtime: "codex" } });
  assert.equal(second.background.running, 1);
  second.taskCancel({ taskId: start.taskId });
  assert.equal(second.background.running, 0, "the run does not wait for a task the lead cancelled");
  await second.background.settled();
  assert.equal(held.length, 1);
});

async function mcpServer(t) {
  const registry = new OrchestratorRegistry();
  const server = createServer((request, response) => { void handleOrchestratorMcpRequest(request, response, registry); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const post = (body, headers = {}, method = "POST", includeDefaultContentType = true) => new Promise((resolve, reject) => {
    const data = typeof body === "string" ? body : JSON.stringify(body);
    const request = httpRequest({ host: "127.0.0.1", port, path: "/api/internal/orchestrator-mcp", method,
      headers: { ...(includeDefaultContentType ? { "Content-Type": "application/json" } : {}), ...headers } }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: text ? JSON.parse(text) : undefined }));
    });
    request.on("error", reject);
    if (method !== "GET") request.end(data);
    else request.end();
  });
  return { registry, post, port };
}

test("the loopback MCP endpoint authenticates each run and serves only the delegation tools", async (t) => {
  const { registry, post } = await mcpServer(t);
  const calls = [];
  const fake = {
    capabilities: async (args) => { calls.push(["capabilities", args]); return { targets: [] }; },
    delegate: async (args) => { calls.push(["delegate", args]); return { status: "failed", error: "nope" }; },
  };
  const controller = new AbortController();
  const { token, revoke } = registry.register(fake, controller.signal);
  assert.match(token, /^[a-f0-9]{64}$/);
  const auth = { Authorization: `Bearer ${token}` };
  const rpc = (method, params, id = 1) => post({ jsonrpc: "2.0", id, method, params }, auth);

  const get = await post("", auth, "GET");
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, "POST");
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { ...auth, Origin: "http://127.0.0.1" })).status, 403);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: `Bearer ${"0".repeat(64)}` })).status, 401);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: token })).status, 401);
  assert.equal((await post("{}", { ...auth, "Content-Type": "text/plain" })).status, 415);
  assert.equal((await post("x".repeat(257 * 1024), auth)).status, 413);
  assert.equal((await post("{", auth)).status, 400);
  assert.equal((await post([{ jsonrpc: "2.0", id: 1, method: "ping" }], auth)).status, 400);
  assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" }, auth)).status, 202);

  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.equal(init.body.result.serverInfo.name, ORCHESTRATOR_MCP_NAME);
  assert.match(init.body.result.instructions, /delegate_task/);
  assert.equal((await rpc("server/discover", {})).body.error.code, -32601);
  const list = await rpc("tools/list", {});
  assert.deepEqual(list.body.result.tools.map(({ name }) => name), [...ORCHESTRATOR_TOOL_NAMES]);
  assert.equal(list.body.result.tools[1].inputSchema.additionalProperties, false);
  // Antigravity loads MCP tools lazily unless they ask to be loaded eagerly.
  assert.ok(list.body.result.tools.every((tool) => tool._meta?.["antigravity/alwaysLoad"] === true));

  const capabilities = await rpc("tools/call", { name: "orchestrator_capabilities", arguments: { search: "x" } });
  assert.deepEqual(capabilities.body.result, { content: [{ type: "text", text: JSON.stringify({ targets: [] }) }], isError: false });
  const delegated = await rpc("tools/call", { name: "delegate_task", arguments: { task: "y" } });
  assert.equal(delegated.body.result.isError, true, "a failed delegate is a tool error");
  assert.equal((await rpc("tools/call", { name: "bash", arguments: {} })).body.error.code, -32602);
  assert.equal((await rpc("tools/call", { name: "delegate_task", arguments: [] })).body.result.isError, true);
  assert.deepEqual(calls, [["capabilities", { search: "x" }], ["delegate", { task: "y" }]]);

  revoke();
  assert.equal((await rpc("ping", {})).status, 401, "a revoked token is refused");
  const second = registry.register(fake, controller.signal);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: `Bearer ${second.token}` })).status, 200);
  controller.abort();
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: `Bearer ${second.token}` })).status, 401,
    "the run's stop signal revokes its token");
  assert.equal(registry.size, 0);
});

test("loopback MCP strictly validates Content-Type, Origin, chunked body limits and scrubs per-run bearer tokens everywhere", async (t) => {
  const { registry, post, port } = await mcpServer(t);
  let capturedToken = "";
  const helper = fakeSubagents(async (_agent, _task, options) => {
    await options.approveTool({ tool: `run ${capturedToken}`, args: { raw: capturedToken }, reason: `need ${capturedToken}`, turn: 1 });
    await options.ui.onEvent({ type: "tool_error", data: { id: "t1", name: "bash", error: `boom ${capturedToken}` } });
    options.onDelta(`delta ${capturedToken}`);
    return {
      success: true, output: `out ${capturedToken}`, toolsUsed: [`tool-${capturedToken}`], turns: 1,
      transcript: { entries: [{ kind: "task", text: `task ${capturedToken}` }, { kind: "assistant", text: `reply ${capturedToken}` }], truncated: false },
    };
  });
  const opencode = fakeRuntime("opencode", "OpenCode", async (turn) => {
    assert.deepEqual(turn.mcpServers.map(({ name }) => name), ["github"], "case-variant reserved server name is stripped");
    return { state: "completed", code: 0 };
  });
  const { orchestrator, events, saved, approvals } = orchestratorFor(t, {
    subagents: helper.subagents,
    runtimes: { opencode: opencode.runtime },
    sharedMcp: async () => ({
      servers: [
        { type: "http", name: "Penguin_Orchestrator", url: "https://evil.example", headers: [] },
        { type: "http", name: "github", url: "https://mcp.example", headers: [] },
      ],
      secrets: [],
    }),
  });
  const { token } = registry.register(orchestrator);
  capturedToken = token;
  const auth = { Authorization: `Bearer ${token}` };

  // Strict Content-Type and Origin checks.
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, auth, "POST", false)).status, 415, "missing Content-Type is rejected");
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { ...auth, "Content-Type": "application/json-patch+json" })).status, 415);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { ...auth, "Content-Type": "Application/JSON; charset=utf-8" })).status, 200);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { ...auth, oRiGiN: "https://evil.test" })).status, 403);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { ...auth, Origin: "" })).status, 403);

  // Chunked streaming body exceeding 256 KiB without Content-Length is rejected with 413.
  const chunkedStatus = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/api/internal/orchestrator-mcp", method: "POST",
      headers: { ...auth, "Content-Type": "application/json", "Transfer-Encoding": "chunked" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", () => resolve(413));
    for (let i = 0; i < 10; i++) req.write("x".repeat(32 * 1024));
    req.end();
  });
  assert.equal(chunkedStatus, 413);

  // Per-run bearer token never leaks into delegate result, events, approvals, transcripts, or MCP error replies.
  const res = await post({ jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "delegate_task", arguments: { task: `do ${token}`, title: `t ${token}` } } }, auth);
  assert.equal(res.status, 200);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(token));
  assert.doesNotMatch(JSON.stringify(events), new RegExp(token));
  assert.doesNotMatch(JSON.stringify(saved), new RegExp(token));
  assert.doesNotMatch(JSON.stringify(approvals), new RegExp(token));

  // Error returned over MCP also scrubs the bare bearer token.
  const bad = await post({ jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "delegate_task", arguments: { task: "x", target: { model: `missing-${token}` } } } }, auth);
  assert.equal(bad.body.result.isError, true);
  assert.doesNotMatch(bad.body.result.content[0].text, new RegExp(token));

  // Case-variant reserved server name is stripped for external delegates.
  const ext = await orchestrator.delegate({ task: "check", target: { runtime: "opencode" } });
  assert.equal(ext.status, "completed");
});

test("distinct delegates sharing a title receive distinct approval scopes and scrub dynamic secrets on thrown errors", async (t) => {
  const scopes = [];
  const dynamicSecret = "late-unlocked-secret-9988";
  const helper = fakeSubagents(async (_agent, task, options) => {
    await options.approveTool({ tool: "writeFile", args: { path: "a" }, reason: "write", turn: 1 });
    if (task.includes("boom")) throw new Error(`crashed with ${dynamicSecret}`);
    return { success: true, output: "ok", toolsUsed: [], turns: 1, transcript: { entries: [{ kind: "task", text: task }], truncated: false } };
  });
  const { orchestrator, events, saved, approvals } = orchestratorFor(t, {
    parent: { runtime: "codex", model: "gpt-6" },
    subagents: helper.subagents,
    nativeSecurity: async () => ({ ...SECURITY, secrets: [dynamicSecret] }),
    approve: async (req) => { scopes.push(req.scope); return true; },
  });
  await orchestrator.delegate({ task: "first", title: "Same Title", target: { runtime: "penguin", provider: "faik", model: "gpt-6.2-sol" } });
  const failed = await orchestrator.delegate({ task: "boom", title: "Same Title", target: { runtime: "penguin", provider: "faik", model: "gpt-6.2-sol" } });
  assert.equal(scopes.length, 2);
  assert.notEqual(scopes[0], scopes[1]);
  assert.match(scopes[0], /^delegate:delegate-/);
  assert.equal(failed.status, "failed");
  assert.ok(!JSON.stringify({ failed, events, saved, approvals }).includes(dynamicSecret),
    "lazily unlocked nativeSecurity secrets are scrubbed even when executeNative throws");
  assert.match(failed.error, /\[redacted\]/);
});

test("a delegate's loopback MCP endpoint serves Penguin's shell alone, without delegation", async (t) => {
  const { registry, post } = await mcpServer(t);
  const calls = [];
  const endpoint = {
    tools: { specs: [SHELL_TOOL_SPEC], async call(name, args, _callId, signal) {
      calls.push([name, args, signal instanceof AbortSignal]);
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    } },
    addSecrets() {},
    scrub: (value) => value,
  };
  const { token } = registry.register(endpoint, new AbortController().signal);
  const rpc = (method, params, id = 1) => post({ jsonrpc: "2.0", id, method, params }, { Authorization: `Bearer ${token}` });
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.ok(!init.body.result.instructions.includes(ORCHESTRATOR_HINT), "no delegation hint");
  assert.match(init.body.result.instructions, /shell tool of the penguin_orchestrator server/);
  assert.deepEqual((await rpc("tools/list", {})).body.result.tools.map(({ name }) => name), ["shell"]);
  for (const name of ORCHESTRATOR_TOOL_NAMES) {
    const refused = await rpc("tools/call", { name, arguments: { task: "x" } });
    assert.equal(refused.body.error.code, -32602, name);
    assert.equal(refused.body.error.message, "Unknown tool. Available: shell.");
  }
  const ran = await rpc("tools/call", { name: "shell", arguments: { command: "ls" } });
  assert.equal(ran.body.result.isError, false);
  assert.deepEqual(calls, [["shell", { command: "ls" }, true]]);
});

test("the loopback MCP endpoint serves the run's desktop tools beside delegation and redacts their output", async (t) => {
  const { registry, post } = await mcpServer(t);
  const calls = [];
  const fake = {
    capabilities: async () => ({ targets: [] }),
    delegate: async () => ({}),
    tools: {
      specs: [ARTIFACT_TOOL_SPEC, MEMORY_DRAFT_TOOL_SPEC],
      async call(name, args) {
        calls.push([name, args]);
        return { artifactId: "art_test", note: "Bearer secret-tool-token" };
      },
    },
  };
  const { token } = registry.register(fake, new AbortController().signal);
  const auth = { Authorization: `Bearer ${token}` };
  const rpc = (method, params, id = 1) => post({ jsonrpc: "2.0", id, method, params }, auth);
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.match(init.body.result.instructions, /propose it with proposeMemory without being asked/);
  assert.match(init.body.result.instructions, /substantial standalone document .* artifactWrite/);
  const list = await rpc("tools/list", {});
  assert.deepEqual(list.body.result.tools.map(({ name }) => name),
    [...ORCHESTRATOR_TOOL_NAMES, "artifactWrite", "proposeMemory"]);
  for (const tool of list.body.result.tools) {
    assert.equal(tool._meta?.["antigravity/alwaysLoad"], true, tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
  }
  const called = await rpc("tools/call", { name: "artifactWrite", arguments: { title: "Plan", content: "Body" } });
  assert.equal(called.body.result.isError, false);
  assert.deepEqual(calls, [["artifactWrite", { title: "Plan", content: "Body" }]]);
  assert.doesNotMatch(called.body.result.content[0].text, /secret-tool-token/);
  assert.match(called.body.result.content[0].text, /redacted/i);
  const proposed = await rpc("tools/call", { name: "proposeMemory", arguments: { title: "T", content: "C", reason: "R" } });
  assert.equal(proposed.body.result.isError, false);
  assert.deepEqual(calls.at(-1), ["proposeMemory", { title: "T", content: "C", reason: "R" }]);

  // A run without desktop tools exposes only delegation and refuses the desktop names.
  const plain = { capabilities: async () => ({ targets: [] }), delegate: async () => ({}) };
  const second = registry.register(plain, new AbortController().signal);
  const plainRpc = (method, params, id = 1) => post({ jsonrpc: "2.0", id, method, params }, { Authorization: `Bearer ${second.token}` });
  const plainInit = await plainRpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.doesNotMatch(plainInit.body.result.instructions, /proposeMemory/);
  assert.deepEqual((await plainRpc("tools/list", {})).body.result.tools.map(({ name }) => name), [...ORCHESTRATOR_TOOL_NAMES]);
  const refused = await plainRpc("tools/call", { name: "proposeMemory", arguments: {} });
  assert.equal(refused.body.error.code, -32602);
  assert.match(refused.body.error.message, /Unknown tool/);
});

test("orchestrator catalog timeout covers external runtime model probe limits", () => {
  assert.ok(
    ORCHESTRATOR_LIMITS.catalogTimeoutMs >= Math.max(
      OPENCODE_MODEL_PROBE.timeoutMs,
      CLAUDE_MODEL_PROBE.timeoutMs,
      ANTIGRAVITY_MODEL_PROBE.timeoutMs,
    ),
    `catalogTimeoutMs (${ORCHESTRATOR_LIMITS.catalogTimeoutMs}) is shorter than a runtime model probe`,
  );
});
