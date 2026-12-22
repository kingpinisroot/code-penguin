import { hookId } from "./runtime/capabilities.js";
import { runtimeLink } from "./sessions/index.js";
import { SubagentTranscriptStore, type SubagentTranscript } from "./subagents/transcript.js";
// Code Penguin: command-line interface.
//
// The CLI is intentionally thin: it loads layered configuration, constructs the
// security/runtime objects, and delegates the agent loop to src/core/loop.ts.
// All commands are usable without TTY; write approval is opt-in in headless mode.
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { discoverCodexSkills } from "./skills/codex.js";
import { readSkillActivation } from "./skills/activation.js";
import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { constants as fsConstants } from "node:fs";
import { createInterface } from "node:readline/promises";

import { VERSION } from "./version.js";
import {
  DEFAULT_CONFIG,
  getConfigValue,
  loadConfig,
  readUserSettings,
  readProjectSettings,
  saveUserConfig,
  withUserConfigLock,
  setConfigValue,
  untrustedProjectSettings,
  type PenguinConfig,
  type SandboxMode,
  type SkillConfig,
} from "./config/index.js";
import { runAgentLoop, runStandaloneTool, type CompactionInfo, type LoopResult, type PriorCompaction, type ResponseMetadata } from "./core/loop.js";
import { compactedMessages, compactionBoundary, COMPACTION_SUMMARY_LIMIT, type CompactionBoundary } from "./sessions/threads.js";
import { resolveTelemetry, telemetryRequested } from "./telemetry/otel.js";
import { DEFAULT_REPO_MAP_TOKENS, MAX_REPO_MAP_TOKENS } from "./context/repomap.js";
import {
  configuredTarget,
  createProviderRoute,
  type LlmProvider,
  type ProviderSpec,
} from "./llm/registry.js";
import { isValidMaxTokens, MAX_OUTPUT_TOKENS_LIMIT, type ChatMessage, type ProviderStatus, type ProviderToolCall } from "./llm/provider.js";
import { isContextLimitError } from "./llm/errors.js";
import type { ReasoningMode } from "./llm/reasoning.js";
import type { ProviderTarget } from "./llm/routing.js";
import { PermissionEngine } from "./permissions/engine.js";
import type { PermissionRule } from "./permissions/index.js";
import { readRuntimeSettings } from "./runtime/settings.js";
import { createRuntimeSandbox, type SandboxManager } from "./sandbox/manager.js";
import { HookManager } from "./hooks/manager.js";
import { HOOK_EVENTS, type HookDef, type HookEvent } from "./hooks/index.js";
import { MemoryFileManager } from "./memory/filesystem.js";
import {
  appendResponseVariant,
  appendSessionEvent,
  chatSettings,
  runtimeMessages,
  createSession,
  deleteSession,
  exportSessionMarkdown,
  listSessions,
  loadSession,
  messagesFromEvents,
  redactSecretsInString,
  type Session,
  type SessionEvent,
} from "./sessions/index.js";
import {
  createCheckpointStore,
  type CheckpointMeta,
} from "./checkpoints/index.js";
import { McpManager, type McpResource } from "./mcp/client.js";
import type { McpServerDef } from "./mcp/index.js";
import { NullUI, type Ui } from "./ui/index.js";
import { TTYUI } from "./ui/tty.js";
import { sanitizeTerminalText } from "./ui/terminalText.js";
import type { ToolApprover, PermissionMode } from "./core/loop.js";
import { SubagentManager } from "./subagents/manager.js";
import { DEFAULT_SUBAGENTS } from "./subagents/index.js";
import { TOOL_REGISTRY } from "./tools/index.js";
import type { AgentSource, SourceReference } from "./sources.js";
import { activePluginComponents, PluginRegistry } from "./plugins/index.js";
import { expandSkillArguments } from "./plugins/markdown.js";
import { activateProject, importDesktopProjects, loadProjectRegistry, projectNameForWorkspace, updateProjectRegistry } from "./projects/index.js";
import { runApplicationHost } from "./application/host.js";
import { CHANGE_LIMITS, withoutPatches, type ChangeArtifact } from "./core/changes.js";

/* -------------------------------------------------------------------------- */
/* Arguments                                                                   */
/* -------------------------------------------------------------------------- */

export interface ParsedArgs {
  command: string;
  args: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "json",
  "yes",
  "yolo",
  "no-tty",
  "print",
  "force",
  "verbose",
  "no-session",
  "no-checkpoint",
  "checkpoint",
  "continue",
  "all",
  "quiet",
  "trust-project",
  "repo-map",
  "no-repo-map",
]);

const SHORT_FLAGS: Record<string, string> = {
  h: "help",
  V: "version",
  y: "yes",
  C: "cwd",
  m: "message",
};

function normalizeFlag(name: string): string {
  return SHORT_FLAGS[name] ?? name;
}

/**
 * Parse a command line without guessing at unknown switches. A boolean flag
 * never consumes the next token, which makes `penguin --yes run ...` safe.
 * Unknown `--flag` tokens are boolean; unknown `--flag=value` tokens carry a
 * value. This keeps future flags forward-compatible without breaking prompts.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const args: string[] = [];
  let command: string | undefined;

  const addFlag = (rawName: string, value: string | boolean): void => {
    const name = normalizeFlag(rawName);
    if (name === "yolo" && value === true) {
      flags.yes = true;
      return;
    }
    flags[name] = value;
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      args.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith("-") && token !== "-") {
      const isLong = token.startsWith("--");
      const body = token.slice(isLong ? 2 : 1);
      if (!body) continue;
      const equals = body.indexOf("=");
      if (equals >= 0) {
        addFlag(body.slice(0, equals), body.slice(equals + 1));
        continue;
      }
      if (!isLong && body.length > 1) {
        // Support only single-letter short flags; a grouped form such as -yC is
        // ambiguous and rejected rather than silently treated as a flag name.
        throw new Error(`unknown short option: -${body}`);
      }
      const name = normalizeFlag(body);
      if (BOOLEAN_FLAGS.has(name)) {
        addFlag(name, true);
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !(next.startsWith("-") && !/^-\d/.test(next))) {
        addFlag(name, next);
        i++;
      } else {
        addFlag(name, true);
      }
      continue;
    }

    if (command === undefined) command = token;
    else args.push(token);
  }

  return { command: command ?? "", args, flags };
}

type CliOutput = NodeJS.WritableStream & { isTTY?: boolean };
type CliInput = NodeJS.ReadableStream & { isTTY?: boolean };

export interface MainOptions {
  argv?: string[];
  stdin?: CliInput;
  stdout?: CliOutput;
  stderr?: CliOutput;
  cwd?: string;
  env?: Record<string, string | undefined>;
  penguinHome?: string;
  desktop?: {
    capabilityIds?: ReadonlySet<string>;
    ui?: Ui;
    approveTool?: ToolApprover;
    signal?: AbortSignal;
    onSession?: (id: string) => void | Promise<void>;
    onMessage?: (message: { event: SessionEvent; eventIndex: number; hasPreviousUser: boolean; turn?: number }) => void;
    onAssistantStart?: (turn: number) => void;
    onReasoning?: (turn: number, text: string) => void;
    /** Readable reasoning as appended deltas; preferred over cumulative onReasoning snapshots. */
    onReasoningDelta?: (turn: number, delta: string) => void;
    onVariant?: (eventIndex: number) => void;
    onPreviewMessage?: (event: SessionEvent, turn: number) => void;
    command?: SessionEvent["command"];
    /** Arguments typed after a skill's slash command; expanded into $ARGUMENTS. */
    commandArgs?: string;
    agents?: string[];
    tool?: ProviderToolCall;
    listTools?: boolean;
    mcpProbe?: string;
    onMcpConnection?: (name: string, status: "connected" | "unavailable" | "blocked") => void;
    onMcpResources?: (name: string, result: { resources: Array<Omit<McpResource, "uri">>; truncated: boolean }) => void;
    continueSession?: boolean;
    reasoning?: ReasoningMode;
    requireReasoningEffort?: boolean;
    /** Context window saved or discovered for the chosen model, in tokens. */
    contextWindow?: number;
    persistReasoning?: boolean;
    /** The chat's explicitly chosen model, saved on the session when it changes. */
    persistModel?: { provider: string; model: string };
    /** Desktop permission preset to record on this chat. */
    permissionPreset?: "read-only" | "workspace-write" | "full-access" | "custom";
    initialTool?: ProviderToolCall;
    regenerateAt?: number;
    onDelta?: (content: string, turn: number) => void;
    onStatus?: (status: ProviderStatus) => void;
    onResponse?: (metadata: ResponseMetadata) => void | Promise<void>;
    providerName?: string;
    projectId?: string;
    memoryDirectory?: string;
    provider?: ProviderSpec;
    providerTarget?: ProviderTarget;
    fallbackTargets?: ProviderTarget[];
    sources?: AgentSource[];
    messageAttachments?: SourceReference[];
    overrides?: Partial<PenguinConfig>;
    /** The workbench browser bound to this run (Electron desktop only). */
    browser?: import("./browser/agent.js").BrowserToolHost;
    /** Desktop-supplied tools for this run (artifacts, memory drafts). */
    hostTools?: import("./core/loop.js").HostToolProvider;
    /** Queued guidance for this run; delivered at model-turn boundaries. */
    guidance?: import("./core/guidance.js").GuidanceSource;
    /** Background delegated tasks whose results the run delivers (src/desktop/orchestrator.ts). */
    background?: import("./core/guidance.js").BackgroundSource;
    /** Lets the desktop stop one `task` helper of this run. */
    subagentControls?: import("./subagents/control.js").SubagentControls;
    /** True once the user asked to pause this run at the next safe boundary. */
    pauseRequested?: () => boolean;
  };
}

interface Ctx {
  argv: string[];
  command: string;
  args: string[];
  flags: Record<string, string | boolean>;
  stdin: CliInput;
  stdout: CliOutput;
  stderr: CliOutput;
  workspace: string;
  penguinHome: string;
  env: Record<string, string | undefined>;
  trustWarned?: boolean;
  desktop?: MainOptions["desktop"];
}

function stringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

/** The explicit `--max-tokens` value: a whole number of tokens in 1..MAX_OUTPUT_TOKENS_LIMIT. */
function maxTokensFlag(flags: Record<string, string | boolean>): number | undefined {
  const raw = flags["max-tokens"];
  if (raw === undefined) return undefined;
  const text = typeof raw === "string" ? raw.trim() : "";
  const value = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!isValidMaxTokens(value)) throw new Error(`--max-tokens must be an integer between 1 and ${MAX_OUTPUT_TOKENS_LIMIT}`);
  return value;
}

function boolFlag(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  return names.some((name) => flags[name] === true);
}

function write(stream: CliOutput, text: string): void {
  // Text written to a terminal may include model, tool or workspace content;
  // pipes and files receive it unchanged.
  stream.write(stream.isTTY ? sanitizeTerminalText(text) : text);
}

function line(stream: CliOutput, text = ""): void {
  write(stream, text + "\n");
}

function expandHome(value: string, env: Record<string, string | undefined> = process.env): string {
  const home = env.HOME || homedir();
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

export function workspaceFromFlags(
  flags: Record<string, string | boolean>,
  cwd = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): string {
  const value = stringFlag(flags, "cwd");
  return path.resolve(value ? expandHome(value, env) : cwd);
}

export function penguinHomeFromEnv(env: Record<string, string | undefined> = process.env): string {
  return path.resolve(
    env.PENGUIN_HOME ? expandHome(env.PENGUIN_HOME, env) : path.join(env.HOME || homedir(), ".penguin"),
  );
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function jsonLine(stream: CliOutput, value: unknown): void {
  write(stream, JSON.stringify(value) + "\n");
}

function parseIntegerFlag(
  flags: Record<string, string | boolean>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = stringFlag(flags, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`--${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Help                                                                        */
/* -------------------------------------------------------------------------- */

export const HELP_TEXT = [
  "Code Penguin - an installable agent harness for Linux",
  "",
  "Usage: penguin <command> [options] [prompt]",
  "",
  "Commands:",
  "  run [prompt]        Run an agent session (interactive when prompt is omitted)",
  "  plan [prompt]       Read-only planning mode; never edits files",
  "  resume <session>    Continue a saved session",
  "  init                Create project settings and a PENGUIN.md memory file",
  "  doctor              Check platform, tools, config and provider readiness",
  "  session <cmd>       list | show | export | delete | resume",
  "  config <cmd>        show | get <key> | set <key> <value> | path",
  "  mcp <cmd>           list | tools | call | test",
  "  checkpoint <cmd>    list | create | rewind",
  "  tui                 Open the full-screen terminal interface (requires Bun)",
  "  version             Print the Code Penguin version",
  "",
  "Run options:",
  "  -C, --cwd <dir>             Workspace directory",
  "  --provider <name>           openai-compatible, openai, deepseek, anthropic, ollama",
  "  --model <name>              Model name",
  "  --base-url <url>            OpenAI-compatible/Anthropic endpoint",
  "  --permission-mode <mode>    default | plan | accept-edits | bypass",
  "  --sandbox <mode>            off | read-only | workspace-write",
  "  --max-turns <n>             Maximum model requests per run (1-500; default: unlimited)",
  "  --auto-continue <n>         Continue automatically up to n times at the turn limit (0-10, default 0)",
  "  --max-tokens <n>            Completion budget per model request (1-1000000; default: model.maxTokens, else provider default)",
  "  --allowed-tools <list>      Comma-separated tool allowlist",
  "  --file <path>               Read the prompt from a file",
  "  --profile <name>            Named configuration profile",
  "  --session <id>              Resume this session",
  "  --continue                  Resume the latest session in this workspace",
  "  --no-session                Do not persist this conversation",
  "  --repo-map[=TOKENS]         Add a ranked repository map to the prompt (default 1024 tokens)",
  "  --no-repo-map               Disable the repository map even when configured",
  "  --checkpoint                Capture a workspace checkpoint before running",
  "  --json                      Print one machine-readable result object",
  "  --yes, -y, --yolo           Approve otherwise ask-gated tools (dangerous commands stay denied)",
  "  --trust-project             Trust project hooks, MCP servers, permissions, sandbox and provider routing",
  "  --no-tty                    Disable interactive prompts and terminal UI",
  "  -m, --message <text>        Add prompt text",
  "",
  "Environment:",
  "  PENGUIN_HOME                State directory (default ~/.penguin)",
  "  PENGUIN_API_KEY             Default API key env var",
  "  PENGUIN_TRUST_PROJECT=1     Same as --trust-project (only for repositories you trust)",
  "  PENGUIN_LOG=debug           Show stack traces on unexpected errors",
  "",
].join("\n");

/* -------------------------------------------------------------------------- */
/* Config/runtime construction                                                 */
/* -------------------------------------------------------------------------- */

function trustsProject(ctx: Ctx) {
  return boolFlag(ctx.flags, "trust-project") || /^(?:1|true|yes)$/i.test(ctx.env.PENGUIN_TRUST_PROJECT ?? "");
}

async function readConfig(ctx: Ctx): Promise<PenguinConfig> {
  const trustProject = trustsProject(ctx);
  const config = await loadConfig({
    workspace: ctx.workspace,
    penguinHome: ctx.penguinHome,
    profile: stringFlag(ctx.flags, "profile"),
    trustProject,
    overrides: ctx.desktop?.overrides,
    env: ctx.env,
  });
  if (!trustProject && !ctx.trustWarned) {
    ctx.trustWarned = true;
    try {
      const raw = await readProjectSettings(ctx.workspace);
      const parsed = raw ? JSON.parse(raw) as Partial<PenguinConfig> : {};
      const ignored = untrustedProjectSettings(parsed);
      if (ignored.length > 0) {
        line(
          ctx.stderr,
          `warning: ignored security-sensitive project settings (${ignored.join(", ")}); ` +
            "use --trust-project only after reviewing this repository",
        );
      }
    } catch {
      // Missing/malformed project files are handled by loadConfig.
    }
  }
  const ids = ctx.desktop?.capabilityIds;
  if (ids) {
    config.hooks = config.hooks?.filter((hook) => ids.has(hookId(hook)));
    config.skills = config.skills?.filter((skill) => ids.has(`skill:${skill.id}`));
    config.mcpServers = Object.fromEntries(Object.entries(config.mcpServers ?? {}).filter(([name]) => ids.has(`mcp:${name}`)));
  }
  return config;
}

function providerSpec(
  ctx: Ctx,
  config: PenguinConfig,
): ProviderSpec {
  const configuredProvider = config.model?.provider;
  const provider = (stringFlag(ctx.flags, "provider") ??
    configuredProvider ??
    DEFAULT_CONFIG.model?.provider) as ProviderSpec["provider"];
  // A provider override must not silently inherit the configured provider's
  // endpoint, API-key variable, or model name.
  const sameProvider = provider === configuredProvider;
  if (sameProvider && stringFlag(ctx.flags, "profile")?.startsWith("code-penguin-connect-") &&
      config.model?.apiKeyEnv && !ctx.env[config.model.apiKeyEnv]?.trim()) {
    throw new Error(`Set ${config.model.apiKeyEnv} before using this provider connection.`);
  }
  return {
    provider,
    baseUrl: stringFlag(ctx.flags, "base-url") ?? (sameProvider ? config.model?.baseUrl : undefined),
    model:
      stringFlag(ctx.flags, "model") ??
      (sameProvider ? config.model?.name : undefined),
    name: sameProvider ? config.model?.name : undefined,
    apiKeyEnv: sameProvider ? config.model?.apiKeyEnv : undefined,
    timeoutMs: sameProvider ? config.model?.timeoutMs : undefined,
    maxTokens: maxTokensFlag(ctx.flags) ?? (sameProvider ? config.model?.maxTokens : undefined),
  };
}

interface PreparedProvider {
  provider: LlmProvider;
  model: string;
}

async function prepareProvider(ctx: Ctx, config: PenguinConfig): Promise<PreparedProvider> {
  const env = ctx.env as NodeJS.ProcessEnv;
  return createProviderRoute(ctx.desktop?.providerTarget ?? configuredTarget(ctx.desktop?.provider ?? providerSpec(ctx, config), env),
    ctx.desktop?.fallbackTargets ?? (config.model?.fallbacks ?? []).map((target) => configuredTarget(target, env)));
}

function permissionMode(ctx: Ctx, config: PenguinConfig): PermissionMode {
  const value =
    stringFlag(ctx.flags, "permission-mode") ??
    stringFlag(ctx.flags, "mode") ??
    config.permissions?.mode ??
    "default";
  if (!["default", "plan", "accept-edits", "bypass"].includes(value)) {
    throw new Error(`unknown permission mode: ${value}`);
  }
  return value as PermissionMode;
}

function sandboxMode(ctx: Ctx, config: PenguinConfig): SandboxMode {
  const value =
    stringFlag(ctx.flags, "sandbox") ??
    stringFlag(ctx.flags, "sandbox-mode") ??
    config.sandbox?.mode ??
    "workspace-write";
  if (!["off", "read-only", "workspace-write"].includes(value)) {
    throw new Error(`unknown sandbox mode: ${value}`);
  }
  return value as SandboxMode;
}

interface RuntimeSecurity {
  permissions: PermissionEngine;
  sandbox: SandboxManager;
  hooks: HookManager;
  memory: MemoryFileManager;
  mode: PermissionMode;
  sandboxMode: SandboxMode;
}

async function buildSecurity(
  ctx: Ctx,
  config: PenguinConfig,
  forcedMode?: PermissionMode,
  pluginHooks: HookDef[] = [],
  pluginRoots: readonly string[] = [],
): Promise<RuntimeSecurity> {
  const mode = forcedMode ?? permissionMode(ctx, config);
  const rules = (config.permissions?.rules ?? []) as PermissionRule[];
  const permissions = new PermissionEngine(rules, config.permissions?.default ?? "ask", ctx.env as NodeJS.ProcessEnv);
  // Active plugin directories are readable (never writable) so plugin agents,
  // hooks and MCP servers can reach their own files.
  const sandbox = createRuntimeSandbox(config.sandbox, ctx.workspace, ctx.penguinHome, mode === "plan", sandboxMode(ctx, config),
    pluginRoots);
  const hooks = new HookManager({ env: sandbox.sanitizeEnv(ctx.env as NodeJS.ProcessEnv), sandbox, workspace: ctx.workspace });
  const validEvents = new Set<HookEvent>(HOOK_EVENTS);
  await hooks.loadHooks(
    [...(config.hooks ?? []), ...pluginHooks]
      .filter((hook) => validEvents.has(hook.event as HookEvent))
      .map((hook) => ({ ...hook, event: hook.event as HookEvent })),
  );
  return {
    permissions,
    sandbox,
    hooks,
    memory: new MemoryFileManager(ctx.desktop?.memoryDirectory),
    mode,
    sandboxMode: sandbox.getMode(),
  };
}

function mcpDefs(config: PenguinConfig): Record<string, McpServerDef> {
  const defs: Record<string, McpServerDef> = {};
  for (const [name, entry] of Object.entries(config.mcpServers ?? {})) {
    defs[name] = { ...entry, name };
  }
  return defs;
}

async function connectConfiguredMcp(
  ctx: Ctx,
  config: PenguinConfig,
  sandbox: SandboxManager,
  signal?: AbortSignal,
  pluginServers: Record<string, McpServerDef> = {},
): Promise<McpManager | undefined> {
  // Plugin servers are namespaced (plugin-<id>-<name>); configured servers win on a clash.
  const defs = { ...pluginServers, ...mcpDefs(config) };
  if (ctx.desktop?.listTools && ctx.desktop.mcpProbe) {
    for (const name of Object.keys(defs)) if (name !== ctx.desktop.mcpProbe) delete defs[name];
  }
  if (!Object.values(defs).some((entry) => !entry.disabled)) return undefined;
  if (!sandbox.permitsExternalMcp()) {
    if (ctx.desktop?.listTools) {
      for (const [name, server] of Object.entries(defs)) if (!server.disabled) ctx.desktop.onMcpConnection?.(name, "blocked");
    }
    const detail = "MCP tools are disabled by the active sandbox policy.";
    if (ctx.desktop?.ui) await ctx.desktop.ui.onEvent({ type: "log", data: detail });
    else line(ctx.stderr, detail);
    return undefined;
  }
  const manager = new McpManager();
  const result = await manager.connectAll(defs, { env: sandbox.sanitizeEnv(ctx.env as NodeJS.ProcessEnv), sandbox, signal });
  if (ctx.desktop?.listTools) {
    for (const name of result.connected) ctx.desktop.onMcpConnection?.(name, "connected");
    for (const { server } of result.errors) ctx.desktop.onMcpConnection?.(server, "unavailable");
  }
  if (ctx.desktop?.ui) {
    for (const failure of result.errors) {
      await ctx.desktop.ui.onEvent({ type: "log", data: `MCP unavailable: ${failure.server}: ${failure.error}` });
    }
  }
  // Keep the run-scoped supervisor even when every initial handshake failed.
  // A later model turn can discover a recovered server. The run owns closeAll.
  if (!boolFlag(ctx.flags, "quiet") && !boolFlag(ctx.flags, "json")) {
    if (result.connected.length) line(ctx.stderr, `MCP connected: ${result.connected.join(", ")}`);
    for (const failure of result.errors) {
      line(ctx.stderr, `MCP unavailable: ${failure.server}: ${failure.error}`);
    }
  }
  return manager;
}

function makeUi(ctx: Ctx): Ui {
  if (boolFlag(ctx.flags, "json") || boolFlag(ctx.flags, "no-tty")) return new NullUI();
  if (!ctx.stdout.isTTY && !ctx.stderr.isTTY) return new NullUI();
  return new TTYUI(ctx.stdout, ctx.stderr);
}

async function askLine(ctx: Ctx, prompt: string, target: CliOutput = ctx.stdout): Promise<string> {
  const rl = createInterface({
    input: ctx.stdin,
    output: target,
    terminal: Boolean(ctx.stdin.isTTY && target.isTTY),
  });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
}

function makeApprover(
  ctx: Ctx,
  security: RuntimeSecurity,
): ToolApprover | undefined {
  const interactive = ctx.stdin.isTTY && !boolFlag(ctx.flags, "json") && !boolFlag(ctx.flags, "no-tty");
  const prompt: ToolApprover = async (request) => {
    const preview = JSON.stringify(request.args);
    line(ctx.stderr, "");
    line(ctx.stderr, `Approve ${request.tool}?`);
    line(ctx.stderr, preview.length > 500 ? preview.slice(0, 500) + "..." : preview);
    const answer = await askLine(ctx, "  [y/N] ", ctx.stderr);
    return /^y(es)?$/i.test(answer.trim());
  };
  if (boolFlag(ctx.flags, "yes") || security.mode === "bypass") {
    // A tool that asks every time is never approved by --yes or bypass: without a terminal it does not run.
    return async (request) => request.always ? Boolean(interactive) && prompt(request) : true;
  }
  return interactive ? prompt : undefined;
}

/* -------------------------------------------------------------------------- */
/* Sessions                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Convert persisted messages into provider-safe history. Tool call IDs were
 * not part of the original session schema, so deterministic synthetic IDs are
 * assigned in call order. An interrupted tool batch keeps its assistant call
 * and receives an explicit "interrupted" result for every missing call: the
 * model must know that a side effect may already have happened instead of
 * silently replaying it.
 */
export function sessionHistory(messages: ReadonlyArray<{
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
  tool_call_id?: string;
  attachments?: SourceReference[];
  reasoning?: string;
}>): ChatMessage[] {
  const result: ChatMessage[] = [];
  let pending: Array<{ sourceId?: string; id: string }> = [];
  let groupStart = -1;

  const closeIncomplete = (): void => {
    if (pending.length === 0 || groupStart < 0) return;
    for (const call of pending) {
      result.push({
        role: "tool",
        toolCallId: call.id,
        content: JSON.stringify({
          error: "interrupted before the result was saved; the tool may already have run",
          interrupted: true,
          guidance: "Verify the workspace before repeating this call. Do not assume it had no effect.",
        }),
      });
    }
    pending = [];
    groupStart = -1;
  };

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "assistant") {
      closeIncomplete();
      const calls = (message.tool_calls ?? []).map((call, index) => ({
        id: `history-${result.length}-${index}`,
        name: call.name,
        args: call.args ?? {},
      }));
      groupStart = result.length;
      pending = calls.map((call, index) => ({ id: call.id, sourceId: message.tool_calls?.[index]?.id }));
      result.push({
        role: "assistant",
        content: message.content,
        toolCalls: calls.length > 0 ? calls : undefined,
        ...(typeof message.reasoning === "string" && message.reasoning ? { reasoning: message.reasoning } : {}),
      });
      continue;
    }
    if (message.role === "tool") {
      const index = pending.findIndex(({ sourceId }) => sourceId && sourceId === message.tool_call_id);
      const match = index >= 0 ? index : pending.findIndex(({ sourceId }) => !sourceId);
      if (match < 0) continue;
      const [{ id }] = pending.splice(match, 1);
      result.push({
        role: "tool",
        content: message.content,
        toolCallId: id,
      });
      continue;
    }
    if (message.role === "user") {
      closeIncomplete();
      result.push({ role: "user", content: message.content, ...(message.attachments?.length ? { attachments: message.attachments } : {}) });
    }
  }
  closeIncomplete();
  return result;
}

/**
 * Repository map for a run: `--repo-map[=tokens]` enables it, `--no-repo-map`
 * disables it, otherwise `context.repoMap.enabled` decides (default off).
 */
function repoMapOption(ctx: Ctx, config: PenguinConfig): { tokenBudget: number; exclude?: string[] } | undefined {
  if (boolFlag(ctx.flags, "no-repo-map")) return undefined;
  const flag = ctx.flags["repo-map"];
  const configured = config.context?.repoMap;
  if (flag === undefined && configured?.enabled !== true) return undefined;
  let tokenBudget = configured?.tokenBudget ?? DEFAULT_REPO_MAP_TOKENS;
  if (typeof flag === "string") {
    tokenBudget = Number(flag);
    if (!Number.isInteger(tokenBudget) || tokenBudget < 64 || tokenBudget > MAX_REPO_MAP_TOKENS) {
      throw new Error(`--repo-map must be a token budget between 64 and ${MAX_REPO_MAP_TOKENS}`);
    }
  }
  return { tokenBudget, ...(configured?.exclude ? { exclude: configured.exclude } : {}) };
}

interface SessionContext {
  session: Session | undefined;
  history: ChatMessage[];
  /** An idle/manual compaction boundary applied to `history`. */
  priorCompaction?: PriorCompaction;
}

async function latestSession(ctx: Ctx): Promise<string | undefined> {
  const sessions = await listSessions({
    penguinHome: ctx.penguinHome,
    workspace: ctx.workspace,
  });
  return sessions[0]?.id;
}

async function resolveSession(
  ctx: Ctx,
  providerModel: string,
  prompt: string,
): Promise<SessionContext> {
  if (boolFlag(ctx.flags, "no-session")) return { session: undefined, history: [] };

  let id = stringFlag(ctx.flags, "session") ?? stringFlag(ctx.flags, "resume");
  if (boolFlag(ctx.flags, "continue") && !id) id = await latestSession(ctx);
  if (id && id !== "new") {
    const session = await loadSession({
      id,
      penguinHome: ctx.penguinHome,
    });
    if ((runtimeLink(session.events)?.runtime ?? "penguin") !== "penguin") throw new Error("Continue this external runtime chat from the desktop app.");
    if (session.workspace !== ctx.workspace && !ctx.desktop) {
      throw new Error(
        `Session ${session.id} belongs to ${session.workspace}; use --cwd ${session.workspace} to resume it`,
      );
    }
    const compacted = compactedMessages(messagesFromEvents, session.events, runtimeLink(session.events)?.startEventIndex ?? 0,
      ctx.desktop?.regenerateAt);
    return compacted.prior
      ? { session, history: sessionHistory(compacted.messages), priorCompaction: compacted.prior }
      : { session, history: sessionHistory(runtimeMessages(session.events, ctx.desktop?.regenerateAt)) };
  }

  const session = await createSession({
    workspace: ctx.workspace,
    model: providerModel,
    penguinHome: ctx.penguinHome,
    title: (prompt || ctx.desktop?.messageAttachments?.[0]?.name || "Code Penguin session").slice(0, 80),
    projectId: ctx.desktop?.projectId,
  });
  return { session, history: [] };
}

/**
 * Fit a change artifact into the session: patches are dropped (the file list
 * kept) when the session file nears its size limit or the event would exceed
 * the per-event limit.
 */
async function boundedChanges(file: string, event: Omit<SessionEvent, "timestamp">, changes: ChangeArtifact): Promise<ChangeArtifact> {
  const sessionBytes = await fsPromises.stat(file).then((info) => info.size, () => 0);
  if (sessionBytes + Buffer.byteLength(JSON.stringify(changes)) > CHANGE_LIMITS.sessionSoftLimitBytes) {
    return withoutPatches(changes, "session_limit");
  }
  // Leave headroom under the 64 KiB session event limit for the timestamp and redaction markers.
  if (Buffer.byteLength(JSON.stringify({ ...event, changes })) > 60 * 1024) return withoutPatches(changes, "call_limit");
  return changes;
}

function sessionEventFor(message: ChatMessage): Omit<SessionEvent, "timestamp"> {
  if (message.role === "assistant") {
    return {
      type: "assistant",
      role: "assistant",
      content: message.content,
      tool_calls: message.toolCalls?.map((call) => ({ id: call.id, name: call.name, args: call.args })),
    };
  }
  if (message.role === "tool") {
    return {
      type: "tool",
      role: "tool",
      content: message.content,
      tool_call_id: message.toolCallId,
    };
  }
  return {
    type: "user",
    role: "user",
    content: message.content,
    ...(message.attachments?.length ? { attachments: [...message.attachments] } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Run                                                                         */
/* -------------------------------------------------------------------------- */

interface RunOptions {
  planOnly?: boolean;
}

function collectPrompt(ctx: Ctx): string {
  const file = stringFlag(ctx.flags, "file") ?? stringFlag(ctx.flags, "prompt-file");
  if (file) {
    const resolved = path.resolve(ctx.workspace, expandHome(file));
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
      throw new Error(`Prompt file must be a regular file smaller than 2 MiB: ${file}`);
    }
    return fs.readFileSync(resolved, "utf8");
  }
  const message = stringFlag(ctx.flags, "message");
  const positional = ctx.args.join(" ").trim();
  if (message && positional) return `${message}\n\n${positional}`;
  return (message ?? positional).trim();
}

async function readStdinPrompt(ctx: Ctx): Promise<string> {
  let data = "";
  for await (const chunk of ctx.stdin) {
    data += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    if (data.length > 4 * 1024 * 1024) throw new Error("stdin prompt is larger than 4 MiB");
  }
  return data.trim();
}

function resultExitCode(result: LoopResult): number {
  if (result.stopReason === "aborted") return 130;
  if (result.stopReason === "max-turns" || result.stopReason === "truncated" || result.stopReason === "loop-guard") return 1;
  // A safe pause is a clean stop that /continue resumes.
  return 0;
}

function printRunResult(
  ctx: Ctx,
  result: LoopResult,
  model: string,
  session: Session | undefined,
): void {
  if (boolFlag(ctx.flags, "json")) {
    jsonLine(ctx.stdout, {
      type: "result",
      success: result.stopReason === "complete",
      content: result.finalContent,
      model: result.requestedModel ?? model,
      provider: result.providerId,
      providerName: result.providerName ?? ctx.desktop?.providerName ?? result.providerId,
      actualModel: result.actualModel,
      modelSource: result.modelSource,
      sessionId: session?.id,
      turns: result.turns,
      usage: result.usage,
      usageDetails: result.usageDetails,
      contextWindow: result.contextWindow,
      contextUsage: {
        promptTokens: result.contextTokens,
        promptTokensSource: result.contextTokensSource,
        windowTokens: result.contextWindow,
      },
      finishReason: result.finishReason,
      truncated: result.truncated,
      durationMs: result.durationMs,
      firstTokenMs: result.firstTokenMs,
      runTiming: result.timing,
      stopReason: result.stopReason,
      ...(result.stopReason === "paused" ? { paused: true } : {}),
      turnLimit: result.turnLimit,
      recovery: result.recovery,
    });
    return;
  }
  if (result.finalContent) line(ctx.stdout, result.finalContent);
  if (session) line(ctx.stderr, `session: ${session.id}`);
  if (result.stopReason === "max-turns") {
    line(ctx.stderr, `stopped after the ${result.turns}-turn limit`);
  } else if (result.stopReason === "truncated") {
    line(ctx.stderr, `response truncated by the model output limit (${result.finishReason ?? "unknown"})`);
  } else if (result.stopReason === "aborted") {
    line(ctx.stderr, "aborted");
  } else if (result.stopReason === "paused") {
    line(ctx.stderr, "paused at a safe boundary; continue the session to resume");
  } else if (result.stopReason === "loop-guard") {
    line(ctx.stderr, "stopped after repeated identical failing tool calls");
  }
}

async function runtimePlugins(ctx: Ctx) {
  const plugins = await new PluginRegistry(ctx.penguinHome).list();
  const ids = ctx.desktop?.capabilityIds;
  const components = activePluginComponents(ids ? plugins.filter(({ id }) => ids.has(`plugin:${id}`)) : plugins);
  // Each plugin hook has its own switch, below the plugin's.
  return ids ? { ...components, hooks: components.hooks.filter((hook) => ids.has(hookId(hook))) } : components;
}

async function runCommand(ctx: Ctx, options: RunOptions = {}): Promise<number> {
  const config = await readConfig(ctx);
  if (ctx.desktop?.tool || ctx.desktop?.listTools) {
    return desktopToolCommand(ctx, config);
  }
  const prepared = await prepareProvider(ctx, config);
  const runtime = readRuntimeSettings(config.agent, config.projectContext);
  const plugins = await runtimePlugins(ctx);
  const security = await buildSecurity(
    ctx,
    config,
    options.planOnly ? "plan" : undefined,
    plugins.hooks,
    plugins.pluginRoots,
  );

  let prompt = collectPrompt(ctx);
  const messageAttachments = ctx.desktop?.messageAttachments;
  const hasInput = () => Boolean(prompt || messageAttachments?.length || ctx.desktop?.continueSession);
  if (!hasInput() && !ctx.stdin.isTTY) prompt = await readStdinPrompt(ctx);
  if (boolFlag(ctx.flags, "json") && !hasInput()) {
    throw new Error("--json requires a prompt (interactive mode cannot emit one JSON result)");
  }
  if (!hasInput() && !ctx.stdin.isTTY) {
    throw new Error("no prompt supplied (pass a prompt or pipe one on stdin)");
  }

  const sessionCtx = await resolveSession(ctx, prepared.model, prompt);
  const savedChat = chatSettings(sessionCtx.session?.events ?? []);
  if (sessionCtx.session) {
    await ctx.desktop?.onSession?.(sessionCtx.session.id);
    const reasoning = ctx.desktop?.reasoning;
    const preset = ctx.desktop?.permissionPreset;
    const persistModel = ctx.desktop?.persistModel;
    const chatSettingsUpdate = {
      ...(persistModel && (persistModel.provider !== savedChat.model?.provider || persistModel.model !== savedChat.model?.model)
        ? { model: { provider: persistModel.provider, model: persistModel.model } } : {}),
      ...(ctx.desktop?.persistReasoning && reasoning && reasoning !== savedChat.reasoning ? { reasoning } : {}),
      ...(preset && preset !== savedChat.permissionPreset ? { permissionPreset: preset } : {}),
    };
    if (Object.keys(chatSettingsUpdate).length) {
      await appendSessionEvent(sessionCtx.session, { type: "meta", chatSettings: chatSettingsUpdate });
    }
  }
  // No turn limit unless --max-turns or penguin.json "maxTurns" sets one.
  let maxTurns: number | undefined = config.maxTurns;
  if (ctx.flags["max-turns"] !== undefined) {
    if (typeof ctx.flags["max-turns"] !== "string") {
      throw new Error("--max-turns must be an integer between 1 and 500");
    }
    maxTurns = parseIntegerFlag(ctx.flags, "max-turns", 0, 1, 500);
  }
  const autoContinue = parseIntegerFlag(ctx.flags, "auto-continue", config.autoContinue ?? 0, 0, 10);
  // An explicit flag applies to every route; configured budgets travel with their provider targets.
  const maxTokens = maxTokensFlag(ctx.flags);
  const temperature = stringFlag(ctx.flags, "temperature")
    ? Number(stringFlag(ctx.flags, "temperature"))
    : config.model?.temperature;
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new Error("--temperature must be between 0 and 2");
  }
  const allowedTools = stringFlag(ctx.flags, "allowed-tools")
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const ui = ctx.desktop?.ui ?? makeUi(ctx);
  const approver = ctx.desktop?.approveTool ?? makeApprover(ctx, security);
  const subagents = options.planOnly ? undefined : new SubagentManager();
  const defs = [...DEFAULT_SUBAGENTS, ...plugins.agents].filter((def) => ctx.desktop?.agents?.includes(def.name) ?? true);
  const controller = new AbortController();
  const signal = ctx.desktop?.signal ?? controller.signal;
  const onSigint = (): void => controller.abort();
  if (!ctx.desktop) process.on("SIGINT", onSigint);

  let history = sessionCtx.history;
  let checkpoint: CheckpointMeta | undefined;
  let mcp: McpManager | undefined;
  try {
    mcp = await connectConfiguredMcp(ctx, config, security.sandbox, signal, plugins.mcpServers);
    if (boolFlag(ctx.flags, "checkpoint")) {
      const store = await createCheckpointStore({
        workspace: ctx.workspace,
        penguinHome: ctx.penguinHome,
        denyPaths: config.sandbox?.denyPaths,
      });
      checkpoint = await store.capture(`before ${options.planOnly ? "plan" : "run"}: ${prompt.slice(0, 80)}`);
      if (!boolFlag(ctx.flags, "json")) line(ctx.stderr, `checkpoint: ${checkpoint.id}${checkpoint.truncated ? " (partial, restore only)" : ""}`);
    }

    const skills = new Map(plugins.skills.map((skill) => [skill.id, skill]));
    for (const skill of config.skills ?? []) skills.set(skill.id, skill);
    const discovered = await discoverCodexSkills({
      workspace: ctx.workspace, trustProject: trustsProject(ctx), env: ctx.env,
    }, [...skills.keys()]);
    // The desktop resolves activation (global skill choices included) into
    // capabilityIds. The CLI applies the same global choices itself; plugin
    // skills follow their plugin, and repository skills stay per project.
    const configured = new Set((config.skills ?? []).map(({ id }) => id));
    const activation = ctx.desktop?.capabilityIds ? undefined : await readSkillActivation(ctx.penguinHome).catch(() => undefined);
    const choice = (skill: SkillConfig & { location?: string }) =>
      skill.location === "project" || (!configured.has(skill.id) && !("location" in skill)) ? undefined : activation?.skills[`skill:${skill.id}`];
    const allowed = (id: string) => !ctx.desktop?.capabilityIds || ctx.desktop.capabilityIds.has(`skill:${id}`) ||
      (!configured.has(id) && !discovered.some((skill) => skill.id === id));
    const catalog: Array<SkillConfig & { trusted?: boolean }> = [...skills.values(), ...discovered].filter(({ id }) => allowed(id))
      .map((skill) => {
        const saved = choice(skill);
        return saved ? { ...skill, enabled: saved.enabled } : skill;
      });
    const enabledSkills = catalog.filter((skill) => skill.enabled !== false && skill.trusted !== false);
    const variantMessages: SessionEvent[] = [];
    const { telemetry } = await resolveTelemetry({ enabled: telemetryRequested(ctx.env, config.telemetry?.otel?.enabled), version: VERSION });
    const runOnce = async (task: string): Promise<LoopResult> => {
      const desktop = ctx.desktop;
      let responseModel: Pick<ResponseMetadata, "providerId" | "providerName" | "providerProfileId" | "requestedModel" | "actualModel" | "modelSource"> | undefined;
      const explicitSkill = desktop?.command?.skillId ?? (desktop?.continueSession
        ? sessionCtx.session?.events.slice(0, desktop.regenerateAt).reverse().find((event) => event.type === "user" && !event.reverted)?.command?.skillId
        : undefined);
      const selectedSkill = enabledSkills.find((skill) => skill.id === explicitSkill)?.id;
      const readOnlyCommand = desktop?.command?.name === "review" || desktop?.command?.name === "plan";
      const recoverable = !options.planOnly && !readOnlyCommand;
      if (desktop?.command?.skillId && !selectedSkill) throw new Error("The selected skill is no longer enabled.");
      // Event index of each message saved by this run, to place an in-run compaction boundary.
      const savedIndexes = new WeakMap<ChatMessage, number>();
      const onCompaction = async (info: CompactionInfo) => {
        const session = sessionCtx.session;
        if (!session || desktop?.regenerateAt !== undefined || !info.firstKept) return;
        const boundaryEventIndex = savedIndexes.get(info.firstKept);
        // Only a boundary inside this run's saved messages can be placed exactly.
        if (boundaryEventIndex === undefined) return;
        const previous = compactionBoundary(session.events);
        if (previous && previous.boundaryEventIndex >= boundaryEventIndex) return;
        const boundary: CompactionBoundary = { version: 1, mode: "auto", boundaryEventIndex, droppedMessages: info.dropped,
          ...(info.focus?.trim() ? { focus: info.focus.trim().slice(0, 2000) } : {}),
          ...(info.summary?.trim() ? { summary: redactSecretsInString(info.summary.trim()).slice(0, COMPACTION_SUMMARY_LIMIT) } : {}) };
        await appendSessionEvent(session, { type: "meta", compaction: boundary }).catch(() => undefined);
      };
      const onMessage = async (message: ChatMessage,
        response?: { turn: number; reasoning?: string; changes?: ChangeArtifact; guidance?: { id: string };
          background?: import("./core/guidance.js").BackgroundMarker; interrupted?: true }) => {
        if (!sessionCtx.session) return;
        const event = sessionEventFor(message);
        if (message.role === "tool" && response?.changes) {
          event.changes = await boundedChanges(sessionCtx.session.filePath, event, response.changes);
        }
        if (message.role === "assistant") {
          if (responseModel) event.responseModel = responseModel;
          if (response?.reasoning) event.reasoning = response.reasoning;
          // A stopped or failed answer keeps what was streamed, marked as partial.
          if (response?.interrupted) event.runtimeInterrupted = true;
        }
        if (message.role === "user" && response?.guidance) event.guidance = { id: response.guidance.id };
        else if (message.role === "user" && response?.background) event.background = response.background;
        else if (message.role === "user" && desktop?.command) event.command = desktop.command;
        if (desktop?.regenerateAt !== undefined) {
          const preview = { ...event, timestamp: new Date().toISOString() } as SessionEvent;
          variantMessages.push(preview);
          if (response) desktop.onPreviewMessage?.(preview, response.turn);
          return;
        }
        const saved = await appendSessionEvent(sessionCtx.session, event);
        savedIndexes.set(message, saved.eventIndex);
        // Only storage is bounded: a truncated assistant answer or reasoning stays complete live, as in runtime-chat.
        const restoreLive = event.type === "assistant";
        const liveContent = restoreLive && typeof event.content === "string" ? redactSecretsInString(event.content) : undefined;
        const liveReasoning = restoreLive && typeof event.reasoning === "string" ? redactSecretsInString(event.reasoning) : undefined;
        const truncated = (liveContent !== undefined && saved.event.content !== liveContent) ||
          (liveReasoning !== undefined && saved.event.reasoning !== liveReasoning);
        const live = truncated ? { ...saved, event: { ...saved.event,
          ...(liveContent !== undefined ? { content: liveContent } : {}),
          ...(liveReasoning !== undefined ? { reasoning: liveReasoning } : {}) } } : saved;
        desktop?.onMessage?.({
          ...live, turn: response?.guidance || response?.background ? undefined : response?.turn,
          hasPreviousUser: sessionCtx.session.messages.some((item) => item.role === "user"),
        });
        return { eventIndex: saved.eventIndex };
      };
      return runAgentLoop({
        prompt: task,
        captureChanges: Boolean(sessionCtx.session),
        attachments: messageAttachments,
        workspace: ctx.workspace,
        agentSettings: runtime.agent,
        projectContext: runtime.project,
        penguinHome: ctx.penguinHome,
        conversations: { penguinHome: ctx.penguinHome, projectId: ctx.desktop?.projectId ?? sessionCtx.session?.projectId, sessionId: sessionCtx.session?.id },
        history,
        provider: prepared.provider,
        model: prepared.model,
        sources: ctx.desktop?.sources,
        maxTurns,
        autoContinue,
        temperature,
        maxTokens,
        reasoning: desktop?.reasoning ?? savedChat.reasoning ?? config.model?.reasoning,
        requireReasoningEffort: desktop?.requireReasoningEffort,
        goal: savedChat.goal ?? undefined,
        compactionThreshold: savedChat.compact ? 30 : config.compaction?.thresholdMessages,
        compactionKeep: config.compaction?.keepMessages,
        compactionTokenThreshold: config.compaction?.thresholdTokens,
        contextWindow: desktop?.contextWindow,
        compactionFocus: savedChat.compactFocus ?? config.compaction?.focus,
        priorCompaction: sessionCtx.priorCompaction,
        onCompaction,
        // Self-healing for normal runs; plan and review runs keep single-shot semantics.
        // Each request already retries with backoff (PROVIDER_RETRY); one more round covers a longer outage.
        recovery: recoverable ? { maxTruncationRecoveries: 2, maxProviderRecoveries: 1, providerBackoffMs: 15_000 } : undefined,
        pauseRequested: desktop?.pauseRequested,
        repoMap: repoMapOption(ctx, config),
        rules: config.context?.rules?.enabled !== false,
        telemetry,
        prices: config.cost?.prices,
        attributionOrigins: plugins.origins,
        initialTool: desktop?.initialTool,
        permissionMode: security.mode,
        permissionEngine: security.permissions,
        sandboxManager: security.sandbox,
        hookManager: security.hooks,
        memoryManager: security.memory,
        memoryDirectory: ctx.desktop?.memoryDirectory,
        approveTool: approver,
        ui,
        mcpManager: mcp,
        browser: ctx.desktop?.browser,
        hostTools: ctx.desktop?.hostTools,
        // Regenerated responses are previews until committed; they take no guidance.
        guidance: ctx.desktop?.regenerateAt === undefined ? ctx.desktop?.guidance : undefined,
        background: ctx.desktop?.regenerateAt === undefined ? ctx.desktop?.background : undefined,
        subagentManager: subagents,
        subagents: subagents ? defs : undefined,
        allowedTools,
        env: ctx.env as NodeJS.ProcessEnv,
        signal,
        onMessage,
        onAssistantStart: desktop?.onAssistantStart,
        onDelta: desktop?.onDelta,
        onReasoning: desktop?.onReasoning,
        onReasoningDelta: desktop?.onReasoningDelta,
        onStatus: desktop?.onStatus,
        onResponse: (metadata) => {
          const { providerId, providerProfileId, requestedModel, actualModel, modelSource } = metadata;
          responseModel = { providerId, providerName: metadata.providerName || desktop?.providerName || providerId, providerProfileId, requestedModel, actualModel, modelSource };
          return desktop?.onResponse?.({ ...metadata, providerName: responseModel.providerName });
        },
        trackAgents: Boolean(desktop),
        subagentControls: desktop?.subagentControls,
        // Helper transcripts belong to the desktop conversation and are deleted with it.
        onSubagentTranscript: desktop && sessionCtx.session ? (() => {
          const store = new SubagentTranscriptStore(ctx.penguinHome);
          const sessionId = sessionCtx.session.id;
          return (transcript: SubagentTranscript) => store.save(sessionId, transcript);
        })() : undefined,
        selectedSkill,
        // Slash-command arguments fill $ARGUMENTS / $1..$9 in the invoked skill only.
        skills: selectedSkill && desktop?.commandArgs
          ? enabledSkills.map((skill) => skill.id === selectedSkill
            ? { ...skill, instructions: expandSkillArguments(skill.instructions, desktop.commandArgs!) } : skill)
          : enabledSkills,
      });
    };

    let result: LoopResult;
    if (hasInput()) {
      try {
        result = await runOnce(prompt);
      } catch (error) {
        // A run that throws still leaves its end in the chat, so a reload shows the turn failed or was stopped.
        if (ctx.desktop && sessionCtx.session && ctx.desktop.regenerateAt === undefined) {
          await appendSessionEvent(sessionCtx.session, { type: "meta", timestamp: new Date().toISOString(),
            runtimeState: signal.aborted ? "cancelled" : "failed", stopReason: signal.aborted ? "aborted" : "error", runtime: "penguin" })
            .catch(() => undefined);
        }
        throw error;
      }
      if (ctx.desktop && sessionCtx.session) {
        const usage: SessionEvent = {
          type: "meta", timestamp: new Date().toISOString(),
          // A safe pause is a clean, resumable stop.
          runtimeState: result.stopReason === "complete" || result.stopReason === "paused" ? "completed"
            : result.stopReason === "aborted" ? "cancelled" : "failed",
          runUsage: result.usage,
          runUsageDetails: result.usageDetails,
          model: result.requestedModel ?? prepared.model,
          provider: result.providerId,
          providerName: result.providerName ?? ctx.desktop?.providerName ?? result.providerId,
          providerProfileId: result.providerProfileId,
          actualModel: result.actualModel,
          modelSource: result.modelSource,
          contextWindow: result.contextWindow,
          contextTokens: result.contextTokens,
          contextTokensSource: result.contextTokensSource,
          finishReason: result.finishReason,
          truncated: result.truncated,
          runDurationMs: result.durationMs,
          firstTokenMs: result.firstTokenMs,
          runTiming: result.timing,
          turns: result.turns,
          stopReason: result.stopReason,
          ...(result.turnLimit.autoContinued || result.turnLimit.reached ? { turnLimit: result.turnLimit } : {}),
          runtime: "penguin",
          runCache: result.cache,
          runCost: result.cost,
          runAttribution: result.attribution,
          ...(result.turnUsage.length ? { turnUsage: result.turnUsage.slice(-100) } : {}),
          ...(result.compaction.passes ? { runCompaction: result.compaction } : {}),
          ...(Object.values(result.recovery).some(Boolean) ? { runRecovery: result.recovery } : {}),
          ...(result.activeRules.length ? { activeRules: result.activeRules } : {}),
          ...(result.rateLimits ? { rateLimits: result.rateLimits } : {}),
        };
        if (ctx.desktop.regenerateAt === undefined) {
          await appendSessionEvent(sessionCtx.session, usage);
        } else if (result.stopReason === "complete" && !signal.aborted) {
          await appendResponseVariant(sessionCtx.session, ctx.desktop.regenerateAt, variantMessages, usage);
          ctx.desktop.onVariant?.(ctx.desktop.regenerateAt);
        }
      }
      history = result.messages.filter((message) => message.role !== "system");
      printRunResult(ctx, result, prepared.model, sessionCtx.session);
      if (result.stopReason === "aborted") return 130;
      return resultExitCode(result);
    }

    if (boolFlag(ctx.flags, "json")) throw new Error("--json cannot be combined with interactive mode");
    line(ctx.stdout, `Code Penguin ${VERSION} - ${prepared.model}`);
    line(ctx.stdout, `workspace: ${ctx.workspace}`);
    if (sessionCtx.session) line(ctx.stdout, `session: ${sessionCtx.session.id}`);
    line(ctx.stdout, "Type /exit to quit. Ctrl-C aborts the current turn.");
    line(ctx.stdout, "");
    while (!controller.signal.aborted) {
      let task: string;
      try {
        task = (await askLine(ctx, "penguin> ")).trim();
      } catch {
        break;
      }
      if (!task) continue;
      if (task === "/exit" || task === "/quit") break;
      result = await runOnce(task);
      history = result.messages.filter((message) => message.role !== "system");
      printRunResult(ctx, result, prepared.model, sessionCtx.session);
      if (result.stopReason === "aborted") return 130;
    }
    return 0;
  } finally {
    process.off("SIGINT", onSigint);
    await mcp?.closeAll().catch(() => undefined);
    if (checkpoint && !boolFlag(ctx.flags, "json")) {
      line(ctx.stderr, `rewind with: penguin checkpoint rewind ${checkpoint.id} --yes`);
    }
  }
}

async function desktopToolCommand(ctx: Ctx, config: PenguinConfig): Promise<number> {
  const plugins = await runtimePlugins(ctx);
  const security = await buildSecurity(ctx, config, undefined, plugins.hooks, plugins.pluginRoots);
  const runtime = readRuntimeSettings(config.agent, config.projectContext);
  const desktop = ctx.desktop!;
  const mcp = await connectConfiguredMcp(ctx, config, security.sandbox, desktop.signal, plugins.mcpServers);
  try {
    if (desktop.listTools) {
      jsonLine(ctx.stdout, [...TOOL_REGISTRY.values(), ...(await mcp?.tools() ?? [])]);
      if (mcp && desktop.onMcpResources) {
        await Promise.all(mcp.list().map(async (name) => {
          try {
            const result = await mcp.get(name)!.listResources();
            if (result.resources.length || result.truncated) {
              desktop.onMcpResources?.(name, { ...result, resources: result.resources.map(({ name, mimeType }) => ({ name, mimeType })) });
            }
          } catch (error) {
            await desktop.ui?.onEvent({ type: "log", data: `MCP resources unavailable: ${name}: ${error instanceof Error ? error.message : "List failed"}` });
          }
        }));
      }
      return 0;
    }
    const call = desktop.tool!;
    const prepared = call.name === "task" ? await prepareProvider(ctx, config) : undefined;
    const result = await runStandaloneTool(call, {
      workspace: ctx.workspace,
      agentSettings: runtime.agent,
      projectContext: runtime.project,
      penguinHome: ctx.penguinHome,
      conversations: { penguinHome: ctx.penguinHome, projectId: desktop.projectId },
      sources: desktop.sources,
      prompt: call.name === "task" ? String(call.args.prompt ?? "") : call.name,
      provider: prepared?.provider,
      model: prepared?.model,
      temperature: config.model?.temperature,
      permissionMode: security.mode,
      permissionEngine: security.permissions,
      sandboxManager: security.sandbox,
      hookManager: security.hooks,
      memoryManager: security.memory,
      memoryDirectory: desktop.memoryDirectory,
      mcpManager: mcp,
      subagentManager: prepared ? new SubagentManager() : undefined,
      subagents: prepared ? [...DEFAULT_SUBAGENTS, ...plugins.agents] : undefined,
      approveTool: desktop.approveTool,
      signal: desktop.signal,
      ui: desktop.ui,
    });
    jsonLine(ctx.stdout, { type: "tool_result", tool: call.name, ...result });
    return result.error ? 1 : 0;
  } finally {
    await mcp?.closeAll().catch(() => undefined);
  }
}

/* -------------------------------------------------------------------------- */
/* Doctor                                                                      */
/* -------------------------------------------------------------------------- */

interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

function commandExists(command: string, envPath = process.env.PATH ?? ""): boolean {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      // keep looking
    }
  }
  return false;
}

async function tuiCommand(ctx: Ctx): Promise<number> {
  if (!ctx.stdin.isTTY || !ctx.stdout.isTTY) throw new Error("The TUI requires an interactive terminal.");
  const bunVersion = spawnSync("bun", ["--version"], { env: ctx.env, encoding: "utf8" });
  const [major, minor, patch] = (bunVersion.stdout ?? "").trim().split(".").map(Number);
  if (bunVersion.status !== 0 || !(major > 1 || major === 1 && (minor > 4 || minor === 4 && patch >= 5))) {
    throw new Error("Install Bun 1.4.5 or newer to use penguin tui.");
  }
  const invoked = process.argv[1] ? fs.realpathSync(path.resolve(process.argv[1])) : path.resolve("bin/penguin.js");
  const parent = path.resolve(path.dirname(invoked), "..");
  const installedTui = path.join(ctx.penguinHome, "tui");
  const tuiRoot = ctx.env.PENGUIN_TUI_ROOT ??
    (fs.existsSync(path.join(installedTui, "src", "main.tsx")) ? installedTui : path.join(parent, "tui"));
  const entry = path.join(tuiRoot, "src", "main.tsx");
  const backend = ctx.env.PENGUIN_BACKEND_ENTRY ?? path.join(parent, "bin", "penguin.js");
  if (!fs.existsSync(entry) || !fs.existsSync(backend)) throw new Error("TUI files are missing; install the Code Penguin TUI add-on and rebuild the CLI.");
  const child = spawn("bun", ["run", entry], {
    cwd: ctx.workspace,
    env: { ...ctx.env, PENGUIN_HOME: ctx.penguinHome, PENGUIN_BACKEND_ENTRY: backend },
    stdio: "inherit",
  });
  const forwardInterrupt = () => child.kill("SIGINT");
  const forwardTerminate = () => child.kill("SIGTERM");
  const cleanup = () => {
    process.off("SIGINT", forwardInterrupt);
    process.off("SIGTERM", forwardTerminate);
    process.off("exit", forwardTerminate);
  };
  process.on("SIGINT", forwardInterrupt);
  process.on("SIGTERM", forwardTerminate);
  process.on("exit", forwardTerminate);
  return new Promise((resolve, reject) => {
    child.once("error", (error) => { cleanup(); reject(error); });
    child.once("close", (code, signal) => { cleanup(); resolve(signal ? 130 : code ?? 1); });
  });
}

async function runDoctor(ctx: Ctx): Promise<number> {
  const checks: DoctorCheck[] = [];
  const nodeMajor = Number(process.version.slice(1).split(".")[0]);
  checks.push({
    name: "Node.js",
    status: nodeMajor >= 20 ? "ok" : "fail",
    detail: `${process.version} (>=20 required)`,
  });
  checks.push({
    name: "Platform",
    status: process.platform === "linux" && process.arch === "x64" ? "ok" : "fail",
    detail: `${process.platform}/${process.arch} (linux/x64 supported)`,
  });
  for (const tool of ["node", "npm", "git"]) {
    checks.push({
      name: `tool:${tool}`,
      status: commandExists(tool, ctx.env.PATH ?? "") ? "ok" : "warn",
      detail: commandExists(tool, ctx.env.PATH ?? "") ? "found" : "not found on PATH",
    });
  }
  for (const tool of ["rg", "tmux", "curl"]) {
    checks.push({
      name: `optional:${tool}`,
      status: commandExists(tool, ctx.env.PATH ?? "") ? "ok" : "warn",
      detail: commandExists(tool, ctx.env.PATH ?? "") ? "found" : "not found (optional)",
    });
  }

  let config: PenguinConfig | undefined;
  try {
    config = await readConfig(ctx);
    checks.push({ name: "config", status: "ok", detail: "valid layered configuration" });
  } catch (error) {
    checks.push({ name: "config", status: "fail", detail: messageOf(error) });
  }
  if (config) {
    const keyNames = [
      config.model?.apiKeyEnv,
      "PENGUIN_API_KEY",
      "DEEPSEEK_API_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
    ].filter((name): name is string => Boolean(name));
    const configured = [...new Set(keyNames)].some((name) => Boolean(ctx.env[name]));
    checks.push({
      name: "api-key",
      status: configured || config.model?.provider === "ollama" ? "ok" : "warn",
      detail: configured
        ? "credential environment variable is set (value hidden)"
        : "no credential env var set; local endpoints can run without one",
    });
    const { sandbox } = await buildSecurity(ctx, config);
    const diagnostic = await sandbox.diagnose();
    checks.push({
      name: "sandbox",
      status: diagnostic.status === "available" ? "ok" : diagnostic.status === "off" ? "warn" : "fail",
      detail: diagnostic.status === "available" ? `Bubblewrap probe passed in ${diagnostic.mode}; shell network ${diagnostic.network}` :
        diagnostic.detail || "Bubblewrap could not start.",
    });
  }
  try {
    fs.accessSync(ctx.workspace, fsConstants.W_OK);
    checks.push({ name: "workspace", status: "ok", detail: `${ctx.workspace} is writable` });
  } catch {
    checks.push({ name: "workspace", status: "warn", detail: `${ctx.workspace} is not writable` });
  }

  if (boolFlag(ctx.flags, "json")) {
    jsonLine(ctx.stdout, { ok: !checks.some((c) => c.status === "fail"), checks });
  } else {
    line(ctx.stdout, "Code Penguin Doctor");
    line(ctx.stdout, "===================");
    for (const check of checks) {
      const marker = check.status === "ok" ? "[OK]" : check.status === "warn" ? "[WARN]" : "[FAIL]";
      line(ctx.stdout, `${marker.padEnd(7)} ${check.name}: ${check.detail}`);
    }
    line(ctx.stdout);
    line(ctx.stdout, checks.some((c) => c.status === "fail") ? "Result: failures found" : "Result: environment is usable");
  }
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}

/* -------------------------------------------------------------------------- */
/* Init / sessions / config / MCP / checkpoints                                */
/* -------------------------------------------------------------------------- */

async function initCommand(ctx: Ctx): Promise<number> {
  const settingsDir = path.join(ctx.workspace, ".penguin");
  const settingsFile = path.join(settingsDir, "settings.json");
  const memoryFile = path.join(ctx.workspace, "PENGUIN.md");
  const force = boolFlag(ctx.flags, "force");
  if (fs.existsSync(settingsFile) && !force) {
    throw new Error(`${settingsFile} already exists (use --force to replace it)`);
  }
  await fsPromises.mkdir(settingsDir, { recursive: true });
  const project: Partial<PenguinConfig> = {
    version: 1,
    ui: { theme: "auto" },
  };
  await fsPromises.writeFile(settingsFile, JSON.stringify(project, null, 2) + "\n", "utf8");
  let memoryCreated = false;
  if (!fs.existsSync(memoryFile) || force) {
    await fsPromises.writeFile(
      memoryFile,
      [
        "# PENGUIN.md",
        "",
        "Project instructions for Code Penguin. Keep this file concise.",
        "",
        "## Build and test",
        "",
        "- Add the exact build and test commands here.",
        "- Never claim a command passed unless it was actually run.",
        "",
      ].join("\n"),
      "utf8",
    );
    memoryCreated = true;
  }
  if (boolFlag(ctx.flags, "json")) {
    jsonLine(ctx.stdout, {
      initialized: true,
      settings: settingsFile,
      memory: memoryFile,
      memoryCreated,
    });
  } else {
    line(ctx.stdout, `initialized ${settingsFile}`);
    line(ctx.stdout, `${memoryCreated ? "created" : "kept existing"} memory ${memoryFile}`);
  }
  return 0;
}

function formatSessionTable(
  sessions: Awaited<ReturnType<typeof listSessions>>,
): string {
  if (sessions.length === 0) return "no sessions\n";
  const lines = ["ID                         UPDATED                  MSGS  TITLE"];
  for (const session of sessions) {
    lines.push(
      `${session.id.padEnd(26)} ${session.updatedAt.slice(0, 19).padEnd(24)} ` +
        `${String(session.messageCount).padStart(4)}  ${session.title ?? ""}`,
    );
  }
  return lines.join("\n") + "\n";
}

async function sessionCommand(ctx: Ctx): Promise<number> {
  const sub = ctx.args.shift() ?? "list";
  if (sub === "list" || sub === "ls") {
    const sessions = await listSessions({
      penguinHome: ctx.penguinHome,
      workspace: boolFlag(ctx.flags, "all") ? undefined : ctx.workspace,
    });
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, sessions);
    else write(ctx.stdout, formatSessionTable(sessions));
    return 0;
  }
  const id = ctx.args.shift();
  if (!id) throw new Error(`session ${sub} requires a session id`);
  if (sub === "show") {
    const session = await loadSession({ id, penguinHome: ctx.penguinHome, workspace: ctx.workspace });
    if (boolFlag(ctx.flags, "json")) {
      jsonLine(ctx.stdout, session);
    } else {
      line(ctx.stdout, `session ${session.id}`);
      line(ctx.stdout, `workspace ${session.workspace}`);
      line(ctx.stdout, `model ${session.model}`);
      line(ctx.stdout, `events ${session.events.length}`);
      for (const event of session.events.slice(-20)) {
        const text = (event.content ?? "").replace(/\s+/g, " ").slice(0, 180);
        line(ctx.stdout, `${event.type.padEnd(9)} ${text}`);
      }
    }
    return 0;
  }
  if (sub === "export") {
    const session = await loadSession({ id, penguinHome: ctx.penguinHome, workspace: ctx.workspace });
    const markdown = exportSessionMarkdown(session);
    const output = stringFlag(ctx.flags, "output");
    if (output) {
      const file = path.resolve(ctx.workspace, expandHome(output));
      await fsPromises.writeFile(file, markdown, "utf8");
      line(ctx.stdout, file);
    } else {
      write(ctx.stdout, markdown);
    }
    return 0;
  }
  if (sub === "delete" || sub === "rm") {
    if (!boolFlag(ctx.flags, "yes")) {
      if (!ctx.stdin.isTTY) throw new Error("session delete requires --yes in non-interactive mode");
      const answer = await askLine(ctx, `Delete ${id}? type the session id: `);
      if (answer.trim() !== id) throw new Error("session deletion cancelled");
    }
    await deleteSession({ id, penguinHome: ctx.penguinHome });
    line(ctx.stdout, `deleted ${id}`);
    return 0;
  }
  if (sub === "resume") {
    ctx.flags.resume = id;
    ctx.args = ctx.args.slice(0);
    return runCommand(ctx);
  }
  throw new Error(`unknown session command: ${sub}`);
}

function parseConfigValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function assertSafeConfigPath(key: string): void {
  if (/(?:secret|token|password|passwd|api[_-]?key)(?!env)/i.test(key) && !/apiKeyEnv$/i.test(key)) {
    throw new Error(
      `refusing to persist secret-like key "${key}"; store only the environment variable name in model.apiKeyEnv`,
    );
  }
}

async function configCommand(ctx: Ctx): Promise<number> {
  const sub = ctx.args.shift() ?? "show";
  const configFile = path.join(ctx.penguinHome, "penguin.json");
  const projectFile = path.join(ctx.workspace, ".penguin", "settings.json");
  if (sub === "path" || sub === "paths") {
    line(ctx.stdout, `user: ${configFile}`);
    line(ctx.stdout, `project: ${projectFile}`);
    return 0;
  }
  const config = await readConfig(ctx);
  if (sub === "show" || sub === "list") {
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, config);
    else {
      const walk = (value: unknown, prefix = ""): void => {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          for (const [key, child] of Object.entries(value)) walk(child, prefix ? `${prefix}.${key}` : key);
        } else {
          line(ctx.stdout, `${prefix} = ${Array.isArray(value) ? JSON.stringify(value) : String(value)}`);
        }
      };
      walk(config);
    }
    return 0;
  }
  if (sub === "get") {
    const key = ctx.args.shift();
    if (!key) throw new Error("config get requires a key");
    const value = getConfigValue(config, key);
    if (value === undefined) throw new Error(`config key not found: ${key}`);
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, value);
    else line(ctx.stdout, typeof value === "string" ? value : JSON.stringify(value));
    return 0;
  }
  if (sub === "set") {
    const key = ctx.args.shift();
    const raw = ctx.args.join(" ").trim();
    if (!key || raw === "") throw new Error("config set requires <key> <value>");
    assertSafeConfigPath(key);
    const savedTo = await withUserConfigLock(ctx.penguinHome, async () => {
      const updated = setConfigValue(await readUserSettings(ctx.penguinHome), key, parseConfigValue(raw));
      // Re-run layered loading with the edited object as the final override to
      // reuse the same validation rules as normal startup.
      await loadConfig({
        workspace: ctx.workspace,
        penguinHome: ctx.penguinHome,
        overrides: updated,
        env: ctx.env,
      });
      return saveUserConfig(ctx.penguinHome, updated);
    });
    line(ctx.stdout, `${key} updated in ${savedTo}`);
    return 0;
  }
  throw new Error(`unknown config command: ${sub}`);
}

async function mcpCommand(ctx: Ctx): Promise<number> {
  const config = await readConfig(ctx);
  const defs = mcpDefs(config);
  const sub = ctx.args.shift() ?? "list";
  if (sub === "list" || sub === "ls") {
    const rows = Object.entries(defs).map(([name, def]) => ({
      name,
      transport: def.transport,
      target: def.transport === "stdio" ? [def.command, ...(def.args ?? [])].filter(Boolean).join(" ") : def.url,
      disabled: Boolean(def.disabled),
    }));
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, rows);
    else if (rows.length === 0) line(ctx.stdout, "no MCP servers configured");
    else for (const row of rows) line(ctx.stdout, `${row.disabled ? "off" : "on "} ${row.name} (${row.transport}) ${row.target ?? ""}`);
    return 0;
  }
  if (Object.keys(defs).length === 0) throw new Error("no MCP servers configured");

  const plugins = await runtimePlugins(ctx);
  const security = await buildSecurity(ctx, config, undefined, plugins.hooks, plugins.pluginRoots);
  if (!security.sandbox.permitsExternalMcp()) throw new Error("MCP is disabled by the sandbox policy.");
  const manager = new McpManager();
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
  try {
    const result = await manager.connectAll(defs, {
      env: security.sandbox.sanitizeEnv(ctx.env as NodeJS.ProcessEnv), sandbox: security.sandbox, signal: controller.signal,
    });
    for (const failure of result.errors) line(ctx.stderr, `MCP unavailable: ${failure.server}: ${failure.error}`);
    if (result.connected.length === 0) throw new Error("no MCP servers connected");
    if (sub === "tools") {
      const tools = await manager.tools();
      if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, tools);
      else for (const tool of tools) line(ctx.stdout, `${tool.name}\t${tool.description}`);
      return 0;
    }
    if (sub === "test") {
      const name = ctx.args.shift();
      if (name && !manager.list().includes(name)) throw new Error(`MCP server not connected: ${name}`);
      line(ctx.stdout, `connected: ${manager.list().join(", ")}`);
      for (const tool of await manager.tools()) line(ctx.stdout, `  tool ${tool.name}`);
      return 0;
    }
    if (sub === "call") {
      const tool = ctx.args.shift();
      const rawArgs = ctx.args.join(" ") || "{}";
      if (!tool) throw new Error("mcp call requires a qualified tool name");
      let args: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawArgs);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("object required");
        args = parsed as Record<string, unknown>;
      } catch {
        throw new Error("mcp call arguments must be a JSON object");
      }
      const call = await runStandaloneTool({ id: "mcp-cli", name: tool, args }, {
        workspace: ctx.workspace, prompt: tool, permissionMode: security.mode, permissionEngine: security.permissions,
        sandboxManager: security.sandbox, hookManager: security.hooks, mcpManager: manager, memoryManager: security.memory,
        approveTool: makeApprover(ctx, security), signal: controller.signal,
      });
      if (call.error) throw new Error(call.error);
      const resultValue = JSON.parse(call.content);
      if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, resultValue);
      else for (const block of resultValue.content) {
        line(ctx.stdout, block.type === "text" ? block.text : JSON.stringify(block));
      }
      return resultValue.isError ? 1 : 0;
    }
    throw new Error(`unknown mcp command: ${sub}`);
  } finally {
    process.off("SIGINT", interrupt);
    await manager.closeAll();
  }
}

async function checkpointCommand(ctx: Ctx): Promise<number> {
  const sub = ctx.args.shift() ?? "list";
  const config = sub === "list" || sub === "ls" ? undefined : await readConfig(ctx);
  const store = await createCheckpointStore({
    workspace: ctx.workspace,
    penguinHome: ctx.penguinHome,
    denyPaths: config?.sandbox?.denyPaths,
  });
  if (sub === "list" || sub === "ls") {
    const workspace = await fsPromises.realpath(ctx.workspace);
    const checkpoints = (await store.list()).filter(
      (item) => boolFlag(ctx.flags, "all") || item.workspace === workspace || item.workspace === ctx.workspace,
    );
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, checkpoints);
    else if (checkpoints.length === 0) line(ctx.stdout, "no checkpoints for this workspace");
    else for (const item of checkpoints) line(ctx.stdout, `${item.id}  ${item.createdAt}  ${item.fileCount} files${item.truncated !== false ? " (restore only)" : ""}  ${item.label}`);
    return 0;
  }
  if (sub === "create") {
    const label = stringFlag(ctx.flags, "label") ?? `manual ${new Date().toISOString()}`;
    const meta = await store.capture(label);
    if (boolFlag(ctx.flags, "json")) jsonLine(ctx.stdout, meta);
    else line(ctx.stdout, `${meta.id} created (${meta.fileCount} files, ${meta.totalBytes} bytes)${meta.truncated ? " (partial, restore only)" : ""}`);
    return 0;
  }
  if (sub === "rewind" || sub === "restore") {
    const id = ctx.args.shift();
    if (!id) throw new Error("checkpoint rewind requires a checkpoint id");
    if (!boolFlag(ctx.flags, "yes")) {
      if (!ctx.stdin.isTTY) throw new Error("checkpoint rewind requires --yes in non-interactive mode");
      const answer = await askLine(ctx, `Restore ${id}? type the checkpoint id: `);
      if (answer.trim() !== id) throw new Error("checkpoint rewind cancelled");
    }
    await store.rewind(id, id);
    line(ctx.stdout, `restored ${id}`);
    return 0;
  }
  throw new Error(`unknown checkpoint command: ${sub}`);
}

/* -------------------------------------------------------------------------- */
/* Main                                                                        */
/* -------------------------------------------------------------------------- */

async function dispatch(ctx: Ctx): Promise<number> {
  switch (ctx.command) {
    case "":
    case "help":
      write(ctx.stdout, HELP_TEXT);
      return 0;
    case "version":
      line(ctx.stdout, `penguin version ${VERSION}`);
      return 0;
    case "run":
    case "chat":
      return runCommand(ctx);
    case "plan":
      return runCommand(ctx, { planOnly: true });
    case "resume": {
      const id = ctx.args.shift();
      if (!id) throw new Error("resume requires a session id (or use run --continue)");
      ctx.flags.resume = id;
      return runCommand(ctx);
    }
    case "doctor":
      return runDoctor(ctx);
    case "init":
      return initCommand(ctx);
    case "session":
      return sessionCommand(ctx);
    case "config":
      return configCommand(ctx);
    case "mcp":
      return mcpCommand(ctx);
    case "checkpoint":
      return checkpointCommand(ctx);
    case "tui-backend":
      return runApplicationHost({
        stdin: ctx.stdin, stdout: ctx.stdout, stderr: ctx.stderr,
        cwd: ctx.workspace, env: ctx.env as NodeJS.ProcessEnv, penguinHome: ctx.penguinHome,
      }, main);
    case "tui":
      return tuiCommand(ctx);
    default:
      throw new Error(`unknown command: ${ctx.command}`);
  }
}

export async function main(opts: MainOptions = {}): Promise<number> {
  const argv = opts.argv ?? [];
  const stdin = opts.stdin ?? (process.stdin as CliInput);
  const stdout = opts.stdout ?? (process.stdout as CliOutput);
  const stderr = opts.stderr ?? (process.stderr as CliOutput);

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    line(stderr, `penguin: ${messageOf(error)}`);
    return 1;
  }

  if (parsed.flags.version === true) {
    line(stdout, `penguin version ${VERSION}`);
    return 0;
  }
  if (parsed.flags.help === true && parsed.command && parsed.command !== "help") {
    write(stdout, HELP_TEXT);
    return 0;
  }

  let workspace: string;
  try {
    workspace = workspaceFromFlags(parsed.flags, opts.cwd ?? process.cwd(), opts.env ?? process.env);
    const stat = fs.statSync(workspace);
    if (!stat.isDirectory()) throw new Error("not a directory");
  } catch (error) {
    line(stderr, `penguin: workspace is not a directory: ${workspaceFromFlags(parsed.flags)} (${messageOf(error)})`);
    return 1;
  }

  const ctx: Ctx = {
    argv,
    command: parsed.command,
    args: parsed.args,
    flags: parsed.flags,
    stdin,
    stdout,
    stderr,
    workspace,
    penguinHome: opts.penguinHome ?? penguinHomeFromEnv(opts.env ?? process.env),
    env: opts.env ?? process.env,
    desktop: opts.desktop,
  };

  try {
    return await dispatch(ctx);
  } catch (error) {
    if (boolFlag(parsed.flags, "json")) {
      jsonLine(stderr, { type: "error", error: messageOf(error), ...(isContextLimitError(error) ? { code: "context_limit" } : {}) });
    } else {
      line(stderr, `penguin: ${messageOf(error)}`);
    }
    if (ctx.env.PENGUIN_LOG === "debug" && error instanceof Error && error.stack) {
      line(stderr, error.stack);
    }
    return 1;
  }
}

export { activateProject, DEFAULT_SUBAGENTS, importDesktopProjects, loadProjectRegistry, projectNameForWorkspace, updateProjectRegistry };
