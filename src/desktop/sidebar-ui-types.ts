// Contracts of the sidebar: chats, projects, the shared state and everything app.ts passes in.
// Types only: this module emits no code. A type that only one part uses stays in that part.
import type { RunEnd } from "../sessions/run-end.js";
import type { ThreadSummary } from "../sessions/threads-query.js";
import type { SourceKind } from "./ipc-types.js";
import type {
  ButtonFn, DomQuery, ElFn, FieldFn, HttpMethod, IconFn, ModalFn, NoticeFn, RequestFn,
} from "./renderer-types.js";

// ---- API payloads ---------------------------------------------------------

export interface Worktree {
  path: string;
  branch: string;
  /** The folder is gone. The chat then uses the project folder. */
  missing?: boolean;
}

/** A row of the chat list. A chat the current run has just created has only an ID, a title and a numeric `updatedAt`. */
export interface SessionItem extends Pick<ThreadSummary, "id">,
  Partial<Pick<ThreadSummary, "title" | "titleSource" | "runtime" | "archived" | "pinned" | "unread" | "tags" | "preview" | "attachmentCount" |
    "parentSessionId" | "parentSessionDeleted">> {
  updatedAt?: string | number;
  worktree?: Worktree;
  /** How the last run ended, when that is known and no run is active. */
  runEnd?: Pick<RunEnd, "state" | "reason">;
}

export interface TimelineMessage {
  role: string;
  eventIndex: number;
  content?: string;
  actions?: string[];
  attachments?: Array<{ name: string }>;
  /** Set on background task results, which the user did not write. */
  background?: unknown;
}

interface SessionSettings {
  permissionPreset?: string;
}

/** The open chat. A provisional one has no timeline yet. */
export interface OpenSession extends Pick<ThreadSummary, "id">,
  Partial<Pick<ThreadSummary, "title" | "titleSource" | "projectId" | "runtime" | "parentSessionId" | "branchType" | "branchFromEventIndex">> {
  settings?: SessionSettings;
  events: unknown[];
  messages?: Array<{ role: string }>;
  timeline?: TimelineMessage[];
  worktree?: Worktree;
  workspaceFolder?: string;
  /** The user renamed the chat, so the first prompt must not replace its title. */
  renamed?: boolean;
}

/** A chat from `GET /api/sessions/:id`. */
export interface SavedSession extends OpenSession {
  timeline: TimelineMessage[];
}

export interface Project {
  id: string;
  name: string;
  workspace: string | null;
  active?: boolean;
}

/** Where the user was in a project. Only `restoreRoute` reads the rest. */
interface ViewState {
  view?: string;
  projectId?: string;
}

// ---- Shared state ---------------------------------------------------------

interface SidebarState {
  /** `null` until the first bootstrap has loaded. */
  boot: {
    native?: boolean;
    capabilities?: { openWorkspaceFolder?: boolean };
    viewState?: ViewState | null;
  } | null;
  sessions: SessionItem[];
  /** The server has more chats than `sessions` lists. */
  moreThreads?: boolean;
  /** The open chat, or `null` for a new one. */
  session: OpenSession | null;
  view: string;
  busy: boolean;
  operation: boolean;
  /** Grows with every navigation, so late responses can be dropped. */
  tracking: number;
  /** Unsent text by composer key. */
  drafts: Map<string, string>;
  draftModel: unknown;
  liveModel: unknown;
  catalog?: unknown;
  permission?: string;
  permissionConfirmedFullAccess: boolean;
  runtimes: Array<{ id: string }>;
  agents: Map<string, unknown>;
  agentHistory: unknown[];
}

/** The live view of one conversation, as far as the sidebar reads it. */
interface RunView {
  messages: HTMLElement;
  sessionId?: string | null;
  session?: OpenSession | null;
  running?: boolean;
  pendingApprovals?: number;
  /** Epoch milliseconds of the server, for the elapsed time of a running chat. */
  startedAt?: number;
  error?: unknown;
}

/** The last run of a chat, as this window remembers it. */
export interface RunOutcome {
  end: Pick<RunEnd, "state" | "reason">;
}

// ---- Dependencies ---------------------------------------------------------

export interface SidebarDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  /** Redacts anything that looks like a credential. */
  displayText(value: unknown): string;
  state: SidebarState;
  /** `sendRequest`, with the open chat added to workspace and Git calls. */
  request: RequestFn;
  sendRequest: RequestFn;
  notice: NoticeFn;
  modal: ModalFn;
  field: FieldFn;
  /** Browse buttons for a path input, or nothing outside the desktop app. */
  browsePath(input: HTMLInputElement, choices: ReadonlyArray<readonly [kind: SourceKind, label: string]>): HTMLElement[];
  chatFind: { open(query: string, message: HTMLElement | null): void };
  detailControl: HTMLButtonElement;
  cycleDetailLevel(): void;
  cancelRouteRestore(): void;
  updateRoute(): void;
  restoreRoute(route: ViewState): Promise<unknown>;
  show(view: string, options?: { push?: boolean; cancelRestore?: boolean }): void;
  activeProject(): Project | undefined;
  pendingHandoff(): { catalog?: unknown } | undefined;
  vendorDrafts: Map<string, unknown>;
  composerKey(): string;
  clearChatDrafts(key: string): void;
  focusComposer(): void;
  resetCodeComposer(): void;
  loadCommands(): Promise<void>;
  closeMentions(): void;
  renderSources(): void;
  refreshMemory(): Promise<void>;
  renderModel(): void;
  reloadBoot(): Promise<void>;
  syncModalBackground(): void;
  downloadSession(id: string): Promise<void>;
  showUsage(): void;
  trackDisclosure(menu: HTMLDetailsElement): void;

  // Read through `deps` at call time: app.ts reassigns these or mounts their modules after the sidebar.
  readonly restoringRoute: boolean;
  routeSaveHold: boolean;
  sessionsLoaded: boolean;
  readonly refreshCommandPalette: () => void;
  readonly syncSessionControls: (runLocked: boolean, runSafeLocked: boolean) => void;
  readonly syncControls: () => void;
  readonly syncDraft: () => void;
  readonly renderPermission: () => void;
  readonly runs: Map<string, RunView>;
  readonly outcomes: Map<string, RunOutcome>;
  readonly runFor: (id: string) => RunView | undefined;
  readonly navigationLocked: () => boolean;
  readonly helpersOf: (view: RunView) => unknown[];
  readonly runChat: (prompt: string, continueSession?: boolean) => Promise<unknown>;
  readonly followingChat: (scroll: HTMLElement) => boolean;
  readonly responseNode: (eventIndex: number | string) => HTMLElement | null;
  readonly syncJump: () => void;
  readonly timelineFallback: (events?: unknown[]) => TimelineMessage[];
  readonly mountConversation: (session: OpenSession | null) => void;
  readonly currentView: RunView;
  readonly updateCommandHint: () => void;
  readonly closeSlash: () => void;
  readonly effort: { drafts: Map<string, unknown> };
  readonly threads: {
    /** `request` with readable errors for the threads API. It always parses the response. */
    api<T = unknown>(path: string, method?: HttpMethod, data?: object): Promise<T>;
    picker(): void;
    manage(id: string, action?: "fork" | "archive" | "delete"): void;
    usage(id: string): void;
    markRead(id: string, unread?: boolean): Promise<unknown>;
    shown(): Promise<unknown> | undefined;
  };
  readonly workbench: {
    /** False when the user keeps an unsaved file open. */
    leaveEditor(): boolean;
    dismissOverlay(options?: { navigate?: boolean }): void;
    resize(): void;
  };
}
