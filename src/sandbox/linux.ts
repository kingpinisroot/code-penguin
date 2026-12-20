import { measureSandboxSetup } from "../core/run-timing.js";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import type { SandboxMode, SandboxNetwork } from "./index.js";
import type { EnforcementReport, RuntimeLink, RuntimeMount, SandboxPolicy, SandboxProcess, SandboxProvider, SandboxRequest } from "./contract.js";
import { SandboxFailure } from "./contract.js";
import { nativeFs as fs } from "./native-fs.js";

const BWRAP = "/usr/bin/bwrap";
const VISIBLE_WORKSPACE = "/workspace";
const MAX_ENTRIES = 150_000;
// Bounded parallelism for per-entry lstat calls: libuv serves them from a
// small thread pool, so issuing one at a time leaves it mostly idle.
const STAT_BATCH = 128;

export const LINUX_ISOLATION = {
  namespaces: ["user", "mount", "PID", "IPC", "UTS", "cgroup"],
  capabilities: "dropped; no_new_privs set by Bubblewrap",
  seccomp: "amd64 filter for socket families, keyring, tracing, BPF, perf, io_uring and namespace entry",
  filesystem: "read-only system runtime, isolated home and temporary files, one workspace mount",
};

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith("../") && !path.isAbsolute(relative);
}

function decodeMountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

// Linux x86_64 UAPI syscall numbers and classic BPF opcodes from linux/filter.h.
function seccompFilter(): Buffer {
  const ld = 0x20, jeq = 0x15, jset = 0x45, ret = 0x06;
  const deny = 0x00050001, allow = 0x7fff0000, kill = 0x80000000;
  const instructions = [
    [ld, 0, 0, 4], [jeq, 1, 0, 0xc000003e], [ret, 0, 0, kill], // AUDIT_ARCH_X86_64
    [ld, 0, 0, 0], [jset, 0, 1, 0x40000000], [ret, 0, 0, kill], // reject x32 ABI
    ...[101, 248, 249, 250, 272, 298, 308, 321, 323, 425, 426, 427].flatMap((call) =>
      [[jeq, 0, 1, call], [ret, 0, 0, deny]]),
    [jeq, 0, 4, 41], // socket(); permit AF_INET and AF_INET6 only
    [ld, 0, 0, 16], [jeq, 2, 0, 2], [jeq, 1, 0, 10], [ret, 0, 0, deny],
    [ret, 0, 0, allow],
  ];
  const buffer = Buffer.alloc(instructions.length * 8);
  for (const [index, [code, yes, no, value]] of instructions.entries()) {
    buffer.writeUInt16LE(code, index * 8);
    buffer.writeUInt8(yes, index * 8 + 2);
    buffer.writeUInt8(no, index * 8 + 3);
    buffer.writeUInt32LE(value, index * 8 + 4);
  }
  return buffer;
}

interface LinuxSandboxOptions {
  workspace: string;
  cwd: string;
  mode: Exclude<SandboxMode, "off">;
  network: SandboxNetwork;
  toolEnvironment?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtimeMounts?: readonly RuntimeMount[];
  runtimeLinks?: readonly RuntimeLink[];
  runtimePathDirs?: readonly string[];
  /** Owner-approved host read roots (mounted read-only). */
  readPaths?: readonly string[];
  /** Absolute deny paths, used to mask read roots. */
  denyPaths?: readonly string[];
  /**
   * Verified active plugin directories (`<state>/plugins/<id>`, real paths),
   * mounted read-only. Their contents are scanned so denied names, links and
   * special files stay masked.
   */
  pluginReadRoots?: readonly string[];
  denied: (absolute: string, relative: string) => boolean;
}

/**
 * /tmp is a private writable tmpfs; /proc, /dev, /sys and /run are kernel or
 * host interfaces that must not be exposed to an isolated shell.
 */
function isPrivateRuntime(root: string): boolean {
  return root === "/tmp" || root === "/" ||
    ["/proc", "/dev", "/sys", "/run"].some((guard) => root === guard || inside(root, guard) || inside(guard, root));
}

/** Whether the sandbox mounts `root` (a real `.../plugins/<id>` path) read-only next to the real `workspace` path. */
export function mountsPluginRoot(root: string, workspace: string): boolean {
  return path.isAbsolute(root) && path.basename(path.dirname(root)) === "plugins" &&
    /^[a-z0-9][a-z0-9-]{0,62}$/.test(path.basename(root)) && !isPrivateRuntime(root) &&
    !inside(workspace, root) && !inside(root, workspace);
}

export async function dedicatedWorkspace(directory: string): Promise<string> {
  const workspace = await fs.realpath(directory);
  const userHome = await fs.realpath(homedir());
  if (workspace.split("/").filter(Boolean).length < 2 || inside(workspace, userHome) ||
      ["/usr", "/etc", "/proc", "/sys", "/dev", "/run", "/bin", "/lib", "/lib64"].some((root) => inside(root, workspace))) {
    throw new Error("Choose a dedicated project directory outside system paths and the account home root.");
  }
  return workspace;
}

export async function linuxSandboxArgs(options: LinuxSandboxOptions, handles?: FileHandle[]): Promise<string[]> {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Linux amd64 is required for the Bubblewrap sandbox.");
  }
  const workspace = await dedicatedWorkspace(options.workspace);
  const workspaceInfo = await fs.stat(workspace, { bigint: true });
  if (!workspaceInfo.isDirectory()) throw new Error("The project must be a directory.");
  const cwd = await fs.realpath(options.cwd);
  if (!inside(workspace, cwd) || options.denied(workspace, ".")) throw new Error("The project or command working directory is protected.");
  const mounts = (await fs.readFile("/proc/self/mountinfo", "utf8")).split("\n");
  if (mounts.some((line) => {
    const target = decodeMountPath(line.split(" ")[4] ?? "");
    return path.isAbsolute(target) && target !== workspace && inside(workspace, target);
  })) throw new Error("The project contains a nested mount. Choose a workspace without nested mounts.");

  const args = [
    "--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup",
    ...(options.network !== "host" ? ["--unshare-net"] : []),
    "--new-session", "--die-with-parent", "--hostname", "code-penguin", "--cap-drop", "ALL", "--seccomp", "3",
    "--clearenv", "--setenv", "PATH", ["/usr/bin", "/bin", ...(options.runtimePathDirs ?? [])].join(":"), "--setenv", "LANG", "C.UTF-8",
    "--setenv", "HOME", "/tmp/penguin-home", "--setenv", "TMPDIR", "/tmp",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/tmp/penguin-home",
    "--ro-bind", "/usr", "/usr",
  ];
  if (await fs.stat("/usr/lib/os-release").then((info) => info.isFile(), () => false)) {
    args.push("--symlink", "/usr/lib/os-release", "/etc/os-release");
  }
  for (const directory of ["/bin", "/sbin", "/lib", "/lib64"]) {
    const info = await fs.lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info?.isSymbolicLink()) args.push("--symlink", await fs.readlink(directory), directory);
    else if (info?.isDirectory()) args.push("--ro-bind", directory, directory);
  }
  for (const directory of ["/usr/local", "/usr/lib/wsl"]) {
    if (await fs.stat(directory).then((stat) => stat.isDirectory(), () => false)) {
      args.push("--tmpfs", directory, "--remount-ro", directory);
    }
  }
  if (options.network === "host") {
    for (const location of ["/etc/resolv.conf", "/etc/hosts", "/etc/ssl/certs"]) {
      args.push("--ro-bind-try", location, location);
    }
  }
  // Explicit owner-approved read roots. They are mounted before the workspace
  // so a workspace nested inside a read root stays writable. Deny paths below
  // a read root are masked again; basename deny rules cannot be enumerated for
  // an arbitrary host tree and are enforced by the built-in tools instead.
  // The actual launcher passes its fd table. Keep each root pinned until
  // Bubblewrap takes over, including during the potentially long tree scan.
  async function bindRoot(source: string, destination: string, expected: BigIntStats, writable = false) {
    if ((!expected.isDirectory() && !expected.isFile()) || await fs.realpath(source) !== source) {
      throw new Error(`Unsafe sandbox mount source: ${source}`);
    }
    if (!handles) {
      args.push(writable ? "--bind" : "--ro-bind", source, destination);
      return;
    }
    const handle = await fs.open(source, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const fd = 6 + handles.length;
    handles.push(handle);
    const info = await handle.stat({ bigint: true });
    if (info.dev !== expected.dev || info.ino !== expected.ino || await fs.readlink(`/proc/self/fd/${handle.fd}`) !== source) {
      throw new Error("Sandbox mount changed during setup.");
    }
    args.push(writable ? "--bind-fd" : "--ro-bind-fd", String(fd), destination);
  }
  const readRoots: string[] = [];
  for (const root of options.readPaths ?? []) {
    if (!path.isAbsolute(root)) continue;
    if (isPrivateRuntime(root)) {
      throw new Error(`sandbox.readPaths cannot contain ${root}: choose another directory so the sandbox's private runtime stays intact.`);
    }
    if (inside(workspace, root) || options.denied(root, ".")) continue;
    const info = await fs.lstat(root, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) continue;
    await bindRoot(root, root, info);
    readRoots.push(root);
  }
  const deferredReadOnly: string[] = [];
  for (const denied of options.denyPaths ?? []) {
    if (!path.isAbsolute(denied) || inside(workspace, denied)) continue;
    const exposed = readRoots.some((root) => path.isAbsolute(root) && root !== "/" && inside(root, denied));
    if (!exposed) continue;
    const info = await fs.lstat(denied).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) continue;
    if (info.isSymbolicLink() || await fs.realpath(denied) !== denied || (!info.isFile() && !info.isDirectory())) {
      throw new Error("Protected read-root path is unsafe or a symlink.");
    }
    if (info.isDirectory()) {
      args.push("--tmpfs", denied);
      // Defer --remount-ro on a masked ancestor (such as stateDirectory under a
      // broad read root) until after pluginReadRoots mount onto that tmpfs.
      if ((options.pluginReadRoots ?? []).some((root) => path.isAbsolute(root) && root !== denied && inside(denied, root))) {
        deferredReadOnly.push(denied);
      } else {
        args.push("--remount-ro", denied);
      }
    } else if (info.isFile()) args.push("--ro-bind", "/dev/null", denied);
  }
  // Plugin directories are the only state-directory paths a shell may see.
  // Each must be a real `.../plugins/<id>` directory; the state directory,
  // the plugins folder and the registry are never mounted.
  // They are mounted after the read-root deny masks so a masked state
  // directory under a broad read root cannot hide them.
  for (const root of options.pluginReadRoots ?? []) {
    if (!mountsPluginRoot(root, workspace) || options.denied(root, ".")) continue;
    const info = await fs.lstat(root, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info?.isDirectory() || info.isSymbolicLink()) continue;
    await bindRoot(root, root, info);
    await maskPluginTree(root, info, args, options.denied, options.signal);
  }
  for (const denied of deferredReadOnly) args.push("--remount-ro", denied);
  await bindRoot(workspace, VISIBLE_WORKSPACE, workspaceInfo, options.mode === "workspace-write");

  let entries = 0;
  const hardlinks = new Map<string, { links: number; paths: string[] }>();
  const directories = new Map<string, string[]>();
  function mask(relative: string, directory: boolean) {
    if (inside(path.join(workspace, relative), cwd)) throw new Error("The command working directory is protected.");
    const mount = path.join(VISIBLE_WORKSPACE, relative);
    if (directory) args.push("--tmpfs", mount, "--remount-ro", mount);
    else args.push("--ro-bind", "/dev/null", mount);
  }
  async function maskProtected(entryPath: string, directory: string, expected: BigIntStats): Promise<void> {
    const handle = await fs.open(entryPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
      if (directory && error.code === "ENOENT") return;
      throw error;
    });
    if (!handle) return;
    try {
      const current = await handle.stat({ bigint: true });
      if (current.dev !== expected.dev || current.ino !== expected.ino) {
        throw new Error("A project directory was replaced during sandbox setup. Retry when the directory is stable.");
      }
      // Keep directory traversal anchored to the inspected parent even if it is renamed.
      const openedDirectory = `/proc/self/fd/${handle.fd}`;
      const names = await fs.readdir(openedDirectory);
      const relativePath = (name: string) => directory ? `${directory}/${name}` : name;
      const children = names.map(relativePath);
      for (let offset = 0; offset < names.length; offset += STAT_BATCH) {
        const batch = names.slice(offset, offset + STAT_BATCH);
        for (const name of batch) {
          options.signal?.throwIfAborted();
          if (++entries > MAX_ENTRIES) throw new Error("Workspace exceeds the sandbox inspection limit.");
        }
        // Editors and build tools may replace ordinary entries between readdir and lstat.
        const stats = await Promise.all(batch.map((name) => fs.lstat(`${openedDirectory}/${name}`, { bigint: true })
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          })));
        for (const [index, name] of batch.entries()) {
          const info = stats[index];
          if (!info) continue;
          const relative = relativePath(name);
          const denied = options.denied(`${workspace}/${relative}`, relative);
          if (info.isSymbolicLink()) {
            if (denied) throw new Error(`Protected workspace path is a symlink: ${relative}`);
            continue;
          }
          if (denied || !info.isDirectory() && !info.isFile()) mask(relative, info.isDirectory());
          else if (info.isDirectory()) await maskProtected(`${openedDirectory}/${name}`, relative, info);
          else if (info.nlink > 1n) {
            const key = `${info.dev}:${info.ino}`;
            const group = hardlinks.get(key) ?? { links: Number(info.nlink), paths: [] };
            group.paths.push(relative);
            hardlinks.set(key, group);
          }
        }
      }
      directories.set(directory, children);
    } finally {
      await handle.close();
    }
  }
  await maskProtected(workspace, "", workspaceInfo);
  const linkMasks = new Map<string, boolean>();
  for (const { links, paths } of hardlinks.values()) {
    if (links !== paths.length) for (const relative of paths) linkMasks.set(relative, false);
  }
  if (linkMasks.size > 1_000) {
    // Per-file mounts are costly in dependency stores full of external hard links.
    for (const [directory, children] of directories) {
      if (!directory || !children.length || inside(path.join(workspace, directory), cwd) ||
          !children.every((child) => linkMasks.has(child))) continue;
      for (const child of children) linkMasks.delete(child);
      linkMasks.set(directory, true);
    }
  }
  for (const [relative, directory] of linkMasks) mask(relative, directory);
  const currentWorkspace = await fs.lstat(workspace, { bigint: true });
  if (!currentWorkspace.isDirectory() || currentWorkspace.dev !== workspaceInfo.dev || currentWorkspace.ino !== workspaceInfo.ino) {
    throw new Error("The project directory was replaced during sandbox setup. Reopen the project and retry.");
  }
  const runtimeDirectories = new Set<string>();
  const addParents = (target: string, includeTarget = false) => {
    let current = includeTarget ? target : path.dirname(target);
    while (current !== "/") {
      runtimeDirectories.add(current);
      current = path.dirname(current);
    }
  };
  for (const mount of options.runtimeMounts ?? []) addParents(mount.destination, mount.directory);
  for (const link of options.runtimeLinks ?? []) addParents(link.destination);
  for (const directory of options.runtimePathDirs ?? []) addParents(directory, true);
  const existingDirectories = new Set([
    "/tmp", "/tmp/penguin-home", "/proc", "/dev", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/workspace",
    "/usr/local", "/usr/lib/wsl", "/etc",
  ]);
  for (const directory of [...runtimeDirectories].sort((a, b) => a.split(path.sep).length - b.split(path.sep).length)) {
    if (!existingDirectories.has(directory)) args.push("--dir", directory);
  }
  for (const [index, mount] of (options.runtimeMounts ?? []).entries()) {
    if (mount.directory) args.push("--dir", mount.destination);
    // A read root already holds the file, and no mount point can be created on its read-only mount.
    else if (!readRoots.some((root) => inside(root, mount.destination))) args.push("--file", "5", mount.destination);
    args.push("--ro-bind-fd", String(6 + index), mount.destination);
  }
  for (const link of options.runtimeLinks ?? []) args.push("--symlink", link.target, link.destination);
  args.push("--remount-ro", "/", "--chdir", path.join(VISIBLE_WORKSPACE, path.relative(workspace, cwd)), "--");
  return args;
}

const MAX_PLUGIN_ENTRIES = 4000;

/** Mask denied names, symlinks, special files and hard-linked files below a mounted plugin root. */
async function maskPluginTree(
  root: string, rootInfo: BigIntStats, args: string[], denied: LinuxSandboxOptions["denied"], signal?: AbortSignal,
) {
  let entries = 0;
  const visit = async (entryPath: string, logicalPath: string, expected: BigIntStats, depth: number): Promise<void> => {
    if (depth > 32) throw new Error("Plugin directory nesting exceeds the sandbox limit.");
    const handle = await fs.open(entryPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
      if (depth > 0 && error.code === "ENOENT") return;
      throw error;
    });
    if (!handle) return;
    try {
      const current = await handle.stat({ bigint: true });
      if (current.dev !== expected.dev || current.ino !== expected.ino) {
        throw new Error("A plugin directory was replaced during sandbox setup.");
      }
      const opened = `/proc/self/fd/${handle.fd}`;
      const names = await fs.readdir(opened);
      for (let offset = 0; offset < names.length; offset += STAT_BATCH) {
        const batch = names.slice(offset, offset + STAT_BATCH);
        for (const name of batch) {
          signal?.throwIfAborted();
          if (++entries > MAX_PLUGIN_ENTRIES) throw new Error("Plugin directory exceeds the sandbox inspection limit.");
        }
        const stats = await Promise.all(batch.map((name) => fs.lstat(`${opened}/${name}`, { bigint: true })
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          })));
        for (const [index, name] of batch.entries()) {
          const info = stats[index];
          if (!info) continue;
          const childPath = `${opened}/${name}`;
          const childLogical = `${logicalPath}/${name}`;
          // Installed plugins hold only regular files and folders; anything else is refused.
          if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
            throw new Error(`Plugin directory contains an unsafe entry: ${childLogical}`);
          }
          if (info.isDirectory()) {
            if (denied(childLogical, childLogical)) args.push("--tmpfs", childLogical, "--remount-ro", childLogical);
            else await visit(childPath, childLogical, info, depth + 1);
          } else if (info.nlink > 1n || denied(childLogical, childLogical)) args.push("--ro-bind", "/dev/null", childLogical);
        }
      }
    } finally {
      await handle.close();
    }
  };
  await visit(root, root, rootInfo, 0);
}

export type ToolChild = ChildProcessByStdio<Writable | null, Readable, Readable>;

export async function spawnIsolated(
  command: string, argv: string[], options: LinuxSandboxOptions, stdin: "ignore" | "pipe",
): Promise<ToolChild> {
  const runtimeHandles = [] as Awaited<ReturnType<typeof fs.open>>[];
  let child: ToolChild | undefined;
  try {
    for (const mount of options.runtimeMounts ?? []) {
      const handle = await fs.open(mount.source,
        constants.O_RDONLY | constants.O_NOFOLLOW | (mount.directory ? constants.O_DIRECTORY : 0));
      const info = await handle.stat({ bigint: true });
      if (info.dev.toString() !== mount.dev || info.ino.toString() !== mount.ino ||
          (mount.directory ? !info.isDirectory() : !info.isFile())) {
        await handle.close();
        throw new Error(`Sandbox runtime path changed during setup: ${mount.source}`);
      }
      runtimeHandles.push(handle);
    }
    const args = await measureSandboxSetup(() => linuxSandboxArgs(options, runtimeHandles));
    options.signal?.throwIfAborted();
    const variables = Object.entries(options.toolEnvironment ?? {}).flatMap(([name, value]) => {
      if (value === undefined) return [];
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || value.includes("\0")) {
        throw new Error("Invalid environment for isolated tool.");
      }
      return ["--setenv", name, value];
    });
    for (const directory of options.runtimePathDirs ?? []) {
      if (!path.isAbsolute(directory) || directory.includes("\0") || directory.includes(":")) {
        throw new Error("Invalid sandbox runtime PATH directory.");
      }
    }
    child = spawn(BWRAP, ["--args", "4", "--", command, ...argv], {
      stdio: [stdin, "pipe", "pipe", "pipe", "pipe", "pipe", ...runtimeHandles.map(({ fd }) => fd)],
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      detached: true,
    }) as ToolChild;
    const filter = child.stdio[3] as Writable;
    // The launcher cannot run the target until it successfully loads the filter.
    filter.on("error", () => {});
    filter.end(seccompFilter());
    const config = child.stdio[4] as Writable;
    config.on("error", () => {});
    config.end([...args.slice(0, -1), ...variables].join("\0") + "\0");
    const emptyFile = (child.stdio as unknown as Array<Writable | Readable | null | undefined>)[5] as Writable;
    emptyFile.on("error", () => {});
    emptyFile.end();
    await once(child, "spawn");
    return child;
  } finally {
    await Promise.all(runtimeHandles.map((handle) => handle.close().catch(() => undefined)));
  }
}

export class LinuxBubblewrapProvider implements SandboxProvider {
  readonly name = "bubblewrap";

  enforcement(policy: SandboxPolicy): EnforcementReport {
    const required = ["process isolation", "workspace filesystem policy", "seccomp policy", policy.network === "blocked" ? "network isolation" : "host network policy"];
    if (process.platform !== "linux" || process.arch !== "x64") {
      return { provider: this.name, status: "unavailable", mode: policy.mode, network: policy.network,
        required, enforced: [], missing: required, limitations: ["Bubblewrap requires Linux amd64."] };
    }
    try { accessSync(BWRAP, constants.X_OK); }
    catch {
      return { provider: this.name, status: "unavailable", mode: policy.mode, network: policy.network,
        required, enforced: [], missing: required, limitations: [`Bubblewrap is not executable at ${BWRAP}.`] };
    }
    return { provider: this.name, status: "full", mode: policy.mode, network: policy.network,
      required, enforced: required, missing: [],
      limitations: policy.network === "host" ? ["Host networking is enabled by explicit sandbox policy."] : [] };
  }

  async execute(request: SandboxRequest, policy: SandboxPolicy): Promise<SandboxProcess> {
    const report = this.enforcement(policy);
    if (report.status === "unavailable") {
      throw new SandboxFailure("backend-unavailable", report.limitations.join(" "), report);
    }
    if (policy.mode === "off") throw new SandboxFailure("backend-unavailable", "Bubblewrap cannot execute an off-mode policy.", report);
    try {
      return await spawnIsolated(request.command, request.args, {
        workspace: policy.workspaceRoot, cwd: request.cwd, mode: policy.mode, network: policy.network,
        signal: request.signal, toolEnvironment: request.toolEnvironment,
        runtimeMounts: request.runtimeMounts, runtimeLinks: request.runtimeLinks, runtimePathDirs: request.runtimePathDirs,
        readPaths: policy.readPaths, denyPaths: policy.denyPaths, pluginReadRoots: policy.pluginReadRoots,
        denied: (absolute, relative) => policy.isPathDenied(absolute) || policy.isPathDenied(relative),
      }, request.stdin);
    } catch (error) {
      if (error instanceof SandboxFailure) throw error;
      if (request.signal?.aborted) throw error;
      throw new SandboxFailure("setup-failed", `Sandbox setup failed: ${error instanceof Error ? error.message : String(error)}`, report);
    }
  }
}
