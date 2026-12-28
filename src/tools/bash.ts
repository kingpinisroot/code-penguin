// PENGUIN: bash tool - executes shell commands with explicit argv (no shell interpolation of the executable).
import { SandboxManager } from "../sandbox/manager.js";
import type { EnforcementReport } from "../sandbox/contract.js";
import { TOOL_REGISTRY, ToolSpec, ToolContext } from "./types.js";
import { resolveToolPath } from "./fsutil.js";
import { gitIdentity } from "./git-identity.js";

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_OUTPUT_BYTES = 200 * 1024; // 200 KiB per stream
const MAX_TIMEOUT_MS = 300000; // 5 min hard cap

export interface BashArgs {
  command: string;
  timeoutMs?: number;
  cwd?: string;
  /** Names of the user's secrets to set as environment variables (ToolContext.secretEnvironment). */
  secrets?: string[];
}

export interface BashResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  isolation: "bubblewrap-required" | "off";
  enforcement: EnforcementReport;
}

function truncate(buf: Buffer): string {
  if (buf.length <= MAX_OUTPUT_BYTES) return buf.toString("utf8");
  return buf.slice(0, MAX_OUTPUT_BYTES).toString("utf8") + "\n[output truncated]";
}

export async function bash(args: BashArgs, context?: ToolContext): Promise<BashResult> {
  const { command, timeoutMs = DEFAULT_TIMEOUT_MS, cwd, secrets } = args;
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
  if (secrets !== undefined && (!Array.isArray(secrets) || secrets.length > 8 || secrets.some((name) => typeof name !== "string"))) {
    throw new Error("bash: secrets must be a list of up to 8 secret names");
  }
  let secretEnvironment: Record<string, string> | undefined;
  if (secrets?.length) {
    if (!context?.secretEnvironment) throw new Error("bash: no secrets are available here. In the desktop app, ask the user with request_secret.");
    secretEnvironment = context.secretEnvironment([...new Set(secrets)]);
  }
  let resolvedCwd: string | undefined;
  if (cwd !== undefined) {
    resolvedCwd = await resolveToolPath(workspace, cwd || ".");
  }
  const timeout = Math.min(Math.max(timeoutMs, 100), MAX_TIMEOUT_MS);

  const sandbox = context?.sandbox ?? new SandboxManager(context?.readOnly ? "read-only" : "workspace-write", [], workspace);
  // The sandbox hides ~/.gitconfig: hand Git the user's own identity, so an agent never invents one.
  // Without a sandbox, Git already sees the user's configuration.
  const identity = sandbox.getMode() === "off" ? undefined : await gitIdentity(workspace);
  // Secrets go through the sandbox's tool environment: set for this command only, never sanitized away.
  const toolEnvironment = identity || secretEnvironment ? { ...identity, ...secretEnvironment } : undefined;
  const execution = await sandbox.execute("/bin/bash", ["--noprofile", "--norc", "-c", command],
    resolvedCwd ?? workspace, env ?? process.env, "ignore", context?.signal, toolEnvironment);
  const child = execution.child;
  return new Promise((resolve) => {
    let stdoutBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderrBuf: Buffer<ArrayBufferLike> = execution.warnings?.length
      ? Buffer.from(execution.warnings.join("\n") + "\n") : Buffer.alloc(0);
    let timedOut = false;
    let closed = false;

    let timer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;

    const finish = async (code: number | null) => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      if (hardTimer) clearTimeout(hardTimer);
      context?.signal?.removeEventListener("abort", stop);
      const late = await execution.settled?.();
      if (late?.length) stderrBuf = Buffer.concat([stderrBuf, Buffer.from(late.join("\n") + "\n")]);
      if (code !== 0 && execution.failureWarnings?.length) {
        stderrBuf = Buffer.concat([Buffer.from(execution.failureWarnings.join("\n") + "\n"), stderrBuf]);
      }
      resolve({
        stdout: truncate(stdoutBuf),
        stderr: truncate(stderrBuf),
        exitCode: code ?? 1,
        timedOut,
        isolation: sandbox.getMode() === "off" ? "off" : "bubblewrap-required",
        enforcement: execution.enforcement,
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
      void finish(1);
    });

    child.on("close", (code: number | null) => {
      void finish(code);
    });

    function stop() {
      if (hardTimer || closed) return;
      try { process.kill(-child.pid!, "SIGTERM"); } catch { child.kill("SIGTERM"); }
      // A host-mode descendant can retain its parent's pipes. Bound the wait.
      hardTimer = setTimeout(() => {
        try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        void finish(timedOut ? 124 : 130);
      }, 1_100);
      hardTimer.unref?.();
    }
    context?.signal?.addEventListener("abort", stop, { once: true });
    if (context?.signal?.aborted) stop();
    timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
    timer.unref?.();
  });
}

TOOL_REGISTRY.set("bash", {
  name: "bash",
  description: "Run Bash under the configured OS isolation and approval policy. Inside Bubblewrap the project is /workspace and cwd is workspace-relative. Output and runtime are bounded.",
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
