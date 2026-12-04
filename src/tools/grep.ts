import path from "node:path";
import fsp from "node:fs/promises";
import { spawn } from "node:child_process";
import type { ToolSpec } from "./types.js";
import { TOOL_REGISTRY } from "./types.js";
import { resolveAllowedToolPath, getPathDenyPredicate, IGNORE_DIRS, type WorkspaceArg, type PathDenyPredicate, resolveWorkspace } from "./fsutil.js";

export interface GrepArgs {
  pattern: string;
  /** Directory or file to search, relative to the workspace. Defaults to "." */
  path?: string;
  /** Treat pattern as a regular expression (default true). */
  regex?: boolean;
  /** Maximum number of matches. Defaults to 100. */
  maxResults?: number;
}

export interface GrepMatch {
  path: string;
  line: number;
  content: string;
}

export interface GrepResult {
  matches: GrepMatch[];
  truncated: boolean;
  engine: "ripgrep" | "fallback";
}

export const grepSpec: ToolSpec = {
  name: "grep",
  description:
    "Search file contents in the workspace with a regex (or literal) pattern. Prefers ripgrep; falls back to a pure-JS traversal.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Pattern to search for." },
      path: { type: "string", description: "Search target (default '.')." },
      regex: { type: "boolean", description: "Regex mode (default true)." },
      maxResults: { type: "integer", minimum: 1, description: "Maximum matches (default 100)." },
    },
    required: ["pattern"],
  },
};

const GREP_TIMEOUT_MS = 10_000;
const MAX_GREP_STDOUT_CHARS = 4 * 1024 * 1024;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Spawn `rg --json` and parse matches. Returns null if rg is unavailable. */
function ripgrepSearch(
  workspace: string,
  rootAbs: string,
  pattern: string,
  regex: boolean,
  cap: number,
  isPathDenied?: PathDenyPredicate,
): Promise<{ matches: GrepMatch[]; truncated: boolean } | null> {
  return new Promise((resolve) => {
    const args = [
      "--json",
      "--no-messages",
      "--max-count",
      String(cap),
      regex ? "-e" : "-F",
      pattern,
      rootAbs,
    ];
    let proc;
    try {
      proc = spawn("rg", args, { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve(null);
      return;
    }
    const abort = setTimeout(() => {
      proc.kill("SIGKILL");
    }, GREP_TIMEOUT_MS);

    let stdout = "";
    let outputTruncated = false;
    proc.stdout.on("data", (chunk: Buffer) => {
      if (outputTruncated) return;
      stdout += chunk.toString("utf8");
      if (stdout.length > MAX_GREP_STDOUT_CHARS) {
        stdout = stdout.slice(0, MAX_GREP_STDOUT_CHARS);
        outputTruncated = true;
        proc.kill("SIGKILL");
      }
    });
    proc.on("error", () => {
      clearTimeout(abort);
      resolve(null);
    });
    proc.on("close", (code) => {
      clearTimeout(abort);
      // rg exits 1 when there are no matches, 2 on error.
      if (!outputTruncated && code !== 0 && code !== 1) {
        resolve(null);
        return;
      }
      const matches: GrepMatch[] = [];
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const rec = parsed as { type?: string; data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };
        if (rec.type !== "match" || !rec.data) continue;
        const filePath = rec.data.path?.text;
        const lineNum = rec.data.line_number;
        const text = rec.data.lines?.text ?? "";
        if (filePath === undefined || lineNum === undefined) continue;
        const relPath = path.relative(workspace, filePath).split(path.sep).join("/");
        // A denied file may still be scanned by rg itself, but neither its
        // path nor its content may leave this process.
        if (isPathDenied?.(path.resolve(workspace, relPath))) continue;
        matches.push({
          path: relPath,
          line: lineNum,
          content: text.replace(/\n$/, ""),
        });
        if (matches.length >= cap) break;
      }
      resolve({ matches, truncated: outputTruncated || matches.length >= cap });
    });
  });
}

async function fallbackSearch(
  workspace: string,
  rootAbs: string,
  pattern: string,
  regex: boolean,
  cap: number,
  isPathDenied?: PathDenyPredicate,
): Promise<GrepMatch[]> {
  const re = new RegExp(regex ? pattern : escapeRegExp(pattern));
  const matches: GrepMatch[] = [];
  const walk = async (abs: string): Promise<void> => {
    if (matches.length >= cap) return;
    let dirents;
    try {
      dirents = await fsp.readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (matches.length >= cap) return;
      if (d.isDirectory() && IGNORE_DIRS.has(d.name)) continue;
      const childAbs = path.join(abs, d.name);
      // Skip denied files and denied directories without aborting the scan.
      if (isPathDenied?.(childAbs)) continue;
      if (d.isDirectory()) {
        if (!d.isSymbolicLink()) await walk(childAbs);
        continue;
      }
      if (!d.isFile() || d.isSymbolicLink()) continue;
      let stat;
      try {
        stat = await fsp.stat(childAbs);
      } catch {
        continue;
      }
      // Skip likely-binary files by a cheap size guard.
      if (stat.size > 2 * 1024 * 1024) continue;
      let buf;
      try {
        buf = await fsp.readFile(childAbs);
      } catch {
        continue;
      }
      if (buf.includes(0)) continue;
      const text = buf.toString("utf8");
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          matches.push({
            path: path.relative(workspace, childAbs).split(path.sep).join("/"),
            line: i + 1,
            content: lines[i],
          });
          if (matches.length >= cap) return;
        }
      }
    }
  };
  await walk(rootAbs);
  return matches;
}

export async function grep(args: GrepArgs, ctx?: WorkspaceArg): Promise<GrepResult> {
  const ws = resolveWorkspace(ctx);
  const isPathDenied = getPathDenyPredicate(ctx);
  const cap = args.maxResults !== undefined ? Math.max(1, Math.floor(args.maxResults)) : 100;
  const useRegex = args.regex !== false;
  const target = await resolveAllowedToolPath(ws, args.path ?? ".", isPathDenied);

  const ripgrep = await ripgrepSearch(ws, target, args.pattern, useRegex, cap + 1, isPathDenied);
  if (ripgrep !== null) {
    const sorted = ripgrep.matches
      .slice(0, cap)
      .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
    return { matches: sorted, truncated: ripgrep.truncated, engine: "ripgrep" };
  }
  const fallback = await fallbackSearch(ws, target, args.pattern, useRegex, cap + 1, isPathDenied);
  const matches = fallback
    .slice(0, cap)
    .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  return { matches, truncated: fallback.length > cap, engine: "fallback" };
}

TOOL_REGISTRY.set(grepSpec.name, grepSpec);
