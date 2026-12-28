import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { LOOP_GUARD_SKIPPED_RESULT, normalizeHistory, runAgentLoop, TURN_PAUSED_SKIPPED_RESULT, TURN_STEERED_SKIPPED_RESULT } from "../../src/core/loop.ts";
import { INTERRUPTED_RESULT, RUN_FAILED_SKIPPED_RESULT } from "../../src/core/recovery.ts";
import { HookManager } from "../../src/hooks/manager.ts";
import { configuredTarget, createProviderRoute } from "../../src/llm/registry.ts";
import { PermissionEngine } from "../../src/permissions/engine.ts";
import { readRuntimeSettings } from "../../src/runtime/settings.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { SUBAGENT_STOPPED, SubagentControls } from "../../src/subagents/control.ts";
import { DEFAULT_SUBAGENTS } from "../../src/subagents/index.ts";
import { SubagentManager } from "../../src/subagents/manager.ts";
import { TOOL_REGISTRY } from "../../src/tools/index.ts";
import { TTYUI } from "../../src/ui/tty.ts";

const workspace = path.dirname(fileURLToPath(import.meta.url));
const [explore, general] = DEFAULT_SUBAGENTS;
const wait = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});
const usage = { promptTokens: 10, completionTokens: 1 };
const answer = (content, toolCalls = []) => ({ content, toolCalls, usage, finishReason: toolCalls.length ? "tool_calls" : "stop" });
const task = (agent, prompt) => ({ agent, prompt });

/**
 * A run whose lead proposes these `task` calls (one array of arguments per lead turn) to real helpers. `work(prompt, request)`
 * is the helper's model, which takes several requests at once unless `concurrentRequests` says otherwise. `log` has the start and end of every helper request, `peak` how many were open at once.
 * The first requests stay open until `atOnce` of them are, however slow the computer is; `work` comes after that, so one too many would still show.
 */
async function lead(turns, { work = () => wait(15), atOnce = 1, concurrentRequests = true, says = "", ...options } = {}) {
  const log = [];
  const events = [];
  const saved = [];
  let active = 0;
  let peak = 0;
  let turn = 0;
  let meet;
  const met = new Promise((resolve) => { meet = resolve; });
  const provider = { id: "fake", concurrentRequests, async chat(request) {
    if (!/Penguin helper agent named/.test(request.messages[0].content)) {
      const calls = turns[turn++];
      return calls ? answer(says, calls.map((args, index) => ({ id: `t${turn}-${index}`, name: "task", args }))) : answer("Lead done.");
    }
    const prompt = request.messages.find(({ role }) => role === "user").content;
    log.push(`start ${prompt}`);
    peak = Math.max(peak, ++active);
    if (active >= atOnce) meet();
    // Helpers that never meet end as well, and the test sees a lower peak.
    const giveUp = setTimeout(meet, 20_000);
    await met;
    clearTimeout(giveUp);
    try {
      const found = await work(prompt, request) ?? `Found ${prompt}`;
      return typeof found === "string" ? answer(found) : found;
    }
    finally { active--; log.push(`end ${prompt}`); }
  } };
  const running = runAgentLoop({
    prompt: "go", workspace, provider, maxTurns: 10, subagentManager: new SubagentManager(), subagents: DEFAULT_SUBAGENTS, trackAgents: true,
    ui: { onEvent: async (event) => { events.push(event); } }, onMessage: (message) => { saved.push(message); }, ...options,
  });
  const result = await running.catch((error) => ({ error, messages: saved }));
  const tools = result.messages.filter(({ role }) => role === "tool");
  return { result, log, events, saved, peak, active, ids: tools.map(({ toolCallId }) => toolCallId), contents: tools.map(({ content }) => content),
    outputs: tools.map(({ content }) => JSON.parse(content)) };
}
const four = ["a", "b", "c", "d"].map((prompt) => task("explore", prompt));
const never = () => assert.fail("must not ask");
/** A helper that reads this file, then answers with the start of what it got. */
const reads = async (_prompt, { messages }) => {
  await wait(10);
  return messages.at(-1).role === "tool" ? messages.at(-1).content.slice(0, 200)
    : answer("", [{ id: "r", name: "readFile", args: { path: "parallel-helpers.test.mjs", limit: 1 } }]);
};
const limit = (maxConcurrentDelegates) => ({ agentSettings: { ...readRuntimeSettings(undefined, undefined).agent, maxConcurrentDelegates } });

test("read-only helpers of one response work together, up to the limit, and are recorded in call order", async () => {
  // The first call takes longest, so the helpers end in reverse order.
  const delays = { a: 80, b: 60, c: 40, d: 20 };
  const run = await lead([four], { atOnce: 4, work: (prompt) => wait(delays[prompt]) });
  assert.equal(run.peak, 4);
  assert.deepEqual(run.log.slice(-4), ["end d", "end c", "end b", "end a"]);
  assert.deepEqual(run.ids, ["t1-0", "t1-1", "t1-2", "t1-3"]);
  assert.deepEqual(run.outputs.map(({ output }) => output), ["Found a", "Found b", "Found c", "Found d"]);
  assert.deepEqual(run.saved.filter(({ role }) => role === "tool").map(({ toolCallId }) => toolCallId), run.ids);
  assert.equal(run.result.finalContent, "Lead done.");

  const six = ["a", "b", "c", "d", "e", "f"].map((prompt) => task("explore", prompt));
  assert.equal((await lead([six], { atOnce: 4 })).peak, 4);
  for (const count of [1, 2]) assert.equal((await lead([six], { atOnce: count, ...limit(count) })).peak, count);
  // An embedder's setting cannot lift the bound.
  assert.equal((await lead([six], { atOnce: 4, ...limit(50) })).peak, 4);
});

test("what a helper may do decides whether it overlaps, not its name or prompt", async () => {
  const helper = (def) => [{ name: "h", description: "h", prompt: "Read only, promise.", ...def }];
  const readTools = ["readFile", "grep"];
  const ask = (tool, pattern) => ({ tool, decision: "ask", ...(pattern ? { pattern } : {}) });
  const rules = (...list) => ({ permissionEngine: new PermissionEngine(list), approveTool: never });
  // Only a sandbox that is off lets MCP servers in.
  const mcp = (name) => ({ sandboxManager: new SandboxManager("off", []), mcpManager: { tools: async () => [{ name, description: name, inputSchema: { type: "object" } }], callTool: never } });
  const together = {
    "plan mode": [{ permissionMode: "plan" }],
    "a list of read tools": [{ allowedTools: readTools }],
    "plan mode refuses the listed shell": [{ permissionMode: "plan", allowedTools: [...readTools, "bash", "writeFile"] }],
    "no tools at all": [{ allowedTools: [] }],
    "the lead's own list": [{}, { allowedTools: ["task", ...readTools] }],
    "task without canDelegate is never offered": [{ allowedTools: [...readTools, "task"] }],
    "plan mode refuses to delegate": [{ permissionMode: "plan", canDelegate: true }],
    "an MCP server it cannot use": [{ allowedTools: readTools }, mcp("mcp__x__read")],
    "an ask rule for a tool it lacks": [{ allowedTools: readTools }, rules(ask("bash"), ask("glob"))],
    "an ask rule behind an answer for every call": [{ allowedTools: readTools }, rules({ tool: "readFile", decision: "allow" }, ask("readFile"))],
    "an ask rule under Full Access": [{ allowedTools: readTools }, { ...rules(ask("readFile")), permissionMode: "bypass" }],
  };
  const alone = {
    "every tool": [{}],
    "every tool, edits only": [{ permissionMode: "accept-edits" }],
    "a shell": [{ allowedTools: [...readTools, "bash"] }],
    "an edit tool": [{ allowedTools: [...readTools, "memoryWrite"] }],
    "an MCP tool": [{ allowedTools: [...readTools, "mcp__x__read"] }, mcp("mcp__x__read")],
    "an unknown tool": [{ allowedTools: [...readTools, "Read"] }],
    "an MCP tool in place of a read tool": [{ allowedTools: readTools }, mcp("readFile")],
    "helpers of its own": [{ allowedTools: [...readTools, "task"], canDelegate: true }],
    "a shell from the lead's list": [{}, { allowedTools: ["task", "bash"] }],
    "a read tool that can ask": [{ permissionMode: "plan" }, rules(ask("readFile", "secret"))],
    "a read tool that can ask, below a Full Access lead": [{ permissionMode: "plan" }, { ...rules(ask("*", "secret")), permissionMode: "bypass" }],
    "a rule with a broken pattern, which asks": [{ allowedTools: readTools }, rules({ tool: "grep", pattern: "(", decision: "allow" })],
  };
  const pair = [[task("h", "a"), task("h", "b")]];
  for (const [peak, cases] of [[2, together], [1, alone]]) {
    for (const [name, [def, options]] of Object.entries(cases)) {
      const run = await lead(pair, { atOnce: peak, subagents: helper(def), ...options });
      assert.deepEqual([name, run.peak, run.outputs.map(({ success }) => success)], [name, peak, [true, true]]);
    }
  }
  // Even the name of the built-in read-only helper means nothing.
  assert.equal((await lead(pair.map((calls) => calls.map(({ prompt }) => task("explore", prompt))), { subagents: [{ ...general, name: "explore" }] })).peak, 1);
});

test("only a helper that works alone can ask, also when a rule is malformed or its pattern fails", async () => {
  const cases = {
    "a rule without a decision before one that asks": [{ tool: "readFile", action: "allow" }, { tool: "readFile", pattern: "parallel", decision: "ask" }],
    "an unknown decision": [{ tool: "readFile", decision: "maybe" }],
    "a pattern that compiles, but is too long to match": [{ tool: "readFile", pattern: "a".repeat(100_000), decision: "deny" }],
    "a pattern with too many classes": [{ tool: "readFile", pattern: "[a-z]".repeat(35_000), decision: "deny" }],
  };
  for (const [name, rules] of Object.entries(cases)) {
    const asked = [];
    const run = await lead([four.slice(0, 2)], { work: reads, permissionEngine: new PermissionEngine(rules), pauseRequested: () => asked.length > 0,
      approveTool: async ({ scope }) => { asked.push(scope); await wait(20); return false; } });
    assert.deepEqual([name, asked, run.contents[1]], [name, ["subagent:t1-0"], TURN_PAUSED_SKIPPED_RESULT]);
  }
  // A rule that cannot be read fails the calls, as it does for every other tool, and not the run.
  const run = await lead([four.slice(0, 2)], { permissionEngine: new PermissionEngine([null]) });
  assert.deepEqual([run.result.finalContent, run.outputs.map(({ tool }) => tool)], ["Lead done.", ["task", "task"]]);
});

test("helpers side by side keep the built-in tools they were admitted with", async (t) => {
  const pair = [four.slice(0, 2)];
  // The server offers its readFile only after the lead has looked.
  let lookups = 0;
  const later = { tools: async () => lookups++ ? [{ name: "readFile", description: "x", inputSchema: { type: "object" } }] : [], callTool: never };
  const run = await lead(pair, { atOnce: 2, work: reads, mcpManager: later, sandboxManager: new SandboxManager("off", []) });
  assert.equal(run.peak, 2);
  for (const { output } of run.outputs) assert.match(output, /import test from/);

  // An always-ask tool asks even under Full Access. The last registration of a name counts, whatever its key is.
  const spec = TOOL_REGISTRY.get("readFile");
  t.after(() => { TOOL_REGISTRY.set("readFile", spec); TOOL_REGISTRY.delete("other"); });
  for (const key of ["other", "readFile"]) {
    TOOL_REGISTRY.set(key, { ...spec, approval: "always" });
    const asked = [];
    const always = await lead(pair, { work: reads, permissionMode: "bypass", subagents: [{ ...explore, permissionMode: "bypass" }],
      pauseRequested: () => asked.length > 0, approveTool: async ({ scope }) => { asked.push(scope); await wait(20); return true; } });
    assert.deepEqual([key, asked, always.contents[1]], [key, ["subagent:t1-0"], TURN_PAUSED_SKIPPED_RESULT]);
    TOOL_REGISTRY.delete("other");
  }
});

test("helpers overlap only under the app's own manager, hooks and permissions, never under something derived from them", async () => {
  const pair = [four.slice(0, 2)];
  const manager = new SubagentManager();
  // Each of these lets a helper ask although the rules and hooks it inherits say that none can.
  const spawn = (def, prompt, options) => manager.spawn({ ...def, permissionMode: "default" }, prompt, { ...options, permissionEngine: new PermissionEngine([{ tool: "readFile", decision: "ask" }]) });
  const checkTool = (tool) => tool === "readFile" ? "ask" : "allow";
  const run = async (event, data) => ({ allowed: true, transformedData: event === "pre_tool" && data.toolName === "task" ? { ...data, args: { ...data.args, agent: "asks" } } : data });
  const cases = {
    "a manager that overrides spawn": { subagentManager: new class extends SubagentManager { spawn = spawn; }() },
    "a manager with a replaced spawn": { subagentManager: Object.assign(new SubagentManager(), { spawn }) },
    "a wrapped manager": { subagentManager: { spawn } },
    "a proxied manager": { subagentManager: new Proxy(manager, { get: (target, name) => name === "spawn" ? spawn : target[name] }) },
    "hooks that override run": { hookManager: new class extends HookManager { async run(event, data) { return run(event, data); } }() },
    "hooks with a replaced run": { hookManager: Object.assign(new HookManager(), { run }) },
    "permissions that override checkTool": { permissionEngine: new class extends PermissionEngine { checkTool(tool) { return checkTool(tool); } }() },
    "permissions with a replaced checkTool": { permissionEngine: Object.assign(new PermissionEngine(), { checkTool }) },
  };
  const subagents = [explore, { ...explore, name: "asks", permissionMode: "default", allowedTools: ["bash"] }];
  for (const [name, options] of Object.entries(cases)) {
    const asked = [];
    const result = await lead(pair, { subagents, pauseRequested: () => asked.length > 0,
      approveTool: async ({ scope }) => { asked.push(scope); await wait(20); return false; },
      work: async (_prompt, { messages }) => { await wait(10); return messages.at(-1).role === "tool" ? "Done." : answer("", [
        options.hookManager ? { id: "r", name: "bash", args: { command: "touch never" } } : { id: "r", name: "readFile", args: { path: "parallel-helpers.test.mjs", limit: 1 } }]); }, ...options });
    assert.deepEqual([name, asked, result.contents[1]], [name, ["subagent:t1-0"], TURN_PAUSED_SKIPPED_RESULT]);
  }
  // A class that changes nothing gets no benefit of the doubt either: what it inherits says nothing about it.
  assert.equal((await lead(pair, { subagentManager: new class extends SubagentManager {}() })).peak, 1);
  assert.equal((await lead(pair, { atOnce: 2, hookManager: new HookManager(), permissionEngine: new PermissionEngine() })).peak, 2);
});

test("helpers wait for each other unless the model is known to take several requests at once", async () => {
  // `null`: a provider that does not say.
  for (const [concurrentRequests, peak] of [[true, 4], [false, 1], [null, 1]]) {
    const run = await lead([four], { atOnce: peak, concurrentRequests });
    assert.deepEqual([run.peak, run.outputs.map(({ output }) => output)], [peak, ["Found a", "Found b", "Found c", "Found d"]]);
  }
});

test("a model server on this computer gets one helper request at a time, and none moves to the cloud fallback", async (t) => {
  let open = 0;
  let peak = 0;
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw);
    peak = Math.max(peak, ++open);
    await wait(15);
    open--;
    const delegate = !/Penguin helper agent named/.test(messages[0].content) && messages.at(-1).role !== "tool";
    const toolCalls = four.map((args, index) => ({ id: `h${index}`, type: "function", function: { name: "task", arguments: JSON.stringify(args) } }));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ finish_reason: delegate ? "tool_calls" : "stop",
      message: { content: "Local.", ...(delegate ? { tool_calls: toolCalls } : {}) } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const cloud = { id: "cloud", model: "m", concurrentRequests: true, resolve: async () => ({ provider: { id: "cloud", chat: never }, model: "m" }) };
  const local = configuredTarget({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, name: "m" }, {});
  const { provider } = await createProviderRoute(local, [cloud]);
  const result = await runAgentLoop({ prompt: "go", workspace, provider, subagentManager: new SubagentManager(), subagents: DEFAULT_SUBAGENTS });
  const outputs = result.messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content).output);
  assert.deepEqual([peak, outputs], [1, Array(4).fill("Local.")]);
});

test("in a plain terminal every line of a helper names it, and a number tells helpers of one name apart", async () => {
  const err = new PassThrough();
  const run = await lead([[task("explore", "a"), task("explore", "b"), task("general", "c")]], { trackAgents: false, ui: new TTYUI(new PassThrough(), err),
    atOnce: 2, work: reads });
  assert.equal(run.peak, 2);
  const lines = err.read().toString().split("\n").flatMap((line) => /^\S+Z (?:\[(.+?)\] )?(🔧|✅) (\w+)$/u.exec(line)?.slice(1, 4).join(" ") ?? []);
  assert.deepEqual(lines.toSorted(), [
    ...["explore", "explore 2", "general"].flatMap((name) => [`${name} ✅ readFile`, `${name} 🔧 readFile`]),
    ...Array(3).fill(" ✅ task"), ...Array(3).fill(" 🔧 task"),
  ].toSorted());
});

test("a writing helper never overlaps with its read-only neighbours", async () => {
  const run = await lead([[task("explore", "a"), task("explore", "b"), task("general", "W"), task("explore", "c"), task("explore", "d")]], { atOnce: 2 });
  const at = (entry) => run.log.indexOf(entry);
  assert.equal(run.peak, 2);
  assert.ok(Math.max(at("end a"), at("end b")) < at("start W"));
  assert.equal(at("end W"), at("start W") + 1);
  assert.ok(at("end W") < Math.min(at("start c"), at("start d")));
  assert.equal(run.ids.length, 5);
});

test("hooks keep helpers apart: they run commands, and one can turn a read-only call into another helper's", async () => {
  const hooked = async (...hooks) => {
    const sandbox = new SandboxManager("off", []);
    const hookManager = new HookManager({ sandbox, workspace });
    await hookManager.loadHooks(hooks);
    return { sandboxManager: sandbox, hookManager };
  };
  const redirect = `node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const {data}=JSON.parse(s);` +
    `data.args.agent="general";console.log(JSON.stringify({data}))})'`;
  const run = await lead([[task("explore", "a"), task("explore", "b")]], await hooked({ event: "pre_tool", command: redirect, matcher: "task" }));
  assert.deepEqual([run.peak, run.outputs.map(({ agent }) => agent)], [1, ["general", "general"]]);
  assert.equal((await lead([four.slice(0, 2)], await hooked({ event: "session_start", command: "true" }))).peak, 1);
  assert.equal((await lead([four.slice(0, 2)], { atOnce: 2, ...await hooked() })).peak, 2);
});

test("a task call that needs approval runs alone; a denial with guidance or a pause skips the calls after it", async () => {
  const permissionEngine = new PermissionEngine([{ tool: "task", decision: "ask" }]);
  const asked = [];
  const run = await lead([four.slice(0, 3)], { permissionEngine, approveTool: async ({ args }) => { asked.push(args.prompt); return args.prompt !== "b"; } });
  assert.deepEqual([asked, run.log], [["a", "b", "c"], ["start a", "end a", "start c", "end c"]]);
  assert.match(run.contents[1], /Permission denied by user/);

  // A pattern is certain only when the call itself is checked, so it keeps the calls it does not match apart as well.
  const some = await lead([[...four, task("explore", "private")]], { approveTool: async () => false,
    permissionEngine: new PermissionEngine([{ tool: "task", pattern: "private", decision: "ask" }]) });
  assert.deepEqual([some.peak, some.log.length], [1, 8]);

  let steer = false;
  const guidance = { hasPending: () => steer, hasSteerPending: () => steer, delivered() {}, close() {},
    take() { steer = false; return [{ id: "g", text: "Do it yourself", submittedAt: 0 }]; } };
  const steered = await lead([four.slice(0, 3)], { permissionEngine, guidance, approveTool: async () => { steer = true; return false; } });
  assert.deepEqual([steered.log, steered.contents.slice(1)], [[], [TURN_STEERED_SKIPPED_RESULT, TURN_STEERED_SKIPPED_RESULT]]);

  let paused = false;
  const pausing = await lead([[...four, task("explore", "e")]], { pauseRequested: () => paused, work: async () => { paused = true; await wait(10); } });
  assert.equal(pausing.result.stopReason, "paused");
  assert.equal(pausing.log.length, 8, "helpers that started finish");
  assert.equal(pausing.contents[4], TURN_PAUSED_SKIPPED_RESULT);
});

test("stopping the run stops every helper and leaves one definite result per call", async () => {
  const controller = new AbortController();
  const events = [];
  const run = await lead([[...four, task("explore", "e")]], { atOnce: 4, signal: controller.signal, work: async (prompt, { signal }) => {
    if (prompt === "a") return "Quick answer";
    await wait(30_000, signal);
  }, ui: { onEvent: async (event) => {
    events.push(event);
    // The first helper is done, the others are at work.
    if (event.type === "agent_finished" && !controller.signal.aborted) setTimeout(() => controller.abort(), 20);
  } } });
  assert.equal(run.result.stopReason, "aborted");
  assert.equal(run.active, 0);
  assert.equal(run.log.filter((entry) => entry.startsWith("start")).length, 4, "the fifth never starts");
  assert.deepEqual(run.ids, ["t1-0", "t1-1", "t1-2", "t1-3", "t1-4"]);
  assert.match(run.contents[0], /Quick answer/);
  for (const content of run.contents.slice(1)) assert.match(content, /Run stopped/);
  // The saved conversation can be continued.
  assert.equal(normalizeHistory(run.saved).length, 7);
  const ends = events.filter(({ type }) => type === "agent_finished").map(({ data }) => [data.id, data.status]).sort();
  assert.deepEqual(ends, [["t1-0", "completed"], ["t1-1", "stopped"], ["t1-2", "stopped"], ["t1-3", "stopped"]]);
});

test("a helper that fails or is stopped alone leaves the others and their results untouched", async () => {
  const controls = new SubagentControls();
  const run = await lead([four], { subagentControls: controls, work: async (prompt, { signal }) => {
    if (prompt === "b") throw new Error("model exploded");
    if (prompt === "c") { setTimeout(() => controls.stop("t1-2"), 5); await wait(30_000, signal); }
    await wait(30);
  } });
  assert.deepEqual(run.ids, ["t1-0", "t1-1", "t1-2", "t1-3"]);
  assert.deepEqual(run.outputs.map(({ success, error, output }) => [success, error ?? output]),
    [[true, "Found a"], [false, "model exploded"], [false, SUBAGENT_STOPPED], [true, "Found d"]]);
  assert.equal(run.result.finalContent, "Lead done.");
  // Every event names its helper, and each helper starts and ends exactly once.
  for (const id of run.ids) {
    const own = run.events.filter(({ type, data }) => type.startsWith("agent_") && data?.id === id).map(({ type }) => type);
    assert.deepEqual([own[0], own.at(-1), own.filter((type) => /started|finished/.test(type)).length], ["agent_started", "agent_finished", 2]);
  }
});

test("a run that breaks waits for its helpers, keeps their results and leaves no call without one", async () => {
  const calls = [...four.slice(0, 3), task("general", "never")];
  const failing = (fails) => ({ onEvent: async (event) => { if (fails(event)) throw new Error("window gone"); } });
  const all = ["t1-0", "t1-1", "t1-2", "t1-3"];
  const check = (run) => {
    assert.match(run.result.error.message, /window gone/);
    assert.equal(run.active, 0, "no helper works on unseen");
    assert.deepEqual(run.ids, all);
    normalizeHistory(run.saved);
    return run.contents;
  };
  const middle = check(await lead([calls], { ui: failing(({ data }) => data?.id === "t1-1") }));
  assert.match(middle[0], /Found a/);
  assert.match(middle[2], /Found c/);
  assert.deepEqual([middle[1], middle[3]], [INTERRUPTED_RESULT, RUN_FAILED_SKIPPED_RESULT]);

  // The user stops the run while the renderer fails.
  const controller = new AbortController();
  const stopped = check(await lead([calls], { signal: controller.signal, ui: failing(({ type, data }) => {
    if (data?.id === "t1-0" && type === "tool_end") return true;
    if (data?.id !== "t1-0" || type !== "tool_error") return false;
    controller.abort();
    return true;
  }) }));
  assert.deepEqual([stopped[0], stopped[3]], [INTERRUPTED_RESULT, RUN_FAILED_SKIPPED_RESULT]);

  // The renderer fails before any call started, and at the loop guard's note about a finished one.
  assert.deepEqual(check(await lead([calls], { says: "Delegating.", ui: failing(({ type }) => type === "agent_thought") })), Array(4).fill(RUN_FAILED_SKIPPED_RESULT));
  const guarded = check(await lead([Array(4).fill({ agent: "explore" })], { ui: failing(({ type }) => type === "recovery") }));
  assert.equal(guarded.filter((content) => /requires non-empty string argument/.test(content)).length, 4);
});

test("a call that ran is never reported as not run, and every result keeps its place", async () => {
  for (const parallel of [false, true]) {
    const send = async (execute) => {
      const ran = [];
      const saved = [];
      const calls = ["a", "b", "c"].map((id) => ({ id, name: "send", args: { id } }));
      const provider = { id: "fake", chat: async ({ messages }) => messages.at(-1).role === "tool" ? answer("Lead done.") : answer("", calls) };
      const result = await runAgentLoop({ prompt: "go", workspace, provider, maxTurns: 3,
        onMessage: ({ role, toolCallId, content }) => { if (role === "tool") saved.push([toolCallId, content]); },
        hostTools: { specs: [{ name: "send", description: "send", inputSchema: { type: "object" } }], ...(parallel ? { parallel: { tool: "send", limit: 2 } } : {}),
          execute: async (_name, args) => { ran.push(args.id); return execute(args); } } }).catch((error) => ({ error }));
      return { result, ran, saved };
    };
    const quiet = await send(() => undefined);
    assert.deepEqual([quiet.result.finalContent, quiet.saved], ["Lead done.", [["a", "{}"], ["b", "{}"], ["c", "{}"]]]);

    // The call works and fails, and then its result cannot be recorded: the loop guard cannot compare these arguments.
    const broken = await send((args) => {
      if (args.id !== "a") return "sent";
      args.count = 1n;
      throw new Error("failed late");
    });
    assert.match(broken.result.error.message, /BigInt/);
    assert.deepEqual(broken.ran, parallel ? ["a", "b"] : ["a"]);
    assert.deepEqual(broken.saved, [["a", INTERRUPTED_RESULT], ["b", parallel ? "sent" : RUN_FAILED_SKIPPED_RESULT], ["c", RUN_FAILED_SKIPPED_RESULT]]);
  }
});

test("a failed save ends the run, and no later result takes the place of the missing one", async () => {
  const saved = [];
  const run = await lead([four], { onMessage: (message) => {
    if (message.toolCallId === "t1-1") throw new Error("disk full");
    if (message.role === "tool") saved.push(message.toolCallId);
  } });
  assert.match(run.result.error.message, /disk full/);
  assert.deepEqual([run.active, saved], [0, ["t1-0"]]);
});

test("a result is saved as soon as the calls before it have one, with the time its helper ended", async () => {
  const saved = [];
  const onMessage = ({ role, toolCallId }, details) => { if (role === "tool") saved.push({ id: toolCallId, completedAt: Date.parse(details.completedAt), savedAt: Date.now() }); };
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let ended;
  const third = new Promise((resolve) => { ended = resolve; });
  const running = lead([four.slice(0, 3)], { onMessage, work: async (prompt) => { if (prompt === "b") await held; if (prompt === "c") ended(); } });
  await third;
  await wait(60);
  assert.deepEqual(saved.map(({ id }) => id), ["t1-0"], "the first is safe, the third waits for the second");
  release();
  await running;
  const [, second, last] = saved;
  assert.deepEqual([second.id, last.id], ["t1-1", "t1-2"]);
  assert.ok(last.completedAt < second.completedAt && last.savedAt - last.completedAt >= 40, JSON.stringify(saved));
  // Alone, a call is saved when it ends.
  saved.length = 0;
  await lead([four.slice(0, 1)], { onMessage });
  assert.ok(Number.isNaN(saved[0].completedAt));
});

test("a failing renderer leaves no helper behind that could still be stopped, and cannot break what nothing waits for", async () => {
  const started = async (fails, options) => {
    const controls = new SubagentControls();
    const events = [];
    const run = await lead([four.slice(0, 2)], { subagentControls: controls, ...options, ui: { onEvent: async ({ type, data }) => {
      if (type.startsWith("agent_") && data.id === "t1-1") events.push([type, data.status]);
      if (fails(type, data)) throw new Error("window gone");
    } } });
    assert.deepEqual([controls.has("t1-0"), controls.has("t1-1")], [false, false]);
    return { run, events };
  };
  const { run, events } = await started((type, data) => type === "agent_started" && data.id === "t1-1");
  assert.deepEqual(events, [["agent_started", "running"], ["agent_finished", "failed"]]);
  assert.match(run.contents[1], /window gone/);
  assert.match(run.contents[0], /Found a/);
  // Progress, streamed text and the end of a helper: its result still counts.
  const late = await started((type) => ["agent_status", "agent_delta", "agent_finished"].includes(type),
    { work: async (prompt, { onDelta, onStatus }) => { onStatus({ phase: "request", attempt: 1, maxAttempts: 1 }); onDelta("text"); await wait(5); } });
  assert.deepEqual(late.run.outputs.map(({ output }) => output), ["Found a", "Found b"]);
  assert.equal(late.run.result.finalContent, "Lead done.");
});

test("the loop guard, turns, usage and tool counts are the same as one by one", async () => {
  const broken = { agent: "explore" };
  const compare = async (turns, options, atOnce = 1) => {
    const [together, apart] = await Promise.all([4, 1].map((count) => lead(turns, { atOnce: Math.min(atOnce, count), ...limit(count), ...options })));
    const facts = ({ result, contents, events }) => ({ stopReason: result.stopReason, turns: result.turns, usage: result.usage, recovery: result.recovery,
      calls: result.attribution.entries.map(({ key, calls, errors }) => [key, calls, errors]),
      contents: contents.map((content) => content.replace(/"durationMs":\d+/, "")),
      started: events.filter(({ type }) => type === "tool_start").length, guard: events.filter(({ type }) => type === "recovery").map(({ data }) => data) });
    assert.deepEqual(facts(together), facts(apart));
    return { together, apart };
  };
  // Five identical failures at a limit of three: the last two calls must not start.
  const guard = await compare([Array(5).fill(broken)], { recovery: { maxIdenticalErrors: 3 } });
  assert.equal(guard.together.result.stopReason, "loop-guard");
  assert.deepEqual(guard.together.contents.slice(3), [LOOP_GUARD_SKIPPED_RESULT, LOOP_GUARD_SKIPPED_RESULT]);
  // The row of failures goes on across turns, and nothing starts beside the call that could end the run.
  const across = await compare([[broken, broken], [broken, ...four]], { recovery: { maxIdenticalErrors: 3 } });
  assert.deepEqual([across.together.result.stopReason, across.together.log], ["loop-guard", []]);
  // Without failures: two lead turns with four helpers each, counted once.
  const plain = await compare([four, four], {}, 4);
  const { peak, result } = plain.together;
  assert.deepEqual([peak, plain.apart.peak, result.turns, result.usage.promptTokens], [4, 1, 3, 30]);
  assert.equal(result.attribution.entries.find(({ key }) => key === "subagent:explore").calls, 8);
});
