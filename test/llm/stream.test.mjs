import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AnthropicProvider } from "../../src/llm/anthropic.ts";
import { OpenAICompatibleProvider } from "../../src/llm/openaiCompatible.ts";
import { MAX_DECODED_RESPONSE_BYTES } from "../../src/llm/openaiCompatible.ts";
import { ProviderResponseError } from "../../src/llm/errors.ts";
import {
  MAX_PROVIDER_STREAM_BYTES, MAX_SSE_EVENT_BYTES, readProviderEvents, requestDeadline, sanitizeToolName, ToolCallProgressTracker,
} from "../../src/llm/stream.ts";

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

const GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai";
const signed = (signature) => ({ extra_content: { google: { thought_signature: signature } } });
const part = (name, args, rest = {}) => ({ function: { name, arguments: args }, type: "function", ...rest });
const callsOf = async (...parts) => (await new OpenAICompatibleProvider({
  baseUrl: "http://localhost",
  fetchImpl: async () => sse([
    ...parts.map((tool_calls) => ({ choices: [{ delta: { tool_calls } }] })),
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ]),
}).chat({ messages: [], onDelta() {} })).toolCalls;

test("streamed tool calls without an index are kept, as Gemini sends them", async () => {
  const [single] = await callsOf([part("readFile", '{"path":"a.txt"}', { id: "0", ...signed("opaque-a") })]);
  assert.deepEqual([single.name, single.args, single.signature], ["readFile", { path: "a.txt" }, "opaque-a"]);
  assert.match(single.id, /^openai-compatible-[\da-f-]{36}$/, "a bare counter would repeat in the next response");

  for (const [label, ids] of [["own IDs", ["one", "two"]], ["one shared ID", ["0", "0"]], ["no IDs", [undefined, undefined]]]) {
    const parts = [part("readFile", '{"path":"a.txt"}', { id: ids[0] }), part("readFile", '{"path":"b.txt"}', { id: ids[1] })];
    for (const calls of [await callsOf(parts), await callsOf([parts[0]], [parts[1]])]) {
      assert.deepEqual(calls.map(({ args }) => args.path), ["a.txt", "b.txt"], label);
      assert.notEqual(calls[0].id, calls[1].id, label);
    }
  }
  // Split arguments still join, and a gateway that numbers every call 0 keeps both.
  assert.deepEqual((await callsOf([part("readFile", '{"pa', { id: "one" })], [{ function: { arguments: 'th":"a.txt"}' } }]))
    .map(({ args }) => args), [{ path: "a.txt" }]);
  assert.deepEqual((await callsOf([part("readFile", '{"path":"a.txt"}', { index: 0, id: "one" })],
    [part("readFile", '{"path":"b.txt"}', { index: 0, id: "two" })])).map(({ id, args }) => [id, args.path]), [["one", "a.txt"], ["two", "b.txt"]]);
});

test("a malformed tool-call list is skipped or fails cleanly, and never drops a call", async () => {
  const call = part("readFile", '{"path":"a.txt"}', { index: 0, id: "one" });
  const paths = async (...lists) => (await callsOf(...lists)).map(({ args }) => args.path);
  for (const nothing of [null, "", "[]", []]) assert.deepEqual(await paths(nothing, [call], nothing), ["a.txt"], JSON.stringify(nothing));
  assert.deepEqual(await paths([null, 7, "x", [], { index: 0, function: null }, { index: 0, function: "x" }, call]), ["a.txt"]);
  for (const unreadable of [{}, { 0: call }, 7, true]) {
    await assert.rejects(callsOf(unreadable), (error) => error instanceof ProviderResponseError && /invalid stream event/.test(error.message),
      JSON.stringify(unreadable));
  }
});

test("Gemini gets its thought signatures back for the current task only", async () => {
  const wire = async (model, baseUrl = GEMINI) => {
    let body;
    await new OpenAICompatibleProvider({ baseUrl, defaultModel: model, fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body);
      return sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
    } }).chat({ onDelta() {}, messages: [
      { role: "user", content: "old" },
      { role: "assistant", content: "", toolCalls: [{ id: "old", name: "readFile", args: {}, signature: "opaque-old" }] },
      { role: "tool", content: "x", toolCallId: "old" },
      { role: "user", content: "new" },
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "readFile", args: {}, signature: "opaque-a" }, { id: "b", name: "readFile", args: {} }] },
      { role: "tool", content: "x", toolCallId: "a" },
      { role: "tool", content: "x", toolCallId: "b" },
      { role: "assistant", content: "", toolCalls: [{ id: "c", name: "readFile", args: {} }] },
      { role: "tool", content: "x", toolCallId: "c" },
    ] });
    return body.messages.flatMap(({ tool_calls = [] }) => tool_calls.map(({ extra_content }) => extra_content?.google.thought_signature));
  };
  assert.deepEqual(await wire("gemini-3.5-flash-lite"), [undefined, "opaque-a", undefined, "skip_thought_signature_validator"]);
  assert.deepEqual(await wire("gemini-2.5-flash"), [undefined, "opaque-a", undefined, undefined]);
  assert.deepEqual(await wire("gemini-3.5-flash-lite", "https://openrouter.ai/api/v1"), [undefined, undefined, undefined, undefined]);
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

test("Anthropic stream fields of the wrong type are ignored", async () => {
  const provider = new AnthropicProvider({ baseUrl: "http://localhost", fetchImpl: async () => sse([
    { type: "message_start", message: "x" },
    { type: "message_start", message: { model: 7, context_window: "x", usage: null } },
    { type: "content_block_start", index: 0, content_block: null },
    { type: "content_block_start", index: -1, content_block: { type: "text", text: "no" } },
    { type: "content_block_start", index: "0", content_block: { type: "text", text: "no" } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: null },
    { type: "content_block_delta", index: 0, delta: "no" },
    { type: "content_block_delta", index: "0", delta: { type: "text_delta", text: "no" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "yes" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: "x" },
    { type: "message_stop" },
  ]) });
  const deltas = [];
  const result = await provider.chat({ messages: [{ role: "user", content: "Hi" }], onDelta: (delta) => deltas.push(delta) });
  assert.deepEqual([deltas, result.content, result.toolCalls ?? []], [["yes"], "yes", []]);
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

function rawSse(text) {
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

async function collect(response, options) {
  const events = [];
  for await (const event of readProviderEvents(response, undefined, options)) events.push(event);
  return events;
}

test("provider streams allow large responses and bound the raw stream and each event", async () => {
  assert.equal(MAX_PROVIDER_STREAM_BYTES, 128 * 1024 * 1024);
  assert.equal(MAX_SSE_EVENT_BYTES, 16 * 1024 * 1024);
  // The former 8 MiB wall no longer applies to a healthy stream.
  const chunk = "x".repeat(1024 * 1024);
  const events = await collect(sse(Array.from({ length: 10 }, () => ({ choices: [{ delta: { content: chunk } }] }))));
  assert.equal(events.length, 10);

  await assert.rejects(collect(rawSse(`data: ${JSON.stringify({ text: "x".repeat(200) })}`), { maxEventBytes: 100 }),
    { name: "ProviderResponseError", message: "Provider stream event exceeds limit." });
  const many = Array.from({ length: 20 }, () => `data: ${JSON.stringify({ text: "x".repeat(50) })}\n\n`).join("");
  await assert.rejects(collect(rawSse(many), { maxStreamBytes: 500 }),
    { name: "ProviderResponseError", message: "Provider stream exceeds limit." });
  // Small events in a stream within both limits pass.
  assert.equal((await collect(rawSse(many), { maxEventBytes: 4096, maxStreamBytes: 4096 })).length, 20);
});

test("readProviderEvents reports the [DONE] sentinel", async () => {
  let done = 0;
  const events = await collect(rawSse(`data: {"a":1}\n\ndata: [DONE]\n\n`), { onDone: () => done++ });
  assert.deepEqual(events, [{ a: 1 }]);
  assert.equal(done, 1);
  await collect(rawSse(`data: {"a":1}\n\n`), { onDone: () => done++ });
  assert.equal(done, 1);
});

function doneStream(events) {
  return rawSse(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
}

test("a gateway stream that ends with [DONE] but no finish_reason completes the turn", async () => {
  const text = new OpenAICompatibleProvider({
    baseUrl: "http://localhost", maxRetries: 0,
    fetchImpl: async () => doneStream([{ choices: [{ delta: { content: "Hi" } }] }, { choices: [{ delta: { content: " there" } }] }]),
  });
  const answer = await text.chat({ messages: [{ role: "user", content: "Hello" }], onDelta: () => {} });
  assert.equal(answer.content, "Hi there");
  assert.equal(answer.finishReason, "stop");

  const calls = new OpenAICompatibleProvider({
    baseUrl: "http://localhost", maxRetries: 0,
    fetchImpl: async () => doneStream([
      { choices: [{ delta: { reasoning_content: "Look first." } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "readFile", arguments: '{"path":"a"}' } }] } }] },
    ]),
  });
  const tool = await calls.chat({ messages: [{ role: "user", content: "Read a" }], onDelta: () => {} });
  assert.equal(tool.finishReason, "tool_calls");
  assert.equal(tool.reasoning, "Look first.");
  assert.deepEqual(tool.toolCalls, [{ id: "c1", name: "readFile", args: { path: "a" } }]);
});

test("a stream without finish_reason still fails when it has no [DONE] or no output", async () => {
  for (const response of [
    () => sse([{ choices: [{ delta: { content: "partial" } }] }]),
    () => doneStream([{ choices: [{ delta: {} }] }]),
  ]) {
    const provider = new OpenAICompatibleProvider({ baseUrl: "http://localhost", maxRetries: 0, fetchImpl: async () => response() });
    await assert.rejects(provider.chat({ messages: [{ role: "user", content: "Hello" }], onDelta: () => {} }),
      { name: "ProviderResponseError", message: "Provider stream ended before the turn finished." });
  }
});

test("a raw SSE stream over 8 MiB with small decoded text succeeds under default limits", async () => {
  const padding = `: keepalive ${"p".repeat(64 * 1024)}\n\n`;
  const filler = padding.repeat(Math.ceil((9 * 1024 * 1024) / padding.length));
  const wire = filler + [
    { choices: [{ delta: { content: "Hi" } }] },
    { choices: [{ delta: { reasoning_content: "Think" } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "readFile", arguments: '{"path":"a.txt"}' } }] } }] },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
  assert.ok(Buffer.byteLength(wire) > 8 * 1024 * 1024);
  assert.ok(filler.length > 8 * 1024 * 1024);

  const events = await collect(rawSse(wire));
  assert.equal(events.length, 3);
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://localhost", maxRetries: 0,
    fetchImpl: async () => rawSse(wire),
  });
  const result = await provider.chat({ messages: [{ role: "user", content: "Hello" }], onDelta: () => {} });
  assert.equal(result.content, "Hi");
  assert.equal(result.reasoning, "Think");
  assert.equal(result.finishReason, "tool_calls");
  assert.deepEqual(result.toolCalls, [{ id: "c1", name: "readFile", args: { path: "a.txt" } }]);
});

test("a [DONE]-terminated stream without finish_reason accepts valid tool-only output and rejects incomplete completions", async () => {
  const toolOnly = new OpenAICompatibleProvider({
    baseUrl: "http://localhost", maxRetries: 0,
    fetchImpl: async () => doneStream([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "c2", function: { name: "listFiles", arguments: '{"path":"."}' } }] } }] },
    ]),
  });
  const tool = await toolOnly.chat({ messages: [{ role: "user", content: "List" }], onDelta: () => {} });
  assert.equal(tool.finishReason, "tool_calls");
  assert.deepEqual(tool.toolCalls, [{ id: "c2", name: "listFiles", args: { path: "." } }]);

  for (const response of [
    () => sse([{ choices: [{ delta: { reasoning_content: "partial thought" } }] }]),
    () => doneStream([{ choices: [{ delta: { reasoning_content: "Only a thought." } }] }]),
    () => doneStream([{ choices: [{ delta: { content: "  \n\t " } }] }]),
    () => doneStream([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c3", function: { name: "listFiles", arguments: "" } }] } }] }]),
    () => doneStream([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c4", function: { name: "listFiles", arguments: "{\"path\":" } }] } }] }]),
    () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c5", function: { name: "readFile", arguments: '{"path":"a"}' } }] } }] }]),
  ]) {
    const provider = new OpenAICompatibleProvider({ baseUrl: "http://localhost", maxRetries: 0, fetchImpl: async () => response() });
    await assert.rejects(provider.chat({ messages: [{ role: "user", content: "Hello" }], onDelta: () => {} }),
      { name: "ProviderResponseError", message: "Provider stream ended before the turn finished." });
  }
});

test("SSE reader splits CRLF delimiters across chunks, bounds undelimited streams in UTF-8 bytes, and parses in linear time", async () => {
  const encoder = new TextEncoder();
  const splitPayload = encoder.encode('data: {"n":1}\r\n\r\ndata: {"n":2}\r\n\r\n');
  const chunked = new Response(new ReadableStream({
    start(controller) {
      // Split cleanly and inside CRLFCRLF and UTF-8 boundaries.
      for (const byte of splitPayload) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
  assert.deepEqual(await collect(chunked), [{ n: 1 }, { n: 2 }]);

  // 40 x "€" is 40 UTF-16 code units but 120 UTF-8 bytes (> maxEventBytes: 100).
  const multibyte = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${"€".repeat(40)}`));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
  await assert.rejects(collect(multibyte, { maxEventBytes: 100 }),
    { name: "ProviderResponseError", message: "Provider stream event exceeds limit." });

  // Many undelimited small chunks hit maxEventBytes linearly without scanning from offset 0.
  const unit = encoder.encode(`data: ${"a".repeat(250)}`);
  const undelimited = new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < 60; i++) controller.enqueue(unit);
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
  await assert.rejects(collect(undelimited, { maxEventBytes: 4096 }),
    { name: "ProviderResponseError", message: "Provider stream event exceeds limit." });
});

test("Anthropic sparse event.index does not stall and tool_use initial input counts against decoded byte limit", async () => {
  const sparse = new AnthropicProvider({
    maxRetries: 0,
    fetchImpl: async () => sse([
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 50_000_000, content_block: { type: "text", text: "sparse" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]),
  });
  const ok = await sparse.chat({ messages: [{ role: "user", content: "Hi" }], onDelta: () => {} });
  assert.equal(ok.content, "sparse");

  const toolInput = { payload: "x".repeat(9 * 1024 * 1024) };
  const oversizedTool = new AnthropicProvider({
    maxRetries: 0,
    fetchImpl: async () => sse([
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t0", name: "writeFile", input: toolInput } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "writeFile", input: toolInput } },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t2", name: "writeFile", input: toolInput } },
      { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "t3", name: "writeFile", input: toolInput } },
      { type: "message_stop" },
    ]),
  });
  await assert.rejects(oversizedTool.chat({ messages: [{ role: "user", content: "Write" }], onDelta: () => {} }),
    { name: "ProviderResponseError", message: "Anthropic response exceeds the decoded size limit." });
});

test("decoded streamed output is bounded across content, reasoning and tool arguments", async () => {
  assert.equal(MAX_DECODED_RESPONSE_BYTES, 32 * 1024 * 1024);
  const piece = "y".repeat(4 * 1024 * 1024);
  const events = [];
  for (let i = 0; i < 3; i++) {
    events.push({ choices: [{ delta: { content: piece } }] });
    events.push({ choices: [{ delta: { reasoning_content: piece } }] });
    events.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "writeFile", arguments: piece } }] } }] });
  }
  events.push({ choices: [{ finish_reason: "stop" }] });
  const provider = new OpenAICompatibleProvider({ baseUrl: "http://localhost", maxRetries: 0, fetchImpl: async () => sse(events) });
  await assert.rejects(provider.chat({ messages: [{ role: "user", content: "Write" }], onDelta: () => {} }),
    { name: "ProviderResponseError", message: "Provider response exceeds the decoded size limit." });
});

test("Anthropic decoded streamed output is bounded", async () => {
  const piece = "z".repeat(6 * 1024 * 1024);
  const events = [{ type: "message_start", message: { usage: {} } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }];
  for (let i = 0; i < 6; i++) events.push({ type: "content_block_delta", index: 0, delta: { text: piece } });
  events.push({ type: "message_stop" });
  const provider = new AnthropicProvider({ maxRetries: 0, fetchImpl: async () => sse(events) });
  await assert.rejects(provider.chat({ messages: [{ role: "user", content: "Write" }], onDelta: () => {} }),
    { name: "ProviderResponseError", message: "Anthropic response exceeds the decoded size limit." });
});

test("SSE failures keep safe details and distinguish transient failures from invalid requests", async () => {
  for (const [error, retryable] of [
    [{ type: "overloaded_error" }, true], [{ code: "rate_limit_exceeded" }, true],
    [{ status: 408 }, true], [{ status_code: 529 }, true], [{ code: "429" }, true],
    [{ type: "invalid_request_error" }, false], [{ status: 401 }, false],
  ]) {
    await assert.rejects(collect(sse([{ type: "error", error: { ...error, message: "reason echoed-value" } }]),
      { secret: "echoed-value" }), failure => {
      assert.ok(failure instanceof ProviderResponseError);
      assert.equal(failure.retryable, retryable);
      assert.match(failure.message, /reason/);
      assert.doesNotMatch(failure.message, /echoed-value/);
      return true;
    });
  }
  for (const ending of ["", "\n\n"]) {
    await assert.rejects(collect(rawSse('data: {"unfinished":' + ending)),
      error => error instanceof ProviderResponseError && error.retryable === !ending);
  }
});
