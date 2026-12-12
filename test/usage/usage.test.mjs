import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OpenAICompatibleProvider } from "../../src/llm/openaiCompatible.ts";
import { AnthropicProvider } from "../../src/llm/anthropic.ts";
import { cacheHitRate, parseRateLimitHeaders } from "../../src/llm/usage.ts";
import { CostAccumulator, priceFor, responseCost } from "../../src/usage/cost.ts";
import { UsageAttributor, toolCapability, mergeAttributions } from "../../src/usage/attribution.ts";
import { RateLimitRegistry } from "../../src/usage/rateLimits.ts";
import { runAgentLoop } from "../../src/core/loop.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { activePluginComponents } from "../../src/plugins/index.ts";
import { loadConfig, filterUntrustedProjectConfig, untrustedProjectSettings } from "../../src/config/index.ts";

const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });

test("OpenAI-compatible responses expose provider-reported cache, reasoning and rate limits only", async () => {
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://127.0.0.1:9/v1", retryDelayMs: 0,
    fetchImpl: async () => json({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 5 } },
    }, { "x-ratelimit-limit-requests": "500", "x-ratelimit-remaining-requests": "499", "x-ratelimit-reset-requests": "1m30s",
      "x-ratelimit-remaining-tokens": "abc" }),
  });
  const response = await provider.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(response.cache, { readTokens: 800, promptIncludesCache: true });
  assert.equal(response.usage.cachedInputTokens, 800);
  assert.equal(response.usage.reasoningOutputTokens, 5);
  assert.equal(response.rateLimits.buckets.length, 1);
  assert.deepEqual({ ...response.rateLimits.buckets[0], resetAt: undefined }, { name: "requests", limit: 500, remaining: 499, resetAt: undefined });
  assert.equal(cacheHitRate(response.usage.promptTokens, response.cache), 0.8);

  const plain = new OpenAICompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", retryDelayMs: 0,
    fetchImpl: async () => json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } }) });
  const unreported = await plain.chat({ messages: [{ role: "user", content: "hi" }] });
  // Never fabricated: no cache fields, no zero, no rate limits.
  assert.equal(unreported.cache, undefined);
  assert.equal("cachedInputTokens" in unreported.usage, false);
  assert.equal(unreported.rateLimits, undefined);
});

test("Anthropic responses keep cache reads and writes with exclusive prompt semantics", async () => {
  const provider = new AnthropicProvider({
    baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", retryDelayMs: 0,
    fetchImpl: async () => json({
      type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 300, cache_creation_input_tokens: 100 },
    }, { "anthropic-ratelimit-tokens-limit": "80000", "anthropic-ratelimit-tokens-remaining": "70000",
      "anthropic-ratelimit-tokens-reset": "2026-12-12T10:00:00Z" }),
  });
  const response = await provider.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(response.cache, { readTokens: 300, writeTokens: 100, promptIncludesCache: false });
  assert.equal(response.usage.cacheCreationInputTokens, 100);
  assert.equal(cacheHitRate(100, response.cache), 0.6);
  assert.deepEqual(response.rateLimits.buckets, [{ name: "tokens", limit: 80000, remaining: 70000, resetAt: "2026-12-12T10:00:00.000Z" }]);
  assert.equal(parseRateLimitHeaders(new Headers()), undefined);
});

test("costs require a configured price and reported tokens; cache tokens need their own price", () => {
  const prices = { "openai/gpt-x": { currency: "USD", inputPerMillion: 2, outputPerMillion: 8 }, "other": { currency: "USD", inputPerMillion: 1, outputPerMillion: 1, cachedInputPerMillion: 0.1 } };
  assert.equal(priceFor(prices, "openai", "gpt-x").inputPerMillion, 2);
  assert.equal(priceFor(prices, "deepseek", "gpt-x"), undefined);
  assert.equal(priceFor(prices, "x", "toString"), undefined);
  assert.deepEqual(responseCost({ promptTokens: 10, completionTokens: 1 }, undefined), { reason: "no-price" });
  assert.deepEqual(responseCost({ completionTokens: 1 }, prices["openai/gpt-x"]), { reason: "no-reported-usage" });
  assert.deepEqual(responseCost({ promptTokens: 10, completionTokens: 1, cache: { readTokens: 5, promptIncludesCache: true } }, prices["openai/gpt-x"]),
    { reason: "unpriced-cache-tokens" });
  const priced = responseCost({ promptTokens: 1_000_000, completionTokens: 1_000_000, cache: { readTokens: 500_000, promptIncludesCache: true } }, prices.other);
  assert.deepEqual(priced, { amount: 0.5 + 1 + 0.05, currency: "USD" });
  const total = new CostAccumulator();
  total.add({ promptTokens: 1_000_000, completionTokens: 0 }, prices["openai/gpt-x"]);
  total.add({ promptTokens: 1, completionTokens: 1 }, undefined);
  assert.deepEqual(total.snapshot(), { status: "partial", pricedResponses: 1, unpricedResponses: 1, reasons: ["no-price"], priceSource: "user-config", currency: "USD", amount: 2 });
  assert.equal(new CostAccumulator().snapshot().status, "unknown");
  assert.equal(new CostAccumulator().snapshot().amount, undefined);
});

test("prices are user-only configuration", async (t) => {
  const filtered = filterUntrustedProjectConfig({ version: 1, cost: { warnUsd: 5, prices: { m: { currency: "USD", inputPerMillion: 0, outputPerMillion: 0 } } },
    telemetry: { otel: { enabled: true } }, context: { repoMap: { enabled: true } } });
  assert.deepEqual(filtered.cost, { warnUsd: 5 });
  assert.equal(filtered.telemetry, undefined);
  assert.deepEqual(filtered.context, { repoMap: { enabled: true } });
  assert.deepEqual(untrustedProjectSettings({ cost: { prices: {} }, telemetry: {} }).sort(), ["cost.prices", "telemetry"]);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-cost-config-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "penguin.json"), JSON.stringify({ version: 1, cost: { prices: { m: { currency: "usd", inputPerMillion: 1, outputPerMillion: 1 } } } }));
  await assert.rejects(loadConfig({ penguinHome: dir, workspace: dir }), /currency/);
  await fs.writeFile(path.join(dir, "penguin.json"), JSON.stringify({ version: 1, compaction: { keepMessages: 0 } }));
  await assert.rejects(loadConfig({ penguinHome: dir, workspace: dir }), /keepMessages/);
});

test("attribution maps tools to capabilities and rolls up plugins", () => {
  assert.deepEqual(toolCapability("mcp__github__issues", "mcp", {}), { kind: "mcp", id: "github" });
  assert.deepEqual(toolCapability("anything", "mcp", {}, "linear"), { kind: "mcp", id: "linear" });
  assert.deepEqual(toolCapability("task", "subagent", { agent: "reviewer" }), { kind: "subagent", id: "reviewer" });
  assert.deepEqual(toolCapability("loadSkill", "builtin", { id: "pdf" }), { kind: "skill", id: "pdf" });
  assert.deepEqual(toolCapability("readFile", "builtin", { path: "/secret" }), { kind: "builtin", id: "readFile" });
  const attributor = new UsageAttributor("penguin", { "skill:pdf": "docs-plugin" });
  attributor.recordRequest([{ kind: "mcp", id: "github", schemaChars: 400 }], [{ kind: "skill", id: "pdf", chars: 80 }]);
  attributor.recordToolCall("skill", "pdf", { resultChars: 40, durationMs: 3 });
  attributor.recordToolCall("mcp", "github", { resultChars: 4, durationMs: 1, error: true });
  const snapshot = attributor.snapshot();
  const byKey = Object.fromEntries(snapshot.entries.map((entry) => [entry.key, entry]));
  assert.equal(snapshot.basis, "estimated-context");
  assert.equal(byKey["mcp:github"].schemaTokens, 100);
  assert.equal(byKey["mcp:github"].errors, 1);
  assert.equal(byKey["skill:pdf"].pluginId, "docs-plugin");
  assert.deepEqual([byKey["plugin:docs-plugin"].instructionTokens, byKey["plugin:docs-plugin"].resultTokens], [20, 10]);
  assert.equal(byKey["runtime:penguin"].calls, 1);
  assert.equal(mergeAttributions([snapshot, snapshot]).find((entry) => entry.key === "mcp:github").calls, 2);
  const origins = activePluginComponents([{ id: "p1", enabled: true, permissions: [], grantedPermissions: [], skills: [{ id: "s1" }], agents: [{ name: "a1" }] }]).origins;
  assert.deepEqual(origins, { "skill:s1": "p1", "subagent:a1": "p1" });
});

test("the loop aggregates cache stats, prices and rate limits without inventing values", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-usage-loop-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const responses = [
    { content: "", toolCalls: [{ id: "c1", name: "listFiles", args: { path: "." } }], finishReason: "tool_calls", model: "gpt-x",
      usage: { promptTokens: 1000, completionTokens: 10, cachedInputTokens: 600 }, cache: { readTokens: 600, promptIncludesCache: true },
      rateLimits: { source: "provider-headers", observedAt: "2026-12-12T00:00:00.000Z", buckets: [{ name: "requests", remaining: 9 }] } },
    { content: "done", toolCalls: [], finishReason: "stop", model: "gpt-x", usage: { promptTokens: 500, completionTokens: 5 } },
  ];
  const registry = new RateLimitRegistry();
  const result = await runAgentLoop({
    prompt: "go", workspace: dir, sandboxManager: new SandboxManager("off", [], dir), rateLimitRegistry: registry,
    provider: { id: "openai", async chat() { return responses.shift(); } },
    prices: { "openai/gpt-x": { currency: "USD", inputPerMillion: 1, outputPerMillion: 1, cachedInputPerMillion: 0.5 } },
  });
  assert.deepEqual(result.cache, { readTokens: 600, writeTokens: 0, reportedResponses: 1, unreportedResponses: 1, hitRate: 0.6 });
  assert.equal(result.usageDetails.reported.cachedInputTokens, 600);
  assert.equal(result.cost.status, "priced");
  assert.equal(result.cost.amount, (400 + 10 + 300 + 500 + 5) / 1_000_000);
  assert.equal(result.turnUsage.length, 2);
  assert.equal(result.turnUsage[0].cacheHitRate, 0.6);
  assert.equal(result.rateLimits.buckets[0].remaining, 9);
  assert.equal(registry.list()[0].providerId, "openai");
  assert.ok(result.attribution.entries.some((entry) => entry.key === "builtin:listFiles" && entry.calls === 1));
  const unpriced = await runAgentLoop({ prompt: "go", workspace: dir, sandboxManager: new SandboxManager("off", [], dir),
    provider: { id: "x", async chat() { return { content: "ok", toolCalls: [], finishReason: "stop" }; } } });
  assert.deepEqual(unpriced.cache, { reportedResponses: 0, unreportedResponses: 1 });
  assert.equal(unpriced.cost.status, "unknown");
  assert.deepEqual(unpriced.cost.reasons, ["no-price"]);
});
