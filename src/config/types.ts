import { DEFAULT_DENY_PATHS } from "../sandbox/manager.js";
import type { SandboxNetwork } from "../sandbox/index.js";
import { DEFAULT_AGENT, type AgentSettings, type ProjectContext } from "../runtime/settings.js";
import path from "node:path";
import type { ReasoningMode } from "../llm/reasoning.js";
import { PROVIDER_ALIASES } from "../llm/registry.js";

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
  /** External ACP runtimes this HTTPS server is shared with ("antigravity", "opencode", "muse"). */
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
  /**
   * Limit of one tool call in milliseconds, 1000 to 3600000 (default 300000).
   * Progress reports of the server restart it, up to one hour in total.
   */
  timeoutMs?: number;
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

export const KNOWN_PROVIDERS = new Set<ProviderKind>(PROVIDER_ALIASES);

export const KNOWN_SANDBOX_MODES: Set<SandboxMode> = new Set([
  "off",
  "workspace-write",
  "read-only",
]);
