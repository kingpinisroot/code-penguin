import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicProvider } from "../../src/llm/anthropic.ts";
import { OpenAICompatibleProvider } from "../../src/llm/openaiCompatible.ts";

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
