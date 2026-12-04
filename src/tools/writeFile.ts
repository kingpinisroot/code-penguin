import path from "node:path";
import fs from "node:fs/promises";
import type { ToolSpec } from "./types.js";
import { TOOL_REGISTRY } from "./types.js";
import {
  resolveToolPath,
  getPathDenyPredicate,
  assertPathAllowed,
  ensureParentDir,
  writeAtomic,
  type WorkspaceArg,
  resolveWorkspace,
  isReadOnly,
} from "./fsutil.js";

export interface WriteFileArgs {
  path: string;
  content: string;
  /** Create missing parent directories. Defaults to true. */
  createDirs?: boolean;
}

export interface WriteFileResult {
  path: string;
  bytes: number;
  /** True when this call created a file that did not exist before. */
  created: boolean;
}

export const writeFileSpec: ToolSpec = {
  name: "writeFile",
  description:
    "Write (or overwrite) a file inside the workspace. Missing parent directories are created by default. The write is atomic.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the workspace." },
      content: { type: "string", description: "Full file contents to write." },
      createDirs: {
        type: "boolean",
        description: "Create missing parent directories (default true).",
      },
    },
    required: ["path", "content"],
  },
};

export async function writeFile(
  args: WriteFileArgs,
  ctx?: WorkspaceArg,
): Promise<WriteFileResult> {
  if (isReadOnly(ctx)) throw new Error("writeFile: denied by read-only context");
  const ws = resolveWorkspace(ctx);
  const target = await resolveToolPath(ws, args.path);
  assertPathAllowed(target, getPathDenyPredicate(ctx));

  let created = false;
  try {
    await fs.access(target);
  } catch {
    created = true;
  }

  if (args.createDirs !== false) {
    await ensureParentDir(target);
  } else {
    const dir = path.dirname(target);
    try {
      const st = await fs.stat(dir);
      if (!st.isDirectory()) throw new Error(`Parent is not a directory: ${dir}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Parent is not a directory")) throw err;
      throw new Error(
        `Parent directory does not exist and createDirs=false: ${dir}`,
      );
    }
  }

  const { bytes } = await writeAtomic(target, args.content);
  return { path: args.path, bytes, created };
}

TOOL_REGISTRY.set(writeFileSpec.name, writeFileSpec);
