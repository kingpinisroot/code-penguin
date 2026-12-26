// What a failed provider request tells the user: its cause and the provider's own words, never the response body.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { AnthropicProvider } from "../../src/llm/anthropic.ts";
import {
  isContextLimitError, plainErrorText, ProviderHttpError, ProviderNetworkError, ProviderResponseError, providerFailure,
} from "../../src/llm/errors.ts";
import { OpenAICompatibleProvider } from "../../src/llm/openaiCompatible.ts";

const openai = (message, code, type = "invalid_request_error") => JSON.stringify({ error: { message, type, param: null, code } });
const anthropic = (type, message) => JSON.stringify({ type: "error", error: { type, message }, request_id: "req_1" });

test("the answers of known providers name their cause", () => {
  for (const [status, body, kind, words] of [
    [401, openai("Incorrect API key provided.", "invalid_api_key"), "key", "Incorrect API key provided."],
    [401, anthropic("authentication_error", "invalid x-api-key"), "key", "invalid x-api-key"],
    [401, "", "key", ""],
    // Google and xAI answer 400 for a wrong key.
    [400, JSON.stringify([{ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }]), "key",
      "API key not valid. Please pass a valid API key."],
    [400, JSON.stringify({ code: "Client specified an invalid argument", error: "Incorrect API key provided: xa***yz." }), "key",
      "Incorrect API key provided: xa***yz."],
    [403, anthropic("permission_error", "Your API key does not have permission to use the specified resource"), "access",
      "Your API key does not have permission to use the specified resource"],
    [402, JSON.stringify({ error: { message: "Insufficient credits", code: 402 } }), "credit", "Insufficient credits"],
    [429, openai("You exceeded your current quota.", "insufficient_quota", "insufficient_quota"), "credit", "You exceeded your current quota."],
    [400, anthropic("invalid_request_error", "Your credit balance is too low to access the Anthropic API."), "credit",
      "Your credit balance is too low to access the Anthropic API."],
    [429, openai("Rate limit reached for requests", "rate_limit_exceeded", "requests"), "rate", "Rate limit reached for requests"],
    [529, anthropic("overloaded_error", "Overloaded"), "unavailable", "Overloaded"],
    [502, "<!DOCTYPE html><html><body><h1>Bad gateway</h1></body></html>", "unavailable", ""],
    [503, JSON.stringify({ error: { message: "Invalid API key service is down" } }), "unavailable", "Invalid API key service is down"],
    [404, JSON.stringify({ error: { message: "model 'x' not found", type: "not_found_error" } }), undefined, "model 'x' not found"],
    [400, JSON.stringify({ detail: "Unsupported parameter" }), undefined, "Unsupported parameter"],
    [400, '["The model does not exist"]', undefined, "The model does not exist"],
    [500, "<body><h1>Upstream secret</h1></body>", "unavailable", ""],
    [400, '"internal error"', undefined, "internal error"],
    [400, "Bad request", undefined, "Bad request"],
  ]) {
    const error = new ProviderHttpError(status, body);
    assert.equal(providerFailure(error)?.kind, kind, `${status} ${body}`);
    assert.equal(error.message, `Provider returned HTTP ${status}${words ? `: ${words}` : ""}`);
  }
  for (const [error, kind] of [
    [new ProviderNetworkError("connect ECONNREFUSED"), "network"],
    [new DOMException("Provider did not respond within 30s.", "TimeoutError"), "network"],
    [new ProviderResponseError("Provider stream ended before the turn finished.", undefined, true), "network"],
    [new ProviderResponseError("Provider stream error: overloaded_error: Overloaded", undefined, true), "unavailable"],
    [new ProviderResponseError("Provider stream error: rate_limit_error: Slow down", undefined, true), "rate"],
    [new ProviderResponseError("Provider stream error: authentication_error: Expired"), "key"],
    [new ProviderResponseError("Provider stream error: Upstream failed", 502, true), "unavailable"],
    [new ProviderResponseError("Provider sent an invalid stream event."), undefined],
    [new Error("401"), undefined],
  ]) assert.equal(providerFailure(error)?.kind, kind, error.message);
});

test("a full context is still recognized when only the code in the body says so", () => {
  const error = new ProviderHttpError(400, openai("Please shorten your input.", "context_length_exceeded"));
  assert.equal(isContextLimitError(error), true);
  assert.equal(error.message, "Provider returned HTTP 400: Please shorten your input.");
  assert.equal(isContextLimitError(new ProviderHttpError(400, openai("Bad tool schema", null))), false);
});

test("an error message keeps its words and loses every response body, also one that was cut off", () => {
  for (const [text, plain] of [
    ["Something broke.", "Something broke."],
    ["Unknown variable {name} in [1, 2]", "Unknown variable {name} in [1, 2]"],
    ['unexpected status 401 Unauthorized: {"error":{"message":"Bad \\"key\\"","code":"x"}}, url: https://api.example',
      'unexpected status 401 Unauthorized: Bad "key", url: https://api.example'],
    [`API Error: 401 ${anthropic("authentication_error", "invalid x-api-key")} · Please run /login`, "API Error: 401 invalid x-api-key · Please run /login"],
    ['Provider returned invalid JSON: {"id":"1","choices":[{"message":{"content":"A long ans...', "Provider returned invalid JSON"],
    ['HTTP 400: {"error":{"type":"x","message":"The request was too...', "HTTP 400: The request was too..."],
    [`HTTP 400: ${openai(openai("Inner words", "a"), "b")}`, "HTTP 400: Inner words"],
    ["HTTP 500: <html><head><title>Oops</title>", "HTTP 500"],
    ['HTTP 500: <?xml version="1.0"?><error/>', "HTTP 500"],
    ["HTTP 500: <!-- proxy --><body>oops</body>", "HTTP 500"],
    ["HTTP 400: []", "HTTP 400"],
    ['{"a":1}', ""],
  ]) assert.equal(plainErrorText(text), plain);
  // Deeply nested JSON string literals terminate safely without overflowing the stack.
  let nested = "boom";
  for (let i = 0; i < 12; i++) nested = JSON.stringify(nested);
  assert.equal(plainErrorText(nested), "");
});

test("a rate limit keeps the reset time that the provider sent, and an echoed key is gone", async (t) => {
  let headers = {};
  let status = 429;
  const server = createServer((_request, response) => response.writeHead(status, { "content-type": "application/json", ...headers })
    .end(openai("Incorrect API key provided: sk-inven****************3456.", "x")));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  for (const Provider of [OpenAICompatibleProvider, AnthropicProvider]) {
    const provider = new Provider({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, defaultModel: "m", apiKey: "invented", maxRetries: 0 });
    const failure = async () => {
      const error = await provider.chat({ model: "m", messages: [{ role: "user", content: "Hi" }] }).then(() => undefined, (reason) => reason);
      assert.equal(error.message, `Provider returned HTTP ${status}: Incorrect API key provided: [REDACTED].`);
      return error.failure;
    };
    const minutes = ({ retryAt }) => Math.round((Date.parse(retryAt) - Date.now()) / 60_000);
    status = 429;
    headers = { "retry-after": "3600" };
    assert.equal(minutes(await failure()), 60);
    headers = { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "10m0s", "x-ratelimit-remaining-tokens": "5",
      "x-ratelimit-reset-tokens": "2h0m0s" };
    assert.equal(minutes(await failure()), 10);
    for (headers of [{}, { "retry-after": "1e300" }]) assert.equal((await failure()).retryAt, undefined);
    status = 401;
    headers = { "retry-after": "3600" };
    assert.deepEqual(await failure(), { kind: "key" });
  }
});
