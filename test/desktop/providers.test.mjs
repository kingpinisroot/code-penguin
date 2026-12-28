import assert from "node:assert/strict";
import { test } from "node:test";
import { reasoningStatus } from "../../src/llm/reasoning.ts";
import { desktopModelName, modelPreference } from "../../src/llm/model-names.ts";
import { responseCost } from "../../src/usage/cost.ts";
import { cleanProviderSelections, desktopModelDetails, desktopModelPrice, desktopPrices, desktopReasoningDefault,
  desktopReasoningMetadata, desktopReasoningOptions, desktopReasoningSource, desktopTarget, disabledModelState,
  migrateProviderPreferences, modelEnabled, offeredPreferences, providerConnection, refreshProviderModelList, updateModelPreferences,
  updateProviderProfile } from "../../src/desktop/providers.ts";
import { RequestError } from "../../src/desktop/request.ts";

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
  const bad400 = (pattern) => (error) => error instanceof RequestError && error.status === 400 && pattern.test(error.message);
  assert.throws(() => updateProviderProfile({ ...first, models: "" }, one, credentials), bad400(/one or more/));
  assert.throws(() => updateProviderProfile({ ...first, baseUrl: "https://name:secret@one.example/v1" }, one, credentials), bad400(/without credentials/));
  assert.throws(() => updateProviderProfile({ ...first, label: first.key, key: "" }, one, credentials), bad400(/Keep the API key out/));
  assert.throws(() => providerConnection({ baseUrl: "not-a-url", key: "" }), bad400(/URL|address|protocol/i));
  assert.throws(() => providerConnection({ baseUrl: "https://one.example/v1", key: "bad\nkey" }), bad400(/valid API key/));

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

test("model pricing is bounded, validated, merged on partial updates and cleared with null", () => {
  const profile = { id: "profile-pricing", label: "Pricing", baseUrl: "https://pricing.local/v1", models: ["model-a"] };
  for (const pricing of [
    { input: -0.01, output: 1 }, { input: 1, output: 1_000_001 }, { input: "abc", output: 1 },
    { input: Infinity, output: 1 }, { input: 1 }, { output: 1 }, { input: 1, output: 1, currency: "US" },
    { input: 1, output: 1, cache: { read: -1 } }, { input: 1, output: 1, cache: { write: 1_000_001 } },
    [1, 2], "3",
  ]) {
    assert.throws(() => updateModelPreferences(profile, { model: "model-a", pricing }), /price|currency/, JSON.stringify(pricing));
  }
  // Zero is a real rate, the upper bound is inclusive, and strings are numbers.
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", pricing: { input: "3.5", output: 0, currency: "eur" } });
  assert.deepEqual(modelPreference(profile, "model-a").pricing, { currency: "EUR", input: 3.5, output: 0 });
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", partial: true, pricing: { input: 1_000_000, output: 2 } });
  assert.deepEqual(modelPreference(profile, "model-a").pricing, { currency: "EUR", input: 1_000_000, output: 2 });
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", pricing: { input: 1, output: 2, cache: { read: 0.5, write: 0.25 } } });
  assert.deepEqual(modelPreference(profile, "model-a").pricing.cache, { read: 0.5, write: 0.25 });
  // Null clears only the price, and a partial update keeps the rest of the entry.
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", name: "Model A" });
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", partial: true, pricing: { input: 1, output: 2 } });
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", partial: true, pricing: null });
  assert.deepEqual(modelPreference(profile, "model-a"), { name: "Model A" });
});

test("model enabled and capability settings merge, clear and keep the fields they do not name", () => {
  const profile = { id: "profile-caps", label: "Caps", baseUrl: "https://caps.local/v1", models: ["model-a"],
    modelPreferences: { "model-a": { name: "A", capabilities: { tools: true, images: false } } } };
  assert.equal(modelEnabled(profile, "model-a"), true);
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", partial: true, capabilities: { cache: true } });
  assert.deepEqual(modelPreference(profile, "model-a").capabilities, { tools: true, images: false, cache: true });
  // A blank value returns one capability to unknown; null clears them all.
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", partial: true, capabilities: { tool_calls: true, tools: null } });
  assert.deepEqual(modelPreference(profile, "model-a").capabilities, { images: false, cache: true });
  assert.throws(() => updateModelPreferences(profile, { model: "model-a", capabilities: { tools: "yes" } }), /must be true, false or empty/);
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", partial: true, capabilities: null });
  assert.deepEqual(modelPreference(profile, "model-a"), { name: "A" });
  // Only `false` is stored; true removes it again.
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", enabled: false });
  assert.equal(modelEnabled(profile, "model-a"), false);
  assert.equal(modelPreference(profile, "model-a").enabled, false);
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", enabled: true });
  assert.equal(modelPreference(profile, "model-a").enabled, undefined);
  assert.equal(modelEnabled(profile, "model-a"), true);
  assert.throws(() => updateModelPreferences(profile, { model: "model-a", enabled: null }), /whether the model is enabled/);
  assert.throws(() => updateModelPreferences(profile, { model: "not-saved", enabled: false }), /Choose a saved model/);
});

test("reasoning defaults are saved only for supported modes and reported with their source", () => {
  const profile = { id: "profile-reasoning", label: "Reasoning", baseUrl: "https://reasoning.local/v1", models: ["model-a"],
    modelPreferences: { "model-a": { discovered: { reasoning: { control: "reasoning_effort",
      levels: ["none", "low", "high"], reasoningSupported: true, toggle: true } } } } };
  assert.deepEqual(desktopReasoningMetadata(profile, "model-a"), { supported: true, default: "default",
    modes: ["default", "none", "low", "high"], toggle: { off: "none", on: "default" }, source: "discovered" });
  assert.equal(desktopReasoningDefault(profile, "model-a"), undefined);
  profile.modelPreferences = updateModelPreferences(profile, { model: "model-a", partial: true, reasoning: { default: "high" } });
  assert.equal(modelPreference(profile, "model-a").reasoningDefault, "high");
  assert.equal(desktopReasoningDefault(profile, "model-a"), "high");
  assert.deepEqual(desktopReasoningMetadata(profile, "model-a").toggle, { off: "none", on: "high" });
  assert.throws(() => updateModelPreferences(profile, { model: "model-a", partial: true, reasoning: { default: "max" } }),
    /default reasoning mode this model supports/);
  assert.throws(() => updateModelPreferences(profile, { model: "model-a", partial: true, reasoning: { default: "bogus" } }),
    /supported default reasoning mode/);
  // A configured reasoning control is reported as configured, never as discovered.
  const configured = { id: "profile-configured", label: "Configured", baseUrl: "https://configured.local/v1", models: ["model-b"],
    modelPreferences: { "model-b": { reasoning: { control: "reasoning_effort", levels: ["low", "medium"] } } } };
  assert.deepEqual(desktopReasoningMetadata(configured, "model-b"), { supported: true, default: "default",
    modes: ["default", "low", "medium"], source: "configured" });
  configured.modelPreferences = updateModelPreferences(configured, { model: "model-b", partial: true, reasoning: null });
  assert.equal(modelPreference(configured, "model-b"), undefined);
});

test("documented reasoning is used on the provider's own API and not for its namesakes", () => {
  const deepseek = { id: "profile-deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", models: ["deepseek-chat"] };
  assert.deepEqual(desktopReasoningOptions(deepseek, "deepseek-chat"),
    { control: "reasoning_effort", levels: ["none", "low", "high", "max"], reasoningSupported: true });
  assert.equal(desktopReasoningSource(deepseek, "deepseek-chat"), "documented");
  assert.deepEqual(desktopReasoningMetadata(deepseek, "deepseek-chat"),
    { supported: true, default: "default", modes: ["default", "none", "low", "high", "max"], source: "documented" });
  assert.equal(reasoningStatus("deepseek", "deepseek-chat", "high", desktopReasoningOptions(deepseek, "deepseek-chat")).effective, "high");
  assert.equal(desktopModelDetails(deepseek, "deepseek-chat").capabilitySources.reasoning, "documented");

  // A deepseek-named model on another host is not DeepSeek's API: no guessed effort levels.
  const gateway = { id: "profile-gateway", label: "Gateway", baseUrl: "https://gateway.example/v1", models: ["deepseek/deepseek-v3.2"] };
  assert.equal(desktopReasoningOptions(gateway, "deepseek/deepseek-v3.2"), undefined);
  assert.equal(desktopReasoningSource(gateway, "deepseek/deepseek-v3.2"), "heuristic");
  assert.deepEqual(desktopReasoningMetadata(gateway, "deepseek/deepseek-v3.2"),
    { supported: null, default: "default", modes: ["default"], source: "unknown" });
});

test("SubQ's documented effort wins over manual settings and never offers none", () => {
  const savant = { id: "profile-subq", label: "SubQ", baseUrl: "https://api.subq.ai/v1", models: ["subq-savant-1.4"],
    modelPreferences: { "subq-savant-1.4": { reasoning: { control: "reasoning_effort", levels: ["none", "minimal", "medium", "xhigh"] } } } };
  assert.deepEqual(desktopReasoningOptions(savant, "subq-savant-1.4"),
    { control: "reasoning_effort", levels: ["low", "high", "max"], reasoningSupported: true });
  assert.equal(desktopReasoningSource(savant, "subq-savant-1.4"), "documented");
  assert.deepEqual(desktopReasoningMetadata(savant, "subq-savant-1.4").modes, ["default", "low", "high", "max"]);
  assert.equal(desktopReasoningMetadata(savant, "subq-savant-1.4").modes.includes("none"), false);
  // Nothing is documented for this model, so no options are invented.
  const snap = { ...savant, models: ["subq-snap-latest"] };
  assert.equal(desktopReasoningOptions(snap, "subq-snap-latest"), undefined);
  assert.equal(desktopReasoningSource(snap, "subq-snap-latest"), "heuristic");
});

test("an advertised DeepSeek effort list gains none only on DeepSeek's own API", () => {
  const advertised = { control: "reasoning_effort", levels: ["low", "high", "max"] };
  const own = { id: "profile-own", label: "Own", baseUrl: "https://api.deepseek.com/v1", models: ["deepseek-flash"],
    modelPreferences: { "deepseek-flash": { discovered: { reasoning: advertised } } } };
  assert.deepEqual(desktopReasoningOptions(own, "deepseek-flash").levels, ["none", "low", "high", "max"]);
  assert.equal(desktopReasoningSource(own, "deepseek-flash"), "advertised");
  assert.equal(desktopReasoningMetadata(own, "deepseek-flash").source, "discovered");
  const elsewhere = { ...own, baseUrl: "https://gateway.example/v1" };
  assert.deepEqual(desktopReasoningOptions(elsewhere, "deepseek-flash").levels, ["low", "high", "max"]);
  assert.equal(desktopReasoningMetadata(elsewhere, "deepseek-flash").source, "discovered");
});

test("disabled models leave offered lists, defaults and fallbacks while a chat keeps its model", () => {
  const a = { id: "profile-a", label: "A", baseUrl: "https://a.local/v1", models: ["a1", "a2"],
    modelPreferences: { a1: { enabled: false }, a2: {} } };
  const b = { id: "profile-b", label: "B", baseUrl: "https://b.local/v1", models: ["b1", "b2"],
    modelPreferences: { b1: { enabled: false } } };
  assert.equal(modelEnabled(a, "a1"), false);
  assert.equal(modelEnabled(a, "a2"), true);
  // Old preferences without enabled fields are returned unchanged.
  const old = { providers: [{ id: "profile-old", label: "Old", baseUrl: "https://old.local/v1", models: ["x", "y"] }],
    defaults: { provider: "profile-old", model: "y" } };
  assert.equal(offeredPreferences(old), old);

  const prefs = { providers: [a, b], defaults: { provider: "profile-a", model: "a1",
    fallbacks: [{ provider: "profile-a", model: "a1" }, { provider: "profile-b", model: "b2" }] } };
  const offered = offeredPreferences(prefs);
  assert.deepEqual(offered.providers.map(({ id, models }) => [id, models]), [["profile-a", ["a2"]], ["profile-b", ["b2"]]]);
  assert.deepEqual(offered.defaults, { provider: "profile-a", model: "a2", fallbacks: [{ provider: "profile-b", model: "b2" }] });
  // The input is not mutated.
  assert.deepEqual(prefs.providers[0].models, ["a1", "a2"]);
  assert.deepEqual(prefs.defaults, { provider: "profile-a", model: "a1",
    fallbacks: [{ provider: "profile-a", model: "a1" }, { provider: "profile-b", model: "b2" }] });
  // A chat's earlier model is kept, listed last so it never becomes the default.
  assert.deepEqual(offeredPreferences(prefs, { provider: "profile-a", model: "a1" }).providers[0].models, ["a2", "a1"]);

  assert.deepEqual(disabledModelState(prefs, { provider: "profile-a", model: "a1" }), { enabled: false, status: "off",
    reason: "disabled", provider: "profile-a", model: "a1", fallback: { provider: "profile-a", model: "a2", displayName: "A2" } });
  assert.equal(disabledModelState(prefs, { provider: "profile-a", model: "a2" }), undefined);
  // Without any enabled model in the chat's provider the fallback is null, and the default is dropped.
  const exhausted = { providers: [{ ...a, modelPreferences: { a1: { enabled: false }, a2: { enabled: false } } }],
    defaults: { provider: "profile-a", model: "a1" } };
  assert.equal(disabledModelState(exhausted, { provider: "profile-a", model: "a1" }).fallback, null);
  const cleaned = structuredClone(exhausted.defaults);
  cleanProviderSelections(cleaned, exhausted.providers);
  assert.deepEqual(cleaned, {});
  assert.deepEqual(offeredPreferences(exhausted).defaults, {});
});

test("provider forms keep disabled models unless includeDisabled states the list is complete", () => {
  const credentials = { encrypt: (key) => `enc:${key}`, decrypt: (encrypted) => encrypted.slice(4) };
  const previous = { id: "profile-a", label: "A", baseUrl: "https://a.local/v1", models: ["m-a", "m-b", "m-c"], encrypted: "enc:key",
    modelPreferences: { "m-a": { name: "A" }, "m-b": { enabled: false },
      "m-c": { pricing: { currency: "USD", input: 1, output: 2 } } } };
  const kept = updateProviderProfile({ id: "profile-a", label: "Renamed", baseUrl: "https://a.local/v1", models: "m-a\nm-c" },
    previous, credentials);
  assert.deepEqual(kept.models, ["m-a", "m-c", "m-b"]);
  assert.deepEqual(modelPreference(kept, "m-b"), { enabled: false });
  const complete = updateProviderProfile({ id: "profile-a", label: "Renamed", baseUrl: "https://a.local/v1",
    models: "m-a\nm-c", includeDisabled: true }, previous, credentials);
  assert.deepEqual(complete.models, ["m-a", "m-c"]);
  assert.equal(modelPreference(complete, "m-b"), undefined);
  // Another endpoint keeps the naming and enabled choice, not limits, prices or capabilities.
  const moved = updateProviderProfile({ id: "profile-a", label: "Moved", baseUrl: "https://b.local/v1", models: "m-a\nm-b\nm-c" },
    previous, credentials);
  assert.deepEqual(modelPreference(moved, "m-a"), { name: "A" });
  assert.deepEqual(modelPreference(moved, "m-b"), { enabled: false });
  assert.equal(modelPreference(moved, "m-c"), undefined);
});

test("model details and cost estimates use only user-entered prices, without inventing one", () => {
  const configPrices = {
    "openai-compatible/model-a": { currency: "USD", inputPerMillion: 9, outputPerMillion: 9 },
    "openai-compatible/model-b": { currency: "USD", inputPerMillion: 2, outputPerMillion: 8 },
  };
  const profile = { id: "profile-prices", label: "Prices", baseUrl: "https://prices.local/v1", models: ["model-a", "model-b", "model-c"],
    modelPreferences: { "model-a": { pricing: { currency: "EUR", input: 1, output: 3 } }, "model-c": {} } };
  const a = desktopModelDetails(profile, "model-a", configPrices);
  assert.deepEqual([a.pricing, a.pricingSource], [{ currency: "EUR", input: 1, output: 3 }, "model"]);
  const b = desktopModelDetails(profile, "model-b", configPrices);
  assert.deepEqual([b.pricing, b.pricingSource], [{ currency: "USD", input: 2, output: 8 }, "config"]);
  const c = desktopModelDetails(profile, "model-c", configPrices);
  assert.deepEqual([c.pricing, c.pricingSource], [null, null]);
  assert.equal(desktopModelPrice(profile, "model-c"), undefined);
  assert.equal(desktopModelPrice(undefined, "model-a"), undefined);

  const priceA = desktopModelPrice(profile, "model-a");
  assert.deepEqual([priceA.currency, priceA.inputPerMillion, priceA.outputPerMillion, priceA.cachedInputPerMillion],
    ["EUR", 1, 3, undefined]);
  const tokens = { promptTokens: 1_000_000, completionTokens: 1_000_000 };
  assert.deepEqual(responseCost(tokens, priceA), { amount: 4, currency: "EUR" });
  assert.deepEqual(responseCost(tokens, undefined), { reason: "no-price" });
  assert.deepEqual(responseCost({ ...tokens, cache: { readTokens: 10 } }, priceA), { reason: "unpriced-cache-tokens" });

  // Discovered capabilities win over configured ones, and each value keeps its source.
  const capable = { id: "profile-capable", label: "Capable", baseUrl: "https://capable.local/v1", models: ["cap-model"],
    modelPreferences: { "cap-model": { discovered: { capabilities: { tools: true, images: false },
      reasoning: { control: "reasoning_effort", levels: ["low", "high"] } },
    capabilities: { tools: false, cache: true }, reasoning: { control: "reasoning_effort", levels: ["low"] } } } };
  const detail = desktopModelDetails(capable, "cap-model");
  assert.deepEqual(detail.capabilities, { reasoning: true, tools: true, images: false, cache: true });
  assert.deepEqual(detail.capabilitySources, { reasoning: "discovered", tools: "discovered", images: "discovered", cache: "configured" });

  // A model two profiles price differently is left out instead of guessed.
  const twin = { ...profile, id: "profile-twin", modelPreferences: { "model-a": { pricing: { currency: "EUR", input: 2, output: 3 } } } };
  assert.deepEqual(desktopPrices([profile, twin]), {});
  const same = { ...profile, id: "profile-same" };
  assert.deepEqual(desktopPrices([profile, same]), { "openai-compatible/model-a":
    { currency: "EUR", inputPerMillion: 1, outputPerMillion: 3, cachedInputPerMillion: undefined, cacheWritePerMillion: undefined } });
  assert.deepEqual(desktopPrices([]), {});
});

test("old preference shapes stay usable and damaged new fields are dropped on migration", () => {
  const old = { providers: [{ id: "profile-old", label: "Old", baseUrl: "https://old.local/v1", models: ["old-model"],
    modelPreferences: { "old-model": { name: "Old model", contextWindow: 4096, maxTokens: 512,
      reasoning: { control: "reasoning_effort", levels: ["low"] } } } }],
  defaults: { provider: "profile-old", model: "old-model" } };
  const before = structuredClone(old);
  assert.equal(migrateProviderPreferences(old), false);
  assert.deepEqual(old, before);
  assert.deepEqual(offeredPreferences(old), old);
  assert.equal(desktopModelDetails(old.providers[0], "old-model").pricing, null);
  assert.equal(modelEnabled(old.providers[0], "old-model"), true);

  const damaged = { providers: [{ id: "profile-old", label: "Old", baseUrl: "https://old.local/v1", models: ["x"],
    modelPreferences: { x: { name: "X", enabled: "no", pricing: { currency: "us", input: -1, output: 2 },
      capabilities: { tools: "yes" }, reasoningDefault: "bogus" } } }], defaults: {} };
  assert.equal(migrateProviderPreferences(damaged), true);
  assert.deepEqual(damaged.providers[0].modelPreferences.x, { name: "X" });

  const valid = { providers: [{ id: "profile-old", label: "Old", baseUrl: "https://old.local/v1", models: ["x"],
    modelPreferences: { x: { enabled: false, pricing: { currency: "eur", input: 1, output: 2, cache: { read: 0.5 } },
      capabilities: { tools: true, images: false }, reasoningDefault: "default" } } }], defaults: {} };
  assert.equal(migrateProviderPreferences(valid), true);
  assert.deepEqual(valid.providers[0].modelPreferences.x, { enabled: false,
    pricing: { currency: "EUR", input: 1, output: 2, cache: { read: 0.5 } },
    capabilities: { tools: true, images: false } });
});

test("model refresh replaces only discovered fields and keeps owner settings", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [
    { id: "m-a", name: "Discovered A", context_length: 1000, capabilities: { tools: { supported: true } } },
  ] }));
  const profile = { id: "profile-refresh", label: "Refresh", baseUrl: "https://refresh.local/v1", models: ["m-a"],
    modelPreferences: { "m-a": { enabled: false, pricing: { currency: "USD", input: 1, output: 2 }, capabilities: { images: true },
      reasoningDefault: "high", reasoning: { control: "reasoning_effort", levels: ["low", "high"] },
      discovered: { name: "Old", contextWindow: 5 } } } };
  Object.assign(profile, await refreshProviderModelList(profile));
  const saved = modelPreference(profile, "m-a");
  assert.equal(saved.enabled, false);
  assert.deepEqual(saved.pricing, { currency: "USD", input: 1, output: 2 });
  assert.deepEqual(saved.capabilities, { images: true });
  assert.equal(saved.reasoningDefault, "high");
  assert.deepEqual(saved.reasoning, { control: "reasoning_effort", levels: ["low", "high"] });
  assert.equal(saved.discovered.name, "Discovered A");
  assert.equal(saved.discovered.contextWindow, 1000);
  assert.deepEqual(saved.discovered.capabilities, { tools: true });
});

test("a thinking switch beside graded effort sends thinking.type only for off", async (t) => {
  const observed = [];
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    observed.push(JSON.parse(request.body));
    return Response.json({ choices: [{ message: { content: "OK" } }] });
  });
  const profile = { id: "profile-both", label: "Both", baseUrl: "https://both.local/v1", models: ["both-model"],
    modelPreferences: { "both-model": { discovered: { reasoning: { control: "reasoning_effort",
      levels: ["none", "low", "high"], reasoningSupported: true, toggle: true } } } } };
  const { provider } = await desktopTarget(profile, "both-model").resolve();
  const messages = [{ role: "user", content: "Hello" }];
  await provider.chat({ messages, reasoning: "none" });
  assert.deepEqual(observed.at(-1).thinking, { type: "disabled" });
  assert.ok(!Object.hasOwn(observed.at(-1), "reasoning_effort"));
  await provider.chat({ messages, reasoning: "high" });
  assert.equal(observed.at(-1).reasoning_effort, "high");
  assert.ok(!Object.hasOwn(observed.at(-1), "thinking"));
  // A chat that left the mode at `default` uses the model's saved default.
  profile.modelPreferences["both-model"].reasoningDefault = "none";
  await provider.chat({ messages, reasoning: "default" });
  assert.deepEqual(observed.at(-1).thinking, { type: "disabled" });
});

test("a saved provider says whether its endpoint takes several requests at once, before its key is read", () => {
  const locked = () => assert.fail("must not read the key");
  const target = (fields) => desktopTarget({ id: "p", label: "P", models: ["m"], hasKey: true, ...fields }, "m", locked).concurrentRequests;
  assert.equal(target({ baseUrl: "https://gateway.example.com/v1" }), true);
  assert.equal(target({ baseUrl: "https://api.anthropic.com/v1/messages" }), true);
  assert.equal(target({ baseUrl: "http://127.0.0.1:1234/v1" }), false);
  assert.equal(target({ baseUrl: "https://192.168.1.20/v1" }), false);
  assert.equal(target({ baseUrl: "https://ollama.example.com/v1", adapter: "ollama" }), false);
  assert.equal(target({ baseUrl: "" }), false);
});
