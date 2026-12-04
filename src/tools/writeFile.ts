// PENGUIN: writeFile tool - writes a file to disk atomically.
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { TOOL_REGISTRY, ToolSpec, ToolContext } from "./types.js";
import { resolveWriteParent } from "./path.js";

const MAX_WRITE_BYTES = 10 * 1024 * 1024; // 10 MiB cap

export interface WriteFileArgs {
  path: string;
  content: string;
}

export interface WriteFileResult {
  ok: boolean;
  bytes: number;
}

export async function writeFile(args: WriteFileArgs, context?: ToolContext): Promise<WriteFileResult> {
  if (context?.readOnly) {
    throw new Error("writeFile is not allowed in read-only context");
  }
  const workspace = context?.workspace ?? process.cwd();
  const content = args.content ?? "";
  if (Buffer.byteLength(content) > MAX_WRITE_BYTES) {
    throw new Error(`Content too large: ${Buffer.byteLength(content)} bytes > ${MAX_WRITE_BYTES}`);
  }

  const target = await resolveWriteParent(workspace, args.path);
  const dir = path.dirname(target);

  // Atomic write: write to a temp file in the same dir, then rename.
  const tmp = path.join(dir, `.penguin-write-${process.pid}-${Date.now()}.tmp`);
  let backup: string | null = null;
  let existed = false;
  try {
    try {
      await fs.access(target, fs.constants.F_OK);
      existed = true;
      backup = `${target}.penguin-bak-${Date.now()}`;
      await fs.copyFile(target, backup);
    } catch {
      // file does not exist yet
    }
    await fs.writeFile(tmp, content, "utf8");
    await fs.rename(tmp, target);
    return { ok: true, bytes: Buffer.byteLength(content) };
  } catch (e) {
    // Preserve old file on failure: restore backup if we had one, remove temp.
    try {
      await fs.unlink(tmp).catch(() => {});
    } catch {
      // ignore
    }
    if (existed && backup) {
      try {
        await fs.rename(backup, target);
      } catch {
        // best effort
      }
    }
    throw e;
  } finally {
    if (backup) {
      try {
        await fs.unlink(backup).catch(() => {});
      } catch {
        // ignore
      }
    }
  }
}

TOOL_REGISTRY.set("writeFile", {
  name: "writeFile",
  description: "Write content to a file atomically (temp file + rename). Creates parent directories. Paths are resolved against the workspace; escapes and symlinks in the path are rejected. Old file is preserved on failure. Output capped at 10 MiB.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the file to write (relative to workspace)" },
      content: { type: "string", description: "Content to write" },
    },
    required: ["path", "content"],
  },
} as ToolSpec);
