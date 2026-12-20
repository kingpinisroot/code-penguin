import path from "node:path";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat, statfs } from "node:fs/promises";
import type { SpeechFile } from "./models.js";
import { cancelled, DictationError } from "./errors.js";

/** Free space to leave on the disk after a download. */
const SPARE_BYTES = 256 * 1024 * 1024;
/** A connection that sends nothing for this long has failed. */
const STALL_MS = 30_000;

export interface DownloadOptions {
  directory: string;
  signal: AbortSignal;
  /** Bytes of this file on disk, including an earlier partial download. */
  onProgress?: (received: number) => void;
  fetchImpl?: typeof fetch;
  stallMs?: number;
}

export const sizeOf = async (file: string) => {
  try {
    const info = await stat(file);
    return info.isFile() ? info.size : undefined;
  } catch { return undefined; }
};

/**
 * Download one pinned file to `directory`. The data goes to `<name>.part`
 * first; a later call continues there. Only a file with the expected size and
 * SHA-256 gets the final name.
 */
export async function downloadSpeechFile(source: SpeechFile, options: DownloadOptions): Promise<void> {
  const { directory, signal, onProgress, fetchImpl = fetch, stallMs = STALL_MS } = options;
  const target = path.join(directory, source.file);
  const part = `${target}.part`;
  const stopped = () => { if (signal.aborted) throw cancelled(); };
  stopped();
  if (await sizeOf(target) === source.size) { onProgress?.(source.size); return; }
  await mkdir(directory, { recursive: true, mode: 0o700 });

  let received = await sizeOf(part) ?? 0;
  if (received > source.size) { await rm(part, { force: true }); received = 0; }
  const disk = await statfs(directory).catch(() => undefined);
  if (disk && disk.bavail * disk.bsize < source.size - received + SPARE_BYTES) {
    throw new DictationError("no_space", "There is not enough free disk space for the speech model.");
  }

  // Continuing needs the hash of what is already there.
  let hash = createHash("sha256");
  if (received) {
    for await (const chunk of createReadStream(part)) { stopped(); hash.update(chunk); }
    onProgress?.(received);
  }

  if (received < source.size) {
    const stall = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), stallMs); };
    alive();
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const response = await fetchImpl(source.url, {
        signal: AbortSignal.any([signal, stall.signal]), redirect: "follow", credentials: "omit",
        // An encoded body would break both the byte range and the size check.
        headers: { "Accept-Encoding": "identity", ...(received ? { Range: `bytes=${received}-` } : {}) },
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        // The server rejects the range: the partial file is useless.
        if (response.status === 416) await rm(part, { force: true });
        throw new DictationError("download_failed", `The model server answered with status ${response.status}. Try again later.`);
      }
      const resumed = response.status === 206 &&
        response.headers.get("content-range")?.startsWith(`bytes ${received}-`) === true;
      if (received && !resumed) { received = 0; hash = createHash("sha256"); }
      file = await open(part, resumed ? "a" : "w", 0o600);
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        alive();
        received += chunk.byteLength;
        if (received > source.size) throw new DictationError("checksum_mismatch", "The downloaded model is larger than expected. It was deleted.");
        hash.update(chunk);
        await file.write(chunk);
        onProgress?.(received);
      }
    } catch (error) {
      if (signal.aborted) throw cancelled();
      if (error instanceof DictationError) {
        if (error.code === "checksum_mismatch") await rm(part, { force: true });
        throw error;
      }
      const code = (error as { code?: string }).code;
      if (code === "ENOSPC") throw new DictationError("no_space", "The disk is full. Free some space, then continue the download.");
      throw new DictationError("download_failed", stall.signal.aborted
        ? "The download stopped responding. Try again to continue it."
        : "The download was interrupted. Check your connection, then try again to continue it.");
    } finally {
      clearTimeout(timer);
      await file?.close();
    }
    if (received < source.size) {
      throw new DictationError("download_failed", "The download ended early. Try again to continue it.");
    }
  }
  stopped();
  if (hash.digest("hex") !== source.sha256) {
    await rm(part, { force: true });
    throw new DictationError("checksum_mismatch", "The downloaded model failed its integrity check. It was deleted.");
  }
  await rename(part, target);
}
