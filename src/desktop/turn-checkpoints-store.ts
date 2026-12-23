// PENGUIN: The store of turn checkpoints: keeps them under PENGUIN_HOME/turn-checkpoints/<sessionId>/<checkpointId>/, lists and
// diffs them for the API, restores workspace files from them and applies the limits. Also checks the body of a restore request.
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { CHANGE_LIMITS, redactChangeText } from "../core/changes.js";
import { DEFAULT_SESSIONS_DIR_NAME, TURN_CHECKPOINTS_DIR_NAME } from "../sessions/index.js";
import { unifiedDiff } from "../util/diff.js";
import { ownerIsAlive, processIdentity } from "../util/fileLock.js";
import { readBoundedFile } from "../util/fsx.js";
import { ensureParentDir, PathSafetyError, resolveAllowedToolPath, unlinkVerified, writeAtomic } from "../tools/fsutil.js";
import { CHECKPOINT_LIMITS, checkpointFileView, checkpointView, isSettled, privateDirectory, readFileStateInSteps, sameContent,
  sha256InSteps, stampOf, stateGap, validManifest, writePrivate, type CheckpointDiffFile, type CheckpointFileState, type CheckpointManifest,
  type CheckpointManifestFile, type CheckpointSkipReason, type TurnCheckpoint } from "./turn-checkpoints-data.js";
import { WorkbenchError, type PathDenied } from "./workbench-fs.js";

const CHECKPOINT_ID = /^cp-[a-z0-9]{6,12}-[a-f0-9]{12}$/;
const CHECKPOINT_SESSION_ID = /^[a-z0-9][a-z0-9-]{0,127}$/i;
/** Marks a checkpoint a live process is still writing; see TurnCheckpointStore.save. */
const ACTIVE_MARKER = ".active";
const checkpointNotFound = () => new WorkbenchError(404, "checkpoint_not_found", "This checkpoint does not exist or has expired.");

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
