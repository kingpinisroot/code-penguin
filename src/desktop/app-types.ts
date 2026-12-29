// Contracts of the parts that app.ts composes: the elements of index.html, the shared state, and
// what the parts offer each other. Types only: this module emits no code. A type that only one part
// uses stays in that part.
import type { reasoningStatus } from "../llm/reasoning.js";
import type { RuntimeSelection } from "../runtime/agent.js";
import type { ApiClient } from "./api-client.js";
import type { mountAppearance } from "./appearance.js";
import type { mountApprovals } from "./approvals-ui.js";
import type { ChatFind } from "./chat-find.js";
import type { GuidanceQueue } from "./chat-guidance.js";
import type { mountChatRenderer } from "./chat-renderer.js";
import type { mountCommandPalette } from "./command-palette-ui.js";
import type { mountComposerPalettes } from "./composer-palettes-ui.js";
import type { mountComposer } from "./composer-ui.js";
import type { mountDictation } from "./dictation-ui.js";
import type { mountIntegrationsHub } from "./integrations-hub-ui.js";
import type { mountMcpProviders } from "./mcp-providers-ui.js";
import type { ResponseModel, responseIdentity } from "./model-usage.js";
import type { mountNotices } from "./notices-ui.js";
import type { mountOnboarding } from "./onboarding-ui.js";
import type { mountPermissionsTrust } from "./permissions-trust-ui.js";
import type { mountPluginsSettings } from "./plugins-settings-ui.js";
import type {
  BootPayload, DesktopState, HttpMethod, ModalFn, ModelSelection, NextRunResult, PendingHandoff, PrependPluginIconFn, ProjectRecord,
  ProviderProfile, ReasoningMode, RuntimeDescriptor, RuntimeId, SessionDetail, ShortcutBindings, SourceKind,
} from "./renderer-types.js";
import type { mountRunCockpit } from "./run-cockpit-ui.js";
import type { mountRunLanes } from "./run-lanes-ui.js";
import type { mountRunSlots } from "./run-slots-ui.js";
import type { mountRuntimePicker } from "./runtime-picker-ui.js";
import type { mountSettingsRail } from "./settings-rail-ui.js";
import type { mountSettings } from "./settings-ui.js";
import type { mountSidebar } from "./sidebar-ui.js";
import type { mountSkills } from "./skills-ui.js";
import type { mountThreads } from "./threads-ui.js";
import type { mountWorkbench } from "./workbench-ui.js";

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
export interface AppQuery {
  <Id extends keyof AppElements>(id: Id): AppElements[Id];
  (id: string): HTMLElement;
  <T extends HTMLElement | null>(id: string): T;
}

export type ClosedBy = "any" | "closerequest" | "none";

// ---- State ----------------------------------------------------------------------

/** What the address or a saved view restores. */
export type Route = Partial<Record<"projectId" | "chatId" | "settingsSection" | "anchor" | "workbenchTab" | "filePath", string | null>> & {
  view?: string | null;
  /** The details tab. Undefined when the address does not mention it. */
  details?: boolean;
};
export type CockpitDeps = Parameters<typeof mountRunCockpit>[0];
export type ChatDeps = Parameters<typeof mountChatRenderer>[0];
/** The cockpit and the transcript keep their own fields on the same view. */
export type LiveView = Omit<CockpitDeps["currentView"], "guidance"> & Omit<ChatDeps["currentView"], "guidance"> & {
  guidance: GuidanceQueue;
  lastSeq: number;
};
/** `GET /api/reasoning`. */
export type ReasoningStatus = ReturnType<typeof reasoningStatus> & ModelSelection & {
  reasoningSource?: string;
  reasoningSupported?: boolean;
};
/** Reasoning effort of the selected provider model. */
export interface EffortState {
  key: string;
  drafts: Map<string, ReasoningMode>;
  data: ReasoningStatus | null;
  error: string;
  fallback: string;
  generation: number;
  saving: boolean;
  savePromise: Promise<void>;
}

// ---- Parts ----------------------------------------------------------------------
// What the other parts use of each part. app.ts sees everything a part returns.

/** app-navigation.ts */
interface NavigationPart {
  show(name: string, options?: { push?: boolean; cancelRestore?: boolean }): void;
  updateRoute(push?: boolean): void;
  hashRoute(): Route;
  restoreRoute(route: Route, options?: { restoreWorkbench?: boolean; keepWorkbenchWhenMissing?: boolean }): Promise<void>;
  cancelRouteRestore(): void;
  /** Sends the views whose save still waits. */
  saveViews(): void;
  selectedSection(): HTMLElement | null;
  /** False until the start has read the address. No view is saved before that. */
  routeReady: boolean;
}

/** app-settings.ts */
interface SettingsPart {
  readonly settingsUi: ReturnType<typeof mountSettings>;
  readonly renderAppearance: ReturnType<typeof mountAppearance>;
  /** The setting the address points at. */
  readonly settingsAnchor: { section: string; anchor?: string } | null | undefined;
  selectSettings(section: string, anchor?: string | null, options?: { restoring?: boolean }): void;
  loadRuntimeSettings(): Promise<void>;
  syncRuntimeProject(): void;
  renderRunDefaults(draft?: Partial<Record<string, string>>): void;
  renderUtilityModel(draft?: { provider?: string; model?: string; autoTitle?: boolean; handoffSummary?: boolean }): void;
  renderBackground(prefs?: Partial<NonNullable<BootPayload["background"]>>): void;
  wallpaper(method: HttpMethod, data?: object): Promise<boolean | void>;
}

/** app-models.ts */
interface ModelsPart {
  readonly runtimeNames: Record<string, string>;
  readonly handoffs: Map<string, PendingHandoff>;
  readonly vendorDrafts: Map<string, RuntimeSelection>;
  readonly effort: EffortState;
  pendingHandoff(): PendingHandoff | undefined;
  activeRuntime(): RuntimeId;
  runtimeInfo(): RuntimeDescriptor | undefined;
  /** First event of the current runtime in this chat. */
  segmentStart(): number;
  vendorKey(key?: string): string;
  catalog(): NonNullable<DesktopState["catalog"]> | undefined;
  providerRuntime(): boolean;
  sessionRuntime(): boolean;
  profiles(): ProviderProfile[];
  providerOptions(defaults?: boolean): Array<[value: string, label: string]>;
  modelOptions(provider: string): Array<[value: string, label: string]>;
  displayResponseIdentity(metadata: ResponseModel): ReturnType<typeof responseIdentity>;
  savedChatModel(session: SessionDetail | null | undefined): ModelSelection | null;
  syncReasoningControls(refreshModes?: boolean): void;
  renderModel(): void;
}

/** app-chat.ts */
interface ChatPart {
  readonly runs: Map<string, LiveView>;
  readonly currentView: LiveView;
  navigationLocked(): boolean;
  cycleDetailLevel(): void;
  savedNotice(message: string, result: NextRunResult | null | undefined): void;
  syncNextRunNote(): void;
  /** Stream position of each run before a reload, and the run that was open. */
  readonly reloadSequences: Map<string, number>;
  readonly focusedRunId: string | null | undefined;
}

/** app-keyboard.ts */
interface KeyboardPart {
  shortcutBindings: ShortcutBindings;
  renderBindings(bindings: ShortcutBindings): void;
  loadCommands(): Promise<void>;
}

/** app-sources.ts */
interface SourcesPart {
  renderSources(): void;
  refreshMemory(): Promise<void>;
}

/** app-boot.ts */
interface BootPart {
  save(update: object): Promise<NextRunResult>;
  renderBoot(): void;
  loadCapabilities(runtime?: RuntimeId): Promise<void>;
}

// ---- Context --------------------------------------------------------------------

/**
 * Everything the parts share. app.ts creates it before it mounts them. The first block is ready at
 * that point, so a part may destructure it. The rest are accessors, because their values change or
 * are set after mounting: read these through `deps`, never by destructuring.
 */
export interface AppContext extends Pick<ApiClient<LiveView>, "request" | "stream" | "readEvents"> {
  state: DesktopState;
  notice: ReturnType<typeof mountNotices>;
  modal: ModalFn;
  browsePath(input: HTMLInputElement, choices: ReadonlyArray<readonly [kind: SourceKind, label: string]>): HTMLElement[];
  prependPluginIcon: PrependPluginIconFn;
  chatFind: ChatFind;
  activeProject(): ProjectRecord | undefined;
  sessionInProject(project: ProjectRecord | undefined): SessionDetail | null;
  /** Configuration changes apply to the next run, so only exclusive operations lock settings. */
  settingsBusy(): boolean;

  // The last write of a setting. The next one waits for it.
  readonly modelSave: Promise<void>;
  readonly permissionSave: Promise<void> | undefined;
  readonly pluginChange: Promise<void>;
  readonly catalogData: Parameters<typeof mountMcpProviders>[0]["catalogData"];
  catalogRequest: number;

  readonly navigation: NavigationPart;
  readonly settings: SettingsPart;
  readonly models: ModelsPart;
  readonly chat: ChatPart;
  readonly keyboard: KeyboardPart;
  readonly sources: SourcesPart;
  readonly boot: BootPart;

  readonly composer: ReturnType<typeof mountComposer>;
  readonly sidebar: ReturnType<typeof mountSidebar>;
  readonly runtimePicker: ReturnType<typeof mountRuntimePicker>;
  readonly permissions: ReturnType<typeof mountPermissionsTrust>;
  readonly cockpit: ReturnType<typeof mountRunCockpit>;
  readonly renderer: ReturnType<typeof mountChatRenderer>;
  readonly hub: ReturnType<typeof mountIntegrationsHub>;
  readonly plugins: ReturnType<typeof mountPluginsSettings>;
  readonly palettes: ReturnType<typeof mountComposerPalettes>;
  readonly dictation: ReturnType<typeof mountDictation>;
  readonly mcp: ReturnType<typeof mountMcpProviders>;
  readonly approvals: ReturnType<typeof mountApprovals>;
  readonly runSlots: ReturnType<typeof mountRunSlots>;
  readonly runLanes: ReturnType<typeof mountRunLanes>;
  readonly settingsRail: ReturnType<typeof mountSettingsRail>;
  readonly skills: ReturnType<typeof mountSkills>;
  readonly openCommandPalette: ReturnType<typeof mountCommandPalette>;
  readonly threads: ReturnType<typeof mountThreads>;
  readonly workbench: ReturnType<typeof mountWorkbench>;
  readonly onboarding: ReturnType<typeof mountOnboarding>;
}
