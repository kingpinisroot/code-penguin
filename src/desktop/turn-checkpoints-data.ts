// PENGUIN: The data of turn checkpoints: contracts and limits, the check and the API view of a manifest, and the file access behind
// them. The state of a workspace file is read without following symlinks; snapshots and manifests are written as private files.
//
// It imports no other part of the turn checkpoints.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readlinkSync, readSync, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldToEvents } from "node:timers/promises";
import { MAX_WRITE_BYTES, type FileIdentity } from "../tools/fsutil.js";
import { isInside, WORKBENCH_LIMITS } from "./workbench-fs.js";

export const CHECKPOINT_LIMITS = Object.freeze({
  /** Checkpoints kept (and listed) per conversation; the oldest go first. */
  perSession: 50,
  /** Checkpoints kept in total. */
  total: 1000,
  /** Snapshot bytes kept in total. */
  totalBytes: 512 * 1024 * 1024,
  /** Snapshot bytes of one checkpoint. */
  checkpointBytes: 64 * 1024 * 1024,
  /** File bytes read synchronously around one tool call; what exceeds it gets `size_limit`. */
  callBytes: 16 * 1024 * 1024,
  /** Largest file that is snapshotted: what the file tools can write back. */
  fileMaxBytes: MAX_WRITE_BYTES,
  /** Files one checkpoint describes; the rest are only counted. */
  files: 200,
  retentionMs: 30 * 24 * 60 * 60_000,
  /** A checkpoint folder without a readable manifest is removed after this long. */
  incompleteMs: 60 * 60_000,
  /** Larger texts are restorable but get no diff and no line counts. */
  diffSourceBytes: 1024 * 1024,
  diffBytesPerFile: 64 * 1024,
  /** Diff text of one `GET /api/checkpoints/:id` response. */
  diffBytes: 256 * 1024,
  manifestBytes: 1024 * 1024,
  /** Parsed manifests kept in memory. */
  cachedManifests: 200,
  cachedManifestBytes: 8 * 1024 * 1024,
  /** Rendered `GET /api/checkpoints/:id` diffs kept in memory. */
  cachedDetails: 8,
});

export type CheckpointFileStatus = "added" | "modified" | "deleted";
/** Why a file has no usable snapshot and cannot be restored. */
export type CheckpointGap = "too_large" | "size_limit" | "unreadable" | "not_captured";
const CHECKPOINT_GAPS: ReadonlySet<unknown> = new Set<CheckpointGap>(["too_large", "size_limit", "unreadable", "not_captured"]);
export type CheckpointSkipReason = CheckpointGap | "already_restored" | "changed_since" | "unsafe_path" | "snapshot_missing" | "write_failed";

export type CheckpointFileState =
  | { exists: false }
  | { exists: true; sha256: string; size: number; mode: number }
  | { exists: true; gap: CheckpointGap };

export interface CheckpointManifestFile {
  path: string;
  status: CheckpointFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  before: CheckpointFileState;
  after: CheckpointFileState;
}

export interface CheckpointManifest {
  version: 1;
  id: string;
  sessionId: string;
  turnId: string;
  eventIndex: number;
  /** Timestamp of the turn's user message, to notice that it was edited away later. */
  turnAt: string;
  createdAt: string;
  /** Real path of the workspace the turn worked in. */
  workspace: string;
  files: CheckpointManifestFile[];
  omittedFiles: number;
  storedBytes: number;
}

export interface CheckpointFile {
  /** Workspace-relative, "/"-separated. */
  path: string;
  status: CheckpointFileStatus;
  /** Net lines over the whole turn; 0 for binary files and files without a diff. */
  additions: number;
  deletions: number;
  binary?: true;
  /** False when the file has no usable snapshot; `reason` says why. */
  restorable: boolean;
  reason?: CheckpointGap;
}

export interface TurnCheckpoint {
  id: string;
  sessionId: string;
  turnId: string;
  eventIndex: number;
  createdAt: string;
  files: CheckpointFile[];
  totals: { files: number; additions: number; deletions: number };
  /** Files beyond the per-checkpoint limit are counted in `omittedFiles` only. */
  truncated?: true;
  omittedFiles?: number;
  /** The user message at `eventIndex` was edited or replaced since. */
  superseded?: true;
}

export interface CheckpointDiffFile extends CheckpointFile {
  /** Redacted unified diff from before to after the turn, or a bracketed note when there is none. */
  diff: string;
  /** The diff was cut; its last line says so. */
  truncated?: true;
  /** Why `diff` is only a note. */
  omitted?: "binary" | "too_large" | "diff_limit" | "unavailable";
}

const SHA256 = /^[a-f0-9]{64}$/;
const HASH_CHUNK_BYTES = 1024 * 1024;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
/** Like `sha256`, without holding the event loop for a whole file. */
export async function sha256InSteps(data: Buffer): Promise<string> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < data.length; offset += HASH_CHUNK_BYTES) {
    if (offset) await yieldToEvents();
    hash.update(data.subarray(offset, offset + HASH_CHUNK_BYTES));
  }
  return hash.digest("hex");
}

export interface ReadState {
  state: CheckpointFileState;
  data?: Buffer;
  identity?: FileIdentity;
  /** Changes whenever the file is written or replaced; decides for files without a hash. */
  stamp: string;
  /** The content was read long enough after the last change that an equal stamp proves equal content. */
  settled?: boolean;
}

export const stampOf = (info: Stats) => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
/** Two writes within one timestamp tick look the same (2 s on the coarsest file systems). */
export const isSettled = (info: Stats) => Date.now() - Math.max(info.mtimeMs, info.ctimeMs) > 2000;
const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

export function pathStamp(absolute: string): string {
  try { return stampOf(lstatSync(absolute)); } catch (error) { return isMissing(error) ? "absent" : "unreadable"; }
}

export const absentState = (): ReadState => ({ state: { exists: false }, stamp: "absent" });
export const gapState = (reason: CheckpointGap, stamp: string): ReadState => ({ state: { exists: true, gap: reason }, stamp });

const READ_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

/**
 * Whether an open descriptor is the regular, singly linked file at `absolute`
 * inside `root`. Checked after the open: a parent folder replaced by a symlink
 * in between leads to a file that is not the one at this path.
 */
function isFileAt(root: string, absolute: string, fd: number, info: Stats): boolean {
  if (!info.isFile() || info.nlink !== 1) return false;
  if (process.platform === "linux" && readlinkSync(`/proc/self/fd/${fd}`) !== absolute) return false;
  if (locateInside(root, absolute)?.absolute !== absolute) return false;
  const entry = lstatSync(absolute);
  return entry.dev === info.dev && entry.ino === info.ino;
}

/**
 * Read a regular, singly linked file without following a symlink.
 * Synchronous on purpose: the run continues as soon as the event handler
 * returns, so an asynchronous read could already see the tool's output.
 * Callers bound `maxBytes`; larger files get the gap `size_limit`.
 */
export function readFileState(root: string, absolute: string, maxBytes: number): ReadState {
  let fd: number;
  try { fd = openSync(absolute, READ_FLAGS); }
  catch (error) { return isMissing(error) ? absentState() : gapState("unreadable", pathStamp(absolute)); }
  try {
    const info = fstatSync(fd);
    const stamp = stampOf(info);
    if (!isFileAt(root, absolute, fd, info)) return gapState("unreadable", stamp);
    if (info.size > CHECKPOINT_LIMITS.fileMaxBytes) return gapState("too_large", stamp);
    if (info.size > maxBytes) return gapState("size_limit", stamp);
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, length);
      if (read === 0) break;
      length += read;
    }
    if (length !== info.size) return gapState("unreadable", stamp); // written to during the read
    const data = buffer.subarray(0, length);
    return { state: { exists: true, sha256: sha256(data), size: length, mode: info.mode & 0o777 }, data,
      identity: { dev: info.dev, ino: info.ino }, stamp, settled: isSettled(info) };
  } catch { return gapState("unreadable", pathStamp(absolute)); }
  finally { closeSync(fd); }
}

/**
 * The same state, read and hashed in steps that let other requests run, for
 * use when no tool is running. The content is kept up to `keepBytes`.
 */
export async function readFileStateInSteps(root: string, absolute: string, keepBytes: number): Promise<ReadState> {
  let handle: fs.FileHandle;
  try { handle = await fs.open(absolute, READ_FLAGS); }
  catch (error) { return isMissing(error) ? absentState() : gapState("unreadable", pathStamp(absolute)); }
  try {
    const info = await handle.stat();
    const stamp = stampOf(info);
    if (!isFileAt(root, absolute, handle.fd, info)) return gapState("unreadable", stamp);
    if (info.size > CHECKPOINT_LIMITS.fileMaxBytes) return gapState("too_large", stamp);
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(Math.min(info.size + 1, HASH_CHUNK_BYTES));
    const kept: Buffer[] | undefined = info.size <= keepBytes ? [] : undefined;
    let length = 0;
    while (length <= info.size) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, length);
      if (bytesRead === 0) break;
      const part = chunk.subarray(0, bytesRead);
      hash.update(part);
      kept?.push(Buffer.from(part));
      length += bytesRead;
    }
    // Written to during the read: the hash may describe a mix of both versions.
    if (length !== info.size || stampOf(await handle.stat()) !== stamp) return gapState("unreadable", stamp);
    return { state: { exists: true, sha256: hash.digest("hex"), size: length, mode: info.mode & 0o777 },
      ...(kept ? { data: Buffer.concat(kept, length) } : {}), identity: { dev: info.dev, ino: info.ino }, stamp, settled: isSettled(info) };
  } catch { return gapState("unreadable", pathStamp(absolute)); }
  finally { await handle.close().catch(() => undefined); }
}

/** A tool path inside `root` without symlink components; undefined otherwise. */
export function locateInside(root: string, input: string): { absolute: string; relative: string } | undefined {
  const absolute = path.resolve(root, input);
  if (absolute === root || !isInside(root, absolute)) return undefined;
  const parts = path.relative(root, absolute).split(path.sep);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) return undefined; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      return undefined;
    }
  }
  const relative = parts.join("/");
  return relative.length <= WORKBENCH_LIMITS.pathMaxLength ? { absolute, relative } : undefined;
}

/** Same content; undefined when a state without a hash makes that unknown. */
export function sameContent(a: CheckpointFileState, b: CheckpointFileState): boolean | undefined {
  if (!a.exists || !b.exists) return a.exists === b.exists;
  return "gap" in a || "gap" in b ? undefined : a.sha256 === b.sha256;
}

export function stateGap(file: Pick<CheckpointManifestFile, "before" | "after">): CheckpointGap | undefined {
  if (file.before.exists && "gap" in file.before) return file.before.gap;
  // Without the turn's end state a later change could not be noticed.
  return file.after.exists && "gap" in file.after ? file.after.gap : undefined;
}

export function checkpointFileView(file: CheckpointManifestFile): CheckpointFile {
  const reason = stateGap(file);
  return { path: file.path, status: file.status, additions: file.additions, deletions: file.deletions,
    ...(file.binary ? { binary: true as const } : {}), restorable: !reason, ...(reason ? { reason } : {}) };
}

export function checkpointView(manifest: CheckpointManifest, events?: readonly { type: string; timestamp: string }[]): TurnCheckpoint {
  const files = manifest.files.map(checkpointFileView);
  const turn = events?.[manifest.eventIndex];
  return {
    id: manifest.id, sessionId: manifest.sessionId, turnId: manifest.turnId, eventIndex: manifest.eventIndex,
    createdAt: manifest.createdAt, files,
    totals: { files: files.length + manifest.omittedFiles, additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0) },
    ...(manifest.omittedFiles ? { truncated: true as const, omittedFiles: manifest.omittedFiles } : {}),
    ...(events && (turn?.type !== "user" || turn.timestamp !== manifest.turnAt) ? { superseded: true as const } : {}),
  };
}

function validState(value: unknown): value is CheckpointFileState {
  if (!value || typeof value !== "object") return false;
  const state = value as Record<string, unknown>;
  if (state.exists === false) return true;
  return state.exists === true && (CHECKPOINT_GAPS.has(state.gap) ||
    (typeof state.sha256 === "string" && SHA256.test(state.sha256) && Number.isSafeInteger(state.size) && Number(state.size) >= 0 &&
      Number(state.size) <= CHECKPOINT_LIMITS.fileMaxBytes && Number.isInteger(state.mode) && Number(state.mode) >= 0 && Number(state.mode) <= 0o777));
}

/** Structural check of a manifest read back from disk; its paths must be plain workspace-relative ones. */
export function validManifest(value: unknown, sessionId: string, id: string): value is CheckpointManifest {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<CheckpointManifest>;
  return item.version === 1 && item.id === id && item.sessionId === sessionId && typeof item.turnId === "string" &&
    Number.isSafeInteger(item.eventIndex) && typeof item.turnAt === "string" && typeof item.workspace === "string" &&
    path.isAbsolute(item.workspace) && typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt)) &&
    Number.isSafeInteger(item.omittedFiles) && Number.isSafeInteger(item.storedBytes) && Array.isArray(item.files) &&
    item.files.length <= CHECKPOINT_LIMITS.files && item.files.every((file) => file && typeof file.path === "string" &&
      file.path !== "" && !path.isAbsolute(file.path) && file.path.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
      ["added", "modified", "deleted"].includes(file.status) && Number.isSafeInteger(file.additions) && Number.isSafeInteger(file.deletions) &&
      validState(file.before) && validState(file.after));
}

export async function writePrivate(file: string, data: string | Buffer): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, data, { mode: 0o600, flag: "wx" });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}

/** Create a private directory, or make an existing one private; an existing symlink or file in its place is refused. */
export async function privateDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (!info.isDirectory()) throw new Error("The checkpoint folder must be a regular directory.");
  if (process.platform === "win32" || (info.mode & 0o777) === 0o700) return;
  // Through a descriptor, so a symlink put in its place meanwhile is not followed.
  const handle = await fs.open(directory, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try { await handle.chmod(0o700); } finally { await handle.close(); }
}
