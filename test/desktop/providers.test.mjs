import assert from "node:assert/strict";
import { test } from "node:test";
import { reasoningStatus } from "../../src/llm/reasoning.ts";
import { desktopModelName, modelPreference } from "../../src/llm/model-names.ts";
import { desktopReasoningOptions, desktopReasoningSource, desktopTarget, migrateProviderPreferences, refreshProviderModelList, updateModelPreferences, updateProviderProfile } from "../../src/desktop/providers.ts";

test("provider migration keeps endpoint identities, encrypted keys, and real model selections", () => {
  const prefs = {
    providers: [
      { id: "profile-old", label: "Offline", kind: "mock", models: ["mock"] },
      { id: "profile-one", label: "Local gateway", kind: "ollama", baseUrl: "", models: ["catalog-model"], manualModels: ["local-model"] },
      { id: "profile-two", label: "Messages proxy", kind: "anthropic", baseUrl: "https://proxy.example/anthropic/v1/",
        models: ["claude-local"], encrypted: "ciphertext", modelDiscovery: "discovered" },
    ],
    defaults: { provider: "profile-old", model: "mock", permission: "plan", fallbacks: [
      { provider: "profile-old", model: "mock" }, { provider: "profile-two", model: "claude-local" },
    ] },
  };
  assert.equal(migrateProviderPreferences(prefs, { PENGUIN_OLLAMA_BASE_URL: "http://localhost:3000/v1" }), true);
  assert.deepEqual(prefs, {
    providers: [
      { id: "profile-one", label: "Local gateway", baseUrl: "http://localhost:3000/v1", models: ["catalog-model", "local-model"],
        adapter: "ollama", legacyProvider: "ollama" },
      { id: "profile-two", label: "Messages proxy", baseUrl: "https://proxy.example/anthropic/v1", models: ["claude-local"],
        adapter: "anthropic", encrypted: "ciphertext" },
    ],
    defaults: { permission: "plan", fallbacks: [{ provider: "profile-two", model: "claude-local" }] },
  });
  assert.equal(migrateProviderPreferences(prefs), false);
});

test("generic profiles use their own credentials and wire adapters and fail with redacted HTTP errors", async (t) => {
  const secrets = new Map();
  const credentials = {
    encrypt: (key) => { const id = "ciphertext-" + secrets.size; secrets.set(id, key); return id; },
    decrypt: (id) => secrets.get(id),
  };
  const chat = { messages: [{ role: "user", content: "Hello" }] };
  const first = { id: "profile-one", label: "Gateway", baseUrl: "https://one.example/v1/chat/completions",
    models: "model-a\nmodel-b, model-a", key: "fixture-first-credential" };
  const one = updateProviderProfile(first, undefined, credentials);
  assert.deepEqual(one.models, ["model-a", "model-b"]);
  assert.doesNotMatch(JSON.stringify(one), /fixture-first-credential/);
  const two = updateProviderProfile({ ...first, id: "profile-two", baseUrl: "https://two.example/api/v1/messages",
    models: "messages-model", key: "fixture-second-credential" }, undefined, credentials);
  const retry = updateProviderProfile({ ...first, label: "Updated", key: "" }, one, credentials);
  assert.equal(retry.encrypted, one.encrypted);
  const moved = updateProviderProfile({ ...first, baseUrl: "https://new.example/v1", key: "" }, one, credentials);
  assert.equal(moved.encrypted, undefined);
  assert.equal(updateProviderProfile({ ...first, clearKey: true, key: "" }, one, credentials).encrypted, undefined);
  assert.throws(() => updateProviderProfile({ ...first, models: "" }, one, credentials), /one or more/);
  assert.throws(() => updateProviderProfile({ ...first, baseUrl: "https://name:secret@one.example/v1" }, one, credentials), /without credentials/);
  assert.throws(() => updateProviderProfile({ ...first, label: first.key, key: "" }, one, credentials), /Keep the API key out/);

  const observed = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const headers = new Headers(request.headers);
    observed.push([String(url), headers.get("authorization"), headers.get("x-api-key"), JSON.parse(request.body).model]);
    if (String(url).endsWith("/messages")) return Response.json({ content: [{ type: "text", text: "Messages answer." }] });
    if (String(url).includes("new.example")) return new Response("Unauthorized", { status: 401 });
    if (JSON.parse(request.body).model === "model-b") return new Response("Echo: " + first.key, { status: 401 });
    return Response.json({ choices: [{ message: { content: "Chat Completions answer." } }] });
  });
  const targets = new Map([one, two].map(({ id, encrypted }) => [id, encrypted]));
  const key = async (id) => credentials.decrypt(targets.get(id));
  assert.equal((await (await desktopTarget(one, "model-a", key).resolve()).provider.chat(chat)).content, "Chat Completions answer.");
  assert.equal((await (await desktopTarget(two, undefined, key).resolve()).provider.chat(chat)).content, "Messages answer.");
  const unauthorized = await desktopTarget(one, "model-b", key).resolve();
  await assert.rejects(unauthorized.provider.chat(chat), (error) => /HTTP 401/.test(error.message) && !error.message.includes(first.key));
  const noCredential = await desktopTarget(moved).resolve();
  await assert.rejects(noCredential.provider.chat(chat), /HTTP 401/);
  assert.deepEqual(observed, [
    [first.baseUrl, "Bearer " + first.key, null, "model-a"],
    [two.baseUrl, null, "fixture-second-credential", "messages-model"],
    [first.baseUrl, "Bearer " + first.key, null, "model-b"],
    ["https://new.example/v1/chat/completions", null, null, "model-a"],
  ]);
});

test("model catalogs and manual effort settings drive requests without changing model IDs or credentials", async (t) => {
  const observed = [];
  const id = "labs/gateway-model-1.4";
  const messages = "messages-model";
  const plain = "plain-model";
  const key = "test-key-not-for-renderer";
  const profiles = [
    { id: "profile-gateway", label: "Gateway", baseUrl: "https://gateway.local/v1",
      models: [id, plain], encrypted: "ciphertext", hasKey: true },
    { id: "profile-messages", label: "Messages", baseUrl: "https://messages.local/v1/messages",
      models: [messages] },
  ];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === "/v1/models") {
      const data = parsedUrl.hostname === "messages.local" ? [
        { id: messages, display_name: "Messages Display", capabilities: { effort: { supported: true,
          low: { supported: true }, high: { supported: false }, max: { supported: true } } } },
      ] : [
        { id, name: "Gateway Display", context_length: 200000, supported_parameters: ["reasoning"], supported_reasoning_efforts: ["minimal", "high", "unknown"] },
        { id: plain, name: key, supported_parameters: ["reasoning_effort"] },
        { id: "grok-fast-fixture", capabilities: { thinking: { supported: true }, effort: { supported: false } } },
        { id: "text-only", capabilities: { thinking: { supported: false } } },
      ];
      return Response.json({ data });
    }
    const body = JSON.parse(request.body);
    observed.push(body);
    return parsedUrl.hostname === "messages.local"
      ? Response.json({ content: [{ type: "text", text: "OK" }] })
      : Response.json({ choices: [{ message: { content: "OK" } }] });
  });
  const credential = async (profile) => profile === profiles[0].id ? key : "messages-fixture-key";
  for (const profile of profiles) Object.assign(profile, await refreshProviderModelList(profile, credential));
  const [gateway, anthropic] = profiles;
  assert.equal(desktopModelName(gateway, id), "Gateway Display");
  assert.equal(desktopModelName(gateway, plain), "Plain Model");
  assert.equal(desktopModelName(anthropic, messages), "Messages Display");
  assert.equal(modelPreference(gateway, id)?.discovered?.contextWindow, 200000);
  assert.equal(desktopReasoningSource(gateway, id), "advertised");
  assert.equal(desktopReasoningSource(gateway, "grok-unknown"), "heuristic");
  for (const [model, supportsReasoning] of [["grok-fast-fixture", true], ["text-only", false]]) {
    const status = reasoningStatus("openai-compatible", model, "high", desktopReasoningOptions(gateway, model));
    assert.deepEqual(status.modes, ["default"]);
    assert.equal(status.reasoningSupported, supportsReasoning);
    assert.equal(status.effective, "default");
  }
  assert.deepEqual(reasoningStatus("openai-compatible", "grok-unknown").modes, ["default"]);
  assert.doesNotMatch(JSON.stringify(gateway), /test-key-not-for-renderer/);

  async function send(profile, model, effort) {
    const { provider } = await desktopTarget(profile, model, credential).resolve();
    return provider.chat({ messages: [{ role: "user", content: "Hello" }], reasoning: effort, requireReasoningEffort: true });
  }
  await send(gateway, id, "high");
  assert.deepEqual(observed.at(-1).reasoning, { effort: "high" });
  assert.equal(observed.at(-1).model, id);
  await send(anthropic, messages, "max");
  assert.deepEqual(observed.at(-1).output_config, { effort: "max" });
  await assert.rejects(send(anthropic, messages, "high"), /does not support high/);
  await assert.rejects(send(gateway, plain, "high"), /does not support high/);
  await send(gateway, id, "default");
  assert.ok(!Object.hasOwn(observed.at(-1), "reasoning"));

  const settings = { model: plain, name: "My Plain Model", control: "reasoning_effort", levels: ["low", "xhigh"], contextWindow: "12345" };
  assert.throws(() => updateModelPreferences(gateway, { ...settings, name: key }, key), /without credentials/);
  assert.throws(() => updateModelPreferences(gateway, { ...settings, levels: ["bogus"] }), /supported effort levels/);
  assert.throws(() => updateModelPreferences(gateway, { ...settings, contextWindow: "0" }), /positive whole number/);
  gateway.modelPreferences = updateModelPreferences(gateway, settings);
  assert.equal(modelPreference(gateway, plain)?.contextWindow, 12345);
  assert.equal(desktopReasoningSource(gateway, plain), "manual");
  Object.assign(gateway, await refreshProviderModelList(gateway, credential));
  assert.equal(gateway.encrypted, "ciphertext");
  assert.equal(desktopModelName(gateway, plain), "My Plain Model");
  // A refresh keeps the owner's explicit limit.
  assert.equal(modelPreference(gateway, plain)?.contextWindow, 12345);
  await send(gateway, plain, "xhigh");
  assert.equal(observed.at(-1).reasoning_effort, "xhigh");
  assert.equal(observed.at(-1).model, plain);
});

test("legacy manual gateway settings migrate without assuming a new request shape", () => {
  const profile = { id: "profile-gateway", label: "Gateway", baseUrl: "https://gateway.local/v1",
    encrypted: "ciphertext", models: ["old", "advertised"], modelPreferences: {
      old: { name: "Old model", reasoning: { control: "reasoning.effort", levels: ["high"] } },
      advertised: { reasoning: { control: "reasoning.effort", levels: ["high"] },
        discovered: { reasoning: { control: "reasoning.effort", levels: ["low"] } } },
    } };
  const prefs = { providers: [profile], defaults: { provider: profile.id, model: "old" } };
  assert.equal(migrateProviderPreferences(prefs), true);
  assert.deepEqual(profile.modelPreferences.old.reasoning, { control: "reasoning_effort", levels: [] });
  assert.equal(profile.modelPreferences.advertised.reasoning, undefined);
  assert.deepEqual(profile.modelPreferences.advertised.discovered.reasoning.levels, ["low"]);
  assert.equal(profile.encrypted, "ciphertext");
  assert.deepEqual(prefs.defaults, { provider: profile.id, model: "old" });
  assert.equal(migrateProviderPreferences(prefs), false);
});

test("per-model maxTokens is validated, saved, kept by refresh and edits, cleared, and sent", async (t) => {
  const observed = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    if (new URL(url).pathname === "/v1/models") return Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] });
    observed.push(JSON.parse(request.body));
    return Response.json({ choices: [{ message: { content: "OK" } }] });
  });
  const profile = { id: "profile-budget", label: "Budget", baseUrl: "https://budget.local/v1", models: ["model-a"] };
  for (const invalid of ["0", "-1", "12abc", "1.5", "1e3", "NaN", "Infinity", "1000001", 0, 2.5, [4096], { max: 4096 }]) {
    assert.throws(() => updateModelPreferences(profile, { model: "model-a", maxTokens: invalid }), /Max output tokens must be a whole number/);
  }
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", maxTokens: " 4096 " });
  assert.deepEqual(profile.modelPreferences, { "model-a": { maxTokens: 4096 } });
  // Other preference updates keep the saved budget.
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", name: "Model A" });
  assert.deepEqual(modelPreference(profile, "model-a"), { name: "Model A", maxTokens: 4096 });
  Object.assign(profile, await refreshProviderModelList(profile));
  assert.deepEqual(profile.models, ["model-a", "model-b"]);
  assert.equal(modelPreference(profile, "model-a")?.maxTokens, 4096);
  const credentials = { encrypt: (value) => value, decrypt: (value) => value };
  const edited = updateProviderProfile({ id: profile.id, label: "Budget gateway", baseUrl: profile.baseUrl, models: "model-a\nmodel-b" },
    profile, credentials);
  assert.equal(modelPreference(edited, "model-a")?.maxTokens, 4096);
  const movedEndpoint = updateProviderProfile({ id: profile.id, label: "Moved", baseUrl: "https://other.local/v1", models: "model-a\nmodel-b" },
    profile, credentials);
  assert.equal(modelPreference(movedEndpoint, "model-a")?.name, "Model A");
  assert.equal(modelPreference(movedEndpoint, "model-a")?.maxTokens, undefined);

  const { provider } = await desktopTarget(profile, "model-a").resolve();
  const messages = [{ role: "user", content: "Hello" }];
  await provider.chat({ messages });
  assert.equal(observed.at(-1).max_tokens, 4096);
  await provider.chat({ messages, model: "model-b" });
  assert.ok(!Object.hasOwn(observed.at(-1), "max_tokens"));
  await provider.chat({ messages, maxTokens: 99 });
  assert.equal(observed.at(-1).max_tokens, 99);

  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", name: "Model A", maxTokens: "" });
  assert.deepEqual(modelPreference(profile, "model-a"), { name: "Model A" });
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", maxTokens: "1000000" });
  assert.equal(modelPreference(profile, "model-a")?.maxTokens, 1_000_000);
});

test("model preferences accept a thinking switch on compatible endpoints only", () => {
  const gateway = { id: "profile-gateway", label: "Gateway", baseUrl: "https://gateway.local/v1", models: ["qwen-fixture"] };
  const toggle = { control: "thinking.type", levels: ["none", "on"] };
  assert.deepEqual(updateModelPreferences(gateway, { model: "qwen-fixture", mode: "thinking" })["qwen-fixture"].reasoning, toggle);
  const viaControl = updateModelPreferences(gateway, { model: "qwen-fixture", control: "thinking.type" });
  assert.deepEqual(viaControl["qwen-fixture"].reasoning, toggle);
  const saved = { ...gateway, modelPreferences: viaControl };
  assert.equal(desktopReasoningSource(saved, "qwen-fixture"), "manual");
  assert.deepEqual(reasoningStatus("openai-compatible", "qwen-fixture", "on", desktopReasoningOptions(saved, "qwen-fixture")),
    { control: "thinking.type", modes: ["default", "none", "on"], reasoningSupported: true, selected: "on", effective: "on" });
  // Automatic clears it again.
  assert.equal(updateModelPreferences(saved, { model: "qwen-fixture", mode: "automatic" })["qwen-fixture"], undefined);
  assert.throws(() => updateModelPreferences(gateway, { model: "qwen-fixture", mode: "thinking", control: "reasoning_effort" }), /not available/);
  assert.throws(() => updateModelPreferences(gateway, { model: "qwen-fixture", mode: "bogus" }), /Choose automatic/);
  assert.throws(() => updateModelPreferences(gateway, { model: "qwen-fixture", control: "reasoning_effort", levels: ["on"] }), /supported effort levels/);
  const messages = { id: "profile-messages", label: "Messages", baseUrl: "https://messages.local/v1/messages", models: ["claude-fixture"] };
  assert.throws(() => updateModelPreferences(messages, { model: "claude-fixture", mode: "thinking" }), /not available/);
});
