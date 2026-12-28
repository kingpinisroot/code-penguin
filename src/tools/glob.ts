import path from "node:path";
import fsp from "node:fs/promises";
import type { ToolSpec } from "./types.js";
import { compileGlob } from "../util/glob.js";
import { TOOL_REGISTRY } from "./types.js";
import { displayToolPath, readTextEntries, resolveReadableToolPath, getPathDenyPredicate, IGNORE_DIRS, type WorkspaceArg, type PathDenyPredicate, resolveWorkspace } from "./fsutil.js";

export interface GlobArgs {
  pattern: string;
  /** Base directory to search, relative to the workspace. Defaults to "." */
  path?: string;
  /** Maximum number of results. Defaults to 500. */
  maxResults?: number;
}

export interface GlobResult {
  matches: string[];
  truncated: boolean;
}

export const globSpec: ToolSpec = {
  name: "glob",
  description:
    "Match files in the workspace using a glob pattern (supports *, **, ?). Deterministic and skips .git/node_modules/dist/.penguin.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern such as '**/*.ts'." },
      path: { type: "string", description: "Base directory to search (default '.')." },
      maxResults: { type: "integer", minimum: 1, description: "Maximum results (default 500)." },
    },
    required: ["pattern"],
  },
};

function hasIgnoredSegment(p: string): boolean {
  return p.split("/").some((seg) => IGNORE_DIRS.has(seg));
}

function assertSafeGlobPattern(pattern: string): void {
  if (typeof pattern !== "string" || pattern.trim() === "") {
    throw new Error("glob: pattern must be a non-empty string");
  }
  if (path.isAbsolute(pattern)) {
    throw new Error(`glob: pattern must be relative to the workspace: ${pattern}`);
  }
  if (pattern.split(/[\\/]+/).includes("..")) {
    throw new Error(`glob: pattern must not traverse outside the workspace: ${pattern}`);
  }
}

function fallbackGlob(
  rootAbs: string,
  pattern: string,
  cap: number,
  isPathDenied?: PathDenyPredicate,
): Promise<string[]> {
  // The shared matcher has no backtracking regular expressions, so a
  // pathological pattern cannot stall the walk.
  const matcher = compileGlob(pattern, { full: true });
  const out: string[] = [];
  const walk = async (abs: string): Promise<void> => {
    if (out.length >= cap) return;
    let dirents;
    try {
      dirents = await readTextEntries(abs);
    } catch {
      return;
    }
    for (const d of dirents) {
      if (out.length >= cap) return;
      const isDir = d.isDirectory();
      if (isDir && IGNORE_DIRS.has(d.name)) continue;
      const childAbs = path.join(abs, d.name);
      // Omit denied files and do not descend into denied directories.
      if (isPathDenied?.(childAbs)) continue;
      const rel = path.relative(rootAbs, childAbs).split(path.sep).join("/");
      if (!isDir && matcher.test(rel)) {
        out.push(rel);
        if (out.length >= cap) return;
      }
      if (isDir && !d.isSymbolicLink()) await walk(childAbs);
    }
  };
  return walk(rootAbs).then(() => out);
}

async function nodeGlob(
  rootAbs: string,
  pattern: string,
  cap: number,
  isPathDenied?: PathDenyPredicate,
): Promise<string[] | null> {
  // Only Node.js 22 and later have fs.glob.
  const { glob: g }: { glob?: unknown } = fsp;
  if (typeof g !== "function") return null;
  try {
    const out: string[] = [];
    /** Node reads every name that is not valid UTF-8 like this. Only a file that really has the name counts, and once. */
    const replaced = new Set<string>();
    const excludeFn = (fileName: string): boolean => {
      if (hasIgnoredSegment(fileName)) return true;
      if (!isPathDenied) return false;
      const abs = path.isAbsolute(fileName) ? fileName : path.resolve(rootAbs, fileName);
      return isPathDenied(abs);
    };
    const iter = (g as (p: string, o: object) => AsyncIterable<string>)(
      pattern,
      { cwd: rootAbs, exclude: excludeFn, follow: false },
    );
    for await (const match of iter) {
      const rel = match.split(path.sep).join("/");
      if (hasIgnoredSegment(rel)) continue;
      if (isPathDenied?.(path.resolve(rootAbs, rel))) continue;
      if (rel.includes("\ufffd")) {
        if (replaced.has(rel) || !await fsp.lstat(path.resolve(rootAbs, rel)).catch(() => undefined)) continue;
        replaced.add(rel);
      }
      out.push(rel);
      if (out.length >= cap) break;
    }
    return out;
  } catch {
    return null;
  }
}

export async function glob(args: GlobArgs, ctx?: WorkspaceArg): Promise<GlobResult> {
  assertSafeGlobPattern(args.pattern);
  const ws = resolveWorkspace(ctx);
  const isPathDenied = getPathDenyPredicate(ctx);
  const cap = args.maxResults !== undefined ? Math.max(1, Math.floor(args.maxResults)) : 500;
  const base = await resolveReadableToolPath(ws, args.path ?? ".", isPathDenied);

  // Read one extra so we can report truncation accurately.
  const raw =
    (await nodeGlob(base, args.pattern, cap + 1, isPathDenied)) ??
    (await fallbackGlob(base, args.pattern, cap + 1, isPathDenied));

  // Inside the workspace paths stay relative; outside they are absolute so a
  // result can never be mistaken for a workspace file.
  const normalized = raw.map((match) => displayToolPath(ws, path.resolve(base, match)));
  const matches = normalized.slice(0, cap).sort((a, b) => a.localeCompare(b));
  return { matches, truncated: raw.length > cap };
}

/** Back-compat export name used by the tool index. */
export const globTool = glob;

TOOL_REGISTRY.set(globSpec.name, globSpec);
