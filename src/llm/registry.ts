// PENGUIN: LLM provider registry - registers all built-in providers.
// Factories read environment at invocation time, never at module import, so
// tests and config changes can inject fake env. `createConfiguredProvider` is
// the dependency-injected entry point used by the CLI/config layer; it honors
// spec.provider, spec.baseUrl, spec.model and spec.apiKeyEnv.

import {
  ConfigError,
  PROVIDER_REGISTRY,
  resolveProvider,
  defaultModelFor,
  type EnvLike,
  type LlmProvider,
  type ProviderSetup,
  type ProviderSpec,
} from "./provider.js";
import { OpenAICompatibleProvider } from "./openaiCompatible.js";
import { AnthropicProvider } from "./anthropic.js";
import { assertProviderEndpoint } from "./endpoint.js";
import { routeProviders, type ProviderTarget } from "./routing.js";

export { ConfigError };
export type { LlmProvider, LlmProviderTool, ProviderSpec } from "./provider.js";

/** All provider aliases accepted by the registry. */
export const PROVIDER_ALIASES = [
  "openai-compatible",
  "openai",
  "deepseek",
  "ollama",
  "anthropic",
] as const;

/** Read the first non-empty env var from an ordered candidate list. */
function envValue(env: EnvLike, ...names: Array<string | undefined>): string | undefined {
  for (const name of names) {
    if (!name) continue;
    const value = env[name];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function keyNames(apiKeyEnv: string | undefined, fallbacks: string[]): string[] {
  return [...new Set([apiKeyEnv, ...fallbacks].filter((name): name is string => Boolean(name)))];
}

function readApiKey(
  env: EnvLike,
  apiKeyEnv: string | undefined,
  fallbacks: string[],
): string | undefined {
  return envValue(env, ...keyNames(apiKeyEnv, fallbacks));
}

/** Read a required API key or throw a ConfigError naming the env var(s) to set. */
function requireApiKey(
  label: string,
  spec: ProviderSpec,
  env: EnvLike,
  fallbacks: string[],
): string {
  const key = spec.apiKey ?? readApiKey(env, spec.apiKeyEnv, fallbacks);
  if (key) return key;
  const names = keyNames(spec.apiKeyEnv, fallbacks);
  const hint = names.length > 0 ? ` Set ${names.join(" or ")}.` : "";
  throw new ConfigError(
    `Missing API key for provider "${label}".${hint}${
      spec.apiKeyEnv ? ` apiKeyEnv points at "${spec.apiKeyEnv}".` : ""
    }`,
    spec.apiKeyEnv ? "model.apiKeyEnv" : undefined,
  );
}

function modelName(spec: ProviderSpec, env: EnvLike, envVar: string, fallback: string): string {
  return spec.model ?? spec.name ?? envValue(env, envVar) ?? fallback;
}

interface OpenAICompatibleDefaults {
  id: string;
  defaultBaseUrl: string;
  baseUrlEnvs: string[];
  defaultModel: string;
  modelEnv: string;
  keyFallbacks: string[];
  requiredKey: boolean;
}

const baseUrls = new Map<string, (env: EnvLike) => string>();

export function legacyProviderBaseUrl(provider: string, env: EnvLike = process.env): string | undefined {
  return baseUrls.get(provider)?.(env);
}

function openAICompatibleFactory(defaults: OpenAICompatibleDefaults) {
  const defaultBaseUrl = (env: EnvLike) => envValue(env, ...defaults.baseUrlEnvs) ?? defaults.defaultBaseUrl;
  baseUrls.set(defaults.id, defaultBaseUrl);
  return async (spec: ProviderSpec = {}, env: EnvLike = process.env): Promise<ProviderSetup> => {
    const baseUrl = spec.baseUrl ?? defaultBaseUrl(env);
    const apiKey = defaults.requiredKey
      ? requireApiKey(defaults.id, spec, env, defaults.keyFallbacks)
      : spec.apiKey ?? readApiKey(env, spec.apiKeyEnv, defaults.keyFallbacks);
    const model = modelName(spec, env, defaults.modelEnv, defaults.defaultModel);
    const provider = new OpenAICompatibleProvider({
      id: defaults.id,
      baseUrl,
      apiKey,
      defaultModel: model,
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
      ...(spec.maxTokens === undefined ? {} : { maxTokens: spec.maxTokens }),
    });
    return { provider, model, baseUrl };
  };
}

// Generic OpenAI-compatible endpoint (OpenAI, vLLM, OpenRouter, local gateways).
// No key is required: local gateways legitimately run unauthenticated.
PROVIDER_REGISTRY["openai-compatible"] = openAICompatibleFactory({
  id: "openai-compatible",
  defaultBaseUrl: "https://api.openai.com/v1",
  baseUrlEnvs: ["PENGUIN_OPENAI_BASE_URL", "OPENAI_BASE_URL"],
  defaultModel: "gpt-4o-mini",
  modelEnv: "PENGUIN_OPENAI_MODEL",
  keyFallbacks: ["PENGUIN_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY"],
  requiredKey: false,
});

// First-party OpenAI alias: same wire shape, but a real key is required.
PROVIDER_REGISTRY["openai"] = openAICompatibleFactory({
  id: "openai",
  defaultBaseUrl: "https://api.openai.com/v1",
  baseUrlEnvs: ["PENGUIN_OPENAI_BASE_URL", "OPENAI_BASE_URL"],
  defaultModel: "gpt-4o-mini",
  modelEnv: "PENGUIN_OPENAI_MODEL",
  keyFallbacks: ["OPENAI_API_KEY", "PENGUIN_API_KEY"],
  requiredKey: true,
});

// DeepSeek (OpenAI-compatible), defaulting to https://api.deepseek.com/v1.
PROVIDER_REGISTRY["deepseek"] = openAICompatibleFactory({
  id: "deepseek",
  defaultBaseUrl: "https://api.deepseek.com/v1",
  baseUrlEnvs: ["PENGUIN_DEEPSEEK_BASE_URL"],
  defaultModel: "deepseek-chat",
  modelEnv: "PENGUIN_DEEPSEEK_MODEL",
  keyFallbacks: ["DEEPSEEK_API_KEY", "PENGUIN_API_KEY"],
  requiredKey: true,
});

// Ollama (local, OpenAI-compatible). Auth is optional; never required.
PROVIDER_REGISTRY["ollama"] = openAICompatibleFactory({
  id: "ollama",
  defaultBaseUrl: "http://127.0.0.1:11434/v1",
  baseUrlEnvs: ["PENGUIN_OLLAMA_BASE_URL"],
  defaultModel: "llama3",
  modelEnv: "PENGUIN_OLLAMA_MODEL",
  keyFallbacks: ["OLLAMA_API_KEY"],
  requiredKey: false,
});

// Anthropic Messages API.
const anthropicBaseUrl = (env: EnvLike) => envValue(env, "PENGUIN_ANTHROPIC_BASE_URL") ?? "https://api.anthropic.com";
baseUrls.set("anthropic", anthropicBaseUrl);
PROVIDER_REGISTRY["anthropic"] = async (
  spec: ProviderSpec = {},
  env: EnvLike = process.env,
): Promise<ProviderSetup> => {
  const baseUrl =
    spec.baseUrl ?? anthropicBaseUrl(env);
  const apiKey = requireApiKey("anthropic", spec, env, [
    "ANTHROPIC_API_KEY",
    "PENGUIN_API_KEY",
  ]);
  const model = modelName(spec, env, "PENGUIN_ANTHROPIC_MODEL", "claude-sonnet-4-5");
  const provider = new AnthropicProvider({ baseUrl, apiKey, defaultModel: model,
    ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
    ...(spec.maxTokens === undefined ? {} : { maxTokens: spec.maxTokens }) });
  return { provider, model, baseUrl };
};

export function normalizeProviderEndpoint(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new ConfigError("Enter a complete HTTP or HTTPS provider URL."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
    throw new ConfigError("Use an HTTP or HTTPS provider URL without credentials, query, or fragment.");
  }
  assertProviderEndpoint(url.href);
  return url.href.replace(/\/+$/, "");
}

/** Determine the wire protocol from the endpoint. Legacy profiles may pin an adapter. */
export function endpointAdapter(baseUrl: string): typeof PROVIDER_ALIASES[number] {
  const url = new URL(baseUrl);
  const pathname = url.pathname.replace(/\/+$/, "");
  if (!pathname.endsWith("/chat/completions") && (url.hostname === "api.anthropic.com" || pathname.endsWith("/messages"))) {
    return "anthropic";
  }
  if (url.hostname === "api.openai.com") return "openai";
  if (url.hostname === "api.deepseek.com") return "deepseek";
  return "openai-compatible";
}

export function endpointProvider(baseUrl: string, model: string, apiKey?: string, adapter = endpointAdapter(baseUrl),
  timeoutMs?: number, maxTokens?: number): LlmProvider {
  if (adapter === "anthropic") {
    if (!apiKey) throw new ConfigError("This Messages API endpoint requires an API key.");
    return new AnthropicProvider({ baseUrl, defaultModel: model, apiKey,
      ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(maxTokens === undefined ? {} : { maxTokens }) });
  }
  return new OpenAICompatibleProvider({ id: adapter, baseUrl, defaultModel: model, apiKey,
    ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(maxTokens === undefined ? {} : { maxTokens }) });
}

/**
 * Resolve an optional config spec into a configured provider and model.
 * Reads only the supplied `env` (dependency injection); throws ConfigError for
 * unknown providers, missing keys, or bad specs.
 */
export async function createConfiguredProvider(
  spec: ProviderSpec | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ provider: LlmProvider; model: string }> {
  const resolved = await resolveProvider(spec, env);
  return { provider: resolved.provider, model: resolved.model };
}

export function configuredTarget(spec: ProviderSpec | undefined, env: NodeJS.ProcessEnv = process.env): ProviderTarget {
  return {
    id: spec?.provider ?? "openai-compatible",
    model: spec?.model ?? spec?.name,
    resolve: () => createConfiguredProvider(spec, env),
  };
}

export async function createProviderRoute(primary: ProviderTarget, fallbacks: ProviderTarget[]) {
  if (!fallbacks.length && !primary.profileId) return primary.resolve();
  return { provider: routeProviders(primary, fallbacks), model: primary.model || defaultModelFor(primary.id) };
}

export { PROVIDER_REGISTRY };
