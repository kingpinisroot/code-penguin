// PENGUIN: thread/session primitives for the resume picker and thread APIs.
// Builds on the JSONL store in ./index.ts:
// - stable keyset pagination with validated cursors,
// - header metadata (archive, pin, tags, read state) and picker previews,
// - verbatim fork at a turn boundary, non-destructive revert, message inject,
// - idle compaction recorded as a reversible boundary event,
// - delete with explicit descendant semantics (detach or cascade),
// - per-run token, cache, cost and attribution breakdowns.

import crypto from "node:crypto";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withFileLock } from "../util/fileLock.js";
import { claimSessionRun, sessionRunOwner } from "../application/sessionRunLease.js";
import { mergeAttributions, type AttributionEntry, type RunAttribution } from "../usage/attribution.js";
import type { CostEstimate } from "../usage/cost.js";
import type { RateLimitSnapshot } from "../llm/usage.js";
import { selectedSessionEvents } from "./variants.js";
import {
  appendSessionEvent, createSessionBranch, deleteSession, DEFAULT_SESSIONS_DIR_NAME, loadSession, messagesFromEvents, runtimeLink,
  patchSessionHeader, readSessionHeader, redactSecretsInString, sessionPreview, sessionWorktree, summarizeTokenUsage, writeSessionEvents,
  type Session, type SessionEvent, type SessionMessage, type SessionPreview, type SessionTokenUsage, type SessionWorktree,
} from "./index.js";

export const THREAD_API_VERSION = 1;
export const SESSION_ID = /^[a-z0-9][a-z0-9-]{0,127}$/i;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 50;
const MAX_TAGS = 16;
const TAG = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,39}$/u;
const MAX_INJECT_BYTES = 48 * 1024;
const CHECKPOINT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class ThreadError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

function home(penguinHome?: string): string {
  return penguinHome ?? process.env.PENGUIN_HOME ?? path.join(process.env.HOME || os.homedir(), ".penguin");
}

function sessionsDir(penguinHome: string): string {
  return path.join(penguinHome, DEFAULT_SESSIONS_DIR_NAME);
}

function assertId(id: string): void {
  if (typeof id !== "string" || !SESSION_ID.test(id)) throw new ThreadError(400, "invalid_id", "Invalid session ID.");
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

export interface ThreadSummary {
  id: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  workspace: string;
  worktree?: SessionWorktree;
  projectId?: string;
  model: string;
  messageCount: number;
  attachmentCount: number;
  parentSessionId?: string;
  parentSessionDeleted?: boolean;
  branchType?: "fork" | "edit" | "regenerate";
  branchFromEventIndex?: number;
  checkpointId?: string;
  runtime: string;
  archived: boolean;
  archivedAt?: string;
  pinned: boolean;
  tags: string[];
  lastReadAt?: string;
  unread: boolean;
  preview: SessionPreview;
}

type Header = Record<string, unknown>;

function legacyProjectId(workspace: string): string {
  return `workspace-${crypto.createHash("sha256").update(workspace).digest("hex").slice(0, 20)}`;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function summaryFromHeader(id: string, meta: Header, projects?: readonly { id: string; workspace: string | null }[],
  fallbackPreview?: SessionPreview): ThreadSummary {
  const workspace = str(meta.workspace) ?? "";
  const projectId = str(meta.projectId) ?? (workspace
    ? projects?.find((project) => project.workspace === workspace)?.id ?? legacyProjectId(workspace) : undefined);
  const updatedAt = str(meta.updatedAt) ?? "";
  const lastReadAt = str(meta.lastReadAt);
  const segments = Array.isArray(meta.runtimeSegments) ? meta.runtimeSegments as Array<{ runtime?: unknown }> : [];
  const runtime = typeof segments.at(-1)?.runtime === "string" ? segments.at(-1)!.runtime as string : "penguin";
  const preview = meta.preview && typeof meta.preview === "object" ? meta.preview as SessionPreview : fallbackPreview ?? {};
  return {
    id,
    ...(typeof meta.title === "string" ? { title: meta.title } : {}),
    createdAt: str(meta.createdAt) ?? "",
    updatedAt,
    workspace,
    ...(sessionWorktree(meta.worktree) ? { worktree: sessionWorktree(meta.worktree) } : {}),
    ...(projectId ? { projectId } : {}),
    model: str(meta.model) ?? "",
    messageCount: Number.isFinite(meta.messageCount) ? Number(meta.messageCount) : 0,
    attachmentCount: Array.isArray(meta.attachments) ? meta.attachments.length : 0,
    ...(str(meta.parentSessionId) ? { parentSessionId: str(meta.parentSessionId) } : {}),
    ...(meta.parentSessionDeleted === true ? { parentSessionDeleted: true } : {}),
    ...(["fork", "edit", "regenerate"].includes(String(meta.branchType)) ? { branchType: meta.branchType as ThreadSummary["branchType"] } : {}),
    ...(Number.isInteger(meta.branchFromEventIndex) ? { branchFromEventIndex: meta.branchFromEventIndex as number } : {}),
    ...(str(meta.checkpointId) ? { checkpointId: str(meta.checkpointId) } : {}),
    runtime,
    archived: meta.archived === true,
    ...(str(meta.archivedAt) ? { archivedAt: str(meta.archivedAt) } : {}),
    pinned: meta.pinned === true,
    tags: Array.isArray(meta.tags) ? meta.tags.filter((tag): tag is string => typeof tag === "string").slice(0, MAX_TAGS) : [],
    ...(lastReadAt ? { lastReadAt } : {}),
    // Sessions created before read tracking have no lastReadAt and are treated as read.
    unread: meta.markedUnread === true || Boolean(lastReadAt && updatedAt > lastReadAt),
    preview: {
      ...(typeof preview.firstPrompt === "string" ? { firstPrompt: preview.firstPrompt } : {}),
      ...(typeof preview.lastMessage === "string" ? { lastMessage: preview.lastMessage } : {}),
      ...(preview.lastRole === "user" || preview.lastRole === "assistant" ? { lastRole: preview.lastRole } : {}),
    },
  };
}

/**
 * Previews of sessions written before previews were kept in the header,
 * keyed by file and version: such a file is parsed once, not on every
 * listing or search.
 */
const legacyPreviews = new Map<string, { ino: number; size: number; mtimeMs: number; preview: SessionPreview }>();
const LEGACY_PREVIEW_CACHE = 2048;

/** Preview for sessions written before previews were kept in the header. */
async function legacyPreview(file: string, stat: { ino: number; size: number; mtimeMs: number }): Promise<SessionPreview> {
  const cached = legacyPreviews.get(file);
  if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.preview;
  const raw = await fsPromises.readFile(file, "utf8").catch(() => "");
  const events: SessionEvent[] = [];
  let preview: SessionPreview = {};
  parse: {
    for (const line of raw.split("\n").slice(1)) {
      if (!line) continue;
      try { events.push(JSON.parse(line)); } catch { break parse; }
    }
    preview = sessionPreview(events);
  }
  if (legacyPreviews.size >= LEGACY_PREVIEW_CACHE) legacyPreviews.delete(legacyPreviews.keys().next().value!);
  legacyPreviews.set(file, { ...stat, preview });
  return preview;
}

export async function readThreadSummaries(options: {
  penguinHome?: string;
  projects?: readonly { id: string; workspace: string | null }[];
  /** Stops the listing between files (rejects with the signal's reason). */
  signal?: AbortSignal;
}): Promise<ThreadSummary[]> {
  const dir = sessionsDir(home(options.penguinHome));
  const names = await fsPromises.readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  const summaries: ThreadSummary[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(0, -".jsonl".length);
    if (!SESSION_ID.test(id)) continue;
    options.signal?.throwIfAborted();
    const file = path.join(dir, name);
    const header = await readSessionHeader(file).catch(() => undefined);
    if (!header) continue;
    summaries.push(summaryFromHeader(id, header.header, options.projects,
      header.header.preview ? undefined : await legacyPreview(file, header.stat)));
  }
  return summaries;
}

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

export type ArchivedFilter = "exclude" | "include" | "only";
export type ThreadSort = "updated" | "created";

export interface ThreadPageOptions {
  penguinHome?: string;
  projects?: readonly { id: string; workspace: string | null }[];
  projectId?: string;
  workspace?: string;
  archived?: ArchivedFilter;
  pinned?: boolean;
  unread?: boolean;
  parentSessionId?: string;
  query?: string;
  sort?: ThreadSort;
  limit?: number;
  cursor?: string | null;
}

export interface ThreadPage {
  version: typeof THREAD_API_VERSION;
  items: ThreadSummary[];
  nextCursor: string | null;
  /** Number of threads matching the filters (all pages). */
  total: number;
}

interface CursorPayload { v: 1; s: ThreadSort; k: string; i: string; f: string }

function filterFingerprint(options: ThreadPageOptions): string {
  return crypto.createHash("sha256").update(JSON.stringify([
    options.projectId ?? null, options.workspace ?? null, options.archived ?? "exclude", options.pinned ?? null,
    options.unread ?? null, options.parentSessionId ?? null, options.query?.trim().toLowerCase() ?? "", options.sort ?? "updated",
  ])).digest("base64url").slice(0, 16);
}

export function encodeCursor(payload: Omit<CursorPayload, "v">): string {
  return Buffer.from(JSON.stringify({ v: 1, ...payload })).toString("base64url");
}

/** Decode and validate a cursor; it must come from the same filters and sort order. */
export function decodeCursor(cursor: string, options: ThreadPageOptions): CursorPayload {
  const invalid = () => new ThreadError(400, "invalid_cursor", "The page cursor is invalid or belongs to a different query. Start from the first page.");
  if (typeof cursor !== "string" || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { throw invalid(); }
  const payload = parsed as Partial<CursorPayload>;
  if (!payload || typeof payload !== "object" || payload.v !== 1 || payload.s !== (options.sort ?? "updated") ||
      payload.f !== filterFingerprint(options) || typeof payload.k !== "string" || payload.k.length > 64 ||
      typeof payload.i !== "string" || !SESSION_ID.test(payload.i)) {
    throw invalid();
  }
  return payload as CursorPayload;
}

function sortKey(summary: ThreadSummary, sort: ThreadSort): string {
  return sort === "created" ? summary.createdAt : summary.updatedAt;
}

/** Descending by (key, id): a total order, so pages never overlap or repeat. */
function compareDesc(a: [string, string], b: [string, string]): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? 1 : -1;
  return a[1] === b[1] ? 0 : a[1] < b[1] ? 1 : -1;
}

function matchesQuery(summary: ThreadSummary, query: string): boolean {
  const haystack = [summary.title, summary.preview.firstPrompt, summary.preview.lastMessage, summary.id, ...summary.tags]
    .filter(Boolean).join("\n").toLowerCase();
  return query.split(/\s+/).filter(Boolean).every((term) => haystack.includes(term));
}

export function validatePageOptions(input: Record<string, string | null | undefined>): Omit<ThreadPageOptions, "penguinHome" | "projects"> {
  const bad = (parameter: string) => new ThreadError(400, "invalid_parameter", `Invalid ${parameter}.`, { parameter });
  const limitText = input.limit;
  const limit = limitText == null || limitText === "" ? DEFAULT_PAGE_SIZE : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) throw bad("limit");
  // `archived` also accepts booleans: true lists archived threads only, false excludes them.
  const archivedText = input.archived == null || input.archived === "" ? "exclude"
    : input.archived === "true" ? "only" : input.archived === "false" ? "exclude" : input.archived;
  const archived = archivedText as ArchivedFilter;
  if (!["exclude", "include", "only"].includes(archived)) throw bad("archived");
  const sort = (input.sort ?? "updated") as ThreadSort;
  if (!["updated", "created"].includes(sort)) throw bad("sort");
  const flag = (name: "pinned" | "unread") => {
    const value = input[name];
    if (value == null || value === "") return undefined;
    if (value !== "true" && value !== "false") throw bad(name);
    return value === "true";
  };
  // `query` and `parentSessionId` are accepted as aliases of `q` and `parent`; when both are sent they must agree.
  const alias = (name: string, other: string) => {
    const first = input[name] == null || input[name] === "" ? undefined : input[name]!;
    const second = input[other] == null || input[other] === "" ? undefined : input[other]!;
    if (first !== undefined && second !== undefined && first !== second) throw bad(other);
    return first ?? second;
  };
  const query = alias("q", "query");
  if (query !== undefined && query.length > 200) throw bad(input.q ? "q" : "query");
  const parent = alias("parent", "parentSessionId");
  if (parent !== undefined && !SESSION_ID.test(parent)) throw bad(input.parent ? "parent" : "parentSessionId");
  const projectId = input.projectId ?? undefined;
  if (projectId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(projectId)) throw bad("projectId");
  return { limit, archived, sort, pinned: flag("pinned"), unread: flag("unread"), query, parentSessionId: parent, projectId,
    cursor: input.cursor ?? undefined };
}

export async function listThreadPage(options: ThreadPageOptions): Promise<ThreadPage> {
  const sort = options.sort ?? "updated";
  const limit = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(options.limit ?? DEFAULT_PAGE_SIZE)));
  const cursor = options.cursor ? decodeCursor(options.cursor, options) : undefined;
  const query = options.query?.trim().toLowerCase();
  const archived = options.archived ?? "exclude";
  const all = (await readThreadSummaries(options)).filter((summary) =>
    (!options.projectId || summary.projectId === options.projectId) &&
    (!options.workspace || summary.workspace === options.workspace || summary.worktree?.projectWorkspace === options.workspace) &&
    (archived === "include" || (archived === "only") === summary.archived) &&
    (options.pinned === undefined || summary.pinned === options.pinned) &&
    (options.unread === undefined || summary.unread === options.unread) &&
    (!options.parentSessionId || summary.parentSessionId === options.parentSessionId) &&
    (!query || matchesQuery(summary, query)));
  all.sort((a, b) => compareDesc([sortKey(a, sort), a.id], [sortKey(b, sort), b.id]));
  const start = cursor ? all.findIndex((summary) => compareDesc([sortKey(summary, sort), summary.id], [cursor.k, cursor.i]) > 0) : 0;
  const items = start < 0 ? [] : all.slice(start, start + limit);
  const last = items.at(-1);
  const more = start >= 0 && start + limit < all.length;
  return {
    version: THREAD_API_VERSION, items, total: all.length,
    nextCursor: more && last ? encodeCursor({ s: sort, k: sortKey(last, sort), i: last.id, f: filterFingerprint(options) }) : null,
  };
}

// ---------------------------------------------------------------------------
// Ranked search (unified desktop search)
// ---------------------------------------------------------------------------

export interface ThreadSearchHit {
  summary: ThreadSummary;
  score: number;
  /** Header field the best match came from. */
  field: "title" | "tags" | "firstPrompt" | "lastMessage" | "id";
  /** A short, redacted excerpt around the first match in a preview field. */
  snippet?: string;
}

export const THREAD_SEARCH_LIMIT = 50;
const SNIPPET_RADIUS = 60;

/** The part of `text` around the first occurrence of a term that has the most other terms near it. */
function excerpt(text: string, terms: readonly string[], radius = SNIPPET_RADIUS): string | undefined {
  // Redact the whole text first, so a slice boundary cannot split a secret into an unrecognisable fragment.
  const flat = redactSecretsInString(text).replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let best: { start: number; end: number; terms: number } | undefined;
  for (const term of terms) {
    const at = lower.indexOf(term);
    if (at < 0) continue;
    const start = Math.max(0, at - radius);
    const end = Math.min(flat.length, at + term.length + radius);
    const near = lower.slice(start, end);
    const count = terms.filter((other) => near.includes(other)).length;
    if (!best || count > best.terms) best = { start, end, terms: count };
  }
  if (!best) return undefined;
  // A cut through a surrogate pair would leave half a character at the edge.
  const cut = flat.slice(best.start, best.end).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "");
  return `${best.start > 0 ? "…" : ""}${cut}${best.end < flat.length ? "…" : ""}`;
}

function searchTerms(query: string): string[] {
  return query.trim().toLowerCase().slice(0, 200).split(/\s+/).filter(Boolean).slice(0, 8);
}

/** Value of `term` in one field; a match at the start of the field or of a word counts more. Zero means no match. */
function termValue(text: string, term: string, weight: number): number {
  const at = text.indexOf(term);
  if (at < 0) return 0;
  return weight * (at === 0 ? 2 : /[\s\-_/.:]/.test(text[at - 1] ?? "") ? 1.5 : 1);
}

/**
 * Rank threads of one project against a query using header fields only
 * (title, tags, stored previews, ID): only each file's header line is read
 * (legacy files without stored previews are parsed once and cached). Every term
 * must match some field. Archived threads match but rank lower. An empty
 * query returns the most recently updated threads (pinned first).
 */
export async function searchThreads(options: {
  penguinHome?: string;
  projects?: readonly { id: string; workspace: string | null }[];
  projectId?: string;
  query: string;
  limit?: number;
  /** Stops the search between files (rejects with the signal's reason). */
  signal?: AbortSignal;
}): Promise<{ hits: ThreadSearchHit[]; total: number }> {
  const limit = Math.max(1, Math.min(THREAD_SEARCH_LIMIT, Math.floor(options.limit ?? 8)));
  const query = options.query.trim().toLowerCase().slice(0, 200);
  const terms = searchTerms(query);
  const summaries = (await readThreadSummaries(options))
    .filter((summary) => !options.projectId || summary.projectId === options.projectId);
  const hits: ThreadSearchHit[] = [];
  for (const summary of summaries) {
    if (!terms.length) {
      if (summary.archived) continue;
      hits.push({ summary, score: summary.pinned ? 1 : 0, field: "title" });
      continue;
    }
    const fields: Array<[ThreadSearchHit["field"], string, number]> = [
      ["title", (summary.title ?? "").toLowerCase(), 40],
      ["tags", summary.tags.join(" ").toLowerCase(), 25],
      ["firstPrompt", (summary.preview.firstPrompt ?? "").toLowerCase(), 15],
      ["lastMessage", (summary.preview.lastMessage ?? "").toLowerCase(), 10],
      ["id", summary.id.toLowerCase(), 5],
    ];
    let score = 0;
    let best: [ThreadSearchHit["field"], number] | undefined;
    let matchedAll = true;
    for (const term of terms) {
      let termScore = 0;
      for (const [field, text, weight] of fields) {
        const value = termValue(text, term, weight);
        if (!value) continue;
        if (value > termScore) termScore = value;
        if (!best || value > best[1]) best = [field, value];
      }
      if (!termScore) { matchedAll = false; break; }
      score += termScore;
    }
    if (!matchedAll || !best) continue;
    if ((summary.title ?? "").toLowerCase() === query) score += 50;
    if (summary.pinned) score += 5;
    if (summary.archived) score *= 0.5;
    const field = best[0];
    const preview = field === "firstPrompt" ? summary.preview.firstPrompt : field === "lastMessage" ? summary.preview.lastMessage : undefined;
    const snippet = preview ? excerpt(preview, [terms.find((term) => preview.toLowerCase().includes(term)) ?? terms[0]]) : undefined;
    hits.push({ summary, score, field, ...(snippet ? { snippet } : {}) });
  }
  hits.sort((a, b) => b.score - a.score || compareDesc([a.summary.updatedAt, a.summary.id], [b.summary.updatedAt, b.summary.id]));
  return { hits: hits.slice(0, limit), total: hits.length };
}

export interface ThreadContentMatch {
  role: "user" | "assistant";
  timestamp: string;
  /** Position of the message in its conversation's event log. */
  eventIndex: number;
  /** Redacted, whitespace-collapsed text around the match. */
  excerpt: string;
}

export interface ThreadContentHit {
  summary: ThreadSummary;
  score: number;
  /** The best matching messages, at most `matches` (or `threadMatches`) of them. Empty when only the title or tags matched. */
  matches: ThreadContentMatch[];
  /** All messages that contain at least one term. */
  matchCount: number;
}

export interface ThreadContentResult {
  hits: ThreadContentHit[];
  total: number;
  /** Conversations left out because the time budget ran out or their file could not be read. */
  skipped: number;
}

export const CONTENT_SEARCH_LIMITS = Object.freeze({
  query: 200, threads: 10, defaultThreads: 5,
  /** Excerpts per conversation, and when a single conversation is searched. */
  matches: 3, threadMatches: 10,
  /** Characters kept on each side of a match. */
  excerptRadius: 160,
  /** No further conversation is opened after this time. */
  budgetMs: 5000,
});

/**
 * Search what the user and the assistant wrote in one project's conversations.
 * Unlike `searchThreads` this reads the messages themselves, newest
 * conversation first. Every term must occur in the title, the tags or some
 * message of a conversation. Only visible messages count: tool calls and
 * results, reasoning, reverted turns and unselected response variants are
 * never searched. Text is matched after redaction, so a query cannot confirm
 * a stored secret either. `projectId` is required; there is no search across
 * projects.
 */
export async function searchThreadContent(options: {
  penguinHome?: string;
  projects?: readonly { id: string; workspace: string | null }[];
  projectId: string;
  query: string;
  /** Search only this conversation. It still has to belong to the project. */
  threadId?: string;
  /** The conversation that is asking. */
  excludeThreadId?: string;
  limit?: number;
  budgetMs?: number;
  signal?: AbortSignal;
}): Promise<ThreadContentResult> {
  const { projectId, threadId, signal } = options;
  if (!projectId) throw new ThreadError(400, "invalid_parameter", "Choose a project to search.", { parameter: "projectId" });
  const terms = searchTerms(options.query);
  if (!terms.length) throw new ThreadError(400, "invalid_parameter", "Enter search terms.", { parameter: "query" });
  const limit = Math.max(1, Math.min(CONTENT_SEARCH_LIMITS.threads, Math.floor(options.limit ?? CONTENT_SEARCH_LIMITS.defaultThreads)));
  const deadline = Date.now() + (options.budgetMs ?? CONTENT_SEARCH_LIMITS.budgetMs);
  const summaries = (await readThreadSummaries(options)).filter((summary) => summary.projectId === projectId &&
    summary.id !== options.excludeThreadId && (threadId === undefined || summary.id === threadId));
  if (threadId !== undefined && !summaries.length) {
    // The same answer for an unknown ID and for one of another project.
    throw new ThreadError(404, "not_found", "There is no earlier conversation with this ID in the current project.");
  }
  summaries.sort((a, b) => compareDesc([a.updatedAt, a.id], [b.updatedAt, b.id]));

  type Candidate = { event: SessionEvent; eventIndex: number; terms: number };
  const found: Array<Omit<ThreadContentHit, "matches" | "matchCount"> & { messages: Candidate[] }> = [];
  let skipped = 0;
  for (const summary of summaries) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) { skipped++; continue; }
    const events = await loadSession({ id: summary.id, penguinHome: options.penguinHome }).then((session) => session.events, () => undefined);
    if (!events) { skipped++; continue; }
    const messages: Candidate[] = [];
    const inMessages = new Set<string>();
    for (const { event, eventIndex } of selectedSessionEvents(events)) {
      if ((event.type !== "user" && event.type !== "assistant") || event.role !== event.type || typeof event.content !== "string") continue;
      const raw = event.content.toLowerCase();
      if (!terms.some((term) => raw.includes(term))) continue;
      const text = redactSecretsInString(event.content).toLowerCase();
      const matched = terms.filter((term) => text.includes(term));
      if (!matched.length) continue;
      for (const term of matched) inMessages.add(term);
      messages.push({ event, eventIndex, terms: matched.length });
    }
    const title = redactSecretsInString(summary.title ?? "").toLowerCase();
    const tags = summary.tags.join(" ").toLowerCase();
    const values = terms.map((term) => Math.max(termValue(title, term, 40), termValue(tags, term, 25), inMessages.has(term) ? 10 : 0));
    if (values.includes(0)) continue;
    messages.sort((a, b) => b.terms - a.terms || b.eventIndex - a.eventIndex);
    const score = values.reduce((sum, value) => sum + value, 0) + 20 * (messages[0]?.terms ?? 0) / terms.length;
    found.push({ summary, score: summary.archived ? score * 0.5 : score, messages });
  }
  found.sort((a, b) => b.score - a.score); // Stable: equal scores keep the newest first.

  // Forks and edits copy messages verbatim. Leave out a conversation whose matches all appear in a better-ranked one.
  const reported = new Set<string>();
  const hits = found.filter(({ messages }) => {
    const keys = messages.map(({ event }) => `${event.timestamp}\n${event.content}`);
    const repeated = keys.length > 0 && keys.every((key) => reported.has(key));
    for (const key of keys) reported.add(key);
    return !repeated;
  });
  const perThread = threadId === undefined ? CONTENT_SEARCH_LIMITS.matches : CONTENT_SEARCH_LIMITS.threadMatches;
  return {
    total: hits.length, skipped,
    hits: hits.slice(0, limit).map(({ summary, score, messages }) => ({
      summary, score, matchCount: messages.length,
      matches: messages.slice(0, perThread).map(({ event, eventIndex }) => ({
        role: event.type as ThreadContentMatch["role"], timestamp: event.timestamp, eventIndex,
        excerpt: excerpt(event.content!, terms, CONTENT_SEARCH_LIMITS.excerptRadius) ?? "",
      })),
    })),
  };
}

// ---------------------------------------------------------------------------
// Header metadata
// ---------------------------------------------------------------------------

/** Atomically patch the session header (line 1). Event lines are untouched. */
export async function updateSessionHeader(session: Pick<Session, "filePath">, patch: (meta: Header) => Header): Promise<Header> {
  const file = session.filePath;
  return withFileLock(file + ".lock", async () => {
    await fsPromises.access(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new ThreadError(404, "not_found", "Session not found.");
      throw error;
    });
    return patchSessionHeader(file, patch);
  });
}

export interface ThreadMetadataPatch {
  title?: string;
  pinned?: boolean;
  tags?: string[];
  archived?: boolean;
  /** true marks the thread read now; false marks it unread. */
  read?: boolean;
}

export function validateMetadataPatch(input: Record<string, unknown>): ThreadMetadataPatch {
  const patch: ThreadMetadataPatch = {};
  const bad = (parameter: string, message: string) => new ThreadError(400, "invalid_parameter", message, { parameter });
  for (const key of Object.keys(input)) {
    if (!["title", "pinned", "tags", "archived", "read", "descendants"].includes(key)) throw bad(key, `Unknown field: ${key}.`);
  }
  if (input.title !== undefined) {
    if (typeof input.title !== "string" || !input.title.trim() || input.title.length > 100) throw bad("title", "Enter a chat name under 100 characters.");
    patch.title = input.title.trim();
  }
  for (const key of ["pinned", "archived", "read"] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== "boolean") throw bad(key, `${key} must be true or false.`);
    patch[key] = input[key] as boolean;
  }
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > MAX_TAGS ||
        input.tags.some((tag) => typeof tag !== "string" || !TAG.test(tag.trim()))) {
      throw bad("tags", `Use up to ${MAX_TAGS} tags of letters, digits, spaces, dots, dashes or underscores (40 characters each).`);
    }
    patch.tags = [...new Set((input.tags as string[]).map((tag) => tag.trim()))];
  }
  return patch;
}

export async function updateThreadMetadata(session: Pick<Session, "filePath">, patch: ThreadMetadataPatch, now = new Date()): Promise<Header> {
  const at = now.toISOString();
  return updateSessionHeader(session, (meta) => {
    const next: Header = { ...meta };
    if (patch.title !== undefined) next.title = patch.title;
    if (patch.pinned !== undefined) next.pinned = patch.pinned;
    if (patch.tags !== undefined) next.tags = patch.tags;
    if (patch.archived === true && meta.archived !== true) Object.assign(next, { archived: true, archivedAt: at });
    if (patch.archived === false) { delete next.archived; delete next.archivedAt; }
    if (patch.read === true) { next.lastReadAt = at > String(meta.updatedAt ?? "") ? at : meta.updatedAt; delete next.markedUnread; }
    if (patch.read === false) next.markedUnread = true;
    return next;
  });
}

// ---------------------------------------------------------------------------
// Fork, revert, inject
// ---------------------------------------------------------------------------

function sourceEvents(session: Session): SessionEvent[] {
  return session.events.filter((event) => !(event.type === "meta" && event.id === session.id));
}

/** True when every tool call issued up to and including `index` has a recorded result. */
export function isTurnBoundary(events: SessionEvent[], index: number): boolean {
  const event = events[index];
  if (!event || event.reverted || event.responseVariant || !["user", "assistant", "tool"].includes(event.type)) return false;
  const open = new Set<string>();
  for (const { event: item } of selectedSessionEvents(events, index + 1)) {
    if (item.type === "assistant") {
      open.clear();
      for (const call of item.tool_calls ?? []) open.add(call.id ?? "");
    } else if (item.type === "tool" && item.tool_call_id) open.delete(item.tool_call_id);
    else if (item.type === "user") open.clear();
  }
  return open.size === 0;
}

export interface ForkOptions {
  penguinHome?: string;
  /** Last event to copy (inclusive). Omit to copy the whole visible conversation. */
  eventIndex?: number;
  title?: string;
  /** Workspace checkpoint the branch corresponds to (`penguin checkpoint list`). */
  checkpointId?: string;
}

/** Verbatim fork: copies the selected events (no model call). The source is unchanged. */
export async function forkThread(source: Session, options: ForkOptions = {}): Promise<Session> {
  if (runtimeLink(source.events)) throw new ThreadError(400, "external_runtime", "Fork this conversation in its original runtime.");
  const events = sourceEvents(source);
  if (options.checkpointId !== undefined && !CHECKPOINT_ID.test(options.checkpointId)) {
    throw new ThreadError(400, "invalid_parameter", "Invalid checkpoint ID.", { parameter: "checkpointId" });
  }
  let index = options.eventIndex;
  if (index === undefined) {
    index = events.length - 1;
    while (index >= 0 && !isTurnBoundary(events, index)) index--;
  } else if (!Number.isInteger(index) || !isTurnBoundary(events, index)) {
    throw new ThreadError(400, "invalid_parameter", "Fork at a visible message whose tool calls have all completed.", { parameter: "eventIndex" });
  }
  const branch = await createSessionBranch({
    source, eventCount: index + 1, branchType: "fork", ...(index >= 0 ? { branchFromEventIndex: index } : { eventCount: 0 }),
    penguinHome: options.penguinHome, title: options.title ?? `${source.title || "Conversation"} (fork)`.slice(0, 100),
  });
  await updateSessionHeader(branch, (meta) => ({ ...meta, lastReadAt: meta.updatedAt,
    ...(options.checkpointId ? { checkpointId: options.checkpointId } : {}) }));
  return branch;
}

/**
 * Hide every turn from the user message at `eventIndex` onward. Events stay in
 * the file (marked `reverted: "undo"`), so redo restores them turn by turn and
 * event indexes never change. Sending a new message discards the redo stack.
 */
export async function revertThread(session: Session, eventIndex: number): Promise<{ revertedEvents: number; prompt: string }> {
  if (runtimeLink(session.events)) throw new ThreadError(400, "external_runtime", "Revert this conversation in its original runtime.");
  let revertedEvents = 0;
  let prompt = "";
  await writeSessionEvents(session, () => [], false, (events) => {
    const target = events[eventIndex];
    if (!Number.isInteger(eventIndex) || target?.type !== "user" || target.role !== "user" || target.reverted || target.responseVariant) {
      throw new ThreadError(400, "invalid_parameter", "Revert to a visible user message.", { parameter: "eventIndex" });
    }
    prompt = target.content ?? "";
    return events.map((event, position) => {
      if (position < eventIndex || event.type === "meta" || event.responseVariant || event.reverted) return event;
      revertedEvents++;
      return { ...event, reverted: "undo" as const };
    });
  });
  return { revertedEvents, prompt };
}

export interface InjectOptions {
  role: "user" | "assistant";
  content: string;
  /** Short provenance label, for example "picker" or "api". */
  source?: string;
}

/** Append a message without running the model (context notes, imported findings). */
export async function injectThreadMessage(session: Session, options: InjectOptions): Promise<{ eventIndex: number }> {
  if (runtimeLink(session.events)) throw new ThreadError(400, "external_runtime", "Add messages in the conversation's original runtime.");
  if (options.role !== "user" && options.role !== "assistant") throw new ThreadError(400, "invalid_parameter", "role must be user or assistant.", { parameter: "role" });
  if (typeof options.content !== "string" || !options.content.trim() || Buffer.byteLength(options.content) > MAX_INJECT_BYTES) {
    throw new ThreadError(400, "invalid_parameter", "Enter content under 48 KiB.", { parameter: "content" });
  }
  const source = options.source && /^[a-z][a-z0-9-]{0,31}$/.test(options.source) ? options.source : "api";
  const events = sourceEvents(session);
  if (events.length && !isTurnBoundary(events, lastVisibleIndex(events))) {
    throw new ThreadError(409, "pending_tool_calls", "Wait until the last tool calls have results before adding a message.");
  }
  const saved = await appendSessionEvent(session, { type: options.role, role: options.role, content: options.content,
    injected: { source } });
  return { eventIndex: saved.eventIndex };
}

function lastVisibleIndex(events: SessionEvent[]): number {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (["user", "assistant", "tool"].includes(event.type) && !event.reverted && !event.responseVariant) return index;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Idle compaction
// ---------------------------------------------------------------------------

export interface CompactionBoundary {
  version: 1;
  /** `auto`: recorded by a run that compacted its own context window mid-run. */
  mode: "idle" | "manual" | "auto";
  /** First event index that stays in the model context. */
  boundaryEventIndex: number;
  droppedMessages: number;
  focus?: string;
  /** Bounded, redacted digest of the compacted work (files, commands, failures, last status). */
  summary?: string;
}

/** Longest compaction summary carried in a boundary or marker. */
export const COMPACTION_SUMMARY_LIMIT = 3000;

export interface IdleCompactionOptions {
  penguinHome?: string;
  keepMessages?: number;
  focus?: string;
  /** Minimum minutes since the last update (default 10). Ignored with `force`. */
  idleMinutes?: number;
  force?: boolean;
  now?: Date;
}

export type IdleCompactionResult =
  | { status: "compacted"; boundary: CompactionBoundary }
  | { status: "skipped"; reason: "not-idle" | "too-short" | "no-boundary" | "already-compacted" };

/** The latest compaction boundary that still applies to the visible transcript. */
export function compactionBoundary(events: readonly SessionEvent[], end = events.length): CompactionBoundary | undefined {
  for (let index = Math.min(end, events.length) - 1; index >= 0; index--) {
    const compaction = events[index].compaction as CompactionBoundary | undefined;
    if (events[index].type !== "meta" || !compaction || compaction.version !== 1) continue;
    if (!Number.isInteger(compaction.boundaryEventIndex) || compaction.boundaryEventIndex < 0 || compaction.boundaryEventIndex >= index) return undefined;
    return compaction;
  }
  return undefined;
}

/**
 * Record a compaction boundary while the session is idle. The transcript is
 * kept intact; only the next run's context starts at the boundary, with a
 * marker that tells the model earlier messages were compacted. The boundary
 * always falls on a user message so no tool call is separated from its
 * result. A run lease is held while writing so a concurrent run cannot race.
 */
export async function compactThreadIdle(session: Session, options: IdleCompactionOptions = {}): Promise<IdleCompactionResult> {
  if (runtimeLink(session.events)) throw new ThreadError(400, "external_runtime", "Compact this conversation in its original runtime.");
  const now = options.now ?? new Date();
  const idleMs = Math.max(0, (options.idleMinutes ?? 10) * 60_000);
  if (!options.force && Date.parse(session.updatedAt) + idleMs > now.getTime()) return { status: "skipped", reason: "not-idle" };
  const keep = Math.max(2, Math.min(10_000, Math.floor(options.keepMessages ?? 30)));
  if (options.focus !== undefined && (typeof options.focus !== "string" || options.focus.length > 2000)) {
    throw new ThreadError(400, "invalid_parameter", "Focus must be under 2000 characters.", { parameter: "focus" });
  }
  const penguinHome = home(options.penguinHome);
  const lease = await claimSessionRun(penguinHome, session.id, `compact-${crypto.randomUUID()}`);
  if (!lease.acquired) throw new ThreadError(409, "session_busy", "This session has an active run.");
  try {
    let result: IdleCompactionResult = { status: "skipped", reason: "no-boundary" };
    await writeSessionEvents(session, (events) => {
      const visible = selectedSessionEvents(events).filter(({ event }) =>
        ["user", "assistant", "tool"].includes(event.type) && !event.reverted);
      if (visible.length <= keep) { result = { status: "skipped", reason: "too-short" }; return []; }
      const previous = compactionBoundary(events);
      // Walk forward from the keep window start to the next user message.
      let start = visible.length - keep;
      while (start < visible.length && visible[start].event.type !== "user") start++;
      if (start >= visible.length || start === 0) { result = { status: "skipped", reason: "no-boundary" }; return []; }
      const boundaryEventIndex = visible[start].eventIndex;
      if (previous && previous.boundaryEventIndex >= boundaryEventIndex) { result = { status: "skipped", reason: "already-compacted" }; return []; }
      const boundary: CompactionBoundary = { version: 1, mode: options.force ? "manual" : "idle", boundaryEventIndex, droppedMessages: start,
        ...(options.focus?.trim() ? { focus: options.focus.trim() } : {}) };
      result = { status: "compacted", boundary };
      return [{ type: "meta", compaction: boundary, timestamp: now.toISOString() }];
    });
    return result;
  } finally {
    await lease.release();
  }
}

/** Messages for the next run, honoring a compaction boundary. */
export function compactedMessages(messages: (events: SessionEvent[], end?: number, start?: number) => SessionMessage[],
  events: SessionEvent[], runtimeStart: number, end = events.length): { messages: SessionMessage[]; prior?: { droppedMessages: number; focus?: string; summary?: string } } {
  const boundary = compactionBoundary(events, end);
  if (!boundary || boundary.boundaryEventIndex <= runtimeStart || boundary.boundaryEventIndex >= end) {
    return { messages: messages(events, end, runtimeStart) };
  }
  return {
    messages: messages(events, end, boundary.boundaryEventIndex),
    prior: { droppedMessages: boundary.droppedMessages, ...(boundary.focus ? { focus: boundary.focus } : {}),
      ...(typeof boundary.summary === "string" && boundary.summary.trim()
        ? { summary: boundary.summary.trim().slice(0, COMPACTION_SUMMARY_LIMIT) } : {}) },
  };
}

export { messagesFromEvents };

// ---------------------------------------------------------------------------
// Delete and archive with explicit descendant semantics
// ---------------------------------------------------------------------------

export type DescendantPolicy = "detach" | "delete";

function descendantsOf(id: string, summaries: readonly ThreadSummary[]): string[] {
  const children = new Map<string, string[]>();
  for (const summary of summaries) {
    if (!summary.parentSessionId) continue;
    children.set(summary.parentSessionId, [...(children.get(summary.parentSessionId) ?? []), summary.id]);
  }
  const found: string[] = [];
  const queue = [...(children.get(id) ?? [])];
  const seen = new Set([id]);
  while (queue.length) {
    const next = queue.shift()!;
    if (seen.has(next)) continue;
    seen.add(next);
    found.push(next);
    queue.push(...(children.get(next) ?? []));
  }
  return found;
}

/**
 * Delete a thread. `descendants` is required:
 *  - "detach": forks/branches survive and are marked `parentSessionDeleted`.
 *  - "delete": every descendant branch is deleted as well.
 * Nothing is deleted if any affected thread has an active run. Run lease files
 * and turn checkpoints are removed with their sessions; workspace checkpoints
 * (`penguin checkpoint`) and workspace files are not touched.
 */
export async function deleteThread(options: { id: string; descendants: DescendantPolicy; penguinHome?: string }):
  Promise<{ deleted: string[]; detached: string[] }> {
  assertId(options.id);
  if (options.descendants !== "detach" && options.descendants !== "delete") {
    throw new ThreadError(400, "invalid_parameter", "Choose descendants=detach or descendants=delete.", { parameter: "descendants" });
  }
  const penguinHome = home(options.penguinHome);
  const summaries = await readThreadSummaries({ penguinHome });
  if (!summaries.some((summary) => summary.id === options.id)) throw new ThreadError(404, "not_found", "Session not found.");
  const descendants = descendantsOf(options.id, summaries);
  const targets = options.descendants === "delete" ? [options.id, ...descendants] : [options.id];
  const busy: string[] = [];
  for (const id of targets) if (await sessionRunOwner(penguinHome, id)) busy.push(id);
  if (busy.length) throw new ThreadError(409, "session_busy", "A thread affected by this delete has an active run.", { sessions: busy });
  const leases = await Promise.all(targets.map((id) => claimSessionRun(penguinHome, id, `delete-${crypto.randomUUID()}`)));
  const releases = leases.flatMap((lease) => lease.acquired ? [lease.release] : []);
  try {
    if (releases.length !== targets.length) throw new ThreadError(409, "session_busy", "A thread affected by this delete has an active run.");
    const deleted: string[] = [];
    // Children first, so an interruption never leaves a branch whose parent is gone unmarked.
    for (const id of [...targets].reverse()) {
      await deleteSession({ id, penguinHome }).catch((error: Error) => {
        if (!/Session not found/.test(error.message)) throw error;
      });
      deleted.push(id);
    }
    const detached: string[] = [];
    if (options.descendants === "detach") {
      const deletedSet = new Set(deleted);
      for (const summary of summaries) {
        if (!summary.parentSessionId || !deletedSet.has(summary.parentSessionId) || deletedSet.has(summary.id)) continue;
        const file = path.join(sessionsDir(penguinHome), `${summary.id}.jsonl`);
        await updateSessionHeader({ filePath: file }, (meta) => ({ ...meta, parentSessionDeleted: true })).catch(() => undefined);
        detached.push(summary.id);
      }
    }
    return { deleted: deleted.reverse(), detached };
  } finally {
    for (const release of releases) await release().catch(() => undefined);
    await Promise.all(targets.map((id) => fsPromises.rm(path.join(penguinHome, "runs", `${id}.json.lock`), { force: true, recursive: true })
      .catch(() => undefined)));
  }
}

/** Archive or unarchive a thread, optionally including its descendant branches. */
export async function archiveThread(options: { id: string; archived: boolean; includeDescendants?: boolean; penguinHome?: string; now?: Date }):
  Promise<{ updated: string[] }> {
  assertId(options.id);
  const penguinHome = home(options.penguinHome);
  const summaries = await readThreadSummaries({ penguinHome });
  if (!summaries.some((summary) => summary.id === options.id)) throw new ThreadError(404, "not_found", "Session not found.");
  const targets = options.includeDescendants ? [options.id, ...descendantsOf(options.id, summaries)] : [options.id];
  for (const id of targets) {
    await updateThreadMetadata({ filePath: path.join(sessionsDir(penguinHome), `${id}.jsonl`) }, { archived: options.archived }, options.now);
  }
  return { updated: targets };
}

// ---------------------------------------------------------------------------
// Usage breakdown
// ---------------------------------------------------------------------------

export interface RunUsageRecord {
  eventIndex: number;
  timestamp: string;
  runtime: string;
  provider?: string;
  providerName?: string;
  model?: string;
  actualModel?: string;
  reported: Record<string, number>;
  estimated: Record<string, number>;
  legacy?: Record<string, number>;
  cache?: { readTokens?: number; writeTokens?: number; hitRate?: number; reportedResponses: number; unreportedResponses: number };
  cost?: CostEstimate;
  durationMs?: number;
  turns?: number;
  stopReason?: string;
  rateLimits?: RateLimitSnapshot;
}

export interface ThreadUsageBreakdown {
  version: typeof THREAD_API_VERSION;
  totals: SessionTokenUsage;
  runs: RunUsageRecord[];
  byModel: Array<{ provider?: string; model?: string; runs: number; reported: Record<string, number>; estimated: Record<string, number> }>;
  cache: { readTokens?: number; writeTokens?: number; reportedRuns: number; unreportedRuns: number };
  cost: { status: "priced" | "partial" | "unknown"; currency?: string; amount?: number; pricedRuns: number; unpricedRuns: number };
  attribution: AttributionEntry[];
  rateLimits?: RateLimitSnapshot;
}

function counts(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!value || typeof value !== "object") return out;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "number" && Number.isFinite(item) && item >= 0) out[key] = item;
  }
  return out;
}

function addCounts(target: Record<string, number>, source: Record<string, number>): void {
  for (const [key, value] of Object.entries(source)) target[key] = (target[key] ?? 0) + value;
}

/** Every recorded run counts, including discarded response variants: they were billed. */
export function threadUsageBreakdown(events: readonly SessionEvent[]): ThreadUsageBreakdown {
  const runs: RunUsageRecord[] = [];
  const byModel = new Map<string, ThreadUsageBreakdown["byModel"][number]>();
  const cache = { read: 0, write: 0, reported: 0, unreported: 0 };
  const cost = { amount: 0, currency: undefined as string | undefined, priced: 0, unpriced: 0, mixed: false };
  const attributions: RunAttribution[] = [];
  let rateLimits: RateLimitSnapshot | undefined;
  events.forEach((event, eventIndex) => {
    if (event.type !== "meta" || !(event.runUsageDetails || event.runUsage)) return;
    const details = (event.runUsageDetails ?? {}) as Record<string, unknown>;
    const reported = counts(details.reported);
    const estimated = counts(details.estimated);
    const legacy = event.runUsageDetails ? undefined : counts(event.runUsage);
    const runCache = event.runCache as RunUsageRecord["cache"] | undefined;
    const runCost = event.runCost as CostEstimate | undefined;
    const record: RunUsageRecord = {
      eventIndex, timestamp: event.timestamp, runtime: typeof event.runtime === "string" ? event.runtime : "penguin",
      ...(typeof event.provider === "string" ? { provider: event.provider } : {}),
      ...(typeof event.providerName === "string" ? { providerName: event.providerName } : {}),
      ...(typeof event.model === "string" ? { model: event.model } : {}),
      ...(typeof event.actualModel === "string" ? { actualModel: event.actualModel } : {}),
      reported, estimated, ...(legacy ? { legacy } : {}),
      ...(runCache && typeof runCache === "object" ? { cache: runCache } : {}),
      ...(runCost && typeof runCost === "object" ? { cost: runCost } : {}),
      ...(typeof event.runDurationMs === "number" ? { durationMs: event.runDurationMs } : {}),
      ...(typeof event.turns === "number" ? { turns: event.turns } : {}),
      ...(typeof event.stopReason === "string" ? { stopReason: event.stopReason } : {}),
      ...(event.rateLimits && typeof event.rateLimits === "object" ? { rateLimits: event.rateLimits as RateLimitSnapshot } : {}),
    };
    runs.push(record);
    const modelKey = `${record.provider ?? ""}\0${record.actualModel ?? record.model ?? ""}`;
    const group = byModel.get(modelKey) ?? { ...(record.provider ? { provider: record.provider } : {}),
      ...(record.actualModel ?? record.model ? { model: record.actualModel ?? record.model } : {}), runs: 0, reported: {}, estimated: {} };
    group.runs++;
    addCounts(group.reported, reported);
    addCounts(group.estimated, { ...estimated, ...(legacy ?? {}) });
    byModel.set(modelKey, group);
    if (record.cache?.reportedResponses) {
      cache.reported++;
      cache.read += record.cache.readTokens ?? 0;
      cache.write += record.cache.writeTokens ?? 0;
    } else cache.unreported++;
    if (record.cost?.status === "priced" && typeof record.cost.amount === "number" && record.cost.currency) {
      if (cost.currency && cost.currency !== record.cost.currency) { cost.mixed = true; cost.unpriced++; }
      else { cost.currency = record.cost.currency; cost.amount += record.cost.amount; cost.priced++; }
    } else cost.unpriced++;
    if (event.runAttribution) attributions.push(event.runAttribution as RunAttribution);
    if (record.rateLimits) rateLimits = record.rateLimits;
  });
  return {
    version: THREAD_API_VERSION,
    totals: summarizeTokenUsage(events),
    runs,
    byModel: [...byModel.values()],
    cache: { ...(cache.reported ? { readTokens: cache.read, writeTokens: cache.write } : {}), reportedRuns: cache.reported, unreportedRuns: cache.unreported },
    cost: {
      status: cost.priced && !cost.unpriced ? "priced" : cost.priced ? "partial" : "unknown",
      ...(cost.priced ? { currency: cost.currency, amount: Math.round(cost.amount * 1e8) / 1e8 } : {}),
      pricedRuns: cost.priced, unpricedRuns: cost.unpriced,
    },
    attribution: mergeAttributions(attributions),
    ...(rateLimits ? { rateLimits } : {}),
  };
}

// ---------------------------------------------------------------------------
// Picker detail
// ---------------------------------------------------------------------------

export interface ThreadPickerDetail {
  version: typeof THREAD_API_VERSION;
  summary: ThreadSummary;
  /** Last visible messages, bounded and redacted, oldest first. */
  recent: Array<{ eventIndex: number; role: "user" | "assistant"; text: string; timestamp: string }>;
  /** Event indexes that are valid fork points (turn boundaries). */
  forkPoints: number[];
  /** Visible user messages that are valid revert targets. */
  revertPoints: number[];
  canUndo: boolean;
  canRedo: boolean;
  /** False when the conversation belongs to an external runtime segment. */
  resumable: boolean;
  compaction?: CompactionBoundary;
  children: string[];
}

export function threadPickerDetail(session: Session, summary: ThreadSummary, children: string[], recentCount = 6): ThreadPickerDetail {
  const events = sourceEvents(session);
  const visible = selectedSessionEvents(events).filter(({ event }) => !event.reverted && !event.runtimeHandoff);
  const recent = visible
    .filter(({ event }) => (event.type === "user" || event.type === "assistant") && event.role === event.type && event.content?.trim())
    .slice(-Math.max(1, Math.min(20, recentCount)))
    .map(({ event, eventIndex }) => ({
      eventIndex, role: event.role as "user" | "assistant", timestamp: event.timestamp,
      text: sessionPreview([{ ...event, type: "user", role: "user" }]).firstPrompt ?? "",
    }));
  const external = Boolean(runtimeLink(session.events));
  return {
    version: THREAD_API_VERSION, summary, recent,
    forkPoints: external ? [] : visible.filter(({ event, eventIndex }) => event.type !== "tool" && isTurnBoundary(events, eventIndex)).map(({ eventIndex }) => eventIndex),
    revertPoints: external ? [] : visible.filter(({ event }) => event.type === "user" && event.role === "user").map(({ eventIndex }) => eventIndex),
    canUndo: events.some((event) => event.type === "user" && !event.reverted),
    canRedo: events.some((event) => event.type === "user" && event.reverted === "undo"),
    resumable: !external,
    ...(compactionBoundary(events) ? { compaction: compactionBoundary(events) } : {}),
    children,
  };
}

export function childThreadIds(id: string, summaries: readonly ThreadSummary[]): string[] {
  return summaries.filter((summary) => summary.parentSessionId === id).map((summary) => summary.id).sort();
}
