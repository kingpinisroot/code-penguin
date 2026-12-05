// PENGUIN: file-snapshot checkpoints independent of git.
// Captures a small-workspace snapshot (excluding .git, node_modules, dist,
// Penguin settings and symlinks) to <penguinHome>/checkpoints/<id>/.
// - manifest.json: captured file -> { size, mtimeMs, mode } plus config caps
// - files/: byte-for-byte copies of captured files, directory structure preserved
// rewind(id) restores captured files and removes files created after the
// checkpoint, never follows symlinks, never deletes outside the workspace.

import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";

export const CHECKPOINTS_DIR_NAME = "checkpoints";
export const DEFAULT_MAX_TOTAL_BYTES = 25 * 1024 * 1024; // 25 MB
export const DEFAULT_MAX_FILE_COUNT = 5000;
export const DEFAULT_KEEP_LAST = 20;
const CHECKPOINT_ID_RE = /^[a-z0-9][a-z0-9-]{0,127}$/i;

export const EXCLUDED_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  ".penguin",
]);

export interface CheckpointOptions {
  penguinHome?: string;
  workspace: string;
  maxTotalBytes?: number;
  maxFileCount?: number;
  keepLast?: number;
}

export interface CheckpointMeta {
  id: string;
  label: string;
  createdAt: string;
  workspace: string;
  fileCount: number;
  totalBytes: number;
  maxTotalBytes: number;
  maxFileCount: number;
}

interface CheckpointDirs {
  root: string;
  dir: string;
  filesDir: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function safeId(): string {
  return `${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`;
}

function isSubpath(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isExcluded(rel: string): boolean {
  const parts = rel.split(path.sep).filter((p) => p.length > 0);
  return parts.some((p, index) => EXCLUDED_NAMES.has(p) && !(p === ".penguin" && parts[index + 1] === "memory"));
}

function checkpointRoot(options: CheckpointOptions): string {
  const home =
    options.penguinHome ??
    process.env.PENGUIN_HOME ??
    path.join(process.env.HOME || os.homedir(), ".penguin");
  return path.join(home, CHECKPOINTS_DIR_NAME);
}

function dirsFor(options: CheckpointOptions, id: string): CheckpointDirs {
  if (!CHECKPOINT_ID_RE.test(id)) {
    throw new Error(`Invalid checkpoint id: ${JSON.stringify(id)}`);
  }
  const root = checkpointRoot(options);
  const dir = path.join(root, id);
  return { root, dir, filesDir: path.join(dir, "files") };
}

async function readDirRecursive(
  dir: string,
  base: string,
  out: Array<{ abs: string; rel: string }>,
): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fsPromises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = path.join(base, entry.name);
    if (entry.isSymbolicLink()) {
      // Never follow symlinks; exclude them entirely from snapshots.
      continue;
    }
    if (entry.isDirectory()) {
      if (rel !== ".penguin" && isExcluded(rel)) continue;
      await readDirRecursive(abs, rel, out);
    } else if (entry.isFile()) {
      if (!isExcluded(rel)) out.push({ abs, rel });
    }
  }
}

async function captureFiles(
  workspace: string,
  maxTotalBytes: number,
  maxFileCount: number,
): Promise<{
  files: Array<{
    abs: string;
    rel: string;
    size: number;
    mtimeMs: number;
    mode: number;
  }>;
  totalBytes: number;
  truncated: boolean;
}> {
  const entries: Array<{ abs: string; rel: string }> = [];
  await readDirRecursive(workspace, "", entries);

  const files: Array<{
    abs: string;
    rel: string;
    size: number;
    mtimeMs: number;
    mode: number;
  }> = [];
  let totalBytes = 0;
  let truncated = false;

  for (const { abs, rel } of entries) {
    if (files.length >= maxFileCount) {
      truncated = true;
      break;
    }
    let stat: fs.Stats;
    try {
      stat = await fsPromises.lstat(abs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (totalBytes + stat.size > maxTotalBytes) {
      truncated = true;
      break;
    }
    files.push({
      abs,
      rel,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      mode: stat.mode & 0o7777,
    });
    totalBytes += stat.size;
  }

  return { files, totalBytes, truncated };
}

async function writeManifest(dirs: CheckpointDirs, meta: CheckpointMeta): Promise<void> {
  await fsPromises.mkdir(dirs.filesDir, { recursive: true });
  const tmp = path.join(dirs.dir, "manifest.json.tmp");
  await fsPromises.writeFile(tmp, JSON.stringify(meta, null, 2) + "\n", "utf8");
  await fsPromises.rename(tmp, path.join(dirs.dir, "manifest.json"));
}

export class CheckpointStore {
  public readonly options: Required<CheckpointOptions>;

  constructor(options: CheckpointOptions) {
    this.options = {
      penguinHome:
        options.penguinHome ??
        path.join(process.env.HOME || os.homedir(), ".penguin"),
      workspace: options.workspace,
      maxTotalBytes: options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
      maxFileCount: options.maxFileCount ?? DEFAULT_MAX_FILE_COUNT,
      keepLast: options.keepLast ?? DEFAULT_KEEP_LAST,
    };
  }

  private dirsForId(id: string): CheckpointDirs {
    return dirsFor(this.options, id);
  }

  async list(): Promise<CheckpointMeta[]> {
    const root = checkpointRoot(this.options);
    let ids: string[];
    try {
      ids = await fsPromises.readdir(root);
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { code?: string };
      if (e.code === "ENOENT") return [];
      throw err;
    }

    const metas: CheckpointMeta[] = [];
    for (const id of ids) {
      if (!CHECKPOINT_ID_RE.test(id)) continue;
      const manifestPath = path.join(root, id, "manifest.json");
      try {
        const raw = await fsPromises.readFile(manifestPath, "utf8");
        const meta = JSON.parse(raw) as CheckpointMeta;
        if (meta && typeof meta.id === "string") metas.push({ ...meta, id });
      } catch {
        continue;
      }
    }

    metas.sort(
      (a, b) => (b.createdAt > a.createdAt ? 1 : b.createdAt < a.createdAt ? -1 : 0),
    );
    return metas;
  }

  async prune(): Promise<void> {
    const metas = await this.list();
    if (metas.length <= this.options.keepLast) return;
    const toRemove = metas.slice(this.options.keepLast);
    await Promise.all(
      toRemove.map((m) => fsPromises.rm(path.join(checkpointRoot(this.options), m.id), { recursive: true, force: true })),
    );
  }

  async capture(label: string): Promise<CheckpointMeta> {
    const { workspace, maxTotalBytes, maxFileCount } = this.options;
    const id = safeId();
    const createdAt = nowIso();

    const { files, totalBytes, truncated } = await captureFiles(
      workspace,
      maxTotalBytes,
      maxFileCount,
    );

    const dirs = this.dirsForId(id);
    await fsPromises.mkdir(dirs.filesDir, { recursive: true });

    // Stage copies into files/ preserving relative paths.
    for (const f of files) {
      const dest = path.join(dirs.filesDir, f.rel);
      await fsPromises.mkdir(path.dirname(dest), { recursive: true });
      await fsPromises.copyFile(f.abs, dest);
      try {
        await fsPromises.chmod(dest, f.mode);
      } catch {
        // Best effort.
      }
    }

    const meta: CheckpointMeta = {
      id,
      label,
      createdAt,
      workspace,
      fileCount: files.length,
      totalBytes,
      maxTotalBytes,
      maxFileCount: maxFileCount,
    };

    const manifestWithFiles = {
      ...meta,
      files: files.map((f) => ({ rel: f.rel, size: f.size, mtimeMs: f.mtimeMs, mode: f.mode })),
    };

    await writeManifest(dirs, manifestWithFiles as CheckpointMeta);
    await this.prune();
    return meta;
  }

  async rewind(id: string, confirm: string): Promise<void> {
    if (!CHECKPOINT_ID_RE.test(id)) {
      throw new Error(`Invalid checkpoint id: ${JSON.stringify(id)}`);
    }
    if (confirm !== id) {
      throw new Error(`Checkpoint rewind requires confirm === checkpoint id (got "${confirm}" for "${id}")`);
    }

    const root = checkpointRoot(this.options);
    const dirs = this.dirsForId(id);
    const manifestPath = path.join(dirs.dir, "manifest.json");

    let raw: string;
    try {
      raw = await fsPromises.readFile(manifestPath, "utf8");
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { code?: string };
      if (e.code === "ENOENT") {
        throw new Error(`Checkpoint not found: ${id}`);
      }
      throw err;
    }
    let meta: CheckpointMeta;
    try {
      meta = JSON.parse(raw) as CheckpointMeta;
    } catch {
      throw new Error(`Corrupt manifest for checkpoint ${id}`);
    }
    if (!meta || typeof meta.workspace !== "string") {
      throw new Error(`Invalid manifest for checkpoint ${id}`);
    }

    const workspace = path.resolve(this.options.workspace);
    if (path.resolve(meta.workspace) !== workspace) {
      throw new Error(
        `Checkpoint ${id} belongs to ${path.resolve(meta.workspace)}, not the current workspace ${workspace}`,
      );
    }
    const capturedRelPaths = new Set<string>();
    let capturedFiles: Array<{ rel: string }> = [];
    try {
      const manifestMeta = JSON.parse(raw) as {
        files?: Array<{ rel: string; size: number; mtimeMs: number; mode: number }>;
      };
      capturedFiles = (manifestMeta.files ?? []).map((f) => ({ rel: f.rel }));
      for (const f of capturedFiles) capturedRelPaths.add(f.rel);
    } catch {
      // Fall back to scanning files/ if manifest lacks a file list.
    }

    if (capturedFiles.length === 0) {
      // Reconstruct file list from the files/ staging directory.
      try {
        const entries = await fsPromises.readdir(dirs.filesDir, {
          recursive: true,
          withFileTypes: true,
        });
        for (const entry of entries) {
          if (entry.isFile()) {
            const abs = path.join(entry.parentPath ?? dirs.filesDir, entry.name);
            const rel = path.relative(dirs.filesDir, abs);
            capturedRelPaths.add(rel);
            capturedFiles.push({ rel });
          }
        }
      } catch {
        /* ignore */
      }
    }

    // 1. Restore captured files into the workspace (atomic per file via tmp+rename).
    for (const f of capturedFiles) {
      const src = path.join(dirs.filesDir, f.rel);
      const dest = path.join(workspace, f.rel);

      // Path traversal guard.
      if (!isSubpath(dest, workspace)) {
        throw new Error(`Checkpoint ${id}: path traversal in manifest entry ${f.rel}`);
      }

      // Never follow symlinks at the destination: remove any existing symlink.
      try {
        const lstat = await fsPromises.lstat(dest);
        if (lstat.isSymbolicLink()) {
          await fsPromises.unlink(dest);
        }
      } catch (err) {
        if ((err as any)?.code !== "ENOENT") throw err;
      }

      await fsPromises.mkdir(path.dirname(dest), { recursive: true });
      const tmp = dest + `.ckpt-tmp-${process.pid}`;
      await fsPromises.copyFile(src, tmp);
      await fsPromises.rename(tmp, dest);
    }

    // 2. Remove files present in the workspace now that were not captured.
    // Walk workspace without following symlinks.
    const current: Array<{ abs: string; rel: string }> = [];
    await readDirRecursive(workspace, "", current);

    const toRemove: string[] = [];
    for (const { abs, rel } of current) {
      if (capturedRelPaths.has(rel)) continue;
      toRemove.push(abs);
    }

    for (const abs of toRemove) {
      if (!isSubpath(abs, workspace)) continue;
      try {
        await fsPromises.unlink(abs);
      } catch {
        // If it's a directory that became empty, leave directories alone;
        // only remove captured-or-new files per spec.
      }
    }

    // Also clean up empty directories created after checkpoint? Spec: remove
    // files created after checkpoint. Leave dirs intact to avoid surprises.
  }
}

export async function createCheckpointStore(
  options: CheckpointOptions,
): Promise<CheckpointStore> {
  return new CheckpointStore(options);
}
