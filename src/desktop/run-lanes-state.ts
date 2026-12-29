import { turnCuts, windowStart } from "./chat-window.js";
import type { DockSnapshot } from "./request-dock-state.js";

// Up to three chats side by side: which chats have a lane, which one has the focus and how much of each is drawn. State only,
// no DOM and no network. Contract: src/desktop/CONCURRENT_RUNS_CONTRACT.md, "Lanes".

/** Lanes shown at once. Further runs wait in `overflow`. */
export const LANE_LIMIT = 3;
/** Turns drawn in a lane without the focus. The focused chat has its own, larger window (`FIRST_TURNS` in chat-window.ts). */
export const LANE_TAIL_TURNS = 3;
/** Turns added when a reader scrolls to the top of a lane. */
export const LANE_BATCH_TURNS = 10;
/** A reply is not taken this soon after its request took the place of another one. */
const REPLY_GUARD_MS = 500;

/** The chat's ID, or the run's ID while a new chat has none. */
export type LaneKey = string;
export type LanePart = "messages" | "scroll" | "approval" | "run-status" | "run-timing";

export interface LaneRun {
  /** Null for a chat that is shown without an active run. */
  runId: string | null;
  /** Null until a new chat got its ID. */
  sessionId: string | null;
  projectId: string | null;
}

export interface LaneWindow {
  /** Timeline index of the first drawn message, as `windowStart` returns it. Not an `eventIndex`. */
  from: number;
  /** Nothing is left above `from`. */
  complete: boolean;
}

/** `from: 0` with `complete: false` means that no window was set yet. */
export interface Lane extends LaneRun, LaneWindow {
  key: LaneKey;
  focused: boolean;
}

/** Unchanged between two changes of the lanes, so it can be compared by identity. */
export interface LanesSnapshot {
  lanes: readonly Lane[];
  /** Runs without a lane, in the order of the last `sync`. */
  overflow: readonly LaneRun[];
  focusedKey: LaneKey | null;
}

// ---- Element IDs ------------------------------------------------------------------

/**
 * ID of an element of a lane without the focus. The focused lane keeps `#messages`, `#scroll`, `#approval`, `#run-status` and
 * `#run-timing`, which this never returns. Two different keys never share an ID.
 */
export function laneDomId(key: LaneKey, part: LanePart): string {
  return "lane-" + key.replace(/[^A-Za-z0-9-]/gu, char => "_" + char.codePointAt(0)!.toString(16) + "_") + "-" + part;
}

// ---- Drawn turns ------------------------------------------------------------------

type Timeline = Parameters<typeof windowStart>[0];

const windowFrom = (from: number): LaneWindow => ({ from, complete: from === 0 });

/** The last `turns` turns. Starts at a cut of `turnCuts`, so a tool call and its result stay together. */
export function tailWindow(timeline: Timeline, turns = LANE_TAIL_TURNS): LaneWindow {
  return windowFrom(windowStart(timeline, Math.max(1, turns)));
}

/** The window with `turns` more turns above `from`. The caller keeps the first drawn message in place. */
export function olderBatch(timeline: Timeline, from: number, turns = LANE_BATCH_TURNS): LaneWindow {
  return windowFrom(turnCuts(timeline).filter(index => index < from).at(-Math.max(1, turns)) ?? 0);
}

/** The window that also holds message `eventIndex`. Unchanged when it is drawn already: a jump never removes turns. */
export function jumpWindow(timeline: Timeline, from: number, eventIndex: number): LaneWindow {
  return windowFrom(Math.min(from, windowStart(timeline, 1, eventIndex)));
}

// ---- Replies ----------------------------------------------------------------------

export interface ReplyCheck {
  focusedKey: LaneKey | null;
  /** The lane whose control was used. */
  laneKey: LaneKey;
  /** The run and the request that control was drawn for. */
  runId: string | null;
  requestId: string;
  /** The dock of that lane's view, read now and not when the control was drawn. */
  dock: DockSnapshot;
  now: number;
}

/**
 * Whether a click or shortcut may answer this request. Check it right before `POST /api/approval`: the focus, the run or the
 * request may have changed since the button was drawn.
 */
export function canReply({ focusedKey, laneKey, runId, requestId, dock, now }: ReplyCheck): boolean {
  const { active, activeSince, owner } = dock;
  return focusedKey === laneKey && runId !== null && owner.runId === runId &&
    active !== null && active.key === requestId && active.blocking && active.phase === "open" &&
    activeSince !== null && now - activeSince >= REPLY_GUARD_MS;
}

// ---- Lanes ------------------------------------------------------------------------

export interface RunLanes {
  snapshot(): LanesSnapshot;
  /** Calls back after every change. Returns how to stop. */
  subscribe(listener: (snapshot: LanesSnapshot) => void): () => void;
  /**
   * All chats that may have a lane: the active runs, and the open chat even when it is idle. Lanes keep their place, free
   * places go to the next runs. A lane that is gone loses the focus, and no other lane takes it.
   */
  sync(runs: readonly LaneRun[]): void;
  /** Moves the focus. A run from `overflow` takes the place of the last lane without the focus. False for an unknown key. */
  focus(key: LaneKey | null): boolean;
  /** A new chat got its ID. The lane keeps its place, its focus and its window. False when nothing has the key `from`. */
  rekey(from: LaneKey, to: LaneKey): boolean;
  setWindow(key: LaneKey, window: LaneWindow): boolean;
}

type Entry = LaneRun & LaneWindow & { key: LaneKey };

const unset: LaneWindow = { from: 0, complete: false };
const keyOf = (run: LaneRun): LaneKey | null => run.sessionId ?? run.runId;

export function createRunLanes(): RunLanes {
  let shown: Entry[] = [];
  let hidden: Entry[] = [];
  let focusedKey: LaneKey | null = null;
  let current: LanesSnapshot = { lanes: [], overflow: [], focusedKey };
  const listeners = new Set<(snapshot: LanesSnapshot) => void>();

  function changed() {
    const next: LanesSnapshot = {
      lanes: shown.map(entry => ({ ...entry, focused: entry.key === focusedKey })),
      overflow: hidden.map(({ runId, sessionId, projectId }) => ({ runId, sessionId, projectId })),
      focusedKey,
    };
    // The run list is polled, and mostly nothing changed.
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    current = next;
    for (const listener of [...listeners]) listener(current);
  }

  return {
    snapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    sync(runs) {
      const places = new Map<Entry, Entry>();
      const waiting: Entry[] = [];
      const seen = new Set<LaneKey>();
      for (const { runId, sessionId, projectId } of runs) {
        const key = keyOf({ runId, sessionId, projectId });
        if (key === null) continue;
        // A lane keeps the key of its run until `rekey`, because the IDs of its elements depend on it.
        const lane = shown.find(entry => entry.key === key || (runId !== null && entry.runId === runId) ||
          (sessionId !== null && entry.sessionId === sessionId));
        const entry: Entry = { ...lane ?? { key, ...unset }, runId, sessionId, projectId };
        if (seen.has(entry.key)) continue;
        seen.add(entry.key);
        if (lane) places.set(lane, entry);
        else waiting.push(entry);
      }
      const kept = shown.flatMap(entry => places.get(entry) ?? []);
      const free = LANE_LIMIT - kept.length;
      shown = [...kept, ...waiting.slice(0, free)];
      hidden = waiting.slice(free);
      if (!shown.some(entry => entry.key === focusedKey)) focusedKey = null;
      changed();
    },
    focus(key) {
      const waiting = hidden.find(entry => entry.key === key);
      if (waiting) {
        // The chat that had the focus stays beside the new one.
        const place = shown.findLastIndex(entry => entry.key !== focusedKey);
        const evicted = { ...shown[place], ...unset };
        // Without a lane there are no elements left that need the old key.
        evicted.key = keyOf(evicted) ?? evicted.key;
        shown = shown.with(place, waiting);
        hidden = [evicted, ...hidden.filter(entry => entry !== waiting)];
      } else if (key !== null && !shown.some(entry => entry.key === key)) return false;
      focusedKey = key;
      changed();
      return true;
    },
    rekey(from, to) {
      const known = [...shown, ...hidden].find(entry => entry.key === from);
      if (!known) return false;
      if (from === to) return true;
      const update = (entries: Entry[]) => entries.filter(entry => entry.key !== to)
        .map(entry => entry === known ? { ...entry, key: to, sessionId: entry.sessionId ?? to } : entry);
      shown = update(shown);
      hidden = update(hidden);
      // Two lanes that turned out to be one chat leave a place for the next run.
      while (shown.length < LANE_LIMIT && hidden.length) shown.push(hidden.shift()!);
      if (focusedKey === from) focusedKey = to;
      else if (!shown.some(entry => entry.key === focusedKey)) focusedKey = null;
      changed();
      return true;
    },
    setWindow(key, { from, complete }) {
      if (!shown.some(entry => entry.key === key)) return false;
      shown = shown.map(entry => entry.key === key ? { ...entry, from, complete } : entry);
      changed();
      return true;
    },
  };
}
