import { describeError, isAbortError, ProviderHttpError, ProviderNetworkError, ProviderResponseError, readResponseBody } from "./errors.js";
import { requestSignal } from "./stream.js";

import { reasoningLevels, type ReasoningControl, type ReasoningOptions } from "./reasoning.js";

export interface ProviderModel {
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: ReasoningOptions;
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

function discoverReasoning(model: Record<string, unknown>, messages: boolean): ReasoningOptions | undefined {
  const capabilities = object(model.capabilities);
  const effort = object(capabilities?.effort) ?? object(capabilities?.reasoning_effort);
  const parameters = Array.isArray(model.supported_parameters) ? model.supported_parameters : undefined;
  const toggle = object(capabilities?.thinking)?.toggleable === true;
  if (!messages && (toggle || (parameters?.includes("thinking") && !parameters.includes("reasoning_effort") &&
      !parameters.includes("reasoning")))) {
    return { control: "thinking.type", levels: ["none", "on"], reasoningSupported: true };
  }
  const control: ReasoningControl = messages ? "output_config.effort"
    : parameters?.includes("reasoning") && !parameters.includes("reasoning_effort") ? "reasoning.effort" : "reasoning_effort";
  const allowed = reasoningLevels(control);
  const thinking = object(capabilities?.thinking) ?? object(capabilities?.reasoning);
  const supported = thinking?.supported ?? model.supports_reasoning;
  const reasoningSupported = typeof supported === "boolean" ? supported : undefined;
  if (effort?.supported === false || reasoningSupported === false) return { control, levels: [], reasoningSupported };
  const declared = model.supported_reasoning_efforts ?? model.reasoning_efforts ?? effort?.levels;
  if (Array.isArray(declared)) {
    const levels = declared.map(normalizeDeclaredLevel);
    return { control, levels: allowed.filter((level) => levels.includes(level)), reasoningSupported };
  }
  if (effort && allowed.some((level) => typeof object(effort[level])?.supported === "boolean")) {
    return { control, levels: allowed.filter((level) => object(effort[level])?.supported === true), reasoningSupported };
  }
  if (reasoningSupported !== undefined || effort?.supported === true || parameters?.includes("reasoning")) {
    return { control, levels: [], reasoningSupported: reasoningSupported ?? true, levelsUnknown: true };
  }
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
      const model: ProviderModel = { id: id.trim() };
      if (typeof name === "string" && name.trim() && name.length <= 160 &&
          !/[\x00-\x1f\x7f]/.test(name) && (!secret || !name.includes(secret))) model.name = name.trim();
      if (reasoning) model.reasoning = reasoning;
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
