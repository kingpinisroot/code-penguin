import type { ToolDisplayStatus } from "../core/tool-display.js";
import type { StreamingRedactorUpdate } from "../sessions/streaming-redactor.js";
import type { ChatTurn } from "./chat-turns.js";
import { dockOf } from "./run-cockpit-dock.js";
import type { RunStatusUi } from "./run-cockpit-status.js";
import type {
  ActivitiesEvent, LiveRun, MessageEvent, PendingResponse, RunCockpitDeps, RunEventData, RuntimeActivityEvent, Timer, ToolCallRef, ToolRow,
} from "./run-cockpit-types.js";

// The part of the conversation that a live run writes: the answer while it streams, its tool,
// activity and subagent rows, and its approval cards.

// Streaming Markdown is re-parsed from the accumulated text, so coalesce
// updates instead of doing that work on every provider delta.
const RENDER_INTERVAL_MS = 80;
const PLAIN_REASONING_LIMIT = 12_000;
const PLAIN_ANSWER_LIMIT = 40_000;

const hasActivities = (item: MessageEvent): item is ActivitiesEvent => Boolean(item.activities?.length);

// Keep the text node across paints. A snapshot invalidates the entire
// prefix even when more deltas arrive before the next paint, while a
// bounded tail trim only replaces from `dirtyFrom` to the end.
export function applyStreamUpdate(current: string, data: StreamingRedactorUpdate) {
  if (typeof data.text === "string") return { value: data.text, replaced: true, dirtyFrom: undefined };
  const delta = typeof data.delta === "string" ? data.delta : "";
  const trim = Number.isInteger(data.trim) && data.trim! > 0 ? data.trim! : 0;
  if (!trim) return { value: current + delta, replaced: false, dirtyFrom: undefined };
  const cut = Math.max(0, current.length - trim);
  return { value: current.slice(0, cut) + delta, replaced: false, dirtyFrom: cut };
}

function renderPlainStream(container: Element, text: string, node: Text | null, renderedLen: number, replaced: boolean,
  dirtyFrom: number | undefined) {
  if (!replaced && node && dirtyFrom !== undefined && dirtyFrom <= renderedLen) {
    const cut = Math.max(0, Math.min(dirtyFrom, node.length));
    node.replaceData(cut, node.length - cut, text.slice(cut));
    return node;
  }
  if (!replaced && node && text.length >= renderedLen) {
    node.appendData(text.slice(renderedLen));
    return node;
  }
  node = document.createTextNode(text);
  container.replaceChildren(node);
  return node;
}

export type LiveTranscript = ReturnType<typeof createLiveTranscript>;

export function createLiveTranscript(deps: RunCockpitDeps, { renderRunNote, updateTimers }: RunStatusUi, run: LiveRun) {
  const { $, el, icon, settleActivity, startActivity, appendActivity, openActivity, appendReasoning, renderSessions, syncControls } = deps;
  const { view, visible, info, runtime, runtimeSelection, reasoning, regenerating, preview, optimistic } = run;
  const { turns, guidance, status } = view;
  const toolCalls = new Map<string, ToolRow>();
  const liveActivities = new Map<string, ToolRow[]>();
  const runtimeKey = (turnId?: string, id?: string, name?: string) => JSON.stringify([turnId, id, id ? null : name]);
  const runtimeRows: HTMLElement[] = [];
  const pending = new Map<string, PendingResponse>();
  let liveGroup: HTMLElement | undefined;
  function liveActivity(group: HTMLElement, action?: string) {
    if (liveGroup !== group) settleActivity(liveGroup);
    liveGroup = group;
    startActivity(group, action);
  }

  /** The element to keep at its end, or null when the reader scrolled away or the chat is not on screen. */
  function followed() {
    const scroll = view.scroll ?? $("scroll");
    return (view.scroll || visible()) && deps.followingChat(scroll) ? scroll : null;
  }
  function keepFollowing(change: () => void) {
    const scroll = followed();
    change();
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  }
  const responseBlock = (turn: ChatTurn) => preview ?? turns.assistant(turn, runtime);
  function append(item: HTMLElement | null, turn = turns.resolve()) {
    keepFollowing(() => {
      if (!item) return;
      const block = responseBlock(turn);
      if (item.classList.contains("tool-status")) liveActivity(appendActivity(block, item, el, icon));
      else block.append(item);
    });
  }

  // ---- Answer in progress -----------------------------------------------------
  function thinkingLabel(label = "Thinking…") {
    const item = el("span", undefined, "thinking");
    for (const _ of [0, 1, 2]) item.append(el("i"));
    item.append(el("span", label, "thinking-label"));
    return item;
  }
  // The activity shows this label. The response itself stays hidden until it has text.
  function showThinking(entry: PendingResponse | undefined, label = "Thinking…", action = label) {
    if (!entry || entry.text.trim()) return;
    entry.node.classList.remove("answering");
    keepFollowing(() => liveActivity(openActivity(responseBlock(entry.turn), el, icon, entry.node), action));
    const current = entry.stage.querySelector(".thinking-label");
    if (!current) entry.stage.replaceChildren(thinkingLabel(label));
    else if (current.textContent !== label) current.textContent = label;
  }
  function showAnswer(entry: PendingResponse) {
    if (!entry.text.trim()) return;
    keepFollowing(() => {
      entry.node.classList.add("answering");
      settleActivity(liveGroup);
    });
  }
  // Tool argument progress belongs to the latest response in this run.
  const activePending = () => [...pending.values()].at(-1);
  function pendingEntry(id: string, turnId?: string) {
    let entry = pending.get(id);
    if (!entry) {
      const turn = turns.resolve(turnId);
      const article = el("article", undefined, "assistant-response pending");
      const stage = el("div", undefined, "pending-stage");
      stage.append(thinkingLabel());
      article.append(stage);
      pending.set(id, entry = {
        turn, node: article, stage, details: null,
        text: "", textReplaced: false, textDirtyFrom: undefined, renderedTextLen: 0, textPlainNode: null,
        reasoning: "", reasoningReplaced: false, reasoningDirtyFrom: undefined, renderedReasoningLen: 0, reasoningPlainNode: null,
      });
      append(article, turn);
    }
    return entry;
  }

  function renderReasoning(entry: PendingResponse) {
    if (!entry.reasoning) {
      entry.details?.closest(".tool-group")?.classList.remove("pending");
      entry.details?.remove();
      entry.details = entry.reasoningPlainNode = null;
      return;
    }
    const plain = entry.reasoning.length > PLAIN_REASONING_LIMIT;
    if (!entry.details) {
      entry.details = deps.reasoningBlock(plain ? "" : entry.reasoning, { streaming: true });
      const group = openActivity(responseBlock(entry.turn), el, icon, entry.node);
      group.classList.add("pending");
      appendReasoning(group, entry.details);
      if (!plain) return;
    }
    const body = entry.details.lastElementChild!;
    // Follow new text only while the reader is already at the bottom.
    const prevTop = body.scrollTop;
    const follow = body.scrollHeight - body.clientHeight - prevTop <= 8;
    body.classList.toggle("chat-text", plain);
    if (plain) {
      entry.reasoningPlainNode = renderPlainStream(body, entry.reasoning, entry.reasoningPlainNode,
        entry.renderedReasoningLen, entry.reasoningReplaced, entry.reasoningDirtyFrom);
    } else {
      entry.reasoningPlainNode = null;
      body.replaceChildren(...deps.markdown(entry.reasoning).childNodes);
    }
    body.scrollTop = follow ? body.scrollHeight : prevTop;
  }
  let renderTimer: Timer | 0 = 0;
  let lastPaint = 0;
  function scheduleRender() {
    // A plain timer (rather than requestAnimationFrame) also runs when the
    // window is hidden or in a headless test, and 80 ms is smooth enough.
    if (renderTimer) return;
    const wait = Math.max(16, RENDER_INTERVAL_MS - (performance.now() - lastPaint));
    renderTimer = setTimeout(() => {
      renderTimer = 0;
      lastPaint = performance.now();
      const scroll = followed();
      for (const entry of pending.values()) {
        if (entry.textReplaced || entry.textDirtyFrom !== undefined || entry.text.length !== entry.renderedTextLen) {
          const plain = entry.text.length > PLAIN_ANSWER_LIMIT;
          entry.stage.classList.toggle("chat-text", plain);
          if (plain) {
            entry.textPlainNode = renderPlainStream(entry.stage, entry.text, entry.textPlainNode,
              entry.renderedTextLen, entry.textReplaced, entry.textDirtyFrom);
          } else {
            entry.textPlainNode = null;
            if (entry.text) deps.renderChatContent(entry.stage, entry.text, true, true);
          }
          entry.renderedTextLen = entry.text.length;
          entry.textReplaced = false;
          entry.textDirtyFrom = undefined;
        }
        if (entry.reasoningReplaced || entry.reasoningDirtyFrom !== undefined || entry.reasoning.length !== entry.renderedReasoningLen) {
          renderReasoning(entry);
          entry.renderedReasoningLen = entry.reasoning.length;
          entry.reasoningReplaced = false;
          entry.reasoningDirtyFrom = undefined;
        }
      }
      if (scroll) scroll.scrollTop = scroll.scrollHeight;
    }, wait);
  }
  function clearPending() {
    for (const entry of pending.values()) {
      entry.details?.closest(".tool-group")?.classList.remove("pending");
      entry.details?.remove();
      entry.node.remove();
    }
    pending.clear();
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = 0;
    }
  }

  // ---- Tools and activities ---------------------------------------------------
  function getTool(call: ToolCallRef, turn: ChatTurn, start = false) {
    let tool = toolCalls.get(call.id);
    if (!tool || tool.turn !== turn || (start && tool.finished)) {
      tool = deps.toolActivity(call, view.activity);
      tool.turn = turn;
      tool.call = call;
      toolCalls.set(call.id, tool);
      append(tool.row, turn);
    }
    return tool;
  }
  const helperTools = new Map<string, ToolRow>();
  view.updateHelper = agent => {
    if (!agent) return;
    const { id, turnId, name } = agent;
    const turn = turns.resolve(turnId);
    const callId = agent.parentToolCallId ?? id;
    const key = runtimeKey(turnId, id);
    // External runtimes use the child ID or its :agent suffix. Native
    // delegates can report a distinct parent tool call.
    const native = toolCalls.get(callId);
    let tool = helperTools.get(key) ?? liveActivities.get(runtimeKey(turnId, id + ":agent"))?.[0]
      ?? liveActivities.get(key)?.[0] ?? liveActivities.get(runtimeKey(turnId, callId))?.[0]
      ?? (native?.turn === turn ? native : undefined);
    if (!tool && info.session === "vendor") {
      tool = deps.toolActivity({ id: callId, name }, view.activity);
      liveActivities.set(runtimeKey(turnId, callId), [tool]);
      runtimeRows.push(tool.row);
      append(tool.row, turn);
    }
    tool ??= getTool({ id: callId, name }, turn);
    helperTools.set(key, tool);
    tool.showHelper(agent);
    tool.finished = agent.status !== "running";
  };

  function runtimeActivity(data: RuntimeActivityEvent) {
    // Modern runtimes identify individual calls, including concurrent commands.
    // Older producers only supply a name, so pair their events in order.
    const key = runtimeKey(data.turnId, data.id, data.name);
    const queue = liveActivities.get(key) ?? [];
    const terminal = data.status === "failed" || data.status === "stopped";
    const display = data.display && terminal
      ? { ...data.display, status: data.status as ToolDisplayStatus, error: data.display.error || data.error } : data.display;
    const done = display ? deps.activityStatus(display) !== "running"
      : /^(completed|failed|stopped|cancelled|declined|success|error)$/i.test(data.status);
    let tool = data.id ? queue[0] : done ? queue.shift() : undefined;
    const helperId = display?.subagent?.id || data.id?.replace(/:agent$/, "");
    const helper = display?.subagent && helperTools.get(runtimeKey(data.turnId, helperId));
    if (!tool && helper) {
      tool = helper;
      tool.row.dataset.callId = data.id;
      queue.push(tool);
    }
    if (!tool) {
      tool = deps.toolActivity(data, view.activity);
      runtimeRows.push(tool.row);
      append(tool.row, turns.resolve(data.turnId));
      if (data.id || !done) queue.push(tool);
    }
    tool.finished = done;
    liveActivities.set(key, queue);
    if (data.display?.mcp) {
      const use = { id: data.id ?? tool.row, name: data.name, display: data.display };
      deps.pluginUses.set(tool.row, use);
      deps.includePlugin(turns.resolve(data.turnId), use, tool.row.closest(".tool-group"));
    }
    if (display) tool.update(display);
    else tool.set(data.status, data.error || data.output, /failed|error/i.test(data.status));
    status.textContent = `${data.name} · ${display ? deps.activityStatus(display) : data.status}`;
  }

  function startTool(data: RunEventData["tool_start"]) {
    activePending()?.stage.querySelector(".thinking")?.remove();
    const tool = getTool(data, turns.resolve(data.turnId), true);
    deps.includePlugin(tool.turn!, { ...tool.call, ...data }, tool.row.closest(".tool-group"));
    if (data.display) tool.update(data.display);
    else {
      tool.describe(data.args);
      tool.set("Running");
    }
    status.textContent = deps.toolPhase(data.name);
  }

  /** `result` is what the tool returned, or why it failed. */
  function endTool(data: RunEventData["tool_end" | "tool_error"], result: unknown) {
    const tool = getTool({ id: data.id, name: data.tool }, turns.resolve(data.turnId));
    deps.finishTool(tool, result, undefined, data.display);
  }

  // ---- Messages ---------------------------------------------------------------
  function startMessage(data: RunEventData["message_start"]) {
    status.textContent = "Waiting for the model…";
    showThinking(pendingEntry(data.responseId, data.turnId));
  }

  function streamReasoning(data: RunEventData["message_reasoning"]) {
    status.textContent = "Thinking about the answer…";
    const entry = pendingEntry(data.responseId);
    showThinking(entry);
    if (typeof data.text === "string" || typeof data.delta === "string") {
      const next = applyStreamUpdate(entry.reasoning, data);
      entry.reasoningReplaced ||= next.replaced;
      if (next.dirtyFrom !== undefined) {
        entry.reasoningDirtyFrom = Math.min(entry.reasoningDirtyFrom ?? Infinity, next.dirtyFrom);
      }
      entry.reasoning = next.value;
      scheduleRender();
    }
  }

  function streamAnswer(data: RunEventData["message_delta"]) {
    status.textContent = "Writing the answer…";
    const entry = pendingEntry(data.responseId);
    if (typeof data.text === "string" || typeof data.delta === "string") {
      const next = applyStreamUpdate(entry.text, data);
      entry.textReplaced ||= next.replaced;
      if (next.dirtyFrom !== undefined) {
        entry.textDirtyFrom = Math.min(entry.textDirtyFrom ?? Infinity, next.dirtyFrom);
      }
      entry.text = next.value;
      // A later tool status may update or remove the label before the next paint.
      if (entry.text.trim()) showAnswer(entry);
      else showThinking(entry);
      scheduleRender();
    }
  }

  function streamLegacyAnswer(data: string) {
    // Legacy text stream: consume it only when no identified message stream is active.
    if (pending.size <= (pending.has("delta") ? 1 : 0)) {
      const entry = pendingEntry("delta");
      entry.text += data;
      showAnswer(entry);
      scheduleRender();
    }
  }

  function commitMessage(data: MessageEvent) {
    if (data.role === "system" && data.runtimeHandoff) {
      turns.divider(deps.runtimeDivider(data, info.label, { runtimeSelection, reasoning }));
      view.info = "";
      if (visible()) renderRunNote();
    } else if (data.role === "user") {
      if (!data.guidance?.id && !data.background) {
        optimistic?.remove();
        run.sent = true;
      }
      if (data.guidance?.id) guidance.delivered(data.guidance.id);
      keepFollowing(() => {
        deps.appendUser(turns, data, view.session, view.activity);
        deps.turnRail.sync();
      });
      status.textContent = "Waiting for the model…";
    } else if (data.role === "tool") {
      const turn = turns.resolve(data.turnId);
      if (info.session === "vendor") {
        if (!runtimeRows.length && hasActivities(data)) deps.appendSavedActivities(data, preview ?? turns.assistant(turn, runtime), turn, view.activity);
        else if (data.display || !runtimeRows.length) append(deps.runtimeActivity(data, view.activity), turn);
        else if (data.id) {
          for (const row of runtimeRows.splice(0)) row.dataset.activityKey = deps.activityKey(data);
        }
      } else {
        const tool = getTool({ id: data.toolCallId!, name: data.name ?? data.display?.title }, turn);
        deps.includePlugin(turn, { ...tool.call, display: data.display }, tool.row.closest(".tool-group"));
        if (!tool.finished || data.display) deps.finishTool(tool, data.content, data.changes, data.display);
        else deps.workbench.artifact(tool.row, data.changes);
      }
      // Calls that ran side by side are saved one by one: the model's turn comes after the last of them.
      if (info.session === "vendor" || [...toolCalls.values()].every((tool) => tool.finished)) status.textContent = "Waiting for the model…";
    } else {
      const entry = pending.get(data.responseId!) ?? pending.get("delta");
      const turn = entry?.turn ?? turns.resolve(data.turnId);
      turns.model(turn, deps.modelIdentity(data, view.liveModel));
      const node = deps.messageNode(data, view.session);
      if (entry) {
        const open = deps.reasoningState(entry.details);
        pending.delete(data.responseId!);
        pending.delete("delta");
        keepFollowing(() => {
          if (node) deps.restoreRawCards(node, deps.rawCardIndexes(entry.stage));
          entry.details?.closest(".tool-group")?.classList.remove("pending");
          const details = node?.querySelector<HTMLDetailsElement>(":scope > .reasoning");
          deps.placeResponse(responseBlock(turn), node, entry);
          deps.restoreReasoning(details, open);
        });
      } else keepFollowing(() => deps.placeResponse(responseBlock(turn), node));
      if (data.content?.trim()) keepFollowing(() => settleActivity(liveGroup));
      else if (liveGroup?.dataset.startedAt) startActivity(liveGroup, "Working…");
      for (const call of data.toolCalls ?? []) getTool(call, turn, true);
    }
  }

  // ---- Approvals --------------------------------------------------------------
  function clearApproval(id: string, allow?: boolean | null) {
    // Without an event nothing says how the request ended. If one came first, this changes nothing.
    dockOf(view).close({ id, allow: null });
    const entry = view.approvals.get(id);
    if (!entry) return;
    if (typeof allow === "boolean" && entry.tool && !entry.tool.finished) entry.tool.set(allow ? "Running" : "Denied");
    entry.panel.remove();
    view.approvals.delete(id);
    deps.removeInboxItem(id);
    view.pendingApprovals = view.approvals.size;
    if (!view.pendingApprovals) {
      if (!run.finished && status.dataset.state === "approval") {
        status.dataset.state = "active";
        status.textContent = allow ? "Running tool…" : "Continuing…";
        if (!entry.tool && liveGroup?.dataset.startedAt) startActivity(liveGroup, "Working…");
      }
    }
    renderSessions();
    syncControls();
  }

  function askApproval(data: RunEventData["approval"]) {
    if ((data.runId && data.runId !== view.id) || view.approvals.has(data.id)) return;
    const subject = data.subagentId ? "Subagent waiting" : "Waiting";
    status.textContent = subject + (["input", "elicitation"].includes(data.kind!) ? " for input" : " for approval");
    status.dataset.state = "approval";
    const tool = data.callId ? toolCalls.get(data.callId) : undefined;
    if (tool) tool.set("Waiting for approval");
    else if (liveGroup?.dataset.startedAt) startActivity(liveGroup, status.textContent);
    const panel = deps.approve(data, view, clearApproval);
    // The card grows the dock above the composer, which shrinks the chat.
    keepFollowing(() => view.approval.append(panel));
    void deps.refreshInbox();
    view.approvals.set(data.id, { panel, tool, helper: Boolean(data.subagentId) });
    view.pendingApprovals = view.approvals.size;
    deps.announceResponse(view, status.textContent, true);
    renderSessions();
    syncControls();
    // A newly arrived request must never focus a decision button.
    if (visible()) updateTimers();
  }

  // ---- End of the run ---------------------------------------------------------
  /** Ends every row that is still open. Returns the text that was never committed. */
  function close() {
    let partial = "";
    let partialReasoning = "";
    for (const entry of pending.values()) {
      if (entry.text && !partial) partial = entry.text;
      if (entry.reasoning && !partialReasoning) partialReasoning = entry.reasoning;
    }
    clearPending();
    for (const id of view.approvals.keys()) clearApproval(id);
    delete status.dataset.state;
    delete view.updateHelper;
    for (const queue of liveActivities.values()) {
      for (const tool of queue) if (!tool.finished) tool.set(run.stopped ? "Stopped" : "Interrupted");
    }
    for (const tool of toolCalls.values()) {
      if (!tool.finished) tool.set(run.stopped ? "Stopped" : "Interrupted");
    }
    settleActivity(liveGroup);
    return { partial, partialReasoning };
  }

  function showPartial(partial: string, partialReasoning: string) {
    if (partial && !regenerating) append(deps.activity("Partial reply / Interrupted", partial));
    if (partialReasoning && !regenerating) {
      keepFollowing(() => appendReasoning(openActivity(responseBlock(turns.resolve()), el, icon),
        deps.reasoningBlock(partialReasoning, { interrupted: true })));
    }
  }

  return {
    toolCalls, clearApproval, showThinking, activePending, clearPending, runtimeActivity, startTool, endTool, startMessage,
    streamReasoning, streamAnswer, streamLegacyAnswer, commitMessage, askApproval, close, showPartial,
  };
}
