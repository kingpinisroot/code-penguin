import { describeRunEnd, nativeRunEnd, terminalRunEnd, type RunEnd } from "../sessions/run-end.js";
import { dockOf, syncDock } from "./run-cockpit-dock.js";
import { backoffRetry, endNote, isBackoff, keepsRetry, requestRetry, resultLimit } from "./run-cockpit-status.js";
import type { LiveModel, SessionDetail } from "./renderer-types.js";
import type { RunRegistryUi } from "./run-cockpit-registry.js";
import type { RunStatusUi } from "./run-cockpit-status.js";
import type { LiveTranscript } from "./run-cockpit-transcript.js";
import type { CockpitView, LiveRun, RunCockpitDeps, RunEventHandler, RunResultEvent } from "./run-cockpit-types.js";

// Applies the stream of a live run to its view and to the shared state. Whatever belongs to the
// conversation itself goes to the transcript.

export function createRunEvents(
  deps: RunCockpitDeps, runStatus: RunStatusUi, { restoreRuns }: RunRegistryUi, run: LiveRun, transcript: LiveTranscript,
): RunEventHandler {
  const {
    $, state, runs, notice, pretty, show, updateRoute, activeProject, runtimeNames, desktopModelName, formatDuration, toolArgsLabel,
    runtimeError, renderSessions, renderModel, syncControls, loadCommands, downloadSession,
  } = deps;
  const { startRetry, clearRetry, showHelperStatus, renderRunNote } = runStatus;
  const { toolCalls, clearApproval, showThinking, activePending, clearPending } = transcript;
  const {
    view, visible, requestId, projectId, runtime, info, prompt, attachments, options, permission, runtimeSelection, chosenReasoning,
    modelLabel, regenerating, optimistic, inheritDraft,
  } = run;
  const { turns, guidance, timing, status } = view;
  const report = (text: string) => deps.runNotice(view, text);
  let lastStopReason: string | undefined;
  let runFailed = false;
  let lastRunTiming: Pick<RunResultEvent, "durationMs" | "firstTokenMs"> | undefined;
  let runStartedAt: number | undefined;

  function projectControls() {
    if (visible()) {
      state.run = view.id;
      state.steer = view.steer;
      state.liveModel = view.liveModel as LiveModel | null;
    }
    syncControls();
  }

  return ({ type, data, at }) => {
    if (!keepsRetry.has(type)) clearRetry(view);
    if (type === "agent_delta" || type === "agent_event" || type === "agent_status") {
      if (view.activity.receive(type, data, at) && visible()) deps.workbench.activity.progress(view.activity.agents);
    }
    if (["agent_started", "agent_finished", "tool_end", "runtime_activity", "message"].includes(type)
        && view.activity.receive(type, data, at) && visible()) deps.workbench.activity.sync(view.sessionId, view.activity, true);
    if (["agent_started", "agent_finished", "agent_status", "agent_event", "agent_delta"].includes(type)) {
      view.updateHelper!(view.activity.agents.get((data as { id: string }).id));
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
        runReasoning: data.reasoning ?? null, runPolicy: data.policy ?? null, runtime, startedAt: data.startedAt ?? Date.now(),
      } satisfies Partial<CockpitView>);
      timing.textContent = "";
      timing.title = "";
      runStartedAt = at ?? view.startedAt;
      lastRunTiming = undefined;
      clearInterval(run.tick);
      run.tick = setInterval(() => {
        timing.textContent = formatDuration(Date.now() - runStartedAt!);
        showHelperStatus(view);
        if (visible() && $("run-elapsed")) $("run-elapsed").textContent = formatDuration(Date.now() - view.startedAt!);
      }, 1000);
      runs.delete(requestId);
      view.id = data.id;
      view.sessionId = data.sessionId ?? view.sessionId;
      view.projectId = data.projectId ?? projectId;
      view.kind = data.kind ?? "chat";
      dockOf(view).bindRun(data.id);
      syncDock(view);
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
      status.textContent = data.handoff ? view.info! : data.command ? `Running /${data.command.name}…`
        : info.session === "vendor" ? `Opening ${info.label}…`
        : regenerating ? "Regenerating…" : "Starting…";
      renderSessions();
      projectControls();
    } else if (type === "command_result") {
      optimistic?.remove();
      run.sent = true;
      if (data.settings && view.session) view.session.settings = { ...view.session.settings, ...data.settings };
      if (!visible()) return;
      if (data.session) {
        // Only a stub until the full chat is loaded at the end of the run.
        view.session = data.session as SessionDetail;
        view.sessionId = data.session.id;
        state.session = data.session as SessionDetail;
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
      if (data.name === "model" && data.selection) $<HTMLDetailsElement>("model-picker").open = true;
      if (data.name === "reasoning" && data.modes) {
        $<HTMLDetailsElement>("model-picker").open = true;
        $("reasoning-mode").focus();
      }
      notice(data.message, "info");
    } else if (type === "session") {
      view.sessionId = data;
      dockOf(view).bindSession(data);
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
        const elapsed = Number.isFinite(data.elapsedMs) && data.elapsedMs! >= 1000
          ? ` · ${Math.floor(data.elapsedMs! / 1000)}s` : "";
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
    } else if (type === "runtime_activity") transcript.runtimeActivity(data);
    else if (type === "message_start") transcript.startMessage(data);
    else if (type === "message_reasoning") transcript.streamReasoning(data);
    else if (type === "message_delta") transcript.streamAnswer(data);
    else if (type === "delta") transcript.streamLegacyAnswer(data);
    else if (type === "message") transcript.commitMessage(data);
    else if (type === "tool_start") transcript.startTool(data);
    else if (type === "tool_end" || type === "tool_error") {
      transcript.endTool(data, type === "tool_end" ? data.result : { error: data.error || "Tool failed", details: data.details });
      status.textContent = type === "tool_error" ? "Tool failed · continuing…" : "Reading the tool result…";
    } else if (type === "approval") {
      dockOf(view).open(data);
      transcript.askApproval(data);
    } else if (type === "approval_closed") {
      // First, because the event says more about the outcome than the card that is removed.
      dockOf(view).close(data);
      clearApproval(data.id, data.allow);
      if (data.reason === "expired") report("The approval request expired after five minutes and was denied.");
    } else if (type === "agent_started") {
      state.agents.set(data.id, { ...data, at, session: view.sessionId, events: [] });
      deps.renderAgents();
    } else if (type === "agent_event") {
      const agent = state.agents.get(data.id);
      const { type: kind, data: payload } = data.event;
      if (agent && ["tool_start", "tool_end", "tool_error"].includes(kind)) {
        agent.events!.push(`${kind === "tool_start" ? "Running" : kind === "tool_end" ? "Finished" : "Error"} ${payload.name ?? payload.tool}`);
        if (agent.events!.length > 40) agent.events!.shift();
        deps.renderAgents();
      }
    } else if (type === "agent_delta") {
      const agent = state.agents.get(data.id);
      if (agent) {
        agent.partial = ((agent.partial ?? "") + data.text).slice(-20000);
        const output = document.querySelector<HTMLElement>(`[data-agent-output="${CSS.escape(data.id)}"]`);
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
    } else if (type === "session_title") {
      if (data.sessionId && data.title && view.session?.id === data.sessionId && !view.session.renamed && view.session.titleSource !== "user") {
        view.session.title = data.title;
        view.session.titleSource = data.titleSource;
        if (state.session?.id === data.sessionId) {
          state.session.title = data.title;
          state.session.titleSource = data.titleSource;
        }
        const entry = state.sessions.find(({ id }) => id === data.sessionId);
        if (entry && entry.titleSource !== "user") {
          entry.title = data.title;
          entry.titleSource = data.titleSource;
        }
        renderSessions();
        if (visible()) updateRoute();
      }
    } else if (type === "log") {
      // Agent runtimes explain here why a mode is off or what they wait for.
      if (info.session === "vendor" && typeof data === "string") {
        view.info = data;
        if (visible()) renderRunNote();
      }
    } else if (type === "warning") {
      if (typeof data === "string" && data) {
        view.info = data;
        if (visible()) {
          notice(data, "warning");
          renderRunNote();
        }
      }
    } else if (type === "turn_progress") {
      view.turn = data.turn;
      if (visible()) renderRunNote();
    } else if (type === "recovery") {
      view.recoveryNote = ({
        context_overflow: "Compacted context",
        truncated: "Continuing truncated response",
        provider_backoff: "Retrying provider",
        loop_guard: "Repeated tool errors",
        loop_guard_stop: "Stopping after repeated tool errors",
        steered: "Steering to next step",
      } as Record<string, string | undefined>)[data.kind] ?? "";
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
      run.variantCommitted = true;
    } else if (type === "context") {
      if (data.kind === "rules_activated" && Array.isArray(data.rules)) {
        status.textContent = `${data.rules.length} context rules activated`;
      } else if (data.kind === "compaction" && Number.isInteger(data.dropped)) {
        status.textContent = `Context compacted · ${data.dropped} messages excluded`;
      }
    } else if (type === "finished") {
      view.finished = run.finished = true;
      const stopped = run.stopped = data.stopped || lastStopReason === "aborted";
      // The server sends the recorded end of a failed run. The other ends follow from the fields.
      const end: RunEnd = view.end = data.end ?? (view.loopGuard && !stopped ? nativeRunEnd({ stopReason: lastStopReason }) : terminalRunEnd({
        state: stopped ? "cancelled" : runFailed || data.code !== 0 || lastStopReason === "failed" ? "failed" : "completed",
        limit: view.limit ?? undefined, error: view.error,
        ...(data.paused || view.paused ? { stopReason: "paused" } : {}),
      }));
      const { paused, limit, loopGuard } = endNote(end, runtime);
      Object.assign(view, { limit, loopGuard, paused: paused && (view.paused ?? { ...paused, turns: paused.turns ?? view.turn }) });
      dockOf(view).endRun();
      syncDock(view);
      view.pauseRequested = false;
      view.completed = end.state === "completed" || end.state === "paused";
      view.steer = false;
      clearInterval(run.tick);
      clearPending();
      status.textContent = describeRunEnd(end).status;
      deps.announceResponse(view, end.state === "completed" ? "Response complete" : status.textContent);
      // Prefer the loop's measurement; fall back to the client-observed span
      // (which includes request and retry time) when the run failed early.
      const metrics: typeof lastRunTiming = lastRunTiming ?? (runStartedAt !== undefined ? { durationMs: at! - runStartedAt } : undefined);
      if (metrics?.durationMs !== undefined) {
        timing.textContent = formatDuration(metrics.durationMs);
        timing.title = metrics.firstTokenMs !== undefined
          ? `First token after ${formatDuration(metrics.firstTokenMs)}`
          : "Total run time";
      }
    }
  };
}
