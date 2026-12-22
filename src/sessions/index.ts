import { isExternalRuntime, type ExternalRuntimeId, type RuntimeConfiguration, type RuntimeLink, type RuntimeSelection } from "../runtime/agent.js";
// PENGUIN: robust JSONL session store.
// One `<id>.jsonl` per session under <penguinHome>/sessions.
// Line 1 is the session meta; subsequent lines are events. Writes are
// serialized per file (shared write queue and file lock). See ./log.ts for the
// file layout, in-place appends and how full files continue in history
// segments. Secret/env values are never logged.

import fsPromises from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { withFileLock } from "../util/fileLock.js";
import {
  activeBytes, appendLine, canAppend, commitLog, headerBytes, isMaintenanceEvent, MAX_EVENTS_PER_SESSION, MAX_HISTORY_SEGMENTS,
  MAX_SESSION_BYTES, openLog, readHeader, readLog, removeLog, retainLog, rewriteHeader, splitLines, type Header, type HeaderFile, type SessionLog,
} from "./log.js";
import { responseVariants, selectedSessionEvents } from "./variants.js";
import type { ReasoningMode } from "../llm/reasoning.js";
import type { SourceReference } from "../sources.js";

export { StreamingRedactor, type StreamingRedactorOptions, type StreamingRedactorUpdate } from "./streaming-redactor.js";

export const DEFAULT_SESSIONS_DIR_NAME = "sessions";
/** Sidechat records (src/desktop/sidechat.ts), one `<sessionId>.json` per conversation, deleted with it. */
export const SIDECHATS_DIR_NAME = "sidechats";
/** Conversation artifacts (src/desktop/artifacts.ts), one `<sessionId>/` folder per conversation, deleted with it. */
export const ARTIFACTS_DIR_NAME = "artifacts";
/** Helper-agent transcripts (src/subagents/transcript.ts), one `<sessionId>/` folder per conversation, deleted with it. */
export const SUBAGENT_TRANSCRIPTS_DIR_NAME = "subagent-transcripts";
/** Turn checkpoints (src/desktop/workbench.ts), one `<sessionId>/` folder per conversation, deleted with it. */
export const TURN_CHECKPOINTS_DIR_NAME = "turn-checkpoints";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SessionEventType = "user" | "assistant" | "tool" | "system" | "meta";

export interface ChatSettings {
  goal?: string | null;
  reasoning?: ReasoningMode;
  model?: { provider: string; model: string; connection?: string } | null;
  /** Desktop permission preset chosen for this chat. */
  permissionPreset?: "read-only" | "workspace-write" | "full-access" | "custom";
  compact?: boolean;
  /** The external runtime's model and effort; `null` clears an earlier choice. */
  runtimeSelection?: RuntimeSelection | null;
  runtimeConfiguration?: RuntimeConfiguration;
  /** Focus instructions recorded in compaction markers for this chat. */
  compactFocus?: string | null;
}

/** Paths are bounded; the counts are complete. */
export interface CheckpointRestoreRecord {
  checkpointId: string;
  turnId: string;
  eventIndex: number;
  restored: string[];
  restoredCount: number;
  skipped: Array<{ path: string; reason: string }>;
  skippedCount: number;
}

export interface SessionEvent {
  type: SessionEventType;
  role?: "user" | "assistant" | "tool" | "system";
  content?: string;
  reasoning?: string;
  responseVariant?: { eventIndex: number; id: string };
  variantSelection?: { eventIndex: number; id: string };
  reverted?: "undo" | "discarded";
  command?: { name: string; skillId?: string };
  /** A user message that was queued guidance during a native run. */
  guidance?: { id: string };
  /** A message from Code Penguin with background task results, not from the user. */
  background?: import("../core/guidance.js").BackgroundMarker;
  /** Audit record of files a user restored from a turn checkpoint (`meta` events only). */
  checkpointRestore?: CheckpointRestoreRecord;
  chatSettings?: ChatSettings;
  runtimeSegments?: RuntimeLink[];
  runtimeHandoff?: boolean;
  attachments?: SourceReference[];
  tool_calls?: Array<{
    id?: string;
    name: string;
    args: Record<string, unknown>;
  }>;
  tool_call_id?: string;
  name?: string;
  timestamp: string;
  [key: string]: unknown;
}

export function chatSettings(events: readonly SessionEvent[]): ChatSettings {
  let settings: ChatSettings = {};
  for (const event of events) {
    if (event.type !== "meta") continue;
    if (event.runtimeSegments) settings = settings.goal ? { goal: settings.goal } : {};
    if (event.chatSettings) Object.assign(settings, event.chatSettings);
  }
  if (settings.model?.provider === "mock") settings.model = null;
  return settings;
}

const LEGACY_RUNTIME_LABELS: Record<ExternalRuntimeId, string> = {
  codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode", claude: "Claude Code",
};

/** Event indexes exclude the JSONL file header. Legacy links never split a transcript. */
export function runtimeSegments(events: readonly SessionEvent[], nativeId?: string): RuntimeLink[] {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type !== "meta") continue;
    if (event.runtimeSegments) return event.runtimeSegments;
    const link = event.runtimeLink as Partial<RuntimeLink> | undefined;
    if (link && isExternalRuntime(link.runtime) && typeof link.threadId === "string" && link.threadId) {
      return [{ runtime: link.runtime, threadId: link.threadId, startEventIndex: 0,
        label: LEGACY_RUNTIME_LABELS[link.runtime] }];
    }
  }
  return nativeId ? [{ runtime: "penguin", threadId: nativeId, startEventIndex: 0, label: "Penguin" }] : [];
}

export function runtimeLink(events: readonly SessionEvent[]) {
  return runtimeSegments(events).at(-1);
}

/** Atomically publish both sides of the boundary, after the destination has accepted the handoff. */
export async function appendRuntimeSegment(session: Session, target: Omit<RuntimeLink, "startEventIndex">,
  handoff: string, settings: ChatSettings) {
  const timestamp = nowIso();
  const expected = session.events.filter((event) => !(event.type === "meta" && event.id === session.id));
  // Returns the saved handoff divider (a system event) and the segment boundary.
  return writeSessionEvents(session, (events) => {
    if (JSON.stringify(events) !== JSON.stringify(expected)) throw new Error("Chat changed during handoff. Reopen it and try again.");
    const segments = runtimeSegments(events, session.id);
    return [
      { type: "system", role: "system", runtimeHandoff: true, content: handoff, timestamp },
      { type: "meta", runtimeSegments: [...segments, { ...target, startEventIndex: events.length }], chatSettings: settings, timestamp },
    ];
  });
}

export interface SessionUsage {
  messageCount: number;
  toolCallCount: number;
  totalChars: number;
  lastActivity: string;
}

export interface SessionTokenUsage {
  reported: Record<string, number>;
  estimated: Record<string, number>;
  legacy: Record<string, number>;
  availability: "available" | "unavailable";
}

/**
 * A chat that works in its own Git worktree. `Session.workspace` is then the worktree folder; trust, preferences and
 * configuration resolve through `projectWorkspace`.
 */
export interface SessionWorktree {
  /** Absolute worktree folder; equals Session.workspace. */
  path: string;
  /** Local branch of the worktree. */
  branch: string;
  /** Branch or commit the worktree started from. */
  base: string;
  /** The project folder the worktree belongs to. */
  projectWorkspace: string;
  createdAt: string;
}

/** A stored worktree record, or undefined when the header holds none or a malformed one. */
export function sessionWorktree(value: unknown): SessionWorktree | undefined {
  if (!isPlainObject(value)) return undefined;
  const { path: folder, branch, base, projectWorkspace, createdAt } = value;
  if ([folder, branch, base, projectWorkspace, createdAt].some((item) => typeof item !== "string" || !item || item.length > 4096)) return undefined;
  if (!path.isAbsolute(folder as string) || !path.isAbsolute(projectWorkspace as string)) return undefined;
  return { path: folder as string, branch: branch as string, base: base as string, projectWorkspace: projectWorkspace as string,
    createdAt: createdAt as string };
}

export interface SessionMeta {
  id: string;
  createdAt: string;
  updatedAt: string;
  workspace: string;
  worktree?: SessionWorktree;
  projectId?: string;
  model: string;
  title?: string;
  messageCount: number;
  attachmentCount: number;
  parentSessionId?: string;
  branchType?: "fork" | "edit" | "regenerate";
  branchFromEventIndex?: number;
}

/** Bounded, redacted picker preview kept in the session header. */
export interface SessionPreview {
  firstPrompt?: string;
  lastMessage?: string;
  lastRole?: "user" | "assistant";
}

const PREVIEW_CHARS = 200;

function previewText(value: string | undefined): string | undefined {
  const text = value?.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  const clipped = text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text;
  return redactSecretsInString(clipped);
}

/** Compute the picker preview from canonical events (selected variants, visible turns only). */
export function sessionPreview(events: SessionEvent[], selected = selectedSessionEvents(events)): SessionPreview {
  let firstPrompt: string | undefined;
  let last: SessionEvent | undefined;
  for (const { event } of selected) {
    if (event.reverted || event.runtimeHandoff) continue;
    // Background results are Code Penguin's messages, not the user's prompt.
    if (event.type === "user" && event.role === "user" && event.background) continue;
    if (event.type === "user" && event.role === "user") {
      firstPrompt ??= previewText(event.content);
      last = event;
    } else if (event.type === "assistant" && event.role === "assistant" && event.content?.trim()) last = event;
  }
  const lastMessage = previewText(last?.content);
  return { ...(firstPrompt ? { firstPrompt } : {}), ...(lastMessage ? { lastMessage, lastRole: last!.role as "user" | "assistant" } : {}) };
}

export interface Session {
  id: string;
  createdAt: string;
  updatedAt: string;
  workspace: string;
  worktree?: SessionWorktree;
  projectId?: string;
  parentSessionId?: string;
  branchType?: "fork" | "edit" | "regenerate";
  branchFromEventIndex?: number;
  model: string;
  title?: string;
  attachments: SourceReference[];
  messages: SessionMessage[];
  events: SessionEvent[];
  runtimeSegments: RuntimeLink[];
  usage: SessionUsage;
  /** Internal: absolute path of the session file. */
  readonly filePath: string;
}

export interface SessionMessage {
  attachments?: SourceReference[];
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{ id?: string; name: string; args: Record<string, unknown> }>;
  tool_call_id?: string;
  /** Reasoning returned with an assistant turn, for providers that need it replayed. */
  reasoning?: string;
}

export interface CreateSessionOptions {
  workspace: string;
  model: string;
  penguinHome?: string;
  title?: string;
  projectId?: string;
  parentSessionId?: string;
  branchType?: "fork" | "edit" | "regenerate";
  branchFromEventIndex?: number;
  attachments?: SourceReference[];
}

export interface CreateSessionBranchOptions {
  source: Session;
  /** Number of source events to copy, excluding the selected event when branching there. */
  eventCount: number;
  branchType: "fork" | "edit";
  branchFromEventIndex?: number;
  penguinHome?: string;
  title?: string;
}

export interface AppendSessionEventOptions {
  session: Session;
  event: Omit<SessionEvent, "timestamp">;
}

export interface LoadSessionOptions {
  id: string;
  penguinHome?: string;
  workspace?: string;
}

export interface ListSessionsOptions {
  penguinHome?: string;
  workspace?: string;
  projectId?: string;
  projects?: readonly { id: string; workspace: string | null }[];
}

export interface DeleteSessionOptions {
  id: string;
  penguinHome?: string;
}

// ---------------------------------------------------------------------------
// Bounds (kept small so JSONL stays practical)
// ---------------------------------------------------------------------------

const MAX_EVENT_BYTES = 64 * 1024;
const REASONING_OMITTED_MARKER = "[reasoning omitted: session size limit]";

function nowIso(): string {
  return new Date().toISOString();
}

function safeId(): string {
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(6).toString("hex");
  return `${stamp}-${rand}`;
}

function sessionsDir(penguinHome: string): string {
  return path.join(penguinHome, DEFAULT_SESSIONS_DIR_NAME);
}

function validateSessionId(id: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/i.test(id)) {
    throw new Error(`Invalid session id: ${JSON.stringify(id)}`);
  }
}

function sessionFilePath(penguinHome: string, id: string): string {
  validateSessionId(id);
  return path.join(sessionsDir(penguinHome), `${id}.jsonl`);
}

function penguinHomeDefault(): string {
  return path.join(process.env.HOME || os.homedir(), ".penguin");
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Lower-cased key without separators: `x-api-key`, `X_API_KEY` and `xApiKey` all read `xapikey`. */
function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/[-_.\s]/g, "");
}

const SECRET_KEY_PARTS = ["apikey", "secret", "token", "authorization", "credential", "password", "passwd", "privatekey",
  "cookie", "accesskey", "sessionkey", "signingkey", "clientkey"];

function isSecretKey(key: string): boolean {
  const nk = normalizedKey(key);
  return SECRET_KEY_PARTS.some((part) => nk.includes(part)) || nk === "auth" || nk === "pwd" || nk === "passphrase"
    // `pass`, `DB_PASS`, `smtp-pass`, `dbPass`; not `bypass` or `compass`.
    || /(?:^|[_-])pass$/i.test(key) || /[a-z0-9]Pass$/.test(key);
}

/**
 * A command-line item whose NEXT item is a credential: `--password`, `--api-key`,
 * `--github-token`. `--max-tokens` and `--bypass` are not.
 */
const CREDENTIAL_FLAG_ITEM_RE = /^--?(?:[A-Za-z0-9]+[-_])*(?:password|passwd|pass|pwd|token|secret|api-?key|access-?key|credentials?)$/i;
/** `-u` / `--user` (curl and friends): the next item is a credential only in its `user:password` shape. */
const USER_FLAG_ITEM_RE = /^(?:-u|--user|--proxy-user)$/;

/**
 * The redacted form of a split command-line item, given the item before it:
 * `["--password", "x"]` and `["curl", "-u", "bob:x"]`. Undefined when it is no credential.
 */
function redactedArgument(previous: unknown, item: unknown): string | undefined {
  if (typeof previous !== "string" || item === null || item === undefined || typeof item === "object") return undefined;
  const flag = previous.trim();
  if (CREDENTIAL_FLAG_ITEM_RE.test(flag)) return "[redacted]";
  if (USER_FLAG_ITEM_RE.test(flag) && typeof item === "string") {
    const colon = item.indexOf(":");
    if (colon >= 0) return `${item.slice(0, colon)}:[redacted]`;
  }
  return undefined;
}

/** Redact each list item, replacing the credential that follows a credential flag. */
function redactArgumentList<T>(items: readonly T[], each: (item: T) => unknown): unknown[] {
  return items.map((item, index) => {
    const replaced = index > 0 ? redactedArgument(items[index - 1], item) : undefined;
    return replaced === undefined ? each(item) : redactSecretsInString(replaced);
  });
}

/** The name of a `{ name, value }` pair, whatever the case of its name key (`Name`, `KEY`). */
function pairNameOf(record: Record<string, unknown>): string | undefined {
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === "string" && PAIR_NAME_KEYS.includes(k.toLowerCase())) return v;
  }
  return undefined;
}

export function redactUnknown(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    if (key && isSecretKey(key)) return "[redacted]";
    return redactSecretsInString(value);
  }
  if (Array.isArray(value)) return redactArgumentList(value, (item) => redactUnknown(item));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    // { name: "Authorization", value: "Basic …" }: a secret-looking name hides its value.
    const pairName = pairNameOf(record);
    const secretPair = pairName !== undefined && isSecretKey(pairName);
    return Object.fromEntries(
      Object.entries(record).map(([k, v]) => [
        k,
        secretPair && PAIR_VALUE_KEYS.has(k.toLowerCase()) && v !== undefined && v !== null
          ? "[redacted]" : redactUnknown(v, k),
      ]),
    );
  }
  return value;
}

/** Keys whose object or list values are environment variables or headers: names stay, values never do. */
const VALUE_MAP_KEYS = new Set(["env", "environment", "envvars", "environmentvariables", "envvariables", "variables",
  "headers", "httpheaders", "requestheaders", "responseheaders", "extraheaders", "customheaders", "defaultheaders",
  "cookies", "secrets", "credentials"]);

function isValueMapKey(key: string | undefined): boolean {
  return key !== undefined && VALUE_MAP_KEYS.has(normalizedKey(key));
}

/** Keys that name a token count rather than a token; their numeric values stay. */
function isTokenCountKey(key: string): boolean {
  const nk = normalizedKey(key);
  if (/secret|password|passwd|apikey|accesskey|privatekey/.test(nk)) return false;
  return /tokens|tokencount|tokenlimit|tokenbudget/.test(nk);
}

/** Sibling keys that hold the value of a `{ name, value }` pair. */
const PAIR_VALUE_KEYS = new Set(["value", "values", "val"]);
/** Sibling keys that name a `{ name, value }` pair. */
const PAIR_NAME_KEYS = ["name", "key", "header", "field"];

export const REDACTED_PAYLOAD_LIMITS = Object.freeze({
  /** Longest string kept in a redacted payload. */
  stringChars: 4096,
  /** Most array items or object keys kept per level, the omission marker included. */
  entries: 200,
  /** Deepest level kept. */
  depth: 8,
  /** Largest serialized payload; larger ones are replaced by a preview. */
  bytes: 64 * 1024,
});

/** Marks a string cut to REDACTED_PAYLOAD_LIMITS.stringChars. */
export const PAYLOAD_TRUNCATED_MARKER = "…[truncated]";
/** Object key that reports how many keys a level dropped. */
export const PAYLOAD_OMITTED_KEY = "…";

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

export interface RedactedPayload {
  value: unknown;
  /** True when a string, list, object level or the whole payload was cut; each cut is marked in `value`. */
  truncated: boolean;
}

/**
 * Redact a structured payload for in-memory storage and re-delivery (pending
 * approvals, replayed run events). Beyond redactUnknown it replaces the whole
 * value under a secret-looking key whatever its type, every value of
 * environment and header maps, the value of `{ name, value }` pairs whose name
 * looks secret, scrubs the exact `secrets` given (for example a run's MCP
 * tokens) and credentials inside strings, and bounds depth, entries and size.
 * Every cut is marked: strings end in `…[truncated]`, lists end in
 * `[n more entries omitted]`, objects gain a `…` key and an oversized payload
 * becomes `{ truncated: true, preview, bytes }`.
 */
export function redactPayloadDetailed(value: unknown, secrets: readonly string[] = []): RedactedPayload {
  const known = [...new Set(secrets.filter((item) => typeof item === "string" && item.length >= 4))]
    .sort((a, b) => b.length - a.length);
  let truncated = false;
  const limit = REDACTED_PAYLOAD_LIMITS.entries;
  const text = (input: string) => {
    let out = input;
    for (const secret of known) if (out.includes(secret)) out = out.split(secret).join("[redacted]");
    out = redactSecretsInString(out);
    if (out.length <= REDACTED_PAYLOAD_LIMITS.stringChars) return out;
    truncated = true;
    return `${out.slice(0, REDACTED_PAYLOAD_LIMITS.stringChars)}${PAYLOAD_TRUNCATED_MARKER}`;
  };
  /** At most `limit` entries; the last slot reports what was dropped. */
  const boundEntries = <T>(entries: T[]): { kept: T[]; omitted: number } => {
    if (entries.length <= limit) return { kept: entries, omitted: 0 };
    truncated = true;
    return { kept: entries.slice(0, limit - 1), omitted: entries.length - (limit - 1) };
  };
  const boundObject = (entries: [string, unknown][], map: (entry: [string, unknown]) => [string, unknown]) => {
    const { kept, omitted } = boundEntries(entries);
    const out = Object.fromEntries(kept.map(map));
    if (omitted) out[PAYLOAD_OMITTED_KEY] = `[${omitted} more keys omitted]`;
    return out;
  };
  const walk = (item: unknown, key: string | undefined, depth: number, valuesOnly: boolean): unknown => {
    const valueMap = isValueMapKey(key);
    // A secret-looking key that is not a name-keeping map (env, headers, secrets) loses its whole
    // value, whatever its type; numeric token counts (maxTokens, input_tokens) are not secrets.
    if (key && item !== null && item !== undefined && isSecretKey(key) && !valueMap
      && !(typeof item === "number" && isTokenCountKey(key))) {
      return "[redacted]";
    }
    if (typeof item === "string") return valuesOnly || valueMap ? "[redacted]" : text(item);
    if (item === null || item === undefined) return item;
    if (typeof item === "number" || typeof item === "boolean" || typeof item === "bigint") {
      return valuesOnly || valueMap ? "[redacted]" : typeof item === "bigint" ? item.toString() : item;
    }
    if (typeof item !== "object") return undefined;
    if (depth >= REDACTED_PAYLOAD_LIMITS.depth) { truncated = true; return "[nested value omitted]"; }
    const mapLike = valuesOnly || valueMap;
    if (Array.isArray(item)) {
      const { kept, omitted } = boundEntries(item);
      const out: unknown[] = kept.map((entry) => {
        // Header lists: [{ name, value }] keep the name only.
        if (mapLike && entry && typeof entry === "object" && !Array.isArray(entry)) {
          return boundObject(Object.entries(entry as Record<string, unknown>),
            ([k, v]) => [k, k.toLowerCase() === "name" || k.toLowerCase() === "key" ? walk(v, k, depth + 2, false) : "[redacted]"]);
        }
        return walk(entry, undefined, depth + 1, mapLike);
      });
      if (!mapLike) {
        // `["--password", "x"]`, `["curl", "-u", "bob:x"]`: the item after a credential flag goes.
        for (let index = 1; index < kept.length; index += 1) {
          const replaced = redactedArgument(kept[index - 1], kept[index]);
          if (replaced !== undefined) out[index] = redactSecretsInString(replaced);
        }
      }
      if (omitted) out.push(`[${omitted} more entries omitted]`);
      return out;
    }
    const record = item as Record<string, unknown>;
    // { name: "Authorization", value: "Basic …" } anywhere: a secret-looking name hides its value.
    const pairName = pairNameOf(record);
    const secretPair = !mapLike && pairName !== undefined && isSecretKey(pairName);
    return boundObject(Object.entries(record), ([k, v]) => [k, mapLike ? (v === undefined ? undefined : "[redacted]")
      : secretPair && PAIR_VALUE_KEYS.has(k.toLowerCase()) && v !== undefined && v !== null ? "[redacted]"
        : walk(v, k, depth + 1, false)]);
  };
  const out = walk(value, undefined, 0, false);
  const serialized = JSON.stringify(out) ?? "";
  const bytes = Buffer.byteLength(serialized);
  if (bytes <= REDACTED_PAYLOAD_LIMITS.bytes) return { value: out, truncated };
  const room = REDACTED_PAYLOAD_LIMITS.stringChars - PAYLOAD_TRUNCATED_MARKER.length;
  return { value: { truncated: true, preview: `${serialized.slice(0, room)}${PAYLOAD_TRUNCATED_MARKER}`, bytes }, truncated: true };
}

/** redactPayloadDetailed without the truncation flag. */
export function redactPayload(value: unknown, secrets: readonly string[] = []): unknown {
  return redactPayloadDetailed(value, secrets).value;
}

export function redactEvent(event: SessionEvent): SessionEvent {
  const out: SessionEvent = { ...event, type: event.type };
  if (event.content && typeof event.content === "string") {
    out.content = redactSecretsInString(event.content);
  }
  for (const [k, v] of Object.entries(event)) {
    if (k === "content") continue;
    // This metadata records how a count was measured and can only retain these two values.
    if (event.type === "meta" && k === "contextTokensSource" && (v === "reported" || v === "estimated")) continue;
    (out as Record<string, unknown>)[k] = redactUnknown(v, k);
  }
  if (out.tool_calls) {
    out.tool_calls = out.tool_calls.map((tc) => ({
      ...(tc.id ? { id: redactSecretsInString(tc.id) } : {}),
      name: tc.name,
      args: redactUnknown(tc.args) as Record<string, unknown>,
    }));
  }
  return out;
}

const AUTH_SECRET_RE = /(bearer\s{1,32})[A-Za-z0-9._~+/=-]{8,}/gi;
const PROVIDER_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const ASSIGNED_SECRET_RE =
  /((?:api[_-]?key|access[_-]?token|token|secret|password|passwd)["']?\s{0,32}[=:]\s{0,32})(["']?)([^\s"',;}]{6,})/gi;
/**
 * `Authorization: <scheme> <credential>` and `Proxy-Authorization` headers, whatever the scheme.
 * Without a known scheme only a token-like value is redacted (see isBareAuthorizationToken), so
 * code such as `authorization = req.headers.authorization` survives.
 */
const AUTH_HEADER_RE =
  /((?:proxy-)?authorization["']?\s{0,32}[:=]\s{0,32}["']?)(?:(basic|bearer|digest|token|negotiate|ntlm|aws4-hmac-sha256)\s{1,32})?([^\s"',;]{1,4096})/gi;
/**
 * `Cookie:` / `Set-Cookie:` header values up to the end of the line or quote, only in the
 * `name=value` shape cookies have, so `cookie: req.headers.cookie` and prose stay.
 */
const COOKIE_HEADER_RE = /((?:set-)?cookie["']?\s{0,32}:\s{0,32}["']?)([!#$%&*+\-.^_`|~0-9A-Za-z]{1,256}=[^"'\r\n]{0,4096})/gi;
/** `Basic <base64 of user:password>` outside a header name. */
const BASIC_AUTH_RE = /(\bBasic\s{1,32})([A-Za-z0-9+/]{6,4096}={0,2})/g;
/** `scheme://user:password@host` URL user information. */
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]{0,31}:\/\/)([^\s/?#@:"'<>]{1,256}):([^\s/?#@"'<>]{1,1024})@/gi;
/** Environment assignments such as `AWS_SECRET_ACCESS_KEY=…`, `GITHUB_TOKEN=…`, `DB_PASSWORD=…` (upper case, as variables are named). */
const ENV_SECRET_RE =
  /(\b[A-Z][A-Z0-9]{0,63}(?:_[A-Z0-9]{1,63}){0,8}_(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?|AUTH)(?:_[A-Z0-9]{1,63}){0,8}\s{0,8}=\s{0,8})(["']?)([^\s"']{1,4096})/g;
/** Compound setting names such as `aws_secret_access_key = …` or `client_secret: …` (plain `secret:` prose is left to ASSIGNED_SECRET_RE). */
const SETTING_SECRET_RE =
  /(\b(?:[A-Za-z0-9]{1,32}_){0,4}(?:secret_access_key|access_key|private_key|api_key|secret_key|auth_token|access_token|refresh_token|client_secret|[A-Za-z0-9]{1,32}_(?:secret|password|passwd))(?:_[A-Za-z0-9]{1,32}){0,4}\s{0,8}[=:]\s{0,8})(["']?)([^\s"',;}]{1,4096})/gi;
/** Command-line flags that take a credential: `--password x`, `--token=x`, `--client-secret x`. */
const FLAG_SECRET_RE =
  /((?:^|[\s"'])--(?:[a-z0-9]{1,32}-){0,4}(?:password|passwd|pass|pwd|token|secret|api-?key|access-?key|auth|credentials?)(?:\s{1,32}|=))(["']?)([^\s"']{1,4096})/gi;
/** `-u user:password` / `--user user:password` (curl and friends). */
const USER_FLAG_RE = /((?:^|\s)(?:-u|--user|--proxy-user)(?:\s{1,32}|=)["']?[^\s:"']{1,256}:)([^\s"']{1,4096})/g;
/** Well-known credential formats: GitHub, AWS access key ids, Slack, Google API keys, npm, GitLab, Stripe. */
const KNOWN_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[abposr]-[A-Za-z0-9-]{10,255}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36,255}|glpat-[A-Za-z0-9_-]{20,255}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,255})\b/g;
/** JSON Web Tokens: `eyJ…` header, payload and (possibly empty) signature. */
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{0,4096}/g;

/**
 * Whether a schemeless `Authorization` value looks like a credential rather than code or prose:
 * at least 8 characters, a digit, and no `.`, `(` or `[` (property access, calls, indexing).
 */
function isBareAuthorizationToken(value: string): boolean {
  return value.length >= 8 && /\d/.test(value) && !/[.([]/.test(value);
}

/** Whether a `Basic` credential decodes to `user:password`. */
function isBasicCredential(value: string): boolean {
  if (value.length % 4 === 1) return false;
  const decoded = Buffer.from(value, "base64").toString("utf8");
  return decoded.includes(":") && !/[\u0000-\u001f\ufffd]/.test(decoded);
}

export function redactSecretsInString(s: string): string {
  return s
    .replace(PEM_PRIVATE_KEY_RE, "[redacted private key]")
    .replace(JWT_RE, "[redacted]")
    .replace(AUTH_HEADER_RE, (match, prefix: string, scheme: string | undefined, value: string) =>
      scheme || isBareAuthorizationToken(value) ? `${prefix}${scheme ? `${scheme} ` : ""}[redacted]` : match)
    .replace(COOKIE_HEADER_RE, "$1[redacted]")
    .replace(AUTH_SECRET_RE, "$1[redacted]")
    .replace(BASIC_AUTH_RE, (match, prefix: string, credential: string) => isBasicCredential(credential) ? `${prefix}[redacted]` : match)
    .replace(URL_USERINFO_RE, "$1$2:[redacted]@")
    .replace(PROVIDER_KEY_RE, "[redacted]")
    .replace(KNOWN_TOKEN_RE, "[redacted]")
    .replace(ENV_SECRET_RE, "$1$2[redacted]")
    .replace(SETTING_SECRET_RE, (match, prefix: string, quote: string, value: string) => value === "[redacted]" ? match : `${prefix}${quote}[redacted]`)
    .replace(FLAG_SECRET_RE, "$1$2[redacted]")
    .replace(USER_FLAG_RE, "$1[redacted]")
    .replace(ASSIGNED_SECRET_RE, '$1$2[redacted]');
}

const REASONING_EVENT_MARKER = "\n…[reasoning truncated to fit the session event limit]";
const RESPONSE_EVENT_MARKER = "\n…[response truncated to fit the session event limit]";
const TOOL_OUTPUT_EVENT_MARKER = "\n…[tool output truncated to fit the session event limit]";
const TOOL_ARGS_EVENT_MARKER = "\n…[tool arguments truncated to fit the session event limit]";
const TOOL_ARGS_TRUNCATED_VALUE = "[tool arguments truncated to fit the session event limit]";
/** Room tool calls keep in an event that also carries reasoning. */
const TOOL_CALLS_RESERVED_BYTES = 24 * 1024;
/** Short argument fields that identify a call in history and replay; trimmed last. */
const TOOL_ARGS_METADATA_KEYS = new Set([
  "path", "file", "command", "url", "uri", "query", "pattern", "agent", "runtime", "model", "title", "name", "id",
  "include", "glob", "ref", "reason", "format",
]);
const TOOL_ARGS_MAX_DEPTH = 6;
const TOOL_ARGS_NESTED_LIMIT = 512;
const TOOL_ARGS_PATH_LIMIT = 256;

/** Slice to at most `end` UTF-16 units without splitting a surrogate pair. */
export function sliceUtf16Safe(value: string, end: number): string {
  let cut = Math.max(0, Math.min(end, value.length));
  if (cut > 0 && cut < value.length) {
    const code = value.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
  }
  return value.slice(0, cut);
}

/**
 * The longest prefix of `value` that fits, followed by `marker`; `value`
 * itself when it fits whole. Returns "" when not even the marker fits.
 */
export function boundedString(value: string, marker: string, fits: (candidate: string) => boolean): string {
  if (fits(value)) return value;
  if (!fits(marker)) return "";
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(sliceUtf16Safe(value, middle) + marker)) low = middle;
    else high = middle - 1;
  }
  return sliceUtf16Safe(value, low) + marker;
}

/**
 * Keep as much reasoning as fits in one bounded session event. The truncation
 * is always visible in the transcript; reasoning is never dropped silently.
 */
function boundedReasoning(event: SessionEvent, limit: number): string {
  const source = event.reasoning ?? "";
  const fits = (value: string) =>
    Buffer.byteLength(JSON.stringify({ ...event, reasoning: value })) <= limit;
  if (!fits(REASONING_EVENT_MARKER)) return "";
  let low = 0;
  let high = source.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(sliceUtf16Safe(source, middle) + REASONING_EVENT_MARKER)) low = middle;
    else high = middle - 1;
  }
  return sliceUtf16Safe(source, low) + REASONING_EVENT_MARKER;
}

type StoredToolCall = NonNullable<SessionEvent["tool_calls"]>[number];

function capString(value: string, cap: number): string {
  if (value.length <= cap) return value;
  const candidate = sliceUtf16Safe(value, cap) + TOOL_ARGS_EVENT_MARKER;
  return Buffer.byteLength(candidate) < Buffer.byteLength(value) ? candidate : value;
}

/**
 * Copy `value`, capping string leaves longer than `cap`. Metadata fields keep
 * at most `metadataCap` characters (Infinity keeps them whole).
 */
function capArgs(value: unknown, cap: number, metadataCap: number, depth = 0, key?: string): unknown {
  if (typeof value === "string") {
    if (key !== undefined && TOOL_ARGS_METADATA_KEYS.has(key)) {
      return Number.isFinite(metadataCap) ? capString(value, metadataCap) : value;
    }
    return capString(value, cap);
  }
  if (depth >= TOOL_ARGS_MAX_DEPTH || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => capArgs(item, cap, metadataCap, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .map(([name, item]) => [name, capArgs(item, cap, metadataCap, depth + 1, name)]));
}

function longestString(value: unknown, depth = 0): number {
  if (typeof value === "string") return value.length;
  if (depth >= TOOL_ARGS_MAX_DEPTH || !value || typeof value !== "object") return 0;
  let longest = 0;
  for (const item of Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)) {
    longest = Math.max(longest, longestString(item, depth + 1));
  }
  return longest;
}

/** Replace large nested (non-string) argument values with a visible placeholder. */
function collapseNestedArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).map(([name, value]) => {
    if (!value || typeof value !== "object") return [name, value];
    const encoded = JSON.stringify(value);
    return [name, encoded !== undefined && Buffer.byteLength(encoded) > TOOL_ARGS_NESTED_LIMIT
      ? TOOL_ARGS_TRUNCATED_VALUE : value];
  }));
}

function withArgs(calls: StoredToolCall[], args: Array<Record<string, unknown>>): StoredToolCall[] {
  return calls.map((call, index) => ({ ...(call.id !== undefined ? { id: call.id } : {}), name: call.name, args: args[index] }));
}

/**
 * Shrink tool-call arguments only as far as `fits` requires. Ids, names and
 * short identifying fields (path, command, url, ...) are preserved first so
 * history displays and replay stay accurate. Returns fresh objects; the
 * caller's calls are never mutated. Events are redacted before this runs.
 */
export function boundedToolCalls(toolCalls: StoredToolCall[], fits: (candidate: StoredToolCall[]) => boolean): StoredToolCall[] {
  if (fits(toolCalls)) return toolCalls;
  const searchCap = (source: Array<Record<string, unknown>>, metadataCap: number) => {
    const build = (cap: number) => withArgs(toolCalls, source.map((args) => capArgs(args, cap, metadataCap) as Record<string, unknown>));
    let high = Math.max(0, ...source.map((args) => longestString(args)));
    if (!fits(build(0))) return undefined;
    let low = 0;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(build(middle))) low = middle;
      else high = middle - 1;
    }
    return build(low);
  };
  const original = toolCalls.map(({ args }) => args ?? {});
  // Pass 1: cap long argument strings; identifying fields stay whole.
  const capped = searchCap(original, Infinity);
  if (capped) return capped;
  // Pass 2: large nested objects and arrays become a visible placeholder.
  const collapsed = original.map(collapseNestedArgs);
  const flattened = searchCap(collapsed, Infinity);
  if (flattened) return flattened;
  // Pass 3: identifying fields are capped too, keeping a usable path.
  const bounded = searchCap(collapsed, TOOL_ARGS_PATH_LIMIT);
  if (bounded) return bounded;
  // Last resort: reduce the largest argument objects to a marker, one call at a time.
  const reduced = collapsed.map((args) => capArgs(args, 0, TOOL_ARGS_PATH_LIMIT) as Record<string, unknown>);
  const order = reduced.map((args, index) => ({ index, size: Buffer.byteLength(JSON.stringify(args)) }))
    .sort((a, b) => b.size - a.size);
  for (const { index } of order) {
    const args = original[index];
    reduced[index] = {
      ...(typeof args.path === "string" ? { path: sliceUtf16Safe(args.path, TOOL_ARGS_PATH_LIMIT) } : {}),
      _truncated: TOOL_ARGS_EVENT_MARKER.trim(),
    };
    const candidate = withArgs(toolCalls, reduced);
    if (fits(candidate)) return candidate;
  }
  for (const { index } of order) {
    reduced[index] = { _truncated: true };
    const candidate = withArgs(toolCalls, reduced);
    if (fits(candidate)) return candidate;
  }
  return withArgs(toolCalls, reduced);
}

// A partial provider snapshot can end before a sensitive value reaches its normal redaction threshold.
export function redactStreamingReasoning(text: string): string {
  return redactSecretsInString(text)
    .replace(/\bsk-[A-Za-z0-9_-]*$/i, "[redacted]")
    .replace(/(bearer\s{1,32})[A-Za-z0-9._~+/=-]*$/i, "$1[redacted]")
    .replace(/((?:api[_-]?key|access[_-]?token|token|secret|password|passwd)\s{0,32}[=:]\s{0,32}["']?)[^\s"',;]*$/i, "$1[redacted]");
}

function buildUsage(events: SessionEvent[], selected = selectedSessionEvents(events)): SessionUsage {
  let messageCount = 0;
  let toolCallCount = 0;
  let totalChars = 0;
  let lastActivity = "";
  for (const { event: ev } of selected) {
    if (ev.type === "user" || ev.type === "assistant" || ev.type === "tool") {
      messageCount++;
    }
    if (ev.type === "assistant" && ev.tool_calls) {
      toolCallCount += ev.tool_calls.length;
    }
    if (ev.content) totalChars += ev.content.length;
    if (ev.timestamp > lastActivity) lastActivity = ev.timestamp;
  }
  return { messageCount, toolCallCount, totalChars, lastActivity };
}

/** The header is a materialized index: these fields always follow from the canonical events. */
function derivedHeader(events: SessionEvent[], id: string, selected = selectedSessionEvents(events), usage = buildUsage(events, selected)) {
  return { runtimeSegments: runtimeSegments(events, id), messageCount: usage.messageCount, toolCallCount: usage.toolCallCount,
    totalChars: usage.totalChars, preview: sessionPreview(events, selected) };
}

const deriveHeader = (events: SessionEvent[], header: Header): Header => derivedHeader(events, String(header.id ?? ""));

/** The current header of a session file, normally without reading its events. Rejects when there is none. */
export function readSessionHeader(file: string): Promise<HeaderFile> {
  return readHeader(file, deriveHeader);
}

/** Atomically replace the header; event lines are untouched. The caller must hold the session's file lock. */
export function patchSessionHeader(file: string, patch: (header: Header) => Header): Promise<Header> {
  return rewriteHeader(file, deriveHeader, patch);
}

/** Only the bounded handoff and this segment belong to the target model's context. */
export function runtimeMessages(events: SessionEvent[], end = events.length): SessionMessage[] {
  const start = runtimeLink(events)?.startEventIndex ?? 0;
  const messages = messagesFromEvents(events, end, start);
  if (events[start]?.runtimeHandoff && messages[0]?.role === "system") messages[0].role = "user";
  return messages;
}

export function messagesFromEvents(events: SessionEvent[], end = events.length, start = 0): SessionMessage[] {
  return selectedMessages(selectedSessionEvents(events, end), start);
}

function selectedMessages(selected: ReturnType<typeof selectedSessionEvents>, start = 0): SessionMessage[] {
  const messages: SessionMessage[] = [];
  for (const { event: ev, eventIndex } of selected) {
    if (eventIndex < start) continue;
    if (ev.type === "meta" || !ev.role) continue;
    const msg: SessionMessage = { role: ev.role, content: ev.content ?? "" };
    if (ev.type === "user" && ev.attachments?.length) msg.attachments = ev.attachments;
    if (ev.type === "assistant" && ev.tool_calls) {
      msg.tool_calls = ev.tool_calls;
    }
    // The omission marker is a transcript note, not model reasoning: it is never replayed.
    if (ev.type === "assistant" && typeof ev.reasoning === "string" && ev.reasoning && ev.reasoning !== REASONING_OMITTED_MARKER) {
      msg.reasoning = ev.reasoning;
    }
    if (ev.type === "tool" && ev.tool_call_id) {
      msg.tool_call_id = ev.tool_call_id;
    }
    messages.push(msg);
  }
  return messages;
}

// Shared write queue keyed by file path so concurrent Session instances
// appending to the same file are serialized.
const writeQueues = new Map<string, Promise<void>>();

function queueFor(file: string): Promise<void> {
  let q = writeQueues.get(file);
  if (!q) {
    q = Promise.resolve();
    writeQueues.set(file, q);
  }
  return q;
}

/** Run `action` after this process's earlier writes to `file`, holding its lock. */
function exclusively<T>(file: string, action: () => Promise<T>): Promise<T> {
  const result = queueFor(file).catch(() => undefined).then(() => withFileLock(file + ".lock", action));
  writeQueues.set(file, result.then(() => undefined, () => undefined));
  return result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function createSession(options: CreateSessionOptions): Promise<Session> {
  const { workspace, model, penguinHome, title, projectId, parentSessionId, branchType, branchFromEventIndex, attachments = [] } = options;
  const home = penguinHome ?? process.env.PENGUIN_HOME ?? penguinHomeDefault();
  const id = safeId();
  const createdAt = nowIso();
  const metaEvent: SessionEvent = {
    type: "meta",
    role: "system",
    content: `session ${id}`,
    timestamp: createdAt,
    id,
    workspace,
    projectId,
    parentSessionId,
    branchType,
    branchFromEventIndex,
    model,
    title,
    attachments,
    createdAt,
    updatedAt: createdAt,
    lastReadAt: createdAt,
  };

  const session: Session = {
    id,
    createdAt,
    updatedAt: createdAt,
    workspace,
    projectId,
    parentSessionId,
    branchType,
    branchFromEventIndex,
    model,
    title,
    attachments: [...attachments],
    messages: [],
    events: [],
    runtimeSegments: runtimeSegments([], id),
    usage: buildUsage([]),
    get filePath() {
      return sessionFilePath(home, id);
    },
  };

  await appendToFile(session, metaEvent);
  return session;
}

/** Create a new append-only session that keeps a selected prefix of another chat. */
export async function createSessionBranch(options: CreateSessionBranchOptions): Promise<Session> {
  const { source, eventCount, branchType, branchFromEventIndex, penguinHome, title } = options;
  if (runtimeLink(source.events)) throw new Error("Branch this conversation in its original runtime.");
  const sourceEvents = source.events.filter((event) => !(event.type === "meta" && event.id === source.id));
  if (!Number.isInteger(eventCount) || eventCount < 0 || eventCount > sourceEvents.length ||
      (branchFromEventIndex === undefined
        ? branchType !== "fork" || eventCount !== 0
        : !Number.isInteger(branchFromEventIndex) || branchFromEventIndex < 0 || branchFromEventIndex >= sourceEvents.length)) {
    throw new Error("Invalid session branch position.");
  }
  // A branch never shares the source's worktree: it starts in the project folder.
  const branch = await createSession({
    workspace: source.worktree?.projectWorkspace ?? source.workspace,
    model: source.model,
    penguinHome,
    title: title ?? `${source.title || "Conversation"} (${branchType})`.slice(0, 100),
    projectId: source.projectId,
    attachments: source.attachments,
    parentSessionId: source.id,
    branchType,
    branchFromEventIndex,
  });
  try {
    const copies = selectedSessionEvents(sourceEvents, eventCount).map(({ event }) => {
      const { responseVariant: _variant, ...copied } = event;
      return { ...copied, timestamp: String(copied.timestamp ?? nowIso()) } as SessionEvent;
    });
    await writeSessionEvents(branch, () => copies);
    const updatedAt = nowIso();
    await exclusively(branch.filePath, () => patchSessionHeader(branch.filePath, (meta) => ({ ...meta, updatedAt })));
    branch.updatedAt = updatedAt;
    return branch;
  } catch (error) {
    await exclusively(branch.filePath, () => removeLog(branch.filePath)).catch(() => undefined);
    throw error;
  }
}

export async function updateSessionAttachments(
  session: Session,
  attachments: SourceReference[],
): Promise<void> {
  const file = session.filePath;
  await exclusively(file, async () => {
    await patchSessionHeader(file, (meta) => redactEvent({ ...meta, attachments } as unknown as SessionEvent));
    session.attachments = [...attachments];
  });
}

/** Move a chat into its worktree, or back to the project folder when `worktree` is undefined. */
/** Record or clear a chat's worktree; cleared, the chat runs in `projectWorkspace` (the project's current folder). */
export async function setSessionWorktree(session: Session, worktree: SessionWorktree | undefined, projectWorkspace?: string): Promise<void> {
  const file = session.filePath;
  const workspace = worktree?.path ?? projectWorkspace ?? session.worktree?.projectWorkspace ?? session.workspace;
  await exclusively(file, async () => {
    await patchSessionHeader(file, (meta) => {
      const { worktree: _previous, ...rest } = meta as Record<string, unknown>;
      return { ...rest, workspace, ...(worktree ? { worktree } : {}), updatedAt: nowIso() } as typeof meta;
    });
    session.workspace = workspace;
    if (worktree) session.worktree = worktree;
    else delete session.worktree;
  });
}

export async function renameSession(session: Session, title: string): Promise<void> {
  const file = session.filePath;
  await exclusively(file, () => patchSessionHeader(file, (meta) => redactEvent({ ...meta, title } as unknown as SessionEvent)));
}

async function appendToFile(session: Session, event: SessionEvent) {
  const creating = event.type === "meta" && event.id === session.id && session.events.length === 0;
  return (await writeSessionEvents(session, () => [event], creating, event.type === "user" ? discardRedo : undefined))[0];
}

function discardRedo(events: SessionEvent[]): SessionEvent[] {
  return events.some((event) => event.reverted === "undo")
    ? events.map((event) => event.reverted === "undo" ? { ...event, reverted: "discarded" } : event)
    : events;
}

export function sessionHistoryActions(events: readonly SessionEvent[]) {
  return {
    canUndo: events.some((event) => event.type === "user" && !event.reverted),
    canRedo: events.some((event) => event.type === "user" && event.reverted === "undo"),
  };
}

/** Hide or restore one conversation turn without changing event indices. */
export async function revertSessionTurn(session: Session, direction: "undo" | "redo"): Promise<string> {
  if (runtimeLink(session.events)) throw new Error("Undo and redo must be performed in the original runtime.");
  let prompt = "";
  await writeSessionEvents(session, () => [], false, (events) => {
    let index = direction === "redo" ? events.findIndex((event) => event.type === "user" && event.reverted === "undo") : events.length - 1;
    if (direction === "undo") {
      while (index >= 0 && (events[index].type !== "user" || events[index].reverted)) index--;
    }
    if (index < 0) throw new Error(`There is no conversation turn to ${direction}.`);
    prompt = events[index].content ?? "";
    const next = events.findIndex((event, position) => position > index && event.type === "user");
    const end = next < 0 ? events.length : next;
    return events.map((event, position) => position >= index && position < end && event.type !== "meta" && !event.responseVariant
      ? { ...event, reverted: direction === "undo" ? "undo" : undefined }
      : event);
  });
  return prompt;
}

/**
 * Internal: serialized, locked read-modify-write of a session's events. Event
 * indexes never shift for appended events; `retain` may rewrite existing ones
 * and must return events it does not change as the same objects.
 */
export async function writeSessionEvents(
  session: Session,
  buildEvents: (existing: SessionEvent[]) => SessionEvent[],
  creating = false,
  retain?: (events: SessionEvent[]) => SessionEvent[],
) {
  const file = session.filePath;
  return exclusively(file, async () => {
    let log: SessionLog | undefined;
    if (!creating) {
      // Callers that rewrite events start from the file, never from objects shared with earlier writes.
      log = retain && retain !== discardRedo ? await readLog(file, deriveHeader) : await openLog(file, deriveHeader);
      if (retain === discardRedo && !log.lines && discardRedo(log.events) !== log.events) log = await readLog(file, deriveHeader);
    }
    const original = log?.events ?? [];
    const retained = retain?.(original);
    const rewritten = retained !== undefined && retained !== original;
    const existing = rewritten ? retained : original;
    const saved = buildEvents(existing).map(redactEvent);
    if (!saved.length && !rewritten) return [];
    const encode = (event: SessionEvent) => {
      let line = JSON.stringify(event);
      // Model and tool output is bounded with visible markers; user and metadata events must fit as written.
      if ((event.type === "assistant" || event.type === "tool") && Buffer.byteLength(line) > MAX_EVENT_BYTES) {
        const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
        const reasoningMarker = () => event.reasoning ? REASONING_EVENT_MARKER : undefined;
        if (event.type === "assistant" && event.tool_calls?.length) {
          const calls = event.tool_calls;
          if (size({ ...event, reasoning: reasoningMarker() }) > MAX_EVENT_BYTES || size(calls) > TOOL_CALLS_RESERVED_BYTES) {
            // Tool calls use whatever the full answer and reasoning leave free, and at least
            // the reserved room, so a large writeFile payload cannot wipe out the reasoning.
            const others = { ...event, tool_calls: [] };
            const free = MAX_EVENT_BYTES - size(others) + 2;
            const reserved = Math.min(TOOL_CALLS_RESERVED_BYTES, MAX_EVENT_BYTES + 2 - size({
              ...others, reasoning: reasoningMarker(), content: event.content ? RESPONSE_EVENT_MARKER : event.content,
            }));
            const budget = Math.max(free, reserved);
            event.tool_calls = boundedToolCalls(calls, (candidate) => size(candidate) <= budget);
            line = JSON.stringify(event);
          }
        }
        if (event.content && size({ ...event, reasoning: reasoningMarker() }) > MAX_EVENT_BYTES) {
          const marker = event.type === "tool" && event.runtimeInterrupted === undefined ? TOOL_OUTPUT_EVENT_MARKER : RESPONSE_EVENT_MARKER;
          // Reserve room for the visible reasoning marker before fitting the answer.
          const base = { ...event, reasoning: reasoningMarker() };
          event.content = boundedString(event.content, marker, (content) => size({ ...base, content }) <= MAX_EVENT_BYTES);
          line = JSON.stringify(event);
        }
        if (event.reasoning && Buffer.byteLength(line) > MAX_EVENT_BYTES) {
          event.reasoning = boundedReasoning(event, MAX_EVENT_BYTES);
          line = JSON.stringify(event);
        }
        if (event.type === "tool" && Array.isArray(event.activities) && Buffer.byteLength(line) > MAX_EVENT_BYTES) {
          const activities = [...event.activities];
          while (activities.length && Buffer.byteLength(line) > MAX_EVENT_BYTES) {
            activities.pop();
            event.activities = activities;
            line = JSON.stringify(event);
          }
        }
        if (event.type === "assistant" && event.tool_calls?.length && Buffer.byteLength(line) > MAX_EVENT_BYTES) {
          event.tool_calls = boundedToolCalls(event.tool_calls,
            (candidate) => size({ ...event, tool_calls: candidate }) <= MAX_EVENT_BYTES);
          line = JSON.stringify(event);
        }
      }
      if (Buffer.byteLength(line) > MAX_EVENT_BYTES) throw new Error(`Session event exceeds ${MAX_EVENT_BYTES} bytes for ${file}`);
      return line;
    };
    const savedLines = saved.map(encode);

    // A new session's only event becomes its header.
    let events = creating ? [] : [...existing, ...saved];
    const selected = selectedSessionEvents(events);
    const usage = buildUsage(events, selected);
    const base: Header = log?.header ?? JSON.parse(savedLines[0]);
    const isSelectionOnly = saved.length === 1 && isMaintenanceEvent(saved[0]);
    const updatedAt = isSelectionOnly && typeof base.updatedAt === "string"
      ? base.updatedAt : (retain ? saved[0] : saved.at(-1))?.timestamp ?? nowIso();
    const derived = { ...derivedHeader(events, session.id, selected, usage), updatedAt };

    if (log && !rewritten && saved.length === 1 && canAppend(log, Buffer.byteLength(savedLines[0]))) {
      await appendLine(file, log, savedLines[0], derived);
    } else {
      events = await replaceLog(session.id, file, log, { ...base, ...derived }, events, rewritten, saved, creating ? [] : savedLines);
    }

    retainLog(session, file);

    const initialMeta = creating ? saved[0] : session.events.find((item) => item.type === "meta" && item.id === session.id);
    session.events = initialMeta ? [initialMeta, ...events] : events;
    session.runtimeSegments = derived.runtimeSegments;
    session.messages = selectedMessages(selectedSessionEvents(events));
    session.updatedAt = updatedAt;
    session.usage = usage;
    const firstIndex = creating ? 0 : events.length - saved.length;
    return saved.map((event, index) => ({ event, eventIndex: firstIndex + index }));
  });
}

/**
 * Write a new version of the session file. What no longer fits in it moves to
 * history segments; event indexes do not change. Once all segments are used,
 * older reasoning makes room, and then the limits are final. Returns the events as saved.
 */
async function replaceLog(id: string, file: string, log: SessionLog | undefined, header: Header, events: SessionEvent[],
  rewritten: boolean, saved: SessionEvent[], savedLines: string[]): Promise<SessionEvent[]> {
  const segments = log?.segments ?? [];
  const existingCount = events.length - savedLines.length;
  let kept = segments;
  let lines: string[];
  if (!rewritten) {
    lines = [...(log ? log.lines ?? (await readLog(file, deriveHeader)).lines! : []), ...savedLines];
  } else {
    // History stays up to the first segment with a changed event.
    let start = 0;
    let unchanged = 0;
    for (const segment of segments) {
      const end = start + segment.events;
      let index = start;
      while (index < end && index < existingCount && events[index] === log!.events[index]) index++;
      if (index < end) break;
      start = end;
      unchanged++;
    }
    kept = segments.slice(0, unchanged);
    lines = [...events.slice(start, existingCount).map((event) => JSON.stringify(event)), ...savedLines];
  }
  let { segments: archive, active } = splitLines(lines, headerBytes(header));
  if (kept.length + archive.length > MAX_HISTORY_SEGMENTS) {
    archive = [];
    active = lines;
    if (active.length >= MAX_EVENTS_PER_SESSION) throw new Error(`Session ${id} exceeds ${MAX_EVENTS_PER_SESSION} events`);
    let bytes = activeBytes(header, kept, events, active);
    // Older reasoning goes first, oldest first, so the active turn keeps its reasoning intact.
    const first = events.length - active.length;
    for (let index = 0; index < active.length && bytes > MAX_SESSION_BYTES; index++) {
      const event = events[first + index];
      if (!event.reasoning || event.reasoning === REASONING_OMITTED_MARKER) continue;
      const pruned = { ...event, reasoning: REASONING_OMITTED_MARKER };
      const line = JSON.stringify(pruned);
      const change = Buffer.byteLength(line) - Buffer.byteLength(active[index]);
      if (change >= 0) continue;
      active[index] = line;
      bytes += change;
      const savedIndex = first + index - existingCount;
      // Saved events are reported to the caller, so they are updated in place.
      if (savedIndex >= 0) saved[savedIndex].reasoning = REASONING_OMITTED_MARKER;
      else events[first + index] = pruned;
    }
    if (bytes > MAX_SESSION_BYTES) throw new Error(`Session ${id} exceeds ${MAX_SESSION_BYTES} bytes`);
  }
  const canonical = [...events.slice(0, existingCount), ...savedLines.map((line, index) =>
    JSON.parse(active[active.length - savedLines.length + index] ?? line) as SessionEvent)];
  await commitLog(file, { header, events: canonical, kept, archive, active, hadHistory: segments.length > 0 });
  return events;
}

/** Replace the edited turn atomically, retaining prefix variants and chat settings. */
export async function editSessionMessage(session: Session, index: number, content: string): Promise<void> {
  if (runtimeLink(session.events)) throw new Error("Edit this message in its original runtime.");
  let tail: SessionEvent[] = [];
  let edited: SessionEvent;
  await writeSessionEvents(session, () => [edited, ...tail], false, (events) => {
    const original = events[index];
    if (original?.type !== "user" || original.role !== "user" || original.reverted) throw new Error("Choose a visible user message to edit.");
    edited = { ...original, content, timestamp: nowIso(), command: original.command?.skillId || ["plan", "review"].includes(original.command?.name ?? "")
      ? original.command : undefined };
    tail = events.slice(index + 1).filter((event) => {
      const variant = event.responseVariant ?? event.variantSelection;
      // Chat settings, review results and checkpoint restores describe the chat and workspace, not the edited turn.
      return variant ? variant.eventIndex < index
        : event.type === "meta" && Boolean(event.chatSettings || event.review || event.checkpointRestore);
    });
    return events.slice(0, index);
  });
}

export async function appendResponseVariant(
  session: Session, eventIndex: number, messages: SessionEvent[], usage: SessionEvent,
): Promise<void> {
  const id = crypto.randomUUID();
  await writeSessionEvents(session, (events) => {
    if (!isResponseAnchor(events[eventIndex]) || messages.at(-1)?.type !== "assistant" || messages.at(-1)?.tool_calls?.length) {
      throw new Error("Cannot save an incomplete response variant.");
    }
    return [
      ...messages.map((event) => ({ ...event, responseVariant: { eventIndex, id } })),
      { ...usage, variantSelection: { eventIndex, id } },
    ];
  });
}

export function isResponseAnchor(event: SessionEvent | undefined): boolean {
  return event?.type === "assistant" && event.role === "assistant" && !event.responseVariant && !event.reverted;
}

export async function selectResponseVariant(session: Session, eventIndex: number, variant: number): Promise<boolean> {
  const id = await writeSessionEvents(session, (events) => {
    const alternatives = responseVariants(events).get(eventIndex)?.alternatives;
    if (!alternatives || variant < 1 || variant > alternatives.size + 1) return [];
    return [{ type: "meta", timestamp: nowIso(), variantSelection: {
      eventIndex, id: variant === 1 ? "original" : [...alternatives.keys()][variant - 2],
    } }];
  });
  return id.length > 0;
}

export async function appendSessionEvent(
  session: Session,
  event: Omit<SessionEvent, "timestamp">,
): Promise<{ event: SessionEvent; eventIndex: number }> {
  const typedEvent = event as Omit<SessionEvent, "timestamp">;
  const ev: SessionEvent = {
    type: typedEvent.type as SessionEventType,
    ...typedEvent,
    timestamp: String((typedEvent as Record<string, unknown>).timestamp ?? nowIso()),
  };
  return appendToFile(session, ev);
}

/** Longest JSON kept per path list of a restore record; the counts stay complete. */
const CHECKPOINT_RECORD_BYTES = 20 * 1024;

/** Append the audit record of a checkpoint restore. Earlier events and their indexes stay as they are. */
export async function recordCheckpointRestore(session: Session, checkpoint: { id: string; turnId: string; eventIndex: number },
  result: { restored: readonly string[]; skipped: ReadonlyArray<{ path: string; reason: string }> }): Promise<void> {
  const bounded = <T>(items: readonly T[]): T[] => {
    let bytes = 0;
    const end = items.findIndex((item) => (bytes += Buffer.byteLength(JSON.stringify(item)) + 1) > CHECKPOINT_RECORD_BYTES);
    return items.slice(0, end < 0 ? items.length : end);
  };
  const record: CheckpointRestoreRecord = {
    checkpointId: checkpoint.id, turnId: checkpoint.turnId, eventIndex: checkpoint.eventIndex,
    restored: bounded(result.restored), restoredCount: result.restored.length,
    skipped: bounded(result.skipped), skippedCount: result.skipped.length,
  };
  await appendSessionEvent(session, { type: "meta", checkpointRestore: record });
}

export async function loadSession(options: LoadSessionOptions): Promise<Session> {
  const { id, penguinHome, workspace } = options;
  const home = penguinHome ?? process.env.PENGUIN_HOME ?? penguinHomeDefault();
  const file = sessionFilePath(home, id);

  const { header: meta, events } = await readLog(file, deriveHeader);
  const selected = selectedSessionEvents(events);

  const resolvedWorkspace =
    workspace ?? String(meta.workspace ?? "");
  const resolvedModel =
    String(meta.model ?? "unknown");

  const session: Session = {
    id,
    createdAt: String(meta.createdAt ?? ""),
    updatedAt: String(meta.updatedAt ?? ""),
    workspace: resolvedWorkspace,
    ...(sessionWorktree(meta.worktree) ? { worktree: sessionWorktree(meta.worktree) } : {}),
    projectId: typeof meta.projectId === "string"
      ? String(meta.projectId)
      : undefined,
    parentSessionId: typeof meta.parentSessionId === "string"
      ? String(meta.parentSessionId) : undefined,
    branchType: ["fork", "edit", "regenerate"].includes(String(meta.branchType))
      ? meta.branchType as Session["branchType"] : undefined,
    branchFromEventIndex: Number.isInteger(meta.branchFromEventIndex)
      ? Number(meta.branchFromEventIndex) : undefined,
    model: resolvedModel,
    // Titles written before the current patterns are scrubbed again on the way out.
    title: redactSecretsInString(String(meta.title ?? undefined)),
    attachments: Array.isArray(meta.attachments)
      ? meta.attachments as SourceReference[]
      : [],
    messages: selectedMessages(selected),
    events,
    runtimeSegments: runtimeSegments(events, id),
    usage: buildUsage(events, selected),
    get filePath() {
      return sessionFilePath(home, id);
    },
  };
  return session;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export async function listSessions(options: ListSessionsOptions = {}): Promise<SessionMeta[]> {
  const { penguinHome, workspace, projectId, projects } = options;
  const home = penguinHome ?? process.env.PENGUIN_HOME ?? penguinHomeDefault();
  const dir = sessionsDir(home);

  let files: string[];
  try {
    files = await fsPromises.readdir(dir);
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { code?: string };
    if (e.code === "ENOENT") return [];
    throw err;
  }

  const metas: SessionMeta[] = [];
  for (const name of files) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(dir, name);
    try {
      const { header: meta } = await readSessionHeader(file);
      const id = name.slice(0, -".jsonl".length);
      const worktree = sessionWorktree((meta as Record<string, unknown>).worktree);
      // A worktree chat belongs to its project folder too.
      if (workspace && (meta as Record<string, unknown>).workspace !== workspace && worktree?.projectWorkspace !== workspace) {
        continue;
      }
      const metaWorkspace = String((meta as Record<string, unknown>).workspace ?? "");
      const metaProjectId = typeof meta.projectId === "string" ? meta.projectId
        : metaWorkspace ? projects?.find((project) => project.workspace === metaWorkspace)?.id
          ?? `workspace-${crypto.createHash("sha256").update(metaWorkspace).digest("hex").slice(0, 20)}` : undefined;
      if (projectId && metaProjectId !== projectId) continue;
      const attachmentCount = Array.isArray(meta.attachments) ? meta.attachments.length : 0;
      metas.push({
        id,
        createdAt: String(meta.createdAt ?? ""),
        updatedAt: String(meta.updatedAt ?? ""),
        workspace: String((meta as Record<string, unknown>).workspace ?? ""),
        ...(worktree ? { worktree } : {}),
        projectId: metaProjectId,
        parentSessionId: typeof meta.parentSessionId === "string" ? meta.parentSessionId : undefined,
        branchType: ["fork", "edit", "regenerate"].includes(String(meta.branchType))
          ? meta.branchType as SessionMeta["branchType"] : undefined,
        branchFromEventIndex: Number.isInteger(meta.branchFromEventIndex) ? meta.branchFromEventIndex as number : undefined,
        model: String((meta as Record<string, unknown>).model ?? ""),
        title: typeof meta.title === "string" ? redactSecretsInString(meta.title) : undefined,
        messageCount: Number((meta as Record<string, unknown>).messageCount ?? 0),
        attachmentCount,
      });
    } catch {
      // Ignore unreadable session files in listings.
      continue;
    }
  }

  metas.sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));
  return metas;
}

/** Preserve historical counters without guessing their provenance. */
export function summarizeTokenUsage(events: readonly SessionEvent[]): SessionTokenUsage {
  const result: SessionTokenUsage = { reported: {}, estimated: {}, legacy: {}, availability: "unavailable" };
  const add = (target: Record<string, number>, source: unknown) => {
    if (!isPlainObject(source)) return;
    for (const key of ["promptTokens", "completionTokens", "totalTokens", "cachedInputTokens", "reasoningOutputTokens"]) {
      const value = source[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        target[key] = (target[key] ?? 0) + value;
      }
    }
  };
  for (const event of events) {
    if (event.runUsageDetails && typeof event.runUsageDetails === "object") {
      const details = event.runUsageDetails as Record<string, unknown>;
      add(result.reported, details.reported);
      add(result.estimated, details.estimated);
    } else if (event.runUsage) add(result.legacy, event.runUsage);
  }
  if ([result.reported, result.estimated, result.legacy].some((group) => Object.keys(group).length)) {
    result.availability = "available";
  }
  return result;
}

export function exportSessionMarkdown(session: Session, options: { runInProgress?: boolean } = {}): string {
  const lines: string[] = [];
  lines.push(`# Session ${session.id}`);
  lines.push("");
  if (options.runInProgress) lines.push("- **Status:** Exported during a run; the last turn may be incomplete.");
  lines.push(`- **Created:** ${session.createdAt}`);
  lines.push(`- **Updated:** ${session.updatedAt}`);
  lines.push(`- **Workspace:** ${session.workspace}`);
  lines.push(`- **Model:** ${session.model}`);
  if (session.title) lines.push(`- **Title:** ${session.title}`);
  for (const attachment of session.attachments) {
    lines.push(`- **Attachment:** ${attachment.name} (${attachment.kind})`);
  }
  lines.push(`- **Messages:** ${session.usage.messageCount}`);
  lines.push(`- **Tool calls:** ${session.usage.toolCallCount}`);
  lines.push("");

  for (const { event: ev } of selectedSessionEvents(session.events.filter((event) => !(event.type === "meta" && event.id === session.id)))) {
    if (ev.type === "meta") continue;
    const time = ev.timestamp ? ` (${ev.timestamp})` : "";
    const role = ev.runtimeHandoff ? "Runtime handoff" : ev.role ?? ev.type;
    lines.push(`## ${role}${time}`);
    lines.push("");
    if (ev.type === "user" && ev.attachments?.length) {
      for (const file of ev.attachments) lines.push(`- **Attachment:** ${file.name} (${file.kind})`);
      lines.push("");
    }
    if (ev.type === "assistant" && ev.tool_calls && ev.tool_calls.length) {
      for (const tc of ev.tool_calls) {
        lines.push(`- Tool: ${tc.name}`);
        lines.push(
          `  \`\`\`json\n${JSON.stringify(redactUnknown(tc.args), null, 2)}\n\`\`\``,
        );
      }
      if (ev.content) {
        lines.push(redactSecretsInString(ev.content));
      }
    } else if (ev.content !== undefined) {
      lines.push(redactSecretsInString(ev.content));
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function sessionToMessages(session: Session): SessionMessage[] {
  return [...session.messages];
}

/**
 * Delete one session transcript. Session deletion is deliberately explicit:
 * the caller must supply the exact ID, and IDs are restricted to a safe slug so
 * a malformed argument can never address a path outside the sessions folder.
 */
export async function deleteSession(options: DeleteSessionOptions): Promise<void> {
  const id = options.id;
  validateSessionId(id);
  const home = options.penguinHome ?? process.env.PENGUIN_HOME ?? penguinHomeDefault();
  const file = sessionFilePath(home, id);
  const root = path.resolve(sessionsDir(home));
  const resolved = path.resolve(file);
  if (path.dirname(resolved) !== root || path.extname(resolved) !== ".jsonl") {
    throw new Error(`Refusing to delete session path outside ${root}`);
  }
  try {
    await withFileLock(resolved + ".lock", () => removeLog(resolved));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Session not found: ${id}`);
    }
    throw err;
  }
  // The conversation's sidechat goes with it. Best effort: a leftover record
  // is never shown without its conversation and is pruned by the record limit.
  await fsPromises.rm(path.join(home, SIDECHATS_DIR_NAME, `${id}.json`), { force: true }).catch(() => undefined);
  // So do its artifacts. Best effort for the same reason: they are only
  // listed through their conversation.
  await fsPromises.rm(path.join(home, ARTIFACTS_DIR_NAME, id), { recursive: true, force: true }).catch(() => undefined);
  // And its helper transcripts, which are only read through it.
  await fsPromises.rm(path.join(home, SUBAGENT_TRANSCRIPTS_DIR_NAME, id), { recursive: true, force: true }).catch(() => undefined);
  // And the file snapshots of its turns. Leftovers are removed by the next checkpoint cleanup.
  await fsPromises.rm(path.join(home, TURN_CHECKPOINTS_DIR_NAME, id), { recursive: true, force: true }).catch(() => undefined);
}
