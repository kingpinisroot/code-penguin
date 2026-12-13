// Compact, renderer-ready description of a tool call: one canonical command
// string, a status, an exit code and separate output streams. It is added to
// tool events and history items next to the existing raw `args`/`result`,
// which stay unchanged for compatibility. Contract: src/desktop/TOOL_EVENTS_CONTRACT.md.

export const TOOL_DISPLAY_VERSION = 1;

export const TOOL_DISPLAY_LIMITS = Object.freeze({
  command: 8 * 1024,
  output: 16 * 1024,
  error: 1000,
  cwd: 1024,
});

export type ToolDisplayStatus = "running" | "completed" | "failed" | "stopped";

export interface ToolDisplayOutput {
  text: string;
  /** UTF-8 size of the full stream as the tool reported it. */
  bytes: number;
  /** True when `text` is shorter than the stream (the raw result may hold more). */
  truncated: boolean;
}

export interface ToolDisplay {
  version: typeof TOOL_DISPLAY_VERSION;
  /** "command" for shell commands (Penguin bash, Codex commandExecution); "tool" for everything else. */
  kind: "command" | "tool";
  /** Short label such as "Bash" or the tool name. */
  title: string;
  status: ToolDisplayStatus;
  /** The command exactly as run. Only for kind "command". */
  command?: string;
  commandTruncated?: boolean;
  cwd?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  stdout?: ToolDisplayOutput;
  stderr?: ToolDisplayOutput;
  /** Combined output when the runtime does not separate stdout and stderr. */
  output?: ToolDisplayOutput;
  /** Error message for failed or stopped calls. */
  error?: string;
  /** Typed failure outcome when the tool reports one, e.g. connection_refused. */
  outcome?: string;
  durationMs?: number;
}

const COMMAND_TOOLS = new Set(["bash"]);

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function clip(text: string, max: number) {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

function stream(value: unknown): ToolDisplayOutput | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const marked = value.endsWith("[output truncated]");
  const { text, truncated } = clip(value, TOOL_DISPLAY_LIMITS.output);
  return { text, bytes: Buffer.byteLength(value), truncated: truncated || marked };
}

function base(name: string, args: unknown, status: ToolDisplayStatus): ToolDisplay {
  const input = object(args) ?? {};
  if (COMMAND_TOOLS.has(name) && typeof input.command === "string") {
    const { text, truncated } = clip(input.command, TOOL_DISPLAY_LIMITS.command);
    return {
      version: TOOL_DISPLAY_VERSION, kind: "command", title: "Bash", status, command: text,
      ...(truncated ? { commandTruncated: true } : {}),
      ...(typeof input.cwd === "string" && input.cwd ? { cwd: input.cwd.slice(0, TOOL_DISPLAY_LIMITS.cwd) } : {}),
    };
  }
  return { version: TOOL_DISPLAY_VERSION, kind: "tool", title: name, status };
}

/** Display for tool_start. */
export function toolStartDisplay(name: string, args: unknown): ToolDisplay {
  return base(name, args, "running");
}

/** Display for tool_end, from the tool's result (object or JSON text). */
export function toolEndDisplay(name: string, args: unknown, result: unknown, durationMs?: number): ToolDisplay {
  let value = result;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { /* plain text result */ }
  }
  const data = object(value);
  if (data && typeof data.error === "string" && !("exitCode" in data)) {
    return toolErrorDisplay(name, args, data.error, data.details, durationMs);
  }
  const display = base(name, args, "completed");
  if (durationMs !== undefined) display.durationMs = durationMs;
  if (display.kind !== "command" || !data) return display;
  const exitCode = Number.isInteger(data.exitCode) ? data.exitCode as number : null;
  const timedOut = data.timedOut === true || exitCode === 124;
  display.exitCode = exitCode;
  if (timedOut) display.timedOut = true;
  display.status = exitCode === 0 ? "completed" : exitCode === 130 && !timedOut ? "stopped" : "failed";
  const stdout = stream(data.stdout);
  const stderr = stream(data.stderr);
  if (stdout) display.stdout = stdout;
  if (stderr) display.stderr = stderr;
  return display;
}

/** Display for tool_error. */
export function toolErrorDisplay(name: string, args: unknown, error: unknown, details?: unknown, durationMs?: number): ToolDisplay {
  const message = typeof error === "string" ? error : "Tool failed";
  const outcome = object(details)?.outcome;
  const stopped = message === "Run stopped" || outcome === "cancelled";
  return {
    ...base(name, args, stopped ? "stopped" : "failed"),
    error: message.slice(0, TOOL_DISPLAY_LIMITS.error),
    ...(typeof outcome === "string" ? { outcome: outcome.slice(0, 40) } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/** Display for a saved tool result paired with its call. Works for transcripts written before displays existed. */
export function historyToolDisplay(name: string | undefined, args: unknown, content: string | undefined): ToolDisplay | undefined {
  if (!name) return undefined;
  return toolEndDisplay(name, args, content ?? "");
}

/** Display for an external runtime's activity (Codex items). */
export function runtimeActivityDisplay(activity: { name: string; status: string; output?: string; command?: string;
  exitCode?: number | null }): ToolDisplay {
  const raw = activity.status.toLowerCase();
  let status: ToolDisplayStatus = /progress|running|started|pending/.test(raw) ? "running"
    : /declin|cancel|interrupt|stop/.test(raw) ? "stopped"
      : /fail|error/.test(raw) ? "failed" : "completed";
  const exitCode = Number.isInteger(activity.exitCode) ? activity.exitCode as number : undefined;
  if (status === "completed" && exitCode !== undefined && exitCode !== 0) status = "failed";
  const command = typeof activity.command === "string" && activity.command ? clip(activity.command, TOOL_DISPLAY_LIMITS.command) : undefined;
  const output = stream(activity.output);
  return {
    version: TOOL_DISPLAY_VERSION, kind: command ? "command" : "tool", title: command ? "Command" : activity.name, status,
    ...(command ? { command: command.text, ...(command.truncated ? { commandTruncated: true } : {}) } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(output ? { output } : {}),
  };
}
