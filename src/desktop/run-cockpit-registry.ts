import { approvalCacheClient, dockOf } from "./run-cockpit-dock.js";
import { backgroundWait, backoffRetry, isBackoff, keepsRetry, liveHelpers, requestRetry } from "./run-cockpit-status.js";
import { AnswerPreview, RENDER_INTERVAL_MS, rememberTranscriptPosition } from "./chat-stream-preview.js";
import type { InboxItem, RunSummary, RuntimeId, SavedSessionDetail, StreamListener } from "./renderer-types.js";
import type { RunStatusUi } from "./run-cockpit-status.js";
import type { CockpitView, RunApiError, RunCockpitDeps, RunState, RunStreamEvent, Timer } from "./run-cockpit-types.js";
import type { EndedRun } from "./run-registry.js";

// The server's run registry as this window sees it: the list of running conversations, runs that
// were restored after a reload, and streams that are attached again after a lost connection.

interface RunListPayload {
  runs: RunSummary[];
  limit: number;
  pendingApprovals: number;
  now: number;
}

type RunPayload =
  | { active: true; run: RunSummary & { approvals: InboxItem[] } }
  | { active: false; run: EndedRun & { reattachable: boolean; approvals?: undefined } };

/** `attached`: the first line of a reattached stream. */
interface AttachedEvent {
  run: RunState;
  replay?: { from: number; to: number; gap: boolean };
}

/** Where a run belongs. Views, summaries, approvals and notifications all name it this way. */
interface RunTarget {
  id?: string | null;
  runId?: string;
  sessionId?: string | null;
  projectId?: string | null;
  approvalId?: string;
}

interface RunTitleSource {
  sessionId?: string | null;
  projectId?: string | null;
  label?: string | null;
  session?: { title?: string } | null;
}

export type RunRegistryUi = ReturnType<typeof mountRunRegistry>;

export function mountRunRegistry(deps: RunCockpitDeps, status: RunStatusUi, runFollowUp: (view: CockpitView) => void) {
  const {
    $, el, button, request, readEvents, state, notice, modal, field, activeProject, changeProject, openSession, openChatPermissions,
    focusComposer, runtimeNames, runs, updateBeacon, updateRoute, renderSessions, refreshSessions, renderModel, renderSources, syncControls,
  } = deps;
  const { startRetry, clearRetry, renderHelperStrip, restoredStatus, runPhase, updateTimers, renderRunNote } = status;

  // ---- Running conversations --------------------------------------------------
  function runTitle(run: RunTitleSource) {
    const title = state.sessions.find(item => item.id === run.sessionId)?.title || run.label || run.session?.title || "Conversation";
    const project = state.boot!.projects.find(item => item.id === run.projectId);
    return [project?.name, title].filter(Boolean).join(" / ");
  }

  /** `stay` keeps the current view, for the lanes. */
  async function focusRun(target: RunTarget, permissions = false, stay = false) {
    if ($<HTMLDialogElement>("approval-inbox").open) $<HTMLDialogElement>("approval-inbox").close();
    if ($("run-cockpit").matches(":popover-open")) $("run-cockpit").hidePopover();
    deps.workbench.exitBrowserFullscreen();
    try {
      const id = target.runId ?? target.id;
      let run: RunTarget = runs.get(id!) ?? target;
      if (!run.sessionId && !target.sessionId && id) {
        ({ run } = await request<RunPayload>("/api/runs/" + encodeURIComponent(id)));
      }
      const projectId = run.projectId ?? target.projectId;
      const sessionId = run.sessionId ?? target.sessionId;
      if (!sessionId) return notice("This run has no chat yet.", "info");
      if (projectId && projectId !== activeProject()?.id) {
        await changeProject("/api/projects/active", "PUT", { id: projectId });
        if (projectId !== activeProject()?.id) return notice("Could not switch to the run’s project.");
      }
      await openSession(sessionId, undefined, { stay });
      if (state.session?.id !== sessionId) return;
      if (permissions) return openChatPermissions();
      deps.workbench.activity.dismissOverlay();
      deps.workbench.dismissOverlay();
      updateTimers();
      if (!target.approvalId || !deps.approvalsUi.focusApproval(target.approvalId)) focusComposer();
    } catch (error) { notice((error as RunApiError).message); }
  }

  function updateRunCount(id: string, count: number) {
    const counter = $(id);
    if (counter.textContent === String(count)) return;
    (counter as { textContent: string | number | null }).textContent = count;
    updateBeacon();
    $("run-announcement").textContent = "Running conversations · " + $("run-count").textContent +
      ". Pending approvals · " + $("approval-count").textContent + ".";
  }

  function renderCockpit() {
    const list = $("run-list");
    updateRunCount("run-count", deps.runSummaries.length);
    $("run-cockpit-open").setAttribute("aria-label", "Running conversations · " + deps.runSummaries.length);
    deps.onCockpitUpdate?.();
    for (const card of list.querySelectorAll<HTMLElement>(".run-card")) {
      if (deps.runSummaries.some(run => run.id === card.dataset.runId)) continue;
      if (card.contains(document.activeElement)) $("run-cockpit-close").focus();
      card.remove();
    }
    if (!deps.runSummaries.length) {
      if (!list.childElementCount) list.append(el("p", "No active runs.", "muted"));
      return;
    }
    list.querySelector(":scope > p")?.remove();
    for (const run of deps.runSummaries) {
      let card = list.querySelector<HTMLElement>('[data-run-id="' + CSS.escape(run.id) + '"]');
      if (!card) {
        card = el("article", undefined, "run-card");
        card.dataset.runId = run.id;
        const controls = el("div", undefined, "row-actions");
        const jump = button("Open chat", () => focusRun({ runId: run.id }));
        const steer = button("Steer", () => {
          $("run-cockpit").hidePopover();
          const text = field("Instruction", "text", "", { required: true, multiline: true });
          modal("Steer run", "Send instruction", async form => {
            await request("/api/steer", "POST", { id: run.id, text: form.get("text"), mode: "steer" });
            void restoreRuns();
          }, [text], runTitle(runs.get(run.id) ?? run));
        });
        const stop = button("Stop", () => stopRun(runs.get(run.id) ?? run), "danger");
        controls.append(jump, steer, stop);
        card.append(el("strong"), el("span", undefined, "muted"), el("span", undefined, "run-phase"),
          el("span", undefined, "run-duration"), controls);
        list.append(card);
      }
      const [title, model, phase, timer, controls] = card.children as HTMLCollectionOf<HTMLElement>;
      title.textContent = runTitle(run);
      card.setAttribute("aria-label", title.textContent);
      for (const control of controls.children) control.setAttribute("aria-label", control.textContent + " · " + title.textContent);
      const modelName = run.telemetry?.model?.model || (typeof run.model === "string" ? run.model : run.model?.model || run.model?.label);
      const cost = run.telemetry?.cost;
      const estimate = cost?.amount != null && (cost.status === "partial" ? "Partial cost " : "Est. cost ") +
        cost.amount + (cost.currency ? " " + cost.currency : "");
      model.textContent = [runtimeNames[run.runtime!] || run.runtime, modelName, run.permissionPreset, estimate].filter(Boolean).join(" · ");
      const view = runs.get(run.id);
      phase.textContent = [view?.stopping ? "Stopping…" : view?.reconnecting ? "Reconnecting…" : runPhase(run),
        run.pendingApprovals === 1 ? "1 approval" : (run.pendingApprovals ?? 0) + " approvals",
        (run.guidance?.pending ?? 0) + " queued"].join(" · ");
      (timer.dataset as Record<string, string | number | undefined>).startedAt = run.startedAt;
      const [jump, steer, stop] = controls.children as HTMLCollectionOf<HTMLButtonElement>;
      const focused = document.activeElement;
      jump.disabled = !run.sessionId;
      stop.disabled = Boolean(run.stopRequested || view?.stopping);
      steer.disabled = stop.disabled || !run.steering;
      if (controls.contains(focused) && (focused as HTMLButtonElement).disabled) (jump.disabled ? $("run-cockpit-close") : jump).focus();
    }
    updateTimers();
  }

  // ---- Lanes without the focus --------------------------------------------------
  // They stand beside the focused chat. `state.session` and the controls below the chat belong to that one, so nothing here
  // touches them. Contract: CONCURRENT_RUNS_CONTRACT.md, "Lanes".
  const inLane = (view: CockpitView) => view !== deps.currentView && Boolean(view.scroll);

  /** Numbers the reads of a view's saved chat, so that a slow answer never replaces a newer one. */
  const transcriptReads = new WeakMap<CockpitView, number>();
  async function readTranscript(view: CockpitView) {
    const read = (transcriptReads.get(view) ?? 0) + 1;
    transcriptReads.set(view, read);
    const session = await request<SavedSessionDetail>("/api/sessions/" + encodeURIComponent(view.sessionId!));
    return transcriptReads.get(view) === read ? session : null;
  }

  function drawLane(view: CockpitView, session: SavedSessionDetail) {
    const scroll = view.scroll!;
    const restore = rememberTranscriptPosition(scroll, view.messages, deps.followingChat(scroll));
    view.session = session;
    view.drawTranscript?.(session);
    restore();
  }

  /** Reads and draws the saved chat of a lane, for a lane that was just mounted and for one whose run ended. */
  async function refreshLane(view: CockpitView) {
    if (!inLane(view) || !view.sessionId) return;
    try {
      const session = await readTranscript(view);
      if (session && inLane(view) && view.sessionId === session.id) drawLane(view, session);
    } catch (error) { deps.runNotice(view, (error as RunApiError).message); }
  }

  // ---- Restored runs ----------------------------------------------------------
  function restoredView(run: RunSummary) {
    const view = deps.newConversationView();
    const after = deps.reloadSequences.get(run.id);
    // The server registers runs only with the ID of a known runtime.
    Object.assign(view, { id: run.id, restored: true, running: true, runtime: run.runtime as RuntimeId | null,
      projectId: run.projectId, kind: run.kind, startedAt: run.startedAt,
      lastSeq: Number.isSafeInteger(after) && after! >= 0 && after! <= run.lastSeq ? after : run.lastSeq ?? 0,
      runModelLabel: run.model?.model || run.model?.label, runReasoning: run.reasoning, runPolicy: run.policy } satisfies Partial<CockpitView>);
    view.guidance.start(run.id, run.steering);
    view.guidance.bind(run.sessionId);
    dockOf(view).bindSession(run.sessionId, run.projectId);
    for (const item of run.guidance?.items ?? []) view.guidance.event(item);
    runs.set(run.id, view);
    return view;
  }

  async function askOutcome(view: CockpitView) {
    try {
      const { run } = await request<{ run: Partial<EndedRun> }>("/api/runs/" + encodeURIComponent(view.id!), "GET", undefined, false, AbortSignal.timeout(8000));
      return run.outcome;
    } catch (error) { deps.runNotice(view, (error as RunApiError).message); }
  }

  async function finishRestored(view: CockpitView) {
    // This window lost the run and remembers it as failed, but what counts is how it really ended.
    // Ask while the chat still counts as running: no new turn starts and no failure is discarded meanwhile.
    const remembered = view.sessionId ? deps.outcomes.get(view.sessionId) : undefined;
    const failed = remembered !== undefined && remembered.end.state !== "completed";
    let outcome = view.outcome;
    if (failed && !outcome && !view.stopping && view.sessionId !== state.stopDeleting) outcome = await askOutcome(view);
    if (runs.get(view.id!) !== view) return;
    if (failed && outcome?.code === 0 && !outcome.stopped) deps.outcomes.delete(view.sessionId!);
    runs.delete(view.id!);
    clearRetry(view);
    view.running = view.reconnecting = false;
    if (view === deps.currentView) renderHelperStrip([]);
    clearTimeout(view.transcriptTimer!);
    const stopped = view.outcome?.stopped ?? view.stopping;
    view.stopping = false;
    view.guidance.end(stopped);
    view.approvals.clear();
    dockOf(view).endRun();
    view.approval.replaceChildren();
    view.pendingApprovals = 0;
    view.drawPreview = undefined;
    const deleting = view.sessionId === state.stopDeleting;
    const id = view.id;
    if (view === deps.currentView) {
      state.busy = state.steer = false;
      state.run = null;
      view.status.textContent = view.info = "";
      delete view.status.dataset.state;
      renderRunNote();
      syncControls();
      // Refresh in place. The selected view owns the queue for the entire
      // follow-up chain, even while another section (e.g. Settings) is open.
      if (view.sessionId && !deleting) {
        try {
          const session = await request<SavedSessionDetail>("/api/sessions/" + encodeURIComponent(view.sessionId));
          if (view === deps.currentView && view.id === id && !view.running && state.session?.id === session.id) {
            const restore = rememberTranscriptPosition($("scroll"), view.messages, deps.followingChat($("scroll")));
            state.session = session;
            deps.restoreTerminalState(view, session);
            deps.renderMessages();
            renderRunNote();
            renderModel();
            renderSources();
            restore();
            if (state.view === "chat") {
              updateRoute();
              void deps.threads.shown();
            }
          }
        } catch (error) { deps.runNotice(view, (error as RunApiError).message); }
      }
    } else if (inLane(view)) {
      view.status.textContent = view.info = "";
      delete view.status.dataset.state;
      if (!deleting) await refreshLane(view);
    }
    const waiting = deps.followUps.peekFollowUp(view.sessionId);
    if (view.id !== id || !waiting) return;
    // A registry poll can observe completion before the stream delivers its
    // final event. Only launch queued work after a confirmed successful run.
    outcome ??= view.outcome;
    if (!outcome && !stopped && !deleting && view === deps.currentView) outcome = await askOutcome(view);
    if (view.id !== id) return;
    const selected = view === deps.currentView && state.session?.id === view.sessionId;
    if (selected && !deleting && outcome?.code === 0 && !outcome.stopped && !outcome.paused) {
      runFollowUp(view);
    } else if (selected || stopped || outcome?.code) deps.followUps.failFollowUps(view.sessionId, outcome?.stopped ?? stopped);
  }

  let registryTimer: Timer | undefined;
  let registryGeneration = 0;
  async function restoreRuns(recoverId?: string) {
    clearTimeout(registryTimer);
    const generation = ++registryGeneration;
    try {
      const { runs: active, limit, now, pendingApprovals } = await request<RunListPayload>("/api/runs", "GET", undefined, false, AbortSignal.timeout(8000));
      if (generation !== registryGeneration) return;
      if (now) deps.clockOffset = now - Date.now();
      state.runLimit = limit;
      deps.runSummaries = active;
      let refreshList = false;
      let changed = false;
      for (const info of active) {
        const known = runs.get(info.id);
        if (known && !known.restored) continue;
        // A POST can be accepted before its first "started" event arrives.
        if (!known && [...runs.values()].some(view => !view.id && view.projectId === info.projectId)) continue;
        if (known?.sessionId !== info.sessionId && info.sessionId) refreshList = true;
        const view = known ?? restoredView(info);
        if (!known || view.helpers?.length !== (info.subagents?.length ?? 0) || view.pendingApprovals !== info.pendingApprovals || view.steer !== Boolean(info.steering)) changed = true;
        if (view.sessionId !== info.sessionId) {
          view.guidance.bind(info.sessionId);
          dockOf(view).bindSession(info.sessionId);
        }
        Object.assign(view, {
          sessionId: info.sessionId, pendingApprovals: info.pendingApprovals, steer: Boolean(info.steering),
          phase: runPhase(info), helpers: liveHelpers(info), canPause: Boolean(info.canPause), pauseRequested: Boolean(info.pauseRequested || view.pausePending),
        } satisfies Partial<CockpitView>);
        if (!known && Number.isInteger(info.lastSeq) && ["chat", "tool"].includes(info.kind)) void watchRestored(view);
        if (recoverId === info.id && view.sessionId && !state.session && !state.run) {
          state.busy = false;
          await openSession(view.sessionId);
        }
        if (view.sessionId && view.sessionId === state.session?.id) {
          if (view !== deps.currentView) deps.mountConversation(state.session);
          state.steer = view.steer;
          restoredStatus(view);
        } else if (inLane(view)) restoredStatus(view);
      }
      for (const [id, view] of runs) {
        if (!view.restored || active.some(run => run.id === id)) continue;
        await finishRestored(view);
        refreshList = changed = true;
      }
      renderCockpit();
      if (pendingApprovals || active.some(run => run.pendingApprovals) || deps.inbox.open || deps.approvalsUi.inboxItems.length) void deps.refreshInbox();
      if (refreshList) await refreshSessions();
      else if (changed) renderSessions();
      if (changed || recoverId) syncControls();
      deps.clearPollError("runs");
    } catch (error) {
      if (generation === registryGeneration) deps.pollError("runs", "Could not check running conversations. " + (error as RunApiError).message);
    }
    if (generation === registryGeneration && (runs.size || $("run-cockpit").matches(":popover-open") || $<HTMLDialogElement>("approval-inbox").open)) {
      registryTimer = setTimeout(restoreRuns, 2000);
    }
  }

  $("run-cockpit").addEventListener("toggle", event => {
    if (event.newState === "open") void restoreRuns();
    else if (document.activeElement === document.body) $("run-cockpit-open").focus();
  });
  window.addEventListener("focus", () => {
    if (state.boot) void restoreRuns();
  });
  setInterval(() => {
    if (!document.hidden && (runs.size || deps.approvalsUi.inboxItems.length)) updateTimers();
  }, 1000);

  // ---- Attached streams -------------------------------------------------------
  // A lost transport must never resubmit a prompt. Resume from the last
  // processed sequence and use the server's outcome if it finished offline.
  async function reattachRun(view: CockpitView, event: StreamListener, onGap?: () => void) {
    const id = view.id;
    const path = "/api/runs/" + encodeURIComponent(id!);
    const activeView = () => view.id === id && view.running && !view.finished;
    let delay = 300;
    while (activeView()) {
      view.reconnecting = true;
      clearRetry(view);
      view.status.textContent = "Reconnecting…";
      view.status.dataset.state = "retry";
      const controller = new AbortController();
      // The registry sends a heartbeat every 15 seconds, even during long tools.
      let watchdog: Timer | undefined;
      function resetWatchdog() {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => controller.abort(), 45000);
      }
      try {
        const { active, run } = await request<RunPayload>(path, "GET", undefined, false, AbortSignal.timeout(8000));
        if (!activeView()) return;
        if (!active && !run.reattachable) {
          if (run.outcome?.error) event({ type: "error", data: run.outcome.error });
          if (run.outcome) event({ type: "finished", data: run.outcome, at: run.endedAt });
          return;
        }
        if (!view.sessionId && run.sessionId) event({ type: "session", data: run.sessionId });
        if (run.approvals?.length || view.pendingApprovals) void deps.refreshInbox();
        resetWatchdog();
        const response = await request(path + "/events?after=" + view.lastSeq, "GET", undefined, true, controller.signal);
        await readEvents(response, line => {
          if (!activeView()) return controller.abort();
          resetWatchdog();
          if (line.type === "attached") {
            view.reconnecting = false;
            const { run, replay } = line.data as AttachedEvent;
            // The missed events may have closed requests. Those that are open are sent again.
            if (replay?.gap && run.approvalIds) dockOf(view).retain(run.approvalIds);
            if (replay?.gap && run.approvalIds && !view.restored) {
              for (const id of view.approvals.keys()) {
                if (!run.approvalIds.includes(id)) event({ type: "approval_closed", data: { id, allow: null } });
              }
            }
            if (run.steering !== undefined) {
              view.steer = Boolean(run.steering);
              if (view === deps.currentView) {
                state.steer = view.steer;
                syncControls();
              }
            }
            view.status.textContent = run.pendingApprovals ? "Waiting for approval" : runPhase(run);
            view.status.dataset.state = run.pendingApprovals ? "approval" : "active";
            if (replay?.gap) {
              onGap?.();
              view.gap = true;
              if (view === deps.currentView) renderRunNote();
            }
            return;
          }
          if (line.seq != null && line.seq <= view.lastSeq!) return;
          if (line.type !== "ping") event(line);
          if (Number.isInteger(line.seq)) view.lastSeq = line.seq;
        });
      } catch (error) {
        if (!activeView() || (error as RunApiError).code === "run_not_found") return;
        if ((error as RunApiError).code === "run_ended" && (error as RunApiError).details?.run?.outcome) {
          const outcome = (error as RunApiError).details!.run!.outcome!;
          if (outcome.error) event({ type: "error", data: outcome.error });
          event({ type: "finished", data: outcome, at: (error as RunApiError).details!.run!.endedAt });
          return;
        }
        const transient = error instanceof TypeError || ["AbortError", "TimeoutError"].includes((error as RunApiError).name) ||
          ["run_ended", "too_many_streams"].includes((error as RunApiError).code!);
        if (!transient) throw error;
      } finally {
        clearTimeout(watchdog);
      }
      if (!activeView()) return;
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(5000, delay * 2);
    }
  }

  // On reload the saved conversation already contains committed messages.
  // Listen from the registry snapshot, keeping uncommitted text separate.
  async function watchRestored(view: CockpitView) {
    const preview = el("div", undefined, "restored-response");
    let answer = new AnswerPreview();
    let hasStart = false;
    let paint: Timer | undefined;
    function paintPreview() {
      clearTimeout(paint);
      paint = undefined;
      if (!view.running || !view.restored) return;
      const scroll = view.scroll ?? (view === deps.currentView ? $("scroll") : null);
      if (!scroll) return;
      const follow = deps.followingChat(scroll) ? scroll : null;
      if (answer.text.trim()) {
        if (!preview.isConnected) view.messages.append(preview);
        // A restored run simplifies wherever the reader is: staying formatted costs far more than its plain preview did.
        answer.draw(preview, deps.renderChatContent, scroll, !hasStart);
      } else {
        preview.replaceChildren();
        preview.remove();
      }
      if (follow) follow.scrollTop = follow.scrollHeight;
    }
    function refreshTranscript() {
      if ((view !== deps.currentView && !inLane(view)) || !view.sessionId || view.transcriptTimer) return;
      view.transcriptTimer = setTimeout(async () => {
        view.transcriptTimer = null;
        try {
          const session = await readTranscript(view);
          if (!session || !view.running || view.finished || !view.restored) return;
          // The focus may have moved while the chat was read.
          if (view !== deps.currentView) {
            if (inLane(view)) drawLane(view, session);
            return;
          }
          const restore = rememberTranscriptPosition($("scroll"), view.messages, deps.followingChat($("scroll")));
          state.session = session;
          deps.renderMessages();
          restore();
        } catch (error) { deps.runNotice(view, (error as RunApiError).message); }
      }, 350);
    }
    try {
      await reattachRun(view, (({ type, data }: RunStreamEvent) => {
        if (view.retry && !keepsRetry.has(type)) {
          clearRetry(view);
          restoredStatus(view);
        }
        if (type === "run_status" && data.phase === "retry") startRetry(view, requestRetry(data));
        else if (type === "recovery" && isBackoff(data)) startRetry(view, backoffRetry(data));
        else if (type === "background") {
          view.phase = data.action === "waiting" ? backgroundWait : "Waiting for the model…";
          restoredStatus(view);
        } else if (type === "session") {
          view.sessionId = data;
          view.guidance.bind(data);
          dockOf(view).bindSession(data);
          void restoreRuns();
        } else if (type === "approval" || type === "approval_closed") {
          if (type === "approval") dockOf(view).open(data);
          else dockOf(view).close(data);
          void deps.refreshInbox();
          void restoreRuns();
        } else if (type === "guidance") view.guidance.event(data);
        else if (type === "steer_ready" || type === "steer_closed") {
          view.steer = type === "steer_ready";
          if (view === deps.currentView) {
            state.steer = view.steer;
            syncControls();
          }
        } else if (type === "message_start") {
          hasStart = true;
          answer = new AnswerPreview();
        } else if (type === "message_delta" || type === "delta") {
          if (type === "message_delta" && typeof data.text === "string") hasStart = true;
          answer.update(type === "delta" ? { delta: data } : data);
          // A background chat needs the source only. Draw on mount, even
          // when the next event is still a long way off.
          view.drawPreview = paintPreview;
          if (view === deps.currentView || inLane(view)) paint ??= setTimeout(paintPreview, RENDER_INTERVAL_MS);
        } else if (type === "message") {
          if (data.role === "assistant") {
            clearTimeout(paint);
            paint = undefined;
            // Removing a long answer before the saved transcript arrives
            // would clamp scrollTop to the end of the preceding turn. Leave
            // it in place but do not append it again during the redraw.
            if (preview.isConnected) {
              if (data.content !== answer.text) answer.update({ text: data.content ?? "" });
              paintPreview();
            }
            view.drawPreview = undefined;
            answer = new AnswerPreview();
            hasStart = false;
          }
          if (data.guidance?.id) view.guidance.delivered(data.guidance.id);
          refreshTranscript();
        } else if (type === "finished") {
          view.finished = true;
          view.outcome = data;
          dockOf(view).endRun();
        }
      }) as StreamListener, () => { hasStart = false; });
    } catch (error) { deps.runNotice(view, (error as RunApiError).message); }
    finally {
      clearTimeout(paint);
      if (view.running) void restoreRuns();
    }
  }

  $("stop").onclick = () => stopRun(deps.currentView);
  async function stopRun(view: Pick<CockpitView, "id" | "stopping">) {
    view.stopping = true;
    renderCockpit();
    if (deps.currentView === view) syncControls();
    try { await request("/api/stop", "POST", { id: view.id }); }
    catch (error) {
      view.stopping = false;
      renderCockpit();
      notice((error as RunApiError).message);
      if (deps.currentView === view) syncControls();
    }
    void restoreRuns();
  }

  return { runTitle, focusRun, updateRunCount, restoreRuns, refreshLane, reattachRun, approvalCache: approvalCacheClient(request) };
}
