// Workbench backend: workspace files, Git status/diffs and turn checkpoints.
//
// Every function takes the workspace root and a deny predicate supplied by the
// desktop server (the sandbox deny list). Responses only ever contain
// workspace-relative paths with "/" separators. Nothing here writes to the
// repository; only a confirmed checkpoint restore writes to the workspace.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, rmSync, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as yieldToEvents } from "node:timers/promises";
import { CHANGE_LIMITS, CHANGE_TOOLS, changeTargets, isChangeArtifact, redactChangeText, type ChangeArtifact } from "../core/changes.js";
import type { ToolApprovalRequest } from "../core/loop.js";
import type { AgentRuntime, RuntimeEvent } from "../runtime/agent.js";
import { DEFAULT_SESSIONS_DIR_NAME, TURN_CHECKPOINTS_DIR_NAME } from "../sessions/index.js";
import { unifiedDiff } from "../util/diff.js";
import { ownerIsAlive, processIdentity } from "../util/fileLock.js";
import { readBoundedFile } from "../util/fsx.js";
import { ensureParentDir, IGNORE_DIRS, MAX_WRITE_BYTES, PathSafetyError, resolveAllowedToolPath, unlinkVerified, writeAtomic,
  type FileIdentity } from "../tools/fsutil.js";
import { turnIdFor } from "./chat.js";
import { RequestError } from "./request.js";

export const WORKBENCH_LIMITS = Object.freeze({
  /** Longest accepted workspace-relative path, in characters. */
  pathMaxLength: 4096,
  /** Tree depth when `depth` is omitted (1 = direct children only). */
  treeDefaultDepth: 1,
  treeMaxDepth: 4,
  /** Total entries returned by one tree request, across all levels. */
  treeMaxEntries: 2000,
  /** Largest file the read endpoint returns. */
  fileMaxBytes: 1024 * 1024,
  /** Largest image or PDF the preview endpoint returns. */
  previewMaxBytes: 10 * 1024 * 1024,
  gitTimeoutMs: 10_000,
  /** Files returned by one status request. */
  gitStatusMaxFiles: 2000,
  /** Raw `git status` output read before the listing is truncated. */
  gitStatusMaxBytes: 4 * 1024 * 1024,
  /** Patch text returned by one diff request. */
  gitDiffMaxBytes: 512 * 1024,
  changesetDefaultPageSize: 20,
  changesetMaxPageSize: 50,
  /** Patch text per file and side in a changeset page. */
  changesetMaxPatchBytes: 64 * 1024,
  /** Patch text across one changeset page (at least one file is always returned). */
  changesetMaxPageBytes: 1024 * 1024,
  /** Untracked files whose lines `/api/git/status` counts (`stats`). */
  gitStatsMaxUntrackedFiles: 200,
  /** Bytes of untracked files read for `stats`, in total. */
  gitStatsMaxUntrackedBytes: 2 * 1024 * 1024,
  logDefaultPageSize: 50,
  logMaxPageSize: 100,
  logMaxBodyBytes: 4096,
  logMaxOutputBytes: 2 * 1024 * 1024,
  blameDefaultLines: 500,
  blameMaxLines: 2000,
  blameMaxFileBytes: 5 * 1024 * 1024,
  blameMaxOutputBytes: 4 * 1024 * 1024,
});

/**
 * Directories hidden from the tree in addition to the tool defaults
 * (`.git`, `node_modules`, `dist`, `.penguin`).
 */
export const WORKBENCH_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  ...IGNORE_DIRS,
  ".hg", ".svn", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".cache",
  ".vite", "coverage", ".nyc_output", "__pycache__", ".venv", "venv", ".tox", ".mypy_cache",
  ".pytest_cache", ".ruff_cache", ".gradle", ".terraform", ".direnv", "bower_components",
  "target", "build", "out",
]);

export type WorkbenchErrorCode =
  | "invalid_path" | "invalid_parameter" | "outside_workspace" | "denied" | "excluded"
  | "not_found" | "not_a_directory" | "not_a_file" | "binary_file" | "file_too_large"
  | "not_a_git_repository" | "git_unavailable" | "git_timeout" | "git_failed"
  | "unsupported_preview" | "unsafe_to_open" | "not_active_project" | "unknown_revision" | "untracked_file"
  | "changeset_changed" | "too_many_streams" | "watch_unavailable"
  | "checkpoint_not_found" | "confirmation_required" | "path_not_in_checkpoint" | "restore_conflict" | "workspace_changed"
  // Git writes (git-write.ts)
  | "not_trusted" | "unsafe_repository_config" | "operation_in_progress" | "index_locked" | "detached_head"
  | "signing_required" | "nothing_to_commit" | "identity_missing" | "hook_failed" | "nothing_to_push" | "no_remote"
  | "push_rejected" | "auth_required" | "push_failed" | "same_branch" | "pr_unavailable" | "push_first" | "pr_failed"
  | "gh_unavailable" | "preview_changed" | "diff_changed" | "patch_failed" | "truncated_diff" | "file_changed" | "save_failed" | "hidden_staged_files"
  // Worktree chats (worktrees.ts)
  | "worktree_limit" | "worktree_failed" | "worktree_dirty" | "worktree_unsupported";

export class WorkbenchError extends RequestError {
  constructor(status: number, code: WorkbenchErrorCode, message: string, details?: Record<string, unknown>) {
    super(status, message, code, details);
  }
}

export type PathDenied = (absolutePath: string) => boolean;

export interface WorkbenchScope {
  /** Absolute workspace directory. Symlinks in it are resolved. */
  workspace: string;
  isDenied: PathDenied;
}

// ---------------------------------------------------------------------------
// Paths

const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Validate a workspace-relative path and return it normalized ("a/b", or ""
 * for the root). Any `..` segment is rejected even when it would resolve back
 * inside, so a path always means exactly what it says.
 */
export function normalizeRelativePath(input: unknown, required: boolean): string {
  if (input === undefined || input === null || input === "") {
    if (required) throw new WorkbenchError(400, "invalid_path", "Choose a workspace file.");
    return "";
  }
  if (typeof input !== "string" || input.length > WORKBENCH_LIMITS.pathMaxLength || CONTROL.test(input)) {
    throw new WorkbenchError(400, "invalid_path", "Use a workspace-relative path without control characters.");
  }
  if (input.startsWith("/") || input.startsWith("~")) {
    throw new WorkbenchError(400, "invalid_path", "Use a path relative to the workspace.");
  }
  const parts = input.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) throw new WorkbenchError(403, "outside_workspace", "The path leaves the workspace.");
  if (!parts.length && required) throw new WorkbenchError(400, "invalid_path", "Choose a workspace file.");
  return parts.join("/");
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function toRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

export async function workspaceRoot(scope: WorkbenchScope): Promise<string> {
  try { return await fs.realpath(scope.workspace); }
  catch { throw new WorkbenchError(404, "not_found", "The workspace folder no longer exists."); }
}

/**
 * Resolve a normalized relative path to its real location, following
 * symlinks, and prove the requested path and the final target are both inside
 * the workspace and outside the deny list.
 */
export async function resolveInside(root: string, relative: string, isDenied: PathDenied): Promise<string> {
  const requested = path.join(root, relative);
  if (isDenied(requested)) throw new WorkbenchError(403, "denied", "This path is protected.");
  let real: string;
  try { real = await fs.realpath(requested); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new WorkbenchError(404, "not_found", "The path does not exist.");
    if (code === "ELOOP") throw new WorkbenchError(403, "outside_workspace", "The path contains a symbolic link loop.");
    throw new WorkbenchError(403, "denied", "The path cannot be read.");
  }
  if (!isInside(root, real)) throw new WorkbenchError(403, "outside_workspace", "The path resolves outside the workspace.");
  if (isDenied(real)) throw new WorkbenchError(403, "denied", "This path is protected.");
  return real;
}

const excludedSegment = (relative: string) => relative.split("/").some((part) => WORKBENCH_EXCLUDED_DIRS.has(part));
const gitSegment = (relative: string) => relative.split("/").includes(".git");

// ---------------------------------------------------------------------------
// Tree

export interface TreeEntry {
  name: string;
  /** Workspace-relative path, "/"-separated. For a symlink, the link's own path. */
  path: string;
  type: "file" | "directory";
  /** True when the entry is a symlink whose target is inside the workspace. */
  symlink: boolean;
  /** File size in bytes; files only. */
  size?: number;
  /**
   * Present on directories that were expanded in this response (possibly
   * empty). Absent when not loaded: beyond `depth`, a symlinked directory,
   * or cut off by the entry limit. Fetch it with `?path=<entry.path>`.
   */
  children?: TreeEntry[];
}

export interface TreeResponse {
  path: string;
  depth: number;
  entries: TreeEntry[];
  /** True when the entry limit stopped the listing early. */
  truncated: boolean;
  limits: { maxDepth: number; maxEntries: number };
}

export function parseTreeDepth(value: string | null): number {
  if (value === null || value === "") return WORKBENCH_LIMITS.treeDefaultDepth;
  const depth = Number(value);
  if (!/^\d+$/.test(value) || depth < 1 || depth > WORKBENCH_LIMITS.treeMaxDepth) {
    throw new WorkbenchError(400, "invalid_parameter",
      `depth must be an integer from 1 to ${WORKBENCH_LIMITS.treeMaxDepth}.`,
      { parameter: "depth", max: WORKBENCH_LIMITS.treeMaxDepth });
  }
  return depth;
}

async function readEntries(root: string, directory: string, relativeDirectory: string, isDenied: PathDenied) {
  let dirents;
  try { dirents = await fs.readdir(directory, { withFileTypes: true }); }
  catch { return []; }
  const entries = await Promise.all(dirents.map(async (dirent): Promise<TreeEntry | undefined> => {
    const name = dirent.name;
    if (CONTROL.test(name)) return undefined;
    const absolute = path.join(directory, name);
    if (isDenied(absolute)) return undefined;
    const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name;
    if (dirent.isDirectory()) {
      return WORKBENCH_EXCLUDED_DIRS.has(name) ? undefined : { name, path: relative, type: "directory", symlink: false };
    }
    if (dirent.isFile()) {
      const info = await fs.lstat(absolute).catch(() => undefined);
      return info?.isFile() ? { name, path: relative, type: "file", symlink: false, size: info.size } : undefined;
    }
    if (!dirent.isSymbolicLink()) return undefined; // sockets, FIFOs, devices
    const real = await fs.realpath(absolute).catch(() => undefined);
    if (!real || !isInside(root, real) || isDenied(real)) return undefined;
    const info = await fs.stat(real).catch(() => undefined);
    if (info?.isDirectory()) {
      return excludedSegment(toRelative(root, real)) ? undefined : { name, path: relative, type: "directory", symlink: true };
    }
    if (info?.isFile()) return { name, path: relative, type: "file", symlink: true, size: info.size };
    return undefined;
  }));
  return entries.filter((entry): entry is TreeEntry => Boolean(entry)).sort((a, b) =>
    a.type === b.type ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.type === "directory" ? -1 : 1);
}

/** List a workspace directory breadth-first up to `depth` levels. */
export async function workspaceTree(scope: WorkbenchScope, requestedPath: unknown, depth: number): Promise<TreeResponse> {
  const relative = normalizeRelativePath(requestedPath, false);
  const root = await workspaceRoot(scope);
  if (relative && excludedSegment(relative)) {
    throw new WorkbenchError(403, "excluded", "Generated and dependency folders are not listed.");
  }
  const target = relative ? await resolveInside(root, relative, scope.isDenied) : root;
  if (relative && excludedSegment(toRelative(root, target))) {
    throw new WorkbenchError(403, "excluded", "Generated and dependency folders are not listed.");
  }
  if (!(await fs.stat(target)).isDirectory()) throw new WorkbenchError(400, "not_a_directory", "The path is not a folder.");

  const limit = WORKBENCH_LIMITS.treeMaxEntries;
  let count = 0;
  let truncated = false;
  const top: TreeEntry[] = [];
  interface Pending { absolute: string; relative: string; into: TreeEntry[]; owner?: TreeEntry }
  // Breadth-first so a large tree is cut evenly instead of one deep branch
  // consuming the whole budget.
  let level: Pending[] = [{ absolute: target, relative, into: top }];
  for (let current = 1; current <= depth && level.length; current++) {
    const next: Pending[] = [];
    for (let index = 0; index < level.length; index++) {
      const directory = level[index];
      if (truncated) {
        // Never read: leave `children` absent so the client fetches it lazily.
        if (directory.owner) delete directory.owner.children;
        continue;
      }
      const entries = await readEntries(root, directory.absolute, directory.relative, scope.isDenied);
      for (const entry of entries) {
        if (count >= limit) { truncated = true; break; }
        count++;
        directory.into.push(entry);
        if (entry.type === "directory" && !entry.symlink && current < depth) {
          entry.children = [];
          next.push({ absolute: path.join(directory.absolute, entry.name), relative: entry.path, into: entry.children, owner: entry });
        }
      }
    }
    level = next;
  }
  for (const directory of level) if (truncated && directory.owner) delete directory.owner.children;
  return { path: relative, depth, entries: top, truncated,
    limits: { maxDepth: WORKBENCH_LIMITS.treeMaxDepth, maxEntries: limit } };
}

// ---------------------------------------------------------------------------
// File read

export interface FileResponse {
  path: string;
  name: string;
  size: number;
  modifiedAt: string;
  /** highlight.js language name guessed from the file name, or null. */
  language: string | null;
  encoding: "utf-8";
  eol: "lf" | "crlf" | "mixed" | "none";
  lineCount: number;
  content: string;
  /** sha256 of the file bytes: a save names the version it was edited from. */
  hash: string;
  limits: { maxBytes: number };
}

const LANGUAGES: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", md: "markdown", markdown: "markdown", css: "css", scss: "scss", less: "less",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", vue: "xml", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini",
  py: "python", rs: "rust", go: "go", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", cs: "csharp", rb: "ruby",
  php: "php", sh: "bash", bash: "bash", zsh: "bash", sql: "sql", lua: "lua", diff: "diff", patch: "diff",
  dart: "dart", scala: "scala", r: "r", pl: "perl", ex: "elixir", exs: "elixir", hs: "haskell",
  graphql: "graphql", gql: "graphql", proto: "protobuf",
};

export function languageFor(name: string): string | null {
  const lower = name.toLowerCase();
  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) return "dockerfile";
  if (lower === "makefile" || lower === "gnumakefile") return "makefile";
  const extension = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
  return LANGUAGES[extension] ?? null;
}

function lineInfo(content: string): Pick<FileResponse, "eol" | "lineCount"> {
  const crlf = (content.match(/\r\n/g) ?? []).length;
  const lf = (content.match(/\n/g) ?? []).length;
  const eol = lf === 0 ? "none" : crlf === lf ? "crlf" : crlf === 0 ? "lf" : "mixed";
  const lineCount = content === "" ? 0 : lf + (content.endsWith("\n") ? 0 : 1);
  return { eol, lineCount };
}

export interface WorkspaceBytes { relative: string; name: string; bytes: Buffer; modifiedAt: string }

/**
 * Securely read a regular workspace file of at most `limit` bytes. Shared by
 * the text viewer and previews: path validation, symlink resolution, deny
 * list, hard-link refusal and a post-open location check.
 */
export async function openWorkspaceFile(scope: WorkbenchScope, requestedPath: unknown, limit: number, writable = false) {
  const relative = normalizeRelativePath(requestedPath, true);
  if (gitSegment(relative)) throw new WorkbenchError(403, "denied", "Git internals are not readable here.");
  const root = await workspaceRoot(scope);
  const real = await resolveInside(root, relative, scope.isDenied);
  if (gitSegment(toRelative(root, real))) throw new WorkbenchError(403, "denied", "Git internals are not readable here.");

  let handle: fs.FileHandle;
  try {
    // O_NOFOLLOW: the final component cannot be swapped for a symlink after
    // resolution. O_NONBLOCK: opening a FIFO cannot hang the server.
    handle = await fs.open(real, (writable ? fsConstants.O_RDWR : fsConstants.O_RDONLY) | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new WorkbenchError(404, "not_found", "The file does not exist.");
    if (code === "EISDIR") throw new WorkbenchError(400, "not_a_file", "The path is a folder.");
    throw new WorkbenchError(403, "denied", "The file cannot be read.");
  }
  try {
    const info = await handle.stat();
    if (info.isDirectory()) throw new WorkbenchError(400, "not_a_file", "The path is a folder.");
    if (!info.isFile()) throw new WorkbenchError(400, "not_a_file", "Only regular files can be opened.");
    // A hard link can alias a protected file under an innocent name.
    if (info.nlink > 1) throw new WorkbenchError(403, "denied", "Files with multiple hard links are not readable here.");
    // Re-check the opened file's real location to close the window between
    // resolution and open (an intermediate directory replaced by a symlink).
    const opened = await fs.readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined);
    if ((process.platform === "linux" && opened !== real) || (opened !== undefined && (!isInside(root, opened) || scope.isDenied(opened)))) {
      throw new WorkbenchError(403, "outside_workspace", "The path resolves outside the workspace.");
    }
    if (info.size > limit) {
      throw new WorkbenchError(413, "file_too_large", `The file is larger than ${limit} bytes.`, { size: info.size, limit });
    }
    return { handle, info, relative, real, root };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readWorkspaceBytes(scope: WorkbenchScope, requestedPath: unknown, limit: number): Promise<WorkspaceBytes> {
  const { handle, info, relative } = await openWorkspaceFile(scope, requestedPath, limit);
  try {
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > limit) {
      throw new WorkbenchError(413, "file_too_large", `The file is larger than ${limit} bytes.`, { size: length, limit });
    }
    if (length !== info.size) throw new WorkbenchError(409, "not_found", "File changed during the read. Refresh and retry.");
    return { relative, name: relative.slice(relative.lastIndexOf("/") + 1), bytes: buffer.subarray(0, length),
      modifiedAt: info.mtime.toISOString() };
  } finally {
    await handle.close();
  }
}

/** Read a UTF-8 text file from the workspace. */
export async function workspaceFile(scope: WorkbenchScope, requestedPath: unknown): Promise<FileResponse> {
  const limit = WORKBENCH_LIMITS.fileMaxBytes;
  const { relative, name, bytes, modifiedAt } = await readWorkspaceBytes(scope, requestedPath, limit);
  let content: string;
  try {
    if (bytes.includes(0)) throw new Error("binary");
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new WorkbenchError(415, "binary_file", "Binary files cannot be shown in the viewer.", { size: bytes.length });
  }
  return { path: relative, name, size: bytes.length, modifiedAt, language: languageFor(name),
    encoding: "utf-8", ...lineInfo(content), content, hash: createHash("sha256").update(bytes).digest("hex"), limits: { maxBytes: limit } };
}

/**
 * Save an edited text file from the editor: an existing regular file inside the workspace, never protected, linked or
 * hard-linked (the same checks as reading). `baseHash` must name the bytes the edit started from; the content is replaced
 * in place, so the file keeps its mode and owner.
 */
export async function saveWorkspaceFile(scope: WorkbenchScope, input: { path?: unknown; content?: unknown; baseHash?: unknown }) {
  const limit = WORKBENCH_LIMITS.fileMaxBytes;
  if (typeof input.content !== "string") throw new WorkbenchError(400, "invalid_parameter", "Send the file content as text.", { parameter: "content" });
  if (typeof input.baseHash !== "string" || !/^[0-9a-f]{64}$/.test(input.baseHash)) {
    throw new WorkbenchError(400, "invalid_parameter", "Send the hash of the version you edited.", { parameter: "baseHash" });
  }
  const bytes = Buffer.from(input.content, "utf8");
  if (bytes.length > limit) throw new WorkbenchError(413, "file_too_large", `The file would be larger than ${limit} bytes.`, { size: bytes.length, limit });
  if (bytes.includes(0)) throw new WorkbenchError(415, "binary_file", "Binary content cannot be saved from the editor.");
  const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  const changed = (hash: string) => new WorkbenchError(409, "file_changed", "The file changed on disk since you opened it.", { hash });
  const { handle, info, relative, real } = await openWorkspaceFile(scope, input.path, limit, true);
  const replace = async (data: Buffer) => {
    let written = 0;
    while (written < data.length) {
      const { bytesWritten } = await handle.write(data, written, data.length - written, written);
      if (!bytesWritten) throw new Error("Nothing was written.");
      written += bytesWritten;
    }
    // Shorten last: a write that fails part-way has not dropped the old end of the file.
    await handle.truncate(data.length);
  };
  // Another program may have replaced the file by renaming over it; the open handle then no longer is the file at this path.
  const inPlace = async () => {
    const there = await fs.lstat(real).catch(() => undefined);
    return there?.ino === info.ino && there.dev === info.dev;
  };
  try {
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const current = buffer.subarray(0, length);
    const now = await handle.stat();
    if (sha256(current) !== input.baseHash || now.size !== length || now.mtimeMs !== info.mtimeMs || !await inPlace()) {
      throw changed(sha256((await readWorkspaceBytes(scope, input.path, limit)).bytes));
    }
    if (current.includes(0)) throw new WorkbenchError(415, "binary_file", "Binary files cannot be edited here.");
    try {
      await replace(bytes);
      await handle.sync();
    } catch {
      const restored = await replace(current).then(() => true, () => false);
      throw new WorkbenchError(500, "save_failed", restored ? "The file could not be saved, for example because the disk is full. It is unchanged."
        : "The file could not be saved completely. Keep this editor open and check the disk.");
    }
    if (!await inPlace()) throw changed(sha256((await readWorkspaceBytes(scope, input.path, limit)).bytes));
    const after = await handle.stat();
    return { path: relative, size: bytes.length, modifiedAt: after.mtime.toISOString(), hash: sha256(bytes) };
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// Previews

export interface PreviewFile {
  path: string;
  name: string;
  kind: "image" | "pdf";
  contentType: string;
  modifiedAt: string;
  bytes: Buffer;
}

/** Allowlisted preview formats. A file must match both its extension and its magic bytes. */
const PREVIEW_FORMATS: Array<{ type: string; kind: PreviewFile["kind"]; extensions: string[]; sniff(bytes: Buffer): boolean }> = [
  { type: "image/png", kind: "image", extensions: ["png"],
    sniff: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { type: "image/jpeg", kind: "image", extensions: ["jpg", "jpeg"], sniff: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "image/gif", kind: "image", extensions: ["gif"], sniff: (b) => /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1")) },
  { type: "image/webp", kind: "image", extensions: ["webp"],
    sniff: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
  { type: "image/avif", kind: "image", extensions: ["avif"],
    sniff: (b) => b.subarray(4, 8).toString("latin1") === "ftyp" && ["avif", "avis"].includes(b.subarray(8, 12).toString("latin1")) },
  { type: "image/bmp", kind: "image", extensions: ["bmp"], sniff: (b) => b.subarray(0, 2).toString("latin1") === "BM" && b.length >= 26 },
  { type: "image/x-icon", kind: "image", extensions: ["ico"], sniff: (b) => b.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0])) },
  { type: "application/pdf", kind: "pdf", extensions: ["pdf"], sniff: (b) => b.subarray(0, 5).toString("latin1") === "%PDF-" },
];

export const PREVIEW_EXTENSIONS = PREVIEW_FORMATS.flatMap(({ extensions }) => extensions);

/** Bytes of an allowlisted image or PDF. SVG, HTML and anything unrecognized are refused. */
export async function workspacePreview(scope: WorkbenchScope, requestedPath: unknown): Promise<PreviewFile> {
  const relative = normalizeRelativePath(requestedPath, true);
  const name = relative.slice(relative.lastIndexOf("/") + 1);
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  const format = PREVIEW_FORMATS.find(({ extensions }) => extensions.includes(extension));
  if (!format) {
    throw new WorkbenchError(415, "unsupported_preview", "Only PNG, JPEG, GIF, WebP, AVIF, BMP, ICO and PDF files can be previewed.",
      { supported: PREVIEW_EXTENSIONS });
  }
  const limit = WORKBENCH_LIMITS.previewMaxBytes;
  const file = await readWorkspaceBytes(scope, relative, limit);
  if (!format.sniff(file.bytes)) {
    throw new WorkbenchError(415, "unsupported_preview", "The file content does not match its image or PDF type.",
      { supported: PREVIEW_EXTENSIONS });
  }
  return { path: file.relative, name: file.name, kind: format.kind, contentType: format.type, modifiedAt: file.modifiedAt, bytes: file.bytes };
}

// ---------------------------------------------------------------------------
// Reveal / open (Electron main process)

export interface WorkspaceEntry {
  path: string;
  /** Real absolute location. Only for the main process; never sent to the renderer. */
  absolute: string;
  type: "file" | "directory";
  executable: boolean;
}

/** Resolve a workspace entry for a desktop file action, with every viewer check. */
export async function resolveWorkspaceEntry(scope: WorkbenchScope, requestedPath: unknown): Promise<WorkspaceEntry> {
  const relative = normalizeRelativePath(requestedPath, true);
  if (gitSegment(relative)) throw new WorkbenchError(403, "denied", "Git internals are not available here.");
  const root = await workspaceRoot(scope);
  const real = await resolveInside(root, relative, scope.isDenied);
  if (gitSegment(toRelative(root, real))) throw new WorkbenchError(403, "denied", "Git internals are not available here.");
  const info = await fs.stat(real);
  if (info.isDirectory()) return { path: relative, absolute: real, type: "directory", executable: false };
  if (!info.isFile()) throw new WorkbenchError(400, "not_a_file", "Only files and folders can be shown.");
  if (info.nlink > 1) throw new WorkbenchError(403, "denied", "Files with multiple hard links are not available here.");
  return { path: relative, absolute: real, type: "file", executable: (info.mode & 0o111) !== 0 };
}

/** Extensions the OS may execute or install instead of opening in a viewer. */
const LAUNCHABLE = new Set(["desktop", "appimage", "run", "bin", "exe", "msi", "bat", "cmd", "com", "ps1", "vbs", "jar",
  "command", "app", "deb", "rpm", "sh", "bash", "zsh", "csh", "ksh", "fish", "flatpakref", "flatpakrepo", "snap", "pkg",
  "dmg", "scr", "lnk", "url", "webloc", "service", "so", "elf"]);

/** Refuse entries the OS default handler could run rather than display. */
export function assertSafeToOpen(entry: WorkspaceEntry): void {
  if (entry.type !== "file") throw new WorkbenchError(400, "not_a_file", "Only files can be opened. Use reveal for folders.");
  const name = entry.path.slice(entry.path.lastIndexOf("/") + 1).toLowerCase();
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  if (entry.executable || LAUNCHABLE.has(extension)) {
    throw new WorkbenchError(403, "unsafe_to_open", "Executable and launcher files are not opened from Code Penguin. Reveal it instead.");
  }
}

// ---------------------------------------------------------------------------
// Git

interface GitResult { stdout: Buffer; stderr: string; code: number | null; truncated: boolean }

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // Drop every GIT_* variable so nothing redirects the repository, index,
  // config or diff driver away from the workspace.
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0", // never refresh/write the index from a read
    GIT_TERMINAL_PROMPT: "0",
    GIT_LITERAL_PATHSPECS: "1", // user paths are never pathspec magic or globs
    GIT_PAGER: "cat",
    LC_ALL: "C",
  };
}

// Repository config can name programs that Git would run during a read
// (fsmonitor hooks, external diff drivers, textconv filters). Disable them.
// `git diff` calls additionally pass --no-ext-diff and --no-textconv.
const GIT_SAFETY = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.quotePath=false",
  "-c", "color.ui=false", "-c", "log.showSignature=false", "-c", "core.hooksPath=/dev/null",
  "-c", "submodule.recurse=false", "-c", "diff.submodule=short", "-c", "status.submoduleSummary=false"];

/** Run git with an argument array (no shell), bounded in time and output. */
function spawnGit(cwd: string, args: string[], maxBytes: number, timeoutMs: number, env = gitEnvironment()): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...GIT_SAFETY, ...args], {
      cwd, env, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const room = maxBytes - size;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        size = maxBytes;
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString("utf8"); });
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === "ENOENT"
        ? new WorkbenchError(503, "git_unavailable", "Git is not installed or not on PATH.")
        : new WorkbenchError(500, "git_failed", "Git could not be started."));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut && !truncated) {
        reject(new WorkbenchError(504, "git_timeout", `Git did not finish within ${timeoutMs} ms.`, { limit: timeoutMs }));
        return;
      }
      resolve({ stdout: Buffer.concat(chunks), stderr, code, truncated });
    });
  });
}

// A deny list of driver names cannot cover arbitrary filter.<name>.clean
// or process commands selected by .gitattributes. Discover metadata using
// plumbing only, then give commands that read files a config-free Git dir.
// Never fall back to the real config if construction fails.
export async function runGit(cwd: string, args: string[], maxBytes: number,
  timeoutMs: number = WORKBENCH_LIMITS.gitTimeoutMs): Promise<GitResult> {
  if (args[0] === "rev-parse") return spawnGit(cwd, args, maxBytes, timeoutMs);
  const discovery = await spawnGit(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel",
    "--absolute-git-dir", "--git-common-dir", "--show-object-format"], 65536, timeoutMs);
  const [tree, local, common, format, extra] = discovery.stdout.toString().split("\n");
  if (discovery.code || discovery.truncated || extra !== "" || ![tree, local, common].every(p => p && path.isAbsolute(p)) ||
      !isInside(tree, cwd) || !["sha1", "sha256"].includes(format)) throw gitFailure(discovery);
  const dir = await fs.mkdtemp(path.join(tmpdir(), "penguin-git-"));
  try {
    const env = { ...gitEnvironment(), GIT_DIR: dir, GIT_WORK_TREE: tree, GIT_INDEX_FILE: path.join(local, "index") };
    const settings: string[] = [];
    if (format === "sha256") await fs.writeFile(path.join(dir, "config"),
      "[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n", { flag: "wx" });
    // Preserve tracking branch information and common working-tree settings.
    const options = await spawnGit(cwd, ["config", "--null", "--get-regexp",
      "^(branch\\..*\\.(remote|merge)|remote\\..*\\.fetch|core\\.(filemode|ignorecase|autocrlf|eol))$"], 65536, timeoutMs);
    if (!options.truncated && options.code === 0) for (const pair of options.stdout.toString().split("\0")) {
      const split = pair.indexOf("\n");
      if (split > 0 && /^[a-zA-Z0-9._/-]+$/.test(pair.slice(0, split))) {
        settings.push("-c", pair.slice(0, split) + "=" + pair.slice(split + 1));
      }
    }
    const head = await readBoundedFile(path.join(local, "HEAD"), { strictPath: true, maxBytes: 8192 });
    await fs.writeFile(path.join(dir, "HEAD"), head.data, { flag: "wx" });
    for (const entry of ["refs", "objects", "packed-refs", "shallow", "info"]) {
      const source = path.join(common, entry);
      if (await fs.lstat(source).catch(() => undefined)) {
        await fs.symlink(source, path.join(dir, entry), ["objects", "refs", "info"].includes(entry) ? "junction" : "file");
      }
    }
    return await spawnGit(cwd, [...settings, ...args], maxBytes, timeoutMs, env);
  } catch (error) {
    if (error instanceof WorkbenchError) throw error;
    throw new WorkbenchError(500, "git_failed", "Git metadata could not be opened safely.");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function gitFailure(result: GitResult): WorkbenchError {
  // stderr can contain absolute paths, so only a classified message is returned.
  if (/dubious ownership/i.test(result.stderr)) {
    return new WorkbenchError(500, "git_failed",
      "Git refuses to read this repository because another user owns it (see git safe.directory).");
  }
  return new WorkbenchError(500, "git_failed", "Git could not read this repository.");
}

interface Repository {
  prefix: string;
  /** Absolute repository root (working tree top level). */
  toplevel: string;
}

/** Absolute Git directory for the workspace (for change notifications), or null. */
export async function gitDirectoryFor(workspace: string): Promise<string | null> {
  const root = await fs.realpath(workspace).catch(() => workspace);
  try {
    const result = await runGit(root, ["rev-parse", "--absolute-git-dir"], 8192);
    const directory = result.stdout.toString("utf8").trim();
    return result.code === 0 && path.isAbsolute(directory) ? directory : null;
  } catch {
    return null;
  }
}

/** Detect the repository containing the workspace; undefined if there is none. */
async function repositoryFor(root: string): Promise<Repository | undefined> {
  const result = await runGit(root, ["rev-parse", "--is-inside-work-tree", "--show-prefix", "--show-toplevel"], 64 * 1024);
  if (result.code !== 0) {
    if (/not a git repository/i.test(result.stderr)) return undefined;
    throw gitFailure(result);
  }
  const [inside, prefix = "", ...toplevel] = result.stdout.toString("utf8").split("\n");
  if (inside.trim() !== "true") return undefined;
  return { prefix: prefix.trim(), toplevel: toplevel.join("\n").replace(/\n+$/, "") };
}

/** Porcelain v2 status letters: "." unmodified, "M", "T", "A", "D", "R", "C", "U", "?" untracked. */
export type GitStatusCode = "." | "M" | "T" | "A" | "D" | "R" | "C" | "U" | "?";

export interface GitStatusEntry {
  path: string;
  /** Source path of a rename or copy when it is inside the workspace. */
  origPath: string | null;
  index: GitStatusCode;
  worktree: GitStatusCode;
  kind: "modified" | "added" | "deleted" | "renamed" | "copied" | "typechange" | "untracked" | "conflicted";
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
  submodule: boolean;
}

export interface GitBranch {
  /** Branch name, or null when HEAD is detached. */
  head: string | null;
  /** Commit id, or null before the first commit. */
  oid: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
}

/**
 * Aggregate line changes of the workspace's visible changes: tracked files
 * against HEAD (index and working tree together; before the first commit,
 * staged plus unstaged changes) and the lines of untracked text files.
 */
export interface GitLineStats {
  additions: number;
  deletions: number;
  /**
   * True when the counts are a lower bound: the status listing or the diff
   * output was cut off, an untracked-file cap was reached, or a changed file
   * was not counted because it is binary, a symlink or unreadable.
   */
  truncated: boolean;
}

export interface GitStatusResponse {
  repository: boolean;
  /** Basename of the repository root; null outside a repository. */
  repoName: string | null;
  branch: GitBranch | null;
  files: GitStatusEntry[];
  counts: { staged: number; unstaged: number; untracked: number; conflicted: number };
  /** Line totals (see GitLineStats); null outside a repository. Only `GET /api/git/status` computes them. */
  stats: GitLineStats | null;
  truncated: boolean;
  limits: { maxFiles: number };
}

const STATUS_CODES = new Set(["M", "T", "A", "D", "R", "C", "U", "."]);
const statusCode = (value: string): GitStatusCode => (STATUS_CODES.has(value) ? value : ".") as GitStatusCode;

function kindOf(index: GitStatusCode, worktree: GitStatusCode): GitStatusEntry["kind"] {
  const letters = [index, worktree];
  if (letters.includes("R")) return "renamed";
  if (letters.includes("C")) return "copied";
  if (letters.includes("A")) return "added";
  if (letters.includes("D")) return "deleted";
  if (letters.includes("T")) return "typechange";
  return "modified";
}

/** Split `count` space-separated fields off the front; the remainder is the path. */
function fields(record: string, count: number): [string[], string] {
  const parts: string[] = [];
  let rest = record;
  for (let index = 0; index < count; index++) {
    const space = rest.indexOf(" ");
    if (space < 0) return [parts, ""];
    parts.push(rest.slice(0, space));
    rest = rest.slice(space + 1);
  }
  return [parts, rest];
}

interface ParsedStatus {
  branch: GitBranch; files: GitStatusEntry[]; complete: boolean;
  /** Index object names per path (staged content); internal, never returned by the API. */
  objects: Map<string, string>;
}

/** Parse `git status --porcelain=v2 -z --branch` output (paths relative to the repository root). */
export function parsePorcelainV2(output: string, prefix: string, truncated: boolean): ParsedStatus {
  const branch: GitBranch = { head: null, oid: null, upstream: null, ahead: null, behind: null };
  const files: GitStatusEntry[] = [];
  const objects = new Map<string, string>();
  const records = output.split("\0");
  // The final element is empty after a complete listing; after truncation it
  // is a partial record and must be discarded.
  records.pop();
  let complete = !truncated;
  const local = (repoPath: string) => {
    if (prefix && !repoPath.startsWith(prefix)) return undefined;
    return repoPath.slice(prefix.length) || undefined;
  };
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (record.startsWith("# ")) {
      const [key, ...value] = record.slice(2).split(" ");
      const text = value.join(" ");
      if (key === "branch.oid") branch.oid = text === "(initial)" ? null : text;
      else if (key === "branch.head") branch.head = text === "(detached)" ? null : text;
      else if (key === "branch.upstream") branch.upstream = text;
      else if (key === "branch.ab") {
        const match = /^\+(\d+) -(\d+)$/.exec(text);
        if (match) { branch.ahead = Number(match[1]); branch.behind = Number(match[2]); }
      }
      continue;
    }
    const type = record[0];
    let entry: GitStatusEntry | undefined;
    if (type === "1" || type === "2" || type === "u") {
      const count = type === "1" ? 8 : type === "2" ? 9 : 10;
      const [parts, repoPath] = fields(record, count);
      const xy = parts[1] ?? "..";
      const index_ = statusCode(xy[0]);
      const worktree = statusCode(xy[1]);
      let origPath: string | null = null;
      if (type === "2") {
        if (index + 1 >= records.length) { complete = false; break; }
        origPath = local(records[++index]) ?? null;
      }
      const filePath = local(repoPath);
      if (!filePath) continue;
      const conflicted = type === "u";
      // Index mode and object name (mI, hI); the three stages for conflicts.
      objects.set(filePath, (conflicted ? parts.slice(7, 10) : [parts[4], parts[7]]).join(":"));
      entry = {
        path: filePath, origPath, index: conflicted ? "U" : index_, worktree: conflicted ? "U" : worktree,
        kind: conflicted ? "conflicted" : kindOf(index_, worktree),
        staged: !conflicted && index_ !== ".", unstaged: !conflicted && worktree !== ".",
        untracked: false, conflicted, submodule: (parts[2] ?? "N").startsWith("S"),
      };
    } else if (type === "?") {
      const filePath = local(record.slice(2));
      if (!filePath) continue;
      entry = { path: filePath, origPath: null, index: "?", worktree: "?", kind: "untracked",
        staged: false, unstaged: false, untracked: true, conflicted: false, submodule: false };
    }
    if (entry) files.push(entry);
  }
  return { branch, files, complete, objects };
}

async function runStatus(root: string, repository: Repository, pathspec: string, maxBytes: number) {
  const result = await runGit(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all",
    "--ignore-submodules=dirty", "--", pathspec], maxBytes);
  if (result.code !== 0 && !result.truncated) throw gitFailure(result);
  return { ...parsePorcelainV2(result.stdout.toString("utf8"), repository.prefix, result.truncated), truncated: result.truncated };
}

const zeroCounts = () => ({ staged: 0, unstaged: 0, untracked: 0, conflicted: 0 });

/** Changed, staged and untracked files under the workspace, with aggregate line counts. */
export async function gitStatus(scope: WorkbenchScope): Promise<GitStatusResponse> {
  const { root, status, repository } = await statusSnapshot(scope);
  if (!repository) return status;
  return { ...status, stats: await lineStats(root, repository, status, scope.isDenied) };
}

/** Parse `git diff --numstat -z --no-renames` records into visible line totals. */
export function parseNumstat(output: string, prefix: string, truncated: boolean, visible: (relative: string) => boolean): GitLineStats {
  const stats: GitLineStats = { additions: 0, deletions: 0, truncated };
  const records = output.split("\0");
  // A complete listing ends with an empty element; a cut-off one with a partial record.
  records.pop();
  for (const record of records) {
    const match = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(record);
    if (!match) { stats.truncated = true; continue; }
    const [, added, deleted, repoPath] = match;
    if (prefix && !repoPath.startsWith(prefix)) continue;
    const relative = repoPath.slice(prefix.length);
    if (!relative || !visible(relative)) continue;
    if (added === "-" || deleted === "-") { stats.truncated = true; continue; }
    stats.additions += Number(added);
    stats.deletions += Number(deleted);
  }
  return stats;
}

/** Lines in a text buffer the way `git diff --numstat` counts an added file; null when it is binary. */
export function countTextLines(data: Buffer): number | null {
  if (data.includes(0)) return null;
  let lines = 0;
  for (const byte of data) if (byte === 0x0a) lines++;
  return data.length && data[data.length - 1] !== 0x0a ? lines + 1 : lines;
}

async function lineStats(root: string, repository: Repository, status: GitStatusResponse, isDenied: PathDenied): Promise<GitLineStats> {
  const visible = (relative: string) => !gitSegment(relative) && !isDenied(path.join(root, relative));
  const maxBytes = WORKBENCH_LIMITS.gitStatusMaxBytes;
  // Config-free Git (runGit): no external diff drivers or textconv filters run.
  const diff = (extra: string[]) => runGit(root, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=dirty", ...extra, "--", "."], maxBytes);
  // Before the first commit there is no HEAD: count staged and unstaged changes separately.
  const runs = status.branch?.oid ? [await diff(["HEAD"])] : [await diff(["--cached"]), await diff([])];
  const stats: GitLineStats = { additions: 0, deletions: 0, truncated: status.truncated };
  for (const result of runs) {
    if (result.code !== 0 && !result.truncated) throw gitFailure(result);
    const part = parseNumstat(result.stdout.toString("utf8"), repository.prefix, result.truncated, visible);
    stats.additions += part.additions;
    stats.deletions += part.deletions;
    stats.truncated ||= part.truncated;
  }
  const untracked = status.files.filter((entry) => entry.untracked);
  if (untracked.length > WORKBENCH_LIMITS.gitStatsMaxUntrackedFiles) stats.truncated = true;
  let budget = WORKBENCH_LIMITS.gitStatsMaxUntrackedBytes;
  for (const entry of untracked.slice(0, WORKBENCH_LIMITS.gitStatsMaxUntrackedFiles)) {
    const lines = await untrackedLines(root, entry.path, isDenied, budget);
    if (lines === undefined) { stats.truncated = true; continue; }
    budget -= lines.bytes;
    stats.additions += lines.lines;
  }
  return stats;
}

/** Lines of one untracked regular text file; undefined when it is skipped (symlink, binary, unreadable, over budget). */
async function untrackedLines(root: string, relative: string, isDenied: PathDenied, budget: number) {
  try {
    const real = await resolveInside(root, relative, isDenied);
    // resolveInside follows links; neither the file nor a folder above it may be one.
    if (real !== path.join(root, relative)) return undefined;
    // Non-blocking, O_NOFOLLOW, regular files only, bounded; re-checked by descriptor path.
    const { data } = await readBoundedFile(real, { maxBytes: budget, verify: (opened) => {
      if (!isInside(root, opened) || isDenied(opened)) throw new Error("denied");
    } });
    const lines = countTextLines(data);
    return lines === null ? undefined : { lines, bytes: data.length };
  } catch {
    return undefined;
  }
}

async function statusSnapshot(scope: WorkbenchScope): Promise<{ root: string; repository?: Repository; status: GitStatusResponse; objects: Map<string, string> }> {
  const root = await workspaceRoot(scope);
  const maxFiles = WORKBENCH_LIMITS.gitStatusMaxFiles;
  const repository = await repositoryFor(root);
  if (!repository) {
    return { root, objects: new Map(),
      status: { repository: false, repoName: null, branch: null, files: [], counts: zeroCounts(), stats: null, truncated: false,
        limits: { maxFiles } } };
  }
  const status = await runStatus(root, repository, ".", WORKBENCH_LIMITS.gitStatusMaxBytes);
  const visible = status.files.filter((entry) => !gitSegment(entry.path) && !scope.isDenied(path.join(root, entry.path)))
    .map((entry) => entry.origPath && scope.isDenied(path.join(root, entry.origPath)) ? { ...entry, origPath: null } : entry);
  const files = visible.slice(0, maxFiles);
  const counts = zeroCounts();
  for (const entry of files) {
    if (entry.staged) counts.staged++;
    if (entry.unstaged) counts.unstaged++;
    if (entry.untracked) counts.untracked++;
    if (entry.conflicted) counts.conflicted++;
  }
  return { root, repository, objects: status.objects, status: { repository: true,
    repoName: path.basename(repository.toplevel) || null, branch: status.branch, files, counts, stats: null,
    truncated: !status.complete || visible.length > maxFiles, limits: { maxFiles } } };
}

export interface GitDiffResponse {
  path: string;
  staged: boolean;
  /** The file's current status entry, or null when it has no changes. */
  status: GitStatusEntry | null;
  binary: boolean;
  /** True when the patch was cut at `limits.maxBytes`. */
  truncated: boolean;
  /** Line counts from the patch; null when binary or truncated. */
  additions: number | null;
  deletions: number | null;
  /** Unified diff text (`diff --git` headers included); "" when there is no change. */
  patch: string;
  /** sha256 of `patch`: hunk staging names the diff it was chosen from. */
  hash: string;
  limits: { maxBytes: number };
}

export function parseStagedFlag(value: string | null): boolean {
  if (value === null || value === "" || value === "false" || value === "0") return false;
  if (value === "true" || value === "1") return true;
  throw new WorkbenchError(400, "invalid_parameter", "staged must be true or false.", { parameter: "staged" });
}

function patchStats(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ") || line.startsWith("diff --cc ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) additions++;
    else if (inHunk && line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

/** Prove an existing path (or its nearest existing ancestor) is inside the workspace. */
async function assertDiffPathInside(root: string, relative: string, isDenied: PathDenied): Promise<boolean> {
  const requested = path.join(root, relative);
  if (isDenied(requested)) throw new WorkbenchError(403, "denied", "This path is protected.");
  let probe = requested;
  let exists = true;
  for (;;) {
    try {
      const real = await fs.realpath(probe);
      if (!isInside(root, real)) throw new WorkbenchError(403, "outside_workspace", "The path resolves outside the workspace.");
      if (isDenied(real)) throw new WorkbenchError(403, "denied", "This path is protected.");
      if (exists && (await fs.stat(real)).isDirectory()) throw new WorkbenchError(400, "not_a_file", "Choose a file, not a folder.");
      return exists;
    } catch (error) {
      if (error instanceof WorkbenchError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw new WorkbenchError(403, "denied", "The path cannot be read.");
      exists = false;
      if (probe === root) return false;
      probe = path.dirname(probe);
    }
  }
}

export interface FileDiff {
  binary: boolean;
  truncated: boolean;
  additions: number | null;
  deletions: number | null;
  patch: string;
}

/** Git's patch for one status entry and side; the caller has validated the path. */
async function entryDiff(root: string, status: GitStatusEntry, staged: boolean, maxBytes: number): Promise<FileDiff> {
  const empty: FileDiff = { binary: false, truncated: false, additions: 0, deletions: 0, patch: "" };
  if ((staged && !status.staged) || (!staged && !status.unstaged && !status.untracked && !status.conflicted)) return empty;
  let result: GitResult;
  if (status.untracked) {
    if (staged) return empty;
    // An untracked file is not in the index; compare it with an empty file.
    // Exit code 1 means "differences found".
    result = await runGit(root, ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--",
      "/dev/null", status.path], maxBytes);
    if (result.code !== 0 && result.code !== 1 && !result.truncated) throw gitFailure(result);
  } else {
    // Include a staged rename's source so the patch shows the rename.
    const pathspec = staged && status.origPath ? [status.origPath, status.path] : [status.path];
    result = await runGit(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M",
      ...(staged ? ["--cached"] : []), "--", ...pathspec], maxBytes);
    if (result.code !== 0 && !result.truncated) throw gitFailure(result);
  }
  let patch = result.stdout.toString("utf8");
  if (result.truncated) {
    const newline = patch.lastIndexOf("\n");
    patch = newline >= 0 ? patch.slice(0, newline + 1) : "";
  }
  const binary = /^Binary files .* differ$/m.test(patch) || /^GIT binary patch$/m.test(patch);
  const stats = binary || result.truncated ? { additions: null, deletions: null } : patchStats(patch);
  return { binary, truncated: result.truncated, ...stats, patch };
}

/** Hide protected or .git rename sources. */
function visibleStatus(root: string, entry: GitStatusEntry, isDenied: PathDenied): GitStatusEntry {
  return entry.origPath && (gitSegment(entry.origPath) || isDenied(path.join(root, entry.origPath))) ? { ...entry, origPath: null } : entry;
}

/** Unified diff of one file: worktree vs index, or index vs HEAD when `staged`. */
export async function gitDiff(scope: WorkbenchScope, requestedPath: unknown, staged: boolean): Promise<GitDiffResponse> {
  const relative = normalizeRelativePath(requestedPath, true);
  if (gitSegment(relative)) throw new WorkbenchError(403, "denied", "Git internals are not readable here.");
  const root = await workspaceRoot(scope);
  const exists = await assertDiffPathInside(root, relative, scope.isDenied);
  const repository = await repositoryFor(root);
  if (!repository) throw new WorkbenchError(409, "not_a_git_repository", "The workspace is not a Git repository.");

  // Look the file up in the workspace-wide status: a pathspec limited to the
  // file would hide the source of a staged rename. Fall back to the narrow
  // lookup only when the wide listing was cut off.
  let lookup = await runStatus(root, repository, ".", WORKBENCH_LIMITS.gitStatusMaxBytes);
  let status = lookup.files.find((entry) => entry.path === relative) ?? null;
  if (!status && !lookup.complete) {
    lookup = await runStatus(root, repository, relative, 256 * 1024);
    status = lookup.files.find((entry) => entry.path === relative) ?? null;
  }
  if (status) status = visibleStatus(root, status, scope.isDenied);
  if (!status && !exists) throw new WorkbenchError(404, "not_found", "The file does not exist and has no changes.");
  const maxBytes = WORKBENCH_LIMITS.gitDiffMaxBytes;
  const diff = status ? await entryDiff(root, status, staged, maxBytes)
    : { binary: false, truncated: false, additions: 0, deletions: 0, patch: "" };
  return { path: relative, staged, status, ...diff, hash: createHash("sha256").update(diff.patch).digest("hex"), limits: { maxBytes } };
}

// ---------------------------------------------------------------------------
// Whole-changeset review

export interface ChangesetFile {
  entry: GitStatusEntry;
  /** Index vs HEAD; null when the file has no staged change. */
  staged: FileDiff | null;
  /** Worktree vs index (untracked: vs empty; conflicted: combined); null when none. */
  unstaged: FileDiff | null;
}

export interface ChangesetResponse {
  repository: boolean;
  branch: GitBranch | null;
  counts: GitStatusResponse["counts"];
  /** Files in the whole changeset (at most `limits.maxFiles`). */
  totalFiles: number;
  /** Identifies the file list; changes when files are added, removed or change state. */
  fingerprint: string | null;
  offset: number;
  files: ChangesetFile[];
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  /** The status listing itself hit `limits.maxFiles`. */
  statusTruncated: boolean;
  limits: { maxFiles: number; defaultPageSize: number; maxPageSize: number; maxPatchBytesPerFile: number; maxPageBytes: number };
}

export function parsePageSize(value: string | null, fallback: number, max: number, parameter = "limit"): number {
  if (value === null || value === "") return fallback;
  const size = Number(value);
  if (!/^\d+$/.test(value) || size < 1 || size > max) {
    throw new WorkbenchError(400, "invalid_parameter", `${parameter} must be an integer from 1 to ${max}.`, { parameter, max });
  }
  return size;
}

/** The changeset fingerprint: HEAD and the file list with status letters. Content edits do not change it. */
function changesetFingerprint(status: GitStatusResponse): string {
  return createHash("sha256").update(JSON.stringify([status.branch?.oid ?? null,
    status.files.map(({ path: file, origPath, index, worktree }) => [file, origPath, index, worktree])])).digest("hex");
}

export interface ChangesetSignature {
  repository: boolean;
  /** Same value as `fingerprint` from `/api/git/changes`; null outside a repository. */
  fingerprint: string | null;
  /**
   * Also covers staged object names and working-tree file metadata (size,
   * modification and change time, inode), so content edits change it. Used to
   * mark reviews stale; not part of the HTTP changeset API.
   */
  contentSignature: string | null;
  status: GitStatusResponse;
}

/** Fingerprint plus a content-sensitive signature of the current changeset. */
export async function changesetSignature(scope: WorkbenchScope): Promise<ChangesetSignature> {
  const { root, status, objects } = await statusSnapshot(scope);
  if (!status.repository) return { repository: false, fingerprint: null, contentSignature: null, status };
  const fingerprint = changesetFingerprint(status);
  const files = await Promise.all(status.files.map(async ({ path: file }) => {
    const info = await fs.lstat(path.join(root, file), { bigint: true }).catch(() => undefined);
    return [file, objects.get(file) ?? null,
      info ? [info.size, info.mtimeNs, info.ctimeNs, info.ino, info.mode].map(String) : null];
  }));
  const contentSignature = createHash("sha256").update(JSON.stringify([fingerprint, files])).digest("hex");
  return { repository: true, fingerprint, contentSignature, status };
}

/** Changed files with per-file staged and unstaged diffs, one bounded page at a time. */
export async function gitChangeset(scope: WorkbenchScope, query: { cursor: string | null; limit: string | null; fingerprint: string | null }): Promise<ChangesetResponse> {
  const limit = parsePageSize(query.limit, WORKBENCH_LIMITS.changesetDefaultPageSize, WORKBENCH_LIMITS.changesetMaxPageSize);
  const limits = { maxFiles: WORKBENCH_LIMITS.gitStatusMaxFiles, defaultPageSize: WORKBENCH_LIMITS.changesetDefaultPageSize,
    maxPageSize: WORKBENCH_LIMITS.changesetMaxPageSize, maxPatchBytesPerFile: WORKBENCH_LIMITS.changesetMaxPatchBytes,
    maxPageBytes: WORKBENCH_LIMITS.changesetMaxPageBytes };
  if (query.cursor !== null && !/^\d{1,6}$/.test(query.cursor)) {
    throw new WorkbenchError(400, "invalid_parameter", "cursor must come from nextCursor.", { parameter: "cursor" });
  }
  if (query.fingerprint !== null && !/^[0-9a-f]{64}$/.test(query.fingerprint)) {
    throw new WorkbenchError(400, "invalid_parameter", "fingerprint must come from a previous page.", { parameter: "fingerprint" });
  }
  const { status } = await statusSnapshot(scope);
  if (!status.repository) {
    return { repository: false, branch: null, counts: status.counts, totalFiles: 0, fingerprint: null, offset: 0,
      files: [], nextCursor: null, statusTruncated: false, limits };
  }
  const fingerprint = changesetFingerprint(status);
  if (query.fingerprint !== null && query.fingerprint !== fingerprint) {
    throw new WorkbenchError(409, "changeset_changed", "The changed files differ from the previous page. Start again from the first page.");
  }
  const offset = query.cursor === null ? 0 : Number(query.cursor);
  if (offset > status.files.length) throw new WorkbenchError(400, "invalid_parameter", "cursor is past the end.", { parameter: "cursor" });
  const root = await workspaceRoot(scope);
  const files: ChangesetFile[] = [];
  let pageBytes = 0;
  let next = offset;
  while (next < status.files.length && files.length < limit) {
    const entry = status.files[next];
    const staged = entry.staged ? await entryDiff(root, entry, true, WORKBENCH_LIMITS.changesetMaxPatchBytes) : null;
    const unstaged = entry.unstaged || entry.untracked || entry.conflicted
      ? await entryDiff(root, entry, false, WORKBENCH_LIMITS.changesetMaxPatchBytes) : null;
    const size = Buffer.byteLength(staged?.patch ?? "") + Buffer.byteLength(unstaged?.patch ?? "");
    // Always return at least one file so a page can make progress.
    if (files.length && pageBytes + size > WORKBENCH_LIMITS.changesetMaxPageBytes) break;
    pageBytes += size;
    files.push({ entry, staged, unstaged });
    next++;
  }
  return { repository: true, branch: status.branch, counts: status.counts, totalFiles: status.files.length, fingerprint, offset,
    files, nextCursor: next < status.files.length ? String(next) : null, statusTruncated: status.truncated, limits };
}

// ---------------------------------------------------------------------------
// History and blame

/** Branch, tag or commit names: no options, ranges, reflog or path syntax. */
const REVISION = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}(?:[~^][0-9]{0,4}){0,8}$/;

/** Validate a revision and resolve it to a commit id; null when `HEAD` has no commits yet. */
async function resolveRevision(root: string, revision: string | null): Promise<string | null> {
  const name = revision ?? "HEAD";
  if (!REVISION.test(name)) {
    throw new WorkbenchError(400, "invalid_parameter", "revision must be a branch, tag or commit name.", { parameter: "revision" });
  }
  // --end-of-options keeps even a validated name from being read as an option.
  const result = await runGit(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`], 4096);
  const oid = result.stdout.toString("utf8").trim();
  if (result.code === 0 && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(oid)) return oid;
  if (revision === null) return null; // unborn branch
  throw new WorkbenchError(404, "unknown_revision", "The revision does not exist.");
}

export interface GitPerson { name: string; email: string; date: string }

export interface GitCommit {
  oid: string;
  parents: string[];
  author: GitPerson;
  committer: GitPerson;
  subject: string;
  /** Message body after the subject, cut at `limits.maxBodyBytes`. */
  body: string;
  bodyTruncated: boolean;
}

export interface GitLogResponse {
  /** The filtered path, or null for the whole workspace. */
  path: string | null;
  /** Commit id the listing starts from; null when the branch has no commits. */
  revision: string | null;
  commits: GitCommit[];
  nextCursor: string | null;
  limits: { defaultPageSize: number; maxPageSize: number; maxBodyBytes: number };
}

/** Validate an optional history path: inside the workspace, not protected, symlinks checked. */
async function historyPath(root: string, requestedPath: string | null, isDenied: PathDenied): Promise<{ relative: string; exists: boolean; directory: boolean } | null> {
  const relative = normalizeRelativePath(requestedPath, false);
  if (!relative) return null;
  if (gitSegment(relative)) throw new WorkbenchError(403, "denied", "Git internals are not available here.");
  const requested = path.join(root, relative);
  if (isDenied(requested)) throw new WorkbenchError(403, "denied", "This path is protected.");
  const info = await fs.lstat(requested).catch(() => undefined);
  if (!info) {
    await assertDiffPathInside(root, relative, isDenied); // checks the nearest existing ancestor
    return { relative, exists: false, directory: false };
  }
  const real = await resolveInside(root, relative, isDenied);
  if (toRelative(root, real) !== relative) {
    throw new WorkbenchError(400, "invalid_path", "History is tracked by real path; open the link target instead.");
  }
  return { relative, exists: true, directory: info.isDirectory() };
}

const FIELDS = 10;
const isoFromIso = (value: string) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? value : date.toISOString(); };

/** Commits reachable from a revision, optionally for one path, newest first. */
export async function gitLog(scope: WorkbenchScope, query: { path: string | null; revision: string | null; cursor: string | null; limit: string | null }): Promise<GitLogResponse> {
  const limit = parsePageSize(query.limit, WORKBENCH_LIMITS.logDefaultPageSize, WORKBENCH_LIMITS.logMaxPageSize);
  const limits = { defaultPageSize: WORKBENCH_LIMITS.logDefaultPageSize, maxPageSize: WORKBENCH_LIMITS.logMaxPageSize,
    maxBodyBytes: WORKBENCH_LIMITS.logMaxBodyBytes };
  const root = await workspaceRoot(scope);
  const target = await historyPath(root, query.path, scope.isDenied);
  const repository = await repositoryFor(root);
  if (!repository) throw new WorkbenchError(409, "not_a_git_repository", "The workspace is not a Git repository.");
  let oid: string | null;
  let skip = 0;
  if (query.cursor !== null) {
    // The cursor pins the starting commit so later pages stay consistent.
    const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\.(\d{1,7})$/.exec(query.cursor);
    if (!match) throw new WorkbenchError(400, "invalid_parameter", "cursor must come from nextCursor.", { parameter: "cursor" });
    oid = await resolveRevision(root, match[1]);
    skip = Number(match[2]);
  } else {
    oid = await resolveRevision(root, query.revision);
  }
  const pathFilter = target?.relative ?? null;
  if (!oid) return { path: pathFilter, revision: null, commits: [], nextCursor: null, limits };
  const format = ["%H", "%P", "%an", "%ae", "%aI", "%cn", "%ce", "%cI", "%s", "%b"].join("%x00");
  const follow = target && !target.directory ? ["--follow"] : [];
  const result = await runGit(root, ["log", "--no-ext-diff", "--no-textconv", "--no-color", "--no-show-signature", "--no-decorate", "--no-mailmap", `--format=${format}`, "-z",
    `--max-count=${limit + 1}`, `--skip=${skip}`, ...follow, oid, "--", target?.relative ?? "."], WORKBENCH_LIMITS.logMaxOutputBytes);
  if (result.code !== 0 && !result.truncated) throw gitFailure(result);
  const fields = result.stdout.toString("utf8").split("\0");
  const commits: GitCommit[] = [];
  const maxBody = WORKBENCH_LIMITS.logMaxBodyBytes;
  for (let index = 0; index + FIELDS <= fields.length; index += FIELDS) {
    const [hash, parents, an, ae, ad, cn, ce, cd, subject, rawBody] = fields.slice(index, index + FIELDS);
    if (!/^[0-9a-f]{40,64}$/.test(hash.trim())) break;
    const body = rawBody.replace(/\n+$/, "");
    const cut = Buffer.byteLength(body) > maxBody;
    commits.push({ oid: hash.trim(), parents: parents ? parents.split(" ") : [],
      author: { name: an, email: ae, date: isoFromIso(ad) }, committer: { name: cn, email: ce, date: isoFromIso(cd) },
      subject, body: cut ? Buffer.from(body).subarray(0, maxBody).toString("utf8").replace(/\uFFFD$/, "") : body, bodyTruncated: cut });
  }
  const more = commits.length > limit || (result.truncated && commits.length > 0);
  const page = commits.slice(0, limit);
  return { path: pathFilter, revision: oid, commits: page, nextCursor: more ? `${oid}.${skip + page.length}` : null, limits };
}

export interface BlameCommit {
  oid: string;
  author: GitPerson & { timezone: string };
  committer: GitPerson & { timezone: string };
  summary: string;
  /** True for the root commit of the blamed range (no earlier history). */
  boundary: boolean;
  /** The commit and path this line came from before `oid`, when in the workspace. */
  previous: { oid: string; path: string } | null;
}

export interface BlameLine {
  /** 1-based line number in the blamed file. */
  line: number;
  oid: string;
  /** Line number in `originalPath` at `oid`. */
  originalLine: number;
  /** Path at `oid`, workspace-relative; null when outside the workspace. */
  originalPath: string | null;
  /** True for working-tree lines not committed yet (oid is all zeros). */
  uncommitted: boolean;
  content: string;
}

export interface GitBlameResponse {
  path: string;
  /** Commit id blamed; null for the working tree. */
  revision: string | null;
  startLine: number;
  lines: BlameLine[];
  /** Keyed by oid; each commit appears once. */
  commits: Record<string, BlameCommit>;
  nextStartLine: number | null;
  truncated: boolean;
  limits: { defaultLineCount: number; maxLineCount: number; maxFileBytes: number };
}

const ZERO_OID = /^0+$/;

/** Line authorship for a file range, at a revision or in the working tree. */
export async function gitBlame(scope: WorkbenchScope, query: { path: string | null; revision: string | null; startLine: string | null; lineCount: string | null }): Promise<GitBlameResponse> {
  const lineCount = parsePageSize(query.lineCount, WORKBENCH_LIMITS.blameDefaultLines, WORKBENCH_LIMITS.blameMaxLines, "lineCount");
  const startLine = parsePageSize(query.startLine, 1, 10_000_000, "startLine");
  const limits = { defaultLineCount: WORKBENCH_LIMITS.blameDefaultLines, maxLineCount: WORKBENCH_LIMITS.blameMaxLines,
    maxFileBytes: WORKBENCH_LIMITS.blameMaxFileBytes };
  if (!query.path) throw new WorkbenchError(400, "invalid_path", "Choose a workspace file.");
  const root = await workspaceRoot(scope);
  const target = (await historyPath(root, query.path, scope.isDenied))!;
  if (target.directory) throw new WorkbenchError(400, "not_a_file", "Blame needs a file, not a folder.");
  const repository = await repositoryFor(root);
  if (!repository) throw new WorkbenchError(409, "not_a_git_repository", "The workspace is not a Git repository.");
  const oid = query.revision === null ? null : await resolveRevision(root, query.revision);
  if (oid === null) {
    if (!target.exists) {
      throw new WorkbenchError(404, "not_found", "The file is not in the working tree. Pass a revision to blame a deleted file.");
    }
    const info = await fs.stat(path.join(root, target.relative));
    if (!info.isFile()) throw new WorkbenchError(400, "not_a_file", "Blame needs a regular file.");
    if (info.size > WORKBENCH_LIMITS.blameMaxFileBytes) {
      throw new WorkbenchError(413, "file_too_large", `The file is larger than ${WORKBENCH_LIMITS.blameMaxFileBytes} bytes.`,
        { size: info.size, limit: WORKBENCH_LIMITS.blameMaxFileBytes });
    }
    const { handle } = await openWorkspaceFile(scope, target.relative, WORKBENCH_LIMITS.blameMaxFileBytes);
    try {
      const head = Buffer.alloc(8000);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      if (head.subarray(0, bytesRead).includes(0)) throw new WorkbenchError(415, "binary_file", "Binary files have no line history.");
    } finally { await handle.close(); }
  }
  // Ask for one extra line to learn whether another page exists; -L clamps at the end of the file.
  const result = await runGit(root, ["blame", "--no-ext-diff", "--no-textconv", "--porcelain", "--no-progress", "-L", `${startLine},+${lineCount + 1}`,
    ...(oid ? [oid] : []), "--", target.relative], WORKBENCH_LIMITS.blameMaxOutputBytes);
  if (result.code !== 0 && !result.truncated) {
    const stderr = result.stderr;
    const short = /has only (\d+) lines?/.exec(stderr);
    if (short && Number(short[1]) === 0 && startLine === 1) {
      // An empty file has no lines to blame, which is not an error.
      return { path: target.relative, revision: oid, startLine, lines: [], commits: {}, nextStartLine: null, truncated: false, limits };
    }
    if (short) {
      throw new WorkbenchError(400, "invalid_parameter", "startLine is past the end of the file.",
        { parameter: "startLine", lineCount: Number(short[1]) });
    }
    if (/no such path/i.test(stderr)) {
      throw oid ? new WorkbenchError(404, "not_found", "The file does not exist at this revision.")
        : new WorkbenchError(409, "untracked_file", "The file is not tracked by Git yet.");
    }
    throw gitFailure(result);
  }
  const local = (repoPath: string) => repository.prefix && !repoPath.startsWith(repository.prefix) ? null
    : repoPath.slice(repository.prefix.length) || null;
  const lines: BlameLine[] = [];
  const commits: Record<string, BlameCommit> = {};
  const raw = result.stdout.toString("utf8").split("\n");
  let current: { oid: string; originalLine: number; finalLine: number } | undefined;
  let info: Record<string, string> = {};
  let filename: string | null = null;
  for (const row of raw) {
    if (!current) {
      const header = /^([0-9a-f]{40,64}) (\d+) (\d+)(?: \d+)?$/.exec(row);
      if (header) { current = { oid: header[1], originalLine: Number(header[2]), finalLine: Number(header[3]) }; info = {}; }
      continue;
    }
    if (!row.startsWith("\t")) {
      const space = row.indexOf(" ");
      const key = space < 0 ? row : row.slice(0, space);
      const value = space < 0 ? "" : row.slice(space + 1);
      if (key === "filename") filename = local(value);
      else info[key] = value;
      continue;
    }
    const content = row.slice(1);
    if (content.includes("\0")) throw new WorkbenchError(415, "binary_file", "Binary files have no line history.");
    const id = current.oid;
    if (!commits[id] && info.author !== undefined) {
      const person = (prefix: "author" | "committer") => ({
        name: info[prefix] ?? "", email: (info[`${prefix}-mail`] ?? "").replace(/^<|>$/g, ""),
        date: new Date(Number(info[`${prefix}-time`] ?? 0) * 1000).toISOString(), timezone: info[`${prefix}-tz`] ?? "+0000" });
      const previous = info.previous ? /^([0-9a-f]{40,64}) (.+)$/.exec(info.previous) : null;
      const previousPath = previous ? local(previous[2]) : null;
      commits[id] = { oid: id, author: person("author"), committer: person("committer"), summary: info.summary ?? "",
        boundary: "boundary" in info, previous: previous && previousPath ? { oid: previous[1], path: previousPath } : null };
    }
    lines.push({ line: current.finalLine, oid: id, originalLine: current.originalLine, originalPath: filename,
      uncommitted: ZERO_OID.test(id), content });
    current = undefined;
  }
  const more = lines.length > lineCount;
  const page = lines.slice(0, lineCount);
  const used = new Set(page.map(({ oid: id }) => id));
  for (const id of Object.keys(commits)) if (!used.has(id)) delete commits[id];
  const last = page.at(-1)?.line;
  return { path: target.relative, revision: oid, startLine, lines: page, commits,
    nextStartLine: (more || result.truncated) && last !== undefined ? last + 1 : null, truncated: result.truncated, limits };
}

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
