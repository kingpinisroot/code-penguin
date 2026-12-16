// Read-only workbench backend: workspace files and Git status/diffs.
//
// Every function takes the workspace root and a deny predicate supplied by the
// desktop server (the sandbox deny list). Responses only ever contain
// workspace-relative paths with "/" separators. Nothing here writes to the
// workspace or the repository.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { readBoundedFile } from "../util/fsx.js";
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
  | "changeset_changed" | "too_many_streams" | "watch_unavailable";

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
export async function openWorkspaceFile(scope: WorkbenchScope, requestedPath: unknown, limit: number) {
  const relative = normalizeRelativePath(requestedPath, true);
  if (gitSegment(relative)) throw new WorkbenchError(403, "denied", "Git internals are not readable here.");
  const root = await workspaceRoot(scope);
  const real = await resolveInside(root, relative, scope.isDenied);
  if (gitSegment(toRelative(root, real))) throw new WorkbenchError(403, "denied", "Git internals are not readable here.");

  let handle: fs.FileHandle;
  try {
    // O_NOFOLLOW: the final component cannot be swapped for a symlink after
    // resolution. O_NONBLOCK: opening a FIFO cannot hang the server.
    handle = await fs.open(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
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
    encoding: "utf-8", ...lineInfo(content), content, limits: { maxBytes: limit } };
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
  return { path: relative, staged, status, ...diff, limits: { maxBytes } };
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
