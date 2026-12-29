import test from "node:test";
import assert from "node:assert/strict";

import { assertProviderEndpoint, isLoopbackHostname, takesConcurrentRequests } from "../../src/llm/endpoint.ts";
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

test("only a public endpoint is assumed to take several requests at once", () => {
  const cases = {
    true: ["https://api.openai.com/v1", "https://gateway.example.com:8443/v1", "https://8.8.8.8/v1", "https://lan.example.com/v1", "https://[2606:4700::1111]/v1"],
    false: ["http://localhost:11434/v1", "http://127.1.2.3/v1", "http://[::1]:9000/v1", "https://192.168.1.20:11434/v1", "https://10.0.0.5/v1",
      "https://172.20.0.2/v1", "https://100.101.102.103/v1", "https://[fd00::5]/v1", "https://[fe80::1]/v1", "https://gpu-box/v1", "https://ollama.lan/v1",
      "https://box.local./v1", "https://llm.home.arpa/v1", "https://box.tail1234.ts.net/v1", "not a url", "", undefined],
  };
  for (const [expected, urls] of Object.entries(cases)) {
    for (const url of urls) assert.equal(String(takesConcurrentRequests("openai-compatible", url)), expected, url);
  }
  // Ollama queues requests wherever it runs, whichever provider it was set up as.
  assert.equal(takesConcurrentRequests("ollama", "https://ollama.example.com/v1"), false);
  assert.equal(takesConcurrentRequests("openai-compatible", "https://home.example.com:11434/v1"), false);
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
