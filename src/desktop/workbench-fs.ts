// PENGUIN: Workbench workspace filesystem backend (path safety, tree, read/save, preview).
//
// Every function takes the workspace root and a deny predicate supplied by the
// desktop server (the sandbox deny list). Responses only ever contain
// workspace-relative paths with "/" separators.
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { IGNORE_DIRS } from "../tools/fsutil.js";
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

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function toRelative(root: string, target: string): string {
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
export const gitSegment = (relative: string) => relative.split("/").includes(".git");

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
