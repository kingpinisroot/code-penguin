// PENGUIN: Sandbox manager - path validation and env sanitization (M3).
import path from "path";
import { homedir } from "node:os";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { SandboxMode, SandboxNetwork } from "./index.js";
import type { SandboxConfig } from "../config/index.js";
import { dedicatedWorkspace, LinuxBubblewrapProvider, LINUX_ISOLATION } from "./linux.js";
import { nativeFsSync } from "./native-fs.js";
import { fsPath, pathText, realPathSync } from "./path-bytes.js";

const { lstatSync, readlinkSync } = nativeFsSync;
import type { EnforcementReport, ProcessCompletion, SandboxExecution, SandboxPolicy, SandboxProcess, SandboxProvider, SandboxRequest } from "./contract.js";
import { SandboxFailure } from "./contract.js";
import { inPluginRoot, isDenied, type DenyRules } from "./deny-rules.js";
import { assertNotGitExecution } from "./git-execution.js";
import { resolveRuntimeVisibility } from "./runtime.js";
import { isInside, relativeInside } from "../util/pathContainment.js";

export const DEFAULT_DENY_PATHS = [
  "~/.ssh", "~/.gnupg", "~/.config", "~/.local/share/keyrings", "~/.password-store",
  // Sign-ins of the agent CLIs Penguin runs (Claude Code, Gemini and Antigravity, OpenCode).
  "~/.claude", "~/.claude.json", "~/.gemini", "~/.local/share/opencode", "~/.local/share/muse",
  ".env", ".ssh", ".gnupg", ".aws", ".kube", ".netrc", ".npmrc", ".docker", ".git-credentials", ".pypirc", ".codex",
  // The application's own process environment and memory are visible here.
  "/proc",
];

/** How long to wait for the last processes of a sandbox after its command. */
const SETTLE_MS = 2_000;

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

/**
 * `pluginReadRoots` are active plugin directories (`<stateDirectory>/plugins/<id>`).
 * They become readable, never writable; every other deny rule still applies inside them.
 */
export function createRuntimeSandbox(config: SandboxConfig | undefined, workspace: string, stateDirectory: string,
  plan: boolean, mode: SandboxMode = config?.mode ?? "workspace-write", pluginReadRoots: readonly string[] = []): SandboxManager {
  return new SandboxManager(plan ? "read-only" : mode, config?.denyPaths ?? [], workspace, config?.envAllowlist ?? [],
    plan ? "blocked" : config?.network ?? "blocked", stateDirectory, config?.allowExternalMcp ?? false,
    config?.runtimeExecutables ?? [], config?.readPaths ?? [], undefined, pluginReadRoots);
}

const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

// Node's string APIs would open the U+FFFD spelling. Only filesystem results may carry byte escapes.
function requireTextPath(value: string): void {
  if (!value.isWellFormed()) throw new Error("Sandbox: access denied to a non-UTF-8 path.");
}

export class SandboxManager {
  private readonly mode: SandboxMode;
  private readonly workspaceRoot: string;
  private readonly readPaths: string[];
  readonly denyRules: DenyRules;
  private envAllowlist: Set<string>;
  private readonly policy: SandboxPolicy;
  private readonly provider: SandboxProvider;

  constructor(
    mode: SandboxMode,
    denyPaths: string[],
    workspaceRoot: string = process.cwd(),
    envAllowlist: string[] = [],
    readonly network: SandboxNetwork = "blocked",
    stateDirectory?: string,
    readonly allowExternalMcp = false,
    runtimeExecutables: string[] = [],
    readPaths: string[] = [],
    provider?: SandboxProvider,
    pluginReadRoots: readonly string[] = [],
  ) {
    for (const input of [workspaceRoot, ...denyPaths, ...readPaths, ...runtimeExecutables, ...pluginReadRoots]) requireTextPath(input);
    if (stateDirectory) requireTextPath(stateDirectory);
    this.mode = mode;
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.envAllowlist = new Set(envAllowlist);
    const basenames = new Set<string>();
    const paths: string[] = [];
    const statePaths = new Set<string>();
    const patterns = [...DEFAULT_DENY_PATHS, ...denyPaths].map((pattern) => ({ pattern, state: false }));
    if (stateDirectory) patterns.push({ pattern: stateDirectory, state: true });
    const explicitDenied = new Set<string>();
    for (const { pattern, state } of patterns) {
      if (!pattern.includes("/") && !pattern.includes(path.sep) && !pattern.startsWith("~")) {
        basenames.add(pattern);
        continue;
      }
      const expanded = path.resolve(
        pattern.startsWith("~") ? path.join(homedir(), pattern.slice(1)) : path.resolve(this.workspaceRoot, pattern),
      );
      paths.push(expanded);
      if (!state) explicitDenied.add(expanded);
      else if (!explicitDenied.has(expanded)) statePaths.add(expanded);
      // Deny the real location as well, so a symlinked home or project
      // directory cannot reach a protected path under another name.
      const real = realPathOrUndefined(expanded);
      if (real && real !== expanded) {
        paths.push(real);
        if (!state) explicitDenied.add(real);
        else if (!explicitDenied.has(real)) statePaths.add(real);
      }
    }
    const verified = stateDirectory && (stateDirectory.includes("/") || stateDirectory.includes(path.sep))
      ? verifiedPluginRoots(pluginReadRoots, path.resolve(this.workspaceRoot, stateDirectory)) : [];
    // With the roots in place only the state rule yields; any other deny rule
    // covering a plugin directory (a home deny path, a denied name) removes it.
    const rules: DenyRules = { workspaceRoot: this.workspaceRoot, basenames, paths, statePaths, pluginRoots: verified };
    const pluginRoots = verified.filter((root) => !isDenied(rules, root));
    this.denyRules = Object.freeze({ ...rules, paths: Object.freeze(paths), pluginRoots: Object.freeze(pluginRoots) });
    this.readPaths = [...new Set(readPaths.map((pattern) => path.resolve(
      pattern.startsWith("~") ? path.join(homedir(), pattern.slice(1)) : pattern,
    )))].filter((entry) => !this.isPathDenied(entry));
    this.provider = provider ?? (mode === "off" ? new HostExecutionProvider() : new LinuxBubblewrapProvider());
    const required = mode === "off" ? [] : ["process isolation", "workspace filesystem policy", "seccomp policy", "network policy"];
    this.policy = Object.freeze({
      mode, workspaceRoot: this.workspaceRoot, network, allowExternalMcp,
      denyPaths: Object.freeze([...paths]), readPaths: Object.freeze([...this.readPaths]),
      pluginReadRoots: Object.freeze(pluginRoots.filter((root) => realPathOrUndefined(root) === root)),
      runtimeExecutables: Object.freeze([...runtimeExecutables]),
      required: Object.freeze(required),
      denyRules: this.denyRules,
      isPathDenied: (absolute: string, relative?: string) =>
        isDenied(this.denyRules, absolute) || (!!relative && isDenied(this.denyRules, relative)),
    });
  }

  /**
   * True when `absoluteOrWorkspaceRelativePath` is protected by the sandbox
   * deny list. Relative inputs resolve against the workspace root. Used as a
   * non-throwing predicate by recursive tools (grep/glob/listFiles) so they
   * can skip denied files instead of failing the whole search.
   */
  isPathDenied(absoluteOrWorkspaceRelativePath: string): boolean {
    return !absoluteOrWorkspaceRelativePath.isWellFormed() || isDenied(this.denyRules, absoluteOrWorkspaceRelativePath);
  }

  /**
   * Deny check for a path a tool will open. Symlinks are resolved so an alias
   * is judged by its real target; in protected modes the target must also be
   * a directory or a singly linked regular file.
   */
  isToolPathDenied(absolutePath: string): boolean {
    if (this.isPathDenied(absolutePath)) return true;
    let real: string;
    try {
      real = resolveRealPath(path.resolve(this.workspaceRoot, absolutePath));
    } catch {
      return true;
    }
    return isDenied(this.denyRules, real) || this.unsafeToolTarget(real);
  }

  private unsafeToolTarget(real: string): boolean {
    if (this.mode === "off") return false;
    try {
      const info = lstatSync(fsPath(real));
      return info.isFile() ? info.nlink > 1 : !info.isDirectory();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  /** Throw when `resolved` matches a deny rule. */
  assertPathAllowed(resolved: string): void {
    requireTextPath(resolved);
    this.assertAllowed(resolved);
  }

  private assertAllowed(resolved: string): void {
    if (this.denyRules.basenames.has(path.basename(resolved))) {
      throw new Error(`Sandbox: access denied to protected file: ${path.basename(resolved).toWellFormed()}`);
    }

    if (isDenied(this.denyRules, resolved)) {
      throw new Error(`Sandbox: access denied to protected path: ${resolved.toWellFormed()}`);
    }
  }

  /**
   * Validate a path a tool intends to read. Reading outside the workspace is
   * allowed in protected modes; deny rules and file-type checks still apply.
   */
  validateReadPath(targetPath: string): void {
    requireTextPath(targetPath);
    const resolved = path.resolve(targetPath);
    this.assertAllowed(resolved);
    const real = this.realTarget(resolved);
    if (this.unsafeToolTarget(real)) throw new Error(`Sandbox: access denied to nonregular or multiply linked path: ${resolved}`);
  }

  /**
   * Validate a path a tool intends to mutate. Writes remain confined to the
   * workspace in every protected mode, and never reach what Git runs on the
   * host: repository metadata, the active hooks folder, included Git config.
   */
  validateWritePath(targetPath: string): void {
    const place = this.validateWorkspacePath(targetPath);
    if (this.mode === "off") return;
    assertNotGitExecution(this.workspaceRoot, place.resolved);
    if (place.real !== place.resolved) assertNotGitExecution(place.workspace, place.real);
  }

  /**
   * Validate that a path lies in the writable workspace, without the Git rules
   * of `validateWritePath`: for a command's working directory, for reads an
   * external runtime asks about, and for files the user restores themselves.
   */
  validateWorkspacePath(targetPath: string): { resolved: string; real: string; workspace: string } {
    requireTextPath(targetPath);
    const resolved = path.resolve(targetPath);
    this.assertAllowed(resolved);

    const real = this.realTarget(resolved);
    // Plugin directories are readable only; no mode makes them writable.
    if (inPluginRoot(this.denyRules, resolved) || inPluginRoot(this.denyRules, real)) {
      throw new Error(`Sandbox: plugin files are read-only: ${resolved}`);
    }
    const workspace = realPathOrUndefined(this.workspaceRoot) ?? this.workspaceRoot;
    if (this.mode === "off") return { resolved, real, workspace };
    if (this.unsafeToolTarget(real)) throw new Error(`Sandbox: access denied to nonregular or multiply linked path: ${resolved}`);

    if (!isInside(this.workspaceRoot, resolved)) {
      throw new Error(`Sandbox: path outside workspace (${this.mode}): ${resolved}`);
    }
    // A symlink inside the workspace may point anywhere; the write lands on
    // its real target, which must stay inside the real workspace.
    if (!isInside(workspace, real)) {
      throw new Error(`Sandbox: path resolves outside workspace (${this.mode}): ${resolved} -> ${real.toWellFormed()}`);
    }
    return { resolved, real, workspace };
  }

  /** Real path of `resolved` with symlinks followed, checked against the deny list. */
  private realTarget(resolved: string): string {
    let real: string;
    try {
      real = resolveRealPath(resolved);
    } catch (error) {
      throw new Error(`Sandbox: cannot resolve path ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (real !== resolved) {
      if (isDenied(this.denyRules, real)) throw new Error(`Sandbox: access denied to protected path: ${resolved} -> ${real.toWellFormed()}`);
    }
    return real;
  }

  /** Backwards-compatible write validation. */
  validatePath(targetPath: string): void {
    this.validateWritePath(targetPath);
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

  async execute(
    command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin: "ignore" | "pipe", signal?: AbortSignal,
    toolEnvironment?: NodeJS.ProcessEnv,
  ): Promise<SandboxExecution> {
    signal?.throwIfAborted();
    requireTextPath(cwd);
    const enforcement = this.enforcement();
    if (this.mode !== "off" && enforcement.status !== "full") {
      throw new SandboxFailure("backend-unavailable", "Required sandbox enforcement is unavailable.", enforcement);
    }
    const runtime = this.mode === "off" ? undefined : await resolveRuntimeVisibility(
      this.policy.runtimeExecutables, this.policy, env, cwd,
    );
    return this.launch({
      command, args: [...args], cwd, env: this.sanitizeEnv(env), stdin, signal, toolEnvironment,
      runtimeMounts: runtime?.mounts, runtimeLinks: runtime?.links, runtimePathDirs: runtime?.pathDirs,
    }, enforcement);
  }

  private async launch(request: SandboxRequest, enforcement: EnforcementReport): Promise<SandboxExecution> {
    // A sandbox that had to be prepared again reports the same things once more.
    const warnings = new Set<string>();
    const failureWarnings = new Set<string>();
    let settled: Promise<readonly string[]> | undefined;
    const child = await this.provider.execute({
      ...request, onWarning: (warning, onlyOnFailure) => { (onlyOnFailure ? failureWarnings : warnings).add(warning); },
      onStart: (promise) => { settled = promise; },
    }, this.policy);
    return { child, enforcement, completion: processCompletion(child, request.signal),
      ...(settled ? { settled: () => Promise.race([settled!, delay(SETTLE_MS, [], { ref: false })]) } : {}),
      ...(warnings.size ? { warnings: [...warnings] } : {}), ...(failureWarnings.size ? { failureWarnings: [...failureWarnings] } : {}) };
  }

  async executeMcp(command: string, args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv,
    toolEnvironment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<SandboxExecution> {
    if (!this.permitsExternalMcp()) throw new SandboxFailure("policy-denied", "MCP is disabled by the sandbox policy.");
    if (cwd) requireTextPath(cwd);
    if (this.mode === "off") return this.execute(command, args, cwd ?? this.workspaceRoot, env, "pipe", signal, toolEnvironment);
    const enforcement = this.enforcement();
    if (enforcement.status !== "full") throw new SandboxFailure("backend-unavailable", "Required sandbox enforcement is unavailable.", enforcement);
    const workingDirectory = cwd ? (path.isAbsolute(cwd) ? cwd : path.resolve(this.workspaceRoot, cwd)) : this.workspaceRoot;
    const runtime = await resolveRuntimeVisibility(this.policy.runtimeExecutables, this.policy, env,
      workingDirectory, command, args);
    const projectPath = (value: string) => {
      const relative = path.isAbsolute(value) ? relativeInside(this.workspaceRoot, value) : undefined;
      return relative === undefined ? value : path.join("/workspace", relative);
    };
    return this.launch({
      command: projectPath(runtime.command ?? command), args: args.map(projectPath), cwd: workingDirectory,
      env: this.sanitizeEnv(env), stdin: "pipe", signal, toolEnvironment,
      runtimeMounts: runtime.mounts, runtimeLinks: runtime.links, runtimePathDirs: runtime.pathDirs,
    }, enforcement);
  }

  async spawn(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin: "ignore" | "pipe", signal?: AbortSignal,
    toolEnvironment?: NodeJS.ProcessEnv): Promise<SandboxProcess> {
    return (await this.execute(command, args, cwd, env, stdin, signal, toolEnvironment)).child;
  }

  async spawnMcp(command: string, args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv,
    toolEnvironment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<SandboxProcess> {
    return (await this.executeMcp(command, args, cwd, env, toolEnvironment, signal)).child;
  }

  enforcement(): EnforcementReport {
    return this.provider.enforcement(this.policy);
  }

  applicationNetworkEnforcement(): EnforcementReport {
    const approval = this.permitsExternalMcp();
    return {
      provider: "application-fetch", status: "partial", mode: this.mode, network: "application",
      required: ["explicit external MCP approval", "application-level network isolation"],
      enforced: approval ? ["explicit external MCP approval"] : [],
      missing: approval ? ["application-level network isolation"] : ["explicit external MCP approval", "application-level network isolation"],
      limitations: ["HTTP MCP fetch() runs in the application process; shell network isolation does not control it."],
    };
  }

  async validateWorkspace(): Promise<void> {
    if (this.mode !== "off") {
      const resolved = await dedicatedWorkspace(this.workspaceRoot);
      this.assertAllowed(resolved);
    }
  }

  permitsExternalMcp(): boolean {
    return this.mode === "off" || (this.mode === "workspace-write" && this.allowExternalMcp);
  }

  async diagnose() {
    if (this.mode === "off") return { status: "off", mode: this.mode, network: "host", detail: "Host execution explicitly enabled." } as const;
    try {
      const { child, settled } = await this.execute("/usr/bin/true", [], this.workspaceRoot, {}, "ignore");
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
      await settled?.();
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

/**
 * Keep only existing, non-symlinked plugin directories directly below
 * `<stateDirectory>/plugins`, returned both as given and as real paths.
 * The state directory, the plugins folder and registry files never qualify.
 */
function verifiedPluginRoots(roots: readonly string[], stateDirectory: string): string[] {
  const stateReal = realPathOrUndefined(stateDirectory) ?? stateDirectory;
  const pluginsReal = path.join(stateReal, "plugins");
  try {
    const info = lstatSync(fsPath(pluginsReal));
    if (!info.isDirectory() || info.isSymbolicLink()) return [];
  } catch { return []; }
  const verified = new Set<string>();
  for (const root of roots) {
    if (typeof root !== "string" || !path.isAbsolute(root) || root.includes("\0")) continue;
    const resolved = path.resolve(root);
    const id = path.basename(resolved);
    if (!PLUGIN_ID.test(id)) continue;
    let info;
    try { info = lstatSync(fsPath(resolved)); } catch { continue; }
    if (!info.isDirectory() || info.isSymbolicLink()) continue;
    const real = realPathOrUndefined(resolved);
    if (!real || path.dirname(real) !== pluginsReal || path.basename(real) !== id) continue;
    verified.add(real);
    if (path.dirname(resolved) === path.join(stateDirectory, "plugins")) verified.add(resolved);
  }
  return [...verified];
}

function realPathOrUndefined(target: string): string | undefined {
  try {
    return realPathSync(target);
  } catch {
    return undefined;
  }
}

const MAX_SYMLINK_HOPS = 40;

/**
 * Resolve every symlink in `target`, including dangling ones and links in
 * missing paths, the way open(O_CREAT) would follow them. Components that do
 * not exist yet are kept as written. Throws on symlink loops.
 */
export function resolveRealPath(target: string, hops = 0): string {
  if (hops > MAX_SYMLINK_HOPS) throw new Error("too many levels of symbolic links");
  try {
    return realPathSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  let info;
  try {
    info = lstatSync(fsPath(target));
  } catch {
    info = undefined;
  }
  if (info?.isSymbolicLink()) {
    const link = pathText(readlinkSync(fsPath(target), { encoding: "buffer" }));
    return resolveRealPath(path.resolve(path.dirname(target), link), hops + 1);
  }
  const parent = path.dirname(target);
  if (parent === target) return target;
  return path.join(resolveRealPath(parent, hops), path.basename(target));
}

class HostExecutionProvider implements SandboxProvider {
  readonly name = "host";

  enforcement(policy: SandboxPolicy): EnforcementReport {
    const missing = ["process isolation", "workspace filesystem policy", "network isolation"];
    return { provider: this.name, status: "partial", mode: policy.mode, network: "host", required: [],
      enforced: [], missing, limitations: ["Host execution has no Bubblewrap process, filesystem, or network isolation."] };
  }

  async execute(request: SandboxRequest): Promise<SandboxProcess> {
    const child = spawn(request.command, request.args, {
      cwd: request.cwd, env: { ...request.env, ...request.toolEnvironment },
      stdio: [request.stdin, "pipe", "pipe"], detached: process.platform !== "win32",
    }) as SandboxProcess;
    try { await once(child, "spawn"); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new SandboxFailure(code === "ENOENT" ? "runtime-unavailable" : "setup-failed",
        `Host process could not start: ${error instanceof Error ? error.message : String(error)}`);
    }
    return child;
  }
}

function processCompletion(child: SandboxProcess, signal?: AbortSignal): Promise<ProcessCompletion> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number | null, processSignal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (signal?.aborted) resolve({ status: "cancelled", code, signal: processSignal });
      else resolve({ status: "exited", code, signal: processSignal });
    };
    child.once("close", finish);
    if (child.exitCode !== null || child.signalCode !== null) {
      queueMicrotask(() => finish(child.exitCode, child.signalCode));
    }
  });
}
