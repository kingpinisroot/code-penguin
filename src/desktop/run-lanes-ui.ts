import type { ApiRequest } from "./api-client.js";
import type {
  ButtonFn, DomQuery, ElFn, NoticeFn, ProjectRecord, SavedSessionDetail, SessionDetail, StatePanelFn, ViewName,
} from "./renderer-types.js";
import { dockOf } from "./run-cockpit-dock.js";
import type { CockpitView } from "./run-cockpit-types.js";
import { drawLaneTranscript, loadEarlierLaneBatch, type LaneTranscriptDeps } from "./run-lane-transcript.js";
import {
  canReply, createRunLanes, laneDomId, LANE_TAIL_TURNS, tailWindow,
  type Lane, type LaneKey, type LaneRun, type LanesSnapshot,
} from "./run-lanes-state.js";
import type { RunSummary } from "./run-registry.js";

// Multi-run 3-lane view (`section#runs`): mounts up to 3 chats side by side (focused lane carries
// canonical `#scroll`/`#messages`/`#request-dock`; peer lanes use `laneDomId(key, part)` and
// `.lane-messages` and NEVER duplicate canonical IDs).
// Contract: src/desktop/CONCURRENT_RUNS_CONTRACT.md, "Lanes".

export interface RunLanesDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  statePanel: StatePanelFn;
  request: ApiRequest;
  notice: NoticeFn;
  state: {
    view: ViewName;
    session: SessionDetail | null;
    sessions: readonly { id: string; title?: string }[];
    boot?: { projects: readonly ProjectRecord[] } | null;
  };
  activeProject(): ProjectRecord | undefined;
  runs: Map<string, CockpitView>;
  runFor(sessionId: string | null | undefined): CockpitView | undefined;
  readonly currentView: CockpitView;
  readonly runSummaries: readonly RunSummary[];
  runTitle(run: { sessionId?: string | null; projectId?: string | null; label?: string | null }): string;
  runPhase(run: RunSummary): string;
  runtimeNames: Record<string, string>;
  focusRun(target: { runId?: string; sessionId?: string | null; projectId?: string | null }, permissions?: boolean, stay?: boolean): Promise<unknown>;
  refreshLane(view: CockpitView): Promise<void>;
  restoreRuns(): Promise<void>;
  show(view: ViewName, options?: { push?: boolean; cancelRestore?: boolean }): void;
  focusComposer(options?: FocusOptions): void;
  transcript: LaneTranscriptDeps;
}

interface LaneDom {
  article: HTMLElement;
  title: HTMLElement;
  meta: HTMLElement;
  badge: HTMLElement;
  actions: HTMLElement;
  history: HTMLButtonElement;
  peerScroll: HTMLElement;
  dock: HTMLElement;
  composer: HTMLElement;
  /** Whether a side lane keeps showing its newest text. */
  follow: boolean;
}

export function mountRunLanes(deps: RunLanesDeps) {
  const { $, el, button, statePanel, request, notice, state, runs, runFor, show } = deps;
  const lanes = createRunLanes();
  const host = $("runs").querySelector<HTMLElement>(".run-lanes")!;
  const overflowHost = el("div", undefined, "run-lanes-overflow");
  overflowHost.hidden = true;

  const chatSection = $("chat");
  const branchOrigin = $("branch-origin");
  const scrollEl = $("scroll");
  const requestDockEl = $("request-dock");
  const queueRailEl = $("queue-rail");

  const mounted = new Map<LaneKey, LaneDom>();
  /** Peer views currently bound to a lane scroll container. */
  const peerViews = new Map<LaneKey, CockpitView>();
  /** Peer keys whose initial `refreshLane` has been triggered in this `#runs` visit. */
  const refreshedPeers = new Set<string>();
  let inRunsView = false;

  const atBottom = (node: HTMLElement) => node.scrollHeight - node.clientHeight - node.scrollTop <= 32;

  /** Moving a scroll container resets its position, so read it first and put it back. */
  function keepingScroll(move: () => void) {
    const top = scrollEl.scrollTop;
    const bottom = atBottom(scrollEl);
    move();
    scrollEl.scrollTop = bottom ? scrollEl.scrollHeight : top;
  }

  function setCanonicalIds(view: CockpitView) {
    view.messages.id = "messages";
    view.messages.classList.remove("lane-messages");
    view.status.id = "run-status";
    view.timing.id = "run-timing";
    view.approval.id = "approval";
    delete view.scroll;
    delete view.drawTranscript;
  }

  function setPeerIds(view: CockpitView, key: LaneKey, peerScroll: HTMLElement) {
    view.messages.id = laneDomId(key, "messages");
    view.messages.classList.add("lane-messages");
    view.status.id = laneDomId(key, "run-status");
    view.timing.id = laneDomId(key, "run-timing");
    view.approval.id = laneDomId(key, "approval");
    peerScroll.id = laneDomId(key, "scroll");
    view.scroll = peerScroll;
  }

  /** Puts the focused chat's transcript and request dock back into `#chat`. */
  function returnCanonical() {
    scrollEl.classList.remove("lane-scroll");
    if (scrollEl.parentElement !== chatSection) {
      keepingScroll(() => branchOrigin.after(scrollEl));
    }
    if (requestDockEl.parentElement !== queueRailEl.parentElement) {
      queueRailEl.before(requestDockEl);
    }
  }

  function restoreCanonicalToChat() {
    returnCanonical();
    setCanonicalIds(deps.currentView);
  }

  function detachPeer(key: LaneKey) {
    const view = peerViews.get(key);
    if (!view) return;
    peerViews.delete(key);
    refreshedPeers.delete(key);
    if (view !== deps.currentView) {
      delete view.scroll;
      delete view.drawTranscript;
      if (view.messages.parentElement) view.messages.remove();
    }
  }

  function detachAllPeers() {
    for (const key of [...peerViews.keys()]) detachPeer(key);
  }

  function viewForLane(lane: Lane): CockpitView | undefined {
    if (lane.focused) return deps.currentView;
    if (lane.runId && runs.has(lane.runId)) return runs.get(lane.runId);
    if (lane.sessionId) return runFor(lane.sessionId);
    return undefined;
  }

  function summaryForLane(lane: Lane): RunSummary | undefined {
    return deps.runSummaries.find(item => (lane.runId && item.id === lane.runId) ||
      (lane.sessionId && item.sessionId === lane.sessionId));
  }

  function laneTitle(lane: Lane): string {
    const summary = summaryForLane(lane);
    if (summary) return deps.runTitle(summary);
    if (lane.sessionId) {
      const fromList = state.sessions.find(item => item.id === lane.sessionId)?.title;
      const fromState = state.session?.id === lane.sessionId ? state.session.title : undefined;
      return fromList || fromState || "Conversation";
    }
    return "New chat";
  }

  function laneMeta(lane: Lane, summary?: RunSummary): string {
    const project = state.boot?.projects.find(item => item.id === lane.projectId)?.name;
    const runtime = summary?.runtime ? (deps.runtimeNames[summary.runtime] || summary.runtime) : "";
    const model = summary?.telemetry?.model?.model ||
      (typeof summary?.model === "string" ? summary.model : summary?.model?.model || summary?.model?.label);
    return [project, runtime, model, summary ? "" : "Idle"].filter(Boolean).join(" · ");
  }

  async function stopRunById(runId: string) {
    const view = runs.get(runId);
    if (view) view.stopping = true;
    render(lanes.snapshot());
    try {
      await request("/api/stop", "POST", { id: runId });
    } catch (error) {
      if (view) view.stopping = false;
      notice((error as Error).message);
    }
    void deps.restoreRuns();
  }

  /** Opens the lane's chat first and moves the focus with it, so the lanes never show one chat under another's name. */
  async function focusLane(lane: Pick<Lane, "key" | "runId" | "sessionId" | "projectId">) {
    const previousFocused = lanes.snapshot().focusedKey;
    const prevSession = deps.currentView.session;
    await deps.focusRun({ runId: lane.runId ?? undefined, sessionId: lane.sessionId, projectId: lane.projectId }, false, true);
    // A project switch may restore that project's saved view.
    if (state.view !== "runs") show("runs", { push: false });
    else sync();
    // The lane that lost the focus draws only its latest turns from now on.
    if (previousFocused && previousFocused !== lanes.snapshot().focusedKey && prevSession) {
      const timeline = prevSession.timeline ?? deps.transcript.timelineFallback(prevSession.events);
      lanes.setWindow(previousFocused, tailWindow(timeline, LANE_TAIL_TURNS));
    }
  }

  function createLaneDom(key: LaneKey): LaneDom {
    const article = el("article", undefined, "run-lane");
    article.dataset.laneKey = key;
    const bar = el("header", undefined, "lane-bar");
    const title = el("strong", undefined, "lane-title");
    const meta = el("span", undefined, "lane-meta");
    const badge = el("span", undefined, "lane-badge");
    const actions = el("div", undefined, "lane-bar-actions");
    bar.append(title, meta, badge, actions);

    const history = button("Load earlier messages", null, "lane-history quiet-button");
    history.hidden = true;
    const peerScroll = el("div", undefined, "lane-scroll");
    peerScroll.setAttribute("role", "region");
    peerScroll.setAttribute("aria-label", "Lane messages");
    peerScroll.tabIndex = 0;
    const dock = el("div", undefined, "lane-dock");
    const composer = el("div", undefined, "lane-composer");

    article.append(bar, history, peerScroll, dock, composer);
    const dom = { article, title, meta, badge, actions, history, peerScroll, dock, composer, follow: true };
    // Live runs write into their view without knowing about the lane, so the lane follows its own content.
    peerScroll.onscroll = () => { dom.follow = atBottom(peerScroll); };
    new MutationObserver(() => { if (dom.follow) peerScroll.scrollTop = peerScroll.scrollHeight; })
      .observe(peerScroll, { childList: true, subtree: true, characterData: true });
    return dom;
  }

  function renderLaneComposer(dom: LaneDom, lane: Lane, view: CockpitView | undefined, summary: RunSummary | undefined) {
    const runId = lane.runId;
    const canSteer = Boolean(runId && (view?.steer || summary?.steering) && !view?.stopping && !summary?.stopRequested);
    const signature = `${lane.focused ? "f" : "p"}:${runId ?? ""}:${canSteer ? "s" : "n"}`;
    if (dom.composer.dataset.sig === signature) return;
    dom.composer.dataset.sig = signature;
    dom.composer.replaceChildren();

    if (canSteer && runId) {
      const input = el("input");
      input.type = "text";
      input.placeholder = "Steer this run…";
      input.setAttribute("aria-label", "Steer " + laneTitle(lane));
      input.maxLength = 48000;
      const sendSteer = async () => {
        const text = input.value.trim();
        if (!text) return;
        input.disabled = sendBtn.disabled = true;
        try {
          await request("/api/steer", "POST", { id: runId, text, mode: "steer" });
          input.value = "";
          void deps.restoreRuns();
        } catch (error) {
          notice((error as Error).message);
        } finally {
          input.disabled = sendBtn.disabled = false;
        }
      };
      const sendBtn = button("Steer", () => void sendSteer(), "quiet-button");
      input.onkeydown = event => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          void sendSteer();
        }
      };
      dom.composer.append(input, sendBtn);
    }
    if (lane.focused) {
      dom.composer.append(button("Open in chat", () => {
        show("chat");
        deps.focusComposer({ preventScroll: true });
      }, "quiet-button"));
    } else {
      dom.composer.append(button("Focus lane", () => void focusLane(lane), "quiet-button"));
    }
  }

  function updateLane(dom: LaneDom, lane: Lane) {
    const view = viewForLane(lane);
    const summary = summaryForLane(lane);
    dom.article.dataset.laneKey = lane.key;
    dom.article.dataset.laneSession = lane.sessionId ?? "";
    dom.article.dataset.focused = String(lane.focused);

    const titleText = laneTitle(lane);
    dom.title.textContent = titleText;
    dom.title.title = titleText;
    dom.meta.textContent = laneMeta(lane, summary);

    const pendingApprovals = summary?.pendingApprovals ?? view?.pendingApprovals ?? (view ? dockOf(view).snapshot().blocking : 0);
    const waiting = pendingApprovals > 0;
    const statusText = waiting ? "Waiting for approval"
      : view?.stopping || summary?.stopRequested ? "Stopping…"
      : summary ? deps.runPhase(summary)
      : view?.running ? (view.status.textContent || "Running")
      : "";
    dom.badge.textContent = statusText;
    if (statusText) dom.badge.dataset.waiting = String(waiting);
    else delete dom.badge.dataset.waiting;

    // Bar actions
    const stopId = lane.runId;
    const stopping = Boolean(view?.stopping || summary?.stopRequested);
    const barSig = `${lane.focused ? "f" : "p"}:${stopId ?? ""}:${stopping ? "1" : "0"}`;
    if (dom.actions.dataset.sig !== barSig) {
      dom.actions.dataset.sig = barSig;
      const controls: HTMLButtonElement[] = [];
      // The focused lane opens its chat from the composer row below.
      if (!lane.focused) controls.push(button("Focus", () => void focusLane(lane), "quiet-button"));
      if (stopId) {
        const stopBtn = button("Stop", () => void stopRunById(stopId), "danger");
        stopBtn.disabled = stopping;
        controls.push(stopBtn);
      }
      dom.actions.replaceChildren(...controls);
    }

    // Transcript & dock mounting
    if (lane.focused) {
      detachPeer(lane.key);
      dom.history.hidden = true;
      dom.peerScroll.hidden = true;
      setCanonicalIds(deps.currentView);
      scrollEl.classList.add("lane-scroll");
      if (scrollEl.parentElement !== dom.article) {
        keepingScroll(() => dom.peerScroll.after(scrollEl));
      }
      if (requestDockEl.parentElement !== dom.dock) {
        dom.dock.replaceChildren(requestDockEl);
      }
      delete dom.dock.dataset.sig;
    } else {
      // This lane had the focus: give back what belongs to the open chat before drawing into it.
      if (scrollEl.parentElement === dom.article || requestDockEl.parentElement === dom.dock) returnCanonical();
      dom.peerScroll.hidden = false;
      dom.peerScroll.id = laneDomId(lane.key, "scroll");
      if (view && view !== deps.currentView) {
        const prev = peerViews.get(lane.key);
        if (prev && prev !== view) detachPeer(lane.key);
        setPeerIds(view, lane.key, dom.peerScroll);
        peerViews.set(lane.key, view);
        if (view.messages.parentElement !== dom.peerScroll) {
          dom.peerScroll.replaceChildren(view.messages);
        }
        const readWindow = () => lanes.snapshot().lanes.find(item => item.key === lane.key) ?? lane;
        // A run this window streams writes into its own view. Only a restored one is drawn from the saved chat.
        view.drawTranscript = (session: SavedSessionDetail) => {
          drawLaneTranscript(deps.transcript, {
            view, session, window: readWindow(),
            setWindow: next => { lanes.setWindow(lane.key, next); },
            historyButton: dom.history,
          });
        };
        dom.history.onclick = () => {
          if (!view.session) return;
          dom.follow = false;
          loadEarlierLaneBatch(deps.transcript, {
            view, session: view.session as SavedSessionDetail, window: readWindow(),
            setWindow: next => { lanes.setWindow(lane.key, next); },
            historyButton: dom.history, scroll: dom.peerScroll,
          });
        };
        if (view.session && !view.messages.childElementCount) {
          view.drawTranscript(view.session as SavedSessionDetail);
        }
        if (view.restored && view.sessionId && !refreshedPeers.has(lane.key)) {
          refreshedPeers.add(lane.key);
          void deps.refreshLane(view);
        }
      } else {
        dom.history.hidden = true;
        if (!dom.peerScroll.childElementCount) {
          dom.peerScroll.append(el("p", "Waiting for conversation stream…", "muted"));
        }
      }

      // Peer dock: waiting pill + Focus-to-decide button only (never renders live approval controls).
      const dockSig = waiting ? `w:${pendingApprovals}` : "e";
      if (dom.dock.dataset.sig !== dockSig) {
        dom.dock.dataset.sig = dockSig;
        if (waiting) {
          const pill = el("span", pendingApprovals === 1 ? "1 approval waiting" : pendingApprovals + " approvals waiting", "attention-pill");
          const focusBtn = button("Focus to decide", () => void focusLane(lane), "primary");
          dom.dock.replaceChildren(pill, focusBtn);
        } else {
          dom.dock.replaceChildren();
        }
      }
    }

    renderLaneComposer(dom, lane, view, summary);
  }

  function renderOverflow(overflow: readonly LaneRun[]) {
    overflowHost.hidden = !overflow.length;
    if (!overflow.length) {
      overflowHost.replaceChildren();
      return;
    }
    const label = el("span", `+${overflow.length} more running:`);
    const buttons = overflow.map(run => {
      const key = run.sessionId ?? run.runId!;
      const title = deps.runTitle({ sessionId: run.sessionId, projectId: run.projectId });
      return button(title, () => void focusLane({ ...run, key }), "quiet-button");
    });
    overflowHost.replaceChildren(label, ...buttons);
  }

  function render(snapshot: LanesSnapshot) {
    if (!inRunsView) return;
    host.dataset.count = String(snapshot.lanes.length);
    const keepKeys = new Set(snapshot.lanes.map(lane => lane.key));
    for (const [key, dom] of mounted) {
      if (keepKeys.has(key)) continue;
      detachPeer(key);
      if (scrollEl.parentElement === dom.article || requestDockEl.parentElement === dom.dock) {
        restoreCanonicalToChat();
      }
      dom.article.remove();
      mounted.delete(key);
    }

    if (!snapshot.lanes.length) {
      restoreCanonicalToChat();
      host.replaceChildren(statePanel("empty", "No active runs",
        "Start a conversation to watch up to 3 runs side by side.", "Back to chat", () => show("chat")), overflowHost);
      renderOverflow([]);
      return;
    }
    host.querySelector(":scope > .state-panel")?.remove();

    const orderedNodes: HTMLElement[] = [];
    for (const lane of snapshot.lanes) {
      let dom = mounted.get(lane.key);
      if (!dom) {
        dom = createLaneDom(lane.key);
        mounted.set(lane.key, dom);
      }
      updateLane(dom, lane);
      orderedNodes.push(dom.article);
    }
    // Keep DOM order matching snapshot without detaching focused #scroll if already in place.
    for (let i = 0; i < orderedNodes.length; i++) {
      if (host.children[i] !== orderedNodes[i]) host.insertBefore(orderedNodes[i], host.children[i] ?? null);
    }
    if (overflowHost.parentElement !== host) host.append(overflowHost);
    // A lane that was just inserted has its height only now.
    for (const dom of mounted.values()) if (dom.follow) dom.peerScroll.scrollTop = dom.peerScroll.scrollHeight;
    renderOverflow(snapshot.overflow);
  }

  lanes.subscribe(render);

  function collectRuns(): LaneRun[] {
    const items: LaneRun[] = [];
    const seenSessions = new Set<string>();
    const seenRuns = new Set<string>();

    for (const summary of deps.runSummaries) {
      items.push({ runId: summary.id, sessionId: summary.sessionId ?? null, projectId: summary.projectId ?? null });
      seenRuns.add(summary.id);
      if (summary.sessionId) seenSessions.add(summary.sessionId);
    }
    for (const [id, view] of runs) {
      if (seenRuns.has(id) || (view.sessionId && seenSessions.has(view.sessionId))) continue;
      items.push({ runId: view.id ?? id, sessionId: view.sessionId ?? null, projectId: view.projectId ?? null });
      if (view.sessionId) seenSessions.add(view.sessionId);
    }
    // Always include the open chat even when idle (`runId: null`) so it keeps its lane and focus.
    const openSessionId = state.session?.id ?? deps.currentView.sessionId ?? null;
    if (openSessionId && !seenSessions.has(openSessionId)) {
      const live = runFor(openSessionId);
      items.push({
        runId: live?.id ?? null,
        sessionId: openSessionId,
        projectId: state.session?.projectId ?? deps.activeProject()?.id ?? null,
      });
    }
    return items;
  }

  function sync() {
    // Rekey any lane whose run recently acquired a sessionId.
    for (const lane of lanes.snapshot().lanes) {
      if (lane.runId && lane.key === lane.runId) {
        const view = runs.get(lane.runId);
        const summary = deps.runSummaries.find(item => item.id === lane.runId);
        const sid = view?.sessionId ?? summary?.sessionId;
        if (sid && sid !== lane.key) lanes.rekey(lane.key, sid);
      }
    }
    lanes.sync(collectRuns());
    const desiredFocus = state.session?.id ?? deps.currentView.sessionId ?? deps.currentView.id ?? null;
    // A new, empty chat has no lane. The one that had the focus gives it up, or the empty chat would be drawn into it.
    if (lanes.snapshot().focusedKey !== desiredFocus) lanes.focus(desiredFocus);
    if (inRunsView) render(lanes.snapshot());
  }

  function enterRuns() {
    inRunsView = true;
    sync();
    const { focusedKey, lanes: shown } = lanes.snapshot();
    if (focusedKey) return;
    // Switching to a project can restore this view without a chat. A lane of another project would switch straight back.
    const projectId = deps.activeProject()?.id;
    const first = shown.find(lane => !lane.projectId || lane.projectId === projectId);
    if (first) void focusLane(first);
  }

  /** Returns what restores the reading position once `#chat` is visible again. */
  function leaveRuns(): () => void {
    if (!inRunsView) return () => {};
    inRunsView = false;
    const top = scrollEl.scrollTop;
    const bottom = atBottom(scrollEl);
    detachAllPeers();
    restoreCanonicalToChat();
    for (const dom of mounted.values()) dom.article.remove();
    mounted.clear();
    host.dataset.count = "0";
    return () => { scrollEl.scrollTop = bottom ? scrollEl.scrollHeight : top; };
  }

  /**
   * Checks whether an approval decision for `(requestId, runId)` is permitted in the current lane state.
   * Outside `#runs`, falls back to confirming the focused view owns `runId` (chat-view 500ms Allow
   * protection is handled by `allowLocked` in `request-dock-ui.ts`).
   */
  function mayReply(requestId: string, runId: string): boolean {
    if (state.view !== "runs") {
      return !runId || deps.currentView.id === runId;
    }
    const snap = lanes.snapshot();
    const lane = snap.lanes.find(item => item.runId === runId);
    const view = runs.get(runId);
    if (!lane || !view) return false;
    return canReply({
      focusedKey: snap.focusedKey,
      laneKey: lane.key,
      runId,
      requestId,
      dock: dockOf(view).snapshot(),
      now: Date.now(),
    });
  }

  return { lanes, sync, enterRuns, leaveRuns, mayReply, restoreCanonicalToChat };
}
