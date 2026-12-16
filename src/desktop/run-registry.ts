// PENGUIN: the desktop window's concurrent run registry.
// Each conversation runs independently: its own run ID, abort controller,
// guidance queue, steering handler and approvals. A conversation holds at most
// one run; the window holds at most RUN_LIMITS.perWindow. See
// src/desktop/CONCURRENT_RUNS_CONTRACT.md.
import type { GuidanceQueue } from "../core/guidance.js";
import type { InteractionResponse } from "../runtime/agent.js";
import { RequestError } from "./request.js";

export const RUN_LIMITS = {
  /** Concurrent runs per desktop window (chat, tool, review and runtime switch runs). */
  perWindow: 3,
  /** Remembered client request IDs for duplicate-submission detection. */
  recentRequests: 128,
  /** How long a finished request ID still rejects a resubmission. */
  requestMemoryMs: 10 * 60_000,
  /** Longest accepted client request ID. */
  requestIdLength: 128,
  /** An open approval is denied after this long (the event carries `expiresAt`). */
  approvalTimeoutMs: 300_000,
  /** Events a run keeps so a reloaded client can reattach (oldest dropped first). */
  replayEvents: 5_000,
  /** Serialized bytes a run keeps for reattaching clients. */
  replayBytes: 8 * 1024 * 1024,
  /** Concurrent reattached streams per run (besides the stream that started it). */
  subscribers: 4,
  /** After its last stream closes, a run keeps going this long waiting for a client to reattach. */
  detachGraceMs: 120_000,
  /** Heartbeat on run streams, so a client can detect a dead connection. */
  pingMs: 15_000,
  /** How long an ended run's outcome stays queryable (GET /api/runs/:id). */
  endedMemoryMs: 10 * 60_000,
  /** Ended runs remembered at once. */
  endedRuns: 32,
} as const;

export type RunKind = "chat" | "tool" | "review" | "switch";

/** `tool` for ordinary tool approvals; runtimes ask for input, MCP elicitation or permission grants. */
export type ApprovalKind = "tool" | "input" | "elicitation" | "permission";

/**
 * An open approval as the server keeps it for re-delivery: the redacted
 * request (same fields as the `approval` stream event) plus where it belongs,
 * when it expires and its place in the run's queue of approvals.
 */
export interface PendingApproval {
  id: string;
  runId: string;
  sessionId: string | null;
  projectId: string | null;
  kind: ApprovalKind;
  tool: string;
  reason: string;
  /** One-line redacted description, for lists and notifications. */
  summary: string;
  /** Redacted request arguments: secrets, environment and header values removed. */
  args: Record<string, unknown>;
  turn?: number;
  callId?: string;
  canRemember: boolean;
  createdAt: number;
  expiresAt: number;
  /** 1-based position of this request among the run's queued requests. */
  batchIndex: number;
  /** Requests of this run that are open or waiting behind this one, plus those already decided in this batch. */
  batchCount: number;
  /** Sequence number of the `approval` event on the run stream. */
  eventSeq: number | null;
  redacted: true;
  /** Set when redaction bounds cut the tool, reason, args or other fields; each cut is marked in place. */
  truncated?: true;
}

export type RunPhase = "starting" | "responding" | "thinking" | "tool" | "approval" | "delegating" | "finishing";

/** Run metadata the server learns while it starts and streams a run. */
export interface RunInfo {
  runtime?: string;
  model?: { provider?: string | null; model?: string | null; label?: string | null } | null;
  reasoning?: string | null;
  permissionPreset?: string | null;
  policy?: string | null;
  /** The conversation title or the start of the prompt. */
  label?: string | null;
  /** The `started` event, for reattaching clients. */
  started?: unknown;
}

/** A queued guidance message, as the server reports it. */
export interface GuidanceView {
  id: string;
  status: "queued" | "delivering";
  priority: "queue" | "steer";
  text: string;
  submittedAt: number;
}

/** Writable end of a run stream (an HTTP response). */
export interface RunEventSink {
  write(line: string): unknown;
  end(): unknown;
}

interface LoggedEvent { seq: number; line: string; bytes: number }

/**
 * A run's event stream. Every event gets a sequence number, goes to each
 * attached sink, and a bounded copy is kept so a client that lost its stream
 * (for example after a renderer reload) can reattach and replay from the last
 * sequence it saw. Stored copies of structured events can differ from what
 * the live stream received (approval payloads are stored redacted).
 */
export class RunEventLog {
  #seq = 0;
  #events: LoggedEvent[] = [];
  #bytes = 0;
  #sinks = new Set<RunEventSink>();
  #closed = false;
  lastEventAt: number;
  /** Called with the number of attached sinks whenever it changes. */
  onSubscribers?: (count: number) => void;

  constructor(private readonly limits: { events: number; bytes: number } = { events: RUN_LIMITS.replayEvents, bytes: RUN_LIMITS.replayBytes },
    private readonly now: () => number = Date.now) {
    this.lastEventAt = now();
  }

  get lastSeq(): number { return this.#seq; }
  /** The oldest sequence number still replayable. */
  get firstSeq(): number { return this.#events[0]?.seq ?? this.#seq + 1; }
  get subscribers(): number { return this.#sinks.size; }
  get closed(): boolean { return this.#closed; }

  /** Write an event to every sink and keep `stored` (default: the same data) for replay. Returns its sequence number. */
  push(type: string, data: unknown, stored: unknown = data): number {
    if (this.#closed) return this.#seq;
    const seq = ++this.#seq;
    const at = this.now();
    this.lastEventAt = at;
    const live = JSON.stringify({ type, data, at, seq }) + "\n";
    const kept = stored === data ? live : JSON.stringify({ type, data: stored, at, seq }) + "\n";
    for (const sink of this.#sinks) this.#write(sink, live);
    const bytes = Buffer.byteLength(kept);
    this.#events.push({ seq, line: kept, bytes });
    this.#bytes += bytes;
    while (this.#events.length > 1 && (this.#events.length > this.limits.events || this.#bytes > this.limits.bytes)) {
      this.#bytes -= this.#events.shift()!.bytes;
    }
    return seq;
  }

  /** Write a per-connection line (no sequence number, not kept) to every sink. */
  broadcast(type: string, data?: unknown): void {
    if (this.#closed) return;
    const line = JSON.stringify({ type, data, at: this.now() }) + "\n";
    for (const sink of this.#sinks) this.#write(sink, line);
  }

  /** Whether the event with this sequence number is still replayable. */
  retains(seq: number): boolean { return seq >= this.firstSeq && seq <= this.#seq; }

  /**
   * Attach a sink. `intro` is written first, then every kept event after
   * `after`, then `outro`, synchronously, so no live event can interleave.
   * `gap` is true when events after `after` were already dropped.
   */
  attach(sink: RunEventSink, after: number, intro: (replay: { from: number; to: number; gap: boolean }) => string[],
    outro: () => string[] = () => []): boolean {
    if (this.#closed) return false;
    const from = Math.max(after + 1, this.firstSeq);
    const replay = { from, to: this.#seq, gap: after + 1 < this.firstSeq && after < this.#seq };
    let ok = true;
    for (const line of intro(replay)) ok &&= this.#write(sink, line);
    for (const event of this.#events) if (ok && event.seq > after) ok = this.#write(sink, event.line);
    for (const line of ok ? outro() : []) ok &&= this.#write(sink, line);
    // A sink that failed during replay (for example a client over its buffer limit) is not attached.
    if (!ok) return false;
    this.#sinks.add(sink);
    this.onSubscribers?.(this.#sinks.size);
    return true;
  }

  detach(sink: RunEventSink): void {
    if (!this.#sinks.delete(sink)) return;
    this.onSubscribers?.(this.#sinks.size);
  }

  /** End every sink and drop the kept events. Idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const sinks = [...this.#sinks];
    this.#sinks.clear();
    this.#events = [];
    this.#bytes = 0;
    for (const sink of sinks) { try { sink.end(); } catch { /* the client is gone */ } }
  }

  /** False when the sink failed; it is detached, so subscriber counting (and detach grace) sees it go. */
  #write(sink: RunEventSink, line: string): boolean {
    try { sink.write(line); return true; } catch { this.detach(sink); return false; }
  }
}

/** How a run ended, as GET /api/runs/:id reports it for a while afterwards. */
export interface EndedRun {
  id: string;
  kind: RunKind;
  sessionId: string | null;
  projectId: string | null;
  startedAt: number;
  endedAt: number;
  status: "ended";
  runtime: string | null;
  /** Set once the run's `finished` event was sent. */
  outcome: { code: number; stopped: boolean; paused?: boolean; error?: string } | null;
  lastSeq: number;
}

export interface RunSlot {
  id: string;
  kind: RunKind;
  abort: AbortController;
  startedAt: number;
  projectId?: string;
  /** The conversation whose run lease this run holds, once known. */
  sessionId?: string;
  clientRequestId?: string;
  /** Immediate-steering runtimes register a handler while a turn accepts input. */
  steer?: (text: string) => Promise<boolean>;
  /** Native runs: guidance queued for the next model-turn boundary. */
  guidance?: GuidanceQueue;
  /** Open approval requests of this run, by approval ID. */
  approvals: Map<string, (reply: InteractionResponse) => void>;
  /** Native chat runs can stop at the next safe boundary (POST /api/pause). */
  canPause?: boolean;
  /** Set once a pause was requested; the loop polls it at safe boundaries. */
  pauseRequested?: boolean;
  /** Redacted copies of the open approvals, by approval ID (same keys as `approvals`). */
  pending: Map<string, PendingApproval>;
  /** Approval requests of the current batch: queued in total, and already decided. */
  batch: { total: number; done: number };
  /** Runtime, model, policy and label, once known. */
  info: RunInfo;
  phase: RunPhase;
  /** Tool or helper name for the `tool`/`delegating` phases. */
  phaseDetail?: string | null;
  /** The run's event stream, for reattaching clients. */
  events: RunEventLog;
  /** Queued guidance not yet delivered (native runs). */
  guidanceItems: Map<string, GuidanceView>;
  /** When the last client stream closed while the run continued. */
  detachedAt?: number;
  /** When a detached run will be stopped unless a client reattaches. */
  abortAt?: number;
}

export interface RunSummary {
  id: string;
  kind: RunKind;
  sessionId: string | null;
  projectId: string | null;
  startedAt: number;
  steering: "queued" | "immediate" | null;
  pendingApprovals: number;
  canPause: boolean;
  pauseRequested: boolean;
  /** Coarse state for a run cockpit. */
  status: "running" | "awaiting_approval" | "pausing" | "stopping" | "detached";
  phase: RunPhase;
  phaseDetail: string | null;
  runtime: string | null;
  model: RunInfo["model"] | null;
  reasoning: string | null;
  permissionPreset: string | null;
  policy: string | null;
  label: string | null;
  /** IDs of the open approvals, oldest first. */
  approvalIds: string[];
  /** Earliest `expiresAt` of the open approvals. */
  nextApprovalExpiresAt: number | null;
  guidance: { mode: "queued" | "immediate" | null; pending: number; items: GuidanceView[] };
  /** Client streams attached to the run. 0 means detached. */
  attached: number;
  detachedAt: number | null;
  /** When a detached run stops unless a client reattaches. */
  abortAt: number | null;
  stopRequested: boolean;
  lastSeq: number;
  /** The oldest event sequence number a reattaching client can still replay. */
  firstSeq: number;
  lastEventAt: number;
}

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export class RunRegistry {
  readonly #runs = new Map<string, RunSlot>();
  readonly #requests = new Map<string, { runId: string; until: number }>();
  readonly #waiters = new Set<() => void>();
  readonly #ended = new Map<string, EndedRun & { log?: RunEventLog }>();

  constructor(readonly limit: number = RUN_LIMITS.perWindow, private readonly now: () => number = Date.now) {}

  get size(): number { return this.#runs.size; }

  /**
   * Register a new run. Throws 400 `invalid_request_id`, 409 `duplicate_request`
   * (with the original `runId`), 409 `session_busy` when the conversation
   * already runs in this window, or 429 `run_limit`.
   */
  begin(input: { id: string; kind: RunKind; projectId?: string; sessionId?: string; clientRequestId?: unknown }): RunSlot {
    const requestId = this.#requestId(input.clientRequestId);
    if (requestId) {
      this.#pruneRequests();
      const seen = this.#requests.get(requestId);
      if (seen) {
        throw new RequestError(409, "This message was already submitted.", "duplicate_request",
          { runId: seen.runId, active: this.#runs.has(seen.runId) });
      }
    }
    if (input.sessionId) this.#assertSessionFree(input.sessionId);
    if (this.#runs.size >= this.limit) {
      throw new RequestError(429, `This window already runs ${this.limit} conversations. Wait for one to finish or stop it.`,
        "run_limit", { limit: this.limit, active: this.#runs.size });
    }
    const slot: RunSlot = {
      id: input.id, kind: input.kind, abort: new AbortController(), startedAt: this.now(),
      projectId: input.projectId, sessionId: input.sessionId, clientRequestId: requestId, approvals: new Map(),
      pending: new Map(), batch: { total: 0, done: 0 }, info: {}, phase: "starting", events: new RunEventLog(undefined, this.now),
      guidanceItems: new Map(),
    };
    this.#runs.set(slot.id, slot);
    if (requestId) {
      this.#requests.set(requestId, { runId: slot.id, until: Number.POSITIVE_INFINITY });
      while (this.#requests.size > RUN_LIMITS.recentRequests) this.#requests.delete(this.#requests.keys().next().value!);
    }
    return slot;
  }

  /** Bind a run to its conversation once the session is known (new chats). */
  attachSession(runId: string, sessionId: string): void {
    const slot = this.#runs.get(runId);
    if (!slot || slot.sessionId === sessionId) return;
    this.#assertSessionFree(sessionId, runId);
    slot.sessionId = sessionId;
  }

  get(id: unknown): RunSlot | undefined {
    return typeof id === "string" ? this.#runs.get(id) : undefined;
  }

  bySession(sessionId: string): RunSlot | undefined {
    for (const slot of this.#runs.values()) if (slot.sessionId === sessionId) return slot;
    return undefined;
  }

  /** The run that owns an approval request. */
  byApproval(approvalId: unknown): { slot: RunSlot; decide: (reply: InteractionResponse) => void } | undefined {
    if (typeof approvalId !== "string") return undefined;
    for (const slot of this.#runs.values()) {
      const decide = slot.approvals.get(approvalId);
      if (decide) return { slot, decide };
    }
    return undefined;
  }

  list(): RunSummary[] {
    return [...this.#runs.values()].map((slot) => this.summary(slot));
  }

  /** The cockpit view of one run. */
  summary(slot: RunSlot): RunSummary {
    const approvals = this.#pendingOf(slot);
    const stopRequested = slot.abort.signal.aborted;
    const attached = slot.events.subscribers;
    const steering = slot.guidance ? "queued" : slot.steer ? "immediate" : null;
    const guidanceItems = [...slot.guidanceItems.values()];
    return {
      id: slot.id, kind: slot.kind, sessionId: slot.sessionId ?? null, projectId: slot.projectId ?? null, startedAt: slot.startedAt,
      steering, pendingApprovals: slot.approvals.size,
      canPause: Boolean(slot.canPause), pauseRequested: Boolean(slot.pauseRequested),
      status: stopRequested ? "stopping" : slot.pauseRequested ? "pausing" : approvals.length ? "awaiting_approval"
        : slot.detachedAt !== undefined && !attached ? "detached" : "running",
      phase: approvals.length ? "approval" : slot.phase, phaseDetail: slot.phaseDetail ?? null,
      runtime: slot.info.runtime ?? null, model: slot.info.model ?? null, reasoning: slot.info.reasoning ?? null,
      permissionPreset: slot.info.permissionPreset ?? null, policy: slot.info.policy ?? null, label: slot.info.label ?? null,
      approvalIds: approvals.map(({ id }) => id),
      nextApprovalExpiresAt: approvals.length ? Math.min(...approvals.map(({ expiresAt }) => expiresAt)) : null,
      guidance: { mode: steering, pending: guidanceItems.length, items: guidanceItems },
      attached, detachedAt: attached ? null : slot.detachedAt ?? null, abortAt: attached ? null : slot.abortAt ?? null,
      stopRequested, lastSeq: slot.events.lastSeq, firstSeq: slot.events.firstSeq, lastEventAt: slot.events.lastEventAt,
    };
  }

  /** Open approvals of every run (or of one conversation or project), oldest first. */
  pendingApprovals(filter: { sessionId?: string | null; projectId?: string | null; runId?: string | null } = {}): PendingApproval[] {
    const all: PendingApproval[] = [];
    for (const slot of this.#runs.values()) {
      if (filter.runId && slot.id !== filter.runId) continue;
      if (filter.sessionId && slot.sessionId !== filter.sessionId) continue;
      if (filter.projectId && slot.projectId !== filter.projectId) continue;
      all.push(...this.#pendingOf(slot));
    }
    return all.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** A run that ended recently, while it is remembered. */
  ended(id: unknown): (EndedRun & { log?: RunEventLog }) | undefined {
    if (typeof id !== "string") return undefined;
    this.#pruneEnded();
    return this.#ended.get(id);
  }

  /** Record how an ended run finished (its `finished` event). */
  setOutcome(id: string, outcome: NonNullable<EndedRun["outcome"]>): void {
    const ended = this.#ended.get(id);
    if (ended) { ended.outcome = outcome; ended.lastSeq = ended.log?.lastSeq ?? ended.lastSeq; }
  }

  /** Forget the event log of an ended run once its stream closed. */
  releaseLog(id: string): void {
    const ended = this.#ended.get(id);
    if (ended?.log) { ended.lastSeq = ended.log.lastSeq; delete ended.log; }
  }

  #pendingOf(slot: RunSlot): PendingApproval[] {
    return [...slot.pending.values()].filter(({ id }) => slot.approvals.has(id))
      .map((item) => ({ ...item, sessionId: slot.sessionId ?? null, batchCount: Math.max(item.batchIndex, slot.batch.total) }));
  }

  #pruneEnded(): void {
    const now = this.now();
    for (const [key, entry] of this.#ended) {
      if (entry.endedAt + RUN_LIMITS.endedMemoryMs <= now && (!entry.log || entry.log.closed)) this.#ended.delete(key);
    }
    while (this.#ended.size > RUN_LIMITS.endedRuns) this.#ended.delete(this.#ended.keys().next().value!);
  }

  /**
   * Ask a run to pause at its next safe boundary. Throws 409 `run_ended` when
   * the run is gone and 400 `pause_unsupported` when it cannot pause.
   * Idempotent while the run is active.
   */
  requestPause(id: unknown): RunSlot {
    const slot = this.get(id);
    if (!slot) throw new RequestError(409, "This run has already ended.", "run_ended");
    if (!slot.canPause) throw new RequestError(400, "This run cannot be paused. Stop it instead.", "pause_unsupported");
    slot.pauseRequested = true;
    return slot;
  }

  /** Remove a finished run. Open approvals are denied; idempotent. */
  end(id: string): void {
    const slot = this.#runs.get(id);
    if (!slot) return;
    for (const decide of [...slot.approvals.values()]) decide({ allow: false });
    slot.approvals.clear();
    slot.pending.clear();
    this.#runs.delete(id);
    this.#ended.set(id, {
      id, kind: slot.kind, sessionId: slot.sessionId ?? null, projectId: slot.projectId ?? null, startedAt: slot.startedAt,
      endedAt: this.now(), status: "ended", runtime: slot.info.runtime ?? null, outcome: null, lastSeq: slot.events.lastSeq,
      // Keep the log while its stream is still open (the final events follow), so a client can still reattach.
      ...(slot.events.closed || !slot.events.lastSeq ? {} : { log: slot.events }),
    });
    this.#pruneEnded();
    if (slot.clientRequestId) {
      this.#requests.set(slot.clientRequestId, { runId: id, until: this.now() + RUN_LIMITS.requestMemoryMs });
    }
    for (const wake of [...this.#waiters]) wake();
  }

  /** Abort every run, for window shutdown. */
  abortAll(): void {
    for (const slot of this.#runs.values()) slot.abort.abort();
  }

  /**
   * Abort every run and wait until each has fully ended (its cleanup stopped
   * its processes and MCP servers). Resolves false when runs remain after
   * `timeoutMs`; never rejects, so shutdown always proceeds.
   */
  async stopAll(timeoutMs = 10_000): Promise<boolean> {
    this.abortAll();
    if (!this.#runs.size) return true;
    return new Promise<boolean>((resolve) => {
      const waiters = this.#waiters;
      const runs = this.#runs;
      const timer = setTimeout(() => { waiters.delete(check); resolve(runs.size === 0); }, timeoutMs);
      timer.unref?.();
      function check(this: void) {
        if (runs.size) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(true);
      }
      waiters.add(check);
    });
  }

  /**
   * Abort the runs that hold any of `sessionIds` and wait until each has fully
   * ended (final events written, lease released). Other runs are untouched.
   */
  async stopSessions(sessionIds: readonly string[], timeoutMs = 30_000): Promise<void> {
    const targets = [...this.#runs.values()].filter((slot) => slot.sessionId && sessionIds.includes(slot.sessionId));
    for (const slot of targets) slot.abort.abort();
    const pending = () => targets.some((slot) => this.#runs.has(slot.id));
    if (!pending()) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(check);
        reject(new RequestError(409, "The run did not stop in time. Nothing was deleted.", "stop_timeout"));
      }, timeoutMs);
      function check(this: void) {
        if (pending()) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve();
      }
      const waiters = this.#waiters;
      waiters.add(check);
    });
  }

  #assertSessionFree(sessionId: string, except?: string): void {
    const holder = this.bySession(sessionId);
    if (holder && holder.id !== except) {
      throw new RequestError(409, "This conversation already has an active run.", "session_busy", { runId: holder.id });
    }
  }

  #requestId(value: unknown): string | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string" || !REQUEST_ID.test(value)) {
      throw new RequestError(400, `clientRequestId must be 1-${RUN_LIMITS.requestIdLength} letters, digits or . _ : -.`, "invalid_request_id");
    }
    return value;
  }

  #pruneRequests(): void {
    const now = this.now();
    for (const [key, entry] of this.#requests) if (entry.until <= now) this.#requests.delete(key);
  }
}

/**
 * A one-line description of a redacted approval request: the command, path or
 * address it concerns when there is one, else its reason. At most 200 characters.
 */
export function approvalSummary(request: { tool: string; reason?: string; args: Record<string, unknown> }): string {
  const args = request.args ?? {};
  const input = args.input && typeof args.input === "object" && !Array.isArray(args.input) ? args.input as Record<string, unknown> : {};
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = args[key] ?? input[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return undefined;
  };
  const command = pick("command", "cmd");
  const target = command ? `$ ${command.split("\n", 1)[0]}${command.includes("\n") ? " …" : ""}`
    : pick("path", "file", "filePath", "file_path", "url", "uri", "query");
  const text = target ? `${request.tool}: ${target}` : request.reason?.trim() ? `${request.tool}: ${request.reason.trim()}` : request.tool;
  const line = text.replace(/\s+/g, " ");
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}
