import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenAICompatibleProvider } from "../../src/llm/openaiCompatible.ts";
import { listModelMetadata } from "../../src/llm/models.ts";
import { documentedReasoning, REASONING_LEVELS, reasoningCapabilities, reasoningLevels, reasoningSetting } from "../../src/llm/reasoning.ts";

test("reasoning levels depend on the control", () => {
  assert.deepEqual(REASONING_LEVELS, ["none", "on", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(reasoningLevels("thinking.type"), ["none", "on"]);
  assert.deepEqual(reasoningLevels("output_config.effort"), ["low", "medium", "high", "xhigh", "max"]);
  for (const control of ["reasoning_effort", "reasoning.effort"]) {
    assert.deepEqual(reasoningLevels(control), ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  }
});

test("model heuristics keep existing models and add newer effort and thinking-toggle models", () => {
  const modes = (provider, model, options) => reasoningCapabilities(provider, model, options).modes;
  // Existing heuristics are unchanged.
  assert.deepEqual(modes("openai", "o3"), ["default", "low", "medium", "high"]);
  assert.deepEqual(modes("openai", "o4-mini"), ["default", "low", "medium", "high"]);
  assert.deepEqual(modes("openai", "gpt-5-mini"), ["default", "minimal", "low", "medium", "high"]);
  assert.deepEqual(modes("anthropic", "claude-opus-4-6"), ["default", "low", "medium", "high", "max"]);
  assert.deepEqual(modes("anthropic", "claude-sonnet-4-5"), ["default"]);
  assert.deepEqual(modes("openai-compatible", "o3-mini"), ["default"]);
  assert.deepEqual(modes("openai-compatible", "grok-unknown"), ["default"]);
  // Newer OpenAI models accept "none" and "xhigh".
  for (const model of ["gpt-5.1", "gpt-5.2-2026-01-15", "gpt-6"]) {
    assert.deepEqual(reasoningCapabilities("openai", model),
      { control: "reasoning_effort", modes: ["default", "none", "low", "medium", "high", "xhigh"], reasoningSupported: true });
  }
  for (const model of ["claude-opus-4-7", "claude-sonnet-5", "claude-opus-5-1-20260101"]) {
    assert.deepEqual(modes("anthropic", model), ["default", "low", "medium", "high", "max"]);
  }
  // DeepSeek's own provider grades thinking. A deepseek-named model on another host gets no guessed options.
  assert.deepEqual(reasoningCapabilities("deepseek", "deepseek-chat"),
    { control: "reasoning_effort", modes: ["default", "none", "low", "high", "max"], reasoningSupported: true });
  for (const model of ["deepseek/deepseek-v3.2", "DeepSeek-R1", "my-deepseek-finetune"]) {
    assert.deepEqual(reasoningCapabilities("openai-compatible", model),
      { control: null, modes: ["default"], reasoningSupported: undefined });
  }
  assert.deepEqual(reasoningSetting("deepseek", "deepseek-chat", "none"), { control: "reasoning_effort", effort: "none" });
  assert.deepEqual(reasoningSetting("deepseek", "deepseek-chat", "high"), { control: "reasoning_effort", effort: "high" });
  assert.equal(reasoningSetting("deepseek", "deepseek-chat", "on"), undefined);
  assert.throws(() => reasoningSetting("openai", "gpt-5", "on", undefined, true), /does not support on reasoning effort/);
  // A declared thinking switch is honored on compatible endpoints but not on Anthropic.
  const toggle = { control: "thinking.type", levels: ["none", "on"] };
  assert.deepEqual(reasoningCapabilities("openai-compatible", "qwen-fixture", toggle),
    { control: "thinking.type", modes: ["default", "none", "on"], reasoningSupported: true });
  assert.deepEqual(modes("anthropic", "claude-sonnet-4-5", toggle), ["default"]);
});

test("documented reasoning applies only to the provider's own API", () => {
  assert.deepEqual(documentedReasoning("https://api.deepseek.com/v1", "deepseek-chat"),
    { control: "reasoning_effort", levels: ["none", "low", "high", "max"], reasoningSupported: true });
  assert.deepEqual(documentedReasoning("https://api.subq.ai/v1", "subq-savant-1.4"),
    { control: "reasoning_effort", levels: ["low", "high", "max"], reasoningSupported: true });
  assert.equal(documentedReasoning("https://api.subq.ai/v1", "subq-snap-latest"), undefined);
  assert.equal(documentedReasoning("https://gateway.example/v1", "deepseek-chat"), undefined);
  assert.equal(documentedReasoning("not a url", "deepseek-chat"), undefined);
  // Savant always reasons: `none` is never offered, and the documented levels are the modes.
  const savant = documentedReasoning("https://api.subq.ai/v1", "subq-savant-1.4");
  assert.deepEqual(reasoningCapabilities("openai-compatible", "subq-savant-1.4", savant).modes,
    ["default", "low", "high", "max"]);
});

function capture(id = "openai-compatible") {
  const bodies = [];
  const provider = new OpenAICompatibleProvider({
    id, baseUrl: "http://localhost", maxRetries: 0,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    },
  });
  return { provider, bodies };
}

test("a thinking switch sends thinking.type and keeps temperature only while thinking is off", async () => {
  const { provider, bodies } = capture("deepseek");
  const messages = [{ role: "user", content: "Hi" }];
  const toggle = { control: "thinking.type", levels: ["none", "on"] };
  await provider.chat({ messages, model: "deepseek-chat", reasoning: "on", reasoningOptions: toggle, temperature: 0.2 });
  await provider.chat({ messages, model: "deepseek-chat", reasoning: "none", reasoningOptions: toggle, temperature: 0.2 });
  await provider.chat({ messages, model: "deepseek-chat", temperature: 0.2 });
  assert.deepEqual(bodies[0].thinking, { type: "enabled" });
  assert.ok(!Object.hasOwn(bodies[0], "temperature"));
  assert.ok(!Object.hasOwn(bodies[0], "reasoning_effort"));
  assert.deepEqual(bodies[1].thinking, { type: "disabled" });
  assert.equal(bodies[1].temperature, 0.2);
  assert.ok(!Object.hasOwn(bodies[2], "thinking"));
  assert.equal(bodies[2].temperature, 0.2);

  // DeepSeek's own API grades effort: off is reasoning_effort "none", high is "high", and no thinking field is sent.
  const deepseek = capture("deepseek");
  const graded = { control: "reasoning_effort", levels: ["none", "low", "high", "max"], reasoningSupported: true };
  await deepseek.provider.chat({ messages, model: "deepseek-chat", reasoning: "none", reasoningOptions: graded });
  await deepseek.provider.chat({ messages, model: "deepseek-chat", reasoning: "high", reasoningOptions: graded });
  assert.equal(deepseek.bodies[0].reasoning_effort, "none");
  assert.ok(!Object.hasOwn(deepseek.bodies[0], "thinking"));
  assert.equal(deepseek.bodies[1].reasoning_effort, "high");
  assert.ok(!Object.hasOwn(deepseek.bodies[1], "thinking"));

  const openai = capture("openai");
  await openai.provider.chat({ messages, model: "gpt-5.1", reasoning: "none", temperature: 0.4 });
  assert.equal(openai.bodies[0].reasoning_effort, "none");
  assert.equal(openai.bodies[0].temperature, 0.4);
});

const history = [
  { role: "user", content: "First task" },
  { role: "assistant", content: "", reasoning: "Earlier thought", toolCalls: [{ id: "a", name: "readFile", args: { path: "x" } }] },
  { role: "tool", content: "x", toolCallId: "a" },
  { role: "assistant", content: "Done", reasoning: "Earlier answer thought" },
  { role: "user", content: "Second task" },
  { role: "assistant", content: "", reasoning: "Current thought", toolCalls: [{ id: "b", name: "readFile", args: { path: "y" } }] },
  { role: "tool", content: "y", toolCallId: "b" },
  { role: "assistant", content: "", toolCalls: [{ id: "c", name: "readFile", args: { path: "z" } }] },
  { role: "tool", content: "z", toolCallId: "c" },
];
const assistants = (body) => body.messages.filter(({ role }) => role === "assistant");

test("reasoning_content is replayed only for assistant turns after the last user message", async () => {
  const generic = capture();
  await generic.provider.chat({ messages: history, model: "gpt-4o-mini" });
  assert.deepEqual(assistants(generic.bodies[0]).map((message) => message.reasoning_content),
    [undefined, undefined, "Current thought", undefined]);

  // DeepSeek thinking mode requires the field on every tool-call turn of the current task.
  const deepseek = capture("deepseek");
  await deepseek.provider.chat({ messages: history, model: "deepseek-chat" });
  assert.deepEqual(assistants(deepseek.bodies[0]).map((message) => message.reasoning_content),
    [undefined, undefined, "Current thought", ""]);
  // Off is a real mode on DeepSeek's own API, so the field is not needed.
  await deepseek.provider.chat({ messages: history, model: "deepseek-chat", reasoning: "none" });
  assert.deepEqual(assistants(deepseek.bodies[1]).map((message) => message.reasoning_content),
    [undefined, undefined, "Current thought", undefined]);
  // A declared thinking switch on another host has the same wire effect.
  const compatible = capture("openai-compatible");
  const toggle = { control: "thinking.type", levels: ["none", "on"] };
  await compatible.provider.chat({ messages: history, model: "deepseek/deepseek-v3.2", reasoning: "on", reasoningOptions: toggle });
  assert.deepEqual(assistants(compatible.bodies[0]).map((message) => message.reasoning_content),
    [undefined, undefined, "Current thought", ""]);
  await compatible.provider.chat({ messages: history, model: "deepseek/deepseek-v3.2", reasoning: "none", reasoningOptions: toggle });
  assert.deepEqual(assistants(compatible.bodies[1]).map((message) => message.reasoning_content),
    [undefined, undefined, "Current thought", undefined]);
});

test("model discovery recognizes thinking switches and normalizes on/off level names", async () => {
  const fetcher = async () => Response.json({ data: [
    { id: "toggle-param", supported_parameters: ["thinking", "temperature"] },
    { id: "toggle-capability", capabilities: { thinking: { toggleable: true } } },
    { id: "effort-and-thinking", supported_parameters: ["thinking", "reasoning_effort"] },
    { id: "declared", supported_parameters: ["reasoning_effort"], supported_reasoning_efforts: ["off", "disabled", "low", "enabled", "high"] },
  ] });
  const models = Object.fromEntries((await listModelMetadata(fetcher, "http://localhost/models", {})).map((model) => [model.id, model]));
  const toggle = { control: "thinking.type", levels: ["none", "on"], reasoningSupported: true };
  assert.deepEqual(models["toggle-param"].reasoning, toggle);
  assert.deepEqual(models["toggle-capability"].reasoning, toggle);
  assert.equal(models["effort-and-thinking"].reasoning, undefined);
  assert.deepEqual(models.declared.reasoning, { control: "reasoning_effort", levels: ["none", "low", "high"], reasoningSupported: undefined });
});
