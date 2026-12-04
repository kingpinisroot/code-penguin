// PENGUIN: Sandbox manager - path validation and env sanitization (M3).
import path from "path";
import type { SandboxMode } from "./index.js";

const SENSITIVE_ENV_KEYS = [
  "PENGUIN_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "SSH_AUTH_SOCK",
  "AWS_SECRET_ACCESS_KEY",
  "GITHUB_TOKEN",
];

export class SandboxManager {
  private mode: SandboxMode;
  private denyPaths: string[];
  private workspaceRoot: string;

  constructor(mode: SandboxMode, denyPaths: string[], workspaceRoot: string = process.cwd()) {
    this.mode = mode;
    this.denyPaths = denyPaths.map(p => path.resolve(p));
    this.workspaceRoot = path.resolve(workspaceRoot);
  }

  validatePath(targetPath: string): void {
    const resolved = path.resolve(targetPath);

    // Check deny list
    for (const denied of this.denyPaths) {
      if (resolved === denied || resolved.startsWith(denied + path.sep)) {
        throw new Error(`Sandbox: access denied to protected path: ${resolved}`);
      }
    }

    if (this.mode === "off") return;

    // For read-only and workspace-write, must be within workspace
    if (!resolved.startsWith(this.workspaceRoot + path.sep) && resolved !== this.workspaceRoot) {
      throw new Error(`Sandbox: path outside workspace (${this.mode}): ${resolved}`);
    }
  }

  canWrite(): boolean {
    return this.mode === "workspace-write" || this.mode === "off";
  }

  sanitizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const cleaned: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(env)) {
      if (!SENSITIVE_ENV_KEYS.includes(key)) {
        cleaned[key] = value;
      }
    }
    return cleaned;
  }

  getMode(): SandboxMode {
    return this.mode;
  }
}
