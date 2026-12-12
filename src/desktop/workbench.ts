// Read-only workbench backend: workspace files and Git status/diffs.
//
// Every function takes the workspace root and a deny predicate supplied by the
// desktop server (the sandbox deny list). Responses only ever contain
// workspace-relative paths with "/" separators. Nothing here writes to the
// workspace or the repository.
import { spawn } from "node:child_process";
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
  gitTimeoutMs: 10_000,
  /** Files returned by one status request. */
  gitStatusMaxFiles: 2000,
  /** Raw `git status` output read before the listing is truncated. */
  gitStatusMaxBytes: 4 * 1024 * 1024,
  /** Patch text returned by one diff request. */
  gitDiffMaxBytes: 512 * 1024,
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
  | "not_a_git_repository" | "git_unavailable" | "git_timeout" | "git_failed";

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

async function workspaceRoot(scope: WorkbenchScope): Promise<string> {
  try { return await fs.realpath(scope.workspace); }
  catch { throw new WorkbenchError(404, "not_found", "The workspace folder no longer exists."); }
}

/**
 * Resolve a normalized relative path to its real location, following
 * symlinks, and prove the requested path and the final target are both inside
 * the workspace and outside the deny list.
 */
async function resolveInside(root: string, relative: string, isDenied: PathDenied): Promise<string> {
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

/** Read a UTF-8 text file from the workspace. */
export async function workspaceFile(scope: WorkbenchScope, requestedPath: unknown): Promise<FileResponse> {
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
    if (opened !== undefined && (!isInside(root, opened) || scope.isDenied(opened))) {
      throw new WorkbenchError(403, "outside_workspace", "The path resolves outside the workspace.");
    }
    const limit = WORKBENCH_LIMITS.fileMaxBytes;
    if (info.size > limit) {
      throw new WorkbenchError(413, "file_too_large", `The file is larger than ${limit} bytes.`, { size: info.size, limit });
    }
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > limit) {
      throw new WorkbenchError(413, "file_too_large", `The file is larger than ${limit} bytes.`, { size: length, limit });
    }
    const bytes = buffer.subarray(0, length);
    let content: string;
    try {
      if (bytes.includes(0)) throw new Error("binary");
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new WorkbenchError(415, "binary_file", "Binary files cannot be shown in the viewer.", { size: length });
    }
    const name = relative.slice(relative.lastIndexOf("/") + 1);
    return { path: relative, name, size: length, modifiedAt: info.mtime.toISOString(), language: languageFor(name),
      encoding: "utf-8", ...lineInfo(content), content, limits: { maxBytes: limit } };
  } finally {
    await handle.close();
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
  "-c", "color.ui=false"];

/** Run git with an argument array (no shell), bounded in time and output. */
export function runGit(cwd: string, args: string[], maxBytes: number,
  timeoutMs: number = WORKBENCH_LIMITS.gitTimeoutMs): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...GIT_SAFETY, ...args], {
      cwd, env: gitEnvironment(), stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true,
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

function gitFailure(result: GitResult): WorkbenchError {
  // stderr can contain absolute paths, so only a classified message is returned.
  if (/dubious ownership/i.test(result.stderr)) {
    return new WorkbenchError(500, "git_failed",
      "Git refuses to read this repository because another user owns it (see git safe.directory).");
  }
  return new WorkbenchError(500, "git_failed", "Git could not read this repository.");
}

interface Repository { prefix: string }

/** Detect the repository containing the workspace; undefined if there is none. */
async function repositoryFor(root: string): Promise<Repository | undefined> {
  const result = await runGit(root, ["rev-parse", "--is-inside-work-tree", "--show-prefix"], 64 * 1024);
  if (result.code !== 0) {
    if (/not a git repository/i.test(result.stderr)) return undefined;
    throw gitFailure(result);
  }
  const [inside, prefix = ""] = result.stdout.toString("utf8").split("\n");
  if (inside.trim() !== "true") return undefined;
  return { prefix: prefix.trim() };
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

export interface GitStatusResponse {
  repository: boolean;
  branch: GitBranch | null;
  files: GitStatusEntry[];
  counts: { staged: number; unstaged: number; untracked: number; conflicted: number };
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

interface ParsedStatus { branch: GitBranch; files: GitStatusEntry[]; complete: boolean }

/** Parse `git status --porcelain=v2 -z --branch` output (paths relative to the repository root). */
export function parsePorcelainV2(output: string, prefix: string, truncated: boolean): ParsedStatus {
  const branch: GitBranch = { head: null, oid: null, upstream: null, ahead: null, behind: null };
  const files: GitStatusEntry[] = [];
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
  return { branch, files, complete };
}

async function runStatus(root: string, repository: Repository, pathspec: string, maxBytes: number) {
  const result = await runGit(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all",
    "--ignore-submodules=dirty", "--", pathspec], maxBytes);
  if (result.code !== 0 && !result.truncated) throw gitFailure(result);
  return { ...parsePorcelainV2(result.stdout.toString("utf8"), repository.prefix, result.truncated), truncated: result.truncated };
}

const zeroCounts = () => ({ staged: 0, unstaged: 0, untracked: 0, conflicted: 0 });

/** Changed, staged and untracked files under the workspace. */
export async function gitStatus(scope: WorkbenchScope): Promise<GitStatusResponse> {
  const root = await workspaceRoot(scope);
  const maxFiles = WORKBENCH_LIMITS.gitStatusMaxFiles;
  const repository = await repositoryFor(root);
  if (!repository) {
    return { repository: false, branch: null, files: [], counts: zeroCounts(), truncated: false, limits: { maxFiles } };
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
  return { repository: true, branch: status.branch, files, counts,
    truncated: !status.complete || visible.length > maxFiles, limits: { maxFiles } };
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
  if (status?.origPath && (gitSegment(status.origPath) || scope.isDenied(path.join(root, status.origPath)))) {
    status = { ...status, origPath: null };
  }
  if (!status && !exists) throw new WorkbenchError(404, "not_found", "The file does not exist and has no changes.");
  const maxBytes = WORKBENCH_LIMITS.gitDiffMaxBytes;
  const empty: GitDiffResponse = { path: relative, staged, status, binary: false, truncated: false,
    additions: 0, deletions: 0, patch: "", limits: { maxBytes } };
  if (!status || (staged && !status.staged) || (!staged && !status.unstaged && !status.untracked && !status.conflicted)) {
    return empty;
  }

  let result: GitResult;
  if (status.untracked) {
    if (staged) return empty;
    // An untracked file is not in the index; compare it with an empty file.
    // Exit code 1 means "differences found".
    result = await runGit(root, ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--",
      "/dev/null", relative], maxBytes);
    if (result.code !== 0 && result.code !== 1 && !result.truncated) throw gitFailure(result);
  } else {
    // Include a staged rename's source so the patch shows the rename.
    const pathspec = staged && status.origPath ? [status.origPath, relative] : [relative];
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
  return { path: relative, staged, status, binary, truncated: result.truncated, ...stats, patch, limits: { maxBytes } };
}
