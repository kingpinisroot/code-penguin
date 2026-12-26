// PENGUIN: the desktop window's concurrent run registry.
// Each conversation runs independently: its own run ID, abort controller,
// guidance queue, steering handler and approvals. A conversation holds at most
// one run; the window holds at most RUN_LIMITS.perWindow. See
// src/desktop/CONCURRENT_RUNS_CONTRACT.md.
import type { ModelPrice } from "../config/index.js";
import type { GuidanceQueue } from "../core/guidance.js";
import type { InteractionResponse } from "../runtime/agent.js";
import type { RunEnd } from "../sessions/run-end.js";
import { CostAccumulator, type CostEstimate } from "../usage/cost.js";
import type { ApprovalCacheEntryView, ApprovalRisk, RunApprovalCache } from "./approval-cache.js";
import { RequestError } from "./request.js";
import { RunSubagents, type LiveSubagent } from "./run-subagents.js";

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

/** Penguin's own forms: `questions` go to the agent, `secrets` stay in Penguin. */
export type ApprovalForm = "questions" | "secrets";

/**
 * What closed a request: the user's answer, its time limit, the run being stopped, the run having ended, or the helper that
 * asked being stopped. Only `user` can allow anything.
 */
export type ApprovalClosedBy = "user" | "expired" | "aborted" | "run_ended" | "subagent_stopped";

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
  /** Always an ApprovalForm. The type stays open while approvals-ui.ts declares its own request with `form?: string`. */
  form?: ApprovalForm | (string & {});
  /** The chat's title or the start of its prompt, redacted. */
  title?: string | null;
  tool: string;
  reason: string;
  /** One-line redacted description, for lists and notifications. */
  summary: string;
  /** Redacted request arguments: secrets, environment and header values removed. */
  args: Record<string, unknown>;
  turn?: number;
  callId?: string;
  /** The conversation turn that asked (RUN_TURNS_CONTRACT.md). */
  turnId?: string;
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
  /** Redacted risk descriptor (level, action, command and cwd, paths, diff stat). See approvalRisk(). */
  risk?: ApprovalRisk;
  /**
   * Who asked, when not the run's lead agent: a cross-runtime delegate or a
   * native subagent. A deny-with-instruction note still reaches only the lead.
   */
  requester?: "delegate" | "subagent";
  /** The helper that asked (its agent_started ID). */
  subagentId?: string;
}

/** How a request was closed, beyond allow/deny. */
export interface ApprovalDecisionDetail {
  by: ApprovalClosedBy;
  /** Deny with instruction: what the agent should do instead (already redacted and bounded for the stream). */
  instruction?: string;
}

/** Decides an open approval. `detail` says who did, and carries a deny-with-instruction note for the stream event. */
export type ApprovalDecider = (reply: InteractionResponse, detail: ApprovalDecisionDetail) => void;

/** The `approval_closed` event. It names the request but never an answer, a secret or a cache key. */
export interface ApprovalClosedEvent extends Pick<PendingApproval,
  "id" | "kind" | "tool" | "summary" | "callId" | "turnId" | "requester" | "subagentId"> {
  form?: ApprovalForm;
  allow: boolean;
  by: ApprovalClosedBy;
  /** "Allow for this run" was chosen, so the run stops asking for the same action. */
  remembered: boolean;
  decidedAt: number;
  /** Older name of `by` for the two ends nobody chose. */
  reason?: "expired" | "aborted";
  instruction?: string;
}

/** Whose remembered approvals to forget. Everything but `all` needs an ID. */
export type ApprovalCacheScope = "entry" | "run" | "session" | "project" | "all";

/** Token counters as providers report them; only counters that were reported appear. */
export interface RunTokenCounts {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningOutputTokens?: number;
}

/**
 * Per-run usage the server saw on the run's `model_usage` events. Present only
 * once a model response reported something; nothing is estimated here beyond
 * what the runtime itself labelled `estimated`.
 */
export interface RunTelemetry {
  /** Model responses that reported token counts. */
  responses: number;
  /** Summed counters: `reported` by the provider, `estimated` by Penguin where the provider reported none. */
  tokens: { reported: RunTokenCounts; estimated: RunTokenCounts };
  /** Context occupancy of the latest response that reported it. */
  context: { tokens: number; source: "reported" | "estimated"; window: number | null; percent: number | null } | null;
  /** Latest provider and model that answered. */
  model: { provider: string | null; model: string | null } | null;
  /** Cost from user-configured prices (config `cost.prices`); present only when at least one response was priced. */
  cost?: CostEstimate;
  updatedAt: number;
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
  status: "queued";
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
  /** Set once the run's `finished` event was sent. A failed run has the `end` that its chat recorded. */
  outcome: { code: number; stopped: boolean; paused?: boolean; error?: string; end?: RunEnd } | null;
  lastSeq: number;
  /** Token, context and cost figures, when the run reported any. */
  telemetry?: RunTelemetry;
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
  approvals: Map<string, ApprovalDecider>;
  /** Native chat runs can stop at the next safe boundary (POST /api/pause). */
  canPause?: boolean;
  /** Set once a pause was requested; the loop polls it at safe boundaries. */
  pauseRequested?: boolean;
  /** The conversation turn the run is in, from its `turn_start` events. */
  turnId?: string;
  /** What the user allowed for the rest of this run. */
  approvalCache?: RunApprovalCache;
  /** Redacted copies of the open approvals, by approval ID (same keys as `approvals`). */
  pending: Map<string, PendingApproval>;
  /** Approval requests of the current batch: queued in total, and already decided. */
  batch: { total: number; done: number };
  /** Runtime, model, policy and label, once known. */
  info: RunInfo;
  phase: RunPhase;
  /** Tool or helper name for the `tool`/`delegating` phases. */
  phaseDetail?: string | null;
  /** The helpers working for this run, and the means to stop one of them. */
  subagents: RunSubagents;
  /** The run's event stream, for reattaching clients. */
  events: RunEventLog;
  /** Queued guidance not yet delivered (native runs). */
  guidanceItems: Map<string, GuidanceView>;
  /** When the last client stream closed while the run continued. */
  detachedAt?: number;
  /** When a detached run will be stopped unless a client reattaches. */
  abortAt?: number;
  /** Usage seen on `model_usage` events (see recordRunUsage). */
  telemetry?: RunTelemetry;
  /** Cost accumulator behind `telemetry.cost`. */
  costs?: CostAccumulator;
  /** Native runs: the last cumulative usage snapshot, to turn the next one into a per-response delta. */
  usageSnapshot?: { reported: RunTokenCounts; estimated: RunTokenCounts };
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
  /** Helpers that wait, work or are stopping, oldest first. Absent when there are none. */
  subagents?: LiveSubagent[];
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
  /** Token, context and cost figures; absent until a model response reported usage. */
  telemetry?: RunTelemetry;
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
      subagents: new RunSubagents(this.now),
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
  byApproval(approvalId: unknown): { slot: RunSlot; decide: ApprovalDecider } | undefined {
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
    const subagents = slot.subagents.list();
    return {
      id: slot.id, kind: slot.kind, sessionId: slot.sessionId ?? null, projectId: slot.projectId ?? null, startedAt: slot.startedAt,
      steering, pendingApprovals: slot.approvals.size,
      canPause: Boolean(slot.canPause), pauseRequested: Boolean(slot.pauseRequested),
      status: stopRequested ? "stopping" : slot.pauseRequested ? "pausing" : approvals.length ? "awaiting_approval"
        : slot.detachedAt !== undefined && !attached ? "detached" : "running",
      phase: approvals.length ? "approval" : slot.phase, phaseDetail: slot.phaseDetail ?? null,
      ...(subagents.length ? { subagents } : {}),
      runtime: slot.info.runtime ?? null, model: slot.info.model ?? null, reasoning: slot.info.reasoning ?? null,
      permissionPreset: slot.info.permissionPreset ?? null, policy: slot.info.policy ?? null, label: slot.info.label ?? null,
      approvalIds: approvals.map(({ id }) => id),
      nextApprovalExpiresAt: approvals.length ? Math.min(...approvals.map(({ expiresAt }) => expiresAt)) : null,
      guidance: { mode: steering, pending: guidanceItems.length, items: guidanceItems },
      attached, detachedAt: attached ? null : slot.detachedAt ?? null, abortAt: attached ? null : slot.abortAt ?? null,
      stopRequested, lastSeq: slot.events.lastSeq, firstSeq: slot.events.firstSeq, lastEventAt: slot.events.lastEventAt,
      ...(slot.telemetry ? { telemetry: telemetryView(slot.telemetry) } : {}),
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

  /** What active runs may do without asking again, oldest first. Ended runs remember nothing. */
  rememberedApprovals(filter: { sessionId?: string | null; projectId?: string | null; runId?: string | null } = {}): ApprovalCacheEntryView[] {
    const all: ApprovalCacheEntryView[] = [];
    for (const slot of this.#runs.values()) {
      if (filter.runId && slot.id !== filter.runId) continue;
      if (filter.sessionId && slot.sessionId !== filter.sessionId) continue;
      if (filter.projectId && slot.projectId !== filter.projectId) continue;
      const run = { runId: slot.id, sessionId: slot.sessionId ?? null, projectId: slot.projectId ?? null, title: slot.info.label ?? null };
      all.push(...(slot.approvalCache?.list() ?? []).map((entry) => ({ ...entry, ...run })));
    }
    return all.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Makes active runs ask again. Returns how many entries were forgotten; a run that has ended had none left. */
  forgetApprovals(scope: ApprovalCacheScope, id?: string): number {
    let count = 0;
    for (const { id: runId, sessionId, projectId, approvalCache: cache } of this.#runs.values()) {
      if (!cache) continue;
      if (scope === "entry") count += id !== undefined && cache.forget(id) ? 1 : 0;
      else if (scope === "all" || (id !== undefined && id === { run: runId, session: sessionId, project: projectId }[scope])) count += cache.clear();
    }
    return count;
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
    for (const decide of [...slot.approvals.values()]) decide({ allow: false }, { by: "run_ended" });
    slot.approvalCache?.clear();
    slot.approvals.clear();
    slot.pending.clear();
    this.#runs.delete(id);
    this.#ended.set(id, {
      id, kind: slot.kind, sessionId: slot.sessionId ?? null, projectId: slot.projectId ?? null, startedAt: slot.startedAt,
      endedAt: this.now(), status: "ended", runtime: slot.info.runtime ?? null, outcome: null, lastSeq: slot.events.lastSeq,
      ...(slot.telemetry ? { telemetry: telemetryView(slot.telemetry) } : {}),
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

  /** Abort only the listed runs that are still active (runs started since are untouched). Returns how many were asked. */
  abortRuns(ids: Iterable<unknown>): number {
    let count = 0;
    for (const id of new Set(ids)) {
      const slot = typeof id === "string" ? this.#runs.get(id) : undefined;
      if (!slot) continue;
      slot.abort.abort();
      count++;
    }
    return count;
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
 * address it concerns when there is one, else its reason. At most `limit` characters.
 */
export function approvalSummary(request: { tool: string; reason?: string; args: Record<string, unknown> }, limit = 200): string {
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
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

const TOKEN_KEYS = ["promptTokens", "completionTokens", "totalTokens", "cachedInputTokens", "cacheCreationInputTokens",
  "reasoningOutputTokens"] as const;

function counters(value: unknown): RunTokenCounts {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const out: RunTokenCounts = {};
  for (const key of TOKEN_KEYS) {
    const item = source[key];
    if (typeof item === "number" && Number.isFinite(item) && item >= 0) out[key] = item;
  }
  return out;
}

function addCounters(target: RunTokenCounts, source: RunTokenCounts): void {
  for (const key of TOKEN_KEYS) if (source[key] !== undefined) target[key] = (target[key] ?? 0) + source[key]!;
}

/** The native runtime's `model_usage` carries cumulative run usage; other runtimes report each response's own usage. */
const CUMULATIVE_USAGE_RUNTIMES = new Set(["penguin"]);

/**
 * Per-response delta of a cumulative snapshot. A counter that went down means a
 * new accumulation started (a fresh loop), so the snapshot itself is the delta.
 */
function usageDelta(previous: { reported: RunTokenCounts; estimated: RunTokenCounts } | undefined,
  current: { reported: RunTokenCounts; estimated: RunTokenCounts }): { reported: RunTokenCounts; estimated: RunTokenCounts } {
  if (!previous) return current;
  const reset = (["reported", "estimated"] as const).some((kind) =>
    TOKEN_KEYS.some((key) => (current[kind][key] ?? 0) < (previous[kind][key] ?? 0)));
  if (reset) return current;
  const diff = (now: RunTokenCounts, before: RunTokenCounts): RunTokenCounts => {
    const out: RunTokenCounts = {};
    for (const key of TOKEN_KEYS) if (now[key] !== undefined) out[key] = now[key]! - (before[key] ?? 0);
    return out;
  };
  return { reported: diff(current.reported, previous.reported), estimated: diff(current.estimated, previous.estimated) };
}

function telemetryView(telemetry: RunTelemetry): RunTelemetry {
  return { ...telemetry, tokens: { reported: { ...telemetry.tokens.reported }, estimated: { ...telemetry.tokens.estimated } },
    context: telemetry.context ? { ...telemetry.context } : null, model: telemetry.model ? { ...telemetry.model } : null };
}

/**
 * Fold one `model_usage` event (a ResponseMetadata) into the run's telemetry.
 * Context-only updates (no token counters) move the context figure without
 * counting a response. `price` looks up the user-configured price, if any.
 */
export function recordRunUsage(slot: RunSlot, metadata: unknown,
  price: (provider: string | undefined, model: string | undefined) => ModelPrice | undefined = () => undefined,
  now: number = Date.now()): void {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return;
  const meta = metadata as Record<string, unknown>;
  const usage = meta.usage && typeof meta.usage === "object" ? meta.usage as Record<string, unknown> : {};
  let reported = counters(usage.reported);
  let estimated = counters(usage.estimated);
  const counted = Object.keys(reported).length > 0 || Object.keys(estimated).length > 0;
  const contextTokens = typeof meta.contextTokens === "number" && Number.isFinite(meta.contextTokens) && meta.contextTokens >= 0
    ? meta.contextTokens : undefined;
  if (!counted && contextTokens === undefined) return;
  const telemetry = slot.telemetry ??= { responses: 0, tokens: { reported: {}, estimated: {} }, context: null, model: null, updatedAt: now };
  const provider = typeof meta.providerId === "string" ? meta.providerId : undefined;
  const model = typeof meta.actualModel === "string" ? meta.actualModel : typeof meta.requestedModel === "string" ? meta.requestedModel : undefined;
  // A context-only update without a model keeps the model and window an earlier response named.
  if (model) telemetry.model = { provider: provider ?? null, model };
  else if (provider && telemetry.model?.provider !== provider) telemetry.model = { provider, model: null };
  if (contextTokens !== undefined && (contextTokens > 0 || counted)) {
    const window = typeof meta.contextWindow === "number" && Number.isFinite(meta.contextWindow) && meta.contextWindow > 0
      ? meta.contextWindow : telemetry.context?.window ?? null;
    telemetry.context = { tokens: contextTokens, source: meta.contextTokensSource === "estimated" ? "estimated" : "reported", window,
      percent: window ? Math.round((contextTokens / window) * 1000) / 10 : null };
  }
  if (counted) {
    if (CUMULATIVE_USAGE_RUNTIMES.has(slot.info.runtime ?? "")) {
      // Native snapshots are cumulative: count and price only what this response added.
      const snapshot = { reported, estimated };
      ({ reported, estimated } = usageDelta(slot.usageSnapshot, snapshot));
      slot.usageSnapshot = snapshot;
    }
    telemetry.responses++;
    addCounters(telemetry.tokens.reported, reported);
    addCounters(telemetry.tokens.estimated, estimated);
    const costs = slot.costs ??= new CostAccumulator();
    const cache = meta.cache && typeof meta.cache === "object" ? meta.cache as Record<string, unknown> : undefined;
    costs.add({ promptTokens: reported.promptTokens, completionTokens: reported.completionTokens,
      cache: cache as Parameters<CostAccumulator["add"]>[0]["cache"] }, price(provider, model));
    const estimate = costs.snapshot();
    if (estimate.pricedResponses > 0) telemetry.cost = estimate;
  }
  telemetry.updatedAt = now;
}
