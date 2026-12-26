// Contracts shared by the renderer modules that app.ts mounts. Types only: this
// module emits no code, and every import is erased. Domain types stay with the
// backend module that owns them. A type is declared here only when the wire
// payload or the renderer's copy differs from the backend's own type.
import type { TrustedFolder, ProjectTrustState } from "../config/trust.js";
import type { TrustReview } from "../config/trust-review.js";
import type { McpServerConfig, PermissionsConfig, SkillConfig } from "../config/types.js";
import type { ChangeArtifact } from "../core/changes.js";
import type { BackgroundMarker } from "../core/guidance.js";
import type { ResponseMetadata } from "../core/loop.js";
import type { SubagentDisplay, ToolDisplay, ToolDisplayStatus } from "../core/tool-display.js";
import type { ReasoningControl, ReasoningMode } from "../llm/reasoning.js";
import type { InstalledPlugin, PluginManifest } from "../plugins/index.js";
import type { RuntimeDescriptor as RuntimeAdapterDescriptor, RuntimeId, RuntimeLink, RuntimeModel } from "../runtime/agent.js";
import type { ChatSettings, Session, SessionEvent, SessionTokenUsage, SessionWorktree } from "../sessions/index.js";
import type { RunEnd } from "../sessions/run-end.js";
import type { ThreadSummary } from "../sessions/threads-query.js";
import type { CodexSkill } from "../skills/codex.js";
import type { SourceReference } from "../sources.js";
import type { SubagentDef } from "../subagents/index.js";
import type { ToolSpec } from "../tools/types.js";
import type { ConversationActivity } from "./activity.js";
import type { ArtifactMeta } from "./artifacts.js";
import type { ChatCommand } from "./chat.js";
import type { GitStatusEntry } from "./git-read.js";
import type { HookItem, hookSummary } from "./hooks-api.js";
import type { IntegrationsModel } from "./integrations.js";
import type { MemoryDraft } from "./memory-drafts.js";
import type { NoticeSeverity } from "./notices-ui.js";
import type { ApprovalMode, PermissionPreset, ShellMode } from "./permissions.js";
import type { ProviderProfile as StoredProviderProfile, desktopModelDetails, desktopReasoningSource, disabledModelState } from "./providers.js";
import type { ApprovalKind, PendingApproval, RunKind, RunSummary } from "./run-registry.js";
import type { DesktopPreferences } from "./server.js";
import type { ShortcutBindings } from "./shortcuts.js";
import type { CatalogSkill } from "./skill-catalog.js";
import type { TerminalInfo } from "./terminals.js";
import type { ThemeDefinition } from "./theme.js";
import type { OnboardingProgress, OnboardingState, OnboardingStep, ViewState } from "./ui-state.js";
import type { Notice } from "./workbench-file-actions.js";
import type { TreeEntry } from "./workbench-fs.js";

// Owned elsewhere and used unchanged by the renderer.
export type { FileAction, Notice } from "./workbench-file-actions.js";
export type {
  BrowserBridge, BrowserNavigationContext, ClipboardImageResult, ContextMenuAction, ContextMenuEditRole, ContextMenuOptions,
  FocusRunTarget, PenguinDesktopBridge, SourceKind, Unsubscribe, WorkbenchBridge, WorkspaceFileRequest,
} from "./ipc-types.js";
export type {
  ApprovalMode, ChatSettings, GitStatusEntry, HookItem, IntegrationsModel, NoticeSeverity, PendingApproval, PermissionPreset, ReasoningMode,
  RunSummary, RuntimeId, SessionEvent, ShellMode, ShortcutBindings, TerminalInfo, ThreadSummary,
};

// ---------------------------------------------------------------------------
// DOM and UI helpers (app-dom.ts)

/**
 * Looks an element up by ID. The IDs of index.html always exist, so the result
 * is not nullable by default. Name `null` for a node that may be missing:
 * `$<HTMLSelectElement | null>("resume-reasoning")`.
 */
export type DomQuery = <T extends HTMLElement | null = HTMLElement>(id: string) => T;

/** Assigned to `textContent`, so numbers are fine and `null` leaves the node empty. */
export type ElementText = string | number | null;

/** Creates an element. Text is never parsed as HTML. */
export interface ElFn {
  <K extends keyof HTMLElementTagNameMap>(tag: K, text?: ElementText, cls?: string): HTMLElementTagNameMap[K];
  (tag: string, text?: ElementText, cls?: string): HTMLElement;
}

/** Creates a `type="button"` control. The action may be async; its result is ignored. */
export type ButtonFn = (label: ElementText | undefined, action?: ((event: PointerEvent) => void) | null, cls?: string) => HTMLButtonElement;

/** References the sprite symbol `#i-<name>`. */
export type IconFn = (name: string) => SVGSVGElement;

export type StatePanelKind = "loading" | "empty" | "error";

export interface StatePanelOptions {
  id?: string;
  /** Disables the action button. */
  disabled?: boolean;
  /** Tooltip and description of a disabled action. */
  disabledTitle?: string;
}

/** The loading, empty or error state of a view. The button needs both a label and a handler. */
export type StatePanelFn = (
  state: StatePanelKind, title: string, text?: string, actionLabel?: string | null,
  onAction?: ((event: PointerEvent) => void) | null, options?: StatePanelOptions,
) => HTMLDivElement;

/**
 * Opens the shared dialog. It closes once `submit` settles, unless that yields
 * `false`. A rejection is shown in the dialog, which then stays open.
 */
export type ModalFn = (
  title: string, action: string, submit: (form: FormData, submitter: HTMLElement | null) => unknown,
  fields?: ReadonlyArray<Node | string>, description?: string, closedBy?: "any" | "closerequest" | "none",
) => void;

/** Value and label of one `<option>`. */
export type ChoiceOption = readonly [value: string, label: string];

/** Replaces the options. `preferred` is selected only when it is one of them. */
export type ChoicesFn = (select: HTMLSelectElement, values: readonly ChoiceOption[], preferred?: string | null) => void;

export interface FieldOptions {
  /** Renders a `<select>`. */
  choices?: readonly ChoiceOption[];
  /** Renders a `<textarea>`. Ignored with `choices`. */
  multiline?: boolean;
  rows?: number;
  /** `<input>` type, "text" by default. */
  type?: string;
  required?: boolean;
  placeholder?: string;
  min?: number | string;
  max?: number | string;
  pattern?: string;
  title?: string;
}

export type FieldValue = string | number | boolean | undefined;
export type FieldControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

/** A label from `field()`. Its control is the last element until a caller adds or moves nodes. */
export interface FieldLabel<C extends FieldControl = HTMLInputElement> extends HTMLLabelElement {
  readonly lastElementChild: C;
}

/** `choices` renders a select, `multiline` a textarea, anything else an input. */
export interface FieldFn {
  (label: string, name: string, value: FieldValue, options: FieldOptions & { choices: readonly ChoiceOption[] }): FieldLabel<HTMLSelectElement>;
  (label: string, name: string, value: FieldValue, options: FieldOptions & { multiline: true }): FieldLabel<HTMLTextAreaElement>;
  (label: string, name: string, value?: FieldValue, options?: FieldOptions & { choices?: undefined; multiline?: false }): FieldLabel;
}

/** Shows a toast, or an alert for an error. */
export type NoticeFn = (message: string, severity?: NoticeSeverity) => void;

export type DisableableControl =
  HTMLButtonElement | HTMLFieldSetElement | HTMLInputElement | HTMLOptionElement | HTMLSelectElement | HTMLTextAreaElement;

/** Explains why a control is disabled, and restores its own tooltip once it is enabled. */
export type DescribeDisabledFn = (control: DisableableControl, reason?: string) => void;

/** Prepends a plugin or skill logo. URLs outside the app's icon routes are ignored; `fallback` names the sprite icon. */
export type PrependPluginIconFn = (parent: Element, url: string | undefined, cls: string, fallback?: "plugin" | "skills") => void;

// ---------------------------------------------------------------------------
// API client (api-client.ts)

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * What a failed request throws, with the server's `code` and `details`. `status` is absent on errors raised in the
 * renderer, such as `render_failed`. Network failures are plain TypeErrors.
 */
export interface ApiError extends Error {
  code?: string;
  details?: Record<string, unknown>;
  status?: number;
}

/** What a `catch` around a request holds. A network failure has neither `code` nor `status`. */
export type RequestFailure = ApiError;

/**
 * Sends an authenticated request. Name the expected payload: `request<BootPayload>(…)`.
 * Nothing checks it at runtime. With `raw`, the response itself is returned.
 */
export interface SendRequestFn {
  <T = unknown>(path: string, method?: HttpMethod, data?: object, raw?: false, signal?: AbortSignal): Promise<T>;
  (path: string, method: HttpMethod | undefined, data: object | undefined, raw: true, signal?: AbortSignal): Promise<Response>;
}

/** `sendRequest`, with the open chat added to workspace, Git, workbench, search, review and preview calls. */
export type RequestFn = SendRequestFn;

/**
 * One NDJSON line. Stream payloads depend on `type` and are documented in the
 * `*_CONTRACT.md` files, so `data` stays unknown until a consumer names or narrows it.
 */
export interface StreamEvent<T extends string = string, D = unknown> {
  type: T;
  data: D;
  /** Server time in epoch milliseconds. */
  at?: number;
  /** Only numbered events can be replayed. Heartbeats and `attached` have none. */
  seq?: number;
}

export type StreamListener = (event: StreamEvent) => void;

/** Lets an interrupted stream resume after the last event it delivered. */
export interface StreamCursor {
  id?: string | null;
  finished?: boolean;
  lastSeq?: number;
}

/**
 * Posts `input` and reads the event stream. An input with a `clientRequestId` is
 * sent once more if the connection fails before the response arrives. With a
 * `view`, a lost run stream is reattached.
 */
export type StreamFn = (path: string, input: object, event: StreamListener, view?: StreamCursor) => Promise<void>;

export type ReadEventsFn = (response: Response, event: StreamListener) => Promise<void>;

export interface ApiClient {
  token: string;
  request: RequestFn;
  sendRequest: SendRequestFn;
  stream: StreamFn;
  readEvents: ReadEventsFn;
}

/** Part of every response that saved configuration. Active runs keep their earlier settings. */
export interface NextRunResult {
  appliesFrom?: "next_run";
  activeRuns?: number;
}

// ---------------------------------------------------------------------------
// Projects and trust

export type ProjectSource = SourceReference;

export interface ProjectRecord {
  id: string;
  name: string;
  /** `null` for a project without a folder. `path` is then empty. */
  workspace: string | null;
  path: string;
  sources: ProjectSource[];
  sourceCount: number;
  active: boolean;
  /** The launcher's temporary workspace. */
  scratch?: true;
}

export interface TrustRecord extends ProjectTrustState {
  projectId: string | null;
  trustedFolders: Array<TrustedFolder & { projectIds: string[] }>;
  projectSettings: { present: boolean; requiresTrust: string[] };
  /** Changed project settings that wait for the user's review (src/config/trust-review.ts). */
  review: TrustReview | null;
  /** What trust enables, such as "hooks" or "mcpServers". */
  unlocks: string[];
}

// ---------------------------------------------------------------------------
// Runtimes, providers and models

/** One entry of `GET /api/runtimes`: the adapter's public fields and its installation state. */
export interface RuntimeDescriptor extends Pick<RuntimeAdapterDescriptor,
  "id" | "label" | "loginCommand" | "session" | "modelSource" | "mcp" | "steering" | "steeringMode" | "features"> {
  /** Permission policies the runtime accepts. */
  policies: string[];
  installed: boolean;
}

export interface ModelSelection {
  provider: string;
  model: string;
}

/** Name, limits, capabilities and pricing of one model in a provider profile. */
export type ModelDetails = ReturnType<typeof desktopModelDetails>;

/** One entry of `GET /api/runtimes/:id/models`. Only models of a saved provider carry the details. */
export type RuntimeModelOption = RuntimeModel & Partial<Omit<ModelDetails, "id" | "name">>;

/** Reasoning control of one provider model. "default" is always a mode; without a `control` it is the only one. */
export interface ReasoningSpec {
  control: ReasoningControl | null;
  modes: ReasoningMode[];
  /** Absent when nothing states whether the model reasons. */
  reasoningSupported?: boolean;
  source: ReturnType<typeof desktopReasoningSource>;
}

/** A provider as the bootstrap lists it. API keys never reach the renderer. */
export interface ProviderProfile extends Pick<StoredProviderProfile, "id" | "label" | "baseUrl" | "hasKey" | "modelPreferences"> {
  /** Enabled models, or every model with `?includeDisabled=true`. */
  models: string[];
  disabledModels: string[];
  /** Adapter that speaks to the endpoint, such as "openai" or "anthropic". */
  protocol: string;
  /** Both maps have one entry for each of `models`. */
  reasoningByModel: Record<string, ReasoningSpec>;
  modelDetails: Record<string, ModelDetails>;
}

/** The model list of the active runtime. Another `key` marks it as stale. */
export interface RuntimeCatalog {
  key: string;
  loading: boolean;
  models?: RuntimeModelOption[];
  error?: string;
  /** Settles when loading ends. It never rejects; see `error`. */
  ready?: Promise<void>;
}

/** A runtime switch in an open chat. The next message carries it out. */
export interface PendingHandoff {
  runtime: RuntimeId;
  catalog?: RuntimeCatalog;
  /** Restored when the handoff is dropped. */
  originalCatalog?: RuntimeCatalog;
  model?: ModelSelection;
  permission?: PermissionPreset;
}

// ---------------------------------------------------------------------------
// Conversations

/**
 * A chat in the sidebar list. Rows are ThreadSummary records, except for a chat
 * the current run has just created: that row has only an ID, a title and a
 * numeric `updatedAt` until the list is loaded again.
 */
export interface SessionSummary extends Pick<ThreadSummary, "id">, Partial<Omit<ThreadSummary, "id" | "updatedAt">> {
  updatedAt: string | number;
  /** How the last run ended, when that is known and no run is active. */
  runEnd?: Pick<RunEnd, "state" | "reason">;
}

export type MessageAction = "copy" | "edit" | "fork" | "regenerate";

/** One transcript message, derived by the server from the saved events (chat.ts). */
export interface TimelineMessage {
  /** `<sessionId>:<eventIndex>`. */
  id: string;
  sessionId: string;
  eventIndex: number;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  timestamp: string;
  actions: MessageAction[];
  runtime: RuntimeId;
  runtimeInterrupted: boolean;
  /** ID of the user message that began the turn. */
  turnId?: string;
  /** System messages that mark a runtime switch. */
  runtimeHandoff?: boolean;
  // Assistant messages
  reasoning?: string;
  /** Provider and model identity as saved. Older transcripts vary, so narrow it before use. */
  responseModel?: unknown;
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  /** `selected` is 1-based. */
  variants?: { selected: number; count: number };
  // Tool results
  toolCallId?: string;
  assistantEventIndex?: number;
  display?: ToolDisplay;
  changes?: ChangeArtifact;
  activities?: Array<{ id: string; display: ToolDisplay }>;
  // User messages
  command?: { name: string; skillId?: string };
  attachments?: SourceReference[];
  guidance?: { id: string };
  /** Background task results, written by Code Penguin rather than the user. */
  background?: BackgroundMarker;
}

export type SessionWorktreeInfo = Omit<SessionWorktree, "projectWorkspace"> & {
  /** The worktree folder is gone. The chat then uses the project folder. */
  missing?: boolean;
};

export type RuntimeSegment = Omit<RuntimeLink, "threadId"> & { settings: ChatSettings };

/**
 * The open chat. Only the required fields are always there: the renderer builds
 * a provisional chat for a new conversation and replaces it with the saved one
 * (SavedSessionDetail) when the first run ends or the chat is opened again.
 */
export interface SessionDetail extends Pick<Session, "id" | "title" | "projectId" | "parentSessionId" | "branchType" | "branchFromEventIndex">,
  Partial<Pick<Session, "createdAt" | "updatedAt" | "workspace" | "model" | "attachments" | "messages" | "usage">> {
  events: SessionEvent[];
  settings: ChatSettings;
  /** Absent in a chat that was created without a run. */
  runtime?: RuntimeId;
  runtimeSegments?: RuntimeSegment[];
  timeline?: TimelineMessage[];
  activity?: ConversationActivity;
  /** How the last run ended. Absent while one is active, also in another process, and when the chat does not tell. */
  runEnd?: RunEnd;
  tokenUsage?: SessionTokenUsage;
  /** Folder that runs use. It differs from `workspace` when a worktree is missing. */
  workspaceFolder?: string;
  worktree?: SessionWorktreeInfo;
  /** The chat's model was disabled after it was chosen. It still works here. */
  disabledModel?: NonNullable<ReturnType<typeof disabledModelState>>;
  /** Renderer only: the user renamed the chat, so the first prompt must not replace its title. */
  renamed?: boolean;
}

/** `GET /api/sessions/:id`. */
export type SavedSessionDetail = SessionDetail & Required<Pick<SessionDetail,
  "createdAt" | "updatedAt" | "workspace" | "model" | "attachments" | "messages" | "usage" | "runtime" | "runtimeSegments" |
  "timeline" | "activity" | "tokenUsage" | "workspaceFolder">>;

// ---------------------------------------------------------------------------
// Runs, approvals and helpers

/** Payload of the `model_usage` event: the latest response of the visible run. */
export type LiveModel = ResponseMetadata & { turnId?: string };

/**
 * An approval request on its way to a card. The live stream delivers the
 * original arguments; replayed and listed requests are redacted. A plain tool
 * approval has no `kind` in the live event.
 */
export interface ApprovalRequest extends Omit<PendingApproval, "kind" | "canRemember" | "eventSeq" | "redacted"> {
  kind?: ApprovalKind;
  canRemember?: boolean;
  eventSeq?: number | null;
  redacted?: true;
  /** Live input requests: a request for secrets or ordinary questions. */
  form?: string;
  /** Sent again to a client that reattached. */
  redelivered?: true;
}

/** A redacted request from `GET /api/approvals`. */
export type InboxItem = PendingApproval;

/**
 * A helper of an active run: the `agent_started` payload, updated by later
 * events. `events` is missing if the start was never seen, for example after a
 * reconnect.
 */
export interface RunAgentState extends Partial<Omit<SubagentDisplay, "id" | "name" | "status" | "model" | "provider">> {
  id: string;
  name: string;
  status: ToolDisplayStatus | "queued";
  model?: string | null;
  provider?: string | null;
  providerLabel?: string;
  /** The chat that started the helper. */
  session?: string | null;
  at?: number;
  startedAt?: string;
  finishedAt?: string;
  parentToolCallId?: string;
  turnId?: string;
  canStop?: boolean;
  hasTranscript?: boolean;
  prompt?: string;
  /** Final answer. `partial` holds the end of the text streamed so far. */
  output?: string;
  partial?: string;
  success?: boolean;
  /** One line per tool event. */
  events?: string[];
  done?: boolean;
}

/** A finished `task` call from `GET /api/agents`, read back from the saved tool result. */
export interface AgentHistoryItem {
  agent: string;
  session: string;
  title?: string;
  /** When the result was saved. */
  at: string;
  /** Taken unchecked from the saved call. */
  prompt?: unknown;
  success?: boolean;
  status?: string;
  output?: string;
  error?: string;
  note?: string;
  toolsUsed?: string[];
  turns?: number;
  durationMs?: number;
}

/**
 * The live view of one conversation, as far as modules share it. The transcript
 * and the run cockpit keep further fields on the same object.
 */
export interface RunView extends StreamCursor {
  messages: HTMLElement;
  status: HTMLElement;
  timing: HTMLElement;
  approval: HTMLElement;
  /** Open approval cards by request ID. */
  approvals: Map<string, { panel: HTMLFormElement; tool?: unknown; helper?: boolean }>;
  /** The run accepts guidance now. */
  steer: boolean;
  kind?: RunKind;
  runtime?: RuntimeId | null;
  session?: SessionDetail | null;
  sessionId?: string | null;
  projectId?: string | null;
  running?: boolean;
  /** Rebuilt from `GET /api/runs` after a reload. */
  restored?: boolean;
  stopping?: boolean;
  reconnecting?: boolean;
  pendingApprovals?: number;
  canPause?: boolean;
  pauseRequested?: boolean;
  startedAt?: number;
  liveModel?: LiveModel | null;
  /** The sent draft, kept until the run no longer needs it. */
  sentDraft?: DraftState | null;
}

// ---------------------------------------------------------------------------
// Composer

/**
 * A file or folder on its way into a message. The server assigns the ID, so a
 * freshly picked or pasted file has none.
 */
export interface ComposerAttachment extends Omit<SourceReference, "id"> {
  id?: string;
  /** A restored draft refers to a file that no longer exists. */
  missing?: boolean;
}

/** A chip in the prompt. It covers `text` at offset `at`; an attached file covers no text. */
export interface ContextToken {
  at: number;
  text: string;
  file?: ComposerAttachment;
  /** Title of the chat an excerpt was quoted from. */
  excerpt?: string;
  /** `command` marks a leading slash command rather than an attached skill. */
  skill?: { id?: string; name: string; command?: boolean };
}

/** The chips of one draft, in text order. */
export type ContextDraft = ContextToken[];

export interface DraftState {
  text: string;
  context: ContextDraft;
  stashed?: boolean;
  /** A follow-up that was still queued when the drafts were saved. */
  queued?: boolean;
}

/** A slash command from `GET /api/commands`. */
export type CommandItem = ChatCommand;

/** A row of the `@` palette. */
export type MentionItem =
  | {
    kind: "plugin";
    id: string;
    label: string;
    description?: string;
    iconUrl?: string;
    /** Contents of the plugin, such as "3 skills · 1 agent". */
    detail?: string;
    /** Opens the plugin's own list of skills. */
    menu?: boolean;
    /** The first row of that list: the model or the primary skill decides. */
    automatic?: boolean;
  }
  | { kind: "workflow"; id: string | undefined; label: string; description: string; command: CommandItem }
  | { kind: "file" | "folder"; path: string; label?: string }
  | { kind: "session"; id: string; label: string };

// ---------------------------------------------------------------------------
// Skills, plugins and MCP servers

/** A skill from `GET /api/skills`. One skill also has `instructions`, and `path` when a file defines it. */
export type SkillRecord = CatalogSkill;
export type SkillDetail = CatalogSkill & { instructions: string; path?: string };

/**
 * A skill as the bootstrap lists it: configured skills in full, discovered ones
 * without instructions. This is not the catalog record above.
 */
export interface BootSkillRecord extends Omit<SkillConfig, "instructions">, Partial<Pick<CodexSkill, "location" | "trusted">> {
  instructions?: string;
}

/** An installed plugin. Hook commands and MCP environment or header values are left out. */
export interface InstalledPluginRecord extends Omit<InstalledPlugin, "hooks" | "mcpServers"> {
  capabilities: PluginManifest["contributes"];
  hooks?: Array<ReturnType<typeof hookSummary>>;
  mcpServers?: Array<{ name: string; pluginServer: string; transport: "stdio" | "http"; url?: string; command?: string }>;
  iconUrl?: string;
}

export interface PluginInventoryEntry {
  id: string;
  name: string;
  kind: "builtin" | "mcp" | "skill" | "agent";
  enabled: boolean;
  capabilities: string[];
  /** `mcp` entries only. */
  transport?: McpServerConfig["transport"];
}

/** Check `kind === "penguin"` before using the plugin fields. */
export type PluginRecord = InstalledPluginRecord | PluginInventoryEntry;

/** A configured MCP server. Stored credentials are reported but never included. */
export interface McpServerRecord extends Pick<McpServerConfig, "transport" | "catalogId" | "url" | "authType" | "authHeaderName" | "command" | "args" | "authEnv" | "timeoutMs"> {
  name: string;
  disabled: boolean;
  /** Saved in the desktop app, not in penguin.json. The connection fields describe only these. */
  custom: boolean;
  logoUrl?: string;
  scope: "global" | "project" | "config";
  enabledInProject: boolean;
  /** Waits to be enabled for the active project. */
  projectOptIn?: true;
  shareWithRuntimes: string[];
  /** Superseded by `shareWithRuntimes`. */
  shareWithAntigravity: boolean;
  oauth?: true;
  /** The server's state string, such as "connected". */
  oauthStatus?: string;
  oauthClientId?: string;
  oauthScopes?: string[];
  credentialSource: "keyring" | "environment" | "required" | "configured" | "none";
  hasAuth: boolean;
}

// ---------------------------------------------------------------------------
// Workbench

/** A file or folder of `GET /api/workspace/tree`. */
export type WorkbenchFileEntry = TreeEntry;

/** Lists carry no `content`; reading one artifact does. */
export type ArtifactRecord = ArtifactMeta & { content?: string };

export interface MemoryDraftRecord extends MemoryDraft {
  /** The project folder changed after the draft was proposed. */
  stale: boolean;
  staleReason?: string;
}

// ---------------------------------------------------------------------------
// Appearance and shortcuts

type StoredAppearance = NonNullable<DesktopPreferences["appearance"]>;

/** Colors rank `palette`, then `activeTheme`, then `accent`, `systemColor` and the light or dark mode. */
export interface ThemePreference extends Required<Pick<StoredAppearance, "theme" | "accent" | "systemColor">>,
  Pick<StoredAppearance, "density" | "palette"> {
  /** Both are sent only while a theme is applied, and are dropped when the renderer saves its own copy. */
  activeThemeId?: string;
  activeTheme?: ThemeDefinition;
}

export type ShortcutKey =
  | "terminal" | "sidebar" | "commit" | "find" | "newChat" | "search" | "quickOpen" | "detail" | "settings" | "shortcuts" | "send"
  | "alternate" | "after" | "newline" | "cycle" | "history" | "older" | "newer" | "dictate" | "stash" | "interrupt" | "escape";

/** Current combination such as "Mod+Shift+l", description, and the ID of the control it presses. */
export type ShortcutSpec = [binding: string, label: string, controlId?: string];

/** The keymap of commands.ts. Saved overrides (ShortcutBindings) replace the combinations in place. */
export type ShortcutMap = Record<ShortcutKey, ShortcutSpec>;

// ---------------------------------------------------------------------------
// Bootstrap and shared state

/** A helper agent that chats can delegate to. */
export type BootAgentRecord =
  Pick<SubagentDef, "name" | "description" | "permissionMode" | "maxTurns" | "color" | "pluginId" | "iconPath"> & { iconUrl?: string };

export type SavedDefaults = Omit<NonNullable<DesktopPreferences["defaults"]>, "permissionPreset"> & { permissionPreset: PermissionPreset };

/** `GET /api/bootstrap`: the selected project and everything the window needs at start. */
export interface BootPayload {
  version: string;
  workspace: string;
  projectId?: string;
  profile?: string;
  trustProject: boolean;
  trust: TrustRecord;
  projects: ProjectRecord[];
  /** No project was chosen yet, and onboarding is neither completed nor dismissed. */
  firstRun: boolean;
  /** False in a browser preview, where preferences cannot be saved. */
  native: boolean;
  capabilities: {
    openWorkspaceFolder: boolean;
    activeCount: number;
    /** Active integrations by runtime ID. */
    activeByRuntime: Record<string, number>;
  };
  preferences: {
    /** Absent until a provider was saved. */
    providers?: ProviderProfile[];
    /** The user's own choices. `BootPayload.defaults` has the resolved values. */
    defaults: SavedDefaults;
  };
  background?: DesktopPreferences["background"];
  appearance: ThemePreference;
  /** Whether API keys can be stored. Absent outside the desktop app. */
  keyStorage?: boolean;
  defaults: {
    provider?: string;
    model?: string;
    cliProvider?: string;
    cliModel?: string;
    permission?: ApprovalMode;
    sandbox: ShellMode;
    /** Shell mode of the "custom" preset. */
    customSandbox?: ShellMode;
    /** Form values: `maxTurns` is empty without a limit. */
    maxTurns: string;
    autoContinue: string;
    enterToSend: boolean;
    duringRunMode: "queue" | "steer";
    queueAfterRun?: boolean;
    notifyApprovals: boolean;
    notifyFinishedRuns: boolean;
    approvalSound: boolean;
  };
  permissions: { default?: PermissionsConfig["default"]; rules: NonNullable<PermissionsConfig["rules"]> };
  model: {
    /** Provider profile of the default model. `provider` is its adapter. */
    providerId?: string;
    provider?: string;
    providerName?: string;
    requested?: string;
    actual: null;
    contextWindow: number | null;
  };
  agents: BootAgentRecord[];
  tools: ToolSpec[];
  plugins: PluginRecord[];
  mcp: McpServerRecord[];
  skills: BootSkillRecord[];
  hooks: HookItem[];
  integrations: IntegrationsModel;
  viewState: (ViewState & { projectId?: string }) | null;
  onboarding: OnboardingState & { steps: readonly OnboardingStep[] };
  onboardingProgress: OnboardingProgress;
}

/** IDs of the `.view` sections in index.html. */
export type ViewName =
  "chat" | "agents" | "files" | "memory" | "settings" | "integrations" | "mcp" | "skills" | "hooks" | "plugins";

/**
 * The mutable state object every module shares. Optional fields are missing
 * until they are first assigned.
 */
export interface DesktopState {
  /** `null` until the first bootstrap has loaded. */
  boot: BootPayload | null;
  view: ViewName;
  sessions: SessionSummary[];
  /** The server has more chats than `sessions` lists. */
  moreThreads?: boolean;
  /** The open chat, or `null` for a new one. */
  session: SessionDetail | null;
  /** Grows with every navigation, so late responses can be dropped. */
  tracking: number;

  /** The visible chat runs, or a check blocks the composer. */
  busy: boolean;
  /** A short exclusive operation, such as a project switch, blocks navigation and settings. */
  operation: boolean;
  /** An attachment or mention is being added. */
  picking: boolean;
  /** A review runs in the workbench. */
  reviewing?: boolean;
  /** ID of the visible run, once the server has accepted it. */
  run?: string | null;
  /** The visible run accepts guidance now. */
  steer: boolean;
  /** Runs allowed at the same time in this window. */
  runLimit?: number;
  /** The active run of a chat. */
  runFor?: (sessionId: string | null | undefined) => RunView | undefined;
  /** The chat whose run stops because the chat is being deleted. */
  stopDeleting: string | null;

  runtimes?: RuntimeDescriptor[];
  /** Runtime of the next new chat. */
  draftRuntime?: RuntimeId;
  /** Provider model of the next new chat. */
  draftModel: ModelSelection | null;
  catalog?: RuntimeCatalog | null;
  liveModel: LiveModel | null;
  /** The chat's permission choice. The saved setting or the default applies without one. */
  permission?: PermissionPreset;
  /** Full Access was confirmed for a chat that does not exist yet. */
  permissionConfirmedFullAccess: boolean;

  /** Helpers of active runs, by ID. */
  agents: Map<string, RunAgentState>;
  agentHistory: AgentHistoryItem[];

  /** Unsent text and chips by composer key: a chat ID, or `draft:<projectId>`. */
  drafts: Map<string, string>;
  contextDrafts: Map<string, ContextDraft>;

  commands: CommandItem[];
  /** The scope `commands` belongs to: `session:<id>`, `project:<id>` or empty. */
  commandsKey: string;
  commandsLoading: boolean;
  /** The scope to load next. */
  commandsPending: string;
}

/** Helpers passed to most `mount…()` functions. A module picks the ones it uses. */
export interface RendererDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  state: DesktopState;
  request: RequestFn;
  notice: Notice;
  modal: ModalFn;
  field: FieldFn;
  choices: ChoicesFn;
  statePanel: StatePanelFn;
  describeDisabled: DescribeDisabledFn;
  prependPluginIcon: PrependPluginIconFn;
  activeProject(): ProjectRecord | undefined;
}
