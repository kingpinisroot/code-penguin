import { $, button, choices, el, field, icon, pretty } from "./app-dom.js";
import { effortLabel, toolArgsLabel, toolPhase } from "./app-models.js";
import {
  activityDisclosures, activityIcons, addActivityTime, ansiOutput, appendActivity, appendReasoning, backgroundDelivery, conversationActivity,
  elapsedTime, formatDuration, helperActivity, helperDetail, helperState, helperStatus, openActivity, placeDocument, presentTense,
  refreshActivity, responseDiff, settleActivity, sourceLink, startActivity, testSummary, toolLifecycle, updateActivityTimers,
} from "./chat-activity.js";
import { guidanceQueue } from "./chat-guidance.js";
import { codeOnly, createChatMarkdown } from "./chat-markdown.js";
import { mountChatRenderer } from "./chat-renderer.js";
import { conversationTurns, retainedTurns, screenshotInfo, toolOutcome } from "./chat-turns.js";
import hljs from "highlight.js/lib/common";
import { desktopModelName, formatModelName } from "../llm/model-names.js";
import { marked } from "marked";
import { latestModel } from "./model-usage.js";
import { mountRunCockpit } from "./run-cockpit-ui.js";
import { responseVariants } from "../sessions/variants.js";
import { displayText } from "./threads-ui.js";
import { mountTurnRail } from "./turn-rail.js";
import type { AppContext, ChatDeps, CockpitDeps, LiveView } from "./app-types.js";
import type { NextRunResult, RunSummary } from "./renderer-types.js";
import type { mountWorkbench } from "./workbench-ui.js";

// The open chat and every live run: how much of a transcript is shown, which changes wait for the
// next run, and the run cockpit, the transcript and the follow-up queue with the state they share.

type QueueDeps = Parameters<typeof guidanceQueue>[0];
type WorkbenchDeps = Parameters<typeof mountWorkbench>[0];

type AppChatDeps = Pick<AppContext,
  "state" | "request" | "stream" | "readEvents" | "notice" | "modal" | "prependPluginIcon" | "chatFind" | "activeProject" | "settings" | "modelSave" |
  "permissionSave" | "pluginChange" | "catalogRequest" | "navigation" | "models" | "keyboard" | "sources" | "composer" | "sidebar" |
  "runtimePicker" | "permissions" | "plugins" | "palettes" | "dictation" | "mcp" | "approvals" | "runSlots" | "runLanes" | "threads" | "workbench" | "onboarding">;

export function mountAppChat(deps: AppChatDeps) {
  const { state, request, stream, readEvents, notice, modal, prependPluginIcon, chatFind, activeProject } = deps;

  // ---- Transcript detail ----------------------------------------------------------

  const detailLevels = ["Normal", "Thinking", "Verbose"];
  let transcriptDetail = "Normal";
  try {
    const saved = localStorage.getItem("penguin.transcriptDetail");
    if (detailLevels.includes(saved!)) transcriptDetail = saved!;
  } catch { /* Private window. */ }
  const detailControl = $("transcript-detail");
  function displayDetailLevel() {
    document.documentElement.dataset.transcript = transcriptDetail;
    detailControl.querySelector("strong")!.textContent = transcriptDetail;
    detailControl.ariaLabel = "Transcript " + transcriptDetail + ". Switch to " +
      detailLevels[(detailLevels.indexOf(transcriptDetail) + 1) % detailLevels.length];
  }
  function cycleDetailLevel() {
    transcriptDetail = detailLevels[(detailLevels.indexOf(transcriptDetail) + 1) % detailLevels.length];
    try { localStorage.setItem("penguin.transcriptDetail", transcriptDetail); } catch { /* Private window. */ }
    displayDetailLevel();
    const scroll = $("scroll");
    const follow = renderer.followingChat(scroll);
    for (const view of new Set([currentView, ...runs.values()])) {
      for (const node of view.messages.querySelectorAll<HTMLDetailsElement>(".reasoning")) node.open = transcriptDetail !== "Normal";
      for (const node of view.messages.querySelectorAll<HTMLDetailsElement>(".tool-group, .tool-batch, .tool-status, details.plugin-inclusions")) {
        node.open = transcriptDetail === "Verbose" ||
          (transcriptDetail === "Thinking" && node.matches(".tool-group") && !!node.querySelector(".reasoning"));
      }
    }
    if (follow) scroll.scrollTop = scroll.scrollHeight;
    // Cycling past a level must not stack one toast per step.
    $("toasts").querySelector("[data-transcript]")?.remove();
    notice("Transcript · " + transcriptDetail, "success");
    ($("toasts").lastElementChild as HTMLElement).dataset.transcript = "";
  }
  displayDetailLevel();

  // ---- Changes for the next run ---------------------------------------------------

  // Active runs keep the configuration they started with. Servers report how many
  // do; without that count, the earliest run a change reaches is still the next one.
  const appliesNextRun = (result: NextRunResult | null | undefined) => result?.activeRuns === undefined
    ? result?.appliesFrom === "next_run" : result.activeRuns > 0;

  function savedNotice(message: string, result: NextRunResult | null | undefined) {
    notice(appliesNextRun(result) ? message.replace(/\.$/, "") + " · Applies to the next run." : message, "success");
  }

  // Many settings save without a message of their own, so one note covers the
  // configuration pages until the runs that were active at the last save have ended.
  // Memory notes and chats are left out: their changes take effect at once.
  const configurationViews = new Set<string>(["settings", "integrations", "mcp", "hooks", "plugins", "skills", "files"]);
  let earlierRuns: string[] = [];
  async function markNextRun(result: unknown) {
    if (!appliesNextRun(result as NextRunResult | null | undefined)) return;
    // The run may belong to another window, or not be listed here yet.
    if (!runs.size) await cockpit.restoreRuns();
    earlierRuns = [...runs.keys()];
    syncNextRunNote();
  }

  function syncNextRunNote() {
    earlierRuns = earlierRuns.filter(id => runs.has(id));
    const note = $("next-run-note");
    const text = earlierRuns.length && configurationViews.has(state.view)
      ? "Configuration saved · Applies to the next run. Active runs keep their earlier settings." : "";
    note.hidden = !text;
    if (note.lastElementChild!.textContent !== text) note.lastElementChild!.textContent = text;
    // Saved changes are announced above. Before that, say what saving will do.
    const banner = $("run-config-banner");
    const active = runs.size && !text && configurationViews.has(state.view)
      ? (runs.size === 1 ? "A run is active." : runs.size + " runs are active.") + " Changes apply to the next run." : "";
    banner.hidden = !active;
    if (banner.children[1].textContent !== active) banner.children[1].textContent = active;
  }
  ($("run-config-banner").lastElementChild as HTMLElement).onclick = () => {
    const id = [...runs.values()].find(view => view.sessionId)?.sessionId;
    if (id && id !== state.session?.id) void deps.sidebar.openSession(id);
    else deps.navigation.show("chat");
  };

  // ---- Runs -----------------------------------------------------------------------

  // Streams own their DOM, timers and interaction queues. Switching conversations
  // mounts an existing live view, or builds a fresh view from saved history.
  const runs = new Map<string, LiveView>();
  const outcomes: CockpitDeps["outcomes"] = new Map();
  const autoDrafts = new Map<string, string>();
  const guidanceCards: CockpitDeps["guidanceCards"] = new Map();
  const runFor = (id: string | null | undefined) => (id && [...runs.values()].find(run => run.sessionId === id)) as LiveView | undefined;
  const navigationLocked = () => state.operation || state.picking || (state.busy && !currentView.running);

  let runSummaries: RunSummary[] = [];
  let clockOffset = 0;
  // Server guidance belongs to a run. Local follow-ups share a queue across
  // view teardown, with the same cancellation and attachment lifecycle.
  let followUps: LiveView["guidance"];
  let currentView: LiveView, turns: LiveView["turns"], guidance: LiveView["guidance"];
  let cockpit: ReturnType<typeof mountRunCockpit>, renderer: ReturnType<typeof mountChatRenderer>;

  /**
   * Mounts the cockpit and the transcript, which read each other through accessors, and opens an empty
   * chat. The parts destructured here are mounted by then. `currentView` and the two are unset before.
   */
  function mountRuns() {
    state.runFor = runFor;
    const { updateRoute, show } = deps.navigation;
    const {
      runtimeNames, handoffs, pendingHandoff, activeRuntime, runtimeInfo, vendorDrafts, vendorKey, catalog, providerRuntime, sessionRuntime,
      syncReasoningControls, savedChatModel, renderModel, segmentStart, displayResponseIdentity, modelOptions,
    } = deps.models;
    const {
      composerKey, contextFiles, pendingAttachments, attachedSkills, snapshotPrompt, unsentPastes, discardUnusedPastes, setContext, restorePrompt,
      focusComposer, submitDraft, promptStashes, attachmentItem, openCodeComposer, safeFenceFor, insertCodeBlock, clearRecall, stashPrompt,
    } = deps.composer;
    const {
      updateBeacon, renderSessions, refreshSessions, openSession, newChat, changeProject, renderBranchOrigin, revertMessage, editMessage,
    } = deps.sidebar;
    const {
      vendorSelection, vendorModes, vendorModels, loadRuntimeModels, runtimeError, syncControls, syncDraft, runtimeLogo, modelFamilyLogo,
      describeDisabled,
    } = deps.runtimePicker;
    const { activePermissionPreset, permissionShell, defaultPermissionPreset, fullAccessWarning, openChatPermissions, reviewRefusedRun } = deps.permissions;
    const { loadCommands } = deps.keyboard;
    const { renderSources, refreshMemory } = deps.sources;
    cockpit = mountRunCockpit({
      helperStatus: helperStatus as CockpitDeps["helperStatus"], helperState: helperState as CockpitDeps["helperState"],
      helperActivity: helperActivity as CockpitDeps["helperActivity"], formatDuration, updateActivityTimers, settleActivity,
      startActivity, appendActivity, openActivity, appendReasoning, formatModelName, desktopModelName,
      $, icon, request, readEvents: readEvents as CockpitDeps["readEvents"], stream: stream as CockpitDeps["stream"], state, el,
      button, pretty, notice, updateRoute, show, openSettings: section => { show("settings"); deps.settings.selectSettings(section); },
      activeProject, runtimeNames, handoffs, pendingHandoff, activeRuntime, runtimeInfo, vendorDrafts,
      vendorKey, catalog, providerRuntime, sessionRuntime, composerKey, contextFiles,
      pendingAttachments, attachedSkills: attachedSkills as CockpitDeps["attachedSkills"], snapshotPrompt, unsentPastes,
      discardUnusedPastes, setContext,
      restorePrompt, focusComposer, submitDraft, promptStashes, updateBeacon, renderSessions,
      refreshSessions, openSession, newChat, changeProject, vendorSelection, vendorModes, vendorModels,
      loadRuntimeModels, runtimeError, syncControls, syncDraft, activePermissionPreset, permissionShell,
      defaultPermissionPreset, fullAccessWarning, openChatPermissions, reviewRefusedRun, runs: runs as CockpitDeps["runs"], outcomes, autoDrafts,
      guidanceCards, loadCommands, modal, field, renderSources, refreshMemory, syncReasoningControls,
      toolArgsLabel, savedChatModel, renderModel, downloadSession,
      get modelSave() { return deps.modelSave; },
      get permissionSave() { return deps.permissionSave; },
      get markdown() { return renderer.markdown; },
      get renderChatContent() { return renderer.renderChatContent; },
      get restoreRawCards() { return renderer.restoreRawCards; },
      get rawCardIndexes() { return renderer.rawCardIndexes; },
      get toolActivity() { return renderer.toolActivity; },
      get modelIdentity() { return renderer.modelIdentity as CockpitDeps["modelIdentity"]; },
      get activityStatus() { return renderer.activityStatus; },
      get pluginUses() { return renderer.pluginUses as CockpitDeps["pluginUses"]; },
      get includePlugin() { return renderer.includePlugin as CockpitDeps["includePlugin"]; },
      get finishTool() { return renderer.finishTool as CockpitDeps["finishTool"]; },
      get activity() { return renderer.activity; },
      get followingChat() { return renderer.followingChat; },
      get setEmpty() { return renderer.setEmpty; },
      get responseNode() { return renderer.responseNode; },
      get reasoningBlock() { return renderer.reasoningBlock; },
      get appendUser() { return renderer.appendUser; },
      get turnRail() { return renderer.turnRail; },
      get reasoningState() { return renderer.reasoningState as CockpitDeps["reasoningState"]; },
      get runtimeActivity() { return renderer.runtimeActivity; },
      get activityKey() { return renderer.activityKey as CockpitDeps["activityKey"]; },
      get placeResponse() { return renderer.placeResponse; },
      get restoreReasoning() { return renderer.restoreReasoning; },
      get recoveryNotice() { return renderer.recoveryNotice; },
      get transcript() { return renderer.transcript; },
      get appendSavedActivities() { return renderer.appendSavedActivities; },
      get messageNode() { return renderer.messageNode as CockpitDeps["messageNode"]; },
      get queuedFor() { return renderer.queuedFor as CockpitDeps["queuedFor"]; },
      get newConversationView() { return renderer.newConversationView; },
      get restoreTerminalState() { return renderer.restoreTerminalState; },
      get showOutcome() { return renderer.showOutcome; },
      get runNotice() { return renderer.runNotice; },
      get announceResponse() { return renderer.announceResponse; },
      get refreshQueueRail() { return renderer.refreshQueueRail; },
      get renderMessages() { return renderer.renderMessages; },
      get mountConversation() { return renderer.mountConversation as CockpitDeps["mountConversation"]; },
      get runtimeDivider() { return renderer.runtimeDivider; },
      get currentView() { return currentView as CockpitDeps["currentView"]; },
      get followUps() { return followUps as CockpitDeps["followUps"]; },
      get runSummaries() { return runSummaries; },
      set runSummaries(value) { runSummaries = value; },
      get clockOffset() { return clockOffset; },
      set clockOffset(value) { clockOffset = value; },
      get readSkill() { return deps.palettes.readSkill as CockpitDeps["readSkill"]; },
      get dictation() { return deps.dictation; },
      get profiles() { return deps.models.profiles; },
      get effort() { return deps.models.effort; },
      get effortLabel() { return effortLabel; },
      get toolPhase() { return toolPhase; },
      get pluginChange() { return deps.pluginChange; },
      get catalogRequest() { return deps.catalogRequest; },
      set catalogRequest(value) { deps.catalogRequest = value; },
      get showMcpCatalog() { return deps.mcp.showMcpCatalog as CockpitDeps["showMcpCatalog"]; },
      get renderAgents() { return deps.mcp.renderAgents; },
      get refreshAgents() { return deps.mcp.refreshAgents; },
      get approvalsUi() { return deps.approvals as CockpitDeps["approvalsUi"]; },
      get setSecretVisibility() { return deps.approvals.setSecretVisibility; },
      get inbox() { return deps.approvals.inbox; },
      get refreshInbox() { return deps.approvals.refreshInbox; },
      get clearPollError() { return deps.approvals.clearPollError; },
      get pollError() { return deps.approvals.pollError; },
      get removeInboxItem() { return deps.approvals.removeInboxItem; },
      get approve() { return deps.approvals.approve as CockpitDeps["approve"]; },
      get threads() { return deps.threads as CockpitDeps["threads"]; },
      get workbench() { return deps.workbench; },
      get reloadSequences() { return reloadSequences; },
      get onboardingState() { return deps.onboarding.onboardingState; },
      get onboardingDetectedSet() { return deps.onboarding.onboardingDetectedSet; },
      get onboardingUi() { return deps.onboarding.onboardingUi; },
      get syncOnboarding() { return deps.onboarding.syncOnboarding; },
      onCockpitUpdate() {
        deps.runSlots.sync();
        deps.runLanes.sync();
      },
    });
    renderer = mountChatRenderer({
      $, el, button, icon, state: state as ChatDeps["state"], request, notice, mountTurnRail,
      conversationTurns: conversationTurns as ChatDeps["conversationTurns"], retainedTurns,
      toolOutcome, screenshotInfo, activityDisclosures, activityIcons, addActivityTime, ansiOutput,
      appendActivity, appendReasoning, backgroundDelivery: backgroundDelivery as ChatDeps["backgroundDelivery"],
      conversationActivity: conversationActivity as ChatDeps["conversationActivity"], elapsedTime, formatDuration,
      helperDetail: helperDetail as ChatDeps["helperDetail"], openActivity, placeDocument, presentTense, refreshActivity,
      responseDiff, sourceLink,
      startActivity, testSummary, toolLifecycle, responseVariants,
      guidanceQueue: guidanceQueue, marked, hljs, displayText,
      latestModel: latestModel,
      createChatMarkdown: createChatMarkdown, codeOnly, prependPluginIcon, pretty,
      chatFind, show, openSettings: section => { show("settings"); deps.settings.selectSettings(section); }, runtimeError,
      activeProject, runtimeNames, activeRuntime, runtimeInfo, runtimeLogo, modelFamilyLogo,
      describeDisabled, syncControls, syncDraft, outcomes: outcomes as ChatDeps["outcomes"], autoDrafts,
      guidanceCards: guidanceCards as ChatDeps["guidanceCards"], runFor: runFor as ChatDeps["runFor"],
      renderHelperStrip: cockpit.renderHelperStrip as ChatDeps["renderHelperStrip"], stopHelper: cockpit.stopHelper,
      restoredStatus: cockpit.restoredStatus, endNote: cockpit.endNote as ChatDeps["endNote"], runCommand: cockpit.runCommand, renderRunNote: cockpit.renderRunNote,
      renderBranchOrigin, revertMessage, editMessage, modal, field, composerKey, contextFiles: contextFiles as ChatDeps["contextFiles"],
      snapshotPrompt, discardUnusedPastes, restorePrompt, focusComposer, attachmentItem,
      displayResponseIdentity, modelOptions, choices, renderModel, activePermissionPreset, runChat: cockpit.runChat,
      runFollowUp: cockpit.runFollowUp, openCodeComposer, safeFenceFor, insertCodeBlock, clearRecall, stashPrompt,
      get transcriptDetail() { return transcriptDetail; },
      get currentView() { return currentView as ChatDeps["currentView"]; },
      set currentView(value) { currentView = value as LiveView; },
      get turns() { return turns; },
      set turns(value) { turns = value; },
      get guidance() { return guidance as ChatDeps["guidance"]; },
      set guidance(value) { guidance = value as LiveView["guidance"]; },
      get followUps() { return followUps; },
      get helpersOf() { return cockpit.helpersOf; },
      get clockOffset() { return clockOffset; },
      get viewInstalledPlugin() { return deps.plugins.viewInstalledPlugin; },
      get failedSends() { return cockpit.failedSends; },
      get codeComposer() { return deps.composer.codeComposer; },
      get threads() { return deps.threads as ChatDeps["threads"]; },
      get workbench() { return deps.workbench as ChatDeps["workbench"]; },
    });
    currentView = renderer.chatView($("messages"), $("run-status"), $("run-timing"), $("approval")) as LiveView;
    ({ turns, guidance } = currentView);
    followUps = guidanceQueue({ $, el, button, state, request, syncDraft, cards: guidanceCards as QueueDeps["cards"],
      snapshotPrompt, restorePrompt: restorePrompt as QueueDeps["restorePrompt"],
      contextFiles: contextFiles as QueueDeps["contextFiles"], discardUnusedPastes, notice: notice as QueueDeps["notice"],
      announce: message => { $("action-announcement").textContent = message; } });
  }

  // ---- Workbench ------------------------------------------------------------------

  /** What the panels of the workbench ask of the open chat. */
  function workbenchHost(): WorkbenchDeps["chat"] {
    return {
      stream: stream as WorkbenchDeps["chat"]["stream"], toolActivity: renderer.toolActivity, reasoningBlock: renderer.reasoningBlock,
      helperLogo: agent => deps.runtimePicker.runtimeLogo(deps.runtimePicker.modelFamilyLogo(agent.model, agent.name, agent.runtime || "penguin")),
      // Every run in this project can edit the same files, whichever chat it belongs to.
      canRestore: id => state.session?.id === id && !state.busy && !state.operation &&
        ![...runs.values()].some(run => run.sessionId === id || !run.projectId || run.projectId === activeProject()?.id),
      restored(session) {
        if (session?.id === state.session?.id && session?.timeline) {
          const scroll = $("scroll");
          const top = scroll.scrollTop;
          state.session = currentView.session = session;
          renderer.renderMessages();
          scroll.scrollTop = top;
        }
        void deps.sidebar.refreshSessions();
      },
      selection() {
        if (!deps.models.providerRuntime() || state.session?.settings?.model) return;
        const provider = $("provider").value;
        const model = $("model").value;
        if (provider && model) return { provider, model };
      },
      enterToSend: () => state.boot?.defaults.enterToSend,
      lock(active) {
        if (active) state.tracking++;
        state.busy = state.reviewing = active;
        $("run-status").textContent = active ? "Reviewing changes…" : "";
        deps.runtimePicker.syncControls();
      },
      draft(prompt) {
        deps.navigation.show("chat");
        const input = $("prompt");
        // Keep any unsent work and require the ordinary composer submission.
        const combined = [input.value, prompt].filter(Boolean).join("\n\n");
        if (combined.length > input.maxLength) {
          notice("Shorten the current draft before adding this fix prompt.");
          return;
        }
        input.value = combined;
        input.dispatchEvent(new Event("input"));
        input.setSelectionRange(input.value.length - prompt.length, input.value.length - prompt.length);
        deps.composer.focusComposer();
        notice("Review the proposed fix prompt and any existing draft or attachments before sending.", "info");
      },
    };
  }

  // ---- Export and reload ----------------------------------------------------------

  async function downloadSession(id: string) {
    try {
      const response = await request(`/api/sessions/${id}/export`, "GET", undefined, true);
      const url = URL.createObjectURL(await response.blob());
      const link = el("a");
      link.href = url;
      link.download = `penguin-${id}.md`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1200);
    } catch (error) { notice((error as Error).message); }
  }

  // Keep only cursors and the focused run across a reload. Approval arguments,
  // typed answers and uncommitted text remain in memory.
  const reloadSequences = new Map<string, number>();
  let focusedRunId: string | null | undefined;

  /** Reads the saved cursors once and saves them again when the window goes away. */
  function restoreCursors() {
    try {
      const saved: { sequences?: Array<[string, number]>; focus?: string | null } = JSON.parse(sessionStorage.getItem("penguin-run-cursors") ?? "{}");
      for (const [id, seq] of saved.sequences ?? []) reloadSequences.set(id, seq);
      focusedRunId = saved.focus;
    } catch { /* The registry snapshot also works without a saved cursor. */ }
    sessionStorage.removeItem("penguin-run-cursors");
    window.addEventListener("pagehide", () => {
      deps.navigation.saveViews();
      const sequences = [...runs.values()].filter(view => view.id).map(view => [view.id, view.lastSeq]);
      if (sequences.length) sessionStorage.setItem("penguin-run-cursors", JSON.stringify({
        sequences, focus: state.view === "chat" && currentView.running ? currentView.id : null,
      }));
    });
  }

  return {
    detailControl, cycleDetailLevel, savedNotice, markNextRun, syncNextRunNote, runs, outcomes, guidanceCards, runFor, navigationLocked,
    mountRuns, workbenchHost, downloadSession, reloadSequences, restoreCursors,
    get transcriptDetail() { return transcriptDetail; },
    get currentView() { return currentView; },
    get guidance() { return guidance; },
    get followUps() { return followUps; },
    get runSummaries() { return runSummaries; },
    get clockOffset() { return clockOffset; },
    set clockOffset(value) { clockOffset = value; },
    get cockpit() { return cockpit; },
    get renderer() { return renderer; },
    get focusedRunId() { return focusedRunId; },
  };
}
