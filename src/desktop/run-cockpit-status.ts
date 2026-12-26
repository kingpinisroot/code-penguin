import type { ProviderStatus } from "../llm/provider.js";
import { describeRunEnd, nativeRunLimit, type RunEnd } from "../sessions/run-end.js";
import { formatClock, type HelperAgent } from "./chat-activity.js";
import { dockOf, syncDock } from "./run-cockpit-dock.js";
import { syncSandboxChip } from "./sandbox-chip-ui.js";
import type { RuntimeId, StreamListener } from "./renderer-types.js";
import type {
  CockpitLimit, CockpitView, PausedRun, RecoveryEvent, RetryCountdown, RunApiError, RunCockpitDeps, RunEventHandler, RunResultEvent, RunState,
  RunStreamEvent,
} from "./run-cockpit-types.js";

// What a run is doing right now: provider retries, working subagents, its phase and timers, and
// the note above the composer that pauses, resumes or explains it.

interface RetryNotice {
  retry?: number;
  retries?: number;
  delayMs?: number;
  nextRetryAt?: number;
  backoff?: boolean;
}

// Helper output and queued guidance arrive while the provider wait goes on.
export const keepsRetry = new Set(["agent_delta", "agent_event", "agent_status", "guidance", "ping"]);
export const backgroundWait = "Waiting for background tasks";

// A live chat knows its working subagents from its own stream. A reattached one
// gets the same states from the run list every two seconds.
export const liveHelpers = (run: RunState) => (run.subagents ?? []).map(({ status, ...agent }): HelperAgent => ({ ...agent, state: status, status: "running" }));
export const helpersOf = (view: CockpitView): HelperAgent[] => !view.running || view.finished ? []
  : view.restored ? view.helpers ?? [] : [...view.activity.agents.values()].filter(agent => agent.status === "running");

// A request retry reports the attempt that failed, out of all attempts. A run
// recovery already counts its own retries.
export const requestRetry = (data: ProviderStatus): RetryNotice => ({ retry: data.attempt, retries: data.maxAttempts - 1,
  delayMs: data.delayMs, nextRetryAt: data.nextRetryAt });
export const backoffRetry = (data: RecoveryEvent): RetryNotice => ({ retry: data.attempt, retries: data.maxAttempts,
  delayMs: data.delayMs, nextRetryAt: data.nextRetryAt, backoff: true });
export const isBackoff = (data: RecoveryEvent) => data.kind === "provider_backoff" && (Number.isFinite(data.nextRetryAt) || Number.isFinite(data.delayMs));

export function resultLimit(result: RunResultEvent, runtime: RuntimeId): CockpitLimit | null {
  if (result.limit) return { ...result.limit, runtime };
  if (result.stopReason === "max-turns" && runtime !== "penguin") return { kind: "turns", source: "provider", continuable: true, runtime };
  const limit = nativeRunLimit(result);
  return limit ? { ...limit, runtime } : null;
}

export const limitText = (limit: CockpitLimit, runtimeNames: Record<string, string>) =>
  describeRunEnd({ state: "failed", reason: limit.kind, limit }, { external: limit.runtime !== "penguin", label: runtimeNames[limit.runtime ?? ""] }).text;

/** What the note above the composer tells about the end of a run. */
export const endNote = (end: RunEnd | undefined, runtime: RuntimeId) => ({
  limit: end?.limit ? { ...end.limit, runtime } : null,
  paused: end?.state === "paused" ? { turns: end.turns, skippedToolCalls: 0 } : null,
  loopGuard: end?.reason === "loop-guard",
}) satisfies Partial<CockpitView>;

export type RunStatusUi = ReturnType<typeof mountRunStatus>;

export function mountRunStatus(deps: RunCockpitDeps, runCommand: (text: string) => void) {
  const {
    $, el, button, icon, request, notice, state, helperStatus, helperState, helperActivity, formatDuration, updateActivityTimers,
    formatModelName, focusComposer, syncReasoningControls, syncDraft, runtimeInfo, activeRuntime, newChat,
  } = deps;

  // ---- Provider retries -------------------------------------------------------
  // Provider retries count down to the server's own retry time. `show` mirrors the
  // text in the conversation; without arguments it restores the default label.
  function startRetry(view: CockpitView, { retry, retries, delayMs, nextRetryAt, backoff = false }: RetryNotice,
    show: RetryCountdown["show"] = () => {}) {
    clearRetry(view);
    const delay = Number.isFinite(delayMs) ? Math.max(0, delayMs!) : undefined;
    // A replayed event may be in the past. Never wait longer than the server does.
    const wait = Number.isFinite(nextRetryAt)
      ? Math.min(Math.max(0, nextRetryAt! - Date.now() - deps.clockOffset), delay ?? Infinity) : delay ?? 0;
    const until = Date.now() + wait;
    const label = "Retry " + (retry ?? 1) + (retries! > 0 ? "/" + retries : "");
    const countdown: RetryCountdown = view.retry = { text: "", timer: undefined, backoff, show };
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

  function clearRetry(view: CockpitView) {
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

  // ---- Working subagents ------------------------------------------------------
  const serverNow = () => Date.now() + deps.clockOffset;

  /** The run status names the working subagents for as long as there are any, never the call that started them. */
  function showHelperStatus(view: CockpitView) {
    const helpers = helpersOf(view);
    const leadWaits = [...view.approvals.values()].some(entry => !entry.helper);
    if ((helpers.length || view.waitingBackground) && !view.stopping && !view.retry && !leadWaits) {
      const text = view.waitingBackground && !helpers.some(agent => agent.state === "waiting_approval")
        ? backgroundWait : helperStatus(helpers, serverNow());
      if (view.status.textContent !== text) view.status.textContent = text;
    }
    if (view === deps.currentView) renderHelperStrip(helpers);
  }

  const followHelpers = (view: CockpitView, handle: RunEventHandler) => ((event: RunStreamEvent) => {
    if (event.type === "background" || event.type === "started" || event.type === "message" && event.data.role === "user") {
      view.waitingBackground = event.type === "background" && event.data.action === "waiting";
      if (!view.waitingBackground && view.status.textContent === backgroundWait) view.status.textContent = "Waiting for the model…";
    }
    handle(event);
    showHelperStatus(view);
  }) as StreamListener;

  // Rows are updated in place, so a click or the focus never lands on a replaced button.
  function renderHelperStrip(helpers: HelperAgent[]) {
    // Registry-only runs have no live transcript to host the stop controls.
    const strip = $("subagent-strip");
    if (!deps.currentView.restored) helpers = [];
    const rows = new Map(([...strip.children] as HTMLElement[]).map((row): [string | undefined, HTMLElement] => [row.dataset.id, row]));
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
      const status = row.querySelector("span")!;
      if (status.textContent !== label) status.textContent = label;
      row.dataset.state = agent.state ?? "running";
      const stop = row.lastElementChild as HTMLButtonElement;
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

  async function stopHelper(subagentId: string) {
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
      if (["subagent_ended", "run_ended"].includes((error as RunApiError).code!)) return;
      agent.state = before;
      view.updateHelper?.(agent);
      showHelperStatus(view);
      notice((error as RunApiError).message);
    }
  }

  function restoredStatus(view: CockpitView) {
    const helpers = helpersOf(view);
    view.status.textContent = view.reconnecting ? "Reconnecting…"
      : view.pendingApprovals ? helpers.some(({ state }) => state === "waiting_approval") ? "Subagent waiting for approval" : "Waiting for approval"
      : view.stopping ? "Stopping…" : view.retry?.text ? view.retry.text
      : view.phase === backgroundWait ? backgroundWait : helperStatus(helpers, serverNow()) || view.phase || "Running…";
    if (view === deps.currentView) renderHelperStrip(helpers);
    view.info = view.pendingApprovals ? "Approval details in the inbox." : "";
    if (view === deps.currentView) renderRunNote();
  }

  function runPhase(run: RunState) {
    return run.stopRequested ? "Stopping…" : run.pauseRequested ? "Pausing…"
      : run.phase === "delegating" && run.phaseDetail === backgroundWait ? backgroundWait
      : run.phase !== "approval" && run.subagents?.length ? helperStatus(liveHelpers(run), serverNow())
      : [formatModelName(run.phase || "running"), run.phaseDetail].filter(Boolean).join(" · ");
  }

  function updateTimers() {
    const now = Date.now() + deps.clockOffset;
    for (const timer of document.querySelectorAll<HTMLElement>(".run-duration")) {
      timer.textContent = formatDuration(Math.max(0, now - Number(timer.dataset.startedAt)));
    }
    for (const timer of document.querySelectorAll<HTMLElement>(".session-elapsed[data-started-at]")) {
      timer.textContent = formatClock(now - Number(timer.dataset.startedAt));
    }
    for (const timer of document.querySelectorAll<HTMLElement>(".tool-elapsed[data-started-at]")) {
      timer.textContent = formatDuration(Math.max(0, Date.now() - Number(timer.dataset.startedAt)));
    }
    updateActivityTimers(document);
    deps.workbench.activity.tick();
    for (const timer of document.querySelectorAll<HTMLElement>(".approval-countdown")) {
      const seconds = Math.max(0, Math.ceil((Number(timer.dataset.expiresAt) - now) / 1000));
      timer.style.setProperty("--time-left", String(Math.min(1, seconds * 1000 / Number(timer.dataset.duration))));
      if (seconds) {
        timer.textContent = "Auto-deny in " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
      } else if (timer.textContent !== "Expired") {
        const panel = timer.closest("form")!;
        const actions = panel.querySelector(".row-actions")!;
        const focused = document.activeElement!;
        if (!focused.matches(".inbox-jump") && focused.closest(".row-actions, .secret-field")?.closest("form") === panel) {
          panel.querySelector<HTMLElement>(".approval-links button, .inbox-jump")?.focus();
        }
        for (const control of actions.querySelectorAll<HTMLButtonElement>("button:not(.inbox-jump)")) control.disabled = true;
        // An expired form cannot be sent, so it keeps no secret.
        for (const field of panel.querySelectorAll(".secret-field")) {
          field.querySelector("input")!.value = "";
          deps.setSecretVisibility(field, false);
          for (const control of field.children as HTMLCollectionOf<HTMLInputElement | HTMLButtonElement>) control.disabled = true;
        }
        timer.textContent = "Expired";
        const owner = deps.runs.get(panel.dataset.runId!);
        if (owner) dockOf(owner).setPhase(panel.dataset.requestId!, "expired");
        panel.querySelector(".approval-error")!.textContent = "This request expired. Ask the agent to try again.";
      }
    }
  }

  // ---- Run note ---------------------------------------------------------------
  async function safePause(view: CockpitView) {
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
      deps.runNotice(view, (error as RunApiError).message);
      if (view === deps.currentView) renderRunNote();
    } finally {
      view.pausePending = false;
    }
  }

  function activeStrip(view: CockpitView) {
    const strip = el("div", undefined, "autonomy-strip");
    const model = view.runModelLabel || $("model-label").textContent;
    const label = [model, view.runReasoning && deps.effortLabel(view.runReasoning)].filter(Boolean).join(" · ");
    const identity = el("strong", label, "run-model");
    identity.title = label;
    strip.append(identity);
    if (view.turn != null) strip.append(el("span", "Turn " + view.turn + (view.maxTurns! > 0 ? "/" + view.maxTurns : "")));
    if (view.autoContinued! > 0) strip.append(el("span", `Auto-continue ${view.autoContinued}/${view.autoContinueLimit}`, "run-pill"));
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

  function pausedStrip(paused: PausedRun, command: (text: string) => void) {
    const form = $<HTMLTemplateElement>("resume-controls").content.firstElementChild!.cloneNode(true) as HTMLFormElement;
    const { turns, skippedToolCalls } = paused;
    const summary: string[] = [];
    if (turns != null) summary.push(turns + (turns === 1 ? " turn" : " turns"));
    if (skippedToolCalls) summary.push(skippedToolCalls + (skippedToolCalls === 1 ? " action skipped" : " actions skipped"));
    form.querySelector(".pause-summary")!.textContent = summary.join(" · ");
    const reasoning = form.querySelector("select")!;
    reasoning.onchange = () => {
      $<HTMLSelectElement>("reasoning-mode").value = reasoning.value;
      $("reasoning-mode").dispatchEvent(new Event("change"));
    };
    const input = form.querySelector("input")!;
    input.value = paused.instruction ?? "";
    input.oninput = () => { paused.instruction = input.value; };
    form.onsubmit = event => {
      event.preventDefault();
      if ($<HTMLButtonElement | null>("resume-run")?.disabled) return;
      command(input.value.trim() || "/continue");
    };
    return form;
  }

  function renderRunNote() {
    const box = $("run-note");
    const { limit, info, running, paused, loopGuard } = deps.currentView;
    // Drawn whenever a chat is opened and whenever a run starts, pauses or ends, so the dock follows from here.
    syncDock(deps.currentView);
    syncSandboxChip(deps.currentView);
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
      box.append(el("span", describeRunEnd({ state: "failed", reason: "loop-guard" }).text),
        button("Continue", () => runCommand("/continue")));
    }
    if (running && deps.currentView.gap) box.append(el("span", "Some live updates were missed. The saved chat will refresh when this run ends."));
    if (info) box.append(el("span", info));
    if (limit) {
      box.append(el("span", limitText(limit, deps.runtimeNames)));
      const skipped = "skippedToolCalls" in limit && limit.skippedToolCalls;
      if (skipped) box.append(el("span", skipped === 1 ? "1 proposed action was not run." : skipped + " proposed actions were not run."));
      if (!running) {
        if (limit.kind === "context") {
          if (runtimeInfo()!.features.commands) box.append(button("Compact", () => runCommand("/compact")));
          if (activeRuntime() === "penguin") box.append(button("Fork", () => deps.threads.manage(state.session!.id, "fork")));
          box.append(button("New chat", () => newChat()));
        } else if (limit.continuable) box.append(button("Continue", () => runCommand("/continue")));
      }
    }
    box.hidden = !box.childElementCount;
    // For the request dock: what kind of note this is, the reason to stop first.
    box.dataset.kind = !running && paused ? "paused" : !running && loopGuard ? "loop-guard" : limit ? "limit" : "running";
  }

  return {
    serverNow, startRetry, clearRetry, showHelperStatus, followHelpers, renderHelperStrip, stopHelper, restoredStatus, runPhase,
    updateTimers, renderRunNote,
  };
}
