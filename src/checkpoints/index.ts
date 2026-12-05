// PENGUIN: file-snapshot checkpoints independent of git.
// Captures a small-workspace snapshot (excluding .git, node_modules, dist,
// Penguin settings and symlinks) to <penguinHome>/checkpoints/<id>/.
// - manifest.json: captured paths, file metadata, limits, and completeness
// - files/: byte-for-byte copies of captured files, directory structure preserved
// A complete nonempty snapshot can also remove files created after capture.

import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { DEFAULT_DENY_PATHS, SandboxManager } from "../sandbox/manager.js";
import { resolveToolPath } from "../tools/fsutil.js";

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
  denyPaths?: string[];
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
  truncated: boolean;
}

interface CapturedFile {
  rel: string;
  size: number;
  mtimeMs: number;
  mode: number;
}

interface CheckpointManifest extends CheckpointMeta {
  files: CapturedFile[];
  denyPaths?: string[];
  skippedPaths?: string[];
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
  return !!rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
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

async function* walkWorkspace(
  dir: string,
  base: string,
  isDenied: (abs: string) => boolean,
): AsyncGenerator<{ rel: string; entry: fs.Dirent }> {
  const entries = await fsPromises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = path.join(base, entry.name);
    const isMemoryParent = rel === ".penguin" && entry.isDirectory();
    if (isDenied(abs) || (!isMemoryParent && isExcluded(rel))) continue;
    if (entry.isDirectory()) yield* walkWorkspace(abs, rel, isDenied);
    else yield { rel, entry };
  }
}

async function captureFiles(
  workspace: string,
  filesDir: string,
  maxTotalBytes: number,
  maxFileCount: number,
  isDenied: (abs: string) => boolean,
): Promise<{ files: CapturedFile[]; totalBytes: number; truncated: boolean; skippedPaths: string[] }> {
  const files: CapturedFile[] = [];
  const skippedPaths: string[] = [];
  let totalBytes = 0;
  let truncated = false;
  try {
    for await (const { rel, entry } of walkWorkspace(workspace, "", isDenied)) {
      if (!entry.isFile()) {
        skippedPaths.push(rel);
        continue;
      }
      if (files.length >= maxFileCount) {
        truncated = true;
        break;
      }
      const source = await fsPromises.open(
        await resolveToolPath(workspace, path.join(workspace, rel)),
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
      try {
        const stat = await source.stat();
        if (!stat.isFile() || totalBytes + stat.size > maxTotalBytes) {
          truncated = true;
          continue;
        }
        const data = Buffer.alloc(stat.size + 1);
        let size = 0;
        while (size < data.length) {
          const { bytesRead } = await source.read(data, size, data.length - size, size);
          if (bytesRead === 0) break;
          size += bytesRead;
        }
        const after = await source.stat();
        if (size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
          truncated = true;
          continue;
        }
        const dest = path.join(filesDir, rel);
        await fsPromises.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        await fsPromises.writeFile(dest, data.subarray(0, size), { flag: "wx", mode: 0o600 });
        files.push({ rel, size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 });
        totalBytes += size;
      } finally {
        await source.close();
      }
    }
  } catch (error) {
    // An unreadable or disappearing entry makes absence impossible to prove.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM" && code !== "ENOENT" && code !== "ELOOP") throw error;
    truncated = true;
  }
  return { files, totalBytes, truncated, skippedPaths };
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
      denyPaths: [...new Set([...DEFAULT_DENY_PATHS, ...(options.denyPaths ?? [])])],
    };
  }

  private dirsForId(id: string): CheckpointDirs {
    return dirsFor(this.options, id);
  }

  async list(): Promise<CheckpointMeta[]> {
    const root = checkpointRoot(this.options);
    let ids: string[];
    try {
      await this.protectRoot(root);
      ids = await fsPromises.readdir(root);
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { code?: string };
      if (e.code === "ENOENT") return [];
      throw err;
    }

    const metas: CheckpointMeta[] = [];
    for (const id of ids) {
      if (!CHECKPOINT_ID_RE.test(id)) continue;
      try {
        const manifestPath = await resolveToolPath(root, path.join(id, "manifest.json"));
        const raw = await fsPromises.readFile(manifestPath, "utf8");
        const meta = JSON.parse(raw) as CheckpointMeta;
        if (meta && typeof meta.id === "string") metas.push({ ...meta, id, truncated: meta.truncated !== false });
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
    const { maxTotalBytes, maxFileCount, denyPaths } = this.options;
    const workspace = await fsPromises.realpath(this.options.workspace);
    const id = safeId();
    const dirs = this.dirsForId(id);
    await fsPromises.mkdir(dirs.root, { recursive: true, mode: 0o700 });
    await this.protectRoot(dirs.root);
    await fsPromises.mkdir(dirs.dir, { mode: 0o700 });
    let meta: CheckpointMeta;
    try {
      await fsPromises.mkdir(dirs.filesDir, { mode: 0o700 });
      const { files, totalBytes, truncated, skippedPaths } = await captureFiles(
        workspace, dirs.filesDir, maxTotalBytes, maxFileCount, await this.denyPredicate(workspace, denyPaths),
      );
      meta = {
        id,
        label,
        createdAt: nowIso(),
        workspace,
        fileCount: files.length,
        totalBytes,
        maxTotalBytes,
        maxFileCount,
        truncated,
      };
      const manifest: CheckpointManifest = { ...meta, files, denyPaths, skippedPaths };
      const tmp = path.join(dirs.dir, "manifest.json.tmp");
      await fsPromises.writeFile(tmp, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await fsPromises.rename(tmp, path.join(dirs.dir, "manifest.json"));
    } catch (error) {
      await fsPromises.rm(dirs.dir, { recursive: true, force: true });
      throw error;
    }
    await this.prune();
    return meta;
  }

  private async protectRoot(root: string): Promise<void> {
    const directory = await fsPromises.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      if (((await directory.stat()).mode & 0o777) !== 0o700) await directory.chmod(0o700);
    } finally {
      await directory.close();
    }
  }

  private async denyPredicate(workspace: string, denyPaths: string[]): Promise<(abs: string) => boolean> {
    const sandbox = new SandboxManager("workspace-write", denyPaths, workspace);
    const root = await fsPromises.realpath(checkpointRoot(this.options));
    return (abs) => abs === root || isSubpath(abs, root) || sandbox.isPathDenied(abs);
  }

  async rewind(id: string, confirm: string): Promise<void> {
    if (!CHECKPOINT_ID_RE.test(id)) {
      throw new Error(`Invalid checkpoint id: ${JSON.stringify(id)}`);
    }
    if (confirm !== id) {
      throw new Error(`Checkpoint rewind requires confirm === checkpoint id (got "${confirm}" for "${id}")`);
    }

    const dirs = this.dirsForId(id);
    let raw: string;
    try {
      await this.protectRoot(dirs.root);
      const manifestPath = await resolveToolPath(dirs.root, path.join(id, "manifest.json"));
      raw = await fsPromises.readFile(manifestPath, "utf8");
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { code?: string };
      if (e.code === "ENOENT") {
        throw new Error(`Checkpoint not found: ${id}`);
      }
      throw err;
    }
    let meta: CheckpointManifest;
    try {
      meta = JSON.parse(raw) as CheckpointManifest;
    } catch {
      throw new Error(`Corrupt manifest for checkpoint ${id}`);
    }
    if (!meta || typeof meta.workspace !== "string" || !Array.isArray(meta.files)) {
      throw new Error(`Invalid manifest for checkpoint ${id}`);
    }

    const workspace = await fsPromises.realpath(this.options.workspace);
    if (path.resolve(meta.workspace) !== workspace &&
        !(meta.truncated === undefined && path.resolve(meta.workspace) === path.resolve(this.options.workspace))) {
      throw new Error(
        `Checkpoint ${id} belongs to ${path.resolve(meta.workspace)}, not the current workspace ${workspace}`,
      );
    }
    const isDenied = await this.denyPredicate(workspace, [...this.options.denyPaths, ...(meta.denyPaths ?? [])]);
    const capturedRelPaths = new Set<string>();
    const restore: Array<{ src: string; dest: string; mode: number }> = [];
    for (const file of meta.files) {
      const rel = file?.rel;
      if (typeof rel !== "string" || path.isAbsolute(rel) || path.normalize(rel) !== rel ||
          !isSubpath(path.resolve(workspace, rel), workspace) || capturedRelPaths.has(rel)) {
        throw new Error(`Checkpoint ${id}: invalid or duplicate manifest path`);
      }
      capturedRelPaths.add(rel);
      if (isExcluded(rel) || isDenied(path.resolve(workspace, rel))) continue;
      const src = await resolveToolPath(dirs.root, path.join(id, "files", rel));
      const stat = await fsPromises.lstat(src);
      if (!stat.isFile() || stat.size !== file.size || !Number.isInteger(file.mode)) {
        throw new Error(`Checkpoint ${id}: invalid snapshot file ${rel}`);
      }
      const dest = await resolveToolPath(workspace, path.join(workspace, rel));
      restore.push({ src, dest, mode: file.mode & 0o777 });
    }

    for (const { src, dest, mode } of restore) {
      const parent = path.dirname(dest);
      await fsPromises.mkdir(parent, { recursive: true });
      const staging = await fsPromises.mkdtemp(path.join(parent, ".penguin-rewind-"));
      try {
        const tmp = path.join(staging, "file");
        await fsPromises.copyFile(src, tmp);
        await fsPromises.chmod(tmp, mode);
        await fsPromises.rename(tmp, dest);
      } finally {
        await fsPromises.rm(staging, { recursive: true, force: true });
      }
    }

    // Legacy manifests have no completeness marker. Empty captures never authorize deletion.
    if (meta.truncated !== false || restore.length === 0 ||
        meta.fileCount !== capturedRelPaths.size || !Array.isArray(meta.skippedPaths)) return;

    const skipped = new Set(meta.skippedPaths);
    const isDeletionExcluded = (abs: string) => {
      if (isDenied(abs)) return true;
      for (let rel = path.relative(workspace, abs); rel !== "."; rel = path.dirname(rel)) {
        if (skipped.has(rel)) return true;
      }
      return false;
    };
    const toRemove: string[] = [];
    for await (const { rel, entry } of walkWorkspace(workspace, "", isDeletionExcluded)) {
      if (entry.isFile() && !capturedRelPaths.has(rel)) toRemove.push(await resolveToolPath(workspace, path.join(workspace, rel)));
    }
    for (const abs of toRemove) {
      await fsPromises.unlink(abs).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
    }
  }
}

export async function createCheckpointStore(
  options: CheckpointOptions,
): Promise<CheckpointStore> {
  return new CheckpointStore(options);
}
