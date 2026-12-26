// Contracts of the workbench: everything app.ts passes in and gets back, and what its parts share.
// Types only: this module emits no code. A type that only one part uses stays in that part.
import type { HLJSApi } from "highlight.js";
import type { Finding } from "../review/findings.js";
import type { ActivityPanel, ActivityPanelDeps, PanelActivity, TurnPatch } from "./activity-panel.js";
import type { DestinationName } from "./commands.js";
import type { FileAction, ProjectRecord, RendererDeps } from "./renderer-types.js";
import type { AIReview, mountAIReview } from "./workbench-ai-review.js";
import type { BrowserPanel, mountBrowser } from "./workbench-browser-ui.js";
import type { mountDocuments } from "./workbench-documents.js";
import type { PersistedWorkbenchLayout, WorkbenchLayout } from "./workbench-layout.js";
import type { ReviewViews } from "./workbench-review.js";
import type { mountSidechat } from "./workbench-sidechat.js";
import type { WatchEvent } from "./workbench-watch.js";

// ---- Mounting -----------------------------------------------------------------

type DocumentsDeps = Parameters<typeof mountDocuments>[0];
type Documents = ReturnType<typeof mountDocuments>;
type SidechatDeps = Parameters<typeof mountSidechat>[0];
export type BrowserHost = Parameters<typeof mountBrowser>[2]["host"];
export type WorkbenchProject = Pick<ProjectRecord, "id" | "name" | "workspace">;

export interface WorkbenchDeps extends Pick<RendererDeps, "$" | "modal" | "el" | "button" | "statePanel" | "icon">,
  Pick<ActivityPanelDeps, "repositoryChanged" | "formatDuration" | "serverNow" | "stopHelper"> {
  /** The panels also name their methods as plain strings. */
  request: RendererDeps["request"] & DocumentsDeps["request"];
  notice: RendererDeps["notice"] & DocumentsDeps["notice"];
  markdown(source: string): Node;
  hljs: HLJSApi;
  /** Keeps the page behind a modal drawer inert. */
  syncModalBackground(): void;
  transientMenus: readonly (HTMLElement & { open: boolean })[];
  /** `changed` is set when the project moved to another folder. */
  syncProject(changed?: boolean): Promise<unknown>;
  sessionTitleChanged?(sessionId: string, title: string, titleSource: "auto" | "default" | "user"): void;
  chat: Pick<ActivityPanelDeps, "toolActivity" | "reasoningBlock" | "helperLogo" | "canRestore" | "restored"> &
    SidechatDeps["chat"] & Parameters<typeof mountAIReview>[0]["chat"];
  documents: Pick<DocumentsDeps, "native" | "openSession" | "openNote" | "codeLabel" | "copyButton"> & Pick<RendererDeps, "field" | "modal">;
  /** `push` adds a history entry instead of replacing the current one. */
  onNavigate(push: boolean): void;
  leaveSettings(): void;
  /** Overrides for a browser that is docked elsewhere. */
  browserHost?: Partial<BrowserHost>;
}

/** The part of the workbench that the URL and the saved view keep. It is empty while the workbench is closed. */
export interface WorkbenchRoute {
  workbenchTab?: string;
  details?: boolean;
  filePath?: string;
}

export interface Workbench {
  /** False when the user keeps unsaved edits. */
  leaveEditor(): boolean;
  toggleTerminal(): void;
  reveal(name: string): void;
  /** Opens a deleted file in Diffs. */
  openFile(path: string, deleted?: boolean): void;
  fileActions(): FileAction[];
  dismissOverlay(options?: { navigate?: boolean }): void;
  resize(width?: number): void;
  /** Hides the workbench while Settings are open. Returns whether that changed anything. */
  suspend(value: boolean): boolean;
  readonly route: WorkbenchRoute;
  /** An unknown or missing name closes the workbench. Routes also pass their `details` flag, which is ignored. */
  restore(name: string | undefined, path?: string, details?: boolean): void;
  /** `layout` is the one the server keeps for the project, if any. */
  setProject(next: WorkbenchProject | undefined, layout?: unknown): void;
  /** Slots and sizes to keep with the project's view. Undefined while another project is mounted. */
  layoutFor(projectId: string): PersistedWorkbenchLayout | undefined;
  activity: ActivityPanel;
  syncChat(id: string | undefined, locked: boolean, conversation: PanelActivity, path: string | undefined): void;
  docs: Documents;
  syncSideModel(): void;
  refreshReview(): void;
  artifact: ReviewViews["artifact"];
  withMenu: BrowserPanel["withMenu"];
  browserRun: BrowserPanel["runStarted"];
  exitBrowserFullscreen(): void;
}

// ---- Shared by the parts ------------------------------------------------------

/** Where the workbench stands. Every part reads it. Only the parts named here write to it. */
export interface WorkbenchState {
  /** Matches while the workbench is a modal drawer or sheet. */
  readonly overlay: MediaQueryList;
  /** Set by the stage. */
  project: WorkbenchProject | undefined;
  /** Name of the current tab: the focused leaf of the layout. Set by the tabs and the stage. */
  active: string;
  /** What the two slots show, and the sizes the user chose. Set by the stage. */
  layout: WorkbenchLayout;
  /** Set by the tabs. The stage clears it when the project changes. */
  destination: DestinationName | undefined;
  /** The browser fills the window. Set by the stage. */
  fullscreen: boolean;
  /** Settings hide the workbench. Set by the stage. */
  suspended: boolean;
}

/** What the tabs and panels ask of the stage above them. The facade passes these functions in. */
export interface StageActions extends Pick<Workbench, "reveal" | "openFile"> {
  activate(name: string): void;
  /** Without a name, the current tab opens. */
  setOpen(open: boolean, options?: { name?: string }): void;
  closeDetails(): void;
  dismissOverlay(): void;
  /** Reports a new route, unless it is being restored. `push` works as in `onNavigate`. */
  notifyNavigation(push?: boolean): void;
}

// ---- Views --------------------------------------------------------------------

/** An update of the event stream. `type` decides which fields are set. */
export type LiveEvent = { type: string } & Partial<Omit<Extract<WatchEvent, { type: "workspace_changed" }>, "type">> &
  Parameters<Documents["event"]>[1];

/** The Git pages: a changeset, a history or a blame. */
type PageView = Parameters<ReviewViews["page"]>[1];

/** What the viewer of a tab shows. */
export type ExplorerView = {
  path?: string;
  staged?: boolean;
  revision?: string;
  expanded?: Set<string>;
  scroll?: number;
  /** Opened from the Git destination, so the viewer offers a way back. */
  fromGit?: boolean;
  /** Markdown source instead of its preview. */
  raw?: boolean;
  /** Marks the lines of a review finding. */
  finding?: Finding;
} & (PageView | { kind: "file"; path: string } | { kind: "diff"; path: string } | { kind: "turn"; path: string; patches: TurnPatch[] });

/** The Files and Diffs tabs. */
export interface Explorer {
  load(): void;
  reset(): void;
  leaveEditor(): boolean;
  /** `force` skips the unsaved changes prompt. */
  navigate(view: ExplorerView, force?: boolean): void;
  /** Without an event, everything may have changed. */
  refresh(event?: LiveEvent): void;
  release(): void;
  close(force?: boolean): void;
  /** Places the review findings in the diff on screen again. */
  annotate(): void;
  readonly path: string | undefined;
  readonly kind: ExplorerView["kind"] | undefined;
  invalidate(): void;
}

/** The review has no file of its own. */
interface ReviewTab extends AIReview {
  path?: undefined;
  kind?: undefined;
}

/** Tabs with a view here, by name. The other tabs have none, so look-ups by the active tab stay optional. */
export interface TabViews {
  files: Explorer;
  diffs: Explorer;
  review: ReviewTab;
  [name: string]: Explorer | ReviewTab;
}
