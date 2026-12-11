import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopTarget, migrateProviderPreferences, updateProviderProfile } from "../../src/desktop/providers.ts";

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
