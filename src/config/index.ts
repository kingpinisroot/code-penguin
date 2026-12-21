// PENGUIN: persistent configuration schema, layered loading, and validation.
// Layering: defaults -> $PENGUIN_HOME/penguin.json (fallback ~/.penguin/penguin.json)
//           -> project <workspace>/.penguin/settings.json -> explicit CLI overrides.
// API keys are always referenced by env var name; secret values are never stored.

import { DEFAULT_DENY_PATHS } from "../sandbox/manager.js";
import type { SandboxNetwork } from "../sandbox/index.js";
import { DEFAULT_AGENT, readRuntimeSettings, type AgentSettings, type ProjectContext } from "../runtime/settings.js";
import { resolveToolPath } from "../tools/fsutil.js";
import { withFileLock } from "../util/fileLock.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { isReasoningMode, type ReasoningMode } from "../llm/reasoning.js";
import { PROVIDER_ALIASES } from "../llm/registry.js";
import { isValidMaxTokens, MAX_OUTPUT_TOKENS_LIMIT } from "../llm/provider.js";

export const PENGUIN_CONFIG_FILE_NAME = "penguin.json";
export const PROJECT_CONFIG_DIR = ".penguin";
export const PROJECT_CONFIG_FILE_NAME = "settings.json";

export type ProviderKind = typeof PROVIDER_ALIASES[number];

export type SandboxMode = "off" | "workspace-write" | "read-only";

export type PermissionMode = "default" | "accept-edits" | "plan" | "bypass";

export interface ModelConfig {
  provider?: ProviderKind;
  baseUrl?: string;
  name?: string;
  apiKeyEnv?: string;
  temperature?: number;
  reasoning?: ReasoningMode;
  /** Idle timeout for provider streams, in milliseconds. */
  timeoutMs?: number;
  /** Completion budget (1..1,000,000 tokens). When unset, OpenAI-compatible requests omit it. */
  maxTokens?: number;
  fallbacks?: Array<Omit<ModelConfig, "fallbacks" | "temperature" | "reasoning">>;
}

export interface PermissionsConfig {
  default?: "ask" | "allow" | "deny";
  mode?: PermissionMode;
  rules?: Array<{ tool: string; decision: "allow" | "ask" | "deny"; pattern?: string }>;
}

export interface SandboxConfig {
  mode?: SandboxMode;
  network?: SandboxNetwork;
  allowExternalMcp?: boolean;
  denyPaths?: string[];
  /** Owner-approved host directories exposed read-only to isolated shells. */
  readPaths?: string[];
  envAllowlist?: string[];
  runtimeExecutables?: string[];
}

export interface HookDef {
  event: string;
  command: string;
  matcher?: string;
  /** The user's own label for the hook in the app; it does not change what runs. */
  name?: string;
  timeoutMs?: number;
}

export interface McpServerConfig {
  transport: "stdio" | "http";
  catalogId?: string;
  /** Legacy: share this HTTPS server with Antigravity. Read together with shareWithRuntimes. */
  shareWithAntigravity?: boolean;
  /** External ACP runtimes this HTTPS server is shared with ("antigravity", "opencode"). */
  shareWithRuntimes?: string[];
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** For HTTP: API key or bearer token (stored encrypted) */
  authToken?: string;
  /** Runtime HTTP credential source; ordinary configs store only the environment variable name. */
  authTokenEnv?: string;
  /** HTTP credential use: standard Bearer, the legacy X-API-Key header, or a named header. */
  authType?: "bearer" | "basic" | "api-key" | "header";
  authHeaderName?: string;
  /** OAuth client settings. Tokens are stored by the desktop credential store. */
  oauth?: { clientId?: string; scopes?: string[] };
  /** Stdio credential variable name; CLI reads it from the environment, desktop stores its value encrypted. */
  authEnv?: string;
  /**
   * Explicit trust decision for this one server: allow unauthenticated plain
   * HTTP to a non-loopback host. Credentials still require HTTPS.
   */
  allowCleartextHttp?: boolean;
  disabled?: boolean;
}

export interface SkillConfig {
  /** Unique skill identifier */
  id: string;
  /** Human-readable name */
  name: string;
  /** Description of what this skill does */
  description: string;
  /** Skill instructions/prompt content */
  instructions: string;
  /** Optional: file references or resources */
  resources?: string[];
  /** Whether this skill is enabled */
  enabled?: boolean;
  /** Optional: tags for categorization */
  tags?: string[];
  /** Glob patterns; the skill is offered only once the task touches a matching path. */
  paths?: string[];
  /** Where the instructions were read from; skills with a source load lazily through loadSkill. */
  sourcePath?: string;
  /** With a sourcePath: whether the model may load the skill on its own (otherwise only by its slash command). */
  allowImplicit?: boolean;
  /** Plugin-relative PNG or SVG icon (plugin skills only). */
  iconPath?: string;
  /** Plugin that supplied this skill. */
  pluginId?: string;
  /** Hint shown for the slash command's arguments. */
  argumentHint?: string;
}

export interface CompactionConfig {
  /** Compact once the estimated request size exceeds this many tokens. */
  thresholdTokens?: number;
  summaryTokens?: number;
  /** Compact once the conversation exceeds this many messages. By default, more than 80 messages compact only when they also take up real context. */
  thresholdMessages?: number;
  /** Recent messages kept verbatim after compaction (default 30). */
  keepMessages?: number;
  /** Standing focus instructions recorded in every compaction marker. */
  focus?: string;
  /** Minimum idle minutes before a session may be compacted between runs (default 10). */
  idleMinutes?: number;
}

/** User-supplied model prices. Costs are never computed without an explicit price. */
export interface ModelPrice {
  /** Currency code for every rate in this entry, for example "USD". */
  currency: string;
  inputPerMillion: number;
  outputPerMillion: number;
  /** Price for provider-reported cache reads; without it cached tokens are left unpriced. */
  cachedInputPerMillion?: number;
  /** Price for provider-reported cache writes; without it cache writes are left unpriced. */
  cacheWritePerMillion?: number;
}

export interface CostConfig {
  warnUsd?: number;
  /** Keyed by "<provider>/<model>" or "<model>". Only read from user configuration. */
  prices?: Record<string, ModelPrice>;
}

export interface ContextConfig {
  repoMap?: { enabled?: boolean; tokenBudget?: number; exclude?: string[] };
  rules?: { enabled?: boolean };
}

export interface TelemetryConfig {
  /** Emit OpenTelemetry spans through @opentelemetry/api when it is installed. Content is never recorded. */
  otel?: { enabled?: boolean };
}

export interface UiConfig {
  /** Applied desktop theme ID, or "auto" for none. The desktop reads it from user configuration only. */
  theme?: string;
  verbose?: boolean;
  /** Whether Enter sends the message (false = Ctrl+Enter required) */
  enterToSend?: boolean;
  /** Default handling when submitting while a run is active ("queue" or "steer"). */
  duringRunMode?: "queue" | "steer";
  /** Automatically queue follow-ups after run end for runtimes without mid-run steering. */
  queueAfterRun?: boolean;
}

export interface PenguinConfig {
  version: number;
  model?: ModelConfig;
  permissions?: PermissionsConfig;
  sandbox?: SandboxConfig;
  agent?: Partial<AgentSettings>;
  projectContext?: Partial<ProjectContext>;
  hooks?: HookDef[];
  mcpServers?: Record<string, McpServerConfig>;
  skills?: SkillConfig[];
  compaction?: CompactionConfig;
  cost?: CostConfig;
  context?: ContextConfig;
  telemetry?: TelemetryConfig;
  /** Default maximum model requests per run when --max-turns is absent. */
  maxTurns?: number;
  /** Automatic continuations when a run reaches maxTurns (0-10, default 0). */
  autoContinue?: number;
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
  agent: DEFAULT_AGENT,
  sandbox: {
    mode: "workspace-write",
    network: "blocked",
    allowExternalMcp: false,
    denyPaths: [...DEFAULT_DENY_PATHS],
    readPaths: [],
    runtimeExecutables: [],
  },
  skills: [
    {
      id: "ponytail",
      name: "Ponytail",
      description: "Make the smallest complete change and verify it.",
      instructions: "Find the smallest change that fully solves the user's task. Read the affected code and callers first, reuse existing patterns, and avoid unrelated changes or new abstractions. Preserve safety and validation. Run a focused check and report what you verified and any remaining risk.",
      enabled: true,
    },
    {
      id: "code-review",
      name: "Code Review",
      description: "Review code changes for quality, security, and best practices",
      instructions: "You are an expert code reviewer. Analyze the provided code for:\n- Correctness and logic errors\n- Security vulnerabilities\n- Performance issues\n- Code style and maintainability\n- Test coverage\nProvide specific, actionable feedback with examples.",
      enabled: true,
      tags: ["review", "quality"],
    },
    {
      id: "debug-assist",
      name: "Debug Assistant",
      description: "Help diagnose and fix bugs systematically",
      instructions: "You are a debugging expert. When given a bug report or error:\n1. Reproduce the issue mentally\n2. Identify the most likely root causes\n3. Suggest specific debugging steps (logs, breakpoints, tests)\n4. Propose fixes with explanations\nBe methodical and ask clarifying questions when needed.",
      enabled: true,
      tags: ["debug", "troubleshooting"],
    },
    {
      id: "refactor",
      name: "Refactoring",
      description: "Improve code structure without changing behavior",
      instructions: "You are a refactoring specialist. When asked to refactor:\n- Identify code smells and technical debt\n- Apply established patterns (extract method, rename, etc.)\n- Preserve all existing behavior\n- Improve readability and maintainability\n- Suggest tests to ensure safety\nExplain each change and its benefit.",
      enabled: true,
      tags: ["refactor", "maintenance"],
    },
  ],
  ui: {
    theme: "auto",
    enterToSend: true,
  },
};

const KNOWN_PROVIDERS = new Set<ProviderKind>(PROVIDER_ALIASES);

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

  try {
    const runtime = config as unknown as PenguinConfig;
    readRuntimeSettings(runtime.agent, runtime.projectContext);
  } catch (error) {
    throw new ConfigError(`${source}: ${(error as Error).message}`, source);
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
    const runtimeExecutables = (sandbox as unknown as SandboxConfig).runtimeExecutables;
    if (runtimeExecutables?.some((entry) => !path.isAbsolute(entry) && !entry.startsWith("~/"))) {
      throw new ConfigError(`${source}: sandbox.runtimeExecutables entries must be absolute paths or start with ~/.`, source);
    }
    const readPaths = (sandbox as unknown as SandboxConfig).readPaths;
    if (readPaths?.some((entry) => !path.isAbsolute(entry) && !entry.startsWith("~/"))) {
      throw new ConfigError(`${source}: sandbox.readPaths entries must be absolute paths or start with ~/.`, source);
    }
  }

  validateContextConfig(config as unknown as PenguinConfig, source);

  const maxTurns = (config as unknown as { maxTurns?: unknown }).maxTurns;
  if (maxTurns !== undefined && (typeof maxTurns !== "number" || !Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 500)) {
    throw new ConfigError(`${source}: "maxTurns" must be an integer between 1 and 500`, source);
  }
  const autoContinue = (config as unknown as { autoContinue?: unknown }).autoContinue;
  if (autoContinue !== undefined && (typeof autoContinue !== "number" || !Number.isInteger(autoContinue) || autoContinue < 0 || autoContinue > 10)) {
    throw new ConfigError(`${source}: "autoContinue" must be an integer between 0 and 10`, source);
  }
  const mcpServers = (config as unknown as PenguinConfig).mcpServers;
  if (mcpServers !== undefined) {
    if (!isPlainObject(mcpServers)) throw new ConfigError(`${source}: "mcpServers" must be an object`, source);
    for (const [name, raw] of Object.entries(mcpServers)) {
      if (!isPlainObject(raw)) throw new ConfigError(`${source}: MCP server "${name}" must be an object`, source);
      const server = raw as unknown as McpServerConfig;
      if (server.catalogId !== undefined && (typeof server.catalogId !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(server.catalogId))) {
        throw new ConfigError(`${source}: MCP server "${name}" has an invalid catalog ID`, source);
      }
      if (!["stdio", "http"].includes(server.transport)) {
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

function validateContextConfig(config: PenguinConfig, source: string): void {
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

// Stored configurations may refer to a removed offline provider. Drop its
// connection fields before layering so they cannot bleed into a real provider.
function migrateStoredConfig(input: unknown): unknown {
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
  if (config.ui !== undefined) safe.ui = { ...config.ui, theme: config.ui.theme, enterToSend: config.ui.enterToSend };
  if (config.compaction !== undefined) safe.compaction = config.compaction;
  // Prices from a repository could misstate spending; only user configuration may set them.
  if (config.cost !== undefined) {
    const { prices: _prices, ...cost } = config.cost;
    safe.cost = cost;
  }
  if (config.context !== undefined) safe.context = config.context;
  if (config.projectContext !== undefined) safe.projectContext = config.projectContext;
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
  if (config.agent !== undefined) found.push("agent");
  if (config.profiles !== undefined) found.push("profiles");
  if (config.telemetry !== undefined) found.push("telemetry");
  if (config.cost?.prices !== undefined) found.push("cost.prices");
  const model = config.model;
  if (model) {
    for (const key of ["provider", "baseUrl", "name", "apiKeyEnv", "maxTokens", "timeoutMs", "fallbacks"] as const) {
      if (model[key] !== undefined) found.push(`model.${key}`);
    }
  }
  return found;
}

export async function readProjectSettings(workspace: string): Promise<string | undefined> {
  const relative = path.join(PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME);
  const target = await resolveToolPath(workspace, relative);
  const info = await fsPromises.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return undefined;
  if (!info.isFile() || info.nlink > 1) throw new Error("Project settings must be an ordinary, singly linked file.");
  return fsPromises.readFile(target, "utf8");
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

  const { baseUrl: defaultBaseUrl, name: defaultName, ...defaultModel } = DEFAULT_CONFIG.model!;
  let merged: PenguinConfig = { ...DEFAULT_CONFIG, model: defaultModel };

  // 1. defaults (already in merged)
  // 2. user config
  const userRaw = await fsPromises.readFile(userConfigFile, "utf8").catch(() => undefined);
  if (userRaw !== undefined) {
    const userParsed = parseJsonFileForValidation(userConfigFile, userRaw);
    validateSecretNotStored(userParsed, userConfigFile);
    merged = deepMerge(merged, migrateStoredConfig(userParsed) as Partial<PenguinConfig>);
  }

  // 3. project config
  let projectSandbox: SandboxConfig | undefined;
  if (workspace) {
    const projectConfigFile = path.join(workspace, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME);
    const projectRaw = await readProjectSettings(workspace);
    if (projectRaw !== undefined) {
      const projectParsed = parseJsonFileForValidation(projectConfigFile, projectRaw);
      validateSecretNotStored(projectParsed, projectConfigFile);
      const projectConfig = migrateStoredConfig(projectParsed) as Partial<PenguinConfig>;
      if (trustProject) {
        const { sandbox, agent: _agent, profiles, ...trusted } = projectConfig;
        projectSandbox = sandbox;
        merged = deepMerge(merged, {
          ...trusted,
          ...(profiles ? { profiles: Object.fromEntries(Object.entries(profiles).map(([name, options]) => {
            const { sandbox: _sandbox, agent: _preferences, ...rest } = options;
            return [name, rest];
          })) } : {}),
        });
      } else {
        merged = deepMerge(merged, filterUntrustedProjectConfig(projectConfig));
      }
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

  if (projectSandbox) {
    merged.sandbox = {
      ...merged.sandbox,
      ...(projectSandbox.mode === "read-only" ? { mode: "read-only" } : {}),
      ...(projectSandbox.network === "blocked" ? { network: "blocked" } : {}),
      denyPaths: [...new Set([...(merged.sandbox?.denyPaths ?? []), ...(projectSandbox.denyPaths ?? [])])],
    };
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

  // The default endpoint and model belong to the default provider. Another
  // provider keeps what was configured and otherwise uses its own defaults.
  const { model } = merged;
  if (model && (model.provider === defaultModel.provider || model.baseUrl === defaultBaseUrl)) {
    merged = { ...merged, model: { ...model, baseUrl: model.baseUrl ?? defaultBaseUrl, name: model.name ?? defaultName } };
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

export async function readUserSettings(penguinHome: string): Promise<PenguinConfig> {
  const file = path.join(penguinHome, PENGUIN_CONFIG_FILE_NAME);
  const input = await fsPromises.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  return input === undefined ? { version: DEFAULT_CONFIG.version } : migrateStoredConfig(parseJsonFileForValidation(file, input)) as PenguinConfig;
}

/** A hook definition from a settings file; undefined when it has no event or command. `pluginId` is never taken from a file. */
export function storedHook(value: unknown): HookDef | undefined {
  if (!isPlainObject(value) || typeof value.event !== "string" || typeof value.command !== "string" || !value.command) return undefined;
  const { pluginId: _pluginId, ...hook } = value;
  return hook as unknown as HookDef;
}

/**
 * Hooks of the user's and the project's settings files, kept apart so neither
 * replaces the other and the project's can be held back until it is trusted.
 */
export async function loadHookLayers(workspace: string, penguinHome: string, profile?: string): Promise<{ user: HookDef[]; project: HookDef[] }> {
  const raw = await readProjectSettings(workspace);
  const layer = (config: unknown): HookDef[] => {
    if (!isPlainObject(config)) return [];
    const profiles = isPlainObject(config.profiles) ? config.profiles : {};
    const selected = profile && Object.hasOwn(profiles, profile) ? profiles[profile] : undefined;
    const hooks = isPlainObject(selected) && selected.hooks !== undefined ? selected.hooks : config.hooks;
    return Array.isArray(hooks) ? hooks.flatMap((hook) => storedHook(hook) ?? []) : [];
  };
  return {
    user: layer(await readUserSettings(penguinHome)),
    project: raw === undefined ? [] : layer(parseJsonFileForValidation(path.join(workspace, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE_NAME), raw)),
  };
}

/** Change the `hooks` list of the project settings file; an empty list removes the key. Grants no trust. */
export async function updateProjectHooks(workspace: string, change: (hooks: unknown[]) => unknown[]): Promise<void> {
  await updateProjectSettings(workspace, ({ hooks, ...current }) => {
    const next = change(Array.isArray(hooks) ? hooks : []);
    return next.length ? { ...current, hooks: next } : current;
  });
}

export async function saveProjectContext(workspace: string, context: ProjectContext): Promise<void> {
  await updateProjectSettings(workspace, (current) => ({ ...current, projectContext: context }));
}

async function updateProjectSettings(workspace: string, change: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  const directory = path.join(await fsPromises.realpath(workspace), PROJECT_CONFIG_DIR);
  await fsPromises.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await fsPromises.lstat(directory)).isDirectory()) throw new Error("Project settings directory must not be a symlink.");
  const file = path.join(directory, PROJECT_CONFIG_FILE_NAME);
  const info = await fsPromises.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && (!info.isFile() || info.nlink > 1)) throw new Error("Project settings must be an ordinary, singly linked file.");
  const current = info ? parseJsonFileForValidation(file, await fsPromises.readFile(file, "utf8")) : { version: DEFAULT_CONFIG.version };
  if (!isPlainObject(current)) throw new Error("Project settings must be a JSON object.");
  const temp = `${file}.${randomUUID()}.tmp`;
  await fsPromises.writeFile(temp, JSON.stringify(change(current), null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try { await fsPromises.rename(temp, file); }
  finally { await fsPromises.rm(temp, { force: true }); }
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

/** Serialize a read-modify-write of the user configuration with every other writer, in this process or another. */
export async function withUserConfigLock<T>(penguinHome: string, action: () => Promise<T>): Promise<T> {
  await fsPromises.mkdir(penguinHome, { recursive: true });
  return withFileLock(`${path.join(penguinHome, PENGUIN_CONFIG_FILE_NAME)}.lock`, action);
}

/** Save the applied desktop theme (`ui.theme`); undefined clears it. Other user settings are kept. */
export async function saveUserTheme(penguinHome: string, theme: string | undefined): Promise<void> {
  await withUserConfigLock(penguinHome, async () => {
    const config = await readUserSettings(penguinHome);
    const { theme: _previous, ...ui } = config.ui ?? {};
    if (theme !== undefined) config.ui = { ...ui, theme };
    else if (Object.keys(ui).length) config.ui = ui;
    else delete config.ui;
    await saveUserConfig(penguinHome, config);
  });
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

/* ------------------------------------------------------------------ */
/* project trust                                                      */
/* ------------------------------------------------------------------ */

/** Owner-only file in PENGUIN_HOME that lists the folders the user trusts. */
export const TRUSTED_PROJECTS_FILE_NAME = "trusted-projects.json";

export const TRUST_LIMITS = Object.freeze({
  /** Most folders the trust list keeps. */
  folders: 256,
  /** Longest accepted folder path. */
  pathLength: 4096,
});

export interface TrustedFolder {
  /** Canonical (real) absolute folder path. */
  path: string;
  /** ISO time of the trust decision. */
  trustedAt: string;
}

/**
 * Where a workspace's trust comes from: `environment` (PENGUIN_TRUST_PROJECT or
 * the launcher's `--trust-project`, which applies to every workspace and cannot
 * be revoked from the app), `folder` (the workspace itself is on the trust list)
 * or `parent` (a trusted folder contains it).
 */
export type ProjectTrustSource = "environment" | "folder" | "parent";

export interface ProjectTrustState {
  workspace: string;
  trusted: boolean;
  source: ProjectTrustSource | null;
  /** The trusted folder that grants trust (`folder`/`parent` only). */
  folder: string | null;
  /** True when trust is forced for every workspace by the environment or launcher. */
  environment: boolean;
  /** False when trust comes from the environment: revoking a folder changes nothing. */
  canRevoke: boolean;
}

/** PENGUIN_TRUST_PROJECT=1|true|yes trusts every project, as before. */
export function trustFromEnvironment(env: Record<string, string | undefined> = process.env): boolean {
  return /^(?:1|true|yes)$/i.test(env.PENGUIN_TRUST_PROJECT ?? "");
}

function trustedProjectsFile(penguinHome: string): string {
  return path.join(penguinHome, TRUSTED_PROJECTS_FILE_NAME);
}

function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]+/).includes("..");
}

/**
 * Validate a folder for the trust list. Paths must be absolute, without `..`
 * segments or NUL bytes. With `mustExist`, the folder is resolved to its real
 * path and must be a directory other than the file system root or the home
 * folder. Without it (revocation), the lexical path is returned.
 */
export async function normalizeTrustFolder(input: unknown, mustExist = true): Promise<string> {
  if (typeof input !== "string" || !input || input.length > TRUST_LIMITS.pathLength || input.includes("\0")) {
    throw new ConfigError("Choose a folder path.", "trust");
  }
  if (!path.isAbsolute(input)) throw new ConfigError("Folder paths must be absolute.", "trust");
  if (hasParentSegment(input)) throw new ConfigError("Folder paths must not contain '..' segments.", "trust");
  const lexical = path.resolve(input);
  if (!mustExist) return lexical;
  let real: string;
  try { real = await fsPromises.realpath(lexical); }
  catch { throw new ConfigError("The folder does not exist.", "trust"); }
  const info = await fsPromises.stat(real);
  if (!info.isDirectory()) throw new ConfigError("Choose a folder, not a file.", "trust");
  if (await isUnsafeTrustFolder(real)) {
    throw new ConfigError("Trust a project folder, not the file system root, your home folder, a folder that contains it, or the temporary folder.", "trust");
  }
  return real;
}

/** Real and lexical spellings of a folder, so symlinked homes and temp folders match either way. */
async function folderSpellings(folder: string): Promise<string[]> {
  const lexical = path.resolve(folder);
  const real = await fsPromises.realpath(lexical).catch(() => lexical);
  return [...new Set([lexical, real])];
}

/**
 * Shared temporary folders, whatever TMPDIR / TEMP say: `tmpdir()` follows the
 * environment, so the system ones are listed as well.
 */
function systemTempFolders(): string[] {
  const folders = [tmpdir()];
  if (process.platform === "win32") {
    for (const base of [process.env.SystemRoot, process.env.windir, process.env.LOCALAPPDATA]) {
      if (base && path.isAbsolute(base)) folders.push(path.join(base, "Temp"));
    }
    for (const value of [process.env.TEMP, process.env.TMP]) if (value && path.isAbsolute(value)) folders.push(value);
  } else {
    folders.push("/tmp", "/var/tmp", "/dev/shm", "/private/tmp", "/private/var/tmp");
  }
  return folders;
}

/**
 * A folder too broad to trust: the file system root, the user's home folder or
 * any folder that contains it, and a shared temporary folder itself (the OS
 * temporary folder, `/tmp`, `/var/tmp`, `/dev/shm`).
 */
async function isUnsafeTrustFolder(folder: string): Promise<boolean> {
  const candidate = path.resolve(folder);
  if (candidate === path.parse(candidate).root) return true;
  const homes = await folderSpellings(homedir());
  if (process.env.HOME && path.isAbsolute(process.env.HOME)) homes.push(...await folderSpellings(process.env.HOME));
  if (homes.some((home) => folderContains(candidate, home))) return true;
  const temps = (await Promise.all(systemTempFolders().map((folder) => folderSpellings(folder)))).flat();
  return temps.includes(candidate);
}

function parseTrustedFolders(raw: string): TrustedFolder[] {
  const parsed = JSON.parse(raw) as { folders?: unknown };
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.folders)) return [];
  const seen = new Set<string>();
  const folders: TrustedFolder[] = [];
  for (const item of parsed.folders.slice(0, TRUST_LIMITS.folders)) {
    const entry = item as Partial<TrustedFolder> | null;
    if (!entry || typeof entry.path !== "string" || !path.isAbsolute(entry.path) || hasParentSegment(entry.path) ||
        entry.path.length > TRUST_LIMITS.pathLength || entry.path.includes("\0") || seen.has(entry.path)) continue;
    seen.add(entry.path);
    folders.push({ path: entry.path, trustedAt: typeof entry.trustedAt === "string" ? entry.trustedAt : "" });
  }
  return folders;
}

/**
 * The persistent trust list. A missing or unreadable file trusts nothing, so
 * damage to it can only remove trust, never grant it.
 */
export async function readTrustedProjects(penguinHome: string): Promise<TrustedFolder[]> {
  const raw = await fsPromises.readFile(trustedProjectsFile(penguinHome), "utf8").catch(() => undefined);
  if (raw === undefined) return [];
  try { return parseTrustedFolders(raw); }
  catch { return []; }
}

function folderContains(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return relative === "" || (relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative));
}

/**
 * Whether a workspace is trusted. `forced` (the launcher's trust option) and the
 * environment variable trust every workspace; otherwise the workspace's real
 * path must be a trusted folder or lie inside one.
 */
export async function projectTrust(penguinHome: string, workspace: string,
  options: { forced?: boolean; env?: Record<string, string | undefined> } = {}): Promise<ProjectTrustState> {
  const environment = Boolean(options.forced) || trustFromEnvironment(options.env);
  const real = await fsPromises.realpath(workspace).catch(() => path.resolve(workspace));
  // Entries written before the broad-folder checks (root, home, its parents, temp) grant nothing.
  const listed = await readTrustedProjects(penguinHome);
  const unsafe = await Promise.all(listed.map((item) => isUnsafeTrustFolder(item.path)));
  const folders = listed.filter((_, index) => !unsafe[index]);
  const exact = folders.find((item) => item.path === real);
  const parent = exact ? undefined : folders.filter((item) => folderContains(item.path, real))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const match = exact ?? parent;
  return {
    workspace: real, trusted: environment || Boolean(match),
    source: environment ? "environment" : exact ? "folder" : parent ? "parent" : null,
    folder: match?.path ?? null, environment, canRevoke: !environment && Boolean(match),
  };
}

let trustWrites: Promise<unknown> = Promise.resolve();

/**
 * Add (`trusted: true`) or remove a folder from the trust list. Granting
 * requires an existing folder (see normalizeTrustFolder); revoking removes the
 * folder by its real path when it still exists, else by its lexical path.
 * Writes are serialized in this process and replace the file atomically with
 * owner-only permissions. Returns the new list.
 */
export async function setProjectTrust(penguinHome: string, folder: unknown, trusted: boolean,
  now: () => Date = () => new Date()): Promise<TrustedFolder[]> {
  const target = trusted ? await normalizeTrustFolder(folder, true)
    : await normalizeTrustFolder(folder, true).catch(() => normalizeTrustFolder(folder, false));
  const write = trustWrites.then(async () => {
    const current = await readTrustedProjects(penguinHome);
    const lexical = await normalizeTrustFolder(folder, false);
    let next = current.filter((item) => item.path !== target && item.path !== lexical);
    if (trusted) {
      if (next.length >= TRUST_LIMITS.folders) throw new ConfigError(`Trust at most ${TRUST_LIMITS.folders} folders.`, "trust");
      next = [...next, { path: target, trustedAt: now().toISOString() }];
    }
    if (next.length === current.length && !trusted) return current;
    await fsPromises.mkdir(penguinHome, { recursive: true, mode: 0o700 });
    const file = trustedProjectsFile(penguinHome);
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await fsPromises.writeFile(tmp, JSON.stringify({ version: 1, folders: next }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await fsPromises.chmod(tmp, 0o600);
    await fsPromises.rename(tmp, file);
    return next;
  });
  trustWrites = write.catch(() => undefined);
  return write;
}
