import path from "node:path";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { realPath } from "../sandbox/path-bytes.js";
import { descriptorPath } from "../util/fsx.js";
import { isInside, relativeInside } from "../util/pathContainment.js";

/**
 * Shared safe-path + I/O helpers for the built-in file tools.
 *
 * Every helper treats `workspace` as a hard boundary: no tool may read or write
 * a path that resolves outside of it, whether that escape comes from a literal
 * `..` traversal, an absolute path pointing elsewhere, or a symlink that points
 * back out of the workspace.
 */

/** Directories that are never interesting to the agent and are always skipped. */
export const IGNORE_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  ".penguin",
]);

/** Hard cap for any content handed back to the model, in characters. */
export const MAX_OUTPUT = 200_000;

/** Hard cap for file sizes the tools will read, in characters. */
export const MAX_READ_CHARS = MAX_OUTPUT;

/** Absolute upper bound for anything written, in bytes. */
export const MAX_WRITE_BYTES = 10 * 1024 * 1024;

export class PathSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSafetyError";
  }
}

/** Node would open the name with U+FFFD instead, which can be another file. */
export function assertTextPath(target: string, input: string): void {
  if (!target.isWellFormed()) {
    throw new PathSafetyError(`File tools cannot use a path that is not valid UTF-8: ${JSON.stringify(input)}`);
  }
}

async function realpathOrSelf(target: string): Promise<string> {
  const real = await realPath(target).catch(() => target);
  assertTextPath(real, target);
  return real;
}

export interface TextEntry { name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }

/** The entries of a folder without those whose name is not valid UTF-8: a tool could neither show nor open them. */
export async function readTextEntries(directory: string): Promise<TextEntry[]> {
  assertTextPath(directory, directory);
  const entries = await fs.readdir(directory, { withFileTypes: true, encoding: "buffer" });
  return entries.filter(({ name }) => isUtf8(name)).map((entry) => ({ name: entry.name.toString(),
    isFile: () => entry.isFile(), isDirectory: () => entry.isDirectory(), isSymbolicLink: () => entry.isSymbolicLink() }));
}

/** Reject symlinks in existing components, including the final one. */
async function assertNoSymlinkEscape(
  workspace: string,
  resolved: string,
  original: string,
): Promise<void> {
  const rel = path.relative(workspace, resolved);
  if (rel === "" || rel === ".") return;
  let cur = workspace;
  const parts = rel.split(path.sep);
  for (let index = 0; index < parts.length; index++) {
    cur = path.join(cur, parts[index]);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (st.isSymbolicLink()) {
      // Tool paths never follow symlinks: a component anywhere in the chain
      // that is a symlink makes the path unsafe, whether it points inside the
      // workspace (alias) or outside it (escape). Aliases are rejected so a
      // symlink to a protected file cannot bypass deny rules by name.
      throw new PathSafetyError(
        `Symlink component rejected: ${original} (${cur} -> ${await fs.readlink(cur).catch(() => "?")})`,
      );
    }
  }
}

/**
 * Resolve `inputPath` against `workspace` and prove the result stays inside it.
 * Rejects `..` traversal, absolute paths outside the workspace, and symlink
 * escapes (intermediate and final). Throws descriptive errors.
 */
export async function resolveToolPath(
  workspace: string,
  inputPath: string,
): Promise<string> {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    throw new PathSafetyError("Path must be a non-empty string");
  }
  assertTextPath(inputPath, inputPath);
  const wsReal = await realpathOrSelf(workspace);
  const resolved = path.resolve(wsReal, inputPath);
  if (!isInside(wsReal, resolved)) {
    throw new PathSafetyError(`Path outside workspace: ${inputPath} (resolved ${resolved}, workspace ${wsReal})`);
  }
  await assertNoSymlinkEscape(wsReal, resolved, inputPath);
  return resolved;
}

/**
 * Resolve a path for a read-only operation. Reads may leave the workspace, but
 * the sandbox deny list still applies to both the requested path and its real
 * target, so a symlink cannot bypass a protected path by name.
 */
export async function resolveReadableToolPath(
  workspace: string,
  inputPath: string,
  isPathDenied?: PathDenyPredicate,
): Promise<string> {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    throw new PathSafetyError("Path must be a non-empty string");
  }
  assertTextPath(inputPath, inputPath);
  const wsReal = await realpathOrSelf(workspace);
  const requested = path.resolve(wsReal, inputPath);
  assertPathAllowed(requested, isPathDenied);
  const resolved = await realpathOrSelf(requested);
  assertPathAllowed(resolved, isPathDenied);
  return resolved;
}

/** Render a path relative to the workspace when inside it, absolute otherwise. */
export function displayToolPath(workspace: string, absolute: string): string {
  const relative = relativeInside(workspace, absolute);
  return relative ? relative.split(path.sep).join("/") : absolute;
}

/**
 * `mkdir -p` on the parent directory of `filePath`, which must already be a
 * real path (as resolveToolPath returns). Directories are created one at a
 * time and a component that became a symlink since validation is refused, so
 * the creation cannot be redirected outside the workspace.
 */
export async function ensureParentDir(filePath: string): Promise<string> {
  const dir = path.dirname(filePath);
  const missing: string[] = [];
  let existing = dir;
  for (;;) {
    const info = await fs.lstat(existing).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info) {
      if (info.isSymbolicLink()) throw new PathSafetyError(`Symlink component rejected: ${existing}`);
      if (!info.isDirectory()) throw new PathSafetyError(`Parent is not a directory: ${existing}`);
      break;
    }
    missing.push(existing);
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  if (await realPath(existing) !== existing) {
    throw new PathSafetyError(`Symlink component rejected: ${existing}`);
  }
  for (const directory of missing.reverse()) {
    await withParent(directory, target => fs.mkdir(target)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const info = await fs.lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new PathSafetyError(`Symlink component rejected: ${directory}`);
    }
  }
  return dir;
}

export type FileIdentity = { dev: number; ino: number };

export interface ReadCappedResult {
  identity: FileIdentity;
  content: string;
  truncated: boolean;
  sizeBytes: number;
  mode: number;
}

export interface ReadCappedOptions {
  /** Refuse a symlink in the final component (for files that will be rewritten). */
  noFollow?: boolean;
  /** Deny check applied to the real path of the opened file. */
  isPathDenied?: PathDenyPredicate;
}

/**
 * Read a file, capping the returned text at `maxChars` characters.
 * Returns how much of the file was left unread via `truncated`.
 *
 * The file is opened without blocking, so a FIFO or device cannot stall the
 * tool, and only regular files are read. The deny predicate is applied again
 * to the descriptor's real path, which closes the window between validating a
 * path and opening it.
 */
export async function readCapped(
  filePath: string,
  maxChars: number = MAX_READ_CHARS,
  maxBytes: number = Number.POSITIVE_INFINITY,
  options: ReadCappedOptions = {},
): Promise<ReadCappedResult> {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (options.noFollow ? constants.O_NOFOLLOW : 0);
  const handle = await fs.open(filePath, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP" && options.noFollow) throw new PathSafetyError(`Symlink component rejected: ${filePath}`);
    throw error;
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`Not a regular file: ${filePath}`);
    if (options.isPathDenied || options.noFollow) {
      const real = await descriptorPath(handle.fd);
      if (options.noFollow && (real ?? await realPath(filePath)) !== path.resolve(filePath)) throw new PathSafetyError("File moved since validation");
      if (stat.nlink !== 1) throw new PathSafetyError("Access denied to multiply linked file");
      if (real) assertPathAllowed(real, options.isPathDenied);
    }
    // Do not fs.readFile() an arbitrarily large file only to slice it. Cap the
    // allocation, leaving four bytes per requested character for UTF-8.
    const allocation = Math.max(
      0,
      Math.min(stat.size, maxBytes, Math.max(0, maxChars) * 4 + 4),
    );
    const buf = Buffer.allocUnsafe(allocation);
    let bytesRead = 0;
    while (bytesRead < allocation) {
      const { bytesRead: n } = await handle.read(
        buf,
        bytesRead,
        allocation - bytesRead,
        bytesRead,
      );
      if (n === 0) break;
      bytesRead += n;
    }
    const after = await handle.stat();
    let content = buf.subarray(0, bytesRead).toString("utf8");
    const truncated = after.size > bytesRead || content.length > maxChars;
    if (content.length > maxChars) content = content.slice(0, maxChars);
    return { identity: { dev: stat.dev, ino: stat.ino }, content, truncated, sizeBytes: stat.size, mode: stat.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

// Keep the verified directory open across the mutation. On Linux, subsequent
// lookups through its descriptor cannot follow a substituted parent symlink.
export async function withParent<T>(file: string, operation: (target: string) => Promise<T>): Promise<T> {
  const parent = path.dirname(file);
  const moved = () => new PathSafetyError(`Write target moved outside its validated directory: ${file}`);
  if (process.platform !== "linux") {
    if (await realPath(parent) !== parent) throw moved();
    return operation(file);
  }
  const dir = await fs.open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOTDIR" || error.code === "ELOOP") throw moved();
      throw error;
    });
  try {
    if (await descriptorPath(dir.fd) !== parent) throw moved();
    return await operation(`/proc/self/fd/${dir.fd}/${path.basename(file)}`);
  } finally { await dir.close(); }
}

async function verifyEntry(target: string, expected: FileIdentity) {
  const stat = await fs.lstat(target);
  if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino) {
    throw new PathSafetyError("File changed since validation");
  }
}

export function unlinkVerified(file: string, expected: FileIdentity) {
  return withParent(file, async target => {
    await verifyEntry(target, expected);
    await fs.unlink(target);
  });
}

export interface WriteAtomicResult {
  bytes: number;
  identity: FileIdentity;
}

/** Publish a complete file. Linking, unlike renaming, atomically refuses
 * an occupied destination even when it appeared after patch validation. */
export async function writeAtomic(filePath: string, content: string | Buffer, mode?: number,
  expected?: FileIdentity | "absent"): Promise<WriteAtomicResult> {
  const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  if (data.length > MAX_WRITE_BYTES) throw new Error(`Refusing to write ${data.length} bytes (limit ${MAX_WRITE_BYTES})`);
  return withParent(filePath, async target => {
    if (mode === undefined && expected !== "absent") {
      const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (stat?.isSymbolicLink()) throw new PathSafetyError("Symlink component rejected");
      if (stat?.isFile()) mode = stat.mode & 0o777;
    }
    const tmp = path.join(path.dirname(target), `.penguin-${randomUUID()}.tmp`);
    const handle = await fs.open(tmp, "wx", mode === undefined ? 0o666 : 0o600);
    let cleanup = true;
    try {
      const { dev, ino } = await handle.stat();
      const identity = { dev, ino };
      await handle.writeFile(data);
      if (mode !== undefined) await handle.chmod(mode & 0o777);
      const real = await descriptorPath(handle.fd);
      if (real && real !== path.join(path.dirname(filePath), path.basename(tmp))) {
        throw new PathSafetyError("Temporary file moved since validation");
      }
      await verifyEntry(tmp, identity);
      if (expected === "absent") await fs.link(tmp, target);
      else {
        if (expected) await verifyEntry(target, expected);
        await fs.rename(tmp, target);
        cleanup = false;
      }
      return { bytes: data.length, identity };
    } finally {
      if (cleanup) await fs.unlink(tmp).catch(() => {});
      await handle.close();
    }
  });
}

/** True when `name` is a directory the tools should skip entirely. */
export function isIgnoredDir(name: string): boolean {
  return IGNORE_DIRS.has(name);
}

/**
 * Tool entry points accept either an explicit `workspace` string or a
 * `ToolContext` (whose `workspace` defaults to `process.cwd()`).
 */
export type PathDenyPredicate = (absolutePath: string) => boolean;

export type WorkspaceArg =
  | string
  | {
      workspace?: string;
      readOnly?: boolean;
      isPathDenied?: PathDenyPredicate;
      sandbox?: import("../sandbox/manager.js").SandboxManager;
      env?: NodeJS.ProcessEnv;
      signal?: AbortSignal;
    }
  | undefined;

export function resolveWorkspace(arg: WorkspaceArg): string {
  if (typeof arg === "string") return arg;
  if (arg && typeof arg === "object" && typeof arg.workspace === "string") {
    return arg.workspace;
  }
  return process.cwd();
}

/** True when the caller explicitly requested a read-only tool context. */
export function isReadOnly(arg: WorkspaceArg): boolean {
  return typeof arg === "object" && arg !== null && arg.readOnly === true;
}

/**
 * Extract the sandbox deny predicate from a tool context, if one was supplied.
 * Tools without a predicate keep their previous behavior (core still validates
 * the primary path, but recursive traversal cannot filter denies).
 */
export function getPathDenyPredicate(
  arg: WorkspaceArg,
): PathDenyPredicate | undefined {
  if (typeof arg !== "object" || arg === null) return undefined;
  if (typeof arg.isPathDenied === "function") {
    return (absolutePath: string) => arg.isPathDenied!(absolutePath);
  }
  // Fall back to the sandbox policy so a tool invoked directly still enforces
  // deny paths and file-type checks.
  if (arg.sandbox) return (absolutePath: string) => arg.sandbox!.isToolPathDenied(absolutePath);
  return undefined;
}

/** Throw a PathSafetyError when a resolved path is protected by the sandbox. */
export function assertPathAllowed(
  resolved: string,
  isPathDenied?: PathDenyPredicate,
): void {
  if (isPathDenied?.(resolved)) {
    throw new PathSafetyError(`Sandbox: access denied to protected path: ${resolved}`);
  }
}

/**
 * Resolve a tool path inside the workspace and reject sandbox-denied targets.
 * This is the single enforcement point for tools that recurse or write to
 * multiple paths (grep/glob/listFiles/applyPatch).
 */
export async function resolveAllowedToolPath(
  workspace: string,
  inputPath: string,
  isPathDenied?: PathDenyPredicate,
): Promise<string> {
  const resolved = await resolveToolPath(workspace, inputPath);
  assertPathAllowed(resolved, isPathDenied);
  return resolved;
}
