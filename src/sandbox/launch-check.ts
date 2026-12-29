// PENGUIN: compares a prepared sandbox with what the scan saw, before its command may start. Runs in the scan worker.
//
// Bubblewrap mounts by path. A folder that another program, such as a second sandboxed command, moved after the scan
// passed it would take its protected files along, away from their masks. A new hard link would show a protected file
// under a name without a mask. Two checks close that gap:
// - `checkFolders`: no folder has arrived that the scan does not know, and no further name of a protected file. Both
//   change the times of the folder around them, so only folders whose time differs are listed again, and only unknown
//   folders are walked.
// - `checkMounts`: every mount below a host folder lies in the very folder the scan inspected. It stays there: a later
//   move of that folder or of any folder above it takes the mount along.
import { constants, type BigIntStats } from "node:fs";
import path from "node:path";
import { isInside } from "../util/pathContainment.js";
import { entryRules, treeRules, type DenyRules } from "./deny-rules.js";
import { isGitFolder } from "./git-execution.js";
import { nativeFsSync as fs } from "./native-fs.js";
import type { HardlinkGroups } from "./link-masks.js";
import { entryName, fsPath } from "./path-bytes.js";
import { identity, ProtectedFiles, type ProtectedPaths } from "./protected-files.js";
import { walkTree } from "./tree-walk.js";

/** Every folder the scan walked: its host path, and in `stamps` its device, inode and change time. */
export interface WalkedFolders {
  paths: string[];
  stamps: BigUint64Array;
  /** When the scan began, in nanoseconds since the epoch. */
  since: bigint;
  /** Files with several names that stay visible in the project and the linked repository: device, inode and number of names. */
  linked: BigUint64Array;
  protected: ProtectedPaths;
}

export interface FolderCheck {
  check: "folders";
  walked: WalkedFolders;
  workspace: string;
  rules: DenyRules;
  home: string;
  protectGit: boolean;
  /** Host paths that are masked or not mounted. */
  hidden: string[];
  /** Folders in which a file stays visible only if all of its names lie there: the project and the linked repository. */
  own: string[];
  maxEntries: number;
}

export interface MountCheck {
  check: "mounts";
  /** The prepared root of the sandbox, seen from the host. */
  root: string;
  /** Folders of the sandbox that show a host folder, with the names mounted in them and what the scan inspected them as. */
  folders: Array<{ visible: string; names: string[]; dev?: bigint; ino?: bigint }>;
}

/** `moved` names what no longer matches. With neither field set the check has passed. */
export interface CheckReport { checked: true; moved?: string; failure?: string }

/** Kernel times advance in steps of up to 10 milliseconds: a change shortly after another one may not show. */
const RECENT_NS = 20_000_000n;
/**
 * Builds change folders all the time, so an unchanged tree cannot be waited for. What keeps changing is listed again
 * and again; a folder that hides by moving around would have to be missed by every one of these listings.
 */
const MAX_ROUNDS = 30;
/** With very many changing folders fewer rounds have to do. */
const MIN_ROUNDS = 10;
const MAX_LISTED = 100_000;
/** Every so many rounds all folders are compared again, not only those that keep changing. */
const FULL_ROUND = 5;
/** Linux O_PATH: refers to a file without opening its contents. Node does not name it. */
const O_PATH = 0o10000000;

const nowNs = () => BigInt(Date.now()) * 1_000_000n;
/** Changed so shortly before it was read that a further change might show the same time. */
const recent = (ctimeNs: bigint) => {
  const age = nowNs() - ctimeNs;
  return age < RECENT_NS && age > -RECENT_NS;
};

/** Collects the walked folders during a scan. */
export class FolderRecord {
  private readonly since = nowNs();
  private readonly paths: string[] = [];
  private readonly stamps: bigint[] = [];
  private readonly linked: bigint[] = [];

  /** The files with several names below a folder the command may write to, without those that get a mask. */
  addLinked(hardlinks: HardlinkGroups, hidden: ReadonlySet<string>): void {
    for (const [key, { links }] of hardlinks) if (!hidden.has(key)) this.linked.push(...key.split(":").map(BigInt), BigInt(links));
  }

  add(host: string, { dev, ino, ctimeNs }: BigIntStats): void {
    this.paths.push(host);
    this.stamps.push(dev, ino, recent(ctimeNs) ? 0n : ctimeNs);
  }

  result(protectedFiles: ProtectedFiles): WalkedFolders {
    return { paths: this.paths, stamps: BigUint64Array.from(this.stamps), since: this.since,
      linked: BigUint64Array.from(this.linked), protected: protectedFiles.paths() };
  }
}

/** A reason to prepare the sandbox again. */
class Moved extends Error {}

export function checkLaunch(request: FolderCheck | MountCheck): CheckReport {
  try {
    if (request.check === "folders") checkFolders(request);
    else checkMounts(request);
    return { checked: true };
  } catch (error) {
    if (error instanceof Moved) return { checked: true, moved: error.message };
    return { checked: true, failure: (error instanceof Error ? error.message : String(error)).toWellFormed() };
  }
}

/** A folder as it was last listed. A `time` of 0 never matches: it has to be listed again. */
interface Known { host: string; dev: bigint; ino: bigint; time: bigint; gone?: boolean }

const code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";

function checkFolders({ walked: { paths, stamps, since, linked, protected: denied }, workspace, rules, home, protectGit, hidden, own, maxEntries }: FolderCheck) {
  const known = paths.map((host, index): Known =>
    ({ host, dev: stamps[3 * index]!, ino: stamps[3 * index + 1]!, time: stamps[3 * index + 2]! }));
  const changedOf = (folders: Known[]) => folders.filter((folder) => {
    if (folder.gone) return false;
    const info = fs.lstatSync(fsPath(folder.host), { bigint: true, throwIfNoEntry: false });
    return !info || info.ctimeNs !== folder.time || info.ino !== folder.ino || info.dev !== folder.dev;
  });
  let changed = changedOf(known);
  if (!changed.length) return;

  const byPath = new Map(known.map((folder) => [folder.host, folder]));
  const hiddenPaths = new Set(hidden);
  const inProject = entryRules(rules, workspace, home), outside = treeRules(rules, home);
  const protectedFiles = new ProtectedFiles(rules, denied);
  const judged = new Map<string, bigint>();
  for (let index = 0; index < linked.length; index += 3) judged.set(identity({ dev: linked[index]!, ino: linked[index + 1]! }), linked[index + 2]!);
  let entries = 0, listed = 0;
  /** The latest change that is too fresh to be sure of. */
  let youngest = 0n;

  function deniedIn(folder: string): (name: string) => boolean {
    if (!isInside(workspace, folder)) return outside(folder);
    const relative = path.relative(workspace, folder);
    const denied = inProject(relative);
    return (name) => denied(name, relative ? `${relative}/${name}` : name);
  }

  /**
   * Whether the scan would hide this file because of its other names, or has hidden it under one of them. In a folder
   * made since the scan began a link counts only if it leads to a protected file: installations consist of hard links.
   */
  function isAlias(host: string, info: BigIntStats, made: boolean): boolean {
    const key = identity(info);
    if (protectedFiles.isNamed(key)) return true;
    if (info.nlink === 1n) return false;
    if (!made && own.some((root) => isInside(root, host))) return judged.get(key) !== info.nlink;
    return protectedFiles.hasName(key);
  }

  const isHidden = (host: string): boolean => hiddenPaths.has(host) || host !== path.dirname(host) && isHidden(path.dirname(host));

  function remember(host: string, { dev, ino, ctimeNs }: BigIntStats) {
    const fresh = recent(ctimeNs);
    if (fresh && ctimeNs > youngest) youngest = ctimeNs;
    const stamp = { dev, ino, time: fresh ? 0n : ctimeNs, gone: false };
    const folder = byPath.get(host);
    if (folder) Object.assign(folder, stamp);
    else {
      const added = { host, ...stamp };
      byPath.set(host, added);
      known.push(added);
    }
  }

  /** Walk a folder the scan has not seen at this path. Whatever would have to be hidden in there has no mask. */
  function inspectNew(root: string, { dev, ino }: BigIntStats) {
    const at = (relative: string) => relative ? path.join(root, relative) : root;
    const replaced = "A new folder was replaced";
    try {
      walkTree({ root, dev, ino, replaced,
        count: (more) => {
          entries += more;
          if (entries > maxEntries) throw new Error("Too many folders changed during sandbox setup. Retry when they are stable.");
        },
        open: ({ relative, info, names }) => {
          const host = at(relative);
          remember(host, info);
          // Created since the scan began, by a build or an installation. Moving a folder does not change when it was created.
          const fresh = info.birthtimeNs >= since;
          if (protectGit && !fresh && (names.includes(".git") || isGitFolder(path.relative(workspace, host), names))) throw new Moved(host);
          return { host, fresh, denied: deniedIn(host) };
        },
        entry: (_folder, { host, fresh, denied }, name, _relative, info) => {
          const directory = info.isDirectory();
          const special = !directory && !info.isFile() && !info.isSymbolicLink();
          if (denied(name) || special || info.isFile() && isAlias(path.join(host, name), info, fresh)) throw new Moved(path.join(host, name));
          return directory;
        },
        unreadable: (relative) => { throw new Moved(at(relative)); } });
    } catch (error) {
      if (error instanceof Error && error.message === replaced) throw new Moved(root);
      // It has vanished again, which changed the folder around it once more.
      if (code(error) !== "ENOENT") throw error;
    }
  }

  function inspectAgain(folder: Known) {
    let fd: number;
    try {
      fd = fs.openSync(fsPath(folder.host), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(code(error))) throw error;
      // The folder around it has changed as well, and its new listing shows what is there now.
      folder.gone = true;
      byPath.delete(folder.host);
      return;
    }
    try {
      const info = fs.fstatSync(fd, { bigint: true });
      if (info.dev !== folder.dev || info.ino !== folder.ino) return inspectNew(folder.host, info);
      // Nothing in it shows, whatever arrives there.
      if (isHidden(folder.host)) return remember(folder.host, info);
      const opened = `/proc/self/fd/${fd}`;
      const denied = deniedIn(folder.host);
      const names = list(opened);
      listed += names.length + 1;
      for (const { name, kind } of names) {
        const host = path.join(folder.host, name);
        if (denied(name)) {
          if (kind === "link" || !hiddenPaths.has(host)) throw new Moved(host);
        } else if (kind !== "link" && !hiddenPaths.has(host)) {
          const entry = fs.lstatSync(fsPath(`${opened}/${name}`), { bigint: true, throwIfNoEntry: false });
          const seen = byPath.get(host);
          // A folder that was here a moment ago and that nobody has looked into.
          if (kind === "special" || !entry && !seen && kind === "folder") throw new Moved(host);
          if (entry?.isFile() && isAlias(host, entry, false)) throw new Moved(host);
          if (entry?.isDirectory() && (seen?.dev !== entry.dev || seen.ino !== entry.ino)) inspectNew(host, entry);
        }
      }
      remember(folder.host, info);
    } finally {
      fs.closeSync(fd);
    }
  }

  for (let round = 1; round <= MAX_ROUNDS && (round <= MIN_ROUNDS || listed < MAX_LISTED); round++) {
    for (const folder of changed) inspectAgain(folder);
    const again = round % FULL_ROUND ? changedOf(changed) : [];
    changed = again.length ? again : changedOf(known);
    if (!changed.length) return;
    const wait = Number((youngest + RECENT_NS - nowNs()) / 1_000_000n) + 1;
    if (wait > 0 && changed.every(({ time }) => !time)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  }
}

/** The names in an open folder with their types. File systems that do not tell the type leave it undefined. */
function list(opened: string): Array<{ name: string; kind?: "file" | "link" | "folder" | "special" }> {
  try {
    return fs.readdirSync(opened, { encoding: "latin1", withFileTypes: true }).map((entry) => ({ name: entryName(entry.name),
      kind: entry.isFile() ? "file" : entry.isSymbolicLink() ? "link" : entry.isDirectory() ? "folder" : "special" }));
  } catch {
    // Node then asks for each type by name, which fails for names that are not ASCII or have just vanished.
    return fs.readdirSync(opened, { encoding: "latin1" }).map((name) => ({ name: entryName(name) }));
  }
}

function checkMounts({ root, folders }: MountCheck) {
  const open = (target: string, visible: string) => {
    try { return fs.openSync(fsPath(target), O_PATH | constants.O_NOFOLLOW); }
    catch (error) { throw ["ENOENT", "ENOTDIR"].includes(code(error)) ? new Moved(visible) : error; }
  };
  for (const { visible, names, dev, ino } of folders) {
    const fd = open(root + visible, visible);
    try {
      const info = fs.fstatSync(fd, { bigint: true });
      if (ino !== undefined && (info.dev !== dev || info.ino !== ino)) throw new Moved(visible);
      let mount: string | undefined;
      for (const name of names) {
        const target = `/proc/self/fd/${fd}/${name}`, shown = path.join(visible, name);
        const covered = fs.lstatSync(fsPath(target), { bigint: true, throwIfNoEntry: false });
        if (!covered) throw new Moved(shown);
        // Masks and generated files come from another file system. A folder mounted on itself does not.
        if (covered.dev !== info.dev) continue;
        const entry = open(target, shown);
        try {
          if (mountOf(entry) === (mount ??= mountOf(fd))) throw new Moved(shown);
        } finally {
          fs.closeSync(entry);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}

/** The kernel's number of the mount an open file was reached through. */
function mountOf(fd: number): string {
  const id = /^mnt_id:\s*(\d+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
  if (!id) throw new Error("Cannot tell the sandbox's mounts apart.");
  return id;
}
