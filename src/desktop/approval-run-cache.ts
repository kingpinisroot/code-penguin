// PENGUIN: run-scoped "allow for this run" approvals. A remembered approval
// lives in memory for one run only: it is never persisted, never shared with
// another run and never turned into a runtime's own "always allow" grant.
// The user can list what a run remembers and take it back (approval-cache-api.ts); nothing but an answer to a request adds to it.
import { createHash, randomUUID } from "node:crypto";
import type { ToolApprovalRequest } from "../core/loop.js";
import { redactSecretsInString } from "../sessions/index.js";

const NON_REMEMBERABLE_TOOLS = new Set([
  "Codex permissions",
  "Codex file changes",
  "Repeat interrupted request",
  // Always-ask tools: also refused here, so a request that lost its `always` flag on the way is still never remembered.
  "git_push",
  "git_pull_request",
  // Each commit is its own decision: the card shows its message and files.
  "git_commit",
]);
/** Labels runtimes use for a tool they cannot name. */
export const GENERIC_FALLBACK_TOOL = /^(?:Antigravity|OpenCode|Claude Code|Codex|Muse Code) tool$/;
const LAZY_SERVER_KEYS = ["ServerName", "serverName", "server"] as const;
const LAZY_TOOL_KEYS = ["ToolName", "toolName", "tool"] as const;
/** Argument names that name a file or folder a tool touches. */
const PATH_KEYS = ["path", "file_path", "filePath", "filepath", "filename", "notebook_path", "target_file", "TargetFile", "AbsolutePath",
  "directory", "cwd", "destination", "dest", "newPath", "new_path", "oldPath", "old_path"] as const;
/** Arguments that hold the text written or replaced: they may change between remembered edits of the same file. */
const CONTENT_KEYS = new Set(["content", "contents", "text", "new_string", "old_string", "newText", "oldText", "new_str", "old_str",
  "edits", "patch", "diff", "CodeContent", "ReplacementContent", "TargetContent", "ReplacementChunks", "Instruction"]);

type CacheableRequest = Pick<ToolApprovalRequest, "tool" | "args" | "scope">;

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function unwrapDelegateTool(tool: string): string {
  const idx = tool.indexOf(" (delegate): ");
  return idx >= 0 ? tool.slice(idx + " (delegate): ".length) : tool;
}

/** JSON with sorted object keys, so equal arguments give equal digests. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** A digest of the full arguments: the key never holds their text, which may carry secrets. */
function argsDigest(value: unknown): string {
  return createHash("sha256").update(stableJson(value ?? null)).digest("hex");
}

/** The files a request names, sorted; undefined when it names none or names one in a form we cannot compare. */
function requestPaths(args: Record<string, unknown>, input: Record<string, unknown> | undefined): string[] | undefined {
  const found = new Set<string>();
  for (const source of [args, input]) {
    if (!source) continue;
    for (const key of PATH_KEYS) {
      const value = source[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || !value) return undefined;
      found.add(value);
    }
    for (const key of ["locations", "paths", "files"]) {
      const list = source[key];
      if (list === undefined) continue;
      if (!Array.isArray(list) || !list.length) return undefined;
      for (const item of list) {
        const value = typeof item === "string" ? item : plainObject(item)?.path;
        if (typeof value !== "string" || !value) return undefined;
        found.add(value);
      }
    }
    // ACP diffs name their files in content entries.
    if (Array.isArray(source.content)) {
      for (const item of source.content) {
        const value = plainObject(item)?.path;
        if (value === undefined) continue;
        if (typeof value !== "string" || !value) return undefined;
        found.add(value);
      }
    }
  }
  return found.size ? [...found].sort() : undefined;
}

/** The arguments without the files and the written text: what else selects the operation (mode, flags, queries). */
function operationArgs(value: unknown, depth = 0): unknown {
  const object = plainObject(value);
  if (!object || depth > 1) return value;
  return Object.fromEntries(Object.entries(object)
    .filter(([key]) => !CONTENT_KEYS.has(key) && !(PATH_KEYS as readonly string[]).includes(key) &&
      key !== "locations" && key !== "paths" && key !== "files")
    .map(([key, item]) => [key, key === "input" ? operationArgs(item, depth + 1) : item]));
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
 * `subagent:<id>`). File tools are pinned to the files they name, lazy MCP and
 * other tools to a digest of their arguments. Shell commands are remembered verbatim only (scoped with
 * `cwd` and `network`): approving one form of a command never allows another
 * form of the same executable (`uniq a` does not allow `uniq a ~/.profile`).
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
    // The arguments are pinned too: allowing one call never allows the same tool with other input.
    return `caller:${caller}\0mcp-lazy:${server.value}\0${tool.value}\0args:${argsDigest(payload)}`;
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
  if (!execute) {
    // A file tool is remembered for the files it names and its other options (more edits to the same file), any
    // other tool only for the same arguments: allowing one write never allows writes elsewhere, such as .git/hooks.
    const base = `caller:${caller}\0tool:${request.tool}\0kind:${typeof args.kind === "string" ? args.kind : ""}`;
    const paths = requestPaths(args, input);
    return paths ? `${base}\0paths:${paths.join("\0")}\0op:${argsDigest(operationArgs(args))}` : `${base}\0args:${argsDigest(request.args)}`;
  }

  const command = typeof args.command === "string" ? args.command : typeof input?.command === "string" ? input.command : undefined;
  const trimmed = command?.trim();
  if (!trimmed) return undefined;
  // Keep the caller's scope without pinning the command shown in the title.
  const scope = request.tool.includes(trimmed) ? request.tool.replaceAll(trimmed, "<cmd>")
    : command && request.tool.includes(command) ? request.tool.replaceAll(command, "<cmd>") : request.tool;
  const cwd = typeof args.cwd === "string" ? args.cwd : typeof input?.cwd === "string" ? input.cwd : "";
  const net = args.network !== undefined ? JSON.stringify(args.network) : "";
  return `caller:${caller}\0execute-exact:${scope}\0cwd:${cwd}\0net:${net}\0cmd:${trimmed}`;
}

/** Longest label an entry shows. */
export const APPROVAL_LABEL_CHARS = 200;

/** Which later requests an entry allows: the same command, the same files, the same arguments or the same web origin. */
export type ApprovalCacheMatch = "command" | "files" | "arguments" | "origin";
export type ApprovalCacheCaller = "lead" | "delegate" | "subagent";

/** A remembered approval for display. The cache key never leaves the cache. */
export interface ApprovalCacheEntry {
  /** Random, only for `forget`. It is not derived from the key. */
  id: string;
  /** What was allowed, redacted; at most 200 characters. */
  label: string;
  tool: string;
  caller: ApprovalCacheCaller;
  match: ApprovalCacheMatch;
  /** Requests this entry has answered since the user allowed it. */
  uses: number;
  createdAt: number;
  lastUsedAt: number | null;
}

/** An entry with the run it belongs to, as GET /api/approvals/cache lists it. */
export interface ApprovalCacheEntryView extends ApprovalCacheEntry {
  runId: string;
  sessionId: string | null;
  projectId: string | null;
  /** The chat's title or the start of its prompt, redacted. */
  title: string | null;
}

/** What to show for a remembered approval. Both texts must already be redacted. */
export interface ApprovalCacheInfo {
  tool: string;
  label: string;
}

export interface RunApprovalCache {
  key(request: CacheableRequest): string | undefined;
  has(key: string): boolean;
  /** Whether the key is remembered. Counts the use, for the list. */
  use(key: string): boolean;
  remember(key: string, info?: ApprovalCacheInfo): void;
  list(): ApprovalCacheEntry[];
  /** Forgets one entry by its ID. False when there is none. */
  forget(id: string): boolean;
  /** Forgets everything and returns how many entries that were. */
  clear(): number;
  readonly size: number;
}

const callerOf = (key: string): ApprovalCacheCaller =>
  key.startsWith("caller:delegate:") ? "delegate" : key.startsWith("caller:subagent:") ? "subagent" : "lead";

function matchOf(key: string): ApprovalCacheMatch {
  const kind = key.slice(key.indexOf("\0") + 1);
  return kind.startsWith("execute-exact:") ? "command" : kind.startsWith("fetch:") ? "origin"
    : kind.startsWith("tool:") && kind.includes("\0paths:") ? "files" : "arguments";
}

/**
 * An in-memory approval cache for one run, bounded to `maxEntries` (oldest first out). `scrub` removes the run's secrets.
 * It runs again on every read, because a run can learn a secret after the entry was made.
 */
export function createRunApprovalCache(maxEntries = 256,
  { scrub = redactSecretsInString, now = Date.now }: { scrub?: (text: string) => string; now?: () => number } = {}): RunApprovalCache {
  type Stored = Omit<ApprovalCacheEntry, "caller" | "match">;
  const entries = new Map<string, Stored>();
  const limit = Math.max(1, Math.floor(maxEntries));
  const shown = (text: string) => {
    const clean = scrub(text).replace(/\s+/g, " ").trim();
    return clean.length <= APPROVAL_LABEL_CHARS ? clean : `${clean.slice(0, APPROVAL_LABEL_CHARS - 1)}…`;
  };
  return {
    key: approvalCacheKey,
    has: (key) => entries.has(key),
    use(key) {
      const entry = entries.get(key);
      if (!entry) return false;
      entry.uses++;
      entry.lastUsedAt = now();
      return true;
    },
    remember(key, info) {
      // Refresh recency, then evict the oldest beyond the bound.
      const known = entries.get(key);
      entries.delete(key);
      entries.set(key, known ? { ...known, ...info } : { id: randomUUID(), tool: "", label: "", ...info, uses: 0, createdAt: now(), lastUsedAt: null });
      while (entries.size > limit) entries.delete(entries.keys().next().value!);
    },
    list: () => [...entries].map(([key, { id, tool, label, uses, createdAt, lastUsedAt }]) => ({
      id, label: shown(label || tool), tool: shown(tool), caller: callerOf(key), match: matchOf(key), uses, createdAt, lastUsedAt })),
    forget(id) {
      for (const [key, entry] of entries) if (entry.id === id) return entries.delete(key);
      return false;
    },
    clear() {
      const count = entries.size;
      entries.clear();
      return count;
    },
    get size() { return entries.size; },
  };
}
