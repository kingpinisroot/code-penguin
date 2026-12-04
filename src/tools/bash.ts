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

  if (typeof command !== "string" || command.trim() === "") {
    throw new Error("bash: command must be a non-empty string");
  }
  if (!Number.isFinite(timeoutMs)) {
    throw new Error("bash: timeoutMs must be a finite number");
  }
  if (cwd !== undefined && typeof cwd !== "string") {
    throw new Error("bash: cwd must be a string");
  }
  let resolvedCwd: string | undefined;
  if (cwd !== undefined) {
    resolvedCwd = await resolveSafePath(workspace, cwd, { allowAbsoluteWithinWorkspace: true });
  }
  const timeout = Math.min(Math.max(timeoutMs, 100), MAX_TIMEOUT_MS);

  return new Promise((resolve) => {
    // Explicit argv: bash -lc <command>. The executable is fixed, command is an argument — no shell interpolation of the executable.
    const child = spawn("/bin/bash", ["-lc", command], {
      cwd: resolvedCwd ?? workspace,
      env,
      detached: process.platform !== "win32",
    });

    let stdoutBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderrBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let timedOut = false;
    let closed = false;

    let timer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;

    const finish = (code: number | null) => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve({
        stdout: truncate(stdoutBuf),
        stderr: truncate(stderrBuf),
        exitCode: code ?? 1,
        timedOut,
      });
    };

    const appendCapped = (
      current: Buffer<ArrayBufferLike>,
      chunk: Buffer<ArrayBufferLike>,
    ): Buffer<ArrayBufferLike> => {
      if (current.length >= MAX_OUTPUT_BYTES) return current;
      const room = MAX_OUTPUT_BYTES - current.length;
      return Buffer.concat([current, chunk.subarray(0, room)]);
    };
    child.stdout.on("data", (d: Buffer) => {
      stdoutBuf = appendCapped(stdoutBuf, d);
    });
    child.stderr.on("data", (d: Buffer) => {
      stderrBuf = appendCapped(stderrBuf, d);
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      stderrBuf = Buffer.concat([stderrBuf, Buffer.from(String(err.message ?? err))]);
      finish(1);
    });

    child.on("close", (code: number | null) => {
      finish(code);
    });

    if (timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        let termSent = false;
        try {
          // Negative PID targets the detached process group so grandchildren die too.
          process.kill(-child.pid!, "SIGTERM");
          termSent = true;
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        }
        // A descendant that escaped the process group (setsid) can keep the
        // stdout/stderr pipes open forever. Never leave the model waiting just
        // because `close` has not fired.
        hardTimer = setTimeout(() => {
          if (termSent) {
            try {
              process.kill(-child.pid!, "SIGKILL");
            } catch {
              child.kill("SIGKILL");
            }
          }
          finish(124);
        }, 1_100);
        hardTimer.unref?.();
      }, timeout);
      timer.unref?.();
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
      timeoutMs: { type: "number", description: "Timeout in milliseconds", default: 30000, minimum: 100, maximum: 300000 },
      cwd: { type: "string", description: "Working directory for the command (resolved within workspace)" },
    },
    required: ["command"],
  },
} as ToolSpec);
