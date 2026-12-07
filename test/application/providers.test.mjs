import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ApplicationProviders, parseModelSelection } from "../../src/application/providers.ts";
import { loadConfig, readUserSettings, saveUserConfig } from "../../src/config/index.ts";

async function workspace(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-provider-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

test("connect discovers and saves an environment-backed provider; selected models use that provider", async (t) => {
  const home = await workspace(t);
  const env = { FIXTURE_PROVIDER_KEY: "fixture-credential" };
  await saveUserConfig(home, { version: 1, permissions: { default: "deny" } });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url: String(url), auth: new Headers(init.headers).get("authorization"),
      body: init.body && JSON.parse(init.body) });
    return String(url).endsWith("/models")
      ? Response.json({ data: [{ id: "fixture-a" }, { id: "fixture-b" }] })
      : Response.json({ choices: [{ message: { content: "model switched" }, finish_reason: "stop" }] });
  });
  const providers = new ApplicationProviders(home, env);
  const config = await loadConfig({ penguinHome: home, env });
  const connected = await providers.connect(config, {
    provider: " OPENAI-Compatible ", baseUrl: "https://provider.test/v1/", apiKeyEnv: "FIXTURE_PROVIDER_KEY",
  });
  assert.deepEqual({ ...connected, connection: undefined }, {
    provider: "openai-compatible", model: "fixture-a", models: ["fixture-a", "fixture-b"], persistent: true,
    connection: undefined,
  });
  const reloaded = await loadConfig({ penguinHome: home, env });
  assert.equal(reloaded.permissions.default, "deny");
  assert.deepEqual((await readUserSettings(home)).profiles[connected.connection].model, {
    provider: "openai-compatible", name: "fixture-a", baseUrl: "https://provider.test/v1", apiKeyEnv: "FIXTURE_PROVIDER_KEY",
  });
  assert.doesNotMatch(await fs.readFile(path.join(home, "penguin.json"), "utf8"), /fixture-credential/);
  const catalog = await providers.catalog(reloaded);
  assert.ok(catalog.some(({ provider, model, available }) => provider === "openai-compatible" && model === "fixture-b" && available));
  assert.ok(catalog.some(({ provider, model, available }) => provider === "mock" && model === "mock" && available));

  const restarted = new ApplicationProviders(home, env);
  const model = parseModelSelection({ provider: " OPENAI-Compatible ", model: "fixture-b", connection: connected.connection });
  const selected = await restarted.target(reloaded, model).resolve();
  assert.equal(selected.provider.id, "openai-compatible");
  assert.equal(selected.model, "fixture-b");
  assert.equal((await selected.provider.chat({ messages: [{ role: "user", content: "hello" }] })).content, "model switched");
  assert.equal(calls[0].auth, "Bearer fixture-credential");
  assert.equal(calls[1].auth, "Bearer fixture-credential");
  assert.equal(calls[1].body.model, "fixture-b");
  assert.equal(calls[1].url, "https://provider.test/v1/chat/completions");

  await providers.connect(reloaded, { provider: "mock", model: "local-mock" });
  const afterChange = await loadConfig({ penguinHome: home, env });
  const previous = await new ApplicationProviders(home, env).target(afterChange, model).resolve();
  await previous.provider.chat({ messages: [{ role: "user", content: "Still the original endpoint" }] });
  assert.equal(calls.at(-1).url, "https://provider.test/v1/chat/completions");
  const restartedCatalog = await new ApplicationProviders(home, env).catalog(afterChange);
  assert.ok(restartedCatalog.some(({ provider, model }) => provider === "mock" && model === "local-mock"));
  assert.ok(restartedCatalog.some(({ provider, model }) => provider === "openai-compatible" && model === "fixture-a"));
  assert.throws(() => new ApplicationProviders(home, { OPENAI_API_KEY: "unrelated" }).target(afterChange, model), /Set FIXTURE_PROVIDER_KEY/);
  const secondEndpoint = await providers.connect(afterChange, {
    provider: "openai-compatible", baseUrl: "https://another-provider.test/v1", apiKeyEnv: "FIXTURE_PROVIDER_KEY", model: "fixture-b",
  });
  assert.notEqual(secondEndpoint.connection, connected.connection);
  const both = await loadConfig({ penguinHome: home, env });
  const bound = await new ApplicationProviders(home, env).target(both, model).resolve();
  await bound.provider.chat({ messages: [{ role: "user", content: "Keep the original endpoint" }] });
  assert.equal(calls.at(-1).url, "https://provider.test/v1/chat/completions");
});

test("a failed connection is actionable and never saves or echoes pasted credentials", async (t) => {
  const home = await workspace(t);
  const env = { PENGUIN_API_KEY: "unrelated-default-credential" };
  const providers = new ApplicationProviders(home, env);
  const config = await loadConfig({ penguinHome: home, env });
  const fetcher = t.mock.method(globalThis, "fetch", async () =>
    new Response("short fixture-secret", { status: 401 }));
  await assert.rejects(providers.connect(config, {
    provider: "openai-compatible", baseUrl: "https://provider.test/v1", apiKey: "fixture-secret",
  }), (error) => /HTTP 401/.test(error.message) && !error.message.includes("fixture-secret"));
  assert.equal(new Headers(fetcher.mock.calls.at(-1).arguments[1].headers).get("authorization"), "Bearer fixture-secret");
  assert.deepEqual(await readUserSettings(home), { version: 1 });
  await assert.rejects(providers.connect(config, {
    provider: "openai-compatible", baseUrl: "https://provider.test/v1",
  }), /HTTP 401/);
  assert.equal(new Headers(fetcher.mock.calls.at(-1).arguments[1].headers).get("authorization"), null);
  await assert.rejects(providers.connect(config, {
    provider: "openai-compatible", baseUrl: "https://name:secret@provider.test/v1",
  }), /without credentials/);
  assert.throws(() => parseModelSelection({ provider: "unknown", model: "fixture" }), /Choose a supported provider/);
  assert.throws(() => parseModelSelection({ provider: "mock", model: "a\nb" }), /invalid/);
});

test("a manual model keeps a pasted key in the current backend only", async (t) => {
  const home = await workspace(t);
  const env = {};
  const config = await loadConfig({ penguinHome: home, env });
  const providers = new ApplicationProviders(home, env);
  const fetcher = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
  }));
  const connected = await providers.connect(config, {
    provider: "openai", baseUrl: "https://provider.test/v1", apiKey: "fixture-secret", model: "manual-model",
  });
  assert.equal(connected.persistent, false);
  assert.equal(fetcher.mock.callCount(), 0, "manual selection does not require the discovery endpoint");
  const selected = await providers.target(config, connected).resolve();
  await selected.provider.chat({ messages: [{ role: "user", content: "hello" }] });
  assert.equal(new Headers(fetcher.mock.calls[0].arguments[1].headers).get("authorization"), "Bearer fixture-secret");
  assert.equal(providers.redactDiagnostic("Error with fixture-secret"), "Error with [REDACTED]");
  assert.deepEqual(await readUserSettings(home), { version: 1 });
});

test("discovery rejects model identifiers containing the credential", async (t) => {
  const home = await workspace(t);
  const env = { FIXTURE_PROVIDER_KEY: "credential-echoed-by-server" };
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: env.FIXTURE_PROVIDER_KEY }] }));
  const providers = new ApplicationProviders(home, env);
  await assert.rejects(providers.connect(await loadConfig({ penguinHome: home, env }), {
    provider: "openai-compatible", baseUrl: "https://provider.test/v1", apiKeyEnv: "FIXTURE_PROVIDER_KEY",
  }), /No valid models/);
  assert.deepEqual(await readUserSettings(home), { version: 1 });
});
