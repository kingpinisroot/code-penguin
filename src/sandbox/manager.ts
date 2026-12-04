// PENGUIN: Sandbox manager - path validation and env sanitization (M3).
import path from "path";
import { homedir } from "node:os";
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

const SENSITIVE_ENV_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;

export class SandboxManager {
  private mode: SandboxMode;
  private denyPaths: string[];
  private denyBasenames: Set<string>;
  private workspaceRoot: string;
  private envAllowlist: Set<string>;

  constructor(
    mode: SandboxMode,
    denyPaths: string[],
    workspaceRoot: string = process.cwd(),
    envAllowlist: string[] = [],
  ) {
    this.mode = mode;
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.envAllowlist = new Set(envAllowlist);
    this.denyBasenames = new Set();
    this.denyPaths = [];
    for (const pattern of denyPaths) {
      if (!pattern.includes("/") && !pattern.includes(path.sep) && !pattern.startsWith("~")) {
        this.denyBasenames.add(pattern);
        continue;
      }
      const expanded = pattern.startsWith("~")
        ? path.join(homedir(), pattern.slice(1))
        : path.resolve(this.workspaceRoot, pattern);
      this.denyPaths.push(path.resolve(expanded));
    }
  }

  /**
   * True when `absoluteOrWorkspaceRelativePath` is protected by the sandbox
   * deny list. Relative inputs resolve against the workspace root. Used as a
   * non-throwing predicate by recursive tools (grep/glob/listFiles) so they
   * can skip denied files instead of failing the whole search.
   */
  isPathDenied(absoluteOrWorkspaceRelativePath: string): boolean {
    const input = absoluteOrWorkspaceRelativePath;
    if (typeof input !== "string" || input.length === 0) return false;
    const resolved = input.startsWith("~")
      ? path.resolve(homedir(), input.slice(1).replace(/^[/\\]+/, ""))
      : path.resolve(this.workspaceRoot, input);

    // A denied basename protects that file at any depth, and a directory whose
    // name is denied protects everything below it as well.
    for (const part of resolved.split(path.sep)) {
      if (this.denyBasenames.has(part)) return true;
    }
    if (this.denyBasenames.has(path.basename(resolved))) return true;
    for (const denied of this.denyPaths) {
      if (resolved === denied || resolved.startsWith(denied + path.sep)) return true;
    }
    return false;
  }

  /** Throw when `resolved` matches denyPaths/denyBasenames. */
  assertPathAllowed(resolved: string): void {
    if (this.denyBasenames.has(path.basename(resolved))) {
      throw new Error(`Sandbox: access denied to protected file: ${path.basename(resolved)}`);
    }

    // Check deny list
    for (const denied of this.denyPaths) {
      if (resolved === denied || resolved.startsWith(denied + path.sep)) {
        throw new Error(`Sandbox: access denied to protected path: ${resolved}`);
      }
    }
  }

  validatePath(targetPath: string): void {
    const resolved = path.resolve(targetPath);
    this.assertPathAllowed(resolved);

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
      const sensitive = SENSITIVE_ENV_KEYS.includes(key) || SENSITIVE_ENV_PATTERN.test(key);
      if (sensitive && !this.envAllowlist.has(key)) continue;
      cleaned[key] = value;
    }
    return cleaned;
  }

  getMode(): SandboxMode {
    return this.mode;
  }
}
