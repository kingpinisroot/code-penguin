// PENGUIN: persistent configuration schema, layered loading, and validation.
// Layering: defaults -> $PENGUIN_HOME/penguin.json (fallback ~/.penguin/penguin.json)
//           -> project <workspace>/.penguin/settings.json -> explicit CLI overrides.
// API keys are always referenced by env var name; secret values are never stored.

import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";

export const PENGUIN_CONFIG_FILE_NAME = "penguin.json";
export const PROJECT_CONFIG_DIR = ".penguin";
export const PROJECT_CONFIG_FILE_NAME = "settings.json";

export type ProviderKind =
  | "openai-compatible"
  | "anthropic"
  | "deepseek"
  | "ollama"
  | "mock";

export type SandboxMode = "off" | "workspace-write" | "read-only";

export type PermissionMode = "default" | "accept-edits" | "plan" | "bypass";

export interface ModelConfig {
  provider?: ProviderKind;
  baseUrl?: string;
  name?: string;
  apiKeyEnv?: string;
  temperature?: number;
}

export interface PermissionsConfig {
  default?: "ask" | "allow" | "deny";
  mode?: PermissionMode;
  rules?: Array<{ tool: string; decision: "allow" | "ask" | "deny"; pattern?: string }>;
}

export interface SandboxConfig {
  mode?: SandboxMode;
  denyPaths?: string[];
  envAllowlist?: string[];
}

export interface HookDef {
  event: string;
  command: string;
  matcher?: string;
  timeoutMs?: number;
}

export interface McpServerConfig {
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface CompactionConfig {
  thresholdTokens?: number;
  summaryTokens?: number;
}

export interface CostConfig {
  warnUsd?: number;
}

export interface UiConfig {
  theme?: string;
  verbose?: boolean;
}

export interface PenguinConfig {
  version: number;
  model?: ModelConfig;
  permissions?: PermissionsConfig;
  sandbox?: SandboxConfig;
  hooks?: HookDef[];
  mcpServers?: Record<string, McpServerConfig>;
  compaction?: CompactionConfig;
  cost?: CostConfig;
  ui?: UiConfig;
  profiles?: Record<string, Partial<PenguinConfig>>;
}

export const DEFAULT_CONFIG: PenguinConfig = {
  version: 1,
  model: {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    name: "deepseek-chat",
    apiKeyEnv: "PENGUIN_API_KEY",
  },
  permissions: {
    default: "ask",
    mode: "default",
  },
  sandbox: {
    mode: "workspace-write",
    denyPaths: ["~/.ssh", "~/.gnupg", ".env"],
  },
};

const KNOWN_PROVIDERS: Set<ProviderKind> = new Set([
  "openai-compatible",
  "anthropic",
  "deepseek",
  "ollama",
  "mock",
]);

const KNOWN_SANDBOX_MODES: Set<SandboxMode> = new Set([
  "off",
  "workspace-write",
  "read-only",
]);

export function isAbsolutePath(p: string): boolean {
  return path.isAbsolute(p);
}

function expandUser(p: string): string {
  if (p.startsWith("~")) {
    const home = process.env.HOME || homedir();
    return home + p.slice(1);
  }
  return p;
}

/* ------------------------------------------------------------------ */
/* deep merge                                                         */
/* ------------------------------------------------------------------ */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

function assertSafePathSegment(segment: string): void {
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

async function readJsonFileIfPresent(file: string): Promise<Record<string, unknown>> {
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

function parseJsonFileForValidation(file: string, raw: string): unknown {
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

function validateConfig(
  config: unknown,
  source: string,
): asserts config is PenguinConfig {
  if (!isPlainObject(config)) {
    throw new ConfigError(`${source}: config must be a JSON object`, source);
  }

  const version = (config as unknown as PenguinConfig).version;
  if (version !== undefined && typeof version !== "number") {
    throw new ConfigError(`${source}: "version" must be a number`, source);
  }

  const model = (config as unknown as PenguinConfig).model;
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
  }

  const permissions = (config as unknown as PenguinConfig).permissions;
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

  const sandbox = (config as unknown as PenguinConfig).sandbox;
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
    const denyPaths = (sandbox as SandboxConfig).denyPaths;
    if (denyPaths !== undefined && !Array.isArray(denyPaths)) {
      throw new ConfigError(
        `${source}: "sandbox.denyPaths" must be an array`,
        `${source}.sandbox.denyPaths`,
      );
    }
    const limits = (sandbox as SandboxConfig).envAllowlist;
    if (limits !== undefined && !Array.isArray(limits)) {
      throw new ConfigError(
        `${source}: "sandbox.envAllowlist" must be an array`,
        `${source}.sandbox.envAllowlist`,
      );
    }
  }

  const maxTurns = (config as unknown as { maxTurns?: unknown }).maxTurns;
  if (maxTurns !== undefined && (typeof maxTurns !== "number" || maxTurns < 0)) {
    throw new ConfigError(`${source}: "maxTurns" must be a non-negative number`, source);
  }
}

function validateSecretNotStored(config: unknown, source: string): void {
  if (!isPlainObject(config)) return;
  const model = (config as unknown as PenguinConfig).model;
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
}

/* ------------------------------------------------------------------ */
/* env override: PENGUIN_<SECTION>__<KEY>=json                        */
/* ------------------------------------------------------------------ */

const PENGUIN_ENV_PREFIX = "PENGUIN_";

function envOverrides(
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

/* ------------------------------------------------------------------ */
/* public API                                                         */
/* ------------------------------------------------------------------ */

export interface LoadConfigOptions {
  workspace?: string;
  penguinHome?: string;
  overrides?: Partial<PenguinConfig>;
  env?: Record<string, string | undefined>;
  /** Named profile from `profiles` to merge before environment/CLI overrides. */
  profile?: string;
  /**
   * Trust hooks, MCP servers, provider routing and permission/sandbox changes
   * from the repository's `.penguin/settings.json`. Projects are untrusted by
   * default because cloning a repository must not execute code or redirect API
   * keys without an explicit decision.
   */
  trustProject?: boolean;
}

/**
 * Repository-controlled settings that can only be enabled with explicit trust.
 * Safe presentation preferences (model temperature, UI, compaction, budgets)
 * remain available from an untrusted project.
 */
export function filterUntrustedProjectConfig(
  config: Partial<PenguinConfig>,
): Partial<PenguinConfig> {
  const safe: Partial<PenguinConfig> = { version: config.version };
  if (config.model?.temperature !== undefined) {
    safe.model = { temperature: config.model.temperature };
  }
  if (config.ui !== undefined) safe.ui = config.ui;
  if (config.compaction !== undefined) safe.compaction = config.compaction;
  if (config.cost !== undefined) safe.cost = config.cost;
  return safe;
}

/** List security-sensitive repository settings that require explicit trust. */
export function untrustedProjectSettings(
  config: Partial<PenguinConfig>,
): string[] {
  const found: string[] = [];
  if (config.hooks !== undefined) found.push("hooks");
  if (config.mcpServers !== undefined) found.push("mcpServers");
  if (config.permissions !== undefined) found.push("permissions");
  if (config.sandbox !== undefined) found.push("sandbox");
  if (config.profiles !== undefined) found.push("profiles");
  const model = config.model;
  if (model) {
    for (const key of ["provider", "baseUrl", "name", "apiKeyEnv"] as const) {
      if (model[key] !== undefined) found.push(`model.${key}`);
    }
  }
  return found;
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<PenguinConfig> {
  const {
    workspace,
    penguinHome,
    overrides,
    env: envMap,
    profile,
    trustProject = false,
  } = options;

  const effectiveEnv = envMap ?? process.env;
  const home =
    penguinHome ??
    effectiveEnv.PENGUIN_HOME ??
    path.join(effectiveEnv.HOME || homedir(), ".penguin");
  const userConfigFile = path.join(home, PENGUIN_CONFIG_FILE_NAME);

  let projectConfigFile: string | undefined;
  if (workspace) {
    projectConfigFile = path.join(workspace, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME);
  }

  let merged: PenguinConfig = { ...DEFAULT_CONFIG };

  // 1. defaults (already in merged)
  // 2. user config
  const userRaw = await fsPromises.readFile(userConfigFile, "utf8").catch(() => undefined);
  if (userRaw !== undefined) {
    const userParsed = parseJsonFileForValidation(userConfigFile, userRaw);
    validateSecretNotStored(userParsed, userConfigFile);
    merged = deepMerge(merged, userParsed as Partial<PenguinConfig>);
  }

  // 3. project config
  if (projectConfigFile) {
    const projectRaw = await fsPromises.readFile(projectConfigFile, "utf8").catch(() => undefined);
    if (projectRaw !== undefined) {
      const projectParsed = parseJsonFileForValidation(projectConfigFile, projectRaw);
      validateSecretNotStored(projectParsed, projectConfigFile);
      const projectConfig = projectParsed as Partial<PenguinConfig>;
      merged = deepMerge(
        merged,
        trustProject ? projectConfig : filterUntrustedProjectConfig(projectConfig),
      );
    }
  }

  if (profile) {
    const selected = merged.profiles?.[profile];
    if (!selected) {
      throw new ConfigError(
        `Unknown profile "${profile}". Available: ${Object.keys(merged.profiles ?? {}).join(", ") || "none"}`,
        "profiles",
      );
    }
    merged = deepMerge(merged, selected);
  }

  // 4. PENGUIN_ env overrides (applied after files)
  const envOver = envOverrides(effectiveEnv);
  if (Object.keys(envOver).length > 0) {
    merged = deepMerge(merged, envOver);
  }

  // 5. explicit CLI overrides (win)
  if (overrides) {
    merged = deepMerge(merged, overrides);
  }

  validateConfig(merged, "merged config");
  return merged;
}

export function getConfigValue(config: PenguinConfig, dottedPath: string): unknown {
  let cursor: unknown = config;
  for (const part of dottedPath.split(".")) {
    if (UNSAFE_PATH_SEGMENTS.has(part)) return undefined;
    if (!isPlainObject(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

export function setConfigValue(
  config: PenguinConfig,
  dottedPath: string,
  value: unknown,
): PenguinConfig {
  const parts = dottedPath.split(".");
  if (!dottedPath || parts.length === 0) {
    throw new Error("Configuration key must not be empty");
  }
  for (const part of parts) assertSafePathSegment(part);
  const clone: Record<string, unknown> = { ...config };
  let cursor: Record<string, unknown> = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    const next = cursor[part];
    cursor[part] = isPlainObject(next) ? { ...next } : {};
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]] = value;
  return clone as unknown as PenguinConfig;
}

export interface SaveProjectConfigOptions {
  workspace: string;
  penguinHome?: string;
}

/** Persist trusted user configuration atomically with owner-only permissions. */
export async function saveUserConfig(
  penguinHome: string,
  config: PenguinConfig,
): Promise<string> {
  await fsPromises.mkdir(penguinHome, { recursive: true });
  const file = path.join(penguinHome, PENGUIN_CONFIG_FILE_NAME);
  const tmp = `${file}.${process.pid}.tmp`;
  await fsPromises.writeFile(tmp, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await fsPromises.chmod(tmp, 0o600);
  await fsPromises.rename(tmp, file);
  return file;
}

export async function saveProjectConfig(
  workspace: string,
  config: PenguinConfig,
): Promise<void> {
  const dir = path.join(workspace, PROJECT_CONFIG_DIR);
  await fsPromises.mkdir(dir, { recursive: true });
  const file = path.join(dir, PROJECT_CONFIG_FILE_NAME);
  const tmp = `${file}.${process.pid}.tmp`;
  // A repository file must never inherit the user's hooks, MCP credentials or
  // provider routing from a merged in-memory configuration.
  const safe = filterUntrustedProjectConfig(config);
  await fsPromises.writeFile(tmp, JSON.stringify(safe, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await fsPromises.chmod(tmp, 0o600);
  await fsPromises.rename(tmp, file);
}
