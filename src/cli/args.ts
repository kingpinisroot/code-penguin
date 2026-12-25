import path from "node:path";
import { homedir } from "node:os";

import type { PenguinConfig } from "../config/index.js";
import type { ResponseMetadata, ToolApprover } from "../core/loop.js";
import type { ProviderSpec } from "../llm/registry.js";
import { isValidMaxTokens, MAX_OUTPUT_TOKENS_LIMIT, type ProviderStatus, type ProviderToolCall } from "../llm/provider.js";
import type { ReasoningMode } from "../llm/reasoning.js";
import type { ProviderTarget } from "../llm/routing.js";
import type { McpResource } from "../mcp/client.js";
import type { SessionEvent } from "../sessions/index.js";
import type { AgentSource, SourceReference } from "../sources.js";
import type { Ui } from "../ui/index.js";
import { sanitizeTerminalText } from "../ui/terminalText.js";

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

export type CliOutput = NodeJS.WritableStream & { isTTY?: boolean };
export type CliInput = NodeJS.ReadableStream & { isTTY?: boolean };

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
    /** A tool call before its hooks run (AgentLoopOptions.onToolPrepare). */
    onToolPrepare?: (call: ProviderToolCall) => void;
    onReasoning?: (turn: number, text: string) => void;
    /** Readable reasoning as appended deltas; preferred over cumulative onReasoning snapshots. */
    onReasoningDelta?: (turn: number, delta: string) => void;
    onVariant?: (eventIndex: number) => void;
    /** How the run ended, as recorded in the chat. */
    onRunEnd?: (end: import("../sessions/run-end.js").RunEnd) => void;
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
    /** The terminal UI shares desktop callbacks but follows terminal access settings. */
    terminalSession?: boolean;
    reasoning?: ReasoningMode;
    requireReasoningEffort?: boolean;
    /** Context window saved or discovered for the chosen model, in tokens. */
    contextWindow?: number;
    persistReasoning?: boolean;
    /** The chat's explicitly chosen model, saved on the session when it changes. */
    persistModel?: { provider: string; model: string };
    /** Desktop permission preset to record on this chat. */
    permissionPreset?: "read-only" | "workspace-write" | "full-access" | "custom";
    /** One line the user should read about this run. */
    onNotice?: (text: string) => void;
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
    browser?: import("../browser/agent.js").BrowserToolHost;
    /** Desktop-supplied tools for this run (artifacts, memory drafts). */
    hostTools?: import("../core/loop.js").HostToolProvider;
    /** Queued guidance for this run; delivered at model-turn boundaries. */
    guidance?: import("../core/guidance.js").GuidanceSource;
    /** Background delegated tasks whose results the run delivers (src/desktop/orchestrator.ts). */
    background?: import("../core/guidance.js").BackgroundSource;
    /** Lets the desktop stop one `task` helper of this run. */
    subagentControls?: import("../subagents/control.js").SubagentControls;
    /** True once the user asked to pause this run at the next safe boundary. */
    pauseRequested?: () => boolean;
  };
}

export interface Ctx {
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

export function stringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

/** The explicit `--max-tokens` value: a whole number of tokens in 1..MAX_OUTPUT_TOKENS_LIMIT. */
export function maxTokensFlag(flags: Record<string, string | boolean>): number | undefined {
  const raw = flags["max-tokens"];
  if (raw === undefined) return undefined;
  const text = typeof raw === "string" ? raw.trim() : "";
  const value = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!isValidMaxTokens(value)) throw new Error(`--max-tokens must be an integer between 1 and ${MAX_OUTPUT_TOKENS_LIMIT}`);
  return value;
}

export function boolFlag(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  return names.some((name) => flags[name] === true);
}

export function write(stream: CliOutput, text: string): void {
  // Text written to a terminal may include model, tool or workspace content;
  // pipes and files receive it unchanged.
  stream.write(stream.isTTY ? sanitizeTerminalText(text) : text);
}

export function line(stream: CliOutput, text = ""): void {
  write(stream, text + "\n");
}

export function expandHome(value: string, env: Record<string, string | undefined> = process.env): string {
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

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function jsonLine(stream: CliOutput, value: unknown): void {
  write(stream, JSON.stringify(value) + "\n");
}

export function parseIntegerFlag(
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
