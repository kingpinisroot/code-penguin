import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runAgentLoop } from "../../src/core/loop.ts";
import {
  historyToolDisplay, runtimeActivityDisplay, storedActivities, TOOL_DISPLAY_LIMITS, toolEndDisplay, toolErrorDisplay, toolStartDisplay,
} from "../../src/core/tool-display.ts";
import { chatTimeline } from "../../src/desktop/chat.ts";

const enforcement = { provider: "bubblewrap", status: "enforced", mode: "workspace-write", network: "blocked", required: [], enforced: [], missing: [], limitations: [] };
const bashResult = (extra) => ({ stdout: "built\n", stderr: "", exitCode: 0, timedOut: false, isolation: "bubblewrap-required", enforcement, ...extra });

test("bash calls get one canonical command, a status, an exit code and separate streams", () => {
  const args = { command: "npm run build", cwd: "packages/app", timeoutMs: 60000 };
  assert.deepEqual(toolStartDisplay("bash", args),
    { version: 1, kind: "command", title: "Bash", status: "running", category: "command", summary: "Ran npm run build",
      command: "npm run build", cwd: "packages/app" });
  const done = toolEndDisplay("bash", args, bashResult({ stderr: "warning\n" }), 1234);
  assert.deepEqual(done, { version: 1, kind: "command", title: "Bash", status: "completed", category: "command", summary: "Ran npm run build",
    command: "npm run build", cwd: "packages/app",
    durationMs: 1234, exitCode: 0, stdout: { text: "built\n", bytes: 6, truncated: false }, stderr: { text: "warning\n", bytes: 8, truncated: false } });
  // No serialized arguments or enforcement metadata.
  assert.doesNotMatch(JSON.stringify(done), /enforcement|bubblewrap|timeoutMs|isolation/);

  assert.equal(toolEndDisplay("bash", args, bashResult({ exitCode: 2 })).status, "failed");
  assert.deepEqual(Object.entries(toolEndDisplay("bash", args, bashResult({ exitCode: 124, timedOut: true })))
    .filter(([key]) => ["status", "exitCode", "timedOut"].includes(key)), [["status", "failed"], ["exitCode", 124], ["timedOut", true]]);
  assert.equal(toolEndDisplay("bash", args, bashResult({ exitCode: 130 })).status, "stopped");
  const big = toolEndDisplay("bash", { command: "x".repeat(TOOL_DISPLAY_LIMITS.command + 5) },
    bashResult({ stdout: "y".repeat(TOOL_DISPLAY_LIMITS.output + 10) + "\n[output truncated]" }));
  assert.equal(big.command.length, TOOL_DISPLAY_LIMITS.command);
  assert.equal(big.commandTruncated, true);
  assert.equal(big.stdout.text.length, TOOL_DISPLAY_LIMITS.output);
  assert.equal(big.stdout.truncated, true);
  assert.equal("stderr" in big, false);

  assert.deepEqual(toolErrorDisplay("bash", args, "Run stopped"),
    { version: 1, kind: "command", title: "Bash", status: "stopped", category: "command", summary: "Ran npm run build",
      command: "npm run build", cwd: "packages/app", error: "Run stopped" });
  assert.deepEqual(toolErrorDisplay("browserNavigate", { url: "http://localhost:3000" }, "Navigation failed", { outcome: "connection_refused" }),
    { version: 1, kind: "tool", title: "browserNavigate", status: "failed", category: "browser", summary: "Opened http://localhost:3000/",
      input: [{ name: "url", label: "URL", value: "http://localhost:3000/" }], error: "Navigation failed", outcome: "connection_refused" });
  assert.deepEqual(toolEndDisplay("readFile", { path: "a" }, { content: "x" }), { version: 1, kind: "tool", title: "readFile", status: "completed",
    category: "read", summary: "Read a", input: [{ name: "path", label: "Path", value: "a" }],
    output: { text: '{\n  "content": "x"\n}', bytes: 20, truncated: false } });
});

test("saved history gets the same display, including transcripts written before it existed", () => {
  assert.equal(historyToolDisplay("bash", { command: "ls" }, JSON.stringify(bashResult({ exitCode: 1, stderr: "nope" }))).status, "failed");
  assert.equal(historyToolDisplay("bash", { command: "ls" }, JSON.stringify({ error: "Denied by user", tool: "bash" })).error, "Denied by user");
  assert.deepEqual(historyToolDisplay("bash", { command: "ls" }, "legacy plain text"),
    { version: 1, kind: "command", title: "Bash", status: "completed", category: "command", summary: "Ran ls", command: "ls" });
  assert.equal(historyToolDisplay(undefined, {}, "x"), undefined);

  const at = "2026-12-13T00:00:00.000Z";
  const timeline = chatTimeline("s", [
    { type: "user", role: "user", content: "build", timestamp: at },
    { type: "assistant", role: "assistant", content: "", timestamp: at, tool_calls: [{ id: "c1", name: "bash", args: { command: "npm run build" } }] },
    { type: "tool", role: "tool", content: JSON.stringify(bashResult()), tool_call_id: "c1", timestamp: at },
    // Legacy transcript without call IDs.
    { type: "assistant", role: "assistant", content: "", timestamp: at, tool_calls: [{ name: "bash", args: { command: "ls" } }] },
    { type: "tool", role: "tool", content: "a\nb", timestamp: at },
  ]);
  const tools = timeline.filter(({ role }) => role === "tool");
  assert.deepEqual(tools.map(({ display }) => [display.command, display.status, display.exitCode]),
    [["npm run build", "completed", 0], ["ls", "completed", undefined]]);
  assert.equal(tools[0].content, JSON.stringify(bashResult()));
});

test("Codex command activity maps to the same display", () => {
  assert.deepEqual(runtimeActivityDisplay({ name: "commandExecution", status: "inProgress", command: "cargo test" }),
    { version: 1, kind: "command", title: "Command", status: "running", category: "command", summary: "Ran cargo test", command: "cargo test" });
  assert.deepEqual(runtimeActivityDisplay({ name: "commandExecution", status: "completed", command: "cargo test", exitCode: 101, output: "FAILED" }),
    { version: 1, kind: "command", title: "Command", status: "failed", category: "command", summary: "Ran cargo test", command: "cargo test", exitCode: 101,
      output: { text: "FAILED", bytes: 6, truncated: false } });
  assert.equal(runtimeActivityDisplay({ name: "commandExecution", status: "declined", command: "rm -rf x" }).status, "stopped");
  assert.deepEqual(runtimeActivityDisplay({ name: "webSearch", status: "completed" }),
    { version: 1, kind: "tool", title: "webSearch", status: "completed", category: "other", summary: "Used webSearch" });
});

test("the loop adds display to tool events and keeps the raw fields", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "penguin-tool-display-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let turn = 0;
  const provider = { id: "scripted", async chat() {
    return turn++ === 0 ? { content: "", toolCalls: [{ id: "b1", name: "bash", args: { command: "printf hi; printf err >&2" } },
      { id: "b2", name: "readFile", args: { path: "missing.txt" } }], finishReason: "tool_calls" }
      : { content: "done", toolCalls: [], finishReason: "stop" };
  } };
  const events = [];
  await runAgentLoop({ prompt: "run", workspace: dir, permissionMode: "bypass", sandbox: "off", provider,
    ui: { onEvent: (event) => { events.push(event); } } });
  const of = (type, id) => events.find((event) => event.type === type && event.data.id === id)?.data;
  const start = of("tool_start", "b1");
  assert.deepEqual(start.args, { command: "printf hi; printf err >&2" });
  assert.deepEqual(start.display, { version: 1, kind: "command", title: "Bash", status: "running", category: "command",
    summary: "Ran printf hi; printf err >&2", command: "printf hi; printf err >&2" });
  const end = of("tool_end", "b1");
  assert.equal(end.result.exitCode, 0);
  assert.deepEqual([end.display.status, end.display.exitCode, end.display.stdout.text, end.display.stderr.text], ["completed", 0, "hi", "err"]);
  assert.equal(typeof end.display.durationMs, "number");
  const failed = of("tool_error", "b2");
  assert.deepEqual([failed.display.kind, failed.display.status, failed.display.title], ["tool", "failed", "readFile"]);
  assert.equal(failed.display.error, failed.error);
});

test("MCP calls name their server and tool, show safe input and bounded output, and list returned sources", () => {
  const name = "mcp__brave-search__brave_web_search";
  const args = { query: "rust async", count: 5, api_key: "sk-live-abcdefghijkl", filters: { safe: true, authToken: "abc12345678" } };
  const start = toolStartDisplay(name, args);
  assert.deepEqual([start.title, start.category, start.summary, start.mcp], [name, "web", "Searched brave-search for “rust async”",
    { server: "brave-search", tool: "brave_web_search" }]);
  assert.deepEqual(start.input.map(({ name, value }) => [name, value]),
    [["query", "rust async"], ["count", "5"], ["filters", '{"safe":true,"authToken":"[redacted]"}']]);
  assert.equal(start.inputOmitted, 1);
  assert.doesNotMatch(JSON.stringify(start), /sk-live|abc12345678/);

  const result = { content: [{ type: "text", text: JSON.stringify([{ title: "Tokio", url: "https://tokio.rs/" }]) }] };
  const end = toolEndDisplay(name, args, result, 40);
  assert.equal(end.status, "completed");
  assert.equal(end.output.text, JSON.stringify([{ title: "Tokio", url: "https://tokio.rs/" }]));
  assert.deepEqual(end.sources.map(({ url, title, server }) => [url, title, server]), [["https://tokio.rs/", "Tokio", "brave-search"]]);
  // Saved history (JSON text) reconciles with the live event.
  const { durationMs: _duration, ...live } = end;
  assert.deepEqual(historyToolDisplay(name, args, JSON.stringify(result)), live);

  const failed = toolEndDisplay(name, args, { isError: true, content: [{ type: "text", text: "quota" }] });
  assert.deepEqual([failed.status, failed.sources], ["failed", undefined]);
  assert.equal(toolStartDisplay("mcp__github__search_issues", { q: "bug" }).category, "mcp");
  assert.equal(toolStartDisplay("mcp__fetch__fetch", { url: "https://example.com/?token=abc" }).summary,
    "Fetched https://example.com/?token=[redacted]");
  assert.equal(toolStartDisplay("mcp__linear__create_issue", { title: "x" }).summary, "Called create_issue on linear");
});

test("built-in tools get categories and summaries without contents, typed values or secrets", () => {
  const cases = [
    ["readFile", { path: "src/a.ts", offset: 10 }, "read", "Read src/a.ts"],
    ["grep", { pattern: "TODO", path: "src" }, "search", "Searched for “TODO” in src"],
    ["glob", { pattern: "**/*.ts" }, "search", "Found files matching **/*.ts"],
    ["writeFile", { path: "a.txt", content: "SECRET CONTENT" }, "edit", "Wrote a.txt"],
    ["editFile", { path: "a.txt", oldString: "x", newString: "y" }, "edit", "Edited a.txt"],
    ["applyPatch", { patch: "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** Add File: b.ts\n+z\n*** End Patch" }, "edit", "Edited 2 files"],
    ["memorySearch", { query: "deploy" }, "memory", "Searched memory for “deploy”"],
    ["browserNavigate", { url: "https://example.com/?api_key=k1" }, "browser", "Opened https://example.com/?api_key=[redacted]"],
    ["browserFill", { ref: "e4", value: "hunter2-password", submit: true }, "browser", "Filled a field"],
    ["task", { agent: "explore", prompt: "Find the entry point" }, "agent", "Delegated to explore"],
    ["someHostTool", { anything: "x" }, "other", "Used someHostTool"],
  ];
  for (const [name, args, category, summary] of cases) {
    const display = toolStartDisplay(name, args);
    assert.deepEqual([display.category, display.summary], [category, summary], name);
  }
  assert.doesNotMatch(JSON.stringify(cases.map(([name, args]) => toolStartDisplay(name, args))), /SECRET CONTENT|hunter2|\+y|k1/);
  assert.deepEqual(toolStartDisplay("browserFill", { ref: "e4", value: "hunter2" }).input, [{ name: "ref", label: "Element", value: "e4" }]);
  assert.deepEqual(toolStartDisplay("applyPatch", { patch: "*** Update File: a.ts\n" }).input, [{ name: "files", label: "Files", value: "a.ts" }]);

  const secret = toolEndDisplay("bash", { command: "curl -H 'Authorization: Bearer abcdefghijklmnop' https://x" },
    bashResult({ stdout: "api_key=sk-abcdefghijkl\n" }));
  assert.doesNotMatch(JSON.stringify(secret), /abcdefghijklmnop|sk-abcdefghijkl/);
  assert.equal(toolEndDisplay("browserScreenshot", {}, { ok: true }).output, undefined);
});

test("browser navigation to a public page reports it as a source", () => {
  const result = { ok: true, state: { url: "https://example.com/", title: "Example" }, navigation: { outcome: "loaded", url: "https://example.com/" } };
  assert.deepEqual(toolEndDisplay("browserNavigate", { url: "https://example.com" }, result).sources.map(({ url, title }) => [url, title]),
    [["https://example.com/", "Example"]]);
  assert.equal(toolEndDisplay("browserPreview", { path: "index.html" }, { ...result, navigation: { outcome: "loaded", url: "http://127.0.0.1:4100/" } }).sources,
    undefined);
});

test("task calls carry helper details for live events and saved history", () => {
  const args = { agent: "explore", prompt: "Map the CLI" };
  assert.deepEqual(toolStartDisplay("task", args).subagent, { name: "explore", status: "running", task: "Map the CLI" });
  const detail = { agent: "explore", success: true, output: "Found main() in src/cli.ts", toolsUsed: ["grep", "readFile"], turns: 2, durationMs: 1500 };
  const done = toolEndDisplay("task", args, detail);
  assert.equal(done.status, "completed");
  assert.deepEqual(done.subagent, { name: "explore", status: "completed", task: "Map the CLI", summary: "Found main() in src/cli.ts",
    turns: 2, toolsUsed: ["grep", "readFile"], durationMs: 1500 });
  assert.equal(done.output, undefined);
  assert.deepEqual(historyToolDisplay("task", args, JSON.stringify(detail)), done);

  const stopped = toolEndDisplay("task", args, { ...detail, success: false, output: "", error: "Run stopped" });
  assert.deepEqual([stopped.status, stopped.subagent.status, stopped.subagent.error], ["stopped", "stopped", "Run stopped"]);
  assert.equal(toolEndDisplay("task", args, { ...detail, success: false, error: "boom" }).subagent.status, "failed");
  assert.deepEqual(toolErrorDisplay("task", args, "Unknown subagent").subagent,
    { name: "explore", status: "failed", task: "Map the CLI", error: "Unknown subagent" });
  // Older transcripts with a plain-text helper result.
  assert.equal(historyToolDisplay("task", args, "legacy answer").subagent.summary, "legacy answer");
  const long = toolEndDisplay("task", { agent: "general", prompt: "p".repeat(TOOL_DISPLAY_LIMITS.subagentTask + 500) },
    { ...detail, output: "o".repeat(TOOL_DISPLAY_LIMITS.subagentSummary + 500) });
  assert.equal(long.subagent.task.length, TOOL_DISPLAY_LIMITS.subagentTask);
  assert.equal(long.subagent.taskTruncated, true);
  assert.equal(long.subagent.summary.length, TOOL_DISPLAY_LIMITS.subagentSummary);
  assert.equal(long.subagent.summaryTruncated, true);
});

test("Codex web searches and MCP calls get details; only opened pages and returned results are sources", () => {
  const search = runtimeActivityDisplay({ name: "webSearch", status: "completed", details: { kind: "webSearch", query: "tokio select" } });
  assert.deepEqual([search.category, search.summary, search.sources], ["web", "Searched the web for “tokio select”", undefined]);
  const opened = runtimeActivityDisplay({ name: "webSearch", status: "completed",
    details: { kind: "webSearch", url: "https://docs.rs/tokio/latest/tokio/macro.select.html" } });
  assert.deepEqual(opened.sources.map(({ url, kind, origin }) => [url, kind, origin]),
    [["https://docs.rs/tokio/latest/tokio/macro.select.html", "page", "codex"]]);
  assert.equal(runtimeActivityDisplay({ name: "webSearch", status: "inProgress", details: { kind: "webSearch", url: "https://docs.rs/" } }).sources,
    undefined);
  const mcp = runtimeActivityDisplay({ name: "search", status: "completed", details: { kind: "mcpToolCall", server: "exa", tool: "search",
    arguments: { query: "x", token: "t-secret-123456" }, result: { content: [{ type: "resource_link", uri: "https://exa.ai/r", name: "R" }] } } });
  assert.deepEqual([mcp.category, mcp.mcp, mcp.inputOmitted, mcp.sources.length], ["web", { server: "exa", tool: "search" }, 1, 1]);
  assert.doesNotMatch(JSON.stringify(mcp), /t-secret/);
});

test("stored runtime activities keep a bounded, revalidated subset", () => {
  const display = runtimeActivityDisplay({ name: "webSearch", status: "completed", output: "big output",
    details: { kind: "webSearch", url: "https://docs.rs/" } });
  const [entry] = storedActivities([{ id: "ws_1", display }]);
  assert.equal(entry.id, "ws_1");
  assert.equal(entry.display.output, undefined);
  assert.deepEqual(entry.display.sources.map(({ url }) => url), ["https://docs.rs/"]);
  const tampered = storedActivities([
    { id: "a", display: { ...display, sources: [{ url: "http://localhost/", kind: "page", origin: "codex" }], status: "weird" } },
    { id: "b", display: { ...display, sources: [{ url: "http://192.168.0.1/", kind: "page", origin: "codex" }], extra: "<script>" } },
    { display }, "x",
  ]);
  assert.deepEqual(tampered.map(({ id, display }) => [id, display.sources, "extra" in display]), [["b", undefined, false]]);
  assert.equal(storedActivities(Array.from({ length: 300 }, (_, index) => ({ id: String(index), display }))).length, 100);
});

test("result previews of non-command tools are bounded and redacted at the cut", () => {
  const big = toolEndDisplay("readFile", { path: "a" }, "x".repeat(TOOL_DISPLAY_LIMITS.resultOutput - 10) + " token=abcdefghijkl " + "y".repeat(300_000));
  assert.equal(big.output.text.length, TOOL_DISPLAY_LIMITS.resultOutput);
  assert.equal(big.output.truncated, true);
  assert.doesNotMatch(big.output.text, /abcdefghijkl/);
});

test("Penguin's own tools have the same readable labels in every agent", () => {
  const calls = [
    ["orchestrator_capabilities", {}, "agent", "Checked available agents and models"],
    ["orchestrator_capabilities", { search: "gemini" }, "agent", "Looked up agents and models for “gemini”"],
    ["delegate_task", { task: "x", target: { model: "gpt-x" } }, "agent", "Delegated to gpt-x"],
    ["shell", { command: "npm test" }, "command", "Ran npm test"],
    ["request_secret", { reason: "Call the API", secrets: [{ name: "API_KEY", label: "Key" }] }, "other", "Asked for a secret"],
  ];
  for (const [name, args, category, summary] of calls) {
    const mcp = (server) => runtimeActivityDisplay({ name, status: "completed", details: { kind: "mcpToolCall", server, tool: name, arguments: args } });
    for (const display of [toolStartDisplay(name, args), toolStartDisplay(`mcp__penguin_orchestrator__${name}`, args), mcp("penguin_orchestrator")]) {
      assert.deepEqual([display.category, display.summary, display.mcp], [category, summary, undefined]);
    }
    assert.equal(mcp("other").mcp.server, "other", "a server the user added keeps its name");
  }
  assert.equal(runtimeActivityDisplay({ name: "orchestrator_capabilities", status: "completed" }).summary, "Checked available agents and models");
});

test("delegate_task carries target metadata and storedActivities preserves redacted subagent details", () => {
  const args = { task: "Investigate", target: { runtime: "opencode", model: "subq/subq-savant-1.4" }, title: "Savant" };
  const start = toolStartDisplay("delegate_task", args);
  assert.deepEqual(start.subagent, {
    name: "Savant", status: "running", task: "Investigate",
    runtime: "opencode", model: "subq/subq-savant-1.4", delegated: true,
  });
  const done = toolEndDisplay("delegate_task", args, {
    subagentId: "delegate-1", name: "Savant", status: "failed",
    runtime: "opencode", runtimeLabel: "OpenCode", model: "subq/subq-savant-1.4", provider: "opencode",
    output: "Partial token=sk-delegatesecret001", error: "Rate limited", toolsUsed: ["grep"], durationMs: 2500,
  });
  assert.equal(done.status, "failed");
  assert.equal(done.error, "Rate limited");
  assert.deepEqual(done.subagent, {
    id: "delegate-1", name: "Savant", status: "failed", delegated: true, task: "Investigate",
    summary: "Partial token=[redacted]", error: "Rate limited", toolsUsed: ["grep"], durationMs: 2500,
    runtime: "opencode", runtimeLabel: "OpenCode", model: "subq/subq-savant-1.4", provider: "opencode",
  });
  const saved = storedActivities([{ id: "delegate-1", display: runtimeActivityDisplay({
    name: "delegate_task", status: "completed", output: "Answer",
    details: { kind: "subagent", agent: "Savant", subagent: done.subagent },
  }) }]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].display.subagent.id, "delegate-1");
  assert.equal(saved[0].display.subagent.runtimeLabel, "OpenCode");
  assert.equal(saved[0].display.subagent.model, "subq/subq-savant-1.4");
  assert.equal(saved[0].display.subagent.delegated, true);
  assert.doesNotMatch(JSON.stringify(saved), /sk-delegatesecret001/);

  // Tampered metadata: control characters/ANSI escapes, negative turns, Infinity duration, non-boolean delegated, secrets in toolsUsed.
  const tamperedDone = toolEndDisplay("delegate_task", args, {
    subagentId: "delegate-2", name: "Bad", status: "completed", turns: -5, durationMs: Infinity,
    toolsUsed: ["tool token=sk-secrettool0001"], output: "ok",
  });
  assert.equal(tamperedDone.subagent.turns, undefined);
  assert.equal(tamperedDone.subagent.durationMs, undefined);
  assert.doesNotMatch(JSON.stringify(tamperedDone), /sk-secrettool0001/);
  const [cleanStored] = storedActivities([{ id: "d2", display: {
    version: 1, kind: "tool", title: "delegate_task", status: "completed", category: "agent", summary: "Delegated",
    subagent: { id: "bad\nid", name: "Helper\u001b[31m\nRed", status: "completed",
      runtime: "opencode\x00evil", runtimeLabel: "Open\u001bCode", model: "m\n1", provider: "p\x071", delegated: "yes" },
  } }]);
  assert.equal(cleanStored.display.subagent.id, undefined, "multiline subagent ID is dropped");
  assert.equal(cleanStored.display.subagent.delegated, undefined, "non-boolean delegated is dropped");
  for (const field of ["name", "runtime", "runtimeLabel", "model", "provider"]) {
    assert.doesNotMatch(cleanStored.display.subagent[field], /[\x00-\x1f\x7f]/, `${field} strips control chars`);
  }
});
