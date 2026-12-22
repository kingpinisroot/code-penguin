// PENGUIN: run-scoped "allow for this run" approvals. A remembered approval
// lives in memory for one run only: it is never persisted, never shared with
// another run and never turned into a runtime's own "always allow" grant.
import { createHash } from "node:crypto";
import { readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ToolApprovalRequest } from "../core/loop.js";
import { PAYLOAD_TRUNCATED_MARKER, redactSecretsInString } from "../sessions/index.js";

/** Shell control, redirection, glob, brace, tilde and escape syntax: remembered only verbatim. */
const SHELL_META = /[|&;<>`$\n\r\0~*?[\]{}()\\]/;

/**
 * Strict allowlist of non-executing, non-mutating inspection commands, rated
 * `read-only-command` by approvalRisk when they carry no shell syntax and no
 * sensitive or outside-workspace argument. (`tree -o` and `uniq IN OUT` write
 * files, so neither is listed.) Display-only: approvals are never widened by it.
 */
const SAFE_INSPECT_BINS = new Set([
  "ls", "cat", "head", "tail", "wc", "stat", "du", "df", "pwd", "whoami", "id", "uname", "which",
  "echo", "printf", "grep", "diff", "cmp", "cut", "tr", "nl", "basename", "dirname",
  "realpath", "readlink",
]);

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
const GENERIC_FALLBACK_TOOL = /^(?:Antigravity|OpenCode|Claude Code|Codex) tool$/;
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

function unwrapDelegateTool(tool: string): string {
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

/** A command without shell syntax whose executable is on the inspection allowlist. */
export function isSafeInspectCommand(command: string): boolean {
  const trimmed = command.trim();
  const firstToken = trimmed.split(/\s+/, 1)[0] ?? "";
  return Boolean(trimmed) && !SHELL_META.test(trimmed) && /^[A-Za-z0-9_-]+$/.test(firstToken) && SAFE_INSPECT_BINS.has(firstToken);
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

// ---------------------------------------------------------------------------
// Approval risk descriptors
// ---------------------------------------------------------------------------

export type ApprovalRiskLevel = "low" | "medium" | "high";
export type ApprovalAction = "execute" | "edit" | "write" | "delete" | "move" | "read" | "fetch" | "mcp" | "browser" | "agent" |
  "permission" | "input" | "other";

/**
 * Why a request got its risk level. Stable codes for badges and filters:
 * `read-only-command`, `shell-syntax`, `destructive-command`, `privilege-escalation`,
 * `pipe-to-shell`, `force-push`, `history-rewrite`, `publish`, `package-install`,
 * `network`, `outside-workspace`, `sensitive-path`, `deletes-files`,
 * `permission-grant`, `external-url`, `unrecognized-tool`, `truncated`, `hidden-content`.
 *
 * `hidden-content` (always level `high`): the command shown is not the command
 * that would run. Redaction changed a command that contains shell syntax (so
 * the redacted part could hide a substitution), or a bound cut it. Rule signals
 * are computed from the raw command, so they still name what is hidden.
 */
export type ApprovalRiskSignal = string;

/**
 * A structured, redacted view of what an approval would allow, for risk
 * badges and review cards. Built from the redacted request arguments: commands
 * and paths carry the same redaction as `args`. Diff statistics are line
 * counts only. Fields are omitted when they cannot be derived; nothing is guessed.
 */
export interface ApprovalRisk {
  level: ApprovalRiskLevel;
  action: ApprovalAction;
  /** One short line, at most 160 characters. */
  summary: string;
  /** The shell command (execute), at most 2000 characters. */
  command?: string;
  /** The command's working directory (execute). */
  cwd?: string;
  /** Affected paths, workspace-relative when inside the workspace; at most 20. */
  paths?: string[];
  /** Set when more paths were affected than listed. */
  pathsTruncated?: true;
  /** Line changes. `deletions` is absent when a whole file is written (its old content is unknown). */
  diffStat?: { files: number; additions: number; deletions?: number };
  /** The request asks for, or the command evidently uses, network access. */
  network?: true;
  signals: ApprovalRiskSignal[];
}

const RISK_LIMITS = { command: 2000, summary: 160, paths: 20, path: 300, diffInput: 4 * 1024 * 1024 } as const;
const LEVEL_ORDER: Record<ApprovalRiskLevel, number> = { low: 0, medium: 1, high: 2 };

const COMMAND_RULES: Array<{ pattern: RegExp; signal: ApprovalRiskSignal; level: ApprovalRiskLevel }> = [
  { pattern: /\brm(?=\s)[^\n;&|]*?\s(?:-[A-Za-z]*[rRf][A-Za-z]*|--(?:recursive|force))(?=[\s=;&|)]|$)/, signal: "destructive-command", level: "high" },
  { pattern: /\b(?:mkfs(?:\.\w+)?|shred|wipefs|dd\s+[^\n]*\bof=)\b|>\s*\/dev\/(?:sd|nvme|disk)/, signal: "destructive-command", level: "high" },
  { pattern: /\bfind\b[^\n|;&]*\s-(?:delete|exec\s+rm)\b/, signal: "destructive-command", level: "high" },
  { pattern: /\bgit\s+(?:clean\s+-[A-Za-z]*f|reset\s+--hard|checkout\s+--\s|restore\s+(?:--source|--staged\s+--worktree|\.))/,
    signal: "destructive-command", level: "high" },
  { pattern: /(?:^|[;&|]\s*|\s)(?:sudo|doas|su|pkexec)\s/, signal: "privilege-escalation", level: "high" },
  { pattern: /\b(?:curl|wget)\b[^\n;]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/, signal: "pipe-to-shell", level: "high" },
  { pattern: /\bgit\s+push\b[^\n;&|]*(?:\s--force(?:-with-lease)?\b|\s-f\b|\s\+\S)/, signal: "force-push", level: "high" },
  { pattern: /\bgit\s+(?:rebase|filter-branch|filter-repo|commit\s+[^\n]*--amend|push\s[^\n]*--delete)\b/, signal: "history-rewrite", level: "medium" },
  { pattern: /\b(?:npm|pnpm|yarn|cargo|twine|gem)\s+publish\b|\bdocker\s+push\b|\bgh\s+release\s+create\b/, signal: "publish", level: "high" },
  { pattern: /\bchmod\s+(?:-R\s+)?(?:777|a\+w)|\bch(?:mod|own)\s+-R\b/, signal: "destructive-command", level: "medium" },
  { pattern: /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add)\b|\bpip3?\s+install\b|\b(?:apt|apt-get|dnf|yum|brew|pacman)\s+(?:install|-S)\b|\bcargo\s+install\b|\bnpx\s/,
    signal: "package-install", level: "medium" },
  { pattern: /(?<![\w./~-])(?:curl|wget|ssh|scp|sftp|rsync|nc|ncat|telnet|ftp)\b|\bgit\s+(?:push|pull|fetch|clone)\b/, signal: "network", level: "medium" },
];

const SENSITIVE_SEGMENT = /^(?:\.git|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.config\/gcloud)$/;
const SENSITIVE_NAME = /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|authorized_keys|known_hosts|credentials(?:\.json)?|secrets?\.(?:json|ya?ml|toml)|.*\.(?:pem|key|p12|pfx|keystore))$/i;

/** At most this many command words are checked as paths (each may hit the file system once). */
const COMMAND_PATH_WORDS = 64;
const DEVICE_PATHS = new Set(["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/zero", "/dev/urandom", "/dev/random"]);

/**
 * The real path of `target`: symlinks resolved for the longest existing
 * prefix, the rest appended lexically. A dangling symlink is followed to
 * where it points. Falls back to the lexical path.
 */
function realPathOf(target: string): string {
  let current = target;
  const rest: string[] = [];
  for (let depth = 0; depth < 64; depth++) {
    try {
      return path.join(realpathSync.native(current), ...rest.reverse());
    } catch {
      let link: string | undefined;
      try { link = readlinkSync(current); } catch { link = undefined; }
      if (link !== undefined) {
        // A dangling symlink: continue from its target (relative to the link's real directory).
        current = path.resolve(realPathOf(path.dirname(current)), link);
        continue;
      }
      const parent = path.dirname(current);
      if (parent === current) return target;
      rest.push(path.basename(current));
      current = parent;
    }
  }
  return target;
}

/** Whether `target` lies outside `workspace`, lexically or once symlinks are resolved. */
function outsideWorkspace(workspace: string, realWorkspace: string, target: string): boolean {
  const escapes = (base: string, item: string) => {
    const relative = path.relative(base, item);
    return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  };
  return escapes(workspace, target) || escapes(realWorkspace, realPathOf(target));
}

function sensitivePath(target: string): boolean {
  const segments = target.split(/[\\/]+/);
  return segments.some((segment) => SENSITIVE_SEGMENT.test(segment)) || SENSITIVE_NAME.test(segments.at(-1) ?? "");
}

/**
 * Words of a shell command that name files: absolute, home-relative or
 * relative paths, `--opt=path` values and sensitive file names. A lexical
 * approximation (quotes are stripped, substitutions are not expanded); URLs,
 * options and device files are skipped.
 */
function commandPathWords(command: string): string[] {
  const words: string[] = [];
  for (const piece of command.split(/[\s|&;<>()`]+/)) {
    if (words.length >= COMMAND_PATH_WORDS) break;
    let word = piece.replace(/^[0-9]*$/, "").replace(/["']/g, "");
    if (!word) continue;
    if (word.startsWith("-")) {
      const eq = word.indexOf("=");
      if (eq < 0) continue;
      word = word.slice(eq + 1);
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) word = word.slice(word.indexOf("=") + 1);
    word = word.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, "~");
    if (!word || word.includes("://") || word.includes("$") || DEVICE_PATHS.has(word)) continue;
    const looksLikePath = word.startsWith("/") || word === "~" || word.startsWith("~/") || word.startsWith("./") ||
      word === ".." || word.startsWith("../") || word.includes("/") || sensitivePath(word);
    if (looksLikePath) words.push(word);
  }
  return words;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function cut(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function countLines(value: string): number {
  if (!value) return 0;
  const lines = value.split("\n").length;
  return value.endsWith("\n") ? lines - 1 : lines;
}

/** Changed lines between two texts: the lines left after trimming the common head and tail. */
function lineDelta(before: string, after: string): { additions: number; deletions: number } | undefined {
  if (before.length + after.length > RISK_LIMITS.diffInput) return undefined;
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return { additions: b.length - head - tail, deletions: a.length - head - tail };
}

/** Line counts of a `*** Begin Patch` patch (the applyPatch format) and of unified diffs. */
function patchStat(patch: string): { files: number; additions: number; deletions: number; paths: string[]; deletes: boolean } | undefined {
  if (patch.length > RISK_LIMITS.diffInput) return undefined;
  let files = 0, additions = 0, deletions = 0, deletes = false;
  const paths: string[] = [];
  for (const line of patch.split("\n")) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      files++;
      paths.push(header[2]!.trim());
      if (header[1] === "Delete") deletes = true;
      continue;
    }
    const unified = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (unified) { if (unified[1] !== "/dev/null") { files++; paths.push(unified[1]!.trim()); } continue; }
    if (line.startsWith("--- ") || line.startsWith("*** ")) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return files || additions || deletions ? { files, additions, deletions, paths, deletes } : undefined;
}

/**
 * The risk descriptor of an approval request. `args` must already be redacted
 * (it provides every displayed string). `rawArgs` is read for line counts, rule
 * signals and path checks only: numbers and signal codes leave this function,
 * never raw text. The descriptor is display-only; it never decides a request.
 */
export function approvalRisk(request: {
  kind: string;
  tool: string;
  args: Record<string, unknown>;
  rawArgs?: unknown;
  workspace?: string | null;
  truncated?: boolean;
}): ApprovalRisk {
  const args = request.args ?? {};
  const input = record(args.input);
  const raw = record(request.rawArgs);
  const rawInput = record(raw.input);
  const bare = unwrapDelegateTool(request.tool);
  const lower = bare.toLowerCase();
  const signals = new Set<ApprovalRiskSignal>();
  let level: ApprovalRiskLevel = "low";
  const raise = (next: ApprovalRiskLevel, signal?: ApprovalRiskSignal) => {
    if (LEVEL_ORDER[next] > LEVEL_ORDER[level]) level = next;
    if (signal) signals.add(signal);
  };
  const workspace = request.workspace ? path.resolve(request.workspace) : undefined;
  const acpKind = typeof args.kind === "string" ? args.kind : undefined;

  // Paths, from the redacted arguments only.
  const found: string[] = [];
  const addPath = (value: unknown) => { if (typeof value === "string" && value.trim()) found.push(value.trim()); };
  for (const source of [args, input]) {
    for (const key of ["path", "file", "filePath", "file_path", "notebook_path", "target", "destination", "source"]) addPath(source[key]);
    for (const key of ["paths", "files"]) if (Array.isArray(source[key])) (source[key] as unknown[]).forEach(addPath);
  }
  if (Array.isArray(args.locations)) for (const item of args.locations) addPath(typeof item === "string" ? item : record(item).path);
  if (Array.isArray(args.content)) for (const item of args.content) if (record(item).type === "diff") addPath(record(item).path);
  const fileSystem = record(args.fileSystem);
  for (const key of ["read", "write"]) if (Array.isArray(fileSystem[key])) (fileSystem[key] as unknown[]).forEach(addPath);

  // Line counts, from the raw arguments (numbers only leave this function).
  let diffStat: ApprovalRisk["diffStat"];
  let patchDeletes = false;
  const rawPatch = typeof raw.patch === "string" ? raw.patch : typeof rawInput.patch === "string" ? rawInput.patch : undefined;
  const patch = rawPatch === undefined ? undefined : patchStat(rawPatch);
  if (patch) {
    diffStat = { files: patch.files, additions: patch.additions, deletions: patch.deletions };
    patchDeletes = patch.deletes;
    const shown = typeof args.patch === "string" ? patchStat(args.patch) : undefined;
    for (const item of shown?.paths ?? []) found.push(item);
  }
  const edit = (before: unknown, after: unknown) => typeof before === "string" && typeof after === "string" ? lineDelta(before, after) : undefined;
  if (!diffStat) {
    const single = edit(raw.oldString ?? rawInput.old_string ?? raw.old_string, raw.newString ?? rawInput.new_string ?? raw.new_string);
    const multi = Array.isArray(rawInput.edits) ? rawInput.edits.map((item) => edit(record(item).old_string, record(item).new_string)) : [];
    const diffs = Array.isArray(raw.content) ? raw.content.map(record).filter((item) => item.type === "diff")
      .map((item) => edit(typeof item.oldText === "string" ? item.oldText : "", item.newText)) : [];
    if (single) diffStat = { files: 1, ...single };
    else if (multi.length && multi.every(Boolean)) {
      diffStat = { files: 1, additions: multi.reduce((sum, item) => sum + item!.additions, 0),
        deletions: multi.reduce((sum, item) => sum + item!.deletions, 0) };
    } else if (diffs.length && diffs.every(Boolean)) {
      diffStat = { files: diffs.length, additions: diffs.reduce((sum, item) => sum + item!.additions, 0),
        deletions: diffs.reduce((sum, item) => sum + item!.deletions, 0) };
    } else {
      const content = typeof raw.content === "string" ? raw.content : typeof rawInput.content === "string" ? rawInput.content : undefined;
      if (content !== undefined && content.length <= RISK_LIMITS.diffInput) diffStat = { files: 1, additions: countLines(content) };
    }
  }

  // Action. `command` (redacted) is displayed; `rawCommand` only feeds rule signals and checks.
  const command = text(args.command) ?? text(input.command) ?? text(args.cmd);
  const rawCommand = text(raw.command) ?? text(rawInput.command) ?? text(raw.cmd);
  let action: ApprovalAction;
  if (request.kind === "input" || request.kind === "elicitation") action = "input";
  else if (request.kind === "permission" || bare === "Codex permissions") action = "permission";
  else if (command || lower === "bash" || acpKind === "execute") action = "execute";
  else if (acpKind === "delete") action = "delete";
  else if (acpKind === "move") action = "move";
  else if (acpKind === "fetch" || lower === "webfetch" || lower === "websearch") action = "fetch";
  else if (acpKind === "read" || acpKind === "search") action = "read";
  else if (bare === "call_mcp_tool" || /^mcp_/i.test(bare)) action = "mcp";
  else if (/^browser/i.test(bare)) action = "browser";
  else if (lower === "task" || lower === "agent" || lower === "delegate_task") action = "agent";
  else if (lower === "writefile" || lower === "write") action = diffStat?.deletions === undefined ? "write" : "edit";
  else if (acpKind === "edit" || bare === "Codex file changes" || lower === "editfile" || lower === "edit" || lower === "multiedit" ||
    lower === "notebookedit" || lower === "applypatch" || diffStat) action = patchDeletes && !diffStat?.additions ? "delete" : "edit";
  else action = "other";

  // Paths: workspace-relative when inside, flagged when outside (symlinks
  // resolved) or sensitive.
  const realWorkspace = workspace ? realPathOf(workspace) : undefined;
  const isOutside = (target: string) => Boolean(workspace) && outsideWorkspace(workspace!, realWorkspace!, target);
  const isSensitive = (target: string) => sensitivePath(target) || (path.isAbsolute(target) && sensitivePath(realPathOf(target)));
  const paths: string[] = [];
  for (const item of found) {
    const resolved = workspace ? path.resolve(workspace, item) : item;
    const relative = workspace ? path.relative(workspace, resolved) : item;
    const outside = isOutside(resolved);
    const lexicalOutside = Boolean(workspace) && (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
    const shown = redactSecretsInString(lexicalOutside || !workspace ? resolved : relative || ".");
    if (outside) raise("high", "outside-workspace");
    if (isSensitive(lexicalOutside || !workspace ? resolved : relative) || isSensitive(resolved)) {
      raise(action === "read" ? "medium" : "high", "sensitive-path");
    }
    if (!paths.includes(shown)) paths.push(shown);
  }

  // Level by action.
  let cwd: string | undefined;
  let network = args.network !== undefined && args.network !== false && args.network !== null;
  if (action === "input") {
    if (args.mode === "url" || text(args.url)) raise("medium", "external-url");
  } else if (action === "permission") {
    raise("high", "permission-grant");
  } else if (action === "execute") {
    const shownCwd = text(args.cwd) ?? text(input.cwd);
    const checkedCwd = text(raw.cwd) ?? text(rawInput.cwd) ?? shownCwd;
    cwd = shownCwd ? redactSecretsInString(workspace ? path.resolve(workspace, shownCwd) : shownCwd) : workspace;
    const base = checkedCwd ? (workspace ? path.resolve(workspace, checkedCwd) : path.resolve(checkedCwd)) : workspace;
    if (checkedCwd && base && isOutside(base)) raise("high", "outside-workspace");
    // Rules, syntax and argument checks read the command that would run, not the one shown.
    const checked = rawCommand ?? command;
    if (!checked) raise("medium");
    else {
      // Arguments that name files: sensitive or outside-workspace paths (symlinks resolved).
      let pathArgument = false;
      for (const word of commandPathWords(checked)) {
        const expanded = word === "~" ? homedir() : word.startsWith("~/") ? path.join(homedir(), word.slice(2)) : word;
        const target = path.isAbsolute(expanded) ? expanded : base ? path.resolve(base, expanded) : undefined;
        if (isSensitive(expanded) || (target && isSensitive(target))) { raise("high", "sensitive-path"); pathArgument = true; }
        if (target && isOutside(target)) { raise("high", "outside-workspace"); pathArgument = true; }
      }
      if (isSafeInspectCommand(checked) && !network && !pathArgument) signals.add("read-only-command");
      else {
        raise("medium", SHELL_META.test(checked) ? "shell-syntax" : undefined);
        for (const rule of COMMAND_RULES) {
          if (!rule.pattern.test(checked)) continue;
          raise(rule.level, rule.signal);
          if (rule.signal === "network" || rule.signal === "pipe-to-shell" || rule.signal === "package-install" || rule.signal === "publish") network = true;
        }
      }
      // The command shown is not the command that would run: redaction changed a
      // command with shell syntax (a substitution may hide behind "[redacted]"),
      // or a bound cut it. Never approve unseen shell code at a lower level.
      const cutShown = Boolean(command) && (command!.endsWith(PAYLOAD_TRUNCATED_MARKER) || command!.length > RISK_LIMITS.command);
      const changed = rawCommand !== undefined && command !== rawCommand;
      if (cutShown || (changed && SHELL_META.test(rawCommand!)) || (rawCommand !== undefined && !command)) raise("high", "hidden-content");
    }
  } else if (action === "delete") raise("high", "deletes-files");
  else if (action === "read") { /* low unless a path above raised it */ }
  else if (action === "fetch") { raise("medium"); network = true; }
  else if (action === "other") raise("medium", GENERIC_FALLBACK_TOOL.test(bare) ? "unrecognized-tool" : undefined);
  else raise("medium");
  if (patchDeletes) raise("high", "deletes-files");
  if (network) raise("medium", "network");
  if (request.truncated) raise("medium", "truncated");

  const firstPath = paths[0];
  const more = paths.length > 1 ? ` and ${paths.length - 1} more` : "";
  const url = text(args.url) ?? text(input.url);
  let host = "";
  if (url) { try { const parsed = new URL(url); host = `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`; } catch { host = ""; } }
  const mcpServer = text(input.ServerName) ?? text(input.serverName) ?? text(args.serverName) ?? text(args.server);
  const mcpTool = text(input.ToolName) ?? text(input.toolName) ?? text(args.toolName);
  const commandLine = command ? command.split("\n", 1)[0]!.trim() + (command.includes("\n") ? " …" : "") : "";
  const summary = action === "execute" ? (commandLine ? `Run ${commandLine}` : `Run a command (${bare})`)
    : action === "edit" ? (firstPath ? `Edit ${firstPath}${more}` : "Edit files")
      : action === "write" ? (firstPath ? `Write ${firstPath}${more}` : "Write a file")
        : action === "delete" ? (firstPath ? `Delete ${firstPath}${more}` : "Delete files")
          : action === "move" ? (firstPath ? `Move ${firstPath}${more}` : "Move files")
            : action === "read" ? (firstPath ? `Read ${firstPath}${more}` : `Read with ${bare}`)
              : action === "fetch" ? (host ? `Fetch ${host}` : `Access the network (${bare})`)
                : action === "mcp" ? `Call MCP tool ${[mcpServer, mcpTool].filter(Boolean).join("/") || bare}`
                  : action === "browser" ? `Browser: ${bare}`
                    : action === "agent" ? `Start a helper agent (${bare})`
                      : action === "permission" ? "Grant additional permissions for this turn"
                        : action === "input" ? "Answer a question"
                          : `Use ${bare}`;

  return {
    level, action, summary: cut(redactSecretsInString(summary.replace(/\s+/g, " ")), RISK_LIMITS.summary),
    ...(command ? { command: cut(command, RISK_LIMITS.command) } : {}),
    ...(cwd ? { cwd } : {}),
    ...(paths.length ? { paths: paths.slice(0, RISK_LIMITS.paths).map((item) => cut(item, RISK_LIMITS.path)) } : {}),
    ...(paths.length > RISK_LIMITS.paths ? { pathsTruncated: true as const } : {}),
    ...(diffStat ? { diffStat } : {}),
    ...(network ? { network: true as const } : {}),
    signals: [...signals],
  };
}
