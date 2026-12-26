import { ariaShortcut, destinationOf, layoutCommands, matchesKey, shortcut } from "./commands.js";
import { draftPreview } from "./chat-links.js";
import { mountChatFind } from "./chat-find.js";
import { mountSkills } from "./skills-ui.js";
import { mountDictation } from "./dictation-ui.js";
import { formatDuration } from "./chat-activity.js";
import hljs from "highlight.js/lib/common";
import { mountThreads, displayText } from "./threads-ui.js";
import { mountWorkbench } from "./workbench-ui.js";
import { desktopModelName, formatModelName, modelPreference } from "../llm/model-names.js";
import { reasoningLevels } from "../llm/reasoning.js";
import { isReservedOrchestratorName } from "../runtime/orchestrator-tools.js";
import { mountCatalog, mountModelAtelier } from "./settings-ui.js";
import { mountApiClient } from "./api-client.js";
import { mountOnboarding } from "./onboarding-ui.js";
import { mountCommandPalette } from "./command-palette-ui.js";
import { mountApprovals } from "./approvals-ui.js";
import { dockOf } from "./run-cockpit-dock.js";
import { mountRunLanes } from "./run-lanes-ui.js";
import { mountRunSlots } from "./run-slots-ui.js";
import { mountSettingsRail } from "./settings-rail-ui.js";
import { mountComposerPalettes } from "./composer-palettes-ui.js";
import { mountPluginsSettings } from "./plugins-settings-ui.js";
import { mountMcpProviders } from "./mcp-providers-ui.js";
import { mountIntegrationsHub } from "./integrations-hub-ui.js";
import { mountRuntimePicker } from "./runtime-picker-ui.js";
import { mountPermissionsTrust } from "./permissions-trust-ui.js";
import { mountComposer } from "./composer-ui.js";
import { mountContextMenu } from "./context-menu.js";
import { mountSidebar } from "./sidebar-ui.js";
import { mountNotices } from "./notices-ui.js";
import {
  $, button, choices, copyText, el, field, fitComposerMenus, highlightMatch, icon, mountDialogs, mountPluginIcons, pretty, rankedMatches,
  record, statePanel, trackDisclosure, usageTable,
} from "./app-dom.js";
import { mountAppBoot, reasonLabels } from "./app-boot.js";
import { mountAppChat } from "./app-chat.js";
import { mountAppKeyboard } from "./app-keyboard.js";
import { effortLabel, formatTokens, mountAppModels, tokenUsageTable } from "./app-models.js";
import { mountAppNavigation, routeAnchor, routeChatId, routeSection, safeRouteFilePath } from "./app-navigation.js";
import { modeOptions, mountAppSettings } from "./app-settings.js";
import { mountAppSources } from "./app-sources.js";
import type { AppContext, CockpitDeps, LiveView } from "./app-types.js";
import type { DesktopState, FocusRunTarget, ProjectRecord } from "./renderer-types.js";

// The renderer entry: it creates the shared state, mounts every module of the window once and hands
// each one what it uses of the others.
//
// The app-*.ts parts only define their functions when they are mounted. Their listeners follow in
// steps such as `bindForms`, because listeners on the same target run in the order they were added.

// Modules declare only the part of a shared object they use, and some declare it more loosely or
// more strictly than its owner. The mount calls below name the expected type where the two differ.
type ComposerDeps = Parameters<typeof mountComposer>[0];
type SidebarDeps = Parameters<typeof mountSidebar>[0];
type RuntimeDeps = Parameters<typeof mountRuntimePicker>[0];
type TrustDeps = Parameters<typeof mountPermissionsTrust>[0];
type HubDeps = Parameters<typeof mountIntegrationsHub>[0];
type PluginsDeps = Parameters<typeof mountPluginsSettings>[0];
type PaletteDeps = Parameters<typeof mountComposerPalettes>[0];
type McpDeps = Parameters<typeof mountMcpProviders>[0];
type ApprovalsDeps = Parameters<typeof mountApprovals>[0];
type SkillsDeps = Parameters<typeof mountSkills>[0];
type SearchDeps = Parameters<typeof mountCommandPalette>[0];
type MenuDeps = Parameters<typeof mountContextMenu>[0];
type OnboardingDeps = Parameters<typeof mountOnboarding>[0];

// ---- Shared state ---------------------------------------------------------------

const notice = mountNotices({ $, el, button, icon });

document.addEventListener("scroll", ({ target }) => {
  if (target instanceof Element) target.classList.add("scrolling");
}, true);
document.addEventListener("scrollend", ({ target }) => {
  if (target instanceof Element) target.classList.remove("scrolling");
}, true);

const pluginIconPattern = /^\/(?:plugin-logos\/[a-z0-9-]+\.svg|api\/(?:plugins\/(?:claude-local\/)?|skills\/[a-z0-9-]+\/)icon\?[a-zA-Z0-9_%&=.+-]+)$/;

const { token, request, sendRequest, stream, readEvents } = mountApiClient<ProjectRecord | undefined, LiveView>({
  sessionInProject, activeProject, markNextRun: result => chat.markNextRun(result), reattachRun: (view, event) => cockpit.reattachRun(view as CockpitDeps["currentView"], event),
  reasonLabels,
});

const state: DesktopState = {
  boot: null, sessions: [], session: null, view: "chat", busy: false, operation: false, steer: false, tracking: 0, stopDeleting: null,
  draftModel: null, agents: new Map(), agentHistory: [],
  permissionConfirmedFullAccess: false,
  contextDrafts: new Map(), drafts: new Map(), picking: false, liveModel: null,
  commands: [], commandsKey: "", commandsLoading: false, commandsPending: "",
};

const chatFind = mountChatFind($("chat-find"), $("scroll"), () => chat.renderer.drawEarlier(0));
const previewLinks = draftPreview($("draft-links"), icon);

function sessionInProject(project: ProjectRecord | undefined) {
  const session = state.session;
  return session && project && (!session.projectId || session.projectId === project.id) ? session : null;
}

function activeProject() {
  return state.boot?.projects.find(({ id }) => id === state.boot!.projectId);
}

// Configuration changes apply to the next run, so only exclusive operations lock settings.
const settingsBusy = () => state.operation;

let modelSave: Promise<void> = Promise.resolve();
let permissionSave: Promise<void> | undefined;
let nonGitProject: string | undefined;
let sessionsLoaded = false, refreshCommandPalette: () => void = () => {};
// A run can end while a plugin change is still saving. Its queued follow-up waits.
let pluginChange: Promise<void> = Promise.resolve();

let catalogData: McpDeps["catalogData"];
let catalogRequest = 0;

const prependPluginIcon = mountPluginIcons({ pluginIconPattern, request, showBlobImage: (image, blob) => composer.showBlobImage(image, blob) });
const { modal, browsePath, returnFocus } = mountDialogs({ state, notice, activeProject, rowFocus: (list, attribute) => sidebar.rowFocus(list, attribute) });

const app: AppContext = {
  state, request, stream, readEvents, notice, modal, browsePath, prependPluginIcon, chatFind, activeProject, sessionInProject, settingsBusy,
  get modelSave() { return modelSave; },
  get permissionSave() { return permissionSave; },
  get pluginChange() { return pluginChange; },
  get catalogData() { return catalogData; },
  get catalogRequest() { return catalogRequest; },
  set catalogRequest(value) { catalogRequest = value; },
  get navigation() { return navigation; },
  get settings() { return settings; },
  get models() { return models; },
  get chat() { return chat; },
  get keyboard() { return keyboard; },
  get sources() { return sources; },
  get boot() { return boot; },
  get composer() { return composer; },
  get sidebar() { return sidebar; },
  get runtimePicker() { return runtimePicker; },
  get permissions() { return permissions; },
  get cockpit() { return cockpit; },
  get renderer() { return renderer; },
  get hub() { return hub; },
  get plugins() { return plugins; },
  get palettes() { return palettes; },
  get dictation() { return dictation; },
  get mcp() { return mcp; },
  get approvals() { return approvals; },
  get runSlots() { return runSlots; },
  get runLanes() { return runLanes; },
  get settingsRail() { return settingsRail; },
  get skills() { return skills; },
  get openCommandPalette() { return openCommandPalette; },
  get threads() { return threads; },
  get workbench() { return workbench; },
  get onboarding() { return onboarding; },
};

// ---- Parts of the app -----------------------------------------------------------

const sources = mountAppSources(app);
const { renderSources, refreshMemory } = sources;
const models = mountAppModels(app);
const {
  pendingHandoff, vendorDrafts, renderModel, showUsage, runtimeNames, activeRuntime, runtimeInfo, vendorKey, catalogKey, catalog, providerRuntime,
  sessionRuntime, modelOptions, syncReasoningControls, projectContext, handoffs, profiles, effort,
} = models;
const keyboard = mountAppKeyboard(app);
const { closeMentions, loadCommands, mentions, mentionRange, slash, showShortcuts, transientMenus } = keyboard;
const navigation = mountAppNavigation(app);
const { cancelRouteRestore, updateRoute, restoreRoute, show, syncModalBackground, selectedSection } = navigation;
const boot = mountAppBoot(app);
const { reloadBoot, save, discover } = boot;
const settings = mountAppSettings(app);
const { syncDefaultPermission, manualForms, loadRuntimeSettings, saveRuntimeSettings, selectSettings, saveRunDefaults } = settings;
const chat = mountAppChat(app);
const { detailControl, cycleDetailLevel, downloadSession, syncNextRunNote, savedNotice, runs, navigationLocked } = chat;

// ---- Composer, sidebar and chat -------------------------------------------------

const composer: ReturnType<typeof mountComposer> = mountComposer({
  ariaShortcut, $, icon, request, state, el, button, notice, activeProject, closeMentions, modal,
  get syncDraft() { return runtimePicker.syncDraft; },
  get syncControls() { return runtimePicker.syncControls; },
  get canQueueAfterRun() { return runtimePicker.canQueueAfterRun; },
  get sendAction() { return runtimePicker.sendAction; },
  get runs() { return chat.runs; },
  get guidanceCards() { return chat.guidanceCards as ComposerDeps["guidanceCards"]; },
  get failedSends() { return cockpit.failedSends; },
  get outcomes() { return chat.outcomes; },
  get sameAttachments() { return cockpit.sameAttachments; },
  get removeFailure() { return cockpit.removeFailure; },
  get runChat() { return cockpit.runChat; },
  get queuedFor() { return renderer.queuedFor as ComposerDeps["queuedFor"]; },
  get currentView() { return chat.currentView; },
  get guidance() { return chat.guidance; },
  get followUps() { return chat.followUps; },
  get updateMentions() { return palettes.updateMentions; },
  get openSkillPicker() { return palettes.openSkillPicker; },
  get closeSlash() { return palettes.closeSlash; },
  get updateSlash() { return palettes.updateSlash; },
  get updateCommandHint() { return palettes.updateCommandHint; },
});
const { composerKey, clearChatDrafts, focusComposer, resetCodeComposer, syncPromptContext, scheduleDraftSave, replaceRange, addMention } = composer;

const sidebar: ReturnType<typeof mountSidebar> = mountSidebar({
  displayText, $, icon, request, sendRequest, state: state as SidebarDeps["state"], el, button,
  chatFind: chatFind as SidebarDeps["chatFind"], detailControl,
  cycleDetailLevel, notice, cancelRouteRestore, updateRoute, restoreRoute, show, activeProject,
  pendingHandoff, vendorDrafts, composerKey, clearChatDrafts, focusComposer, resetCodeComposer,
  loadCommands, closeMentions, modal, field, browsePath, renderSources, refreshMemory, renderModel,
  reloadBoot, syncModalBackground, downloadSession, showUsage, trackDisclosure,
  get restoringRoute() { return navigation.restoringRoute; },
  get routeSaveHold() { return navigation.routeSaveHold; },
  set routeSaveHold(value) { navigation.routeSaveHold = value; },
  get sessionsLoaded() { return sessionsLoaded; },
  set sessionsLoaded(value) { sessionsLoaded = value; },
  get refreshCommandPalette() { return refreshCommandPalette; },
  get syncSessionControls() { return runtimePicker.syncSessionControls; },
  get syncControls() { return runtimePicker.syncControls; },
  get syncDraft() { return runtimePicker.syncDraft; },
  get renderPermission() { return permissions.renderPermission; },
  get runs() { return chat.runs; },
  get outcomes() { return chat.outcomes; },
  get runFor() { return chat.runFor; },
  get navigationLocked() { return chat.navigationLocked; },
  get helpersOf() { return cockpit.helpersOf as SidebarDeps["helpersOf"]; },
  get runChat() { return cockpit.runChat; },
  get followingChat() { return renderer.followingChat; },
  get responseNode() { return renderer.responseNode; },
  get syncJump() { return renderer.syncJump; },
  get timelineFallback() { return renderer.timelineFallback as SidebarDeps["timelineFallback"]; },
  get mountConversation() { return renderer.mountConversation as SidebarDeps["mountConversation"]; },
  get currentView() { return chat.currentView; },
  get updateCommandHint() { return palettes.updateCommandHint; },
  get closeSlash() { return palettes.closeSlash; },
  get effort() { return models.effort; },
  get threads() { return threads; },
  get workbench() { return workbench; },
});
const {
  worktreeBadge, rowFocus, newChat, openSession, renderSessions, closeSidebar, changeProject, sessionStatus, cleanPaletteRecents, recentItems,
  saveRecent, hideSessionPreview, refreshSessions, resetChat, projectEditor,
} = sidebar;

const runtimePicker: ReturnType<typeof mountRuntimePicker> = mountRuntimePicker({
  $, el, button, icon, state, request, notice, shortcut: shortcut as RuntimeDeps["shortcut"],
  ariaShortcut: ariaShortcut as RuntimeDeps["ariaShortcut"], desktopModelName, previewLinks,
  syncNextRunNote, syncDefaultPermission, activeProject, runtimeNames, pendingHandoff, activeRuntime,
  runtimeInfo, vendorDrafts, vendorKey, catalogKey, catalog, providerRuntime, sessionRuntime,
  worktreeBadge, focusComposer, syncPromptContext, modelOptions, choices, syncReasoningControls,
  renderModel, projectContext, fitComposerMenus, scheduleDraftSave,
  get renderPermission() { return permissions.renderPermission; },
  get routeReady() { return navigation.routeReady; },
  get modelSave() { return modelSave; },
  set modelSave(value) { modelSave = value; },
  get nonGitProject() { return nonGitProject; },
  get runs() { return chat.runs; },
  get runFor() { return chat.runFor; },
  get navigationLocked() { return chat.navigationLocked; },
  get settingsBusy() { return settingsBusy; },
  get refreshQueueRail() { return renderer.refreshQueueRail; },
  get currentView() { return chat.currentView; },
  get guidance() { return chat.guidance; },
  get pendingContext() { return composer.pendingContext; },
  get pendingAttachments() { return composer.pendingAttachments; },
  get attachedSkills() { return composer.attachedSkills as RuntimeDeps["attachedSkills"]; },
  get profiles() { return models.profiles; },
  get effort() { return models.effort; },
  get effortLabel() { return effortLabel; },
  get providerDialog() { return mcp.providerDialog; },
  get permissionSave() { return permissionSave; },
  get workbench() { return workbench as RuntimeDeps["workbench"]; },
});
const { loadRuntimeModels, describeDisabled, syncControls, modelFamilyLogo, runtimeLogo, syncDraft, canQueueAfterRun } = runtimePicker;

const permissions: ReturnType<typeof mountPermissionsTrust> = mountPermissionsTrust({
  $, el, button, icon, state: state as TrustDeps["state"], request, notice,
  ariaShortcut: ariaShortcut as TrustDeps["ariaShortcut"], formatModelName, modeOptions, manualForms,
  syncDefaultPermission, loadRuntimeSettings, saveRuntimeSettings, show,
  activeProject: activeProject as TrustDeps["activeProject"], runtimeNames,
  handoffs, pendingHandoff, activeRuntime, runtimeInfo, vendorDrafts, vendorKey, catalog,
  providerRuntime, loadRuntimeModels, describeDisabled: describeDisabled as TrustDeps["describeDisabled"], syncControls,
  closeMentions, modal, field: field as TrustDeps["field"],
  selectSettings, copyText, renderModel, reloadBoot,
  get runtimeSettings() { return settings.runtimeSettings as TrustDeps["runtimeSettings"]; },
  get savingDefaultPermission() { return settings.savingDefaultPermission; },
  set savingDefaultPermission(value) { settings.savingDefaultPermission = value; },
  get closeSlash() { return palettes.closeSlash; },
  get updateCommandHint() { return palettes.updateCommandHint; },
  get renderAppearance() { return settings.renderAppearance; },
  get settingsUi() { return settings.settingsUi; },
  get profiles() { return models.profiles; },
  get effort() { return models.effort; },
  get permissionSave() { return permissionSave; },
  set permissionSave(value) { permissionSave = value; },
  get agentForm() { return settings.agentForm; },
  get restoreRuntimeForm() { return settings.restoreRuntimeForm; },
  get notificationForm() { return settings.notificationForm; },
  get composerForm() { return settings.composerForm; },
});
const { manageTrust, permissionPresets, defaultPermissionPreset, permissionShell, trustDescription } = permissions;

chat.mountRuns();
const { cockpit, renderer } = chat;

// ---- Integrations ---------------------------------------------------------------

const hub: ReturnType<typeof mountIntegrationsHub> = mountIntegrationsHub({
  $, el, button, icon, state, request, notice, statePanel, activeProject, reasonLabels, rowFocus,
  show, settingsBusy, manageTrust, mountCatalog: mountCatalog as HubDeps["mountCatalog"], modelFamilyLogo, reloadBoot, save, syncControls,
  runtimeNames, runtimeLogo, runtimeInfo, focusComposer, layoutCommands, shortcut: shortcut as HubDeps["shortcut"], destinationOf,
  newChat, cycleDetailLevel, selectSettings, displayText, routeChatId, routeSection, routeAnchor,
  get settingsUi() { return settings.settingsUi; },
  get skills() { return skills; },
  get renderAppearance() { return settings.renderAppearance; },
  get profiles() { return models.profiles; },
  get providerDialog() { return mcp.providerDialog as HubDeps["providerDialog"]; },
  get mcpDialog() { return mcp.mcpDialog as HubDeps["mcpDialog"]; },
  get hookDialog() { return mcp.hookDialog; },
  get installPlugin() { return plugins.installPlugin; },
  get showPluginView() { return plugins.showPluginView as HubDeps["showPluginView"]; },
  get showMcpCatalog() { return mcp.showMcpCatalog; },
  get importSkill() { return mcp.importSkill; },
  get editorButton() { return plugins.editorButton as HubDeps["editorButton"]; },
  get renderServers() { return mcp.renderServers; },
  get threads() { return threads; },
  get workbench() { return workbench; },
  get transcriptDetail() { return chat.transcriptDetail; },
});
const {
  statusChip, integrationItemFor, renderIntegrationsOverview, catalogUi, mcpStepper, runtimeMatrix, applyHubFilter, insertComposerCommand,
  integrationStatusLabel, integrationReasonLabel, openIntegration, layoutActions, paletteCommands, paletteHit,
} = hub;

const plugins: ReturnType<typeof mountPluginsSettings> = mountPluginsSettings({
  $, el, button, icon, state: state as PluginsDeps["state"], request, notice,
  savedNotice: savedNotice as PluginsDeps["savedNotice"], statePanel, prependPluginIcon,
  modal, field, browsePath, record, choices, describeDisabled: describeDisabled as PluginsDeps["describeDisabled"], syncControls,
  reloadBoot,
  statusChip, integrationItemFor, renderIntegrationsOverview,
  get catalogLink() { return mcp.catalogLink; },
  get pluginChange() { return pluginChange; },
  set pluginChange(value) { pluginChange = value; },
});
const { viewInstalledPlugin, editorButton } = plugins;

const palettes: ReturnType<typeof mountComposerPalettes> = mountComposerPalettes({
  $, el, button, icon, state, request, notice, displayText, prependPluginIcon, rankedMatches, statePanel,
  statusChip, modal, activeProject, runtimeInfo, integrationItemFor, show, viewInstalledPlugin,
  mentions, mentionRange, closeMentions, slash, composerKey, replaceRange, addMention: addMention as PaletteDeps["addMention"],
  syncControls, syncDraft, focusComposer, canQueueAfterRun,
  get promptEditor() { return composer.promptEditor; },
  get codeComposer() { return composer.codeComposer; },
});
const { selectMention } = palettes;

$("dialog").addEventListener("close", returnFocus);

settings.mountPages();

const dictation = mountDictation({ $, el, button, icon, request, notice, focusComposer, settings: settings.settingsUi,
  token: () => token, shortcut: { toString: () => shortcut("dictate") }, openSettings: () => { show("settings"); selectSettings("voice"); },
  inChat: () => state.view === "chat", draftKey: composerKey, insert: composer.insertDictation,
  projectId: () => activeProject()?.id, projectName: () => displayText(activeProject()?.name ?? ""),
  // Only Code Penguin's own runtime offers its model for correcting the text.
  textModel: () => providerRuntime() && $("provider").value && $("model").value
    ? { provider: $("provider").value, model: $("model").value } : null,
});

const mcp: ReturnType<typeof mountMcpProviders> = mountMcpProviders({
  $, el, button, icon, state: state as McpDeps["state"], request, notice, savedNotice, statePanel, modal, field,
  editorButton: editorButton as McpDeps["editorButton"],
  mountModelAtelier: mountModelAtelier, settingsUi: settings.settingsUi, selectSettings, selectedSection,
  settingsBusy, describeDisabled, catalogUi,
  save, saveRunDefaults, reloadBoot, syncControls, profiles, modelPreference, desktopModelName, formatModelName,
  modelFamilyLogo, formatTokens, effortLabel, reasoningLevels,
  providerRuntime, displayText, effort, choices,
  modelOptions, show, activeProject, usageTable, isReservedOrchestratorName, rowFocus, discover, record,
  statusChip, integrationItemFor, mcpStepper, runtimeMatrix, applyHubFilter, copyButton: renderer.copyButton, markdown: renderer.markdown,
  browsePath, manageTrust, focusComposer, openSession,
  get catalogData() { return catalogData; },
  set catalogData(value) { catalogData = value; },
  get catalogRequest() { return catalogRequest; },
  set catalogRequest(value) { catalogRequest = value; },
});
const { providerDialog, testProviderConnection } = mcp;

const approvals = mountApprovals({
  $, el, button, icon, state, outcomes: chat.outcomes, approvalCache: cockpit.approvalCache,
  mayReply: (requestId, runId) => runLanes.mayReply(requestId, runId),
  request, notice, pretty, codeLines: renderer.codeLines, formatModelName, runs: runs as ApprovalsDeps["runs"],
  updateRunCount: cockpit.updateRunCount, updateTimers: cockpit.updateTimers, restoredStatus: cockpit.restoredStatus, renderSessions,
  runTitle: cockpit.runTitle, focusRun: cockpit.focusRun, closeSidebar, focusComposer,
  get currentView() { return chat.currentView as ApprovalsDeps["currentView"]; },
  get runSummaries() { return chat.runSummaries; },
  get clockOffset() { return chat.clockOffset; },
  set clockOffset(value) { chat.clockOffset = value; },
  get workbench() { return workbench; },
  onInboxUpdate() {
    runSlots.sync();
    runLanes.sync();
  },
});

const runSlots = mountRunSlots({
  $, el, state,
  get runSummaries() { return chat.runSummaries; },
  get approvalCount() { return approvals.inboxItems.length; },
});

const runLanes = mountRunLanes({
  $, el, button, statePanel, request, notice, state, activeProject,
  runs: runs as Parameters<typeof mountRunLanes>[0]["runs"],
  runFor: id => chat.runFor(id) as Parameters<typeof mountRunLanes>[0]["currentView"] | undefined,
  get currentView() { return chat.currentView as Parameters<typeof mountRunLanes>[0]["currentView"]; },
  get runSummaries() { return chat.runSummaries; },
  runTitle: cockpit.runTitle, runPhase: cockpit.runPhase, runtimeNames,
  focusRun: cockpit.focusRun, refreshLane: cockpit.refreshLane, restoreRuns: cockpit.restoreRuns,
  show, focusComposer,
  transcript: {
    el, icon,
    timelineFallback: renderer.timelineFallback as Parameters<typeof mountRunLanes>[0]["transcript"]["timelineFallback"],
    appendUser: renderer.appendUser as Parameters<typeof mountRunLanes>[0]["transcript"]["appendUser"],
    messageNode: renderer.messageNode as Parameters<typeof mountRunLanes>[0]["transcript"]["messageNode"],
    placeResponse: renderer.placeResponse as Parameters<typeof mountRunLanes>[0]["transcript"]["placeResponse"],
    toolActivity: renderer.toolActivity as Parameters<typeof mountRunLanes>[0]["transcript"]["toolActivity"],
    finishTool: renderer.finishTool as Parameters<typeof mountRunLanes>[0]["transcript"]["finishTool"],
    runtimeActivity: renderer.runtimeActivity as Parameters<typeof mountRunLanes>[0]["transcript"]["runtimeActivity"],
    appendSavedActivities: renderer.appendSavedActivities as Parameters<typeof mountRunLanes>[0]["transcript"]["appendSavedActivities"],
    runtimeDivider: renderer.runtimeDivider as Parameters<typeof mountRunLanes>[0]["transcript"]["runtimeDivider"],
    modelIdentity: renderer.modelIdentity as Parameters<typeof mountRunLanes>[0]["transcript"]["modelIdentity"],
  },
});

const settingsRail = mountSettingsRail({ $, state, show, focusComposer });

// ---- Controls -------------------------------------------------------------------

navigation.bindControls();
$("project-trust").onclick = manageTrust;
$("reasoning-mode").onchange = models.changeReasoning;
$("refresh-memory").onclick = refreshMemory;
$("add-note").onclick = () => sources.noteEditor();
$("import-note").onclick = sources.importNote;
$("dialog-x").onclick = $("cancel").onclick = () => $("dialog").close();
$("dialog").addEventListener("cancel", (event) => {
  if ($("cancel").disabled) event.preventDefault();
});
$("edit-attachments").onclick = () => sources.sourceEditor(false);
$("edit-project-sources").onclick = () => sources.sourceEditor(true);
settings.bindForms();
$("dialog").addEventListener("close", () => {
  for (const field of $("dialog-body").querySelectorAll<HTMLInputElement>('input[type="password"]')) field.value = "";
});
$("add-provider").onclick = () => providerDialog();
$("install-plugin").onclick = plugins.installPlugin;
for (const view of ["installed", "catalog", "claude"] as const) {
  $(`plugins-${view}-tab`).onclick = () => plugins.showPluginView(view);
}
$("plugin-catalog-search").oninput = plugins.renderPluginCatalog;
$("plugin-catalog-category").onchange = plugins.renderPluginCatalog;
$("plugin-catalog-format").onchange = plugins.renderPluginCatalog;
$("refresh-claude-plugins").onclick = () => plugins.loadPluginView("claude");
$("add-mcp").onclick = () => mcp.mcpDialog();
$("mcp-configured-tab").onclick = () => mcp.showMcpCatalog(false);
$("mcp-catalog-tab").onclick = () => mcp.showMcpCatalog(true);
$("mcp-search").oninput = mcp.renderMcpCatalog;
$("mcp-category").onchange = () => { mcp.renderMcpCatalog(); syncControls(); };
const skills = mountSkills({ $, el, button, icon, statePanel, field, modal, request, notice, show, manageTrust, activeProject,
  state, prependPluginIcon, viewInstalledPlugin: viewInstalledPlugin as SkillsDeps["viewInstalledPlugin"], rowFocus, statusChip,
  rendered: () => applyHubFilter("skills"),
  async changed() {
    state.commandsKey = "";
    void loadCommands();
    await plugins.refreshIntegrationCounts().catch(error => notice(error.message));
  },
});
$("import-skill").onclick = mcp.importSkill;
$("add-hook").onclick = () => mcp.hookDialog();
$("discover").onclick = () => void discover();
$("context-indicator").onclick = models.showContext;
$("usage-open").onclick = $("settings-usage").onclick = () => showUsage();
$("settings-limits").onclick = () => showUsage(true);

const menuBounds = new ResizeObserver(fitComposerMenus);
menuBounds.observe($("composer"));
menuBounds.observe($("chat"));

// ---- Commands, threads and workbench --------------------------------------------

const openCommandPalette = mountCommandPalette({
  $, el, button, icon, state: state as SearchDeps["state"], request, notice, displayText,
  matchesKey: matchesKey as SearchDeps["matchesKey"], ariaShortcut: ariaShortcut as SearchDeps["ariaShortcut"],
  activeProject: activeProject as SearchDeps["activeProject"], changeProject: changeProject as SearchDeps["changeProject"],
  navigationLocked, manageTrust, sessionInProject: sessionInProject as SearchDeps["sessionInProject"], sessionStatus,
  cleanPaletteRecents, recentItems: recentItems as SearchDeps["recentItems"], saveRecent, routeChatId, routeSection, routeAnchor,
  safeRouteFilePath,
  insertComposerCommand, show, selectSettings, integrationStatusLabel, integrationReasonLabel, openIntegration,
  newChat, openSession, hideSessionPreview, layoutActions, runTitle: cockpit.runTitle, runPhase: cockpit.runPhase, focusRun: cockpit.focusRun,
  highlightMatch, rankedMatches, showShortcuts, paletteCommands, paletteHit: paletteHit as SearchDeps["paletteHit"],
  get sessionsLoaded() { return sessionsLoaded; },
  get inboxItems() { return approvals.inboxItems as SearchDeps["inboxItems"]; },
  get runSummaries() { return chat.runSummaries; },
  get threads() { return threads; },
  get workbench() { return workbench; },
  set refreshCommandPalette(refresh: () => void) { refreshCommandPalette = refresh; },
});

keyboard.bindKeys();

const threads = mountThreads({ $, el, button, icon, field, modal, request, notice, state, activeProject, openSession,
  refreshSessions, renderSessions, resetChat, clearChatDrafts, runtimeLogo, runtimeNames, usageTable, tokenUsageTable, formatDuration });

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !state.busy && state.sessions.some(item => item.id === state.session?.id && item.unread)) void threads.shown();
});

const workbench = mountWorkbench({ $, modal, syncModalBackground, el, button, statePanel, icon, request, hljs, transientMenus, markdown: renderer.markdown, notice, formatDuration, serverNow: cockpit.serverNow, stopHelper: cockpit.stopHelper,
  leaveSettings: () => show("chat"),
  browserHost: { element: $("browser-viewport"), tab: "browser" },
  onNavigate: push => { cancelRouteRestore(); updateRoute(push); },
  documents: { field, modal, copyButton: renderer.copyButton, codeLabel: renderer.codeLabel, openSession, native: () => state.boot?.native as boolean,
    openNote(id, name) {
      show("memory");
      void sources.readNote(id, name);
    },
  },
  repositoryChanged(id, repository) {
    if (activeProject()?.id !== id) return;
    nonGitProject = repository ? undefined : id;
    runtimePicker.syncWorktreeButton();
    // Git was read again, after a Git write or a change on disk, so the branch may differ.
    void sidebar.refreshBranch();
  },
  syncProject: async workspaceChanged => {
    await changeProject();
    if (workspaceChanged && state.session?.id) await sidebar.refreshChatWorkspace(state.session.id);
  },
  sessionTitleChanged(sessionId, title, titleSource) {
    if (state.session?.id === sessionId && !state.session.renamed && state.session.titleSource !== "user") {
      state.session.title = title;
      state.session.titleSource = titleSource;
      updateRoute();
    }
    const item = state.sessions.find(({ id }) => id === sessionId);
    if (item && item.titleSource !== "user") {
      item.title = title;
      item.titleSource = titleSource;
      renderSessions();
    }
  },
  chat: chat.workbenchHost(),
});

mountContextMenu({ notice, copyText, chatKey: composerKey, focusComposer,
  selectMention: selectMention as MenuDeps["selectMention"], replaceRange, workbench: workbench as MenuDeps["workbench"],
  canAttach: () => Boolean(activeProject() && !state.picking && !composer.codeComposer.open && runtimeInfo()?.features.localTools) });

// ---- Start ----------------------------------------------------------------------

chat.restoreCursors();

const onboarding: ReturnType<typeof mountOnboarding> = mountOnboarding({
  $, el, button, icon, field, modal, statePanel, statusChip, request, notice, state,
  activeProject, changeProject: changeProject as OnboardingDeps["changeProject"], projectEditor, navigationLocked, show,
  focusComposer, reloadBoot,
  profiles, providerRuntime, providerDialog: providerDialog as OnboardingDeps["providerDialog"],
  testProviderConnection: testProviderConnection as OnboardingDeps["testProviderConnection"], modelOptions, choices, save,
  permissionPresets, defaultPermissionPreset, permissionShell, trustDescription,
  get routeReady() { return navigation.routeReady; },
  get permissionSave() { return permissionSave; },
  runtimeReady: () => {
    const info = runtimeInfo();
    return info ? info.installed : null;
  },
  currentDock: () => dockOf(chat.currentView as Parameters<typeof dockOf>[0]),
});

const desktopReady = boot.start();
window.penguinDesktop?.onFocusRun?.(async (target: FocusRunTarget) => {
  await desktopReady;
  await cockpit.focusRun(target);
});
