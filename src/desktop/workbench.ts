// Workbench backend: workspace files, Git status/diffs and turn checkpoints.
//
// Every function takes the workspace root and a deny predicate supplied by the
// desktop server (the sandbox deny list). Responses only ever contain
// workspace-relative paths with "/" separators. Nothing here writes to the
// repository; only a confirmed checkpoint restore writes to the workspace.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, rmSync, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldToEvents } from "node:timers/promises";
import { CHANGE_LIMITS, CHANGE_TOOLS, changeTargets, isChangeArtifact, redactChangeText, type ChangeArtifact } from "../core/changes.js";
import type { ToolApprovalRequest } from "../core/loop.js";
import type { AgentRuntime, RuntimeEvent } from "../runtime/agent.js";
import { DEFAULT_SESSIONS_DIR_NAME, TURN_CHECKPOINTS_DIR_NAME } from "../sessions/index.js";
import { unifiedDiff } from "../util/diff.js";
import { ownerIsAlive, processIdentity } from "../util/fileLock.js";
import { readBoundedFile } from "../util/fsx.js";
import { ensureParentDir, MAX_WRITE_BYTES, PathSafetyError, resolveAllowedToolPath, unlinkVerified, writeAtomic,
  type FileIdentity } from "../tools/fsutil.js";
import { turnIdFor } from "./chat.js";
import {
  WORKBENCH_LIMITS,
  WorkbenchError,
  isInside,
  type PathDenied,
} from "./workbench-fs.js";

export {
  PREVIEW_EXTENSIONS,
  WORKBENCH_EXCLUDED_DIRS,
  WORKBENCH_LIMITS,
  WorkbenchError,
  assertSafeToOpen,
  languageFor,
  normalizeRelativePath,
  openWorkspaceFile,
  parseTreeDepth,
  readWorkspaceBytes,
  resolveInside,
  resolveWorkspaceEntry,
  saveWorkspaceFile,
  workspaceFile,
  workspacePreview,
  workspaceRoot,
  workspaceTree,
  type FileResponse,
  type PathDenied,
  type PreviewFile,
  type TreeEntry,
  type TreeResponse,
  type WorkbenchErrorCode,
  type WorkbenchScope,
  type WorkspaceBytes,
  type WorkspaceEntry,
} from "./workbench-fs.js";

export {
  changesetSignature,
  countTextLines,
  gitBlame,
  gitChangeset,
  gitDiff,
  gitDirectoryFor,
  gitLog,
  gitStatus,
  parseNumstat,
  parsePageSize,
  parsePorcelainV2,
  parseStagedFlag,
  runGit,
  type BlameCommit,
  type BlameLine,
  type ChangesetFile,
  type ChangesetResponse,
  type ChangesetSignature,
  type FileDiff,
  type GitBlameResponse,
  type GitBranch,
  type GitCommit,
  type GitDiffResponse,
  type GitLineStats,
  type GitLogResponse,
  type GitPerson,
  type GitStatusCode,
  type GitStatusEntry,
  type GitStatusResponse,
} from "./git-read.js";

// ---------------------------------------------------------------------------
// Turn checkpoints
//
// A checkpoint keeps the files one conversation turn changed as they were
// before the turn, plus the state the turn left them in. TurnCheckpointRecorder
// observes a native run's tool events and reads the files around each built-in
// edit (writeFile, editFile, applyPatch: the tools that produce `changes`
// artifacts); it never runs a tool. TurnCheckpointStore keeps the snapshots
// under PENGUIN_HOME/turn-checkpoints/<sessionId>/<checkpointId>/ and restores
// them. See docs/ARCHITECTURE.md, "Turn checkpoints".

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

type CheckpointFileState =
  | { exists: false }
  | { exists: true; sha256: string; size: number; mode: number }
  | { exists: true; gap: CheckpointGap };

interface CheckpointManifestFile {
  path: string;
  status: CheckpointFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  before: CheckpointFileState;
  after: CheckpointFileState;
}

interface CheckpointManifest {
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

const CHECKPOINT_ID = /^cp-[a-z0-9]{6,12}-[a-f0-9]{12}$/;
const CHECKPOINT_SESSION_ID = /^[a-z0-9][a-z0-9-]{0,127}$/i;
const SHA256 = /^[a-f0-9]{64}$/;
/** Marks a checkpoint a live process is still writing; see TurnCheckpointStore.save. */
const ACTIVE_MARKER = ".active";
const HASH_CHUNK_BYTES = 1024 * 1024;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
/** Like `sha256`, without holding the event loop for a whole file. */
async function sha256InSteps(data: Buffer): Promise<string> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < data.length; offset += HASH_CHUNK_BYTES) {
    if (offset) await yieldToEvents();
    hash.update(data.subarray(offset, offset + HASH_CHUNK_BYTES));
  }
  return hash.digest("hex");
}
const checkpointNotFound = () => new WorkbenchError(404, "checkpoint_not_found", "This checkpoint does not exist or has expired.");

interface ReadState {
  state: CheckpointFileState;
  data?: Buffer;
  identity?: FileIdentity;
  /** Changes whenever the file is written or replaced; decides for files without a hash. */
  stamp: string;
  /** The content was read long enough after the last change that an equal stamp proves equal content. */
  settled?: boolean;
}

const stampOf = (info: Stats) => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
/** Two writes within one timestamp tick look the same (2 s on the coarsest file systems). */
const isSettled = (info: Stats) => Date.now() - Math.max(info.mtimeMs, info.ctimeMs) > 2000;
const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

function pathStamp(absolute: string): string {
  try { return stampOf(lstatSync(absolute)); } catch (error) { return isMissing(error) ? "absent" : "unreadable"; }
}

const absentState = (): ReadState => ({ state: { exists: false }, stamp: "absent" });
const gapState = (reason: CheckpointGap, stamp: string): ReadState => ({ state: { exists: true, gap: reason }, stamp });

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
function readFileState(root: string, absolute: string, maxBytes: number): ReadState {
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
async function readFileStateInSteps(root: string, absolute: string, keepBytes: number): Promise<ReadState> {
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
function locateInside(root: string, input: string): { absolute: string; relative: string } | undefined {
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
function sameContent(a: CheckpointFileState, b: CheckpointFileState): boolean | undefined {
  if (!a.exists || !b.exists) return a.exists === b.exists;
  return "gap" in a || "gap" in b ? undefined : a.sha256 === b.sha256;
}

function decodeText(data: Buffer): string | undefined {
  if (data.includes(0)) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); } catch { return undefined; }
}

function stateGap(file: Pick<CheckpointManifestFile, "before" | "after">): CheckpointGap | undefined {
  if (file.before.exists && "gap" in file.before) return file.before.gap;
  // Without the turn's end state a later change could not be noticed.
  return file.after.exists && "gap" in file.after ? file.after.gap : undefined;
}

const changeStatusOf = (before: CheckpointFileState, after: CheckpointFileState): CheckpointFileStatus =>
  !before.exists ? "added" : !after.exists ? "deleted" : "modified";

function checkpointFileView(file: CheckpointManifestFile): CheckpointFile {
  const reason = stateGap(file);
  return { path: file.path, status: file.status, additions: file.additions, deletions: file.deletions,
    ...(file.binary ? { binary: true as const } : {}), restorable: !reason, ...(reason ? { reason } : {}) };
}

function checkpointView(manifest: CheckpointManifest, events?: readonly { type: string; timestamp: string }[]): TurnCheckpoint {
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
function validManifest(value: unknown, sessionId: string, id: string): value is CheckpointManifest {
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

async function writePrivate(file: string, data: string | Buffer): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, data, { mode: 0o600, flag: "wx" });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}

/** Create a private directory, or make an existing one private; an existing symlink or file in its place is refused. */
async function privateDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (!info.isDirectory()) throw new Error("The checkpoint folder must be a regular directory.");
  if (process.platform === "win32" || (info.mode & 0o777) === 0o700) return;
  // Through a descriptor, so a symlink put in its place meanwhile is not followed.
  const handle = await fs.open(directory, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try { await handle.chmod(0o700); } finally { await handle.close(); }
}

/** Cut to `limit` bytes at a line boundary, so no half-redacted line is shown. */
function cutDiff(text: string, limit: number): string {
  const cut = Buffer.from(text, "utf8").subarray(0, Math.max(0, limit));
  const newline = cut.lastIndexOf(0x0a);
  return newline < 0 ? "" : cut.subarray(0, newline + 1).toString("utf8");
}

export interface CheckpointRestoreResult {
  restored: string[];
  skipped: Array<{ path: string; reason: CheckpointSkipReason }>;
}

/** Validate the body of `POST /api/checkpoints/:id/restore`. */
export function parseCheckpointRestore(input: Record<string, unknown>): { paths?: string[] } {
  if (input.confirm !== true) {
    throw new WorkbenchError(400, "confirmation_required", "Restoring overwrites workspace files. Send confirm: true.", { parameter: "confirm" });
  }
  if (input.paths === undefined) return {};
  if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > CHECKPOINT_LIMITS.files ||
      input.paths.some((item) => typeof item !== "string" || !item)) {
    throw new WorkbenchError(400, "invalid_parameter", `paths must list 1 to ${CHECKPOINT_LIMITS.files} files of the checkpoint.`,
      { parameter: "paths" });
  }
  return { paths: [...new Set(input.paths as string[])] };
}

export class TurnCheckpointStore {
  private readonly root: string;
  private readonly sessions: string;
  /** Checkpoints a run of this process is still writing, with their folder once it exists; never pruned. */
  private readonly active = new Map<string, string | undefined>();
  private pruning: Promise<void> | undefined;
  /** Manifests by folder, least recently used first. Cached objects are shared: never change them. */
  private readonly manifests = new Map<string, { stamp: string; size: number; manifest: CheckpointManifest }>();
  private manifestCacheBytes = 0;
  /** Diffs by folder, valid for exactly the manifest object they were made from. */
  private readonly details = new Map<string, { manifest: CheckpointManifest; files: CheckpointDiffFile[] }>();

  constructor(home: string) {
    this.root = path.join(home, TURN_CHECKPOINTS_DIR_NAME);
    this.sessions = path.join(home, DEFAULT_SESSIONS_DIR_NAME);
  }

  private directory(sessionId: string, id: string): string {
    if (!CHECKPOINT_SESSION_ID.test(sessionId) || !CHECKPOINT_ID.test(id)) throw checkpointNotFound();
    return path.join(this.root, sessionId, id);
  }

  private blob(manifest: Pick<CheckpointManifest, "sessionId" | "id">, hash: string): string {
    return path.join(this.directory(manifest.sessionId, manifest.id), "files", hash);
  }

  /** Mark a checkpoint as being written. Returns its ID. */
  open(): string {
    const id = `cp-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
    this.active.set(id, undefined);
    return id;
  }

  close(id: string): void {
    const directory = this.active.get(id);
    this.active.delete(id);
    if (directory) try { rmSync(path.join(directory, ACTIVE_MARKER), { force: true }); } catch { /* ends with this process */ }
  }

  /**
   * Write the snapshots first and the manifest last, then drop snapshots it no
   * longer names. While the checkpoint is open, a marker that names this
   * process keeps other windows from pruning it: later saves rely on the
   * snapshots already on disk.
   */
  async save(manifest: CheckpointManifest, blobs: ReadonlyMap<string, Buffer>): Promise<void> {
    const text = JSON.stringify(manifest);
    if (Buffer.byteLength(text) > CHECKPOINT_LIMITS.manifestBytes) throw new Error("The checkpoint manifest is too large.");
    const directory = this.directory(manifest.sessionId, manifest.id);
    const files = path.join(directory, "files");
    for (const item of [this.root, path.dirname(directory), directory]) await privateDirectory(item);
    if (this.active.has(manifest.id)) {
      await writePrivate(path.join(directory, ACTIVE_MARKER), JSON.stringify({ pid: process.pid, ...await processIdentity(process.pid) }));
      this.active.set(manifest.id, directory);
    }
    await privateDirectory(files);
    const present = new Set(await fs.readdir(files));
    for (const [hash, data] of blobs) if (!present.has(hash)) await writePrivate(path.join(files, hash), data);
    await writePrivate(path.join(directory, "manifest.json"), text);
    const named = new Set(manifest.files.flatMap(({ before, after }) => [before, after])
      .flatMap((state) => state.exists && "sha256" in state ? [state.sha256] : []));
    for (const name of present) if (!named.has(name)) await fs.rm(path.join(files, name), { force: true });
  }

  /** Whether a live process, for example another window, is still writing this checkpoint. */
  private async isBeingWritten(directory: string): Promise<boolean> {
    try {
      const owner: unknown = JSON.parse((await readBoundedFile(path.join(directory, ACTIVE_MARKER), { maxBytes: 4096 })).data.toString("utf8"));
      return Boolean(owner) && typeof owner === "object" && await ownerIsAlive(owner as Parameters<typeof ownerIsAlive>[0]);
    } catch { return false; }
  }

  async remove(sessionId: string, id: string): Promise<void> {
    const directory = this.directory(sessionId, id);
    this.forget(directory);
    await fs.rm(directory, { recursive: true, force: true });
  }

  /** A snapshot, verified against its hash; undefined when it is missing or damaged. */
  async readBlob(manifest: Pick<CheckpointManifest, "sessionId" | "id">, state: CheckpointFileState): Promise<Buffer | undefined> {
    if (!state.exists || "gap" in state) return undefined;
    const data = await readBoundedFile(this.blob(manifest, state.sha256), { maxBytes: state.size }).then((file) => file.data, () => undefined);
    return data && data.length === state.size && await sha256InSteps(data) === state.sha256 ? data : undefined;
  }

  private forget(directory: string): void {
    this.manifestCacheBytes -= this.manifests.get(directory)?.size ?? 0;
    this.manifests.delete(directory);
    this.details.delete(directory);
  }

  /** The manifest, from memory while its file is unchanged. `remember: false` leaves the cache to the requests. */
  private async readManifest(sessionId: string, id: string, remember = true): Promise<CheckpointManifest | undefined> {
    const directory = this.directory(sessionId, id);
    const file = path.join(directory, "manifest.json");
    try {
      // Taken before the read: a file replaced meanwhile no longer matches the stamp.
      const info = await fs.lstat(file);
      const stamp = stampOf(info);
      const cached = this.manifests.get(directory);
      if (cached?.stamp === stamp) {
        this.manifests.delete(directory);
        this.manifests.set(directory, cached);
        return cached.manifest;
      }
      const { data } = await readBoundedFile(file, { maxBytes: CHECKPOINT_LIMITS.manifestBytes });
      const parsed: unknown = JSON.parse(data.toString("utf8"));
      if (!validManifest(parsed, sessionId, id)) return undefined;
      if (remember && isSettled(info)) {
        this.forget(directory);
        this.manifests.set(directory, { stamp, size: data.length, manifest: parsed });
        this.manifestCacheBytes += data.length;
        for (const oldest of this.manifests.keys()) {
          if (this.manifests.size <= CHECKPOINT_LIMITS.cachedManifests && this.manifestCacheBytes <= CHECKPOINT_LIMITS.cachedManifestBytes) break;
          this.forget(oldest);
        }
      }
      return parsed;
    } catch {
      this.forget(directory);
      return undefined;
    }
  }

  private async sessionManifests(sessionId: string): Promise<CheckpointManifest[]> {
    const ids = (await fs.readdir(path.join(this.root, sessionId)).catch(() => [] as string[])).filter((id) => CHECKPOINT_ID.test(id));
    const manifests = await Promise.all(ids.map((id) => this.readManifest(sessionId, id)));
    return manifests.filter((item): item is CheckpointManifest => Boolean(item))
      .sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1);
  }

  /** A conversation's checkpoints, newest last. `events` marks turns that were edited away. */
  async list(sessionId: string, events: readonly { type: string; timestamp: string }[]): Promise<TurnCheckpoint[]> {
    if (!CHECKPOINT_SESSION_ID.test(sessionId)) return [];
    const oldest = Date.now() - CHECKPOINT_LIMITS.retentionMs;
    return (await this.sessionManifests(sessionId)).filter((item) => Date.parse(item.createdAt) >= oldest || this.active.has(item.id))
      .slice(-CHECKPOINT_LIMITS.perSession).map((item) => checkpointView(item, events));
  }

  /** Find a checkpoint by its ID alone. Throws 404 `checkpoint_not_found` when unknown or expired. */
  async find(id: string): Promise<CheckpointManifest> {
    if (!CHECKPOINT_ID.test(id)) throw checkpointNotFound();
    for (const sessionId of await fs.readdir(this.root).catch(() => [] as string[])) {
      if (!CHECKPOINT_SESSION_ID.test(sessionId)) continue;
      const manifest = await this.readManifest(sessionId, id);
      if (!manifest) continue;
      if (Date.parse(manifest.createdAt) < Date.now() - CHECKPOINT_LIMITS.retentionMs && !this.active.has(id)) break;
      return manifest;
    }
    throw checkpointNotFound();
  }

  /** The checkpoint with a bounded, redacted diff per file. */
  async detail(manifest: CheckpointManifest, events: readonly { type: string; timestamp: string }[]):
    Promise<{ checkpoint: TurnCheckpoint; files: CheckpointDiffFile[] }> {
    const directory = this.directory(manifest.sessionId, manifest.id);
    const cached = this.details.get(directory);
    const files = cached?.manifest === manifest ? cached.files : await this.diffFiles(manifest);
    this.details.delete(directory);
    // A snapshot that could not be read may only be missing for the moment.
    if (!files.some((file) => file.omitted === "unavailable")) this.details.set(directory, { manifest, files });
    for (const oldest of this.details.keys()) {
      if (this.details.size <= CHECKPOINT_LIMITS.cachedDetails) break;
      this.details.delete(oldest);
    }
    return { checkpoint: checkpointView(manifest, events), files };
  }

  private async diffFiles(manifest: CheckpointManifest): Promise<CheckpointDiffFile[]> {
    const files: CheckpointDiffFile[] = [];
    let remaining = CHECKPOINT_LIMITS.diffBytes;
    const note = (file: CheckpointManifestFile, omitted: NonNullable<CheckpointDiffFile["omitted"]>, text: string) => {
      files.push({ ...checkpointFileView(file), diff: `[${text}]\n`, omitted });
    };
    for (const file of manifest.files) {
      if (file.binary) { note(file, "binary", "no diff: binary file"); continue; }
      const sizes = [file.before, file.after].map((state) => state.exists && "size" in state ? state.size : 0);
      if (stateGap(file) === "too_large" || sizes.some((size) => size > CHECKPOINT_LIMITS.diffSourceBytes)) {
        note(file, "too_large", "no diff: file too large");
        continue;
      }
      if (remaining <= 0) { note(file, "diff_limit", `no diff: response limit of ${CHECKPOINT_LIMITS.diffBytes} bytes reached`); continue; }
      const [before, after] = await Promise.all([file.before, file.after].map(async (state) =>
        state.exists ? (await this.readBlob(manifest, state))?.toString("utf8") : ""));
      if (before === undefined || after === undefined) { note(file, "unavailable", "no diff: no snapshot of this file"); continue; }
      const { hunks } = unifiedDiff(before, after, 3, CHANGE_LIMITS.maxEdits);
      const { text } = redactChangeText(`--- ${file.before.exists ? `a/${file.path}` : "/dev/null"}\n+++ ${
        file.after.exists ? `b/${file.path}` : "/dev/null"}\n${hunks}`);
      const limit = Math.min(CHECKPOINT_LIMITS.diffBytesPerFile, remaining);
      const size = Buffer.byteLength(text);
      if (size <= limit) {
        remaining -= size;
        files.push({ ...checkpointFileView(file), diff: text });
        continue;
      }
      const cut = cutDiff(text, limit);
      remaining = limit < CHECKPOINT_LIMITS.diffBytesPerFile ? 0 : remaining - Buffer.byteLength(cut);
      files.push({ ...checkpointFileView(file), diff: `${cut}[diff truncated: ${size - Buffer.byteLength(cut)} bytes omitted]\n`, truncated: true });
    }
    return files;
  }

  /**
   * Put files back to their state before the turn. Each file is written only
   * while it still holds what the turn left: a file changed since is skipped,
   * never overwritten. Files the turn created are removed (empty folders stay).
   * `isDenied` and `assertWritable` come from the current sandbox policy.
   *
   * A `superseded` checkpoint (its user message was edited away) can still be
   * restored, on purpose: editing a message does not revert the files, so this
   * is the only way to undo what the replaced turn did to them. The same
   * checks apply, and the view carries `superseded` so a client can warn.
   */
  async restore(manifest: CheckpointManifest, options: { workspace: string; paths?: readonly string[]; isDenied: PathDenied;
    assertWritable(absolute: string): void }): Promise<CheckpointRestoreResult> {
    const root = await fs.realpath(options.workspace).catch(() => undefined);
    if (root !== manifest.workspace) {
      throw new WorkbenchError(409, "workspace_changed", "This checkpoint belongs to another workspace folder. Nothing was restored.");
    }
    const known = new Map(manifest.files.map((file) => [file.path, file]));
    const unknown = options.paths?.filter((item) => !known.has(item)) ?? [];
    if (unknown.length) {
      throw new WorkbenchError(400, "path_not_in_checkpoint", "Choose files listed in this checkpoint. Nothing was restored.",
        { parameter: "paths", paths: unknown.slice(0, 20).map((item) => item.slice(0, 200)) });
    }
    const restored: string[] = [];
    const skipped: CheckpointRestoreResult["skipped"] = [];
    for (const file of options.paths ? options.paths.map((item) => known.get(item)!) : manifest.files) {
      const reason = await this.restoreFile(manifest, file, root, options);
      if (reason) skipped.push({ path: file.path, reason });
      else restored.push(file.path);
    }
    if (!restored.length && skipped.some(({ reason }) => reason !== "already_restored")) {
      throw new WorkbenchError(409, "restore_conflict", "No file could be restored: the files changed since this turn or have no snapshot.",
        { skipped });
    }
    return { restored, skipped };
  }

  private async restoreFile(manifest: CheckpointManifest, file: CheckpointManifestFile, root: string,
    { isDenied, assertWritable }: { isDenied: PathDenied; assertWritable(absolute: string): void }): Promise<CheckpointSkipReason | undefined> {
    const gap = stateGap(file);
    if (gap) return gap;
    let target: string;
    try {
      target = await resolveAllowedToolPath(root, file.path, isDenied);
      assertWritable(target);
    } catch { return "unsafe_path"; }
    const { before } = file;
    const data = before.exists ? await this.readBlob(manifest, before) : undefined;
    if (before.exists && !data) return "snapshot_missing";
    // Read last, right before the write. The write itself checks the file's identity again.
    const current = await readFileStateInSteps(root, target, 0);
    if (sameContent(current.state, before)) return "already_restored";
    if (!sameContent(current.state, file.after)) return "changed_since";
    try {
      if (!before.exists || !data) await unlinkVerified(target, current.identity!);
      else {
        if (!current.identity) await ensureParentDir(target);
        await writeAtomic(target, data, "mode" in before ? before.mode : undefined, current.identity ?? "absent");
      }
      return undefined;
    } catch (error) {
      return error instanceof PathSafetyError || (error as NodeJS.ErrnoException).code === "EEXIST" ? "changed_since" : "write_failed";
    }
  }

  /**
   * Apply the limits: expired and incomplete checkpoints and those of deleted
   * conversations first, then the oldest. Room for every running turn, of any
   * window, is reserved, so the total stays within `totalBytes` while they write.
   */
  prune(): Promise<void> {
    return this.pruning ??= this.pruneNow().finally(() => { this.pruning = undefined; });
  }

  private async pruneNow(): Promise<void> {
    const now = Date.now();
    const kept: CheckpointManifest[] = [];
    let writing = this.active.size;
    for (const sessionId of await fs.readdir(this.root).catch(() => [] as string[])) {
      if (!CHECKPOINT_SESSION_ID.test(sessionId)) continue;
      const folder = path.join(this.root, sessionId);
      const orphaned = await fs.lstat(path.join(this.sessions, `${sessionId}.jsonl`)).then(() => false,
        (error: NodeJS.ErrnoException) => error.code === "ENOENT");
      const manifests: CheckpointManifest[] = [];
      for (const id of await fs.readdir(folder).catch(() => [] as string[])) {
        if (!CHECKPOINT_ID.test(id) || this.active.has(id)) continue;
        const manifest = await this.readManifest(sessionId, id, false);
        // Checked after the manifest: the marker is written before it and IDs are not reused.
        if (await this.isBeingWritten(path.join(folder, id))) { writing++; continue; }
        if (manifest && !orphaned && Date.parse(manifest.createdAt) >= now - CHECKPOINT_LIMITS.retentionMs) { manifests.push(manifest); continue; }
        // Another window may be about to write this one: leave it alone until it is clearly abandoned.
        const age = now - await fs.lstat(path.join(folder, id)).then((info) => info.mtimeMs, () => now);
        if (manifest || age > CHECKPOINT_LIMITS.incompleteMs) await this.remove(sessionId, id);
      }
      manifests.sort((a, b) => a.createdAt < b.createdAt ? -1 : 1);
      for (const item of manifests.splice(0, Math.max(0, manifests.length - CHECKPOINT_LIMITS.perSession))) await this.remove(sessionId, item.id);
      kept.push(...manifests);
      await fs.rmdir(folder).catch(() => undefined); // only when empty
    }
    kept.sort((a, b) => a.createdAt < b.createdAt ? -1 : 1);
    let bytes = kept.reduce((sum, item) => sum + item.storedBytes, 0);
    const maxBytes = Math.max(0, CHECKPOINT_LIMITS.totalBytes - writing * CHECKPOINT_LIMITS.checkpointBytes);
    while (kept.length && (kept.length > CHECKPOINT_LIMITS.total || bytes > maxBytes)) {
      const oldest = kept.shift()!;
      await this.remove(oldest.sessionId, oldest.id);
      bytes -= oldest.storedBytes;
    }
  }
}

interface RecordedFile {
  path: string;
  absolute: string;
  before: ReadState;
  after: ReadState;
  /** Set for files known only from the tool's `changes` artifact. */
  reported?: { status: CheckpointFileStatus; additions: number; deletions: number };
  /** Line counts for the content pair `key`. */
  stats?: { key: string; additions: number; deletions: number; binary: boolean };
}

interface RecordedTurn {
  id: string;
  sessionId: string;
  turnId: string;
  eventIndex: number;
  turnAt: string;
  createdAt: string;
  files: Map<string, RecordedFile>;
  omitted: Set<string>;
  saved: boolean;
  dirty: boolean;
  writing: boolean;
}

interface PendingCall {
  files: Map<string, { absolute: string; before: ReadState | null }>;
  /** Targets beyond the file limit, by path. */
  overflow: string[];
}

/** Bytes one event handler may still read before it returns. */
interface ReadBudget { left: number }
const callBudget = (): ReadBudget => ({ left: CHECKPOINT_LIMITS.callBytes });

/** The user message that began a turn. */
export interface CheckpointTurn { eventIndex: number; timestamp: string }

/**
 * Records the checkpoints of one native run. `observe` wraps the runtime: file
 * states are read on `tool_start` (and again after an approval wait), before
 * the tool runs, and compared once it ended. The first state seen in a turn
 * stays its "before". A new user message (prompt or guidance) begins a new
 * turn. Failures here never affect the run.
 */
export class TurnCheckpointRecorder {
  private readonly root: string | undefined;
  private boundary: CheckpointTurn | undefined;
  private turn: RecordedTurn | undefined;
  /** File states before each open tool call; null for files the turn already tracks. */
  private readonly pending = new Map<string, PendingCall>();
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly options: {
    store: TurnCheckpointStore;
    workspace: string;
    isDenied: PathDenied;
    /** The run's conversation, once known. */
    sessionId(): string | undefined;
    /** The turn a run without a new user message continues (continue, regenerate). */
    turn?: CheckpointTurn;
  }) {
    this.boundary = options.turn;
    try { this.root = realpathSync(options.workspace); } catch { this.root = undefined; }
  }

  observe(runtime: AgentRuntime): AgentRuntime {
    const guarded = (action: () => void) => { try { action(); } catch { /* a checkpoint never breaks a run */ } };
    return { ...runtime, run: async (turn) => {
      try {
        return await runtime.run({ ...turn,
          onEvent: (event) => { guarded(() => this.onEvent(event)); turn.onEvent(event); },
          approve: async (request) => {
            const allowed = await turn.approve(request);
            guarded(() => this.onDecision(request, allowed));
            return allowed;
          },
        });
      } finally { await this.finish().catch(() => undefined); }
    } };
  }

  private onEvent(event: RuntimeEvent): void {
    if (event.type === "activity" && event.nativeEvent) {
      const data = (event.nativeEvent.data ?? {}) as Record<string, unknown>;
      if (typeof data.id !== "string") return;
      if (event.nativeEvent.type === "tool_start") this.capture(data.id, data.name, data.args);
      else if (event.nativeEvent.type === "tool_end" || event.nativeEvent.type === "tool_error") this.settle(data.id);
    } else if (event.type === "message" || event.type === "preview") {
      if (event.type === "message" && event.event.type === "user") {
        this.endTurn();
        this.boundary = { eventIndex: event.eventIndex, timestamp: event.event.timestamp };
      } else if (event.event.type === "tool") {
        // Calls that were blocked or stopped end without a tool_end event.
        if (event.event.tool_call_id) this.settle(event.event.tool_call_id);
        if (isChangeArtifact(event.event.changes)) this.addReported(event.event.changes);
      }
    }
  }

  /** An approval can wait for minutes: the state that counts is the one when it was granted. */
  private onDecision(request: ToolApprovalRequest, allowed: boolean): void {
    if (!request.callId || !this.pending.has(request.callId)) return;
    if (allowed) this.capture(request.callId, request.tool, request.args);
    else this.pending.delete(request.callId);
  }

  private currentTurn(): RecordedTurn | undefined {
    const sessionId = this.options.sessionId();
    if (this.turn || !this.boundary || !sessionId) return this.turn;
    return this.turn = { id: this.options.store.open(), sessionId, turnId: turnIdFor(sessionId, this.boundary.eventIndex),
      eventIndex: this.boundary.eventIndex, turnAt: this.boundary.timestamp, createdAt: new Date().toISOString(),
      files: new Map(), omitted: new Set(), saved: false, dirty: false, writing: false };
  }

  /** Snapshot bytes of the turn still available. End states without content are not stored and do not count. */
  private remainingBytes(): number {
    const size = ({ state }: ReadState) => state.exists && "size" in state ? state.size : 0;
    let used = 0;
    for (const { before, after } of this.turn?.files.values() ?? []) used += size(before) + (after.data ? size(after) : 0);
    for (const { files } of this.pending.values()) for (const { before } of files.values()) if (before) used += size(before);
    return CHECKPOINT_LIMITS.checkpointBytes - used;
  }

  private capture(callId: string, tool: unknown, args: unknown): void {
    if (!this.root || typeof tool !== "string" || !CHANGE_TOOLS.has(tool) || !args || typeof args !== "object") return;
    const turn = this.currentTurn();
    if (!turn) return;
    const files: PendingCall["files"] = new Map();
    const overflow: string[] = [];
    const budget = callBudget();
    const earlier = this.pending.get(callId)?.files;
    this.pending.set(callId, { files, overflow });
    for (const input of new Set(changeTargets(tool, args as Record<string, unknown>).flatMap(({ from, to }) => [from, to]))) {
      const target = locateInside(this.root, input);
      if (!target || files.has(target.relative) || turn.omitted.has(target.relative) || this.options.isDenied(target.absolute)) continue;
      if (files.size >= CHECKPOINT_LIMITS.files) { overflow.push(target.relative); continue; }
      files.set(target.relative, { absolute: target.absolute, before: turn.files.has(target.relative) ? null
        : this.readBefore(target.absolute, budget, earlier?.get(target.relative)?.before) });
    }
  }

  /** The state before a call. A read from before its approval is used again while the file is unchanged. */
  private readBefore(absolute: string, budget: ReadBudget, earlier: ReadState | null | undefined): ReadState {
    if (earlier?.settled && earlier.stamp === pathStamp(absolute)) return earlier;
    const before = readFileState(this.root!, absolute, Math.min(budget.left, this.remainingBytes()));
    budget.left -= before.data?.length ?? 0;
    return before;
  }

  /** Compare the call's files with their state before it. */
  private settle(callId: string): void {
    const call = this.pending.get(callId);
    const turn = this.turn;
    this.pending.delete(callId);
    if (!call || !turn) return;
    let changed = false;
    const budget = callBudget();
    for (const [relative, { absolute, before }] of call.files) {
      const known = turn.files.get(relative);
      if (known) { changed = this.refresh(known, budget) || changed; continue; }
      if (!before) continue;
      const after = this.readAfter(absolute, before, budget);
      if (sameContent(before.state, after.state) ?? before.stamp === after.stamp) continue;
      changed = true;
      if (turn.files.size >= CHECKPOINT_LIMITS.files) { turn.omitted.add(relative); continue; }
      turn.files.set(relative, { path: relative, absolute, before, after });
    }
    if (!changed) return;
    for (const relative of call.overflow) turn.omitted.add(relative);
    this.persist(turn);
  }

  /** The current state of a file when its content need not be read for it. */
  private knownAfter(absolute: string, before: ReadState): ReadState | undefined {
    const stamp = pathStamp(absolute);
    if (!locateInside(this.root!, absolute)) return gapState("unreadable", stamp);
    if (stamp === "absent") return absentState();
    // A "before" that was not captured makes the content irrelevant.
    if (before.state.exists && "gap" in before.state) return gapState(before.state.gap, stamp);
    return before.settled && before.stamp === stamp ? { state: before.state, stamp, settled: true } : undefined;
  }

  /**
   * The current state of a file, read while the run waits. A file beyond the
   * budget counts as changed for now; `finish` reads it once the run is over.
   */
  private readAfter(absolute: string, before: ReadState, budget: ReadBudget): ReadState {
    const known = this.knownAfter(absolute, before);
    if (known) return known;
    const after = readFileState(this.root!, absolute, budget.left);
    if (after.state.exists && "gap" in after.state && after.state.gap === "size_limit") after.stamp = `later:${after.stamp}`;
    budget.left -= after.data?.length ?? 0;
    // Its hash is what notices later changes. The content only serves the diff, so it yields to the limits.
    if (after.data && after.data.length > this.diffBytesLeft()) delete after.data;
    return after;
  }

  private diffBytesLeft(): number {
    return Math.min(CHECKPOINT_LIMITS.diffSourceBytes, this.remainingBytes());
  }

  private refresh(file: RecordedFile, budget: ReadBudget): boolean {
    if (pathStamp(file.absolute) === file.after.stamp) return false;
    file.after = this.readAfter(file.absolute, file.before, budget);
    return true;
  }

  /** Files a call changed that were not seen before it (for example a hook rewrote its arguments). */
  private addReported(artifact: ChangeArtifact): void {
    const turn = this.currentTurn();
    if (!turn || !this.root) return;
    let changed = false;
    const add = (relative: string, status: CheckpointFileStatus, additions: number, deletions: number) => {
      if (turn.files.has(relative) || turn.omitted.has(relative)) return;
      changed = true;
      if (turn.files.size >= CHECKPOINT_LIMITS.files) { turn.omitted.add(relative); return; }
      const unknown: ReadState = { state: { exists: true, gap: "not_captured" }, stamp: "not_captured" };
      turn.files.set(relative, { path: relative, absolute: path.join(this.root!, relative), before: unknown, after: unknown,
        reported: { status, additions, deletions } });
    };
    for (const file of artifact.files) {
      if (file.previousPath && locateInside(this.root, file.previousPath)) add(file.previousPath, "deleted", 0, 0);
      add(file.path, file.status === "renamed" ? "added" : file.status, file.additions ?? 0, file.deletions ?? 0);
    }
    if (changed) this.persist(turn);
  }

  /**
   * Take the turn's final state: later shell or helper edits to tracked files
   * belong to it. A new user message follows, so this reads within a budget.
   */
  private endTurn(): void {
    for (const callId of [...this.pending.keys()]) this.settle(callId);
    const { turn } = this;
    if (!turn) return;
    const budget = callBudget();
    try { for (const file of turn.files.values()) if (!file.reported) this.refresh(file, budget); }
    finally { this.seal(turn); }
  }

  /** Save the turn and stop recording it. */
  private seal(turn: RecordedTurn): void {
    this.turn = undefined;
    this.persist(turn);
    this.chain = this.chain.then(() => this.options.store.close(turn.id));
  }

  /** The run is over and no tool is running: read the last turn's final state without blocking. */
  private async finish(): Promise<void> {
    try {
      for (const callId of [...this.pending.keys()]) this.settle(callId);
      const { turn } = this;
      if (!turn) return;
      try {
        for (const file of [...turn.files.values()]) {
          if (file.reported || pathStamp(file.absolute) === file.after.stamp) continue;
          file.after = this.knownAfter(file.absolute, file.before)
            ?? await readFileStateInSteps(this.root!, file.absolute, this.diffBytesLeft());
        }
      } finally { this.seal(turn); }
    } finally {
      await this.chain;
      await this.options.store.prune();
    }
  }

  /** Save the turn's latest state; saves are serialized and repeated calls coalesce. */
  private persist(turn: RecordedTurn): void {
    turn.dirty = true;
    if (turn.writing) return;
    turn.writing = true;
    this.chain = this.chain.then(async () => {
      try {
        while (turn.dirty) {
          turn.dirty = false;
          await this.save(turn);
        }
      } catch { /* disk full or no access: the run continues, the previous version stays */ }
      finally { turn.writing = false; }
    });
  }

  private async save(turn: RecordedTurn): Promise<void> {
    const { store } = this.options;
    // Entries are copied: events keep updating the originals while this writes.
    const files = [...turn.files.values()].filter(({ before, after, reported }) =>
      reported || !(sameContent(before.state, after.state) ?? before.stamp === after.stamp))
      .map((source) => ({ source, before: source.before, after: source.after }));
    if (!files.length && !turn.omitted.size) {
      if (turn.saved) await store.remove(turn.sessionId, turn.id);
      turn.saved = false;
      return;
    }
    if (!turn.saved) await store.prune();
    const key = { sessionId: turn.sessionId, id: turn.id };
    const blobs = new Map<string, Buffer>();
    let storedBytes = 0;
    const stored = new Set<string>();
    const keep = ({ state, data }: ReadState, always: boolean): void => {
      if (!state.exists || "gap" in state || stored.has(state.sha256)) return;
      if (!always && (!data || storedBytes + state.size > CHECKPOINT_LIMITS.checkpointBytes)) return;
      stored.add(state.sha256);
      storedBytes += state.size;
      if (data) blobs.set(state.sha256, data);
    };
    // What restore needs goes first; end states only serve the diff.
    for (const { before } of files) keep(before, true);
    for (const { after } of files) keep(after, false);
    const entries: CheckpointManifestFile[] = [];
    for (const { source, before, after } of files) {
      const counts = source.reported ?? await this.stats(key, source, before, after);
      entries.push({ path: source.path, status: source.reported?.status ?? changeStatusOf(before.state, after.state),
        additions: counts.additions, deletions: counts.deletions, binary: "binary" in counts && counts.binary,
        before: before.state, after: after.state });
    }
    await store.save({ version: 1, ...key, turnId: turn.turnId, eventIndex: turn.eventIndex, turnAt: turn.turnAt,
      createdAt: turn.createdAt, workspace: this.root!, files: entries, omittedFiles: turn.omitted.size, storedBytes }, blobs);
    turn.saved = true;
    // The snapshots are on disk now.
    for (const { before } of files) delete before.data;
  }

  /** Net line counts of a file over the turn, computed once per content pair. */
  private async stats(key: { sessionId: string; id: string }, file: RecordedFile, before: ReadState, after: ReadState) {
    const hash = ({ state }: ReadState) => !state.exists ? "absent" : "gap" in state ? state.gap : state.sha256;
    const pair = `${hash(before)}:${hash(after)}`;
    if (file.stats?.key === pair) return file.stats;
    const content = async ({ state, data }: ReadState) => !state.exists ? Buffer.alloc(0) : data ?? await this.options.store.readBlob(key, state);
    const [old, current] = await Promise.all([content(before), content(after)]);
    const texts = [old, current].map((data) => data && decodeText(data));
    const binary = Boolean((old && texts[0] === undefined) || (current && texts[1] === undefined));
    const diff = texts[0] !== undefined && texts[1] !== undefined && old!.length <= CHECKPOINT_LIMITS.diffSourceBytes
      ? unifiedDiff(texts[0], texts[1], 0, CHANGE_LIMITS.maxEdits) : { additions: 0, deletions: 0 };
    return file.stats = { key: pair, additions: diff.additions, deletions: diff.deletions, binary };
  }
}
