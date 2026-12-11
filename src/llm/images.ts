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
