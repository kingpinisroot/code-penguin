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
import { assertProviderEndpoint, isLoopbackHostname, takesConcurrentRequests, vendorKeyName } from "./endpoint.js";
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

/**
 * Key variables read without being named in the configuration. A vendor's key
 * only goes to that vendor's API host, or to this computer for a provider
 * alias of that vendor: a custom base URL (configured, or from a PENGUIN_*
 * variable) gets just PENGUIN_API_KEY, Penguin's own vendor-neutral variable.
 * OPENAI_BASE_URL and OPENAI_API_KEY are one pair, as in the OpenAI SDK.
 * An explicit apiKey or apiKeyEnv applies to any endpoint.
 */
function implicitKeyNames(baseUrl: string, env: EnvLike, keys: ImplicitKeys): string[] {
  const vendor = vendorKeyName(baseUrl) ?? (keys.own && isLoopbackUrl(baseUrl) ? keys.own : undefined);
  const paired = keys.openaiPair && sameUrl(baseUrl, envValue(env, "OPENAI_BASE_URL")) ? "OPENAI_API_KEY" : undefined;
  const names = [paired, vendor].filter((name): name is string => Boolean(name));
  return keys.penguin === "first" ? ["PENGUIN_API_KEY", ...names] : [...names, "PENGUIN_API_KEY"];
}

interface ImplicitKeys {
  /** The alias's own vendor key. */
  own?: string;
  /** The alias reads OPENAI_BASE_URL. */
  openaiPair?: boolean;
  /** Whether PENGUIN_API_KEY wins over the vendor key. */
  penguin: "first" | "last";
}

function isLoopbackUrl(value: string): boolean {
  try { return isLoopbackHostname(new URL(value).hostname); } catch { return false; }
}

function sameUrl(a: string, b: string | undefined): boolean {
  return b !== undefined && a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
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
    } A vendor key reaches a custom endpoint only when model.apiKeyEnv names its variable.`,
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
  /** "ollama": OLLAMA_API_KEY belongs to the user's own server, wherever it runs. */
  keys: ImplicitKeys | "ollama";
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
    const fallbacks = defaults.keys === "ollama" ? (vendorKeyName(baseUrl) ? [] : ["OLLAMA_API_KEY"])
      : implicitKeyNames(baseUrl, env, defaults.keys);
    const apiKey = defaults.requiredKey
      ? requireApiKey(defaults.id, spec, env, fallbacks)
      : spec.apiKey ?? readApiKey(env, spec.apiKeyEnv, fallbacks);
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
  keys: { openaiPair: true, penguin: "first" },
  requiredKey: false,
});

// First-party OpenAI alias: same wire shape, but a real key is required.
PROVIDER_REGISTRY["openai"] = openAICompatibleFactory({
  id: "openai",
  defaultBaseUrl: "https://api.openai.com/v1",
  baseUrlEnvs: ["PENGUIN_OPENAI_BASE_URL", "OPENAI_BASE_URL"],
  defaultModel: "gpt-4o-mini",
  modelEnv: "PENGUIN_OPENAI_MODEL",
  keys: { own: "OPENAI_API_KEY", openaiPair: true, penguin: "last" },
  requiredKey: true,
});

// DeepSeek (OpenAI-compatible), defaulting to https://api.deepseek.com/v1.
PROVIDER_REGISTRY["deepseek"] = openAICompatibleFactory({
  id: "deepseek",
  defaultBaseUrl: "https://api.deepseek.com/v1",
  baseUrlEnvs: ["PENGUIN_DEEPSEEK_BASE_URL"],
  defaultModel: "deepseek-chat",
  modelEnv: "PENGUIN_DEEPSEEK_MODEL",
  keys: { own: "DEEPSEEK_API_KEY", penguin: "last" },
  requiredKey: true,
});

// Ollama (local, OpenAI-compatible). Auth is optional; never required.
PROVIDER_REGISTRY["ollama"] = openAICompatibleFactory({
  id: "ollama",
  defaultBaseUrl: "http://127.0.0.1:11434/v1",
  baseUrlEnvs: ["PENGUIN_OLLAMA_BASE_URL"],
  defaultModel: "llama3",
  modelEnv: "PENGUIN_OLLAMA_MODEL",
  keys: "ollama",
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
  const apiKey = requireApiKey("anthropic", spec, env, implicitKeyNames(baseUrl, env, { own: "ANTHROPIC_API_KEY", penguin: "last" }));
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
  if (!pathname.endsWith("/chat/completions") && (url.hostname === "api.anthropic.com" || pathname.endsWith("/messages") ||
      // DeepSeek's Messages API; other gateways' saved profiles keep the adapter they were set up with.
      (url.hostname === "api.deepseek.com" && /^\/anthropic(?:\/v1)?$/.test(pathname)))) {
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
  const id = spec?.provider ?? "openai-compatible";
  const alias = id.trim().toLowerCase();
  return {
    id,
    model: spec?.model ?? spec?.name,
    concurrentRequests: takesConcurrentRequests(alias, spec?.baseUrl ?? legacyProviderBaseUrl(alias, env)),
    resolve: () => createConfiguredProvider(spec, env),
  };
}

export async function createProviderRoute(primary: ProviderTarget, fallbacks: ProviderTarget[]) {
  if (!fallbacks.length && !primary.profileId) return primary.resolve();
  return { provider: routeProviders(primary, fallbacks), model: primary.model || defaultModelFor(primary.id) };
}

export { PROVIDER_REGISTRY };
