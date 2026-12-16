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
} as const;

export type RunKind = "chat" | "tool" | "review" | "switch";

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
}

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export class RunRegistry {
  readonly #runs = new Map<string, RunSlot>();
  readonly #requests = new Map<string, { runId: string; until: number }>();
  readonly #waiters = new Set<() => void>();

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
    return [...this.#runs.values()].map((slot) => ({
      id: slot.id, kind: slot.kind, sessionId: slot.sessionId ?? null, projectId: slot.projectId ?? null, startedAt: slot.startedAt,
      steering: slot.guidance ? "queued" : slot.steer ? "immediate" : null, pendingApprovals: slot.approvals.size,
      canPause: Boolean(slot.canPause), pauseRequested: Boolean(slot.pauseRequested),
    }));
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
    this.#runs.delete(id);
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
