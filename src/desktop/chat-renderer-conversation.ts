import { describeRunEnd, runNeedsLook } from "../sessions/run-end.js";
import type { TurnRecord } from "./activity-panel.js";
import type { MessageActions } from "./chat-renderer-actions.js";
import type { Messages } from "./chat-renderer-messages.js";
import type { ToolRows } from "./chat-renderer-tools.js";
import type {
  ChatContent, ChatEvent, ChatRendererDeps, ChatSession, ConversationView, DividerSettings, MessageBody, ReasoningState, SavedActivitiesItem,
  SealedTurn, TimelineAction, TimelineItem, ToolRow, Turn, TurnReview, WritableDataset,
} from "./chat-renderer-types.js";
import type { ConversationTurns } from "./chat-turns.js";
import { drawFolds, showDock } from "./request-dock-ui.js";
import { FIRST_TURNS, JUMP_TURNS, SCROLL_TURNS, windowStart } from "./chat-window.js";
import type { EarlierQuestion } from "./turn-rail.js";

// The open conversation: mounts its view, replays the saved timeline into it without losing the
// reader's place, focus or open rows, and announces milestones to screen readers.

type Keyed<T> = [key: string | undefined, value: T];

/** Where a stretch of the timeline is drawn, and what an earlier drawing left for it. */
interface Drawing {
  root: Element;
  turns: ConversationTurns;
  models: ReadonlyMap<number, string>;
  runtime: string;
  /** Finished turns that a later render can keep. */
  sealed: SealedTurn[];
  reviews: Map<Turn, TurnReview>;
  activities?: ReadonlyMap<string, HTMLDetailsElement[]>;
  previous?: ReadonlyMap<number, MessageBody>;
  stopped?: boolean;
}

export function mountConversationRenderer(deps: ChatRendererDeps, { rawCardIndexes, restoreRawCards }: ChatContent,
  { responseNode, recoveryNotice }: MessageActions, messages: Messages, tools: ToolRows) {
  const {
    $, el, button, icon, state, request, notice, mountTurnRail, conversationTurns, retainedTurns, activityDisclosures, addActivityTime,
    appendActivity, conversationActivity, elapsedTime, formatDuration, openActivity, startActivity, guidanceQueue,
    latestModel, displayResponseIdentity, backgroundDelivery, modelOptions, choices, chatFind, activeRuntime, runtimeLogo,
    syncDraft, outcomes, autoDrafts, guidanceCards, runFor, renderHelperStrip, restoredStatus, endNote, renderRunNote, composerKey, contextFiles,
    snapshotPrompt, discardUnusedPastes, restorePrompt, focusComposer, clearRecall,
  } = deps;
  const {
    assistantHeading, modelIdentity, pluginUses, includePlugin, appendUser, reasoningState, openReasoning, restoreReasoning, placeResponse,
    messageBodies, messageNode,
  } = messages;
  const { toolActivity, finishTool, activityKey, runtimeActivity, appendSavedActivities } = tools;

  // ---- Viewport -------------------------------------------------------------
  const followingChat = (scroll: HTMLElement) => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 32;

  const turnRail = mountTurnRail({ el, chat: $("chat"), scroll: $("scroll"), inner: $("scroll").querySelector<HTMLElement>(".chat-inner")!,
    earlier: earlierQuestions, draw: eventIndex => drawEarlier(eventIndex) });
  function setEmpty(empty: boolean) {
    $("empty").hidden = !empty;
    $("chat").classList.toggle("is-empty", empty);
  }
  function syncJump() {
    $("jump-latest").hidden = followingChat($("scroll")) || !$("empty").hidden;
  }
  $("scroll").addEventListener("scroll", syncJump, { passive: true });
  const chatSize = new ResizeObserver(() => {
    syncJump();
    turnRail.layout();
  });
  chatSize.observe($("scroll"));
  chatSize.observe($("scroll").querySelector(".chat-inner")!);
  $("jump-latest").onclick = () => {
    $("scroll").scrollTop = $("scroll").scrollHeight;
    syncJump();
    focusComposer({ preventScroll: true });
  };

  // Older turns are drawn one screen before the reader gets to them. The button also works from the keyboard.
  const earlierButton = $("earlier-messages");
  const nearTop = new IntersectionObserver(entries => {
    if (entries.at(-1)!.isIntersecting) drawEarlier(deps.currentView.from, SCROLL_TURNS);
  }, { root: $("scroll"), rootMargin: "100% 0px 0px 0px" });
  function syncEarlier() {
    earlierButton.hidden = !deps.currentView.from;
    // Observing again reports the position again, for the case that the new turns did not fill the screen.
    nearTop.unobserve(earlierButton);
    if (!earlierButton.hidden) nearTop.observe(earlierButton);
  }
  earlierButton.onclick = () => {
    const first = deps.currentView.from;
    drawEarlier();
    $("action-announcement").textContent = earlierButton.hidden ? "The whole chat is shown." : "Earlier messages added above.";
    if (earlierButton.hidden) responseNode(first)?.focus({ preventScroll: true });
  };

  // ---- Saved events ---------------------------------------------------------
  function transcript(events: readonly ChatEvent[] = []) {
    return events.filter((event) => ["assistant", "user", "tool"].includes(event.role!));
  }

  function timelineFallback(events: readonly ChatEvent[] = []) {
    const items: TimelineItem[] = [];
    let hasUser = false;
    for (const [eventIndex, event] of events.entries()) {
      if (event.reverted || !["user", "assistant", "tool"].includes(event.role!)) continue;
      const actions: TimelineAction[] = [];
      if (event.content) actions.push("copy");
      if (event.role === "user") { actions.push("edit"); hasUser = true; }
      actions.push("fork");
      if (event.role === "assistant" && hasUser) actions.push("regenerate");
      items.push({ ...event, eventIndex, actions, toolCalls: event.toolCalls ?? event.tool_calls,
        toolCallId: event.toolCallId ?? event.tool_call_id } as TimelineItem);
    }
    return items;
  }

  const savedTimeline = () => state.session?.timeline ?? timelineFallback(state.session?.events);

  function savedModels(events: readonly ChatEvent[] = []) {
    const models = new Map<number, string>();
    let last: number | undefined;
    for (const [index, event] of events.entries()) {
      if (event.responseVariant || event.variantSelection) continue;
      if (event.role === "user") last = undefined;
      if (event.role === "assistant") {
        last = index;
        if (event.responseModel) {
          models.set(index, typeof event.responseModel === "string" ? event.responseModel : displayResponseIdentity(event.responseModel));
        }
      }
      if (event.runUsageDetails || event.runUsage) {
        if (last !== undefined && !models.has(last)) {
          const identity = displayResponseIdentity(latestModel([event]) ?? {});
          if (identity) models.set(last, identity);
        }
        last = undefined;
      }
    }
    return models;
  }

  // ---- Views ----------------------------------------------------------------
  function chatView(messages: HTMLElement, status: HTMLElement, timing: HTMLElement, approval: HTMLElement) {
    const view = { messages, status, timing, approval, activity: conversationActivity(), approvals: new Map(), steer: false } as ConversationView;
    view.turns = conversationTurns(messages, el, assistantHeading);
    view.guidance = guidanceQueue({ $, el, button, state, request, syncDraft, cards: guidanceCards,
      snapshotPrompt, restorePrompt, contextFiles, discardUnusedPastes,
      notice: (text, severity) => {
        if (!severity) runNotice(view, text);
        else if (view === deps.currentView) notice(text, severity);
      },
      announce: text => {
        if (view === deps.currentView && state.view === "chat") $("action-announcement").textContent = text;
      } });
    // The chat the window starts with is never mounted, so its dock is followed from here.
    if (!deps.currentView) followDock(view);
    return view;
  }

  const followDock = (view: ConversationView) => showDock(view, { $, el, icon, displayText: deps.displayText });

  // Announce milestones only. Timers, token deltas and background conversations
  // must never turn the transcript into a stream of screen-reader announcements.
  let announcementTimer: ReturnType<typeof setTimeout> | undefined;
  let lastAnnouncement = -Infinity;
  function announceResponse(view: ConversationView, message: string | null, approval = false) {
    if (view !== deps.currentView || state.view !== "chat") return;
    clearTimeout(announcementTimer);
    const publish = () => {
      if (view !== deps.currentView || state.view !== "chat") return;
      if (approval && !view.pendingApprovals) return;
      $("response-announcement").textContent = message;
      lastAnnouncement = performance.now();
    };
    const delay = lastAnnouncement + 1000 - performance.now();
    if (delay > 0) announcementTimer = setTimeout(publish, delay);
    else publish();
  }

  function runNotice(view: ConversationView, text: string) {
    view.error = text;
    if (view === deps.currentView) notice(text);
  }

  function newConversationView() {
    const { messages, status, timing, approval } = deps.currentView;
    return chatView(messages.cloneNode(false) as HTMLElement, status.cloneNode(false) as HTMLElement, timing.cloneNode(false) as HTMLElement, approval.cloneNode(false) as HTMLElement);
  }

  function restoreTerminalState(view: ConversationView, session?: ChatSession | null) {
    Object.assign(view, endNote(session?.runEnd, session?.runtime ?? "penguin"));
  }

  /** Render an idle chat with the end of its last turn: as this window remembers it, otherwise as the chat saved it. */
  function showOutcome(view: ConversationView, session?: ChatSession | null) {
    const outcome = outcomes.get(session?.id);
    Object.assign(view, { error: "", info: "" } satisfies Partial<ConversationView>, outcome && {
      ...endNote(outcome.end, outcome.runtime), paused: outcome.paused, error: outcome.error,
    });
    view.status.textContent = view.timing.textContent = "";
    if (!outcome) restoreTerminalState(view, session);
    renderMessages();
    if (outcome) {
      view.status.textContent = outcome.status;
      view.info = outcome.info;
      view.timing.textContent = outcome.timing;
    }
  }

  function mountConversation(session?: ChatSession | null) {
    const live = runFor(session?.id);
    const old = deps.currentView;
    const focusedAction = old.messages.querySelector<HTMLElement>(".send-failure button:focus");
    if (old.sessionId) {
      const auto = $("run-auto").value;
      if (auto) autoDrafts.set(old.sessionId, auto);
      else autoDrafts.delete(old.sessionId);
    }
    $("run-auto").value = autoDrafts.get(session?.id) ?? "";
    const view = live ?? newConversationView();
    if (old !== view) {
      clearRecall();
      clearTimeout(announcementTimer);
      $("response-announcement").textContent = "";
      $("action-announcement").textContent = "";
      chatFind.close();
      // A peer lane view carries lane-scoped IDs and its own scroll hook; restore canonical IDs when focusing it.
      view.messages.id = "messages";
      view.messages.classList.remove("lane-messages");
      view.status.id = "run-status";
      view.timing.id = "run-timing";
      view.approval.id = "approval";
      delete (view as { scroll?: HTMLElement }).scroll;
      delete (view as { drawTranscript?: unknown }).drawTranscript;
      old.messages.replaceWith(view.messages);
      old.status.replaceWith(view.status);
      old.timing.replaceWith(view.timing);
      // Every chat keeps its own cards. The one on screen sits in the request dock.
      old.approval.replaceWith(view.approval);
      if (view.approval.childElementCount > 0) deps.workbench?.exitBrowserFullscreen();
      $("alert").hidden = true;
      deps.currentView = view;
      ({ turns: deps.turns, guidance: deps.guidance } = view);
    }
    view.sessionId = session?.id;
    if (live?.options?.provider) {
      $("provider").value = live.options.provider;
      choices($("model"), modelOptions(live.options.provider), live.options.model);
    }
    if (old.running || live) state.busy = Boolean(live);
    state.run = live?.id;
    state.steer = Boolean(live?.steer);
    state.liveModel = live?.liveModel ?? null;
    $("stop").disabled = Boolean(live?.stopping);
    if (!live || live.restored) {
      delete view.status.dataset.state;
      view.timing.title = "";
      if (live) renderMessages();
      else showOutcome(view, session);
    }
    if (live?.restored) restoredStatus(live);
    if (old !== view && live) {
      if (view.pendingApprovals) announceResponse(view, view.status.textContent, true);
      else announceResponse(view, "Response in progress");
    }
    if (view.error) notice(view.error);
    setEmpty(!live && !view.messages.children.length);
    renderRunNote();
    renderHelperStrip(deps.helpersOf(view));
    followDock(view);
    turnRail.sync();
    syncEarlier();
    if (focusedAction?.isConnected) focusedAction.focus({ preventScroll: true });
    syncJump();
  }

  // ---- Timeline -------------------------------------------------------------
  function runtimeDivider(item: Pick<TimelineItem, "runtime" | "content">, label: string, settings: DividerSettings) {
    const model = settings.runtimeSelection ?? settings.runtimeConfiguration ?? settings.model;
    const divider = el("details", undefined, "runtime-divider");
    const summary = el("summary");
    summary.append(runtimeLogo(item.runtime), el("strong", "Handoff to " + label),
      el("small", [model?.model, model?.effort ?? settings.reasoning].filter(Boolean).join(" · ")), icon("down"));
    divider.append(summary, el("pre", item.content));
    return divider;
  }

  /** Draw the timeline from index `from` up to `to`. Returns the tool calls that are left without a result. */
  function replay(timeline: readonly TimelineItem[], from: number, to: number,
    { root, turns, models, runtime, sealed, reviews, activities, previous, stopped }: Drawing) {
    const openTools = new Map<string | undefined, ToolRow>();
    let cacheable = true;
    let first = from;
    let previousTimestamp: string | undefined;
    let previousIndex = 0;
    // The end of a run between two messages means idle time, not work.
    const spent = (item: TimelineItem) => state.session!.events?.slice(previousIndex + 1, item.eventIndex)
      .some(event => event.runtimeState && event.runtimeState !== "running") ? NaN
      : Date.parse(item.timestamp) - Date.parse(previousTimestamp!);
    const startsRun = (item: TimelineItem) => item.runtimeHandoff || (item.role === "user" && !item.guidance?.id && !item.background);
    let runStart = 0;
    for (let index = from; index < to; index++) {
      const item = timeline[index];
      if (item.role === "user") first = index;
      if (item.runtimeHandoff || item.guidance || item.background || item.command || item.attachments?.length ||
          (index === from && item.role !== "user") || (item.turnId && item.turnId !== (timeline[first].turnId ?? timeline[first].id))) {
        cacheable = false;
      }
      // Guidance and helper deliveries start a new visual turn within the same run.
      if (startsRun(item)) runStart = item.eventIndex;
      if (item.runtimeHandoff) {
        for (const tool of openTools.values()) tool.set("Interrupted");
        openTools.clear();
        previousTimestamp = undefined;
        const segment = state.session!.runtimeSegments!.find(({ startEventIndex }) => startEventIndex === item.eventIndex)!;
        turns.divider(runtimeDivider(item, segment.label, segment.settings));
        continue;
      }
      if (item.role === "user") {
        const delivery = appendUser(turns, item, state.session, deps.currentView.activity, previous);
        reviews.set(turns.resolve(), { start: Date.parse(item.timestamp), eventIndex: item.eventIndex, prompt: delivery ?? item.content, changes: [] });
        previousTimestamp = item.timestamp;
        previousIndex = item.eventIndex;
        continue;
      }
      const turn = turns.resolve(item.turnId);
      const block = turns.assistant(turn, item.runtime, modelIdentity(item, models.get(item.eventIndex)));
      const review: TurnReview = reviews.get(turn) ?? { changes: [], eventIndex: item.eventIndex };
      reviews.set(turn, review);
      review.section = turn.section;
      review.end = Date.parse(item.timestamp);
      if (item.changes) review.changes.push(item.changes);
      const step = spent(item);
      if (item.role === "tool") {
        const tracked = (group: HTMLDetailsElement) => { addActivityTime(group, step); return group; };
        if (item.activities?.length || (item.runtime ?? activeRuntime()) !== "penguin") {
          const rows = activities?.get(activityKey(item));
          if (rows && !item.display) {
            for (const row of rows) {
              const group = appendActivity(block, row, el, icon);
              if (pluginUses.has(row)) includePlugin(turn, pluginUses.get(row)!, group);
            }
            tracked(openActivity(block, el, icon));
          } else if (item.activities?.length) {
            tracked(appendSavedActivities(item as SavedActivitiesItem, block, turn)!);
          } else includePlugin(turn, { id: item.id, display: item.display }, tracked(appendActivity(block, runtimeActivity(item), el, icon)));
          if (item.timestamp) previousTimestamp = item.timestamp;
          previousIndex = item.eventIndex;
          continue;
        }
        let tool = openTools.get(item.toolCallId);
        if (!tool) {
          tool = toolActivity({ id: item.toolCallId, name: item.name ?? item.display?.title });
          appendActivity(block, tool.row, el, icon);
        }
        includePlugin(turn, { ...tool.call, id: item.toolCallId, display: item.display }, tool.row.closest(".tool-group")!);
        const group = tool.row.closest<HTMLDetailsElement>(".tool-group");
        finishTool(tool, item.content, item.changes, item.display);
        if (group) tracked(group);
        openTools.delete(item.toolCallId);
      } else {
        // External runtimes record their tool summary after the final answer; it does not end the answer.
        let nextIndex = index + 1;
        while (timeline[nextIndex]?.role === "tool" &&
          (timeline[nextIndex].activities?.length || (timeline[nextIndex].runtime ?? activeRuntime()) !== "penguin")) nextIndex++;
        const next = timeline[nextIndex];
        const boundary = next ? startsRun(next)
          : !stopped && !deps.currentView.limit && (!deps.currentView.running || deps.currentView.completed);
        const terminal = boundary && state.session!.events?.slice(runStart, next?.eventIndex)
          .findLast(event => event.runtimeState)?.runtimeState;
        const completed = boundary && item.content?.trim() && !item.toolCalls?.length && !item.runtimeInterrupted &&
          (!terminal || terminal === "completed");
        if (!next || startsRun(next)) {
          if (cacheable && completed && !openTools.size && first === (sealed.at(-1)?.end ?? from) &&
              turn.section.parentElement === root) {
            const entries = timeline.slice(first, index + 1);
            sealed.push({ turn, review, runtime, entries, end: index + 1, models: entries.map(entry => models.get(entry.eventIndex)) });
          } else cacheable = false;
        }
        const final = !item.toolCalls?.length &&
          (next ? startsRun(next) : !deps.currentView.running || deps.currentView.finished || deps.currentView.completed);
        const node = messageNode(item, state.session, { completed, final, previous });
        const group = placeResponse(block, node);
        // A response with text also spent its step writing. That share is unknown.
        if (group && !item.content?.trim()) addActivityTime(group, step);
        if (item.timestamp && previousTimestamp && !turn.header!.querySelector(".response-duration")) {
          const elapsed = Date.parse(item.timestamp) - Date.parse(previousTimestamp);
          if (Number.isFinite(elapsed) && elapsed >= 0) {
            const label = el("small", formatDuration(elapsed), "response-duration");
            label.title = "Time since the previous message in this chat";
            turn.header!.append(label);
          }
        }
        for (const call of item.toolCalls ?? []) {
          const tool = toolActivity(call);
          tool.call = call;
          tool.proposedAt = Date.parse(item.timestamp);
          openTools.set(call.id, tool);
          appendActivity(block, tool.row, el, icon);
        }
        if (!group && !item.content?.trim() && item.toolCalls?.length) addActivityTime(openActivity(block, el, icon), step);
      }
      if (item.timestamp) previousTimestamp = item.timestamp;
      previousIndex = item.eventIndex;
    }
    return { openTools, previousTimestamp };
  }

  // ---- Older turns ------------------------------------------------------------
  /**
   * Draw older turns above the drawn ones, back to message `eventIndex` and `more` turns before it.
   * Only the top of the chat changes, so this also works while a run writes at its end.
   */
  function drawEarlier(eventIndex = deps.currentView.from, more = JUMP_TURNS) {
    const view = deps.currentView;
    if (!view.from) return;
    const timeline = savedTimeline();
    const from = windowStart(timeline, more + 1, eventIndex);
    const to = windowStart(timeline, 1, view.from);
    // Another first message means that the saved chat changed. The next render draws it.
    if (from >= to || timeline[to].eventIndex !== view.from) return;
    const root = el("div");
    const turns = conversationTurns(root, el, assistantHeading);
    const sealed: SealedTurn[] = [];
    const reviews = new Map<Turn, TurnReview>();
    const { openTools } = replay(timeline, from, to,
      { root, turns, models: savedModels(state.session?.events), runtime: activeRuntime(), sealed, reviews });
    for (const tool of openTools.values()) tool.set("Interrupted");
    const records = [...reviews.values()].filter((record): record is TurnRecord => Boolean(record.section));
    deps.workbench.activity.earlier(records);
    if (view.activity.turns) view.activity.turns = [...records, ...view.activity.turns];
    view.sealed = sealed.at(-1)?.end === to ? [...sealed, ...view.sealed ?? []] : sealed;
    view.from = from && timeline[from].eventIndex;
    const first = view.messages.firstElementChild!;
    const { top } = first.getBoundingClientRect();
    view.turns.prepend(reviews.keys(), root.childNodes);
    drawFolds();
    syncEarlier();
    // The browser keeps the text in place, except at the very top. Writing the position in vain would stop a wheel scroll.
    const moved = first.getBoundingClientRect().top - top;
    if (Math.abs(moved) > 1) $("scroll").scrollTop += moved;
    turnRail.sync();
    syncJump();
  }

  /** Make sure that a message is drawn. */
  function drawThrough(eventIndex: number) {
    if (eventIndex < (deps.currentView.from ?? 0)) drawEarlier(eventIndex);
  }

  /** The questions above the drawn turns, for the turn rail. */
  function earlierQuestions(): EarlierQuestion[] {
    const { from } = deps.currentView;
    if (!from) return [];
    const timeline = savedTimeline();
    return timeline.flatMap((item, index) => {
      if (item.eventIndex >= from || item.role !== "user" || item.background || item.runtimeHandoff ||
          !(item.content || item.command || item.attachments?.length)) return [];
      return [{
        eventIndex: item.eventIndex,
        draft(answered: boolean) {
          const next = timeline.findIndex((later, position) => position > index && later.role === "user");
          const answer = answered && timeline.slice(index + 1, next).findLast(later => later.role === "assistant" && later.content?.trim());
          const section = el("section");
          section.append(...[item, answer].flatMap(message => message && messageNode(message, state.session) || []));
          return section;
        },
      }];
    });
  }

  function renderMessages(anchorIndex?: number, activeReasoning?: ReasoningState | null, stopped = false) {
    const scroll = $("scroll");
    const scrollTop = scroll.scrollTop;
    const anchor = anchorIndex === undefined ? undefined : responseNode(anchorIndex);
    const position = anchor?.getBoundingClientRect().top;
    const open = new Map(Array.from($("messages").querySelectorAll<HTMLDetailsElement>("[data-response-key]"), (details): Keyed<ReasoningState | null | undefined> =>
      [details.dataset.responseKey, reasoningState(details)]));
    const rawMessages = new Map(Array.from($("messages").querySelectorAll<HTMLElement>("[data-reasoning-key]"),
      (node): Keyed<number[]> => [node.dataset.reasoningKey, rawCardIndexes(node)]));
    const timeline = savedTimeline();
    const models = savedModels(state.session?.events ?? []);
    deps.currentView.activity = conversationActivity(state.session?.activity);
    const reviews = new Map<Turn, TurnReview>();
    const restoreActivity = activityDisclosures($("messages"));
    const activities = new Map<string, HTMLDetailsElement[]>();
    for (const row of $("messages").querySelectorAll<HTMLDetailsElement>("[data-activity-key]")) {
      const key = row.dataset.activityKey!;
      if (!activities.has(key)) activities.set(key, []);
      activities.get(key)!.push(row);
    }
    const optimistic = deps.currentView.messages.querySelector(":scope > .optimistic");
    const previous = new Map<number, MessageBody>();
    for (const article of deps.currentView.messages.querySelectorAll<HTMLElement>("article[data-event-index]")) {
      const body = messageBodies.get(article);
      if (body) previous.set(Number(article.dataset.eventIndex), body);
    }
    const focusedAction = deps.currentView.messages.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const owner = focusedAction?.closest<HTMLElement>("[data-event-index]");
    const focusIndex = owner && [...owner.querySelectorAll("button, a, summary, [tabindex]")].indexOf(focusedAction!);
    const runtime = activeRuntime();
    // A new view starts with the latest turns. Later it keeps what is drawn above them.
    const from = Math.min(windowStart(timeline, FIRST_TURNS), windowStart(timeline, 1, deps.currentView.from));
    deps.currentView.from = from && timeline[from].eventIndex;
    const sealed = deps.currentView.sealed;
    const kept = sealed?.length && sealed[0].end - sealed[0].entries.length === from
      ? retainedTurns(sealed, deps.currentView.messages, timeline, models, runtime) : [];
    deps.turns.reset(kept);
    for (const { turn, review } of kept) reviews.set(turn, review);
    deps.currentView.sealed = kept;
    deps.guidance.reconcile(timeline);
    deps.guidance.show();
    const { openTools, previousTimestamp } = replay(timeline, kept.at(-1)?.end ?? from, timeline.length, {
      root: deps.currentView.messages, turns: deps.turns, models, runtime, sealed: kept, reviews, activities, previous, stopped,
    });
    const records = [...reviews.values()];
    if (deps.currentView.running && !deps.currentView.finished && !deps.currentView.completed && !stopped) records.pop();
    deps.currentView.activity.turns = records.filter((record): record is TurnRecord => Boolean(record.section));
    deps.currentView.activity.prompts = new Map(timeline.slice(0, from).filter(item => item.role === "user" && !item.runtimeHandoff)
      .map(item => [item.turnId ?? item.id ?? item.eventIndex,
        item.background ? backgroundDelivery(item.background, deps.currentView.activity.agents).label : item.content]));
    deps.currentView.activity.restores = state.session?.events?.flatMap(event => event.checkpointRestore ?? []);
    deps.workbench.activity.sync(state.session?.id, deps.currentView.activity);
    restoreActivity();
    for (const failure of deps.failedSends.values()) {
      if (failure.key === composerKey()) $("messages").append(failure.node);
    }
    if (optimistic) deps.currentView.messages.append(optimistic);
    if (deps.currentView.preview?.textContent) deps.currentView.messages.append(deps.currentView.preview);
    const reattached = deps.currentView.restored && deps.currentView.running && !deps.currentView.finished;
    for (const tool of openTools.values()) {
      tool.set(reattached ? "Running" : stopped ? "Stopped" : "Interrupted");
      const elapsed = tool.row.querySelector<HTMLElement>(".tool-elapsed")!;
      if (reattached && Number.isFinite(tool.proposedAt)) (elapsed.dataset as WritableDataset).startedAt = tool.proposedAt! - deps.clockOffset;
    }
    const latestBlock = $("messages").querySelector<HTMLElement>(":scope > .chat-turn:last-of-type > .message.assistant");
    if (reattached && latestBlock?.lastElementChild!.matches(".tool-group, .plugin-inclusions, .document-cards, .decision-fold")) {
      const group = openActivity(latestBlock, el, icon);
      const since = Date.parse(previousTimestamp!) - deps.clockOffset;
      startActivity(group, "", Number.isFinite(since) ? since - (elapsedTime(group) ?? 0) : undefined);
    }
    const end = deps.currentView.running && !deps.currentView.finished ? undefined : state.session?.runEnd;
    if (end) {
      const { runtime: ran = "penguin" } = state.session!;
      // Limits and repeated errors are explained above the composer.
      const { limit, loopGuard, paused } = deps.currentView;
      if (end.state === "cancelled" || (runNeedsLook(end) && !limit && !loopGuard && !paused)) {
        $("messages").append(recoveryNotice(end, ran));
      }
      if (!state.busy) $("run-status").textContent = describeRunEnd(end).status;
    }
    drawFolds();
    setEmpty(!$("messages").childElementCount);
    turnRail.sync();
    syncEarlier();
    // Open all blocks before scrolling the first one: opening after a scroll would lay the chat out again.
    const blocks = $("messages").querySelectorAll<HTMLDetailsElement>("[data-response-key]");
    for (const details of blocks) openReasoning(details, open.get(details.dataset.responseKey));
    for (const details of blocks) restoreReasoning(details, open.get(details.dataset.responseKey));
    for (const node of $("messages").querySelectorAll<HTMLElement>("[data-reasoning-key]")) {
      restoreRawCards(node, rawMessages.get(node.dataset.reasoningKey));
    }
    if (anchorIndex !== undefined) {
      const current = responseNode(anchorIndex);
      if (current) {
        restoreReasoning($("messages").querySelector<HTMLDetailsElement>(`[data-response-key="${CSS.escape(current.dataset.reasoningKey!)}"]`), activeReasoning);
      }
      if (current && position !== undefined) scroll.scrollTop += current.getBoundingClientRect().top - position;
      else scroll.scrollTop = scrollTop;
    }
    if (focusedAction && document.activeElement === document.body) {
      const replacement = owner && responseNode(owner.dataset.eventIndex);
      const candidate = replacement?.querySelectorAll<HTMLElement>("button, a, summary, [tabindex]")[focusIndex!];
      const same = candidate && candidate.tagName === focusedAction.tagName &&
        candidate.getAttribute("aria-label") === focusedAction.getAttribute("aria-label") &&
        candidate.dataset.messageAction === focusedAction.dataset.messageAction &&
        candidate.dataset.codeAction === focusedAction.dataset.codeAction;
      (focusedAction.isConnected ? focusedAction : same ? candidate : replacement)?.focus({ preventScroll: true });
    }
    syncJump();
  }

  return {
    followingChat, turnRail, setEmpty, syncJump, transcript, timelineFallback, chatView, announceResponse, runNotice,
    newConversationView, restoreTerminalState, showOutcome, mountConversation, runtimeDivider, renderMessages, drawEarlier,
    drawThrough,
  };
}
