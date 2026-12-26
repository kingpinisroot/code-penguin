import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { prepareRuntimeMcp } from "../../src/desktop/runtime-mcp.ts";
import { createIntegrations } from "../../src/desktop/server-integrations.ts";
import { TurnCheckpointRecorder } from "../../src/desktop/turn-checkpoints-recorder.ts";

test("TurnCheckpointRecorder calls onSaveError once per turn on write failure and completes the run", async (t) => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "penguin-cp-err-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, "a.txt"), "before\n");
  await writeFile(join(workspace, "b.txt"), "before\n");

  const errors = [];
  const recorder = new TurnCheckpointRecorder({
    workspace,
    isDenied: () => false,
    sessionId: () => "session-1",
    onSaveError: (turnId, error) => errors.push({ turnId, message: error.message }),
    store: {
      open: () => "cp-turn-1",
      save: async () => { throw new Error("ENOSPC"); },
      remove: async () => undefined,
      close: async () => undefined,
      prune: async () => undefined,
    },
  });
  const runtime = recorder.observe({
    id: "penguin",
    label: "Penguin",
    session: "local",
    run: async (turn) => {
      turn.onEvent({ type: "message", eventIndex: 0, event: { type: "user", role: "user", content: "edit files", timestamp: new Date().toISOString() } });
      turn.onEvent({ type: "tool_prepare", id: "c1", name: "editFile", args: { path: "a.txt" } });
      turn.onEvent({ type: "activity", id: "c1", name: "editFile", status: "running", nativeEvent: { type: "tool_start", data: { id: "c1", name: "editFile", args: { path: "a.txt" } } } });
      await writeFile(join(workspace, "a.txt"), "after\n");
      turn.onEvent({ type: "activity", id: "c1", name: "editFile", status: "completed", nativeEvent: { type: "tool_end", data: { id: "c1", name: "editFile", result: { ok: true } } } });
      turn.onEvent({ type: "tool_prepare", id: "c2", name: "editFile", args: { path: "b.txt" } });
      turn.onEvent({ type: "activity", id: "c2", name: "editFile", status: "running", nativeEvent: { type: "tool_start", data: { id: "c2", name: "editFile", args: { path: "b.txt" } } } });
      await writeFile(join(workspace, "b.txt"), "after\n");
      turn.onEvent({ type: "activity", id: "c2", name: "editFile", status: "completed", nativeEvent: { type: "tool_end", data: { id: "c2", name: "editFile", result: { ok: true } } } });
      return { state: "completed", code: 0 };
    },
  });
  const result = await runtime.run({ onEvent: () => undefined, approve: async () => true });
  assert.equal(result.state, "completed");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /ENOSPC/);
});

test("prepareRuntimeMcp disables OAuth-only local server and passes oauthError reason", async () => {
  const notices = [];
  const prepared = await prepareRuntimeMcp(
    { id: "penguin", mcp: "local" },
    new Set(["mcp:docs"]),
    { docs: { transport: "http", url: "https://mcp.example/v1", oauth: {} } },
    {
      oauth: async () => undefined,
      oauthError: (name) => name === "docs" ? "Refreshed OAuth token could not be saved." : undefined,
      unavailable: (name, reason) => notices.push({ name, reason }),
    },
  );
  assert.equal(prepared.local.docs.disabled, true);
  assert.deepEqual(notices, [{ name: "docs", reason: "Refreshed OAuth token could not be saved." }]);
});

test("createIntegrations surfaces OAuth save failures in runtimeMcp and mcpCredentialState", async (t) => {
  const tokenServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      access_token: "fresh-token", refresh_token: "fresh-refresh", expires_in: 3600,
    }));
  });
  tokenServer.listen(0, "127.0.0.1");
  await once(tokenServer, "listening");
  t.after(() => new Promise((resolve) => { tokenServer.closeAllConnections(); tokenServer.close(resolve); }));
  const tokenEndpoint = `http://127.0.0.1:${tokenServer.address().port}/token`;
  const resource = "https://mcp.example/api";

  const integrations = createIntegrations({
    settings: {
      preferences: {
        get: () => ({}),
        save: async () => undefined,
        key: async () => undefined,
        keyStorage: () => false,
        mcpAuthToken: async () => undefined,
        mcpOAuth: async () => ({
          resource,
          tokenEndpoint,
          clientId: "client-1",
          accessToken: "expired-token",
          refreshToken: "refresh-1",
          expiresAt: Date.now() - 60_000,
        }),
        saveMcpOAuth: async () => { throw new Error("keyring locked"); },
      },
    },
    penguinHome: "/tmp/unused",
    pluginRegistry: { list: async () => [] },
    settingsTrusted: async () => false,
    hooksFor: async () => [],
    skillActivation: async () => undefined,
    chatConfig: async () => ({}),
  });

  const notices = [];
  const prepared = await integrations.runtimeMcp(
    { id: "penguin", label: "Penguin", mcp: "local" },
    new Set(["mcp:docs"]),
    "/work",
    { docs: { transport: "http", url: resource, oauth: {} } },
    (name, reason) => notices.push({ name, reason }),
  );
  assert.equal(prepared.local.docs.disabled, true);
  assert.equal(notices.length, 1);
  assert.match(notices[0].reason, /could not be saved/i);

  const state = await integrations.mcpCredentialState(
    { mcpServers: { docs: { transport: "http", url: resource, oauth: {} } } },
    "/work",
    {},
  );
  assert.equal(state.oauthInfo.get("docs"), "unavailable");
  assert.equal(state.setup.get("docs"), "credential-store-unavailable");
});

test("pre-ack native 401 emits classified key error event and outcome", async (t) => {
  const provider = createServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({
      error: { message: "Incorrect API key provided." },
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise((resolve) => { provider.closeAllConnections(); provider.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;

  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-pre-ack-401-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  const store = {
    providers: [{ id: "profile-bad", label: "FreeLLM", baseUrl, models: ["model-x"], hasKey: true }],
    defaults: { provider: "profile-bad", model: "model-x" },
  };
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => store,
      save: async () => undefined,
      key: async () => "invalid-key-value",
      keyStorage: () => true,
      mcpAuthToken: async () => undefined,
    },
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const res = await fetch(`${origin}/api/run`, {
    method: "POST", headers,
    body: JSON.stringify({ prompt: "hello", runtime: "penguin", options: { provider: "profile-bad", model: "model-x" } }),
  });
  assert.equal(res.status, 200);
  const events = (await res.text()).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const errorEvent = events.find((event) => event.type === "error");
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished);
  assert.equal(finished.data.end?.failure?.kind, "key");
  assert.ok(errorEvent && typeof errorEvent.data === "string" && errorEvent.data.length > 0);
  assert.match(errorEvent.data, /API key/i);
  assert.doesNotMatch(errorEvent.data, /invalid-key-value/);
});
