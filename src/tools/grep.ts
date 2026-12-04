// PENGUIN: grep tool - searches file contents via ripgrep spawn, fallback traversal.
import { promises as fs } from "node:fs";
import type { Stats } from "node:fs";
import { spawn } from "node:child_process";
import { TOOL_REGISTRY, ToolSpec, ToolContext } from "./types.js";
import { resolveSafePath } from "./path.js";

const MAX_GREP_RESULTS = 100;
const MAX_FILE_BYTES = 2 * 1024 * 1024; // skip files larger than 2 MiB

export interface GrepArgs {
  pattern: string;
  path?: string;        // directory to search (relative to workspace, default ".")
  include?: string;     // glob filter for file names
  literal?: boolean;    // treat pattern as literal string
}

export interface GrepResult {
  matches: Array<{ file: string; line: number; content: string }>;
}

function spawnRg(dir: string, pattern: string, literal: boolean, include?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const args: string[] = ["--no-heading", "--line-number", "--color=never"];
    if (literal) args.push("--fixed-strings");
    if (include) args.push("-g", include);
    args.push(pattern);
    args.push(".");
    const child = spawn("rg", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    child.stderr.on("data", () => { /* ignore rg noise */ });
    child.on("error", reject);
    child.on("close", (code: number | null) => {
      // rg exits 1 when no matches; that's not an error.
      resolve(out);
    });
  });
}

async function internalGrep(dir: string, pattern: string, literal: boolean, include?: string): Promise<GrepResult> {
  const re = literal ? new RegExp(escapeRegExp(pattern)) : new RegExp(pattern);
  const matches: GrepResult["matches"] = [];
  await walkGrep(dir, "", re, matches, include);
  matches.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { matches: matches.slice(0, MAX_GREP_RESULTS) };
}

async function walkGrep(dir: string, base: string, re: RegExp, out: GrepResult["matches"], include?: string): Promise<void> {
  if (out.length >= MAX_GREP_RESULTS) return;
  let entries: string[];
  try { entries = await fs.readdir(dir); } catch { return; }
  for (const entry of entries) {
    if (out.length >= MAX_GREP_RESULTS) return;
    if (entry === ".git" || entry === "node_modules" || entry === "dist") continue;
    const full = dir + "/" + entry;
    const rel = base ? base + "/" + entry : entry;
    if (include && !matchGlob(rel, include)) continue;
    let st: Stats;
    try { st = await fs.lstat(full); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) { await walkGrep(full, rel, re, out, include); continue; }
    if (!st.isFile()) continue;
    if (st.size > MAX_FILE_BYTES) continue;
    try {
      const data = await fs.readFile(full);
      const text = data.toString("utf8");
      const lines = text.split("\n");
      for (let li = 0; li < lines.length; li++) {
        if (re.test(lines[li])) {
          out.push({ file: rel, line: li + 1, content: lines[li] });
          if (out.length >= MAX_GREP_RESULTS) return;
        }
      }
    } catch {
      // skip unreadable/binary
    }
  }
}

function matchGlob(name: string, pattern: string): boolean {
  const regex = new RegExp("^" + pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___GS___")
    .replace(/\*/g, "[^/]*")
    .replace(/___GS___/g, ".*")
    .replace(/\?/g, "[^/]") + "$");
  return regex.test(name);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function grep(args: GrepArgs, context?: ToolContext): Promise<GrepResult> {
  const workspace = context?.workspace ?? process.cwd();
  const dir = await resolveSafePath(workspace, args.path ?? ".", { allowAbsoluteWithinWorkspace: true });

  try {
    const out = await spawnRg(dir, args.pattern, args.literal ?? false, args.include);
    const matches: GrepResult["matches"] = [];
    for (const line of out.split("\n")) {
      if (!line) continue;
      // rg --line-number output: path:line:content (content may contain colons)
      const first = line.indexOf(":");
      const second = line.indexOf(":", first + 1);
      if (first === -1 || second === -1) continue;
      let file = line.slice(0, first);
      // Normalize leading "./" that rg emits when cwd is the search root.
      if (file.startsWith("./")) file = file.slice(2);
      const lineNum = Number(line.slice(first + 1, second));
      const content = line.slice(second + 1);
      matches.push({ file, line: lineNum, content });
      if (matches.length >= MAX_GREP_RESULTS) break;
    }
    return { matches };
  } catch {
    // ripgrep not available or failed: fall back to internal traversal.
    return internalGrep(dir, args.pattern, args.literal ?? false, args.include);
  }
}

TOOL_REGISTRY.set("grep", {
  name: "grep",
  description: "Search for a pattern in files. Prefers ripgrep via spawn (no shell interpolation); falls back to internal traversal. Results capped at 100; ignores binary/large files and .git/node_modules/dist.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Pattern to search for" },
      path: { type: "string", description: "Directory to search in (relative to workspace, default '.')" },
      include: { type: "string", description: "Glob filter for file names" },
      literal: { type: "boolean", description: "Treat pattern as a literal string" },
    },
    required: ["pattern"],
  },
} as ToolSpec);
