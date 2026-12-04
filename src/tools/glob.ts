// PENGUIN: glob tool - recursive file glob, deterministic and capped.
import { promises as fs } from "node:fs";
import type { Stats } from "node:fs";
import { TOOL_REGISTRY, ToolSpec, ToolContext } from "./types.js";
import { resolveSafePath } from "./path.js";

const MAX_GLOB_RESULTS = 500;
const IGNORE_DIRS = new Set([".git", "node_modules", "dist"]);

export interface GlobArgs {
  pattern: string;
  cwd?: string; // resolved against workspace
}

export interface GlobResult {
  files: string[];
}

function matchPattern(name: string, pattern: string): boolean {
  // Simple glob support: ** matches anything, * matches within a segment, ? single char.
  const regex = new RegExp("^" + pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___GS___")
    .replace(/\*/g, "[^/]*")
    .replace(/___GS___/g, ".*")
    .replace(/\?/g, "[^/]") + "$");
  return regex.test(name);
}

async function walk(dir: string, pattern: string, base: string, out: string[]): Promise<void> {
  if (out.length >= MAX_GLOB_RESULTS) return;
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = dir + "/" + entry;
    const rel = base ? base + "/" + entry : entry;
    let st: Stats;
    try {
      st = await fs.lstat(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue; // never follow symlinks in glob
    if (st.isDirectory()) {
      await walk(full, pattern, rel, out);
    } else if (st.isFile()) {
      if (matchPattern(rel, pattern) || matchPattern(entry, pattern)) {
        out.push(rel);
        if (out.length >= MAX_GLOB_RESULTS) return;
      }
    }
  }
}

export async function globTool(args: GlobArgs, context?: ToolContext): Promise<GlobResult> {
  const workspace = context?.workspace ?? process.cwd();
  const cwd = args.cwd ?? ".";
  const dir = await resolveSafePath(workspace, cwd, { allowAbsoluteWithinWorkspace: true });
  const out: string[] = [];
  await walk(dir, args.pattern, "", out);
  out.sort();
  return { files: out };
}

TOOL_REGISTRY.set("glob", {
  name: "glob",
  description: "Recursively find files matching a pattern, resolved against the workspace. Ignores .git, node_modules, dist. Results are sorted and capped at 500. Symlinks are not followed.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern (e.g., **/*.ts)" },
      cwd: { type: "string", description: "Directory to search in (relative to workspace, default '.')" },
    },
    required: ["pattern"],
  },
} as ToolSpec);
