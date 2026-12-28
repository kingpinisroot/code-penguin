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
import { fsPath, listNames, pathText, readLink, realPath, realPathSync } from "./path-bytes.js";
import { isInside as inside } from "../util/pathContainment.js";
import { isDenied, type DenyRules } from "./deny-rules.js";
import { hookScriptsFolder, isGitFolder, sandboxGitExecution, type GitExecution } from "./git-execution.js";
import { sanitizedGitConfig, serializeConfig } from "./git-metadata.js";
import type { ScanEvent } from "./workspace-scan.js";
import { workspaceScanner, type WorkspaceScanner } from "./workspace-scanner.js";

const BWRAP = "/usr/bin/bwrap";
const VISIBLE_WORKSPACE = "/workspace";
const MAX_ENTRIES = 150_000;

export const LINUX_ISOLATION = {
  namespaces: ["user", "mount", "PID", "IPC", "UTS", "cgroup"],
  capabilities: "dropped; no_new_privs set by Bubblewrap",
  seccomp: "amd64 filter for socket families, keyring, tracing, BPF, perf, io_uring and namespace entry",
  filesystem: "read-only system runtime, isolated home and temporary files, one workspace mount",
};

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
  denyRules: DenyRules;
}

type DenyCheck = (absolute: string, relative: string) => boolean;
/** What a mount source was inspected as; `bindRoot` refuses anything else. */
type Identity = Pick<BigIntStats, "dev" | "ino" | "isDirectory" | "isFile">;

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
  const workspace = await realPath(directory);
  const userHome = await realPath(homedir());
  if (workspace.split("/").filter(Boolean).length < 2 || inside(workspace, userHome) ||
      ["/usr", "/etc", "/proc", "/sys", "/dev", "/run", "/bin", "/lib", "/lib64"].some((root) => inside(root, workspace))) {
    throw new Error("Choose a dedicated project directory outside system paths and the account home root.");
  }
  return workspace;
}

/**
 * Build the Bubblewrap arguments. `data` collects file contents that are mounted with `--ro-bind-data`:
 * the launcher passes them as pipes on the descriptors after `handles`, in order.
 */
export async function linuxSandboxArgs(options: LinuxSandboxOptions, handles?: FileHandle[], data: string[] = [],
  scanner: WorkspaceScanner = workspaceScanner): Promise<string[]> {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Linux amd64 is required for the Bubblewrap sandbox.");
  }
  const workspace = await dedicatedWorkspace(options.workspace);
  const workspaceInfo = await fs.stat(fsPath(workspace), { bigint: true });
  if (!workspaceInfo.isDirectory()) throw new Error("The project must be a directory.");
  const cwd = await realPath(options.cwd);
  const deniedPath: DenyCheck = (absolute, relative) => isDenied(options.denyRules, absolute) || isDenied(options.denyRules, relative);
  if (!inside(workspace, cwd) || deniedPath(workspace, ".")) throw new Error("The project or command working directory is protected.");
  const mounts = pathText(await fs.readFile("/proc/self/mountinfo")).split("\n");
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
    if (info?.isSymbolicLink()) args.push("--symlink", await readLink(directory), directory);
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
  async function bindRoot(source: string, destination: string, expected: Identity, writable = false, mounts = args) {
    if ((!expected.isDirectory() && !expected.isFile()) || await realPath(source) !== source) {
      throw new Error(`Unsafe sandbox mount source: ${source}`);
    }
    if (!handles) {
      mounts.push(writable ? "--bind" : "--ro-bind", source, destination);
      return;
    }
    const handle = await fs.open(fsPath(source), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const fd = 6 + handles.length;
    handles.push(handle);
    const info = await handle.stat({ bigint: true });
    if (info.dev !== expected.dev || info.ino !== expected.ino || await readLink(`/proc/self/fd/${handle.fd}`) !== source) {
      throw new Error("Sandbox mount changed during setup.");
    }
    mounts.push(writable ? "--bind-fd" : "--ro-bind-fd", String(fd), destination);
  }
  const readRoots: string[] = [];
  for (const root of options.readPaths ?? []) {
    if (!path.isAbsolute(root)) continue;
    if (isPrivateRuntime(root)) {
      throw new Error(`sandbox.readPaths cannot contain ${root}: choose another directory so the sandbox's private runtime stays intact.`);
    }
    if (inside(workspace, root) || deniedPath(root, ".")) continue;
    const info = await fs.lstat(fsPath(root), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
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
    const info = await fs.lstat(fsPath(denied)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) continue;
    if (info.isSymbolicLink() || await realPath(denied) !== denied || (!info.isFile() && !info.isDirectory())) {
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
    if (!mountsPluginRoot(root, workspace) || deniedPath(root, ".")) continue;
    const info = await fs.lstat(fsPath(root), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info?.isDirectory() || info.isSymbolicLink()) continue;
    await bindRoot(root, root, info);
    await maskPluginTree(root, info, args, deniedPath, options.signal);
  }
  for (const denied of deferredReadOnly) args.push("--remount-ro", denied);
  await bindRoot(workspace, VISIBLE_WORKSPACE, workspaceInfo, options.mode === "workspace-write");

  const checkouts = new Set([workspace]);
  const gitFolders: Array<{ relative: string; names: string[] }> = [];
  const writableGit = options.mode === "workspace-write";
  const masked = new Map<string, boolean>();
  const byteWorkspace = !workspace.isWellFormed();
  const byteMasks = new Map<string, boolean>();
  const cloneMounts: string[] = [];
  const origins = new Map<string, string | undefined>();
  function applyMask(relative: string, directory: boolean) {
    const mount = path.join(VISIBLE_WORKSPACE, relative);
    if (directory) args.push("--tmpfs", mount, "--remount-ro", mount);
    else args.push("--ro-bind", "/dev/null", mount);
  }
  function mask(relative: string, directory: boolean) {
    if (inside(path.join(workspace, relative), cwd)) throw new Error("The command working directory is protected.");
    // Preserve the established mount order for text paths. Emit new byte masks once, after all binds:
    // a later bind of an ancestor (e.g. Git objects or refs) would otherwise expose the host entry again.
    if (byteWorkspace || !relative.isWellFormed()) {
      byteMasks.set(relative, directory);
      return;
    }
    masked.set(relative, directory);
    applyMask(relative, directory);
  }
  const hardlinks = await scanner.scan({
    workspace, dev: workspaceInfo.dev, ino: workspaceInfo.ino, cwd, rules: options.denyRules, home: homedir(),
    protectGit: writableGit, maxEntries: MAX_ENTRIES, maxGitFolders: MAX_GIT_FOLDERS,
  }, options.signal, async (event) => {
    if (event.kind === "mask") return mask(event.relative, event.directory);
    if (event.kind === "clone-object") {
      options.signal?.throwIfAborted();
      const info = await cloneObjectSource(workspace, event, origins, deniedPath, options.signal);
      if (!info) return mask(event.relative, false);
      return bindRoot(path.join(workspace, event.relative), path.join(VISIBLE_WORKSPACE, event.relative), info, false, cloneMounts);
    }
    const { relative, dev, ino } = event;
    const directory = event.kind === "git-folder";
    if (event.kind === "git-file") checkouts.add(path.join(workspace, path.dirname(relative)));
    // The project folder itself (a bare repository) is already a mount point.
    if (relative) {
      await bindRoot(path.join(workspace, relative), path.join(VISIBLE_WORKSPACE, relative),
        { dev, ino, isDirectory: () => directory, isFile: () => !directory }, directory);
    }
    if (event.kind === "git-folder") gitFolders.push({ relative, names: event.names });
  });
  const protectedGit: GitFolder[] = options.mode === "workspace-write" ? gitFolders.map(({ relative, names }) => {
    const host = path.join(workspace, relative);
    return { host, label: relative, names, ...(path.basename(host) === ".git" ? { top: path.dirname(host) } : {}) };
  }) : [];
  // A linked worktree (such as a worktree chat) needs its repository's Git folder, which lies outside the project.
  protectedGit.push(...await mountLinkedGit(workspace, options.mode, deniedPath, readRoots, bindRoot, args));
  // A read-only folder mounted over the project shows the host's files again: hide the denied ones in it once more.
  const bindProtected: BindRoot = async (source, destination, expected, writable) => {
    await bindRoot(source, destination, expected, writable);
    if (writable || !expected.isDirectory() || !inside(workspace, source)) return;
    for (const [relative, directory] of [...masked]) if (inside(source, path.join(workspace, relative))) mask(relative, directory);
  };
  if (protectedGit.length || writableGit) {
    await protectGitMetadata(workspace, checkouts, hardlinks, protectedGit, options.mode === "workspace-write", bindProtected, args, data, handles, options.signal);
  }
  const currentWorkspace = await fs.lstat(fsPath(workspace), { bigint: true });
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
  // The objects directory is bound writable above. Its shared files are individually pinned read-only.
  for (const arg of cloneMounts) args.push(arg);
  for (const [relative, directory] of byteMasks) applyMask(relative, directory);
  args.push("--remount-ro", "/", "--chdir", path.join(VISIBLE_WORKSPACE, path.relative(workspace, cwd)), "--");
  return args;
}

type BindRoot = (source: string, destination: string, expected: Identity, writable?: boolean) => Promise<void>;
/** Git folders the sandbox protects; a project with more cannot run shell commands. */
const MAX_GIT_FOLDERS = 128;
// Each exec still spends time on the main thread starting the child.
const GIT_QUERY_BATCH = 2;
const MAX_GIT_CONFIG_BYTES = 1024 * 1024;

/** Config text read without following links; undefined when the file does not exist. */
async function readGitConfig(file: string, relative: string, writable = false): Promise<Buffer | undefined> {
  const handle = await fs.open(fsPath(file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    if (error.code === "ELOOP") throw new Error(`Git configuration in the project is a link: ${relative}`);
    throw error;
  });
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Git configuration in the project is not a regular file: ${relative}`);
    if (writable && info.nlink > 1) throw new Error("Git metadata in the project has multiple hard links.");
    if (info.size > MAX_GIT_CONFIG_BYTES) throw new Error(`Git configuration in the project is too large: ${relative}`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * A local clone normally shares inodes with its origin. Account for the one missing link at the identical
 * object path outside the workspace: a link inside a masked tree must never count, even in a real clone.
 * The remote URL is untrusted. Only compare identities there; bind the inspected workspace file itself.
 */
async function cloneObjectSource(workspace: string, object: Extract<ScanEvent, { kind: "clone-object" }>,
  origins: Map<string, string | undefined>, denied: DenyCheck, signal?: AbortSignal): Promise<BigIntStats | undefined> {
  const folder = path.join(workspace, object.git);
  if (!origins.has(folder)) {
    if (origins.size >= MAX_GIT_FOLDERS) throw new Error("Too many Git checkouts to protect.");
    const config = path.join(folder, "config");
    const relative = path.join(object.git, "config");
    const content = denied(config, relative) ? undefined : await readGitConfig(config, relative, true);
    const parsed = content && await sanitizedGitConfig(content, signal);
    const url = parsed?.entries.find(([key]) => key === "remote.origin.url")?.[1];
    origins.set(folder, url && path.isAbsolute(url) ? path.normalize(url) : undefined);
  }
  const origin = origins.get(folder);
  if (!origin || inside(workspace, origin) || isPrivateRuntime(origin)) return;
  const suffix = path.relative(folder, path.join(workspace, object.relative));
  for (const git of [path.join(origin, ".git"), origin]) {
    const file = path.join(git, suffix);
    if (inside(workspace, file) || denied(file, file) || await realPath(file).catch(() => undefined) !== file) continue;
    const info = await fs.lstat(fsPath(file), { bigint: true }).catch(() => undefined);
    if (info?.isFile() && `${info.dev}:${info.ino}` === object.inode && Number(info.nlink) === object.links) return info;
  }
}

/**
 * An agent may change Git data but not what Git runs or where it connects (see git-metadata.ts): each config
 * file becomes a sanitized read-only copy, and hooks, info, a worktree's back link and a hooksPath
 * folder inside the project become read-only. Mounted over the writable project, so writes fail with EBUSY/EROFS.
 */
const SMALL_GIT_FILE = 4096;

async function readSmall(file: string): Promise<string | undefined> {
  const handle = await fs.open(fsPath(file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > SMALL_GIT_FILE) return undefined;
    const text = pathText(await handle.readFile());
    // Keep the existing text parser. For byte paths strip only Git's trailing line endings.
    return text.isWellFormed() ? text.trim() : text.replace(/[\r\n]+$/, "");
  } finally {
    await handle.close();
  }
}

/**
 * When the project is a linked worktree, mount its admin folder and the repository's common Git folder at their own
 * paths (writable in workspace-write, as for a Git folder inside the project). Only a worktree Git itself linked is
 * accepted: the project's `.git` file, the admin folder's back link and its `commondir` must all agree. Sibling
 * worktrees and submodule folders of the repository stay hidden. Returns the folders to protect.
 */
async function mountLinkedGit(workspace: string, mode: LinuxSandboxOptions["mode"], denied: DenyCheck, readRoots: readonly string[],
  bindRoot: BindRoot, args: string[]): Promise<GitFolder[]> {
  const pointer = await readSmall(path.join(workspace, ".git"));
  const match = pointer?.match(pointer.isWellFormed() ? /^gitdir: (.+)$/ : /^gitdir: (.+)$/s);
  if (!match) return [];
  const gitDir = await realPath(path.resolve(workspace, match[1]!)).catch(() => undefined);
  if (!gitDir || inside(workspace, gitDir)) return [];
  const common = await readSmall(path.join(gitDir, "commondir"));
  const back = await readSmall(path.join(gitDir, "gitdir"));
  if (!common || !back) return [];
  const commonDir = await realPath(path.resolve(gitDir, common)).catch(() => undefined);
  const backTarget = await realPath(path.resolve(gitDir, back)).catch(() => undefined);
  if (!commonDir || path.dirname(gitDir) !== path.join(commonDir, "worktrees") || inside(workspace, commonDir) ||
      backTarget !== path.join(workspace, ".git")) return [];
  if (denied(commonDir, ".") || isPrivateRuntime(commonDir)) return [];
  const [commonInfo, gitInfo] = await Promise.all([fs.lstat(fsPath(commonDir), { bigint: true }), fs.lstat(fsPath(gitDir), { bigint: true })]);
  const commonNames = await listNames(commonDir);
  if (!commonInfo.isDirectory() || !gitInfo.isDirectory() || !isGitFolder(".git", commonNames)) return [];
  const writable = mode === "workspace-write";
  // Parent folders the sandbox does not have yet; a read root already holds its own.
  const parents: string[] = [];
  for (let current = path.dirname(commonDir); current !== "/" && !readRoots.some((root) => inside(root, current)); current = path.dirname(current)) {
    parents.unshift(current);
  }
  for (const parent of parents) args.push("--dir", parent);
  await bindRoot(commonDir, commonDir, commonInfo, writable);
  // Other chats' worktrees and submodule repositories are not this project's business.
  args.push("--tmpfs", path.join(commonDir, "worktrees"), "--dir", gitDir);
  if (commonNames.includes("modules")) args.push("--tmpfs", path.join(commonDir, "modules"), "--remount-ro", path.join(commonDir, "modules"));
  await bindRoot(gitDir, gitDir, gitInfo, writable);
  args.push("--remount-ro", path.join(commonDir, "worktrees"));
  return [
    { host: commonDir, label: "the repository's Git folder", names: commonNames, top: workspace, otherCheckout: true },
    { host: gitDir, label: "the worktree's Git folder", names: await listNames(gitDir), top: workspace },
  ];
}

/**
 * One Git folder to protect. Inside the project it is seen below /workspace; the common folder of a linked worktree
 * outside the project keeps its own path. `top` is the working tree a relative core.hooksPath starts from.
 */
interface GitFolder {
  host: string; label: string; names: string[]; top?: string;
  /** The common folder of a linked worktree: its own checkout's HEAD and index belong to another working tree. */
  otherCheckout?: boolean;
}

/**
 * Refuse links in the places host Git writes through: an agent could plant one there, and the user's next Git
 * command on the host would write outside the sandbox. A real repository has none.
 */
async function refuseGitLinks(folder: string, label: string) {
  for (const sub of ["", "objects", "objects/pack", "objects/info"]) {
    const directory = path.join(folder, sub);
    const entries = await fs.readdir(fsPath(directory), { withFileTypes: true, encoding: "buffer" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      if (error.code === "ENOTDIR") throw new Error(`Git metadata in the project has an unexpected type: ${path.join(label, sub)}`);
      throw error;
    });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw new Error(`Git metadata in the project is a link and cannot be protected: ${path.join(label, sub, pathText(entry.name))}`);
    }
  }
}

async function protectGitMetadata(workspace: string, checkouts: Set<string>,
  hardlinks: ReadonlyMap<string, { links: number; paths: string[] }>, folders: ReadonlyArray<GitFolder>, writable: boolean,
  bindRoot: BindRoot, args: string[], data: string[], handles: FileHandle[] | undefined, signal?: AbortSignal) {
  const contents: Array<[string, string]> = [];
  const covered: string[] = [];
  const visibleOf = (host: string) => inside(workspace, host) ? path.join(VISIBLE_WORKSPACE, path.relative(workspace, host)) : host;
  const protect = async (host: string, directory: boolean) => {
    const info = await fs.lstat(fsPath(host), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const visible = visibleOf(host);
    if (!info) {
      // An empty read-only folder, so no hook can be added during the command.
      if (directory) args.push("--tmpfs", visible, "--remount-ro", visible);
      return;
    }
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) {
      throw new Error(`Git metadata in the project is a link or has an unexpected type: ${path.relative(workspace, host)}`);
    }
    if (writable && !directory && info.nlink > 1n) {
      throw new Error("Git metadata in the project has multiple hard links.");
    }
    await bindRoot(host, visible, info);
  };
  for (const { host: folder, label: relative, names, top, otherCheckout } of folders) {
    signal?.throwIfAborted();
    const common = names.includes("objects");
    await refuseGitLinks(folder, relative);
    // Reflogs are written to a scratch folder: the real ones cannot be replaced by links, and the run leaves none.
    args.push("--tmpfs", visibleOf(path.join(folder, "logs")));
    if (common && writable) {
      // Mount points: objects and refs cannot be renamed and replaced.
      for (const name of ["objects", "refs"]) {
        const target = path.join(folder, name);
        const info = await fs.lstat(fsPath(target), { bigint: true }).catch(() => undefined);
        if (info?.isDirectory()) await bindRoot(target, visibleOf(target), info, true);
      }
    }
    if (otherCheckout) {
      // The main checkout's branch and staging area are not this worktree's to change.
      for (const name of ["HEAD", "index", "ORIG_HEAD"]) {
        if (names.includes(name)) await protect(path.join(folder, name), false);
      }
    }
    // A missing file is mounted empty, so it cannot be created during the command either.
    for (const name of common ? ["config", "config.worktree"] : ["config.worktree"]) {
      const content = await readGitConfig(path.join(folder, name), `${relative}/${name}`, writable);
      if (!content) {
        contents.push(["", visibleOf(path.join(folder, name))]);
        continue;
      }
      const config = await sanitizedGitConfig(content, signal);
      let entries = config.entries;
      // A hooks folder inside the project (husky) keeps working, read-only. It is relative to the working tree.
      const configured = config.hooksPath && !config.hooksPath.startsWith("~") ? config.hooksPath : undefined;
      if (configured && !top && !path.isAbsolute(configured)) {
        throw new Error(`The hooks folder of ${relative || "the project"} cannot be located, so the sandbox cannot protect it.`);
      }
      const hooksPath = configured ? path.resolve(top ?? "/", configured) : undefined;
      if (hooksPath && inside(workspace, hooksPath)) {
        // Husky's wrappers run the scripts one level up; those are protected with them.
        const scripts = hookScriptsFolder(hooksPath, top ?? workspace);
        await protect(scripts, true);
        covered.push(scripts);
        entries = [...entries, ["core.hookspath", path.join(VISIBLE_WORKSPACE, path.relative(workspace, hooksPath))]];
      }
      contents.push([serializeConfig(entries), visibleOf(path.join(folder, name))]);
    }
    if (common) {
      covered.push(path.join(folder, "hooks"), path.join(folder, "info"));
      await protect(path.join(folder, "hooks"), true);
      // info/attributes can switch on filters from the host configuration, so the whole folder is read-only.
      await protect(path.join(folder, "info"), true);
    }
    for (const name of ["gitdir", "commondir"]) {
      if (names.includes(name)) await protect(path.join(folder, name), false);
    }
  }
  if (writable) {
    // What the host's Git uses beyond these config files: a hooks folder from the user's own configuration, one of a
    // repository that contains the project, and included configuration files.
    for (const { top, host } of folders) checkouts.add(top ?? host);
    if (checkouts.size > 2 * MAX_GIT_FOLDERS + 1) throw new Error("Too many Git checkouts to protect.");
    // Keep checkout order (workspace first) and bound both child processes and open directory handles.
    const directories = [...checkouts];
    const executions: GitExecution[] = [];
    for (let offset = 0; offset < directories.length; offset += GIT_QUERY_BATCH) {
      const batch = directories.slice(offset, offset + GIT_QUERY_BATCH);
      executions.push(...await Promise.all(batch.map((directory) => sandboxGitExecution(directory, signal))));
    }
    const includes = executions.flatMap((entry) => entry.includes);
    const { sharedHooksPath } = executions[0]!; // checkouts starts with the workspace.
    const more = [...executions.flatMap(({ hooks }) => hooks ? [hookScriptsFolder(hooks.path, hooks.top)] : []),
      ...(sharedHooksPath ? folders.map(({ top, host }) => hookScriptsFolder(path.resolve(top ?? host, sharedHooksPath), top ?? host)) : [])];
    for (const folder of more) {
      // The project itself lies in a hooks folder: nothing in it may change. The mounts inside it stay.
      if (inside(folder, workspace)) args.push("--remount-ro", VISIBLE_WORKSPACE);
      if (inside(folder, workspace) || !inside(workspace, folder) || covered.some((done) => inside(done, folder))) continue;
      await protect(folder, true);
      covered.push(folder);
    }
    for (const file of new Set(includes)) {
      const present = inside(workspace, file) && !covered.some((done) => inside(done, file)) &&
        await fs.lstat(fsPath(file)).then(() => true, () => false);
      if (present) await protect(file, false);
    }
    if (covered.length && hardlinks.size) {
      // A read-only mount protects a name, not another link to its inode. Refuse multiply-linked files
      // under any protected hooks or info folder (including configured core.hooksPath and nested repos).
      const coveredReal = covered.map((folder) => {
        try { return realPathSync(folder); } catch { return folder; }
      });
      for (const { paths } of hardlinks.values()) {
        if (paths.some((relative) => {
          const host = path.join(workspace, relative);
          return covered.some((folder) => inside(folder, host)) || coveredReal.some((folder) => inside(folder, host));
        })) {
          throw new Error("Git metadata in the project has multiple hard links.");
        }
      }
    }
  }
  // The data descriptors follow every opened handle; nothing opens a handle after this point.
  const base = 6 + (handles?.length ?? 0) + data.length;
  for (const [index, [content, destination]] of contents.entries()) {
    // Without a launcher (arguments only) there are no data descriptors: the file is hidden instead.
    if (!handles) {
      args.push("--ro-bind", "/dev/null", destination);
      continue;
    }
    data.push(content);
    args.push("--ro-bind-data", String(base + index), destination);
  }
}

const MAX_PLUGIN_ENTRIES = 4000;
// Bounded parallelism for per-entry lstat calls: libuv serves them from a
// small thread pool, so issuing one at a time leaves it mostly idle.
const STAT_BATCH = 128;

/** Mask denied names, symlinks, special files and hard-linked files below a mounted plugin root. */
async function maskPluginTree(
  root: string, rootInfo: BigIntStats, args: string[], denied: DenyCheck, signal?: AbortSignal,
) {
  let entries = 0;
  const visit = async (entryPath: string, logicalPath: string, expected: BigIntStats, depth: number): Promise<void> => {
    if (depth > 32) throw new Error("Plugin directory nesting exceeds the sandbox limit.");
    const handle = await fs.open(fsPath(entryPath), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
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
      const names = await listNames(opened);
      for (let offset = 0; offset < names.length; offset += STAT_BATCH) {
        const batch = names.slice(offset, offset + STAT_BATCH);
        for (const name of batch) {
          signal?.throwIfAborted();
          if (++entries > MAX_PLUGIN_ENTRIES) throw new Error("Plugin directory exceeds the sandbox inspection limit.");
        }
        const stats = await Promise.all(batch.map((name) => fs.lstat(fsPath(`${opened}/${name}`), { bigint: true })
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
  command: string, argv: string[], options: LinuxSandboxOptions, stdin: "ignore" | "pipe", scanner?: WorkspaceScanner,
): Promise<ToolChild> {
  const runtimeHandles = [] as Awaited<ReturnType<typeof fs.open>>[];
  let child: ToolChild | undefined;
  try {
    for (const mount of options.runtimeMounts ?? []) {
      const handle = await fs.open(fsPath(mount.source),
        constants.O_RDONLY | constants.O_NOFOLLOW | (mount.directory ? constants.O_DIRECTORY : 0));
      const info = await handle.stat({ bigint: true });
      if (info.dev.toString() !== mount.dev || info.ino.toString() !== mount.ino ||
          (mount.directory ? !info.isDirectory() : !info.isFile())) {
        await handle.close();
        throw new Error(`Sandbox runtime path changed during setup: ${mount.source}`);
      }
      runtimeHandles.push(handle);
    }
    const data: string[] = [];
    const args = await measureSandboxSetup(() => linuxSandboxArgs(options, runtimeHandles, data, scanner));
    options.signal?.throwIfAborted();
    const variables = Object.entries(options.toolEnvironment ?? {}).flatMap(([name, value]) => {
      if (value === undefined) return [];
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || value.includes("\0") || !value.isWellFormed()) {
        throw new Error("Invalid environment for isolated tool.");
      }
      return ["--setenv", name, value];
    });
    for (const directory of options.runtimePathDirs ?? []) {
      if (!path.isAbsolute(directory) || directory.includes("\0") || directory.includes(":")) {
        throw new Error("Invalid sandbox runtime PATH directory.");
      }
    }
    // Node would replace escaped bytes in argv or a string written to the pipe. Encode everything before
    // spawning: an invalid mount must never result in a partial argument stream or fewer protections.
    if (!command.isWellFormed() || argv.some((argument) => !argument.isWellFormed())) {
      throw new Error("Cannot pass a non-UTF-8 command or argument through the sandbox launcher.");
    }
    const optionsList = [...args.slice(0, -1), ...variables];
    if (optionsList.some((argument) => argument.includes("\0"))) throw new Error("Invalid NUL in sandbox options.");
    const configuration = fsPath(optionsList.join("\0") + "\0");
    const mountedData = data.map(fsPath);
    child = spawn(BWRAP, ["--args", "4", "--", command, ...argv], {
      stdio: [stdin, "pipe", "pipe", "pipe", "pipe", "pipe", ...runtimeHandles.map(({ fd }) => fd), ...data.map(() => "pipe" as const)],
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      detached: true,
    }) as ToolChild;
    const filter = child.stdio[3] as Writable;
    // The launcher cannot run the target until it successfully loads the filter.
    filter.on("error", () => {});
    filter.end(seccompFilter());
    const config = child.stdio[4] as Writable;
    config.on("error", () => {});
    config.end(configuration);
    // Node types only the first five descriptors; the others follow in the order given above.
    const stdio: ReadonlyArray<Writable | Readable | null | undefined> = child.stdio;
    const emptyFile = stdio[5] as Writable;
    emptyFile.on("error", () => {});
    emptyFile.end();
    for (const [index, content] of mountedData.entries()) {
      const pipe = stdio[6 + runtimeHandles.length + index] as Writable;
      pipe.on("error", () => {});
      pipe.end(content);
    }
    await once(child, "spawn");
    return child;
  } finally {
    await Promise.all(runtimeHandles.map((handle) => handle.close().catch(() => undefined)));
  }
}

export class LinuxBubblewrapProvider implements SandboxProvider {
  readonly name = "bubblewrap";

  constructor(private readonly scanner: WorkspaceScanner = workspaceScanner) {}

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
        denyRules: policy.denyRules,
      }, request.stdin, this.scanner);
    } catch (error) {
      if (error instanceof SandboxFailure) throw error;
      if (request.signal?.aborted) throw error;
      throw new SandboxFailure("setup-failed", `Sandbox setup failed: ${error instanceof Error ? error.message : String(error)}`, report);
    }
  }
}
