// Contracts of the chat transcript: saved chats, tool rows, turns and everything app-chat.ts passes in.
// Types only: this module emits no code. A type that only one part uses stays in that part.
// Interfaces below describe only what the transcript uses of its dependencies. Contracts with
// the run cockpit, activity rows, turns and queue come from the modules that own them.
import type { HLJSApi } from "highlight.js";
import type { marked as Marked } from "marked";
import type { ChangeArtifact } from "../core/changes.js";
import type { BackgroundMarker } from "../core/guidance.js";
import type { ToolDisplay, ToolDisplayOutput } from "../core/tool-display.js";
import type { SessionEvent } from "../sessions/index.js";
import type { RunEnd } from "../sessions/run-end.js";
import type { responseVariants as ResponseVariants } from "../sessions/variants.js";
import type { SourceReference } from "../sources.js";
import type { TurnRecord } from "./activity-panel.js";
import type { ApiRequest } from "./api-client.js";
import type { ChatCommand } from "./chat.js";
import type { HelperAgent } from "./chat-activity.js";
import type { GuidanceCard as QueuedCard, guidanceQueue, GuidanceQueue } from "./chat-guidance.js";
import type { createChatMarkdown } from "./chat-markdown.js";
import type { ChatTurn, ConversationTurns } from "./chat-turns.js";
import type {
  ButtonFn, ChoiceOption, ContextDraft, DraftState, ElFn, FieldFn, IconFn, ModalFn, NoticeFn, PermissionPreset, ProjectRecord,
  RuntimeId,
} from "./renderer-types.js";
import type { ActivityModel as ConversationActivity, CockpitView, RunOutcomeRecord } from "./run-cockpit-ui.js";
import type { mountTurnRail } from "./turn-rail.js";

// ---- Elements -------------------------------------------------------------

/** Controls whose element type matters here. Any other ID yields a plain element. */
interface ControlIds {
  prompt: HTMLTextAreaElement;
  provider: HTMLSelectElement;
  model: HTMLSelectElement;
  "run-auto": HTMLInputElement;
  stop: HTMLButtonElement;
}
interface ElementLookup {
  <K extends keyof ControlIds>(id: K): ControlIds[K];
  (id: string): HTMLElement;
}

/** `dataset` turns numbers into strings when they are written. */
export type WritableDataset = Record<string, string | number | undefined>;

// ---- Saved chats ----------------------------------------------------------

/** Model metadata as `latestModel` and saved events report it. */
export interface ResponseModel {
  providerId?: string;
  providerName?: string;
  providerProfileId?: string;
  requestedModel?: string;
  actualModel?: string;
}

export interface ToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
  display?: ToolDisplay;
}

export interface ChatEvent extends SessionEvent {
  id?: string;
  injected?: boolean;
  runtimeState?: string;
  stopReason?: string;
  turns?: number;
  responseModel?: string | ResponseModel;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

interface VariantState { selected: number; count: number }
interface SavedActivity { id: string; display: ToolDisplay }
export type TimelineAction = "copy" | "edit" | "fork" | "regenerate";

export interface TimelineItem {
  id: string;
  sessionId?: string;
  eventIndex: number;
  role: "user" | "assistant" | "tool" | "system";
  content?: string;
  timestamp: string;
  turnId?: string;
  runtime?: string;
  runtimeHandoff?: boolean;
  runtimeInterrupted?: boolean;
  reasoning?: string;
  /** Older transcripts vary, so `modelIdentity` narrows it. */
  responseModel?: unknown;
  actions?: TimelineAction[];
  variants?: VariantState;
  command?: { name: string; skillId?: string };
  guidance?: { id: string };
  background?: BackgroundMarker;
  attachments?: SourceReference[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
  display?: ToolDisplay;
  activities?: SavedActivity[];
  changes?: ChangeArtifact;
}
/** A message of the run stream. A preview has no ID and no event index. */
export type StreamedItem = Omit<TimelineItem, "id" | "eventIndex"> & Partial<Pick<TimelineItem, "id" | "eventIndex">>;
export type VariantItem = TimelineItem & { variants: VariantState };
export type SavedActivitiesItem = StreamedItem & { activities: SavedActivity[] };

interface ModelChoice { model?: string; effort?: string }
export interface DividerSettings {
  runtimeSelection?: ModelChoice | null;
  runtimeConfiguration?: ModelChoice;
  model?: ModelChoice | null;
  reasoning?: string;
}

export interface ChatSession {
  id: string;
  runtime?: RuntimeId;
  branchType?: "fork" | "edit" | "regenerate";
  events: ChatEvent[];
  timeline?: TimelineItem[];
  activity?: SavedConversationActivity;
  runEnd?: RunEnd;
  runtimeSegments?: Array<{ startEventIndex: number; label: string; settings: DividerSettings }>;
}

interface PluginSummary {
  id: string;
  kind: string;
  name?: string;
  displayName?: string;
  iconUrl?: string;
  commands?: Array<{ name: string; skillId: string }>;
  skills?: Array<{ id: string }>;
  agents?: Array<{ name: string }>;
  mcpServers?: Array<{ name: string }>;
}

interface RendererState {
  boot?: { plugins: PluginSummary[] } | null;
  session?: ChatSession | null;
  commands: ChatCommand[];
  view: string;
  busy: boolean;
  steer: boolean;
  picking: boolean;
  operation?: unknown;
  run?: string | null;
  liveModel?: ResponseModel | null;
  tracking: number;
  drafts: Map<string, string>;
  contextDrafts: Map<string, ContextDraft>;
}

// ---- Activity -------------------------------------------------------------

interface ActivityLink { id?: string; title?: string; host?: string; url: string }
interface SavedConversationActivity {
  sources?: ActivityLink[];
  subagents?: Array<Pick<HelperAgent, "id" | "name" | "status">>;
}

type ToolStream = string | ToolDisplayOutput;
export interface ToolStreams { stdout?: ToolStream; stderr?: ToolStream; output?: ToolStream }

/** One tool row. The run cockpit and the replay keep their own notes on it. */
export interface ToolRow {
  row: HTMLDetailsElement;
  bash: boolean;
  describe(input?: Record<string, unknown>): void;
  set(text: string, content?: unknown, failed?: boolean, detail?: string | false, durationMs?: number): void;
  update(display: ToolDisplay, content?: unknown): void;
  showHelper(agent: HelperAgent): void;
  showStreams(streams: ToolStreams): void;
  documentResult(content: unknown): void;
  showCapture: false | ((content: unknown, outcome?: string) => void);
  call?: ToolCall;
  finished?: boolean;
  proposedAt?: number;
}

/** Evidence that a turn used a plugin: a command, a tool call or an attached skill. */
export interface PluginEvent {
  /** The call ID, or the row of a live call without one. */
  id?: string | Element;
  command?: { name: string; skillId?: string };
  name?: string;
  args?: Record<string, unknown>;
  display?: ToolDisplay;
}
interface PluginUse {
  chip: HTMLButtonElement;
  count: HTMLElement;
  inMessage: boolean;
  capabilities: Set<string>;
  calls: Set<string | Element | PluginEvent>;
}

// ---- Transcript -----------------------------------------------------------

export interface Turn extends ChatTurn {
  plugins?: Map<string, PluginUse>;
  pluginList?: HTMLDetailsElement;
}

/** The section is set with the first answer, so a turn without one stays out of the activity panel. */
export type TurnReview = Omit<TurnRecord, "section"> & Partial<Pick<TurnRecord, "section">>;

/** A finished turn that a later render can keep as it is. */
export interface SealedTurn {
  turn: Turn;
  review: TurnReview;
  runtime: string;
  entries: TimelineItem[];
  end: number;
  models: Array<string | undefined>;
}

/** The shared view with what only the transcript keeps on it. */
export interface ConversationView extends CockpitView {
  sealed?: SealedTurn[];
  /** Event index of the first drawn message. 0 once the whole chat is drawn. */
  from?: number;
}

export interface MessageBody { key: string; text: string; nodes: Element[] }
export interface ReasoningState { open: boolean; visible?: boolean; top: number; focused: boolean }

// ---- Composer and queue ---------------------------------------------------

interface PromptDraft { text: string; context?: object[] }
export interface QueueControls { controls: HTMLElement; up: HTMLButtonElement; down: HTMLButtonElement; send: HTMLButtonElement }
/** A card of the tray. Queued follow-ups always have an action, and can be reordered. */
export interface GuidanceCard extends QueuedCard {
  action: HTMLButtonElement;
  draft?: DraftState;
  starting?: boolean;
  order?: number;
  queue?: QueueControls;
}
type GuidanceCards = Map<string, GuidanceCard>;

// ---- Dependencies ---------------------------------------------------------

type DiffLine = [sign: " " | "+" | "-", text: string];

/** Markdown and code blocks of this window (chat-markdown.ts). */
export type ChatContent = ReturnType<typeof createChatMarkdown>;

/** Everything app-chat.ts passes in. From `transcriptDetail` on these are accessors: read them through `deps`, never by destructuring. */
export interface ChatRendererDeps {
  $: ElementLookup;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  state: RendererState;
  request: ApiRequest;
  notice: NoticeFn;
  modal: ModalFn;
  field: FieldFn;
  choices(select: HTMLSelectElement, values: ChoiceOption[], preferred?: string): void;
  show(view: string): void;
  openSettings(section: string): void;
  pretty(value: unknown): string | undefined;
  describeDisabled(control: HTMLElement, reason: string): void;
  prependPluginIcon(parent: Element, url: string, cls: string): void;

  marked: Pick<typeof Marked, "lexer">;
  hljs: HLJSApi;
  createChatMarkdown: typeof createChatMarkdown;
  codeOnly(tokens: ReturnType<typeof Marked.lexer>): boolean;
  displayText(value: unknown): string;

  mountTurnRail: typeof mountTurnRail;
  conversationTurns(root: HTMLElement, el: ElFn, heading: (model?: string, runtime?: string) => HTMLElement): ConversationTurns;
  retainedTurns(saved: readonly SealedTurn[] | undefined, root: HTMLElement, timeline: readonly TimelineItem[],
    models: ReadonlyMap<number, string>, runtime: string): SealedTurn[];
  toolOutcome(value: unknown, bash: boolean): { label: string; detail?: string; output?: string };
  screenshotInfo(content: unknown, outcome?: string): string | undefined;

  activityIcons: Record<string, string>;
  activityDisclosures(root: HTMLElement): () => void;
  addActivityTime(group: HTMLElement, ms: number): void;
  ansiOutput(source: string, el: ElFn): HTMLPreElement;
  appendActivity(block: HTMLElement, row: HTMLDetailsElement, el: ElFn, icon: IconFn): HTMLDetailsElement;
  appendReasoning(group: HTMLDetailsElement, details: HTMLDetailsElement): void;
  backgroundDelivery(marker: BackgroundMarker, agents: ReadonlyMap<string, HelperAgent>):
    { label: string; results: Array<{ name: string; status: string; text: string }> };
  conversationActivity(saved?: SavedConversationActivity): ConversationActivity;
  elapsedTime(timer: HTMLElement): number | undefined;
  formatDuration(ms?: number): string;
  helperDetail(el: ElFn, agent: HelperAgent, formatDuration: (ms?: number) => string): HTMLElement;
  openActivity(block: HTMLElement, el: ElFn, icon: IconFn, before?: Element): HTMLDetailsElement;
  placeDocument(row: HTMLElement, id: string, card: HTMLElement): void;
  presentTense(label: string): string;
  refreshActivity(row: HTMLElement, el: ElFn, icon: IconFn): void;
  responseDiff(before: string, after: string): DiffLine[];
  sourceLink(el: ElFn, source: ActivityLink): HTMLAnchorElement;
  startActivity(group: HTMLElement, action: string, startedAt?: number): void;
  testSummary(output: string): { passed: number; failed: number; skipped?: number; durationMs?: number } | undefined;
  toolLifecycle(state: string): string;
  responseVariants: typeof ResponseVariants;
  guidanceQueue: typeof guidanceQueue;

  latestModel(events: readonly ChatEvent[]): ResponseModel | null;
  displayResponseIdentity(model: ResponseModel): string;
  modelOptions(provider: string): ChoiceOption[];
  renderModel(): void;
  chatFind: { close(): void };
  activeProject(): ProjectRecord | undefined;
  runtimeNames: Record<string, string>;
  activeRuntime(): string;
  runtimeError(runtime: string, message: string): string;
  runtimeInfo(): { features: { regenerate?: boolean; commands?: boolean } } | undefined;
  runtimeLogo(runtime?: string): SVGSVGElement;
  modelFamilyLogo(model: string | undefined, name: string | undefined, fallback: string): string;
  syncControls(): void;
  syncDraft(): void;

  outcomes: Map<string | undefined, RunOutcomeRecord>;
  autoDrafts: Map<string | undefined, string>;
  guidanceCards: GuidanceCards;
  runFor(sessionId?: string): ConversationView | undefined;
  renderHelperStrip(helpers: readonly HelperAgent[]): void;
  stopHelper(id?: string): Promise<void>;
  restoredStatus(view: ConversationView): void;
  endNote(end: RunEnd | undefined, runtime: string): Pick<CockpitView, "limit" | "paused" | "loopGuard">;
  runCommand(text: string): void;
  renderRunNote(): void;
  renderBranchOrigin(): void;
  revertMessage(sessionId: string | undefined, eventIndex: number): void;
  editMessage(sessionId: string | undefined, eventIndex: number, content?: string): void;
  runChat(prompt: string, continueSession?: boolean, regenerateAt?: number): Promise<void>;
  runFollowUp(view: ConversationView, card?: GuidanceCard): unknown;

  composerKey(): string;
  contextFiles(context: readonly unknown[]): SourceReference[];
  snapshotPrompt(): Required<PromptDraft>;
  discardUnusedPastes(): void;
  restorePrompt(draft: PromptDraft, focus?: boolean): void;
  focusComposer(options?: FocusOptions): void;
  attachmentItem(file: SourceReference, context: { session?: string }): HTMLElement;
  activePermissionPreset(): PermissionPreset;
  openCodeComposer(options?: { start?: number; end?: number; initialCode?: string; lang?: string }): void;
  safeFenceFor(code: string): string;
  insertCodeBlock(): void;
  clearRecall(): void;
  stashPrompt(draft: PromptDraft): void;

  // Owned by app-chat.ts, read or replaced after mounting.
  readonly transcriptDetail: string;
  currentView: ConversationView;
  turns: ConversationTurns;
  guidance: GuidanceQueue;
  readonly followUps: { commitFollowUp(id: string): void };
  helpersOf(view: ConversationView): readonly HelperAgent[];
  readonly clockOffset: number;
  viewInstalledPlugin(id: string): void;
  readonly failedSends: ReadonlyMap<string, { key: string; node: HTMLElement }>;
  readonly codeComposer: { open: boolean };
  readonly threads: { manage(id: string | undefined, action: string, eventIndex?: number): void };
  readonly workbench: {
    openFile(path: string): unknown;
    activity: {
      openAgent(id?: string): boolean;
      sync(sessionId: string | undefined, activity: ConversationActivity): void;
      earlier(turns: TurnRecord[]): void;
    };
    docs: {
      navigate(artifactId?: string, draftId?: string): unknown;
      saveMenu(sessionId: string, messageId: string): HTMLElement;
    };
    artifact(row: HTMLElement, changes: unknown): void;
    exitBrowserFullscreen(): void;
  };
}
