// PENGUIN: on-disk layout of one session.
//
//   <id>.jsonl           line 1 is the header, then the newest events, one per line.
//   <id>.history/*.jsonl older events moved out of the file above once it is full. Segments are
//                        never modified; the header lists them in order, so renaming a new
//                        `<id>.jsonl` into place commits any change to the whole history at once.
//   <id>.index.json      header fields that changed since line 1 was written. Disposable: it is
//                        ignored unless it matches the file, and rebuilt from the events.
//
// A single event is appended in place. Everything else (batches, edits, header changes,
// moving events to history) writes a new file, so it is visible completely or not at all.
// Functions marked "locked" require the session's file lock. Nothing here writes through a
// symbolic or hard link or follows one out of the history folder: a linked `<id>.jsonl` is
// replaced by a regular file, as it always was.

import crypto from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import type { SessionEvent } from "./index.js";

/** Lines per file, header included. */
export const MAX_EVENTS_PER_SESSION = 10000;
export const MAX_SESSION_BYTES = 25 * 1024 * 1024;
/** Full history segments kept per session; beyond this the per-file limits are final. */
export const MAX_HISTORY_SEGMENTS = 16;
/** Room left for the segment list when deciding what still fits next to the header. */
const HISTORY_HEADER_BYTES = 4096;

const HEADER_CHUNK_BYTES = 64 * 1024;
/** Longest header line read; a longer first line is treated as damaged. */
const MAX_HEADER_BYTES = 4 * 1024 * 1024;

const SEGMENT_FILE = /^\d{6}-[0-9a-f]{12}\.jsonl$/;

export type Header = Record<string, unknown>;
export interface HistorySegment { file: string; events: number; bytes: number }
/** Computes the header fields that follow from the events. */
export type DeriveHeader = (events: SessionEvent[], header: Header) => Header;

/** A regular file that no other name refers to. */
const isExclusiveFile = (stat: BigIntStats) => stat.isFile() && stat.nlink === 1n;

interface FileVersion { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }

export interface SessionLog {
  /** Current header, without the storage fields `log` and `history`. */
  header: Header;
  segments: HistorySegment[];
  /** Every event, history included; positions are the session's event indexes. */
  events: SessionEvent[];
  /** Events in `<id>.jsonl`. */
  activeEvents: number;
  /** Raw lines of those events; absent when the log comes from the cache. */
  lines?: string[];
  size: number;
  /** Identifies this version of line 1; undefined when the file must be rewritten before appending. */
  generation?: string;
  version: FileVersion;
}

const withoutExtension = (file: string) => file.replace(/\.jsonl$/, "");
const historyDir = (file: string) => `${withoutExtension(file)}.history`;
const indexFile = (file: string) => `${withoutExtension(file)}.index.json`;
const temporary = (file: string) => `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** A file that cannot be used as a session. `reason` is safe to show: unlike `message`, it never quotes the file. */
export class SessionFileError extends Error {
  constructor(message: string, readonly reason: string) { super(message); }
}

function parseLine(line: string, file: string, lineNo: number): unknown {
  try {
    return JSON.parse(line);
  } catch (err) {
    throw new SessionFileError(`Malformed JSONL at ${file}:${lineNo}: ${(err as SyntaxError).message}`, `invalid JSON on line ${lineNo}`);
  }
}

function parseEvent(line: string, file: string, lineNo: number): SessionEvent {
  const event = parseLine(line, file, lineNo);
  if (!isObject(event)) throw new Error(`Invalid event at ${file}:${lineNo}`);
  return event as SessionEvent;
}

/** Variant selections, compaction boundaries and checkpoint restores keep `updatedAt` (ordering and unread state). */
export function isMaintenanceEvent(event: SessionEvent): boolean {
  return Boolean((event.variantSelection || event.compaction || event.checkpointRestore) && !event.runUsage);
}

// ---------------------------------------------------------------------------
// Header stamp
// ---------------------------------------------------------------------------

function checksum(header: Header): string {
  const { log: _log, ...rest } = header;
  return crypto.createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 16);
}

/**
 * The stamp says which events line 1 already accounts for. A header without a
 * matching checksum was written by an older version or by hand; such writers
 * replace the whole file, so that header is current as it stands.
 */
function stampOf(header: Header): { generation: string; bytes: number } | undefined {
  const log = header.log;
  if (!isObject(log) || typeof log.generation !== "string" || !Number.isInteger(log.bytes)) return undefined;
  return log.sum === checksum(header) ? { generation: log.generation, bytes: log.bytes as number } : undefined;
}

function segmentsOf(header: Header, file: string): HistorySegment[] {
  if (header.history === undefined) return [];
  const segments = isObject(header.history) ? header.history.segments : undefined;
  const count = (value: unknown, limit: number) => Number.isInteger(value) && (value as number) > 0 && (value as number) <= limit;
  if (!Array.isArray(segments) || segments.length > MAX_HISTORY_SEGMENTS || !segments.every((item) => isObject(item) &&
    typeof item.file === "string" && SEGMENT_FILE.test(item.file) && count(item.events, MAX_EVENTS_PER_SESSION) && count(item.bytes, MAX_SESSION_BYTES))) {
    throw new Error(`Invalid session history list at ${file}:1`);
  }
  return segments as HistorySegment[];
}

function publicHeader(header: Header): Header {
  const { log: _log, history: _history, ...rest } = header;
  return rest;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Read a regular file of at most `maxBytes`; a symbolic link is refused. */
async function readRegular(file: string, maxBytes: number): Promise<string> {
  // Non-blocking, so a FIFO in its place cannot hang the open.
  const handle = await fsPromises.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error(`Not a session data file: ${file}`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The history folder must be a real folder next to the session; rejects with ENOENT when there is none. */
async function checkHistoryDir(file: string): Promise<string> {
  const dir = historyDir(file);
  if (!(await fsPromises.lstat(dir)).isDirectory()) throw new Error(`Session history is not a folder: ${dir}`);
  return dir;
}

async function readSegment(dir: string, segment: HistorySegment): Promise<SessionEvent[]> {
  const source = path.join(dir, segment.file);
  const damaged = () => new Error(`Session history segment does not match its record: ${source}`);
  const raw = await readRegular(source, segment.bytes);
  if (Buffer.byteLength(raw) !== segment.bytes) throw damaged();
  const lines = raw.split("\n").filter(Boolean);
  if (lines.length !== segment.events) throw damaged();
  return lines.map((line, index) => parseEvent(line, source, index + 1));
}

/**
 * Read a whole session. Needs no lock: an append in progress is not seen yet,
 * and history replaced in the meantime is read again from the new file.
 */
export async function readLog(file: string, derive: DeriveHeader): Promise<SessionLog> {
  for (let attempt = 0; ; attempt++) {
    const raw = await fsPromises.readFile(file, "utf8");
    const version = await fsPromises.lstat(file, { bigint: true });
    const lines = raw.split("\n").filter(Boolean);
    if (!lines.length) throw new Error(`Empty session file: ${file}`);
    const stored = parseLine(lines[0], file, 1);
    if (!isObject(stored)) throw new Error(`Invalid session meta at ${file}:1`);
    const segments = segmentsOf(stored, file);
    const events: SessionEvent[] = [];
    try {
      const dir = segments.length ? await checkHistoryDir(file) : "";
      for (const segment of segments) for (const event of await readSegment(dir, segment)) events.push(event);
    } catch (error) {
      if (errorCode(error) === "ENOENT" && attempt < 4) continue;
      throw error;
    }
    const archived = events.length;
    const stamp = stampOf(stored);
    // Every line is written together with its newline, so an unfinished last line behind the
    // stamp is an append that was interrupted; it was never reported as saved. Files without
    // a stamp may end without a newline, and any other damaged line is an error.
    const terminated = raw.endsWith("\n");
    let intact = terminated;
    let eventBytes = 0;
    let tail = 0;
    for (let index = 1; index < lines.length; index++) {
      const appended = stamp !== undefined && eventBytes >= stamp.bytes;
      if (appended && !terminated && index === lines.length - 1) {
        lines.pop();
        break;
      }
      events.push(parseEvent(lines[index], file, index + 1));
      if (appended) tail++;
      eventBytes += Buffer.byteLength(lines[index]) + 1;
    }
    let header = publicHeader(stored);
    if (stamp && eventBytes !== stamp.bytes) {
      const latest = tail ? events.slice(-tail).filter((event) => !isMaintenanceEvent(event)).at(-1) : undefined;
      header = { ...header, ...derive(events, header), ...(latest?.timestamp ? { updatedAt: latest.timestamp } : {}) };
    }
    intact &&= isExclusiveFile(version) && Buffer.byteLength(lines[0]) + 1 + eventBytes === Number(version.size);
    return {
      header, segments, events, activeEvents: events.length - archived, lines: lines.slice(1), size: Number(version.size),
      ...(stamp && intact ? { generation: stamp.generation } : {}), version,
    };
  }
}

export interface HeaderFile { header: Header; stat: { ino: number; size: number; mtimeMs: number } }

async function readFirstLine(file: string): Promise<{ stored: Header; lineBytes: number; stat: HeaderFile["stat"] }> {
  const handle = await fsPromises.open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new SessionFileError(`Not a session file: ${file}`, "not a regular file");
    const chunks: Buffer[] = [];
    let length = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(HEADER_CHUNK_BYTES, MAX_HEADER_BYTES - length));
      if (!chunk.length) throw new SessionFileError(`Session header is too long: ${file}`, "header is too long");
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, length);
      if (!bytesRead) break;
      const newline = chunk.subarray(0, bytesRead).indexOf(0x0a);
      chunks.push(chunk.subarray(0, newline < 0 ? bytesRead : newline));
      length += newline < 0 ? bytesRead : newline + 1;
      if (newline >= 0) break;
    }
    const line = Buffer.concat(chunks).toString("utf8");
    if (!line) throw new SessionFileError(`Empty session file: ${file}`, "header is missing");
    const stored = parseLine(line, file, 1);
    if (!isObject(stored)) throw new SessionFileError(`Invalid session meta at ${file}:1`, "header is not a JSON object");
    return { stored, lineBytes: length, stat: { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs } };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Headers rebuilt from events because their index file was lost, keyed by file version. */
const rebuiltHeaders = new Map<string, HeaderFile>();
const REBUILT_HEADER_CACHE = 2048;

/** The current header, normally without reading any event. Needs no lock. */
export async function readHeader(file: string, derive: DeriveHeader): Promise<HeaderFile> {
  for (let attempt = 0; ; attempt++) {
    const { stored, lineBytes, stat } = await readFirstLine(file);
    const header = publicHeader(stored);
    const stamp = stampOf(stored);
    if (!stamp || stat.size - lineBytes === stamp.bytes) return { header, stat };
    const index = await readRegular(indexFile(file), MAX_HEADER_BYTES).then((raw) => JSON.parse(raw) as unknown).catch(() => undefined);
    if (isObject(index) && index.generation === stamp.generation && index.size === stat.size && isObject(index.header)) {
      return { header: { ...header, ...index.header }, stat };
    }
    // The index follows each append within moments; after a crash it never does.
    if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      continue;
    }
    const known = rebuiltHeaders.get(file);
    if (known && known.stat.ino === stat.ino && known.stat.size === stat.size && known.stat.mtimeMs === stat.mtimeMs) return known;
    if (stat.size > 2 * MAX_SESSION_BYTES) return { header, stat };
    const rebuilt = { header: await readLog(file, derive).then((log) => log.header, () => header), stat };
    if (rebuiltHeaders.size >= REBUILT_HEADER_CACHE) rebuiltHeaders.delete(rebuiltHeaders.keys().next().value!);
    rebuiltHeaders.set(file, rebuilt);
    return rebuilt;
  }
}

// ---------------------------------------------------------------------------
// Writer cache
// ---------------------------------------------------------------------------

/**
 * Logs this process wrote last, so that an append does not read the session
 * again. An entry counts only while the file is exactly the version left by
 * that write; anything written by another process is read from disk.
 * Only up to OPEN_LOG_BYTES are kept here. A larger log stays available as long as
 * the caller's session, which shares its events, does (see `retainLog`).
 */
const openLogs = new Map<string, WeakRef<SessionLog>>();
const recentLogs = new Map<string, SessionLog>();
const sessionLogs = new WeakMap<object, SessionLog>();
const OPEN_LOGS = 8;
const OPEN_LOG_BYTES = 64 * 1024 * 1024;

const logBytes = (log: SessionLog) => log.segments.reduce((sum, segment) => sum + segment.bytes, log.size);

function forget(file: string): void {
  openLogs.delete(file);
  recentLogs.delete(file);
}

function remember(file: string, log: SessionLog): void {
  forget(file);
  for (const [key, ref] of openLogs) if (!ref.deref()) openLogs.delete(key);
  openLogs.set(file, new WeakRef(log));
  recentLogs.set(file, log);
  let bytes = [...recentLogs.values()].reduce((sum, item) => sum + logBytes(item), 0);
  for (const [key, item] of recentLogs) {
    if (recentLogs.size <= OPEN_LOGS && bytes <= OPEN_LOG_BYTES) break;
    recentLogs.delete(key);
    bytes -= logBytes(item);
  }
}

/** Keep the log last written to `file` available for as long as `owner` is in use. */
export function retainLog(owner: object, file: string): void {
  const log = openLogs.get(file)?.deref();
  if (log) sessionLogs.set(owner, log);
}

/** Log sizes held by this module itself, for tests. */
export const cachedLogBytes = () => [...recentLogs.values()].map(logBytes);

/** Locked. The session as it is on disk, from the cache when nobody else has written to it. */
export async function openLog(file: string, derive: DeriveHeader): Promise<SessionLog> {
  const known = openLogs.get(file)?.deref();
  if (known) {
    const now = await fsPromises.lstat(file, { bigint: true });
    const { version } = known;
    if (now.ino === version.ino && now.size === version.size && now.mtimeNs === version.mtimeNs && now.ctimeNs === version.ctimeNs) return known;
    forget(file);
  }
  return readLog(file, derive);
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

async function fsyncDir(dir: string): Promise<void> {
  let handle: fsPromises.FileHandle | undefined;
  try {
    handle = await fsPromises.open(dir, "r");
    await handle.sync();
  } catch {
    // Best effort; some fs/open configs don't allow directory fd syncing.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeSynced(file: string, data: string | Buffer): Promise<void> {
  const handle = await fsPromises.open(file, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Whether one more line can be appended in place. */
export function canAppend(log: SessionLog, lineBytes: number): boolean {
  return log.generation !== undefined && log.activeEvents + 2 <= MAX_EVENTS_PER_SESSION && log.size + lineBytes + 1 <= MAX_SESSION_BYTES;
}

/** Locked. Append one event line; `derived` are the header fields that follow from it. */
export async function appendLine(file: string, log: SessionLog, line: string, derived: Header): Promise<void> {
  forget(file);
  const size = log.size + Buffer.byteLength(line) + 1;
  const handle = await fsPromises.open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
  let version: BigIntStats;
  try {
    const now = await handle.stat({ bigint: true });
    if (now.ino !== log.version.ino || now.size !== log.version.size || !isExclusiveFile(now)) {
      throw new Error(`Session file was replaced during a write: ${file}`);
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  try {
    await handle.appendFile(`${line}\n`, "utf8");
    const target = indexFile(file);
    const temp = temporary(target);
    const indexed = fsPromises.writeFile(temp, JSON.stringify({ generation: log.generation, size, header: derived }), { mode: 0o600, flag: "wx" })
      .then(() => fsPromises.rename(temp, target)).catch(() => fsPromises.rm(temp, { force: true }).catch(() => undefined));
    try { await handle.datasync(); }
    finally { await indexed; }
    version = await handle.stat({ bigint: true });
  } catch (error) {
    // Nothing of a failed append may stay behind: the caller may retry it. If even this fails,
    // readers ignore an unfinished line, but a complete one counts as saved and a retry then
    // repeats it: a duplicate is preferred over reporting an unsynced event as saved.
    await handle.truncate(log.size).catch(() => undefined);
    throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
  log.events.push(JSON.parse(line) as SessionEvent);
  // The same object, so that sessions retaining it keep the current state.
  remember(file, Object.assign(log, { header: { ...log.header, ...derived }, activeEvents: log.activeEvents + 1, lines: undefined, size, version }));
}

/**
 * Split event lines into full history segments, oldest first, and the rest that
 * fits next to the header. The last line always stays in the active file.
 */
export function splitLines(lines: string[], headerBytes: number): { segments: string[][]; active: string[] } {
  const sizes = lines.map((line) => Buffer.byteLength(line) + 1);
  let remaining = sizes.reduce((sum, size) => sum + size, headerBytes + HISTORY_HEADER_BYTES);
  const segments: string[][] = [];
  let start = 0;
  while (start < lines.length - 1 && (remaining > MAX_SESSION_BYTES || lines.length - start >= MAX_EVENTS_PER_SESSION)) {
    let end = start;
    let bytes = 0;
    while (end < lines.length - 1 && end - start < MAX_EVENTS_PER_SESSION - 1 && bytes + sizes[end] <= MAX_SESSION_BYTES) bytes += sizes[end++];
    if (end === start) break;
    segments.push(lines.slice(start, end));
    remaining -= bytes;
    start = end;
  }
  return { segments, active: lines.slice(start) };
}

export function headerBytes(header: Header): number {
  return Buffer.byteLength(JSON.stringify(header)) + 1;
}

/** Bytes of the active file that `commitLog` would write without moving anything to history. */
export function activeBytes(header: Header, kept: HistorySegment[], events: readonly SessionEvent[], lines: string[]): number {
  const body = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
  return Buffer.byteLength(headerLine(header, kept, firstUserIndex(events), body)) + 1 + body;
}

const firstUserIndex = (events: readonly SessionEvent[]) => events.findIndex((event) => event.type === "user");

function headerLine(header: Header, segments: HistorySegment[], firstUser: number, bodyBytes: number, generation = "0".repeat(16)): string {
  const archived = segments.reduce((sum, segment) => sum + segment.events, 0);
  const full: Header = { ...publicHeader(header), ...(segments.length ? { history: {
    segments,
    // Head scans look for a user event near the start of the file; keep one findable after it moved to history.
    ...(firstUser >= 0 && firstUser < archived ? { firstUser: { type: "user", eventIndex: firstUser } } : {}),
  } } : {}) };
  return JSON.stringify({ ...full, log: { generation, bytes: bodyBytes, sum: checksum(JSON.parse(JSON.stringify(full)) as Header) } });
}

export interface LogCommit {
  header: Header;
  events: SessionEvent[];
  /** Existing segments that stay as they are. */
  kept: HistorySegment[];
  /** Event lines of new segments that follow them. */
  archive: string[][];
  active: string[];
  /** Whether the session had, or may have, segments that are no longer listed. */
  hadHistory: boolean;
}

/** Locked. Replace the session atomically: new segments first, then the file that lists them. */
export async function commitLog(file: string, commit: LogCommit): Promise<void> {
  forget(file);
  const dir = path.dirname(file);
  const history = historyDir(file);
  await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
  const segments = [...commit.kept];
  const created: string[] = [];
  const temp = temporary(file);
  const body = commit.active.map((line) => `${line}\n`).join("");
  let version: BigIntStats;
  let generation: string;
  try {
    if (commit.archive.length) {
      await fsPromises.mkdir(history, { mode: 0o700 }).catch((error) => { if (errorCode(error) !== "EEXIST") throw error; });
      await checkHistoryDir(file);
    }
    for (const lines of commit.archive) {
      const data = Buffer.from(lines.map((line) => `${line}\n`).join(""));
      const name = `${String(segments.length + 1).padStart(6, "0")}-${crypto.randomBytes(6).toString("hex")}.jsonl`;
      created.push(name);
      await writeSynced(path.join(history, name), data);
      segments.push({ file: name, events: lines.length, bytes: data.length });
    }
    if (created.length) {
      await fsyncDir(history);
      await fsyncDir(dir);
    }
    generation = crypto.randomBytes(8).toString("hex");
    const head = headerLine(commit.header, segments, firstUserIndex(commit.events), Buffer.byteLength(body), generation);
    await writeSynced(temp, `${head}\n${body}`);
    await fsPromises.rename(temp, file);
  } catch (error) {
    await fsPromises.rm(temp, { force: true }).catch(() => undefined);
    for (const name of created) await fsPromises.rm(path.join(history, name), { force: true }).catch(() => undefined);
    throw error;
  }
  // Committed: nothing below may fail the write.
  await fsyncDir(dir);
  await fsPromises.rm(indexFile(file), { force: true }).catch(() => undefined);
  if (commit.hadHistory || segments.length) {
    const listed = new Set(segments.map((segment) => segment.file));
    for (const name of await checkHistoryDir(file).then((folder) => fsPromises.readdir(folder)).catch(() => [] as string[])) {
      if (!listed.has(name)) await fsPromises.rm(path.join(history, name), { force: true }).catch(() => undefined);
    }
    if (!segments.length) await fsPromises.rmdir(history).catch(() => undefined);
  }
  try { version = await fsPromises.lstat(file, { bigint: true }); }
  catch { return; }
  remember(file, { header: publicHeader(commit.header), segments, events: commit.events, activeEvents: commit.active.length,
    size: Number(version.size), generation, version });
}

/** Locked. Replace the header and leave every event as it is. Returns the saved header. */
export async function rewriteHeader(file: string, derive: DeriveHeader, patch: (header: Header) => Header): Promise<Header> {
  const known = openLogs.get(file)?.deref() ? await openLog(file, derive) : undefined;
  const current = known ? known.header : (await readHeader(file, derive)).header;
  const raw = await fsPromises.readFile(file);
  const newline = raw.indexOf(0x0a);
  const stored = parseLine(raw.subarray(0, newline < 0 ? raw.length : newline).toString("utf8"), file, 1) as Header;
  let body = newline < 0 ? Buffer.alloc(0) : raw.subarray(newline + 1);
  if (body.length && body[body.length - 1] !== 0x0a) {
    // Same rule as in `readLog`: behind the stamp it is an interrupted append.
    const start = body.lastIndexOf(0x0a) + 1;
    const stamp = stampOf(stored);
    body = stamp && start >= stamp.bytes ? body.subarray(0, start) : Buffer.concat([body, Buffer.from("\n")]);
  }
  const segments = segmentsOf(stored, file);
  const firstUser = isObject(stored.history) && isObject(stored.history.firstUser) ? Number(stored.history.firstUser.eventIndex) : -1;
  const next = publicHeader(patch({ ...current }));
  const generation = crypto.randomBytes(8).toString("hex");
  const head = Buffer.from(`${headerLine(next, segments, firstUser, body.length, generation)}\n`);
  const temp = temporary(file);
  forget(file);
  try {
    await writeSynced(temp, Buffer.concat([head, body]));
    await fsPromises.rename(temp, file);
  } catch (error) {
    await fsPromises.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  await fsyncDir(path.dirname(file));
  await fsPromises.rm(indexFile(file), { force: true }).catch(() => undefined);
  if (known?.generation) {
    const version = await fsPromises.lstat(file, { bigint: true }).catch(() => undefined);
    if (version) remember(file, Object.assign(known, { header: next, lines: undefined, size: Number(version.size), generation, version }));
  }
  return next;
}

/** Locked. Remove a session with its history; rejects with ENOENT when there is no such session. */
export async function removeLog(file: string): Promise<void> {
  forget(file);
  rebuiltHeaders.delete(file);
  await fsPromises.unlink(file);
  await fsPromises.rm(indexFile(file), { force: true }).catch(() => undefined);
  await fsPromises.rm(historyDir(file), { recursive: true, force: true }).catch(() => undefined);
}
