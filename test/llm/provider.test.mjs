// PENGUIN: LLM layer tests. Uses real .ts modules via tsx and a local
// node:http server as the fake provider. No real network access.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";

import {
  OpenAICompatibleProvider,
  ProviderHttpError,
} from "../../src/llm/openaiCompatible.ts";
import { AnthropicProvider } from "../../src/llm/anthropic.ts";
import { MockLlmProvider } from "../fixtures/localMock.ts";
import { PROVIDER_RETRY, routeProviders } from "../../src/llm/routing.ts";
import { reasoningCapabilities } from "../../src/llm/reasoning.ts";
import {
  createConfiguredProvider,
  PROVIDER_ALIASES,
  PROVIDER_REGISTRY,
  endpointAdapter,
} from "../../src/llm/registry.ts";

/** Start an HTTP server that records requests and lets each test script replies. */
async function startServer(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      const request = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        raw,
        body: raw ? JSON.parse(raw) : undefined,
      };
      requests.push(request);
      await handler(request, res, requests.length);
    } catch (error) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: String(error) }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function completion(content, extra = {}) {
  return {
    choices: [
      {
        message: { role: "assistant", content, ...extra.message },
        finish_reason: extra.finishReason ?? "stop",
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  };
}

test("reasoning effort maps to supported provider models and falls back without unsupported fields", async (t) => {
  const server = await startServer((request, res) => {
    if (request.url.endsWith("/messages")) {
      sendJson(res, 200, { content: [{ type: "text", text: "Claude" }], stop_reason: "end_turn" });
    } else if (request.body.model === "o3-mini") {
      sendJson(res, 401, { error: "Unauthorized" });
    } else sendJson(res, 200, completion("Fallback"));
  });
  t.after(() => server.close());
  const chat = new OpenAICompatibleProvider({ id: "openai", baseUrl: server.baseUrl, apiKey: "fixture" });
  const anthropic = new AnthropicProvider({ baseUrl: server.baseUrl, apiKey: "fixture" });
  const messages = [{ role: "user", content: "Check effort." }];
  const primary = { id: "openai", model: "o3-mini", resolve: async () => ({ provider: chat, model: "o3-mini" }) };
  const fallback = { id: "openai", model: "gpt-4o-mini", resolve: async () => ({ provider: chat, model: "gpt-4o-mini" }) };
  const response = await routeProviders(primary, [fallback]).chat({ messages, temperature: 0.3, reasoning: "high" });
  assert.equal(response.content, "Fallback");
  assert.equal(response.route.model, "gpt-4o-mini");
  assert.equal(server.requests[0].body.reasoning_effort, "high");
  assert.ok(!Object.hasOwn(server.requests[0].body, "temperature"));
  assert.ok(!Object.hasOwn(server.requests[1].body, "reasoning_effort"));
  assert.equal(server.requests[1].body.temperature, 0.3);
  await anthropic.chat({ messages, model: "claude-sonnet-4-6", reasoning: "low" });
  await anthropic.chat({ messages, model: "claude-sonnet-4-5", reasoning: "low" });
  assert.deepEqual(server.requests[2].body.output_config, { effort: "low" });
  assert.ok(!Object.hasOwn(server.requests[3].body, "output_config"));
  assert.deepEqual(reasoningCapabilities("openai-compatible", "o3-mini").modes, ["default"]);
});

test("a fallback from DeepSeek to official OpenAI never sends reasoning_content", async (t) => {
  const server = await startServer((request, res) => {
    if (request.url.startsWith("/deepseek")) sendJson(res, 503, { error: "Service unavailable" });
    else sendJson(res, 200, completion("Fallback answer"));
  });
  t.after(() => server.close());
  const deepseek = new OpenAICompatibleProvider({ id: "deepseek", baseUrl: `${server.baseUrl}/deepseek`, apiKey: "fixture", maxRetries: 0 });
  const openai = new OpenAICompatibleProvider({ id: "openai", baseUrl: `${server.baseUrl}/openai`, apiKey: "fixture", maxRetries: 0 });
  const messages = [
    { role: "user", content: "Fix the bug." },
    { role: "assistant", content: "", reasoning: "Inspect the file first.", toolCalls: [{ id: "c1", name: "readFile", args: { path: "a.ts" } }] },
    { role: "tool", content: "{\"ok\":true}", toolCallId: "c1" },
  ];
  const primary = { id: "deepseek", model: "deepseek-reasoner", resolve: async () => ({ provider: deepseek, model: "deepseek-reasoner" }) };
  const fallback = { id: "openai", model: "gpt-4o-mini", resolve: async () => ({ provider: openai, model: "gpt-4o-mini" }) };
  const response = await routeProviders(primary, [fallback]).chat({ messages });
  assert.equal(response.content, "Fallback answer");
  const [first, second] = server.requests;
  assert.ok(first.url.startsWith("/deepseek"));
  assert.equal(first.body.messages[1].reasoning_content, "Inspect the file first.", "DeepSeek keeps the reasoning roundtrip");
  assert.ok(second.url.startsWith("/openai"));
  assert.ok(!second.raw.includes("reasoning_content"), "official OpenAI never receives reasoning_content");
  assert.equal(second.body.messages[1].tool_calls[0].id, "c1");

  // OpenAI-compatible and Ollama endpoints keep replaying reasoning.
  for (const id of ["openai-compatible", "ollama"]) {
    const provider = new OpenAICompatibleProvider({ id, baseUrl: `${server.baseUrl}/${id}`, apiKey: "fixture", maxRetries: 0 });
    await provider.chat({ messages, model: "fixture" });
    assert.equal(server.requests.at(-1).body.messages[1].reasoning_content, "Inspect the file first.", id);
  }
});

test("OpenAI-compatible: sends the normalized request shape", async (t) => {
  const server = await startServer((request, res) => {
    sendJson(res, 200, {
      choices: [
        {
          message: {
            role: "assistant",
            content: "Working on it",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "bash", arguments: '{"command":"ls -la"}' },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    });
  });
  t.after(() => server.close());

  const provider = new OpenAICompatibleProvider({
    baseUrl: `${server.baseUrl}/v1`,
    apiKey: "test-key-123",
    defaultModel: "test-model",
  });
  const response = await provider.chat({
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_0", name: "bash", args: { command: "pwd" } }],
      },
      { role: "tool", content: "/tmp", toolCallId: "call_0" },
    ],
    tools: [
      {
        name: "bash",
        description: "Run a shell command",
        inputSchema: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
      },
    ],
  });

  assert.equal(server.requests.length, 1);
  const request = server.requests[0];
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.headers.authorization, "Bearer test-key-123");
  assert.equal(request.body.model, "test-model");
  assert.equal(request.body.tool_choice, "auto");

  // System + tool history serializes into the OpenAI wire format.
  assert.deepEqual(request.body.messages[0], {
    role: "system",
    content: "You are helpful.",
  });
  assert.deepEqual(request.body.messages[1], { role: "user", content: "list files" });
  assert.deepEqual(request.body.messages[2].tool_calls, [
    {
      id: "call_0",
      type: "function",
      function: { name: "bash", arguments: '{"command":"pwd"}' },
    },
  ]);
  assert.equal(request.body.messages[3].role, "tool");
  assert.equal(request.body.messages[3].tool_call_id, "call_0");

  // Tool schema is advertised as an OpenAI function.
  assert.deepEqual(request.body.tools, [
    {
      type: "function",
      function: {
        name: "bash",
        description: "Run a shell command",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
      },
    },
  ]);

  // Response normalizes text, Object args, finish reason and usage.
  assert.equal(response.content, "Working on it");
  assert.deepEqual(response.toolCalls, [
    { id: "call_1", name: "bash", args: { command: "ls -la" } },
  ]);
  assert.equal(response.finishReason, "tool_calls");
  assert.deepEqual(response.usage, {
    promptTokens: 11,
    completionTokens: 7,
    totalTokens: 18,
  });
});

test("OpenAI-compatible: omits Authorization when no key is configured", async (t) => {
  const server = await startServer((request, res) => {
    assert.equal(request.headers.authorization, undefined);
    sendJson(res, 200, completion("No auth needed"));
  });
  t.after(() => server.close());

  const provider = new OpenAICompatibleProvider({
    baseUrl: `${server.baseUrl}/v1`,
    defaultModel: "llama3",
  });
  const response = await provider.chat({
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(response.content, "No auth needed");
  assert.deepEqual(response.toolCalls, []);
  assert.equal(server.requests[0].body.model, "llama3");
});

test("OpenAI-compatible: preserves the actual response model and context window", async (t) => {
  const server = await startServer((_request, res) => {
    sendJson(res, 200, { ...completion("served"), model: "model-resolved-by-api", context_window: 65_536 });
  });
  t.after(() => server.close());

  const provider = new OpenAICompatibleProvider({ baseUrl: `${server.baseUrl}/v1`, defaultModel: "configured-model" });
  const response = await provider.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(response.model, "model-resolved-by-api");
  assert.equal(response.contextWindow, 65_536);
  assert.equal(response.usage.promptTokens, 3);
});

test("OpenAI-compatible: parses a normal large JSON response intact", async (t) => {
  const content = "x".repeat(5000);
  const server = await startServer((request, res) => {
    sendJson(res, 200, completion(content));
  });
  t.after(() => server.close());

  const provider = new OpenAICompatibleProvider({
    baseUrl: `${server.baseUrl}/v1`,
    defaultModel: "test-model",
  });
  const response = await provider.chat({
    messages: [{ role: "user", content: "long answer please" }],
  });
  assert.equal(response.content, content);
});

test("OpenAI-compatible: 401 is readable, truncated and never leaks the key", async (t) => {
  const secret = "local-secret-key-987654";
  const server = await startServer((request, res) => {
    sendJson(res, 401, {
      error: {
        message: `Incorrect API key provided: ${secret}`,
        authorization: `Bearer ${secret}`,
      },
    });
  });
  t.after(() => server.close());

  const provider = new OpenAICompatibleProvider({
    baseUrl: `${server.baseUrl}/v1`,
    apiKey: secret,
    retryDelayMs: 0,
  });
  await assert.rejects(
    provider.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.ok(error instanceof ProviderHttpError);
      assert.equal(error.status, 401);
      assert.match(error.message, /HTTP 401/);
      assert.ok(!error.message.includes(secret), "API key leaked in error");
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    },
  );
  // 401 must not be retried.
  assert.equal(server.requests.length, 1);
});

test("OpenAI-compatible: 400/403/404 are not retried", async (t) => {
  const server = await startServer((request, res) => {
    sendJson(res, 404, { error: { message: "model not found" } });
  });
  t.after(() => server.close());

  const provider = new OpenAICompatibleProvider({
    baseUrl: `${server.baseUrl}/v1`,
    retryDelayMs: 0,
  });
  await assert.rejects(
    provider.chat({ messages: [{ role: "user", content: "hi" }] }),
    /HTTP 404/,
  );
  assert.equal(server.requests.length, 1);
});

test("OpenAI-compatible: retries 429 and succeeds", async (t) => {
  const server = await startServer((request, res, count) => {
    if (count === 1) {
      sendJson(res, 429, { error: { message: "rate limited" } });
      return;
    }
    sendJson(res, 200, completion("recovered from 429"));
  });
  t.after(() => server.close());

  const provider = new OpenAICompatibleProvider({
    baseUrl: `${server.baseUrl}/v1`,
    retryDelayMs: 0,
  });
  const response = await provider.chat({
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(response.content, "recovered from 429");
  assert.equal(server.requests.length, 2);
});

test("OpenAI-compatible: retries network errors then fails after the retry budget", async () => {
  let attempts = 0;
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    retryDelayMs: 0,
    fetchImpl: async () => {
      attempts++;
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(
    provider.chat({ messages: [{ role: "user", content: "hi" }] }),
    /gave up after 6 attempts/,
  );
  assert.equal(attempts, 6);
});

test("OpenAI-compatible: retries a network error and recovers", async () => {
  let attempts = 0;
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    retryDelayMs: 0,
    fetchImpl: async () => {
      attempts++;
      if (attempts === 1) throw new TypeError("fetch failed");
      return new Response(JSON.stringify(completion("recovered")), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const statuses = [];
  const response = await provider.chat({
    messages: [{ role: "user", content: "hi" }],
    onStatus: (status) => statuses.push(status),
  });
  assert.equal(response.content, "recovered");
  assert.equal(attempts, 2);
  assert.deepEqual(statuses.map(({ phase, attempt }) => [phase, attempt]),
    [["request", 1], ["retry", 1], ["request", 2]]);
});

test("OpenAI-compatible: rejects invalid JSON and invalid tool arguments", async (t) => {
  const server = await startServer((request, res) => {
    if (request.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>not json</html>");
    }
  });
  t.after(() => server.close());

  const provider = new OpenAICompatibleProvider({
    baseUrl: `${server.baseUrl}/v1`,
    retryDelayMs: 0,
  });
  await assert.rejects(
    provider.chat({ messages: [{ role: "user", content: "hi" }] }),
    /invalid JSON/i,
  );

  const badArgs = new OpenAICompatibleProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "bad_1",
                    type: "function",
                    function: { name: "bash", arguments: "{not json" },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  await assert.rejects(
    badArgs.chat({ messages: [{ role: "user", content: "hi" }] }),
    /Failed to parse tool_call arguments/,
  );
});

test("registry: all aliases are registered and exposed", () => {
  for (const alias of PROVIDER_ALIASES) {
    assert.equal(typeof PROVIDER_REGISTRY[alias], "function", `missing alias ${alias}`);
  }
  assert.equal(typeof PROVIDER_REGISTRY["openai"], "function");
  assert.equal(typeof PROVIDER_REGISTRY["deepseek"], "function");
  assert.equal(typeof PROVIDER_REGISTRY["ollama"], "function");
});

test("createConfiguredProvider: honors provider/baseUrl/model/apiKeyEnv", async (t) => {
  const server = await startServer((request, res) => {
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.headers.authorization, "Bearer sk-injected-env");
    assert.equal(request.body.model, "deepseek-reasoner");
    sendJson(res, 200, completion("configured"));
  });
  t.after(() => server.close());

  const { provider, model } = await createConfiguredProvider(
    {
      provider: "deepseek",
      baseUrl: `${server.baseUrl}/v1`,
      model: "deepseek-reasoner",
      apiKeyEnv: "MY_DEEPSEEK_KEY",
    },
    { MY_DEEPSEEK_KEY: "sk-injected-env" },
  );
  assert.equal(model, "deepseek-reasoner");
  assert.equal(provider.id, "deepseek");
  const response = await provider.chat({
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(response.content, "configured");
});

test("createConfiguredProvider: deepseek env fallback order and ollama no-auth", async (t) => {
  const server = await startServer((request, res) => {
    sendJson(res, 200, completion("ok"));
  });
  t.after(() => server.close());

  const deepseek = await createConfiguredProvider(
    { provider: "deepseek", baseUrl: `${server.baseUrl}/v1` },
    { DEEPSEEK_API_KEY: "deepseek-env-key", PENGUIN_API_KEY: "penguin-key" },
  );
  assert.equal(deepseek.model, "deepseek-chat");
  await deepseek.provider.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(
    server.requests.at(-1).headers.authorization,
    "Bearer deepseek-env-key",
  );

  const ollama = await createConfiguredProvider(
    { provider: "ollama", baseUrl: `${server.baseUrl}/v1` },
    {},
  );
  assert.equal(ollama.model, "llama3");
  await ollama.provider.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(server.requests.at(-1).headers.authorization, undefined);
});

test("createConfiguredProvider: defaults, env model, unknown provider and missing key errors", async (t) => {
  const server = await startServer((request, res) => {
    assert.equal(request.body.model, "env-model");
    sendJson(res, 200, completion("env configured"));
  });
  t.after(() => server.close());

  const { provider, model } = await createConfiguredProvider(undefined, {
    PENGUIN_OPENAI_BASE_URL: `${server.baseUrl}/v1`,
    PENGUIN_OPENAI_MODEL: "env-model",
  });
  assert.equal(provider.id, "openai-compatible");
  assert.equal(model, "env-model");
  await provider.chat({ messages: [{ role: "user", content: "hi" }] });

  await assert.rejects(
    createConfiguredProvider({ provider: "does-not-exist" }, {}),
    (error) => {
      assert.equal(error.name, "ConfigError");
      assert.match(error.message, /Unknown provider "does-not-exist"/);
      assert.match(error.message, /deepseek/);
      return true;
    },
  );

  await assert.rejects(
    createConfiguredProvider({ provider: "deepseek" }, {}),
    (error) => {
      assert.equal(error.name, "ConfigError");
      assert.match(error.message, /Missing API key/i);
      assert.match(error.message, /DEEPSEEK_API_KEY/);
      return true;
    },
  );
});

test("the removed offline provider cannot be resolved", async () => {
  await assert.rejects(createConfiguredProvider({ provider: "mock" }, {}), /Unknown provider/);
});

test("Anthropic: body shape (system, tool results, max_tokens) and usage", async (t) => {
  const server = await startServer((request, res) => {
    assert.equal(request.url, "/v1/messages");
    assert.equal(request.headers["anthropic-version"], "2023-06-01");
    assert.equal(request.headers["x-api-key"], "anthropic-test-key");

    const body = request.body;
    assert.equal(body.model, "claude-test");
    assert.equal(body.max_tokens, 1234);
    assert.equal(body.system, "You are Penguin.\n\nBe terse.");
    assert.deepEqual(body.tools, [
      {
        name: "bash",
        description: "Run a shell command",
        input_schema: { type: "object", properties: { command: { type: "string" } } },
      },
    ]);

    // Consecutive tool results and the following user text become one user turn.
    assert.deepEqual(body.messages, [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_1", name: "bash", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "a.txt" },
          { type: "tool_result", tool_use_id: "toolu_2", content: "b.txt" },
          { type: "text", text: "continue" },
        ],
      },
    ]);

    sendJson(res, 200, {
      type: "message",
      role: "assistant",
      content: [
        { type: "text", text: "ok" },
        { type: "tool_use", id: "toolu_9", name: "readFile", input: { path: "a.txt" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 5 },
      model: "claude-actual",
      context_window: 200_000,
    });
  });
  t.after(() => server.close());

  const provider = new AnthropicProvider({
    baseUrl: server.baseUrl,
    apiKey: "anthropic-test-key",
    defaultModel: "claude-test",
    maxTokens: 1234,
  });
  const response = await provider.chat({
    messages: [
      { role: "system", content: "You are Penguin." },
      { role: "system", content: "Be terse." },
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "toolu_1", name: "bash", args: { command: "ls" } }],
      },
      { role: "tool", content: "a.txt", toolCallId: "toolu_1" },
      { role: "tool", content: "b.txt", toolCallId: "toolu_2" },
      { role: "user", content: "continue" },
    ],
    tools: [
      {
        name: "bash",
        description: "Run a shell command",
        inputSchema: { type: "object", properties: { command: { type: "string" } } },
      },
    ],
  });

  assert.equal(response.content, "ok");
  assert.deepEqual(response.toolCalls, [
    { id: "toolu_9", name: "readFile", args: { path: "a.txt" } },
  ]);
  assert.equal(response.finishReason, "tool_use");
  assert.equal(response.model, "claude-actual");
  assert.equal(response.contextWindow, 200_000);
  assert.deepEqual(response.usage, {
    promptTokens: 10,
    completionTokens: 5,
  });
});

test("Anthropic: HTTP errors are readable and redact the key", async (t) => {
  const secret = "anthropic-local-secret-123";
  const server = await startServer((request, res) => {
    sendJson(res, 500, { error: { message: `bad key ${secret}` } });
  });
  t.after(() => server.close());

  const provider = new AnthropicProvider({
    baseUrl: server.baseUrl,
    apiKey: secret,
    defaultModel: "claude-test",
    // Only the waits are left out; the number of attempts stays the production default.
    retryDelayMs: 0,
  });
  await assert.rejects(
    provider.chat({ messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.match(error.message, /HTTP 500/);
      assert.ok(!error.message.includes(secret), "Anthropic key leaked in error");
      return true;
    },
  );
  assert.equal(server.requests.length, PROVIDER_RETRY.retries + 1, "every attempt reaches the server");
});

test("mock: deterministic final response and bash/read/write/glob/grep tool prompts", async () => {
  const provider = new MockLlmProvider();

  const final = await provider.chat({
    messages: [{ role: "user", content: "just answer" }],
  });
  assert.deepEqual(final, {
    content: "Done (mock response).",
    toolCalls: [],
    finishReason: "stop",
  });

  const cases = [
    ["ls src", "bash", { command: "ls src" }],
    ['read file "README.md"', "readFile", { path: "README.md" }],
    [
      'write to "notes.txt" with hello world',
      "writeFile",
      { path: "notes.txt", content: "hello world" },
    ],
    ['find files matching "**/*.ts"', "glob", { pattern: "**/*.ts" }],
    ['search for "TODO" in src', "grep", { pattern: "TODO", path: "src" }],
    ['search for "TODO" in project', "grep", { pattern: "TODO", path: "." }],
  ];
  for (const [prompt, tool, args] of cases) {
    const response = await provider.chat({
      messages: [{ role: "user", content: prompt }],
    });
    assert.equal(response.toolCalls.length, 1, prompt);
    assert.equal(response.toolCalls[0].name, tool);
    assert.deepEqual(response.toolCalls[0].args, args);
    assert.equal(response.content, "");
    assert.equal(typeof response.toolCalls[0].id, "string");
  }
});

test("mock: returns a final answer once the tool result is in the history", async () => {
  const provider = new MockLlmProvider();
  const first = await provider.chat({
    messages: [{ role: "user", content: "ls src" }],
  });
  const call = first.toolCalls[0];
  const second = await provider.chat({
    messages: [
      { role: "user", content: "ls src" },
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", content: "a.ts", toolCallId: call.id },
    ],
  });
  assert.deepEqual(second, {
    content: "Done (mock response).",
    toolCalls: [],
    finishReason: "stop",
  });
});

test("Anthropic sends attachment images as vision blocks and leaves other sources as references", async (t) => {
  const { mkdtemp, rm, symlink, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "penguin-provider-attachments-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO5sAAAAASUVORK5CYII=";
  await writeFile(join(directory, "image.png"), Buffer.from(png, "base64"));
  await writeFile(join(directory, "not-an-image.png"), "<html>Untrusted markup</html>");
  await symlink("image.png", join(directory, "replacement.png"));
  let request;
  const provider = new AnthropicProvider({
    baseUrl: "https://fixture.invalid/v1",
    fetchImpl: async (_url, init) => {
      request = JSON.parse(init.body);
      return Response.json({ content: [{ type: "text", text: "I see the image." }] });
    },
  });
  const result = await provider.chat({ messages: [{
    role: "user", content: "Describe this.",
    attachments: ["image.png", "not-an-image.png", "replacement.png"].map((name) =>
      ({ id: name, name, path: join(directory, name), kind: "file" })),
  }] });
  assert.equal(result.content, "I see the image.");
  assert.deepEqual(request.messages, [{ role: "user", content: [
    { type: "text", text: "Describe this." },
    { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
  ] }]);
});

test("maxTokens is omitted by default, configurable, overridable per request and range-checked", async () => {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify(completion("ok")), { status: 200, headers: { "content-type": "application/json" } });
  };
  const messages = [{ role: "user", content: "hi" }];
  await new OpenAICompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", fetchImpl }).chat({ messages });
  assert.ok(!Object.hasOwn(bodies.at(-1), "max_tokens"));
  assert.ok(!Object.hasOwn(bodies.at(-1), "max_completion_tokens"));

  const gateway = new OpenAICompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", fetchImpl, maxTokens: 2048 });
  await gateway.chat({ messages });
  assert.equal(bodies.at(-1).max_tokens, 2048);
  await gateway.chat({ messages, maxTokens: 64 });
  assert.equal(bodies.at(-1).max_tokens, 64);
  // Only OpenAI reasoning-era models take max_completion_tokens.
  await gateway.chat({ messages, model: "gpt-5-mini" });
  assert.equal(bodies.at(-1).max_tokens, 2048);

  const openai = new OpenAICompatibleProvider({ id: "openai", baseUrl: "http://127.0.0.1:9/v1", fetchImpl, maxTokens: 4096 });
  await openai.chat({ messages, model: "gpt-5-mini" });
  assert.equal(bodies.at(-1).max_completion_tokens, 4096);
  assert.ok(!Object.hasOwn(bodies.at(-1), "max_tokens"));
  await openai.chat({ messages, model: "o3" });
  assert.equal(bodies.at(-1).max_completion_tokens, 4096);
  await openai.chat({ messages, model: "gpt-4o-mini" });
  assert.equal(bodies.at(-1).max_tokens, 4096);
  assert.ok(!Object.hasOwn(bodies.at(-1), "max_completion_tokens"));
  await openai.chat({ messages, model: "gpt-4o-mini", maxTokens: 1_000_000 });
  assert.equal(bodies.at(-1).max_tokens, 1_000_000);

  for (const invalid of [0, -1, 1.5, 1_000_001, Number.NaN, Number.POSITIVE_INFINITY, "100"]) {
    assert.throws(() => new OpenAICompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", fetchImpl, maxTokens: invalid }), /maxTokens/);
    assert.throws(() => new AnthropicProvider({ apiKey: "k", fetchImpl, maxTokens: invalid }), /maxTokens/);
    await assert.rejects(gateway.chat({ messages, maxTokens: invalid }), /maxTokens/);
  }
  await assert.rejects(gateway.chat({ messages, maxTokens: null }), /maxTokens/);

  const anthropicFetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
      { status: 200, headers: { "content-type": "application/json" } });
  };
  await new AnthropicProvider({ apiKey: "k", fetchImpl: anthropicFetch }).chat({ messages });
  assert.equal(bodies.at(-1).max_tokens, 16_384);
  const anthropic = new AnthropicProvider({ apiKey: "k", fetchImpl: anthropicFetch, maxTokens: 32_000 });
  await anthropic.chat({ messages });
  assert.equal(bodies.at(-1).max_tokens, 32_000);
  await anthropic.chat({ messages, maxTokens: 500 });
  assert.equal(bodies.at(-1).max_tokens, 500);
  await assert.rejects(anthropic.chat({ messages, maxTokens: 0 }), /maxTokens/);
});

test("registry forwards a configured maxTokens to the provider", async () => {
  const { provider } = await createConfiguredProvider({ provider: "ollama", baseUrl: "http://127.0.0.1:9/v1", maxTokens: 777 }, {});
  let body;
  provider.fetchImpl = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify(completion("ok")), { status: 200, headers: { "content-type": "application/json" } });
  };
  await provider.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(body.max_tokens, 777);
});

test("onStatus alone does not switch a request to streaming", async () => {
  let body;
  const provider = new OpenAICompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", fetchImpl: async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify(completion("ok")), { status: 200, headers: { "content-type": "application/json" } });
  } });
  await provider.chat({ messages: [{ role: "user", content: "hi" }], onStatus: () => {} });
  assert.ok(!Object.hasOwn(body, "stream"));
  await provider.chat({ messages: [{ role: "user", content: "hi" }], onReasoningDelta: () => {} });
  assert.equal(body.stream, true);
});

test("openai-compatible adapter pointing at api.openai.com strips reasoning_content on wire messages", async () => {
  let body;
  const provider = new OpenAICompatibleProvider({
    id: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body);
      return new Response(JSON.stringify(completion("ok")), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  await provider.chat({
    model: "gpt-4o",
    messages: [
      { role: "user", content: "inspect" },
      { role: "assistant", content: "", reasoning: "hidden step", toolCalls: [{ id: "c1", name: "listFiles", args: { path: "." } }] },
      { role: "tool", content: "[]", toolCallId: "c1" },
    ],
  });
  assert.equal(Object.hasOwn(body.messages[1], "reasoning_content"), false);
});

/** The credential a provider spec would send, without any network access. */
async function sentKey(spec, env) {
  const original = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, { headers }) => {
    sent = headers.Authorization?.replace("Bearer ", "") ?? headers["x-api-key"];
    return Response.json({ choices: [{ message: { content: "ok" } }], content: [{ type: "text", text: "ok" }] });
  };
  try {
    const { provider } = await createConfiguredProvider(spec, env);
    await provider.chat({ messages: [{ role: "user", content: "hi" }] });
    return sent;
  } finally { globalThis.fetch = original; }
}

test("implicit vendor keys go only to their own vendor's host", async () => {
  const vendors = { OPENAI_API_KEY: "openai-key", DEEPSEEK_API_KEY: "deepseek-key", ANTHROPIC_API_KEY: "anthropic-key" };
  const generic = { provider: "openai-compatible" };
  assert.equal(await sentKey(generic, { DEEPSEEK_API_KEY: "deepseek-key" }), undefined);
  assert.equal(await sentKey(generic, vendors), "openai-key");
  assert.equal(await sentKey({ ...generic, baseUrl: "https://api.deepseek.com/v1" }, vendors), "deepseek-key");
  assert.equal(await sentKey({ provider: "anthropic", baseUrl: "https://api.deepseek.com/anthropic" }, vendors), "deepseek-key");
  await assert.rejects(sentKey({ provider: "openai", baseUrl: "https://api.deepseek.com/v1" }, { OPENAI_API_KEY: "openai-key" }), /DEEPSEEK_API_KEY/);
  await assert.rejects(sentKey({ provider: "openai", baseUrl: "https://api.openai.com/v1" }, { DEEPSEEK_API_KEY: "deepseek-key" }), /Missing API key/);
});

test("a custom endpoint never receives a vendor key implicitly", async () => {
  const vendors = { OPENAI_API_KEY: "openai-key", DEEPSEEK_API_KEY: "deepseek-key", ANTHROPIC_API_KEY: "anthropic-key" };
  const custom = "https://gateway.example/v1";
  assert.equal(await sentKey({ provider: "openai-compatible", baseUrl: custom }, vendors), undefined);
  assert.equal(await sentKey({ provider: "openai-compatible" }, { ...vendors, PENGUIN_OPENAI_BASE_URL: custom }), undefined);
  for (const lookalike of ["https://api.openai.com.evil.example/v1", "https://notopenai.com/v1", "https://docs.openai.com/v1", "https://chat.deepseek.com/v1"]) {
    assert.equal(await sentKey({ provider: "openai-compatible", baseUrl: lookalike }, vendors), undefined, lookalike);
  }
  for (const [provider, variable] of [["openai", "PENGUIN_OPENAI_BASE_URL"], ["deepseek", "PENGUIN_DEEPSEEK_BASE_URL"], ["anthropic", "PENGUIN_ANTHROPIC_BASE_URL"]]) {
    await assert.rejects(sentKey({ provider, baseUrl: custom }, vendors), /Missing API key.*model\.apiKeyEnv/s, provider);
    await assert.rejects(sentKey({ provider }, { ...vendors, [variable]: custom }), /Missing API key/, variable);
    assert.equal(await sentKey({ provider, baseUrl: custom }, { ...vendors, PENGUIN_API_KEY: "penguin-key" }), "penguin-key");
  }
  // The key of a named provider may go to a proxy on this computer.
  assert.equal(await sentKey({ provider: "deepseek", baseUrl: "http://127.0.0.1:9/v1" }, vendors), "deepseek-key");
  assert.equal(await sentKey({ provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1" }, vendors), undefined);
});

test("OPENAI_BASE_URL is paired with OPENAI_API_KEY unless another base URL overrides it", async () => {
  const pair = { OPENAI_BASE_URL: "https://gateway.example/v1", OPENAI_API_KEY: "openai-key", DEEPSEEK_API_KEY: "deepseek-key" };
  for (const provider of ["openai", "openai-compatible"]) assert.equal(await sentKey({ provider }, pair), "openai-key");
  const other = "https://other.example/v1";
  assert.equal(await sentKey({ provider: "openai-compatible", baseUrl: other }, pair), undefined);
  assert.equal(await sentKey({ provider: "openai-compatible" }, { ...pair, PENGUIN_OPENAI_BASE_URL: other }), undefined);
});

test("explicit key settings apply to any endpoint and PENGUIN_API_KEY keeps its precedence", async () => {
  const env = { PENGUIN_API_KEY: "penguin-key", OPENAI_API_KEY: "openai-key", DEEPSEEK_API_KEY: "deepseek-key", MINE: "my-key" };
  const gateway = { provider: "openai-compatible", baseUrl: "https://gateway.example/v1" };
  assert.equal(await sentKey({ ...gateway, apiKeyEnv: "OPENAI_API_KEY" }, env), "openai-key");
  assert.equal(await sentKey({ ...gateway, apiKeyEnv: "MINE" }, env), "my-key");
  assert.equal(await sentKey({ ...gateway, apiKey: "typed-key" }, env), "typed-key");
  assert.equal(await sentKey({ provider: "deepseek", baseUrl: gateway.baseUrl, apiKeyEnv: "DEEPSEEK_API_KEY" }, env), "deepseek-key");
  // Before the vendor key for the generic provider, after it for named ones.
  assert.equal(await sentKey({ provider: "openai-compatible" }, env), "penguin-key");
  assert.equal(await sentKey({ provider: "openai" }, env), "openai-key");
  assert.equal(await sentKey({ provider: "deepseek" }, env), "deepseek-key");
  assert.equal(await sentKey({ provider: "deepseek", apiKeyEnv: "PENGUIN_API_KEY" }, env), "penguin-key");
});

test("DeepSeek's /anthropic endpoint uses the Messages API and replays thinking; Anthropic never gets unsigned thinking", async () => {
  for (const url of ["https://api.deepseek.com/anthropic", "https://api.deepseek.com/anthropic/", "https://api.deepseek.com/anthropic/v1"]) {
    assert.equal(endpointAdapter(url), "anthropic", url);
  }
  assert.equal(endpointAdapter("https://api.deepseek.com/v1"), "deepseek");
  assert.equal(endpointAdapter("https://gateway.example/anthropic/v1"), "openai-compatible");

  const history = [
    { role: "user", content: "read it" },
    { role: "assistant", content: "", reasoning: "I need the file.", toolCalls: [{ id: "c1", name: "read", args: { path: "a" } }] },
    { role: "tool", toolCallId: "c1", content: "data" },
  ];
  const run = async (baseUrl) => {
    const requests = [];
    const provider = new AnthropicProvider({ baseUrl, apiKey: "fixture-key", defaultModel: "deepseek-flash", maxRetries: 0,
      fetchImpl: async (url, init) => {
        requests.push({ url: String(url), headers: init.headers, body: init.body && JSON.parse(init.body) });
        return Response.json(init.body ? { content: [{ type: "text", text: "ok" }] } : { data: [{ id: "deepseek-flash" }] });
      } });
    await provider.chat({ messages: history, reasoning: "high" });
    assert.deepEqual(await provider.listModels(), ["deepseek-flash"]);
    return requests;
  };
  const [chat, models] = await run("https://api.deepseek.com/anthropic");
  assert.equal(chat.body.cache_control, undefined);
  assert.equal(chat.url, "https://api.deepseek.com/anthropic/v1/messages");
  assert.equal(chat.headers["x-api-key"], "fixture-key");
  assert.deepEqual(chat.body.output_config, { effort: "high" });
  assert.deepEqual(chat.body.messages[1].content, [
    { type: "thinking", thinking: "I need the file." }, { type: "tool_use", id: "c1", name: "read", input: { path: "a" } }]);
  assert.deepEqual([models.url, models.headers.Authorization], ["https://api.deepseek.com/models", "Bearer fixture-key"]);

  const [anthropic, anthropicModels] = await run("https://api.anthropic.com");
  assert.deepEqual(anthropic.body.cache_control, { type: "ephemeral" });
  assert.deepEqual(anthropic.body.messages[1].content.map(({ type }) => type), ["tool_use"]);
  assert.deepEqual([anthropicModels.url, anthropicModels.headers["x-api-key"]], ["https://api.anthropic.com/v1/models", "fixture-key"]);
});

test("OpenAI-compatible: a Gemini model saved with the list's models/ prefix is sent without it", async () => {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
  };
  const gemini = new OpenAICompatibleProvider({ id: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKey: "fixture", fetchImpl, maxRetries: 0 });
  await gemini.chat({ messages: [{ role: "user", content: "Hi" }], model: "models/gemini-demo-flash" });
  assert.equal(bodies[0].model, "gemini-demo-flash");
});
