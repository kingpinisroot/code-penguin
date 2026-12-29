// PENGUIN: files that keep a place occupied while a sandboxed command could create one there.
//
// The sandbox can only protect a place with a mount, and a mount needs something on the host to lie on. So the file has
// to exist there while the command runs. It is removed when no sandbox needs it any more, and not before: removing a file
// takes the mounts on it away in every sandbox. Several sandboxes can share a place, also those of other Penguin
// processes, which is why a record in the user's runtime folder counts who uses it. The runtime folder is not visible to
// any command. What an application that was killed left behind is put away when Penguin starts, or by the next command.
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import { ownerIsAlive, processIdentity, tryFileLockSync, withFileLock, type ProcessOwner } from "../util/fileLock.js";
import { nativeFsSync as fs } from "./native-fs.js";
import { fsPath } from "./path-bytes.js";

export interface StandIn {
  /** Host path. Missing folders around it are created. */
  path: string;
  /** Tells a file of ours from any other, so it has to be unmistakable or harmless. */
  content: string;
}

interface StandInRecord {
  content: string;
  /** Folders created for it, the outermost first. */
  folders: string[];
  users: Array<ProcessOwner & { id: string }>;
}
type StandInRecords = Map<string, StandInRecord>;

/** Refers to a file without opening its contents. Node does not name it. */
export const O_PATH = 0o10000000;

const code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";
const infoOf = (file: string) => {
  try { return fs.lstatSync(fsPath(file), { bigint: true }); }
  catch (error) {
    if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return undefined;
    throw error;
  }
};

const isOwn = (folder: string) => {
  const info = infoOf(folder);
  return !!info?.isDirectory() && info.uid === BigInt(process.getuid!()) && !(info.mode & 0o077n);
};

/** The same folder for every process of this user, and for nobody else. It may not exist. */
function recordPlace(): string {
  const user = process.getuid!();
  const runtime = [process.env.XDG_RUNTIME_DIR, `/run/user/${user}`].find((folder) => folder && path.isAbsolute(folder) && isOwn(folder));
  return runtime ? path.join(runtime, "penguin-sandbox") : `/tmp/penguin-sandbox-${user}`;
}

function recordFolder(): string {
  const folder = recordPlace();
  try { fs.mkdirSync(folder, { mode: 0o700 }); }
  catch (error) { if (code(error) !== "EEXIST") throw error; }
  if (!isOwn(folder)) throw new Error(`The sandbox keeps its records in ${folder}, but others can change that folder. Remove it and try again.`);
  return folder;
}

const recordsIn = (folder: string) => path.join(folder, "stand-ins.json");

function readRecords(folder: string): StandInRecords {
  try {
    return new Map(JSON.parse(fs.readFileSync(recordsIn(folder), "utf8")) as Array<[string, StandInRecord]>);
  } catch (error) {
    // The file is replaced as a whole. Only a power failure can damage it, and then no sandbox runs any more.
    if (code(error) === "ENOENT" || error instanceof SyntaxError) return new Map();
    throw error;
  }
}

function writeRecords(folder: string, records: StandInRecords): void {
  const file = recordsIn(folder);
  if (!records.size) return fs.rmSync(file, { force: true });
  fs.writeFileSync(`${file}.new`, JSON.stringify([...records]), { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
}

/** Within one process the next one starts at once; the lock itself is tried again only every few milliseconds. */
let queue: Promise<unknown> = Promise.resolve();
let self: ProcessOwner | undefined;
const lockIn = (folder: string) => path.join(folder, "stand-ins.lock");
/** An earlier process can have had the same number. */
const isSelf = ({ pid, bootId, startTime }: ProcessOwner) => pid === process.pid && bootId === self?.bootId && startTime === self?.startTime;

/** Change the records while no other process does. */
function change<T>(action: (records: StandInRecords, save: () => void, folder: string) => T): Promise<T> {
  const result = queue.then(async () => {
    const folder = recordFolder();
    // Usually no other process has anything to do with it, and then this takes a fraction of a millisecond.
    let done: { value: T } | undefined;
    tryFileLockSync(lockIn(folder), self ??= { pid: process.pid, ...await processIdentity(process.pid) }, () => {
      const records = readRecords(folder);
      if (![...records.values()].every(({ users }) => users.every(isSelf))) return;
      done = { value: action(records, () => writeRecords(folder, records), folder) };
    });
    if (done) return done.value;
    return withFileLock(lockIn(folder), async () => {
      const records = readRecords(folder);
      for (const record of records.values()) {
        const alive = await Promise.all(record.users.map(ownerIsAlive));
        record.users = record.users.filter((_, index) => alive[index]);
      }
      return action(records, () => writeRecords(folder, records), folder);
    });
  });
  queue = result.catch(() => undefined);
  return result;
}

/** Whether the file at this place is one of ours, with no further name. */
export function isStandIn({ path: file, content }: StandIn): boolean {
  let fd: number;
  try { fd = fs.openSync(fsPath(file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES"].includes(code(error))) return false;
    throw error;
  }
  try {
    const info = fs.fstatSync(fd);
    return info.isFile() && info.nlink === 1 && info.size === Buffer.byteLength(content) && fs.readFileSync(fd, "utf8") === content;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A file with this content that no command can reach. It is what the sandbox mounts: opening each stand-in itself, so
 * that nothing can take its place, would need a descriptor for every one.
 */
function sourceOf(folder: string, content: string): string {
  const file = path.join(folder, `content-${createHash("sha256").update(content).digest("hex").slice(0, 16)}`);
  if (!isStandIn({ path: file, content })) {
    fs.writeFileSync(`${file}.new`, content, { mode: 0o444 });
    fs.renameSync(`${file}.new`, file);
  }
  return file;
}

/** Programs on the host see the file complete or not at all, and nothing that is there already is replaced. */
function create({ path: file, content }: StandIn): void {
  const draft = `${file}.${randomUUID()}.lock`;
  fs.writeFileSync(fsPath(draft), content, { flag: "wx", mode: 0o644 });
  try { fs.linkSync(fsPath(draft), fsPath(file)); }
  catch (error) {
    // Some file systems have no hard links.
    if (code(error) !== "EEXIST" && !infoOf(file)) fs.renameSync(fsPath(draft), fsPath(file));
  } finally {
    fs.rmSync(fsPath(draft), { force: true });
  }
}

/** Change what is in a folder, also if a command has taken the permission for that away from the folder's owner. */
export function changeIn(folder: string, action: () => void): void {
  const fd = fs.openSync(fsPath(folder), O_PATH);
  try {
    const place = `/proc/self/fd/${fd}`, mode = fs.fstatSync(fd).mode & 0o7777, isOpen = (mode & 0o700) === 0o700;
    if (!isOpen) fs.chmodSync(place, mode | 0o700);
    try { action(); } finally { if (!isOpen) fs.chmodSync(place, mode); }
  } finally {
    fs.closeSync(fd);
  }
}

/** Remove the files nobody uses any more. One that cannot be removed now is tried again with the next command. */
function clear(records: StandInRecords): void {
  for (const [file, { content, folders, users }] of records) {
    if (users.length) continue;
    try {
      if (infoOf(path.dirname(file))) changeIn(path.dirname(file), () => {
        if (isStandIn({ path: file, content })) fs.unlinkSync(fsPath(file));
      });
      for (const folder of folders.toReversed()) {
        try { fs.rmdirSync(fsPath(folder)); }
        catch (error) { if (!["ENOTEMPTY", "EEXIST", "ENOENT", "ENOTDIR"].includes(code(error))) throw error; }
      }
    } catch { continue; }
    records.delete(file);
  }
}

/** When the application starts: put away what one that was killed during a command left behind. Without a record this costs nothing. */
export async function removeLeftovers(): Promise<void> {
  if (process.platform !== "linux" || !infoOf(recordsIn(recordPlace()))) return;
  await change((records, save) => {
    clear(records);
    save();
  });
}

/** The stand-ins of one sandbox. */
export class StandIns {
  private readonly id = randomUUID();
  private readonly held = new Map<string, { content: string; info: BigIntStats }>();
  private claimed = false;

  get paths(): string[] { return [...this.held.keys()]; }

  /** Occupy these places for this sandbox. Returns by place the file to mount there, read-only. */
  async claim(wanted: readonly StandIn[]): Promise<Map<string, string>> {
    if (!wanted.length) return new Map();
    this.claimed = true;
    return change((records, save, recordFolder) => {
      clear(records);
      for (const { path: file, content } of wanted) {
        const missing: string[] = [];
        for (let folder = path.dirname(file); !infoOf(folder); folder = path.dirname(folder)) missing.unshift(folder);
        const { folders = [], users = [] } = records.get(file) ?? {};
        records.set(file, { content, folders: [...folders.filter((folder) => !missing.includes(folder)), ...missing],
          users: [...users.filter(({ id }) => id !== this.id), { ...self!, id: this.id }] });
      }
      // Recorded first, so that nothing remains unknown if the application ends right here.
      save();
      return new Map(wanted.map((standIn) => {
        const { path: file, content } = standIn;
        for (const folder of records.get(file)!.folders) if (!infoOf(folder)) fs.mkdirSync(fsPath(folder));
        if (!infoOf(file)) create(standIn);
        const info = infoOf(file);
        if (!info || !isStandIn(standIn)) throw new Error(`Another program has created ${JSON.stringify(file)} while the sandbox was being prepared. Try again.`);
        this.held.set(file, { content, info });
        return [file, sourceOf(recordFolder, content)];
      }));
    });
  }

  /**
   * Once no process of the sandbox is left. Returns the places at which something else stands now: a program on the host
   * removed the stand-in, and from then on the command could write there as well.
   */
  async release(): Promise<string[]> {
    return this.claimed ? change((records, save) => this.leave(records, save)) : [];
  }

  /** The same at the end of the process, if no other one is changing the records right then. */
  releaseSync(): string[] {
    let replaced: string[] = [];
    if (this.claimed && self) {
      const folder = recordFolder();
      tryFileLockSync(lockIn(folder), self, () => {
        const records = readRecords(folder);
        replaced = this.leave(records, () => writeRecords(folder, records));
      });
    }
    return replaced;
  }

  private leave(records: StandInRecords, save: () => void): string[] {
    const replaced: string[] = [];
    for (const [file, { content, info }] of this.held) {
      try {
        changeIn(path.dirname(file), () => {
          const now = infoOf(file);
          // The number of a removed file is soon given to another one.
          const isSame = now?.dev === info.dev && now.ino === info.ino && now.birthtimeNs === info.birthtimeNs;
          if (now && !isSame && !isStandIn({ path: file, content })) replaced.push(file);
        });
      } catch { /* The folder is gone, or a command has closed one further up, for Git as well. */ }
    }
    this.held.clear();
    this.claimed = false;
    for (const record of records.values()) record.users = record.users.filter(({ id }) => id !== this.id);
    clear(records);
    save();
    return replaced;
  }
}
