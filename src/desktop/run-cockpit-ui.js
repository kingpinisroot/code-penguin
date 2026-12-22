export function mountRunCockpit(deps) {
  const {
    helperStatus, helperState, helperActivity, formatDuration, updateActivityTimers, settleActivity,
    startActivity, appendActivity, openActivity, appendReasoning, formatModelName, desktopModelName,
    $, icon, request, readEvents, stream, state, el, button, pretty, notice, updateRoute, show,
    activeProject, runtimeNames, handoffs, pendingHandoff, activeRuntime, runtimeInfo, vendorDrafts,
    vendorKey, catalog, providerRuntime, sessionRuntime, composerKey, contextFiles,
    pendingAttachments, attachedSkills, snapshotPrompt, unsentPastes, discardUnusedPastes,
    setContext, restorePrompt, focusComposer, submitDraft, promptStashes, updateBeacon,
    renderSessions, refreshSessions, openSession, newChat, changeProject, vendorSelection,
    vendorModes, vendorModels, loadRuntimeModels, runtimeError, syncControls, syncDraft,
    activePermissionPreset, permissionShell, defaultPermissionPreset, fullAccessWarning,
    openChatPermissions, runs, outcomes, autoDrafts, guidanceCards, loadCommands, modal, field,
    renderSources, refreshMemory, syncReasoningControls, toolArgsLabel, savedChatModel, renderModel,
    downloadSession,
  } = deps;

  // Provider retries count down to the server's own retry time. `show` mirrors the
  // text in the conversation; without arguments it restores the default label.
  function startRetry(view, { retry, retries, delayMs, nextRetryAt, backoff = false }, show = () => {}) {
    clearRetry(view);
    const delay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : undefined;
    // A replayed event may be in the past. Never wait longer than the server does.
    const wait = Number.isFinite(nextRetryAt)
      ? Math.min(Math.max(0, nextRetryAt - Date.now() - deps.clockOffset), delay ?? Infinity) : delay ?? 0;
    const until = Date.now() + wait;
    const label = "Retry " + (retry ?? 1) + (retries > 0 ? "/" + retries : "");
    const countdown = view.retry = { text: "", timer: undefined, backoff, show };
    function tick() {
      const left = until - Date.now();
      const seconds = Math.max(0, Math.ceil(left / 1000));
      countdown.text = label + (seconds ? " in " + seconds + " s" : " now");
      view.status.textContent = countdown.text;
      view.status.dataset.state = "retry";
      show(countdown.text);
      if (seconds) countdown.timer = setTimeout(tick, Math.max(20, left - (seconds - 1) * 1000));
    }
    tick();
  }

  function clearRetry(view) {
    const { retry } = view;
    if (!retry) return;
    clearTimeout(retry.timer);
    view.retry = null;
    view.status.textContent = "Waiting for the model…";
    view.status.dataset.state = "active";
    retry.show();
    if (retry.backoff) {
      view.recoveryNote = "";
      if (view === deps.currentView) renderRunNote();
    }
  }

  // Helper output and queued guidance arrive while the provider wait goes on.
  const keepsRetry = new Set(["agent_delta", "agent_event", "agent_status", "guidance", "ping"]);

  // ---- Working subagents ------------------------------------------------------
  // A live chat knows them from its own stream. A reattached one gets the same
  // states from the run list every two seconds.
  const serverNow = () => Date.now() + deps.clockOffset;
  const backgroundWait = "Waiting for background tasks";
  const liveHelpers = run => (run.subagents ?? []).map(({ status, ...agent }) => ({ ...agent, state: status, status: "running" }));
  const helpersOf = view => !view.running || view.finished ? []
    : view.restored ? view.helpers ?? [] : [...view.activity.agents.values()].filter(agent => agent.status === "running");

  /** The run status names the working subagents for as long as there are any, never the call that started them. */
  function showHelperStatus(view) {
    const helpers = helpersOf(view);
    const leadWaits = [...view.approvals.values()].some(entry => !entry.helper);
    if ((helpers.length || view.waitingBackground) && !view.stopping && !view.retry && !leadWaits) {
      const text = view.waitingBackground && !helpers.some(agent => agent.state === "waiting_approval")
        ? backgroundWait : helperStatus(helpers, serverNow());
      if (view.status.textContent !== text) view.status.textContent = text;
    }
    if (view === deps.currentView) renderHelperStrip(helpers);
  }

  const followHelpers = (view, handle) => event => {
    if (event.type === "background" || event.type === "started" || event.type === "message" && event.data.role === "user") {
      view.waitingBackground = event.type === "background" && event.data.action === "waiting";
      if (!view.waitingBackground && view.status.textContent === backgroundWait) view.status.textContent = "Waiting for the model…";
    }
    handle(event);
    showHelperStatus(view);
  };

  // Rows are updated in place, so a click or the focus never lands on a replaced button.
  function renderHelperStrip(helpers) {
    // Registry-only runs have no live transcript to host the stop controls.
    const strip = $("subagent-strip");
    if (!deps.currentView.restored) helpers = [];
    const rows = new Map([...strip.children].map(row => [row.dataset.id, row]));
    for (const agent of helpers) {
      let row = rows.get(agent.id);
      rows.delete(agent.id);
      if (!row) {
        row = el("div", undefined, "subagent-row");
        row.dataset.id = agent.id;
        const open = button("", () => deps.workbench.activity.openAgent(agent.id), "quiet-button subagent-open");
        open.title = "Open subagent chat";
        open.disabled = Boolean(deps.currentView.restored);
        open.append(icon("reason"), el("strong", agent.name), el("span"));
        const stop = button("", () => void stopHelper(agent.id), "subagent-stop");
        stop.ariaLabel = stop.title = "Stop subagent " + agent.name;
        row.append(open, stop);
        strip.append(row);
      }
      const label = [helperState(agent), helperActivity(agent, serverNow())].filter(Boolean).join(" · ");
      const status = row.querySelector("span");
      if (status.textContent !== label) status.textContent = label;
      row.dataset.state = agent.state ?? "running";
      const stop = row.lastElementChild;
      // A runtime's own inner subagents end only with the run.
      stop.hidden = !agent.canStop;
      stop.disabled = agent.state === "stopping";
    }
    for (const row of rows.values()) {
      if (row.contains(document.activeElement)) focusComposer();
      row.remove();
    }
    strip.hidden = !helpers.length;
  }

  async function stopHelper(subagentId) {
    const view = deps.currentView;
    const agent = helpersOf(view).find(({ id }) => id === subagentId);
    if (!agent || agent.state === "stopping") return;
    const before = agent.state;
    agent.state = "stopping";
    view.updateHelper?.(agent);
    showHelperStatus(view);
    deps.workbench.activity.tick();
    try { await request("/api/subagent/stop", "POST", { id: view.id, subagentId }); }
    catch (error) {
      // Finished in the meantime: its result is already on the way.
      if (["subagent_ended", "run_ended"].includes(error.code)) return;
      agent.state = before;
      view.updateHelper?.(agent);
      showHelperStatus(view);
      notice(error.message);
    }
  }

  // A request retry reports the attempt that failed, out of all attempts. A run
  // recovery already counts its own retries.
  const requestRetry = data => ({ retry: data.attempt, retries: data.maxAttempts - 1,
    delayMs: data.delayMs, nextRetryAt: data.nextRetryAt });
  const backoffRetry = data => ({ retry: data.attempt, retries: data.maxAttempts,
    delayMs: data.delayMs, nextRetryAt: data.nextRetryAt, backoff: true });
  const isBackoff = data => data.kind === "provider_backoff" && (Number.isFinite(data.nextRetryAt) || Number.isFinite(data.delayMs));

  function restoredStatus(view) {
    const helpers = helpersOf(view);
    view.status.textContent = view.reconnecting ? "Reconnecting…"
      : view.pendingApprovals ? helpers.some(({ state }) => state === "waiting_approval") ? "Subagent waiting for approval" : "Waiting for approval"
      : view.stopping ? "Stopping…" : view.retry?.text ? view.retry.text
      : view.phase === backgroundWait ? backgroundWait : helperStatus(helpers, serverNow()) || view.phase || "Running…";
    if (view === deps.currentView) renderHelperStrip(helpers);
    view.info = view.pendingApprovals ? "Approval details in the inbox." : "";
    if (view === deps.currentView) renderRunNote();
  }

  function runTitle(run) {
    const title = state.sessions.find(item => item.id === run.sessionId)?.title || run.label || run.session?.title || "Conversation";
    const project = state.boot.projects.find(item => item.id === run.projectId);
    return [project?.name, title].filter(Boolean).join(" / ");
  }

  async function focusRun(target, permissions = false) {
    if ($("approval-inbox").open) $("approval-inbox").close();
    if ($("run-cockpit").matches(":popover-open")) $("run-cockpit").hidePopover();
    deps.workbench.exitBrowserFullscreen();
    try {
      const id = target.runId ?? target.id;
      let run = runs.get(id) ?? target;
      if (!run.sessionId && !target.sessionId && id) {
        ({ run } = await request("/api/runs/" + encodeURIComponent(id)));
      }
      const projectId = run.projectId ?? target.projectId;
      const sessionId = run.sessionId ?? target.sessionId;
      if (!sessionId) return notice("This run has no chat yet.", "info");
      if (projectId && projectId !== activeProject()?.id) {
        await changeProject("/api/projects/active", "PUT", { id: projectId });
        if (projectId !== activeProject()?.id) return notice("Could not switch to the run’s project.");
      }
      await openSession(sessionId);
      if (state.session?.id !== sessionId) return;
      if (permissions) return openChatPermissions();
      deps.workbench.activity.dismissOverlay();
      deps.workbench.dismissOverlay();
      updateTimers();
      const deny = target.approvalId && deps.currentView.id === id &&
        deps.currentView.approvals.get(target.approvalId)?.panel.querySelector('[data-action="deny"]:enabled');
      if (deny) {
        deny.focus({ preventScroll: true });
        deny.closest("form").scrollIntoView({ block: "nearest" });
      } else focusComposer();
    } catch (error) { notice(error.message); }
  }

  function runPhase(run) {
    return run.stopRequested ? "Stopping…" : run.pauseRequested ? "Pausing…"
      : run.phase === "delegating" && run.phaseDetail === backgroundWait ? backgroundWait
      : run.phase !== "approval" && run.subagents?.length ? helperStatus(liveHelpers(run), serverNow())
      : [formatModelName(run.phase || "running"), run.phaseDetail].filter(Boolean).join(" · ");
  }

  function updateTimers() {
    const now = Date.now() + deps.clockOffset;
    for (const timer of document.querySelectorAll(".run-duration")) {
      timer.textContent = formatDuration(Math.max(0, now - Number(timer.dataset.startedAt)));
    }
    for (const timer of document.querySelectorAll(".tool-elapsed[data-started-at]")) {
      timer.textContent = formatDuration(Math.max(0, Date.now() - Number(timer.dataset.startedAt)));
    }
    updateActivityTimers(document);
    deps.workbench.activity.tick();
    for (const timer of document.querySelectorAll(".approval-countdown")) {
      const seconds = Math.max(0, Math.ceil((Number(timer.dataset.expiresAt) - now) / 1000));
      timer.style.setProperty("--time-left", Math.min(1, seconds * 1000 / Number(timer.dataset.duration)));
      if (seconds) {
        timer.textContent = "Auto-deny in " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
      } else if (timer.textContent !== "Expired") {
        const panel = timer.closest("form");
        const actions = panel.querySelector(".row-actions");
        if (document.activeElement.closest(".row-actions, .secret-field")?.closest("form") === panel) panel.querySelector(".approval-links button")?.focus();
        for (const control of actions.children) control.disabled = true;
        // An expired form cannot be sent, so it keeps no secret.
        for (const field of panel.querySelectorAll(".secret-field")) {
          field.querySelector("input").value = "";
          deps.setSecretVisibility(field, false);
          for (const control of field.children) control.disabled = true;
        }
        timer.textContent = "Expired";
        panel.querySelector(".approval-error").textContent = "This request expired. Ask the agent to try again.";
      }
    }
  }

  function updateRunCount(id, count) {
    const counter = $(id);
    if (counter.textContent === String(count)) return;
    counter.textContent = count;
    updateBeacon();
    $("run-announcement").textContent = "Running conversations · " + $("run-count").textContent +
      ". Pending approvals · " + $("approval-count").textContent + ".";
  }

  function renderCockpit() {
    const list = $("run-list");
    updateRunCount("run-count", deps.runSummaries.length);
    $("run-cockpit-open").setAttribute("aria-label", "Running conversations · " + deps.runSummaries.length);
    for (const card of list.querySelectorAll(".run-card")) {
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
      let card = list.querySelector('[data-run-id="' + CSS.escape(run.id) + '"]');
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
      const [title, model, phase, timer, controls] = card.children;
      title.textContent = runTitle(run);
      card.setAttribute("aria-label", title.textContent);
      for (const control of controls.children) control.setAttribute("aria-label", control.textContent + " · " + title.textContent);
      const modelName = run.telemetry?.model?.model || (typeof run.model === "string" ? run.model : run.model?.model || run.model?.label);
      const cost = run.telemetry?.cost;
      const estimate = cost?.amount != null && (cost.status === "partial" ? "Partial cost " : "Est. cost ") +
        cost.amount + (cost.currency ? " " + cost.currency : "");
      model.textContent = [runtimeNames[run.runtime] || run.runtime, modelName, run.permissionPreset, estimate].filter(Boolean).join(" · ");
      const view = runs.get(run.id);
      phase.textContent = [view?.stopping ? "Stopping…" : view?.reconnecting ? "Reconnecting…" : runPhase(run),
        run.pendingApprovals === 1 ? "1 approval" : (run.pendingApprovals ?? 0) + " approvals",
        (run.guidance?.pending ?? 0) + " queued"].join(" · ");
      timer.dataset.startedAt = run.startedAt;
      const [jump, steer, stop] = controls.children;
      const focused = document.activeElement;
      jump.disabled = !run.sessionId;
      stop.disabled = Boolean(run.stopRequested || view?.stopping);
      steer.disabled = stop.disabled || !run.steering;
      if (controls.contains(focused) && focused.disabled) (jump.disabled ? $("run-cockpit-close") : jump).focus();
    }
    updateTimers();
  }

  function restoredView(run) {
    const view = deps.newConversationView();
    const after = deps.reloadSequences.get(run.id);
    Object.assign(view, { id: run.id, restored: true, running: true, runtime: run.runtime,
      projectId: run.projectId, kind: run.kind, startedAt: run.startedAt,
      lastSeq: Number.isSafeInteger(after) && after >= 0 && after <= run.lastSeq ? after : run.lastSeq ?? 0,
      runModelLabel: run.model?.model || run.model?.label, runReasoning: run.reasoning });
    view.guidance.start(run.id, run.steering);
    view.guidance.bind(run.sessionId);
    for (const item of run.guidance?.items ?? []) view.guidance.event(item);
    runs.set(run.id, view);
    return view;
  }

  async function finishRestored(view) {
    if (runs.get(view.id) !== view) return;
    runs.delete(view.id);
    clearRetry(view);
    view.running = view.reconnecting = false;
    if (view === deps.currentView) renderHelperStrip([]);
    clearTimeout(view.transcriptTimer);
    const stopped = view.outcome?.stopped ?? view.stopping;
    view.stopping = false;
    view.guidance.end(stopped);
    view.approvals.clear();
    view.approval.replaceChildren();
    view.pendingApprovals = 0;
    view.preview?.remove();
    view.preview = null;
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
          const session = await request("/api/sessions/" + encodeURIComponent(view.sessionId));
          if (view === deps.currentView && view.id === id && !view.running && state.session?.id === session.id) {
            const follow = deps.followingChat($("scroll"));
            state.session = session;
            deps.restoreTerminalState(view, session);
            deps.renderMessages();
            renderRunNote();
            renderModel();
            renderSources();
            if (follow) $("scroll").scrollTop = $("scroll").scrollHeight;
            if (state.view === "chat") {
              updateRoute();
              void deps.threads.shown();
            }
          }
        } catch (error) { deps.runNotice(view, error.message); }
      }
    }
    if (view.id !== id || !deps.followUps.peekFollowUp(view.sessionId)) return;
    // A registry poll can observe completion before the stream delivers its
    // final event. Only launch queued work after a confirmed successful run.
    let outcome = view.outcome;
    if (!outcome && !stopped && !deleting && view === deps.currentView) {
      try {
        const result = await request("/api/runs/" + encodeURIComponent(id), "GET", undefined, false, AbortSignal.timeout(8000));
        outcome = result.run.outcome;
      } catch (error) { deps.runNotice(view, error.message); }
    }
    if (view.id !== id) return;
    const selected = view === deps.currentView && state.session?.id === view.sessionId;
    if (selected && !deleting && outcome?.code === 0 && !outcome.stopped && !outcome.paused) {
      runFollowUp(view);
    } else if (selected || stopped || outcome?.code) deps.followUps.failFollowUps(view.sessionId, outcome?.stopped ?? stopped);
  }

  let registryTimer;
  let registryGeneration = 0;
  async function restoreRuns(recoverId) {
    clearTimeout(registryTimer);
    const generation = ++registryGeneration;
    try {
      const { runs: active, limit, now, pendingApprovals } = await request("/api/runs", "GET", undefined, false, AbortSignal.timeout(8000));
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
        if (view.sessionId !== info.sessionId) view.guidance.bind(info.sessionId);
        Object.assign(view, {
          sessionId: info.sessionId, pendingApprovals: info.pendingApprovals, steer: Boolean(info.steering),
          phase: runPhase(info), helpers: liveHelpers(info), canPause: Boolean(info.canPause), pauseRequested: Boolean(info.pauseRequested || view.pausePending),
        });
        if (!known && Number.isInteger(info.lastSeq) && ["chat", "tool"].includes(info.kind)) void watchRestored(view);
        if (recoverId === info.id && view.sessionId && !state.session && !state.run) {
          state.busy = false;
          await openSession(view.sessionId);
        }
        if (view.sessionId && view.sessionId === state.session?.id) {
          if (view !== deps.currentView) deps.mountConversation(state.session);
          state.steer = view.steer;
          restoredStatus(view);
        }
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
      if (generation === registryGeneration) deps.pollError("runs", "Could not check running conversations. " + error.message);
    }
    if (generation === registryGeneration && (runs.size || $("run-cockpit").matches(":popover-open") || $("approval-inbox").open)) {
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

  function resultLimit(result, runtime) {
    if (result.limit) return result.limit;
    if (result.stopReason === "truncated") return { kind: "output", source: "provider", continuable: true };
    if (result.stopReason === "max-turns") return { kind: "turns", source: runtime === "penguin" ? "application" : "provider",
      continuable: true, ...result.turnLimit };
    return null;
  }

  async function safePause(view) {
    if (view !== deps.currentView || !view.running || view.finished || view.paused || view.pauseRequested) return;
    const id = view.id;
    view.pausePending = true;
    view.pauseRequested = true;
    renderRunNote();
    try {
      await request("/api/pause", "POST", { id });
    } catch (error) {
      if (view.id !== id || !view.running || view.finished || view.paused) return;
      view.pauseRequested = false;
      deps.runNotice(view, error.message);
      if (view === deps.currentView) renderRunNote();
    } finally {
      view.pausePending = false;
    }
  }

  function activeStrip(view) {
    const strip = el("div", undefined, "autonomy-strip");
    const model = view.runModelLabel || $("model-label").textContent;
    const label = [model, view.runReasoning && deps.effortLabel(view.runReasoning)].filter(Boolean).join(" · ");
    const identity = el("strong", label, "run-model");
    identity.title = label;
    strip.append(identity);
    if (view.turn != null) strip.append(el("span", "Turn " + view.turn + (view.maxTurns > 0 ? "/" + view.maxTurns : "")));
    if (view.autoContinued > 0) strip.append(el("span", `Auto-continue ${view.autoContinued}/${view.autoContinueLimit}`, "run-pill"));
    if (view.recoveryNote) strip.append(el("span", view.recoveryNote, "run-pill recovery"));
    if (view.startedAt != null) {
      const elapsed = el("span", formatDuration(Date.now() - view.startedAt), "muted");
      elapsed.id = "run-elapsed";
      elapsed.setAttribute("aria-hidden", "true");
      strip.append(elapsed);
    }
    const pausing = view.pauseRequested || view.paused;
    const pause = button(pausing ? "Pausing…" : "Safe pause", () => safePause(view), "quiet-button");
    pause.id = "safe-pause";
    pause.disabled = Boolean(pausing || view.finished);
    pause.title = "Finish the current step and pause before starting another action.";
    strip.append(pause);
    return strip;
  }

  function pausedStrip(paused, command) {
    const form = $("resume-controls").content.firstElementChild.cloneNode(true);
    const { turns, skippedToolCalls } = paused;
    const summary = [];
    if (turns != null) summary.push(turns + (turns === 1 ? " turn" : " turns"));
    if (skippedToolCalls) summary.push(skippedToolCalls + (skippedToolCalls === 1 ? " action skipped" : " actions skipped"));
    form.querySelector(".pause-summary").textContent = summary.join(" · ");
    const reasoning = form.querySelector("select");
    reasoning.onchange = () => {
      $("reasoning-mode").value = reasoning.value;
      $("reasoning-mode").dispatchEvent(new Event("change"));
    };
    const input = form.querySelector("input");
    input.value = paused.instruction ?? "";
    input.oninput = () => { paused.instruction = input.value; };
    form.onsubmit = event => {
      event.preventDefault();
      if ($("resume-run")?.disabled) return;
      command(input.value.trim() || "/continue");
    };
    return form;
  }

  function runCommand(text) {
    if ($("prompt").value.trim() || pendingAttachments().length) return notice("Save or send your current draft first.", "warning");
    void runChat(text);
  }

  function renderRunNote() {
    const box = $("run-note");
    const { limit, info, running, paused, loopGuard } = deps.currentView;
    const focusedPause = document.activeElement === $("safe-pause");
    box.replaceChildren();
    if (running && deps.currentView.canPause) {
      box.append(activeStrip(deps.currentView));
      if (focusedPause) $("safe-pause").focus({ preventScroll: true });
    } else if (!running && paused) {
      box.append(pausedStrip(paused, runCommand));
      syncReasoningControls(true);
      if (state.boot) syncDraft();
    } else if (!running && loopGuard) {
      box.append(el("span", "Stopped after repeated identical tool errors. Review the last action before continuing."),
        button("Continue", () => runCommand("/continue")));
    }
    if (running && deps.currentView.gap) box.append(el("span", "Some live updates were missed. The saved chat will refresh when this run ends."));
    if (info) box.append(el("span", info));
    if (limit) {
      const text = limit.kind === "context" ? "This conversation is too long for the model’s context window. Reduce the context before retrying."
        : limit.kind === "output" ? "The provider truncated the response at its output limit."
        : limit.source === "provider" ? "Antigravity reached its own turn limit."
        : "Reached the Penguin turn limit" + (limit.maxTurns ? " (" + limit.maxTurns + " turns)" : "") + ". Adjust it in Settings.";
      box.append(el("span", text));
      if (limit.skippedToolCalls) box.append(el("span", limit.skippedToolCalls === 1 ? "1 proposed action was not run."
        : limit.skippedToolCalls + " proposed actions were not run."));
      if (!running) {
        if (limit.kind === "context") {
          if (runtimeInfo().features.commands) box.append(button("Compact", () => runCommand("/compact")));
          if (activeRuntime() === "penguin") box.append(button("Fork", () => deps.threads.manage(state.session.id, "fork")));
          box.append(button("New chat", () => newChat()));
        } else if (limit.continuable) box.append(button("Continue", () => runCommand("/continue")));
      }
    }
    box.hidden = !box.childElementCount;
  }

  // Keep the text node across paints. A snapshot invalidates the entire
  // prefix even when more deltas arrive before the next paint, while a
  // bounded tail trim only replaces from `dirtyFrom` to the end.
  function applyStreamUpdate(current, data) {
    if (typeof data.text === "string") return { value: data.text, replaced: true, dirtyFrom: undefined };
    const delta = typeof data.delta === "string" ? data.delta : "";
    const trim = Number.isInteger(data.trim) && data.trim > 0 ? data.trim : 0;
    if (!trim) return { value: current + delta, replaced: false, dirtyFrom: undefined };
    const cut = Math.max(0, current.length - trim);
    return { value: current.slice(0, cut) + delta, replaced: false, dirtyFrom: cut };
  }

  // A lost transport must never resubmit a prompt. Resume from the last
  // processed sequence and use the server's outcome if it finished offline.
  async function reattachRun(view, event) {
    const id = view.id;
    const path = "/api/runs/" + encodeURIComponent(id);
    const activeView = () => view.id === id && view.running && !view.finished;
    let delay = 300;
    while (activeView()) {
      view.reconnecting = true;
      clearRetry(view);
      view.status.textContent = "Reconnecting…";
      view.status.dataset.state = "retry";
      const controller = new AbortController();
      // The registry sends a heartbeat every 15 seconds, even during long tools.
      let watchdog;
      function resetWatchdog() {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => controller.abort(), 45000);
      }
      try {
        const { active, run } = await request(path, "GET", undefined, false, AbortSignal.timeout(8000));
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
            const { run, replay } = line.data;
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
              view.gap = true;
              if (view === deps.currentView) renderRunNote();
            }
            return;
          }
          if (line.seq != null && line.seq <= view.lastSeq) return;
          if (line.type !== "ping") event(line);
          if (Number.isInteger(line.seq)) view.lastSeq = line.seq;
        });
      } catch (error) {
        if (!activeView() || error.code === "run_not_found") return;
        if (error.code === "run_ended" && error.details?.run?.outcome) {
          event({ type: "finished", data: error.details.run.outcome, at: error.details.run.endedAt });
          return;
        }
        const transient = error instanceof TypeError || ["AbortError", "TimeoutError"].includes(error.name) ||
          ["run_ended", "too_many_streams"].includes(error.code);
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
  async function watchRestored(view) {
    const preview = el("div", undefined, "chat-text restored-response");
    view.preview = preview;
    let text = "";
    let frame;
    let transcriptGeneration = 0;
    function refreshTranscript() {
      if (view !== deps.currentView || !view.sessionId || view.transcriptTimer) return;
      view.transcriptTimer = setTimeout(async () => {
        view.transcriptTimer = null;
        const generation = ++transcriptGeneration;
        try {
          const session = await request("/api/sessions/" + encodeURIComponent(view.sessionId));
          if (generation !== transcriptGeneration || view !== deps.currentView || !view.running || view.finished || !view.restored) return;
          const follow = deps.followingChat($("scroll"));
          state.session = session;
          deps.renderMessages();
          if (follow) $("scroll").scrollTop = $("scroll").scrollHeight;
        } catch (error) { deps.runNotice(view, error.message); }
      }, 350);
    }
    try {
      await reattachRun(view, ({ type, data }) => {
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
          void restoreRuns();
        } else if (type === "approval" || type === "approval_closed") {
          void deps.refreshInbox();
          void restoreRuns();
        } else if (type === "guidance") view.guidance.event(data);
        else if (type === "steer_ready" || type === "steer_closed") {
          view.steer = type === "steer_ready";
          if (view === deps.currentView) {
            state.steer = view.steer;
            syncControls();
          }
        } else if (type === "message_delta" || type === "delta") {
          text = type === "delta" ? text + data : applyStreamUpdate(text, data).value;
          if (!frame) frame = requestAnimationFrame(() => {
            frame = null;
            if (!text || !view.running || !view.restored) return;
            preview.textContent = text;
            if (view !== deps.currentView) return;
            const follow = deps.followingChat($("scroll"));
            if (!preview.isConnected) view.messages.append(preview);
            if (follow) $("scroll").scrollTop = $("scroll").scrollHeight;
          });
        } else if (type === "message") {
          if (data.role === "assistant") {
            text = preview.textContent = "";
            preview.remove();
          }
          if (data.guidance?.id) view.guidance.delivered(data.guidance.id);
          refreshTranscript();
        } else if (type === "finished") {
          view.finished = true;
          view.outcome = data;
        }
      });
    } catch (error) { deps.runNotice(view, error.message); }
    finally {
      cancelAnimationFrame(frame);
      if (view.running) void restoreRuns();
    }
  }

  // Only committed messages enter conversationTurns. Pending sends and failures
  // have no event index and stay local to their composer, including new chats.
  const failedSends = new Map();

  function sameAttachments(left, right) {
    return left.length === right.length && left.every((file, i) => file.id === right[i].id);
  }

  function removeFailure(failure) {
    failedSends.delete(failure.id);
    discardUnusedPastes();
    failure.node.remove();
    deps.setEmpty(!$("messages").childElementCount);
  }

  function failedSend(key, id, prompt, attachments, error, draft) {
    const node = el("article", undefined, "message user send-failure");
    const failure = { key, id, prompt, attachments, node };
    failedSends.set(id, failure);
    function recover(action) {
      const targetKey = failure.key;
      if (composerKey() !== targetKey || state.busy || state.operation || state.picking) return;
      const input = $("prompt");
      const sameText = input.value.trim() === prompt;
      const sameFiles = sameAttachments(pendingAttachments(), attachments);
      if (action !== "discard" && ((!sameText && input.value) || (!sameFiles && pendingAttachments().length))) {
        notice("Save or send your current draft before restoring this message.", "warning");
        return;
      }
      if (action !== "discard" || (sameText && sameFiles)) {
        restorePrompt(action === "discard" ? { text: "" } : draft, false);
        input.dispatchEvent(new Event("input"));
      }
      removeFailure(failure);
      if ($("alert").firstElementChild.textContent === error) $("alert").hidden = true;
      focusComposer();
      if (action === "retry") submitDraft();
    }
    const actions = el("div", undefined, "row-actions");
    for (const label of ["Retry", "Edit", "Discard"]) {
      const control = button(label, () => recover(label.toLowerCase()), "quiet-button");
      control.dataset.branchAction = "";
      actions.append(control);
    }
    node.append(el("strong", "Message not sent"), el("p", [prompt, ...attachments.map(file => file.name)].filter(Boolean).join("\n")),
      el("small", error), actions);
    if (key === composerKey()) {
      $("messages").append(node);
      deps.setEmpty(false);
      node.scrollIntoView({ block: "nearest" });
    }
  }

  async function runChat(prompt, continueSession = false, regenerateAt, confirmed = false, followUp = null) {
    // Wait for pending settings writes to release the session lease.
    if ($("editing-message")) {
      followUp?.restore?.();
      return notice("Finish editing your message first.", "warning");
    }
    const owner = deps.currentView;
    const initialDraft = snapshotPrompt();
    const requestedPreset = activePermissionPreset();
    // Persist only references. Recheck activation and the exact revision at send time.
    let expanded = prompt;
    const references = continueSession ? [] : attachedSkills(followUp?.draft?.context ?? initialDraft.context);
    if (references.length) {
      if (owner.readingSkills) return;
      owner.readingSkills = true;
      try {
        const project = state.session?.projectId ?? activeProject()?.id;
        const unique = [...new Map(references.map(({ skill }) => [skill.id, skill])).values()];
        const details = await Promise.all(unique.map(skill => deps.readSkill(skill.id, project)));
        for (const [index, { skill: detail }] of details.entries()) {
          const skill = unique[index];
          if (detail.state !== "active" || detail.invocation === "explicit" || detail.revision !== skill.revision)
            throw new Error("Skill changed or unavailable. Reattach " + skill.name + " before sending.");
          expanded += "\n\n[Skill: " + detail.id + "]\n" + detail.instructions;
          if (expanded.length > $("prompt").maxLength) throw new Error("Skill instructions exceed the message limit. Remove a skill or shorten your message.");
        }
      } catch (error) {
        followUp?.restore?.();
        return notice(error.message);
      } finally { owner.readingSkills = false; }
    }
    // A retry or queued send can bypass the picker after a reload.
    const savedVendor = !providerRuntime() && vendorSelection();
    if ((savedVendor?.fast || savedVendor?.ultracode) && (!catalog()?.models || catalog().loading))
      await loadRuntimeModels();
    if (deps.permissionSave) await deps.permissionSave;
    await deps.modelSave;
    await deps.effort.savePromise;
    if (followUp) await deps.pluginChange;
    // A rejected change may have restored a more permissive preset.
    if (followUp?.id && guidanceCards.get(followUp.id)?.status !== "queued") return;
    if (owner !== deps.currentView && followUp?.id) return;
    if (owner !== deps.currentView || requestedPreset !== activePermissionPreset()) {
      followUp?.restore?.();
      return;
    }
    if (!continueSession && !followUp && (initialDraft.text !== $("prompt").value || !sameAttachments(contextFiles(initialDraft.context), pendingAttachments()))) {
      return notice("The draft changed while settings were saving. Review it before sending.", "warning");
    }
    const projectId = state.session?.projectId ?? activeProject()?.id;
    if (state.busy || state.operation || state.picking || deps.effort.saving || !projectId) {
      followUp?.restore?.();
      return;
    }
    const runtime = activeRuntime();
    const info = runtimeInfo();
    const handoff = pendingHandoff();
    if (handoff && (continueSession || Number.isInteger(regenerateAt))) {
      followUp?.restore?.();
      return notice("Send a new message to hand off, or switch back to continue this chat.");
    }
    const full = handoff && permissionShell(requestedPreset) === "off";
    const needsDraftConfirm = !state.session && !handoff && permissionShell(requestedPreset) === "off"
      && !state.permissionConfirmedFullAccess && permissionShell(defaultPermissionPreset()) !== "off";
    if ((full || needsDraftConfirm) && !confirmed) {
      if (followUp) {
        followUp.restore();
        return;
      }
      modal("Enable Full Access?", "Enable Full Access", () => {
        if (deps.currentView === owner && activeRuntime() === runtime) void runChat(prompt, false, undefined, true);
      }, [], fullAccessWarning(), "any");
      return;
    }
    const view = deps.currentView;
    const { turns, guidance, timing, status } = view;
    const visible = () => deps.currentView === view;
    const report = text => deps.runNotice(view, text);
    const automatic = $("run-auto").value;
    if (providerRuntime() && !$("run-auto").checkValidity()) {
      followUp?.restore?.();
      return notice("Choose 0–10 automatic continuations.");
    }
    const chatModel = pendingHandoff()?.model ?? (state.session?.id ? savedChatModel(state.session) : state.draftModel);
    const nonProfileSaved = Boolean(chatModel && !deps.profiles().some(({ id }) => id === chatModel.provider));
    const options = providerRuntime() ? {
      ...(nonProfileSaved ? {} : { provider: $("provider").value, model: $("model").value }),
      ...(automatic ? { "auto-continue": automatic } : {}),
    } : {};
    const requestId = crypto.randomUUID();
    const selectionKey = vendorKey();
    const selection = !providerRuntime() && vendorSelection();
    let runtimeSelection = selection ? {
      model: selection.model, ...vendorModes(selection.model, selection), effort: vendorModels().length ? $(runtime + "-effort").value : selection.effort,
    } : undefined;
    if (handoff && !providerRuntime() && !selection)
      runtimeSelection = { model: $(runtime + "-model").value, effort: $(runtime + "-effort").value };
    const chosenReasoning = providerRuntime() ? deps.effort.drafts.get(composerKey()) : undefined;
    const reasoning = providerRuntime()
      ? deps.effort.error ? "default" : deps.effort.data?.modes.includes(chosenReasoning) ? chosenReasoning : undefined : undefined;
    const reasoningKey = composerKey();
    if (handoff && providerRuntime() && options.provider && options.model)
      runtimeSelection = { provider: options.provider, model: options.model, effort: reasoning };
    const permission = full ? "full-access" : requestedPreset;
    const confirmFullAccess = confirmed === true || state.permissionConfirmedFullAccess === true;
    const draft = followUp?.draft ?? { ...initialDraft, text: initialDraft.text || prompt };
    const attachments = continueSession ? [] : contextFiles(draft.context);
    let draftKey = composerKey();
    const inheritDraft = () => {
      const key = view.sessionId;
      if (!key || key === draftKey) return;
      const stashes = promptStashes.get(draftKey);
      if (stashes) {
        promptStashes.set(key, stashes);
        promptStashes.delete(draftKey);
      }
      const context = state.contextDrafts.get(draftKey);
      if (context) state.contextDrafts.set(key, context);
      if (state.drafts.has(draftKey)) {
        state.drafts.set(key, state.drafts.get(draftKey));
        state.drafts.delete(draftKey);
      }
      state.contextDrafts.delete(draftKey);
      for (const failure of failedSends.values()) if (failure.key === draftKey) failure.key = key;
      deps.dictation.moved(draftKey, key);
      draftKey = key;
    };
    state.busy = true;
    state.tracking++;
    const previous = state.session;
    const firstNewEvent = previous?.events?.length ?? 0;
    const regenerating = Number.isInteger(regenerateAt);
    const preview = regenerating ? el("div", undefined, "response-preview") : null;
    if (preview) {
      const anchor = deps.responseNode(regenerateAt);
      if (!anchor) {
        followUp?.restore?.();
        state.busy = false;
        return;
      }
      anchor.after(preview);
    }
    followUp?.commit?.();
    view.sentDraft = continueSession ? null : draft;
    let optimistic;
    if (!continueSession) {
      for (const failure of failedSends.values()) {
        if (failure.key === draftKey && failure.prompt === prompt && sameAttachments(failure.attachments, attachments)) removeFailure(failure);
      }
      optimistic = el("article", undefined, "message user optimistic");
      optimistic.dataset.requestId = requestId;
      optimistic.append(el("div", [prompt, ...attachments.map(file => file.name)].filter(Boolean).join("\n"), "chat-text"),
        el("small", "Sending…", "muted"));
      view.messages.append(optimistic);
      deps.setEmpty(false);
      $("scroll").scrollTop = $("scroll").scrollHeight;
    }
    if (continueSession) {
      const target = regenerating ? deps.responseNode(regenerateAt) : view.messages.querySelector(".chat-turn:last-of-type");
      const footer = target?.querySelector(".run-actions");
      footer?.classList.remove("run-actions");
      footer?.querySelectorAll("[data-run-action]").forEach(control => delete control.dataset.runAction);
    }
    const modelLabel = $("model-label").textContent;
    Object.assign(view, {
      running: true, restored: false, reconnecting: false, gap: false, lastSeq: 0,
      options, session: previous, sessionId: previous?.id, projectId, runtime,
      canPause: false, paused: null, loopGuard: false, id: null, finished: false, completed: false,
      recover: false, steer: false, stopping: false, liveModel: null, pendingApprovals: 0, info: "", error: "", limit: null,
    });
    runs.set(requestId, view);
    outcomes.delete(view.sessionId);
    autoDrafts.delete(view.sessionId);
    $("run-auto").value = "";
    $("alert").hidden = true;
    view.messages.querySelectorAll(":scope > .turn-notice").forEach(node => node.remove());
    renderRunNote();
    function projectControls() {
      if (visible()) {
        state.run = view.id;
        state.steer = view.steer;
        state.liveModel = view.liveModel;
      }
      syncControls();
    }
    const toolCalls = new Map();
    const liveActivities = new Map();
    const runtimeKey = (turnId, id, name) => JSON.stringify([turnId, id, id ? null : name]);
    const runtimeRows = [];
    const pending = new Map();
    let liveGroup;
    function liveActivity(group, action) {
      if (liveGroup !== group) settleActivity(liveGroup);
      liveGroup = group;
      startActivity(group, action);
    }
    let stopped = false;
    function clearApproval(id, allow) {
      const entry = view.approvals.get(id);
      if (!entry) return;
      if (typeof allow === "boolean" && entry.tool && !entry.tool.finished) entry.tool.set(allow ? "Running" : "Denied");
      entry.panel.remove();
      view.approvals.delete(id);
      deps.removeInboxItem(id);
      view.pendingApprovals = view.approvals.size;
      if (!view.pendingApprovals) {
        if (!finished && status.dataset.state === "approval") {
          status.dataset.state = "active";
          status.textContent = allow ? "Running tool…" : "Continuing…";
          if (!entry.tool && liveGroup?.dataset.startedAt) startActivity(liveGroup, "Working…");
        }
        if (visible()) $("guidance").before(view.approval);
        else view.approval.remove();
      }
      renderSessions();
      syncControls();
    }
    let sent = false;
    let finished = false;
    let variantCommitted = false;
    let lastStopReason;
    let runFailed = false;
    let lastRunTiming;
    let runStartedAt;
    let runTick;
    state.liveModel = null;
    renderModel();
    status.textContent = regenerating ? "Regenerating…" : "Starting…";
    status.dataset.state = "active";
    if (!continueSession && !followUp) {
      restorePrompt({ text: "" }, false);
    }
    deps.setEmpty(false);
    syncControls();
    function keepFollowing(change) {
      const scroll = $("scroll");
      const follow = visible() && deps.followingChat(scroll);
      change();
      if (follow) scroll.scrollTop = scroll.scrollHeight;
    }
    const responseBlock = turn => preview ?? turns.assistant(turn, runtime);
    function append(item, turn = turns.resolve()) {
      keepFollowing(() => {
        if (!item) return;
        const block = responseBlock(turn);
        if (item.classList.contains("tool-status")) liveActivity(appendActivity(block, item, el, icon));
        else block.append(item);
      });
    }
    function thinkingLabel(label = "Thinking…") {
      const item = el("span", undefined, "thinking");
      for (const _ of [0, 1, 2]) item.append(el("i"));
      item.append(el("span", label, "thinking-label"));
      return item;
    }
    // The activity shows this label. The response itself stays hidden until it has text.
    function showThinking(entry, label = "Thinking…", action = label) {
      if (!entry || entry.text.trim()) return;
      entry.node.classList.remove("answering");
      keepFollowing(() => liveActivity(openActivity(responseBlock(entry.turn), el, icon, entry.node), action));
      const current = entry.stage.querySelector(".thinking-label");
      if (!current) entry.stage.replaceChildren(thinkingLabel(label));
      else if (current.textContent !== label) current.textContent = label;
    }
    function showAnswer(entry) {
      if (!entry.text.trim()) return;
      keepFollowing(() => {
        entry.node.classList.add("answering");
        settleActivity(liveGroup);
      });
    }
    // Tool argument progress belongs to the latest response in this run.
    const activePending = () => [...pending.values()].at(-1);
    function pendingEntry(id, turnId) {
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
    // Streaming Markdown is re-parsed from the accumulated text, so coalesce
    // updates instead of doing that work on every provider delta.
    const RENDER_INTERVAL_MS = 80;
    const PLAIN_REASONING_LIMIT = 12_000;
    const PLAIN_ANSWER_LIMIT = 40_000;
    function renderPlainStream(container, text, node, renderedLen, replaced, dirtyFrom) {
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
    function renderReasoning(entry) {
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
      const body = entry.details.lastElementChild;
      // Follow new text only while the reader is already at the bottom.
      const follow = body.scrollHeight - body.clientHeight - body.scrollTop <= 8;
      body.classList.toggle("chat-text", plain);
      if (plain) {
        entry.reasoningPlainNode = renderPlainStream(body, entry.reasoning, entry.reasoningPlainNode,
          entry.renderedReasoningLen, entry.reasoningReplaced, entry.reasoningDirtyFrom);
      } else {
        entry.reasoningPlainNode = null;
        body.replaceChildren(...deps.markdown(entry.reasoning).childNodes);
      }
      if (follow) body.scrollTop = body.scrollHeight;
    }
    let renderTimer = 0;
    let lastPaint = 0;
    function scheduleRender() {
      // A plain timer (rather than requestAnimationFrame) also runs when the
      // window is hidden or in a headless test, and 80 ms is smooth enough.
      if (renderTimer) return;
      const wait = Math.max(16, RENDER_INTERVAL_MS - (performance.now() - lastPaint));
      renderTimer = setTimeout(() => {
        renderTimer = 0;
        lastPaint = performance.now();
        const scroll = $("scroll");
        const follow = visible() && deps.followingChat(scroll);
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
        if (follow) scroll.scrollTop = scroll.scrollHeight;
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
    function getTool(call, turn, start = false) {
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
    const helperTools = new Map();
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
    try {
      if (prompt && !handoff && !regenerating && previous?.title === "New chat" && !deps.transcript(previous.events).length && !previous.renamed) {
        const title = prompt.replace(/\s+/g, " ").slice(0, 80);
        await request(`/api/sessions/${previous.id}`, "PATCH", { title });
        previous.title = title;
        const current = state.sessions.find(({ id }) => id === previous.id);
        if (current) current.title = title;
        renderSessions();
        if (visible()) updateRoute();
      }
      const runPath = regenerating ? `/api/sessions/${previous.id}/regenerate` : "/api/run";
      await stream(runPath, {
        clientRequestId: requestId, prompt: expanded, session: previous?.id, projectId, continueSession, runtime, runtimeSelection,
        ...(attachments.length ? { attachments } : {}),
        ...(reasoning ? { reasoning, persistReasoning: !deps.effort.error } : {}),
        ...(regenerating ? { eventIndex: regenerateAt } : {}),
        permissionPreset: permission,
        ...(confirmFullAccess ? { confirmFullAccess: true } : {}),
        options,
      }, followHelpers(view, ({ type, data, at }) => {
        if (!keepsRetry.has(type)) clearRetry(view);
        if (type === "agent_delta" || type === "agent_event" || type === "agent_status") {
          if (view.activity.receive(type, data, at) && visible()) deps.workbench.activity.progress(view.activity.agents);
        }
        if (["agent_started", "agent_finished", "tool_end", "runtime_activity", "message"].includes(type)
            && view.activity.receive(type, data, at) && visible()) deps.workbench.activity.sync(view.sessionId, view.activity, true);
        if (["agent_started", "agent_finished", "agent_status", "agent_event", "agent_delta"].includes(type)) {
          view.updateHelper(view.activity.agents.get(data.id));
          if (type === "agent_started" || type === "agent_finished") renderSessions();
        }
        if (type === "started") {
          deps.announceResponse(view, "Response started");
          const model = data.model;
          const profile = deps.profiles().find(item => item.id === model?.provider);
          Object.assign(view, {
            steer: false, canPause: Boolean(data.canPause), pauseRequested: false, paused: null, loopGuard: false,
            turn: 0, maxTurns: 0, autoContinued: 0, autoContinueLimit: 0, recoveryNote: "",
            runModelLabel: typeof model === "string" ? model : model?.model ? desktopModelName(profile, model.model)
              : model?.label || modelLabel,
            runReasoning: data.reasoning ?? null, startedAt: Date.now(),
          });
          timing.textContent = "";
          timing.title = "";
          runStartedAt = at ?? view.startedAt;
          lastRunTiming = undefined;
          clearInterval(runTick);
          runTick = setInterval(() => {
            timing.textContent = formatDuration(Date.now() - runStartedAt);
            showHelperStatus(view);
            if (visible() && $("run-elapsed")) $("run-elapsed").textContent = formatDuration(Date.now() - view.startedAt);
          }, 1000);
          runs.delete(requestId);
          view.id = data.id;
          view.sessionId = data.sessionId ?? view.sessionId;
          view.projectId = data.projectId ?? projectId;
          view.kind = data.kind ?? "chat";
          runs.set(data.id, view);
          void restoreRuns();
          guidance.start(data.id, data.guidance ? data.guidance.mode : info.steeringMode);
          if (data.browser?.available === false && data.browser.reason?.includes("Another conversation")) view.info = data.browser.reason;
          if (visible()) {
            renderRunNote();
            deps.workbench.browserRun?.(data.browser);
          }
          if (data.handoff) {
            view.info = "Handing off from " + runtimeNames[data.handoff.from] + " to " + runtimeNames[data.handoff.to] + "…";
            if (visible()) renderRunNote();
          }
          status.textContent = data.handoff ? view.info : data.command ? `Running /${data.command.name}…`
            : info.session === "vendor" ? `Opening ${info.label}…`
            : regenerating ? "Regenerating…" : "Starting…";
          renderSessions();
          projectControls();
        } else if (type === "command_result") {
          optimistic?.remove();
          sent = true;
          if (data.settings && view.session) view.session.settings = { ...view.session.settings, ...data.settings };
          if (!visible()) return;
          if (data.session) {
            view.session = data.session;
            view.sessionId = data.session.id;
            state.session = data.session;
            state.permissionConfirmedFullAccess = false;
            inheritDraft();
            updateRoute();
            $("chat-actions").hidden = state.view !== "chat";
            void loadCommands();
          }
          if (data.settings) renderModel();
          if (data.exportSessionId) void downloadSession(data.exportSessionId);
          if (data.name === "mcp") {
            ++deps.catalogRequest;
            deps.showMcpCatalog(Boolean(data.catalog), data.catalog);
            show("mcp");
          }
          if (data.name === "plugins") show("plugins");
          if (data.agents) show("agents");
          if (data.name === "model" && data.selection) $("model-picker").open = true;
          if (data.name === "reasoning" && data.modes) {
            $("model-picker").open = true;
            $("reasoning-mode").focus();
          }
          notice(data.message, "info");
        } else if (type === "session") {
          view.sessionId = data;
          guidance.bind(data);
          if (view.session?.id === data) return;
          if (chosenReasoning) deps.effort.drafts.set(data, chosenReasoning);
          view.session = { id: data, projectId, runtime, title: (prompt || attachments[0]?.name || "New chat").slice(0, 80), events: [],
            settings: {
              ...(permission ? { permissionPreset: permission } : {}),
              ...(info.modelSource === "provider" && options.provider && options.model
                ? { model: { provider: options.provider, model: options.model } } : {}),
              ...(runtimeSelection && info.session === "vendor" ? { runtimeSelection } : {}),
            } };
          state.draftModel = null;
          inheritDraft();
          if (projectId === activeProject()?.id && !state.sessions.some(item => item.id === data))
            state.sessions.unshift({ id: data, title: view.session.title, updatedAt: Date.now() });
          if (!visible()) { renderSessions(); syncControls(); return; }
          state.session = view.session;
          state.permissionConfirmedFullAccess = false;
          renderSessions();
          updateRoute();
          $("chat-actions").hidden = state.view !== "chat";
          syncControls(); // the new chat's run-safe actions become available
        } else if (type === "turn_start") {
          if (data.turnId) turns.begin(data.turnId, data.cause);
          view.liveModel = null;
          if (visible()) state.liveModel = null;
        } else if (type === "guidance") {
          guidance.event(data);
        } else if (type === "model_usage") {
          view.liveModel = data;
          turns.model(turns.resolve(data.turnId), deps.modelIdentity(null, data));
          if (visible()) { state.liveModel = data; renderModel(); }
        } else if (type === "run_status") {
          if (data.phase === "tool_args") {
            const label = toolArgsLabel(data);
            status.textContent = label;
            status.dataset.state = "active";
            const elapsed = Number.isFinite(data.elapsedMs) && data.elapsedMs >= 1000
              ? ` · ${Math.floor(data.elapsedMs / 1000)}s` : "";
            showThinking(activePending(), label + elapsed, label);
          } else if (data.phase === "retry") {
            startRetry(view, requestRetry(data), label => showThinking(activePending(), label));
          } else if (data.phase === "request") {
            showThinking(activePending());
            status.textContent = data.attempt > 1
              ? `Retry ${data.attempt - 1}/${data.maxAttempts - 1} · requesting again…`
              : "Waiting for the model…";
            status.dataset.state = "active";
          }
        } else if (type === "steer_ready") {
          view.steer = info.steering && guidance.mode !== null;
          projectControls();
        } else if (type === "steer_closed") {
          view.steer = false;
          projectControls();
        } else if (type === "runtime_activity") {
          // Modern runtimes identify individual calls, including concurrent commands.
          // Older producers only supply a name, so pair their events in order.
          const key = runtimeKey(data.turnId, data.id, data.name);
          const queue = liveActivities.get(key) ?? [];
          const terminal = data.status === "failed" || data.status === "stopped";
          const display = data.display && terminal
            ? { ...data.display, status: data.status, error: data.display.error || data.error } : data.display;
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
        } else if (type === "message_start") {
          status.textContent = "Waiting for the model…";
          showThinking(pendingEntry(data.responseId, data.turnId));
        } else if (type === "message_reasoning") {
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
        } else if (type === "message_delta") {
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
        } else if (type === "delta") {
          // Legacy text stream: consume it only when no identified message stream is active.
          if (pending.size <= (pending.has("delta") ? 1 : 0)) {
            const entry = pendingEntry("delta");
            entry.text += data;
            showAnswer(entry);
            scheduleRender();
          }
        } else if (type === "message") {
          if (data.role === "system" && data.runtimeHandoff) {
            turns.divider(deps.runtimeDivider(data, info.label, { runtimeSelection, reasoning }));
            view.info = "";
            if (visible()) renderRunNote();
          } else if (data.role === "user") {
            if (!data.guidance?.id && !data.background) {
              optimistic?.remove();
              sent = true;
            }
            if (data.guidance?.id) guidance.delivered(data.guidance.id);
            const scroll = $("scroll");
            const follow = visible() && deps.followingChat(scroll);
            deps.appendUser(turns, data, view.session, view.activity);
            deps.turnRail.sync();
            if (follow) scroll.scrollTop = scroll.scrollHeight;
            status.textContent = "Waiting for the model…";
          } else if (data.role === "tool") {
            const turn = turns.resolve(data.turnId);
            if (info.session === "vendor") {
              if (!runtimeRows.length && data.activities?.length) deps.appendSavedActivities(data, preview ?? turns.assistant(turn, runtime), turn, view.activity);
              else if (data.display || !runtimeRows.length) append(deps.runtimeActivity(data, view.activity), turn);
              else if (data.id) {
                for (const row of runtimeRows.splice(0)) row.dataset.activityKey = deps.activityKey(data);
              }
            } else {
              const tool = getTool({ id: data.toolCallId, name: data.name ?? data.display?.title }, turn);
              deps.includePlugin(turn, { ...tool.call, display: data.display }, tool.row.closest(".tool-group"));
              if (!tool.finished || data.display) deps.finishTool(tool, data.content, data.changes, data.display);
              else deps.workbench.artifact(tool.row, data.changes);
              const warning = deps.storageNotice(data);
              if (warning) append(warning, turn);
            }
            status.textContent = "Waiting for the model…";
          } else {
            const entry = pending.get(data.responseId) ?? pending.get("delta");
            const turn = entry?.turn ?? turns.resolve(data.turnId);
            turns.model(turn, deps.modelIdentity(data, view.liveModel));
            const node = deps.messageNode(data, view.session);
            if (entry) {
              const open = deps.reasoningState(entry.details);
              pending.delete(data.responseId);
              pending.delete("delta");
              keepFollowing(() => {
                if (node) deps.restoreRawCards(node, deps.rawCardIndexes(entry.stage));
                entry.details?.closest(".tool-group")?.classList.remove("pending");
                const details = node?.querySelector(":scope > .reasoning");
                deps.placeResponse(responseBlock(turn), node, entry);
                deps.restoreReasoning(details, open);
              });
            } else keepFollowing(() => deps.placeResponse(responseBlock(turn), node));
            if (data.content?.trim()) keepFollowing(() => settleActivity(liveGroup));
            else if (liveGroup?.dataset.startedAt) startActivity(liveGroup, "Working…");
            for (const call of data.toolCalls ?? []) getTool(call, turn, true);
          }
        } else if (type === "tool_start") {
          activePending()?.stage.querySelector(".thinking")?.remove();
          const tool = getTool(data, turns.resolve(data.turnId), true);
          deps.includePlugin(tool.turn, { ...tool.call, ...data }, tool.row.closest(".tool-group"));
          if (data.display) tool.update(data.display);
          else {
            tool.describe(data.args);
            tool.set("Running");
          }
          status.textContent = deps.toolPhase(data.name);
        } else if (type === "tool_end" || type === "tool_error") {
          const tool = getTool({ id: data.id, name: data.tool }, turns.resolve(data.turnId));
          deps.finishTool(tool, type === "tool_end" ? data.result : { error: data.error || "Tool failed", details: data.details }, undefined, data.display);
          status.textContent = type === "tool_error" ? "Tool failed · continuing…" : "Reading the tool result…";
        } else if (type === "approval") {
          if ((data.runId && data.runId !== view.id) || view.approvals.has(data.id)) return;
          const subject = data.subagentId ? "Subagent waiting" : "Waiting";
          status.textContent = subject + (["input", "elicitation"].includes(data.kind) ? " for input" : " for approval");
          status.dataset.state = "approval";
          const tool = data.callId ? toolCalls.get(data.callId) : undefined;
          if (tool) tool.set("Waiting for approval");
          else if (liveGroup?.dataset.startedAt) startActivity(liveGroup, status.textContent);
          const panel = deps.approve(data, view, clearApproval);
          // The panel shrinks the chat while it is still docked above the composer.
          keepFollowing(() => {
            view.approval.append(panel);
            append(view.approval, tool?.turn ?? turns.resolve(data.turnId));
          });
          void deps.refreshInbox();
          view.approvals.set(data.id, { panel, tool, helper: Boolean(data.subagentId) });
          view.pendingApprovals = view.approvals.size;
          deps.announceResponse(view, status.textContent, true);
          renderSessions();
          syncControls();
          // A newly arrived request must never focus a decision button.
          if (visible()) updateTimers();
        } else if (type === "approval_closed") {
          clearApproval(data.id, data.allow);
          if (data.reason === "expired") report("The approval request expired after five minutes and was denied.");
        } else if (type === "agent_started") {
          state.agents.set(data.id, { ...data, at, session: view.sessionId, events: [] });
          deps.renderAgents();
        } else if (type === "agent_event") {
          const agent = state.agents.get(data.id);
          const { type: kind, data: payload } = data.event;
          if (agent && ["tool_start", "tool_end", "tool_error"].includes(kind)) {
            agent.events.push(`${kind === "tool_start" ? "Running" : kind === "tool_end" ? "Finished" : "Error"} ${payload.name ?? payload.tool}`);
            if (agent.events.length > 40) agent.events.shift();
            deps.renderAgents();
          }
        } else if (type === "agent_delta") {
          const agent = state.agents.get(data.id);
          if (agent) {
            agent.partial = ((agent.partial ?? "") + data.text).slice(-20000);
            const output = document.querySelector(`[data-agent-output="${CSS.escape(data.id)}"]`);
            if (output) {
              output.hidden = false;
              output.textContent = agent.partial;
            }
          }
        } else if (type === "agent_finished") {
          status.textContent = "Reading the subagent’s result…";
          const agent = state.agents.get(data.id);
          state.agents.set(data.id, { ...agent, ...data, done: true });
          deps.renderAgents();
        } else if (type === "artifact" || type === "memory_draft") {
          deps.workbench.docs.event(type, data);
          toolCalls.get(data.toolCallId)?.documentResult(type === "artifact"
            ? { artifactId: data.artifact.id, title: data.artifact.title, action: data.action }
            : { draftId: data.draft.id, title: data.draft.title });
        } else if (type === "log") {
          // Agent runtimes explain here why a mode is off or what they wait for.
          if (info.session === "vendor" && typeof data === "string") {
            view.info = data;
            if (visible()) renderRunNote();
          }
        } else if (type === "turn_progress") {
          view.turn = data.turn;
          if (visible()) renderRunNote();
        } else if (type === "recovery") {
          view.recoveryNote = {
            context_overflow: "Compacted context",
            truncated: "Continuing truncated response",
            provider_backoff: "Retrying provider",
            loop_guard: "Repeated tool errors",
            loop_guard_stop: "Stopping after repeated tool errors",
            steered: "Steering to next step",
          }[data.kind] ?? "";
          if (isBackoff(data)) startRetry(view, backoffRetry(data), label => showThinking(activePending(), label));
          if (visible()) renderRunNote();
        } else if (type === "turn_limit") {
          view.maxTurns = data.maxTurns ?? 0;
          view.autoContinued = data.autoContinued ?? 0;
          view.autoContinueLimit = data.autoContinueLimit ?? 0;
          if (data.action === "continued") {
            view.info = "Continued automatically (" + data.autoContinued + "/" + data.autoContinueLimit + ")";
          }
          if (visible()) renderRunNote();
        } else if (type === "run_paused") {
          view.paused = { turns: data.turns ?? view.turn, skippedToolCalls: data.skippedToolCalls ?? 0 };
          view.pauseRequested = false;
          if (visible()) renderRunNote();
        } else if (type === "result") {
          lastStopReason = data.stopReason;
          if (lastStopReason === "paused") view.paused ??= { turns: data.turns ?? view.turn, skippedToolCalls: 0 };
          view.loopGuard = lastStopReason === "loop-guard";
          lastRunTiming = { durationMs: data.durationMs, firstTokenMs: data.firstTokenMs };
          view.limit = resultLimit(data, runtime);
          if (visible()) renderRunNote();
        } else if (type === "error") {
          runFailed = true;
          if (!view.limit) report(runtimeError(runtime, typeof data === "string" ? data : pretty(data)));
        } else if (type === "variant_committed") {
          variantCommitted = true;
        } else if (type === "context") {
          if (data.kind === "rules_activated" && Array.isArray(data.rules)) {
            status.textContent = `${data.rules.length} context rules activated`;
          } else if (data.kind === "compaction" && Number.isInteger(data.dropped)) {
            status.textContent = `Context compacted · ${data.dropped} messages excluded`;
          }
        } else if (type === "finished") {
          view.finished = finished = true;
          stopped = data.stopped || lastStopReason === "aborted";
          if (stopped) {
            view.paused = null;
            view.loopGuard = false;
          } else if (data.paused || lastStopReason === "paused") {
            view.paused ??= { turns: view.turn, skippedToolCalls: 0 };
          }
          view.pauseRequested = false;
          view.completed = !stopped && !runFailed && data.code === 0 && lastStopReason !== "failed";
          view.steer = false;
          clearInterval(runTick);
          clearPending();
          status.textContent = stopped ? "Cancelled"
            : view.paused ? "Paused safely" : view.loopGuard ? "Repeated tool errors"
            : view.limit?.kind === "context" ? "Context limit reached"
            : view.limit?.kind === "turns" || lastStopReason === "max-turns" ? "Turn limit reached"
            : view.limit?.kind === "output" || lastStopReason === "truncated" ? "Response truncated"
            : runFailed || data.code !== 0 || lastStopReason === "failed" ? "Run failed" : "Completed";
          deps.announceResponse(view, status.textContent === "Completed" ? "Response complete" : status.textContent);
          // Prefer the loop's measurement; fall back to the client-observed span
          // (which includes request and retry time) when the run failed early.
          const metrics = lastRunTiming ?? (runStartedAt !== undefined ? { durationMs: at - runStartedAt } : undefined);
          if (metrics?.durationMs !== undefined) {
            timing.textContent = formatDuration(metrics.durationMs);
            timing.title = metrics.firstTokenMs !== undefined
              ? `First token after ${formatDuration(metrics.firstTokenMs)}`
              : "Total run time";
          }
        }
      }), view);
      if (!finished) throw new Error("The connection closed before the run ended.");
    } catch (error) {
      clearRetry(view);
      if (["duplicate_request", "session_busy"].includes(error.code) && error.details?.runId) {
        view.recover = error.details.runId;
        status.textContent = "Checking run…";
      } else {
        const message = error.code === "full_access_unconfirmed" ? "Confirm Full Access for the new runtime or choose a restricted preset."
          : error.code === "handoff_unsupported" ? "This command cannot hand off. Switch back or send a new message."
          : error.code === "run_limit" ? "Up to " + (error.details?.limit ?? state.runLimit ?? 3) +
          " conversations can run at once. Stop one or wait." : runtimeError(runtime, error.message);
        report(message);
        view.info = message;
        status.textContent = error.code === "run_limit" ? "Run limit reached" : "Run interrupted";
        deps.announceResponse(view, status.textContent);
      }
    } finally {
      view.steer = false;
      clearInterval(runTick);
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
        for (const tool of queue) if (!tool.finished) tool.set(stopped ? "Stopped" : "Interrupted");
      }
      for (const tool of toolCalls.values()) {
        if (!tool.finished) tool.set(stopped ? "Stopped" : "Interrupted");
      }
      settleActivity(liveGroup);
      if (visible()) { state.run = null; state.steer = false; }
      const previewReasoning = deps.reasoningState([...preview?.querySelectorAll(".reasoning") ?? []].at(-1));
      if (handoff) {
        vendorDrafts.delete(selectionKey);
        handoffs.delete(previous.id);
        if (visible() && !sent) state.catalog = handoff.originalCatalog;
      }
      // Stop and delete: the chat is deleted once this run has ended.
      const deletingRun = Boolean(view.sessionId) && view.sessionId === state.stopDeleting;
      try {
        if (deletingRun) {
          // The delete flow resets the chat when it completes.
        } else if (view.sessionId) {
          view.session = await request(`/api/sessions/${view.sessionId}`);
          if (visible()) {
            state.session = view.session;
            state.permission = view.session.settings?.permissionPreset;
            state.permissionConfirmedFullAccess = false;
          }
          if (visible() && sessionRuntime() && sent) {
            vendorDrafts.delete(vendorKey());
            state.catalog = null;
          }
          if (chosenReasoning && view.session.settings?.reasoning === chosenReasoning) {
            deps.effort.drafts.delete(reasoningKey);
            deps.effort.drafts.delete(view.sessionId);
          }
          // A dropped stream can miss the acknowledgement. Match only new events,
          // never a previous identical prompt or an unrelated guidance message.
          if (!sent && !continueSession && view.session.timeline?.some(item =>
            item.eventIndex >= firstNewEvent && item.role === "user" && !item.guidance && !item.background &&
            (attachments.length ? sameAttachments(item.attachments ?? [], attachments) : item.content === expanded))) {
            optimistic?.remove();
            sent = true;
          }
          if (visible()) {
            const scroll = $("scroll");
            const follow = !regenerating && deps.followingChat(scroll);
            const top = scroll.scrollTop;
            deps.renderMessages(regenerating ? regenerateAt : undefined, variantCommitted ? previewReasoning : undefined, stopped);
            if (follow) scroll.scrollTop = scroll.scrollHeight;
            else if (!regenerating) scroll.scrollTop = top;
          }
        }
        if (visible() && finished && !deletingRun) await deps.threads.shown();
        if (!deletingRun) await refreshSessions();
        if (!deletingRun && deps.onboardingState() && !deps.onboardingDetectedSet().has("first-message") && !deps.onboardingUi.pending) {
          void deps.syncOnboarding().catch(error => notice(error.message));
        }
        if (state.view === "agents") await deps.refreshAgents();
      } catch (error) { report(error.message); }
      if (sent || view.completed || view.recover) {
        for (const file of attachments) unsentPastes.delete(file.path);
      }
      runs.delete(view.id ?? requestId);
      discardUnusedPastes();
      view.running = view.reconnecting = false;
      if (visible()) renderHelperStrip([]);
      if (!view.recover) void restoreRuns();
      view.stopping = false;
      if (visible()) state.run = null;
      if (finished) view.info = "";
      if (view.sessionId && !deletingRun && !view.recover) outcomes.set(view.sessionId, {
        paused: view.paused, loopGuard: view.loopGuard,
        status: status.textContent, limit: view.limit, error: view.error, info: view.info, timing: timing.textContent,
      });
      guidance.end(stopped);
      optimistic?.remove();
      if (!sent && !continueSession && !view.recover && !deletingRun && !view.completed && (attachments.length || !prompt.startsWith("/"))) {
        const occupied = state.contextDrafts.has(draftKey) || (visible() ? $("prompt").value : state.drafts.has(draftKey));
        if (!stopped || (occupied && draft.context.length)) {
          failedSend(draftKey, requestId, prompt, attachments, view.error || "Delivery could not be confirmed. Check the chat before retrying.", draft);
        }
        if (!occupied && visible()) restorePrompt(draft, false);
        else if (!occupied) {
          state.drafts.set(draftKey, draft.text);
          setContext(draft.context, draftKey);
        }
      }
      if (view.recover) {
        if (visible()) state.busy = false;
        await restoreRuns(visible() ? view.recover : undefined);
        if (visible()) status.textContent = "Already submitted";
      }
      renderSessions();
      if (!visible()) {
        if (view.sessionId && !deletingRun && !view.recover && !view.completed) {
          deps.followUps.failFollowUps(view.sessionId, stopped);
        }
        syncControls();
        return;
      }
      state.liveModel = null;
      renderRunNote();
      preview?.remove();
      if ((sent || continueSession) && !view.completed && !view.recover && !view.limit && !view.paused && !view.loopGuard &&
          !deletingRun && view.sessionId && !view.messages.querySelector(":scope > .turn-notice")) {
        view.messages.append(deps.recoveryNotice(stopped ? "cancelled" : "failed",
          stopped ? "Turn cancelled." : "Check the last result before retrying.", view.error));
      }
      if (partial && !regenerating) append(deps.activity("Partial reply / Interrupted", partial));
      if (partialReasoning && !regenerating) {
        keepFollowing(() => appendReasoning(openActivity(responseBlock(turns.resolve()), el, icon),
          deps.reasoningBlock(partialReasoning, { interrupted: true })));
      }
      state.busy = false;
      $("stop").disabled = false;
      syncControls();
      deps.workbench.refreshReview();
      deps.setEmpty(!$("messages").childElementCount);
      renderModel();
      renderSources();
      void refreshMemory();
      if (view.sessionId && state.session?.id === view.sessionId && !deletingRun && !view.recover) {
        if (view.completed) {
          runFollowUp(view);
        } else {
          deps.followUps.failFollowUps(view.sessionId, stopped);
        }
      }
    }
  }

  function runFollowUp(view, next = deps.queuedFor(view.sessionId)[0]) {
    if (!next || next.starting || next.session !== state.session?.id || next.status !== "queued") return;
    next.starting = true;
    deps.refreshQueueRail();
    void runChat(next.text, false, undefined, false, {
      id: next.id, draft: next.draft,
      commit: () => deps.followUps.commitFollowUp(next.id),
      restore: () => deps.followUps.failFollowUps(view.sessionId, false, "Could not start follow-up"),
    }).finally(() => {
      next.starting = false;
      deps.refreshQueueRail();
    });
  }

  $("stop").onclick = () => stopRun(deps.currentView);
  async function stopRun(view) {
    view.stopping = true;
    renderCockpit();
    if (deps.currentView === view) syncControls();
    try { await request("/api/stop", "POST", { id: view.id }); }
    catch (error) {
      view.stopping = false;
      renderCockpit();
      notice(error.message);
      if (deps.currentView === view) syncControls();
    }
    void restoreRuns();
  }

  return {
    serverNow, helpersOf, renderHelperStrip, stopHelper, restoredStatus, runTitle, focusRun,
    runPhase, updateTimers, updateRunCount, restoreRuns, resultLimit, runCommand, renderRunNote,
    reattachRun, failedSends, sameAttachments, removeFailure, runChat, runFollowUp,
  };
}
