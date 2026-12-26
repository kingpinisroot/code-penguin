import { appendActivity } from "./chat-activity.js";
import type { ConversationView } from "./chat-renderer-types.js";
import type { ChatTurn } from "./chat-turns.js";
import type { ElFn, IconFn, SavedSessionDetail, SessionDetail, SessionEvent, TimelineMessage } from "./renderer-types.js";
import type { ActivityModel, ActivitiesEvent, CockpitView, MessageEvent, ToolCallRef, ToolRow } from "./run-cockpit-types.js";
import { LANE_BATCH_TURNS, LANE_TAIL_TURNS, olderBatch, tailWindow, type LaneWindow } from "./run-lanes-state.js";

// Draws a bounded tail of a saved conversation into a peer lane's transcript container, without
// touching `state.session`, `#messages`, `#scroll`, or the focused chat's renderer state.
// Contract: src/desktop/CONCURRENT_RUNS_CONTRACT.md, "Lanes".

export interface LaneTranscriptDeps {
  el: ElFn;
  icon: IconFn;
  timelineFallback(events?: readonly SessionEvent[]): TimelineMessage[];
  appendUser(turns: CockpitView["turns"], item: MessageEvent & { role: "user" },
    session: SessionDetail | null | undefined, activity: ActivityModel): void;
  messageNode(item: MessageEvent, session: SessionDetail | null | undefined): HTMLElement | null;
  placeResponse(block: HTMLElement, node: HTMLElement | null): void;
  toolActivity(call: Partial<ToolCallRef>, activity: ActivityModel): ToolRow;
  finishTool(tool: ToolRow, content: unknown, changes: unknown, display: unknown): void;
  runtimeActivity(item: MessageEvent, activity: ActivityModel): HTMLElement;
  appendSavedActivities(item: ActivitiesEvent, block: HTMLElement, turn: ChatTurn, activity: ActivityModel): void;
  runtimeDivider(item: MessageEvent, label: string, settings: Record<string, unknown>): HTMLElement;
  modelIdentity(item: { responseModel?: unknown } | null, fallback?: unknown): string;
}

export interface LaneTranscriptDrawOptions {
  view: CockpitView;
  session: SavedSessionDetail;
  window: LaneWindow;
  setWindow(next: LaneWindow): void;
  historyButton: HTMLButtonElement;
}

/** The focused renderer must not reuse turns a lane drawing replaced. */
function forgetDrawing(view: CockpitView) {
  Object.assign(view, { sealed: [], from: undefined } satisfies Partial<ConversationView>);
}

function replaySlice(
  deps: LaneTranscriptDeps,
  view: CockpitView,
  session: SavedSessionDetail,
  timeline: readonly TimelineMessage[],
  from: number,
) {
  const { el, icon } = deps;
  const openTools = new Map<string, ToolRow>();
  view.turns.reset([]);
  for (let i = from; i < timeline.length; i++) {
    const item = timeline[i] as MessageEvent & TimelineMessage;
    if (item.runtimeHandoff) {
      for (const tool of openTools.values()) tool.set("Interrupted");
      openTools.clear();
      const segment = session.runtimeSegments?.find(({ startEventIndex }) => startEventIndex === item.eventIndex);
      if (segment) {
        view.turns.divider(deps.runtimeDivider(item, segment.label, segment.settings as Record<string, unknown>));
      }
      continue;
    }
    if (item.role === "user") {
      deps.appendUser(view.turns, item as MessageEvent & { role: "user" }, session, view.activity);
      continue;
    }
    const turn = view.turns.resolve(item.turnId);
    const block = view.turns.assistant(turn, item.runtime ?? session.runtime ?? "penguin", deps.modelIdentity(item));
    if (item.role === "tool") {
      if (item.activities?.length) {
        deps.appendSavedActivities(item as ActivitiesEvent, block, turn, view.activity);
      } else if ((item.runtime ?? session.runtime ?? "penguin") !== "penguin") {
        appendActivity(block, deps.runtimeActivity(item, view.activity), el, icon);
      } else {
        const callId = item.toolCallId ?? item.id ?? String(i);
        let tool = openTools.get(callId);
        if (!tool) {
          tool = deps.toolActivity({ id: callId, name: item.name ?? item.display?.title }, view.activity);
          appendActivity(block, tool.row, el, icon);
        }
        deps.finishTool(tool, item.content, item.changes, item.display);
        openTools.delete(callId);
      }
      continue;
    }
    const node = deps.messageNode(item, session);
    deps.placeResponse(block, node);
    for (const call of item.toolCalls ?? []) {
      const tool = deps.toolActivity(call, view.activity);
      tool.call = call;
      openTools.set(call.id, tool);
      appendActivity(block, tool.row, el, icon);
    }
  }
  const running = view.running && !view.finished;
  for (const tool of openTools.values()) tool.set(running ? "Running" : "Interrupted");
  if (view.preview?.textContent) view.messages.append(view.preview);
}

/**
 * Draws a peer lane's saved session using its current `LaneWindow`. Initializes unset windows
 * (`from: 0, complete: false`) to `tailWindow(timeline, LANE_TAIL_TURNS)`.
 */
export function drawLaneTranscript(deps: LaneTranscriptDeps, options: LaneTranscriptDrawOptions): LaneWindow {
  const { view, session, window: current, setWindow, historyButton } = options;
  const timeline = session.timeline ?? deps.timelineFallback(session.events);
  let active = current;
  if (!active.complete && active.from === 0) {
    active = tailWindow(timeline, LANE_TAIL_TURNS);
    setWindow(active);
  } else if (active.from > timeline.length) {
    active = tailWindow(timeline, LANE_TAIL_TURNS);
    setWindow(active);
  }
  replaySlice(deps, view, session, timeline, active.from);
  forgetDrawing(view);
  historyButton.hidden = active.complete || active.from === 0;
  return active;
}

/**
 * Loads one older batch (`LANE_BATCH_TURNS`) into a peer lane while keeping the first previously
 * drawn message anchored at its viewport offset.
 */
export function loadEarlierLaneBatch(
  deps: LaneTranscriptDeps,
  options: LaneTranscriptDrawOptions & { scroll: HTMLElement },
): LaneWindow {
  const { view, session, window: current, setWindow, historyButton, scroll } = options;
  const timeline = session.timeline ?? deps.timelineFallback(session.events);
  const next = olderBatch(timeline, current.from, LANE_BATCH_TURNS);
  if (next.from === current.from && next.complete === current.complete) {
    historyButton.hidden = true;
    return current;
  }
  const anchorNode = view.messages.querySelector<HTMLElement>("[data-event-index]") ?? view.messages.firstElementChild as HTMLElement | null;
  const anchorEvent = anchorNode?.dataset.eventIndex;
  const anchorTop = anchorNode?.getBoundingClientRect().top;
  const prevHeight = scroll.scrollHeight;
  const prevScrollTop = scroll.scrollTop;

  setWindow(next);
  replaySlice(deps, view, session, timeline, next.from);
  forgetDrawing(view);
  historyButton.hidden = next.complete || next.from === 0;

  if (anchorEvent !== undefined && anchorTop !== undefined) {
    const replacement = view.messages.querySelector<HTMLElement>(`[data-event-index="${CSS.escape(anchorEvent)}"]`);
    if (replacement) {
      const moved = replacement.getBoundingClientRect().top - anchorTop;
      if (Math.abs(moved) > 1) scroll.scrollTop += moved;
      return next;
    }
  }
  const delta = scroll.scrollHeight - prevHeight;
  if (delta > 0) scroll.scrollTop = prevScrollTop + delta;
  return next;
}
