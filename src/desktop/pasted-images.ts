import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Images pasted into the composer (clipboard screenshots). The Electron main
 * process or POST /api/attachments/pasted-image writes each one as a new file
 * in one private directory; the message then attaches it like any other file.
 *
 * The directory lives in the user cache, not in PENGUIN_HOME or ~/.config:
 * those are on the sandbox deny list, and denied attachments never reach the
 * model.
 *
 * A stored image is writable (0600) until a message or conversation takes it,
 * then read-only (0400). That mode is the record of "in use": it survives a
 * restart, protects the file from discard and earns it the longer retention.
 */
export const PASTED_IMAGE_LIMITS = Object.freeze({
  /** Largest stored image. Images over 5 MiB stay attached but are not sent to the model inline. */
  maxBytes: 10 * 1024 * 1024,
  /** Largest PNG (width × height); covers a 6K screen. */
  maxPixels: 24_000_000,
  /** Kept this long once attached to a message or conversation. */
  retentionMs: 14 * 24 * 60 * 60 * 1000,
  /** Kept this long while no message has used it. */
  unusedRetentionMs: 3 * 24 * 60 * 60 * 1000,
  maxFiles: 200,
  maxTotalBytes: 500 * 1024 * 1024,
  /** POST /api/attachments/pasted-image requests per process and minute: two full messages of 16. */
  requestsPerMinute: 32,
});

const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" } as const;
export type PastedImageType = keyof typeof EXTENSIONS;
const STORED_NAME = /^pasted-\d{8}-\d{6}-[a-f0-9]{12}\.(png|jpg|gif|webp)$/;

export class PastedImageError extends Error {
  constructor(readonly code: "empty" | "too_large" | "unsupported_type" | "invalid" | "storage", message: string) {
    super(message);
  }
}

/** The image type from the file signature, or undefined. */
export function pastedImageType(bytes: Uint8Array): PastedImageType | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 12) return undefined;
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6))) return "image/gif";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}

/** Width and height from a PNG header, without decoding the image; undefined for other data. */
export function pngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 24 || pastedImageType(buffer) !== "image/png" || buffer.toString("ascii", 12, 16) !== "IHDR") return undefined;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

const requestTimes: number[] = [];

/** Count one paste request against the per-process limit; false when the last minute is used up. */
export function takePastedImageRequest(now = performance.now()): boolean {
  while (requestTimes.length && now - requestTimes[0] >= 60_000) requestTimes.shift();
  if (requestTimes.length >= PASTED_IMAGE_LIMITS.requestsPerMinute) return false;
  requestTimes.push(now);
  return true;
}

/** `$XDG_CACHE_HOME/code-penguin/pasted-images`, else `~/.cache/code-penguin/pasted-images`. */
export function pastedImageDirectory(env: Record<string, string | undefined> = process.env): string {
  const cache = env.XDG_CACHE_HOME && path.isAbsolute(env.XDG_CACHE_HOME)
    ? env.XDG_CACHE_HOME : path.join(env.HOME || homedir(), ".cache");
  return path.resolve(cache, "code-penguin", "pasted-images");
}

/** Create the directory (0700) and return its real path; refuses a symlink or another user's directory. */
async function ensureDirectory(directory: string): Promise<string> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory()) throw new Error("not a directory");
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("foreign owner");
    return await realpath(directory);
  } catch {
    throw new PastedImageError("storage", "Pasted images cannot be stored right now.");
  }
}

/** Decode `data:image/<png|jpeg|gif|webp>;base64,...`; the declared type must match the bytes. */
export function decodeImageDataUrl(value: unknown): { bytes: Buffer; mimeType: PastedImageType } {
  if (typeof value !== "string") throw new PastedImageError("invalid", "Paste an image.");
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]*={0,2})$/.exec(value);
  if (!match) throw new PastedImageError("unsupported_type", "Paste a PNG, JPEG, GIF or WebP image.");
  if (match[2].length > Math.ceil(PASTED_IMAGE_LIMITS.maxBytes / 3) * 4) {
    throw new PastedImageError("too_large", "Pasted images can be up to 10 MiB.");
  }
  const bytes = Buffer.from(match[2], "base64");
  if (!bytes.length) throw new PastedImageError("empty", "The pasted image is empty.");
  if (pastedImageType(bytes) !== match[1]) throw new PastedImageError("unsupported_type", "The pasted data is not a valid image.");
  return { bytes, mimeType: match[1] as PastedImageType };
}

const pad = (value: number) => String(value).padStart(2, "0");

export interface PastedImage {
  /** Absolute real path of the stored file. */
  path: string;
  /** Display name, e.g. "Pasted image 2026-12-17 14.03.22.png". */
  name: string;
  kind: "file";
  size: number;
  mimeType: PastedImageType;
}

/** Store one pasted image as a new private file (0600, never overwriting). */
export async function savePastedImage(bytes: Uint8Array, options: { directory?: string; now?: Date } = {}): Promise<PastedImage> {
  if (!bytes.byteLength) throw new PastedImageError("empty", "The clipboard has no image.");
  if (bytes.byteLength > PASTED_IMAGE_LIMITS.maxBytes) throw new PastedImageError("too_large", "Pasted images can be up to 10 MiB.");
  const mimeType = pastedImageType(bytes);
  if (!mimeType) throw new PastedImageError("unsupported_type", "Paste a PNG, JPEG, GIF or WebP image.");
  const dimensions = pngDimensions(bytes);
  if (dimensions && dimensions.width * dimensions.height > PASTED_IMAGE_LIMITS.maxPixels) {
    throw new PastedImageError("too_large", "Pasted images can be up to 24 megapixels.");
  }
  const directory = await ensureDirectory(options.directory ?? pastedImageDirectory());
  const now = options.now ?? new Date();
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const extension = EXTENSIONS[mimeType];
  const file = path.join(directory, `pasted-${stamp}-${randomBytes(6).toString("hex")}.${extension}`);
  try {
    const handle = await open(file, "wx", 0o600);
    try { await handle.writeFile(bytes); }
    finally { await handle.close(); }
  } catch {
    await unlink(file).catch(() => undefined);
    throw new PastedImageError("storage", "Pasted images cannot be stored right now.");
  }
  await prunePastedImages({ directory, now: now.getTime(), keep: file }).catch(() => undefined);
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
  return { path: file, name: `Pasted image ${day} ${time}.${extension}`, kind: "file", size: bytes.byteLength, mimeType };
}

/**
 * Check a resolved (real) attachment path. Returns false outside the pasted
 * image directory; inside it, only a stored image file of the allowed size and
 * type passes, and anything else throws.
 */
export async function checkPastedImagePath(resolved: string, directory = pastedImageDirectory()): Promise<boolean> {
  const root = await realpath(directory).catch(() => undefined);
  if (!root) return false;
  const relative = path.relative(root, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
  if (!STORED_NAME.test(relative)) throw new PastedImageError("invalid", "This pasted image is no longer available.");
  const info = await stat(resolved).catch(() => undefined);
  if (!info?.isFile() || info.size > PASTED_IMAGE_LIMITS.maxBytes) {
    throw new PastedImageError("invalid", "This pasted image is no longer available.");
  }
  const handle = await open(resolved, "r");
  try {
    const signature = Buffer.alloc(12);
    await handle.read(signature, 0, 12, 0);
    if (!pastedImageType(signature)) throw new PastedImageError("invalid", "This pasted image is not a valid image.");
  } finally { await handle.close(); }
  return true;
}

/** The stored image `file` names directly inside the directory, or undefined. Never follows a symlink. */
async function storedImage(file: unknown, directory: string) {
  if (typeof file !== "string" || !path.isAbsolute(file) || file.length > 1024) return undefined;
  const root = await realpath(directory).catch(() => undefined);
  if (!root || path.dirname(file) !== root || !STORED_NAME.test(path.basename(file))) return undefined;
  const info = await lstat(file).catch(() => undefined);
  return info?.isFile() ? { file, info } : undefined;
}

const inUse = (info: { mode: number }) => (info.mode & 0o200) === 0;

/** Record that a message or conversation uses these files; other paths are ignored. Never throws. */
export async function markPastedImagesUsed(files: string[], directory = pastedImageDirectory()): Promise<void> {
  await Promise.all(files.map(async (item) => {
    const stored = await storedImage(item, directory);
    if (!stored || inUse(stored.info)) return;
    const handle = await open(stored.file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
    await handle?.chmod(0o400).catch(() => undefined);
    await handle?.close().catch(() => undefined);
  }));
}

/** Delete one stored image no message has used. Used images and paths outside the directory are left alone. */
export async function discardPastedImage(file: unknown, directory = pastedImageDirectory()): Promise<boolean> {
  const stored = await storedImage(file, directory);
  if (!stored || inUse(stored.info)) return false;
  await unlink(stored.file).catch(() => undefined);
  return true;
}

/**
 * Remove stored images past their retention, then the oldest beyond `maxFiles`
 * or `maxTotalBytes`. `keep` always stays and counts first. Returns the count removed.
 */
export async function prunePastedImages(options: { directory?: string; now?: number; keep?: string } = {}): Promise<number> {
  const root = await realpath(options.directory ?? pastedImageDirectory()).catch(() => undefined);
  if (!root) return 0;
  const now = options.now ?? Date.now();
  const files: Array<{ file: string; modified: number; size: number; retention: number }> = [];
  for (const name of await readdir(root)) {
    if (!STORED_NAME.test(name)) continue;
    const file = path.join(root, name);
    const info = await lstat(file).catch(() => undefined);
    if (info?.isFile()) {
      files.push({ file, modified: info.mtimeMs, size: info.size,
        retention: inUse(info) ? PASTED_IMAGE_LIMITS.retentionMs : PASTED_IMAGE_LIMITS.unusedRetentionMs });
    }
  }
  files.sort((a, b) => b.modified - a.modified);
  const kept = files.find(({ file }) => file === options.keep);
  let count = kept ? 1 : 0;
  let bytes = kept?.size ?? 0;
  let removed = 0;
  for (const entry of files) {
    if (entry === kept) continue;
    if (now - entry.modified <= entry.retention) {
      // Both totals only grow, so once one is over its cap every older file goes too.
      count++;
      bytes += entry.size;
      if (count <= PASTED_IMAGE_LIMITS.maxFiles && bytes <= PASTED_IMAGE_LIMITS.maxTotalBytes) continue;
    }
    await unlink(entry.file).then(() => removed++, () => undefined);
  }
  return removed;
}
