import test from "node:test";
import assert from "node:assert/strict";

import { assertProviderEndpoint, isLoopbackHostname } from "../../src/llm/endpoint.ts";
import { OpenAICompatibleProvider } from "../../src/llm/openaiCompatible.ts";
import { AnthropicProvider } from "../../src/llm/anthropic.ts";
import { resolveProvider } from "../../src/llm/provider.ts";
import { endpointProvider, normalizeProviderEndpoint } from "../../src/llm/registry.ts";

test("provider endpoints allow HTTPS anywhere and HTTP only on loopback", () => {
  for (const url of [
    "https://api.openai.com/v1", "https://gateway.example.com:8443/v1", "http://localhost:11434/v1",
    "http://127.0.0.1:8080/v1", "http://127.1.2.3/v1", "http://[::1]:9000/v1", "http://[::ffff:127.0.0.1]/v1",
  ]) {
    assert.doesNotThrow(() => assertProviderEndpoint(url), url);
  }
  for (const [url, pattern] of [
    ["http://api.example.com/v1", /plain HTTP/],
    ["http://192.168.1.20:11434/v1", /plain HTTP/],
    ["http://0.0.0.0:8080/v1", /plain HTTP/],
    ["http://localhost.evil.example/v1", /plain HTTP/],
    ["http://127.0.0.1.nip.io/v1", /plain HTTP/],
    ["ftp://example.com/v1", /must use HTTPS/],
    ["file:///etc/passwd", /must use HTTPS/],
    ["javascript:alert(1)", /must use HTTPS/],
    ["https://user:pass@example.com/v1", /user name or password/],
    ["https://token@example.com/v1", /user name or password/],
    ["not a url", /complete HTTP or HTTPS/],
  ]) {
    assert.throws(() => assertProviderEndpoint(url), pattern, url);
  }
  assert.equal(isLoopbackHostname("LOCALHOST"), true);
  assert.equal(isLoopbackHostname("[::2]"), false);
});

test("providers refuse an unsafe endpoint before any key is sent", async () => {
  let requests = 0;
  const fetchImpl = async () => { requests++; return Response.json({}); };
  for (const baseUrl of ["http://attacker.example/v1", "https://k:secret@attacker.example/v1"]) {
    assert.throws(() => new OpenAICompatibleProvider({ baseUrl, apiKey: "secret", fetchImpl }), /HTTP|password/);
    assert.throws(() => new AnthropicProvider({ baseUrl, apiKey: "secret", fetchImpl }), /HTTP|password/);
    assert.throws(() => endpointProvider(baseUrl, "model", "secret"), /HTTP|password/);
    assert.throws(() => normalizeProviderEndpoint(baseUrl), /HTTP|password|credentials/);
  }
  // Configuration and environment overrides go through the same check.
  await assert.rejects(resolveProvider({ provider: "openai-compatible", baseUrl: "http://attacker.example/v1", apiKey: "secret" }, {}), /plain HTTP/);
  await assert.rejects(resolveProvider({ provider: "openai", apiKey: "secret" }, { OPENAI_BASE_URL: "http://attacker.example/v1" }), /plain HTTP/);
  await assert.rejects(resolveProvider({ provider: "anthropic", apiKey: "secret" }, { PENGUIN_ANTHROPIC_BASE_URL: "gopher://x" }), /HTTPS/);
  assert.equal(requests, 0);
  // Local development servers keep working.
  const local = await resolveProvider({ provider: "ollama" }, {});
  assert.equal(local.baseUrl, "http://127.0.0.1:11434/v1");
});

test("provider requests refuse redirects", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(init.redirect);
    return Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  };
  const provider = new OpenAICompatibleProvider({ baseUrl: "https://example.test/v1", apiKey: "secret", fetchImpl, maxRetries: 0 });
  await provider.chat({ messages: [{ role: "user", content: "hi" }] }).catch(() => undefined);
  assert.ok(seen.length > 0);
  assert.ok(seen.every((mode) => mode === "error"));
});
