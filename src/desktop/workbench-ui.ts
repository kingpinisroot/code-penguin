import { mountBrowser } from "./workbench-browser-ui.js";
import { editFile } from "./workbench-editor.js";
import { mountTerminals } from "./workbench-terminal.js";
import { destinations, destinationOf } from "./commands.js";
import { gitControls } from "./workbench-git.js";
import { workspaceFileActions } from "./workbench-file-actions.js";
import { mountActivityPanel } from "./activity-panel.js";
import { mountDocuments } from "./workbench-documents.js";
import { mountSidechat } from "./workbench-sidechat.js";
import { quickOpen, watchWorkspace } from "./workbench-live.js";
import { patchExcerpt } from "./review-findings.js";
import { mountAIReview } from "./workbench-ai-review.js";
import { reviewViews } from "./workbench-review.js";
import dart from "highlight.js/lib/languages/dart";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import elixir from "highlight.js/lib/languages/elixir";
import haskell from "highlight.js/lib/languages/haskell";
import protobuf from "highlight.js/lib/languages/protobuf";
import scala from "highlight.js/lib/languages/scala";
import type { HLJSApi } from "highlight.js";
import type { ChangeArtifact } from "../core/changes.js";
import type { Finding } from "../review/findings.js";
import type { ActivityPanel, ActivityPanelDeps, PanelActivity, TurnPatch } from "./activity-panel.js";
import type { DestinationName } from "./commands.js";
import type { GitDiffResponse, GitStatusEntry, GitStatusResponse } from "./git-read.js";
import type { ApiError, FileAction, ProjectRecord, RendererDeps, StatePanelFn, StatePanelKind } from "./renderer-types.js";
import type { AIReview } from "./workbench-ai-review.js";
import type { BrowserPanel } from "./workbench-browser-ui.js";
import type { FileEditor } from "./workbench-editor.js";
import type { FileResponse, TreeResponse } from "./workbench-fs.js";
import type { GitControls } from "./workbench-git.js";
import type { ReviewViews } from "./workbench-review.js";
import type { WatchEvent } from "./workbench-watch.js";

type DocumentsDeps = Parameters<typeof mountDocuments>[0];
type Documents = ReturnType<typeof mountDocuments>;
type SidechatDeps = Parameters<typeof mountSidechat>[0];
type BrowserHost = Parameters<typeof mountBrowser>[2]["host"];
type WorkbenchProject = Pick<ProjectRecord, "id" | "name" | "workspace">;

interface WorkbenchDeps extends Pick<RendererDeps, "$" | "modal" | "el" | "button" | "statePanel" | "icon">,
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
  setProject(next: WorkbenchProject | undefined): void;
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

/** Saved tab choices of one destination. They come from local storage, so nothing is certain. */
interface SavedPanel {
  active?: string;
  pinned?: unknown;
  recent?: unknown;
}

/** Version 1 kept one flat list for all tabs. */
interface SavedTabs extends SavedPanel {
  version?: number;
  panels?: Partial<Record<DestinationName, SavedPanel>>;
}

/** An update of the event stream. `type` decides which fields are set. */
type LiveEvent = { type: string } & Partial<Omit<Extract<WatchEvent, { type: "workspace_changed" }>, "type">> &
  Parameters<Documents["event"]>[1];

/** The Git pages: a changeset, a history or a blame. */
type PageView = Parameters<ReviewViews["page"]>[1];

/** What the viewer of a tab shows. */
type ExplorerView = {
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
interface Explorer {
  load(): void;
  reset(): void;
  leaveEditor(): boolean;
  /** `force` skips the unsaved changes prompt. */
  navigate(view: ExplorerView, force?: boolean): void;
  /** Without an event, everything may have changed. */
  refresh(event?: LiveEvent): void;
  release(): void;
  close(force?: boolean): void;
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
interface TabViews {
  files: Explorer;
  diffs: Explorer;
  review: ReviewTab;
  [name: string]: Explorer | ReviewTab;
}

/** Chosen lines of one hunk. Without `lines`, the whole hunk. */
interface StagedHunk {
  index: number;
  lines?: number[];
}

/** A diff from Git, a turn or a change artifact. A `label` replaces the staged state. */
interface PatchInput {
  patch: string | null;
  staged?: boolean;
  additions?: number | null;
  deletions?: number | null;
  binary?: boolean;
  truncated?: boolean;
  limits?: { maxBytes: number };
  label?: string;
  hash?: string;
  status?: Pick<GitStatusEntry, "origPath"> | null;
}

interface SplitterOptions {
  initial: number;
  /** 1 for a panel left of its handle, -1 for one to the right. */
  direction: 1 | -1;
  limits(): { min: number; max: number };
  apply(width: number): void;
}

const bytes = (size: number) => size < 1024 ? `${size} B` : size < 1048576
  ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1048576).toFixed(1)} MiB`;
const overlay = matchMedia("(max-width: 1024px)");
const sheet = matchMedia("(max-width: 700px)");

function failureText({ code, message, details }: ApiError) {
  if (code === "untracked_file") return "Untracked file · Blame is available after Git tracks the file.";
  if (code === "binary_file" && !details?.size) return "Binary file · Line annotations unavailable.";
  if (code === "binary_file") return `Binary file · ${bytes(details!.size as number)}. Only UTF-8 text can be previewed.`;
  if (code === "file_too_large") return `File size ${bytes(details!.size as number)} exceeds the ${bytes(details!.limit as number)} preview limit.`;
  if (code === "not_a_git_repository") return "This workspace is not a Git repository.";
  return message;
}

export function mountWorkbench({ $, modal, syncModalBackground, el, button, statePanel, icon, request, hljs, transientMenus, markdown, notice, syncProject, repositoryChanged, chat, documents, formatDuration, onNavigate, leaveSettings, browserHost, serverNow, stopHelper }: WorkbenchDeps): Workbench {
  for (const [name, grammar] of Object.entries({ dart, dockerfile, elixir, haskell, protobuf, scala })) {
    hljs.registerLanguage(name, grammar);
  }
  const panel = $("workbench");
  const trigger = (destination: DestinationName) => $<HTMLButtonElement>(destinations[destination].button);
  const tools = trigger("Tools");
  let suspended = false, suspendedRoute: WorkbenchRoute | undefined;
  let destination: DestinationName | undefined;
  let last: Partial<Record<DestinationName, string>> = {};
  const defaults = (): Record<DestinationName, string> => ({ Git: "diffs", Tools: window.penguinDesktop?.browser ? "browser" : "files" });
  const scrim = $("workbench-scrim");
  const main = document.querySelector("main")!;
  const sidebar = $("sidebar");
  const shell = sidebar.closest<HTMLElement>(".shell")!;
  const notifications = document.querySelector<HTMLElement>(".notifications")!;
  const tabs = [...panel.querySelectorAll<HTMLElement>('.wb-top [role="tab"]')];
  const tabList = tabs[0].parentElement!;
  const groups = [...$("workbench-groups").querySelectorAll("button")];
  const sectionOf = (name: string) => $("tab-" + name).dataset.group;
  for (const group of groups) {
    group.onclick = () => {
      const match = (name: string) => sectionOf(name) === group.dataset.section;
      if (!match(active)) activate((recent.find(match) ?? names.find(match))!);
    };
  }
  const tabMenu = $("workbench-tabs");
  const overflowButton = $<HTMLElement | null>("workbench-overflow");
  const names = tabs.map(tab => tab.id.slice(4));
  const tabLabel = (tab: Element) => tab.getAttribute("aria-label") ?? tab.textContent!.trim();
  let pinned: string[] = [], recent: string[] = [];
  const tabPreferences = new Map<string, SavedTabs>();
  const storageKey = () => "penguin-tabs:" + (project?.id ?? "");
  function rememberTabs() {
    if (!project) return;
    try {
      const panels: SavedTabs["panels"] = {};
      for (const key of Object.keys(destinations) as DestinationName[]) {
        const belongs = (name: string) => destinationOf(name) === key;
        panels[key] = { active: last[key], pinned: pinned.filter(belongs), recent: recent.filter(belongs) };
      }
      const record: SavedTabs = { version: 2, active, panels };
      tabPreferences.set(storageKey(), record);
      localStorage.setItem(storageKey(), JSON.stringify(record));
    }
    catch { /* Keep this window's choices when storage is disabled. */ }
  }
  function syncOverflow() {
    if (!overflowButton) return;
    const overflowing = tabList.scrollWidth > tabList.clientWidth + 1;
    overflowButton.classList.toggle("overflowing", overflowing);
    overflowButton.dataset.overflow = String(overflowing);
  }
  function arrangeTabs() {
    for (const name of [...pinned, ...names.filter(name => !pinned.includes(name))]) {
      const tab = $("tab-" + name);
      tab.classList.toggle("pinned", pinned.includes(name));
      tabList.append(tab);
    }
    syncOverflow();
  }
  function restoreTabs() {
    let saved = tabPreferences.get(storageKey());
    try { if (!saved && project) saved = JSON.parse(localStorage.getItem(storageKey())!) as SavedTabs; } catch { /* Use defaults. */ }
    const valid = (values: unknown): string[] => Array.isArray(values)
      ? [...new Set((values as string[]).filter(name => names.includes(name)))] : [];
    last = defaults();
    pinned = [];
    recent = [];
    for (const key of Object.keys(destinations) as DestinationName[]) {
      const prefs: SavedPanel | undefined = saved?.version === 2 ? saved.panels?.[key] : saved;
      const belongs = (name: string | undefined): name is string => destinationOf(name!) === key;
      pinned.push(...valid(prefs?.pinned).filter(belongs));
      const history = valid(prefs?.recent).filter(belongs);
      recent.push(...history);
      last[key] = belongs(prefs?.active) ? prefs!.active : history[0] ?? last[key];
    }
    try {
      if (saved?.version !== 2 && localStorage.getItem("penguin-details-split:" + project?.id) === "true") {
        recent = ["details", ...recent.filter(name => name !== "details")];
        if (destinationOf(saved?.active!) !== "Tools") last.Tools = "details";
      }
    } catch { /* Optional storage. */ }
    active = names.includes(saved?.active!) ? saved!.active! : last[destination ?? "Tools"]!;
    arrangeTabs();
  }
  function renderTabMenu() {
    tabMenu.replaceChildren();
    const previous = recent.filter(name => name !== active && destinationOf(name) === destination).slice(0, 3);
    if (previous.length) {
      tabMenu.append(el("small", "Recent tabs"));
      for (const name of previous) {
        const row = button(tabLabel($<HTMLElement>("tab-" + name)), () => reveal(name), "quiet-button");
        row.dataset.recentTab = name;
        tabMenu.append(row);
      }
    }
    tabMenu.append(el("small", "All " + destination + " tabs"));
    for (const tab of tabList.children) {
      const name = tab.id.slice(4);
      if (destinationOf(name) !== destination) continue;
      const row = el("div");
      const open = button(tabLabel(tab), () => reveal(name), "quiet-button");
      open.dataset.tab = name;
      if (name === active) open.setAttribute("aria-current", "true");
      const pin = button("", () => {
        pinned = pinned.includes(name) ? pinned.filter(item => item !== name) : [...pinned, name];
        arrangeTabs();
        rememberTabs();
        renderTabMenu();
        tabMenu.querySelector<HTMLElement>('[data-pin="' + name + '"]')?.focus();
      }, "icon");
      pin.dataset.pin = name;
      pin.ariaPressed = String(pinned.includes(name));
      pin.title = pin.ariaLabel = "Pin " + tabLabel(tab);
      pin.append(icon("pin"));
      row.append(open, pin);
      tabMenu.append(row);
    }
  }
  function positionTabMenu() {
    if (!overflowButton) return;
    const rect = overflowButton.getBoundingClientRect();
    const width = Math.min(240, innerWidth - 16);
    const left = Math.max(8, Math.min(innerWidth - width - 8, rect.right - width));
    const top = Math.max(8, Math.min(innerHeight - 80, rect.bottom + 4));
    tabMenu.style.width = width + "px";
    tabMenu.style.left = left + "px";
    tabMenu.style.top = top + "px";
    tabMenu.style.right = "auto";
    tabMenu.style.bottom = "auto";
    tabMenu.style.maxHeight = Math.max(80, innerHeight - top - 8) + "px";
  }
  tabMenu.onbeforetoggle = event => {
    if (event.newState === "open") {
      positionTabMenu();
      renderTabMenu();
      requestAnimationFrame(() => tabMenu.querySelector("button")?.focus());
    }
  };
  tabMenu.onkeydown = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      tabMenu.hidePopover();
      overflowButton?.focus();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [...tabMenu.querySelectorAll("button")];
    if (!items.length) return;
    const index = items.indexOf(event.target as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  };
  tabMenu.addEventListener("toggle", () => {
    const open = tabMenu.matches(":popover-open");
    if (overflowButton) overflowButton.ariaExpanded = String(open);
    if (open) positionTabMenu();
    if (open && !tabMenu.childElementCount) {
      renderTabMenu();
      requestAnimationFrame(() => tabMenu.querySelector("button")?.focus());
    }
  });
  window.addEventListener("resize", () => {
    if (tabMenu.matches(":popover-open")) positionTabMenu();
  });
  if (typeof ResizeObserver === "function") new ResizeObserver(syncOverflow).observe(tabList);
  function workbenchState(state: StatePanelKind, ...args: Parameters<StatePanelFn> extends [StatePanelKind, ...infer Rest] ? Rest : never) {
    const panel = statePanel(state, ...args);
    panel.classList.add("wb-state");
    if (state === "error") panel.classList.add("wb-error");
    return panel;
  }
  // Internal host contract: tab names must be registered workbench tabs.
  // Independent docks can supply reveal(), visible() and fullscreen() hooks.
  const viewport = browserHost?.element instanceof Element ? browserHost.element : $("browser-viewport");
  const browserTab = names.includes(browserHost?.tab!) ? browserHost!.tab! : "browser";
  const ownerTab = $("tab-" + browserTab);
  function markBrowserPending(pending: boolean) {
    tools.classList.toggle("browser-running", pending);
    ownerTab.classList.toggle("browser-running", pending);
    tools.title = pending ? "Show running browser" : destinations.Tools.label;
    if (pending) tools.setAttribute("aria-description", tools.title);
    else tools.removeAttribute("aria-description");
  }
  const host: BrowserHost = {
    element: viewport,
    tab: browserTab,
    visible: typeof browserHost?.visible === "function" ? () => browserHost.visible!()
      : () => viewport.isConnected && viewport.checkVisibility({ visibilityProperty: true }),
    fullscreen: () => fullscreen || (typeof browserHost?.fullscreen === "function" && browserHost.fullscreen()),
    reveal() {
      if (typeof browserHost?.reveal === "function") return browserHost.reveal();
      if (!panel.contains(viewport)) return viewport.scrollIntoView({ block: "nearest" });
      if (suspended) return markBrowserPending(true);
      setOpen(true, { name: browserTab });
    },
  };
  const browser = mountBrowser($, transientMenus, {
    el, button, request, workbenchState, host, markBrowserPending,
    overlay,
  });
  const review = reviewViews({ el, button, patch, loadInto, openFile });
  const ai = mountAIReview({ $, el, button, request, chat, projectId: () => project?.id,
    visible: () => !panel.hidden && active === "review", close: () => setOpen(false),
    openFinding(finding) {
      reveal("diffs");
      views.diffs.navigate({ kind: "diff", path: finding.path, staged: finding.diff === "staged", finding });
      $("diffs-expand").focus({ preventScroll: true });
    } });
  function reveal(name: string) {
    if (!destinationOf(name)) return;
    if (suspended) leaveSettings();
    setOpen(true, { name });
    $("tab-" + name).focus();
  }
  let openedForDetails = false;
  const previousTab = () => recent.find(name => name !== "details" && destinationOf(name) === "Tools") ?? "files";
  $("details-back").onclick = () => reveal(previousTab());
  function closeDetails() {
    if (!openedForDetails) return reveal(previousTab());
    setOpen(false);
  }
  const activity = mountActivityPanel({ $, el, button, icon, request, repositoryChanged, formatDuration, markdown, reveal, closeDetails, serverNow, stopHelper,
    toolActivity: chat.toolActivity, reasoningBlock: chat.reasoningBlock, helperLogo: chat.helperLogo,
    notice, modal: documents.modal, patch, canRestore: chat.canRestore,
    restored(session) {
      chat.restored(session);
      void activity.git(project);
      for (const name of ["files", "diffs"] as const) {
        if (active === name && !panel.hidden) views[name].refresh();
        else views[name].invalidate();
      }
    },
    openDiff(path, patches) {
      reveal("diffs");
      views.diffs.navigate({ kind: "turn", path, patches });
      $("diffs-expand").focus({ preventScroll: true });
    },
  });
  const sidechat = mountSidechat({ $, el, button, request, markdown, chat, presence: activity.sidechat });
  const docs = mountDocuments({ $, el, button, icon, request, markdown, notice, reveal, ...documents });
  const views: TabViews = { files: explorer("files"), diffs: explorer("diffs"), review: ai };
  let active = "files";
  let fullscreen = false;
  const fullscreenButton = $("browser-fullscreen");
  let project: WorkbenchProject | undefined, stopWatch: (() => void) | undefined, chatId: string | undefined, worktreePath: string | undefined;
  const fileActions = workspaceFileActions({ notice, context: () => ({ projectId: project!.id, ...(chatId ? { session: chatId } : {}) }) });
  const terminals = mountTerminals({ $, el, button, request, notice, context: () => ({ projectId: project?.id, session: chatId }) });
  const closeQuickOpen = quickOpen({ $, el, request, choose: openFile, currentProject: () => project });
  function openFile(path: string, deleted = false) {
    if (suspended) leaveSettings();
    const fromGit = destination === "Git" && !panel.hidden && !deleted;
    setOpen(true, { name: deleted ? "diffs" : "files" });
    if (active !== (deleted ? "diffs" : "files")) return;
    (views[active] as Explorer).navigate({ path, fromGit, kind: deleted ? "diff" : "file", staged: false });
    $(`${active}-expand`).focus({ preventScroll: true });
  }
  function watch() {
    stopWatch?.();
    stopWatch = undefined;
    void activity.git(project);
    if (project) {
      stopWatch = watchWorkspace({ projectId: project.id, request, status: $("wb-watch"),
        syncProject: changed => syncProject(changed).catch((error: unknown) => notice((error as Error).message)),
        refresh(event?: LiveEvent) {
          if (event?.type === "artifact_changed" || event?.type === "memory_draft_changed") return docs.event(event.type, event);
          void activity.git(project);
          if (!event) docs.refresh();
          for (const [name, view] of Object.entries(views)) {
            if (!panel.hidden && active === name) view.refresh(event);
            else view.invalidate();
          }
        },
      });
    }
  }
  let suppressNavigation = false;
  const notifyNavigation = (push = false) => {
    if (!suppressNavigation) onNavigate(push);
  };
  window.addEventListener("pagehide", () => {
    // Unloading releases the file preview without writing the reset state back
    // to the URL or durable view state.
    suppressNavigation = true;
    try {
      stopWatch?.();
      views.files.reset();
    } finally {
      suppressNavigation = false;
    }
  });

  // The drawer and sheet share the dock's DOM, including the live browser.
  // Leave native modal dialogs outside the inert background so they can stack.
  function syncOverlay() {
    const modal = !panel.hidden && (overlay.matches || fullscreen);
    scrim.hidden = !modal || fullscreen;
    if (modal && sidebar.classList.contains("open")) $("menu").click();
    if (modal) {
      panel.setAttribute("role", "dialog");
      panel.ariaModal = "true";
    } else {
      panel.removeAttribute("role");
      panel.removeAttribute("aria-modal");
    }
    syncModalBackground();
    if (modal && (!panel.contains(document.activeElement) || !document.activeElement!.checkVisibility()) &&
        !document.querySelector("dialog[open], :popover-open")) {
      $("tab-" + active).focus({ preventScroll: true });
    }
  }
  notifications.addEventListener("click", event => {
    if (!(event.target as Element).closest("button")) return;
    if (panel.ariaModal === "true") syncOverlay();
    else if (sidebar.ariaModal === "true" && !(event.target as Element).checkVisibility()) $("search").focus();
  });
  function trapFocus(event: KeyboardEvent) {
    if (event.key !== "Tab" || event.defaultPrevented || (event.currentTarget as HTMLElement).ariaModal !== "true") return;
    const stops = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], summary, iframe, [contenteditable], [tabindex]")]
      .filter(node => (node.tabIndex >= 0 || (node.isContentEditable && !node.hasAttribute("tabindex"))) &&
        !node.matches(":disabled") && !node.closest("[inert]") && node.checkVisibility({ visibilityProperty: true }));
    if (document.activeElement === (event.shiftKey ? stops[0] : stops.at(-1))) {
      event.preventDefault();
      (event.shiftKey ? stops.at(-1)! : stops[0]).focus();
    }
  }
  panel.addEventListener("keydown", trapFocus);
  sidebar.addEventListener("keydown", trapFocus);
  window.addEventListener("resize", syncOverlay);
  scrim.onclick = () => setOpen(false);

  function setBrowserFullscreen(on: boolean) {
    fullscreen = Boolean(on);
    panel.classList.toggle("browser-fullscreen", fullscreen);
    stageWidth.resize();
    syncOverlay();
    fullscreenButton.ariaPressed = String(fullscreen);
    fullscreenButton.title = fullscreenButton.ariaLabel = fullscreen ? "Exit full screen" : "Full screen browser";
    fullscreenButton.querySelector("use")!.setAttribute("href", fullscreen ? "#i-minimize" : "#i-maximize");
    if (fullscreen && active !== browserTab) activate(browserTab);
    else browser.layout();
  }
  fullscreenButton.onclick = () => setBrowserFullscreen(!fullscreen);
  if ($("composer")?.parentElement) {
    new MutationObserver(() => {
      if (fullscreen && ($("approval")?.childElementCount ?? 0) > 0) setBrowserFullscreen(false);
    }).observe($("composer").parentElement!, { subtree: true, childList: true });
  }
  // Check before the address field blurs or the app dismisses an open menu.
  document.addEventListener("keydown", (event) => {
    if (!fullscreen || event.key !== "Escape" || document.activeElement === $("browser-url") ||
        $("sidebar").classList.contains("open") || transientMenus.some(menu => menu.open) ||
        document.querySelector("dialog[open], :popover-open, details.session-menu[open], details.artifact-menu[open]")) return;
    event.preventDefault();
    setBrowserFullscreen(false);
    fullscreenButton.focus();
  }, true);

  function activate(name: string, explicit = true) {
    if (tabMenu.matches(":popover-open")) tabMenu.hidePopover();
    if (name !== "details") openedForDetails = false;
    const next = destinationOf(name);
    if (!next || suspended) return;
    if (active === "files" && name !== active && !views.files.leaveEditor()) return;
    if (active === browserTab && name !== active) browser.hide();
    const switched = destination !== next;
    destination = next;
    last[next] = name;
    if (name === browserTab) markBrowserPending(false);
    active = name;
    recent = [name, ...recent.filter(item => item !== name)].slice(0, names.length);
    rememberTabs();
    if (fullscreen && name !== browserTab) setBrowserFullscreen(false);
    if (switched) restoreWidth();
    else stageWidth.resize();
    tabList.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (name === "terminal") void terminals.show();
    views[name]?.load();
    docs.activate(name);
    browser.layout();
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(syncOverflow);
    notifyNavigation(explicit);
  }

  function dismissOverlay({ navigate = true } = {}) {
    if (overlay.matches && !panel.hidden) setOpen(false, { navigate });
    else if (fullscreen) setBrowserFullscreen(false);
  }

  function setOpen(open: boolean, { name = active, explicit = true, navigate = true }: { name?: string; explicit?: boolean; navigate?: boolean } = {}) {
    if (suspended) return;
    if (!open && !views.files.leaveEditor()) return;
    if (!open) browser.hide();
    const changed = panel.hidden === open;
    panel.hidden = !open;
    shell.classList.toggle("workbench-open", open);
    if (changed) {
      openedForDetails = open && name === "details";
      if (open && name !== "drafts") void docs.loadDrafts();
      activity.dismissOverlay();
      if (!open) for (const view of Object.values(views)) view.invalidate();
    }
    if (open) {
      activate(name, explicit);
      syncOverlay();
    } else {
      if (tabMenu.matches(":popover-open")) tabMenu.hidePopover();
      if (fullscreen) setBrowserFullscreen(false);
      syncOverlay();
      delete panel.dataset.selected;
      sidechat.visible(false);
      views.files.release();
      browser.layout();
      $("activity-panel").hidden = true;
      trigger(destination!).ariaExpanded = "false";
      trigger(destination!).focus();
      if (navigate) notifyNavigation(false);
    }
  }
  for (const [key, command] of Object.entries(destinations) as [DestinationName, (typeof destinations)[DestinationName]][]) {
    const control = trigger(key);
    control.title = control.ariaLabel = command.label;
    control.onclick = () => {
      if (key === "Tools" && tools.classList.contains("browser-running") && (panel.hidden || destination !== key)) return host.reveal();
      setOpen(Boolean(panel.hidden) || key !== destination, { name: last[key] ?? defaults()[key], explicit: !panel.hidden });
    };
  }
  $("workbench-collapse").onclick = $("workbench-close").onclick = () => setOpen(false);
  tabs.forEach(tab => {
    tab.onclick = () => activate(tab.id.slice(4));
    tab.onkeydown = (event) => {
      const ordered = [...tabList.children as HTMLCollectionOf<HTMLElement>].filter(item => !item.hidden);
      const index = ordered.indexOf(tab);
      const count = ordered.length;
      const next = ({ ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 } as Record<string, number | undefined>)[event.key];
      if (next === undefined) return;
      event.preventDefault();
      ordered[next].focus();
      ordered[next].click();
    };
  });
  const available = () => innerWidth - main.offsetLeft - 480;
  function showStage(width: number) {
    const details = active === "details";
    const selected = active;
    panel.style.width = overlay.matches ? "" : width + "px";
    panel.classList.toggle("details-sheet", details && sheet.matches);
    panel.dataset.mode = sheet.matches ? "sheet" : overlay.matches ? "drawer" : "dock";
    $("details-back").hidden = openedForDetails;
    if (panel.hidden) return;
    const section = sectionOf(selected);
    panel.ariaLabel = tabList.ariaLabel = destination!;
    $("git-heading").hidden = destination !== "Git";
    for (const group of groups) group.hidden = destination !== "Tools";
    for (const key of Object.keys(destinations) as DestinationName[]) trigger(key).ariaExpanded = String(key === destination);
    for (const group of groups) group.ariaPressed = String(group.dataset.section === section);
    for (const tab of tabs) {
      tab.hidden = tab.dataset.group !== section;
      const current = tab.id === "tab-" + selected;
      tab.ariaSelected = String(current);
      tab.tabIndex = current ? 0 : -1;
      $(tab.getAttribute("aria-controls")!).hidden = !current;
    }
    if (panel.contains(document.activeElement) && (document.activeElement!.closest("[hidden]") ||
        (panel.dataset.selected !== selected && document.activeElement!.matches('[role="tab"]')))) {
      $("tab-" + selected).focus({ preventScroll: true });
    }
    if (details) activity.markRead();
    if (panel.dataset.selected !== selected) sidechat.visible(selected === "sidechat");
    panel.dataset.selected = selected;
    browser.layout();
  }
  const stageWidth = installSplitter(panel, $("workbench-splitter"), {
    initial: 440, direction: -1, apply: showStage,
    limits() {
      return { min: 360, max: Math.max(360, Math.min(720, available())) };
    },
  });
  function restoreWidth() {
    stageWidth.restore(project && "penguin-panel-v2:" + project.id + ":" + destination,
      project && "penguin-workbench-width:" + project.id, destinations[destination!].width);
  }
  const sidebarWidth = installSplitter(sidebar, $("sidebar-splitter"), {
    initial: 280, direction: 1, limits: () => ({ min: 248, max: 320 }),
    apply(width) {
      shell.style.setProperty("--sidebar-width", width + "px");
      stageWidth.resize();
    },
  });
  sidebarWidth.restore("penguin-sidebar-width");
  window.addEventListener("resize", () => stageWidth.resize());
  new ResizeObserver(() => stageWidth.resize()).observe(sidebar);

  // Keep list positions in this window only. A workspace reset replaces the
  // rows, so apply the stored offset after its asynchronous response arrives.
  const listOffsets = new Map<string, number>();
  const listKey = (list: Element) => JSON.stringify([project?.id, project?.workspace, list.parentElement!.id]);
  for (const list of panel.querySelectorAll(".wb-list")) {
    list.addEventListener("scroll", () => {
      if (list.clientHeight && list.scrollHeight > list.clientHeight) listOffsets.set(listKey(list), list.scrollTop);
    });
  }

  // The pending node belongs to a single request. Closing a preview, refreshing
  // a list or switching projects detaches it, including nested folder requests.
  type LoadQuery = Record<string, string | number | boolean | undefined>;
  type LoadRecovery = (error: ApiError) => boolean | undefined;
  function loadInto<T>(target: HTMLElement, endpoint: string, query: LoadQuery,
    render: (data: T & { projectId: string }) => Node, recover?: LoadRecovery): Promise<void> {
    return loadWith(url => request<T & { projectId: string }>(url, "GET", undefined, false), target, endpoint, query, render, recover);
  }
  // A preview is the raw response. Everything else is parsed.
  function loadPreview(target: HTMLElement, query: LoadQuery,
    render: (data: { projectId: string; kind: string | null; blob: Blob }) => Node): Promise<void> {
    return loadWith(async url => {
      const response = await request(url, "GET", undefined, true);
      return {
        projectId: decodeURIComponent(response.headers.get("X-Penguin-Project-Id")!),
        kind: response.headers.get("X-Penguin-Preview-Kind"), blob: await response.blob(),
      };
    }, target, "workspace/preview", query, render);
  }
  async function loadWith<T extends { projectId: string }>(read: (url: string) => Promise<T>, target: HTMLElement, endpoint: string,
    query: LoadQuery, render: (data: T) => Node, recover?: LoadRecovery): Promise<void> {
    const retry = () => { if (target.isConnected) void loadWith(read, target, endpoint, query, render, recover); };
    const pending = workbenchState("loading", "Loading…", "");
    target.replaceChildren(pending);
    if (!project) {
      target.replaceChildren(workbenchState("empty", "No project selected",
        "Choose a project to browse its workspace.", "Choose project", event => {
          event.stopPropagation();
          dismissOverlay();
          $("breadcrumb-project").click();
        }));
      return;
    }
    const params = new URLSearchParams({ projectId: project.id, ...query } as Record<string, string>);
    try {
      const data = await read(`/api/${endpoint}?${params}`);
      if (!pending.isConnected || data.projectId !== project?.id) return;
      pending.replaceWith(render(data));
      const list = target.closest(".wb-list");
      if (list && listOffsets.has(listKey(list))) list.scrollTop = listOffsets.get(listKey(list))!;
    } catch (error) {
      if (!pending.isConnected || recover?.(error as ApiError)) return;
      target.replaceChildren(workbenchState("error", "Could not load", failureText(error as ApiError), "Retry", retry));
    }
  }

  function explorer(name: "files" | "diffs"): Explorer {
    const root = $(`panel-${name}`);
    const heading = root.querySelector<HTMLElement>(".wb-heading")!;
    const list = root.querySelector<HTMLElement>(".wb-list")!;
    const viewer = root.querySelector<HTMLElement>(".wb-viewer")!;
    const pathLabel = root.querySelector<HTMLElement>(".wb-path")!;
    const content = root.querySelector<HTMLElement>(".wb-content")!;
    const expand = $(`${name}-expand`);
    const files = name === "files";
    const actions = el("div", undefined, "wb-actions");
    content.before(actions);
    const expanded = new Set<string>();
    let current: ExplorerView | undefined, dirty = false, blobUrl: string | undefined, editor: FileEditor | undefined;
    function leaveEditor() {
      if (!editor) return true;
      if (!editor.canLeave()) return false;
      navigate(current!, true);
      return true;
    }
    function release() {
      editor?.destroy();
      editor = undefined;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      blobUrl = undefined;
      content.replaceChildren();
    }
    function action(label: string, handler: () => void) {
      actions.append(button(label, handler, "wb-action"));
    }
    function navigate(view: ExplorerView, force = false) {
      if (!force && editor && !editor.canLeave()) return;
      const { path, kind, staged } = view;
      current = view;
      if (name === active && !panel.hidden) notifyNavigation(false);
      if (files) {
        for (const row of list.querySelectorAll<HTMLElement>(".wb-row")) {
          if (row.title === path) row.setAttribute("aria-current", "true");
          else row.removeAttribute("aria-current");
        }
      }
      release();
      dirty = false;
      actions.replaceChildren();
      viewer.hidden = false;
      const title = ({ log: "History", blame: "Blame", changes: "Changeset", turn: "Turn diff" } as Partial<Record<ExplorerView["kind"], string>>)[kind];
      pathLabel.textContent = pathLabel.title = [title, path, view.revision?.slice(0, 8)].filter(Boolean).join(" · ");
      if (kind === "changes" && !view.expanded) view.expanded = new Set();
      if (path) {
        if (view.fromGit) action("Back to Git", () => reveal(last.Git!));
        if (kind !== "file") action("File", () => openFile(path));
        const inspect = (kind: "log" | "blame") => {
          if (files) reveal("diffs");
          views.diffs.navigate({ kind, path });
        };
        if (kind !== "log") action("History", () => inspect("log"));
        if (kind !== "blame" && !/\.(png|jpe?g|gif|webp|avif|bmp|ico|pdf)$/i.test(path)) {
          action("Blame", () => inspect("blame"));
        }
        for (const { label, run } of fileActions()) action(label, () => run(path));
      }
      if (kind === "turn") {
        showList(false);
        const snapshot = el("div", undefined, "wb-review");
        for (const part of view.patches) snapshot.append(patch(part));
        content.append(snapshot);
      } else if (kind === "diff") {
        void loadInto<GitDiffResponse>(content, "git/diff", { path, staged }, data => patch(data, view.finding, async hunks => {
          try {
            await request("/api/git/stage-hunks", "POST", { projectId: data.projectId, path, staged: Boolean(staged), diffHash: data.hash, hunks });
          } catch (error) {
            if ((error as ApiError).code !== "diff_changed") throw error;
          }
          if (current === view) {
            void activity.git(project);
            refresh();
          }
        }));
      } else if (kind !== "file") {
        review.page(content, view, navigate);
      } else if (/\.pdf$/i.test(path)) {
        const available = window.penguinDesktop?.workbench?.openFile;
        content.append(el("p", available ? "Use Open externally to view this PDF in your system viewer."
          : "Open this PDF in a system viewer. Inline PDF previews are unavailable.", "wb-note"));
      } else if (/\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(path)) {
        void loadPreview(content, { path }, ({ kind, blob }) => {
          if (kind !== "image" || !blob.type.startsWith("image/")) throw new Error("Unsupported image format.");
          const image = el("img", undefined, "wb-image");
          image.alt = path;
          image.onerror = () => {
            if (image.isConnected) image.replaceWith(el("p", "Image could not be decoded.", "wb-note"));
          };
          blobUrl = URL.createObjectURL(blob);
          image.src = blobUrl;
          return image;
        });
      } else {
        void loadInto<FileResponse>(content, "workspace/file", { path }, (data) => {
          if (files && data.hash) {
            actions.prepend(button("Edit", () => {
              showList(false);
              editor = editFile({ $, content, actions, pathLabel, data, button, request, modal, notice,
                finish: force => navigate(view, force) });
            }, "wb-action"));
          }
          if (data.language !== "markdown") return source(data);
          action(view.raw ? "Preview" : "Source", () => navigate({ ...view, raw: !view.raw }));
          return view.raw ? source(data) : markdown(data.content);
        });
      }
    }
    if (!files) {
      $("review-all").onclick = () => { navigate({ kind: "changes" }); showList(false); };
      $("git-history").onclick = () => { navigate({ kind: "log" }); showList(false); };
    }

    function showList(show: boolean) {
      list.hidden = !show;
      expand.ariaExpanded = String(show);
    }
    expand.onclick = () => showList(Boolean(list.hidden));
    function close(force: unknown = false) {
      if (force !== true && editor && !editor.canLeave()) return;
      current = undefined;
      if (name === active && !panel.hidden) notifyNavigation(false);
      release();
      actions.replaceChildren();
      list.querySelector("[aria-current]")?.removeAttribute("aria-current");
      viewer.hidden = true;
      showList(true);
    }
    $(`${name}-close`).onclick = close;

    function preview(row: HTMLElement, path: string, staged?: boolean) {
      if (!files) {
        list.querySelector("[aria-current]")?.removeAttribute("aria-current");
        row.setAttribute("aria-current", "true");
      }
      navigate({ kind: files ? "file" : "diff", path, staged });
      row.scrollIntoView({ block: "nearest" });
    }

    function folder(target: HTMLElement, path: string) {
      void loadInto<TreeResponse>(target, "workspace/tree", { path, depth: 1 }, ({ entries, truncated, limits }) => {
        const items = document.createDocumentFragment();
        if (!entries.length) {
          items.append(workbenchState("empty", "Empty folder",
            "This folder has no files or subfolders.", "Refresh", () => refresh()));
        }
        for (const entry of entries) {
          const row = button("", null!, "wb-row");
          row.title = entry.path;
          const directory = entry.type === "directory";
          if (directory) {
            const children = el("div", undefined, "wb-children");
            children.hidden = true;
            children.dataset.directory = entry.path;
            row.ariaExpanded = "false";
            row.append(icon("right"));
            row.onclick = () => {
              children.hidden = !children.hidden;
              row.ariaExpanded = String(!children.hidden);
              if (!children.hidden) {
                expanded.add(entry.path);
                folder(children, entry.path);
              } else {
                expanded.delete(entry.path);
                children.replaceChildren();
              }
            };
            items.append(row, children);
            if (expanded.has(entry.path)) (row.onclick as () => void)();
          } else {
            if (current?.path === entry.path) row.setAttribute("aria-current", "true");
            row.onclick = () => preview(row, entry.path);
            items.append(row);
          }
          row.append(icon(directory ? "folder" : "file"), el("span", entry.name));
          if (entry.symlink) row.append(el("small", "Link"));
          if (!directory) row.append(el("small", bytes(entry.size!)));
        }
        if (truncated) items.append(el("p", `Listing limited to ${limits.maxEntries} entries.`, "wb-note"));
        return items;
      });
    }

    let git: GitControls | undefined;
    const rows = el("div");
    function loadChanges() {
      if (!git && project) {
        const controls: GitControls = gitControls({ $, el, button, request, modal: documents.modal, field: documents.field,
          projectId: project.id, current: () => git === controls, list,
          refresh() {
            void activity.git(project);
            refresh();
          },
        });
        git = controls;
        list.append(git.box, rows);
      }
      void loadInto<GitStatusResponse>(git ? rows : list, "git/status", {}, changes);
    }

    function changes({ repository, branch, counts, files, truncated, limits }: GitStatusResponse) {
      git?.status(repository ? files : null);
      if (!repository) {
        return workbenchState("empty", "This workspace is not a Git repository.",
          "Open a folder that uses Git to review changes.", "Show files", () => $("tab-files")?.click());
      }
      heading.textContent = branch?.head || branch?.oid?.slice(0, 8) || "Detached HEAD";
      heading.prepend(icon("fork"));
      if (branch?.ahead != null) heading.append(el("small", ` · ${branch.ahead} ahead · ${branch.behind} behind`, "muted"));
      heading.title = branch?.upstream ?? "";
      const items = document.createDocumentFragment();
      if (truncated) items.append(el("p", `Partial Git status · up to ${limits.maxFiles} files.`, "wb-note"));
      if (!files.length && !truncated) {
        items.append(workbenchState("empty", "Working tree clean",
          "Changed files appear here after edits or a run.", "Refresh", () => refresh()));
      }
      for (const [key, label] of [["conflicted", "Conflicts"], ["staged", "Staged"], ["unstaged", "Changes"], ["untracked", "Untracked"]] as const) {
        if (!counts[key]) continue;
        const group = el("details");
        group.open = true;
        const summary = el("summary", label);
        summary.append(el("small", counts[key]));
        group.append(summary);
        const staged = key === "staged";
        for (const file of files) {
          if (!file[key]) continue;
          const row = button("", () => preview(row, file.path, staged), "wb-row");
          if (current?.path === file.path && current.staged === staged) row.setAttribute("aria-current", "true");
          row.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
          row.dataset.path = file.path;
          row.dataset.status = file.conflicted ? "U" : staged ? file.index : file.worktree;
          row.append(icon("file"), el("span", row.title), el("b", row.dataset.status));
          const line = el("div", undefined, "wb-git-file");
          line.append(row);
          if (!file.conflicted && git) line.append(git.indexButton([file], staged));
          group.append(line);
        }
        items.append(group);
      }
      return items;
    }

    function load() {
      if (dirty) return refresh();
      if (list.hasChildNodes()) return;
      heading.textContent = files ? project?.name ?? "Workspace" : "Git changes";
      heading.title = files ? project?.workspace ?? "" : "";
      if (files) folder(list, "");
      else loadChanges();
    }
    function reset() {
      close(true);
      git = undefined;
      expanded.clear();
      list.replaceChildren();
      dirty = false;
    }
    function refresh(event?: LiveEvent) {
      dirty = false;
      const workspace = event?.type === "workspace_changed";
      const all = !event || event.overflow;
      if (!files) loadChanges();
      else if (all) {
        list.replaceChildren();
        load();
      } else if (workspace) {
        if (event.directories!.includes("")) folder(list, "");
        else for (const node of list.querySelectorAll<HTMLElement>("[data-directory]")) {
          if (node.isConnected && !node.hidden && event.directories!.includes(node.dataset.directory!)) {
            folder(node, node.dataset.directory!);
          }
        }
      }
      if (!current || editor) return;
      if (current.kind === "file" && !all && !event.paths?.includes(current.path!)) return;
      if (current.kind === "log" && workspace && !all) return;
      // The lines of a finding belong to the diff it was opened from.
      delete current.finding;
      if (current.kind === "changes") current.scroll = content.querySelector(".wb-review")?.scrollTop ?? current.scroll;
      navigate(current);
    }
    $(`${name}-refresh`).onclick = () => refresh();
    return { load, reset, leaveEditor, navigate, refresh, release, close, get path() { return current?.path; }, get kind() { return current?.kind; }, invalidate() { dirty = true; } };
  }

  function source({ language, content, lineCount, size, eol }: FileResponse) {
    const fragment = document.createDocumentFragment();
    const pre = el("pre", undefined, "wb-code");
    pre.tabIndex = 0;
    const code = el("code", content);
    // Keep minified files and very large inputs off the synchronous tokenizer.
    const highlight = language && hljs.getLanguage(language) && size <= 128 * 1024 &&
      content.split("\n").every((line) => line.length < 10000);
    if (highlight) code.innerHTML = hljs.highlight(content, { language, ignoreIllegals: true }).value;
    const gutter = el("span", Array.from({ length: lineCount }, (_, i) => i + 1).join("\n"), "wb-lines");
    gutter.ariaHidden = "true";
    pre.append(gutter, code);
    const meta = [highlight ? language : "Plain text", bytes(size), eol === "none" ? "" : eol.toUpperCase(), "Read only"];
    fragment.append(pre, el("div", meta.filter(Boolean).join(" · "), "wb-meta"));
    return fragment;
  }

  function patch({ patch, staged, additions, deletions, binary, truncated, limits, label, hash, status }: PatchInput,
    finding?: Finding, apply?: (hunks: StagedHunk[]) => Promise<void>) {
    const fragment = document.createDocumentFragment();
    const meta = el("div", label ?? (staged ? "Staged" : "Working tree"), "wb-meta");
    if (binary) meta.append(" · Binary file");
    else if (truncated) meta.append(` · Patch truncated at ${bytes(limits!.maxBytes)}`);
    else if (additions != null && deletions != null) meta.append(el("b", `+${additions}`, "wb-plus"), el("b", `−${deletions}`, "wb-minus"));
    fragment.append(meta);
    if (!patch) {
      if (!label && !truncated && !binary) fragment.append(el("p", "No differences", "wb-note"));
      return fragment;
    }
    const pre = el("pre", undefined, "wb-patch");
    pre.tabIndex = 0;
    const lines = patch.match(/[^\n]*\n|[^\n]+$/g)!;
    const writable = apply && hash && !binary && !truncated && !status?.origPath;
    const verb = staged ? "Unstage" : "Stage";
    const failure = el("p", undefined, "approval-error");
    function hunkAction(index: number, selected: Set<number>) {
      return button(verb + " hunk", async () => {
        pre.inert = true;
        try {
          const hunk: StagedHunk = { index };
          if (selected.size) hunk.lines = [...selected].sort((a, b) => a - b);
          await apply!([hunk]);
        } catch (error) {
          failure.textContent = ((error as ApiError).details?.output || (error as Error).message) as string;
          meta.after(failure);
        } finally {
          pre.inert = false;
        }
      }, "wb-action");
    }
    // Keep hunk actions without creating a DOM node for every line of a huge patch.
    if (lines.length > 20000) {
      let index = 0;
      for (const part of writable ? patch.split(/(?=^@@ )/m) : [patch]) {
        if (writable && part.startsWith("@@ ")) pre.append(hunkAction(index++, new Set()));
        pre.append(part);
      }
      meta.append(" · Plain text");
      fragment.append(pre);
      return fragment;
    }
    let index = -1, offset!: number, action!: HTMLButtonElement, selected!: Set<number>;
    let inHunk = false;
    for (const line of lines) {
      if (line.startsWith("@@")) inHunk = true;
      const style = !inHunk || line.startsWith("@@") ? "wb-hunk"
        : line.startsWith("+") ? "wb-plus" : line.startsWith("-") ? "wb-minus" : "";
      const row = el("span", line, style);
      if (writable && inHunk) {
        if (line.startsWith("@@")) {
          offset = 0;
          selected = new Set();
          action = hunkAction(++index, selected);
          row.prepend(action);
        } else if (style) {
          const changes = selected, number = offset++, control = action;
          const check = el("input");
          check.type = "checkbox";
          check.ariaLabel = "Select change " + (number + 1) + " in hunk " + (index + 1);
          check.onchange = () => {
            if (check.checked) changes.add(number);
            else changes.delete(number);
            control.textContent = verb + (changes.size ? " selected lines" : " hunk");
          };
          row.prepend(check);
        }
      }
      pre.append(row);
    }
    const marked = finding ? patchExcerpt(patch, finding).filter(row => row.hit).map(row => pre.children[row.index]) : [];
    for (const line of marked) line.classList.add("wb-target");
    if (marked.length) requestAnimationFrame(() => marked[0].scrollIntoView({ block: "center" }));
    fragment.append(pre);
    return fragment;
  }

  return {
    leaveEditor: views.files.leaveEditor,
    toggleTerminal() {
      if (!panel.hidden && active === "terminal") setOpen(false);
      else setOpen(true, { name: "terminal" });
    },
    reveal, openFile, fileActions, dismissOverlay, resize: stageWidth.resize,
    suspend(value) {
      if (value === suspended) return false;
      for (const key of Object.keys(destinations) as DestinationName[]) trigger(key).disabled = value;
      if (value) {
        suspendedRoute = this.route;
        suspended = true;
        browser.hide();
        panel.hidden = true;
        shell.classList.remove("workbench-open");
        if (fullscreen) setBrowserFullscreen(false);
        if (tabMenu.matches(":popover-open")) tabMenu.hidePopover();
        if (destination) trigger(destination).ariaExpanded = "false";
        syncOverlay();
      } else {
        suspended = false;
        const route = suspendedRoute;
        suspendedRoute = undefined;
        if (route?.workbenchTab && route.workbenchTab === panel.dataset.selected &&
            (views[active]?.kind === "turn" ? undefined : views[active]?.path) === route.filePath) {
          panel.hidden = false;
          shell.classList.add("workbench-open");
          stageWidth.resize();
          syncOverlay();
          views[active]?.load();
        } else if (route?.workbenchTab) this.restore(route.workbenchTab, route.filePath);
      }
      return true;
    },
    get route() {
      if (suspended) return suspendedRoute ?? {};
      // A turn diff is a snapshot. A reload would open the Git diff of its path instead.
      const view = views[active];
      return panel.hidden ? {} : { workbenchTab: active, details: active === "details", filePath: view?.kind === "turn" ? undefined : view?.path };
    },
    restore(name, path) {
      if (suspended) {
        suspendedRoute = destinationOf(name!) ? { workbenchTab: name, filePath: path, details: name === "details" } : {};
        return;
      }
      suppressNavigation = true;
      try {
        if (!names.includes(name!)) {
          if (!panel.hidden) setOpen(false);
          return;
        }
        setOpen(true, { name });
        if ((name === "files" || name === "diffs") && views[name].path !== path) {
          if (path) views[name].navigate({ path, kind: name === "files" ? "file" : "diff", staged: false });
          else views[name].close();
        }
      } finally {
        suppressNavigation = false;
      }
    },
    setProject(next) {
      const changed = next?.id !== project?.id || next?.workspace !== project?.workspace;
      project = next;
      if (!changed) return;
      browser.syncProject(next?.id ?? null);
      terminals.reset();
      closeQuickOpen();
      restoreTabs();
      if (suspended) {
        suspendedRoute = {};
        delete panel.dataset.selected;
        sidechat.visible(false);
      }
      destination = undefined;
      docs.project(next);
      review.reset();
      for (const view of Object.values(views)) view.reset();
      watch();
      if (!panel.hidden) {
        suppressNavigation = true;
        try { activate(active, false); } finally { suppressNavigation = false; }
        syncOverlay();
      }
    },
    activity,
    syncChat(id, locked, conversation, path) {
      const previousId = chatId;
      const folderChanged = path !== worktreePath;
      if (id !== chatId || folderChanged) {
        chatId = id;
        worktreePath = path;
        closeQuickOpen();
        if (folderChanged) {
          review.reset();
          for (const view of Object.values(views)) view.reset();
          if (!panel.hidden && (active !== "review" || chatId === previousId)) views[active]?.load();
        }
        watch();
      }
      browser.syncChat(id);
      activity.sync(id, conversation);
      docs.session(id);
      ai.syncChat(id, locked);
      sidechat.sync(id);
    },
    docs,
    syncSideModel: sidechat.controls,
    refreshReview: ai.refresh,
    artifact: review.artifact,
    withMenu: browser.withMenu,
    browserRun: browser.runStarted,
    exitBrowserFullscreen() { if (fullscreen) setBrowserFullscreen(false); },
  };
}

// Save only explicit edits. A smaller window must never replace a preferred width.
function installSplitter(panel: HTMLElement, handle: HTMLElement, { initial, direction, limits, apply }: SplitterOptions) {
  const shell = panel.closest(".shell")!;
  const widths = new Map<string, number>();
  let preferred = initial, key: string | undefined, offset: number, startWidth: number;
  handle.title = "Drag to resize · Double-click to reset";
  function resize(value = preferred) {
    const { min, max } = limits();
    const width = Math.round(Math.max(min, Math.min(max, value)));
    handle.ariaValueMin = String(min);
    handle.ariaValueMax = String(max);
    handle.ariaValueNow = String(width);
    apply(width);
  }
  function save(value = Number(handle.ariaValueNow)) {
    preferred = value;
    if (key) widths.set(key, preferred);
    try { if (key) localStorage.setItem(key, String(preferred)); } catch { /* Storage is optional. */ }
  }
  handle.ondblclick = () => {
    save(initial);
    resize();
  };
  handle.onpointerdown = event => {
    if (event.button !== 0) return;
    startWidth = Number(handle.ariaValueNow);
    offset = startWidth - direction * event.clientX;
    handle.setPointerCapture(event.pointerId);
    panel.classList.add("resizing");
    shell.classList.add("is-resizing");
  };
  handle.onpointermove = event => {
    if (handle.hasPointerCapture(event.pointerId)) resize(direction * event.clientX + offset);
  };
  handle.onlostpointercapture = () => {
    panel.classList.remove("resizing");
    shell.classList.remove("is-resizing");
    if (Number(handle.ariaValueNow) !== startWidth) save();
  };
  handle.onkeydown = event => {
    const width = Number(handle.ariaValueNow);
    const next = ({ ArrowLeft: width - 24 * direction, ArrowRight: width + 24 * direction, Home: 0, End: innerWidth } as Record<string, number | undefined>)[event.key];
    if (next === undefined) return;
    event.preventDefault();
    resize(next);
    if (Number(handle.ariaValueNow) !== width) save();
  };
  return {
    resize,
    restore(storageKey: string | undefined, legacyKey?: string, defaultWidth = initial) {
      initial = defaultWidth;
      key = storageKey;
      preferred = initial;
      try {
        const saved = key && Number(widths.get(key) ?? localStorage.getItem(key) ??
          (legacyKey && localStorage.getItem(legacyKey)) ?? (direction < 0 ? localStorage.getItem("workbench-width") : null));
        if (Number.isFinite(saved) && (saved as number) > 0) preferred = saved as number;
      } catch { /* Storage can be disabled. */ }
      resize();
    },
  };
}
