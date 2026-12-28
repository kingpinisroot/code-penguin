// PENGUIN: the walk through the whole project before each sandboxed command. It finds what linux.ts masks or refuses.
//
// Synchronous on purpose: one blocking call per entry is several times faster than one asynchronous call per entry.
// It therefore runs in a worker thread (workspace-scan-worker.ts) and never on the application's own thread.
// Every entry is inspected on every call. Nothing is skipped and nothing is remembered between two calls.
import { constants, type BigIntStats } from "node:fs";
import path from "node:path";
import { isInside } from "../util/pathContainment.js";
import { entryRules, type DenyRules, type EntryRule } from "./deny-rules.js";
import { isGitFolder } from "./git-execution.js";
import { entryName, fsPath, pathText } from "./path-bytes.js";
import { nativeFsSync as fs } from "./native-fs.js";

/** Entries counted against the limit and inspected together before any of them is acted on. */
const STAT_BATCH = 128;
/** Above this many external hard links, group masks: dependency folders together, Git stores within one shared budget. */
const MANY_LINK_MASKS = 1_000;
/** Linux O_PATH: refers to a file without opening its contents. Node does not name it. */
const O_PATH = 0o10000000;

export interface ScanRequest {
  /** Real path of the project, and the identity it was inspected with. */
  workspace: string;
  dev: bigint;
  ino: bigint;
  /** Real path of the command's working directory. */
  cwd: string;
  rules: DenyRules;
  /** The account's home directory, for deny rules on paths that start with "~". */
  home: string;
  /** Workspace-write: find the Git folders that need protection. */
  protectGit: boolean;
  maxEntries: number;
  maxGitFolders: number;
}

/** What the caller has to do, in the order the walk met it. Paths are relative to the workspace, encoded as in pathText. */
export type ScanEvent =
  | { kind: "mask"; relative: string; directory: boolean; gitObjects?: boolean }
  | { kind: "git-history-warning"; checkout: string; wholeStore: boolean }
  | { kind: "git-folder"; relative: string; names: string[]; dev: bigint; ino: bigint }
  /** A `.git` file that names the real Git folder. */
  | { kind: "git-file"; relative: string; dev: bigint; ino: bigint };

/** Files with several hard links, by inode: how many links exist, and which of them lie in the project. */
export type HardlinkGroups = ReadonlyMap<string, { links: number; paths: string[] }>;

export interface ScanFailure { message: string; code?: string; errno?: number; syscall?: string; path?: string }

/** Exactly one of `hardlinks` and `failure` is set. After a failure `events` holds what was found until then. */
export interface ScanReport { events: ScanEvent[]; hardlinks?: HardlinkGroups; failure?: ScanFailure }

interface Folder {
  fd: number;
  /** Path of the opened folder itself, so the walk stays in it even when it is renamed. */
  opened: string;
  relative: string;
  names: string[];
  denied: EntryRule;
  /** Results for `names` from `start` up to `end`; undefined for an entry that has vanished. */
  infos: Array<BigIntStats | undefined>;
  start: number;
  next: number;
  end: number;
  /** Keep the folder open after the walk (see `held`). */
  hold: boolean;
}

/**
 * Walk the workspace. `held` receives descriptors of the reported Git folders and files. The caller closes them once
 * those are mounted: while they are open, no other file can take over the inode number the caller compares.
 */
export function scanWorkspace(request: ScanRequest, held: number[]): ScanReport {
  const { workspace, protectGit } = request;
  const events: ScanEvent[] = [];
  const hardlinks = new Map<string, { links: number; paths: string[] }>();
  /** Names in every folder that was walked, each folder after the ones below it. */
  const listings = new Map<string, string[]>();
  const rulesFor = entryRules(request.rules, workspace, request.home);
  const stack: Folder[] = [];
  let entries = 0;
  let gitFolders = 0;

  function enter(target: string, relative: string, dev: bigint, ino: bigint) {
    let fd: number;
    try {
      fd = fs.openSync(fsPath(target), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
      if (relative && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const folder: Folder = { fd, opened: `/proc/self/fd/${fd}`, relative, names: [], denied: rulesFor(relative),
      infos: [], start: 0, next: 0, end: 0, hold: false };
    // From here on the folder is closed with the others, whatever happens.
    stack.push(folder);
    const current = fs.fstatSync(fd, { bigint: true });
    if (current.dev !== dev || current.ino !== ino) {
      throw new Error("A project directory was replaced during sandbox setup. Retry when the directory is stable.");
    }
    folder.names = fs.readdirSync(folder.opened, { encoding: "latin1" }).map(entryName);
    // A Git folder (.git, a bare or separate repository, a submodule's or a worktree's admin folder).
    // Its own mount point cannot be renamed or replaced; its config and hooks are protected after the walk.
    if (protectGit && isGitFolder(relative, folder.names)) {
      if (gitFolders++ >= request.maxGitFolders) {
        throw new Error(`The project holds more than ${request.maxGitFolders} Git repositories; the sandbox cannot protect them all.`);
      }
      folder.hold = true;
      events.push({ kind: "git-folder", relative, names: folder.names, dev, ino });
    }
  }

  function leave() {
    const { fd, hold } = stack.pop()!;
    if (hold) held.push(fd);
    else fs.closeSync(fd);
  }

  function inspectBatch(folder: Folder) {
    folder.start = folder.end;
    folder.end = Math.min(folder.start + STAT_BATCH, folder.names.length);
    entries += folder.end - folder.start;
    if (entries > request.maxEntries) throw new Error("Workspace exceeds the sandbox inspection limit.");
    folder.infos = [];
    for (let index = folder.start; index < folder.end; index++) {
      // Editors and build tools may replace ordinary entries between readdir and lstat.
      folder.infos.push(fs.lstatSync(fsPath(`${folder.opened}/${folder.names[index]}`), { bigint: true, throwIfNoEntry: false }));
    }
  }

  function inspect(folder: Folder, name: string, info: BigIntStats) {
    const relative = folder.relative ? `${folder.relative}/${name}` : name;
    const denied = folder.denied(name, relative);
    if (info.isSymbolicLink()) {
      if (denied) throw new Error(`Protected workspace path is a symlink: ${relative}`);
      // An agent could swap a linked .git for a folder with its own hooks.
      if (protectGit && name === ".git") throw new Error(`Git metadata in the project is a link and cannot be protected: ${relative}`);
      return;
    }
    const directory = info.isDirectory();
    // A .git file names the real Git folder; it stays as it is.
    if (protectGit && name === ".git" && info.isFile() && !denied) {
      if (info.nlink > 1n) throw new Error("Git metadata in the project has multiple hard links.");
      holdFile(`${folder.opened}/${name}`);
      events.push({ kind: "git-file", relative, dev: info.dev, ino: info.ino });
    } else if (denied || !directory && !info.isFile()) events.push({ kind: "mask", relative, directory });
    else if (directory) enter(`${folder.opened}/${name}`, relative, info.dev, info.ino);
    else if (info.nlink > 1n) {
      const key = `${info.dev}:${info.ino}`;
      const group = hardlinks.get(key) ?? { links: Number(info.nlink), paths: [] };
      group.paths.push(relative);
      hardlinks.set(key, group);
    }
  }

  /** Without a descriptor the caller still compares the file it mounts and refuses another one. */
  function holdFile(target: string) {
    try { held.push(fs.openSync(fsPath(target), O_PATH | constants.O_NOFOLLOW)); } catch { /* it vanished */ }
  }

  try {
    enter(workspace, "", request.dev, request.ino);
    // An explicit stack: a deeply nested project must not exhaust the call stack.
    while (stack.length) {
      const folder = stack[stack.length - 1]!;
      if (folder.next < folder.end) {
        const index = folder.next++;
        const info = folder.infos[index - folder.start];
        if (info) inspect(folder, folder.names[index]!, info);
      } else if (folder.end < folder.names.length) inspectBatch(folder);
      else {
        listings.set(folder.relative, folder.names);
        leave();
      }
    }
    maskExternalLinks(request, hardlinks, listings, events);
    return { events, hardlinks };
  } catch (error) {
    return { events, failure: describe(error) };
  } finally {
    while (stack.length) leave();
  }
}

// Only for reporting and widening a mask to the entire object store. No name can exempt a hard link.
const OBJECT_PATH = /(?:^|\/)objects\/(?:[a-f0-9]{2}\/[a-f0-9]{38}(?:[a-f0-9]{24})?|pack\/pack-[a-f0-9]{40}(?:[a-f0-9]{24})?\.(?:pack|idx|rev|bitmap))$/;

/** The nearest checkout and the Git store holding its objects. Only words the recovery hint: no mount depends on it. */
function currentCheckout(workspace: string, cwd: string, listings: ReadonlyMap<string, string[]>) {
  for (let folder = cwd; ; folder = path.dirname(folder)) {
    const relative = path.relative(workspace, folder);
    const names = listings.get(relative);
    if (names?.includes(".git")) {
      const git = path.join(relative, ".git");
      return { checkout: relative, store: listings.has(git) ? git : linkedStore(workspace, folder, listings) };
    }
    if (names && isGitFolder(relative, names)) return { checkout: relative, store: relative };
    if (folder === workspace || folder === "/") return;
  }
}

/** Follow a `.git` file (submodule, worktree, separate Git folder) to a store the walk has listed. */
function linkedStore(workspace: string, checkout: string, listings: ReadonlyMap<string, string[]>): string | undefined {
  const link = smallText(path.join(checkout, ".git"));
  if (!link?.startsWith("gitdir: ")) return;
  const admin = path.resolve(checkout, link.slice("gitdir: ".length));
  const relative = path.relative(workspace, admin);
  if (!listings.get(relative)?.includes("commondir")) return relative;
  const common = smallText(path.join(admin, "commondir"));
  return common === undefined ? undefined : path.relative(workspace, path.resolve(admin, common));
}

/** The first line of a small regular file, or undefined. Never follows a link or waits on a pipe. */
function smallText(target: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(fsPath(target), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return;
    const buffer = Buffer.alloc(4_096);
    return pathText(buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0))).split(/\r?\n/)[0];
  } catch {
    return;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Files with a hard link outside the project (or in a place the walk masks). */
function maskExternalLinks({ workspace, cwd }: ScanRequest, hardlinks: HardlinkGroups, listings: ReadonlyMap<string, string[]>, events: ScanEvent[]) {
  const masks = new Map<string, boolean>();
  for (const { links, paths } of hardlinks.values()) {
    if (links === paths.length) continue;
    for (const relative of paths) masks.set(relative, false);
  }
  // Mixed fanouts (a local clone with new objects) cannot be folded by the all-children rule below.
  // Only the shared objects of this store count toward masking the entire directory.
  const gitMasks = new Map<string, string[]>();
  for (const relative of masks.keys()) {
    const object = OBJECT_PATH.exec(relative);
    if (!object) continue;
    const git = relative.slice(0, object.index);
    let files = gitMasks.get(git);
    if (!files) {
      const names = listings.get(git);
      if (!names || !isGitFolder(git, names)) continue;
      files = [];
      gitMasks.set(git, files);
    }
    files.push(relative);
    masks.delete(relative);
  }
  if (masks.size > MANY_LINK_MASKS) {
    // Per-file mounts are costly in dependency stores full of external hard links.
    for (const [folder, names] of listings) {
      if (!folder || !names.length || isInside(path.join(workspace, folder), cwd) ||
          !names.every((name) => masks.has(`${folder}/${name}`))) continue;
      for (const name of names) masks.delete(`${folder}/${name}`);
      masks.set(folder, true);
    }
  }
  for (const [relative, directory] of masks) events.push({ kind: "mask", relative, directory });
  if (!gitMasks.size) return;
  // Bubblewrap refuses more than 9,000 arguments, so all stores share one budget of single masks.
  // The smallest stores keep their other objects readable; the rest are hidden as a whole.
  const folded = new Set<string>();
  let single = 0;
  for (const [git, files] of [...gitMasks].sort(([, a], [, b]) => a.length - b.length)) {
    if (single + files.length > MANY_LINK_MASKS) folded.add(git);
    else single += files.length;
  }
  const current = currentCheckout(workspace, cwd, listings);
  // Keep enclosing store masks last, even if a repository is nested inside another object store.
  for (const [git, files] of [...gitMasks].sort(([a], [b]) => b.length - a.length)) {
    const wholeStore = folded.has(git);
    if (wholeStore) {
      events.push({ kind: "mask", relative: path.join(git, "objects"), directory: true, gitObjects: true });
    } else {
      for (const relative of files) events.push({ kind: "mask", relative, directory: false });
    }
    if (git === current?.store) events.push({ kind: "git-history-warning", checkout: current.checkout, wholeStore });
  }
}

/** An error as plain data: a copy between threads would lose the system error's fields. */
function describe(error: unknown): ScanFailure {
  if (!(error instanceof Error)) return { message: String(error).toWellFormed() };
  const { message, code, errno, syscall, path: file } = error as NodeJS.ErrnoException;
  return { message: message.toWellFormed(), code, errno, syscall, path: file };
}
