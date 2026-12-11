import path from "node:path";
import fs from "node:fs/promises";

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

function realpathOrSelf(target: string): Promise<string> {
  return fs
    .realpath(target)
    .catch(() => target);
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
  const wsReal = await realpathOrSelf(workspace);
  const resolved = path.resolve(wsReal, inputPath);
  const rel = path.relative(wsReal, resolved);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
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
  const wsReal = await realpathOrSelf(workspace);
  const requested = path.resolve(wsReal, inputPath);
  assertPathAllowed(requested, isPathDenied);
  const resolved = await realpathOrSelf(requested);
  assertPathAllowed(resolved, isPathDenied);
  return resolved;
}

export function isInsideWorkspace(workspace: string, absolute: string): boolean {
  const relative = path.relative(path.resolve(workspace), absolute);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Render a path relative to the workspace when inside it, absolute otherwise. */
export function displayToolPath(workspace: string, absolute: string): string {
  const relative = path.relative(path.resolve(workspace), absolute);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative)
    ? relative.split(path.sep).join("/")
    : absolute;
}

/** `mkdir -p` on the parent directory of `filePath`. */
export async function ensureParentDir(filePath: string): Promise<string> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export interface ReadCappedResult {
  content: string;
  truncated: boolean;
  sizeBytes: number;
  mode: number;
}

/**
 * Read a file, capping the returned text at `maxChars` characters.
 * Returns how much of the file was left unread via `truncated`.
 */
export async function readCapped(
  filePath: string,
  maxChars: number = MAX_READ_CHARS,
  maxBytes: number = Number.POSITIVE_INFINITY,
): Promise<ReadCappedResult> {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`Not a regular file: ${filePath}`);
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
    return { content, truncated, sizeBytes: stat.size, mode: stat.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

export interface WriteAtomicResult {
  bytes: number;
}

/**
 * Atomically write `content` to `filePath`: write a temp file in the same
 * directory then rename it over the destination, so readers never observe a
 * partial file and a crash cannot leave a truncated target behind.
 */
export async function writeAtomic(
  filePath: string,
  content: string | Buffer,
  mode?: number,
): Promise<WriteAtomicResult> {
  const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  if (data.length > MAX_WRITE_BYTES) {
    throw new Error(
      `Refusing to write ${data.length} bytes (limit ${MAX_WRITE_BYTES})`,
    );
  }
  if (mode === undefined) {
    const stat = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat?.isFile()) mode = stat.mode & 0o777;
  }
  const dir = path.dirname(filePath);
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.penguin-${process.pid}-${Date.now()}-${Math
      .random()
      .toString(36)
      .slice(2, 8)}.tmp`,
  );
  const handle = await fs.open(tmp, "wx", mode === undefined ? 0o666 : 0o600);
  try {
    try {
      await handle.writeFile(data);
      if (mode !== undefined) await handle.chmod(mode & 0o777);
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  return { bytes: data.length };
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
