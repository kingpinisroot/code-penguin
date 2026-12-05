// PENGUIN: Sandbox manager - path validation and env sanitization (M3).
import path from "path";
import { homedir } from "node:os";
import { lstatSync } from "node:fs";
import { once } from "node:events";
import { spawn } from "node:child_process";
import type { SandboxMode, SandboxNetwork } from "./index.js";
import type { SandboxConfig } from "../config/index.js";
import { dedicatedWorkspace, LINUX_ISOLATION, spawnIsolated, type ToolChild } from "./linux.js";

export const DEFAULT_DENY_PATHS = [
  "~/.ssh", "~/.gnupg", "~/.config", "~/.local/share/keyrings", "~/.password-store",
  ".env", ".ssh", ".gnupg", ".aws", ".kube", ".netrc", ".npmrc", ".docker", ".git-credentials", ".pypirc", ".codex",
];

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

export function createRuntimeSandbox(config: SandboxConfig | undefined, workspace: string, stateDirectory: string,
  plan: boolean, mode: SandboxMode = config?.mode ?? "workspace-write"): SandboxManager {
  return new SandboxManager(plan ? "read-only" : mode, config?.denyPaths ?? [], workspace, config?.envAllowlist ?? [],
    plan ? "blocked" : config?.network ?? "blocked", stateDirectory, config?.allowExternalMcp ?? false);
}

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
    readonly network: SandboxNetwork = "blocked",
    stateDirectory?: string,
    readonly allowExternalMcp = false,
  ) {
    this.mode = mode;
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.envAllowlist = new Set(envAllowlist);
    this.denyBasenames = new Set();
    this.denyPaths = [];
    for (const pattern of [...DEFAULT_DENY_PATHS, ...denyPaths, ...(stateDirectory ? [stateDirectory] : [])]) {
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
      if (this.denyBasenames.has(part) || (part.startsWith(".env.") && part !== ".env.example")) return true;
    }
    for (const denied of this.denyPaths) {
      if (resolved === denied || resolved.startsWith(denied.endsWith(path.sep) ? denied : denied + path.sep)) return true;
    }
    return false;
  }

  isToolPathDenied(absolutePath: string): boolean {
    if (this.isPathDenied(absolutePath)) return true;
    if (this.mode === "off") return false;
    try {
      const info = lstatSync(absolutePath);
      return info.isFile() ? info.nlink > 1 : !info.isDirectory() && !info.isSymbolicLink();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  /** Throw when `resolved` matches denyPaths/denyBasenames. */
  assertPathAllowed(resolved: string): void {
    if (this.denyBasenames.has(path.basename(resolved))) {
      throw new Error(`Sandbox: access denied to protected file: ${path.basename(resolved)}`);
    }

    if (this.isPathDenied(resolved)) {
      throw new Error(`Sandbox: access denied to protected path: ${resolved}`);
    }
  }

  validatePath(targetPath: string): void {
    const resolved = path.resolve(targetPath);
    this.assertPathAllowed(resolved);

    if (this.mode === "off") return;
    if (this.isToolPathDenied(resolved)) throw new Error(`Sandbox: access denied to nonregular or multiply linked path: ${resolved}`);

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

  async spawn(
    command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin: "ignore" | "pipe", signal?: AbortSignal,
    toolEnvironment?: NodeJS.ProcessEnv,
  ): Promise<ToolChild> {
    signal?.throwIfAborted();
    if (this.mode === "off") {
      const child = spawn(command, args, {
        cwd, env: { ...this.sanitizeEnv(env), ...toolEnvironment }, stdio: [stdin, "pipe", "pipe"], detached: process.platform !== "win32",
      }) as ToolChild;
      await once(child, "spawn");
      return child;
    }
    try {
      return await spawnIsolated(command, args, {
        workspace: this.workspaceRoot, cwd, mode: this.mode, network: this.network, signal, toolEnvironment,
        denied: (absolute, relative) => this.isPathDenied(absolute) || this.isPathDenied(relative),
      }, stdin);
    } catch (error) {
      throw new Error(`Sandbox setup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async spawnMcp(command: string, args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv,
    toolEnvironment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ToolChild> {
    if (!this.permitsExternalMcp()) throw new Error("MCP is disabled by the sandbox policy.");
    const projectPath = (value: string) => {
      if (this.mode === "off" || !path.isAbsolute(value)) return value;
      const relative = path.relative(this.workspaceRoot, value);
      return relative === ".." || relative.startsWith("../") || path.isAbsolute(relative) ? value : path.join("/workspace", relative);
    };
    return this.spawn(projectPath(command), args.map(projectPath), cwd ?? this.workspaceRoot, env, "pipe", signal, toolEnvironment);
  }

  async validateWorkspace(): Promise<void> {
    if (this.mode !== "off") {
      const resolved = await dedicatedWorkspace(this.workspaceRoot);
      this.assertPathAllowed(resolved);
    }
  }

  permitsExternalMcp(): boolean {
    return this.mode === "off" || (this.mode === "workspace-write" && this.allowExternalMcp);
  }

  async diagnose() {
    if (this.mode === "off") return { status: "off", mode: this.mode, network: "host", detail: "Host execution explicitly enabled." } as const;
    try {
      const child = await this.spawn("/usr/bin/true", [], this.workspaceRoot, {}, "ignore");
      const detail = await new Promise<string>((resolve) => {
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve("Bubblewrap probe timed out.");
        }, 30_000);
        child.stdout.resume();
        child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-1200); });
        child.once("error", (error) => { clearTimeout(timer); resolve(error.message); });
        child.once("close", (code) => {
          clearTimeout(timer);
          resolve(code === 0 ? "" : stderr.trim() || `Bubblewrap probe exited with code ${code}.`);
        });
      });
      if (detail) throw new Error(detail);
      return { status: "available", mode: this.mode, network: this.network, mechanisms: { ...LINUX_ISOLATION, namespaces: [...LINUX_ISOLATION.namespaces, ...(this.network === "blocked" ? ["network"] : [])] } } as const;
    } catch (error) {
      return { status: "blocked", mode: this.mode, network: this.network,
        detail: error instanceof Error ? error.message : String(error) } as const;
    }
  }

  getMode(): SandboxMode {
    return this.mode;
  }
}
