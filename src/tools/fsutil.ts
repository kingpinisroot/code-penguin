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

function assertWithin(workspace: string, resolved: string, original: string): void {
  if (resolved === workspace || resolved.startsWith(workspace + path.sep)) return;
  throw new PathSafetyError(
    `Path outside workspace: ${original} (resolved ${resolved}, workspace ${workspace})`,
  );
}

/**
 * Walk every component of `resolved` (relative to `workspace`) with `lstat`.
 * Any component that is a symlink is followed with `realpath`; if the real
 * target is not inside the workspace the whole path is rejected. This catches
 * both intermediate-directory symlink escapes and a final symlink whose target
 * lies outside the workspace, so it is safe to use before writes as well.
 */
async function assertNoSymlinkEscape(
  workspace: string,
  resolved: string,
  original: string,
): Promise<void> {
  const rel = path.relative(workspace, resolved);
  if (rel === "" || rel === ".") return;
  if (rel === ".." || rel.startsWith(`..${path.sep}`)) {
    // Should already be caught by assertWithin; kept as a defensive guard.
    throw new PathSafetyError(`Path outside workspace: ${original}`);
  }
  const parts = rel.split(path.sep);
  let cur = workspace;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch {
      // Component does not exist (yet): nothing to follow, path is safe so far.
      return;
    }
    if (!st.isSymbolicLink()) continue;
    const target = await fs.realpath(cur);
    assertWithin(workspace, target, original);
    // Continue the walk from the real target so chained symlinks are all
    // inspected rather than only the first hop.
    cur = target;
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
  assertWithin(wsReal, resolved, inputPath);
  await assertNoSymlinkEscape(wsReal, resolved, inputPath);
  return resolved;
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
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${filePath}`);
  let buf = await fs.readFile(filePath);
  let truncated = false;
  if (buf.length > maxBytes) {
    buf = buf.subarray(0, maxBytes);
    truncated = true;
  }
  let content = buf.toString("utf8");
  if (content.length > maxChars) {
    content = content.slice(0, maxChars);
    truncated = true;
  }
  return { content, truncated, sizeBytes: stat.size };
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
): Promise<WriteAtomicResult> {
  const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  if (data.length > MAX_WRITE_BYTES) {
    throw new Error(
      `Refusing to write ${data.length} bytes (limit ${MAX_WRITE_BYTES})`,
    );
  }
  const dir = path.dirname(filePath);
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.penguin-${process.pid}-${Date.now()}-${Math
      .random()
      .toString(36)
      .slice(2, 8)}.tmp`,
  );
  try {
    await fs.writeFile(tmp, data);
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
export type WorkspaceArg =
  | string
  | { workspace?: string; readOnly?: boolean }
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
