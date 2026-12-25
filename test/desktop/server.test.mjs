import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { testProvider } from "../fixtures/providerServer.mjs";
import { startDesktop } from "../../dist/desktop/server.mjs";
import { killableServerEnv, nodeLauncher } from "../fixtures/childProcess.mjs";

test("desktop serves its assets and uses the harness for sessions, approvals and tools", { timeout: 15_000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-desktop-test-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(temp, "state");
  const workspace = join(temp, "project");
  await mkdir(workspace);
  const fixture = join(workspace, "mcp-fixture.mjs");
  await copyFile(fileURLToPath(new URL("../mcp/fakeServer.mjs", import.meta.url)), fixture);
  await mkdir(process.env.PENGUIN_HOME);
  await writeFile(join(process.env.PENGUIN_HOME, "penguin.json"), JSON.stringify({
    version: 1,
    model: { provider: "openai-compatible", name: "fixture-model", baseUrl: await testProvider(t) },
    mcpServers: {
      fixture: {
        transport: "stdio",
        command: process.execPath,
        args: [fixture, "--resources"],
        env: killableServerEnv,
      },
    },
  }));
  let checks = 0;
  const providers = [{ id: "codex", name: "Codex", windows: [{ label: "Weekly", usedPercent: 0 }] }];
  const { url, server } = await startDesktop({ cwd: workspace, subscriptionLimits: async () => {
    checks++;
    return { providers };
  } });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };

  function send(path, method = "GET", data, override = {}) {
    return fetch(origin + path, { method, headers: { ...headers, ...override }, body: JSON.stringify(data) });
  }

  async function run(path, data, onEvent = async () => {}) {
    const response = await send(path, "POST", data);
    assert.equal(response.status, 200);
    const events = [];
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line);
        events.push(event);
        await onEvent(event);
      }
    }
    assert.equal(events.at(-1).type, "finished");
    return events;
  }

  const eventOf = (events, type) => events.find((event) => event.type === type)?.data;
  try {
    assert.equal((await fetch(origin + "/api/usage/subscriptions")).status, 401);
    assert.equal(checks, 0);
    const limits = await send("/api/usage/subscriptions");
    assert.equal(limits.headers.get("cache-control"), "no-store");
    assert.deepEqual(await limits.json(), { version: 1, providers });
    assert.equal(checks, 1);

    assert.match(await (await fetch(origin)).text(), /<title>Code Penguin<\/title>/);
    assert.match((await fetch(origin + "/app.mjs")).headers.get("content-type"), /javascript/);
    assert.equal((await fetch(origin + "/api/bootstrap")).status, 401);
    assert.equal((await send("/api/run", "POST", {}, { Origin: "https://example.invalid" })).status, 403);
    const boot = await (await send("/api/bootstrap")).json();
    assert.equal(boot.workspace, workspace);
    assert.deepEqual(boot.appearance, { theme: "system", accent: "green", systemColor: "penguin" });
    assert.equal(boot.defaults.cliProvider, "openai-compatible");
    assert.ok(boot.agents.some((agent) => agent.name === "explore"));

    const prompt = 'write to "approved.txt" with penguin';
    const deny = await run("/api/run", { prompt }, async (event) => {
      if (event.type === "approval") {
        assert.equal(event.data.tool, "writeFile");
        assert.equal((await send("/api/approval", "POST", { id: event.data.id, allow: false })).status, 200);
      }
    });
    const id = eventOf(deny, "session");
    assert.ok(id);
    assert.match(eventOf(deny, "result").content, /mock response/);
    await assert.rejects(readFile(join(workspace, "approved.txt")), { code: "ENOENT" });

    const allow = await run("/api/run", { prompt, session: id }, async (event) => {
      if (event.type === "approval") {
        // The conversation's own run slot is taken; other conversations may run.
        const concurrent = await send("/api/run", "POST", { prompt: "again", session: id });
        assert.equal(concurrent.status, 409);
        assert.equal((await concurrent.json()).code, "session_busy");
        assert.equal((await send("/api/approval", "POST", { id: event.data.id, allow: true })).status, 200);
        assert.equal((await send("/api/approval", "POST", { id: event.data.id, allow: true })).status, 409);
      }
    });
    assert.equal(eventOf(allow, "session"), id);
    assert.equal(await readFile(join(workspace, "approved.txt"), "utf8"), "penguin");
    const saved = await (await send(`/api/sessions/${id}`)).json();
    const savedRuns = saved.events.filter((event) => event.runUsage);
    assert.equal(savedRuns.length, 2);
    const lastUsage = (events) => events.findLast((event) => event.type === "model_usage").data;
    assert.equal(lastUsage(deny).providerId, "openai-compatible");
    assert.equal(lastUsage(deny).modelSource, "requested");
    assert.deepEqual(savedRuns.map((event) => event.contextTokensSource),
      [lastUsage(deny).contextTokensSource, lastUsage(allow).contextTokensSource]);
    const replies = saved.events.filter(({ role }) => role === "assistant");
    const modelEvents = [...deny, ...allow].filter(({ type }) => type === "model_usage");
    assert.ok(modelEvents.length > 2);
    assert.deepEqual(replies.map(({ responseModel }) => responseModel), modelEvents.map(({ data }) => ({
      providerId: data.providerId, providerName: data.providerName, requestedModel: data.requestedModel,
      ...(data.actualModel ? { actualModel: data.actualModel } : {}), modelSource: data.modelSource,
    })));
    assert.equal(saved.usage.toolCallCount, 2);
    assert.equal((await send(`/api/sessions/${id}`, "PATCH", { title: "Renamed desktop chat" })).status, 200);
    assert.equal((await (await send("/api/sessions")).json())[0].title, "Renamed desktop chat");
    assert.match(await (await send(`/api/sessions/${id}/export`)).text(), /approved\.txt/);

    let activeId;
    const stopped = await run("/api/run", {
      prompt: 'write to "stopped.txt" with penguin', session: id,
    }, async (event) => {
      if (event.type === "started") activeId = event.data.id;
      if (event.type === "approval") {
        assert.equal((await send("/api/stop", "POST", { id: activeId })).status, 200);
      }
    });
    assert.equal(eventOf(stopped, "result").stopReason, "aborted");
    await assert.rejects(readFile(join(workspace, "stopped.txt")), { code: "ENOENT" });

    const files = await run("/api/tool", { name: "listFiles", args: { path: "." } });
    assert.match(eventOf(files, "tool_result").content, /approved\.txt/);
    const denied = await run("/api/tool", {
      options: { "permission-mode": "plan" },
      name: "writeFile", args: { path: "plan.txt", content: "blocked" },
    });
    assert.match(eventOf(denied, "tool_result").error, /plan mode/);
    const helper = await run("/api/tool", { name: "task", args: { agent: "explore", prompt: "Say hello" } }, async (event) => {
      if (event.type === "approval") await send("/api/approval", "POST", { id: event.data.id, allow: true });
    });
    assert.equal(JSON.parse(eventOf(helper, "tool_result").content).agent, "explore");
    const tools = await run("/api/tools", {});
    assert.ok(eventOf(tools, "tools").some((tool) => tool.name === "mcp__fixture__echo"));
    const probe = await run("/api/tools", { mcpServer: "fixture" });
    assert.deepEqual(eventOf(probe, "mcp_resources"), { name: "fixture", truncated: false, resources: [
      { name: "Summary" }, { name: "Fixture document", mimeType: "text/plain" },
    ] });
    assert.doesNotMatch(JSON.stringify(probe), /secret-uri/);
    assert.equal((await send("/api/tools", "POST", { mcpServer: "missing" })).status, 400);
    const echo = await run("/api/tool", {
      name: "mcp__fixture__echo", args: { value: "Hello from Code Penguin" },
    }, async (event) => {
      if (event.type === "approval") {
        assert.equal((await send("/api/approval", "POST", { id: event.data.id, allow: true })).status, 200);
      }
    });
    assert.match(eventOf(echo, "tool_result").content, /Hello from Code Penguin/);
    assert.equal((await send(`/api/sessions/${id}`, "DELETE")).status, 200);
    assert.deepEqual(await (await send("/api/sessions")).json(), []);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  }
});

test("desktop edits and regenerates in place and forks into a separate chat", { timeout: 15_000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-branches-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(temp, "state");
  const workspace = join(temp, "project");
  await mkdir(workspace);
  await mkdir(process.env.PENGUIN_HOME);
  await writeFile(join(process.env.PENGUIN_HOME, "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "fixture-model", baseUrl: await testProvider(t) },
  }));
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", data) => fetch(origin + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
  const boot = await (await send("/api/bootstrap")).json();
  const created = await (await send("/api/sessions", "POST", { projectId: boot.projectId, title: "Branch source" })).json();
  const response = await send("/api/run", "POST", { prompt: "Keep the original prompt", session: created.id, projectId: boot.projectId });
  assert.equal(response.status, 200);
  for await (const _chunk of response.body) { /* drain the run stream */ }

  const original = await (await send(`/api/sessions/${created.id}`)).json();
  const userIndex = original.events.findIndex((event) => event.role === "user");
  const usage = await (await send(`/api/sessions/${created.id}/usage`)).json();
  assert.equal(usage.tokenUsage.availability, "available");
  assert.ok(Object.keys(usage.tokenUsage.estimated).length > 0);

  const edited = await send(`/api/sessions/${created.id}/edit`, "POST", { eventIndex: userIndex, content: "Edited prompt" });
  assert.equal(edited.status, 200);
  const updated = await edited.json();
  assert.equal(updated.id, created.id);
  assert.equal(updated.title, original.title);
  assert.equal(updated.branchType, undefined);
  assert.deepEqual(updated.messages.map(({ content }) => content), ["Edited prompt"]);
  const editedRun = await send("/api/run", "POST", { session: updated.id, projectId: boot.projectId, prompt: "", continueSession: true });
  assert.equal(editedRun.status, 200);
  for await (const _chunk of editedRun.body) { /* drain the branch run */ }

  // The run that answers the edited message has marked its start before the answer.
  const { events } = await (await send(`/api/sessions/${created.id}`)).json();
  const assistantIndex = events.findIndex((event) => event.role === "assistant");
  const regenerated = await send(`/api/sessions/${created.id}/regenerate`, "POST", { eventIndex: assistantIndex });
  assert.equal(regenerated.status, 200);
  const regenEvents = (await regenerated.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(regenEvents.find(({ type }) => type === "session").data, created.id);
  assert.ok(regenEvents.some(({ type }) => type === "variant_committed"));

  const fork = await send(`/api/sessions/${created.id}/fork`, "POST", { eventIndex: assistantIndex });
  assert.equal(fork.status, 201);
  const forked = await fork.json();
  assert.equal(forked.branchType, "fork");
  assert.equal(forked.messages.length, 1);
  assert.match(forked.messages[0].content, /^Conversation hand-off/);
  assert.ok(!forked.messages[0].content.includes("Keep the original prompt"));
  const originalAfter = await (await send(`/api/sessions/${created.id}`)).json();
  assert.equal(originalAfter.messages[0].content, "Edited prompt");
  assert.ok(originalAfter.messages.every(({ content }) => !content.includes("Keep the original prompt")));
  assert.equal(originalAfter.parentSessionId, undefined);
  assert.deepEqual(originalAfter.timeline.find(({ eventIndex }) => eventIndex === assistantIndex).variants, { selected: 2, count: 2 });
  assert.equal((await (await send("/api/sessions")).json()).length, 2);
});

test("desktop plugin APIs install, grant, enable, and uninstall local plugins", { timeout: 15_000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-plugin-api-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(temp, "state");
  const workspace = join(temp, "project");
  const source = join(temp, "plugin-source");
  await mkdir(workspace);
  await mkdir(source);
  await mkdir(process.env.PENGUIN_HOME);
  await writeFile(join(source, "penguin-plugin.json"), JSON.stringify({
    manifestVersion: 1, id: "local-sample", name: "Local Sample", version: "1.0.0",
    permissions: ["tools.register", "commands.register"], contributes: ["tools", "commands"],
    commands: [{ name: "small-change", skillId: "ponytail" }],
  }));
  await writeFile(join(source, "main.js"), "export {};\n");
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", data) => fetch(origin + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
  const installed = await send("/api/plugins/install", "POST", { path: source });
  assert.equal(installed.status, 201);
  assert.equal((await installed.json()).plugin.enabled, false);
  assert.equal((await send("/api/plugins/local-sample", "PATCH", { enabled: true })).status, 409);
  const commands = async () => (await (await send("/api/commands")).json()).commands;
  assert.ok((await commands()).every(({ name }) => name !== "small-change"));
  const granted = await send("/api/plugins/local-sample/permissions", "PUT", { granted: ["tools.register", "commands.register"] });
  assert.equal(granted.status, 200);
  assert.equal((await send("/api/plugins/local-sample", "PATCH", { enabled: true })).status, 200);
  assert.equal((await (await send("/api/plugins")).json()).find(({ id }) => id === "local-sample").kind, "penguin");
  const contributed = (await commands()).find(({ name }) => name === "small-change");
  assert.equal(contributed.skillId, "ponytail");
  assert.equal(contributed.pluginId, "local-sample");
  // The provider endpoint receives credentials, so a run cannot redirect it.
  const redirected = await send("/api/run", "POST", { prompt: "/small-change say hello", options: { provider: "openai-compatible", "base-url": "http://127.0.0.1:9/v1" } });
  assert.equal(redirected.status, 400);
  assert.equal((await redirected.json()).code, "forbidden_option");
  await writeFile(join(process.env.PENGUIN_HOME, "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "fixture-model", baseUrl: await testProvider(t) },
  }));
  const run = await send("/api/run", "POST", { prompt: "/small-change say hello", options: { provider: "openai-compatible" } });
  assert.equal(run.status, 200);
  const messages = (await run.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(messages.find(({ type, data }) => type === "message" && data.role === "user").data.command,
    { name: "small-change", skillId: "ponytail" });
  assert.equal((await send("/api/plugins/local-sample/permissions", "PUT", { granted: ["tools.register"] })).status, 200);
  assert.ok((await commands()).every(({ name }) => name !== "small-change"));
  assert.equal((await send("/api/run", "POST", { prompt: "/small-change say hello" })).status, 400);
  assert.equal((await send("/api/plugins/local-sample", "DELETE")).status, 200);
  assert.equal((await send("/api/plugins/local-sample")).status, 404);
  assert.equal(await readFile(join(source, "main.js"), "utf8"), "export {};\n");
});

test("desktop project notes use workspace Markdown and reject stale edits", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-notes-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(temp, "state");
  const workspace = join(temp, "workspace");
  await mkdir(workspace);
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: { get: () => ({}) },
  });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const path = origin + "/api/memory";
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const list = async () => (await fetch(path, { headers })).json();
  const save = (content, revision, name = "architecture.md", requestHeaders = headers) =>
    fetch(path, { method: "PUT", headers: requestHeaders, body: JSON.stringify({ name, content, revision }) });

  assert.equal((await fetch(path)).status, 401);
  const projectId = `workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 20)}`;
  assert.deepEqual(await list(), { projectId, directory: ".penguin/memory", files: [] });
  assert.equal((await save("Outside", null, "outside.md", { ...headers, Origin: "https://example.test" })).status, 403);
  assert.equal((await save("Outside", null, "../outside.md")).ok, false);
  assert.equal((await save("# Architecture\n", null)).status, 200);
  assert.deepEqual((await list()).files, ["architecture.md"]);
  const note = await (await fetch(path + "?name=architecture.md", { headers })).json();
  assert.equal(note.content, "# Architecture\n");
  assert.equal((await save("Replacement", null)).status, 409);
  assert.equal((await save("# Updated\n", note.revision)).status, 200);
  const importFile = join(workspace, "My Notes.md");
  await writeFile(importFile, "# Imported\n\nKeep this Markdown.\n");
  const imported = await fetch(origin + "/api/memory/import", {
    method: "POST", headers, body: JSON.stringify({ projectId, path: importFile }),
  });
  assert.equal(imported.status, 201);
  assert.deepEqual(await imported.json(), {
    projectId, name: "my-notes.md", directory: ".penguin/memory",
  });
  assert.equal((await list()).files.includes("my-notes.md"), true);
  assert.equal((await (await fetch(path + "?name=my-notes.md", { headers })).json()).content, "# Imported\n\nKeep this Markdown.\n");
  const file = join(workspace, ".penguin", "memory", "architecture.md");
  assert.equal(await readFile(file, "utf8"), "# Updated\n");
  const current = await (await fetch(path + "?name=architecture.md", { headers })).json();
  await writeFile(file, "# Edited elsewhere\n");
  assert.equal((await save("Stale text", current.revision)).status, 409);
  assert.equal(await readFile(file, "utf8"), "# Edited elsewhere\n");
});

test("permission presets persist per chat and are projected into bootstrap", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-permission-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(temp, "state");
  const workspace = join(temp, "workspace");
  await mkdir(workspace);
  const saved = [];
  const prefs = { defaults: { permission: "default", sandbox: "workspace-write" } };
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => structuredClone(prefs),
      async save(update) {
        saved.push(update);
        if (update.kind === "permissionPreset") prefs.defaults.permissionPreset = update.preset;
      },
      key: async () => undefined,
      keyStorage: () => false,
      mcpAuthToken: async () => undefined,
    },
  });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", body) => fetch(origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });

  const boot = await (await send("/api/bootstrap")).json();
  assert.equal(boot.preferences.defaults.permissionPreset, "custom");
  const created = await (await send("/api/sessions", "POST", { title: "Permissions", model: "fixture", projectId: boot.projectId })).json();
  // Full Access needs an explicit confirmation on every route that enables it.
  const unconfirmed = await send(`/api/sessions/${created.id}/permission`, "PATCH", { preset: "full-access" });
  assert.equal(unconfirmed.status, 400);
  assert.equal((await unconfirmed.json()).code, "full_access_unconfirmed");
  assert.equal((await (await send(`/api/sessions/${created.id}`)).json()).settings.permissionPreset, undefined);
  assert.equal((await send(`/api/sessions/${created.id}/permission`, "PATCH", { preset: "full-access", confirmFullAccess: true })).status, 200);
  assert.equal((await (await send(`/api/sessions/${created.id}`)).json()).settings.permissionPreset, "full-access");
  // Re-saving a chat that already uses Full Access needs no new confirmation.
  assert.equal((await send(`/api/sessions/${created.id}/permission`, "PATCH", { preset: "full-access" })).status, 200);
  assert.equal((await send(`/api/sessions/${created.id}/permission`, "PATCH", { preset: "workspace-write" })).status, 200);
  assert.equal((await send(`/api/sessions/${created.id}/permission`, "PATCH", { preset: "nope" })).status, 400);

  const unconfirmedDefault = await send("/api/preferences", "PUT", { kind: "permissionPreset", preset: "full-access" });
  assert.equal(unconfirmedDefault.status, 400);
  assert.equal((await unconfirmedDefault.json()).code, "full_access_unconfirmed");
  assert.equal((await send("/api/preferences", "PUT", { kind: "desktopSandbox", sandbox: "off" })).status, 400);
  assert.ok(!saved.some((update) => update.preset === "full-access" || update.sandbox === "off"));
  assert.equal((await send("/api/preferences", "PUT", { kind: "permissionPreset", preset: "full-access", confirmFullAccess: true })).status, 200);
  assert.ok(saved.some((update) => update.kind === "permissionPreset" && update.preset === "full-access"));
  assert.equal((await (await send("/api/bootstrap")).json()).preferences.defaults.permissionPreset, "full-access");
  assert.equal((await send("/api/preferences", "PUT", { kind: "permissionPreset", preset: "full-access" })).status, 200);
});

test("custom over a sandbox-off fallback is Full Access and needs confirmation on every route", { timeout: 15_000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-custom-off-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(temp, "state");
  const workspace = join(temp, "project");
  await mkdir(workspace);
  await mkdir(process.env.PENGUIN_HOME);
  await writeFile(join(process.env.PENGUIN_HOME, "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "fixture-model", baseUrl: await testProvider(t) },
  }));
  // The explicit preset is sandboxed, but the desktop sandbox default is off:
  // choosing `custom` would silently drop the sandbox.
  const prefs = { defaults: { permission: "default", sandbox: "off", permissionPreset: "workspace-write" } };
  const saved = [];
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => structuredClone(prefs),
      async save(update) {
        saved.push(update);
        if (update.kind === "permissionPreset") prefs.defaults.permissionPreset = update.preset;
        if (update.kind === "desktopSandbox") prefs.defaults.sandbox = update.sandbox;
      },
      key: async () => undefined,
      keyStorage: () => false,
      mcpAuthToken: async () => undefined,
    },
  });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", body) => fetch(origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const rejected = async (response) => {
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "full_access_unconfirmed");
  };
  const drain = async (response) => {
    assert.equal(response.status, 200);
    return (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
  };

  const settingsSandbox = async () => (await (await send("/api/runtime/settings")).json()).sandbox;
  assert.equal((await settingsSandbox()).isFullAccess, false);
  assert.equal((await settingsSandbox()).permissionPreset, "workspace-write");
  assert.equal((await settingsSandbox()).customSandbox, "off");

  const boot = await (await send("/api/bootstrap")).json();
  assert.deepEqual([boot.defaults.sandbox, boot.defaults.customSandbox], ["workspace-write", "off"]);
  const created = await (await send("/api/sessions", "POST", { title: "Custom", projectId: boot.projectId })).json();
  const permission = `/api/sessions/${created.id}/permission`;
  await rejected(await send(permission, "PATCH", { preset: "custom" }));
  assert.equal((await (await send(`/api/sessions/${created.id}`)).json()).settings.permissionPreset, undefined);

  // POST /api/run: any requested preset resolving to Full Access (even narrowed by
  // /plan, which would otherwise persist `custom`) is rejected unless confirmed;
  // an already-restricted preset still runs `/plan` without confirmation.
  await rejected(await send("/api/run", "POST", { prompt: "Go", session: created.id, projectId: boot.projectId, permissionPreset: "custom" }));
  await rejected(await send("/api/run", "POST", { prompt: "/plan Go", session: created.id, projectId: boot.projectId,
    permissionPreset: "custom" }));
  const planned = await drain(await send("/api/run", "POST", { prompt: "/plan Go", session: created.id, projectId: boot.projectId,
    permissionPreset: "workspace-write" }));
  assert.ok(!planned.some(({ type }) => type === "error"), JSON.stringify(planned));
  const confirmedRun = await drain(await send("/api/run", "POST", { prompt: "Go", session: created.id, projectId: boot.projectId,
    permissionPreset: "custom", confirmFullAccess: true }));
  assert.ok(!confirmedRun.some(({ type }) => type === "error"), JSON.stringify(confirmedRun));
  assert.equal((await (await send(`/api/sessions/${created.id}`)).json()).settings.permissionPreset, "custom");
  // The chat already runs without a sandbox: staying there needs no new confirmation.
  assert.equal((await send(permission, "PATCH", { preset: "full-access" })).status, 200);
  assert.equal((await send(permission, "PATCH", { preset: "workspace-write" })).status, 200);
  await rejected(await send(permission, "PATCH", { preset: "custom" }));
  assert.equal((await send(permission, "PATCH", { preset: "custom", confirmFullAccess: true })).status, 200);
  assert.equal((await (await send(`/api/sessions/${created.id}`)).json()).settings.permissionPreset, "custom");

  // Saved defaults: `custom` with the desktop sandbox off is Full Access too.
  await rejected(await send("/api/preferences", "PUT", { kind: "permissionPreset", preset: "custom" }));
  assert.ok(!saved.some(({ kind }) => kind === "permissionPreset"));
  assert.equal((await send("/api/preferences", "PUT", { kind: "permissionPreset", preset: "read-only" })).status, 200);
  assert.equal((await send("/api/preferences", "PUT", { kind: "permissionPreset", preset: "custom", confirmFullAccess: true })).status, 200);
  assert.equal(prefs.defaults.permissionPreset, "custom");
  assert.equal((await settingsSandbox()).isFullAccess, true);
  assert.equal((await send("/api/preferences", "PUT", { kind: "permissionPreset", preset: "full-access" })).status, 200);
  assert.equal((await send("/api/preferences", "PUT", { kind: "permissionPreset", preset: "custom" })).status, 200);
  // Restoring the sandbox needs nothing; removing it again from `custom` does.
  assert.equal((await send("/api/preferences", "PUT", { kind: "desktopSandbox", sandbox: "workspace-write" })).status, 200);
  assert.equal((await settingsSandbox()).isFullAccess, false);
  await rejected(await send("/api/preferences", "PUT", { kind: "desktopSandbox", sandbox: "off" }));
  assert.equal(prefs.defaults.sandbox, "workspace-write");
  assert.equal((await send("/api/preferences", "PUT", { kind: "desktopSandbox", sandbox: "off", confirmFullAccess: true })).status, 200);
  assert.equal((await settingsSandbox()).isFullAccess, true);

  // Legacy defaults.sandbox: "off" never overrides a restricted preset when
  // permissionPreset is omitted on /api/run or /api/tool.
  prefs.defaults.permissionPreset = "read-only";
  prefs.defaults.sandbox = "off";
  const roRun = await drain(await send("/api/run", "POST", { prompt: "Hi", projectId: boot.projectId }));
  assert.equal(roRun.find(({ type }) => type === "started").data.policy, "read-only");
  const roTool = await drain(await send("/api/tool", "POST", {
    projectId: boot.projectId, name: "writeFile", args: { path: "blocked.txt", content: "x" },
  }));
  assert.match(roTool.find(({ type }) => type === "tool_result").data.content, /read-only/i);

  // PATCH /api/runtime/settings rejects sandbox.mode: "off" unless confirmed.
  await rejected(await send("/api/runtime/settings", "PATCH", { sandbox: { mode: "off" } }));
  assert.equal((await settingsSandbox()).effectiveMode, "read-only");
  assert.equal((await send("/api/runtime/settings", "PATCH", { sandbox: { mode: "off" }, confirmFullAccess: true })).status, 200);
  const diskConfig = JSON.parse(await readFile(join(process.env.PENGUIN_HOME, "penguin.json"), "utf8"));
  assert.equal(diskConfig.sandbox.mode, "off");

  // Legacy PUT /api/preferences kind: "defaults" cannot silently drop plan protection over sandbox: "off".
  delete prefs.defaults.permissionPreset;
  prefs.defaults.permission = "plan";
  await rejected(await send("/api/preferences", "PUT", { kind: "defaults", permission: "bypass", maxTurns: "25", autoContinue: "0" }));
  assert.equal((await send("/api/preferences", "PUT", {
    kind: "defaults", permission: "bypass", maxTurns: "25", autoContinue: "0", confirmFullAccess: true,
  })).status, 200);
});

test("desktop bootstrap exposes MCP credential metadata without the stored value", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-mcp-bootstrap-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(temp, "harness");
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  });
  const { url, server } = await startDesktop({
    cwd: temp,
    preferences: {
      get: () => ({ appearance: { theme: "light", accent: "purple" }, mcp: { testRemote: {
        transport: "http", url: "https://example.test/mcp", authType: "bearer", authToken: "fixture-encrypted-value",
      } } }),
      keyStorage: () => true,
    },
  });
  try {
    const { origin, hash } = new URL(url);
    const response = await fetch(origin + "/api/bootstrap", { headers: { "X-Penguin-Token": hash.slice(1) } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, /fixture-encrypted-value|authToken/);
    const boot = JSON.parse(body);
    assert.deepEqual(boot.appearance, { theme: "light", accent: "purple", systemColor: "penguin" });
    assert.deepEqual(boot.mcp.find((server) => server.name === "testRemote"), {
      name: "testRemote", transport: "http", url: "https://example.test/mcp", authType: "bearer",
      oauth: true, oauthStatus: "disconnected", oauthScopes: [],
      hasAuth: true, disabled: false, custom: true, shareWithAntigravity: false, shareWithRuntimes: [], credentialSource: "keyring",
      // A store without mcpScopes keeps the legacy, workspace-bound default.
      scope: "project", enabledInProject: true,
    });
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test("desktop exposes project sources, conversation attachments and installed capabilities", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-project-sources-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(temp, "harness");
  const workspace = join(temp, "project");
  const shared = join(temp, "shared");
  const attachment = join(temp, "context.md");
  await mkdir(workspace);
  await mkdir(shared);
  await writeFile(join(shared, "design.md"), "shared project source\n");
  await writeFile(attachment, "conversation attachment\n");
  const project = {
    path: workspace, name: "Project", sources: [{ id: "shared", name: "Shared", path: shared, kind: "folder" }],
  };
  let saved;
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => ({ projects: [project], mcp: { docsServer: { transport: "http", url: "https://example.test/mcp", disabled: true } } }),
      save: async (update) => { saved = update; },
      key: async () => undefined,
      keyStorage: () => true,
      mcpAuthToken: async () => undefined,
    },
  });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(temp, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", data) => fetch(origin + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });

  const projects = await (await send("/api/projects")).json();
  assert.deepEqual(projects, [{
    id: `workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 20)}`,
    workspace, path: workspace, name: "Project", sources: project.sources, sourceCount: 1, active: true,
  }]);
  const sourceList = await (await send("/api/sources/project")).json();
  assert.equal(sourceList.sources[0].path, shared);
  assert.equal((await send("/api/sources/project", "PUT", { sources: [{ path: attachment }] })).status, 200);
  assert.equal(saved.kind, "projectSources");
  assert.equal(saved.sources[0].kind, "file");

  const pluginResponse = await (await send("/api/plugins")).json();
  assert.ok(pluginResponse.find((plugin) => plugin.id === "penguin-tools").capabilities.includes("sourceRead"));
  assert.deepEqual(pluginResponse.find((plugin) => plugin.id === "mcp-docsServer").capabilities, ["tools"]);
  const toolResponse = await send("/api/tool", "POST", {
    name: "sourceRead", args: { sourceId: "project-shared", path: "design.md" },
  });
  assert.equal(toolResponse.status, 200);
  const toolEvents = (await toolResponse.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.match(toolEvents.find((event) => event.type === "tool_result").data.content, /shared project source/);

  const created = await (await send("/api/sessions", "POST", {
    title: "Attached context", model: "mock", attachments: [{ path: attachment }],
  })).json();
  const savedSession = await (await send(`/api/sessions/${created.id}`)).json();
  assert.equal(savedSession.attachments[0].path, attachment);
  assert.equal((await (await send(`/api/sessions/${created.id}/sources`)).json()).attachments.length, 1);
  assert.equal((await send(`/api/sessions/${created.id}/sources`, "PUT", { attachments: [] })).status, 200);
  assert.deepEqual((await (await send(`/api/sessions/${created.id}/sources`)).json()).attachments, []);
});

test("desktop imports individual and directory skills from SKILL.md frontmatter", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-skill-import-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(temp, "harness");
  const workspace = join(temp, "workspace");
  const skillDir = join(temp, "review-skill");
  await mkdir(workspace);
  await mkdir(skillDir);
  const skillFile = join(skillDir, "SKILL.md");
  await writeFile(skillFile, "---\nname: Project Reviewer\ndescription: >\n  Reviews changes\n  with focused feedback.\ntags:\n  - review\n  - security\nlicense: MIT\n---\n\n# Instructions\n\nRead the diff first.\n");
  let saved;
  const prefs = { skills: [] };
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => prefs,
      save: async (update) => { saved = update; if (update.kind === "skill") prefs.skills.push(update); },
    },
  });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(temp, { recursive: true, force: true });
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const importPath = origin + "/api/skills/import";
  const send = (body) => fetch(importPath, { method: "POST", headers, body: JSON.stringify(body) });
  const preview = await send({ path: skillDir, preview: true });
  assert.equal(preview.status, 200);
  const draft = await preview.json();
  assert.equal(draft.skill.name, "Project Reviewer");
  assert.equal(saved, undefined);
  assert.deepEqual(prefs.skills, []);
  const stale = await send({ path: skillDir, revision: "stale" });
  assert.equal(stale.status, 409);
  assert.equal(saved, undefined);
  const directoryImport = await send({ path: skillDir, revision: draft.revision });
  assert.equal(directoryImport.status, 201);
  const result = await directoryImport.json();
  assert.equal(result.skill.name, "Project Reviewer");
  assert.equal(result.skill.description, "Reviews changes with focused feedback.");
  assert.equal(result.skill.instructions, "# Instructions\n\nRead the diff first.");
  assert.deepEqual(result.skill.tags, ["review", "security"]);
  assert.equal(saved.id, result.skill.id);
  assert.equal(saved.enabled, "true");

  const fileImport = await fetch(importPath, { method: "POST", headers, body: JSON.stringify({ path: skillFile }) });
  assert.equal(fileImport.status, 201);
  assert.notEqual((await fileImport.json()).skill.id, result.skill.id);
  const invalid = await fetch(importPath, { method: "POST", headers, body: JSON.stringify({ path: workspace }) });
  assert.equal(invalid.status, 400);
});

test("projects keep sources and chats while metadata can be renamed and deleted", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "penguin-projects-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(temp, "harness");
  const workspace = join(temp, "workspace");
  const sharedFolder = join(temp, "shared");
  const singleFile = join(temp, "reference.md");
  await mkdir(workspace);
  await mkdir(sharedFolder);
  await writeFile(join(sharedFolder, "design.md"), "project source text\n");
  await writeFile(singleFile, "conversation attachment text\n");
  const prefs = { projects: [] };
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => prefs,
      save: async (update) => {
        if (update.kind === "projectCreate") {
          prefs.projects.push(update.project);
          prefs.activeProjectId = update.project.id;
        } else if (update.kind === "projectUpdate") {
          prefs.projects[prefs.projects.findIndex((item) => item.id === update.project.id)] = update.project;
        } else if (update.kind === "projectSources") {
          prefs.projects.find((item) => item.id === update.id).sources = update.sources;
        } else if (update.kind === "projectActivate") prefs.activeProjectId = update.id;
        else if (update.kind === "projectDelete") prefs.projects = prefs.projects.filter((item) => item.id !== update.id);
      },
      key: async () => undefined,
      keyStorage: () => true,
      mcpAuthToken: async () => undefined,
    },
  });
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    await rm(temp, { recursive: true, force: true });
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (route, method = "GET", body) => fetch(origin + route, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const createdResponse = await send("/api/projects", "POST", {
    name: "Research", sources: [{ path: sharedFolder }, { path: singleFile }],
  });
  assert.equal(createdResponse.status, 201);
  const project = await createdResponse.json();
  assert.equal(project.workspace, null);
  assert.equal(project.sources.length, 2);
  const sources = await (await send(`/api/projects/${project.id}/sources`)).json();
  assert.deepEqual(sources.sources.map((source) => source.kind).sort(), ["file", "folder"]);

  const listed = await (await send("/api/projects")).json();
  assert.equal(listed.find((item) => item.id === project.id).active, true);
  assert.equal((await send(`/api/projects/${project.id}/active`, "PUT", {})).status, 404);
  assert.equal((await send("/api/projects/active", "PUT", { id: project.id })).status, 200);
  assert.equal((await send(`/api/projects/${project.id}`, "PATCH", { name: "Research Notes" })).status, 200);

  const projectMemory = await (await send(`/api/memory?projectId=${project.id}`)).json();
  assert.equal(projectMemory.directory, `.penguin/projects/${project.id}/memory`);
  assert.equal((await send("/api/memory", "PUT", {
    projectId: project.id, name: "decisions.md", content: "# Decision\n\nUse separate sources.\n", revision: null,
  })).status, 200);
  assert.equal(await readFile(join(workspace, ".penguin", "projects", project.id, "memory", "decisions.md"), "utf8"), "# Decision\n\nUse separate sources.\n");

  const sourceId = sources.sources.find((source) => source.kind === "folder").id;
  const read = await send("/api/tool", "POST", {
    projectId: project.id, name: "sourceRead",
    args: { sourceId: `project-${sourceId}`, path: "design.md" },
  });
  const toolEvents = (await read.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.match(toolEvents.find((event) => event.type === "tool_result").data.content, /project source text/);
  const memoryRead = await send("/api/tool", "POST", {
    projectId: project.id, name: "memoryRead", args: { name: "decisions.md" },
  });
  const memoryEvents = (await memoryRead.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.match(memoryEvents.find((event) => event.type === "tool_result").data.content, /Use separate sources/);

  const session = await (await send("/api/sessions", "POST", {
    title: "Project chat", model: "mock", projectId: project.id, attachments: [{ path: singleFile }],
  })).json();
  const saved = await (await send(`/api/sessions/${session.id}`)).json();
  assert.equal(saved.projectId, project.id);
  assert.equal(saved.attachments.length, 1);
  assert.deepEqual((await (await send(`/api/sessions?projectId=${project.id}`)).json()).map(({ id }) => id), [session.id]);

  assert.equal((await send(`/api/projects/${project.id}`, "DELETE")).status, 200);
  assert.deepEqual(await (await send("/api/projects")).json(), []);
  assert.equal((await readFile(join(sharedFolder, "design.md"), "utf8")), "project source text\n");
  assert.equal((await (await send(`/api/sessions?projectId=${project.id}`)).json()).length, 1);
  assert.equal((await (await send(`/api/sessions/${session.id}`)).json()).attachments.length, 1);
});

/** An OpenAI-compatible provider that answers with `respond(messages)` ({ content } or { call: [name, args] }). */
async function scriptedProvider(t, respond) {
  const { createServer } = await import("node:http");
  let calls = 0;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString());
    const reply = respond(messages);
    const message = reply.call
      ? { content: "", tool_calls: [{ id: `call-${++calls}`, type: "function", function: { name: reply.call[0], arguments: JSON.stringify(reply.call[1]) } }] }
      : { content: reply.content };
    response.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ choices: [{ message, finish_reason: reply.call ? "tool_calls" : "stop" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

/** Tool results after the latest user message. */
function toolResults(messages) {
  const last = messages.findLastIndex((message) => message.role === "user");
  return messages.slice(last + 1).filter((message) => message.role === "tool");
}

async function desktopFixture(t, { config, peer, preferences } = {}) {
  const root = await mkdtemp(join(tmpdir(), "penguin-desktop-run-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const bin = join(root, "bin");
  await Promise.all([mkdir(home), mkdir(workspace), mkdir(bin)]);
  const old = { PATH: process.env.PATH, PENGUIN_HOME: process.env.PENGUIN_HOME };
  Object.assign(process.env, { PATH: `${bin}:${old.PATH}`, PENGUIN_HOME: home });
  t.after(async () => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { force: true, recursive: true });
  });
  if (peer) {
    await writeFile(join(root, "peer.mjs"), peer);
    await writeFile(join(bin, "codex"), nodeLauncher(join(root, "peer.mjs"), `--log=${join(root, "codex.log")}`), { mode: 0o700 });
  }
  // `mcp` entries are desktop-stored servers (their credentials live in the desktop store).
  const { mcp, ...saved } = await config(workspace);
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, ...saved }));
  const projects = [{ id: "fixture", workspace, name: "Fixture", sources: [] }];
  const { url, server } = await startDesktop({ cwd: workspace,
    preferences: { get: () => ({ projects, activeProjectId: "fixture", ...(mcp ? { mcp } : {}) }), ...preferences } });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const send = (path, body, method = "POST") => fetch(origin + path, { method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Origin: origin, "Content-Type": "application/json", "X-Penguin-Token": hash.slice(1) } });
  const run = async (input, onEvent = async () => {}) => {
    const response = await send("/api/run", input);
    assert.equal(response.status, 200, response.status === 200 ? undefined : await response.text());
    const events = [];
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines.filter(Boolean)) {
        const event = JSON.parse(line);
        events.push(event);
        await onEvent(event);
      }
    }
    assert.equal(events.at(-1).type, "finished", JSON.stringify(events));
    return events;
  };
  return { root, workspace, send, run };
}

test("\"allow for this run\" approvals are remembered in memory for the run only", { timeout: 20_000 }, async (t) => {
  const { workspace, send, run } = await desktopFixture(t, { config: async () => ({
    model: { provider: "openai-compatible", name: "fixture-model", baseUrl: await scriptedProvider(t, (messages) => {
      const done = toolResults(messages).length;
      if (done === 0) return { call: ["writeFile", { path: "one.txt", content: "1" }] };
      if (done === 1) return { call: ["writeFile", { path: "one.txt", content: "1b" }] };
      if (done === 2) return { call: ["writeFile", { path: "two.txt", content: "2" }] };
      return { content: "written" };
    }) },
  }) });
  const approvals = [];
  await run({ projectId: "fixture", prompt: "write twice" }, async (event) => {
    if (event.type !== "approval") return;
    approvals.push(event.data);
    assert.equal((await send("/api/approval", { id: event.data.id, allow: true, remember: true })).status, 200);
  });
  // The remembered approval covers more writes to the same file, not a write to another file.
  assert.deepEqual(approvals.map(({ tool, canRemember }) => [tool, canRemember]), [["writeFile", true], ["writeFile", true]]);
  assert.equal(await readFile(join(workspace, "one.txt"), "utf8"), "1b");
  assert.equal(await readFile(join(workspace, "two.txt"), "utf8"), "2");

  // A new run starts without remembered approvals; a plain "allow" is not remembered.
  approvals.length = 0;
  await run({ projectId: "fixture", prompt: "write twice" }, async (event) => {
    if (event.type !== "approval") return;
    approvals.push(event.data);
    await send("/api/approval", { id: event.data.id, allow: true });
  });
  assert.equal(approvals.length, 3);
});

test("session titles are redacted in session API responses", { timeout: 20_000 }, async (t) => {
  const { send } = await desktopFixture(t, { config: async () => ({
    model: { provider: "openai-compatible", name: "fixture-model", baseUrl: await scriptedProvider(t, () => ({ content: "ok" })) },
  }) });
  const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
  const created = await (await send("/api/sessions", { title: `Debug ${secret} token`, projectId: "fixture" })).json();
  assert.ok(created.id);

  const detail = await (await send(`/api/sessions/${created.id}`, undefined, "GET")).json();
  assert.equal(detail.title, "Debug [redacted] token");
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(secret));
  const listed = await (await send("/api/sessions", undefined, "GET")).json();
  const meta = listed.find((item) => item.id === created.id);
  assert.ok(meta);
  assert.equal(meta.title, "Debug [redacted] token");

  const renamed = await (await send(`/api/sessions/${created.id}`, { title: `Rename ${secret}` }, "PATCH")).json();
  assert.equal(renamed.id, created.id);
  assert.equal(renamed.title, "Rename [redacted]");
  assert.doesNotMatch(JSON.stringify(renamed), new RegExp(secret));
  const afterRename = await (await send(`/api/sessions/${created.id}`, undefined, "GET")).json();
  assert.equal(afterRename.title, "Rename [redacted]");
  const listedAfter = await (await send("/api/sessions", undefined, "GET")).json();
  assert.equal(listedAfter.find((item) => item.id === created.id).title, "Rename [redacted]");
});

// A Codex App Server that delegates to a Penguin model when the prompt asks for it: in the background
// when the prompt says so, otherwise waiting. It logs tool results and Code Penguin's result messages.
const delegatingCodex = `import process from "node:process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = process.argv.find((arg) => arg.startsWith("--log=")).slice(6);
const emit = (message) => console.log(JSON.stringify(message));
const threadId = "codex-thread";
const done = () => emit({ method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed" } } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") emit({ id, result: {} });
  else if (method === "account/read") emit({ id, result: { account: { type: "chatgpt" } } });
  else if (method === "model/list") emit({ id, result: { data: [{ model: "fixture-codex", displayName: "Fixture", isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: "low" }], defaultReasoningEffort: "low" }] } });
  else if (method === "thread/start" || method === "thread/resume") emit({ id, result: { thread: { id: threadId }, model: "fixture-codex", sandbox: { type: "workspaceWrite" },
    ...(params.permissions ? { activePermissionProfile: { id: params.permissions }, runtimeWorkspaceRoots: params.runtimeWorkspaceRoots } : {}) } });
  else if (method === "turn/start") {
    emit({ id, result: { turn: { id: "turn-1" } } });
    emit({ method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
    const text = params.input[0].text;
    if (text.startsWith("[Code Penguin]")) {
      appendFileSync(log, JSON.stringify({ wake: text }) + "\\n");
      emit({ method: "item/completed", params: { threadId, turnId: "turn-1", item: { id: "answer", type: "agentMessage", text: "Got the echo." } } });
      done();
    } else if (text.includes("delegate")) {
      emit({ id: "delegate-1", method: "item/tool/call", params: { threadId, turnId: "turn-1", callId: "call-1", tool: "delegate_task",
        arguments: { task: "Echo the token", target: { runtime: "penguin", provider: "openai-compatible", model: "fixture-model" },
          ...(text.includes("background") ? {} : { mode: "wait" }) } } });
    } else done();
  } else if (id === "delegate-1" && !method) {
    appendFileSync(log, JSON.stringify(result) + "\\n");
    done();
  } else if (id !== undefined && method) emit({ id, result: {} });
}
`;

test("an external lead gets a background result in a new turn of its thread, saved as Code Penguin's message", { timeout: 30_000 }, async (t) => {
  const { root, run, send } = await desktopFixture(t, {
    peer: delegatingCodex,
    config: async () => ({ model: { provider: "openai-compatible", name: "fixture-model",
      baseUrl: await scriptedProvider(t, () => ({ content: "echo done" })) } }),
  });
  const events = await run({ projectId: "fixture", runtime: "codex", permissionPreset: "workspace-write",
    runtimeSelection: { model: "fixture-codex", effort: "low" }, prompt: "Please delegate this in the background" });
  assert.equal(events.at(-1).data.code, 0, JSON.stringify(events));
  const log = (await readFile(join(root, "codex.log"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const start = JSON.parse(log[0].contentItems[0].text);
  assert.deepEqual([log[0].success, start.status, typeof start.taskId], [true, "running", "string"]);
  assert.match(log[1].wake, /^\[Code Penguin\] A background task has finished\./);
  assert.match(log[1].wake, /echo done/);
  const types = events.map(({ type }) => type);
  assert.ok(types.indexOf("background") < types.lastIndexOf("agent_finished") || types.includes("background"), types.join());
  assert.deepEqual(events.filter(({ type }) => type === "background").map(({ data }) => data.action).at(-1), "delivered");
  const finished = events.filter(({ type, data }) => type === "agent_finished" && data.id === start.taskId);
  assert.deepEqual(finished.map(({ data }) => data.status), ["completed"], "the helper is not marked failed when the lead's turn ends");

  const sessionId = events.find(({ type }) => type === "session").data;
  const session = await (await send(`/api/sessions/${sessionId}`, undefined, "GET")).json();
  const wake = session.timeline.find((item) => item.background);
  assert.deepEqual([wake.role, wake.background.taskIds, wake.background.outcomes[0].status], ["user", [start.taskId], "completed"]);
  assert.equal(session.timeline.at(-1).content, "Got the echo.");
  const helper = session.activity.subagents.find(({ id }) => id === start.taskId);
  assert.deepEqual([helper.status, helper.summary, helper.background], ["completed", "echo done", true]);
});

test("Penguin delegates of an external lead connect the run's local MCP servers lazily, redact them and close them with the run",
  { timeout: 30_000 }, async (t) => {
    const secret = "fixture-mcp-token-4f1d2c";
    // The MCP server holds a socket open while it lives (it may run in a sandbox with its own PIDs).
    const { createServer: createTcpServer } = await import("node:net");
    const lifecycle = [];
    const watcher = createTcpServer((socket) => {
      lifecycle.push("start");
      socket.on("close", () => lifecycle.push("exit"));
      socket.resume();
    });
    watcher.listen(0, "127.0.0.1");
    await once(watcher, "listening");
    t.after(() => new Promise((resolve) => { watcher.close(resolve); }));
    const { root, run } = await desktopFixture(t, {
      peer: delegatingCodex,
      preferences: { mcpAuthToken: async (name) => name === "fixture" ? secret : undefined },
      config: async (workspace) => {
        await copyFile(fileURLToPath(new URL("../mcp/fakeServer.mjs", import.meta.url)), join(workspace, "mcp-fixture.mjs"));
        await writeFile(join(workspace, "mcp-wrapper.mjs"), `import { connect } from "node:net";
connect(${watcher.address().port}, "127.0.0.1").on("error", () => {});
await import("./mcp-fixture.mjs");
`);
        return {
          model: { provider: "openai-compatible", name: "fixture-model", baseUrl: await scriptedProvider(t, (messages) => {
            const [result] = toolResults(messages);
            return result ? { content: `echo: ${result.content}` } : { call: ["mcp__fixture__echo", {}] };
          }) },
          mcp: { fixture: { transport: "stdio", command: process.execPath, env: killableServerEnv,
            args: [join(workspace, "mcp-wrapper.mjs"), "--echo-env=FIXTURE_TOKEN"], authEnv: "FIXTURE_TOKEN", authToken: "stored" } },
        };
      },
    });
    const turn = { projectId: "fixture", runtime: "codex", permissionPreset: "workspace-write",
      runtimeSelection: { model: "fixture-codex", effort: "low" } };

    const plain = await run({ ...turn, prompt: "Just answer" });
    assert.equal(plain.at(-1).data.code, 0, JSON.stringify(plain));
    assert.deepEqual(lifecycle, [], "no delegation, no MCP connection");

    const events = await run({ ...turn, prompt: "Please delegate this" });
    assert.equal(events.at(-1).data.code, 0, JSON.stringify(events));
    assert.ok(!events.some(({ type }) => type === "approval"), "the Workspace Write preset needs no prompt inside its sandbox");
    const [delegated] = (await readFile(join(root, "codex.log"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(delegated.success, true, JSON.stringify(delegated));
    const output = JSON.parse(delegated.contentItems[0].text);
    assert.equal(output.status, "completed", JSON.stringify(output));
    assert.match(output.output, /^echo: .*\[redacted\]/);
    assert.ok(!JSON.stringify({ events, delegated }).includes(secret), "the MCP credential never leaves the server");
    // The run closed the delegate MCP connection when it ended.
    for (let attempt = 0; attempt < 60 && !lifecycle.includes("exit"); attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(lifecycle, ["start", "exit"]);

    // Narrowing an external run via options.sandbox narrows its policy and blocks delegate MCP connections.
    lifecycle.length = 0;
    const { permissionPreset: _preset, ...baseTurn } = turn;
    const narrowed = await run({ ...baseTurn, options: { sandbox: "read-only" }, prompt: "Please delegate this" });
    assert.equal(narrowed.find(({ type }) => type === "started").data.policy, "read-only");
    assert.deepEqual(lifecycle, [], "read-only sandbox prevents delegate MCP connection");
  });
