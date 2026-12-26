import type { RunLimit, RuntimeTerminal } from "../runtime/agent.js";
import { FAILURE_KINDS, plainErrorText, type ProviderFailure } from "../llm/errors.js";
import type { SessionEvent } from "./index.js";
import { redactSecretsInString } from "./redaction.js";
import { responseVariants } from "./variants.js";

// How a run ended: one record, one writer, one reader and one text for the chat file, the server and the window.
// Also bundled into the window, so nothing here may need Node. Contract: src/desktop/TURN_LIMIT_CONTRACT.md.

export type RunEndState = "completed" | "paused" | "cancelled" | "failed" | "interrupted";
export type RunEndReason = "turns" | "output" | "context" | "loop-guard" | "error";

export interface RunEnd {
  /** `interrupted`: the run started and nothing holds it any more, but it never recorded an end. Never written, only found. */
  state: RunEndState;
  /** Why a run failed. Missing in chats of older versions that did not record it. */
  reason?: RunEndReason;
  limit?: RunLimit;
  /** Model turns before a pause. */
  turns?: number;
  /** What was wrong with the request to the model provider, when that ended a native run. */
  failure?: ProviderFailure;
  /** The error in the words of the provider or runtime: shortened, redacted and without response bodies. */
  error?: string;
}

/** What the sidebar needs to know of the last run, kept in the header of the chat file. */
export interface RunEndSummary {
  /** The header's own count when this was written. Older versions keep the record but not its value. */
  messageCount: number;
  /** null: the run has started and recorded no end yet. */
  end: Pick<RunEnd, "state" | "reason"> | null;
}

const STATES: readonly unknown[] = ["completed", "paused", "cancelled", "failed", "interrupted"] satisfies RunEndState[];
const REASONS: readonly unknown[] = ["turns", "output", "context", "loop-guard", "error"] satisfies RunEndReason[];
const ERROR_LENGTH = 500;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;

// ---- Making one -----------------------------------------------------------------

/** The limit behind a native stop reason. Older chats state no counters, so those are 0. */
export function nativeRunLimit(result: { stopReason?: unknown; turns?: unknown; turnLimit?: unknown }): RunLimit | undefined {
  if (result.stopReason === "truncated") return { kind: "output", source: "provider", continuable: true };
  if (result.stopReason !== "max-turns") return undefined;
  const stats = isRecord(result.turnLimit) ? result.turnLimit : {};
  const stat = (key: string) => count(stats[key]) ?? 0;
  return { kind: "turns", source: "application", continuable: true, turns: count(result.turns) ?? stat("maxTurns"),
    maxTurns: stat("maxTurns"), segmentTurns: stat("segmentTurns"), autoContinued: stat("autoContinued"),
    autoContinueLimit: stat("autoContinueLimit"), skippedToolCalls: stat("skippedToolCalls") };
}

/** The end of a native run, from the stop reason of its loop. */
export function nativeRunEnd(result: { stopReason?: unknown; turns?: unknown; turnLimit?: unknown }): RunEnd {
  const limit = nativeRunLimit(result);
  if (limit) return { state: "failed", reason: limit.kind, limit };
  if (result.stopReason === "complete") return { state: "completed" };
  if (result.stopReason === "aborted") return { state: "cancelled" };
  if (result.stopReason === "loop-guard") return { state: "failed", reason: "loop-guard" };
  if (result.stopReason === "paused") {
    const turns = count(result.turns);
    return { state: "paused", ...(turns === undefined ? {} : { turns }) };
  }
  return { state: "failed" };
}

/** The end of a run from what its runtime reported. */
export function terminalRunEnd({ state, stopReason, limit, error }: Omit<RuntimeTerminal, "code">, failure?: ProviderFailure): RunEnd {
  if (state === "cancelled") return { state };
  const text = error && redactSecretsInString(plainErrorText(error)).replace(/[\x00-\x1f]+/g, " ").trim().slice(0, ERROR_LENGTH);
  if (limit) return { state: "failed", reason: limit.kind, limit, ...(text ? { error: text } : {}) };
  if (state === "completed") return { state: stopReason === "paused" ? "paused" : "completed" };
  return { state: "failed", reason: "error", ...(failure ? { failure } : {}), ...(text ? { error: text } : {}) };
}

// ---- The chat file ----------------------------------------------------------------

/** Marks the event that starts a run. The chat's ID tells a run of this chat from one that a fork copied. */
export const runStartFields = (sessionId: string): Pick<SessionEvent, "runStart"> => ({ runStart: { sessionId } });

/** The fields of the `meta` event that ends a run. Older versions read `runtimeState` only. */
export function runEndFields(end: RunEnd): { runtimeState: RuntimeTerminal["state"]; runEnd: RunEnd } {
  return { runtimeState: end.state === "paused" ? "completed" : end.state === "interrupted" ? "failed" : end.state, runEnd: end };
}

function readLimit(value: unknown): RunLimit | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === "context") return { kind: "context", source: "provider", continuable: false };
  if (value.kind === "output") return { kind: "output", source: "provider", continuable: true };
  if (value.kind !== "turns") return undefined;
  return value.source === "application" ? nativeRunLimit({ stopReason: "max-turns", turns: value.turns, turnLimit: value })
    : { kind: "turns", source: "provider", continuable: true };
}

function readFailure(value: unknown): ProviderFailure | undefined {
  const kind = isRecord(value) && FAILURE_KINDS.find((known) => known === value.kind);
  if (!kind) return undefined;
  const { retryAt } = value;
  return { kind, ...(typeof retryAt === "string" && Number.isFinite(Date.parse(retryAt)) ? { retryAt } : {}) };
}

/** A stored record, without anything this version does not know. */
export function readRunEnd(value: unknown): RunEnd | undefined {
  if (!isRecord(value) || !STATES.includes(value.state)) return undefined;
  const limit = readLimit(value.limit);
  const turns = count(value.turns);
  const failure = readFailure(value.failure);
  return {
    state: value.state as RunEndState, ...(REASONS.includes(value.reason) ? { reason: value.reason as RunEndReason } : {}),
    ...(limit ? { limit } : {}), ...(turns === undefined ? {} : { turns }),
    ...(failure ? { failure } : {}), ...(typeof value.error === "string" ? { error: value.error } : {}),
  };
}

/** The end an event records, also one of an older version. Only native runs have ever saved a stop reason. */
function recordedEnd({ runtimeState: state, runEnd, stopReason, turns, turnLimit }: SessionEvent): RunEnd | undefined {
  if (state !== "completed" && state !== "cancelled" && state !== "failed") return undefined;
  const recorded = readRunEnd(runEnd);
  if (recorded) return recorded;
  if (state === "failed") return { ...nativeRunEnd({ stopReason, turns, turnLimit }), state };
  return state === "completed" && stopReason === "paused" ? nativeRunEnd({ stopReason, turns }) : { state };
}

export interface LastRun {
  /** Missing while the run has recorded no end. */
  end?: RunEnd;
  /** Index of the event that started a run without an end. */
  startedAt?: number;
  /** Saved by a version that did not write this record. */
  legacy: boolean;
}

/** Whether a meta event only marks a run's start or end, so undoing its turn reverts it too. */
export const isRunLifecycleMeta = (event: SessionEvent): boolean =>
  event.type === "meta" && Boolean(event.runStart || event.runEnd || event.runtimeState) &&
  !event.chatSettings && !event.review && !event.checkpointRestore && !event.compaction && !event.runtimeSegments &&
  !event.runtimeHandoff && !event.variantSelection;

/** Alternatives of an answer are saved behind everything else, wherever that answer is. */
const belongsToVariant = (event: SessionEvent) => Boolean(event.responseVariant || event.variantSelection);

/**
 * The end of the alternative that is shown as the last answer of the run which ended at `ended`. Undefined when that run left
 * no answer or its own is shown.
 */
function shownVariantEnd(events: readonly SessionEvent[], ended: number, from: number): LastRun | undefined {
  for (let index = ended - 1; index >= from; index--) {
    const event = events[index];
    if (event.reverted || belongsToVariant(event)) continue;
    if (event.type === "user" || event.runStart || recordedEnd(event)) return undefined;
    if (event.type !== "assistant") continue;
    const { alternatives, selected } = responseVariants(events).get(index) ?? {};
    if (!selected || !alternatives?.has(selected)) return undefined;
    // The first selection of an alternative came with its run. Later ones only choose it again.
    const run = events.find((item) => item.variantSelection?.eventIndex === index && item.variantSelection.id === selected && recordedEnd(item));
    return run && { end: recordedEnd(run), legacy: !readRunEnd(run.runEnd) };
  }
  return undefined;
}

/**
 * The last run of the chat's current runtime, or undefined when the events do not tell. `events` exclude the file header.
 * A regenerated answer counts only while it is shown as the answer of that run: an older turn changes nothing.
 */
export function lastRun(events: readonly SessionEvent[], sessionId: string, from = 0): LastRun | undefined {
  let startedAt: number | undefined;
  for (let index = events.length - 1; index >= from; index--) {
    const event = events[index];
    if (event.reverted || belongsToVariant(event)) continue;
    const end = recordedEnd(event);
    if (end && startedAt === undefined) return shownVariantEnd(events, index, from) ?? { end, legacy: !readRunEnd(event.runEnd) };
    if (end) break;
    if (event.runtimeState === "running") startedAt = index;
    // An undone message takes its run with it, and a fork copies messages without the end of their run.
    if (event.runStart) return event.runStart.sessionId === sessionId ? { startedAt: index, legacy: false } : undefined;
  }
  return startedAt === undefined ? undefined : { startedAt, legacy: true };
}

/** The record for the file header, or null for a chat whose last run has none. */
export function summarizeRunEnd(run: LastRun | undefined, messageCount: number): RunEndSummary | null {
  if (!run || run.legacy) return null;
  const { state, reason } = run.end ?? {};
  return { messageCount, end: state ? { state, ...(reason ? { reason } : {}) } : null };
}

/** The record of a header, or undefined when there is none or an older version has continued the chat since. */
export function readRunEndSummary(header: Record<string, unknown>): RunEndSummary | undefined {
  const { lastRun: value, messageCount } = header;
  if (!isRecord(value) || typeof messageCount !== "number" || value.messageCount !== messageCount) return undefined;
  if (value.end === null) return { messageCount, end: null };
  const end = readRunEnd(value.end);
  return end && { messageCount, end };
}

// ---- Showing it ---------------------------------------------------------------------

/** When a rate limit resets, unless that is a matter of seconds or already past. */
function resetTime(retryAt: string | undefined, now: number): string {
  const time = Date.parse(retryAt ?? "");
  if (!(time - now > 60_000)) return "";
  const today = new Date(time).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", ...(today ? {} : { month: "short", day: "numeric" }) }).format(time);
}

function failureText({ kind, retryAt }: ProviderFailure, now: number): string {
  switch (kind) {
    case "key": return "The provider rejected the API key. Check the key under Models & Providers, then retry.";
    case "access": return "The provider denied access. Check under Models & Providers whether this API key may use the model, then retry.";
    case "credit": return "The provider account has no credit left or has reached its spending limit. Add credit or choose another model, then retry.";
    case "rate": {
      const reset = resetTime(retryAt, now);
      return `The provider’s rate limit is reached. ${reset ? `It resets at ${reset}.` : "Wait a moment, then retry."}`;
    }
    case "unavailable": return "The provider has problems right now. Try again later.";
    case "network": return "The provider could not be reached, or it stopped answering. Check your connection and the provider’s address, then retry.";
  }
}

/**
 * The words for a run's end: the short status and, unless the run just completed or paused, what the chat says about it.
 * `runtime` names the runtime that ran, without it the text stays neutral.
 */
export function describeRunEnd({ state, reason, limit, failure, error }: RunEnd, runtime?: { external: boolean; label?: string },
  now = Date.now()): { status: string; text: string } {
  switch (state) {
    case "completed": return { status: "Completed", text: "" };
    case "paused": return { status: "Paused safely", text: "" };
    case "cancelled": return { status: "Cancelled", text: "Turn cancelled." };
    case "interrupted": return { status: "Interrupted", text: runtime?.external
      ? "Connection interrupted. The runtime may have performed work before the disconnect."
      : "Turn interrupted. Code Penguin closed before the answer was complete, and the last action may already have run." };
  }
  switch (reason) {
    case "context": return { status: "Context limit reached",
      text: "This conversation is too long for the model’s context window. Reduce the context before retrying." };
    case "output": return { status: "Response truncated", text: "The provider truncated the response at its output limit." };
    case "turns": {
      const maxTurns = limit && "maxTurns" in limit && limit.maxTurns;
      return { status: "Turn limit reached", text: limit?.source === "provider" ? `${runtime?.label ?? "The agent"} reached its own turn limit.`
        : `Reached the Penguin turn limit${maxTurns ? ` (${maxTurns} turns)` : ""}. Adjust it in Settings.` };
    }
    case "loop-guard": return { status: "Repeated tool errors",
      text: "Stopped after repeated identical tool errors. Review the last action before continuing." };
  }
  return { status: reason ? "Run failed" : "Failed", text: failure ? failureText(failure, now)
    : `Turn failed. ${error ? error.replace(/[^.!?…]$/, "$&.") : "Check the last result before retrying."}` };
}

/** Whether a chat needs a look because of how its last run ended. Stopping a run is the user's own choice. */
export const runNeedsLook = (end: Pick<RunEnd, "state"> | undefined) => end?.state === "failed" || end?.state === "interrupted";
