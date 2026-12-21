import { describeError, isAbortError, ProviderHttpError, ProviderNetworkError, ProviderResponseError, readResponseBody } from "./errors.js";
import { requestSignal } from "./stream.js";

import { reasoningLevels, type ReasoningControl, type ReasoningOptions } from "./reasoning.js";

/** Reasoning options of a model that may also have an on/off switch beside its graded effort. */
export interface ModelReasoningOptions extends ReasoningOptions {
  /** Graded models only: `none` switches thinking off through `thinking.type`. */
  toggle?: boolean;
}

/** What a model is known to support. An absent field is unknown, never "no". */
export interface ModelCapabilities {
  reasoning?: boolean;
  tools?: boolean;
  images?: boolean;
  cache?: boolean;
}
export const MODEL_CAPABILITIES = ["reasoning", "tools", "images", "cache"] as const satisfies ReadonlyArray<keyof ModelCapabilities>;

export interface ProviderModel {
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: ModelReasoningOptions;
  /** Capabilities the provider's model list states explicitly. */
  capabilities?: ModelCapabilities;
}

/**
 * The Gemini API lists its models as `models/<name>`, but its OpenAI-compatible
 * chat endpoint takes only `<name>`. Other endpoints keep their IDs as they are.
 */
export function providerModelId(endpoint: string, id: string): string {
  return id.startsWith("models/") && isGeminiEndpoint(endpoint) ? id.slice("models/".length) : id;
}

/** Google's own Gemini API, whose OpenAI-compatible format differs from OpenAI's in a few places. */
export function isGeminiEndpoint(endpoint: string): boolean {
  return new URL(endpoint).hostname === "generativelanguage.googleapis.com";
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Normalize provider spellings of the on/off switch to reasoning levels. */
function normalizeDeclaredLevel(level: unknown): unknown {
  if (level === "off" || level === "disabled") return "none";
  if (level === "enabled") return "on";
  return level;
}

function discoverReasoning(model: Record<string, unknown>, messages: boolean): ModelReasoningOptions | undefined {
  const capabilities = object(model.capabilities);
  const effort = object(capabilities?.effort) ?? object(capabilities?.reasoning_effort) ?? object(model.effort);
  const parameters = Array.isArray(model.supported_parameters) ? model.supported_parameters : undefined;
  const toggle = object(capabilities?.thinking)?.toggleable === true;
  const graded = model.supported_reasoning_efforts ?? model.reasoning_efforts ?? effort?.levels ?? effort?.supported_levels;
  const control: ReasoningControl = messages ? "output_config.effort"
    : parameters?.includes("reasoning") && !parameters.includes("reasoning_effort") ? "reasoning.effort" : "reasoning_effort";
  const gateway = object(model.reasoning);
  if (!messages && gateway && ("supported_efforts" in gateway || "mandatory" in gateway)) {
    // OpenRouter: null accepts every effort, and only a mandatory model cannot be switched off.
    const efforts = gateway.supported_efforts === null ? reasoningLevels("reasoning.effort")
      : Array.isArray(gateway.supported_efforts) ? gateway.supported_efforts : [];
    return { control: "reasoning.effort", reasoningSupported: true, levels: reasoningLevels("reasoning.effort")
      .filter((level) => level === "none" ? gateway.mandatory !== true : efforts.includes(level)) };
  }
  const allowed = reasoningLevels(control);
  if (!messages && toggle && Array.isArray(graded)) {
    // A switch and graded effort side by side: `none` is the switch's off position.
    const levels = graded.map(normalizeDeclaredLevel);
    const efforts = allowed.filter((level) => level !== "none" && levels.includes(level));
    if (efforts.length) return { control, levels: ["none", ...efforts], reasoningSupported: true, toggle: true };
  }
  if (!messages && (toggle || (parameters?.includes("thinking") && !parameters.includes("reasoning_effort") &&
      !parameters.includes("reasoning")))) {
    return { control: "thinking.type", levels: ["none", "on"], reasoningSupported: true };
  }
  const thinking = object(capabilities?.thinking) ?? object(capabilities?.reasoning);
  const supported = thinking?.supported ?? model.supports_reasoning;
  const reasoningSupported = typeof supported === "boolean" ? supported : undefined;
  if (effort?.supported === false || reasoningSupported === false) return { control, levels: [], reasoningSupported };
  if (Array.isArray(graded)) {
    const levels = graded.map(normalizeDeclaredLevel);
    return { control, levels: allowed.filter((level) => levels.includes(level)), reasoningSupported };
  }
  if (effort && allowed.some((level) => typeof object(effort[level])?.supported === "boolean")) {
    return { control, levels: allowed.filter((level) => object(effort[level])?.supported === true), reasoningSupported };
  }
  if (reasoningSupported !== undefined || effort?.supported === true || parameters?.includes("reasoning")) {
    return { control, levels: [], reasoningSupported: reasoningSupported ?? true, levelsUnknown: true };
  }
}

/** Read only explicit statements; a capability the row does not mention stays unknown. */
function discoverCapabilities(model: Record<string, unknown>): ModelCapabilities | undefined {
  const declared = object(model.capabilities) ?? {};
  const stated = (...names: string[]) => {
    for (const name of names) {
      const value = object(declared[name])?.supported ?? declared[name];
      if (typeof value === "boolean") return value;
    }
    return undefined;
  };
  const inputs = object(model.architecture)?.input_modalities ?? model.input_modalities ?? object(model.modalities)?.input;
  const parameters = Array.isArray(model.supported_parameters) ? model.supported_parameters : [];
  const found: ModelCapabilities = {
    tools: stated("tools", "tool_calling", "tool_calls", "function_calling") ?? (parameters.includes("tools") ? true : undefined),
    images: stated("images", "image_input", "vision") ?? (Array.isArray(inputs) ? inputs.includes("image") : undefined),
    cache: stated("cache", "prompt_caching"),
  };
  const known = Object.entries(found).filter(([, value]) => value !== undefined);
  return known.length ? Object.fromEntries(known) : undefined;
}

export async function listModelMetadata(fetcher: typeof fetch, endpoint: string, headers: HeadersInit,
  secret?: string, signal?: AbortSignal, paginated = false): Promise<ProviderModel[]> {
  const url = new URL(endpoint);
  const models = new Map<string, ProviderModel>();
  const deadline = requestSignal(15_000, signal);
  for (let page = 0; page < 10; page++) {
    let response: Response;
    try { response = await fetcher(url, { headers, signal: deadline, redirect: "error" }); }
    catch (error) {
      if (isAbortError(error)) throw error;
      throw new ProviderNetworkError(describeError(error, secret));
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderHttpError(response.status, "Model discovery failed.");
    }
    const body = await readResponseBody(response, 2 * 1024 * 1024);
    let data: { data?: unknown[]; has_more?: boolean; last_id?: string };
    try { data = JSON.parse(body); }
    catch { throw new ProviderResponseError("The provider returned an invalid model list."); }
    if (!Array.isArray(data?.data)) throw new ProviderResponseError("The provider returned an invalid model list.");
    for (const item of data.data) {
      const row = object(item);
      const id = row?.id;
      if (!row || typeof id !== "string" || id.length > 200 || !id.trim() ||
          /[\x00-\x1f\x7f]/.test(id) || (secret && id.includes(secret))) continue;
      const name = row.display_name ?? row.name;
      const reasoning = discoverReasoning(row, paginated);
      const model: ProviderModel = { id: providerModelId(endpoint, id.trim()) };
      if (!model.id) continue;
      if (typeof name === "string" && name.trim() && name.length <= 160 &&
          !/[\x00-\x1f\x7f]/.test(name) && (!secret || !name.includes(secret))) model.name = name.trim();
      if (reasoning) model.reasoning = reasoning;
      const capabilities = discoverCapabilities(row);
      if (capabilities) model.capabilities = capabilities;
      const contextWindow = row.context_window ?? row.context_length ?? row.max_input_tokens;
      if (typeof contextWindow === "number" && Number.isSafeInteger(contextWindow) && contextWindow > 0) model.contextWindow = contextWindow;
      models.set(model.id, model);
      if (models.size >= 1000) return [...models.values()];
    }
    if (!paginated || !data.has_more || typeof data.last_id !== "string" || url.searchParams.get("after_id") === data.last_id) break;
    url.searchParams.set("after_id", data.last_id);
  }
  return [...models.values()];
}
