import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AnthropicProvider } from "../../src/llm/anthropic.ts";
import { OpenAICompatibleProvider } from "../../src/llm/openaiCompatible.ts";
import { requestDeadline } from "../../src/llm/stream.ts";

function sse(events) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

test("OpenAI stream emits text and assembles tool arguments and usage", async () => {
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://localhost",
    fetchImpl: async (_url, init) => {
      assert.equal(JSON.parse(init.body).stream, true);
      return sse([
        { choices: [{ delta: { reasoning_content: "First " } }] },
        { choices: [{ delta: { reasoning_content: "check" } }] },
        { choices: [{ delta: { content: "Hello" } }] },
        { choices: [{ delta: { content: " world", tool_calls: [{ index: 0, id: "call", function: { name: "readFile", arguments: '{"pa' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] }, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 }, model: "streamed-model", context_window: 128_000 },
      ]);
    },
  });
  const deltas = [];
  const reasoning = [];
  const result = await provider.chat({ messages: [], onDelta: (delta) => deltas.push(delta), onReasoning: (text) => reasoning.push(text) });
  assert.deepEqual(deltas, ["Hello", " world"]);
  assert.deepEqual(reasoning, ["First ", "First check"]);
  assert.equal(result.reasoning, "First check");
  assert.deepEqual(result.toolCalls, [{ id: "call", name: "readFile", args: { path: "a.txt" } }]);
  assert.equal(result.usage.promptTokens, 10);
  assert.equal(result.model, "streamed-model");
  assert.equal(result.contextWindow, 128_000);
});

test("Anthropic stream emits text and completes a delegated tool call", async () => {
  const provider = new AnthropicProvider({
    fetchImpl: async () => sse([
      { type: "message_start", message: { model: "claude-streamed", context_window: 200_000, usage: { input_tokens: 8 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { text: "One moment" } },
      { type: "content_block_start", index: 2, content_block: { type: "thinking", thinking: "One " } },
      { type: "content_block_delta", index: 2, delta: { type: "thinking_delta", thinking: "step" } },
      { type: "content_block_delta", index: 2, delta: { type: "signature_delta", signature: "opaque-example" } },
      { type: "content_block_start", index: 3, content_block: { type: "redacted_thinking", data: "opaque-example" } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "task-1", name: "task", input: {} } },
      { type: "content_block_delta", index: 1, delta: { partial_json: '{"agent":"explore","prompt":"Describe the project"}' } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ]),
  });
  const deltas = [];
  const reasoning = [];
  const result = await provider.chat({ messages: [{ role: "user", content: "Explain the project" }],
    onDelta: (text) => deltas.push(text), onReasoning: (text) => reasoning.push(text),
  });
  assert.deepEqual(deltas, ["One moment"]);
  assert.deepEqual(reasoning, ["One ", "One step"]);
  assert.equal(result.reasoning, "One step");
  assert.doesNotMatch(JSON.stringify(result), /opaque-example/);
  assert.equal(result.toolCalls[0].args.agent, "explore");
  assert.equal(result.usage.completionTokens, 3);
  assert.equal(result.model, "claude-streamed");
  assert.equal(result.contextWindow, 200_000);
});

test("the request deadline uses a connect budget and an idle budget reset by activity", async () => {
  const stalled = requestDeadline({ connectTimeoutMs: 20, idleTimeoutMs: 60 });
  await delay(40);
  assert.equal(stalled.signal.aborted, true);
  assert.equal(stalled.signal.reason?.name, "TimeoutError");
  stalled.clear();

  const active = requestDeadline({ connectTimeoutMs: 20, idleTimeoutMs: 60 });
  await delay(10);
  active.connected();
  for (let index = 0; index < 4; index++) {
    await delay(25);
    assert.equal(active.signal.aborted, false, `still active at step ${index}`);
    active.touch();
  }
  await delay(90);
  assert.equal(active.signal.aborted, true);
  assert.match(active.signal.reason?.message ?? "", /idle/);
  active.clear();
});

test("a long but active provider stream is not aborted by the idle deadline", async () => {
  const encoder = new TextEncoder();
  const events = ["a", "b", "c", "d", "e"].map((content, index, all) => ({
    choices: [{ delta: { content }, ...(index === all.length - 1 ? { finish_reason: "stop" } : {}) }],
  }));
  let deadlineSignal;
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://localhost",
    timeoutMs: 40,
    connectTimeoutMs: 1000,
    fetchImpl: async (_url, init) => {
      deadlineSignal = init.signal;
      let index = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (deadlineSignal.aborted) {
            controller.error(deadlineSignal.reason);
            return;
          }
          if (index >= events.length) {
            controller.close();
            return;
          }
          // Each gap stays below the idle budget, but the total exceeds it.
          await delay(15);
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(events[index++])}\n\n`));
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const result = await provider.chat({ messages: [], onDelta() {} });
  assert.equal(result.content, "abcde");
});

test("SSE keepalives do not defeat the idle deadline", async () => {
  const encoder = new TextEncoder();
  let deadlineSignal;
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://localhost",
    timeoutMs: 40,
    connectTimeoutMs: 1000,
    maxRetries: 0,
    fetchImpl: async (_url, init) => {
      deadlineSignal = init.signal;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (deadlineSignal.aborted) {
            controller.error(deadlineSignal.reason);
            return;
          }
          await delay(10);
          // Comments are transport keepalives, not model activity.
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  await assert.rejects(provider.chat({ messages: [], onDelta() {} }), (error) => error?.name === "TimeoutError");
});

test("long reasoning streams are delivered without truncation", async () => {
  const chunks = Array.from({ length: 200 }, (_, index) => `thought-${index}-`.padEnd(100, "x"));
  const expected = chunks.join("");
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://localhost",
    fetchImpl: async () => sse([
      ...chunks.map((reasoning_content) => ({ choices: [{ delta: { reasoning_content } }] })),
      { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] },
    ]),
  });
  const snapshots = [];
  const result = await provider.chat({ messages: [], onReasoning: (text) => snapshots.push(text) });
  assert.ok(expected.length > 8000);
  assert.equal(result.reasoning, expected);
  assert.equal(snapshots.at(-1), expected);
  assert.equal(snapshots.at(-1).length, expected.length);
});

test("reasoning_details text parts are normalized and encrypted parts ignored", async () => {
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://localhost",
    fetchImpl: async () => sse([
      { choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", text: "Step " }] } }] },
      { choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", text: "two" }, { type: "reasoning.encrypted", data: "opaque" }] } }] },
      { choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] },
    ]),
  });
  const snapshots = [];
  const result = await provider.chat({ messages: [], onReasoning: (text) => snapshots.push(text) });
  assert.equal(result.reasoning, "Step two");
  assert.deepEqual(snapshots, ["Step ", "Step two"]);
  assert.doesNotMatch(JSON.stringify(result), /opaque/);
});

test("Anthropic context tokens include cached prompt input", async () => {
  const provider = new AnthropicProvider({
    fetchImpl: async () => sse([
      { type: "message_start", message: { model: "claude-cached", usage: {
        input_tokens: 8, cache_creation_input_tokens: 200, cache_read_input_tokens: 1000,
      } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { text: "answer" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ]),
  });
  const result = await provider.chat({ messages: [{ role: "user", content: "Hello" }], onDelta() {} });
  assert.equal(result.usage.promptTokens, 8);
  assert.equal(result.contextTokens, 1208);
});

test("non-streaming providers normalize only explicitly returned readable reasoning", async () => {
  const request = { messages: [{ role: "user", content: "Hello" }] };
  const openai = new OpenAICompatibleProvider({
    baseUrl: "http://localhost",
    fetchImpl: async () => Response.json({
      choices: [{ message: { content: "answer", reasoning: "review", reasoning_details: [{ type: "reasoning.encrypted", data: "opaque" }] } }],
    }),
  });
  const anthropic = new AnthropicProvider({
    fetchImpl: async () => Response.json({ content: [
      { type: "thinking", thinking: "review", signature: "opaque" },
      { type: "redacted_thinking", data: "opaque" },
      { type: "text", text: "answer" },
    ] }),
  });
  for (const provider of [openai, anthropic]) {
    const result = await provider.chat(request);
    assert.equal(result.content, "answer");
    assert.equal(result.reasoning, "review");
    assert.doesNotMatch(JSON.stringify(result), /opaque/);
  }
});
