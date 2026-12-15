// PENGUIN: run-scoped "allow for this run" approvals. A remembered approval
// lives in memory for one run only: it is never persisted, never shared with
// another run and never turned into a runtime's own "always allow" grant.
import type { ToolApprovalRequest } from "../core/loop.js";

/** Shell control, redirection, glob, brace, tilde and escape syntax: remembered only verbatim. */
const SHELL_META = /[|&;<>`$\n\r\0~*?[\]{}()\\]/;

/**
 * Strict allowlist of non-executing, non-mutating inspection commands safe to
 * remember by bare executable name (within the same `cwd` and without shell syntax).
 */
const SAFE_INSPECT_BINS = new Set([
  "ls", "cat", "head", "tail", "wc", "stat", "du", "df", "pwd", "whoami", "id", "uname", "which",
  "echo", "printf", "grep", "diff", "cmp", "uniq", "cut", "tr", "nl", "basename", "dirname",
  "realpath", "readlink", "tree",
]);

const NON_REMEMBERABLE_TOOLS = new Set([
  "Codex permissions",
  "Codex file changes",
  "Repeat interrupted request",
]);
const GENERIC_FALLBACK_TOOL = /^(?:Antigravity|OpenCode|Claude Code|Codex) tool$/;
const LAZY_SERVER_KEYS = ["ServerName", "serverName", "server"] as const;
const LAZY_TOOL_KEYS = ["ToolName", "toolName", "tool"] as const;

type CacheableRequest = Pick<ToolApprovalRequest, "tool" | "args" | "scope">;

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function unwrapDelegateTool(tool: string): string {
  const idx = tool.indexOf(" (delegate): ");
  return idx >= 0 ? tool.slice(idx + " (delegate): ".length) : tool;
}

function agreedText(source: Record<string, unknown>, keys: readonly string[]): { value: string; conflict: boolean } {
  const present = keys.filter((key) => source[key] !== undefined);
  if (!present.length) return { value: "", conflict: false };
  const values = new Set<string>();
  for (const key of present) {
    if (typeof source[key] !== "string") return { value: "", conflict: true };
    values.add(source[key] as string);
  }
  return values.size === 1 ? { value: [...values][0]!, conflict: false } : { value: "", conflict: true };
}

/**
 * The cache key for an approval request, or undefined when it cannot be
 * remembered. Questions, elicitations, permission grants (requests with a
 * `kind`), multi-scope grants, and generic fallback labels are never cached.
 * Caller isolation uses the immutable `scope` field (`lead`, `delegate:<id>`,
 * `subagent:<id>`). Shell commands are remembered verbatim by default (scoped
 * with `cwd` and `network`), widening only for simple unquoted inspection
 * commands on an explicit allowlist.
 */
export function approvalCacheKey(request: CacheableRequest): string | undefined {
  if ((request as { kind?: unknown }).kind !== undefined) return undefined;
  if (typeof request.tool !== "string" || !request.tool) return undefined;
  const caller = typeof request.scope === "string" && request.scope ? request.scope : "lead";
  const bare = unwrapDelegateTool(request.tool);
  if (NON_REMEMBERABLE_TOOLS.has(request.tool) || NON_REMEMBERABLE_TOOLS.has(bare)) return undefined;
  if (GENERIC_FALLBACK_TOOL.test(request.tool) || GENERIC_FALLBACK_TOOL.test(bare)) return undefined;

  const args = plainObject(request.args) ?? {};
  const input = plainObject(args.input);

  if (bare === "call_mcp_tool") {
    const payload = input ?? args;
    const server = agreedText(payload, LAZY_SERVER_KEYS);
    const tool = agreedText(payload, LAZY_TOOL_KEYS);
    if (server.conflict || tool.conflict || !server.value || !tool.value) return undefined;
    return `caller:${caller}\0mcp-lazy:${server.value}\0${tool.value}`;
  }

  if (bare === "WebFetch" || bare === "webFetch" || args.kind === "fetch") {
    const rawUrl = typeof args.url === "string" ? args.url : typeof input?.url === "string" ? input.url : undefined;
    if (!rawUrl) return undefined;
    try {
      const parsed = new URL(rawUrl);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.origin || parsed.origin === "null") {
        return undefined;
      }
      return `caller:${caller}\0fetch:${bare}\0origin:${parsed.origin}`;
    } catch {
      return undefined;
    }
  }

  const execute = request.tool === "bash" || request.tool.endsWith(": bash") || bare === "bash" || bare === "Bash" ||
    args.kind === "execute" || args.command !== undefined || input?.command !== undefined;
  if (!execute) return `caller:${caller}\0tool:${request.tool}\0kind:${typeof args.kind === "string" ? args.kind : ""}`;

  const command = typeof args.command === "string" ? args.command : typeof input?.command === "string" ? input.command : undefined;
  const trimmed = command?.trim();
  if (!trimmed) return undefined;
  // Keep the caller's scope without pinning the command shown in the title.
  const scope = request.tool.includes(trimmed) ? request.tool.replaceAll(trimmed, "<cmd>")
    : command && request.tool.includes(command) ? request.tool.replaceAll(command, "<cmd>") : request.tool;
  const cwd = typeof args.cwd === "string" ? args.cwd : typeof input?.cwd === "string" ? input.cwd : "";
  const net = args.network !== undefined ? JSON.stringify(args.network) : "";
  const firstToken = trimmed.split(/\s+/, 1)[0] ?? "";
  const safeInspect = !SHELL_META.test(trimmed) && args.network === undefined &&
    /^[A-Za-z0-9_-]+$/.test(firstToken) && SAFE_INSPECT_BINS.has(firstToken);
  if (safeInspect) return `caller:${caller}\0execute-bin:${scope}\0cwd:${cwd}\0net:${net}\0bin:${firstToken}`;
  return `caller:${caller}\0execute-exact:${scope}\0cwd:${cwd}\0net:${net}\0cmd:${trimmed}`;
}

export interface RunApprovalCache {
  key(request: CacheableRequest): string | undefined;
  has(key: string): boolean;
  remember(key: string): void;
  readonly size: number;
}

/** An in-memory approval cache for one run, bounded to `maxEntries` (oldest first out). */
export function createRunApprovalCache(maxEntries = 256): RunApprovalCache {
  const entries = new Set<string>();
  const limit = Math.max(1, Math.floor(maxEntries));
  return {
    key: approvalCacheKey,
    has: (key) => entries.has(key),
    remember(key) {
      // Refresh recency, then evict the oldest beyond the bound.
      entries.delete(key);
      entries.add(key);
      while (entries.size > limit) entries.delete(entries.values().next().value!);
    },
    get size() { return entries.size; },
  };
}
