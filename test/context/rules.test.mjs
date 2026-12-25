import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { historyPaths, loadRules, parseRule, selectRules, touchedPaths, loadRuleTool, RULE_LIMITS } from "../../src/context/rules.ts";
import { parseSkillMarkdown } from "../../src/plugins/markdown.ts";
import { buildPromptLayers, promptMessages } from "../../src/runtime/prompt.ts";
import { runAgentLoop, compactMessages, estimateMessageTokens, planCompaction } from "../../src/core/loop.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";

async function workspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-rules-"));
  const write = async (file, content) => {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), content);
  };
  return { dir, write, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

function providerFrom(steps, requests) {
  return {
    id: "fake",
    async chat(request) {
      requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
      const step = steps.shift();
      if (!step) throw new Error("fake provider ran out of steps");
      return step(request);
    },
  };
}

test("rule frontmatter selects activation modes", () => {
  assert.equal(parseRule("Always text", "a", "project", "x").activation, "always");
  const scoped = parseRule("---\npaths:\n  - src/**/*.ts\n  - \"docs/*.md\"\n---\nTS rules", "ts", "project", "x");
  assert.deepEqual([scoped.activation, scoped.paths], ["path", ["src/**/*.ts", "docs/*.md"]]);
  assert.equal(parseRule("---\nglobs: [\"*.py\"]\n---\nPy", "py", "project", "x").activation, "path");
  assert.equal(parseRule("---\nactivation: agent\ndescription: Database migrations\n---\nBody", "db", "project", "x").activation, "agent");
  // Agent rules need a description; path rules need patterns. Both fall back to manual, never to always.
  assert.equal(parseRule("---\nactivation: agent\n---\nBody", "db", "project", "x").activation, "manual");
  assert.equal(parseRule("---\nactivation: path\n---\nBody", "p", "project", "x").activation, "manual");
  assert.equal(parseRule("---\nalwaysApply: true\nglobs: a\n---\nBody", "c", "project", "x").activation, "always");
});

test("rule selection honors touched paths, manual requests and the inline budget", () => {
  const rules = [
    parseRule("A", "always", "project", "a"),
    parseRule("---\npaths: src/**\n---\nSRC", "src", "project", "b"),
    parseRule("---\nactivation: agent\ndescription: Deploys\n---\nDEPLOY", "deploy", "project", "c"),
    parseRule("---\nactivation: manual\n---\nMANUAL", "manual", "project", "d"),
  ];
  const none = selectRules(rules, []);
  assert.deepEqual(none.inline.map((rule) => rule.id), ["project:always"]);
  assert.deepEqual(none.requestable.map((rule) => rule.id), ["project:deploy"]);
  const touched = selectRules(rules, ["src/x/y.ts"], ["project:manual"]);
  assert.deepEqual(touched.inline.map((rule) => rule.id), ["project:always", "project:src", "project:manual"]);
  const big = [parseRule("x".repeat(RULE_LIMITS.inlineBytes), "big", "project", "a"), parseRule("y", "small", "project", "b")];
  assert.deepEqual(selectRules(big, []).omitted, ["project:small"]);
  const over = [parseRule("x".repeat(RULE_LIMITS.inlineBytes - 1), "big", "project", "a"), parseRule("yy", "next", "project", "b")];
  assert.deepEqual(selectRules(over, []).omitted, ["project:next"]);
  assert.deepEqual(loadRuleTool({ id: "project:deploy" }, rules).instructions, "DEPLOY");
  assert.throws(() => loadRuleTool({ id: "project:src" }, rules), /agent-requested/);
});

test("loadRules reads project and user rules safely", async (t) => {
  const ws = await workspace();
  const home = await workspace();
  t.after(() => Promise.all([ws.cleanup(), home.cleanup()]));
  await ws.write(".penguin/rules/style.md", "---\npaths: [\"src/**\"]\n---\nUse tabs.");
  await ws.write(".penguin/rules/denied.md", "Denied rule");
  await ws.write("outside.md", "Linked secret");
  await fs.symlink(path.join(ws.dir, "outside.md"), path.join(ws.dir, ".penguin/rules/linked.md"));
  await home.write("rules/personal.md", "Be brief.");
  const rules = await loadRules({ workspace: ws.dir, penguinHome: home.dir, isPathDenied: (file) => file.endsWith("denied.md") });
  assert.deepEqual(rules.map((rule) => rule.id), ["project:style", "user:personal"]);
  assert.equal(rules[0].source, ".penguin/rules/style.md");
  assert.deepEqual((await loadRules({ workspace: ws.dir, penguinHome: home.dir, readProject: false })).map((rule) => rule.id), ["user:personal"]);
});

test("touchedPaths only reports workspace paths from tool inputs", () => {
  assert.deepEqual(touchedPaths("readFile", { path: "src/a.ts" }, "/w"), ["src/a.ts"]);
  assert.deepEqual(touchedPaths("readFile", { path: "/w/src/b.ts" }, "/w"), ["src/b.ts"]);
  assert.deepEqual(touchedPaths("readFile", { path: "/etc/passwd" }, "/w"), []);
  assert.deepEqual(touchedPaths("applyPatch", { patch: "*** Update File: lib/x.py\n*** Add File: y.md\n" }, "/w"), ["lib/x.py", "y.md"]);
  assert.deepEqual(touchedPaths("bash", { command: "cat src/a.ts" }, "/w"), []);
});

test("earlier messages name the paths that successful calls worked on, the newest last", () => {
  const call = (id, name, args) => ({ role: "assistant", content: "", toolCalls: [{ id, name, args }] });
  const result = (toolCallId, content = "{\"path\":\"x\"}") => ({ role: "tool", content, toolCallId });
  assert.deepEqual(historyPaths([
    { role: "user", content: "go", attachments: [{ id: "1", name: "d.md", path: "/w/docs/d.md", kind: "file" }, { id: "2", name: "e", path: "/other/e", kind: "file" }] },
    call("c1", "readFile", { path: "src/a.ts" }), result("c1"),
    call("c2", "readFile", { path: "missing/b.ts" }), result("c2", JSON.stringify({ error: "not found", tool: "readFile" })),
    call("c3", "editFile", { path: "/w/lib/c.ts" }), result("c3"),
    call("c4", "mcp__files__readFile", { path: "mcp/d.ts" }), result("c4"),
    call("c5", "readFile", { path: "src/a.ts" }), result("c5"),
    call("c6", "readFile", { path: "never/answered.ts" }),
  ], "/w"), ["docs/d.md", "lib/c.ts", "src/a.ts"]);
});

test("when the active rules exceed the inline budget, those of the files touched last stay", () => {
  const half = "x".repeat(RULE_LIMITS.inlineBytes / 2);
  const rules = ["a", "b", "c"].map((id) => parseRule(`---\npaths: ${id}/**\n---\n${half}`, id, "project", id));
  const all = selectRules(rules, ["a/1.ts", "b/1.ts", "c/1.ts"]);
  assert.deepEqual([all.inline.map(({ id }) => id), all.omitted], [["project:b", "project:c"], ["project:a"]]);
  const again = selectRules(rules, ["b/1.ts", "c/1.ts", "a/1.ts"]);
  assert.deepEqual([again.inline.map(({ id }) => id), again.omitted], [["project:a", "project:c"], ["project:b"]]);
  // A rule for every request is not displaced by path rules that load before it.
  const always = selectRules([...rules, parseRule("ALWAYS", "z", "project", "z")], ["a/1.ts", "b/1.ts", "c/1.ts"]);
  assert.deepEqual(always.inline.map(({ id }) => id), ["project:c", "project:z"]);
});

test("path-scoped skills and SKILL.md paths frontmatter", () => {
  const parsed = parseSkillMarkdown("---\nname: Py\ndescription: Python help\npaths:\n  - \"**/*.py\"\n---\nUse black.", "py");
  assert.deepEqual(parsed.paths, ["**/*.py"]);
  const skills = [{ id: "py", name: "Py", description: "Python help", instructions: "Use black.", paths: ["**/*.py"] }];
  const without = promptMessages(buildPromptLayers({ workspace: "/w", permission: "default", isolation: "", tools: [], request: "x", history: false,
    projectFiles: {}, userFiles: {}, skills })).content;
  assert.doesNotMatch(without, /Use black/);
  const withPath = promptMessages(buildPromptLayers({ workspace: "/w", permission: "default", isolation: "", tools: [], request: "x", history: false,
    projectFiles: {}, userFiles: {}, skills, activePaths: ["tools/run.py"] })).content;
  assert.match(withPath, /Use black/);
});

test("the loop activates path rules after a matching read and serves agent rules", async (t) => {
  const ws = await workspace();
  t.after(ws.cleanup);
  await ws.write("src/app.ts", "export const app = 1;\n");
  await ws.write(".penguin/rules/ts.md", "---\npaths: src/**/*.ts\n---\nTYPESCRIPT-RULE-BODY");
  await ws.write(".penguin/rules/db.md", "---\nactivation: agent\ndescription: Database conventions\n---\nDB-RULE-BODY");
  const requests = [];
  const events = [];
  const provider = providerFrom([
    () => ({ content: "", toolCalls: [{ id: "c1", name: "readFile", args: { path: "src/app.ts" } }], finishReason: "tool_calls" }),
    () => ({ content: "", toolCalls: [{ id: "c2", name: "loadRule", args: { id: "project:db" } }], finishReason: "tool_calls" }),
    () => ({ content: "done", toolCalls: [], finishReason: "stop" }),
  ], requests);
  const result = await runAgentLoop({
    prompt: "inspect", workspace: ws.dir, provider, permissionMode: "default",
    sandboxManager: new SandboxManager("off", [], ws.dir), ui: { onEvent: async (event) => { events.push(event); } },
  });
  assert.doesNotMatch(requests[0].messages[0].content, /TYPESCRIPT-RULE-BODY/);
  assert.match(requests[0].messages[0].content, /project:db: Database conventions/);
  assert.ok(requests[0].tools.some((tool) => tool.name === "loadRule"));
  assert.match(requests[1].messages[0].content, /TYPESCRIPT-RULE-BODY/);
  assert.match(requests[2].messages.at(-1).content, /DB-RULE-BODY/);
  assert.deepEqual(result.activeRules, ["project:ts"]);
  assert.ok(events.some((event) => event.type === "context" && event.data.kind === "rules_activated"));
  const ruleEntry = result.attribution.entries.find((entry) => entry.key === "rule:project:db");
  assert.equal(ruleEntry.calls, 1);
});

test("compaction reloads invariant instructions from their current source and records focus", async (t) => {
  const ws = await workspace();
  t.after(ws.cleanup);
  await ws.write("AGENTS.md", "ORIGINAL-INSTRUCTIONS");
  const requests = [];
  const events = [];
  const history = [];
  for (let index = 0; index < 6; index++) history.push({ role: "user", content: `old ${index}` }, { role: "assistant", content: `reply ${index}` });
  const provider = providerFrom([
    async () => {
      await fs.writeFile(path.join(ws.dir, "AGENTS.md"), "UPDATED-INSTRUCTIONS");
      return { content: "", toolCalls: [{ id: "c1", name: "listFiles", args: { path: "." } }], finishReason: "tool_calls" };
    },
    () => ({ content: "", toolCalls: [{ id: "c2", name: "listFiles", args: { path: "." } }], finishReason: "tool_calls" }),
    () => ({ content: "done", toolCalls: [], finishReason: "stop" }),
  ], requests);
  const result = await runAgentLoop({
    prompt: "continue", workspace: ws.dir, provider, history, compactionThreshold: 14, compactionKeep: 4,
    compactionFocus: "Keep the API contract", sandboxManager: new SandboxManager("off", [], ws.dir),
    ui: { onEvent: async (event) => { events.push(event); } },
  });
  assert.match(requests[0].messages[0].content, /ORIGINAL-INSTRUCTIONS/);
  // The second request is the first compacted one: instructions were re-read from disk.
  assert.match(requests[1].messages[0].content, /UPDATED-INSTRUCTIONS/);
  assert.match(requests[1].messages[1].content, /Compaction focus \(preserve and prioritize\): Keep the API contract/);
  assert.ok(result.compaction.passes >= 1 && result.compaction.reloads >= 1);
  const compactEvent = events.find((event) => event.type === "context" && event.data.kind === "compaction");
  assert.ok(compactEvent.data.reloaded.includes("project:AGENTS.md"));
  assert.doesNotMatch(JSON.stringify(compactEvent), /UPDATED-INSTRUCTIONS/);
});

test("token-threshold compaction and prior idle compaction markers", () => {
  const messages = [{ role: "system", content: "sys" }];
  for (let index = 0; index < 10; index++) messages.push({ role: "user", content: "x".repeat(400) }, { role: "assistant", content: "y".repeat(400) });
  const plan = planCompaction(messages, { prompt: "task", compactionTokenThreshold: 600, compactionKeep: 30 });
  assert.ok(plan.dropped > 0 && plan.kept >= 2);
  assert.ok(JSON.stringify(plan.messages.slice(2)).length / 4 <= 300 || plan.kept === 2);
  const unchanged = compactMessages(messages.slice(0, 3), { prompt: "task" });
  assert.equal(unchanged.length, 3);
  const prior = planCompaction(messages.slice(0, 3), { prompt: "task", priorCompaction: { droppedMessages: 12, focus: "tests" } });
  assert.match(prior.messages[1].content, /Earlier 12 messages were compacted[\s\S]*focus \(preserve and prioritize\): tests/);
  assert.equal(prior.compactedNow, 0);
});

test("remembered message sizes always equal a fresh JSON estimate", () => {
  const messages = [
    { role: "system", content: "quotes \" and \n newlines" },
    { role: "user", content: "ünï \ud83d\ude00 \ud800", attachments: [{ path: "a", kind: "file" }] },
    { role: "assistant", content: "", toolCalls: [{ id: "1", name: "x", args: { deep: [1, null, undefined, { a: undefined }] } }], reasoning: undefined },
    { role: "tool", content: "r", toolCallId: "1" },
  ];
  const fresh = (list) => Math.ceil(JSON.stringify(list).length / 4);
  for (let end = 0; end <= messages.length; end++) assert.equal(estimateMessageTokens(messages.slice(0, end)), fresh(messages.slice(0, end)));
  messages[0].content += "grown".repeat(50);
  messages[3].reasoning = "added later";
  delete messages[1].attachments;
  assert.equal(estimateMessageTokens(messages), fresh(messages));
});
