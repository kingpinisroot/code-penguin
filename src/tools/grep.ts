import { readBoundedFile } from "../util/fsx.js";
import { relativeInside } from "../util/pathContainment.js";
import path from "node:path";
import type { ToolSpec } from "./types.js";
import { TOOL_REGISTRY } from "./types.js";
import { displayToolPath, readTextEntries, resolveReadableToolPath, getPathDenyPredicate, IGNORE_DIRS, isReadOnly, type WorkspaceArg, type PathDenyPredicate, resolveWorkspace } from "./fsutil.js";
import { SandboxManager } from "../sandbox/manager.js";
import { SandboxFailure, type SandboxExecution } from "../sandbox/contract.js";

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
/** The shell's exit code for a missing program: the sandbox started but has no ripgrep. */
const PROGRAM_MISSING = 127;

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
  sandbox: SandboxManager,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  isPathDenied?: PathDenyPredicate,
): Promise<{ matches: GrepMatch[]; truncated: boolean } | null> {
  const sandboxed = sandbox.getMode() !== "off";
  const resultRoot = sandboxed ? "/workspace" : workspace;
  const relativeRoot = relativeInside(workspace, rootAbs);
  // Read roots are mounted at their host path, while the project is /workspace.
  const searchRoot = sandboxed && relativeRoot !== undefined ? path.join(resultRoot, relativeRoot) : rootAbs;
  let settled: SandboxExecution["settled"];
  return new Promise<{ matches: GrepMatch[]; truncated: boolean } | null>((resolve, reject) => {
    const args = [
      "--json",
      "--no-messages",
      "--max-count",
      String(cap),
      regex ? "-e" : "-F",
      pattern,
      searchRoot,
    ];
    void sandbox.execute("rg", args, workspace, env, "ignore", signal).then((execution) => {
      const proc = execution.child;
      settled = execution.settled;
      const enforcement = execution.enforcement;
      const abort = setTimeout(() => proc.kill("SIGKILL"), GREP_TIMEOUT_MS);
      const cancel = () => proc.kill("SIGKILL");
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();

      let stdout = "";
      let stderr = "";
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
      proc.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
      proc.on("error", (error) => {
        clearTimeout(abort);
        signal?.removeEventListener("abort", cancel);
        if (sandbox.getMode() === "off") resolve(null);
        else reject(new SandboxFailure("setup-failed", `Sandboxed ripgrep could not start: ${error.message}`, enforcement));
      });
      proc.on("close", (code) => {
        clearTimeout(abort);
        signal?.removeEventListener("abort", cancel);
        if (signal?.aborted) {
          reject(new DOMException("The operation was aborted", "AbortError"));
          return;
        }
        if (sandboxed && code === PROGRAM_MISSING) {
          resolve(null);
          return;
        }
        if (sandboxed && stderr.trim().startsWith("bwrap:")) {
          reject(new SandboxFailure("setup-failed", `Bubblewrap could not start ripgrep: ${stderr.trim()}`, enforcement));
          return;
        }
        if (!outputTruncated && code !== 0 && code !== 1) {
          if (sandbox.getMode() === "off" || code === 2) resolve(null);
          else reject(new SandboxFailure("setup-failed", `Sandboxed ripgrep exited with code ${code}: ${stderr.trim() || "no diagnostic output"}`, enforcement));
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
          const relative = relativeInside(resultRoot, filePath);
          const absolute = relative !== undefined
            ? path.resolve(workspace, relative)
            : path.isAbsolute(filePath) ? filePath : path.resolve(workspace, filePath);
          if (isPathDenied?.(absolute)) continue;
          matches.push({ path: displayToolPath(workspace, absolute), line: lineNum, content: text.replace(/\n$/, "") });
          if (matches.length >= cap) break;
        }
        resolve({ matches, truncated: outputTruncated || matches.length >= cap });
      });
    }).catch((error) => {
      if (signal?.aborted) reject(new DOMException("The operation was aborted", "AbortError"));
      // The fallback starts no process and checks paths itself, so it needs no sandbox backend.
      else if (error instanceof SandboxFailure && (error.kind === "runtime-unavailable" || error.kind === "backend-unavailable")) resolve(null);
      else reject(error);
    });
  }).finally(() => settled?.());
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
  const searchFile = async (abs: string): Promise<void> => {
    const file = await readBoundedFile(abs, { strictPath: true, maxBytes: 2 * 1024 * 1024 }).catch(() => undefined);
    if (!file) return;
    const buf = file.data;
    if (buf.includes(0)) return;
    const text = buf.toString("utf8");
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        matches.push({
          path: displayToolPath(workspace, abs),
          line: i + 1,
          content: lines[i],
        });
        if (matches.length >= cap) return;
      }
    }
  };
  const walk = async (abs: string): Promise<void> => {
    if (matches.length >= cap) return;
    let dirents;
    try {
      dirents = await readTextEntries(abs);
    } catch (error) {
      // The search target itself can be a file.
      if (abs === rootAbs && (error as NodeJS.ErrnoException).code === "ENOTDIR") await searchFile(abs);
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
      await searchFile(childAbs);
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
  const sandbox = typeof ctx === "object" && ctx?.sandbox
    ? ctx.sandbox
    : new SandboxManager(isReadOnly(ctx) ? "read-only" : "workspace-write", [], ws);
  const env = typeof ctx === "object" && ctx?.env ? ctx.env : process.env;
  const target = await resolveReadableToolPath(ws, args.path ?? ".", isPathDenied);

  const ripgrep = await ripgrepSearch(ws, target, args.pattern, useRegex, cap + 1, sandbox, env,
    typeof ctx === "object" ? ctx.signal : undefined, isPathDenied);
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
