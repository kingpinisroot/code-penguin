// Contracts of the run cockpit: the live view, the run stream and everything app-chat.ts passes in.
// Types only: this module emits no code. A type that only one cockpit module uses stays in that module.
import type { ChangeArtifact } from "../core/changes.js";
import type { GuidancePriority, GuidanceStatus, GuidanceUpdate } from "../core/guidance.js";
import type { TurnLimitStats } from "../core/loop.js";
import type { ToolDisplay, ToolDisplayStatus } from "../core/tool-display.js";
import type { desktopModelName, formatModelName } from "../llm/model-names.js";
import type { ProviderStatus } from "../llm/provider.js";
import type { RunLimit, RuntimeSelection } from "../runtime/agent.js";
import type { RunEnd } from "../sessions/run-end.js";
import type { StreamingRedactorUpdate } from "../sessions/streaming-redactor.js";
import type { PanelActivity } from "./activity-panel.js";
import type { HelperAgent } from "./chat-activity.js";
import type { GuidanceQueue } from "./chat-guidance.js";
import type { ChatTurn, ConversationTurns } from "./chat-turns.js";
import type {
  ApiError, ApprovalRequest, ArtifactRecord, ChatSettings, ComposerAttachment, ContextDraft, ContextToken, DraftState, HttpMethod, InboxItem,
  LiveModel, MemoryDraftRecord, ModelSelection, PendingHandoff, PermissionPreset, ProviderProfile, ReadEventsFn, ReasoningMode, RendererDeps,
  RunAgentState, RunSummary, RunView, RuntimeCatalog, RuntimeDescriptor, RuntimeId, RuntimeModelOption, SavedSessionDetail, SessionDetail,
  SessionEvent, ShellMode, SkillDetail, StreamEvent, StreamFn, TimelineMessage, ViewName,
} from "./renderer-types.js";
import type { DockClosed, RequestDock } from "./request-dock-state.js";
import type { EndedRun, RunInfo, RunKind } from "./run-registry.js";
import type { SubagentState } from "./run-subagents.js";

export type Timer = ReturnType<typeof setTimeout>;

// ---- Run view -----------------------------------------------------------------

/** A provider retry that counts down in the run status. */
export interface RetryCountdown {
  text: string;
  timer: Timer | undefined;
  backoff: boolean;
  /** Mirrors the text in the conversation. Without a text it restores the default label. */
  show: (text?: string) => void;
}

/** Why a run ended early, with the runtime that hit it. The chat may have another one selected by now. */
export type CockpitLimit = RunLimit & { runtime?: RuntimeId };

export interface PausedRun {
  turns?: number;
  skippedToolCalls?: number;
  /** Unsent text of the resume form. */
  instruction?: string;
}

type RunOutcome = NonNullable<EndedRun["outcome"]>;

/** Sources and subagents of one conversation, kept current by the run stream (chat-activity.ts). */
export interface ActivityModel extends PanelActivity {
  /** True when the event changed the activity. */
  receive(type: string, data: unknown, at?: number): boolean;
}

/** A tool call in the transcript (chat-renderer.ts). The cockpit adds the turn, the call and whether it ended. */
export interface ToolRow {
  row: HTMLDetailsElement;
  turn?: ChatTurn;
  call?: Partial<ToolCallRef>;
  finished?: boolean;
  describe(args?: Record<string, unknown>): void;
  set(text: string, content?: unknown, failed?: boolean): void;
  update(display: ToolDisplay, content?: unknown): void;
  showHelper(agent: HelperAgent): void;
  documentResult(content: unknown): void;
}

export interface ToolCallRef {
  id: string;
  name?: string;
  args?: Record<string, unknown>;
}

interface ApprovalEntry {
  panel: HTMLFormElement;
  tool?: ToolRow;
  helper?: boolean;
}

export interface RunOptions {
  provider?: string;
  model?: string;
  "auto-continue"?: string;
}

/** The shared view with the fields only the run cockpit and the transcript use. */
export interface CockpitView extends RunView {
  approvals: Map<string, ApprovalEntry>;
  activity: ActivityModel;
  turns: ConversationTurns;
  guidance: GuidanceQueue;
  /** What the chat wants from its user. The renderer creates views without one: read it with `dockOf` (run-cockpit-dock.ts). */
  dock?: RequestDock;
  /** The element that scrolls this chat while it is in a lane without the focus. The focused chat has none and uses `#scroll`. */
  scroll?: HTMLElement;
  /** Draws the saved chat into `messages` of such a lane. `renderMessages` only draws the focused chat. */
  drawTranscript?: (session: SavedSessionDetail) => void;
  options?: RunOptions;
  info?: string;
  error?: string;
  limit?: CockpitLimit | null;
  paused?: PausedRun | null;
  /** The pause request is on its way. */
  pausePending?: boolean;
  loopGuard?: boolean;
  /** How the last run of this view ended. */
  end?: RunEnd;
  completed?: boolean;
  /** ID of the run that already accepted this message. */
  recover?: string | false;
  retry?: RetryCountdown | null;
  recoveryNote?: string;
  waitingBackground?: boolean;
  readingSkills?: boolean;
  /** Live updates were dropped before the run was reattached. */
  gap?: boolean;
  runModelLabel?: string | null;
  runReasoning?: string | null;
  /** The policy the run started with, for resolveSandboxStatus (sandbox-status.ts). */
  runPolicy?: string | null;
  turn?: number;
  maxTurns?: number;
  autoContinued?: number;
  autoContinueLimit?: number;
  /** Set while this window streams the run itself. */
  updateHelper?: (agent: HelperAgent | undefined) => void;
  // Restored runs only
  phase?: string;
  helpers?: HelperAgent[];
  outcome?: RunOutcome | null;
  preview?: HTMLElement | null;
  transcriptTimer?: Timer | null;
}

/** What remains visible of a run after its view was replaced. */
export type RunOutcomeRecord = Pick<CockpitView, "paused" | "error" | "info"> & {
  end: RunEnd;
  runtime: RuntimeId;
  /** The run status in words. A message that could not be sent has its own. */
  status: string | null;
  timing: string | null;
};

// ---- Stream events --------------------------------------------------------------

type TurnRef = { turnId?: string };

interface StartedEvent {
  id: string;
  sessionId?: string | null;
  projectId?: string | null;
  kind?: RunKind;
  /** When the server registered the run. */
  startedAt?: number;
  model?: RunInfo["model"];
  reasoning?: string | null;
  policy?: string | null;
  canPause?: boolean;
  command?: { name: string };
  handoff?: { from: RuntimeId; to: RuntimeId } | null;
  guidance?: { mode: RunSummary["steering"] };
  browser?: { available: boolean; reason: string | null };
}

/** The result of a native slash command. Each command sets only its own fields. */
interface CommandResultEvent {
  name: string;
  message: string;
  settings?: ChatSettings;
  /** A new fork. The full chat is loaded when the command ends. */
  session?: Pick<SessionDetail, "id" | "projectId" | "title">;
  exportSessionId?: string;
  catalog?: object;
  agents?: unknown[];
  selection?: object;
  modes?: ReasoningMode[];
}

export interface RecoveryEvent {
  kind: string;
  attempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  nextRetryAt?: number;
}

export interface RunResultEvent {
  stopReason?: string;
  turns?: number;
  durationMs?: number;
  firstTokenMs?: number;
  limit?: RunLimit;
  turnLimit?: Partial<TurnLimitStats>;
}

export interface RuntimeActivityEvent extends TurnRef {
  /** Missing from older producers. */
  id?: string;
  name: string;
  status: string;
  output?: string;
  error?: string;
  display?: ToolDisplay;
}

type StreamedMessage = TimelineMessage & { responseId?: string; name?: string };
type UserMessageEvent = StreamedMessage & { role: "user" };
/** A committed or previewed message. Only answers and tool results are previewed; a preview has no ID and no event index. */
export type MessageEvent = (StreamedMessage & { role: "system" }) | UserMessageEvent |
  Omit<StreamedMessage, "id" | "eventIndex" | "role"> & Partial<Pick<TimelineMessage, "id" | "eventIndex">> & { role: "assistant" | "tool" };
export type ActivitiesEvent = MessageEvent & Required<Pick<TimelineMessage, "activities">>;

type AgentEvent = Omit<RunAgentState, "at" | "session" | "events" | "done">;

/** Payloads of the run stream by event type. */
export interface RunEventData {
  started: StartedEvent;
  command_result: CommandResultEvent;
  session: string;
  session_title: { sessionId: string; title: string; titleSource: "auto" };
  turn_start: TurnRef & { cause?: string };
  turn_progress: { turn: number };
  turn_limit: Partial<TurnLimitStats> & { action?: string };
  guidance: GuidanceUpdate;
  steer_ready: { id: string };
  steer_closed: { id: string };
  model_usage: LiveModel;
  run_status: ProviderStatus;
  recovery: RecoveryEvent;
  background: { action: "waiting" | "delivered" };
  runtime_activity: RuntimeActivityEvent;
  message_start: TurnRef & { responseId: string };
  message_reasoning: StreamingRedactorUpdate & { responseId: string };
  message_delta: StreamingRedactorUpdate & { responseId: string };
  /** Legacy text stream without a response ID. */
  delta: string;
  message: MessageEvent;
  tool_start: ToolCallRef & TurnRef & { name: string; display?: ToolDisplay };
  tool_end: TurnRef & { id: string; tool: string; result: unknown; display?: ToolDisplay };
  tool_error: TurnRef & { id: string; tool: string; error?: string; details?: unknown; display?: ToolDisplay };
  approval: ApprovalRequest & TurnRef;
  approval_closed: DockClosed;
  agent_started: AgentEvent;
  agent_status: TurnRef & { id: string; status?: SubagentState; activity?: string };
  agent_event: TurnRef & { id: string; event: { type: string; data: { name?: string; tool?: string } } };
  agent_delta: TurnRef & { id: string; text: string };
  agent_finished: AgentEvent;
  artifact: { action: string; artifact: ArtifactRecord; toolCallId: string };
  memory_draft: { action: string; draft: MemoryDraftRecord; toolCallId: string };
  context: { kind: string; rules?: unknown[]; dropped?: number };
  log: unknown;
  warning: string;
  run_paused: PausedRun;
  result: RunResultEvent;
  error: unknown;
  variant_committed: { eventIndex: number };
  finished: RunOutcome;
}

/** The events the cockpit handles. Others pass through and are ignored. */
export type RunStreamEvent = { [K in keyof RunEventData]: StreamEvent<K, RunEventData[K]> }[keyof RunEventData];
export type RunEventHandler = (event: RunStreamEvent) => void;

// ---- API payloads -----------------------------------------------------------------

/** An ended run reports none of the live fields. */
export type RunState = Partial<RunSummary>;

/** Failures of the run routes, with the details the cockpit reads. */
export interface RunApiError extends ApiError {
  details?: { run?: EndedRun | null; runId?: string; limit?: number };
}

// ---- Composer and queue ---------------------------------------------------------------

export interface AttachedSkill {
  id: string;
  name: string;
  revision?: string;
}

/** A message that could not be delivered, kept in the transcript for a retry. */
export interface FailedSend {
  /** Composer key of the draft it belongs to. */
  key: string;
  id: string;
  prompt: string;
  attachments: readonly ComposerAttachment[];
  node: HTMLElement;
  /** What this failure left as the outcome of its chat, and the outcome before it. A new chat has none. */
  outcome?: RunOutcomeRecord;
  before?: RunOutcomeRecord;
}

/** A guidance message or a follow-up that waits for the run to end (chat-guidance.ts). */
interface GuidanceCard {
  id: string;
  session?: string | null;
  text: string;
  draft?: DraftState;
  status?: GuidanceStatus;
  priority?: GuidancePriority;
  afterRun?: boolean;
  starting?: boolean;
}

/** Native runs also name the provider profile. */
export type RunSelection = RuntimeSelection & { provider?: string };

/** The part of the assistant's answer that streams before its message is committed. */
export interface PendingResponse {
  turn: ChatTurn;
  node: HTMLElement;
  stage: HTMLElement;
  details: HTMLDetailsElement | null;
  text: string;
  textReplaced: boolean;
  textDirtyFrom: number | undefined;
  renderedTextLen: number;
  textPlainNode: Text | null;
  reasoning: string;
  reasoningReplaced: boolean;
  reasoningDirtyFrom: number | undefined;
  renderedReasoningLen: number;
  reasoningPlainNode: Text | null;
}

/** A tool, command or skill that can show which plugin it came from. */
interface PluginUse {
  /** The row stands in for calls without an ID. */
  id?: string | HTMLElement;
  name?: string;
  args?: Record<string, unknown>;
  display?: ToolDisplay;
}

/** How a reasoning block was opened, scrolled and focused before it was replaced. */
interface ReasoningDisclosure {
  open: boolean;
  visible: boolean | undefined;
  top: number;
  focused: boolean;
}

// ---- Run of this window --------------------------------------------------------------------

/**
 * A message this window sent and the run it started. The sender creates it, the transcript and the
 * event handler share it, and the sender reads the outcome once the stream has ended.
 */
export interface LiveRun {
  readonly view: CockpitView;
  /** Registers the run until the server has accepted the message and named a run ID. */
  readonly requestId: string;
  readonly projectId: string;
  readonly runtime: RuntimeId;
  readonly info: RuntimeDescriptor;
  readonly prompt: string;
  readonly attachments: readonly ComposerAttachment[];
  readonly options: RunOptions;
  readonly permission: PermissionPreset;
  readonly runtimeSelection: RunSelection | undefined;
  /** The effort this run asks for. */
  readonly reasoning: ReasoningMode | undefined;
  /** The effort picked in the composer, even if the model does not offer it. */
  readonly chosenReasoning: ReasoningMode | undefined;
  /** Model name in the composer when the message was sent. */
  readonly modelLabel: string | null;
  readonly regenerating: boolean;
  /** Holds the new variant while an answer is regenerated. */
  readonly preview: HTMLElement | null;
  /** The sent message until the server's copy arrives. Absent when no message was sent. */
  readonly optimistic: HTMLElement | undefined;
  /** Whether the run's chat is the open one. */
  readonly visible: () => boolean;
  /** Moves the draft and its failed sends to the chat this run created. */
  readonly inheritDraft: () => void;

  // Reported by the stream
  /** The server has taken the message over, so its draft is not restored. */
  sent: boolean;
  finished: boolean;
  stopped: boolean;
  variantCommitted: boolean;
  /** Refreshes the elapsed time every second. */
  tick?: ReturnType<typeof setInterval>;
}

// ---- Dependencies ------------------------------------------------------------------------

/** Reasoning effort of the selected provider model. */
interface EffortState {
  drafts: Map<string, ReasoningMode>;
  data: { modes: ReasoningMode[] } | null;
  error: string;
  saving: boolean;
  savePromise: Promise<unknown>;
}

interface CockpitWorkbench {
  activity: {
    openAgent(id: string): boolean;
    progress(agents: Map<string, HelperAgent>): void;
    sync(sessionId: string | null | undefined, activity: ActivityModel, live?: boolean): void;
    tick(): void;
    dismissOverlay(): void;
  };
  docs: { event(type: string, data: unknown): void };
  artifact(row: HTMLElement, changes: ChangeArtifact | undefined): void;
  browserRun?(browser: StartedEvent["browser"]): void;
  dismissOverlay(): void;
  exitBrowserFullscreen(): void;
  refreshReview(): void;
}

type SharedDeps = Pick<RendererDeps,
  "$" | "icon" | "request" | "state" | "el" | "button" | "notice" | "modal" | "field" | "activeProject">;

/** Everything app-chat.ts passes in. From `runSummaries` on these are accessors, because their values change or are set after mounting. */
export interface RunCockpitDeps extends SharedDeps {
  // Activity rows (chat-activity.ts)
  helperStatus(agents: readonly HelperAgent[], now: number): string;
  helperState(agent: HelperAgent): string;
  helperActivity(agent: HelperAgent, now: number): string;
  formatDuration(ms: number | undefined): string;
  updateActivityTimers(root: ParentNode): void;
  settleActivity(group: HTMLElement | undefined): void;
  startActivity(group: HTMLElement, action?: string): void;
  appendActivity(block: HTMLElement, row: HTMLElement, el: RendererDeps["el"], icon: RendererDeps["icon"]): HTMLElement;
  openActivity(block: HTMLElement, el: RendererDeps["el"], icon: RendererDeps["icon"], before?: HTMLElement): HTMLElement;
  appendReasoning(group: HTMLElement, details: HTMLElement): void;

  // Models and runtimes
  formatModelName: typeof formatModelName;
  desktopModelName: typeof desktopModelName;
  runtimeNames: Record<string, string>;
  handoffs: Map<string, PendingHandoff>;
  pendingHandoff(): PendingHandoff | undefined;
  activeRuntime(): RuntimeId;
  runtimeInfo(): RuntimeDescriptor | undefined;
  vendorDrafts: Map<string, RuntimeSelection>;
  vendorKey(key?: string): string;
  catalog(): RuntimeCatalog | undefined;
  providerRuntime(): boolean;
  sessionRuntime(): boolean;
  vendorSelection(): RuntimeSelection | null | undefined;
  vendorModes(model: string | undefined, selection?: RuntimeSelection): Pick<RuntimeSelection, "fast" | "ultracode">;
  vendorModels(): RuntimeModelOption[];
  loadRuntimeModels(): Promise<void>;
  runtimeError(runtime: RuntimeId, message: string): string;
  savedChatModel(session: SessionDetail): ModelSelection | null;
  syncReasoningControls(refreshModes?: boolean): void;
  toolArgsLabel(status: ProviderStatus): string;
  renderModel(): void;

  // Permissions
  activePermissionPreset(): PermissionPreset;
  permissionShell(preset: PermissionPreset): ShellMode;
  defaultPermissionPreset(): PermissionPreset;
  fullAccessWarning(): string;
  openChatPermissions(): void;
  /** Shows the changed project settings that stopped a run (409 trust_review_required). */
  reviewRefusedRun(scope: { session?: string; projectId?: string }): Promise<void>;

  // Composer
  composerKey(): string;
  contextFiles(tokens: ContextDraft): ComposerAttachment[];
  pendingAttachments(): ComposerAttachment[];
  attachedSkills(context: ContextDraft): Array<ContextToken & { skill: AttachedSkill }>;
  snapshotPrompt(): DraftState;
  /** Paths of pasted files that no message has used yet. */
  unsentPastes: Set<string>;
  discardUnusedPastes(): void;
  setContext(tokens: ContextDraft, key?: string): void;
  restorePrompt(draft: Pick<DraftState, "text"> & Partial<DraftState>, focus?: boolean): void;
  focusComposer(): void;
  submitDraft(): unknown;
  promptStashes: Map<string, DraftState[]>;
  syncControls(): void;
  syncDraft(): void;

  // Navigation and lists
  stream: StreamFn;
  readEvents: ReadEventsFn;
  pretty(value: unknown): string;
  updateRoute(push?: boolean): void;
  show(name: ViewName): void;
  openSettings(section: string): void;
  updateBeacon(): void;
  renderSessions(): void;
  refreshSessions(): Promise<void>;
  openSession(id: string, eventIndex?: number, options?: { stay?: boolean }): Promise<unknown>;
  newChat(): Promise<void>;
  changeProject(path: string, method: HttpMethod, data: object): Promise<unknown>;
  loadCommands(): Promise<void>;
  renderSources(): void;
  refreshMemory(): Promise<void>;
  downloadSession(id: string): Promise<void>;

  // Runs by run ID, or by request ID until the server has accepted them. The other maps use the chat ID.
  runs: Map<string, CockpitView>;
  outcomes: Map<string, RunOutcomeRecord>;
  autoDrafts: Map<string, string>;
  guidanceCards: Map<string, GuidanceCard>;

  // Read these through `deps`, never by destructuring.
  runSummaries: RunSummary[];
  /** Server time minus local time in milliseconds. */
  clockOffset: number;
  catalogRequest: number;
  readonly currentView: CockpitView;
  readonly modelSave: Promise<unknown>;
  readonly permissionSave: Promise<unknown> | undefined;
  readonly pluginChange: Promise<unknown>;
  readonly effort: EffortState;
  readonly effortLabel: (mode: string) => string;
  readonly profiles: () => ProviderProfile[];
  readonly reloadSequences: Map<string, number>;
  readonly workbench: CockpitWorkbench;
  readonly threads: { manage(id: string, action: string): void; shown(): Promise<void> | undefined };
  readonly dictation: { moved(from: string, to: string): void };
  readonly readSkill: (id: string, project: string | undefined) => Promise<{ skill: SkillDetail }>;
  readonly showMcpCatalog: (open: boolean, data?: object) => void;
  readonly renderAgents: () => void;
  readonly refreshAgents: () => Promise<void>;
  readonly toolPhase: (name: string) => string;

  // Transcript (chat-renderer.ts, chat-markdown.ts)
  readonly markdown: (text: string) => Node;
  readonly renderChatContent: (container: HTMLElement, text: string, assistant: boolean, streaming?: boolean) => void;
  readonly restoreRawCards: (root: HTMLElement, indexes: number[] | undefined) => void;
  readonly rawCardIndexes: (root: HTMLElement) => number[];
  readonly toolActivity: (call: Partial<ToolCallRef> & { display?: ToolDisplay }, activity: ActivityModel) => ToolRow;
  readonly modelIdentity: (item: { responseModel?: unknown } | null, fallback?: unknown) => string;
  readonly activityStatus: (display: ToolDisplay) => ToolDisplayStatus;
  readonly pluginUses: WeakMap<HTMLElement, PluginUse>;
  readonly includePlugin: (turn: ChatTurn, use: PluginUse, anchor: Element | null) => void;
  readonly finishTool: (tool: ToolRow, content: unknown, changes: ChangeArtifact | undefined, display: ToolDisplay | undefined) => void;
  readonly activity: (title: string, text: string) => HTMLElement;
  readonly followingChat: (scroll: HTMLElement) => boolean;
  readonly setEmpty: (empty: boolean) => void;
  readonly responseNode: (eventIndex: number) => HTMLElement | null;
  readonly reasoningBlock: (text: string, options?: { interrupted?: boolean; streaming?: boolean }) => HTMLDetailsElement;
  readonly appendUser: (
    turns: ConversationTurns, item: UserMessageEvent, session: SessionDetail | null | undefined, activity: ActivityModel) => void;
  readonly turnRail: { sync(): void };
  readonly reasoningState: (details: HTMLDetailsElement | null | undefined) => ReasoningDisclosure | null | undefined;
  readonly restoreReasoning: (
    details: HTMLDetailsElement | null | undefined, state: ReasoningDisclosure | null | undefined) => void;
  readonly runtimeActivity: (item: MessageEvent, activity: ActivityModel) => HTMLElement;
  readonly appendSavedActivities: (item: ActivitiesEvent, block: HTMLElement, turn: ChatTurn, activity: ActivityModel) => void;
  readonly activityKey: (item: MessageEvent) => string;
  readonly placeResponse: (block: HTMLElement, node: HTMLElement | null, pending?: PendingResponse) => void;
  readonly recoveryNotice: (end: RunEnd, runtime: RuntimeId) => HTMLElement;
  readonly transcript: (events: SessionEvent[]) => SessionEvent[];
  readonly messageNode: (item: MessageEvent, session: SessionDetail | null | undefined) => HTMLElement | null;
  readonly runtimeDivider: (
    item: MessageEvent, label: string, settings: { runtimeSelection?: RunSelection; reasoning?: ReasoningMode }) => HTMLElement;
  readonly renderMessages: (
    anchorIndex?: number, activeReasoning?: ReasoningDisclosure | null, stopped?: boolean) => void;
  readonly mountConversation: (session: SessionDetail) => void;
  readonly newConversationView: () => CockpitView;
  readonly restoreTerminalState: (view: CockpitView, session: SessionDetail) => void;
  readonly showOutcome: (view: CockpitView, session?: SessionDetail | null) => void;
  readonly runNotice: (view: CockpitView, text: string) => void;
  readonly announceResponse: (view: CockpitView, message: string | null, approval?: boolean) => void;

  // Follow-ups
  readonly queuedFor: (sessionId: string | null | undefined) => GuidanceCard[];
  readonly refreshQueueRail: () => void;
  readonly followUps: {
    peekFollowUp(sessionId: string | null | undefined): Pick<GuidanceCard, "id" | "text" | "draft"> | null;
    commitFollowUp(id: string): void;
    failFollowUps(sessionId: string | null | undefined, stopped?: boolean, reason?: string): void;
  };

  // Approvals (approvals-ui.ts)
  readonly approvalsUi: { inboxItems: InboxItem[]; focusApproval(id?: string): boolean };
  readonly inbox: HTMLDialogElement;
  readonly refreshInbox: () => Promise<void>;
  readonly removeInboxItem: (id: string) => void;
  readonly approve: (
    data: ApprovalRequest, view: CockpitView, expired: (id: string, allow?: boolean | null) => void) => HTMLFormElement;
  readonly setSecretVisibility: (field: Element, visible: boolean) => void;
  readonly pollError: (key: string, message: string) => void;
  readonly clearPollError: (key: string) => void;

  // Onboarding
  readonly onboardingState: () => object | null;
  readonly onboardingDetectedSet: () => Set<string>;
  readonly onboardingUi: { pending: boolean };
  readonly syncOnboarding: () => Promise<void>;
  /** Notifies titlebar slots and multi-run lanes when active runs change. */
  readonly onCockpitUpdate?: () => void;
}
