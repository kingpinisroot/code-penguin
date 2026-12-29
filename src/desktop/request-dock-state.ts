import type { RuntimeId } from "../runtime/agent.js";
import type { RunEnd } from "../sessions/run-end.js";
import type { ApprovalRequest } from "./renderer-types.js";
import type { ApprovalClosedBy, ApprovalClosedEvent } from "./run-registry.js";

// What one chat wants from its user, and in which order: requests of the run, a run that can go on, the project's trust and
// the setup. State only, no DOM and no network. Contract: src/desktop/REQUEST_DOCK_CONTRACT.md.

// ---- Items ------------------------------------------------------------------------

/** Requests a run waits for. */
export type RunRequestKind = "approval" | "questions" | "secrets" | "elicitation" | "permission";
/** Ends of a run that the user can continue. */
export type ContinuationKind = "turn-limit" | "paused" | "loop-guard";
export type DockRequestKind = RunRequestKind | ContinuationKind | "trust" | "setup";

/** `deciding`: the answer is on its way. `expired`: the time is up and the server has not said so yet. */
export type DockPhase = "open" | "deciding" | "expired";

/** The conversation a dock belongs to. A new chat has no run and no session yet. */
export interface DockOwner {
  runId: string | null;
  sessionId: string | null;
  projectId: string | null;
}

/** `instruct`: continue with a message of the user. `settings`: open the turn limit in Settings. */
export type ContinuationAction = "continue" | "instruct" | "settings";

export interface DockContinuation {
  kind: ContinuationKind;
  /** The runtime that ran. The chat may have another one selected by now. */
  runtime: RuntimeId | null;
  turns?: number;
  maxTurns?: number;
  /** Proposed actions that were not run. */
  skippedToolCalls: number;
  /** What to offer, the main action first. */
  actions: readonly ContinuationAction[];
}

export interface DockTrust {
  projectId: string | null;
  /** `review`: changed project settings block the next run. `untrusted`: they are only left out. */
  state: "review" | "untrusted";
}

export interface DockSetup {
  /** What is missing before a message can be sent. */
  needs: "project" | "provider" | "runtime";
}

interface DockItemBase<K extends DockRequestKind> {
  /** Stable for as long as the item is shown. The ID of a run request. */
  key: string;
  kind: K;
  phase: DockPhase;
}

/** `request` may carry the original arguments. Never copy them out of the card; `ResolvedRequestRecord` has the safe fields. */
export type DockRequestItem = DockItemBase<RunRequestKind> & { blocking: true; request: ApprovalRequest };
export type DockItem = DockRequestItem
  | DockItemBase<ContinuationKind> & { blocking: false; continuation: DockContinuation }
  | DockItemBase<"trust"> & { blocking: false; trust: DockTrust }
  | DockItemBase<"setup"> & { blocking: false; setup: DockSetup };

// ---- Outcomes ---------------------------------------------------------------------

/**
 * How a request ended. `allowed-run`: allowed for the rest of the run. `declined`: questions or a form without an answer.
 * `cancelled`: the run or the helper that asked was over first. `withdrawn`: it is gone and nothing says what became of it.
 */
export type ResolvedOutcome = "allowed" | "allowed-run" | "answered" | "denied" | "declined" | "expired" | "cancelled" | "withdrawn";

/** A closed request as the transcript may show it. Holds redacted text only: no arguments, answers or secrets. */
export interface ResolvedRequestRecord {
  id: string;
  runId: string | null;
  kind: RunRequestKind;
  outcome: ResolvedOutcome;
  by: ApprovalClosedBy | null;
  tool: string;
  summary: string;
  callId?: string;
  turnId?: string;
  requester?: "delegate" | "subagent";
  subagentId?: string;
  instruction?: string;
  decidedAt: number;
}

/**
 * The end of a request: an `approval_closed` event, or only its ID with `allow: null` when this window lost track of it.
 * Older servers sent no more than `id`, `allow` and `reason`.
 */
export type DockClosed = { id: string; allow: boolean | null } & Partial<Omit<ApprovalClosedEvent, "id" | "allow">>;

// ---- The dock ---------------------------------------------------------------------

/** Unchanged between two changes of the dock, so it can be compared by identity. */
export interface DockSnapshot {
  owner: Readonly<DockOwner>;
  /** The one item to show. */
  active: DockItem | null;
  /** When `active` took the place of another item. A click aimed at the previous one must not decide this one. */
  activeSince: number | null;
  /** The other items in the order they will be shown. */
  waiting: readonly DockItem[];
  /** Open requests of the run, the active one included. */
  blocking: number;
}

export interface RequestDock {
  snapshot(): DockSnapshot;
  /** Calls back after every change. Returns how to stop. */
  subscribe(listener: (snapshot: DockSnapshot) => void): () => void;

  /** The view starts a run. Requests of an earlier run are withdrawn and its continuation is gone. */
  bindRun(runId: string): void;
  /** The conversation got its ID, or the view was given another project. */
  bindSession(sessionId: string | null, projectId?: string | null): void;

  /** Adds a request. False when it belongs to another run, is already here or is already closed. */
  open(request: ApprovalRequest): boolean;
  /** Marks a request while its answer is sent, takes the mark back after a failure, or marks it as expired for good. */
  setPhase(id: string, phase: DockPhase): boolean;
  /** Closes a request. A repeated call changes nothing and returns the same record. Null when the request is unknown. */
  close(closed: DockClosed): ResolvedRequestRecord | null;
  /** Withdraws every request that the server no longer lists. */
  retain(openIds: readonly string[]): void;
  /** The run is over: what is still open is withdrawn. */
  endRun(): void;

  showContinuation(continuation: DockContinuation): void;
  clearContinuation(): void;
  setTrust(trust: DockTrust | null): void;
  setSetup(setup: DockSetup | null): void;

  /** Closed requests of one tool call, or of a whole turn without a `callId`, oldest first. */
  resolvedFor(where: { turnId?: string; callId?: string }): ResolvedRequestRecord[];
}

/** Closed requests a dock remembers. */
const RESOLVED_LIMIT = 200;

export function requestKind({ kind, form }: Pick<ApprovalRequest, "kind" | "form">): RunRequestKind {
  return kind === "input" ? form === "secrets" ? "secrets" : "questions" : kind === "elicitation" || kind === "permission" ? kind : "approval";
}

function outcomeOf(kind: RunRequestKind, { allow, by, reason, remembered }: DockClosed): ResolvedOutcome {
  if (allow === null) return "withdrawn";
  const form = kind === "questions" || kind === "secrets" || kind === "elicitation";
  if (allow) return form ? "answered" : remembered ? "allowed-run" : "allowed";
  if (by === "expired" || reason === "expired") return "expired";
  if ((by && by !== "user") || reason === "aborted") return "cancelled";
  return form ? "declined" : "denied";
}

export function createRequestDock(initial: Partial<DockOwner> = {}, { now = Date.now }: { now?: () => number } = {}): RequestDock {
  let owner: DockOwner = { runId: null, sessionId: null, projectId: null, ...initial };
  const requests = new Map<string, DockRequestItem>();
  const resolved = new Map<string, ResolvedRequestRecord>();
  let continuation: DockItem | null = null;
  let trust: Extract<DockItem, { kind: "trust" }> | null = null;
  let setup: Extract<DockItem, { kind: "setup" }> | null = null;
  let current: DockSnapshot = { owner, active: null, activeSince: null, waiting: [], blocking: 0 };
  const listeners = new Set<(snapshot: DockSnapshot) => void>();

  function changed() {
    const open = [...requests.values()].sort((a, b) => (a.request.createdAt ?? 0) - (b.request.createdAt ?? 0));
    // A request stays in place until it is closed, whatever arrives meanwhile: a swap under the pointer could allow the wrong one.
    const pinned = current.active?.blocking ? requests.get(current.active.key) : undefined;
    const items: DockItem[] = [...(pinned ? [pinned, ...open.filter(item => item !== pinned)] : open),
      ...[continuation, trust, setup].filter(item => item !== null)];
    const [active = null, ...waiting] = items;
    const activeSince = !active ? null : active.key === current.active?.key ? current.activeSince : now();
    current = { owner, active, activeSince, waiting, blocking: open.length };
    for (const listener of [...listeners]) listener(current);
  }

  function settle(closed: DockClosed): ResolvedRequestRecord | null {
    const before = resolved.get(closed.id);
    // The real outcome may still arrive after a request was withdrawn. Nothing else changes a closed one.
    if (before && (before.outcome !== "withdrawn" || closed.allow === null)) return before;
    const item = requests.get(closed.id);
    const tool = closed.tool ?? item?.request.tool ?? before?.tool;
    if (tool === undefined) return null;
    const kind = closed.kind ? requestKind({ kind: closed.kind, form: closed.form }) : item?.kind ?? before?.kind ?? "approval";
    const pick = <K extends "callId" | "turnId" | "requester" | "subagentId">(key: K): Pick<ResolvedRequestRecord, K> | undefined => {
      const value = closed[key] ?? item?.request[key] ?? before?.[key];
      return value === undefined ? undefined : { [key]: value } as Pick<ResolvedRequestRecord, K>;
    };
    const record: ResolvedRequestRecord = {
      id: closed.id, runId: item?.request.runId ?? before?.runId ?? owner.runId, kind, outcome: outcomeOf(kind, closed), by: closed.by ?? null,
      tool, summary: closed.summary ?? item?.request.summary ?? before?.summary ?? "",
      ...pick("callId"), ...pick("turnId"), ...pick("requester"), ...pick("subagentId"),
      ...(closed.instruction ? { instruction: closed.instruction } : {}), decidedAt: closed.decidedAt ?? now(),
    };
    requests.delete(closed.id);
    resolved.delete(closed.id);
    resolved.set(closed.id, record);
    while (resolved.size > RESOLVED_LIMIT) resolved.delete(resolved.keys().next().value!);
    return record;
  }

  function withdraw(ids: readonly string[]) {
    for (const id of ids) settle({ id, allow: null });
    if (ids.length) changed();
  }

  return {
    snapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    bindRun(runId) {
      if (owner.runId === runId) return;
      for (const id of [...requests.keys()]) settle({ id, allow: null });
      continuation = null;
      owner = { ...owner, runId };
      changed();
    },
    bindSession(sessionId, projectId = owner.projectId) {
      if (owner.sessionId === sessionId && owner.projectId === projectId) return;
      owner = { ...owner, sessionId, projectId };
      changed();
    },
    open(request) {
      if (request.runId && owner.runId && request.runId !== owner.runId) return false;
      const closed = resolved.get(request.id);
      // Withdrawn was only a guess: the server still offers the request.
      if (closed && closed.outcome !== "withdrawn") return false;
      const known = requests.get(request.id);
      if (known) {
        // A copy sent again is redacted, so the first one stays. Only its place in the queue can change.
        const { batchIndex, batchCount } = request;
        if (batchIndex !== known.request.batchIndex || batchCount !== known.request.batchCount) {
          requests.set(request.id, { ...known, request: { ...known.request, batchIndex, batchCount } });
          changed();
        }
        return false;
      }
      resolved.delete(request.id);
      requests.set(request.id, { key: request.id, kind: requestKind(request), phase: "open", blocking: true, request });
      changed();
      return true;
    },
    setPhase(id, phase) {
      const item = requests.get(id);
      if (!item || item.phase === phase || item.phase === "expired") return false;
      requests.set(id, { ...item, phase });
      changed();
      return true;
    },
    close(closed) {
      const before = resolved.get(closed.id);
      const record = settle(closed);
      if (record !== before && record) changed();
      return record;
    },
    retain: openIds => withdraw([...requests.keys()].filter(id => !openIds.includes(id))),
    endRun: () => withdraw([...requests.keys()]),
    showContinuation(next) {
      continuation = { key: "continuation", kind: next.kind, phase: "open", blocking: false, continuation: next };
      changed();
    },
    clearContinuation() {
      if (!continuation) return;
      continuation = null;
      changed();
    },
    setTrust(next) {
      if (next?.projectId === trust?.trust.projectId && next?.state === trust?.trust.state) return;
      trust = next && { key: "trust", kind: "trust", phase: "open", blocking: false, trust: next };
      changed();
    },
    setSetup(next) {
      if (next?.needs === setup?.setup.needs) return;
      setup = next && { key: "setup", kind: "setup", phase: "open", blocking: false, setup: next };
      changed();
    },
    resolvedFor: ({ turnId, callId }) => turnId === undefined && callId === undefined ? []
      // Runtimes may use a call ID again in another turn.
      : [...resolved.values()].filter(item => (callId === undefined || item.callId === callId) &&
        (turnId === undefined || item.turnId === turnId || (callId !== undefined && item.turnId === undefined))),
  };
}

// ---- Continuing a run -------------------------------------------------------------

/** Whether the user can continue a run that ended like this. Output and context limits have their own remedies in the run note. */
export function continuationKind(end: Pick<RunEnd, "state" | "reason"> | null | undefined): ContinuationKind | null {
  if (end?.state === "paused") return "paused";
  if (end?.state !== "failed") return null;
  return end.reason === "turns" ? "turn-limit" : end.reason === "loop-guard" ? "loop-guard" : null;
}

const continuationActions: Record<ContinuationKind, readonly ContinuationAction[]> = {
  paused: ["continue", "instruct"], "turn-limit": ["continue", "settings"], "loop-guard": ["continue"],
};

/** What the dock offers after a run ended, or null when there is nothing to continue. */
export function continuationOf(end: RunEnd | null | undefined, runtime: RuntimeId | null = null, skipped = 0): DockContinuation | null {
  const kind = continuationKind(end);
  if (!end || !kind) return null;
  const limit = kind === "turn-limit" && end.limit?.kind === "turns" ? end.limit : undefined;
  const counters = limit?.source === "application" ? limit : undefined;
  const turns = end.turns ?? counters?.turns;
  return {
    kind, runtime, skippedToolCalls: skipped || counters?.skippedToolCalls || 0,
    ...(turns ? { turns } : {}), ...(counters?.maxTurns ? { maxTurns: counters.maxTurns } : {}),
    // The setting is Penguin's own limit. A runtime's limit is not changed there.
    actions: limit?.source === "provider" ? ["continue"] : continuationActions[kind],
  };
}
