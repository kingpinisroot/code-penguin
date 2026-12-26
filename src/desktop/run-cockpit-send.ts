import { createRunEvents } from "./run-cockpit-events.js";
import { createLiveTranscript } from "./run-cockpit-transcript.js";
import { describeRunEnd, terminalRunEnd, type RunEnd } from "../sessions/run-end.js";
import type { RuntimeSelection } from "../runtime/agent.js";
import type { ComposerAttachment, DraftState, SavedSessionDetail } from "./renderer-types.js";
import type { RunRegistryUi } from "./run-cockpit-registry.js";
import type { RunStatusUi } from "./run-cockpit-status.js";
import type {
  AttachedSkill, CockpitView, FailedSend, LiveRun, RunApiError, RunCockpitDeps, RunOptions, RunOutcomeRecord, RunSelection,
} from "./run-cockpit-types.js";

// Sends a message and follows its run to the end: checks before sending, the draft and its
// failed deliveries, the outcome of the run and queued follow-ups.

/** A queued message on its way into a run. */
interface FollowUpRun {
  id?: string;
  draft?: DraftState;
  /** The run took the message over. */
  commit?(): void;
  /** Returns the message to the queue. */
  restore(): void;
}

export function sameAttachments(left: readonly ComposerAttachment[], right: readonly ComposerAttachment[]) {
  return left.length === right.length && left.every((file, i) => file.id === right[i].id);
}

export function mountRunSender(deps: RunCockpitDeps, runStatus: RunStatusUi, registry: RunRegistryUi) {
  const {
    $, el, button, request, stream, state, notice, modal, activeProject, updateRoute, handoffs, pendingHandoff, activeRuntime, runtimeInfo,
    vendorDrafts, vendorKey, catalog, providerRuntime, sessionRuntime, vendorSelection, vendorModes, vendorModels, loadRuntimeModels,
    runtimeError, savedChatModel, renderModel, activePermissionPreset, permissionShell, defaultPermissionPreset, fullAccessWarning,
    composerKey, contextFiles, pendingAttachments, attachedSkills, snapshotPrompt, unsentPastes, discardUnusedPastes, setContext,
    restorePrompt, focusComposer, submitDraft, promptStashes, syncControls, renderSessions, refreshSessions, renderSources, refreshMemory,
    runs, outcomes, autoDrafts, guidanceCards,
  } = deps;
  const { clearRetry, followHelpers, renderHelperStrip, renderRunNote } = runStatus;
  const { restoreRuns } = registry;

  // ---- Failed deliveries ------------------------------------------------------
  // Only committed messages enter conversationTurns. Pending sends and failures
  // have no event index and stay local to their composer, including new chats.
  const failedSends = new Map<string, FailedSend>();

  function removeFailure(failure: FailedSend) {
    failedSends.delete(failure.id);
    discardUnusedPastes();
    failure.node.remove();
    deps.setEmpty(!$("messages").childElementCount);
  }

  /** The message never became a turn, so its chat goes back to the outcome of the turn before it, unless a later one ended since. */
  function forgetOutcome({ key, outcome, before }: FailedSend) {
    if (!outcome) return;
    for (const other of failedSends.values()) if (other.before === outcome) other.before = before;
    if (outcomes.get(key) !== outcome) return;
    if (before) outcomes.set(key, before);
    else outcomes.delete(key);
  }

  function failedSend(key: string, id: string, prompt: string, attachments: readonly ComposerAttachment[], error: string, draft: DraftState,
    outcome?: RunOutcomeRecord, before?: RunOutcomeRecord, end?: RunEnd) {
    const node = el("article", undefined, "message user send-failure");
    const failure: FailedSend = { key, id, prompt, attachments, node, outcome, before };
    failedSends.set(id, failure);
    function recover(action: string) {
      const targetKey = failure.key;
      if (composerKey() !== targetKey || state.busy || state.operation || state.picking) return;
      const input = $<HTMLTextAreaElement>("prompt");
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
      forgetOutcome(failure);
      if ($("alert").firstElementChild!.textContent === error) $("alert").hidden = true;
      deps.showOutcome(deps.currentView, state.session);
      renderRunNote();
      renderSessions();
      focusComposer();
      if (action === "retry") submitDraft();
    }
    const actions = el("div", undefined, "row-actions");
    for (const label of ["Retry", "Edit", "Discard"]) {
      const control = button(label, () => recover(label.toLowerCase()), "quiet-button");
      control.dataset.branchAction = "";
      actions.append(control);
    }
    if (end?.failure?.kind === "key" || end?.failure?.kind === "access" || (activeRuntime() === "penguin" && /api key|keyring/i.test(error))) {
      actions.append(button("Models & Providers", () => deps.openSettings("models"), "quiet-button"));
    }
    node.append(el("strong", "Message not sent"), el("p", [prompt, ...attachments.map(file => file.name)].filter(Boolean).join("\n")),
      el("small", error), actions);
    if (key === composerKey()) {
      $("messages").append(node);
      deps.setEmpty(false);
      node.scrollIntoView({ block: "nearest" });
    }
  }

  // ---- Runs -------------------------------------------------------------------
  async function runChat(prompt: string, continueSession = false, regenerateAt?: number, confirmed = false,
    followUp: FollowUpRun | null = null): Promise<void> {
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
        const unique = [...new Map(references.map(({ skill }): [string, AttachedSkill] => [skill.id, skill])).values()];
        const details = await Promise.all(unique.map(skill => deps.readSkill(skill.id, project)));
        for (const [index, { skill: detail }] of details.entries()) {
          const skill = unique[index];
          if (detail.state !== "active" || detail.invocation === "explicit" || detail.revision !== skill.revision)
            throw new Error("Skill changed or unavailable. Reattach " + skill.name + " before sending.");
          expanded += "\n\n[Skill: " + detail.id + "]\n" + detail.instructions;
          if (expanded.length > $<HTMLTextAreaElement>("prompt").maxLength) throw new Error("Skill instructions exceed the message limit. Remove a skill or shorten your message.");
        }
      } catch (error) {
        followUp?.restore?.();
        return notice((error as RunApiError).message);
      } finally { owner.readingSkills = false; }
    }
    // A retry or queued send can bypass the picker after a reload.
    const savedVendor = (!providerRuntime() && vendorSelection()) as RuntimeSelection | null | undefined;
    if ((savedVendor?.fast || savedVendor?.ultracode) && (!catalog()?.models || catalog()!.loading))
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
    if (!continueSession && !followUp && (initialDraft.text !== $<HTMLTextAreaElement>("prompt").value || !sameAttachments(contextFiles(initialDraft.context), pendingAttachments()))) {
      return notice("The draft changed while settings were saving. Review it before sending.", "warning");
    }
    const projectId = state.session?.projectId ?? activeProject()?.id;
    if (state.busy || state.operation || state.picking || deps.effort.saving || !projectId) {
      followUp?.restore?.();
      return;
    }
    const runtime = activeRuntime();
    const info = runtimeInfo()!;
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
    const { guidance, timing, status } = view;
    const visible = () => deps.currentView === view;
    const report = (text: string) => deps.runNotice(view, text);
    const automatic = $<HTMLInputElement>("run-auto").value;
    if (providerRuntime() && !$<HTMLInputElement>("run-auto").checkValidity()) {
      followUp?.restore?.();
      return notice("Choose 0–10 automatic continuations.");
    }
    const chatModel = pendingHandoff()?.model ?? (state.session?.id ? savedChatModel(state.session) : state.draftModel);
    const nonProfileSaved = Boolean(chatModel && !deps.profiles().some(({ id }) => id === chatModel.provider));
    const options: RunOptions = providerRuntime() ? {
      ...(nonProfileSaved ? {} : { provider: $<HTMLSelectElement>("provider").value, model: $<HTMLSelectElement>("model").value }),
      ...(automatic ? { "auto-continue": automatic } : {}),
    } : {};
    const requestId = crypto.randomUUID();
    const selectionKey = vendorKey();
    const selection = !providerRuntime() && vendorSelection();
    let runtimeSelection: RunSelection | undefined = selection ? {
      model: selection.model, ...vendorModes(selection.model, selection), effort: vendorModels().length ? $<HTMLSelectElement>(runtime + "-effort").value : selection.effort,
    } : undefined;
    if (handoff && !providerRuntime() && !selection)
      runtimeSelection = { model: $<HTMLSelectElement>(runtime + "-model").value, effort: $<HTMLSelectElement>(runtime + "-effort").value };
    const chosenReasoning = providerRuntime() ? deps.effort.drafts.get(composerKey()) : undefined;
    const reasoning = providerRuntime()
      ? deps.effort.error ? "default" : deps.effort.data?.modes.includes(chosenReasoning!) ? chosenReasoning : undefined : undefined;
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
        state.drafts.set(key, state.drafts.get(draftKey)!);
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
      const anchor = deps.responseNode(regenerateAt!);
      if (!anchor) {
        followUp?.restore?.();
        state.busy = false;
        return;
      }
      anchor.after(preview);
    }
    followUp?.commit?.();
    view.sentDraft = continueSession ? null : draft;
    let optimistic: HTMLElement | undefined;
    if (!continueSession) {
      for (const failure of failedSends.values()) {
        if (failure.key !== draftKey || failure.prompt !== prompt || !sameAttachments(failure.attachments, attachments)) continue;
        removeFailure(failure);
        forgetOutcome(failure);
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
      const target = regenerating ? deps.responseNode(regenerateAt!) : view.messages.querySelector(".chat-turn:last-of-type");
      const footer = target?.querySelector(".run-actions");
      footer?.classList.remove("run-actions");
      footer?.querySelectorAll<HTMLElement>("[data-run-action]").forEach(control => delete control.dataset.runAction);
    }
    const modelLabel = $("model-label").textContent;
    Object.assign(view, {
      running: true, restored: false, reconnecting: false, gap: false, lastSeq: 0,
      options, session: previous, sessionId: previous?.id, projectId, runtime,
      canPause: false, paused: null, loopGuard: false, end: undefined, id: null, finished: false, completed: false,
      recover: false, steer: false, stopping: false, liveModel: null, pendingApprovals: 0, info: "", error: "", limit: null,
    } satisfies Partial<CockpitView>);
    runs.set(requestId, view);
    const before = outcomes.get(view.sessionId!);
    outcomes.delete(view.sessionId!);
    autoDrafts.delete(view.sessionId!);
    $<HTMLInputElement>("run-auto").value = "";
    $("alert").hidden = true;
    view.messages.querySelectorAll(":scope > .turn-notice").forEach(node => node.remove());
    renderRunNote();
    state.liveModel = null;
    renderModel();
    status.textContent = regenerating ? "Regenerating…" : "Starting…";
    status.dataset.state = "active";
    if (!continueSession && !followUp) {
      restorePrompt({ text: "" }, false);
    }
    deps.setEmpty(false);
    syncControls();
    const run: LiveRun = {
      view, requestId, projectId, runtime, info, prompt, attachments, options, permission, runtimeSelection, reasoning, chosenReasoning,
      modelLabel, regenerating, preview, optimistic, visible, inheritDraft,
      sent: false, finished: false, stopped: false, variantCommitted: false,
    };
    const transcript = createLiveTranscript(deps, runStatus, run);
    const handle = createRunEvents(deps, runStatus, registry, run, transcript);
    try {
      if (prompt && !handoff && !regenerating && previous?.title === "New chat" && !deps.transcript(previous.events).length && !previous.renamed && previous.titleSource !== "user") {
        const title = prompt.replace(/\s+/g, " ").slice(0, 80);
        await request(`/api/sessions/${previous.id}`, "PATCH", { title, source: "default" });
        previous.title = title;
        previous.titleSource = "default";
        const current = state.sessions.find(({ id }) => id === previous.id);
        if (current) {
          current.title = title;
          current.titleSource = "default";
        }
        renderSessions();
        if (visible()) updateRoute();
      }
      const runPath = regenerating ? `/api/sessions/${previous!.id}/regenerate` : "/api/run";
      await stream(runPath, {
        clientRequestId: requestId, prompt: expanded, session: previous?.id, projectId, continueSession, runtime, runtimeSelection,
        ...(attachments.length ? { attachments } : {}),
        ...(reasoning ? { reasoning, persistReasoning: !deps.effort.error } : {}),
        ...(regenerating ? { eventIndex: regenerateAt } : {}),
        permissionPreset: permission,
        ...(confirmFullAccess ? { confirmFullAccess: true } : {}),
        options,
      }, followHelpers(view, handle), view);
      if (!run.finished) throw new Error("The connection closed before the run ended.");
    } catch (error) {
      clearRetry(view);
      if (["duplicate_request", "session_busy"].includes((error as RunApiError).code!) && (error as RunApiError).details?.runId) {
        view.recover = (error as RunApiError).details!.runId;
        status.textContent = "Checking run…";
      } else {
        const message = (error as RunApiError).code === "full_access_unconfirmed" ? "Confirm Full Access for the new runtime or choose a restricted preset."
          : (error as RunApiError).code === "handoff_unsupported" ? "This command cannot hand off. Switch back or send a new message."
          : (error as RunApiError).code === "run_limit" ? "Up to " + ((error as RunApiError).details?.limit ?? state.runLimit ?? 3) +
          " conversations can run at once. Stop one or wait." : runtimeError(runtime, (error as RunApiError).message);
        report(message);
        view.info = message;
        view.end = terminalRunEnd({ state: "failed", error: message });
        const review = (error as RunApiError).code === "trust_review_required";
        status.textContent = (error as RunApiError).code === "run_limit" ? "Run limit reached" : review ? "Waiting for your review" : "Run interrupted";
        if (review && visible()) void deps.reviewRefusedRun(previous?.id ? { session: previous.id } : { projectId });
        deps.announceResponse(view, status.textContent);
      }
    } finally {
      view.steer = false;
      clearInterval(run.tick);
      const { partial, partialReasoning } = transcript.close();
      if (visible()) { state.run = null; state.steer = false; }
      const previewReasoning = deps.reasoningState([...preview?.querySelectorAll<HTMLDetailsElement>(".reasoning") ?? []].at(-1));
      if (handoff) {
        vendorDrafts.delete(selectionKey);
        handoffs.delete(previous!.id);
        if (visible() && !run.sent) state.catalog = handoff.originalCatalog;
      }
      // Stop and delete: the chat is deleted once this run has ended.
      const deletingRun = Boolean(view.sessionId) && view.sessionId === state.stopDeleting;
      try {
        if (deletingRun) {
          // The delete flow resets the chat when it completes.
        } else if (view.sessionId) {
          view.session = await request<SavedSessionDetail>(`/api/sessions/${view.sessionId}`);
          if (visible()) {
            state.session = view.session;
            state.permission = view.session.settings?.permissionPreset;
            state.permissionConfirmedFullAccess = false;
          }
          if (visible() && sessionRuntime() && run.sent) {
            vendorDrafts.delete(vendorKey());
            state.catalog = null;
          }
          if (chosenReasoning && view.session.settings?.reasoning === chosenReasoning) {
            deps.effort.drafts.delete(reasoningKey);
            deps.effort.drafts.delete(view.sessionId);
          }
          // A dropped stream can miss the acknowledgement. Match only new events,
          // never a previous identical prompt or an unrelated guidance message.
          if (!run.sent && !continueSession && view.session.timeline?.some(item =>
            item.eventIndex >= firstNewEvent && item.role === "user" && !item.guidance && !item.background &&
            (attachments.length ? sameAttachments(item.attachments ?? [], attachments) : item.content === expanded))) {
            optimistic?.remove();
            run.sent = true;
          }
          if (visible()) {
            const scroll = $("scroll");
            const follow = !regenerating && deps.followingChat(scroll);
            const top = scroll.scrollTop;
            deps.renderMessages(regenerating ? regenerateAt : undefined, run.variantCommitted ? previewReasoning : undefined, run.stopped);
            if (follow) scroll.scrollTop = scroll.scrollHeight;
            else if (!regenerating) scroll.scrollTop = top;
          }
        }
        if (visible() && run.finished && !deletingRun) await deps.threads.shown();
        if (!deletingRun) await refreshSessions();
        if (!deletingRun && deps.onboardingState() && !deps.onboardingDetectedSet().has("first-message") && !deps.onboardingUi.pending) {
          void deps.syncOnboarding().catch(error => notice((error as RunApiError).message));
        }
        if (state.view === "agents") await deps.refreshAgents();
      } catch (error) { report((error as RunApiError).message); }
      if (run.sent || view.completed || view.recover) {
        for (const file of attachments) unsentPastes.delete(file.path);
      }
      runs.delete(view.id ?? requestId);
      discardUnusedPastes();
      view.running = view.reconnecting = false;
      if (visible()) renderHelperStrip([]);
      if (!view.recover) void restoreRuns();
      view.stopping = false;
      if (visible()) state.run = null;
      if (run.finished) view.info = "";
      // What went wrong on the way was shown. A completed turn leaves no failure mark on its chat.
      if (view.completed) view.error = "";
      if (view.sessionId && !deletingRun && !view.recover) outcomes.set(view.sessionId, {
        end: view.end!, runtime, paused: view.paused, status: status.textContent, error: view.error, info: view.info, timing: timing.textContent,
      });
      guidance.end(run.stopped);
      optimistic?.remove();
      if (!run.sent && !continueSession && !view.recover && !deletingRun && !view.completed && (attachments.length || !prompt.startsWith("/"))) {
        const occupied = state.contextDrafts.has(draftKey) || (visible() ? $<HTMLTextAreaElement>("prompt").value : state.drafts.has(draftKey));
        if (!run.stopped || (occupied && draft.context.length)) {
          const endError = view.end?.failure
            ? describeRunEnd({ ...view.end, error: view.end.error && runtimeError(runtime, view.end.error) },
              { external: runtime !== "penguin", label: deps.runtimeNames[runtime] }).text
            : (view.error || (view.end?.error ? runtimeError(runtime, view.end.error) : ""));
          failedSend(draftKey, requestId, prompt, attachments, endError || "Delivery could not be confirmed. Check the chat before retrying.", draft,
            outcomes.get(view.sessionId!), before, view.end);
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
          deps.followUps.failFollowUps(view.sessionId, run.stopped);
        }
        syncControls();
        return;
      }
      state.liveModel = null;
      renderRunNote();
      preview?.remove();
      if ((run.sent || continueSession) && !view.completed && !view.recover && !view.limit && !view.paused && !view.loopGuard &&
          !deletingRun && view.sessionId && !view.messages.querySelector(":scope > .turn-notice")) {
        view.messages.append(deps.recoveryNotice(view.end!, runtime));
      }
      transcript.showPartial(partial, partialReasoning);
      state.busy = false;
      $<HTMLButtonElement>("stop").disabled = false;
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
          deps.followUps.failFollowUps(view.sessionId, run.stopped);
        }
      }
    }
  }

  function runFollowUp(view: CockpitView, next = deps.queuedFor(view.sessionId)[0]) {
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

  function runCommand(text: string) {
    if ($<HTMLTextAreaElement>("prompt").value.trim() || pendingAttachments().length) return notice("Save or send your current draft first.", "warning");
    void runChat(text);
  }

  return { failedSends, removeFailure, runChat, runFollowUp, runCommand };
}
