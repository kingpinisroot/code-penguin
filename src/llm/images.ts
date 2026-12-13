import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import type { SourceReference } from "../sources.js";
import type { ChatMessage } from "./provider.js";

const maxImageBytes = 5 * 1024 * 1024;
const maxRequestBytes = 20 * 1024 * 1024;

function imageType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
}

export async function readAttachedImage(source: Pick<SourceReference, "kind" | "path">, limit = maxImageBytes) {
  if (source.kind !== "file") return;
  try {
    if (await realpath(source.path) !== source.path) return;
    const file = await open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size < 12 || info.size > Math.min(limit, maxImageBytes)) return;
      const signature = Buffer.alloc(12);
      if ((await file.read(signature, 0, signature.length, 0)).bytesRead !== signature.length) return;
      const mimeType = imageType(signature);
      if (!mimeType) return;
      const bytes = Buffer.alloc(info.size);
      if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) return;
      return { mimeType, bytes };
    } finally { await file.close(); }
  } catch {
    // Moved or unreadable local files remain identified in the conversation.
    return undefined;
  }
}

export async function attachedImages(messages: ChatMessage[]) {
  const result = new Map<ChatMessage, Array<{ mimeType: string; base64: string }>>();
  let bytesLeft = maxRequestBytes;
  // Give the current turn priority when the history exceeds the request budget.
  for (const message of [...messages].reverse()) {
    if (message.role !== "user" || !message.attachments?.length) continue;
    const images = [];
    for (const source of message.attachments) {
      const image = await readAttachedImage(source, bytesLeft);
      if (!image) continue;
      bytesLeft -= image.bytes.length;
      images.push({ mimeType: image.mimeType, base64: image.bytes.toString("base64") });
    }
    if (images.length) result.set(message, images);
  }
  return result;
}

/** An image produced during a run, such as a browser screenshot attached to a tool result. */
export interface InlineImage {
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  /** Base64 encoded. */
  data: string;
}

// Kept beside the message, not on it: JSON copies of the conversation (token
// estimates, hooks, transcripts) never see the bytes, and nothing persists them.
const inline = new WeakMap<ChatMessage, readonly InlineImage[]>();
const maxInlineBytes = 8 * 1024 * 1024;
/** Newest inline images sent with each request; older ones stay represented by their tool result text. */
export const INLINE_IMAGES_IN_CONTEXT = 3;

/** Attach images to a tool message for the rest of this run. */
export function attachInlineImages(message: ChatMessage, images: readonly InlineImage[]): void {
  if (images.length) inline.set(message, Object.freeze([...images]));
}

export function inlineImagesOf(message: ChatMessage): readonly InlineImage[] {
  return inline.get(message) ?? [];
}

/**
 * Inline images to send with a request: only the newest `keep` images within
 * the byte budget. Older images stay represented by their tool result text.
 */
export function inlineImages(messages: readonly ChatMessage[], keep = INLINE_IMAGES_IN_CONTEXT) {
  const result = new Map<ChatMessage, Array<{ mimeType: string; base64: string }>>();
  let left = keep;
  let bytes = maxInlineBytes;
  for (const message of [...messages].reverse()) {
    if (left <= 0) break;
    const images = inline.get(message);
    if (!images?.length) continue;
    const kept: Array<{ mimeType: string; base64: string }> = [];
    for (const image of [...images].reverse()) {
      if (left <= 0 || image.data.length > bytes) continue;
      left--;
      bytes -= image.data.length;
      kept.unshift({ mimeType: image.mimeType, base64: image.data });
    }
    if (kept.length) result.set(message, kept);
  }
  return result;
}
