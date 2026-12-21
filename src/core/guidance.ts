// Queued user guidance for an active native run. The desktop submits text
// while the agent loop works; the loop delivers it as a user message at the
// next safe model-turn boundary (never during a provider call or a tool).
// Every item ends in exactly one terminal status: delivered, cancelled or
// not_delivered. Contract: src/desktop/RUN_TURNS_CONTRACT.md.
import { randomUUID } from "node:crypto";

export const GUIDANCE_LIMITS = Object.freeze({
  /** Largest guidance text, in UTF-8 bytes. */
  textBytes: 32 * 1024,
  /** Guidance items waiting for delivery at once. */
  pending: 5,
});

export type GuidanceStatus = "queued" | "delivered" | "cancelled" | "not_delivered";
export type GuidancePriority = "queue" | "steer";

/** Why the run stopped accepting guidance. */
export type GuidanceCloseReason = "completed" | "max_turns" | "truncated" | "failed" | "stopped";

export interface GuidanceUpdate {
  id: string;
  status: GuidanceStatus;
  at: number;
  /** Queued: the submitted text. */
  text?: string;
  /** Queued: 1-based position among pending items. */
  position?: number;
  /** Present when submitted in active-turn steering mode. */
  priority?: GuidancePriority;
  /** Delivered: the model turn (1-based, within this run) that receives it first. */
  turn?: number;
  /** Delivered: index of the persisted user event, when the run has a session. */
  eventIndex?: number;
  /** Cancelled or not_delivered: why. */
  reason?: "user" | "run_stopped" | "run_completed" | "max_turns" | "truncated" | "run_failed";
}

export interface GuidanceItem { id: string; text: string; submittedAt: number; priority?: GuidancePriority }

export type GuidanceSubmission =
  | { accepted: true; id: string; position: number }
  | { accepted: false; reason: "closed" | "full" | "invalid" };

export type GuidanceCancellation = "cancelled" | "unknown" | "delivering" | "delivered" | "closed";

/** What the agent loop needs from a guidance queue. */
export interface GuidanceSource {
  /** True when undelivered guidance is waiting. */
  hasPending(): boolean;
  /** True when urgent steering guidance asks to redirect before remaining tool calls start. */
  hasSteerPending?(): boolean;
  /** Remove and return waiting guidance in submission order. */
  take(): GuidanceItem[];
  /** Report an item from take() as committed to the conversation. */
  delivered(id: string, info: { turn: number; eventIndex?: number }): void;
  /** Stop accepting guidance; items not yet delivered are reported, never dropped. */
  close(reason: GuidanceCloseReason): void;
}

/** The outcome of one background task, saved with the message that delivered it. */
export interface BackgroundOutcome {
  id: string;
  status: "completed" | "failed" | "stopped";
  summary?: string;
  error?: string;
  durationMs?: number;
  turns?: number;
}

/** What a saved message records about the background results it delivered: bounded, redacted by the caller. */
export interface BackgroundMarker { taskIds: string[]; outcomes?: BackgroundOutcome[] }

export function backgroundMarker(delivery: Pick<BackgroundDelivery, "taskIds" | "outcomes">): BackgroundMarker {
  const outcomes = (delivery.outcomes ?? []).slice(0, 20).map(({ id, status, summary, error, durationMs, turns }) => ({
    id: id.slice(0, 256), status,
    ...(summary ? { summary: summary.slice(0, 4000) } : {}), ...(error ? { error: error.slice(0, 1000) } : {}),
    ...(Number.isFinite(durationMs) ? { durationMs } : {}), ...(Number.isSafeInteger(turns) ? { turns } : {}),
  }));
  return { taskIds: delivery.taskIds.slice(0, 20).map((id) => id.slice(0, 256)), ...(outcomes.length ? { outcomes } : {}) };
}

export interface BackgroundDelivery {
  text: string;
  taskIds: string[];
  outcomes: BackgroundOutcome[];
}

/**
 * Background delegated tasks of a run (src/desktop/orchestrator.ts). The loop delivers finished
 * results as a message from Code Penguin at the next safe boundary and waits for running tasks
 * before it ends. Contract: src/desktop/RUN_TURNS_CONTRACT.md.
 */
export interface BackgroundSource {
  /** Tasks that have not finished. */
  readonly running: number;
  /** True when a finished result has not been delivered. */
  readonly ready: boolean;
  /** The undelivered results as one message, marked as delivered; undefined when none is ready. */
  take(): BackgroundDelivery | undefined;
  /** Resolves once a result is ready or no task runs, or when `signal` aborts. */
  settled(signal?: AbortSignal): Promise<void>;
}

export class GuidanceQueue implements GuidanceSource {
  private readonly waiting: GuidanceItem[] = [];
  /** Taken by the loop but not yet confirmed as delivered. */
  private readonly delivering = new Map<string, GuidanceItem>();
  private readonly finished = new Map<string, GuidanceStatus>();
  private closedReason: GuidanceCloseReason | undefined;
  private readonly now: () => number;
  private readonly makeId: () => string;

  constructor(private readonly options: { onUpdate?(update: GuidanceUpdate): void; now?: () => number; id?: () => string } = {}) {
    this.now = options.now ?? Date.now;
    this.makeId = options.id ?? randomUUID;
  }

  get closed(): boolean { return this.closedReason !== undefined; }

  submit(input: unknown, priority: GuidancePriority = "queue"): GuidanceSubmission {
    if (this.closedReason) return { accepted: false, reason: "closed" };
    if (typeof input !== "string") return { accepted: false, reason: "invalid" };
    const text = input.trim();
    if (!text || Buffer.byteLength(text) > GUIDANCE_LIMITS.textBytes) return { accepted: false, reason: "invalid" };
    if (this.waiting.length >= GUIDANCE_LIMITS.pending) return { accepted: false, reason: "full" };
    const item: GuidanceItem = { id: this.makeId(), text, submittedAt: this.now(), ...(priority === "steer" ? { priority } : {}) };
    this.waiting.push(item);
    const position = this.waiting.length;
    this.emit({ id: item.id, status: "queued", text, position, ...(priority === "steer" ? { priority } : {}) });
    return { accepted: true, id: item.id, position };
  }

  /** Cancel a waiting item. Items already handed to the loop cannot be cancelled. */
  cancel(id: string): GuidanceCancellation {
    const index = this.waiting.findIndex((item) => item.id === id);
    if (index >= 0) {
      this.waiting.splice(index, 1);
      this.finish(id, { status: "cancelled", reason: "user" });
      return "cancelled";
    }
    if (this.delivering.has(id)) return "delivering";
    const done = this.finished.get(id);
    if (done === "delivered") return "delivered";
    if (done) return "closed";
    return "unknown";
  }

  hasPending(): boolean { return !this.closedReason && this.waiting.length > 0; }

  hasSteerPending(): boolean { return !this.closedReason && this.waiting.some((item) => item.priority === "steer"); }

  take(): GuidanceItem[] {
    if (this.closedReason) return [];
    const items = this.waiting.splice(0);
    for (const item of items) this.delivering.set(item.id, item);
    return items;
  }

  delivered(id: string, info: { turn: number; eventIndex?: number }): void {
    if (!this.delivering.delete(id)) return;
    this.finish(id, { status: "delivered", turn: info.turn, ...(info.eventIndex !== undefined ? { eventIndex: info.eventIndex } : {}) });
  }

  close(reason: GuidanceCloseReason): void {
    if (this.closedReason) return;
    this.closedReason = reason;
    const status: GuidanceStatus = reason === "stopped" ? "cancelled" : "not_delivered";
    const why: GuidanceUpdate["reason"] = reason === "stopped" ? "run_stopped" : reason === "completed" ? "run_completed"
      : reason === "failed" ? "run_failed" : reason;
    // Items taken but never confirmed did not reach the model either.
    for (const item of [...this.delivering.values(), ...this.waiting.splice(0)]) this.finish(item.id, { status, reason: why });
    this.delivering.clear();
  }

  private finish(id: string, update: Omit<GuidanceUpdate, "id" | "at">) {
    this.finished.set(id, update.status);
    this.emit({ id, ...update });
  }

  private emit(update: Omit<GuidanceUpdate, "at">) {
    try { this.options.onUpdate?.({ ...update, at: this.now() }); } catch { /* status listeners never break a run */ }
  }
}
