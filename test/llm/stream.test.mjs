import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AnthropicProvider } from "../../src/llm/anthropic.ts";
import { OpenAICompatibleProvider } from "../../src/llm/openaiCompatible.ts";
import { requestDeadline, sanitizeToolName, ToolCallProgressTracker } from "../../src/llm/stream.ts";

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

test("onReasoningDelta streams appended reasoning without cumulative snapshots", async () => {
  const openai = new OpenAICompatibleProvider({
    baseUrl: "http://localhost",
    fetchImpl: async (_url, init) => {
      assert.equal(JSON.parse(init.body).stream, true);
      return sse([
        { choices: [{ delta: { reasoning_content: "First " } }] },
        { choices: [{ delta: { reasoning_content: "check" } }] },
        { choices: [{ delta: { content: "Done" }, finish_reason: "stop" }] },
      ]);
    },
  });
  const deltas = [];
  const result = await openai.chat({ messages: [], onReasoningDelta: (delta) => deltas.push(delta) });
  assert.deepEqual(deltas, ["First ", "check"]);
  assert.equal(result.reasoning, "First check");
  assert.equal(result.content, "Done");

  const anthropic = new AnthropicProvider({
    apiKey: "fixture",
    fetchImpl: async () => sse([
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "One " } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "step" } },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { text: "An" } },
      { type: "content_block_delta", index: 1, delta: { text: "swer" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ]),
  });
  const thoughts = [];
  const snapshots = [];
  const both = await anthropic.chat({ messages: [{ role: "user", content: "Hi" }],
    onReasoningDelta: (delta) => thoughts.push(delta), onReasoning: (text) => snapshots.push(text) });
  assert.deepEqual(thoughts, ["One ", "step"]);
  assert.deepEqual(snapshots, ["One ", "One step"]);
  assert.equal(both.reasoning, "One step");
  assert.equal(both.content, "Answer");
});

test("tool argument streaming reports throttled, redacted tool_args progress", async () => {
  const content = "z".repeat(4096);
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://localhost",
    fetchImpl: async () => sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "w", function: { name: "writeFile", arguments: '{"path":"keys/sk-abcdefghijklmnop.txt","content":"' } }] } }] },
      ...Array.from({ length: 20 }, () => ({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: content } }] } }] })),
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: "b", function: { name: "bash", arguments: '{"command":"echo sk-abcdefghijklmnop"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ]),
  });
  const statuses = [];
  const result = await provider.chat({ messages: [], onDelta: () => {}, onStatus: (status) => statuses.push(status) });
  assert.equal(result.toolCalls[0].args.content.length, content.length * 20);
  const progress = statuses.filter(({ phase }) => phase === "tool_args");
  assert.ok(progress.length >= 2 && progress.length < 10, `expected throttled progress, got ${progress.length}`);
  assert.deepEqual(progress[0], { phase: "tool_args", attempt: 1, maxAttempts: 6, toolName: "writeFile",
    target: "keys/[redacted].txt", bytes: progress[0].bytes, elapsedMs: progress[0].elapsedMs });
  assert.ok(progress[0].bytes > 0);
  const bash = progress.at(-1);
  assert.equal(bash.toolName, "bash");
  assert.equal(bash.target, undefined);
  assert.doesNotMatch(JSON.stringify(statuses), /sk-abcdefghijklmnop|echo/);
});

test("tool_args progress does not count as visible output, so a dropped stream is retried", async () => {
  let attempts = 0;
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://localhost",
    retryDelayMs: 0,
    fetchImpl: async () => {
      attempts++;
      const call = { index: 0, id: "w", function: { name: "writeFile", arguments: '{"path":"a.txt","content":"partial' } };
      return attempts === 1
        ? sse([{ choices: [{ delta: { tool_calls: [call] } }] }])
        : sse([
          { choices: [{ delta: { tool_calls: [{ ...call, function: { ...call.function, arguments: '{"path":"a.txt","content":"full"}' } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]);
    },
  });
  const statuses = [];
  const result = await provider.chat({ messages: [], onDelta: () => {}, onStatus: (status) => statuses.push(status) });
  assert.equal(attempts, 2);
  assert.deepEqual(result.toolCalls[0].args, { path: "a.txt", content: "full" });
  assert.deepEqual(statuses.map(({ phase, attempt }) => [phase, attempt]),
    [["request", 1], ["tool_args", 1], ["retry", 1], ["request", 2], ["tool_args", 2]]);
});

test("Anthropic tool_use input streams report tool_args progress", async () => {
  const provider = new AnthropicProvider({
    apiKey: "fixture",
    fetchImpl: async () => sse([
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "editFile", input: {} } },
      { type: "content_block_delta", index: 0, delta: { partial_json: '{"path":"src/\\u0007a.ts",' } },
      { type: "content_block_delta", index: 0, delta: { partial_json: '"old":"x","new":"y"}' } },
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
      { type: "message_stop" },
    ]),
  });
  const statuses = [];
  const result = await provider.chat({ messages: [{ role: "user", content: "Edit" }], onDelta: () => {},
    onStatus: (status) => statuses.push(status) });
  assert.deepEqual(result.toolCalls[0].args, { path: "src/\u0007a.ts", old: "x", new: "y" });
  const [first] = statuses.filter(({ phase }) => phase === "tool_args");
  assert.equal(first.toolName, "editFile");
  assert.equal(first.target, "src/a.ts");
});

test("ToolCallProgressTracker throttles by time, bursts and call switches and sanitizes names", () => {
  let now = 1000;
  const statuses = [];
  const tracker = new ToolCallProgressTracker({ onStatus: (status) => statuses.push(status), attempt: 2, maxAttempts: 3, now: () => now });
  tracker.track(0, "", "{");
  assert.equal(statuses.length, 0, "no name yet");
  tracker.track(0, "write\u0000File", '"path":"a.txt"');
  assert.equal(statuses.length, 1);
  now += 50;
  tracker.track(0, undefined, "x".repeat(100));
  assert.equal(statuses.length, 1, "throttled");
  now += 60;
  tracker.track(0, undefined, "é".repeat(5000));
  assert.equal(statuses.length, 2, "8 KiB burst after 100 ms");
  assert.equal(statuses[1].bytes, 1 + 14 + 100 + 10000);
  now += 10;
  tracker.track(1, "n".repeat(200), "{}");
  assert.equal(statuses.length, 3, "a new call reports at once");
  assert.equal(statuses[2].toolName.length, 80);
  now += 10;
  tracker.track(0, undefined, "y");
  assert.equal(statuses.length, 4, "switching back reports too");
  now += 300;
  tracker.track(0, undefined, "y");
  assert.equal(statuses.length, 5, "250 ms elapsed");
  assert.deepEqual(statuses[0], { phase: "tool_args", attempt: 2, maxAttempts: 3, toolName: "writeFile", bytes: 15, elapsedMs: 0 });
  assert.equal(statuses[4].elapsedMs, 430);
});

test("ToolCallProgressTracker rate-limits alternating switches, caps tracked keys, redacts names and handles split names", async () => {
  const now = 1000;
  const flooded = [];
  const flood = new ToolCallProgressTracker({ onStatus: (status) => flooded.push(status), attempt: 1, maxAttempts: 1, now: () => now });
  for (let i = 0; i < 1000; i++) flood.track(i % 2, i < 2 ? "bash" : undefined, "a");
  assert.ok(flooded.length <= 5, `expected bounded switches in same ms, got ${flooded.length}`);

  const manyKeys = [];
  const many = new ToolCallProgressTracker({ onStatus: (status) => manyKeys.push(status), attempt: 1, maxAttempts: 1, now: () => now });
  for (let i = 0; i < 100; i++) many.track(i, "bash", "{}");
  assert.ok(manyKeys.length <= 5, `expected bounded new-key burst in same ms, got ${manyKeys.length}`);

  // Split tool name still extracts target once completed, and toolName redacts static secrets.
  let splitNow = 1000;
  const split = [];
  const splitTracker = new ToolCallProgressTracker({ onStatus: (status) => split.push(status), attempt: 1, maxAttempts: 1, now: () => splitNow });
  splitTracker.track(0, "write", '{"path":"src/index.ts",');
  splitNow += 300;
  splitTracker.track(0, "writeFile", '"content":"ok"}');
  assert.equal(split.at(-1).toolName, "writeFile");
  assert.equal(split.at(-1).target, "src/index.ts");
  assert.doesNotMatch(sanitizeToolName("tool sk-abcdefghijklmnop token=secretvalue"), /sk-abcdefgh|secretvalue/);

  // Anthropic content_block_start with type:"text" omitting initial text field does not prepend "undefined".
  const anthropic = new AnthropicProvider({
    apiKey: "fixture",
    fetchImpl: async () => sse([
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text" } },
      { type: "content_block_delta", index: 0, delta: { text: "Clean" } },
      { type: "content_block_delta", index: 0, delta: { text: " output" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ]),
  });
  const result = await anthropic.chat({ messages: [{ role: "user", content: "Hi" }], onDelta: () => {} });
  assert.equal(result.content, "Clean output");
});
