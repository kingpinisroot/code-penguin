import fsSync from "node:fs";
import { createRequire } from "node:module";

// Electron replaces node:fs with an ASAR-aware wrapper: an .asar archive is
// reported as a directory by lstat, but opening it as one fails with EISDIR.
// Sandbox setup inspects, pins and mounts real filesystem entries, so it uses
// Electron's unpatched original-fs when available. Plain Node has no ASAR
// support and keeps node:fs.
const require = createRequire(import.meta.url);

function loadOriginalFs(): typeof fsSync | undefined {
  if (!process.versions.electron) return undefined;
  try {
    return require("original-fs") as typeof fsSync;
  } catch {
    return undefined;
  }
}

export const nativeFsSync: typeof fsSync = loadOriginalFs() ?? fsSync;
export const nativeFs: typeof fsSync.promises = nativeFsSync.promises;
