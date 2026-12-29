// PENGUIN: Isolated read-only Git plumbing for the workbench (status, diff, changeset, log, blame).
//
// Nothing here writes to the repository; every invocation strips GIT_* env vars
// and ignores repository helper programs (filters, textconv, fsmonitor).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gitSettings as hostGitSettings, mayBeBare, THIS_FOLDER } from "../sandbox/host-git.js";
import { readBoundedFile } from "../util/fsx.js";
import {
  WORKBENCH_LIMITS,
  WorkbenchError,
  gitSegment,
  isInside,
  normalizeRelativePath,
  openWorkspaceFile,
  resolveInside,
  toRelative,
  workspaceRoot,
  type PathDenied,
  type WorkbenchScope,
} from "./workbench-fs.js";

// ---------------------------------------------------------------------------
// Git

interface GitResult { stdout: Buffer; stderr: string; code: number | null; truncated: boolean }

export function gitSettings(further?: Readonly<Record<string, string>>) {
  try { return hostGitSettings(further); }
  catch (error) {
    throw new WorkbenchError(503, "git_unavailable", error instanceof Error ? error.message : "Could not verify Git.");
  }
}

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
function spawnGit(cwd: string, args: string[], maxBytes: number, timeoutMs: number, extra?: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const { executable, env: settings } = gitSettings();
    const env = { ...gitEnvironment(), ...extra, ...settings };
    const child = spawn(executable, [...GIT_SAFETY, ...args], {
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
    const env = { GIT_DIR: dir, GIT_WORK_TREE: tree, GIT_INDEX_FILE: path.join(local, "index") };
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
    const ask = (env?: NodeJS.ProcessEnv) => spawnGit(root, ["rev-parse", "--absolute-git-dir"], 8192, WORKBENCH_LIMITS.gitTimeoutMs, env);
    let result = await ask();
    if (result.code !== 0 && mayBeBare(root)) result = await ask(THIS_FOLDER);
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

/** Files of one changeset page whose diffs are loaded at the same time; each takes a few short Git processes. */
const CHANGESET_PARALLEL_FILES = 4;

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
  const load = async (entry: GitStatusEntry): Promise<ChangesetFile> => ({
    entry,
    staged: entry.staged ? await entryDiff(root, entry, true, WORKBENCH_LIMITS.changesetMaxPatchBytes) : null,
    unstaged: entry.unstaged || entry.untracked || entry.conflicted
      ? await entryDiff(root, entry, false, WORKBENCH_LIMITS.changesetMaxPatchBytes) : null,
  });
  const files: ChangesetFile[] = [];
  let pageBytes = 0;
  let next = offset;
  const end = Math.min(status.files.length, offset + limit);
  const loading: Array<Promise<ChangesetFile>> = [];
  try {
    while (next < end) {
      while (loading.length < CHANGESET_PARALLEL_FILES && next + loading.length < end) {
        const file = load(status.files[next + loading.length]);
        file.catch(() => undefined); // A failure is reported below, when the files before it are done.
        loading.push(file);
      }
      const file = await loading.shift()!;
      const size = Buffer.byteLength(file.staged?.patch ?? "") + Buffer.byteLength(file.unstaged?.patch ?? "");
      // Always return at least one file so a page can make progress.
      if (files.length && pageBytes + size > WORKBENCH_LIMITS.changesetMaxPageBytes) break;
      pageBytes += size;
      files.push(file);
      next++;
    }
  } finally {
    // Files past the end of the page or after a failure: leave no Git process behind.
    await Promise.allSettled(loading);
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
