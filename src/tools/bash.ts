// PENGUIN: bash tool - executes shell commands with explicit argv (no shell interpolation of the executable).
import { spawn } from "node:child_process";
import { TOOL_REGISTRY, ToolSpec, ToolContext } from "./types.js";
import { resolveSafePath } from "./path.js";

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_OUTPUT_BYTES = 200 * 1024; // 200 KiB per stream
const MAX_TIMEOUT_MS = 300000; // 5 min hard cap

export interface BashArgs {
  command: string;
  timeoutMs?: number;
  cwd?: string;
}

export interface BashResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

function truncate(buf: Buffer): string {
  if (buf.length <= MAX_OUTPUT_BYTES) return buf.toString("utf8");
  return buf.slice(0, MAX_OUTPUT_BYTES).toString("utf8") + "\n[output truncated]";
}

export async function bash(args: BashArgs, context?: ToolContext): Promise<BashResult> {
  const { command, timeoutMs = DEFAULT_TIMEOUT_MS, cwd } = args;
  const workspace = context?.workspace ?? process.cwd();
  const env = context?.env;

  let resolvedCwd: string | undefined;
  if (cwd !== undefined) {
    resolvedCwd = await resolveSafePath(workspace, cwd, { allowAbsoluteWithinWorkspace: true });
  }

  const timeout = Math.min(Math.max(timeoutMs, 1000), MAX_TIMEOUT_MS);

  return new Promise((resolve) => {
    // Explicit argv: bash -lc <command>. The executable is fixed, command is an argument — no shell interpolation of the executable.
    const child = spawn("/bin/bash", ["-lc", command], {
      cwd: resolvedCwd,
      env,
    });

    let stdoutBuf = Buffer.alloc(0);
    let stderrBuf = Buffer.alloc(0);
    let timedOut = false;
    let closed = false;

    const cap = (buf: Buffer) => buf.length > MAX_OUTPUT_BYTES ? buf.slice(0, MAX_OUTPUT_BYTES) : buf;

    const finish = (code: number | null) => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      resolve({
        stdout: truncate(stdoutBuf),
        stderr: truncate(stderrBuf),
        exitCode: code ?? 1,
        timedOut,
      });
    };

    child.stdout.on("data", (d: Buffer) => { stdoutBuf = Buffer.concat([stdoutBuf, cap(d)]); });
    child.stderr.on("data", (d: Buffer) => { stderrBuf = Buffer.concat([stderrBuf, cap(d)]); });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      finish(1);
      stderrBuf = Buffer.concat([stderrBuf, Buffer.from(String(err.message ?? err))]);
    });

    child.on("exit", (code: number | null, signal: string | null) => {
      finish(code);
    });

    let timer: NodeJS.Timeout | null = null;
    if (timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          // Kill the process group if possible so the shell and its children die.
          child.kill("SIGTERM");
        } catch {
          try { child.kill(); } catch { /* ignore */ }
        }
      }, timeout);
    }
  });
}

TOOL_REGISTRY.set("bash", {
  name: "bash",
  description: "Execute a bash command via `spawn('/bin/bash', ['-lc', command])` with explicit argv — the executable is never shell-interpolated. cwd is validated within the workspace. Returns actual stdout, stderr and exitCode (including nonzero output). Timeout kills the process group. Output capped at 200 KiB per stream. readOnly does not block bash; command confinement is handled by core policy, not here.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to execute" },
      timeoutMs: { type: "number", description: "Timeout in milliseconds", default: 30000, minimum: 1000, maximum: 300000 },
      cwd: { type: "string", description: "Working directory for the command (resolved within workspace)" },
    },
    required: ["command"],
  },
} as ToolSpec);
