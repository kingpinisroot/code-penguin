import assert from "node:assert/strict";
import { test } from "node:test";
import { listModelMetadata, providerModelId } from "../../src/llm/models.ts";

async function discover(rows) {
  const fetcher = async () => Response.json({ data: rows });
  return Object.fromEntries((await listModelMetadata(fetcher, "http://localhost/models", {})).map((model) => [model.id, model]));
}

test("model discovery reads declared capabilities and leaves unstated ones unknown", async () => {
  const models = await discover([
    { id: "declared", capabilities: { tools: { supported: true }, images: false, cache: true },
      architecture: { input_modalities: ["text"] } },
    { id: "modalities", architecture: { input_modalities: ["text", "image"] }, supported_parameters: ["tools"] },
    { id: "aliases", capabilities: { tool_calling: true, vision: { supported: true }, prompt_caching: true } },
    { id: "plain" },
  ]);
  assert.deepEqual(models.declared.capabilities, { tools: true, images: false, cache: true });
  assert.deepEqual(models.modalities.capabilities, { tools: true, images: true });
  assert.deepEqual(models.aliases.capabilities, { tools: true, images: true, cache: true });
  assert.equal(models.plain.capabilities, undefined);
  assert.equal(models.plain.reasoning, undefined);
});

test("a thinking switch beside graded effort keeps both positions", async () => {
  const models = await discover([
    { id: "toggle-and-effort", capabilities: { thinking: { toggleable: true }, effort: { levels: ["low", "high"] } } },
    { id: "effort-only", capabilities: { effort: { supported: false } }, supports_reasoning: false },
    { id: "declared-levels", supported_reasoning_efforts: ["off", "low"] },
    { id: "thinking-parameter", supported_parameters: ["thinking"] },
  ]);
  assert.deepEqual(models["toggle-and-effort"].reasoning,
    { control: "reasoning_effort", levels: ["none", "low", "high"], reasoningSupported: true, toggle: true });
  assert.deepEqual(models["effort-only"].reasoning, { control: "reasoning_effort", levels: [], reasoningSupported: false });
  assert.deepEqual(models["declared-levels"].reasoning,
    { control: "reasoning_effort", levels: ["none", "low"], reasoningSupported: undefined });
  assert.deepEqual(models["thinking-parameter"].reasoning,
    { control: "thinking.type", levels: ["none", "on"], reasoningSupported: true });
});

test("DeepSeek effort rows and OpenRouter reasoning objects yield only the advertised levels", async () => {
  const models = await discover([
    { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576,
      effort: { supported_levels: ["low", "high", "max"], default_level: "high" } },
    { id: "gateway-mandatory", reasoning: { supported_efforts: ["high", "medium", "low", "minimal"], mandatory: true } },
    { id: "gateway-optional", reasoning: { supported_efforts: ["high", "medium", "low", "minimal"], mandatory: false } },
    { id: "gateway-any-mandatory", reasoning: { supported_efforts: null, mandatory: true } },
    { id: "gateway-any-optional", reasoning: { supported_efforts: null, mandatory: false } },
  ]);
  assert.deepEqual(models["deepseek-flash"].reasoning,
    { control: "reasoning_effort", levels: ["low", "high", "max"], reasoningSupported: undefined });
  assert.equal(models["deepseek-flash"].contextWindow, 1048576);
  assert.deepEqual(models["gateway-mandatory"].reasoning,
    { control: "reasoning.effort", reasoningSupported: true, levels: ["minimal", "low", "medium", "high"] });
  assert.deepEqual(models["gateway-optional"].reasoning.levels, ["none", "minimal", "low", "medium", "high"]);
  // A null effort list means every effort; only a mandatory model cannot be switched off.
  assert.deepEqual(models["gateway-any-mandatory"].reasoning.levels, ["minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(models["gateway-any-optional"].reasoning.levels, ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
});

test("Gemini API models lose the list's models/ prefix, other endpoints keep their IDs", async () => {
  const rows = [{ id: "models/gemini-demo-flash", display_name: "Gemini Demo Flash" }, { id: "models/" }, { id: "plain-id" }];
  const fetcher = async () => Response.json({ data: rows });
  const gemini = await listModelMetadata(fetcher, "https://generativelanguage.googleapis.com/v1beta/openai/models", {});
  assert.deepEqual(gemini.map(({ id }) => id), ["gemini-demo-flash", "plain-id"]);
  const other = await listModelMetadata(fetcher, "https://gateway.example/v1/models", {});
  assert.deepEqual(other.map(({ id }) => id), ["models/gemini-demo-flash", "models/", "plain-id"]);
  assert.equal(providerModelId("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "models/gemini-demo-flash"),
    "gemini-demo-flash");
  assert.equal(providerModelId("https://gateway.example/v1/chat/completions", "models/gemini-demo-flash"), "models/gemini-demo-flash");
});
