import { measureSandboxSetup } from "../core/run-timing.js";
import { accessSync, constants, type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { SandboxMode, SandboxNetwork } from "./index.js";
import type { EnforcementReport, RuntimeLink, RuntimeMount, SandboxPolicy, SandboxProcess, SandboxProvider, SandboxRequest } from "./contract.js";
import { SandboxFailure } from "./contract.js";
import { nativeFs as fs } from "./native-fs.js";
import { fsPath, listNames, pathText, readLink, realPath, realPathSync } from "./path-bytes.js";
import { isInside as inside } from "../util/pathContainment.js";
import { isDenied, type DenyRules } from "./deny-rules.js";
import { hookScriptsFolder, isGitFolder, sandboxGitExecution, type GitExecution } from "./git-execution.js";
import { sanitizedGitConfig, serializeConfig } from "./git-metadata.js";
import type { ExposedTrees, MountedPath } from "./exposed-trees.js";
import type { WalkedFolders } from "./launch-check.js";
import { BWRAP, holdSandbox, mountsInHostFolders, type HeldSandbox, type LaunchRecord, type ToolChild } from "./launch.js";
import type { HardlinkGroups } from "./link-masks.js";
import { MAX_LAUNCH_OPTIONS, type MountPlan } from "./mount-budget.js";
import { MountViews, outermostMasks } from "./mount-views.js";
import { workspaceScanner, type WorkspaceScanner } from "./workspace-scanner.js";

const VISIBLE_WORKSPACE = "/workspace";
const MAX_ENTRIES = 150_000;
/** For all host folders next to the project together: toolchains and package caches are larger than projects. */
const MAX_EXPOSED_ENTRIES = 500_000;
/** Bubblewrap options besides mounts and masks: the command itself, parent folders, the start script. */
const OTHER_OPTIONS = 300;

export const LINUX_ISOLATION = {
  namespaces: ["user", "mount", "PID", "IPC", "UTS", "cgroup"],
  capabilities: "dropped; no_new_privs set by Bubblewrap",
  seccomp: "amd64 filter for socket families, keyring, tracing, BPF, perf, io_uring and namespace entry",
  filesystem: "read-only system runtime, isolated home and temporary files, one workspace mount",
};

function decodeMountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

interface LinuxSandboxOptions {
  workspace: string;
  cwd: string;
  mode: Exclude<SandboxMode, "off">;
  network: SandboxNetwork;
  toolEnvironment?: NodeJS.ProcessEnv;
  onWarning?: SandboxRequest["onWarning"];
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
 * the launcher supplies them on the descriptors after `handles`, in order. `record` receives what the check of the
 * prepared sandbox needs.
 */
export async function linuxSandboxArgs(options: LinuxSandboxOptions, handles?: FileHandle[], data: string[] = [],
  scanner: WorkspaceScanner = workspaceScanner, record?: LaunchRecord): Promise<string[]> {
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
  // so a workspace nested inside a read root stays writable. The scan finds what
  // the deny rules protect in them, as in the project; it is masked below.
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
  const views = new MountViews();
  const readRoots: string[] = [];
  /** Host folders and files mounted next to the project; the scan looks for protected files in all of them. */
  const folders: MountedPath[] = [];
  const files: MountedPath[] = [];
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
    views.add(root, root);
    readRoots.push(root);
    (info.isDirectory() ? folders : files).push({ host: root, dev: info.dev, ino: info.ino });
  }
  // Runtimes come before the project and its Git folders as well: a package can lie around them, and
  // mounted later it would show again what those mounts hide.
  mountRuntimes(options, readRoots, args);
  for (const { source, destination, directory, dev, ino } of options.runtimeMounts ?? []) {
    views.add(destination, source);
    if (!inside(workspace, source)) (directory ? folders : files).push({ host: source, dev: BigInt(dev), ino: BigInt(ino) });
  }
  const hostMasks = new Map<string, boolean>();
  const pluginMounts: string[] = [];
  const pluginRoots: string[] = [];
  // Plugin directories are the only state-directory paths a shell may see.
  // Each must be a real `.../plugins/<id>` directory; the state directory,
  // the plugins folder and the registry are never mounted.
  for (const root of options.pluginReadRoots ?? []) {
    if (!mountsPluginRoot(root, workspace) || deniedPath(root, ".")) continue;
    const info = await fs.lstat(fsPath(root), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info?.isDirectory() || info.isSymbolicLink()) continue;
    await bindRoot(root, root, info, false, pluginMounts);
    pluginRoots.push(root);
    await maskPluginTree(root, info, hostMasks, deniedPath, options.signal);
  }
  await bindRoot(workspace, VISIBLE_WORKSPACE, workspaceInfo, options.mode === "workspace-write");
  views.add(VISIBLE_WORKSPACE, workspace);
  const linked = await findLinkedGit(workspace, deniedPath);
  // Its other worktrees and submodules stay hidden, unless another mount shows the Git folder under a second name.
  const covered = linked && !(options.runtimeMounts ?? []).some(({ source, destination }) => source !== destination &&
    (inside(source, linked.common.host) || inside(linked.common.host, source))) ? linked.covered : [];
  /** Hide a host path, wherever the sandbox shows it. A folder that holds an approved plugin becomes empty before the plugin is mounted. */
  const aroundPlugins = new Set<string>();
  const hide = (host: string, directory: boolean) => {
    if (directory && (options.pluginReadRoots ?? []).some((root) => path.isAbsolute(root) && root !== host && inside(host, root))) aroundPlugins.add(host);
    else hostMasks.set(host, directory);
  };

  /** At how many places the sandbox shows a host path, once the linked repository is mounted at its own path as well. */
  const viewsOf = (host: string) => new Set([...views.placesOf(host), ...(linked && inside(linked.common.host, host) ? [host] : [])]).size;
  const others = [...folders, ...(linked ? [linked.common, linked.admin] : [])];
  const mountPlan: MountPlan = {
    options: MAX_LAUNCH_OPTIONS - OTHER_OPTIONS - args.length - pluginMounts.length - 3 * Object.keys(options.toolEnvironment ?? {}).length,
    // A runtime inside the project shows a part of it once more.
    projectViews: Math.max(...[workspace, ...(options.runtimeMounts ?? []).map(({ source }) => source).filter((source) => inside(workspace, source))].map(viewsOf)),
    exposedViews: Math.max(1, ...others.map(({ host }) => viewsOf(host))),
  };
  const checkouts = new Set([workspace]);
  const gitFolders: Array<{ relative: string; names: string[] }> = [];
  const writableGit = options.mode === "workspace-write";
  const visibleCwd = path.join(VISIBLE_WORKSPACE, path.relative(workspace, cwd));
  let hiddenCwdStore: string | undefined;
  let walked: WalkedFolders | undefined;
  const hardlinks = await scanner.scan({
    workspace, dev: workspaceInfo.dev, ino: workspaceInfo.ino, cwd, rules: options.denyRules, home: homedir(),
    protectGit: writableGit, maxEntries: MAX_ENTRIES, maxGitFolders: MAX_GIT_FOLDERS,
    exposed: exposedTrees(folders, files, linked, covered), maxExposedEntries: MAX_EXPOSED_ENTRIES,
    mounts: mountPlan, ...(record ? { record: true } : {}),
  }, options.signal, async (event) => {
    if (event.kind === "walked") {
      walked = event.folders;
      return;
    }
    if (event.kind === "hide") return hide(event.host, event.directory);
    if (event.kind === "hidden-links-warning") {
      options.onWarning?.(`Sandbox: ${event.files} files below ${event.trees.map((tree) => JSON.stringify(tree)).join(", ")} are hidden because they have hard links elsewhere. ` +
        "Package managers such as pnpm, Bun and uv can install files this way. Install them as copies, or add the folder with the other links to sandbox.readPaths.", true);
      return;
    }
    if (event.kind === "mask") {
      const host = path.join(workspace, event.relative);
      if (inside(host, cwd)) {
        if (!event.gitObjects || !event.directory) throw new Error("The command working directory is protected.");
        hiddenCwdStore = path.join(VISIBLE_WORKSPACE, event.relative);
      }
      hostMasks.set(host, event.directory);
      return;
    }
    if (event.kind === "git-history-warning") {
      const checkout = JSON.stringify(path.join(VISIBLE_WORKSPACE, event.checkout));
      // Individually masked objects can be unreachable, leaving history and new writes unaffected.
      options.onWarning?.(`Sandbox: Git history in ${checkout} may be unavailable because hard-linked Git objects are hidden. ` +
        "Run git clone --no-hardlinks <source> <new-directory> outside the sandbox and open the new clone.", !event.wholeStore);
      return;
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
  if (linked) protectedGit.push(...await mountLinkedGit(workspace, linked, writableGit, readRoots, bindRoot, args, views));
  for (const denied of options.denyPaths ?? []) {
    if (!path.isAbsolute(denied) || inside(workspace, denied) || !views.placesOf(denied).length) continue;
    const info = await fs.lstat(fsPath(denied)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) continue;
    if (info.isSymbolicLink() || await realPath(denied) !== denied || (!info.isFile() && !info.isDirectory())) {
      throw new Error("Protected read-root path is unsafe or a symlink.");
    }
    hide(denied, info.isDirectory());
  }
  // Apply every denial at every place that shows the path, including a checkout inside a linked Git or runtime mount.
  const everywhere = new Map<string, boolean>();
  for (const host of aroundPlugins) for (const visible of views.placesOf(host)) if (visible !== host) everywhere.set(visible, true);
  for (const host of aroundPlugins) views.add(host);
  for (const root of pluginRoots) views.add(root, root);
  for (const [host, directory] of hostMasks) {
    for (const visible of views.placesOf(host)) everywhere.set(visible, directory);
    if (directory && (options.runtimeMounts ?? []).some(({ source, destination }) => source !== destination && inside(host, source))) {
      throw new Error("Sandbox runtime is inside a protected directory.");
    }
  }
  const masked = outermostMasks(everywhere);
  if (protectedGit.length || writableGit) {
    await protectGitMetadata(workspace, checkouts, hardlinks, protectedGit, writableGit, masked, bindRoot, args, data, handles, options.signal);
  }
  const currentWorkspace = await fs.lstat(fsPath(workspace), { bigint: true });
  if (!currentWorkspace.isDirectory() || currentWorkspace.dev !== workspaceInfo.dev || currentWorkspace.ino !== workspaceInfo.ino) {
    throw new Error("The project directory was replaced during sandbox setup. Reopen the project and retry.");
  }
  // Approved plugins go on an empty state directory, after any enclosing Git or runtime mount.
  for (const denied of aroundPlugins) args.push("--tmpfs", denied);
  for (const arg of pluginMounts) args.push(arg);
  for (const denied of aroundPlugins) args.push("--remount-ro", denied);
  // Deny masks must be the final mounts. Binding even a read-only file or an ancestor directory
  // over a mask restores the host entry, including aliases the scan found only by counting hard links.
  for (const [mount, directory] of masked) {
    if (directory) {
      args.push("--tmpfs", mount);
      // Recreate only the requested working directory on the empty store, then seal it before launch.
      if (mount === hiddenCwdStore && mount !== visibleCwd) args.push("--dir", visibleCwd);
      args.push("--remount-ro", mount);
    } else args.push("--ro-bind", "/dev/null", mount);
  }
  args.push("--remount-ro", "/", "--chdir", visibleCwd, "--");
  if (record) {
    if (!walked) throw new Error("The sandbox's workspace inspection is incomplete.");
    record.mounts = mountsInHostFolders(args, views, walked);
    record.folders = { walked, workspace, rules: options.denyRules, home: homedir(), protectGit: writableGit, maxEntries: MAX_ENTRIES,
      hidden: [...hostMasks.keys(), ...aroundPlugins, ...covered], own: [workspace, ...(linked ? [linked.common.host] : [])] };
  }
  return args;
}

/** Granted runtimes, their folders and links. */
function mountRuntimes(options: LinuxSandboxOptions, readRoots: readonly string[], args: string[]) {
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
}

/** The folders the scan walks next to the project. A folder inside another one is walked with it. */
function exposedTrees(folders: readonly MountedPath[], files: MountedPath[], linked: LinkedGit | undefined, covered: string[]): ExposedTrees {
  const nested = (place: MountedPath) => folders.some((other) => other.host !== place.host && inside(other.host, place.host)) ||
    !!linked && inside(linked.common.host, place.host);
  const unique = [...new Map(folders.map((place) => [place.host, place])).values()];
  return { readOnly: unique.filter((place) => !nested(place)), nested: unique.filter(nested), files, covered,
    ...(linked ? { git: { common: linked.common, admin: linked.admin } } : {}) };
}

type BindRoot = (source: string, destination: string, expected: Identity, writable?: boolean, mounts?: string[]) => Promise<void>;
/** Git folders the sandbox protects; a project with more cannot run shell commands. */
const MAX_GIT_FOLDERS = 128;
// Each exec still spends time on the main thread starting the child.
const GIT_QUERY_BATCH = 2;
const MAX_GIT_CONFIG_BYTES = 1024 * 1024;
/**
 * Where a worktree lies according to the repository, in a sandbox that may write. The worktree's `.git` file is a mount
 * point: `git worktree remove` would delete the files and then fail with it. `git worktree prune` and `git gc` would
 * delete the administrative files of every worktree they cannot see. Git refuses to touch a worktree whose `.git` is an
 * (empty) folder, before it changes anything, and leaves its administrative files alone.
 */
const OTHER_WORKTREES = "/worktrees-are-managed-outside-the-sandbox";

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

/** The repository a linked worktree belongs to, as inspected before the scan. */
interface LinkedGit {
  common: MountedPath;
  admin: MountedPath;
  names: string[];
  /** Folders of the repository the sandbox replaces with empty ones. */
  covered: string[];
}

/**
 * When the project is a linked worktree, find its admin folder and the repository's common Git folder. Only a worktree
 * Git itself linked is accepted: the project's `.git` file, the admin folder's back link and its `commondir` must all agree.
 */
async function findLinkedGit(workspace: string, denied: DenyCheck): Promise<LinkedGit | undefined> {
  const pointer = await readSmall(path.join(workspace, ".git"));
  const match = pointer?.match(pointer.isWellFormed() ? /^gitdir: (.+)$/ : /^gitdir: (.+)$/s);
  if (!match) return;
  const gitDir = await realPath(path.resolve(workspace, match[1]!)).catch(() => undefined);
  if (!gitDir || inside(workspace, gitDir)) return;
  const common = await readSmall(path.join(gitDir, "commondir"));
  const back = await readSmall(path.join(gitDir, "gitdir"));
  if (!common || !back) return;
  const commonDir = await realPath(path.resolve(gitDir, common)).catch(() => undefined);
  const backTarget = await realPath(path.resolve(gitDir, back)).catch(() => undefined);
  if (!commonDir || path.dirname(gitDir) !== path.join(commonDir, "worktrees") || inside(workspace, commonDir) ||
      backTarget !== path.join(workspace, ".git")) return;
  if (denied(commonDir, ".") || isPrivateRuntime(commonDir)) return;
  const [commonInfo, gitInfo] = await Promise.all([fs.lstat(fsPath(commonDir), { bigint: true }), fs.lstat(fsPath(gitDir), { bigint: true })]);
  const names = await listNames(commonDir);
  if (!commonInfo.isDirectory() || !gitInfo.isDirectory() || !isGitFolder(".git", names)) return;
  return { common: { host: commonDir, dev: commonInfo.dev, ino: commonInfo.ino }, admin: { host: gitDir, dev: gitInfo.dev, ino: gitInfo.ino }, names,
    // Other chats' worktrees and submodule repositories are not this project's business.
    covered: ["worktrees", ...(names.includes("modules") ? ["modules"] : [])].map((name) => path.join(commonDir, name)) };
}

/**
 * Mount the Git folders of a linked worktree at their own paths (writable in workspace-write, as for a Git folder inside
 * the project). Sibling worktrees and submodule folders of the repository stay hidden. Returns the folders to protect.
 */
async function mountLinkedGit(workspace: string, { common, admin, names, covered }: LinkedGit, writable: boolean, readRoots: readonly string[],
  bindRoot: BindRoot, args: string[], views: MountViews): Promise<GitFolder[]> {
  const folder = { isDirectory: () => true, isFile: () => false };
  // Parent folders the sandbox does not have yet; a read root already holds its own.
  const parents: string[] = [];
  for (let current = path.dirname(common.host); current !== "/" && !readRoots.some((root) => inside(root, current)); current = path.dirname(current)) {
    parents.unshift(current);
  }
  for (const parent of parents) args.push("--dir", parent);
  await bindRoot(common.host, common.host, { ...common, ...folder }, writable);
  views.add(common.host, common.host);
  for (const hidden of covered) {
    args.push("--tmpfs", hidden);
    views.add(hidden);
  }
  args.push("--dir", admin.host);
  await bindRoot(admin.host, admin.host, { ...admin, ...folder }, writable);
  views.add(admin.host, admin.host);
  for (const hidden of covered) args.push("--remount-ro", hidden);
  return [
    { host: common.host, label: "the repository's Git folder", names, top: workspace, otherCheckout: true },
    { host: admin.host, label: "the worktree's Git folder", names: await listNames(admin.host), top: workspace },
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
  hardlinks: HardlinkGroups, folders: ReadonlyArray<GitFolder>, writable: boolean,
  masked: ReadonlyMap<string, boolean>, bindRoot: BindRoot, args: string[], data: string[], handles: FileHandle[] | undefined, signal?: AbortSignal) {
  const contents: Array<[string, string]> = [];
  const covered: string[] = [];
  const stands = new Set<string>();
  const visibleOf = (host: string) => inside(workspace, host) ? path.join(VISIBLE_WORKSPACE, path.relative(workspace, host)) : host;
  /** What is to be protected; undefined when it does not exist. Refuses links and files that have further names. */
  const inspect = async (host: string, directory: boolean) => {
    const info = await fs.lstat(fsPath(host), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) return undefined;
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) {
      throw new Error(`Git metadata in the project is a link or has an unexpected type: ${path.relative(workspace, host)}`);
    }
    if (writable && !directory && info.nlink > 1n) {
      throw new Error("Git metadata in the project has multiple hard links.");
    }
    return info;
  };
  const protect = async (host: string, directory: boolean) => {
    const info = await inspect(host, directory);
    const visible = visibleOf(host);
    if (info) await bindRoot(host, visible, info);
    // An empty read-only folder, so no hook can be added during the command. A read-only mount has no place for it and no need.
    else if (directory && writable) args.push("--tmpfs", visible, "--remount-ro", visible);
  };
  for (const { host: folder, label: relative, names, top, otherCheckout } of folders) {
    signal?.throwIfAborted();
    const common = names.includes("objects");
    await refuseGitLinks(folder, relative);
    // Reflogs are written to a scratch folder: the real ones cannot be replaced by links, and the run leaves none.
    if (writable || names.includes("logs")) args.push("--tmpfs", visibleOf(path.join(folder, "logs")));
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
    // A missing file is mounted empty, so it cannot be created during a command that may write.
    for (const name of common ? ["config", "config.worktree"] : ["config.worktree"]) {
      const file = path.join(folder, name);
      // Discover host hooks even for hidden configs. Bubblewrap cannot overlay an anonymous --ro-bind-data file.
      const hidden = masked.has(visibleOf(file));
      const content = await readGitConfig(file, `${relative}/${name}`, writable);
      if (!content && !writable) continue;
      // Bubblewrap leaves a placeholder for config.worktree. Reuse the empty input on later launches.
      if (!content || (name === "config.worktree" && content.length === 0)) {
        if (!hidden) contents.push(["", visibleOf(file)]);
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
      if (!hidden) contents.push([serializeConfig(entries), visibleOf(file)]);
    }
    if (common) {
      covered.push(path.join(folder, "hooks"), path.join(folder, "info"));
      await protect(path.join(folder, "hooks"), true);
      // info/attributes can switch on filters from the host configuration, so the whole folder is read-only.
      await protect(path.join(folder, "info"), true);
    }
    if (names.includes("commondir")) await protect(path.join(folder, "commondir"), false);
    const backLink = path.join(folder, "gitdir");
    if (names.includes("gitdir") && writable && names.includes("commondir") && !masked.has(visibleOf(backLink))) {
      if (!await inspect(backLink, false)) continue;
      // Git finds the worktree by the end of its path. Two with the same path would count as duplicates and be pruned.
      const place = path.dirname(path.resolve(folder, await readSmall(backLink) ?? "gitdir"));
      const root = [workspace, VISIBLE_WORKSPACE].find((base) => base !== place && inside(base, place));
      let stand = path.join(OTHER_WORKTREES, root ? path.relative(root, place) : path.basename(folder), ".git");
      if (stands.has(stand)) stand = path.join(path.dirname(stand), path.basename(folder), ".git");
      stands.add(stand);
      args.push("--dir", stand);
      contents.push([`${stand}\n`, visibleOf(backLink)]);
    } else if (names.includes("gitdir")) await protect(backLink, false);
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
    for (const file of [...new Set(includes)].sort((a, b) => a.length - b.length)) {
      if (file === workspace || !inside(workspace, file) || covered.some((done) => inside(done, file))) continue;
      const info = await fs.lstat(fsPath(file), { bigint: true }).catch(() => undefined);
      if (!info?.isDirectory()) {
        if (info) await protect(file, false);
        continue;
      }
      // Git takes nothing from a folder, but it would from a file in its place: a mount point cannot be replaced.
      // It goes above the last mount around the folder and below those inside. A hidden or read-only place needs none.
      const visible = visibleOf(file);
      const around = args.findLastIndex((arg) => inside(VISIBLE_WORKSPACE, arg) && inside(arg, visible));
      if (masked.has(visible) || args[around] === visible || args[around - 1] === "--remount-ro") continue;
      const mount: string[] = [];
      await bindRoot(file, visible, info, true, mount);
      args.splice(around + 1, 0, ...mount);
    }
    if (covered.length && hardlinks.size) {
      // A read-only mount protects a name, not another link to its inode. Refuse multiply-linked files
      // under any protected hooks or info folder (including configured core.hooksPath and nested repos).
      // Check ancestors against the normalized mount paths once per link, even in a large local clone.
      const protectedFolders = new Set(covered);
      for (const folder of covered) {
        try { protectedFolders.add(realPathSync(folder)); } catch { /* The lexical path is already protected. */ }
      }
      for (const { paths } of hardlinks.values()) {
        for (const relative of paths) {
          for (let host = path.join(workspace, relative); ; host = path.dirname(host)) {
            if (protectedFolders.has(host)) throw new Error("Git metadata in the project has multiple hard links.");
            if (host === "/") break;
          }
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
  root: string, rootInfo: BigIntStats, masked: Map<string, boolean>, denied: DenyCheck, signal?: AbortSignal,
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
            if (denied(childLogical, childLogical)) masked.set(childLogical, true);
            else await visit(childPath, childLogical, info, depth + 1);
          } else if (info.nlink > 1n || denied(childLogical, childLogical)) masked.set(childLogical, false);
        }
      }
    } finally {
      await handle.close();
    }
  };
  await visit(root, root, rootInfo, 0);
}

/** Folders that move while the sandbox is prepared are rare and quick; the next attempt sees where they are now. */
const MAX_LAUNCHES = 3;

/** Start a command in the sandbox, once the prepared mounts are known to hide what the scan found. */
export async function spawnIsolated(
  command: string, argv: string[], options: LinuxSandboxOptions, stdin: "ignore" | "pipe", scanner: WorkspaceScanner = workspaceScanner,
): Promise<ToolChild> {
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
  return measureSandboxSetup(async () => {
    for (let launch = 1; ; launch++) {
      const record: LaunchRecord = { mounts: [] };
      const held = await prepareSandbox(command, argv, options, variables, stdin, scanner, record);
      // New folders can be looked for while Bubblewrap mounts: what the scan did see is checked at its mounts.
      const arrived = scanner.check({ check: "folders", ...record.folders! }, options.signal);
      arrived.catch(() => {});
      let moved: string | undefined;
      try {
        const root = await held.mounted;
        moved = await arrived ?? await scanner.check({ check: "mounts", root, folders: record.mounts }, options.signal);
        options.signal?.throwIfAborted();
        if (moved === undefined) {
          held.release();
          return held.child;
        }
        await held.stop();
      } catch (error) {
        const failure = await held.stop();
        options.signal?.throwIfAborted();
        // A mount point that was moved away makes Bubblewrap itself fail.
        moved = await arrived.catch(() => undefined);
        if (moved === undefined) throw failure === undefined ? error : new Error(failure);
      }
      if (launch === MAX_LAUNCHES) {
        throw new Error(`Folders were moved or replaced while the sandbox was being prepared, so protected files might be visible: ${JSON.stringify(moved)}. ` +
          "Retry when no other program is moving them.");
      }
    }
  });
}

async function prepareSandbox(command: string, argv: string[], options: LinuxSandboxOptions, variables: string[], stdin: "ignore" | "pipe",
  scanner: WorkspaceScanner, record: LaunchRecord): Promise<HeldSandbox> {
  const runtimeHandles = [] as Awaited<ReturnType<typeof fs.open>>[];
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
    const args = await linuxSandboxArgs(options, runtimeHandles, data, scanner, record);
    options.signal?.throwIfAborted();
    return await holdSandbox({ command, argv, args, handles: runtimeHandles, data, variables, stdin });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EMFILE" || code === "ENFILE") {
      throw new Error(`Too many open files (${code}) to prepare the sandbox. Close unused files or raise the open-file limit.`, { cause: error });
    }
    throw error;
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
        signal: request.signal, toolEnvironment: request.toolEnvironment, onWarning: request.onWarning,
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
