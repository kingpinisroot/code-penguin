import { keymap, shortcut, ariaShortcut, matchesKey, layoutCommands, destinationOf } from "./commands.js";
import { draftPreview } from "./chat-links.js";
import { mountChatFind } from "./chat-find.js";
import { mountSkills } from "./skills-ui.js";
import { mountTurnRail } from "./turn-rail.js";
import { mountDictation } from "./dictation-ui.js";
import { conversationTurns, retainedTurns, toolOutcome, screenshotInfo } from "./chat-turns.js";
import { activityDisclosures, activityIcons, addActivityTime, ansiOutput, appendActivity, appendReasoning, backgroundDelivery, conversationActivity, elapsedTime, formatDuration, helperActivity, helperDetail, helperState, helperStatus, openActivity, placeDocument, presentTense, refreshActivity, responseDiff, settleActivity, sourceLink, startActivity, testSummary, toolLifecycle, updateActivityTimers } from "./chat-activity.js";
import { responseVariants } from "../sessions/variants.js";
import { guidanceQueue } from "./chat-guidance.js";
import { marked } from "marked";
import hljs from "highlight.js/lib/common";
import { mountThreads, displayText } from "./threads-ui.js";
import { mountWorkbench } from "./workbench-ui.js";
import { desktopModelName, formatModelName, modelPreference } from "../llm/model-names.js";
import { reasoningLevels } from "../llm/reasoning.js";
import { isReservedOrchestratorName } from "../runtime/orchestrator-tools.js";
import { latestModel, contextUsage, responseIdentity } from "./model-usage.js";
import { mountAppearance } from "./appearance.js";
import { mountCatalog, mountModelAtelier, mountSettings } from "./settings-ui.js";
import { mountApiClient } from "./api-client.js";
import { mountOnboarding } from "./onboarding-ui.js";
import { mountCommandPalette } from "./command-palette-ui.js";
import { createChatMarkdown, codeOnly } from "./chat-markdown.js";
import { mountApprovals } from "./approvals-ui.js";
import { mountComposerPalettes } from "./composer-palettes-ui.js";
import { mountPluginsSettings } from "./plugins-settings-ui.js";
import { mountMcpProviders } from "./mcp-providers-ui.js";
import { mountIntegrationsHub } from "./integrations-hub-ui.js";
import { mountChatRenderer } from "./chat-renderer.js";
import { mountRuntimePicker } from "./runtime-picker-ui.js";
import { mountPermissionsTrust } from "./permissions-trust-ui.js";
import { mountComposer } from "./composer-ui.js";
import { mountContextMenu } from "./context-menu.js";
import { mountSidebar } from "./sidebar-ui.js";
import { mountRunCockpit } from "./run-cockpit-ui.js";
import { mountNotices } from "./notices-ui.js";
import type { ProviderStatus } from "../llm/provider.js";
import type { reasoningStatus } from "../llm/reasoning.js";
import type { ResolvedCapability } from "../runtime/capabilities.js";
import type { AgentSettings, AUTONOMY_RANGES, ProjectContext } from "../runtime/settings.js";
import type { RuntimeSelection } from "../runtime/agent.js";
import type { EnforcementReport } from "../sandbox/contract.js";
import type { CommandKey, KeyBinding } from "./commands.js";
import type { IntegrationStatus } from "./integrations.js";
import type { ChatTokenUsage, ContextUsage, ResponseModel, TokenCounts } from "./model-usage.js";
import type {
  BootPayload, CommandItem, DesktopState, ElementText, FieldOptions, FocusRunTarget, HttpMethod, ModelSelection, NextRunResult,
  PendingHandoff, PermissionPreset, ProjectRecord, ReasoningMode, RunSummary, RuntimeDescriptor, RuntimeId,
  SessionDetail, ShellMode, ShortcutBindings, SourceKind, StatePanelOptions, ViewName,
} from "./renderer-types.js";
import type { SettingsEntity, SettingsSummaryCard, SettingsAttentionItem } from "./settings-ui.js";
import type { ViewState } from "./ui-state.js";
import type { WallpaperState } from "./wallpaper.js";

// ---- Elements -------------------------------------------------------------------

/** A menu whose first child is its summary. */
interface PickerElement extends HTMLDetailsElement { readonly firstElementChild: HTMLElement }
/** A form with its named controls. */
type FormOf<Fields> = HTMLFormElement & { readonly elements: HTMLFormControlsCollection & Fields };
type Checkboxes<Name extends string> = Record<Name, HTMLInputElement>;

type AgentFields = Checkboxes<"autonomy" | "alwaysPlan" | "planComplex" | "clarifyEarly" | "implementAfterConfirmation" | "confirmApproach"> &
  Record<"communication" | "maxConcurrentDelegates", HTMLSelectElement>;
interface PromptFields {
  promptMode: HTMLSelectElement;
  customInstructions: HTMLTextAreaElement;
  workflowInstructions: HTMLTextAreaElement;
}
interface ProjectFields { instructions: HTMLTextAreaElement; loadInstructionFiles: HTMLInputElement }
interface ComposerFields { enterToSend: HTMLSelectElement; duringRunMode: HTMLSelectElement; queueAfterRun: HTMLInputElement }

/** The IDs of index.html whose element type matters here. Any other ID yields a plain element. */
interface AppElements {
  "agent-settings": FormOf<AgentFields>;
  "prompt-settings": FormOf<PromptFields>;
  "project-behavior": FormOf<ProjectFields>;
  "background-settings": FormOf<Checkboxes<"keepRunning" | "startAtLogin">>;
  "notification-settings": FormOf<Checkboxes<"notifyApprovals" | "notifyFinishedRuns" | "approvalSound">>;
  "composer-settings": FormOf<ComposerFields>;
  defaults: FormOf<Checkboxes<"maxTurns" | "autoContinue">>;
  "dialog-form": HTMLFormElement;
  dialog: HTMLDialogElement & { closedBy: ClosedBy };
  "chat-actions": PickerElement;
  "model-picker": PickerElement;
  "permission-picker": PickerElement;
  "project-picker": PickerElement;
  prompt: HTMLTextAreaElement;
  "code-composer-input": HTMLTextAreaElement;
  provider: HTMLSelectElement;
  model: HTMLSelectElement;
  "default-provider": HTMLSelectElement;
  "default-model": HTMLSelectElement;
  "default-permission-preset": HTMLSelectElement;
  "reasoning-mode": HTMLSelectElement;
  /** Exists only while the run note offers to resume. */
  "resume-reasoning": HTMLSelectElement | null;
  autonomy: HTMLInputElement;
  "escape-interrupt": HTMLInputElement;
  "run-auto": HTMLInputElement;
  "wallpaper-enabled": HTMLInputElement;
  "wallpaper-dim": HTMLInputElement;
  "wallpaper-blur": HTMLInputElement;
  "wallpaper-controls": HTMLFieldSetElement;
  "transcript-detail": HTMLButtonElement;
  "reset-shortcuts": HTMLButtonElement;
  "context-indicator": HTMLButtonElement;
  "probe-sandbox": HTMLButtonElement;
  confirm: HTMLButtonElement;
  cancel: HTMLButtonElement;
  "dialog-x": HTMLButtonElement;
  stop: HTMLButtonElement;
  dictation: HTMLButtonElement;
}
interface AppQuery {
  <Id extends keyof AppElements>(id: Id): AppElements[Id];
  (id: string): HTMLElement;
  <T extends HTMLElement | null>(id: string): T;
}

type KeymapEntries = Array<[key: CommandKey, spec: KeyBinding]>;
type FieldValue = string | number | boolean | undefined;
/** A label from `field()`. Its control is the last element. */
interface FieldLabel<Control extends HTMLElement> extends HTMLLabelElement { readonly lastElementChild: Control }
type Choice = readonly [value: string, label: string];
type ClosedBy = "any" | "closerequest" | "none";
/** A list row from `record()`. Its first element holds the heading and the description. */
interface RecordRow extends HTMLDivElement { readonly firstElementChild: HTMLDivElement }

// ---- API payloads ---------------------------------------------------------------

/** `GET /api/runtime/settings`. */
interface RuntimeSettings extends NextRunResult {
  agent: AgentSettings;
  project: ProjectContext;
  autonomyRanges: typeof AUTONOMY_RANGES;
  core: { version: string | number; text: string };
  projectWorkspace: string | null;
  sandbox: SandboxSettings;
}
interface SandboxSettings {
  customSandbox?: ShellMode;
  /** Shell mode saved by an earlier desktop version, or empty. */
  desktopMode?: string;
  permissionPreset?: PermissionPreset;
  effectiveMode: ShellMode;
  effectiveNetwork: string;
  permissionMode: string;
  /** Only after an isolation test. */
  diagnostic: { status: string; detail: string } | null;
  enforcement: EnforcementReport;
  httpMcpEnforcement: EnforcementReport | null;
}
/** `GET /api/reasoning`. */
type ReasoningStatus = ReturnType<typeof reasoningStatus> & ModelSelection & {
  reasoningSource?: string;
  reasoningSupported?: boolean;
};
/** Attached files can state their size in bytes. */
type Sized = { path: string; size?: number };
interface MemoryNote { content: string; revision: string }
type SourceEntry = Pick<ProjectRecord["sources"][number], "path"> & Partial<ProjectRecord["sources"][number]>;

/** Events of `POST /api/tools`. */
type ToolInfo = Pick<BootPayload["tools"][number], "name" | "description">;
interface McpConnection { name: string; status: McpConnectionState }
interface McpResources { name: string; resources: Array<{ name: string; mimeType?: string }>; truncated?: boolean }
type McpConnectionState = Parameters<ReturnType<typeof mountMcpProviders>["mcpConnections"]["set"]>[1];

// ---- State ----------------------------------------------------------------------

/** What the address or a saved view restores. */
type Route = Partial<Record<"projectId" | "chatId" | "settingsSection" | "anchor" | "workbenchTab" | "filePath", string | null>> & {
  view?: string | null;
  /** The details tab. Undefined when the address does not mention it. */
  details?: boolean;
};
type SavedRoute = Omit<ViewState, "updatedAt">;
type CockpitDeps = Parameters<typeof mountRunCockpit>[0];
type ChatDeps = Parameters<typeof mountChatRenderer>[0];
// Modules declare only the part of a shared object they use, and some declare it more loosely or
// more strictly than its owner. The mount calls below name the expected type where the two differ.
type ComposerDeps = Parameters<typeof mountComposer>[0];
type SidebarDeps = Parameters<typeof mountSidebar>[0];
type RuntimeDeps = Parameters<typeof mountRuntimePicker>[0];
type TrustDeps = Parameters<typeof mountPermissionsTrust>[0];
type QueueDeps = Parameters<typeof guidanceQueue>[0];
type HubDeps = Parameters<typeof mountIntegrationsHub>[0];
type PluginsDeps = Parameters<typeof mountPluginsSettings>[0];
type PaletteDeps = Parameters<typeof mountComposerPalettes>[0];
type McpDeps = Parameters<typeof mountMcpProviders>[0];
type ApprovalsDeps = Parameters<typeof mountApprovals>[0];
type SkillsDeps = Parameters<typeof mountSkills>[0];
type SearchDeps = Parameters<typeof mountCommandPalette>[0];
type WorkbenchDeps = Parameters<typeof mountWorkbench>[0];
type MenuDeps = Parameters<typeof mountContextMenu>[0];
type OnboardingDeps = Parameters<typeof mountOnboarding>[0];
/** The cockpit and the transcript keep their own fields on the same view. */
type LiveView = Omit<CockpitDeps["currentView"], "guidance"> & Omit<ChatDeps["currentView"], "guidance"> & {
  guidance: ReturnType<typeof guidanceQueue>;
  lastSeq: number;
};
/** Reasoning effort of the selected provider model. */
interface EffortState {
  key: string;
  drafts: Map<string, ReasoningMode>;
  data: ReasoningStatus | null;
  error: string;
  fallback: string;
  generation: number;
  saving: boolean;
  savePromise: Promise<void>;
}
interface ContextSnapshot {
  provider?: string;
  model?: string;
  latest: ResponseModel | null;
  matching: boolean;
  catalogWindow?: number;
  metadata?: ResponseModel | null;
  usage: ContextUsage | null;
}

const $: AppQuery = <T extends HTMLElement | null>(id: string) => document.getElementById(id) as T;
const notice = mountNotices({ $, el, button, icon });

document.addEventListener("scroll", ({ target }) => {
  if (target instanceof Element) target.classList.add("scrolling");
}, true);
document.addEventListener("scrollend", ({ target }) => {
  if (target instanceof Element) target.classList.remove("scrolling");
}, true);

function icon(name: string) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon-svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}
const pluginIconPattern = /^\/(?:plugin-logos\/[a-z0-9-]+\.svg|api\/(?:plugins\/(?:claude-local\/)?|skills\/[a-z0-9-]+\/)icon\?[a-zA-Z0-9_%&=.+-]+)$/;
const pendingIcons = new Map<string, Promise<Blob>>();

function prependPluginIcon(parent: Element, url: string | undefined, cls: string, fallback = "plugin") {
  if (typeof url !== "string" || !pluginIconPattern.test(url)) return;
  const image = el("img", undefined, cls);
  image.alt = "";
  if (fallback === "skills") image.classList.add("skill-art");
  image.onerror = () => {
    const replacement = icon(fallback);
    replacement.classList.add(cls);
    image.replaceWith(replacement);
  };
  parent.prepend(image);
  if (url.startsWith("/plugin-logos/")) {
    image.src = url;
    return;
  }
  // Protected icons need the desktop request header. Share simultaneous reads
  // (e.g. helpers with a common logo) and revoke each blob URL after decoding.
  if (!pendingIcons.has(url)) {
    pendingIcons.set(url, request(url, "GET", undefined, true).then(response => response.blob())
      .finally(() => pendingIcons.delete(url)));
  }
  pendingIcons.get(url)!.then(blob => {
    if (image.isConnected) showBlobImage(image, blob);
  }, image.onerror);
}

const agentColors = new Set<string | undefined>(["yellow", "blue", "green", "red", "orange", "purple", "cyan", "pink", "magenta", "gray", "grey"]);

const { token, request, sendRequest, stream, readEvents } = mountApiClient<ProjectRecord | undefined, LiveView>({
  sessionInProject, activeProject, markNextRun, reattachRun: (view, event) => reattachRun(view as CockpitDeps["currentView"], event),
  get reasonLabels() { return reasonLabels; },
});
const state: DesktopState = {
  boot: null, sessions: [], session: null, view: "chat", busy: false, operation: false, steer: false, tracking: 0, stopDeleting: null,
  draftModel: null, agents: new Map(), agentHistory: [],
  permissionConfirmedFullAccess: false,
  contextDrafts: new Map(), drafts: new Map(), picking: false, liveModel: null,
  commands: [], commandsKey: "", commandsLoading: false, commandsPending: "",
};
const modeOptions: [value: string, label: string][] = [["default", "Default approvals"], ["plan", "Plan only"], ["accept-edits", "Accept edits"], ["bypass", "Bypass approvals"]];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: ElementText, cls?: string): HTMLElementTagNameMap[K];
function el(tag: string, text?: ElementText, cls?: string): HTMLElement;
function el(tag: string, text?: ElementText, cls?: string) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text as string | null;
  if (cls) item.className = cls;
  return item;
}

function button(label: ElementText | undefined, action?: ((event: PointerEvent) => unknown) | null, cls?: string) {
  const item = el("button", label, cls);
  item.type = "button";
  item.onclick = action!;
  return item;
}

// One visual vocabulary for loading, empty and error states across every view.
function statePanel(stateName: string, title: string, text?: string, actionLabel?: string | null,
  onAction?: ((event: PointerEvent) => unknown) | null, options: StatePanelOptions = {}) {
  const panel = el("div", undefined, "state-panel");
  panel.dataset.state = stateName;
  if (options.id) panel.id = options.id;
  if (stateName === "loading") {
    panel.setAttribute("role", "status");
    panel.setAttribute("aria-busy", "true");
  }
  if (stateName === "error") panel.setAttribute("role", "alert");
  const copy = el("div", undefined, "state-copy");
  if (title) copy.append(el("strong", title, "state-title"));
  if (text) copy.append(el("p", text, "state-text"));
  panel.append(copy);
  if (actionLabel && onAction) {
    const action = button(actionLabel, onAction, (stateName === "empty" ? "primary " : "") + "state-action");
    if (options.disabled) {
      action.disabled = true;
      if (options.disabledTitle) {
        action.title = options.disabledTitle;
        action.setAttribute("aria-description", options.disabledTitle);
      }
    }
    panel.append(action);
  }
  return panel;
}

function pretty(value: unknown): string {
  if (typeof value !== "string") return JSON.stringify(value, null, 2);
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}

const chatFind = mountChatFind($("chat-find"), $("scroll"));
const previewLinks = draftPreview($("draft-links"), icon);
function shortcutLists() {
  const list = el("div", undefined, "shortcut-list");
  const chatList = el("div", undefined, "shortcut-list");
  const composerList = el("div", undefined, "shortcut-list composer-shortcuts");
  const composerKeys = ["history", "cycle", "older", "newer", "dictate", "stash", "interrupt"];
  for (const [key, [, label]] of Object.entries(keymap) as KeymapEntries) {
    if (key === "send" && !state.boot?.defaults.enterToSend) continue;
    const text = key === "alternate" && !state.boot?.defaults.enterToSend ? keymap.send[1] : label;
    (["detail", "find"].includes(key) ? chatList : composerKeys.includes(key) ? composerList : list).append(el("kbd", shortcut(key)), el("span", text));
  }
  return [list, el("strong", "In chat"), chatList, el("strong", "In the composer"), composerList];
}

function showShortcuts() {
  modal("Keyboard shortcuts", "Done", () => {}, shortcutLists(), "Run shortcuts depend on the active runtime and chat settings.");
  $("cancel").hidden = true;
}

function refreshShortcutHints() {
  for (const [key, [, label, id]] of Object.entries(keymap) as KeymapEntries) {
    if (!id) continue;
    const control = $(id);
    control.setAttribute("aria-keyshortcuts", ariaShortcut(key));
    control.title = (key === "escape" ? control.ariaLabel : label) + " (" + shortcut(key) + ")";
    const hint = control.querySelector("kbd") ?? control.closest(".chat-search")?.querySelector("kbd");
    if (hint) hint.textContent = shortcut(key);
  }
  const commit = document.querySelector<HTMLElement>(".wb-git-actions .primary");
  if (commit) {
    commit.title = keymap.commit[1] + " (" + shortcut("commit") + ")";
    commit.setAttribute("aria-keyshortcuts", ariaShortcut("commit"));
  }
  $("permission-picker").firstElementChild.setAttribute("aria-keyshortcuts", ariaShortcut("cycle"));
  $("command-open").title = "Command palette (" + shortcut("search") + ")";
  $("shortcuts-open").textContent = shortcut("shortcuts");
  $("shortcuts-open").onclick = showShortcuts;
  $("sidebar").querySelector('[data-view="settings"]')!.setAttribute("aria-keyshortcuts", ariaShortcut("settings"));
}
const defaultKeys = Object.fromEntries(Object.entries(keymap).map(([key, spec]) => [key, spec[0]])) as Record<CommandKey, string>;
const fixedKeys = new Set<string>(["send", "newline", "older", "newer", "escape"]);
let shortcutBindings: ShortcutBindings = {};
function renderBindings(bindings: ShortcutBindings) {
  const host = $("settings-shortcuts");
  const status = $("shortcut-status");
  host.replaceChildren();
  for (const [key, spec] of Object.entries(keymap) as KeymapEntries) {
    spec[0] = fixedKeys.has(key) ? defaultKeys[key] : bindings[key] ?? defaultKeys[key];
  }
  refreshShortcutHints();
  async function persist(changes: Record<string, string | null>) {
    host.inert = true;
    $("reset-shortcuts").disabled = true;
    try {
      const next: Record<string, string | null> = { ...bindings, ...changes };
      for (const key of Object.keys(next)) {
        if (fixedKeys.has(key) || next[key] === null) delete next[key];
      }
      const result = await request<{ bindings: ShortcutBindings }>("/api/shortcuts", "PUT", { bindings: next });
      shortcutBindings = result.bindings;
      renderBindings(shortcutBindings);
      syncDraft();
      status.textContent = "Saved";
    } catch (error) {
      status.textContent = (error as Error).message;
    } finally {
      host.inert = false;
      $("reset-shortcuts").disabled = false;
    }
  }
  $("reset-shortcuts").onclick = () => persist(Object.fromEntries(Object.keys(keymap)
    .filter(key => !fixedKeys.has(key)).map(key => [key, null])));
  for (const [key, [binding, label]] of Object.entries(keymap) as KeymapEntries) {
    const row = el("div", undefined, "binding-row");
    row.dataset.command = key;
    row.append(el("span", label));
    if (fixedKeys.has(key)) row.append(el("kbd", shortcut(key)), el("small", "Fixed", "muted"));
    else {
      const record = button(shortcut(key), () => {
        record.focus();
        record.textContent = "Press keys…";
        record.onkeydown = event => {
          event.preventDefault();
          event.stopPropagation();
          if (event.repeat || event.isComposing || ["Control", "Meta", "Alt", "Shift"].includes(event.key)) return;
          const letter = event.key.length === 1 ? event.key.toLowerCase() : event.key;
          const chord = [event.ctrlKey || event.metaKey ? "Mod" : "", event.altKey ? "Alt" : "",
            event.shiftKey && letter !== "?" ? "Shift" : "", letter].filter(Boolean).join("+");
          (record.onblur as () => void)();
          if (letter === "Escape") return;
          if (!/^[^\s+]{1,16}$/.test(letter)) {
            status.textContent = "Choose a different key.";
            return;
          }
          const conflict = (Object.entries(keymap) as KeymapEntries).find(([other, [value]]) =>
            other !== key && value.toLowerCase() === chord.toLowerCase());
          if (conflict) {
            status.textContent = shortcut(conflict[0]) + " is already assigned to “" + conflict[1][1] + "”.";
            return;
          }
          void persist({ [key]: chord });
        };
      });
      record.ariaLabel = "Record shortcut for " + label;
      record.onblur = () => {
        record.onkeydown = null;
        record.textContent = shortcut(key);
      };
      const reset = button("Reset", () => persist({ [key]: null }), "quiet-button");
      reset.disabled = binding === defaultKeys[key];
      row.append(record, reset);
    }
    host.append(row);
  }
}

let wallpaperUrl: string | null | undefined, wallpaperVersion: string | undefined;
function previewWallpaper() {
  const chat = $("chat");
  chat.classList.toggle("has-wallpaper", Boolean(wallpaperUrl && $("wallpaper-enabled").checked));
  for (const key of ["dim", "blur"]) {
    const slider = $<HTMLInputElement>("wallpaper-" + key);
    const value = slider.value + (key === "dim" ? "%" : "px");
    slider.nextElementSibling!.textContent = value;
    chat.style.setProperty("--wallpaper-" + key, value);
    $("wallpaper-preview").style.setProperty("--wallpaper-" + key, value);
  }
}
async function wallpaper(method: HttpMethod, data?: object) {
  const controls = $("wallpaper-controls");
  const status = $("wallpaper-status");
  controls.disabled = true;
  status.textContent = "";
  try {
    const { wallpaper: item } = await request<{ wallpaper: WallpaperState | null }>("/api/wallpaper", method, data);
    if (!item || !wallpaperUrl || item.version !== wallpaperVersion) {
      const image = item && await request("/api/wallpaper/image?v=" + encodeURIComponent(item.version), "GET", undefined, true);
      if (wallpaperUrl) URL.revokeObjectURL(wallpaperUrl);
      wallpaperUrl = image && URL.createObjectURL(await image.blob());
      wallpaperVersion = item?.version;
      document.documentElement.style.setProperty("--wallpaper", wallpaperUrl ? 'url("' + wallpaperUrl + '")' : "none");
    }
    $("wallpaper-options").hidden = !item;
    $("wallpaper-enabled").checked = Boolean(item?.enabled);
    $("wallpaper-dim").value = (item?.dim ?? 0) as unknown as string;
    $("wallpaper-blur").value = (item?.blur ?? 0) as unknown as string;
    previewWallpaper();
  } catch (error) {
    status.textContent = (error as Error).message;
  } finally {
    controls.disabled = false;
  }
}
$("wallpaper-import").onclick = () => $("wallpaper-file").click();
$("wallpaper-file").onchange = async event => {
  const file = (event.target as HTMLInputElement).files![0];
  (event.target as HTMLInputElement).value = "";
  if (!file) return;
  if (file.size > 16 * 1024 * 1024) {
    $("wallpaper-status").textContent = "Choose a file up to 16 MiB.";
    return;
  }
  const reader = new FileReader();
  reader.onload = () => wallpaper("PUT", { input: reader.result });
  reader.onerror = () => { $("wallpaper-status").textContent = "Could not read the file."; };
  if (/\.(json|css)$/i.test(file.name)) reader.readAsText(file);
  else reader.readAsDataURL(file);
};
$("wallpaper-remove").onclick = () => wallpaper("DELETE");
for (const key of ["enabled", "dim", "blur"]) {
  const control = $<HTMLInputElement>("wallpaper-" + key);
  control.oninput = previewWallpaper;
  control.onchange = () => wallpaper("PATCH", { [key]: key === "enabled" ? control.checked : control.valueAsNumber });
}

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
  const follow = followingChat(scroll);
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
const hubViews = new Set<string>(["integrations", "mcp", "skills", "hooks", "plugins"]);
let earlierRuns: string[] = [];
async function markNextRun(result: unknown) {
  if (!appliesNextRun(result as NextRunResult | null | undefined)) return;
  // The run may belong to another window, or not be listed here yet.
  if (!runs.size) await restoreRuns();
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
  if (id && id !== state.session?.id) void openSession(id);
  else show("chat");
};

let runtimeSettings: RuntimeSettings | undefined;
let savingDefaultPermission = false;
// Settings forms with their own Save button, and project drafts kept while another project is open.
const manualForms = new Map<string, ReturnType<typeof settingsUi.manual>>();
const projectDrafts = new Map<string | undefined, ProjectContext>();
let projectFormOwner: string | undefined;
const projectContextFields = () => {
  const { instructions, loadInstructionFiles } = $("project-behavior").elements;
  return { instructions: instructions.value, loadInstructionFiles: loadInstructionFiles.checked };
};

function syncDefaultPermission() {
  const select = $("default-permission-preset");
  select.value = defaultPermissionPreset();
  select.disabled = !state.boot?.native || !runtimeSettings || settingsBusy() || savingDefaultPermission;
  describeDisabled(select, !state.boot?.native ? "Available in the desktop app." : !runtimeSettings ? "Loading security settings."
    : savingDefaultPermission ? "Saving permissions…" : "Wait for the current operation to finish.");
}

function runtimeSettingsPath(probe = false) {
  const params = new URLSearchParams();
  if (activeProject()?.id) params.set("projectId", activeProject()!.id);
  if (probe) params.set("probe", "true");
  return `/api/runtime/settings?${params}`;
}

function describeAgentSettings() {
  const autonomy = Number($("autonomy").value);
  const range = runtimeSettings?.autonomyRanges.find((range) => autonomy <= range.max);
  $("autonomy-value").textContent = range ? `${autonomy} · ${range.label}` : autonomy as unknown as string;
  $("autonomy-description").textContent = range?.description ?? "";
  const mode = $("prompt-settings").elements.promptMode.value;
  $("custom-instructions").hidden = mode === "standard";
  $("workflow-instructions").hidden = mode !== "advanced";
}

function describeSandboxEnforcement({ enforcement, diagnostic }: Pick<SandboxSettings, "enforcement" | "diagnostic">) {
  if (diagnostic?.status === "blocked") return `Isolation test blocked. ${diagnostic.detail}`;
  switch (enforcement.status) {
    case "full":
      return diagnostic?.status === "available"
        ? "Full enforcement verified for the saved settings."
        : "Bubblewrap is required. Test the saved settings to verify isolation.";
    case "partial":
      return `Partial enforcement. ${enforcement.limitations.join(" ")}`;
    case "unavailable":
      return `Enforcement unavailable. ${enforcement.limitations.join(" ")}`;
  }
}

/** Bind the project form to another project. A draft belongs to the project it was written for. */
function claimProjectForm(project: string | undefined) {
  if (projectFormOwner === project) return false;
  if (projectFormOwner && settingsUi.locked("project-behavior")) projectDrafts.set(projectFormOwner, projectContextFields());
  projectFormOwner = project;
  settingsUi.setState("project-behavior", "saved");
  return true;
}

// Runtime settings describe one project. Drop them when the selection changes, so
// nothing can restore or save the previous project's values in the new one.
function syncRuntimeProject() {
  if (!claimProjectForm(activeProject()?.id)) return;
  runtimeSettings = undefined;
  for (const id of ["agent-settings", "prompt-settings", "project-behavior"]) $(id).querySelector("fieldset")!.disabled = true;
  $("project-behavior").reset();
  $("runtime-project-folder").textContent = "";
  manualForms.get("project-behavior")?.rebase();
  syncDefaultPermission();
  // Opening Settings loads them otherwise.
  if (state.view === "settings") void loadRuntimeSettings().catch((error) => notice(error.message));
}

/** `data` must describe the active project. */
function renderRuntimeSettings(data: RuntimeSettings) {
  runtimeSettings = data;
  const project = activeProject()?.id;
  claimProjectForm(project);
  for (const [form, values] of [
    [$("agent-settings"), data.agent], [$("prompt-settings"), data.agent],
    [$("project-behavior"), data.project],
  ] as Array<[form: HTMLFormElement, values: object]>) {
    form.querySelector("fieldset")!.disabled = form.id === "project-behavior" && !data.projectWorkspace;
    // Fields with unsaved edits keep them until they are saved or discarded.
    if (settingsUi.locked(form.id)) continue;
    for (const [name, value] of Object.entries(values) as Array<[string, unknown]>) {
      const field = form.elements.namedItem(name) as HTMLInputElement | null;
      if (!field) continue;
      if (field.type === "checkbox") field.checked = value as boolean;
      else field.value = Array.isArray(value) ? value.join("\n") : value as string;
    }
    manualForms.get(form.id)?.rebase();
  }
  if (projectDrafts.has(project)) {
    const draft = projectDrafts.get(project)!;
    projectDrafts.delete(project);
    const { instructions, loadInstructionFiles } = $("project-behavior").elements;
    instructions.value = draft.instructions;
    loadInstructionFiles.checked = draft.loadInstructionFiles;
    manualForms.get("project-behavior")!.sync();
  }
  $("core-prompt-version").textContent = `Protected core prompt v${data.core.version}`;
  $("core-prompt").textContent = data.core.text;
  $("runtime-project-folder").textContent = data.projectWorkspace ?? "Choose a project folder to save project behavior.";
  const prevCustom = state.boot?.defaults?.customSandbox;
  if (data.sandbox.customSandbox && state.boot?.defaults) state.boot.defaults.customSandbox = data.sandbox.customSandbox;
  if ((data.sandbox.permissionPreset && data.sandbox.permissionPreset !== defaultPermissionPreset()) ||
      (data.sandbox.customSandbox && data.sandbox.customSandbox !== prevCustom)) {
    if (data.sandbox.permissionPreset) state.boot!.preferences.defaults.permissionPreset = data.sandbox.permissionPreset;
    renderPermission();
  }
  syncDefaultPermission();
  const { effectiveMode, effectiveNetwork, permissionMode, httpMcpEnforcement } = data.sandbox;
  const isolation = { "workspace-write": "Workspace write", "read-only": "Read-only workspace", off: "Host execution" };
  const approval = modeOptions.find(([value]) => value === permissionMode)?.[1] ?? permissionMode;
  $("runtime-sandbox-summary").textContent = `Saved policy · ${isolation[effectiveMode]} · ${effectiveNetwork === "host" ? "Host shell network" : "Shell network blocked"} · ${approval}`;
  $("sandbox-mcp-status").textContent = httpMcpEnforcement
    ? `Configured MCP integrations are allowed. HTTP MCP enforcement is ${httpMcpEnforcement.status}. HTTP servers use the app’s network access outside the shell sandbox.`
    : "Configured MCP integrations are blocked by the saved policy.";
  $("legacy-sandbox-policy").hidden = !data.sandbox.desktopMode;
  $("sandbox-diagnostic").textContent = describeSandboxEnforcement(data.sandbox);
  describeAgentSettings();
  settingsUi.refresh();
}

// Several forms save into these settings, and every answer describes all of them.
// Writes therefore run one after another (the server refuses overlapping ones),
// and a load only counts when no write or newer load started after it.
let runtimeWrites: Promise<unknown> = Promise.resolve();
let runtimeRevision = 0;
let runtimeLoad = 0;
async function loadRuntimeSettings() {
  const projectId = activeProject()?.id;
  const load = ++runtimeLoad;
  const current = () => load === runtimeLoad && projectId === activeProject()?.id;
  for (;;) {
    let writes;
    do { writes = runtimeWrites; await writes; } while (writes !== runtimeWrites);
    if (!current()) return;
    const revision = runtimeRevision;
    const data = await request<RuntimeSettings>(runtimeSettingsPath());
    if (!current()) return;
    if (revision === runtimeRevision) return renderRuntimeSettings(data);
  }
}

async function saveRuntimeSettings(field: string, values: object, { quiet = false }: { quiet?: boolean } = {}) {
  const projectId = activeProject()?.id;
  const path = runtimeSettingsPath();
  runtimeRevision++;
  const write = runtimeWrites.then(() => request<RuntimeSettings>(path, "PATCH", { [field]: values }));
  runtimeWrites = write.catch(() => {});
  const data = await write;
  if (projectId === activeProject()?.id) renderRuntimeSettings(data);
  // The answer describes another project, but agent settings are shared between them.
  else if (runtimeSettings) await loadRuntimeSettings().catch((error) => notice(error.message));
  if (!quiet) savedNotice("Settings saved.", data);
}

const integrationTypes = new Map<ViewName, ResolvedCapability["type"]>([["mcp", "mcp"], ["hooks", "hook"], ["plugins", "plugin"]]);
const reasonLabels: Record<string, string | undefined> = {
  user: "Off for this runtime", "opt-in": "Requires your consent", vendor: "Managed by the vendor",
  runtime: "Unavailable for this runtime", disabled: "Disabled in configuration", untrusted: "Source is untrusted",
  incompatible: "Incompatible version", "missing-permission": "Permission required",
  dependency: "Requires another capability", conflict: "Conflicting capability",
};

async function loadCapabilities(runtime = activeRuntime()) {
  const view = state.view;
  const type = integrationTypes.get(view);
  if (!type || !state.boot) return;
  const panel = el("section", undefined, "capability-panel");
  panel.setAttribute("aria-label", "Runtime access");
  const title = $(view).querySelector(".section-title")!;
  const previous = $(view).querySelector(".capability-panel");
  const restore = rowFocus($(view), "data-capability");
  const tabFocused = previous?.contains(document.activeElement) && document.activeElement!.matches("[data-runtime]");
  if (previous) previous.replaceWith(panel);
  else if (view === "plugins") $("plugin-list").after(panel);
  else title.after(panel);
  const tabs = el("div", undefined, "capability-tabs");
  const list = el("div", "Checking runtime access…");
  const summary = el("span", "", "sr-only");
  summary.setAttribute("role", "status");
  panel.append(summary);
  panel.append(el("h2", "Runtime access"), tabs, list);
  const counts = state.boot.capabilities.activeByRuntime;
  const projectId = activeProject()?.id;
  const params = new URLSearchParams({ runtime, includeInactive: "true" });
  if (projectId) params.set("projectId", projectId);
  const renderTabs = () => tabs.replaceChildren(...state.runtimes!.map(({ id, label }) => {
    const tab = button(label, () => loadCapabilities(id), "runtime-tab");
    tab.dataset.runtime = id;
    tab.prepend(runtimeLogo(id));
    const dot = el("i", undefined, "runtime-dot");
    dot.dataset.state = counts[id] ? "active" : "off";
    tab.append(dot);
    dot.setAttribute("aria-hidden", "true");
    tab.title = counts[id] ? "Has active integrations" : "No active integrations";
    tab.setAttribute("aria-label", label + (counts[id] ? ", " + counts[id] + " active" : ", none active"));
    tab.setAttribute("aria-pressed", String(runtime === id));
    return tab;
  }));
  renderTabs();
  if (tabFocused) tabs.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
  try {
    const { entries } = await request<{ entries: ResolvedCapability[] }>("/api/capabilities?" + params);
    if (!panel.isConnected) return;
    counts[runtime] = entries.filter((entry) => entry.state === "active").length;
    const restoreTab = rowFocus(tabs, "data-runtime");
    renderTabs();
    restoreTab();
    const rows = entries.filter((entry) => entry.type === type).map((entry) => {
      const row = el("div", undefined, "capability-row");
      row.dataset.capability = entry.id;
      const copy = el("div");
      copy.append(el("strong", entry.name));
      if (entry.reason) {
        const reason = el("small", integrationReasonLabel(entry.reason) || entry.reason);
        reason.dataset.reason = entry.reason;
        copy.append(reason);
      }
      const status: IntegrationStatus = entry.state === "active" ? "active"
        : entry.state === "vendor-managed" ? "vendor-managed"
        : entry.state === "unsupported" ? "unavailable"
        : (({ user: "off", disabled: "off", "opt-in": "opt-in", untrusted: "needs-trust",
          "missing-permission": "permission-required", incompatible: "unavailable", conflict: "unavailable",
          dependency: "unavailable", runtime: "unavailable", vendor: "vendor-managed" } as Record<string, IntegrationStatus | undefined>)[entry.reason!] ?? "off");
      const badge = el("span", integrationStatusLabel(status) || entry.reason || entry.state, "capability-status status-chip");
      badge.dataset.status = status;
      if (entry.reason) badge.title = integrationReasonLabel(entry.reason) || entry.reason;
      row.append(copy, badge);
      if (entry.toggleable) {
        const enabled = entry.state === "active";
        const toggle = button("", async () => {
          for (const control of panel.querySelectorAll("button")) control.disabled = true;
          try {
            await request("/api/capabilities", "PATCH", { runtime, projectId, id: entry.id, enabled: !enabled });
            if (entry.type === "mcp") {
              await reloadBoot();
              await loadCapabilities(runtime);
            } else if (await refreshIntegrationCounts() && entry.type === "hook") renderHooks();
          } catch (error) {
            notice((error as Error).message);
          } finally {
            if (panel.isConnected && state.view === view) {
              await loadCapabilities(runtime);
              renderModel();
            }
          }
        }, "capability-toggle");
        toggle.setAttribute("role", "switch");
        toggle.setAttribute("aria-checked", String(enabled));
        toggle.setAttribute("aria-label", entry.name + " for " + runtimeNames[runtime]);
        if (entry.reason) toggle.setAttribute("aria-description", integrationReasonLabel(entry.reason) || entry.reason);
        toggle.disabled = settingsBusy();
        row.append(toggle);
      }
      return row;
    });
    summary.textContent = runtimeNames[runtime] + " · " + rows.length + " configured entries";
    list.replaceChildren(...(rows.length ? rows : [el("p", "No configured entries in this project.", "muted")]));
    if (document.activeElement === document.body) restore();
  } catch (error) {
    list.textContent = summary.textContent = (error as Error).message;
    list.append(button("Retry", () => loadCapabilities(runtime)));
  }
}

// Keep legacy #view links short. More specific routes carry only the parameters
// needed to reproduce the visible destination in this project.
let restoringRoute = false, routeReady = false, routeSaveHold = false, routeGeneration = 0;
const pendingViews = new Map<string, { value: SavedRoute; timer: ReturnType<typeof setTimeout> }>();
const viewEndpoint = (id: string) => "/api/view-state?" + new URLSearchParams({ projectId: id });
const selectedSection = () => $("settings-categories").querySelector<HTMLElement>("[aria-current]");
function cancelRouteRestore() {
  routeGeneration++;
  restoringRoute = false;
}
function saveView(id: string) {
  const pending = pendingViews.get(id);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingViews.delete(id);
  void request(viewEndpoint(id), "PUT", pending.value).catch(() => { /* Older servers still support hash links. */ });
}

function sessionInProject(project: ProjectRecord | undefined) {
  const session = state.session;
  return session && project && (!session.projectId || session.projectId === project.id) ? session : null;
}

function updateRoute(push = false) {
  if (!state.boot) return;
  const project = activeProject();
  const session = sessionInProject(project);
  const { workbenchTab, filePath, details } = workbench.route;
  const section = selectedSection();
  $("breadcrumb-project").textContent = displayText(project?.name) || "Projects";
  $("breadcrumb-project").title = "Choose project · " + $("breadcrumb-project").textContent;
  $("breadcrumb-area").textContent = document.querySelector(`[data-view="${state.view}"] span:not([aria-hidden="true"])`)?.textContent ??
    $(state.view + "-title")?.textContent ?? "Chat";
  const leaf = $("breadcrumb");
  leaf.textContent = state.view === "chat" ? displayText(session?.title) :
    state.view === "settings" ? (section?.textContent?.trim() ?? "") : "";
  leaf.title = leaf.textContent;
  leaf.hidden = !leaf.textContent;
  const tab = $("breadcrumb-tab");
  tab.hidden = !workbenchTab || state.view === "settings";
  const tabLabel = workbenchTab ? ($("tab-" + workbenchTab)?.ariaLabel ?? $("tab-" + workbenchTab)?.getAttribute("aria-label")) : "";
  const stage = $("breadcrumb-stage");
  if (stage.dataset.tab !== (workbenchTab || "")) {
    stage.dataset.tab = workbenchTab || "";
    stage.title = stage.ariaLabel = tabLabel!;
    stage.replaceChildren(el("span", tabLabel));
    if (workbenchTab) stage.append($("tab-" + workbenchTab).querySelector("svg")!.cloneNode(true));
  }
  $("breadcrumb-file").hidden = !filePath;
  $("breadcrumb-file").textContent = filePath ? " › " + filePath : "";
  $("breadcrumb-file").title = filePath || "";
  tab.title = tab.textContent;
  if (!routeReady || restoringRoute || routeSaveHold || (state.operation && state.session?.projectId && project?.id !== state.session.projectId)) return;

  const value: SavedRoute = { view: state.view, chatId: session?.id ?? null, settingsSection: section?.dataset?.settings ?? null,
    workbenchTab: workbenchTab ?? null, filePath: filePath ?? null };
  const params = new URLSearchParams();
  if (value.chatId) params.set("chatId", value.chatId);
  if (state.view === "settings") params.set("settingsSection", value.settingsSection!);
  if (workbenchTab) params.set("workbenchTab", workbenchTab);
  if (details) params.set("details", "open");
  if (state.view === "settings" && settingsAnchor?.section === value.settingsSection) params.set("anchor", settingsAnchor.anchor!);
  if (filePath) params.set("filePath", filePath);
  if (params.size && project) params.set("projectId", project.id);
  const hash = "#" + state.view + (params.size ? "?" + params : "");
  if (location.hash !== hash) {
    const historyState = { ...value };
    if (push) history.pushState(historyState, "", hash);
    else history.replaceState(historyState, "", hash);
  }
  if (!project) return;
  const id = project.id;
  clearTimeout(pendingViews.get(id)?.timer);
  pendingViews.set(id, { value, timer: setTimeout(() => saveView(id), 250) });
}

function hashRoute(): Route {
  const hash = location.hash.slice(1);
  const [name, ...parts] = hash.split("?")[0].split("/");
  const detail = parts[0] ?? null;
  const params = new URLSearchParams(hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "");
  const view = name === "workbench" ? "chat" : name || "chat";
  return {
    projectId: params.get("projectId"), view,
    chatId: params.get("chatId") || (name === "chat" ? detail : null),
    settingsSection: params.get("settingsSection") || (name === "settings" ? detail : null),
    anchor: params.get("anchor") || (name === "settings" && parts.length > 1 ? parts.slice(1, 3).join(".") : null),
    details: params.has("details") ? params.get("details") === "open" : undefined,
    workbenchTab: params.get("workbenchTab") || (name === "workbench" ? detail : null),
    filePath: params.get("filePath") || (name === "workbench" && parts.length > 1 ? parts.slice(1).join("/") : null),
  };
}

const routeChatId = /^[a-z0-9][a-z0-9-]{0,127}$/i;
const routeSection = /^[a-z][a-z0-9-]{0,47}$/;
// A row inside a setting adds a second part, such as reasoning.gpt-5.
const routeAnchor = /^[a-z0-9][a-z0-9-]{0,47}(?:\.[a-z0-9][a-z0-9-]{0,95})?$/;

function safeRouteFilePath(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value)) return null;
  if (/^([/\\]|[A-Za-z]:)/.test(value) ||
      value.split(/[\\/]/).some(part => part === "." || part === "..")) return null;
  const segments = value.replace(/\\/g, "/").split("/").filter(Boolean);
  return segments.length ? segments.join("/") : null;
}

async function restoreRoute(route: Route,
  { restoreWorkbench = true, keepWorkbenchWhenMissing = false }: { restoreWorkbench?: boolean; keepWorkbenchWhenMissing?: boolean } = {}) {
  const generation = ++routeGeneration;
  restoringRoute = true;
  try {
    if (route.projectId && route.projectId !== activeProject()?.id) {
      if (state.boot!.projects.some(project => project.id === route.projectId)) {
        await changeProject("/api/projects/active", "PUT", { id: route.projectId }, { fromRestore: true });
      }
      if (generation !== routeGeneration) return;
      if (route.projectId !== activeProject()?.id) return notice("Choose the linked project to open this view.");
    }
    if (generation !== routeGeneration) return;
    const projectId = activeProject()?.id;
    if (route.chatId && routeChatId.test(route.chatId) &&
        (route.chatId !== state.session?.id || (state.session?.projectId && state.session.projectId !== projectId))) {
      const session = await openSession(route.chatId, undefined, {
        expectedProjectId: projectId, fromRoute: true,
        isStale: () => generation !== routeGeneration,
      });
      if (generation !== routeGeneration) return;
      if (!session) return;
    } else if (route.view === "chat" && !route.chatId && state.session && !navigationLocked()) resetChat();
    if (generation !== routeGeneration) return;
    const view = $(route.view!)?.classList.contains("view") ? route.view as ViewName : "chat";
    if (view !== state.view) show(view, { push: false, cancelRestore: false });
    if (route.settingsSection) {
      const anchor = typeof route.anchor === "string" && routeAnchor.test(route.anchor) ? route.anchor : undefined;
      selectSettings(route.settingsSection, anchor, { restoring: true });
    }
    if (restoreWorkbench) {
      const filePath = safeRouteFilePath(route.filePath);
      const tab = route.workbenchTab ?? (filePath ? "files" : route.details ? "details" : null);
      if (tab || !keepWorkbenchWhenMissing || route.details === false) workbench.restore(tab as string | undefined, filePath as string | undefined, route.details);
    }
  } catch (error) { notice((error as Error).message); }
  finally {
    if (generation === routeGeneration) {
      restoringRoute = false;
      updateRoute();
    }
  }
}

function show(name: string, { push = true, cancelRestore = true }: { push?: boolean; cancelRestore?: boolean } = {}) {
  if (name !== "chat") chatFind.close();
  if (!$(name)?.classList.contains("view")) return;
  if (cancelRestore) cancelRouteRestore();
  hideSessionPreview();
  const changed = state.view !== name;
  state.view = name as ViewName;
  // The title bar shows the run status of the open chat, so only the chat view shows it.
  // Not data-view: that marks the navigation buttons.
  document.documentElement.dataset.shownView = name;
  if (changed && name === "chat" && !state.busy) void threads.shown();
  void loadCapabilities();
  for (const section of document.querySelectorAll<HTMLElement>(".view")) section.hidden = section.id !== name;
  const suspensionChanged = workbench.suspend(name === "settings");
  if (cancelRestore && !suspensionChanged && name !== "settings") workbench.dismissOverlay({ navigate: false });
  closeSidebar();
  for (const nav of document.querySelectorAll<HTMLElement>("[data-view]")) {
    if (nav.dataset.view === name || (nav.id === "integrations-open" && hubViews.has(name))) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  }
  $("integration-hub").hidden = !hubViews.has(name);
  showHubCatalog(false);
  $("back-to-chat").hidden = name === "chat";
  syncNextRunNote();
  updateRoute(push && (changed || name === "chat"));
  if (changed) {
    const heading = $(name + "-title") ?? $("area");
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  worktreeBadge($("chat-worktree"), name === "chat" && state.session?.worktree);
  $("chat-actions").hidden = name !== "chat" || !state.session?.id;
  $("chat-actions").open = false;
  $("project-picker").open = false;
  $("model-picker").open = false;
  if (name === "agents") {
    renderAgents();
    if (!state.busy) void loadAgents();
  }
  if (name === "skills") void skills.load();
  if (name === "memory") void refreshMemory();
  if (name === "files") renderSources();
  if (name === "mcp" && !$("mcp-catalog").hidden && !catalogData) void loadMcpCatalog();
  if (name === "settings" && state.boot) settingsUi.refresh();
  if (name === "settings" && state.boot) void loadEffectivePolicy();
  if (name === "settings" && state.boot) void loadRuntimeSettings().catch((error) => notice(error.message));
  if (name === "plugins" && !settingsBusy()) {
    void refreshIntegrationCounts().catch((error) => notice(error.message));
    if (!$("plugins-catalog").hidden) void loadPluginView("catalog");
    if (!$("plugins-claude").hidden) void loadPluginView("claude");
  }
}

function activeProject() {
  return state.boot?.projects.find(({ id }) => id === state.boot!.projectId);
}

const runtimeNames: Record<string, string> = {};
const handoffs = new Map<string, PendingHandoff>();
const pendingHandoff = () => handoffs.get(state.session?.id as string);
const activeRuntime = (): RuntimeId => pendingHandoff()?.runtime || state.session?.runtime || state.draftRuntime || "penguin";
const runtimeInfo = () => state.runtimes?.find(({ id }) => id === activeRuntime());
const vendorDrafts = new Map<string, RuntimeSelection>();
let modelSave: Promise<void> = Promise.resolve();
let permissionSave: Promise<void> | undefined;
const segmentStart = () => state.session?.runtimeSegments?.at(-1)?.startEventIndex ?? 0;
const vendorKey = (key = composerKey()) => activeRuntime() + ":" + key + ":" + segmentStart();
const catalogKey = () => JSON.stringify([activeRuntime(), activeProject()?.id, state.session?.id, segmentStart()]);
const catalog = () => state.catalog?.key === catalogKey() ? state.catalog : undefined;
const providerRuntime = () => runtimeInfo()?.modelSource === "provider";
const sessionRuntime = () => runtimeInfo()?.modelSource === "session";

let nonGitProject: string | undefined;

const {
  composerKey, inlinePrompt, pendingContext, contextFiles, pendingAttachments, attachedSkills,
  promptEditor, snapshotPrompt, unsentPastes, discardUnusedPastes, clearChatDrafts, setContext,
  restorePrompt, focusComposer, syncPromptContext, replaceRange, insertDictation, addMention,
  showBlobImage, attachmentItem, codeComposer, resetCodeComposer, openCodeComposer,
  closeCodeComposer, safeFenceFor, insertCodeBlock, submitDraft, promptStashes, restoreSavedDrafts,
  scheduleDraftSave, clearRecall, stashPrompt, recallPrompt, openPromptHistory,
}: ReturnType<typeof mountComposer> = mountComposer({
  ariaShortcut, $, icon, request, state, el, button, notice, activeProject, closeMentions, modal,
  get syncDraft() { return syncDraft; },
  get syncControls() { return syncControls; },
  get canQueueAfterRun() { return canQueueAfterRun; },
  get sendAction() { return sendAction; },
  get runs() { return runs; },
  get guidanceCards() { return guidanceCards as ComposerDeps["guidanceCards"]; },
  get failedSends() { return failedSends as unknown as ComposerDeps["failedSends"]; },
  get sameAttachments() { return sameAttachments; },
  get removeFailure() { return removeFailure as unknown as ComposerDeps["removeFailure"]; },
  get runChat() { return runChat; },
  get queuedFor() { return queuedFor as ComposerDeps["queuedFor"]; },
  get currentView() { return currentView; },
  get guidance() { return guidance; },
  get followUps() { return followUps; },
  get updateMentions() { return updateMentions; },
  get openSkillPicker() { return openSkillPicker; },
  get closeSlash() { return closeSlash; },
  get updateSlash() { return updateSlash; },
  get updateCommandHint() { return updateCommandHint; },
});

let sessionsLoaded = false, refreshCommandPalette: () => void = () => {};

const {
  hideSessionPreview, rowFocus, sessionStatus, updateBeacon, renderSessions, recentItems,
  saveRecent, cleanPaletteRecents, rememberSearch, refreshSessions, renderBranchOrigin, openSession,
  revertMessage, editMessage, worktreeBadge, refreshChatWorkspace, newChat, resetChat,
  changeProject, projectEditor, renderProjects, shell, closeSidebar,
}: ReturnType<typeof mountSidebar> = mountSidebar({
  displayText, $, icon, request, sendRequest, state: state as SidebarDeps["state"], el, button,
  chatFind: chatFind as SidebarDeps["chatFind"], detailControl,
  cycleDetailLevel, notice, cancelRouteRestore, updateRoute, restoreRoute, show, activeProject,
  pendingHandoff, vendorDrafts, composerKey, clearChatDrafts, focusComposer, resetCodeComposer,
  loadCommands, closeMentions, modal, field, browsePath, renderSources, refreshMemory, renderModel,
  reloadBoot, syncModalBackground, downloadSession, showUsage, trackDisclosure,
  get restoringRoute() { return restoringRoute; },
  get routeSaveHold() { return routeSaveHold; },
  set routeSaveHold(value) { routeSaveHold = value; },
  get sessionsLoaded() { return sessionsLoaded; },
  set sessionsLoaded(value) { sessionsLoaded = value; },
  get refreshCommandPalette() { return refreshCommandPalette; },
  get syncSessionControls() { return syncSessionControls; },
  get syncControls() { return syncControls; },
  get syncDraft() { return syncDraft; },
  get renderPermission() { return renderPermission; },
  get runs() { return runs; },
  get outcomes() { return outcomes; },
  get runFor() { return runFor; },
  get navigationLocked() { return navigationLocked; },
  get helpersOf() { return helpersOf as SidebarDeps["helpersOf"]; },
  get runChat() { return runChat; },
  get followingChat() { return followingChat; },
  get responseNode() { return responseNode; },
  get syncJump() { return syncJump; },
  get timelineFallback() { return timelineFallback as SidebarDeps["timelineFallback"]; },
  get mountConversation() { return mountConversation as SidebarDeps["mountConversation"]; },
  get currentView() { return currentView; },
  get updateCommandHint() { return updateCommandHint; },
  get closeSlash() { return closeSlash; },
  get effort() { return effort; },
  get threads() { return threads as unknown as SidebarDeps["threads"]; },
  get workbench() { return workbench; },
});

const {
  runtimeLogo, modelFamilyLogo, vendorSelection, vendorModels, vendorModes, renderVendorSelection,
  runtimeError, loadRuntimeModels, renderRuntime, renderModelPicker, describeDisabled,
  syncWorktreeButton, syncControls, syncSessionControls, canQueueAfterRun, sendAction, syncDraft,
}: ReturnType<typeof mountRuntimePicker> = mountRuntimePicker({
  $, el, button, icon, state, request, notice, shortcut: shortcut as RuntimeDeps["shortcut"],
  ariaShortcut: ariaShortcut as RuntimeDeps["ariaShortcut"], desktopModelName, previewLinks,
  syncNextRunNote, syncDefaultPermission, activeProject, runtimeNames, pendingHandoff, activeRuntime,
  runtimeInfo, vendorDrafts, vendorKey, catalogKey, catalog, providerRuntime, sessionRuntime,
  worktreeBadge, focusComposer, syncPromptContext, modelOptions, choices, syncReasoningControls,
  renderModel, projectContext, fitComposerMenus, scheduleDraftSave,
  get renderPermission() { return renderPermission; },
  get routeReady() { return routeReady; },
  get modelSave() { return modelSave; },
  set modelSave(value) { modelSave = value; },
  get nonGitProject() { return nonGitProject; },
  get runs() { return runs; },
  get runFor() { return runFor; },
  get navigationLocked() { return navigationLocked; },
  get settingsBusy() { return settingsBusy; },
  get refreshQueueRail() { return refreshQueueRail; },
  get currentView() { return currentView; },
  get guidance() { return guidance; },
  get pendingContext() { return pendingContext; },
  get pendingAttachments() { return pendingAttachments; },
  get attachedSkills() { return attachedSkills as RuntimeDeps["attachedSkills"]; },
  get profiles() { return profiles; },
  get effort() { return effort; },
  get effortLabel() { return effortLabel; },
  get providerDialog() { return providerDialog; },
  get permissionSave() { return permissionSave; },
  get workbench() { return workbench as RuntimeDeps["workbench"]; },
});

const {
  permissionPresets, defaultPermissionPreset, activePermissionPreset, permissionShell, fullAccessWarning,
  trustDescription, renderTrust, manageTrust, renderSettingsDanger, openChatPermissions,
  loadEffectivePolicy, renderPermission,
}: ReturnType<typeof mountPermissionsTrust> = mountPermissionsTrust({
  $, el, button, icon, state: state as TrustDeps["state"], request, notice,
  ariaShortcut: ariaShortcut as TrustDeps["ariaShortcut"], formatModelName, modeOptions, manualForms,
  syncDefaultPermission, loadRuntimeSettings, saveRuntimeSettings, show,
  activeProject: activeProject as TrustDeps["activeProject"], runtimeNames,
  handoffs, pendingHandoff, activeRuntime, runtimeInfo, vendorDrafts, vendorKey, catalog,
  providerRuntime, loadRuntimeModels, describeDisabled: describeDisabled as TrustDeps["describeDisabled"], syncControls,
  closeMentions, modal, field: field as TrustDeps["field"],
  selectSettings, copyText, renderModel, reloadBoot,
  get runtimeSettings() { return runtimeSettings as TrustDeps["runtimeSettings"]; },
  get savingDefaultPermission() { return savingDefaultPermission; },
  set savingDefaultPermission(value) { savingDefaultPermission = value; },
  get closeSlash() { return closeSlash; },
  get updateCommandHint() { return updateCommandHint; },
  get renderAppearance() { return renderAppearance; },
  get settingsUi() { return settingsUi; },
  get profiles() { return profiles; },
  get effort() { return effort; },
  get permissionSave() { return permissionSave; },
  set permissionSave(value) { permissionSave = value; },
  get agentForm() { return agentForm; },
  get restoreRuntimeForm() { return restoreRuntimeForm; },
  get notificationForm() { return notificationForm; },
  get composerForm() { return composerForm; },
});

// Streams own their DOM, timers and interaction queues. Switching conversations
// mounts an existing live view, or builds a fresh view from saved history.
const runs = new Map<string, LiveView>();
const outcomes: CockpitDeps["outcomes"] = new Map();
const autoDrafts = new Map<string, string>();
const guidanceCards: CockpitDeps["guidanceCards"] = new Map();
const runFor = (id: string | null | undefined) => (id && [...runs.values()].find(run => run.sessionId === id)) as LiveView | undefined;
state.runFor = runFor;
const navigationLocked = () => state.operation || state.picking || (state.busy && !currentView.running);
// Configuration changes apply to the next run, so only exclusive operations lock settings.
const settingsBusy = () => state.operation;

let runSummaries: RunSummary[] = [];
let clockOffset = 0;

const {
  serverNow, helpersOf, renderHelperStrip, stopHelper, restoredStatus, runTitle, focusRun, runPhase,
  updateTimers, updateRunCount, restoreRuns, resultLimit, runCommand, renderRunNote, reattachRun,
  failedSends, sameAttachments, removeFailure, runChat, runFollowUp,
}: ReturnType<typeof mountRunCockpit> = mountRunCockpit({
  helperStatus: helperStatus as CockpitDeps["helperStatus"], helperState: helperState as CockpitDeps["helperState"],
  helperActivity: helperActivity as CockpitDeps["helperActivity"], formatDuration, updateActivityTimers, settleActivity,
  startActivity, appendActivity, openActivity, appendReasoning, formatModelName, desktopModelName,
  $, icon, request, readEvents: readEvents as CockpitDeps["readEvents"], stream: stream as CockpitDeps["stream"], state, el,
  button, pretty, notice, updateRoute, show,
  activeProject, runtimeNames, handoffs, pendingHandoff, activeRuntime, runtimeInfo, vendorDrafts,
  vendorKey, catalog, providerRuntime, sessionRuntime, composerKey, contextFiles,
  pendingAttachments, attachedSkills: attachedSkills as CockpitDeps["attachedSkills"], snapshotPrompt, unsentPastes,
  discardUnusedPastes, setContext,
  restorePrompt, focusComposer, submitDraft, promptStashes, updateBeacon, renderSessions,
  refreshSessions, openSession, newChat, changeProject, vendorSelection, vendorModes, vendorModels,
  loadRuntimeModels, runtimeError, syncControls, syncDraft, activePermissionPreset, permissionShell,
  defaultPermissionPreset, fullAccessWarning, openChatPermissions, runs: runs as CockpitDeps["runs"], outcomes, autoDrafts,
  guidanceCards, loadCommands, modal, field, renderSources, refreshMemory, syncReasoningControls,
  toolArgsLabel, savedChatModel, renderModel, downloadSession,
  get modelSave() { return modelSave; },
  get permissionSave() { return permissionSave; },
  get markdown() { return markdown; },
  get renderChatContent() { return renderChatContent; },
  get restoreRawCards() { return restoreRawCards; },
  get rawCardIndexes() { return rawCardIndexes; },
  get toolActivity() { return toolActivity as unknown as CockpitDeps["toolActivity"]; },
  get modelIdentity() { return modelIdentity as CockpitDeps["modelIdentity"]; },
  get activityStatus() { return activityStatus; },
  get pluginUses() { return pluginUses as CockpitDeps["pluginUses"]; },
  get includePlugin() { return includePlugin as CockpitDeps["includePlugin"]; },
  get finishTool() { return finishTool as CockpitDeps["finishTool"]; },
  get activity() { return activity; },
  get followingChat() { return followingChat; },
  get setEmpty() { return setEmpty; },
  get responseNode() { return responseNode; },
  get reasoningBlock() { return reasoningBlock; },
  get appendUser() { return appendUser as unknown as CockpitDeps["appendUser"]; },
  get turnRail() { return turnRail; },
  get reasoningState() { return reasoningState as CockpitDeps["reasoningState"]; },
  get runtimeActivity() { return runtimeActivity as unknown as CockpitDeps["runtimeActivity"]; },
  get activityKey() { return activityKey as CockpitDeps["activityKey"]; },
  get storageNotice() { return storageNotice; },
  get placeResponse() { return placeResponse; },
  get restoreReasoning() { return restoreReasoning; },
  get recoveryNotice() { return recoveryNotice; },
  get transcript() { return transcript; },
  get appendSavedActivities() { return appendSavedActivities as unknown as CockpitDeps["appendSavedActivities"]; },
  get messageNode() { return messageNode as CockpitDeps["messageNode"]; },
  get queuedFor() { return queuedFor as CockpitDeps["queuedFor"]; },
  get newConversationView() { return newConversationView as unknown as CockpitDeps["newConversationView"]; },
  get restoreTerminalState() { return restoreTerminalState as unknown as CockpitDeps["restoreTerminalState"]; },
  get runNotice() { return runNotice as unknown as CockpitDeps["runNotice"]; },
  get announceResponse() { return announceResponse as unknown as CockpitDeps["announceResponse"]; },
  get refreshQueueRail() { return refreshQueueRail; },
  get renderMessages() { return renderMessages; },
  get mountConversation() { return mountConversation as CockpitDeps["mountConversation"]; },
  get runtimeDivider() { return runtimeDivider; },
  get currentView() { return currentView as CockpitDeps["currentView"]; },
  get followUps() { return followUps as CockpitDeps["followUps"]; },
  get runSummaries() { return runSummaries; },
  set runSummaries(value) { runSummaries = value; },
  get clockOffset() { return clockOffset; },
  set clockOffset(value) { clockOffset = value; },
  get readSkill() { return readSkill as CockpitDeps["readSkill"]; },
  get dictation() { return dictation; },
  get profiles() { return profiles; },
  get effort() { return effort; },
  get effortLabel() { return effortLabel; },
  get toolPhase() { return toolPhase; },
  get pluginChange() { return pluginChange; },
  get catalogRequest() { return catalogRequest; },
  set catalogRequest(value) { catalogRequest = value; },
  get showMcpCatalog() { return showMcpCatalog as CockpitDeps["showMcpCatalog"]; },
  get renderAgents() { return renderAgents; },
  get refreshAgents() { return refreshAgents; },
  get approvalsUi() { return approvalsUi as CockpitDeps["approvalsUi"]; },
  get setSecretVisibility() { return setSecretVisibility; },
  get inbox() { return inbox; },
  get refreshInbox() { return refreshInbox; },
  get clearPollError() { return clearPollError; },
  get pollError() { return pollError; },
  get removeInboxItem() { return removeInboxItem; },
  get approve() { return approve as CockpitDeps["approve"]; },
  get threads() { return threads as CockpitDeps["threads"]; },
  get workbench() { return workbench as unknown as CockpitDeps["workbench"]; },
  get reloadSequences() { return reloadSequences; },
  get onboardingState() { return onboardingState; },
  get onboardingDetectedSet() { return onboardingDetectedSet; },
  get onboardingUi() { return onboardingUi; },
  get syncOnboarding() { return syncOnboarding; },
});

const {
  copyButton, rawCardIndexes, restoreRawCards, renderChatContent, markdown, codeLines, codeLabel,
  activity, activityStatus, toolActivity, finishTool, modelIdentity, pluginUses, includePlugin,
  appendUser, reasoningBlock, responseNode, followingChat, turnRail, setEmpty, syncJump, reasoningState,
  restoreReasoning, placeResponse, recoveryNotice, storageNotice, activityKey, runtimeActivity,
  appendSavedActivities, messageNode, transcript, timelineFallback, chatView, queuedFor,
  refreshQueueRail, announceResponse, runNotice, newConversationView, restoreTerminalState,
  mountConversation, runtimeDivider, renderMessages,
}: ReturnType<typeof mountChatRenderer> = mountChatRenderer({
  $, el, button, icon, state: state as ChatDeps["state"], request, notice, mountTurnRail,
  conversationTurns: conversationTurns as ChatDeps["conversationTurns"], retainedTurns,
  toolOutcome, screenshotInfo, activityDisclosures, activityIcons, addActivityTime, ansiOutput,
  appendActivity, appendReasoning, backgroundDelivery: backgroundDelivery as ChatDeps["backgroundDelivery"],
  conversationActivity: conversationActivity as ChatDeps["conversationActivity"], elapsedTime, formatDuration,
  helperDetail: helperDetail as ChatDeps["helperDetail"], openActivity, placeDocument, presentTense, refreshActivity,
  responseDiff, sourceLink,
  startActivity, testSummary, toolLifecycle, responseVariants,
  guidanceQueue: guidanceQueue as unknown as ChatDeps["guidanceQueue"], marked, hljs, displayText,
  formatModelName, latestModel: latestModel as unknown as ChatDeps["latestModel"],
  createChatMarkdown: createChatMarkdown as unknown as ChatDeps["createChatMarkdown"], codeOnly, prependPluginIcon, pretty,
  chatFind, show,
  activeProject, runtimeNames, activeRuntime, runtimeInfo, segmentStart, runtimeLogo, modelFamilyLogo,
  describeDisabled, syncControls, syncDraft, outcomes: outcomes as ChatDeps["outcomes"], autoDrafts,
  guidanceCards: guidanceCards as ChatDeps["guidanceCards"], runFor: runFor as ChatDeps["runFor"],
  renderHelperStrip: renderHelperStrip as ChatDeps["renderHelperStrip"], stopHelper,
  restoredStatus: restoredStatus as unknown as ChatDeps["restoredStatus"], resultLimit, runCommand, renderRunNote,
  renderBranchOrigin, revertMessage, editMessage, modal, field, composerKey, contextFiles: contextFiles as ChatDeps["contextFiles"],
  snapshotPrompt, discardUnusedPastes, restorePrompt, focusComposer, attachmentItem,
  displayResponseIdentity, modelOptions, choices, renderModel, activePermissionPreset, runChat,
  runFollowUp: runFollowUp as unknown as ChatDeps["runFollowUp"], openCodeComposer, safeFenceFor, insertCodeBlock, clearRecall, stashPrompt,
  get transcriptDetail() { return transcriptDetail; },
  get currentView() { return currentView as ChatDeps["currentView"]; },
  set currentView(value) { currentView = value as LiveView; },
  get turns() { return turns; },
  set turns(value) { turns = value; },
  get guidance() { return guidance as ChatDeps["guidance"]; },
  set guidance(value) { guidance = value as LiveView["guidance"]; },
  get followUps() { return followUps; },
  get helpersOf() { return helpersOf as unknown as ChatDeps["helpersOf"]; },
  get clockOffset() { return clockOffset; },
  get viewInstalledPlugin() { return viewInstalledPlugin; },
  get failedSends() { return failedSends; },
  get codeComposer() { return codeComposer; },
  get threads() { return threads as ChatDeps["threads"]; },
  get workbench() { return workbench as ChatDeps["workbench"]; },
});

let currentView = chatView($("messages"), $("run-status"), $("run-timing"), $("approval")) as LiveView;
let { turns, guidance } = currentView;

// Server guidance belongs to a run. Local follow-ups share a queue across
// view teardown, with the same cancellation and attachment lifecycle.
const followUps = guidanceQueue({ $, el, button, state, request, syncDraft, cards: guidanceCards as QueueDeps["cards"],
  snapshotPrompt, restorePrompt: restorePrompt as QueueDeps["restorePrompt"],
  contextFiles: contextFiles as QueueDeps["contextFiles"], discardUnusedPastes, notice: notice as QueueDeps["notice"],
  announce: message => { $("action-announcement").textContent = message; } });

const slash: PaletteDeps["slash"] = { open: false, active: 0, items: [] };

async function loadCommands() {
  const session = state.session?.id;
  const projectId = state.session?.projectId ?? activeProject()?.id;
  if (!session && !projectId) {
    state.commands = [];
    state.commandsKey = "";
    return;
  }
  const key = session ? `session:${session}` : `project:${projectId}`;
  if (state.commandsKey === key) return;
  if (state.commandsLoading) {
    state.commandsPending = key;
    return;
  }
  state.commandsKey = key;
  state.commandsLoading = true;
  try {
    const url = session
      ? `/api/commands?session=${encodeURIComponent(session)}`
      : `/api/commands?projectId=${encodeURIComponent(projectId!)}`;
    const { commands } = await request<{ commands: CommandItem[] }>(url);
    state.commands = commands.filter(({ name }) => name !== "model" && name !== "reasoning");
  } catch { state.commands = []; }
  finally {
    state.commandsLoading = false;
    if (state.commandsPending && state.commandsPending !== state.commandsKey) {
      state.commandsPending = "";
      void loadCommands();
    } else state.commandsPending = "";
  }
  if (slash.open) updateSlash();
  updateCommandHint();
}

const mentions: PaletteDeps["mentions"] = { generation: 0, active: 0, rows: [], timer: undefined, range: null, menu: undefined };

function mentionRange() {
  const input = $("prompt");
  const end = input.selectionStart;
  if (end !== input.selectionEnd) return null;
  const match = /(?:^|\s)@([^\s@]{0,256})$/.exec(input.value.slice(0, end));
  if (!match) return null;
  const start = end - match[1].length - 1;
  if (pendingContext().some(t => t.at < end && t.at + t.text.length > start)) return null;
  return { start, end, query: match[1] };
}

function closeMentions() {
  if (!mentions.range) return;
  clearTimeout(mentions.timer);
  mentions.generation++;
  mentions.range = null;
  mentions.menu = undefined;
  mentions.preferred = null;
  mentions.rows = [];
  $("mention-palette").hidden = true;
  if (!slash.open) promptEditor().removeAttribute("aria-activedescendant");
}

// Rank exact and prefix matches before substrings, then loose subsequences.
// Keep the original order for ties (including the workspace server's ranking).
function rankedMatches<T>(items: T[], query: string, labels: (item: T) => Array<string | undefined>): T[] {
  if (!query) return items;
  function score(value: string | undefined) {
    const text = value?.toLowerCase() ?? "";
    if (text === query) return 0;
    if (text.startsWith(query)) return 1;
    if (text.includes(query)) return 2;
    let offset = 0;
    for (const char of query) {
      offset = text.indexOf(char, offset) + 1;
      if (!offset) return Infinity;
    }
    return 3 + offset / (offset + 1);
  }
  return items.map(item => ({ item, rank: Math.min(...labels(item).map(score)) }))
    .filter(match => Number.isFinite(match.rank)).sort((a, b) => a.rank - b.rank).map(match => match.item);
}

function highlightMatch(value: string, query: string) {
  const node = el("span");
  const text = value.toLowerCase();
  const start = text.indexOf(query);
  if (!query) node.textContent = value;
  else if (start >= 0) node.append(value.slice(0, start), el("mark", value.slice(start, start + query.length)), value.slice(start + query.length));
  else {
    let offset = 0;
    for (const char of query) {
      const index = text.indexOf(char, offset);
      if (index < 0) {
        node.textContent = value;
        return node;
      }
      node.append(value.slice(offset, index), el("mark", value.slice(index, index + char.length)));
      offset = index + char.length;
    }
    node.append(value.slice(offset));
  }
  return node;
}

const {
  integrationStatusLabel, integrationReasonLabel, integrationKinds, attentionStatuses, statusChip,
  integrationGroupFor, integrationItemFor, integrationSummary, renderIntegrationsOverview,
  applyHubFilter, showHubCatalog, catalogUi, mcpStepper, runtimeMatrix, openIntegration,
  insertComposerCommand, layoutActions, paletteCommands, paletteHit,
}: ReturnType<typeof mountIntegrationsHub> = mountIntegrationsHub({
  $, el, button, icon, state, request, notice, statePanel, activeProject, reasonLabels, rowFocus,
  show, settingsBusy, manageTrust, mountCatalog: mountCatalog as HubDeps["mountCatalog"], modelFamilyLogo, reloadBoot, save, syncControls,
  runtimeNames, runtimeLogo, runtimeInfo, focusComposer, layoutCommands, shortcut: shortcut as HubDeps["shortcut"], destinationOf,
  newChat, cycleDetailLevel, selectSettings, displayText, routeChatId, routeSection, routeAnchor,
  get settingsUi() { return settingsUi; },
  get skills() { return skills; },
  get renderAppearance() { return renderAppearance; },
  get profiles() { return profiles; },
  get providerDialog() { return providerDialog as HubDeps["providerDialog"]; },
  get mcpDialog() { return mcpDialog as HubDeps["mcpDialog"]; },
  get hookDialog() { return hookDialog; },
  get installPlugin() { return installPlugin; },
  get showPluginView() { return showPluginView as HubDeps["showPluginView"]; },
  get showMcpCatalog() { return showMcpCatalog; },
  get importSkill() { return importSkill; },
  get editorButton() { return editorButton as HubDeps["editorButton"]; },
  get renderServers() { return renderServers; },
  get threads() { return threads; },
  get workbench() { return workbench; },
  get transcriptDetail() { return transcriptDetail; },
});

const {
  editorButton, viewInstalledPlugin, refreshIntegrationCounts, installPlugin,
  renderPlugins, showPluginView, loadPluginView, renderPluginCatalog,
}: ReturnType<typeof mountPluginsSettings> = mountPluginsSettings({
  $, el, button, icon, state: state as PluginsDeps["state"], request, notice,
  savedNotice: savedNotice as PluginsDeps["savedNotice"], statePanel, prependPluginIcon,
  modal, field, browsePath, record, choices, describeDisabled: describeDisabled as PluginsDeps["describeDisabled"], syncControls,
  reloadBoot,
  statusChip, integrationItemFor, renderIntegrationsOverview,
  get catalogLink() { return catalogLink; },
  get pluginChange() { return pluginChange; },
  set pluginChange(value) { pluginChange = value; },
});

const {
  updateMentions, openPluginMenu, selectMention, readSkill, openSkillPicker,
  closeSlash, updateSlash, moveSlashActive, completeSlash, updateCommandHint,
}: ReturnType<typeof mountComposerPalettes> = mountComposerPalettes({
  $, el, button, icon, state, request, notice, displayText, prependPluginIcon, rankedMatches, statePanel,
  statusChip, modal, activeProject, runtimeInfo, integrationItemFor, show, viewInstalledPlugin,
  mentions, mentionRange, closeMentions, slash, composerKey, replaceRange, addMention: addMention as PaletteDeps["addMention"],
  syncControls, syncDraft, focusComposer, canQueueAfterRun,
  get promptEditor() { return promptEditor; },
  get codeComposer() { return codeComposer; },
});

let dialogReturn: { control: HTMLElement; view: ViewName; restore(): void } | null | undefined;
$("dialog").addEventListener("close", () => {
  if ($("dialog").open || !dialogReturn) return;
  const { control, restore, view } = dialogReturn;
  dialogReturn = null;
  if (state.view !== view || document.activeElement !== document.body) return;
  if (control.isConnected) control.focus({ preventScroll: true });
  else restore();
});

function modal(title: string, action: string, submit: (form: FormData, submitter: HTMLElement | null) => unknown,
  fields: ReadonlyArray<Node | string> = [], description?: string, closedBy: ClosedBy = "closerequest") {
  if (!$("dialog").open) {
    const control = (document.activeElement ?? document.body) as HTMLElement;
    const attr = ["data-session-id", "data-skill", "data-provider-id", "data-server", "data-event-index", "data-plugin"]
      .find(name => control.closest("[" + name + "]"));
    dialogReturn = { control, view: state.view, restore: attr ? rowFocus(document.body, attr) : () => {} };
  }
  const form = $("dialog-form");
  $("dialog").closedBy = closedBy;
  $("dialog-title").textContent = title;
  $("confirm").disabled = false;
  $("confirm").textContent = action;
  $("confirm").classList.remove("thread-delete");
  $("cancel").hidden = false;
  $("dialog-error").hidden = true;
  $("dialog-body").replaceChildren(...fields);
  if (description) $("dialog-body").prepend(el("p", description, "muted"));
  form.onsubmit = async (event) => {
    event.preventDefault();
    if ($("confirm").disabled) return;
    $("confirm").disabled = true;
    $("dialog-error").hidden = true;
    $("dialog-x").disabled = $("cancel").disabled = true;
    try {
      if (await submit(new FormData(form), event.submitter) !== false) $("dialog").close();
    } catch (error) {
      // A dialog closed before the server refused must not hide the reason.
      if (!$("dialog").open) return notice((error as Error).message);
      $("dialog-error").textContent = (error as Error).message;
      $("dialog-error").hidden = false;
    } finally {
      $("confirm").disabled = $("dialog-x").disabled = $("cancel").disabled = false;
    }
  };
  if ($("dialog").open) $("dialog-title").focus();
  else $("dialog").showModal();
}

function field(label: string, name: string, value: FieldValue, opts: FieldOptions & { choices: readonly Choice[] }): FieldLabel<HTMLSelectElement>;
function field(label: string, name: string, value: FieldValue, opts: FieldOptions & { multiline: true }): FieldLabel<HTMLTextAreaElement>;
function field(label: string, name: string, value?: FieldValue, opts?: FieldOptions): FieldLabel<HTMLInputElement>;
function field(label: string, name: string, value: FieldValue = "", opts: FieldOptions = {}) {
  const wrap = el("label", label);
  const control = el(opts.choices ? "select" : opts.multiline ? "textarea" : "input") as HTMLInputElement & HTMLTextAreaElement;
  if (opts.choices) control.replaceChildren(...opts.choices.map(([key, text], index) => {
    // The thread picker only supplies excerpts for recent messages.
    if (name === "eventIndex" && /^Event \d+/.test(text)) {
      text = text.replace(/^Event \d+ · /, "").replace(/^Event \d+$/, "Earlier message " + (index + 1));
    }
    return new Option(text, key);
  }));
  else if (opts.multiline) control.rows = opts.rows ?? 3;
  else control.type = opts.type ?? "text";
  control.name = name;
  if (opts.type === "checkbox") control.checked = Boolean(value);
  else control.value = value as string;
  control.required = opts.required ?? false;
  control.placeholder = opts.placeholder ?? "";
  control.autocomplete = "off";
  for (const attr of ["min", "max", "pattern", "title"] as const) {
    if (opts[attr] !== undefined) control.setAttribute(attr, opts[attr] as string);
  }
  wrap.append(control);
  return wrap;
}

function browsePath(input: HTMLInputElement, choices: ReadonlyArray<readonly [kind: SourceKind, label: string]>): HTMLElement[] {
  const pick = window.penguinDesktop?.chooseSources;
  if (!pick) return [];
  const controls = el("div", undefined, "source-controls");
  for (const [kind, label] of choices) {
    controls.append(button(label, async () => {
      try {
        const [path] = await pick(kind, false, activeProject()?.workspace as string | undefined) ?? [];
        if (path && input.isConnected) {
          input.value = path;
          input.focus();
        }
      } catch (error) {
        $("dialog-error").textContent = (error as Error).message;
        $("dialog-error").hidden = false;
      }
    }));
  }
  return [controls];
}

function sourceList(sources: readonly SourceEntry[], empty: string, remove?: (index: number) => void) {
  if (!sources.length) return el("p", empty, "empty-row");
  const list = el("ul", undefined, "source-list");
  for (const [index, source] of sources.entries()) {
    const row = el("li");
    const name = source.name || source.path.split("/").filter(Boolean).at(-1) || source.path;
    const label = el("div", undefined, "source-label");
    label.append(el("strong", name), el("small", source.path));
    row.append(label);
    if (source.kind) row.append(el("span", source.kind === "folder" ? "Folder" : "File", "source-kind"));
    if (remove) {
      const control = button("Remove", () => remove(index), "quiet-button");
      control.setAttribute("aria-label", `Remove ${name}`);
      row.append(control);
    }
    list.append(row);
  }
  return list;
}

function renderSources() {
  const project = activeProject();
  const attachments = state.session?.attachments ?? [];
  $("source-count").textContent = (project?.sources.length || "") as string;
  $("project-path").textContent = project?.workspace ?? (project ? "Runs use the desktop working folder." : "");
  $("project-sources").replaceChildren(sourceList(project?.sources ?? [], "No project sources added."));
  $("chat-attachments").replaceChildren(sourceList(attachments, state.session ? "No conversation sources added." : "Open a saved chat to edit its conversation sources."));
}

function sourceEditor(forProject: boolean) {
  const project = activeProject();
  if ((forProject ? settingsBusy() : state.busy) || !project) return;
  const session = state.session;
  if (!forProject && !session?.id) return;
  const selected: SourceEntry[] = [...(forProject ? project.sources : session!.attachments ?? [])];
  const list = el("div");
  const controls = el("div", undefined, "source-controls");
  const nativePicker = window.penguinDesktop?.chooseSources;
  const pathField = nativePicker ? null : field("Absolute paths, one per line", "paths", "", { multiline: true });
  const refresh = () => {
    list.replaceChildren(sourceList(selected, "No files or folders selected.", (index) => {
      selected.splice(index, 1);
      refresh();
      const remaining = list.querySelectorAll("button");
      (remaining[Math.min(index, remaining.length - 1)] ?? controls.firstElementChild as HTMLElement).focus();
    }));
  };
  const addPaths = (paths: readonly string[], kind?: SourceKind) => {
    for (const path of paths) {
      if (path && !selected.some((source) => source.path === path)) selected.push(kind ? { path, kind } : { path });
    }
    refresh();
  };
  if (nativePicker) {
    for (const [kind, label] of [["file", "Add files…"], ["folder", "Add folders…"]] as const) {
      controls.append(button(label, async () => {
        const errorBox = $("dialog-error");
        errorBox.hidden = true;
        const buttons = [...controls.querySelectorAll("button"), $("confirm")];
        for (const control of buttons) control.disabled = true;
        try { addPaths(await nativePicker(kind) ?? [], kind); }
        catch (error) {
          errorBox.textContent = (error as Error).message;
          errorBox.hidden = false;
        } finally {
          for (const control of buttons) control.disabled = false;
          if ($("dialog").open) buttons[kind === "file" ? 0 : 1].focus();
        }
      }));
    }
  } else {
    controls.append(button("Add paths", () => {
      addPaths(pathField!.lastElementChild.value.split("\n").map((path) => path.trim()));
      pathField!.lastElementChild.value = "";
      pathField!.lastElementChild.focus();
    }));
  }
  refresh();
  const fields = pathField ? [pathField, controls, list] : [controls, list];
  modal(forProject ? "Project sources" : "Chat sources", "Save sources", async () => {
    if (activeProject()?.id !== project.id || (!forProject && state.session !== session)) {
      throw new Error("Reopen the source editor for the current conversation.");
    }
    if (pathField) addPaths(pathField.lastElementChild.value.split("\n").map((path) => path.trim()));
    if (forProject) {
      const { sources } = await request<Pick<ProjectRecord, "sources">>(`/api/projects/${project.id}/sources`, "PUT", { sources: selected });
      project.sources = sources;
    } else if (session?.id) {
      const { attachments } = await request<{ attachments: NonNullable<SessionDetail["attachments"]> }>(`/api/sessions/${session.id}/sources`, "PUT", { attachments: selected });
      session.attachments = attachments;
      const row = state.sessions.find(({ id }) => id === session.id);
      if (row) row.attachmentCount = attachments.length;
      renderSessions();
    }
    renderSources();
  }, fields, forProject ? "These files and folders are available to every chat in this project." :
    "These files and folders are available only in this chat.");
}

async function refreshMemory() {
  const id = activeProject()?.id;
  if (!id) return;
  const status = $("memory-status");
  status.textContent = "Reading project notes…";
  try {
    const { directory, files } = await request<{ directory: string; files: string[] }>(`/api/memory?projectId=${encodeURIComponent(id)}`);
    if (activeProject()?.id !== id) return;
    $("memory-directory").textContent = directory + "/";
    $("memory-count").textContent = (files.length || "") as string;
    $("memory-open").setAttribute("aria-label", `Project memory (${files.length} ${files.length === 1 ? "note" : "notes"})`);
    $("memory-files").replaceChildren(...files.map((name) => {
      const row = el("li");
      row.append(button(name, () => readNote(id, name), "note-file"));
      return row;
    }));
    status.textContent = files.length ? "" : state.boot?.native
      ? "No project notes yet. Add a note to capture a decision or convention."
      : "No project notes yet. Add a Markdown file in the memory directory to get started.";
  } catch (error) {
    if (activeProject()?.id === id) status.textContent = (error as Error).message;
  }
}

async function readNote(id: string, name: string) {
  try {
    const note = await request<MemoryNote>(`/api/memory?${new URLSearchParams({ projectId: id, name })}`);
    if (activeProject()?.id !== id || state.view !== "memory" || $("dialog").open) return;
    const preview = markdown(note.content);
    if (!note.content.trim()) preview.append(el("p", "This note is empty.", "muted"));
    const fields: Node[] = [el("code", $("memory-directory").textContent + name, "note-path"), preview];
    if (state.boot!.native && !settingsBusy()) {
      fields.push(button("Edit Markdown", () => noteEditor(name, note)));
    }
    modal(name, "Done", () => {}, fields);
    $("cancel").hidden = true;
  } catch (error) { notice((error as Error).message); }
}

function noteEditor(name?: string, note?: MemoryNote) {
  const projectId = activeProject()?.id;
  const filename = field("Filename", "name", name, {
    required: true, placeholder: "architecture.md", pattern: "[a-z0-9][a-z0-9\\-]{0,62}\\.md",
    title: "Use lowercase letters, numbers and hyphens, followed by .md.",
  });
  filename.lastElementChild.readOnly = Boolean(name);
  const body = field("Markdown", "content", note?.content, { multiline: true, rows: 11 });
  body.lastElementChild.className = "note-editor";
  const fields = name ? [el("code", $("memory-directory").textContent + name, "note-path"), body] : [filename, body];
  modal(name ? `Edit ${name}` : "New project note", "Save note", async (form) => {
    await request("/api/memory", "PUT", {
      projectId, name: name ?? form.get("name"), content: form.get("content"), revision: note?.revision ?? null,
    });
    await refreshMemory();
    $("memory-status").textContent = "Note saved.";
  }, fields);
  (name ? body : filename).lastElementChild.focus();
}

function importNote() {
  const projectId = activeProject()?.id;
  const path = field("Markdown file", "path", "", { required: true });
  modal("Import Markdown", "Import note", async (form) => {
    const note = await request<{ name: string }>("/api/memory/import", "POST", { projectId, path: (form.get("path") as string).trim() });
    await refreshMemory();
    $("memory-status").textContent = `Imported ${note.name}.`;
  }, [path, ...browsePath(path.lastElementChild, [["file", "Choose Markdown file…"]])],
  "Penguin copies the Markdown into this project's memory.");
}

const renderAppearance = mountAppearance({ $, state, request,
  onState: (value, id = "appearance", retry) => settingsUi.setState(id, value, retry),
  ui: { el, button, icon, statePanel, modal, field, notice, copy: copyText, menu: (...args) => settingsUi.openPopover(...args),
    action: (...args) => settingsUi.action(...args), linkActions: id => settingsUi.linkActions(id) } });
let settingsAnchor: { section: string; anchor?: string } | null | undefined;
function renderBackground(prefs: Partial<NonNullable<BootPayload["background"]>> = {}) {
  if (settingsUi.locked("background-settings")) return;
  const { keepRunning, startAtLogin } = $("background-settings").elements;
  keepRunning.checked = !!prefs.keepRunning;
  keepRunning.disabled = !prefs.trayAvailable;
  $("tray-hint").textContent = prefs.trayAvailable
    ? "Runs can continue after you close the window. Choose Quit from the tray to stop Code Penguin."
    : "Keeping Code Penguin open requires a system tray icon.";
  startAtLogin.checked = !!prefs.startAtLogin;
  startAtLogin.disabled = !prefs.startAtLoginAvailable;
  $("login-hint").hidden = !startAtLogin.disabled;
}
function selectSettings(section: string, anchor?: string | null, options?: { restoring?: boolean }) {
  const target = settingsUi.resolve(section, anchor as string | undefined);
  settingsAnchor = target.anchor ? target : null;
  settingsUi.select(target.section, target.anchor, options);
}
async function copyText(value: string) {
  if (window.penguinDesktop?.copyCode) await window.penguinDesktop.copyCode(value);
  else await navigator.clipboard.writeText(value);
}
const settingsUi = mountSettings({ $, show, button, el, icon, notice, copy: copyText, navigate: selectSettings,
  onNavigate: (push, restoring) => {
    if (settingsAnchor?.section !== selectedSection()?.dataset.settings) settingsAnchor = null;
    if (["catalog", "models"].includes(selectedSection()?.dataset.settings!)) catalogUi.open();
    if (selectedSection()?.dataset.settings === "voice") void dictation.refresh();
    // The tray can appear after the app started, for example at login.
    if (selectedSection()?.dataset.settings === "background") {
      void request<BootPayload>("/api/bootstrap").then(data => renderBackground(data.background), () => {});
    }
    if (state.view !== "settings") return;
    if (!restoring) cancelRouteRestore();
    updateRoute(push);
  },
  native: () => Boolean(state.boot?.native),
  // Only the configuration file and the profile can be told apart for run defaults.
  origin: id => {
    const key = ({ "models.auto-continue": "autoContinue", "chat-input.enter-to-send": "enterToSend", "chat-input.during-run": "duringRunMode" } as
      Record<string, "autoContinue" | "enterToSend" | "duringRunMode" | undefined>)[id];
    const raw = key && state.boot?.preferences.defaults?.[key];
    return key && raw === undefined && state.boot && String(state.boot.defaults[key]) !== { autoContinue: "0", enterToSend: "true", duringRunMode: "queue" }[key]
      ? "config" : undefined;
  },
  resets: { palette: () => renderAppearance.resetPalette(), paletteChanged: () => renderAppearance.paletteChanged() },
  reveal(section, anchor) {
    if (section === "models") atelier.reveal(anchor);
    if (section === "interface") renderAppearance.themes.reveal(anchor);
    if (section === "catalog") catalogUi.reveal(anchor);
  },
  entities: settingsEntities,
  facts: settingsFacts,
});

const dictation = mountDictation({ $, el, button, icon, request, notice, focusComposer, settings: settingsUi,
  token: () => token, shortcut: { toString: () => shortcut("dictate") }, openSettings: () => { show("settings"); selectSettings("voice"); },
  inChat: () => state.view === "chat", draftKey: composerKey, insert: insertDictation,
  projectId: () => activeProject()?.id, projectName: () => displayText(activeProject()?.name ?? ""),
  // Only Code Penguin's own runtime offers its model for correcting the text.
  textModel: () => providerRuntime() && $("provider").value && $("model").value
    ? { provider: $("provider").value, model: $("model").value } : null,
});

// Searchable things that live on settings pages but are not settings themselves.
function settingsEntities(): SettingsEntity[] {
  if (!state.boot) return [];
  const integrations = integrationKinds.flatMap(({ key, label }) => (integrationGroupFor(key).items ?? []).map(item => ({
    title: item.name ?? item.id, section: label + " · " + (integrationStatusLabel(item.status) || item.status),
    terms: key + " integration", tags: [{ mcp: "mcp", skills: "skill", hooks: "hook", plugins: "plugin" }[key],
      ...(attentionStatuses.includes(item.status) ? ["needs-attention"] : [])],
    run: () => openIntegration(key, item.id),
  })));
  const trust = state.boot.trust && !state.boot.trust.trusted && activeProject()
    ? [{ title: "Review project trust", section: "Project & Trust", terms: "trust", tags: ["needs-attention", "project"], run: () => selectSettings("workspace", "trust") }] : [];
  return [...atelier.entities(), ...renderAppearance.themes.entities(id => selectSettings("interface", "themes." + id)),
    ...catalogUi.entities((kind, id) => kind === "model" ? selectSettings("models", "quick-setup") : selectSettings("catalog", id)), ...integrations, ...trust];
}

function settingsFacts(): { summary: SettingsSummaryCard[]; attention: SettingsAttentionItem[] } {
  if (!state.boot) return { summary: [], attention: [] };
  const { defaults: choice } = state.boot.preferences;
  const profile = profiles().find(({ id }) => id === choice?.provider);
  const model = profile && choice.model ? desktopModelName(profile, choice.model) : "";
  const { total, active, attention } = integrationSummary();
  const trust = state.boot.trust;
  const project = activeProject();
  const preset = permissionPresets.find(([id]) => id === defaultPermissionPreset())?.[1] ?? "Custom";
  return {
    summary: [
      { key: "models", symbol: model ? modelFamilyLogo(choice.model!, model, "models") : "models", status: !profiles().length ? "attention" : null,
        title: "Default model", value: model || "Not set", note: profile?.label ?? "Add a provider to start" },
      { key: "security", symbol: "shield", title: "Permissions for new chats", value: preset },
      { key: "workspace", symbol: "workspace", status: project && trust ? trust.trusted ? "ready" : "attention" : null,
        title: "Project trust", value: !project ? "No project" : trust?.trusted ? "Trusted" : "Restricted", note: project ? displayText(project.name) : "" },
      { key: "integrations", symbol: "plugin", status: attention.length ? "attention" : active ? "ready" : null,
        title: "Integrations", value: attention.length ? "Needs attention" : active ? "Ready" : total ? "Off" : "Not configured" },
      { key: "interface", symbol: "interface", title: "Theme", value: { system: "System", light: "Light", dark: "Dark" }[state.boot.appearance.theme] ?? state.boot.appearance.theme,
        note: renderAppearance.themes.currentName() ?? "" },
      { key: "agent", symbol: "adjustments", title: "Autonomy", value: $("autonomy-value").textContent || "Loading…" },
    ],
    attention: [
      ...(!profiles().length ? [{ key: "models", title: "Add a model provider", note: "Chats need one to run", run: () => selectSettings("models", "providers") }] : []),
      ...(project && trust && !trust.trusted ? [{ key: "workspace", title: "Review project trust", note: "Project settings are restricted", run: () => selectSettings("workspace", "trust") }] : []),
      ...attention.slice(0, 5).map(item => ({ key: item.kind + ":" + item.id, title: item.name, note: integrationStatusLabel(item.status), run: () => openIntegration(item.kind, item.id) })),
    ],
  };
}

const profiles = () => state.boot?.preferences.providers ?? [];
function providerOptions(defaults = false): Array<[value: string, label: string]> {
  // Only saved provider profiles are real choices. The harness's CLI default
  // is not a desktop provider and must never appear as a selectable entry.
  return [["", defaults || profiles().length ? "Choose a provider" : "No provider configured"],
    ...profiles().map((p): [string, string] => [p.id, p.label])];
}
function displayResponseIdentity(metadata: ResponseModel) {
  const profile = profiles().find(({ id }) => id === (metadata.providerProfileId ?? metadata.providerId));
  const name = (id: string | undefined) => id ? desktopModelName(profile, id) : undefined;
  return responseIdentity({ ...metadata, actualModel: name(metadata.actualModel), requestedModel: name(metadata.requestedModel) });
}
function modelOptions(provider: string): Array<[value: string, label: string]> {
  const profile = profiles().find((item) => item.id === provider);
  return profile?.models.map((id) => [id, desktopModelName(profile, id)]) ??
    [["", "Provider default"]];
}
function defaultModelChoices(preferred?: string) {
  const provider = $("default-provider").value;
  $("default-model").disabled = !provider;
  choices($("default-model"), provider ? modelOptions(provider) : [["", "Choose a provider first"]], preferred);
}
function choices(select: HTMLSelectElement, values: readonly Choice[], preferred?: string | null) {
  select.replaceChildren(...values.map(([id, label]) => new Option(label, id)));
  if (values.some(([id]) => id === preferred)) select.value = preferred!;
}

const effort: EffortState = { key: "", drafts: new Map(), data: null, error: "", fallback: "", generation: 0, saving: false, savePromise: Promise.resolve() };
const effortLabel = (mode: string) => ({ default: "Auto", none: "Off", on: "On", xhigh: "Extra High", max: "Max" } as Record<string, string | undefined>)[mode] ?? formatModelName(mode);

function reasoningPath() {
  const params = new URLSearchParams();
  const session = state.session;
  const projectId = session?.projectId ?? activeProject()?.id;
  if (session?.id && !pendingHandoff()) params.set("session", session.id);
  if (projectId) params.set("projectId", projectId);
  params.set("provider", $("provider").value);
  if ($("model").value) params.set("model", $("model").value);
  return `/api/reasoning?${params}`;
}

function syncReasoningControls(refreshModes = false) {
  const picker = $("reasoning-mode");
  picker.disabled = state.busy || Boolean(state.operation) || Boolean(permissionSave) || effort.saving || !effort.data || effort.data.modes.length === 1;
  const quick = $("resume-reasoning");
  if (quick) {
    quick.disabled = picker.disabled;
    quick.hidden = !(providerRuntime() && effort.data?.modes.length! > 1);
    if (refreshModes && !quick.hidden) choices(quick, effort.data!.modes.map((mode): Choice => [mode, effortLabel(mode)]), picker.value);
  }
  $("effort-choices")?.setAttribute("aria-busy", String(effort.saving || (!effort.data && !effort.error)));
}

function renderReasoning() {
  const data = effort.data;
  const draft = effort.drafts.get(composerKey());
  choices($("reasoning-mode"), (data?.modes ?? ["default"]).map((mode): Choice => [mode, effortLabel(mode)]),
    data?.modes.includes(draft!) ? draft : data?.effective);
  const status = $("reasoning-status");
  const thinking = data?.control === "thinking.type" && data.modes.length > 1;
  status.textContent = effort.error || effort.fallback || (!data ? "Checking effort options…" :
    thinking ? "Thinking can be switched On or Off for this model." +
      (data.reasoningSource === "manual" ? " Manually configured, unverified by the provider."
        : data.reasoningSource === "heuristic" ? " Inferred from the model name." : "") :
    data.reasoningSource === "manual" ? "Effort levels are manually configured, not verified by the provider." :
    data.reasoningSource === "heuristic" && data.modes.length > 1 ? "Effort levels are inferred from the model name, not verified." :
    data.modes.length > 1 ? "" : data.reasoningSupported === false ? "This model reports no reasoning support." :
    data.reasoningSupported ? "This model manages its own reasoning." : "The provider does not report reasoning options for this model. You can set them in Settings · Models.");
  status.hidden = !status.textContent;
  syncReasoningControls(true);
  summaryEffort();
  renderContextUsage();
  renderModelPicker();
  atelier.renderChat();
}

function summaryEffort() {
  // External runtimes set their own effort label in renderModel; do not
  // overwrite it with the Penguin reasoning selection.
  if (!providerRuntime()) return;
  const mode = $("reasoning-mode").value;
  $("model-picker").firstElementChild.dataset.effort = effort.data?.modes.length! > 1 ? effortLabel(mode) : "";
}

async function loadReasoning(retry = false) {
  if (!state.boot || !activeProject()) return;
  const path = reasoningPath();
  const key = `${path}:${JSON.stringify(state.session?.settings ?? {})}`;
  if (key === effort.key && !retry) return;
  const generation = ++effort.generation;
  const draftKey = composerKey();
  Object.assign(effort, { key, data: null, error: "", fallback: "" });
  renderReasoning();
  syncDraft();
  try {
    const data = await request<ReasoningStatus>(path);
    if (generation !== effort.generation) return;
    effort.data = data;
    const selected = effort.drafts.get(draftKey) ?? data.selected;
    if (!data.modes.includes(selected)) {
      effort.fallback = `${effortLabel(selected)} is unavailable for this model. Switched to Auto.`;
      effort.drafts.set(draftKey, "default");
    }
  } catch (error) {
    if (generation !== effort.generation) return;
    effort.error = `Could not check effort options. Using Auto. ${(error as Error).message}`;
  }
  renderReasoning();
  syncDraft();
}

const formatTokens = new Intl.NumberFormat();
const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

const toolPhases: Record<string, string | undefined> = {
  browserScreenshot: "Requesting a browser screenshot…",
  readFile: "Reading a file…", listFiles: "Listing files…", glob: "Finding files…", grep: "Searching files…",
  bash: "Running a command…", writeFile: "Writing a file…", editFile: "Editing a file…", applyPatch: "Applying changes…",
  conversationSearch: "Searching earlier conversations…",
  memorySearch: "Checking project memory…", memoryRead: "Reading project memory…", memoryWrite: "Saving to project memory…",
  task: "Starting a subagent…", delegate_task: "Starting a subagent…",
  orchestrator_capabilities: "Checking available agents and models…", request_secret: "Asking for a secret…", sourceList: "Listing sources…", sourceRead: "Reading a source…", loadSkill: "Loading a skill…",
};
const toolPhase = (name: string) => toolPhases[name] ?? (name ? `Running ${name}…` : "Running a tool…");

function toolArgsLabel({ toolName, target, bytes }: ProviderStatus) {
  let label;
  switch (toolName) {
    case "writeFile": label = `Writing ${target || "file"}`; break;
    case "editFile":
    case "applyPatch": label = `Editing ${target || "file"}`; break;
    case "readFile": label = `Reading ${target || "file"}`; break;
    case "bash": label = "Preparing command"; break;
    case "task":
    case "delegate_task": label = "Preparing subagent"; break;
    default: label = `Preparing ${toolName || "tool"}`;
  }
  if (!Number.isFinite(bytes) || bytes! <= 0) return label;
  const size = bytes! < 1024 ? `${bytes} B` : bytes! < 1024 * 1024
    ? `${(bytes! / 1024).toFixed(bytes! >= 10 * 1024 ? 0 : 1)} KB`
    : `${(bytes! / (1024 * 1024)).toFixed(1)} MB`;
  return `${label}… ${size}`;
}

const tokenLabels: Array<[field: keyof TokenCounts, label: string]> = [["promptTokens", "Input"], ["completionTokens", "Output"], ["totalTokens", "Total"]];

function usageTable(rows: ReadonlyArray<readonly [label: string, value: ElementText]>) {
  const table = el("dl", undefined, "usage");
  for (const [label, value] of rows) table.append(el("dt", label), el("dd", value));
  return table;
}

function tokenUsageTable(totals: ChatTokenUsage) {
  if (totals.availability === "unavailable") return usageTable([["Chat tokens", "Unavailable"]]);

  const table = el("table", undefined, "token-usage");
  table.createCaption().textContent = "Chat tokens";
  const head = table.createTHead().insertRow();
  for (const name of ["Source", ...tokenLabels.map(([, label]) => label)]) {
    const th = el("th", name);
    th.scope = "col";
    head.append(th);
  }
  const body = table.createTBody();
  for (const [key, name, description] of [
    ["reported", "Reported", "Returned by the provider"],
    ["estimated", "Estimated", "Counted locally"],
    ["legacy", "Legacy", "Historical totals from older runs"],
  ] as const) {
    const counts = totals[key] ?? {};
    if (!Object.keys(counts).length) continue;
    const row = body.insertRow();
    const source = el("th", name);
    source.scope = "row";
    source.title = description;
    source.append(el("small", description));
    row.append(source);
    for (const [field] of tokenLabels) {
      const cell = row.insertCell();
      cell.textContent = counts[field] === undefined ? "—" : formatTokens.format(counts[field]!);
      if (counts[field] === undefined) cell.setAttribute("aria-label", "Unavailable");
    }
  }
  return table;
}

function savedChatModel(session: SessionDetail | null | undefined): ModelSelection | null {
  const saved = session?.settings?.model;
  if (saved !== undefined) return saved;
  // Legacy chats only recorded the requested model in their usage events.
  const latest = latestModel(session?.events?.slice(segmentStart()));
  if (!latest?.providerProfileId || !latest.requestedModel) return null;
  const profile = profiles().find(({ id }) => id === latest.providerProfileId);
  return profile?.models.includes(latest.requestedModel)
    ? { provider: profile.id, model: latest.requestedModel } : null;
}

function renderModel() {
  if (!state.boot) return;
  renderRuntime();
  renderChatEmptyState();
  workbench.syncSideModel();
  const runtime = activeRuntime();
  const modes = providerRuntime() ? {} : vendorModes(vendorSelection()?.model!);
  $("fast-mark").toggleAttribute("hidden", !modes.fast);
  $("ultracode-mark").hidden = !modes.ultracode;
  if (!providerRuntime()) {
    const { selected, effort } = renderVendorSelection();
    const model = vendorSelection()?.model ||
      (!pendingHandoff() && latestModel(state.session?.events?.slice(segmentStart()), state.liveModel)?.requestedModel);
    $("provider-label").textContent = runtimeNames[runtime];
    $("model-label").textContent = selected?.name || (model ? formatModelName(model) : "Runtime default");
    $("runtime-logo").setAttribute("href", "#i-" + modelFamilyLogo((selected?.id || model) as string | undefined, selected?.name));
    const summary = $("model-picker").firstElementChild;
    summary.dataset.effort = selected?.efforts.length ? effortLabel(effort.value === "default"
      ? selected.defaultEffort ?? "default" : effort.value) : "";
    summary.title = runtimeNames[runtime] + " / " + $("model-label").textContent +
      (modes.fast ? " · Fast mode" : "") + (modes.ultracode ? " · Ultracode" : "");
    summary.setAttribute("aria-label", summary.title);
    renderContextUsage();
    renderModelPicker();
    syncDraft();
    return;
  }
  const chatModel = pendingHandoff()?.model ?? (state.session?.id ? savedChatModel(state.session) : state.draftModel);
  const defaults = state.boot.preferences.defaults;
  const providerId = chatModel?.provider ?? defaults?.provider;
  const profile = profiles().find(({ id }) => id === providerId) ?? profiles()[0];
  const modelId = (chatModel && profile?.id === chatModel.provider ? chatModel.model : undefined)
    ?? (profile?.id === defaults?.provider ? defaults?.model : undefined) ?? profile?.models[0] ?? "";
  if (profile) {
    $("provider").value = profile.id;
    choices($("model"), modelOptions(profile.id), modelId);
  }
  const retired = chatModel && profile?.id !== chatModel.provider;
  const provider = retired ? chatModel.provider : profile?.label || runtimeInfo()!.label;
  const model = retired ? chatModel.model : modelId ? desktopModelName(profile, modelId) : "Provider default";
  const displayId = retired ? chatModel.model : modelId;
  $("provider-label").textContent = provider === model ? "" : provider;
  $("model-label").textContent = model;
  if (currentView.restored && currentView.running) renderRunNote();
  $("runtime-logo").setAttribute("href", "#i-" + modelFamilyLogo(displayId, model));
  summaryEffort();
  const summary = $("model-picker").firstElementChild;
  summary.title = `${provider} / ${model}${displayId && displayId !== model ? ` (${displayId})` : ""}`;
  summary.setAttribute("aria-label", `Provider and model: ${provider} / ${model}`);
  renderContextUsage();
  renderModelPicker();
  void loadReasoning();
}

function renderRunDefaults(draft?: Partial<Record<string, string>>) {
  const { preferences, defaults: effective } = state.boot!;
  const values = draft ?? { provider: preferences.defaults?.provider ?? "", model: preferences.defaults?.model,
    maxTurns: preferences.defaults?.maxTurns ?? "", autoContinue: effective.autoContinue ?? "0" };
  choices($("default-provider"), providerOptions(true), values.provider ?? "");
  $("default-provider").options[0].disabled = true;
  defaultModelChoices(values.model);
  const { maxTurns, autoContinue } = $("defaults").elements;
  maxTurns.value = values.maxTurns!;
  autoContinue.value = values.autoContinue!;
  if (!draft) manualForms.get("defaults")?.rebase();
}

function renderBoot() {
  const data = state.boot!;
  const project = activeProject();
  workbench.setProject(project);
  rememberSearch(false);
  updateRoute();
  $("workspace-name").textContent = project?.name ?? "Choose a project";
  $("workspace").title = project?.workspace ?? "";
  const directory = $("workspace-directory");
  directory.textContent = project?.workspace ?? (project ? "No folder selected" : "—");
  directory.title = project?.workspace ?? "";
  $("composer").hidden = !project;
  $("send-hint").hidden = !project;
  renderProjects(data.projects ?? []);
  $("version").textContent = `v${data.version}`;
  choices($("provider"), providerOptions(), state.draftModel?.provider ?? data.preferences.defaults?.provider);
  $("provider").options[0].disabled = true;
  choices($("model"), modelOptions($("provider").value), state.draftModel?.model ?? data.preferences.defaults?.model);
  renderPermission();
  syncRuntimeProject();
  renderRunDefaults(settingsUi.locked("defaults") ? Object.fromEntries(new FormData($("defaults"))) as Record<string, string> : undefined);
  $("run-auto").placeholder = "Default (" + (data.defaults.autoContinue ?? "0") + ")";
  renderBackground(data.background);
  if (!settingsUi.locked("notification-settings")) {
    const form = $("notification-settings");
    const { notifyApprovals, notifyFinishedRuns, approvalSound } = form.elements;
    notifyApprovals.checked = data.defaults.notifyApprovals !== false;
    notifyFinishedRuns.checked = data.defaults.notifyFinishedRuns !== false;
    approvalSound.checked = data.defaults.approvalSound !== false;
    approvalSound.disabled = !notifyApprovals.checked;
    if (!data.native) form.querySelector("[data-save-status]")!.textContent = "Preview only · Save in the desktop app";
  }
  if (!settingsUi.locked("composer-settings")) {
    const { enterToSend, duringRunMode, queueAfterRun } = $("composer-settings").elements;
    enterToSend.value = String(data.defaults.enterToSend);
    duringRunMode.value = data.defaults.duringRunMode ?? "queue";
    queueAfterRun.checked = data.defaults.queueAfterRun !== false;
    if (!data.native) $("composer-settings").querySelector("[data-save-status]")!.textContent = "Preview only · Save in the desktop app";
  }
  renderBindings(shortcutBindings);
  $("about-facts").replaceChildren(...usageTable([["Version", data.version], ["Saved keys", data.keyStorage ? "System keyring" : "Keyring unavailable"],
    ["Surface", data.native ? "Desktop app" : "Browser preview · settings are read-only"]]).children);
  renderAppearance(data.appearance);
  renderTrust(data.trust);
  $("settings-runtimes").replaceChildren(...state.runtimes!.map(runtime => {
    const row = record(runtime.label, runtime.installed ? "Installed" : "Unavailable");
    row.dataset.search = runtime.label + " runtime";
    row.tabIndex = -1;
    return row;
  }));
  const roster = $("agent-roster");
  roster.replaceChildren(...data.agents.map((helper) => {
    const row = record(helper.name, helper.description, [], helper.permissionMode === "plan" ? "Read-only" : "Workspace policy");
    const title = row.querySelector("h3")!;
    if (agentColors.has(helper.color)) {
      const dot = el("span", undefined, "agent-color-dot");
      dot.dataset.agentColor = helper.color;
      dot.setAttribute("aria-hidden", "true");
      title.prepend(dot);
    }
    prependPluginIcon(title, helper.iconUrl, "agent-icon");
    return row;
  }));
  renderProviders();
  settingsUi.find();
  renderPlugins();
  renderServers();
  void skills.load();
  renderHooks();
  const tools = data.plugins.find(({ kind }) => kind === "builtin")?.capabilities ?? [];
  const descriptions = new Map(data.tools.map(({ name, description }) => [name, description]));
  $("builtin-tools").replaceChildren(...tools.map((name) => record(name, descriptions.get(name))));
  renderSources();
  renderModel();
  void loadCommands();
  renderIntegrationsOverview();
  renderSettingsDanger();
  renderOnboardingSurface();
  syncControls();
}
async function reloadBoot() {
  state.commandsKey = effort.key = "";
  const [boot, runtime, shortcuts] = await Promise.all([
    request<BootPayload>("/api/bootstrap"), request<{ descriptors: RuntimeDescriptor[] }>("/api/runtimes"),
    !state.boot && request<{ bindings: ShortcutBindings }>("/api/shortcuts").catch(error => {
      $("shortcut-status").textContent = (error as Error).message;
      return null;
    }),
  ]);
  if (shortcuts) shortcutBindings = shortcuts.bindings;
  for (const name of oauthPolls.keys()) {
    const server = boot.mcp.find((item) => item.name === name);
    if (state.boot?.projectId !== boot.projectId || !server || server.disabled ||
        server.transport !== "http" || server.url !== state.boot?.mcp.find((item) => item.name === name)?.url) stopOAuth(name);
  }
  const initialBoot = !state.boot;
  state.boot = boot;
  if (initialBoot) {
    restoreSavedDrafts();
    void wallpaper("GET");
  }
  state.runtimes = runtime.descriptors;
  for (const { id, label } of state.runtimes) runtimeNames[id] = label;
  state.catalog = null;
  mcpConnections.clear();
  renderBoot();
  void loadCapabilities();
  if (state.view === "mcp" && !$("mcp-catalog").hidden) void loadMcpCatalog();
}
async function save(update: object) {
  const result = await request<NextRunResult>("/api/preferences", "PUT", update);
  await reloadBoot();
  return result;
}

function record(title: string, description?: string, actions: Node[] = [], status?: string): RecordRow {
  const row = el("div", undefined, "record");
  const copy = el("div");
  copy.append(el("h3", title));
  if (description) copy.append(el("p", description));
  row.append(copy);
  if (status) row.append(el("span", status, status === "Enabled" ? "status enabled" : "status"));
  if (actions.length) {
    const controls = el("div", undefined, "row-actions");
    controls.append(...actions);
    row.append(controls);
  }
  return row as RecordRow;
}

// A run can end while a plugin change is still saving. Its queued follow-up waits.
let pluginChange: Promise<void> = Promise.resolve();

let catalogData: McpDeps["catalogData"];
let catalogRequest = 0;

const {
  atelier, renderProviders, testProviderConnection, providerDialog, catalogLink, showMcpCatalog,
  loadMcpCatalog, renderMcpCatalog, mcpConnections, renderServers, oauthPolls, stopOAuth, mcpDialog,
  importSkill, renderHooks, hookDialog, renderAgents, loadAgents, refreshAgents,
}: ReturnType<typeof mountMcpProviders> = mountMcpProviders({
  $, el, button, icon, state: state as McpDeps["state"], request, notice, savedNotice, statePanel, modal, field,
  editorButton: editorButton as McpDeps["editorButton"],
  mountModelAtelier: mountModelAtelier as unknown as McpDeps["mountModelAtelier"], settingsUi, selectSettings, selectedSection,
  settingsBusy, describeDisabled, catalogUi,
  save, saveRunDefaults, reloadBoot, syncControls, profiles, modelPreference, desktopModelName, formatModelName,
  modelFamilyLogo: modelFamilyLogo as unknown as McpDeps["modelFamilyLogo"], formatTokens, effortLabel, reasoningLevels,
  providerRuntime, displayText, effort, choices,
  modelOptions, show, activeProject, usageTable, isReservedOrchestratorName, rowFocus, discover, record,
  statusChip, integrationItemFor, mcpStepper, runtimeMatrix, applyHubFilter, copyButton, markdown,
  browsePath, manageTrust, focusComposer, openSession,
  get catalogData() { return catalogData; },
  set catalogData(value) { catalogData = value; },
  get catalogRequest() { return catalogRequest; },
  set catalogRequest(value) { catalogRequest = value; },
});

const approvalsUi = mountApprovals({
  $, el, button, icon, state, request, notice, pretty, codeLines, formatModelName, runs: runs as ApprovalsDeps["runs"],
  updateRunCount, updateTimers, restoredStatus: restoredStatus as unknown as ApprovalsDeps["restoredStatus"], renderSessions,
  runTitle, focusRun, closeSidebar, focusComposer,
  get currentView() { return currentView as ApprovalsDeps["currentView"]; },
  get runSummaries() { return runSummaries; },
  get clockOffset() { return clockOffset; },
  set clockOffset(value) { clockOffset = value; },
  get workbench() { return workbench; },
});
const {
  setSecretVisibility, clearPollError, pollError, inbox, refreshInbox, removeInboxItem, approve,
} = approvalsUi;

async function discover(server?: string) {
  if (state.busy) return;
  state.busy = true;
  syncControls();
  const result = $("mcp-result");
  const status = el("p", server ? `Checking ${server}…` : "Checking configured servers…", "muted");
  status.setAttribute("role", "status");
  result.replaceChildren(status);
  if (server) mcpConnections.delete(server);
  else mcpConnections.clear();
  let hasResults = false;
  try {
    await stream("/api/tools", { projectId: activeProject()?.id, mcpServer: server }, ({ type, data }) => {
      if (type === "tools") {
        hasResults = true;
        const tools = (data as ToolInfo[]).filter((tool) => tool.name.startsWith("mcp__"));
        status.textContent = tools.length ? `${tools.length} MCP tool${tools.length === 1 ? "" : "s"} available` : "No MCP tools were returned.";
        for (const tool of tools) result.append(activity(tool.name, tool.description));
      } else if (type === "mcp_connection") {
        mcpConnections.set((data as McpConnection).name, (data as McpConnection).status);
      } else if (type === "mcp_resources") {
        result.append(activity(`${(data as McpResources).name} resources`, (data as McpResources).resources.map(({ name, mimeType }) =>
          mimeType ? `${name} · ${mimeType}` : name).join("\n") + ((data as McpResources).truncated ? "\n… Additional resources available" : "")));
      } else if (type === "error" || type === "log") {
        result.append(el("p", typeof data === "string" ? data : pretty(data), "connection-issue"));
      }
    });
    if (!hasResults) status.textContent = "Connection check ended before returning tools.";
  } catch (error) { status.textContent = (error as Error).message; }
  finally {
    state.busy = false;
    renderServers();
    renderMcpCatalog();
    syncControls();
  }
}

for (const nav of document.querySelectorAll<HTMLElement>("[data-view]")) nav.onclick = () => show(nav.dataset.view as ViewName);
$("back-to-chat").onclick = () => show("chat");
addEventListener("hashchange", () => {
  if (routeReady) void restoreRoute(hashRoute(), { keepWorkbenchWhenMissing: history.state?.workbenchTab !== null });
});
$("breadcrumb-area").onclick = () => {
  if (!$("workbench").hidden) $("workbench-close").click();
  if (state.view === "chat") return threads.picker();
  if (state.view === "settings") {
    return settingsUi.openSearch();
  }
  const heading = $(state.view + "-title");
  heading?.focus();
  heading?.scrollIntoView({ block: "start" });
};
$("breadcrumb").onclick = () => {
  if (state.view === "settings") {
    selectSettings(selectedSection()!.dataset.settings!);
    selectedSection()!.focus();
  } else if (state.session) threads.manage(state.session.id);
};
$("breadcrumb-tab").onclick = event => {
  if (event.target === $("breadcrumb-file")) openCommandPalette("@");
  else $("tab-" + workbench.route.workbenchTab)?.focus();
};
$("workbench-back").onclick = () => {
  $("workbench-close").click();
  if (state.view !== "chat") show("chat");
  focusComposer();
};
for (const item of $("sidebar").querySelectorAll<HTMLElement>("nav button[data-view]")) {
  item.ariaLabel = item.title = item.querySelector("span:last-of-type")!.textContent;
}
function syncModalBackground() {
  const sidebar = $("sidebar");
  const workbenchModal = $("workbench").ariaModal === "true";
  const modal = workbenchModal || sidebar.ariaModal === "true";
  const main = document.querySelector("main")!;
  if (main.inert && !modal && $("approval")?.childElementCount) approvalsUi.chatDecisionAfter = performance.now() + 500;
  sidebar.inert = workbenchModal;
  shell.querySelector<HTMLElement>(".titlebar")!.inert = main.inert = modal;
  // Keep alerts inside the active dialog's accessibility tree and Tab order.
  const notifications = document.querySelector(".notifications")!;
  const parent = workbenchModal ? $("workbench") : modal ? sidebar : document.body;
  if (notifications.parentElement !== parent) parent.append(notifications);
}
closeSidebar();
$("project-trust").onclick = manageTrust;
$("reasoning-mode").onchange = async () => {
  const chosen = $("reasoning-mode").value as ReasoningMode;
  if (!effort.data?.modes.includes(chosen) || state.busy || state.operation || effort.saving || permissionSave) return;
  const session = state.session;
  effort.fallback = "";
  if (!session?.id || pendingHandoff()) {
    effort.drafts.set(composerKey(), chosen);
    renderReasoning();
    return;
  }
  const path = reasoningPath();
  effort.saving = true;
  const save = (async () => {
    try {
      const data = await request<ReasoningStatus>(path, "PATCH", { reasoning: chosen });
      effort.drafts.delete(session.id);
      if (state.session?.id === session.id && reasoningPath() === path) {
        state.session.settings = { ...state.session.settings, reasoning: data.selected };
        await loadReasoning(true);
      }
    } catch (error) {
      notice((error as Error).message);
      renderReasoning();
    } finally {
      effort.saving = false;
      syncControls();
    }
  })();
  effort.savePromise = save;
  syncControls();
  await save;
};
$("refresh-memory").onclick = refreshMemory;
$("add-note").onclick = () => noteEditor();
$("import-note").onclick = importNote;
$("dialog-x").onclick = $("cancel").onclick = () => $("dialog").close();
$("dialog").addEventListener("cancel", (event) => {
  if ($("cancel").disabled) event.preventDefault();
});
$("edit-attachments").onclick = () => sourceEditor(false);
$("edit-project-sources").onclick = () => sourceEditor(true);
$("autonomy").oninput = describeAgentSettings;
$("prompt-settings").elements.promptMode.onchange = describeAgentSettings;
const agentFields = () => {
  const fields = $("agent-settings").elements;
  return {
    autonomy: Number(fields.autonomy.value), maxConcurrentDelegates: Number(fields.maxConcurrentDelegates.value),
    communication: fields.communication.value,
    alwaysPlan: fields.alwaysPlan.checked, planComplex: fields.planComplex.checked,
    clarifyEarly: fields.clarifyEarly.checked, implementAfterConfirmation: fields.implementAfterConfirmation.checked,
    confirmApproach: fields.confirmApproach.checked,
  };
};
const agentForm = settingsUi.autosave("agent-settings", explicit => saveRuntimeSettings("agent", agentFields(), { quiet: !explicit }), { enabled: () => Boolean(runtimeSettings) });
const restoreRuntimeForm = (id: string) => () => {
  settingsUi.setState(id, "saved");
  // Never restore values that were loaded for another project.
  if (runtimeSettings && projectFormOwner === activeProject()?.id) renderRuntimeSettings(runtimeSettings);
};
manualForms.set("prompt-settings", settingsUi.manual("prompt-settings", {
  restore: restoreRuntimeForm("prompt-settings"),
  save() {
    const { promptMode, customInstructions, workflowInstructions } = $("prompt-settings").elements;
    return saveRuntimeSettings("agent", { promptMode: promptMode.value, customInstructions: customInstructions.value, workflowInstructions: workflowInstructions.value });
  },
}));
manualForms.set("project-behavior", settingsUi.manual("project-behavior", {
  restore: restoreRuntimeForm("project-behavior"),
  async save() {
    const owner = projectFormOwner;
    if (!runtimeSettings || owner !== activeProject()?.id) throw new Error("The project changed. Reopen this page to edit its instructions.");
    const sent = projectContextFields();
    await saveRuntimeSettings("projectContext", sent);
    // The project was switched while this was saved, and nothing was edited since.
    if (JSON.stringify(projectDrafts.get(owner)) === JSON.stringify(sent)) projectDrafts.delete(owner);
  },
}));
$("reset-prompt").onclick = async () => {
  try {
    await saveRuntimeSettings("agent", { promptMode: "standard", customInstructions: "", workflowInstructions: "" });
    restoreRuntimeForm("prompt-settings")();
  } catch (error) { notice((error as Error).message); }
};
$("probe-sandbox").onclick = async () => {
  const control = $("probe-sandbox");
  const status = $("sandbox-diagnostic");
  const settings = runtimeSettings;
  const projectId = activeProject()?.id;
  const isCurrent = () => settings === runtimeSettings && projectId === activeProject()?.id;
  control.disabled = true;
  status.textContent = "Testing saved isolation…";
  try {
    const { sandbox } = await request<RuntimeSettings>(runtimeSettingsPath(true));
    if (isCurrent()) status.textContent = describeSandboxEnforcement(sandbox);
  } catch (error) {
    if (isCurrent()) status.textContent = `Could not test saved isolation. ${(error as Error).message}`;
  }
  finally { control.disabled = false; }
};
$("default-provider").onchange = () => defaultModelChoices();
async function saveRunDefaults(values: object) {
  const result = await save({ ...values, kind: "defaults" });
  state.draftModel = null;
  state.permission = undefined;
  state.permissionConfirmedFullAccess = false;
  renderBoot();
  await loadRuntimeSettings();
  savedNotice("Run defaults saved.", result);
}
manualForms.set("defaults", settingsUi.manual("defaults", {
  restore: () => renderRunDefaults(),
  save: () => saveRunDefaults(Object.fromEntries(new FormData($("defaults")))),
}));
$("notification-settings").elements.notifyApprovals.onchange = event => {
  $("notification-settings").elements.approvalSound.disabled = !(event.target as HTMLInputElement).checked;
};
settingsUi.autosave("background-settings", async () => {
  const { keepRunning, startAtLogin } = $("background-settings").elements;
  await save({ kind: "background", keepRunning: keepRunning.checked, startAtLogin: startAtLogin.checked });
});
const notificationForm = settingsUi.autosave("notification-settings", async explicit => {
  const { notifyApprovals, notifyFinishedRuns, approvalSound } = $("notification-settings").elements;
  await save({ kind: "notifications", notifyApprovals: notifyApprovals.checked,
    notifyFinishedRuns: notifyFinishedRuns.checked, approvalSound: approvalSound.checked });
  if (explicit) notice("Desktop notification settings saved.", "success");
});
const composerForm = settingsUi.autosave("composer-settings", async explicit => {
  const { enterToSend, duringRunMode, queueAfterRun } = $("composer-settings").elements;
  await save({ kind: "composer", enterToSend: enterToSend.value, duringRunMode: duringRunMode.value, queueAfterRun: String(queueAfterRun.checked) });
  if (explicit) notice("Chat input settings saved.", "success");
});
$("dialog").addEventListener("close", () => {
  for (const field of $("dialog-body").querySelectorAll<HTMLInputElement>('input[type="password"]')) field.value = "";
});
$("add-provider").onclick = () => providerDialog();
$("install-plugin").onclick = installPlugin;
for (const view of ["installed", "catalog", "claude"] as const) {
  $(`plugins-${view}-tab`).onclick = () => showPluginView(view);
}
$("plugin-catalog-search").oninput = renderPluginCatalog;
$("plugin-catalog-category").onchange = renderPluginCatalog;
$("plugin-catalog-format").onchange = renderPluginCatalog;
$("refresh-claude-plugins").onclick = () => loadPluginView("claude");
$("add-mcp").onclick = () => mcpDialog();
$("mcp-configured-tab").onclick = () => showMcpCatalog(false);
$("mcp-catalog-tab").onclick = () => showMcpCatalog(true);
$("mcp-search").oninput = renderMcpCatalog;
$("mcp-category").onchange = () => { renderMcpCatalog(); syncControls(); };
const skills = mountSkills({ $, el, button, icon, statePanel, field, modal, request, notice, show, manageTrust, activeProject,
  state, prependPluginIcon, viewInstalledPlugin: viewInstalledPlugin as SkillsDeps["viewInstalledPlugin"], rowFocus, statusChip,
  rendered: () => applyHubFilter("skills"),
  async changed() {
    state.commandsKey = "";
    void loadCommands();
    await refreshIntegrationCounts().catch(error => notice(error.message));
  },
});
$("import-skill").onclick = importSkill;
$("add-hook").onclick = () => hookDialog();
$("discover").onclick = () => void discover();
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
function contextSnapshot(): ContextSnapshot {
  const runtime = activeRuntime();
  const latest = latestModel(state.session?.events?.slice(segmentStart()), state.liveModel);
  if (runtimeInfo()?.session === "vendor") {
    const selection = vendorSelection()?.model;
    const matching = latest?.providerId === runtime && (!selection || latest.requestedModel === selection);
    return { provider: runtimeNames[runtime], model: matching ? latest.requestedModel : selection, latest,
      matching, usage: matching ? contextUsage(latest) : null };
  }
  const configured = state.session?.settings?.model;
  const provider = configured?.provider || $("provider").value || effort.data?.provider;
  const model = configured?.model || $("model").value || effort.data?.model;
  const matching = Boolean(model) && latest?.requestedModel === model &&
    (latest?.providerProfileId ?? latest?.providerId) === provider;
  const profile = profiles().find(({ id }) => id === provider);
  const preference = modelPreference(profile, model!);
  const catalogWindow = preference?.discovered?.contextWindow ?? preference?.contextWindow;
  const metadata = matching ? { ...latest, contextWindow: latest!.contextWindow ??
    (!latest!.actualModel || latest!.actualModel === model ? catalogWindow : undefined) } : null;
  return { provider, model, latest, matching, catalogWindow, metadata, usage: contextUsage(metadata) };
}

function projectContext(snapshot = contextSnapshot()) {
  const { usage, catalogWindow } = snapshot;
  const limit = usage?.window ?? catalogWindow;
  const files = pendingAttachments();
  const extra = Math.ceil($("prompt").value.length / 4) + files.reduce((total, file) =>
    total + ((file as Sized).size ? Math.ceil((file as Sized).size! / 4) : file.kind === "folder" ? 2000 : 500), 0) +
    attachedSkills(pendingContext()).length * 500;
  const fraction = limit ? ((usage?.tokens ?? 0) + extra) / limit : 0;
  const indicator = $("context-indicator");
  indicator.dataset.pressure = fraction >= .95 ? "critical" : fraction >= .8 ? "high" : fraction >= .6 ? "medium" : "low";
  indicator.style.setProperty("--context-projected", Math.min(1, fraction) * 100 + "%");
  const label = $("context-projection");
  // A short draft does not move a large context. Say nothing until it does.
  const grows = !limit || Math.round(fraction * 100) > Math.round((usage?.tokens ?? 0) / limit * 100);
  label.textContent = extra && grows ? " → ~" + (limit ? Math.ceil(fraction * 100) + "%" : formatTokens.format(extra) + " draft tokens") : "";
  label.title = "Estimated from draft characters and attachment sizes. Unknown sizes use a rough allowance.";
  return extra;
}

function renderContextUsage() {
  if (!state.boot) return;
  const snapshot = contextSnapshot();
  const { matching, latest, catalogWindow, usage } = snapshot;
  const describe = (format: (value: number) => string) => usage ? `${usage.source === "estimated" ? "~" : ""}${Math.round(usage.utilization * 100)}% · ${format(usage.tokens)} / ${format(usage.window)}`
    : matching && Number.isFinite(latest!.contextTokens) ? `${format(latest!.contextTokens!)} tokens · limit not configured`
    : catalogWindow ? `Context limit ${format(catalogWindow)}` : "Context unavailable";
  const label = describe(formatTokens.format);
  workbench.activity.context(usage ?? contextUsage(latest));
  const indicator = $("context-indicator");
  $("context-label").textContent = describe(compactTokens.format);
  $("context-label").title = label;
  $("settings-context").textContent = "Current chat · " + label;
  indicator.title = usage ? `Last request context (${usage.source}): ${label}` : label;
  indicator.setAttribute("aria-label", indicator.title);
  indicator.style.setProperty("--context-progress", usage ? `${Math.min(1, usage.utilization) * 100}%` : "0%");
  $("settings-context").parentElement!.style.setProperty("--context-progress", indicator.style.getPropertyValue("--context-progress"));
  indicator.disabled = false;
  projectContext(snapshot);
}

$("context-indicator").onclick = () => {
  const { provider, model, matching, latest, catalogWindow, usage } = contextSnapshot();
  const count = matching && Number.isFinite(latest!.contextTokens) ? latest!.contextTokens! : undefined;
  const source = usage?.source ?? (matching ? latest!.contextTokensSource : undefined);
  const rows: Array<[label: string, value: string]> = [
    ["Provider", provider || "Not selected"],
    ["Model", model || "Not selected"],
    ["Last request context", count !== undefined ? `${formatTokens.format(count)} tokens`
      : matching ? "Count unavailable" : "No request for this model yet"],
    ["Draft estimate", "~" + formatTokens.format(projectContext()) + " additional tokens"],
    ["Context limit", usage ? formatTokens.format(usage.window)
      : catalogWindow ? formatTokens.format(catalogWindow) : "Not configured"],
    ["Utilization", usage ? `${Math.round(usage.utilization * 100)}%` : "Unavailable"],
    ["Remaining budget", usage ? `${formatTokens.format(Math.max(0, usage.window - usage.tokens))} tokens` : "Unavailable"],
    ["Usage source", source === "reported" ? "Reported by the provider or runtime" :
      source === "estimated" ? "Local estimate" : "Unavailable"],
    ["Context limit source", matching && latest!.contextWindow ? "Last response metadata" :
      catalogWindow ? "Model configuration or catalog" : "Unavailable"],
  ];
  const ring = el("div", undefined, "context-detail-ring");
  ring.style.setProperty("--context-progress", usage ? `${Math.min(1, usage.utilization) * 100}%` : "0%");
  const fields: HTMLElement[] = [el("div", undefined, "context-detail"), ring, usageTable(rows)];
  fields.push(button("View chat usage", () => {
    $("dialog").close();
    showUsage();
  }, "quiet-button"));
  fields.push(button("Subscription limits", () => showUsage(true), "quiet-button"));
  fields.push(button("Preview workspace context", threads.context, "quiet-button"));
  modal("Context usage", "Done", () => {}, fields);
  $("cancel").hidden = true;
};

function showUsage(openLimits = false) {
  const events = transcript(state.session?.events);
  const usage = usageTable([["Messages", events.length], ["Tool calls", events.filter((item) => item.role === "tool").length]]);
  $("model-picker").open = false;
  $("chat-actions").open = false;
  const { metadata, usage: context } = contextSnapshot();
  const details = [];
  if (metadata) details.push(el("p", `Last response used ${displayText(displayResponseIdentity(metadata))}`));
  if (context) {
    const meter = el("progress");
    meter.max = context.window;
    meter.value = context.tokens;
    meter.ariaLabel = "Last request context";
    details.push(el("p", `${formatTokens.format(context.tokens)} / ${formatTokens.format(context.window)} context tokens (${context.source})`, "muted"), meter);
  }
  if (metadata?.durationMs !== undefined) details.push(el("p",
    `Run took ${formatDuration(metadata.durationMs)}${metadata.firstTokenMs !== undefined ? ` · first token after ${formatDuration(metadata.firstTokenMs)}` : ""}`, "muted"));
  const timing = metadata?.runTiming;
  if (timing && [timing.providerMs, timing.toolMs, timing.sandboxSetupMs].every(Number.isFinite)) {
    details.push(usageTable([
      ["Model requests", formatDuration(timing.providerMs)],
      ["Tool calls", formatDuration(timing.toolMs)],
      ["Sandbox setup", formatDuration(timing.sandboxSetupMs)],
    ]), el("small", "Cumulative times can overlap. Tool calls include their sandbox setup and approval waits.", "muted"));
  }
  threads.usage(state.session?.id, [usage, ...details], openLimits);
}
$("usage-open").onclick = $("settings-usage").onclick = () => showUsage();
$("settings-limits").onclick = () => showUsage(true);
// The welcome composer is centered, so a tall picker can extend past the titlebar.
function fitComposerMenus() {
  const available = $("composer").getBoundingClientRect().top - $("chat").getBoundingClientRect().top - 12;
  $("composer").style.setProperty("--menu-height", Math.max(100, available) + "px");
}
const menuBounds = new ResizeObserver(fitComposerMenus);
menuBounds.observe($("composer"));
menuBounds.observe($("chat"));
function trackDisclosure(menu: HTMLDetailsElement) {
  const summary = menu.querySelector("summary")!;
  const sync = () => summary.setAttribute("aria-expanded", String(menu.open));
  menu.addEventListener("toggle", sync);
  sync();
}
const openCommandPalette = mountCommandPalette({
  $, el, button, icon, state: state as SearchDeps["state"], request, notice, displayText,
  matchesKey: matchesKey as SearchDeps["matchesKey"], ariaShortcut: ariaShortcut as SearchDeps["ariaShortcut"],
  activeProject: activeProject as SearchDeps["activeProject"], changeProject: changeProject as SearchDeps["changeProject"],
  navigationLocked, manageTrust, sessionInProject: sessionInProject as SearchDeps["sessionInProject"], sessionStatus,
  cleanPaletteRecents, recentItems: recentItems as SearchDeps["recentItems"], saveRecent, routeChatId, routeSection, routeAnchor,
  safeRouteFilePath,
  insertComposerCommand, show, selectSettings, integrationStatusLabel, integrationReasonLabel, openIntegration,
  newChat, openSession, hideSessionPreview, layoutActions, runTitle, runPhase, focusRun,
  highlightMatch, rankedMatches, showShortcuts, paletteCommands, paletteHit: paletteHit as SearchDeps["paletteHit"],
  get sessionsLoaded() { return sessionsLoaded; },
  get inboxItems() { return approvalsUi.inboxItems as SearchDeps["inboxItems"]; },
  get runSummaries() { return runSummaries; },
  get threads() { return threads; },
  get workbench() { return workbench; },
  set refreshCommandPalette(refresh: () => void) { refreshCommandPalette = refresh; },
});
const transientMenus = ["chat-actions", "project-picker", "model-picker", "permission-picker", "attachment-menu"].map($) as HTMLDetailsElement[];
transientMenus.forEach(trackDisclosure);
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
  if (event.key === "Escape" && document.querySelector(":popover-open")) return;
  if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey &&
      ((event.target as HTMLElement).isContentEditable || (event.target as Element).closest?.("input, textarea, select, [role=textbox], .xterm, .cm-editor"))) return;
  if (state.view === "chat" && matchesKey(event, "terminal")) {
    event.preventDefault();
    if (!event.repeat) workbench.toggleTerminal();
    return;
  }
  if ((event.target as Element).closest?.(".xterm, .cm-editor")) return;
  const layout = layoutActions.find(action => action.key && matchesKey(event, action.key as CommandKey));
  if (layout && layout.available()) {
    if (layout.key !== "quickOpen" && ((event.target as HTMLElement).isContentEditable ||
        (event.target as Element).closest?.("input, textarea, select, [role=textbox], .xterm, .cm-editor"))) return;
    event.preventDefault();
    if (!event.repeat) layout.run();
    return;
  }
  if (state.view === "chat" && matchesKey(event, "find")) {
    event.preventDefault();
    chatFind.open();
    return;
  }
  if (event.key === "Escape" && !$("chat-find").hidden) {
    event.preventDefault();
    chatFind.close();
    return;
  }
  if (state.view === "chat" && matchesKey(event, "detail")) {
    event.preventDefault();
    if (!event.repeat) cycleDetailLevel();
    return;
  }
  if (state.view === "chat" && matchesKey(event, "dictate")) {
    event.preventDefault();
    if (!event.repeat && !$("dictation").disabled) dictation.shortcut();
    return;
  }
  const openMenu = transientMenus.find((menu) => menu.open);
  if (event.key === "Escape" && openMenu) {
    openMenu.open = false;
    (openMenu.firstElementChild as HTMLElement).focus();
    return;
  }
  if (event.key === "Escape") {
    for (const menu of document.querySelectorAll<HTMLDetailsElement>("details.session-menu[open], details.artifact-menu[open]")) {
      menu.open = false;
      menu.querySelector("summary")?.focus();
      return;
    }
    if (codeComposer.open) {
      closeCodeComposer(true);
      return;
    }
    if (slash.open) {
      closeSlash();
      focusComposer();
      return;
    }
    if (mentions.range) {
      closeMentions();
      focusComposer();
      return;
    }
    if (state.view === "chat" && dictation.escape()) {
      event.preventDefault();
      return;
    }
  }
  if (event.key === "Escape" && $("sidebar").classList.contains("open")) {
    closeSidebar();
    return;
  }
  if (matchesKey(event, "escape") && !$("workbench").hidden) {
    event.preventDefault();
    $("workbench-close").click();
    return;
  }
  if (matchesKey(event, "interrupt") && escapeInterrupt.checked && state.run && event.target === promptEditor()) {
    event.preventDefault();
    if (event.repeat || event.isComposing || $("stop").disabled) return;
    const now = performance.now();
    if (pendingEscape?.run === state.run && now - pendingEscape.time <= 600) {
      pendingEscape = null;
      $("stop").click();
    } else {
      pendingEscape = { run: state.run, time: now };
    }
    return;
  }
  if (matchesKey(event, "settings")) {
    event.preventDefault();
    if (!event.repeat && state.boot) settingsUi.openSearch();
    return;
  }
  if (matchesKey(event, "newChat")) { event.preventDefault(); if (!event.repeat) void newChat(true); }
  if (matchesKey(event, "search")) {
    event.preventDefault();
    if (!event.repeat) openCommandPalette();
  }
});
let pendingEscape: { run: string; time: number } | null = null;
document.addEventListener("keydown", event => {
  if (event.key !== "Escape") pendingEscape = null;
}, true);
window.addEventListener("blur", () => { pendingEscape = null; }, true);
const escapeInterrupt = $("escape-interrupt");
try { escapeInterrupt.checked = localStorage.getItem("penguin.escapeInterrupt") !== "false"; } catch { /* Private window. */ }
escapeInterrupt.onchange = () => {
  try { localStorage.setItem("penguin.escapeInterrupt", String(escapeInterrupt.checked)); }
  catch { notice("Escape preference applies only in this window.", "warning"); }
};

async function cyclePermission() {
  const owner = currentView;
  const runtime = activeRuntime();
  // An earlier shortcut may start another save before this one resumes.
  while (permissionSave && !state.busy && !state.operation) {
    const preset = activePermissionPreset();
    await permissionSave;
    if (owner !== currentView || state.view !== "chat" || runtime !== activeRuntime() || $("dialog").open) return;
    if (!permissionSave && preset !== activePermissionPreset()) return;
  }
  const options = [...$("permission-mode").querySelectorAll<HTMLButtonElement>("[data-permission]")];
  const next = options[(options.findIndex(option => option.ariaPressed === "true") + 1) % options.length];
  if (!next || next.disabled || state.busy || state.operation) {
    return notice(state.run ? "Permissions are locked until the run ends." : "Wait for the current operation to finish.", "warning");
  }
  // Delegate to the picker so Full Access follows the same confirmation flow.
  next.click();
  if ($("dialog").open) {
    $("dialog").addEventListener("close", () => focusComposer(), { once: true });
  } else {
    focusComposer();
    $("action-announcement").textContent = "Permissions · " + $("permission-label").textContent;
  }
}

let composing = false;
document.addEventListener("compositionstart", () => { composing = true; });
document.addEventListener("compositionend", () => { composing = false; });
for (const editor of [inlinePrompt, $("prompt")]) editor.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.target !== editor) return;
  if (composing || event.isComposing || event.keyCode === 229) return;
  const cycle = !mentions.range && !slash.open && matchesKey(event, "cycle");
  if (cycle || matchesKey(event, "history") || matchesKey(event, "stash")) {
    if (event.repeat || state.picking || codeComposer.open) return;
    event.preventDefault();
    closeMentions();
    closeSlash();
    if (cycle) return cyclePermission();
    if (matchesKey(event, "history")) return openPromptHistory();
    const draft = snapshotPrompt();
    clearRecall();
    if (draft.text || draft.context.length) {
      stashPrompt(draft);
      restorePrompt({ text: "" });
      notice("Draft stashed. Press " + shortcut("stash") + " in an empty composer to restore it.", "success");
    } else {
      const item = promptStashes.get(composerKey())?.shift();
      if (item) restorePrompt(item);
      else notice("No stashed prompts in this chat.", "info");
    }
    return;
  }
  if (event.key === "Enter" && (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) return;
  if (!mentions.range && !slash.open && (matchesKey(event, "older") || matchesKey(event, "newer"))) {
    if (recallPrompt(event.key === "ArrowUp" ? -1 : 1)) event.preventDefault();
    return;
  }
  if (mentions.range) {
    if (mentions.menu && (event.key === "Escape" || (event.key === "ArrowLeft" && mentions.range.query.endsWith("/")))) {
      event.preventDefault();
      return openPluginMenu();
    }
    if (event.key === "Escape") { event.preventDefault(); closeMentions(); return; }
    if (event.key === "ArrowRight" && mentions.rows[mentions.active]?.menu) {
      event.preventDefault();
      return openPluginMenu((mentions.rows[mentions.active] as { id: string }).id);
    }
    if (event.key === "Enter" || event.key === "Tab") {
      const item = mentions.rows[mentions.active];
      if (item) { event.preventDefault(); void selectMention(item); return; }
      if (event.key === "Tab") closeMentions();
      else event.preventDefault();
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const count = mentions.rows.length;
      event.preventDefault();
      if (!count) return;
      mentions.preferred = null;
      mentions.active = (mentions.active + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
      promptEditor().setAttribute("aria-activedescendant", `mention-option-${mentions.active}`);
      [...$("mention-palette").querySelectorAll(".mention-item")].forEach((row, index) => {
        row.setAttribute("aria-selected", String(index === mentions.active));
        if (index === mentions.active) row.scrollIntoView({ block: "nearest" });
      });
      return;
    }
  }
  if (slash.open) {
    if (event.key === "ArrowDown") { event.preventDefault(); moveSlashActive(1); return; }
    if (event.key === "ArrowUp") { event.preventDefault(); moveSlashActive(-1); return; }
    if (event.key === "Tab" || event.key === "Enter") {
      const command = slash.items[slash.active];
      if (command) {
        event.preventDefault();
        completeSlash(command);
        return;
      }
      if (event.key === "Tab") { closeSlash(); return; }
    }
    if (event.key === "Escape") { event.preventDefault(); closeSlash(); return; }
  }
});
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing || composing || event.keyCode === 229 || state.view !== "chat") return;
  const override = matchesKey(event, "after") ? "after" : matchesKey(event, "alternate") ? "alternate" : null;
  if (!override && (!matchesKey(event, "send") || !state.boot?.defaults.enterToSend)) return;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  const inPrompt = target === $("prompt") || target === inlinePrompt;
  if (document.querySelector("dialog[open], details.session-menu[open], details.artifact-menu[open], [role=dialog]:not([hidden])") ||
      transientMenus.some(menu => menu.open) || $("sidebar").classList.contains("open")) return;
  if (!inPrompt && ((target as HTMLElement).isContentEditable || target!.closest(
    "input, textarea, select, button, a, summary, form, menu, [role=button], [role=menu], [role=menuitem], [role=textbox], #workbench, #activity-panel, #approval"
  ) || slash.open || mentions.range || $("approval").childElementCount || document.querySelector("main")!.inert)) return;
  if (event.repeat) { event.preventDefault(); return; }
  const action = override === "alternate" && !state.boot?.defaults.enterToSend ? null : override;
  if (submitDraft(action as "alternate" | "after" | undefined)) event.preventDefault();
});
document.addEventListener("click", (event) => {
  for (const menu of transientMenus) {
    if (!event.composedPath().includes(menu)) menu.open = false;
  }
  for (const menu of document.querySelectorAll<HTMLDetailsElement>("details.session-menu[open], details.artifact-menu[open]")) {
    if (!event.composedPath().includes(menu)) menu.open = false;
  }
  if (codeComposer.open && event.target instanceof Element && !event.target.closest("#code-composer, #insert-code") &&
      !$("code-composer-input").value.trim()) {
    closeCodeComposer(true, false);
  }
  // A clicked palette row may already be replaced. "Choose skill" opens the menu from its dialog.
  const origin = event.composedPath();
  if (!origin.includes($("composer")) && !origin.includes($("skill-picker"))) {
    if (slash.open) closeSlash();
    closeMentions();
  }
  if ($("sidebar").classList.contains("open") && !$("sidebar").contains(event.target as Node) && !$("menu").contains(event.target as Node) &&
      !event.composedPath().includes($("command-palette"))) {
    $("menu").click();
  }
});

const threads = mountThreads({ $, el, button, icon, field, modal, request, notice, state, activeProject, openSession,
  refreshSessions, renderSessions, resetChat, clearChatDrafts, runtimeLogo, runtimeNames, usageTable, tokenUsageTable, formatDuration });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !state.busy && state.sessions.some(item => item.id === state.session?.id && item.unread)) void threads.shown();
});

const workbench = mountWorkbench({ $, modal, syncModalBackground, el, button, statePanel, icon, request, hljs, transientMenus, markdown, notice, formatDuration, serverNow, stopHelper,
  leaveSettings: () => show("chat"),
  browserHost: { element: $("browser-viewport"), tab: "browser" },
  onNavigate: push => { cancelRouteRestore(); updateRoute(push); },
  documents: { field, modal, copyButton, codeLabel, openSession, native: () => state.boot?.native as boolean,
    openNote(id, name) {
      show("memory");
      void readNote(id, name);
    },
  },
  repositoryChanged(id, repository) {
    if (activeProject()?.id !== id) return;
    nonGitProject = repository ? undefined : id;
    syncWorktreeButton();
  },
  syncProject: async workspaceChanged => {
    await changeProject();
    if (workspaceChanged && state.session?.id) await refreshChatWorkspace(state.session.id);
  },
  chat: {
    stream: stream as WorkbenchDeps["chat"]["stream"], toolActivity, reasoningBlock,
    helperLogo: agent => runtimeLogo(modelFamilyLogo(agent.model, agent.name, agent.runtime || "penguin")),
    // Every run in this project can edit the same files, whichever chat it belongs to.
    canRestore: id => state.session?.id === id && !state.busy && !state.operation &&
      ![...runs.values()].some(run => run.sessionId === id || !run.projectId || run.projectId === activeProject()?.id),
    restored(session) {
      if (session?.id === state.session?.id && session?.timeline) {
        const scroll = $("scroll");
        const top = scroll.scrollTop;
        state.session = currentView.session = session;
        renderMessages();
        scroll.scrollTop = top;
      }
      void refreshSessions();
    },
    selection() {
      if (!providerRuntime() || state.session?.settings?.model) return;
      const provider = $("provider").value;
      const model = $("model").value;
      if (provider && model) return { provider, model };
    },
    enterToSend: () => state.boot?.defaults.enterToSend,
    lock(active) {
      if (active) state.tracking++;
      state.busy = state.reviewing = active;
      $("run-status").textContent = active ? "Reviewing changes…" : "";
      syncControls();
    },
    draft(prompt) {
      show("chat");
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
      focusComposer();
      notice("Review the proposed fix prompt and any existing draft or attachments before sending.", "info");
    },
  },
});

mountContextMenu({ notice, copyText, chatKey: composerKey, focusComposer,
  selectMention: selectMention as MenuDeps["selectMention"], replaceRange, workbench: workbench as MenuDeps["workbench"],
  canAttach: () => Boolean(activeProject() && !state.picking && !codeComposer.open && runtimeInfo()?.features.localTools) });

// Keep only cursors and the focused run across a reload. Approval arguments,
// typed answers and uncommitted text remain in memory.
const reloadSequences = new Map<string, number>();
let focusedRunId: string | null | undefined;
try {
  const saved: { sequences?: Array<[string, number]>; focus?: string | null } = JSON.parse(sessionStorage.getItem("penguin-run-cursors") ?? "{}");
  for (const [id, seq] of saved.sequences ?? []) reloadSequences.set(id, seq);
  focusedRunId = saved.focus;
} catch { /* The registry snapshot also works without a saved cursor. */ }
sessionStorage.removeItem("penguin-run-cursors");
window.addEventListener("pagehide", () => {
  for (const id of [...pendingViews.keys()]) saveView(id);
  const sequences = [...runs.values()].filter(view => view.id).map(view => [view.id, view.lastSeq]);
  if (sequences.length) sessionStorage.setItem("penguin-run-cursors", JSON.stringify({
    sequences, focus: state.view === "chat" && currentView.running ? currentView.id : null,
  }));
});

function renderBootFailure(error: Error) {
  const host = $("boot-state");
  if (!host) return;
  $("workspace-name").textContent = "Connection failed";
  $("composer").hidden = true;
  setEmpty(false);
  host.hidden = false;
  host.replaceChildren(statePanel("error", "Could not connect to the local server",
    error?.message || "Check that Code Penguin is still running, then try again.",
    "Retry", () => location.reload()));
}

const {
  onboardingUi, onboardingState, onboardingDetectedSet, syncOnboarding,
  renderChatEmptyState, renderOnboardingSurface, openOnboardingWizard,
}: ReturnType<typeof mountOnboarding> = mountOnboarding({
  $, el, button, icon, field, modal, statePanel, statusChip, request, notice, state,
  activeProject, changeProject: changeProject as OnboardingDeps["changeProject"], projectEditor, navigationLocked, show,
  focusComposer, reloadBoot,
  profiles, providerRuntime, providerDialog: providerDialog as OnboardingDeps["providerDialog"],
  testProviderConnection: testProviderConnection as OnboardingDeps["testProviderConnection"], modelOptions, choices, save,
  permissionPresets, defaultPermissionPreset, permissionShell, trustDescription,
  get routeReady() { return routeReady; },
  get permissionSave() { return permissionSave; },
});

const desktopReady = reloadBoot().then(async () => {
  const id = activeProject()?.id;
  await Promise.all([refreshSessions(), refreshMemory(), restoreRuns()]);
  reloadSequences.clear();
  const focused = runs.get(focusedRunId!);
  const route = id && state.boot?.viewState?.projectId === id ? state.boot.viewState : null;
  routeReady = true;
  // On reload, restore the workbench tab and file from the route or durable view
  // state, while an explicitly collapsed panel stays collapsed.
  if (location.hash) {
    const hashed = hashRoute();
    const saved = route && (!hashed.projectId || hashed.projectId === route.projectId) ? route : null;
    const state = history.state;
    const collapsed = Boolean(state && typeof state === "object" &&
      "workbenchTab" in state && !state.workbenchTab && !state.filePath);
    if (saved && !collapsed) {
      if (!hashed.workbenchTab && !hashed.filePath && hashed.details === undefined) {
        hashed.workbenchTab = saved.workbenchTab;
        hashed.filePath = saved.filePath;
      } else if (hashed.workbenchTab && !hashed.filePath && saved.workbenchTab === hashed.workbenchTab) {
        hashed.filePath = saved.filePath;
      }
    }
    const restoreWorkbench = Boolean(hashed.workbenchTab || hashed.filePath || hashed.details);
    await restoreRoute(hashed, { restoreWorkbench });
  }
  else if (focused?.sessionId && focused.projectId === activeProject()?.id && !state.session) await openSession(focused.sessionId);
  else if (route?.view && route.projectId === activeProject()?.id && !state.session) {
    await restoreRoute(route, { restoreWorkbench: Boolean(route.workbenchTab || route.filePath) });
  }
  else updateRoute();
  onboardingUi.ready = true;
  syncControls();
  if (!runs.size && state.boot!.firstRun && !onboardingState()?.dismissed && !onboardingState()?.completedAt) openOnboardingWizard();
}).catch((error) => {
  if (!state.boot) renderBootFailure(error);
  notice((error as Error).message);
});
window.penguinDesktop?.onFocusRun?.(async (target: FocusRunTarget) => {
  await desktopReady;
  await focusRun(target);
});
