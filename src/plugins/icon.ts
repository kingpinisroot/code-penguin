// Plugin icon checks shared by the desktop icon endpoints. An icon is served
// only when it is a regular, singly linked file of at most 256 KiB inside its
// plugin directory, and its bytes are a PNG or a script-free SVG. Responses
// also carry a sandboxing CSP and nosniff (ICON_RESPONSE_HEADERS).
import fs from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import { readBoundedFile } from "../util/fsx.js";

export const MAX_ICON_BYTES = 256 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const ICON_RESPONSE_HEADERS = Object.freeze({
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "private, max-age=300",
});

export type IconKind = "png" | "svg";

/** The icon kind for a file name, from its extension. */
export function iconKind(file: string): IconKind | undefined {
  const lower = file.toLowerCase();
  return lower.endsWith(".png") ? "png" : lower.endsWith(".svg") ? "svg" : undefined;
}

export function iconContentType(kind: IconKind): string {
  return kind === "svg" ? "image/svg+xml" : "image/png";
}

/** PNG files begin with the exact 8-byte signature. */
export function isPngIcon(data: Buffer): boolean {
  return data.length > PNG_MAGIC.length && data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

/**
 * An SVG that is valid UTF-8, starts with `<svg` after an optional BOM,
 * whitespace, XML declaration and comments, and has no script, foreignObject,
 * event handler attribute or `javascript:` URL. Defense in depth: the endpoint
 * also sends a sandboxing CSP, and the renderer loads icons as images.
 */
export function isSafeSvgIcon(data: Buffer): boolean {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(data); }
  catch { return false; }
  let rest = text.replace(/^﻿/, "");
  for (;;) {
    const before = rest;
    rest = rest.replace(/^\s+/, "").replace(/^<\?xml[^>]*\?>/i, "").replace(/^<!--[\s\S]*?-->/, "");
    if (rest === before) break;
  }
  if (!/^<svg[\s>/]/i.test(rest)) return false;
  // Entities and processing instructions could hide active content or fetch stylesheets.
  if (/<!DOCTYPE|<!ENTITY|<\?\s*xml-stylesheet\b/i.test(text)) return false;
  if (/<\s*(?:[a-z0-9_-]+:)?(?:script|foreignObject|iframe|object|embed)\b|\bon[a-z]+\s*=|\b(?:javascript|vbscript|data)\s*:/i.test(text)) {
    return false;
  }
  if (/\b(?:(?:[a-z0-9_-]+:)?href|src)\s*=\s*(?:["']\s*)?(?:https?:|\/\/|data:|javascript:|vbscript:|&#)/i.test(text)) return false;
  if (/\burl\s*\(\s*["']?\s*(?:https?:|\/\/|data:|javascript:|vbscript:|&#)/i.test(text)) return false;
  return true;
}

export function isValidIcon(data: Buffer, kind: IconKind): boolean {
  return kind === "png" ? isPngIcon(data) : isSafeSvgIcon(data);
}

/**
 * Read a plugin-relative icon from `root`. Returns undefined unless the path
 * stays inside the root without symbolic links, names a regular, singly linked
 * PNG/SVG file of at most 256 KiB, and its content validates.
 */
export async function readPluginIcon(root: string, relative: string): Promise<{ data: Buffer; contentType: string } | undefined> {
  const kind = iconKind(relative);
  if (!kind || typeof relative !== "string" || !relative || relative.length > 512 || relative.includes("\0") ||
      relative.includes("\\") || path.posix.isAbsolute(relative) || relative.split("/").some((part) => !part || part === "." || part === "..")) {
    return undefined;
  }
  try {
    const realRoot = await fs.realpath(root);
    const file = path.join(realRoot, ...relative.split("/"));
    const info = await fs.lstat(file);
    if (!info.isFile() || info.nlink > 1 || info.size === 0 || info.size > MAX_ICON_BYTES) return undefined;
    if (await fs.realpath(file) !== file) return undefined;
    const { data } = await readBoundedFile(file, { strictPath: true, maxBytes: MAX_ICON_BYTES });
    return isValidIcon(data, kind) ? { data, contentType: iconContentType(kind) } : undefined;
  } catch {
    return undefined;
  }
}
