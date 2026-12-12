import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop } from "../../src/core/loop.ts";
import { retryProviderRequest, routeProviders } from "../../src/llm/routing.ts";
import { AnthropicProvider } from "../../src/llm/anthropic.ts";
import { OpenAICompatibleProvider } from "../../src/llm/openaiCompatible.ts";
import { ProviderHttpError, ProviderNetworkError, ProviderResponseError } from "../../src/llm/errors.ts";

const target = (id, model, chat) => ({
  id, model, name: id + " profile", profileId: id + "-id",
  async resolve() { return { provider: { id, chat }, model }; },
});

test("provider routing switches at the failed turn without replaying a completed tool call", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "penguin-provider-routing-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const requests = [];
  const call = { id: "write-1", name: "bash", args: { command: "printf x >> marker" } };
  const primary = target("first", "primary-model", async ({ model, messages }) => {
    requests.push(model);
    if (messages.at(-1).role === "tool") throw new ProviderHttpError(503, "");
    return { content: "", toolCalls: [call, call], contextWindow: 80_000 };
  });
  const secondary = target("second", "fallback-model", async ({ model, messages }) => {
    requests.push(model);
    assert.equal(messages.filter(({ role }) => role === "tool").length, 1);
    return { content: "Continued with the fallback.", toolCalls: [], model: "actual-fallback" };
  });
  const results = [];
  const result = await runAgentLoop({ prompt: "Write once.", workspace, model: primary.model,
    provider: routeProviders(primary, [secondary]), approveTool: async () => true,
    onResponse: (event) => results.push(event) });
  assert.deepEqual(requests, ["primary-model", "primary-model", "fallback-model"]);
  assert.equal(await readFile(join(workspace, "marker"), "utf8"), "x");
  assert.equal(result.finalContent, "Continued with the fallback.");
  assert.equal(result.contextWindow, undefined);
  assert.equal(result.requestedModel, "fallback-model");
  assert.equal(result.providerName, "second profile");
  assert.equal(results[1].providerProfileId, "second-id");
});

test("provider fallback does not replay visible deltas or continue an aborted or invalid request", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const fallback = target("fallback", "model", async () => {
    attempts++;
    return { content: "Fallback", toolCalls: [] };
  });
  const request = { messages: [], signal: controller.signal, onReasoning() {} };
  const active = target("primary", "model", async ({ onReasoning }) => {
    onReasoning("Visible thought");
    throw new ProviderNetworkError("Interrupted");
  });
  await assert.rejects(routeProviders(active, [fallback]).chat(request), /Interrupted/);
  const invalid = target("bad", "model", async () => { throw new ProviderHttpError(400, "Invalid request"); });
  await assert.rejects(routeProviders(invalid, [fallback]).chat(request), /Invalid request/);
  controller.abort();
  await assert.rejects(routeProviders(active, [fallback]).chat(request), { name: "AbortError" });
  assert.equal(attempts, 0);
});

test("retry budget uses exponential backoff and honors Retry-After", async () => {
  const waits = [];
  let attempts = 0;
  await assert.rejects(retryProviderRequest(async () => {
    attempts++;
    throw new ProviderNetworkError("offline");
  }, 4, 200, undefined, async (ms) => { waits.push(ms); }), /gave up after 5 attempts/);
  assert.equal(attempts, 5);
  assert.equal(waits.length, 4);
  for (const [index, wait] of waits.entries()) {
    const base = 200 * 2 ** index;
    assert.ok(wait >= base && wait <= base + 250, `wait ${index}: ${wait}`);
  }

  waits.length = 0;
  attempts = 0;
  const recovered = await retryProviderRequest(async () => {
    if (++attempts === 1) throw new ProviderHttpError(429, "slow down", 5000);
    return "ok";
  }, 5, 200, undefined, async (ms) => { waits.push(ms); });
  assert.equal(recovered, "ok");
  assert.deepEqual(waits, [5000]);
});

test("retry status reports every attempt and the backoff before the next one", async () => {
  const statuses = [];
  let attempts = 0;
  const result = await retryProviderRequest(async () => {
    if (++attempts < 3) throw new ProviderNetworkError("offline");
    return "ok";
  }, 2, 100, undefined, async () => {}, (status) => statuses.push(status));
  assert.equal(result, "ok");
  assert.deepEqual(statuses.map(({ phase, attempt, maxAttempts }) => [phase, attempt, maxAttempts]), [
    ["request", 1, 3], ["retry", 1, 3], ["request", 2, 3], ["retry", 2, 3], ["request", 3, 3],
  ]);
  const waits = statuses.filter(({ phase }) => phase === "retry").map(({ delayMs }) => delayMs);
  assert.ok(waits[0] >= 100 && waits[0] <= 150, String(waits[0]));
  assert.ok(waits[1] >= 200 && waits[1] <= 300, String(waits[1]));
});

test("timeouts retry only before visible output", async () => {
  let attempts = 0;
  const timeout = () => new DOMException("The provider stream was idle for 120s.", "TimeoutError");
  const recovered = await retryProviderRequest(async () => {
    if (++attempts === 1) throw timeout();
    return "ok";
  }, 1, 0, undefined, async () => {});
  assert.equal(recovered, "ok");
  assert.equal(attempts, 2);

  attempts = 0;
  await assert.rejects(retryProviderRequest(async (markVisible) => {
    attempts++;
    markVisible();
    throw timeout();
  }, 5, 0, undefined, async () => {}), { name: "TimeoutError" });
  assert.equal(attempts, 1);
});

test("permanent HTTP errors and truncated streams are classified correctly", async () => {
  let attempts = 0;
  await assert.rejects(retryProviderRequest(async () => {
    attempts++;
    throw new ProviderHttpError(400, "bad request");
  }, 5, 0, undefined, async () => {}), /HTTP 400/);
  assert.equal(attempts, 1);

  attempts = 0;
  const truncated = await retryProviderRequest(async () => {
    if (++attempts === 1) throw new ProviderResponseError("stream ended", undefined, true);
    return "recovered";
  }, 1, 0, undefined, async () => {});
  assert.equal(truncated, "recovered");
  assert.equal(attempts, 2);
});

test("stream transport errors retry before output and never replay a displayed delta", async () => {
  const encode = new TextEncoder();
  let attempts = 0;
  const available = new OpenAICompatibleProvider({ baseUrl: "https://example.test", retryDelayMs: 0,
    fetchImpl: async () => {
      if (++attempts === 1) return new Response(new ReadableStream({
        start(stream) { stream.error(new TypeError("disconnected")); },
      }), { headers: { "content-type": "text/event-stream" } });
      return Response.json({ choices: [{ message: { content: "Recovered" } }] });
    } });
  assert.equal((await available.chat({ messages: [], onDelta() {} })).content, "Recovered");
  assert.equal(attempts, 2);

  let stream;
  attempts = 0;
  const interrupted = new OpenAICompatibleProvider({ baseUrl: "https://example.test", retryDelayMs: 0,
    fetchImpl: async () => {
      attempts++;
      return new Response(new ReadableStream({ start(controller) {
        stream = controller;
        stream.enqueue(encode.encode('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n'));
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
  await assert.rejects(interrupted.chat({ messages: [], onDelta(text) {
    assert.equal(text, "Partial");
    stream.error(new TypeError("disconnected"));
  } }), ProviderNetworkError);
  assert.equal(attempts, 1);
});

test("model discovery uses the configured credential and supports Anthropic pagination", async () => {
  const calls = [];
  const fetchImpl = async (target, options) => {
    const url = new URL(target);
    calls.push({ url, options });
    const data = url.searchParams.has("after_id") ? { data: [{ id: "second-model" }] }
      : { data: [{ id: "first-model" }, { id: "secret-discovery-credential" }, { id: "first-model" }], has_more: true, last_id: "cursor" };
    return Response.json(data);
  };
  const apiKey = "secret-discovery-credential";
  const openai = new OpenAICompatibleProvider({ baseUrl: "https://example.test/v1", apiKey, fetchImpl });
  const anthropic = new AnthropicProvider({ baseUrl: "https://example.test", apiKey, fetchImpl });
  assert.deepEqual(await openai.listModels(), ["first-model"]);
  assert.deepEqual(await anthropic.listModels(), ["first-model", "second-model"]);
  assert.deepEqual(calls.map(({ url }) => url.pathname + url.search), ["/v1/models", "/v1/models", "/v1/models?after_id=cursor"]);
  assert.equal(calls[0].options.headers.Authorization, "Bearer " + apiKey);
  assert.equal(calls[1].options.headers["x-api-key"], apiKey);
  assert.ok(calls.every(({ options }) => options.redirect === "error"));
});
