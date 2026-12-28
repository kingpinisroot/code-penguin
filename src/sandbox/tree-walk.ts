// PENGUIN: the synchronous walk the sandbox's scans share: through the project and through every host folder mounted
// next to it. Runs in the scan worker only.
import { constants, type BigIntStats } from "node:fs";
import { nativeFsSync as fs } from "./native-fs.js";
import { entryName, fsPath } from "./path-bytes.js";

/** Entries counted against the limit and inspected together before any of them is acted on. */
const STAT_BATCH = 128;

export interface OpenFolder {
  /** Path of the opened folder itself, so the walk stays in it even when it is renamed. */
  readonly opened: string;
  /** From the root of the walk; "" for the root. */
  readonly relative: string;
  /** Read before the names, so any later change of the folder shows in its times. */
  readonly info: BigIntStats;
  readonly names: string[];
}

export interface Walk<State> {
  root: string;
  /** The identity the root was inspected with. */
  dev: bigint;
  ino: bigint;
  /** What to say when a folder is not the one inspected a moment before. */
  replaced: string;
  /** Called with the number of entries about to be inspected; throws when there are too many. */
  count(entries: number): void;
  /** A folder was opened and listed. Its answer is passed along with each of its entries. */
  open(folder: OpenFolder): State;
  /** Whether to enter this entry; asked for folders and everything else alike, entered only if it is a folder. */
  entry(folder: OpenFolder, state: State, name: string, relative: string, info: BigIntStats): boolean;
  /** Every entry of the folder and everything below it is done. */
  close?(folder: OpenFolder): void;
  /** Whether to keep the folder's descriptor open after the walk, in `held`. */
  hold?(folder: OpenFolder): boolean;
  held?: number[];
  /** A folder this account cannot list or enter. Without this the walk ends with the error. */
  unreadable?(relative: string): void;
}

interface Level<State> {
  fd: number;
  folder?: OpenFolder;
  state?: State;
  /** Results for the names from `start` up to `end`; undefined for an entry that has vanished. */
  infos: Array<BigIntStats | undefined>;
  start: number;
  next: number;
  end: number;
}

const refused = (error: unknown) => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

export function walkTree<State>(walk: Walk<State>): void {
  // An explicit stack: a deeply nested tree must not exhaust the call stack.
  const stack: Array<Level<State>> = [];

  function enter(target: string, relative: string, dev: bigint, ino: bigint) {
    let fd: number;
    try {
      fd = fs.openSync(fsPath(target), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
      if (relative && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      if (!walk.unreadable || !refused(error)) throw error;
      walk.unreadable(relative);
      return;
    }
    const level: Level<State> = { fd, infos: [], start: 0, next: 0, end: 0 };
    // From here on the folder is closed with the others, whatever happens.
    stack.push(level);
    const info = fs.fstatSync(fd, { bigint: true });
    if (info.dev !== dev || info.ino !== ino) throw new Error(walk.replaced);
    const opened = `/proc/self/fd/${fd}`;
    const folder = { opened, relative, info, names: fs.readdirSync(opened, { encoding: "latin1" }).map(entryName) };
    level.folder = folder;
    level.state = walk.open(folder);
  }

  function leave() {
    const { fd, folder } = stack.pop()!;
    if (folder && walk.held && walk.hold?.(folder)) walk.held.push(fd);
    else fs.closeSync(fd);
  }

  /** False when the folder can be listed but not entered. */
  function inspectBatch(level: Level<State>, { opened, names }: OpenFolder): boolean {
    level.start = level.end;
    level.end = Math.min(level.start + STAT_BATCH, names.length);
    walk.count(level.end - level.start);
    level.infos = [];
    try {
      for (let index = level.start; index < level.end; index++) {
        // Editors and build tools may replace ordinary entries between readdir and lstat.
        level.infos.push(fs.lstatSync(fsPath(`${opened}/${names[index]}`), { bigint: true, throwIfNoEntry: false }));
      }
    } catch (error) {
      if (!walk.unreadable || !refused(error)) throw error;
      return false;
    }
    return true;
  }

  try {
    enter(walk.root, "", walk.dev, walk.ino);
    while (stack.length) {
      const level = stack[stack.length - 1]!;
      const folder = level.folder!;
      if (level.next < level.end) {
        const index = level.next++;
        const info = level.infos[index - level.start];
        if (!info) continue;
        const name = folder.names[index]!;
        const relative = folder.relative ? `${folder.relative}/${name}` : name;
        if (walk.entry(folder, level.state!, name, relative, info) && info.isDirectory()) {
          enter(`${folder.opened}/${name}`, relative, info.dev, info.ino);
        }
      } else if (level.end < folder.names.length) {
        if (inspectBatch(level, folder)) continue;
        walk.unreadable!(folder.relative);
        leave();
      } else {
        walk.close?.(folder);
        leave();
      }
    }
  } finally {
    while (stack.length) leave();
  }
}
