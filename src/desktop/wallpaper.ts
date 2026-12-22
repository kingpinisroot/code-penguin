// Wallpaper: one background image behind the desktop window, with dim and blur.
//
// The image comes from a data: URL, a T3 theme file or a CSS file. Only the first embedded PNG, JPEG,
// WebP, GIF or AVIF image is taken; the CSS around it is never applied. The type is read from the
// image's own bytes (SVG and everything else is refused), and the file is served back with that type
// and nosniff. See .local/planning/0.6.0-stage-c-contract.md (section 5).
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { RequestError } from "./request.js";

export const WALLPAPER_LIMITS = Object.freeze({
  /** The text sent to PUT /api/wallpaper. */
  inputBytes: 16 * 1024 * 1024,
  imageBytes: 10 * 1024 * 1024,
  dim: 90,
  blur: 40,
});

export type WallpaperType = "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/avif";

export interface WallpaperState {
  enabled: boolean;
  /** Percent of black over the image, 0–90. */
  dim: number;
  /** Blur radius in px, 0–40. */
  blur: number;
  type: WallpaperType;
  bytes: number;
  /** Changes with the image: the renderer's cache key. */
  version: string;
}

// Some JSON writers escape "/" as "\/", also in "image/png".
const DATA_URL = /data:image\\?\/(?:png|jpe?g|webp|gif|avif);base64,/i;

/** Read the image type from its first bytes; undefined for anything else (SVG included). */
export function sniffImage(bytes: Buffer): WallpaperType | undefined {
  const ascii = (start: number, end: number) => bytes.subarray(start, end).toString("latin1");
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 12 && ascii(4, 8) === "ftyp") {
    // The major brand, or a compatible brand of the ftyp box (HEIF-style files use "mif1" first).
    const boxEnd = Math.min(bytes.readUInt32BE(0), bytes.length, 256);
    for (let offset = 8; offset + 4 <= boxEnd; offset += 4) {
      if (offset !== 12 && /^avi[fs]$/.test(ascii(offset, offset + 4))) return "image/avif";
    }
  }
  return undefined;
}

/**
 * The first embedded image of a data: URL, a theme's JSON text or a CSS file. JSON may escape "/" as "\/", and
 * CSS may break a long URL with a backslash and a newline, so backslashes and white space inside the base64 are dropped.
 */
export function extractWallpaper(input: string): { type: WallpaperType; image: Buffer } {
  const match = DATA_URL.exec(input);
  if (!match) throw new RequestError(400, "No embedded PNG, JPEG, WebP, GIF or AVIF image found.", "no_image");
  const start = match.index + match[0].length;
  const base64 = /^[A-Za-z0-9+/=\s\\]*/.exec(input.slice(start, start + Math.ceil(WALLPAPER_LIMITS.imageBytes * 4 / 3) + 1024 * 1024))![0]
    .replace(/[\s\\]+/g, "");
  if (base64.length > Math.ceil(WALLPAPER_LIMITS.imageBytes / 3) * 4) {
    throw new RequestError(413, `The image is larger than ${WALLPAPER_LIMITS.imageBytes / 1024 / 1024} MiB.`, "too_large");
  }
  const image = Buffer.from(base64, "base64");
  if (image.length > WALLPAPER_LIMITS.imageBytes) {
    throw new RequestError(413, `The image is larger than ${WALLPAPER_LIMITS.imageBytes / 1024 / 1024} MiB.`, "too_large");
  }
  const type = sniffImage(image);
  if (!type) throw new RequestError(415, "Only PNG, JPEG, WebP, GIF and AVIF images can be a wallpaper.", "unsupported_image");
  return { type, image };
}

function bounded(value: unknown, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
    throw new RequestError(400, `${name} must be a number from 0 to ${max}.`, "invalid_parameter", { parameter: name });
  }
  return Math.round(value);
}

/** The wallpaper in PENGUIN_HOME/wallpaper: `image` plus `wallpaper.json`. Writes replace files atomically. */
export class WallpaperStore {
  private readonly folder: string;
  constructor(penguinHome: string) { this.folder = path.join(penguinHome, "wallpaper"); }

  private async write(name: string, data: string | Buffer) {
    await fs.mkdir(this.folder, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.folder, `.${name}.${randomUUID()}`);
    await fs.writeFile(temporary, data, { mode: 0o600 });
    await fs.rename(temporary, path.join(this.folder, name));
  }

  async get(): Promise<WallpaperState | null> {
    const raw = await fs.readFile(path.join(this.folder, "wallpaper.json"), "utf8").catch(() => undefined);
    if (!raw) return null;
    try {
      const state = JSON.parse(raw) as WallpaperState;
      return typeof state.version === "string" && typeof state.type === "string" ? state : null;
    } catch { return null; }
  }

  /** The image bytes and their type, or undefined. The stored type is checked against the bytes again. */
  async image(): Promise<{ type: WallpaperType; image: Buffer } | undefined> {
    const state = await this.get();
    if (!state) return undefined;
    const file = path.join(this.folder, "image");
    const info = await fs.lstat(file).catch(() => undefined);
    if (!info?.isFile() || info.size > WALLPAPER_LIMITS.imageBytes) return undefined;
    // A wallpaper removed meanwhile is simply gone.
    const image = await fs.readFile(file).catch(() => undefined);
    if (!image) return undefined;
    const type = sniffImage(image);
    return type && type === state.type ? { type, image } : undefined;
  }

  async set(input: unknown): Promise<WallpaperState> {
    if (typeof input !== "string" || !input) throw new RequestError(400, "Send the image or theme file as text.", "invalid_parameter", { parameter: "input" });
    const { type, image } = extractWallpaper(input);
    const previous = await this.get();
    const state: WallpaperState = { enabled: true, dim: previous?.dim ?? 40, blur: previous?.blur ?? 0, type, bytes: image.length,
      version: createHash("sha256").update(image).digest("hex").slice(0, 16) };
    await this.write("image", image);
    await this.write("wallpaper.json", JSON.stringify(state));
    return state;
  }

  async update(input: Record<string, unknown>): Promise<WallpaperState> {
    const state = await this.get();
    if (!state) throw new RequestError(404, "Choose a wallpaper image first.", "not_found");
    const next = { ...state };
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== "boolean") throw new RequestError(400, "enabled must be true or false.", "invalid_parameter", { parameter: "enabled" });
      next.enabled = input.enabled;
    }
    if (input.dim !== undefined) next.dim = bounded(input.dim, WALLPAPER_LIMITS.dim, "dim");
    if (input.blur !== undefined) next.blur = bounded(input.blur, WALLPAPER_LIMITS.blur, "blur");
    await this.write("wallpaper.json", JSON.stringify(next));
    return next;
  }

  async remove(): Promise<void> {
    await fs.rm(this.folder, { recursive: true, force: true });
  }
}
