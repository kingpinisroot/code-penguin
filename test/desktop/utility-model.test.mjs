import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { cleanProviderSelections, startDesktop, updateModelPreferences } from "../../dist/desktop/server.mjs";
import { buildHandoff, prepareHandoff } from "../../src/desktop/handoff.ts";
import {
  generateConversationTitle, resolveUtilityTarget, sanitizeGeneratedTitle,
} from "../../src/desktop/utility-model.ts";
import { createSession, loadSession, renameSession } from "../../src/sessions/index.ts";

async function mockChatServer(t, handler) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    requests.push({ url: request.url, body });
    await handler(body, response, requests.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests };
}

test("cleanProviderSelections clears utilityModel when provider or model is removed or disabled", () => {
  const profiles = [{ id: "profile-u", label: "Fast", baseUrl: "http://127.0.0.1:1/v1", models: ["luna", "mini"] }];
  const defaults = { utilityModel: { provider: "profile-u", model: "luna", autoTitle: true, handoffSummary: true } };
  cleanProviderSelections(defaults, profiles);
  assert.deepEqual(defaults.utilityModel, { provider: "profile-u", model: "luna", autoTitle: true, handoffSummary: true });

  profiles[0].modelPreferences = { luna: { enabled: false } };
  cleanProviderSelections(defaults, profiles);
  assert.equal(defaults.utilityModel, undefined);

  defaults.utilityModel = { provider: "profile-u", model: "mini" };
  cleanProviderSelections(defaults, []);
  assert.equal(defaults.utilityModel, undefined);
});

test("sanitizeGeneratedTitle strips formatting, secrets, refusals and placeholders", () => {
  assert.equal(sanitizeGeneratedTitle('  "### Fix login redirect!"\nExtra line'), "Fix login redirect");
  assert.equal(sanitizeGeneratedTitle("Token super-secret-key leak", ["super-secret-key"]), "Token [redacted] leak");
  assert.equal(sanitizeGeneratedTitle("New chat"), undefined);
  assert.equal(sanitizeGeneratedTitle("Sorry, I cannot generate a title for that."), undefined);
  assert.equal(sanitizeGeneratedTitle("a"), undefined);
});

test("PUT /api/preferences saves, toggles, validates and clears utilityModel", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-utility-prefs-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  await writeFile(join(home, "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "luna", baseUrl: "https://models.example/v1" },
  }));
  const store = {
    providers: [{ id: "profile-fast", label: "Fast", baseUrl: "https://models.example/v1", models: ["luna", "off-model"],
      modelPreferences: { "off-model": { enabled: false } } }],
    defaults: {},
  };
  const preferences = {
    get: () => store,
    async save(update) {
      if (update.kind === "utilityModel") {
        if (!update.provider) delete store.defaults.utilityModel;
        else store.defaults.utilityModel = {
          provider: update.provider, model: update.model,
          autoTitle: update.autoTitle !== false, handoffSummary: update.handoffSummary !== false,
        };
      } else if (update.kind === "providerModelSettings") {
        const profile = store.providers.find(({ id }) => id === update.id);
        profile.modelPreferences = updateModelPreferences(profile, update);
        cleanProviderSelections(store.defaults, store.providers);
      }
    },
    key: async () => undefined,
    keyStorage: () => false,
    mcpAuthToken: async () => undefined,
  };
  const { url, server } = await startDesktop({ cwd: workspace, preferences });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const put = (body) => fetch(`${origin}/api/preferences`, { method: "PUT", headers, body: JSON.stringify(body) });

  let res = await put({ kind: "utilityModel", provider: "profile-fast", model: "off-model" });
  assert.equal(res.status, 409);

  res = await put({ kind: "utilityModel", provider: "profile-fast", model: "luna", autoTitle: "yes" });
  assert.equal(res.status, 400);

  res = await put({ kind: "utilityModel", provider: "profile-fast", model: "luna", autoTitle: true, handoffSummary: false });
  assert.equal(res.status, 200);
  const saved = await res.json();
  assert.equal(saved.saved, true);
  assert.equal(saved.appliesFrom, undefined);
  assert.deepEqual(store.defaults.utilityModel, { provider: "profile-fast", model: "luna", autoTitle: true, handoffSummary: false });

  // Disabling the selected utility model clears it and reports clearedUtilityModel.
  res = await put({ kind: "providerModelSettings", id: "profile-fast", model: "luna", enabled: false });
  assert.equal(res.status, 200);
  const disabled = await res.json();
  assert.equal(disabled.selectionChanges?.clearedUtilityModel, true);
  assert.equal(store.defaults.utilityModel, undefined);

  // Clearing with an empty provider succeeds without model validation.
  res = await put({ kind: "utilityModel", provider: "", model: "" });
  assert.equal(res.status, 200);
});

test("utility model generates scrubbed titles, summarizes handoffs and falls back on errors", async (t) => {
  let mode = "title";
  const provider = await mockChatServer(t, async (_body, response) => {
    if (mode === "error") {
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "boom" } }));
      return;
    }
    const content = mode === "title"
      ? '"Fix billing webhook secret-value-123"'
      : mode === "summary"
        ? JSON.stringify({ taskSummary: "Fix webhook signature verification.", currentState: "Signature helper updated; tests pending." })
        : "not valid json";
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content }, finish_reason: "stop" }],
    }));
  });
  const prefs = {
    providers: [{ id: "profile-u", label: "Fast", baseUrl: provider.url, models: ["luna"] }],
    defaults: { utilityModel: { provider: "profile-u", model: "luna", autoTitle: true, handoffSummary: true } },
  };
  const titleTarget = resolveUtilityTarget(prefs, async () => undefined, "autoTitle");
  assert.ok(titleTarget);
  const title = await generateConversationTitle({
    ...titleTarget, prompt: "Fix billing webhook with token secret-value-123", secrets: ["secret-value-123"],
  });
  assert.equal(title, "Fix billing webhook [redacted]");
  assert.doesNotMatch(JSON.stringify(provider.requests[0].body), /secret-value-123/);

  const events = [
    { type: "user", role: "user", content: "Fix webhook signature checks" },
    { type: "assistant", role: "assistant", content: "Decision: verify raw request body." },
  ];
  mode = "summary";
  const handoff = await prepareHandoff({
    events, title: "Webhook work", utility: resolveUtilityTarget(prefs, async () => undefined, "handoffSummary"),
  });
  assert.match(handoff, /Goal\nNone recorded\./);
  assert.match(handoff, /Conversation title\nWebhook work/);
  assert.match(handoff, /Task summary\nFix webhook signature verification\./);
  assert.match(handoff, /Current state\nSignature helper updated; tests pending\./);

  // Invalid JSON and server errors fall back deterministically without throwing.
  mode = "invalid-json";
  const fallbackInvalid = await prepareHandoff({
    events, title: "Webhook work", utility: resolveUtilityTarget(prefs, async () => undefined, "handoffSummary"),
  });
  assert.equal(fallbackInvalid, buildHandoff(events, [], { title: "Webhook work" }));

  mode = "error";
  assert.equal(await generateConversationTitle({ ...titleTarget, prompt: "Hello world" }), undefined);

  // Toggling handoffSummary off disables resolution for that purpose.
  prefs.defaults.utilityModel.handoffSummary = false;
  assert.equal(resolveUtilityTarget(prefs, async () => undefined, "handoffSummary"), undefined);
});

test("renameSession protects user-chosen titles from auto updates and PATCH rejects source=auto", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-title-source-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const session = await createSession({ workspace, model: "gpt-test", penguinHome: home, title: "New chat" });
  assert.equal(session.titleSource, "default");
  assert.equal(await renameSession(session, "Auto Name", { source: "auto", onlyIfNotUser: true }), true);
  assert.equal((await loadSession({ id: session.id, penguinHome: home })).titleSource, "auto");
  assert.equal(await renameSession(session, "My Custom Name", { source: "user" }), true);
  assert.equal(await renameSession(session, "Should Not Overwrite", { source: "auto", onlyIfNotUser: true }), false);
  const reloaded = await loadSession({ id: session.id, penguinHome: home });
  assert.equal(reloaded.title, "My Custom Name");
  assert.equal(reloaded.titleSource, "user");

  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const bad = await fetch(`${origin}/api/sessions/${session.id}`, {
    method: "PATCH", headers, body: JSON.stringify({ title: "Spoof", source: "auto" }),
  });
  assert.equal(bad.status, 400);
});

test("POST /api/run auto-titles a new chat in the background without blocking the main run", async (t) => {
  let releaseTitle;
  const titleGate = new Promise((resolve) => { releaseTitle = resolve; });
  let titleRequested = false;
  const mainProvider = await mockChatServer(t, async (_body, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: "All set." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }));
  });
  const utilityProvider = await mockChatServer(t, async (_body, response) => {
    titleRequested = true;
    await titleGate;
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: "Fix webhook retries" }, finish_reason: "stop" }],
    }));
  });
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-autotitle-run-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  const store = {
    providers: [
      { id: "profile-main", label: "Main", baseUrl: mainProvider.url, models: ["main-m"] },
      { id: "profile-util", label: "Luna", baseUrl: utilityProvider.url, models: ["luna"] },
    ],
    defaults: {
      provider: "profile-main",
      model: "main-m",
      utilityModel: { provider: "profile-util", model: "luna", autoTitle: true, handoffSummary: true },
    },
  };
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => store,
      save: async () => undefined,
      key: async () => undefined,
      keyStorage: () => false,
      mcpAuthToken: async () => undefined,
    },
  });
  t.after(async () => {
    releaseTitle();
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
    body: JSON.stringify({
      prompt: "Please help me fix webhook retries when Stripe sends duplicate events",
      runtime: "penguin",
      options: { provider: "profile-main", model: "main-m" },
    }),
  });
  assert.equal(res.status, 200);
  // The main run completes immediately even while the utility title provider is still blocked.
  const events = (await res.text()).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const sessionId = events.find((event) => event.type === "session")?.data;
  const finished = events.find((event) => event.type === "finished");
  assert.ok(sessionId);
  assert.equal(finished?.data?.code, 0);
  assert.equal(titleRequested, true);

  // Release the utility provider and wait for the background rename to land on disk.
  releaseTitle();
  let updated;
  for (let i = 0; i < 100; i++) {
    const loaded = await loadSession({ id: sessionId, penguinHome: home });
    if (loaded.titleSource === "auto") { updated = loaded; break; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(updated, "expected background auto-title to persist");
  assert.equal(updated.title, "Fix webhook retries");
  assert.equal(updated.titleSource, "auto");
});
