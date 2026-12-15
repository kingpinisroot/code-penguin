// Shared ACP v1 client (src/runtime/acp.ts): permission bridge, elicitation,
// activity mapping, catalog probe and the turn lifecycle against a scripted peer.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { acpActivities, acpAuthError, acpCatalog, acpConfiguration, acpElicitation, acpModels, acpPermission, inside,
  runAcpTurn } from "../../src/runtime/acp.ts";
import { defineRuntime } from "../../src/runtime/agent.ts";
import { RuntimeRpcError } from "../../src/runtime/rpc.ts";
import { runtimeActivityDisplay } from "../../src/core/tool-display.ts";

const peer = fileURLToPath(new URL("./acp-peer.mjs", import.meta.url));
const profile = (extra = {}) => ({
  id: "opencode", label: "Fixture", command: "acp-fixture", environment: "opencode", missing: "Install the fixture.",
  signIn: "Sign in to the fixture.", args: () => ["acp"], probeArgs: ["acp", "--probe"], authError: acpAuthError,
  probe: { timeoutMs: 5000, cacheMs: 60_000, maxEntries: 4 }, ...extra,
});
const options = [{ optionId: "once", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }, { optionId: "reject", kind: "reject_once" }];

function permissionTurn(policy, extra = {}) {
  const asked = [];
  return { asked, turn: { cwd: "/work", policy, signal: new AbortController().signal,
    canEdit: async (file) => !file.endsWith("secret"),
    approve: async (request) => { asked.push(request); return true; }, ...extra } };
}
const request = (toolCall, sessionId = "s") => ({ sessionId, toolCall: { title: "tool", ...toolCall }, options });
const chosen = (reply) => reply.outcome.outcome === "selected" ? reply.outcome.optionId : reply.outcome.outcome;

test("containment rejects relative, escaping and denied paths", () => {
  assert.equal(inside("/work", "/work/a/b"), true);
  assert.equal(inside("/work", "/work"), true);
  assert.equal(inside("/work", "/work/..notes"), true);
  assert.equal(inside("/work", "/work/../etc"), false);
  assert.equal(inside("/work", "/workshop/a"), false);
  assert.equal(inside("/work", "a/b"), false);
});

test("read-only allows only read-like kinds inside the workspace and always asks without autoAllow", async () => {
  const { asked, turn } = permissionTurn("read-only");
  const active = () => true;
  assert.equal(chosen(await acpPermission(profile(), turn, request({ kind: "read", locations: [{ path: "/work/a" }] }), active)), "once");
  assert.equal(asked.length, 1, "Antigravity-style profiles confirm every permitted operation");
  for (const kind of ["edit", "execute", "delete", "move", "other", "switch_mode"]) {
    assert.equal(chosen(await acpPermission(profile(), turn, request({ kind, locations: [{ path: "/work/a" }] }), active)), "reject", kind);
  }
  assert.equal(chosen(await acpPermission(profile(), turn, request({ kind: "read", locations: [{ path: "/etc/passwd" }] }), active)), "reject");
  assert.equal(chosen(await acpPermission(profile(), turn, request({ kind: "read", locations: [{ path: "/work/secret" }] }), active)), "reject");
  assert.equal(asked.length, 1);
});

test("workspace-write enforces containment, requires locations for edits and approval for execute", async () => {
  const auto = profile({ autoAllow: (_policy, kind) => kind === "edit" || kind === "read" });
  const { asked, turn } = permissionTurn("workspace-write");
  const active = () => true;
  assert.equal(chosen(await acpPermission(auto, turn, request({ kind: "edit", locations: [{ path: "/work/a.ts" }] }), active)), "once");
  assert.equal(asked.length, 0, "in-scope edits run without a prompt when the profile allows it");
  assert.equal(chosen(await acpPermission(auto, turn, request({ kind: "edit", locations: [] }), active)), "reject");
  assert.equal(chosen(await acpPermission(auto, turn, request({ kind: "edit", locations: [{ path: "/work/../x" }] }), active)), "reject");
  assert.equal(chosen(await acpPermission(auto, turn, request({ kind: "edit", locations: "not-a-list" }), active)), "reject");
  assert.equal(chosen(await acpPermission(auto, turn, request({ kind: "execute", locations: [{ path: "/work" }],
    rawInput: { command: "make" } }), active)), "once");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].args.kind, "execute");
  const declined = permissionTurn("workspace-write", { approve: async () => false });
  assert.equal(chosen(await acpPermission(auto, declined.turn, request({ kind: "execute" }), active)), "reject");
});

test("allow_always needs Full Access and an explicit remembered decision; inactive turns cancel", async () => {
  const always = { sessionId: "s", toolCall: { kind: "edit", locations: [{ path: "/outside" }] },
    options: [{ optionId: "allow", kind: "allow_always" }, { optionId: "deny", kind: "reject_always" }] };
  const restricted = permissionTurn("workspace-write", { interact: async () => ({ allow: true, remember: true }) });
  assert.equal(chosen(await acpPermission(profile(), restricted.turn, { ...always, toolCall: { kind: "edit", locations: [{ path: "/work/a" }] } },
    () => true)), "deny");
  const once = permissionTurn("full-access", { interact: async () => ({ allow: true }) });
  assert.equal(chosen(await acpPermission(profile(), once.turn, always, () => true)), "deny");
  const seen = [];
  const remember = permissionTurn("full-access", { interact: async (value) => { seen.push(value); return { allow: true, remember: true }; } });
  assert.equal(chosen(await acpPermission(profile(), remember.turn, always, () => true)), "allow");
  assert.equal(seen[0].kind, "permission");
  const full = permissionTurn("full-access");
  assert.equal(chosen(await acpPermission(profile(), full.turn, request({ kind: "execute" }), () => true)), "once");
  assert.equal(full.asked.length, 0);
  assert.equal(chosen(await acpPermission(profile(), full.turn, request({ kind: "execute" }), () => false)), "cancelled");
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(chosen(await acpPermission(profile(), { ...full.turn, signal: aborted.signal }, request({ kind: "read" }), () => true)), "cancelled");
});

test("elicitation goes through interact and declines cleanly without a handler", async () => {
  const signal = new AbortController().signal;
  const params = { serverName: "fixture", mode: "form", message: "Name?", requestedSchema: { type: "object" } };
  assert.deepEqual(await acpElicitation(profile(), { signal }, params, () => true), { action: "decline" });
  const seen = [];
  assert.deepEqual(await acpElicitation(profile(), { signal, interact: async (value) => { seen.push(value); return { allow: true, content: { a: 1 } }; } },
    params, () => true), { action: "accept", content: { a: 1 } });
  assert.equal(seen[0].kind, "elicitation");
  assert.equal(seen[0].args.serverName, "fixture");
  assert.deepEqual(await acpElicitation(profile(), { signal, interact: async () => ({ allow: true }) }, params, () => false), { action: "cancel" });
});

test("configuration and models drop the Automatic effort row", () => {
  const configuration = acpConfiguration([
    { category: "model", type: "select", id: "model", currentValue: "m1", options: [{ value: "m1", name: "One" }] },
    { category: "thought_level", type: "select", id: "effort", currentValue: "default",
      options: [{ value: "low" }, { value: "default", name: "Default" }] },
  ]);
  assert.deepEqual(configuration, { model: "m1", effort: undefined, models: [{ id: "m1", name: "One" }], efforts: [{ id: "low", name: "low" }] });
  assert.deepEqual(acpModels(configuration), [{ id: "m1", name: "One", defaultModel: true, efforts: ["low"], defaultEffort: undefined }]);
});

test("activities key child calls by session, keep commands, exit codes and edited paths", () => {
  const map = acpActivities({ label: "Fixture" }, ["github"]);
  const parent = map({ toolCallId: "c1", kind: "execute", title: "ls", status: "pending", rawInput: { command: "ls" } });
  assert.equal(parent.command, "ls");
  const done = map({ toolCallId: "c1", status: "completed", rawOutput: { metadata: { exit: 1 } } });
  assert.equal(done.exitCode, 1);
  assert.equal(done.command, "ls");
  const nested = map({ toolCallId: "c1", kind: "search", title: "glob" }, { id: "child", title: "Explore" });
  assert.equal(nested.id, "child:c1");
  assert.deepEqual(nested.details, { kind: "search", parentToolUseId: "child", agent: "Explore" });
  const edit = map({ toolCallId: "e", kind: "edit", locations: [{ path: "/w/a" }, { path: "/w/b" }], status: "completed" });
  assert.deepEqual(edit.details, { kind: "fileChange", paths: ["/w/a", "/w/b"] });
  assert.equal(runtimeActivityDisplay(edit).summary, "Edited /w/a and 1 more");
  const mcp = map({ toolCallId: "m", name: "github_search_issues", kind: "other", rawInput: { query: "bug" }, status: "completed",
    content: [{ type: "content", content: { type: "text", text: "found" } }] });
  assert.equal(mcp.details.kind, "mcpToolCall");
  assert.equal(mcp.details.server, "github");
  assert.equal(mcp.details.tool, "search_issues");
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "penguin-acp-"));
  const bin = join(root, "bin");
  const log = join(root, "peer.log");
  await mkdir(bin);
  for (const name of ["workspace", "unsigned", "load-only"]) await mkdir(join(root, name));
  await writeFile(log, "");
  await writeFile(join(bin, "acp-fixture"), `#!/bin/sh\nexec "${process.execPath}" "${peer}" "--log=${log}" "$@"\n`, { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(async () => { process.env.PATH = oldPath; await rm(root, { force: true, recursive: true }); });
  const entries = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { root, entries, cwd: join(root, "workspace") };
}

async function runTurn(runtime, cwd, prompt, extra = {}) {
  const events = [];
  const result = await runtime.run({ cwd, prompt, policy: "workspace-write", attachments: [], signal: AbortSignal.timeout(8000),
    onSteer() {}, approve: async () => true, canEdit: async () => true, async onThread() {}, onEvent: (event) => events.push(event), ...extra });
  return { result, events };
}

test("a turn never advertises fs or terminal, isolates child sessions and reports prompt usage", async (t) => {
  const { cwd, entries } = await fixture(t);
  const runtime = defineRuntime({ id: "opencode", label: "Fixture", session: "vendor", modelSource: "catalog", mcp: "shared-https",
    steering: false, steeringMode: null, capabilities: () => "unsupported",
    features: { requiresWorkspace: true, localTools: false, commands: false, regenerate: false }, models: async () => [],
    run: (turn) => runAcpTurn(profile({ childUpdates: "opencode/session/child_update", clientMeta: { "fixture/meta": true } }), turn) });
  const { result, events } = await runTurn(runtime, cwd, "child");
  assert.equal(result.state, "completed", result.error);
  const init = (await entries()).find(({ method }) => method === "initialize");
  assert.deepEqual(init.params.clientCapabilities, { _meta: { "fixture/meta": true } });
  assert.equal(events.filter(({ type }) => type === "text").map(({ delta }) => delta).join(""), "parent answer");
  const activities = events.filter(({ type }) => type === "activity");
  const parent = activities.filter(({ id }) => id === "call-1").at(-1);
  assert.equal(parent.command, "ls -la");
  assert.equal(parent.exitCode, 2);
  assert.ok(activities.some(({ id, details }) => id === "ses-child:call-1" && details.parentToolUseId === "ses-child"));
  const agent = activities.filter(({ id }) => id === "ses-child:agent").at(-1);
  assert.match(agent.output, /CHILD TEXT/);
  assert.match(agent.output, / more/);
  assert.deepEqual(activities.find(({ id }) => id === "call-2").details.paths, [`${cwd}/a.txt`, `${cwd}/b.txt`]);
  const usage = events.filter(({ type }) => type === "usage").at(-1).metadata;
  assert.equal(usage.contextTokens, 50);
  assert.equal(usage.contextWindow, 1000);
  assert.deepEqual(usage.usage.reported, { promptTokens: 40, completionTokens: 9, totalTokens: 49, cachedInputTokens: 30,
    cacheCreationInputTokens: 5, reasoningOutputTokens: 3 });
});

test("load replays are ignored, a declined permission that ends the turn is not a user stop, and auth maps to sign-in", async (t) => {
  const { root, cwd, entries } = await fixture(t);
  const runtime = defineRuntime({ id: "opencode", label: "Fixture", session: "vendor", modelSource: "catalog", mcp: "shared-https",
    steering: false, steeringMode: null, capabilities: () => "unsupported",
    features: { requiresWorkspace: true, localTools: false, commands: false, regenerate: false }, models: async () => [],
    run: (turn) => runAcpTurn(profile(), turn) });
  const loaded = await runTurn(runtime, join(root, "load-only"), "plain", { threadId: "ses-1" });
  assert.equal(loaded.result.state, "completed", loaded.result.error);
  assert.equal(loaded.events.filter(({ type }) => type === "text").map(({ delta }) => delta).join(""), "answer");
  assert.ok((await entries()).some(({ method }) => method === "session/load"));
  const rejected = await runTurn(runtime, cwd, "reject", { approve: async () => false });
  assert.equal(rejected.result.state, "completed");
  assert.ok(rejected.events.some(({ type, name }) => type === "notice" && name === "log"));
  const elicited = await runTurn(runtime, cwd, "elicit", { interact: async () => ({ allow: true, content: { name: "x" } }) });
  assert.equal(elicited.result.state, "completed");
  assert.deepEqual((await entries()).find((entry) => entry.elicitation).elicitation, { action: "accept", content: { name: "x" } });
  const unsigned = await runTurn(runtime, join(root, "unsigned"), "plain");
  assert.deepEqual(unsigned.result, { state: "failed", code: 1, error: "Sign in to the fixture." });
  const controller = new AbortController();
  const stopped = await runTurn(runtime, cwd, "wait", { signal: controller.signal,
    onEvent: (event) => { if (event.type === "text") controller.abort(); } });
  assert.deepEqual(stopped.result, { state: "cancelled", code: 0 });
  assert.ok((await entries()).some(({ method }) => method === "session/cancel"));
});

test("the catalog probe is single-flight, never prompts and never caches failures", async (t) => {
  const { root, cwd, entries } = await fixture(t);
  const catalog = acpCatalog(profile());
  const [first, second] = await Promise.all([catalog.models(cwd), catalog.models(cwd)]);
  assert.deepEqual(first, second);
  assert.deepEqual(first.map(({ id, defaultModel, efforts }) => [id, defaultModel, efforts]), [["m1", true, ["low", "high"]], ["m2", false, []]]);
  let log = await entries();
  assert.equal(log.filter((entry) => entry.launch).length, 1);
  assert.deepEqual(log.find((entry) => entry.launch).launch, ["acp", "--probe"]);
  assert.ok(!log.some(({ method }) => method === "session/prompt"));
  assert.ok(log.some(({ method }) => method === "session/close"));
  assert.ok(!log.some(({ method }) => method === "session/delete"), "only profiles that opt in delete the probe session");
  await assert.rejects(catalog.models(join(root, "unsigned")), { message: "Sign in to the fixture." });
  await assert.rejects(catalog.models(join(root, "unsigned")), { message: "Sign in to the fixture." });
  log = await entries();
  assert.equal(log.filter((entry) => entry.launch).length, 3, "failures are probed again");
  const session = { model: "m2", effort: "high", models: [{ id: "m2", name: "Model Two" }], efforts: [{ id: "high", name: "High" }] };
  assert.deepEqual((await catalog.models(join(root, "unsigned"), session)).map(({ id, defaultModel }) => [id, defaultModel]), [["m2", true]]);
  assert.equal(acpAuthError(new RuntimeRpcError("initialize", -32000)), true);
  assert.equal(acpAuthError(new RuntimeRpcError("initialize", -32603)), false);
});

test("acpPermission validates rawInput paths, avoids auto-allowing unlocated/MCP calls, handles symlinks and does not double-wrap cancelled", async (t) => {
  const auto = profile({ autoAllow: (_policy, kind) => ["read", "search", "edit", "move"].includes(kind) });
  const { asked, turn } = permissionTurn("workspace-write");
  const active = () => true;

  // Missing reject option returns single-wrapped cancelled, not double-wrapped.
  const noReject = { sessionId: "s", toolCall: { kind: "edit", locations: [{ path: "/etc/passwd" }] },
    options: [{ optionId: "once", kind: "allow_once" }] };
  assert.deepEqual(await acpPermission(auto, turn, noReject, active), { outcome: { outcome: "cancelled" } });

  // rawInput escape & tilde rejection even when locations is empty or omitted.
  assert.equal(chosen(await acpPermission(auto, turn, request({ kind: "read", locations: [], rawInput: { filePath: "/etc/passwd" } }), active)), "reject");
  assert.equal(chosen(await acpPermission(auto, turn, request({ kind: "read", rawInput: { path: "~/.ssh/id_rsa" } }), active)), "reject");
  assert.equal(chosen(await acpPermission(auto, turn, request({ kind: "move", locations: [{ path: "/work/a" }], rawInput: { newPath: "/outside/b" } }), active)), "reject");

  // Unlocated read/search and MCP-named calls fall back to explicit approval rather than auto-allowing.
  assert.equal(chosen(await acpPermission(auto, turn, request({ kind: "read", locations: [] }), active)), "once");
  assert.equal(asked.length, 1);
  assert.equal(chosen(await acpPermission(auto, turn, request({ kind: "search", title: "mcp__github__search", locations: [{ path: "/work/a" }] }), active)), "once");
  assert.equal(asked.length, 2);

  // Symlinked workspace root matches realpath targets.
  const root = await mkdtemp(join(tmpdir(), "penguin-acp-sym-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, "real"));
  await symlink(join(root, "real"), join(root, "link"));
  const symTurn = { ...turn, cwd: join(root, "link") };
  assert.equal(chosen(await acpPermission(auto, symTurn, request({ kind: "read", locations: [{ path: join(root, "real", "f.ts") }] }), active)), "once");
  assert.equal(asked.length, 2, "in-scope symlink realpath read is auto-allowed");
});
