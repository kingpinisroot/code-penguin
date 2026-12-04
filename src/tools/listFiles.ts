// PENGUIN: listFiles tool - deterministic recursive file list.
import { promises as fs } from "node:fs";
import type { Stats } from "node:fs";
import { TOOL_REGISTRY, ToolSpec, ToolContext } from "./types.js";
import { resolveSafePath } from "./path.js";

const MAX_LIST_RESULTS = 1000;
const IGNORE_DIRS = new Set([".git", "node_modules", "dist"]);

export interface ListFilesArgs {
  path?: string; // directory to list (relative to workspace, default ".")
}

export interface ListFilesResult {
  files: string[];
}

async function walk(dir: string, base: string, out: string[]): Promise<void> {
  if (out.length >= MAX_LIST_RESULTS) return;
  let entries: string[];
  try { entries = await fs.readdir(dir); } catch { return; }
  entries.sort();
  for (const entry of entries) {
    if (out.length >= MAX_LIST_RESULTS) return;
    if (IGNORE_DIRS.has(entry)) continue;
    const full = dir + "/" + entry;
    const rel = base ? base + "/" + entry : entry;
    let st: Stats;
    try { st = await fs.lstat(full); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) { await walk(full, rel, out); continue; }
    if (st.isFile()) out.push(rel);
  }
}

export async function listFiles(args: ListFilesArgs, context?: ToolContext): Promise<ListFilesResult> {
  const workspace = context?.workspace ?? process.cwd();
  const dir = await resolveSafePath(workspace, args.path ?? ".", { allowAbsoluteWithinWorkspace: true });
  const out: string[] = [];
  await walk(dir, "", out);
  return { files: out };
}

TOOL_REGISTRY.set("listFiles", {
  name: "listFiles",
  description: "Deterministic recursive list of files under a workspace directory. Ignores .git, node_modules, dist. Symlinks are not followed. Capped at 1000 results.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory to list (relative to workspace, default '.')" },
    },
    required: [],
  },
} as ToolSpec);
