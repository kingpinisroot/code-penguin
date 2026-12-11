import path from "node:path";
import fsp from "node:fs/promises";
import type { Dirent } from "node:fs";
import type { ToolSpec } from "./types.js";
import { TOOL_REGISTRY } from "./types.js";
import { resolveReadableToolPath, isInsideWorkspace, getPathDenyPredicate, isIgnoredDir, type WorkspaceArg, type PathDenyPredicate, resolveWorkspace } from "./fsutil.js";

export interface ListFilesArgs {
  /** Directory to list, relative to the workspace. Defaults to "." */
  path?: string;
  /** Maximum number of entries to return. Defaults to 500. */
  maxEntries?: number;
}

export interface ListFilesResult {
  /** Entries relative to the workspace, depth-first, directories first then files. */
  entries: string[];
  truncated: boolean;
}

export const listFilesSpec: ToolSpec = {
  name: "listFiles",
  description:
    "List files and directories under a workspace path, depth-first and deterministically ordered, skipping .git/node_modules/dist/.penguin.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory to list (default '.')." },
      maxEntries: { type: "integer", minimum: 1, description: "Maximum entries (default 500)." },
    },
  },
};

async function walk(
  absDir: string,
  relDir: string,
  out: string[],
  cap: number,
  isPathDenied?: PathDenyPredicate,
): Promise<boolean> {
  let dirents;
  try {
    dirents = await fsp.readdir(absDir, { withFileTypes: true });
  } catch {
    // Unreadable directory: skip silently but keep walking elsewhere.
    return false;
  }
  const dirs: Dirent[] = [];
  const files: Dirent[] = [];
  for (const d of dirents) {
    const childAbs = path.join(absDir, d.name);
    // Denied entries are omitted entirely; denied directories are not walked.
    if (isPathDenied?.(childAbs)) continue;
    if (d.isDirectory() && isIgnoredDir(d.name)) continue;
    if (d.isDirectory()) dirs.push(d);
    else if (d.isFile()) files.push(d);
    // Symlinks and special files are skipped for safety.
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  for (const d of [...dirs, ...files]) {
    if (out.length >= cap) return true;
    const rel = relDir === "" ? d.name : `${relDir}/${d.name}`;
    out.push(d.isDirectory() ? `${rel}/` : rel);
  }
  for (const d of dirs) {
    if (out.length >= cap) return true;
    const childAbs = path.join(absDir, d.name);
    const childRel = relDir === "" ? d.name : `${relDir}/${d.name}`;
    const hitCap = await walk(childAbs, childRel, out, cap, isPathDenied);
    if (hitCap) return true;
  }
  return false;
}

export async function listFiles(
  args: ListFilesArgs = {},
  ctx?: WorkspaceArg,
): Promise<ListFilesResult> {
  const ws = resolveWorkspace(ctx);
  const isPathDenied = getPathDenyPredicate(ctx);
  const cap = args.maxEntries !== undefined ? Math.max(1, Math.floor(args.maxEntries)) : 500;
  const target = await resolveReadableToolPath(ws, args.path ?? ".", isPathDenied);
  const inside = isInsideWorkspace(ws, target);
  const rel = inside ? path.relative(ws, target) : "";
  const entries: string[] = [];
  const truncated = await walk(target, rel === "" ? "" : rel, entries, cap, isPathDenied);
  // Outside the workspace every entry is absolute so it cannot be confused
  // with a workspace-relative path.
  return {
    entries: inside ? entries : entries.map((entry) => {
      const joined = path.posix.join(target.split(path.sep).join("/"), entry);
      return entry.endsWith("/") ? `${joined.replace(/\/+$/, "")}/` : joined;
    }),
    truncated,
  };
}

TOOL_REGISTRY.set(listFilesSpec.name, listFilesSpec);
