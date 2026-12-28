// PENGUIN: small filesystem helpers built on node:fs/promises.
import { access, mkdir, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { readLink } from "../sandbox/path-bytes.js";

export async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export const DEFAULT_MAX_TEXT_BYTES = 8 * 1024 * 1024;

export type BoundedReadOptions = {
  /** Largest file accepted, in bytes. */
  maxBytes?: number;
  /** Follow a symlink in the final path component. Defaults to false. */
  followSymlinks?: boolean;
  /** Require a single link and the exact validated pathname at open. */
  strictPath?: boolean;
  /** Return the first `maxBytes` of a larger file instead of failing. */
  truncate?: boolean;
  /** Rejects the file by its real path after opening, closing check/use races. */
  verify?: (realPath: string) => void;
};

export type BoundedReadResult = { data: Buffer; size: number; truncated: boolean; mode: number };

export class UnsafeFileError extends Error {
  constructor(message: string, readonly code: "not_regular" | "too_large" | "symlink" | "denied") {
    super(message);
    this.name = "UnsafeFileError";
  }
}

/**
 * Read a file that untrusted input can influence. The file is opened without
 * blocking (a FIFO cannot stall the reader), must be a regular file, and is
 * read only up to a fixed bound. Without `followSymlinks` a final symlink is
 * refused by the kernel (O_NOFOLLOW). `verify` sees the real path of the open
 * descriptor, so a component swapped after validation is still caught.
 */
export async function readBoundedFile(p: string, options: BoundedReadOptions = {}): Promise<BoundedReadResult> {
  const maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_MAX_TEXT_BYTES);
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | (options.followSymlinks ? 0 : constants.O_NOFOLLOW);
  const handle = await open(p, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP" && !options.followSymlinks) throw new UnsafeFileError(`Refusing to follow a symlink: ${p}`, "symlink");
    throw error;
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new UnsafeFileError(`Not a regular file: ${p}`, "not_regular");
    if (options.verify || options.strictPath) {
      const real = await descriptorPath(handle.fd);
      if (options.strictPath && (stat.nlink !== 1 || (real ?? await pathForHandle(p, stat)) !== path.resolve(p))) {
        throw new UnsafeFileError("File changed since validation or has multiple links.", "denied");
      }
      if (real) options.verify?.(real);
    }
    if (stat.size > maxBytes && !options.truncate) {
      throw new UnsafeFileError(`File exceeds ${maxBytes} bytes: ${p}`, "too_large");
    }
    // Read one byte past the bound to notice a file that grew after fstat.
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, maxBytes) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const truncated = length > maxBytes;
    if (truncated && !options.truncate) throw new UnsafeFileError(`File exceeds ${maxBytes} bytes: ${p}`, "too_large");
    return { data: buffer.subarray(0, Math.min(length, maxBytes)), size: stat.size, truncated, mode: stat.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

async function pathForHandle(file: string, expected: { dev: number; ino: number }) {
  const resolved = await realpath(file);
  const current = await stat(resolved);
  return current.dev === expected.dev && current.ino === expected.ino ? resolved : undefined;
}

/** Bounded UTF-8 read of an untrusted regular file; see readBoundedFile. */
export async function readTextFile(p: string, options: BoundedReadOptions = {}): Promise<string> {
  return (await readBoundedFile(p, options)).data.toString("utf8");
}

/** Real path of an open descriptor where the platform exposes one (Linux /proc), encoded as in `pathText`. */
export async function descriptorPath(fd: number): Promise<string | undefined> {
  if (process.platform !== "linux") return undefined;
  const target = await readLink(`/proc/self/fd/${fd}`);
  // Unlinked files and anonymous descriptors are not paths.
  if (!target.startsWith("/") || target.endsWith(" (deleted)")) {
    throw new UnsafeFileError("Cannot verify the opened file.", "denied");
  }
  return target;
}

export async function ensureDir(p: string): Promise<void> {
  await mkdir(p, { recursive: true });
}
