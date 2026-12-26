import { readRuntimeSettings } from "../runtime/settings.js";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";
import { isReasoningMode } from "../llm/reasoning.js";
import { isValidMaxTokens, MAX_OUTPUT_TOKENS_LIMIT } from "../llm/provider.js";
import { isMcpCallLimit, MAX_MCP_CALL_LIMIT_MS, MIN_MCP_CALL_LIMIT_MS } from "../mcp/limits.js";
import { type McpServerConfig, type ModelConfig, type PenguinConfig, type PermissionsConfig, type ProviderKind, type SandboxConfig, type SandboxMode, KNOWN_PROVIDERS, KNOWN_SANDBOX_MODES } from "./types.js";

export function isAbsolutePath(p: string): boolean {
  return path.isAbsolute(p);
}

export function expandUser(p: string): string {
  if (p.startsWith("~")) {
    const home = process.env.HOME || homedir();
    return home + p.slice(1);
  }
  return p;
}

/* ------------------------------------------------------------------ */
/* deep merge                                                         */
/* ------------------------------------------------------------------ */

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

export function assertSafePathSegment(segment: string): void {
  if (!segment || UNSAFE_PATH_SEGMENTS.has(segment)) {
    throw new Error(`Unsafe configuration key: ${JSON.stringify(segment)}`);
  }
}

export function deepMerge<T>(target: T, source: Partial<T>): T {
  const out: Record<string, unknown> = isPlainObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(source ?? {})) {
    assertSafePathSegment(key);
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

/* ------------------------------------------------------------------ */
/* file loading helpers                                               */
/* ------------------------------------------------------------------ */

export async function readJsonFileIfPresent(file: string): Promise<Record<string, unknown>> {
  try {
    const raw = await fsPromises.readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return {};
    }
    return parsed;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { code?: string };
    if (e.code === "ENOENT") return {};
    throw new ConfigError(`Failed to read ${file}: ${(err as Error).message}`, file);
  }
}

export function parseJsonFileForValidation(file: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    const e = err as SyntaxError;
    const line = e.message.match(/position (\d+)/)?.[1];
    throw new ConfigError(
      `Malformed JSON in ${file}: ${e.message}${line ? ` at position ${line}` : ""}`,
      file,
    );
  }
}

/* ------------------------------------------------------------------ */
/* validation                                                         */
/* ------------------------------------------------------------------ */

export class ConfigError extends Error {
  public readonly path: string | undefined;
  constructor(message: string, path?: string) {
    super(message);
    this.name = "ConfigError";
    this.path = path;
  }
}

export function validateConfig(
  config: unknown,
  source: string,
): asserts config is PenguinConfig {
  if (!isPlainObject(config)) {
    throw new ConfigError(`${source}: config must be a JSON object`, source);
  }

  const version = config.version;
  if (version !== undefined && typeof version !== "number") {
    throw new ConfigError(`${source}: "version" must be a number`, source);
  }

  const model = config.model;
  if (model !== undefined) {
    if (!isPlainObject(model)) {
      throw new ConfigError(`${source}: "model" must be an object`, source);
    }
    const provider = (model as ModelConfig).provider;
    if (provider !== undefined && !KNOWN_PROVIDERS.has(provider as ProviderKind)) {
      throw new ConfigError(
        `${source}: unknown provider "${provider}"`,
        `${source}.model.provider`,
      );
    }
    const baseUrl = (model as ModelConfig).baseUrl;
    if (baseUrl !== undefined && typeof baseUrl !== "string") {
      throw new ConfigError(`${source}: "model.baseUrl" must be a string`, source);
    }
    const name = (model as ModelConfig).name;
    if (name !== undefined && typeof name !== "string") {
      throw new ConfigError(`${source}: "model.name" must be a string`, source);
    }
    const apiKeyEnv = (model as ModelConfig).apiKeyEnv;
    if (apiKeyEnv !== undefined && typeof apiKeyEnv !== "string") {
      throw new ConfigError(
        `${source}: "model.apiKeyEnv" must be a string (env var name)`,
        source,
      );
    }
    const temperature = (model as ModelConfig).temperature;
    if (temperature !== undefined && typeof temperature !== "number") {
      throw new ConfigError(`${source}: "model.temperature" must be a number`, source);
    }
    if (model.reasoning !== undefined && !isReasoningMode(model.reasoning)) {
      throw new ConfigError(`${source}: "model.reasoning" must be a supported reasoning mode`, source);
    }
    const timeoutMs = (model as ModelConfig).timeoutMs;
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
      throw new ConfigError(`${source}: "model.timeoutMs" must be a positive integer`, source);
    }
    const maxTokens = (model as ModelConfig).maxTokens;
    if (maxTokens !== undefined && !isValidMaxTokens(maxTokens)) {
      throw new ConfigError(`${source}: "model.maxTokens" must be an integer between 1 and ${MAX_OUTPUT_TOKENS_LIMIT}`, source);
    }
    if (model.fallbacks !== undefined) {
      if (!Array.isArray(model.fallbacks) || model.fallbacks.length > 10) {
        throw new ConfigError(`${source}: "model.fallbacks" must contain up to 10 provider targets`, source);
      }
      for (const target of model.fallbacks) {
        if (!isPlainObject(target) || !target.provider ||
            Object.keys(target).some((key) => !["provider", "baseUrl", "name", "apiKeyEnv", "timeoutMs", "maxTokens"].includes(key))) {
          throw new ConfigError(`${source}: invalid fallback provider target`, source);
        }
        validateConfig({ model: target }, `${source}.model.fallbacks`);
      }
    }
  }

  const permissions = config.permissions;
  if (permissions !== undefined) {
    if (!isPlainObject(permissions)) {
      throw new ConfigError(`${source}: "permissions" must be an object`, source);
    }
    const def = (permissions as PermissionsConfig).default;
    if (def !== undefined && !["ask", "allow", "deny"].includes(def)) {
      throw new ConfigError(
        `${source}: 'permissions.default' must be "ask", "allow" or "deny"`,
        `${source}.permissions.default`,
      );
    }
    const mode = (permissions as PermissionsConfig).mode;
    if (mode !== undefined && !["default", "accept-edits", "plan", "bypass"].includes(mode)) {
      throw new ConfigError(
        `${source}: 'permissions.mode' must be "default", "accept-edits", "plan" or "bypass"`,
        `${source}.permissions.mode`,
      );
    }
  }

  try {
    readRuntimeSettings(config.agent, config.projectContext);
  } catch (error) {
    throw new ConfigError(`${source}: ${(error as Error).message}`, source);
  }

  const sandbox = config.sandbox;
  if (sandbox !== undefined) {
    if (!isPlainObject(sandbox)) {
      throw new ConfigError(`${source}: "sandbox" must be an object`, source);
    }
    const mode = (sandbox as SandboxConfig).mode;
    if (mode !== undefined && !KNOWN_SANDBOX_MODES.has(mode as SandboxMode)) {
      throw new ConfigError(
        `${source}: unknown sandbox mode "${mode}"`,
        `${source}.sandbox.mode`,
      );
    }
    if (sandbox.network !== undefined && sandbox.network !== "blocked" && sandbox.network !== "host") {
      throw new ConfigError(`${source}: sandbox.network must be blocked or host.`, source);
    }
    if (sandbox.allowExternalMcp !== undefined && typeof sandbox.allowExternalMcp !== "boolean") {
      throw new ConfigError(`${source}: sandbox.allowExternalMcp must be a boolean.`, source);
    }
    for (const field of ["denyPaths", "readPaths", "envAllowlist", "runtimeExecutables"] as const) {
      const value = sandbox[field];
      if (value !== undefined && (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry || entry.includes("\0")))) {
        throw new ConfigError(`${source}: sandbox.${field} must contain nonempty strings.`, source);
      }
    }
    const runtimeExecutables = (sandbox as SandboxConfig).runtimeExecutables;
    if (runtimeExecutables?.some((entry) => !path.isAbsolute(entry) && !entry.startsWith("~/"))) {
      throw new ConfigError(`${source}: sandbox.runtimeExecutables entries must be absolute paths or start with ~/.`, source);
    }
    const readPaths = (sandbox as SandboxConfig).readPaths;
    if (readPaths?.some((entry) => !path.isAbsolute(entry) && !entry.startsWith("~/"))) {
      throw new ConfigError(`${source}: sandbox.readPaths entries must be absolute paths or start with ~/.`, source);
    }
  }

  validateContextConfig(config, source);

  const maxTurns = config.maxTurns;
  if (maxTurns !== undefined && (typeof maxTurns !== "number" || !Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 500)) {
    throw new ConfigError(`${source}: "maxTurns" must be an integer between 1 and 500`, source);
  }
  const autoContinue = config.autoContinue;
  if (autoContinue !== undefined && (typeof autoContinue !== "number" || !Number.isInteger(autoContinue) || autoContinue < 0 || autoContinue > 10)) {
    throw new ConfigError(`${source}: "autoContinue" must be an integer between 0 and 10`, source);
  }
  const mcpServers = config.mcpServers;
  if (mcpServers !== undefined) {
    if (!isPlainObject(mcpServers)) throw new ConfigError(`${source}: "mcpServers" must be an object`, source);
    for (const [name, raw] of Object.entries(mcpServers)) {
      if (!isPlainObject(raw)) throw new ConfigError(`${source}: MCP server "${name}" must be an object`, source);
      const server = raw as Partial<McpServerConfig>;
      if (server.catalogId !== undefined && (typeof server.catalogId !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(server.catalogId))) {
        throw new ConfigError(`${source}: MCP server "${name}" has an invalid catalog ID`, source);
      }
      if (server.transport !== "stdio" && server.transport !== "http") {
        throw new ConfigError(`${source}: MCP server "${name}" has an unsupported transport`, source);
      }
      if (server.authType !== undefined && !["bearer", "basic", "api-key", "header"].includes(server.authType)) {
        throw new ConfigError(`${source}: MCP server "${name}" has an unsupported authType`, source);
      }
      if (server.authType && server.transport !== "http") {
        throw new ConfigError(`${source}: MCP server "${name}" HTTP authentication requires transport "http"`, source);
      }
      if (server.authTokenEnv && (!server.authType || server.transport !== "http")) {
        throw new ConfigError(`${source}: MCP server "${name}" authTokenEnv requires HTTP authentication`, source);
      }
      if (server.authEnv && server.transport !== "stdio") {
        throw new ConfigError(`${source}: MCP server "${name}" authEnv requires transport "stdio"`, source);
      }
      for (const field of ["authTokenEnv", "authEnv"] as const) {
        if (server[field] !== undefined && (typeof server[field] !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(server[field]!))) {
          throw new ConfigError(`${source}: MCP server "${name}" ${field} must be an environment variable name`, source);
        }
      }
      if (server.authHeaderName !== undefined && (typeof server.authHeaderName !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(server.authHeaderName))) {
        throw new ConfigError(`${source}: MCP server "${name}" authHeaderName is invalid`, source);
      }
      if (server.allowCleartextHttp !== undefined && (typeof server.allowCleartextHttp !== "boolean" || server.transport !== "http")) {
        throw new ConfigError(`${source}: MCP server "${name}" allowCleartextHttp must be a boolean on an HTTP server`, source);
      }
      if (server.timeoutMs !== undefined && !isMcpCallLimit(server.timeoutMs)) {
        throw new ConfigError(`${source}: MCP server "${name}" timeoutMs must be an integer between ${MIN_MCP_CALL_LIMIT_MS} and ${MAX_MCP_CALL_LIMIT_MS}`, source);
      }
      if (server.oauth !== undefined) {
        if (!isPlainObject(server.oauth)) throw new ConfigError(`${source}: MCP server "${name}" oauth must be an object`, source);
        if (server.transport !== "http") throw new ConfigError(`${source}: MCP server "${name}" OAuth requires transport "http"`, source);
        if (server.oauth.clientId !== undefined && (typeof server.oauth.clientId !== "string" || !server.oauth.clientId.trim() || server.oauth.clientId.length > 200)) {
          throw new ConfigError(`${source}: MCP server "${name}" oauth.clientId is invalid`, source);
        }
        if (server.oauth.scopes !== undefined && (!Array.isArray(server.oauth.scopes) ||
            server.oauth.scopes.some((scope) => typeof scope !== "string" || !scope.trim() || scope.length > 200))) {
          throw new ConfigError(`${source}: MCP server "${name}" oauth.scopes are invalid`, source);
        }
      }
    }
  }
}

function validateContextConfig(config: Partial<PenguinConfig>, source: string): void {
  const positive = (value: unknown, max: number) => value === undefined || (Number.isInteger(value) && (value as number) > 0 && (value as number) <= max);
  const compaction = config.compaction;
  if (compaction !== undefined) {
    if (!isPlainObject(compaction)) throw new ConfigError(`${source}: "compaction" must be an object`, source);
    for (const [key, max] of [["thresholdTokens", 10_000_000], ["summaryTokens", 1_000_000], ["thresholdMessages", 10_000],
      ["keepMessages", 10_000], ["idleMinutes", 60 * 24 * 365]] as const) {
      if (!positive(compaction[key], max)) throw new ConfigError(`${source}: "compaction.${key}" must be a positive integer`, source);
    }
    if (compaction.focus !== undefined && (typeof compaction.focus !== "string" || compaction.focus.length > 2000)) {
      throw new ConfigError(`${source}: "compaction.focus" must be a string under 2000 characters`, source);
    }
  }
  const cost = config.cost;
  if (cost !== undefined) {
    if (!isPlainObject(cost)) throw new ConfigError(`${source}: "cost" must be an object`, source);
    if (cost.warnUsd !== undefined && (typeof cost.warnUsd !== "number" || !(cost.warnUsd >= 0))) {
      throw new ConfigError(`${source}: "cost.warnUsd" must be a non-negative number`, source);
    }
    if (cost.prices !== undefined) {
      if (!isPlainObject(cost.prices)) throw new ConfigError(`${source}: "cost.prices" must be an object`, source);
      for (const [key, price] of Object.entries(cost.prices)) {
        const rates = ["inputPerMillion", "outputPerMillion", "cachedInputPerMillion", "cacheWritePerMillion"] as const;
        if (!key || key.length > 300 || !isPlainObject(price) || typeof price.currency !== "string" || !/^[A-Z]{3}$/.test(price.currency) ||
            rates.some((rate) => (rate === "inputPerMillion" || rate === "outputPerMillion" || price[rate] !== undefined) &&
              (typeof price[rate] !== "number" || !Number.isFinite(price[rate]) || (price[rate] as number) < 0))) {
          throw new ConfigError(`${source}: "cost.prices.${key}" needs a 3-letter currency and non-negative per-million rates`, source);
        }
      }
    }
  }
  const context = config.context;
  if (context !== undefined) {
    if (!isPlainObject(context)) throw new ConfigError(`${source}: "context" must be an object`, source);
    const repoMap = context.repoMap;
    if (repoMap !== undefined && (!isPlainObject(repoMap) ||
        (repoMap.enabled !== undefined && typeof repoMap.enabled !== "boolean") || !positive(repoMap.tokenBudget, 16_384) ||
        (repoMap.exclude !== undefined && (!Array.isArray(repoMap.exclude) || repoMap.exclude.length > 100 ||
          repoMap.exclude.some((item) => typeof item !== "string" || !item || item.length > 512))))) {
      throw new ConfigError(`${source}: "context.repoMap" is invalid`, source);
    }
    if (context.rules !== undefined && (!isPlainObject(context.rules) ||
        (context.rules.enabled !== undefined && typeof context.rules.enabled !== "boolean"))) {
      throw new ConfigError(`${source}: "context.rules" is invalid`, source);
    }
  }
  const telemetry = config.telemetry;
  if (telemetry !== undefined && (!isPlainObject(telemetry) || (telemetry.otel !== undefined &&
      (!isPlainObject(telemetry.otel) || (telemetry.otel.enabled !== undefined && typeof telemetry.otel.enabled !== "boolean"))))) {
    throw new ConfigError(`${source}: "telemetry" is invalid`, source);
  }
}

export function validateSecretNotStored(config: unknown, source: string): void {
  if (!isPlainObject(config)) return;
  const model = config.model;
  if (isPlainObject(model) && (model as ModelConfig).apiKeyEnv !== undefined) {
    const keys = Object.keys(model as Record<string, unknown>);
    for (const k of keys) {
      const lk = k.toLowerCase();
      if (
        (lk.includes("key") || lk.includes("secret") || lk.includes("token")) &&
        k !== "apiKeyEnv"
      ) {
        const val = (model as Record<string, unknown>)[k];
        if (typeof val === "string" && val.length > 0) {
          throw new ConfigError(
            `${source}: secret value detected for "${k}"; use env var name only (apiKeyEnv)`,
            `${source}.model.${k}`,
          );
        }
      }
    }
  }
  const servers = (config as { mcpServers?: unknown }).mcpServers;
  if (isPlainObject(servers)) {
    for (const [name, server] of Object.entries(servers)) {
      if (isPlainObject(server) && typeof server.authToken === "string" && server.authToken) {
        throw new ConfigError(
          `${source}: secret value detected for "mcpServers.${name}.authToken"; use authTokenEnv or the encrypted desktop credential store`,
          `${source}.mcpServers.${name}.authToken`,
        );
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* env override: PENGUIN_<SECTION>__<KEY>=json                        */
/* ------------------------------------------------------------------ */

const PENGUIN_ENV_PREFIX = "PENGUIN_";

export function envOverrides(
  env: Record<string, string | undefined> = process.env,
): Partial<PenguinConfig> {
  const out: Partial<PenguinConfig> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!key.startsWith(PENGUIN_ENV_PREFIX)) continue;
    const rest = key.slice(PENGUIN_ENV_PREFIX.length);
    // PENGUIN_HOME and API key variables are runtime inputs, not config fields.
    if (!rest.includes("__")) continue;
    const parts = rest.split("__");
    if (parts.length < 2) continue;
    let cursor: Record<string, unknown> = out;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i].toLowerCase();
      if (UNSAFE_PATH_SEGMENTS.has(part)) continue;
      if (i === parts.length - 1) {
        try {
          cursor[part] = JSON.parse(value as string);
        } catch {
          cursor[part] = value;
        }
      } else {
        cursor[part] = cursor[part] ?? {};
        cursor = cursor[part] as Record<string, unknown>;
      }
    }
  }
  return out;
}

// Stored configurations may refer to a removed offline provider. Drop its
// connection fields before layering so they cannot bleed into a real provider.
export function migrateStoredConfig(input: unknown): unknown {
  if (!isPlainObject(input)) return input;
  const { model, profiles } = input;
  if (isPlainObject(model)) {
    if (model.provider === "mock") {
      for (const field of ["provider", "baseUrl", "name", "apiKeyEnv"]) delete model[field];
    }
    if (Array.isArray(model.fallbacks)) {
      model.fallbacks = model.fallbacks.filter((entry) => !isPlainObject(entry) || entry.provider !== "mock");
    }
  }
  if (isPlainObject(profiles)) {
    for (const [name, profile] of Object.entries(profiles)) {
      if (name.startsWith("code-penguin-connect-") && isPlainObject(profile) &&
          isPlainObject(profile.model) && profile.model.provider === "mock") delete profiles[name];
      else migrateStoredConfig(profile);
    }
  }
  return input;
}
