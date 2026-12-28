// PENGUIN: the walk through the whole project before each sandboxed command. It finds what linux.ts masks or refuses.
//
// Synchronous on purpose: one blocking call per entry is several times faster than one asynchronous call per entry.
// It therefore runs in a worker thread (workspace-scan-worker.ts) and never on the application's own thread.
// Every entry is inspected on every call. Nothing is skipped and nothing is remembered between two calls.
import { constants, type BigIntStats } from "node:fs";
import path from "node:path";
import { entryRules, type DenyRules } from "./deny-rules.js";
import { scanExposedTrees, type ExposedTrees } from "./exposed-trees.js";
import { isGitFolder } from "./git-execution.js";
import { FolderRecord, type WalkedFolders } from "./launch-check.js";
import { maskProjectLinks, type HardlinkGroups } from "./link-masks.js";
import { MountBudget, type MountPlan } from "./mount-budget.js";
import { nativeFsSync as fs } from "./native-fs.js";
import { fsPath } from "./path-bytes.js";
import { ProtectedFiles } from "./protected-files.js";
import { walkTree, type OpenFolder } from "./tree-walk.js";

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
  /** The host folders and files mounted next to the project. */
  exposed?: ExposedTrees;
  /** For all of them together. */
  maxExposedEntries?: number;
  /** Decides how many files are hidden one by one; without it only their number counts. */
  mounts?: MountPlan;
  /** Report every walked folder, for the check before the command starts (launch-check.ts). */
  record?: boolean;
}

/** What the caller has to do, in the order the walk met it. Paths are relative to the workspace, encoded as in pathText. */
export type ScanEvent =
  | { kind: "mask"; relative: string; directory: boolean; gitObjects?: boolean }
  /** Something outside the project to hide, by its absolute host path. */
  | { kind: "hide"; host: string; directory: boolean }
  | { kind: "git-history-warning"; checkout: string; wholeStore: boolean }
  /** Files below these folders next to the project were hidden only because of a hard link. */
  | { kind: "hidden-links-warning"; trees: string[]; files: number }
  | { kind: "git-folder"; relative: string; names: string[]; dev: bigint; ino: bigint }
  /** A `.git` file that names the real Git folder. */
  | { kind: "git-file"; relative: string; dev: bigint; ino: bigint }
  /** Last of all, if asked for: the folders of the project and of everything next to it. */
  | { kind: "walked"; folders: WalkedFolders };

export interface ScanFailure { message: string; code?: string; errno?: number; syscall?: string; path?: string }

/** Exactly one of `hardlinks` and `failure` is set. After a failure `events` holds what was found until then. */
export interface ScanReport { events: ScanEvent[]; hardlinks?: HardlinkGroups; failure?: ScanFailure }

/**
 * Walk the workspace. `held` receives descriptors of the reported Git folders and files. The caller closes them once
 * those are mounted: while they are open, no other file can take over the inode number the caller compares.
 */
export function scanWorkspace(request: ScanRequest, held: number[]): ScanReport {
  const { workspace, cwd, protectGit } = request;
  const events: ScanEvent[] = [];
  const hardlinks = new Map<string, { links: number; paths: string[] }>();
  /** Names in every folder that was walked, each folder after the ones below it. */
  const listings = new Map<string, string[]>();
  const protectedFiles = new ProtectedFiles(request.rules);
  const rulesFor = entryRules(request.rules, workspace, request.home);
  const gitFolders = new Set<OpenFolder>();
  const walked = request.record ? new FolderRecord() : undefined;
  const budget = new MountBudget(request.mounts);
  let entries = 0;

  function open(folder: OpenFolder) {
    walked?.add(folder.relative ? path.join(workspace, folder.relative) : workspace, folder.info);
    // A Git folder (.git, a bare or separate repository, a submodule's or a worktree's admin folder).
    // Its own mount point cannot be renamed or replaced; its config and hooks are protected after the walk.
    if (protectGit && isGitFolder(folder.relative, folder.names)) {
      if (gitFolders.size >= request.maxGitFolders) {
        throw new Error(`The project holds more than ${request.maxGitFolders} Git repositories; the sandbox cannot protect them all.`);
      }
      gitFolders.add(folder);
      const { dev, ino } = folder.info;
      events.push({ kind: "git-folder", relative: folder.relative, names: folder.names, dev, ino });
    }
    return rulesFor(folder.relative);
  }

  function count(more: number) {
    entries += more;
    if (entries > request.maxEntries) throw new Error("Workspace exceeds the sandbox inspection limit.");
  }

  function entry(folder: OpenFolder, isDenied: ReturnType<typeof rulesFor>, name: string, relative: string, info: BigIntStats): boolean {
    const denied = isDenied(name, relative);
    if (info.isSymbolicLink()) {
      if (denied) throw new Error(`Protected workspace path is a symlink: ${relative}`);
      // An agent could swap a linked .git for a folder with its own hooks.
      if (protectGit && name === ".git") throw new Error(`Git metadata in the project is a link and cannot be protected: ${relative}`);
      return false;
    }
    const directory = info.isDirectory();
    // A .git file names the real Git folder; it stays as it is.
    if (protectGit && name === ".git" && info.isFile() && !denied) {
      if (info.nlink > 1n) throw new Error("Git metadata in the project has multiple hard links.");
      holdFile(`${folder.opened}/${name}`);
      events.push({ kind: "git-file", relative, dev: info.dev, ino: info.ino });
    } else if (denied || !directory && !info.isFile()) {
      if (!directory) protectedFiles.addFile(info);
      else protectedFiles.addFolder(path.join(workspace, relative));
      events.push({ kind: "mask", relative, directory });
      budget.spendMask(directory, budget.projectViews);
    } else if (directory) return true;
    else if (info.nlink > 1n) {
      const key = `${info.dev}:${info.ino}`;
      const group = hardlinks.get(key) ?? { links: Number(info.nlink), paths: [] };
      group.paths.push(relative);
      hardlinks.set(key, group);
    }
    return false;
  }

  /** Without a descriptor the caller still compares the file it mounts and refuses another one. */
  function holdFile(target: string) {
    try { held.push(fs.openSync(fsPath(target), O_PATH | constants.O_NOFOLLOW)); } catch { /* it vanished */ }
  }

  try {
    walkTree({ root: workspace, dev: request.dev, ino: request.ino, count, open, entry, held,
      replaced: "A project directory was replaced during sandbox setup. Retry when the directory is stable.",
      hold: (folder) => gitFolders.has(folder),
      close: ({ relative, names }) => { listings.set(relative, names); } });
    const project = { workspace, cwd, hardlinks, listings };
    budget.spendGitFolders(gitFolders.size + (request.exposed?.git ? 2 : 0));
    maskProjectLinks(project, budget, events);
    if (request.exposed) scanExposedTrees(request, request.exposed, project, protectedFiles, budget, events, walked);
    if (walked) events.push({ kind: "walked", folders: walked.result(protectedFiles) });
    return { events, hardlinks };
  } catch (error) {
    return { events, failure: describe(error) };
  }
}

/** An error as plain data: a copy between threads would lose the system error's fields. */
function describe(error: unknown): ScanFailure {
  if (!(error instanceof Error)) return { message: String(error).toWellFormed() };
  const { message, code, errno, syscall, path: file } = error as NodeJS.ErrnoException;
  return { message: message.toWellFormed(), code, errno, syscall, path: file };
}
