import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { cleanProviderSelections, startDesktop, updateModelPreferences, updateProviderProfile } from "../../dist/desktop/server.mjs";

/** OpenAI-compatible provider that answers once and reports token usage. */
async function usageProvider(t) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: "Done." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests };
}

/** A desktop host over an in-memory preference store that applies updates like the Electron store. */
async function desktopFixture(t, { profiles, defaults, config = {} }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-model-prefs-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  await writeFile(join(home, "penguin.json"), JSON.stringify({
    version: 1,
    model: { provider: "openai-compatible", name: "m-a", baseUrl: "https://models.example/v1", ...config.model },
    ...(config.cost ? { cost: config.cost } : {}),
  }));
  const store = { providers: structuredClone(profiles), defaults: structuredClone(defaults) };
  const preferences = {
    get: () => store,
    async save(update) {
      if (update.kind === "providerModelSettings") {
        const profile = store.providers.find(({ id }) => id === update.id);
        if (!profile) throw new Error("Choose a saved provider.");
        profile.modelPreferences = updateModelPreferences(profile, update);
        cleanProviderSelections(store.defaults, store.providers);
      } else if (update.kind === "defaults") {
        store.defaults = { ...store.defaults, provider: update.provider,
          model: update.provider ? update.model : "" };
      } else if (update.kind === "providerFallbacks") {
        store.defaults = { ...store.defaults, fallbacks: update.fallbacks };
      } else if (update.kind === "provider") {
        const index = store.providers.findIndex(({ id }) => id === update.id);
        const next = updateProviderProfile(update, store.providers[index],
          { encrypt: (key) => key, decrypt: (encrypted) => encrypted });
        if (index >= 0) store.providers[index] = next;
        else store.providers.push(next);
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
  async function request(path, method = "GET", body) {
    const response = await fetch(origin + path, { method, headers,
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    const data = text && /json/.test(response.headers.get("content-type") ?? "") ? JSON.parse(text) : text;
    return { status: response.status, body: data };
  }
  async function expect(path, method = "GET", body, status = 200) {
    const result = await request(path, method, body);
    assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.body)}`);
    return result.body;
  }
  /** POST a streaming endpoint and collect its NDJSON events. */
  async function stream(path, body) {
    const response = await fetch(origin + path, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
    const events = [];
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) if (line.trim()) events.push(JSON.parse(line));
    }
    return events;
  }
  return { store, request, expect, stream, workspace };
}

const reasoning = (levels, extra = {}) => ({ control: "reasoning_effort", levels, reasoningSupported: true, ...extra });

test("bootstrap and runtime model lists omit disabled models unless includeDisabled is true", async (t) => {
  const profile = { id: "profile-a", label: "A", baseUrl: "https://models.example/v1", models: ["m-a", "m-b", "m-c"],
    modelPreferences: {
      "m-a": { name: "A", enabled: false, pricing: { currency: "USD", input: 3, output: 15 },
        discovered: { reasoning: reasoning(["none", "low", "high"], { toggle: true }) }, reasoningDefault: "high" },
      "m-b": { name: "B" },
      "m-c": { name: "C", enabled: false },
    } };
  const { expect } = await desktopFixture(t, { profiles: [profile],
    defaults: { provider: "profile-a", model: "m-a", fallbacks: [{ provider: "profile-a", model: "m-c" }] },
    config: { cost: { prices: { "openai-compatible/m-b": { currency: "USD", inputPerMillion: 2, outputPerMillion: 8 } } } } });

  const boot = await expect("/api/bootstrap");
  const offered = boot.preferences.providers.find(({ id }) => id === "profile-a");
  assert.deepEqual(offered.models, ["m-b"]);
  assert.deepEqual(offered.disabledModels, ["m-a", "m-c"]);
  assert.deepEqual(Object.keys(offered.modelDetails), ["m-b"]);
  assert.equal(offered.modelDetails["m-b"].status, "active");
  assert.equal("reason" in offered.modelDetails["m-b"], false);
  assert.equal(offered.modelDetails["m-b"].pricingSource, "config");
  assert.deepEqual([boot.preferences.defaults.provider, boot.preferences.defaults.model, boot.preferences.defaults.fallbacks],
    ["profile-a", "m-b", []]);
  assert.deepEqual([boot.model.providerId, boot.model.requested], ["profile-a", "m-b"]);

  const all = await expect("/api/bootstrap?includeDisabled=true");
  const complete = all.preferences.providers.find(({ id }) => id === "profile-a");
  assert.deepEqual(complete.models, ["m-a", "m-b", "m-c"]);
  assert.deepEqual(complete.disabledModels, ["m-a", "m-c"]);
  assert.deepEqual(Object.keys(complete.modelDetails), ["m-a", "m-b", "m-c"]);
  assert.deepEqual([complete.modelDetails["m-a"].status, complete.modelDetails["m-a"].reason], ["off", "disabled"]);
  assert.deepEqual(complete.modelDetails["m-a"].pricing, { currency: "USD", input: 3, output: 15 });
  assert.equal(complete.modelDetails["m-a"].pricingSource, "model");
  assert.deepEqual(complete.modelDetails["m-a"].reasoning, { supported: true, default: "high",
    modes: ["default", "none", "low", "high"], toggle: { off: "none", on: "high" }, source: "discovered" });

  const runtime = await expect("/api/runtimes/penguin/models");
  assert.deepEqual(runtime.models.map(({ id }) => id), ["m-b"]);
  assert.equal(runtime.models[0].defaultModel, true);
  assert.equal(runtime.models[0].pricingSource, "config");
  const runtimeAll = await expect("/api/runtimes/penguin/models?includeDisabled=true");
  assert.deepEqual(runtimeAll.models.map(({ id }) => id), ["m-a", "m-b", "m-c"]);
  const runtimeA = runtimeAll.models.find(({ id }) => id === "m-a");
  assert.deepEqual([runtimeA.enabled, runtimeA.status, runtimeA.reason], [false, "off", "disabled"]);
  assert.equal(runtimeA.defaultModel, false);
  assert.deepEqual(runtimeA.reasoning.toggle, { off: "none", on: "high" });
});

test("reasoning reports the model default, resolved source, metadata and a disabled model", async (t) => {
  const profile = { id: "profile-r", label: "Reasoning", baseUrl: "https://models.example/v1", models: ["r-a", "r-b", "r-c"],
    modelPreferences: {
      "r-a": { discovered: { reasoning: reasoning(["none", "low", "high"], { toggle: true }) }, reasoningDefault: "high" },
      "r-b": { reasoning: { control: "reasoning_effort", levels: ["low", "high"] } },
      "r-c": {},
    } };
  const { expect } = await desktopFixture(t, { profiles: [profile], defaults: { provider: "profile-r", model: "r-b" },
    config: { model: { reasoning: "low" } } });

  const a = await expect("/api/reasoning?provider=profile-r&model=r-a");
  assert.deepEqual([a.modelDefault, a.resolved, a.resolvedFrom, a.disabledModel], ["high", "high", "model", null]);
  assert.equal(a.metadata.default, "high");
  assert.equal(a.metadata.source, "discovered");
  const b = await expect("/api/reasoning?provider=profile-r&model=r-b");
  assert.deepEqual([b.modelDefault, b.resolved, b.resolvedFrom], ["default", "low", "config"]);
  assert.deepEqual(b.metadata.modes, ["default", "low", "high"]);
  assert.equal(b.metadata.source, "configured");
  const c = await expect("/api/reasoning?provider=profile-r&model=r-c");
  assert.deepEqual([c.modelDefault, c.resolved, c.resolvedFrom], ["default", "default", "provider"]);
  assert.equal(c.metadata.source, "unknown");

  const boot = await expect("/api/bootstrap");
  const session = await expect("/api/sessions", "POST", { projectId: boot.projectId, title: "Reasoning chat" }, 201);
  const patched = await expect(`/api/reasoning?session=${session.id}&provider=profile-r&model=r-b`, "PATCH", { reasoning: "high" });
  assert.deepEqual([patched.selected, patched.resolved, patched.resolvedFrom], ["high", "high", "chat"]);
  assert.equal((await expect(`/api/reasoning?session=${session.id}&provider=profile-r&model=r-b`)).resolvedFrom, "chat");
  // A chat set to `default` uses the model's own default.
  const auto = await expect(`/api/reasoning?session=${session.id}&provider=profile-r&model=r-a`, "PATCH", { reasoning: "default" });
  assert.deepEqual([auto.selected, auto.resolved, auto.resolvedFrom], ["default", "high", "model"]);
  await expect(`/api/reasoning?session=${session.id}&provider=profile-r&model=r-b`, "PATCH", { reasoning: "max" }, 400);
  await expect("/api/reasoning?provider=profile-r&model=r-b", "PATCH", { reasoning: "high" }, 400);

  await expect("/api/preferences", "PUT", { kind: "providerModelSettings", id: "profile-r", model: "r-c",
    partial: true, enabled: false });
  const disabled = await expect("/api/reasoning?provider=profile-r&model=r-c");
  assert.deepEqual(disabled.disabledModel, { enabled: false, status: "off", reason: "disabled",
    provider: "profile-r", model: "r-c", fallback: { provider: "profile-r", model: "r-b", displayName: "R B" } });
});

test("a chat keeps a disabled model and reports the model to switch to", async (t) => {
  const profile = { id: "profile-s", label: "Saved", baseUrl: "https://models.example/v1", models: ["s-a", "s-b"] };
  const { expect } = await desktopFixture(t, { profiles: [profile], defaults: { provider: "profile-s", model: "s-b" } });
  const boot = await expect("/api/bootstrap");
  const session = await expect("/api/sessions", "POST", { projectId: boot.projectId, title: "Kept chat" }, 201);
  await expect(`/api/sessions/${session.id}/model-selection`, "PATCH", { provider: "profile-s", model: "s-a" });
  await expect("/api/preferences", "PUT", { kind: "providerModelSettings", id: "profile-s", model: "s-a",
    partial: true, enabled: false });
  const saved = await expect(`/api/sessions/${session.id}`);
  assert.deepEqual(saved.settings.model, { provider: "profile-s", model: "s-a" });
  assert.deepEqual(saved.disabledModel, { enabled: false, status: "off", reason: "disabled",
    provider: "profile-s", model: "s-a", fallback: { provider: "profile-s", model: "s-b", displayName: "S B" } });
  // Saving the chat's own model again is not a new choice; another chat cannot pick it.
  await expect(`/api/sessions/${session.id}/model-selection`, "PATCH", { provider: "profile-s", model: "s-a" });
  const other = await expect("/api/sessions", "POST", { projectId: boot.projectId, title: "Other chat" }, 201);
  assert.equal("disabledModel" in await expect(`/api/sessions/${other.id}`), false);
  const refused = await expect(`/api/sessions/${other.id}/model-selection`, "PATCH", { provider: "profile-s", model: "s-a" }, 409);
  assert.equal(refused.code, "model_disabled");
  assert.deepEqual(refused.details, { provider: "profile-s", model: "s-a" });
  const unknown = await expect(`/api/sessions/${other.id}/model-selection`, "PATCH", { provider: "profile-s", model: "missing" }, 400);
  assert.notEqual(unknown.code, "model_disabled");
});

test("preferences changes report the default and fallbacks they had to change", async (t) => {
  const profile = { id: "profile-c", label: "Changes", baseUrl: "https://models.example/v1", models: ["c-a", "c-b", "c-c"] };
  const { expect } = await desktopFixture(t, { profiles: [profile],
    defaults: { provider: "profile-c", model: "c-a", fallbacks: [{ provider: "profile-c", model: "c-b" }] } });
  const removed = await expect("/api/preferences", "PUT", { kind: "providerModelSettings", id: "profile-c",
    model: "c-b", partial: true, enabled: false });
  assert.deepEqual(removed.selectionChanges, { removedFallbacks: [{ provider: "profile-c", model: "c-b" }] });
  assert.equal(removed.saved, true);
  await expect("/api/preferences", "PUT", { kind: "providerModelSettings", id: "profile-c", model: "c-b", partial: true, enabled: true });
  await expect("/api/preferences", "PUT", { kind: "providerFallbacks", fallbacks: [{ provider: "profile-c", model: "c-b" }] });
  const moved = await expect("/api/preferences", "PUT", { kind: "providerModelSettings", id: "profile-c",
    model: "c-a", partial: true, enabled: false });
  assert.deepEqual(moved.selectionChanges, { default: {
    from: { provider: "profile-c", model: "c-a" }, to: { provider: "profile-c", model: "c-b" } } });
  const untouched = await expect("/api/preferences", "PUT", { kind: "providerModelSettings", id: "profile-c",
    model: "c-c", partial: true, enabled: false });
  assert.equal("selectionChanges" in untouched, false);

  const single = await desktopFixture(t, { profiles: [{ id: "profile-one", label: "One", baseUrl: "https://models.example/v1",
    models: ["only"] }], defaults: { provider: "profile-one", model: "only" } });
  const dropped = await single.expect("/api/preferences", "PUT", { kind: "providerModelSettings", id: "profile-one",
    model: "only", partial: true, enabled: false });
  assert.deepEqual(dropped.selectionChanges, { default: {
    from: { provider: "profile-one", model: "only" }, to: null } });
});

test("choosing a disabled model is a 409 while other routes keep a generic 400", async (t) => {
  const profile = { id: "profile-d", label: "Distinct", baseUrl: "https://models.example/v1", models: ["d-a", "d-b"],
    modelPreferences: { "d-a": { enabled: false } } };
  const { expect } = await desktopFixture(t, { profiles: [profile], defaults: { provider: "profile-d", model: "d-b" } });
  const defaults = await expect("/api/preferences", "PUT", { kind: "defaults", provider: "profile-d", model: "d-a" }, 409);
  assert.equal(defaults.code, "model_disabled");
  const fallback = await expect("/api/preferences", "PUT", {
    kind: "providerFallbacks", fallbacks: [{ provider: "profile-d", model: "d-a" }] }, 409);
  assert.equal(fallback.code, "model_disabled");

  const boot = await expect("/api/bootstrap");
  const session = await expect("/api/sessions", "POST", { projectId: boot.projectId, title: "Run chat" }, 201);
  // The /model command only checks the offered list, so it answers with the generic error.
  const command = await expect("/api/run", "POST", { prompt: "/model profile-d d-a", session: session.id }, 400);
  assert.notEqual(command.code, "model_disabled");
  const options = await expect("/api/run", "POST", { prompt: "hello", session: session.id,
    options: { provider: "profile-d", model: "d-a" } }, 409);
  assert.equal(options.code, "model_disabled");
  assert.deepEqual(options.details, { provider: "profile-d", model: "d-a" });
  const unknown = await expect("/api/run", "POST", { prompt: "hello", session: session.id,
    options: { provider: "profile-d", model: "missing" } }, 400);
  assert.notEqual(unknown.code, "model_disabled");
});

/** Run one turn against a usage-reporting provider and return the run's telemetry. */
async function runTelemetry(t, { pricing, configPrices }) {
  const provider = await usageProvider(t);
  const profile = { id: "profile-cost", label: "Cost", baseUrl: provider.url, models: ["fixture"],
    ...(pricing ? { modelPreferences: { fixture: { pricing } } } : {}) };
  const { expect, stream } = await desktopFixture(t, { profiles: [profile],
    defaults: { provider: "profile-cost", model: "fixture" },
    config: { model: { baseUrl: provider.url }, ...(configPrices ? { cost: { prices: configPrices } } : {}) } });
  const boot = await expect("/api/bootstrap");
  const session = await expect("/api/sessions", "POST", { projectId: boot.projectId, title: "Cost" }, 201);
  const events = await stream("/api/run", { prompt: "price this", session: session.id });
  const started = events.find(({ type }) => type === "started").data;
  return (await expect(`/api/runs/${started.id}`)).run.telemetry;
}

test("run telemetry uses a model's saved price before cost.prices", async (t) => {
  const telemetry = await runTelemetry(t, { pricing: { currency: "EUR", input: 1, output: 2 },
    configPrices: { fixture: { currency: "USD", inputPerMillion: 100, outputPerMillion: 200 } } });
  assert.equal(telemetry.cost.currency, "EUR");
  assert.equal(telemetry.cost.amount, 0.00002);
  assert.equal(telemetry.cost.priceSource, "user-config");
});

test("run telemetry falls back to cost.prices and invents no price", async (t) => {
  const configured = await runTelemetry(t, { configPrices: {
    fixture: { currency: "USD", inputPerMillion: 100, outputPerMillion: 200 } } });
  assert.equal(configured.cost.currency, "USD");
  assert.equal(configured.cost.amount, 0.002);
  const unpriced = await runTelemetry(t, {});
  assert.equal(unpriced.responses, 1);
  assert.equal("cost" in unpriced, false);
});
