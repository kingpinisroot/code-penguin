// PENGUIN: The life of a run: registers it, streams its events, hands the turn to the runtime, cleans up and reports how it
// ended. The request is read in runs-api-request.ts; questions to the user and tools are set up by the modules below this one.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { BROWSER_BUSY_REASON, browserUnavailableReason, type BrowserBindOptions } from "../browser/agent.js";
import { backgroundMarker, GUIDANCE_LIMITS, GuidanceQueue, type GuidanceUpdate } from "../core/guidance.js";
import type { AgentRuntime, RuntimeTerminal, RuntimeTurn } from "../runtime/agent.js";
import { defaultRuntime } from "../runtime/registry.js";
import { createRuntimeSandbox, type SandboxManager } from "../sandbox/manager.js";
import { appendSessionEvent, loadSession, redactSecretsInString, renameSession, runtimeLink, type Session } from "../sessions/index.js";
import { describeRunEnd, runEndFields, terminalRunEnd } from "../sessions/run-end.js";
import type { AgentSource, SourceReference } from "../sources.js";
import { resolveAllowedToolPath } from "../tools/fsutil.js";
import { priceFor } from "../usage/cost.js";
import { ArtifactCapture } from "./artifact-capture.js";
import { prepareHandoff } from "./handoff.js";
import { generateConversationTitle, resolveUtilityTarget } from "./utility-model.js";
import { responseSink } from "./http-core.js";
import { backgroundOutcomes, backgroundResultsMessage, backgroundSource } from "./orchestrator.js";
import { markPastedImagesUsed } from "./pasted-images.js";
import { desktopModelDetails, desktopModelPrice, desktopPrices } from "./providers.js";
import { RequestError } from "./request.js";
import { recordRunUsage, RUN_LIMITS, type RunPhase, type RunSlot } from "./run-registry.js";
import { createRunApprovals, createRunSecrets, redactedLabel } from "./runs-api-interaction.js";
import { planRun } from "./runs-api-request.js";
import { createRunTools, publishArtifact } from "./runs-api-tools.js";
import type { ActiveRun, RunBrowser, RunPlan, RunRouteContext } from "./runs-api-types.js";
import { runRuntimeChat } from "./runtime-chat.js";
import { desktopFallbacks } from "./runtime-plan.js";
import { TurnCheckpointRecorder } from "./workbench.js";

type ChatOptions = Parameters<typeof runRuntimeChat>[0];

/** Turns an external lead gets for background results in one run, so a lead that keeps delegating cannot loop forever. */
const BACKGROUND_WAKE_LIMIT = 8;

function agentSources(project: SourceReference[], attachments: SourceReference[]): AgentSource[] {
  return [
    ...project.map((source) => ({ ...source, id: `project-${source.id}`, scope: "project" as const })),
    ...attachments.map((source) => ({ ...source, id: `attachment-${source.id}`, scope: "conversation" as const })),
  ];
}

// ---- Registration and events ----------------------------------------------------

/** Coarse run phase for the cockpit, from the run's own stream events. */
function trackPhase(slot: RunSlot, type: string, data: unknown): void {
  const item = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
  const name = typeof item.name === "string" ? item.name.slice(0, 120) : null;
  // Read-only `task` helpers can work side by side: when one is done, the run still waits for the others.
  if ((type === "tool_end" || type === "tool_error") && item.tool === "task" && slot.subagents.list().length) return;
  const next: [RunPhase, string | null] | undefined =
    type === "message_start" || type === "message_delta" || type === "delta" ? ["responding", null]
      : type === "message_reasoning" ? ["thinking", null]
        : type === "tool_start" ? ["tool", name]
          : type === "tool_end" || type === "tool_error" || type === "turn_start" ||
            (type === "agent_finished" && !slot.subagents.list().length) ? ["thinking", null]
            : type === "agent_started" ? ["delegating", name]
              : type === "background" && item.action === "waiting" ? ["delegating", "Waiting for background tasks"]
              : type === "result" || type === "finished" ? ["finishing", null]
                : undefined;
  if (next) [slot.phase, slot.phaseDetail] = next;
}

/** Keep the run's view of queued guidance in step with its queue. */
function trackGuidance(slot: RunSlot, update: GuidanceUpdate): void {
  if (update.status === "queued") {
    slot.guidanceItems.set(update.id, { id: update.id, status: "queued", priority: update.priority === "steer" ? "steer" : "queue",
      text: (update.text ?? "").slice(0, 2000), submittedAt: update.at });
  } else slot.guidanceItems.delete(update.id);
}

/**
 * Registers the run: per-conversation (409 session_busy), per-window (429
 * run_limit) and duplicate-submission (409 duplicate_request) checks.
 */
function registerRun(plan: RunPlan, ctx: RunRouteContext): ActiveRun {
  const { isChatRun, projectId, requestedSession, clientRequestId, savedPrefs, config } = plan;
  const slot = ctx.runs.begin({ id: randomUUID(), kind: isChatRun ? "chat" : "tool", projectId,
    sessionId: requestedSession?.id, clientRequestId });
  const knownSecrets: string[] = [];
  const run: ActiveRun = {
    id: slot.id, ctx, plan, slot, signal: slot.abort.signal, knownSecrets,
    // Every event goes through the run's log: it numbers events (`seq`), keeps
    // a bounded copy for clients that reattach after losing this stream, and
    // writes to each attached stream. See GET /api/runs/:id/events.
    send: (type, data, stored) => {
      slot.subagents.track(type, data);
      trackPhase(slot, type, data);
      // Before the event goes out, so a request of this turn already names it.
      if (type === "turn_start") slot.turnId = (data as { turnId: string }).turnId;
      // Per-run token, context and cost figures for GET /api/runs (prices only from user configuration).
      if (type === "model_usage") {
        const providerProfileId = (data as { providerProfileId?: unknown } | undefined)?.providerProfileId;
        const profile = savedPrefs.providers?.find(({ id }) => id === providerProfileId);
        recordRunUsage(slot, data, (provider, model) => desktopModelPrice(profile, model) ?? priceFor(config.cost?.prices, provider, model));
      }
      return slot.events.push(type, data, stored === undefined ? data : stored);
    },
    scrub: (text) => redactSecretsInString([...knownSecrets].filter(Boolean)
      .sort((a, b) => b.length - a.length).reduce((current, secret) => current.replaceAll(secret, "[redacted]"), text)),
    addSecrets: (values) => {
      knownSecrets.push(...values);
      run.orchestrator?.addSecrets(values);
    },
  };
  return run;
}

/**
 * Attaches the response as the run's first client. When the last client is gone, the run
 * waits `detachGraceMs` for one to reattach, then stops.
 */
function attachResponse({ id, ctx, slot }: ActiveRun, response: ServerResponse) {
  const { detachGraceMs } = ctx;
  const { abort, events: log } = slot;
  let streaming = false;
  let detachTimer: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  log.onSubscribers = (count) => {
    if (count > 0) {
      clearTimeout(detachTimer);
      detachTimer = undefined;
      slot.detachedAt = undefined;
      slot.abortAt = undefined;
      return;
    }
    if (log.closed || abort.signal.aborted) return;
    // Before `started` no client knows the run ID, so it cannot reattach.
    if (!streaming || detachGraceMs === 0) { abort.abort(); return; }
    slot.detachedAt = Date.now();
    slot.abortAt = slot.detachedAt + detachGraceMs;
    clearTimeout(detachTimer);
    detachTimer = setTimeout(() => { if (!log.subscribers && !log.closed) abort.abort(); }, detachGraceMs);
    detachTimer.unref?.();
  };
  const sink = responseSink(response);
  log.attach(sink, 0, () => []);
  const onResponseClose = () => log.detach(sink);
  response.on("close", onResponseClose);
  return {
    /** Opens the event stream. From here on an error is an event, no longer a JSON reply. */
    start() {
      response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
      streaming = true;
      // A heartbeat (not numbered, not replayed) lets clients detect a dead stream and reattach.
      heartbeat = setInterval(() => log.broadcast("ping", { id, seq: log.lastSeq }), RUN_LIMITS.pingMs);
      heartbeat.unref?.();
    },
    /** Gives the response back, so the server can answer a refused run with a JSON error. */
    withdraw() {
      log.detach(sink);
      response.off("close", onResponseClose);
    },
    stopTimers() {
      clearInterval(heartbeat);
      clearTimeout(detachTimer);
    },
  };
}

// ---- What the run is given ------------------------------------------------------

/**
 * Only native chat runs may drive the workbench browser. A BrowserPool gives
 * each concurrent run its own slot (BROWSER_BUSY_REASON once every slot
 * belongs to a running conversation); a single browser serves one run at a
 * time, and the first run that receives it keeps it until it ends.
 */
function bindBrowser({ id, ctx, plan, slot }: ActiveRun): RunBrowser {
  const { settings, runs, preview, previewScope, projectState } = ctx;
  const { isChatRun, runtime, requestedSession, projectId, message } = plan;
  let host: RunBrowser["host"];
  const browserBinding = isChatRun && runtime.id === defaultRuntime.id ? settings.browser?.() : undefined;
  let reason = !isChatRun ? "Tool requests do not use the workbench browser."
    : browserUnavailableReason(runtime, Boolean(browserBinding));
  const label = requestedSession?.title || message.prompt;
  const browserOptions: BrowserBindOptions = {
    preview: { urlFor: async (file) => {
      try { return await preview.urlFor(await previewScope(projectId, requestedSession?.id), file); }
      catch (error) {
        if (error instanceof RequestError) throw new Error(error.message);
        throw error;
      }
    } },
    // Screenshots are refused once the window shows another project.
    isCurrent: () => projectState().selectedProjectId === projectId,
  };
  if (browserBinding && !reason) {
    if (browserBinding.concurrent === true) {
      host = browserBinding.bind(id, { ...browserOptions, sessionId: slot.sessionId ?? null, projectId, label });
      if (!host) reason = BROWSER_BUSY_REASON;
    } else if (ctx.browserOwner && runs.get(ctx.browserOwner)) reason = BROWSER_BUSY_REASON;
    else {
      ctx.browserOwner = id;
      host = browserBinding.bind(id, browserOptions);
    }
  }
  return { host, reason, label };
}

/** Native chat runs accept queued guidance; regenerated responses do not. */
function createGuidance({ id, plan, slot, send }: ActiveRun): GuidanceQueue | undefined {
  if (plan.pathname !== "/api/run" || plan.runtime.steeringMode !== "queued") return undefined;
  const guidanceEvent = (update: GuidanceUpdate) => {
    const sessionId = slot.sessionId;
    if (update.status !== "delivered" || update.turn === undefined) return update;
    return { ...update, responseId: `${id}:${update.turn}`,
      ...(sessionId && update.eventIndex !== undefined ? { messageId: `${sessionId}:${update.eventIndex}`, turnId: `${sessionId}:${update.eventIndex}` } : {}) };
  };
  return new GuidanceQueue({
    onUpdate: (update) => {
      trackGuidance(slot, update);
      send("guidance", guidanceEvent(update));
    },
  });
}

/** The `started` event: what runs and what the client can do with it. */
function startedEvent({ id, ctx, plan, slot }: ActiveRun, browser: RunBrowser, guidance: GuidanceQueue | undefined) {
  const { projectId, message, regenerateAt, runtime, handoffFrom } = plan;
  const { permissionPreset, policy, providerTarget, selected, runReasoning, runtimeSelection } = plan.turn;
  return { id, sessionId: slot.sessionId ?? null, projectId: projectId ?? null, kind: slot.kind, startedAt: slot.startedAt,
    command: message.command, regenerateAt, runtime: runtime.id, permissionPreset, policy,
    handoff: handoffFrom ? { from: handoffFrom, to: runtime.id } : null,
    browser: { available: Boolean(browser.host), reason: browser.host ? null : browser.reason },
    guidance: { mode: guidance ? "queued" : runtime.steeringMode === "immediate" ? "immediate" : null,
      maxPending: guidance ? GUIDANCE_LIMITS.pending : undefined },
    canPause: Boolean(slot.canPause),
    model: runtime.id === defaultRuntime.id
      ? providerTarget ? { provider: providerTarget.profileId ?? providerTarget.id, model: providerTarget.model ?? null,
        label: selected?.label ?? null } : selected ? { label: selected.label ?? null } : null
      : runtimeSelection?.model ? { model: runtimeSelection.model } : null,
    reasoning: runtime.id === defaultRuntime.id ? runReasoning?.effective ?? null : runtimeSelection?.effort ?? null,
    // How long the run continues without a stream before it stops (0: never detaches).
    detachGraceMs: ctx.detachGraceMs };
}

/** The runtime, watched for file changes and for documents worth keeping. */
function observeRuntime(run: ActiveRun, sandbox: SandboxManager, runSession: Session | undefined): AgentRuntime {
  const { id, ctx, plan, slot, send, scrub } = run;
  const { isChatRun, runtime, regenerateAt, runWorkspace } = plan;
  // Snapshots of the files each turn changes, for GET /api/sessions/:id/checkpoints. Native chat runs only:
  // external runtimes write files themselves and report no change artifacts.
  let continuedAt = plan.message.continueSession && runSession ? Math.min(regenerateAt ?? Infinity, runSession.events.length) - 1 : -1;
  while (continuedAt >= 0 && (runSession!.events[continuedAt].type !== "user" || runSession!.events[continuedAt].reverted)) continuedAt--;
  const checkpoints = isChatRun && runtime.id === defaultRuntime.id ? new TurnCheckpointRecorder({
    store: ctx.turnCheckpoints, workspace: runWorkspace, isDenied: (file) => sandbox.isToolPathDenied(file), sessionId: () => slot.sessionId,
    turn: continuedAt >= 0 ? { eventIndex: continuedAt, timestamp: runSession!.events[continuedAt].timestamp } : undefined,
    onSaveError: () => send("warning", "Could not save a file restore point for this turn. Earlier restore points remain available."),
  }) : undefined;
  // Substantial documents and code of every chat run are kept as artifacts, whichever runtime wrote them.
  const capture = isChatRun ? new ArtifactCapture({
    runId: id, store: ctx.artifactStore, workspace: runWorkspace, isDenied: (file) => sandbox.isToolPathDenied(file),
    sessionId: () => slot.sessionId, scrub, onArtifact: (action, artifact) => publishArtifact(run, action, artifact, null),
  }) : undefined;
  const observed = checkpoints?.observe(runtime) ?? runtime;
  return capture?.observe(observed) ?? observed;
}

// ---- Turns and outcome ----------------------------------------------------------

/**
 * Ends a run whose lead may not start again for its background results. No turn records this end, so it is saved here:
 * the chat's file still says that the lead's last turn completed.
 */
async function refuseBackgroundTurn({ ctx, scrub }: ActiveRun, sessionId: string, reason: string): Promise<RuntimeTerminal> {
  const error = scrub(`The background results were not delivered. ${reason}`);
  const end = terminalRunEnd({ state: "failed", error });
  try {
    const session = await loadSession({ id: sessionId, penguinHome: ctx.penguinHome });
    // `runtimeState` tells the next message about the runtime's own thread. Its last turn did complete, so nothing is
    // uncertain there and no earlier image has to be sent again.
    await appendSessionEvent(session, { type: "meta", ...runEndFields(end), runtimeState: "completed" });
  } catch { /* The user still sees this end live. */ }
  return { state: "failed", code: 1, error, end };
}

/** Runs the turn. For an external lead's background tasks, each batch of results gets its own turn in the same thread. */
async function runTurns(run: ActiveRun, chatOptions: ChatOptions): Promise<RuntimeTerminal> {
  const { ctx, plan, slot, signal, orchestrator, send } = run;
  let outcome = await runRuntimeChat(chatOptions);
  for (let wakes = 0; orchestrator && plan.runtime.id !== defaultRuntime.id && outcome.state === "completed" && !signal.aborted &&
    wakes < BACKGROUND_WAKE_LIMIT && (orchestrator.background.ready || orchestrator.background.running); wakes++) {
    if (!orchestrator.background.ready) {
      send("background", { action: "waiting", running: orchestrator.background.running });
      await orchestrator.background.settled(signal);
    }
    if (signal.aborted || !orchestrator.background.ready || !slot.sessionId) break;
    // The CLI starts again for this turn and reads the project's settings anew, unless trust was revoked meanwhile.
    let trusted: boolean;
    try { trusted = await ctx.assertReviewed(plan.runWorkspace); }
    catch (error) { return refuseBackgroundTurn(run, slot.sessionId, (error as Error).message); }
    const session = await loadSession({ id: slot.sessionId, penguinHome: ctx.penguinHome });
    const results = orchestrator.background.take();
    const delivered = backgroundOutcomes(results);
    send("background", { action: "delivered", taskIds: delivered.taskIds });
    outcome = await runRuntimeChat({ ...chatOptions, trusted: async () => trusted, session, handoff: undefined, prompt: backgroundResultsMessage(results),
      attachments: [], messageAttachments: [], background: backgroundMarker(delivered) });
  }
  return outcome;
}

/** Sends the final events, records the outcome, ends every stream and notifies the user. */
function finishRun({ id, ctx, plan, slot, send, scrub }: ActiveRun, guidance: GuidanceQueue | undefined, terminal: RuntimeTerminal): void {
  const { runs, notify } = ctx;
  const { isChatRun, projectId, requestedSession } = plan;
  if (guidance) {
    // The loop normally closed it already; this covers runs that failed early.
    guidance.close(terminal.state === "cancelled" ? "stopped" : terminal.state === "completed" ? "completed" : "failed");
    send("steer_closed", { id });
  }
  // A safe pause is a clean completion that /continue resumes.
  const paused = terminal.stopReason === "paused" && terminal.state !== "cancelled";
  const stopped = terminal.state === "cancelled";
  const end = terminal.end ?? terminalRunEnd({ ...terminal, ...(terminal.error ? { error: scrub(terminal.error) } : {}) });
  const errorText = end.failure ? describeRunEnd(end).text : (terminal.error ? scrub(terminal.error) : end.error ? scrub(end.error) : "");
  if (end.state === "failed" && errorText) send("error", errorText);
  // `code`, `stopped` and `paused` say all there is about the other ends.
  const failure = end.state === "failed" ? { end } : {};
  send("finished", { code: terminal.code, stopped, ...(paused ? { paused: true, stopReason: "paused" } : {}), ...failure });
  runs.setOutcome(id, { code: terminal.code, stopped, ...(paused ? { paused: true } : {}), ...failure,
    ...(errorText ? { error: errorText.slice(0, 500) } : {}) });
  // Ends this stream and every reattached one.
  slot.events.close();
  runs.releaseLog(id);
  if (isChatRun && !stopped) {
    notify({ kind: terminal.code === 0 ? "finished" : "failed", runId: id, sessionId: slot.sessionId ?? null,
      projectId: projectId ?? null, title: terminal.code === 0 ? (paused ? "Run paused" : "Run finished") : "Run failed",
      body: redactedLabel(requestedSession?.title || null, 100) || "A conversation finished its turn." });
  }
}

/** Runs a chat turn or a tool request and streams its events. The last route: every other request is a 404. */
export async function handleRunRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: RunRouteContext): Promise<void> {
  const plan = await planRun(request, response, url, ctx);
  if (!plan) return;
  // In the same step as the registration, so no exclusive operation can start in between.
  if (ctx.deleting) throw new RequestError(409, "Another operation is active in this desktop window.", "busy");
  const run = registerRun(plan, ctx);
  const { id, slot, signal, send, scrub } = run;
  const { settings, penguinHome, runs, runPlugins, subagentTranscripts, sessionById, claimSession, desktopOverrides } = ctx;
  const { pathname, message, attachments, requestedSession, savedRuntime, runtime, handoffFrom, handoffSettings, regenerateAt, project,
    projectId, runWorkspace, runPrefs, savedPrefs, config, runSettings, runMemory, capabilityIds, persistReasoning, agents, tool,
    mcpProbe } = plan;
  const { prompt, command, commandArgs, messageAttachments, initialTool, continueSession } = message;
  const { argv, providerTarget, selected, runReasoning, runtimeSelection, permissionPreset, policy, persistModel } = plan.turn;
  // These only hold state. Whatever can fail starts inside the try block, whose end always unregisters the run.
  const guidance = createGuidance(run);
  const approvals = createRunApprovals(run);
  const tools = createRunTools(run);
  let stream: ReturnType<typeof attachResponse> | undefined;
  let browser: RunBrowser | undefined;
  let release: (() => Promise<void>) | undefined;
  let terminal: RuntimeTerminal;
  try {
    runPlugins.set(id, new Set([...capabilityIds].filter((item) => item.startsWith("plugin:")).map((item) => item.slice(7))));
    // Only native /api/run turns persist paused progress and poll pauseRequested.
    slot.canPause = Boolean(pathname === "/api/run" && runtime.id === defaultRuntime.id);
    // Labels come from the chat title or the prompt and are listed and notified: never with a credential.
    slot.info = { runtime: runtime.id, label: redactedLabel(requestedSession?.title || prompt || null, 120) };
    stream = attachResponse(run, response);
    browser = bindBrowser(run);
    if (guidance) slot.guidance = guidance;
    let runSession = requestedSession;
    if (requestedSession) {
      release = await claimSession(requestedSession.id, id);
      const current = await sessionById(requestedSession.id);
      const latest = runtimeLink(current.events);
      if (latest?.runtime !== savedRuntime?.runtime || latest?.startEventIndex !== savedRuntime?.startEventIndex || latest?.threadId !== savedRuntime?.threadId) {
        throw new RequestError(409, "The active runtime changed. Reload this chat.");
      }
      // The handoff is built from, and appended to, the transcript as of the lease.
      if (handoffFrom) runSession = current;
    }
    // The run was accepted: its pasted images can no longer be discarded.
    await markPastedImagesUsed(attachments.map((source) => source.path));
    if (response.destroyed) return;
    stream.start();
    const startedData = startedEvent(run, browser, guidance);
    slot.info = { ...slot.info, started: startedData, model: startedData.model, reasoning: startedData.reasoning ?? null,
      permissionPreset: permissionPreset ?? null, policy: policy ?? null };
    send("started", startedData);
    if (guidance) send("steer_ready", { id, mode: "queued" });
    const sandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, false, "workspace-write");
    const canEdit: RuntimeTurn["canEdit"] = async (file, access = "write") => {
      try {
        const target = await resolveAllowedToolPath(runWorkspace, file, (item) => sandbox.isToolPathDenied(item));
        if (access === "read") sandbox.validateWorkspacePath(target);
        else {
          // As named and as resolved: a link must not hide a protected place, nor a protected place its link.
          sandbox.validateWritePath(path.resolve(runWorkspace, file));
          sandbox.validateWritePath(target);
        }
        return true;
      } catch { return false; }
    };
    const secrets = createRunSecrets(run, approvals);
    const { hostTools, orchestratorMcp } = await tools.open(approvals, secrets, canEdit);
    const { orchestrator } = run;
    // Prices saved on the models this run may use, for the cost stored with the run.
    const runProfiles = providerTarget?.profileId ? [providerTarget, ...desktopFallbacks(runPrefs, providerTarget) ?? []]
      .flatMap(({ profileId }) => savedPrefs.providers?.find(({ id }) => id === profileId) ?? []) : [];
    const runOverrides = { ...desktopOverrides(runPrefs), hooks: config.hooks, cost: { prices: desktopPrices(runProfiles) } };
    const mcp = await tools.connectMcp();
    const shouldAutoTitle = plan.isChatRun && !continueSession && regenerateAt === undefined &&
      prompt.trim().length > 0 && !prompt.trim().startsWith("/") &&
      (!runSession || (!runSession.events.some((event) => event.type === "user" && !event.reverted) &&
        runSession.titleSource !== "user" && runSession.titleSource !== "auto"));
    const utilityForTitle = shouldAutoTitle ? resolveUtilityTarget(savedPrefs, settings.preferences?.key, "autoTitle") : undefined;
    let titleStarted = false;
    const maybeGenerateTitle = (sessionId: string) => {
      if (!utilityForTitle || titleStarted) return;
      titleStarted = true;
      const secretsSnapshot = [...run.knownSecrets];
      void (async () => {
        try {
          const generated = await generateConversationTitle({
            ...utilityForTitle, prompt, secrets: secretsSnapshot, signal: AbortSignal.timeout(12_000),
          });
          if (!generated) return;
          const title = scrub(generated).trim().slice(0, 80);
          if (title.length < 2) return;
          const targetSession = await sessionById(sessionId);
          const updated = await renameSession(targetSession, title, { source: "auto", onlyIfNotUser: true });
          if (!updated) return;
          ctx.broadcast(projectId, { type: "session_title_changed", sessionId, title, titleSource: "auto" });
          if (runs.get(id) && !slot.events.closed) {
            send("session_title", { sessionId, title, titleSource: "auto" });
          }
        } catch { /* Auto-titling is strictly best-effort and never breaks a run. */ }
      })();
    };
    if (runSession) maybeGenerateTitle(runSession.id);
    const handoffText = handoffFrom && runSession
      ? await prepareHandoff({
        events: runSession.events, title: runSession.title, secrets: mcp.secrets,
        utility: resolveUtilityTarget(savedPrefs, settings.preferences?.key, "handoffSummary"), signal,
      })
      : undefined;
    const chatOptions: ChatOptions = {
      runtime: observeRuntime(run, sandbox, runSession), policy, workspace: runWorkspace, penguinHome, session: runSession, projectId,
      trusted: () => ctx.assertReviewed(runWorkspace),
      handoff: handoffText && runSession ? { text: handoffText,
        settings: { ...handoffSettings, permissionPreset, ...(runtimeSelection ? { runtimeSelection } : {}) } } : undefined,
      signal, prompt, attachments, messageAttachments, selection: runtimeSelection,
      skills: config.skills?.filter(({ id }) => capabilityIds.has(`skill:${id}`)), agentSettings: runSettings.agent,
      mcpServers: mcp.servers, secrets: run.knownSecrets, orchestrator, orchestratorMcp, subagentTranscripts, responseId: (turn) => `${id}:${turn}`, send, permissionPreset,
      claimSession: async (sessionId) => {
        release ??= await claimSession(sessionId, id);
        // A pooled browser slot learns its conversation once the run has one.
        browser?.host?.setSession?.(sessionId, browser.label);
        maybeGenerateTitle(sessionId);
      },
      registerSteer: (handler) => {
        if (slot.steer === handler) return;
        slot.steer = handler;
        send(handler ? "steer_ready" : "steer_closed", { id });
      },
      canEdit, interact: approvals.interact, approve: approvals.approve,
      native: argv && { argv, desktop: {
        capabilityIds, agents, tool, continueSession, command, commandArgs, regenerateAt, initialTool, permissionPreset,
        reasoning: runReasoning?.effective, persistModel, persistReasoning,
        requireReasoningEffort: runReasoning?.effective !== "default", listTools: pathname === "/api/tools", mcpProbe,
        providerTarget, fallbackTargets: desktopFallbacks(runPrefs, providerTarget, settings.preferences?.key),
        providerName: selected?.label,
        contextWindow: selected && providerTarget?.model ? desktopModelDetails(selected, providerTarget.model).contextWindow ?? undefined : undefined,
        overrides: { ...runOverrides, skills: config.skills, mcpServers: mcp.local },
        sources: agentSources(project.sources, attachments), messageAttachments, projectId,
        memoryDirectory: runMemory.manager.getBrainPath(), browser: browser.host, guidance, hostTools,
        ...(orchestrator ? { background: backgroundSource(orchestrator) } : {}),
        subagentControls: slot.subagents.controls,
        pauseRequested: slot.canPause ? () => Boolean(slot.pauseRequested) : undefined,
      } },
    };
    terminal = await runTurns(run, chatOptions).finally(() => {
      approvals.close();
      secrets.close();
    });
  } catch (error) {
    if (!response.headersSent) {
      stream?.withdraw();
      throw error;
    }
    terminal = { state: "failed", code: 1, error: scrub(error instanceof Error ? error.message : String(error)) };
  } finally {
    await tools.close();
    for (const decide of [...slot.approvals.values()]) decide({ allow: false }, { by: "run_ended" });
    browser?.host?.end();
    if (ctx.browserOwner === id) ctx.browserOwner = undefined;
    stream?.stopTimers();
    try { await release?.(); }
    finally { runs.end(id); runPlugins.delete(id); }
  }
  finishRun(run, guidance, signal.aborted ? { state: "cancelled", code: 0 } : terminal);
}
