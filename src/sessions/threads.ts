// PENGUIN: thread/session primitives for the resume picker and thread APIs.
// Builds on the JSONL store in ./index.ts:
// - stable keyset pagination with validated cursors,
// - header metadata (archive, pin, tags, read state) and picker previews,
// - verbatim fork at a turn boundary, non-destructive revert, message inject,
// - idle compaction recorded as a reversible boundary event,
// - delete with explicit descendant semantics (detach or cascade),
// - per-run token, cache, cost and attribution breakdowns.

import fsPromises from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "../util/fileLock.js";
import { claimSessionRun, sessionRunOwner } from "../application/sessionRunLease.js";
import { selectedSessionEvents } from "./variants.js";
import {
  appendSessionEvent, createSessionBranch, deleteSession, loadSession, messagesFromEvents, runtimeLink,
  patchSessionHeader, sessionPreview, writeSessionEvents,
  type Session, type SessionEvent, type SessionMessage,
} from "./index.js";
import {
  assertId,
  CHECKPOINT_ID,
  childThreadIds,
  CONTENT_SEARCH_LIMITS,
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  encodeCursor,
  home,
  listThreadPage,
  MAX_INJECT_BYTES,
  MAX_PAGE_SIZE,
  MAX_TAGS,
  readThreadSummaries,
  searchThreadContent,
  searchThreads,
  SESSION_ID,
  sessionsDir,
  str,
  summaryFromHeader,
  TAG,
  THREAD_API_VERSION,
  THREAD_SEARCH_LIMIT,
  ThreadError,
  threadUsageBreakdown,
  validatePageOptions,
  type ArchivedFilter,
  type Header,
  type RunUsageRecord,
  type ThreadContentHit,
  type ThreadContentMatch,
  type ThreadContentResult,
  type ThreadPage,
  type ThreadPageOptions,
  type ThreadSearchHit,
  type ThreadSort,
  type ThreadSummary,
  type ThreadUsageBreakdown,
} from "./threads-query.js";

export {
  childThreadIds,
  CONTENT_SEARCH_LIMITS,
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  encodeCursor,
  listThreadPage,
  MAX_PAGE_SIZE,
  readThreadSummaries,
  searchThreadContent,
  searchThreads,
  SESSION_ID,
  summaryFromHeader,
  THREAD_API_VERSION,
  THREAD_SEARCH_LIMIT,
  ThreadError,
  threadUsageBreakdown,
  validatePageOptions,
  type ArchivedFilter,
  type RunUsageRecord,
  type ThreadContentHit,
  type ThreadContentMatch,
  type ThreadContentResult,
  type ThreadPage,
  type ThreadPageOptions,
  type ThreadSearchHit,
  type ThreadSort,
  type ThreadSummary,
  type ThreadUsageBreakdown,
};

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
