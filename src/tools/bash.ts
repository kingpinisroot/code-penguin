// PENGUIN: bash tool - executes shell commands.
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { TOOL_REGISTRY, ToolSpec } from "./types.js";

const execAsync = promisify(exec);

export interface BashArgs {
  command: string;
  timeoutMs?: number;
  cwd?: string;
}

export interface BashResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export async function bash(args: BashArgs): Promise<BashResult> {
  const { command, timeoutMs = 30000, cwd } = args;
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024, // 10 MB
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (e: unknown) {
    const err = e as Error & { message: string; code?: number };
    return {
      stdout: err.message.includes("stdout") ? extractStdout(err.message) : "",
      stderr: err.message,
      exitCode: err.code ?? 1,
    };
  }
}

function extractStdout(msg: string): string {
  const m = msg.match(/stdout: '([^']*)'/);
  return m?.[1] ?? "";
}

// Register tool in the global tool registry
TOOL_REGISTRY.set("bash", {
  name: "bash",
  description: "Execute a bash shell command",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to execute" },
      timeoutMs: { type: "number", description: "Timeout in milliseconds", default: 30000 },
      cwd: { type: "string", description: "Working directory for the command" },
    },
    required: ["command"],
  },
} as ToolSpec);