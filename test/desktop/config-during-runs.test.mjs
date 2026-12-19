import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

function profile(store) {
  return {
    get: () => structuredClone(store),
    save: async (update) => {
      if (update.kind === "projectUpdate") {
        const index = store.projects.findIndex((item) => item.id === update.project.id);
        if (index >= 0) store.projects[index] = update.project;
      } else if (update.kind === "projectDelete") {
        store.projects = store.projects.filter((item) => item.id !== update.id);
      } else if (update.kind === "projectSources") {
        const project = store.projects.find((item) => item.id === update.id);
        if (project) project.sources = update.sources;
      } else if (update.kind === "projectCreate") {
        store.projects.push(update.project);
        store.activeProjectId = update.project.id;
      } else if (update.kind === "projectActivate") {
        store.activeProjectId = update.id;
      } else if (update.kind === "defaults") {
        store.defaults = { ...store.defaults, ...update };
      } else if (update.kind === "appearance") {
        store.appearance = { theme: update.theme, accent: update.accent };
      }
    },
    key: async () => undefined,
    keyStorage: () => true,
    mcpAuthToken: async () => undefined,
  };
}

async function writePlugin(directory, id, name) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "penguin-plugin.json"), JSON.stringify({
    manifestVersion: 1, id, name, version: "1.0.0",
    permissions: ["tools.register", "commands.register"], contributes: ["tools", "commands"],
    commands: [{ name: "small-change", skillId: "ponytail" }],
  }));
  await writeFile(join(directory, "main.js"), "export {};\n");
}

async function fixture(t, respond) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-config-runs-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  const alpha = join(root, "alpha");
  const beta = join(root, "beta");
  const moved = join(root, "moved");
  const pluginSource = join(root, "plugin-source");
  const otherSource = join(root, "other-source");
  await Promise.all([mkdir(home), mkdir(alpha), mkdir(beta), mkdir(moved)]);
  await writePlugin(pluginSource, "config-sample", "Config Sample");
  await writePlugin(otherSource, "other-sample", "Other Sample");
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });

  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const reply = await respond(body, requests.length - 1);
    const toolCalls = (reply.toolCalls ?? []).map(([id, name, args]) => ({
      id, type: "function", function: { name, arguments: JSON.stringify(args) },
    }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: reply.content ?? "", tool_calls: toolCalls.length ? toolCalls : undefined },
      finish_reason: toolCalls.length ? "tool_calls" : "stop",
    }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1,
    model: { provider: "openai-compatible", name: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1` } }));
  const store = {
    activeProjectId: "alpha", projects: [
      { id: "alpha", name: "Alpha", workspace: alpha, sources: [] },
      { id: "beta", name: "Beta", workspace: beta, sources: [] },
    ],
  };
  const { url, server: desktop } = await startDesktop({ cwd: alpha, preferences: profile(store) });
  t.after(() => { desktop.closeAllConnections(); desktop.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = async (path, method = "GET", body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text && /json/.test(response.headers.get("content-type") ?? "") ? JSON.parse(text) : text };
  };
  const expect = async (path, method, body, status) => {
    const result = await call(path, method, body);
    assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.body)}`);
    return result.body;
  };
  const run = async (body) => {
    const response = await fetch(origin + "/api/run", { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200, response.status === 200 ? "" : await response.clone().text());
    const events = [];
    let buffer = "";
    const done = (async () => {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) events.push(JSON.parse(line));
      }
      return events;
    })();
    await (async () => {
      while (!events.some(({ type }) => type === "started")) await new Promise((resolve) => setTimeout(resolve, 5));
    })();
    const started = events.find(({ type }) => type === "started").data;
    return { events, done, started };
  };
  const installPlugin = async (path, id) => {
    const installed = await expect("/api/plugins/install", "POST", { path }, 201);
    await expect(`/api/plugins/${id}/permissions`, "PUT", { granted: ["tools.register", "commands.register"] }, 200);
    await expect(`/api/plugins/${id}`, "PATCH", { enabled: true }, 200);
    return installed;
  };
  return { root, home, alpha, beta, moved, pluginSource, otherSource, store, requests, call, expect, run, installPlugin };
}

test("configuration writes succeed during a run and report that they apply from the next run", { timeout: 60_000 }, async (t) => {
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  let reached;
  const requestSeen = new Promise((resolve) => { reached = resolve; });
  const state = await fixture(t, async (body) => {
    if (JSON.stringify(body.messages).includes("hold configuration")) {
      reached();
      await gate;
      return { content: "Held answer." };
    }
    return { content: "Done." };
  });
  const { moved, pluginSource, otherSource, store, expect, run, installPlugin } = state;

  await installPlugin(pluginSource, "config-sample");
  const session = (await expect("/api/sessions", "POST", { title: "Config chat" }, 201)).id;
  const active = await run({ prompt: "hold configuration", session });
  const runId = active.started.id;
  await requestSeen;

  // Runtime settings, preferences, hooks, MCP, capabilities, sources and plugins are not blocked by the run.
  const settings = await expect("/api/runtime/settings", "PATCH", { agent: { communication: "concise" } }, 200);
  assert.deepEqual([settings.appliesFrom, settings.activeRuns], ["next_run", 1]);

  for (const [label, update] of [
    ["defaults", { kind: "defaults", maxTurns: "7" }],
    ["hook", { kind: "hook", event: "session_start", command: "echo hi", matcher: "" }],
    ["mcp", { kind: "mcp", name: "docs", transport: "http", url: "https://example.test/mcp" }],
  ]) {
    const saved = await expect("/api/preferences", "PUT", update, 200);
    assert.deepEqual([saved.saved, saved.appliesFrom, saved.activeRuns], [true, "next_run", 1], label);
  }
  // Appearance and composer choices take effect immediately and omit the fields.
  for (const update of [
    { kind: "appearance", theme: "dark", accent: "blue" },
    { kind: "composer", enterToSend: false },
  ]) {
    const saved = await expect("/api/preferences", "PUT", update, 200);
    assert.equal(saved.saved, true);
    assert.equal("appliesFrom" in saved, false, JSON.stringify(update));
    assert.equal("activeRuns" in saved, false, JSON.stringify(update));
  }

  // Memory notes are immediate data, not captured configuration.
  const note = await expect("/api/memory", "PUT", { name: "runner-notes.md", content: "# Notes\n", revision: null }, 200);
  assert.equal(note.saved, true);
  assert.equal("appliesFrom" in note, false);
  assert.equal("activeRuns" in note, false);

  // Project sources, capability toggles and the skills API apply to the next run.
  for (const [path, method, body] of [
    ["/api/projects/alpha/sources", "PUT", { sources: [] }],
    ["/api/sources/project", "PUT", { sources: [] }],
    ["/api/capabilities", "PATCH", { runtime: "penguin", id: "skill:ponytail", enabled: false }],
    ["/api/skills/ponytail", "PATCH", { enabled: true }],
  ]) {
    const result = await expect(path, method, body, 200);
    assert.deepEqual([result.appliesFrom, result.activeRuns], ["next_run", 1], path);
  }

  // Renaming a project is immediate; moving or deleting one with an active run waits for it.
  const renamed = await expect("/api/projects/alpha", "PATCH", { name: "Alpha Renamed" }, 200);
  assert.equal(renamed.name, "Alpha Renamed");
  assert.equal("appliesFrom" in renamed, false);
  assert.equal("activeRuns" in renamed, false);
  const move = await expect("/api/projects/alpha", "PATCH", { name: "Alpha Renamed", workspace: moved }, 409);
  assert.deepEqual([move.code, move.details.runs], ["busy", [runId]]);
  const remove = await expect("/api/projects/alpha", "DELETE", undefined, 409);
  assert.deepEqual([remove.code, remove.details.runs], ["busy", [runId]]);
  // Another project's folder can still be changed and removed.
  const otherMove = await expect("/api/projects/beta", "PATCH", { name: "Beta 2", workspace: moved }, 200);
  assert.equal(otherMove.name, "Beta 2");
  assert.equal((await expect("/api/projects/beta", "DELETE", undefined, 200)).deleted, true);
  assert.equal(store.projects.some(({ id }) => id === "beta"), false);

  // The running conversation itself stays protected.
  assert.equal((await expect("/api/run", "POST", { prompt: "again", session }, 409)).code, "session_busy");
  assert.equal((await expect(`/api/sessions/${session}/model-selection`, "PATCH",
    { provider: "openai-compatible", model: "another-model" }, 409)).code, "session_busy");
  assert.equal((await expect(`/api/sessions/${session}/sources`, "PUT", { attachments: [] }, 409)).code, "session_busy");
  assert.equal((await expect(`/api/threads/${session}?descendants=detach`, "DELETE", undefined, 409)).code, "session_busy");

  // Uninstalling a plugin the active run loaded is blocked; disabling it is not.
  const inUse = await expect("/api/plugins/config-sample", "DELETE", undefined, 409);
  assert.deepEqual([inUse.code, inUse.details.runs], ["plugin_in_use", [runId]]);
  const disabled = await expect("/api/plugins/config-sample", "PATCH", { enabled: false }, 200);
  assert.deepEqual([disabled.plugin.enabled, disabled.appliesFrom, disabled.activeRuns], [false, "next_run", 1]);
  // A plugin installed after the run started was not loaded by it, so it can be uninstalled now.
  const installed = await expect("/api/plugins/install", "POST", { path: otherSource }, 201);
  assert.deepEqual([installed.appliesFrom, installed.activeRuns], ["next_run", 1]);
  const uninstalled = await expect("/api/plugins/other-sample", "DELETE", undefined, 200);
  assert.deepEqual([uninstalled.uninstalled, uninstalled.appliesFrom, uninstalled.activeRuns], [true, "next_run", 1]);

  open();
  const events = await active.done;
  assert.deepEqual(events.at(-1).data, { code: 0, stopped: false });
  // Once the run ended, the loaded plugin can be uninstalled and activeRuns is zero.
  const removedPlugin = await expect("/api/plugins/config-sample", "DELETE", undefined, 200);
  assert.deepEqual([removedPlugin.uninstalled, removedPlugin.appliesFrom, removedPlugin.activeRuns], [true, "next_run", 0]);
});

test("a run keeps the configuration captured when it started", { timeout: 60_000 }, async (t) => {
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  let reached;
  const requestSeen = new Promise((resolve) => { reached = resolve; });
  const state = await fixture(t, async (body, index) => {
    if (index === 0) {
      reached();
      await gate;
      return { content: "", toolCalls: [["list-1", "listFiles", { path: "." }]] };
    }
    return { content: "Finished." };
  });
  const { requests, expect, run } = state;

  // Establish the run's starting settings before it begins.
  await expect("/api/runtime/settings", "PATCH", { agent: {
    promptMode: "advanced", customInstructions: "BEFORE-RUN-RULE", workflowInstructions: "",
  } }, 200);
  const session = (await expect("/api/sessions", "POST", { title: "Captured config" }, 201)).id;
  const active = await run({ prompt: "use the captured rule", session });
  await requestSeen;
  // Change the saved instructions while the run is active.
  const patched = await expect("/api/runtime/settings", "PATCH", { agent: {
    promptMode: "advanced", customInstructions: "AFTER-RUN-RULE", workflowInstructions: "",
  } }, 200);
  assert.deepEqual([patched.appliesFrom, patched.activeRuns], ["next_run", 1]);
  open();
  const events = await active.done;
  assert.deepEqual(events.at(-1).data, { code: 0, stopped: false });
  assert.ok(requests.length >= 2, "the run continued for another turn after the tool");
  for (const request of requests) {
    const system = request.messages.find(({ role }) => role === "system")?.content ?? "";
    assert.match(system, /BEFORE-RUN-RULE/);
    assert.doesNotMatch(system, /AFTER-RUN-RULE/);
  }
  const after = await expect("/api/runtime/settings", "GET", undefined, 200);
  assert.equal(after.agent.customInstructions, "AFTER-RUN-RULE");
});
