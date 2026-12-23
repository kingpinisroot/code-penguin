import type { ThreadSummary } from "../sessions/threads-query.js";
import type { GitStatusResponse } from "./git-read.js";
import type { SourceKind } from "./ipc-types.js";

// ---- DOM helpers ----------------------------------------------------------

/** The IDs of index.html always exist, so the result is not nullable. Name `null` for a node that may be missing. */
type DomQuery = <T extends HTMLElement | null = HTMLElement>(id: string) => T;
/** Assigned to `textContent`. */
type ElementText = string | number | null;

interface ElFn {
  <K extends keyof HTMLElementTagNameMap>(tag: K, text?: ElementText, cls?: string): HTMLElementTagNameMap[K];
}

type ButtonFn = (label: ElementText | undefined, action?: ((event: MouseEvent) => void) | null, cls?: string) => HTMLButtonElement;
type ChoiceOption = readonly [value: string, label: string];
type FieldValue = string | number | boolean | undefined;
type FieldControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

/** A label from `field()`. Its control is the last element. */
interface FieldLabel<C extends FieldControl = HTMLInputElement> extends HTMLLabelElement {
  readonly lastElementChild: C;
}

interface FieldOptions {
  rows?: number;
  type?: string;
  required?: boolean;
  placeholder?: string;
}

/** `choices` renders a select, `multiline` a textarea, anything else an input. */
interface FieldFn {
  (label: string, name: string, value: FieldValue, options: FieldOptions & { choices: readonly ChoiceOption[] }): FieldLabel<HTMLSelectElement>;
  (label: string, name: string, value: FieldValue, options: FieldOptions & { multiline: true }): FieldLabel<HTMLTextAreaElement>;
  (label: string, name: string, value?: FieldValue, options?: FieldOptions & { choices?: undefined; multiline?: undefined }): FieldLabel;
}

/** The dialog stays open when `submit` yields `false` or rejects. */
type ModalFn = (title: string, action: string, submit: (form: FormData) => unknown, fields?: Node[], description?: string) => void;

// ---- API payloads ---------------------------------------------------------

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
/** The caller names the payload it expects. Nothing checks it at runtime. */
type RequestFn = <T = unknown>(path: string, method?: HttpMethod, data?: object) => Promise<T>;

/** What `request` throws. Network failures have neither a code nor a status. */
interface RequestFailure extends Error {
  code?: string;
  status?: number;
}

interface Worktree {
  path: string;
  branch: string;
  /** The folder is gone. The chat then uses the project folder. */
  missing?: boolean;
}

/** A row of the chat list. A chat the current run has just created has only an ID, a title and a numeric `updatedAt`. */
interface SessionItem extends Pick<ThreadSummary, "id">,
  Partial<Pick<ThreadSummary, "title" | "runtime" | "archived" | "pinned" | "unread" | "tags" | "preview" | "attachmentCount" |
    "parentSessionId" | "parentSessionDeleted">> {
  updatedAt?: string | number;
  worktree?: Worktree;
}

interface SessionPage {
  items: SessionItem[];
  nextCursor?: string | null;
}

interface TimelineMessage {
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
interface OpenSession extends Pick<ThreadSummary, "id">,
  Partial<Pick<ThreadSummary, "title" | "projectId" | "runtime" | "parentSessionId" | "branchType" | "branchFromEventIndex">> {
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
interface SavedSession extends OpenSession {
  timeline: TimelineMessage[];
}

/** An edited chat. `continueSession` asks for a new model run. */
interface EditedSession extends OpenSession {
  continueSession?: boolean;
}

interface Project {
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
  error?: unknown;
}

/** How the last run of a chat ended. */
interface RunOutcome {
  status?: string | null;
  error?: unknown;
}

type SessionStatus = "" | "approval" | "running" | "error" | "done" | "unread";

interface ChatFilters {
  query: string;
  pinned?: boolean;
  unread?: boolean;
  archived?: boolean;
}

interface OpenSessionOptions {
  expectedProjectId?: string;
  fromRoute?: boolean;
  /** Drops the result when the caller has moved on. */
  isStale?: () => boolean;
  findQuery?: string;
}

/** Scroll position of a chat, relative to the first visible message. */
interface ReadingPosition {
  top: number;
  index: string | undefined;
  offset: number | undefined;
}

/** A control inside a keyed row. Summaries and links have no `disabled`. */
type RowControl = HTMLElement & { disabled?: boolean };

/** A recent palette choice, read back unchecked from local storage. */
type RecentEntry = { id?: unknown; label?: unknown } | null;

// ---- Module contract ------------------------------------------------------

interface SidebarDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon(name: string): SVGSVGElement;
  /** Redacts anything that looks like a credential. */
  displayText(value: unknown): string;
  state: SidebarState;
  /** `sendRequest`, with the open chat added to workspace and Git calls. */
  request: RequestFn;
  sendRequest: RequestFn;
  notice(message: string, severity?: "error" | "warning" | "info" | "success"): void;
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
    /** `request` with readable errors for the threads API. */
    api: RequestFn;
    picker(): void;
    manage(id: string, action?: "fork" | "archive" | "delete"): void;
    usage(id: string): void;
    markRead(id: string, unread?: boolean): Promise<void>;
    shown(): Promise<void> | undefined;
  };
  readonly workbench: {
    /** False when the user keeps an unsaved file open. */
    leaveEditor(): boolean;
    dismissOverlay(options?: { navigate?: boolean }): void;
    resize(): void;
  };
}

export function mountSidebar(deps: SidebarDeps) {
  const {
    displayText, $, icon, request, sendRequest, state, el, button, chatFind, detailControl,
    cycleDetailLevel, notice, cancelRouteRestore, updateRoute, restoreRoute, show, activeProject,
    pendingHandoff, vendorDrafts, composerKey, clearChatDrafts, focusComposer, resetCodeComposer,
    loadCommands, closeMentions, modal, field, browsePath, renderSources, refreshMemory,
    renderModel, reloadBoot, syncModalBackground, downloadSession, showUsage, trackDisclosure,
  } = deps;

  chatMenuAction(detailControl, cycleDetailLevel);

  let sessionPreviewNode: HTMLElement | undefined;
  let sessionPreviewAnchor: HTMLElement | undefined;

  function positionSessionPreview() {
    if (!sessionPreviewNode || !sessionPreviewAnchor?.isConnected) return;
    const rect = sessionPreviewAnchor.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.right + 10, window.innerWidth - sessionPreviewNode.offsetWidth - 8));
    const top = Math.max(8, Math.min(rect.top - 4, window.innerHeight - sessionPreviewNode.offsetHeight - 8));
    sessionPreviewNode.style.left = `${left}px`;
    sessionPreviewNode.style.top = `${top}px`;
  }

  function hideSessionPreview() {
    sessionPreviewNode?.remove();
    sessionPreviewNode = undefined;
    if (sessionPreviewAnchor?.isConnected) sessionPreviewAnchor.removeAttribute("aria-describedby");
    sessionPreviewAnchor = undefined;
  }

  function showSessionPreview(target: HTMLElement, item: SessionItem) {
    hideSessionPreview();
    const preview = item.preview;
    const text = preview?.lastMessage || preview?.firstPrompt;
    const meta: string[] = [];
    if (item.tags?.length) meta.push(...item.tags.map(displayText));
    if (item.attachmentCount) meta.push(`${item.attachmentCount} attachment${item.attachmentCount === 1 ? "" : "s"}`);
    if (deps.runFor(item.id)) meta.push("Running");
    if (!text && !meta.length) return;
    const card = el("div", undefined, "session-preview");
    card.id = "session-preview";
    card.setAttribute("role", "tooltip");
    card.append(el("strong", displayText(item.title || "New chat")));
    if (text && preview?.lastMessage && preview.lastRole) {
      card.append(el("small", preview.lastRole === "user" ? "You" : "Assistant", "session-preview-role"));
    }
    if (text) card.append(el("p", displayText(text)));
    if (meta.length) {
      const list = el("div", undefined, "session-preview-meta");
      list.append(...meta.map((label) => el("span", label)));
      card.append(list);
    }
    document.body.append(card);
    target.setAttribute("aria-describedby", "session-preview");
    sessionPreviewNode = card;
    sessionPreviewAnchor = target;
    positionSessionPreview();
  }

  window.addEventListener("scroll", (event) => {
    if (!sessionPreviewNode) return;
    if (sessionPreviewAnchor && event.target instanceof Node && event.target.contains?.(sessionPreviewAnchor)) {
      positionSessionPreview();
      return;
    }
    hideSessionPreview();
  }, true);

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hideSessionPreview();
  });

  // A re-render swaps the hovered row without a mouseleave, so also close once the pointer is elsewhere.
  document.addEventListener("mouseover", (event) => {
    if (!sessionPreviewAnchor || sessionPreviewAnchor === document.activeElement) return;
    if (!sessionPreviewAnchor.contains(event.target as Node | null)) hideSessionPreview();
  });

  // Restore the same control in a keyed row, even when sorting moved the row.
  function rowFocus(list: HTMLElement, attribute: string) {
    const active = document.activeElement;
    const row = active?.closest("[" + attribute + "]");
    if (!row || !list.contains(row)) return () => {};
    const id = row.getAttribute(attribute)!;
    const controls = "button, summary, input, select, a[href]";
    const index = [...row.querySelectorAll(controls)].indexOf(active!);
    return () => {
      const next = list.querySelector<RowControl>("[" + attribute + '="' + CSS.escape(id) + '"]');
      const target = index < 0 ? next : next?.querySelectorAll<RowControl>(controls)[index];
      if (!target || target.disabled) return;
      const menu = target.closest("details");
      if (menu && target.tagName !== "SUMMARY") menu.open = true;
      target.focus({ preventScroll: true });
    };
  }

  function runFailed(outcome: RunOutcome | undefined) {
    return outcome?.error || ["Run failed", "Run interrupted", "Cancelled"].includes(outcome?.status!);
  }

  function sessionStatus(item: SessionItem): SessionStatus {
    const running = deps.runFor(item.id);
    if (running?.pendingApprovals) return "approval";
    if (running) return "running";
    const outcome = deps.outcomes.get(item.id);
    if (runFailed(outcome)) return "error";
    if (!item.unread) return "";
    return outcome?.status === "Completed" ? "done" : "unread";
  }

  function updateBeacon() {
    const approval = Number($("approval-count").textContent) || [...deps.runs.values()].some(view => view.pendingApprovals);
    const failed = deps.currentView.error || [...deps.runs.values()].some(view => view.error) || [...deps.outcomes.values()].some(runFailed);
    const running = deps.runs.size || Number($("run-count").textContent);
    shell.querySelector<HTMLElement>(".titlebar")!.dataset.beacon = approval ? "approval" : failed ? "error" : running ? "running" : "idle";
  }

  function renderSessions() {
    const scrollTop = $("sessions").scrollTop;
    const focused = document.activeElement;
    const hadFocus = $("sessions").contains(focused);
    const focusedGroup = focused?.closest<HTMLElement>(".session-group")?.dataset.group;
    const restore = rowFocus($("sessions"), "data-session-id");
    const previewId = sessionPreviewAnchor?.closest<HTMLElement>(".session-row")?.dataset.sessionId;
    hideSessionPreview();
    const { query, pinned, unread, archived } = chatFilters();
    // Give immediate feedback while the server searches beyond the first page.
    const words = query.toLowerCase().split(/\s+/);
    const items = state.sessions.filter(item => {
      if ((pinned && !item.pinned) || (unread && !item.unread) || archived !== Boolean(item.archived)) return false;
      if (sidebarMatches) return sidebarMatches.has(item.id);
      const text = [item.title, item.id, ...(item.tags ?? []), item.preview?.firstPrompt, item.preview?.lastMessage].join(" ").toLowerCase();
      return words.every(word => text.includes(word));
    });
    const groups = new Map(["Needs you", "Running", "Unread", "Pinned", "Today", "Yesterday", "Earlier", "Archived"]
      .map((name): [string, HTMLDivElement[]] => [name, []]));
    const now = Date.now();
    const day = new Date(now);
    const today = day.setHours(0, 0, 0, 0);
    const yesterday = day.setDate(day.getDate() - 1);
    for (const item of items) {
      const status = sessionStatus(item);
      const updated = Date.parse(item.updatedAt as string);
      const name = archived ? "Archived" : status === "approval" ? "Needs you" : status === "running" ? "Running"
        : item.unread ? "Unread" : item.pinned ? "Pinned" : updated >= today ? "Today" : updated >= yesterday ? "Yesterday" : "Earlier";
      const row = el("div", undefined, "session-row");
      row.dataset.sessionId = item.id;
      const open = button("", () => {
        rememberSearch();
        void openSession(item.id);
      }, "session");
      const minutes = Math.max(0, Math.floor((now - updated) / 60000));
      const time = el("small", !Number.isFinite(updated) ? "—" : minutes < 1 ? "now" : minutes < 60 ? minutes + "m" : minutes < 1440 ?
        Math.floor(minutes / 60) + "h" : Math.floor(minutes / 1440) + "d");
      if (Number.isFinite(updated)) time.title = new Date(updated).toLocaleString();
      const run = deps.runFor(item.id);
      const count = run && deps.helpersOf(run).length;
      const workers = count ? count + (count === 1 ? " helper" : " helpers") : "";
      if (workers) {
        time.className = "session-helpers";
        time.textContent = workers;
      }
      const title = el("span", displayText(item.title || "New chat"));
      if (item.worktree) {
        const badge = el("strong", undefined, "worktree-badge");
        worktreeBadge(badge, item.worktree);
        title.append(badge);
      }
      open.append(title, time);
      if (item.pinned) open.prepend(icon("pin"));
      if (status) {
        row.dataset.status = status;
        const label = { approval: "Approval needed", running: "Running", unread: "Unread", error: "Run failed or stopped", done: "Completed · Unread" };
        open.setAttribute("aria-label", [label[status], workers, displayText(item.title || "New chat")].filter(Boolean).join(" · "));
      }
      if (status === "unread") row.classList.add("unread");
      if (state.session?.id === item.id) row.setAttribute("aria-current", "true");
      if (item.parentSessionId) open.prepend(icon("fork"));
      open.addEventListener("mouseenter", () => showSessionPreview(open, item));
      open.addEventListener("mouseleave", hideSessionPreview);
      open.addEventListener("focus", () => showSessionPreview(open, item));
      open.addEventListener("blur", hideSessionPreview);
      open.disabled = deps.navigationLocked();
      if (status === "approval") row.classList.add("awaiting");
      if (status === "approval" || status === "running") row.classList.add("running");
      row.append(open, sessionMenu(item));
      groups.get(name)!.push(row);
    }
    const previous = new Map([...$("sessions").querySelectorAll<HTMLDetailsElement>(".session-group")]
      .map((group): [string | undefined, HTMLDetailsElement] => [group.dataset.group, group]));
    const sections: HTMLDetailsElement[] = [];
    for (const [name, rows] of groups) {
      if (!rows.length) continue;
      const group = el("details", undefined, "session-group");
      group.dataset.group = name;
      group.open = Boolean(query || pinned || unread || archived || name === "Needs you" || name === "Running"
        || (previous.get(name)?.open ?? name !== "Earlier"));
      group.toggleAttribute("data-expanded", Boolean(previous.get(name)?.hasAttribute("data-expanded")));
      const heading = el("summary", name);
      heading.append(el("small", rows.length));
      group.append(heading, ...rows);
      if (name === "Unread" && rows.length > 5 && !query && !unread && !previous.get(name)?.hasAttribute("data-expanded")) {
        const extra = rows.slice(5);
        for (const row of extra) row.hidden = true;
        const more = button("+" + extra.length + " more", () => {
          group.setAttribute("data-expanded", "");
          for (const row of extra) row.hidden = false;
          more.remove();
          extra[0].querySelector<HTMLElement>(".session")!.focus();
        }, "quiet-button show-all");
        group.append(more);
      }
      sections.push(group);
    }
    $("sessions").replaceChildren(...sections);
    updateBeacon();
    if (state.moreThreads) $("sessions").append(button("Browse all chats…", deps.threads.picker, "quiet-button"));
    if (!items.length) $("sessions").append(el("p", query || pinned || unread || archived ? "No matching chats." : "No conversations yet.", "muted"));
    const selected = state.sessions.find(item => item.id === state.session?.id) ?? state.session;
    if (selected) renderChatMenu($("chat-actions").querySelector<HTMLElement>(".action-menu")!, selected, true);
    deps.syncSessionControls(state.busy || state.operation, deps.navigationLocked());
    restore();
    if (hadFocus && document.activeElement === document.body) {
      const group = sections.find(section => section.dataset.group === focusedGroup);
      const more = focused!.matches(".show-all") && group?.querySelector<HTMLElement>(".show-all");
      (more || group?.querySelector<HTMLElement>("summary") || $<HTMLElement>("sessions")).focus({ preventScroll: true });
    }
    $("sessions").scrollTop = scrollTop;
    // Background refreshes keep an open preview, and restoring focus must not reopen a dismissed one.
    hideSessionPreview();
    const previewed = (previewId && items.find(item => item.id === previewId)) as SessionItem | undefined;
    const anchor = previewed && $("sessions").querySelector<HTMLElement>(`[data-session-id="${CSS.escape(previewId!)}"] .session`);
    if (anchor?.getClientRects().length) showSessionPreview(anchor, previewed!);
  }

  function sessionMenu(item: SessionItem) {
    const menu = el("details", undefined, "session-menu");
    const summary = el("summary", undefined, "kebab");
    summary.title = "Chat options";
    summary.setAttribute("aria-label", `Options for ${displayText(item.title || "New chat")}`);
    summary.append(icon("kebab"));
    const body = el("div", undefined, "action-menu");
    const place = () => {
      // The chat list scrolls, so anchor the open menu to the viewport instead of the row.
      if (!menu.open) {
        body.style.position = "";
        body.style.inset = "";
        return;
      }
      const rect = summary.getBoundingClientRect();
      body.style.position = "fixed";
      body.style.top = `${rect.bottom + 4}px`;
      body.style.right = "auto";
      body.style.left = `${Math.max(8, Math.min(rect.right - body.offsetWidth, window.innerWidth - body.offsetWidth - 8))}px`;
      if (rect.bottom + body.offsetHeight + 8 > window.innerHeight) {
        body.style.top = `${Math.max(8, rect.top - body.offsetHeight - 4)}px`;
      }
    };
    summary.addEventListener("click", () => {
      for (const other of document.querySelectorAll<HTMLDetailsElement>("details.session-menu[open], details.artifact-menu[open]")) {
        if (other !== menu) other.open = false;
      }
      requestAnimationFrame(place);
    });
    renderChatMenu(body, item);
    menu.append(summary, body);
    menu.addEventListener("toggle", place);
    trackDisclosure(menu);
    return menu;
  }

  function chatMenuAction(control: HTMLButtonElement, action: () => unknown) {
    control.onclick = () => {
      const menu = control.closest("details")!;
      menu.open = false;
      menu.querySelector("summary")!.focus({ preventScroll: true });
      action();
    };
  }

  function renderChatMenu(body: HTMLElement, item: SessionItem, header = false) {
    const focused = body.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const entries: HTMLButtonElement[] = [];
    function add(id: string, label: string, action: () => unknown, symbol: string, runSafe = false, hint = "") {
      const control = (header && body.querySelector<HTMLButtonElement>("#" + id)) || button(label);
      if (!control.querySelector("svg")) control.prepend(icon(symbol));
      if (hint) control.title = hint;
      control.dataset.chatAction = id;
      control.dataset.sessionControl = "";
      if (runSafe) control.dataset.runSafe = "";
      if (id === "delete") {
        control.dataset.deleteChat = item.id;
        control.classList.add("danger");
      }
      chatMenuAction(control, action);
      entries.push(control);
    }
    add("rename", "Rename chat", () => renameSession(item), "edit", true);
    add("thread-manage", "Chat details", () => deps.threads.manage(item.id), "chat", true, "Tags, usage and chat actions");
    // Applies to every chat, so it is no chat action and only in the header.
    if (header) entries.push(detailControl);
    add("usage-open", "View usage", () => item.id === state.session?.id ? showUsage() : deps.threads.usage(item.id), "usage", true);
    add("pin-chat", item.pinned ? "Unpin chat" : "Pin chat", async () => {
      try {
        await deps.threads.api("/api/threads/" + encodeURIComponent(item.id), "PATCH", { pinned: !item.pinned });
        await refreshSessions();
      } catch (error) { notice((error as RequestFailure).message); }
    }, "pin");
    add("read-chat", item.unread ? "Mark read" : "Mark unread", () =>
      deps.threads.markRead(item.id, !item.unread).catch(error => notice((error as RequestFailure).message)), "check");
    if ((item.runtime ?? state.session?.runtime) === "penguin") add("fork-chat", "Fork chat", () => deps.threads.manage(item.id, "fork"), "fork");
    add("export", "Export Markdown", () => downloadSession(item.id), "download", true);
    if (state.boot?.capabilities?.openWorkspaceFolder) {
      add("workspace-folder", "Open workspace folder", () => openWorkspaceFolder(item.id), "folder");
    }
    add("archive-chat", item.archived ? "Restore chat" : "Archive chat", () => deps.threads.manage(item.id, "archive"), "archive");
    if (item.worktree && !item.worktree.missing) {
      add("remove-worktree", "Remove worktree…", () => removeWorktree(item), "fork");
    }
    add("delete", "Delete chat", () => deps.threads.manage(item.id, "delete"), "trash");
    body.replaceChildren(...entries);
    if (focused) entries.find(control => control === focused ||
      (focused.dataset.chatAction && control.dataset.chatAction === focused.dataset.chatAction))?.focus({ preventScroll: true });
  }

  function renameSession(item: SessionItem) {
    const name = field("Chat name", "title", item.title === "New chat" ? "" : displayText(item.title), { required: true, placeholder: "New chat" });
    name.lastElementChild.maxLength = 100;
    modal("Rename chat", "Save name", async (form) => {
      const title = (form.get("title") as string).trim();
      await request(`/api/sessions/${item.id}`, "PATCH", { title });
      item.title = title;
      if (state.session?.id === item.id) {
        state.session.title = title;
        state.session.renamed = true;
        updateRoute();
      }
      renderSessions();
    }, [name]);
  }

  async function openWorkspaceFolder(id: string) {
    try { await request(`/api/sessions/${id}/open-workspace`, "POST", {}); }
    catch (error) { notice((error as RequestFailure).message); }
  }

  function recentItems(key: string): unknown[] {
    try {
      const items: unknown = JSON.parse(localStorage.getItem(key)!);
      if (Array.isArray(items)) return items.slice(0, 8);
    } catch { /* Local history is optional. */ }
    return [];
  }

  function saveRecent(key: string, items: unknown[]) {
    try { localStorage.setItem(key, JSON.stringify(items.slice(0, 8))); } catch { /* Private window. */ }
  }

  // Chat recents persist only the id and title, and disappear once the chat is gone.
  function cleanPaletteRecents(key: string, sessions: SessionItem[]) {
    const stored = recentItems(key) as RecentEntry[];
    const chatIds = new Set(sessions.map(item => item.id));
    let changed = false;
    const cleaned: RecentEntry[] = [];
    for (const entry of stored) {
      const id = typeof entry?.id === "string" ? entry.id : "";
      if (!id.startsWith("chat:")) {
        cleaned.push(entry);
        continue;
      }
      const label = typeof entry?.label === "string" ? entry.label : "";
      const valid = chatIds.has(id.slice(5)) && label && Object.keys(entry!).every(name => name === "id" || name === "label");
      if (!valid) changed = true;
      if (!chatIds.has(id.slice(5)) || !label) continue;
      cleaned.push(valid ? entry : { id, label });
    }
    if (changed) saveRecent(key, cleaned);
    return cleaned;
  }

  const filterButtons = [...$("chat-filters").querySelectorAll<HTMLButtonElement>("[data-filter]")];
  function chatFilters(): ChatFilters {
    const filters: ChatFilters = { query: $<HTMLInputElement>("search").value.trim() };
    for (const control of filterButtons) filters[control.dataset.filter as "pinned" | "unread" | "archived"] = control.ariaPressed === "true";
    return filters;
  }

  function rememberSearch(save = true) {
    const key = "penguin-search:" + activeProject()?.id;
    const query = $<HTMLInputElement>("search").value.trim();
    const items = recentItems(key).filter(item => typeof item === "string");
    if (save && query && displayText(query) === query && items[0] !== query) {
      const next = [query, ...items.filter(item => item !== query)].slice(0, 8);
      saveRecent(key, next);
      items.splice(0, items.length, ...next);
    }
    $("recent-searches").replaceChildren(...items.map(item => new Option(item, item)));
  }

  let sidebarRequest = 0, sidebarTimer: ReturnType<typeof setTimeout> | undefined, sidebarMatches: Set<string> | null | undefined;

  let baseSessions: SessionItem[] = [];

  function searchSidebar(delay = 150) {
    clearTimeout(sidebarTimer);
    sidebarRequest++;
    sidebarMatches = null;
    state.sessions = baseSessions;
    renderSessions();
    sidebarTimer = setTimeout(() => refreshSessions(true).catch(error => notice((error as RequestFailure).message)), delay);
  }

  async function refreshSessions(searchOnly = false) {
    clearTimeout(sidebarTimer);
    const generation = ++sidebarRequest;
    const id = activeProject()?.id;
    const { query, pinned, unread, archived } = chatFilters();
    const params = new URLSearchParams({ limit: 100, projectId: id } as unknown as Record<string, string>);
    const all = "/api/threads?" + params;
    if (query) params.set("query", query);
    if (pinned) params.set("pinned", "true");
    if (unread) params.set("unread", "true");
    if (archived) params.set("archived", "only");
    const filtered = query || pinned || unread || archived;
    let page: SessionPage, base: SessionPage | null;
    try {
      [page, base] = await Promise.all([
        id ? deps.threads.api<SessionPage>("/api/threads?" + params) : { items: [] },
        id && filtered && !searchOnly ? deps.threads.api<SessionPage>(all) : null,
      ]);
    } catch (error) {
      if (generation !== sidebarRequest) return;
      throw error;
    }
    if (generation !== sidebarRequest || id !== activeProject()?.id) return;
    if (!filtered || base) baseSessions = (base ?? page).items;
    sidebarMatches = filtered ? new Set(page.items.map(item => item.id)) : null;
    // Preserve the unfiltered context for branch links, mentions and read updates.
    state.sessions = filtered ? [...page.items, ...baseSessions.filter(item => !sidebarMatches!.has(item.id))] : baseSessions;
    deps.sessionsLoaded = true;
    if (id) cleanPaletteRecents("penguin-palette:" + id, state.sessions);
    deps.refreshCommandPalette();
    state.moreThreads = Boolean(page.nextCursor);
    renderSessions();
    renderBranchOrigin();
  }

  function renderBranchOrigin() {
    const origin = $("branch-origin");
    const session = state.session;
    origin.hidden = !session?.parentSessionId;
    origin.replaceChildren();
    if (origin.hidden) return;
    const label = { fork: "Forked from", edit: "Edited from", regenerate: "Regenerated from" }[session!.branchType!];
    origin.append(el("span", label ?? "Branched from"));
    const parent = state.sessions.find(({ id }) => id === session!.parentSessionId);
    if (parent) {
      const link = button(displayText(parent.title || "Untitled chat"), () => openSession(parent.id, session!.branchFromEventIndex), "quiet-button");
      link.title = "Open the source message";
      link.disabled = state.busy;
      origin.append(link);
    } else {
      const detached = state.sessions.find(item => item.id === session!.id)?.parentSessionDeleted;
      origin.append(el("span", detached ? "a deleted chat" : "a chat outside the current list"));
    }
    if (["edit", "regenerate"].includes(session!.branchType!) && ["user", "tool"].includes(session!.messages?.at(-1)?.role!)) {
      const resume = button("Generate reply", () => deps.runChat("", true), "quiet-button");
      resume.id = "resume-branch";
      resume.hidden = state.busy;
      origin.append(resume);
    }
  }

  // Keep a bounded set of reading positions, never whole offscreen chat trees.
  const readingPositions = new Map<string, ReadingPosition>();
  function renderChat() {
    const scroll = $("scroll");
    const oldId = deps.currentView.sessionId;
    if (oldId && scroll.clientHeight) {
      readingPositions.delete(oldId);
      if (!deps.followingChat(scroll)) {
        const top = scroll.getBoundingClientRect().top;
        const anchor = [...deps.currentView.messages.querySelectorAll<HTMLElement>("[data-event-index]")]
          .find(node => node.getBoundingClientRect().bottom > top);
        readingPositions.set(oldId, { top: scroll.scrollTop, index: anchor?.dataset.eventIndex,
          offset: anchor && anchor.getBoundingClientRect().top - top });
        if (readingPositions.size > 100) readingPositions.delete(readingPositions.keys().next().value!);
      }
    }
    deps.mountConversation(state.session);
    deps.syncControls();
    renderBranchOrigin();
    renderSessions();
    renderSources();
    renderModel();
    show("chat", { cancelRestore: false });
    const saved = readingPositions.get(state.session?.id!);
    const anchor = saved?.index && deps.responseNode(saved.index);
    scroll.scrollTop = anchor ? scroll.scrollTop + anchor.getBoundingClientRect().top -
      scroll.getBoundingClientRect().top - saved.offset! : saved?.top ?? scroll.scrollHeight;
    deps.syncJump();
  }

  function selectSession(session: OpenSession) {
    if (state.session?.id !== session.id) {
      state.permission = session.settings?.permissionPreset;
      state.permissionConfirmedFullAccess = false;
      const prompt = $<HTMLTextAreaElement>("prompt");
      if (prompt.value) state.drafts.set(composerKey(), prompt.value);
      else state.drafts.delete(composerKey());
      prompt.value = state.drafts.get(session.id) ?? "";
      state.drafts.delete(session.id);
    }
    closeMentions();
    resetCodeComposer();
    state.session = session;
    if (pendingHandoff()) state.catalog = pendingHandoff()!.catalog;
    renderChat();
    void loadCommands();
    deps.updateCommandHint();
    deps.syncDraft();
  }

  function revealChatEvent(eventIndex: number | undefined, findQuery: string | undefined) {
    if (!Number.isInteger(eventIndex)) return;
    const message = deps.responseNode(eventIndex!);
    message?.focus({ preventScroll: true });
    message?.scrollIntoView({ block: "center" });
    if (findQuery) {
      message?.animate([{ backgroundColor: "var(--accent-surface)" }, { backgroundColor: "transparent" }], 1400);
      chatFind.open(findQuery, message);
    }
  }

  async function openSession(id: string, eventIndex?: number,
    { expectedProjectId, fromRoute = false, isStale, findQuery }: OpenSessionOptions = {}): Promise<OpenSession | null> {
    if (id !== state.session?.id && !deps.workbench.leaveEditor()) return null;
    if (!fromRoute) cancelRouteRestore();
    if (deps.navigationLocked() || (deps.currentView.running && id === state.session?.id)) {
      if (id === state.session?.id) {
        show("chat", { cancelRestore: !fromRoute });
        if (findQuery) revealChatEvent(eventIndex, findQuery);
      }
      return null;
    }
    const generation = ++state.tracking;
    const alreadyVisible = state.view === "chat";
    try {
      const session = deps.runFor(id)?.session ?? await request<SavedSession>(`/api/sessions/${id}`);
      if (generation !== state.tracking || isStale?.()) return null;
      if (expectedProjectId && session.projectId && session.projectId !== expectedProjectId) {
        notice("That chat belongs to another project.");
        return null;
      }
      if (!fromRoute) deps.workbench.dismissOverlay({ navigate: false });
      selectSession(session);
      if (alreadyVisible) await deps.threads.shown();
      if (generation !== state.tracking || isStale?.()) return null;
      revealChatEvent(eventIndex, findQuery);
      return session;
    } catch (error) { notice((error as RequestFailure).message); return null; }
  }

  function messagePreview(item: TimelineMessage) {
    const author = item.role === "user" ? "You" : "Assistant";
    const text = item.content?.trim() || item.attachments?.map(file => file.name).join(", ") || "Attachment";
    return author + " · " + displayText(text).replace(/\s+/g, " ").slice(0, 90);
  }

  function revertMessage(sessionId: string, eventIndex: number) {
    const timeline = state.session!.timeline ?? deps.timelineFallback(state.session!.events);
    const choices = timeline.filter(item => item.role === "user" && !item.background && item.actions?.includes("edit"))
      .map((item): ChoiceOption => [String(item.eventIndex), messagePreview(item)]);
    const fields: HTMLElement[] = [field("Hide starting at", "eventIndex", String(eventIndex), { choices })];
    const draft = $<HTMLTextAreaElement>("prompt").value;
    if (draft) fields.push(field("Replace my existing draft with the reverted prompt", "replace", false, { type: "checkbox" }));
    modal("Revert chat?", "Revert messages", async form => {
      if (state.busy || state.session?.id !== sessionId) throw new Error("Reopen the message in its chat.");
      const { prompt } = await deps.threads.api<{ prompt: string }>("/api/threads/" + encodeURIComponent(sessionId) + "/revert", "POST",
        { eventIndex: Number(form.get("eventIndex")) });
      await openSession(sessionId);
      if (state.session?.id === sessionId && $<HTMLTextAreaElement>("prompt").value === draft && (!draft || form.has("replace"))) {
        $<HTMLTextAreaElement>("prompt").value = displayText(prompt);
        $("prompt").dispatchEvent(new Event("input"));
      }
      await refreshSessions();
    }, fields, "Hide this message and all later messages. Workspace files stay unchanged. Use /redo before sending another message to restore a turn.");
  }

  function editMessage(sessionId: string, eventIndex: number, content: string) {
    const article = deps.responseNode(eventIndex)!;
    const existing = $<HTMLElement | null>("editing-message");
    if (existing) {
      existing.querySelector("textarea")!.focus();
      return;
    }
    const timeline = state.session!.timeline ?? deps.timelineFallback(state.session!.events);
    const later = timeline.filter(item => item.eventIndex > eventIndex && ["user", "assistant"].includes(item.role)).length;
    const form = el("form", undefined, "inline-edit");
    form.id = "editing-message";
    const body = field("Edit message", "content", content, { multiline: true, rows: 5, required: true });
    const input = body.lastElementChild;
    input.maxLength = $<HTMLTextAreaElement>("prompt").maxLength;
    const warning = later ? later + " later " + (later === 1 ? "message will" : "messages will") + " be replaced. Fork as a branch to keep them." : "";
    const actions = el("div", undefined, "row-actions");
    const error = el("small");
    error.role = "alert";
    const cancel = () => {
      form.remove();
      delete article.dataset.editing;
      deps.syncDraft();
      article.querySelector<HTMLElement>('[data-message-action="edit"]')!.focus();
    };
    actions.append(button("Cancel", cancel));
    if (later) {
      const fork = button("Fork and send", null);
      fork.type = "submit";
      fork.value = "fork";
      actions.append(fork);
    }
    const send = button("Send edited message", null, "primary");
    send.type = "submit";
    actions.append(send);
    const description = el("small", [warning, "Sending starts a new model run."].filter(Boolean).join(" "));
    form.append(body, description, error, actions);
    form.onkeydown = event => {
      if (event.key === "Escape" && !input.disabled) { event.preventDefault(); cancel(); }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (!input.value.trim() || input.disabled) return;
      for (const control of form.elements as Iterable<HTMLButtonElement | HTMLTextAreaElement>) control.disabled = true;
      try {
        await saveEditedMessage(sessionId, eventIndex, input.value, (event.submitter as HTMLButtonElement | null)?.value === "fork", form);
      } catch (failure) {
        error.textContent = (failure as Error).message;
        if (form.dataset.branchId) {
          actions.querySelector('[value="fork"]')?.remove();
          description.textContent = "Branch created. Retrying will send the edit in that branch.";
          send.textContent = "Retry in branch";
        }
        for (const control of form.elements as Iterable<HTMLButtonElement | HTMLTextAreaElement>) control.disabled = false;
        input.focus();
      }
    };
    article.append(form);
    article.dataset.editing = "";
    deps.syncDraft();
    input.focus();
  }

  async function saveEditedMessage(sessionId: string, eventIndex: number, content: string, fork: boolean, form: HTMLFormElement) {
    if (state.busy || state.session?.id !== sessionId) throw new Error("Reopen the message in its conversation.");
    state.tracking++;
    state.busy = true;
    deps.syncControls();
    $("run-status").textContent = "Saving edited message…";
    let updated: EditedSession;
    try {
      if (fork && !form.dataset.branchId) {
        // The thread fork is verbatim. The session fork would summarize the prefix.
        const { thread } = await deps.threads.api<{ thread: { id: string } }>("/api/threads/" + encodeURIComponent(sessionId) + "/fork", "POST", { eventIndex });
        form.dataset.branchId = thread.id;
      }
      if (form.dataset.branchId) {
        sessionId = form.dataset.branchId;
        const branch = await request<SavedSession>("/api/sessions/" + sessionId);
        const last = branch.timeline.at(-1);
        if (last?.role !== "user") throw new Error("Open the new branch to edit this message.");
        eventIndex = last.eventIndex;
      }
      updated = await request<EditedSession>("/api/sessions/" + sessionId + "/edit", "POST", { eventIndex, content });
      selectSession(updated);
      await refreshSessions().catch((error) => notice((error as RequestFailure).message));
    } finally {
      $("run-status").textContent = "";
      state.busy = false;
      deps.syncControls();
    }
    if (state.session?.id === updated.id) {
      if (updated.continueSession) void deps.runChat("", true);
      else focusComposer();
    }
  }

  function worktreeBadge(node: HTMLElement, tree: Worktree | false | null | undefined) {
    node.hidden = !tree;
    if (!tree) return;
    node.classList.toggle("missing", Boolean(tree.missing));
    node.title = tree.missing ? "Worktree missing. Using the project folder instead of " + tree.path : tree.path;
    node.replaceChildren(icon("fork"), (tree.missing ? "Missing · " : "") + tree.branch);
  }

  function worktreeMessage(error: RequestFailure) {
    switch ((error as RequestFailure).code) {
      case "not_trusted": return "Trust this project to create a worktree.";
      case "not_a_git_repository":
      case "not_git_repository": return "This project is not a Git repository.";
      case "worktree_limit": return "This project already has eight worktrees. Remove one before creating another.";
      case "worktree_failed": return "Git could not create the worktree. " + (error as RequestFailure).message;
      default: return (error as RequestFailure).message;
    }
  }

  async function prepareWorktree() {
    const projectId = activeProject()?.id;
    if (!projectId || deps.navigationLocked()) return;
    const status = el("p", "Checking the project branch…", "muted");
    modal("New chat in worktree", "Create chat", async () => {
      if (activeProject()?.id !== projectId) throw new Error("The project changed. Start again.");
      await newChat(true, true);
    }, [status]);
    $<HTMLButtonElement>("confirm").disabled = true;
    try {
      // The base always comes from the main checkout, even inside another worktree.
      const git = await sendRequest<GitStatusResponse>("/api/git/status?" + new URLSearchParams({ projectId }));
      if (!status.isConnected || !$<HTMLDialogElement>("dialog").open) return;
      if (!git.repository) status.textContent = "This project is not a Git repository.";
      else if (!git.branch?.oid) status.textContent = "Make the first commit in this project before creating a worktree.";
      else {
        status.textContent = "Start from " + (git.branch.head || git.branch.oid.slice(0, 12)) +
          " in a separate folder. Uncommitted changes stay in the project folder.";
        $<HTMLButtonElement>("confirm").disabled = false;
      }
    } catch (error) { status.textContent = worktreeMessage(error as RequestFailure); }
  }

  async function refreshChatWorkspace(id: string) {
    if (state.session?.id === id) {
      const session = await request<SavedSession>("/api/sessions/" + encodeURIComponent(id));
      if (state.session?.id === id) {
        state.session.worktree = session.worktree;
        state.session.workspaceFolder = session.workspaceFolder;
        deps.syncControls();
      }
    }
    await refreshSessions();
  }

  function removeWorktree(item: SessionItem, dirtyMessage?: string) {
    const force = dirtyMessage !== undefined;
    const { path, branch } = item.worktree!;
    modal(force ? "Permanently delete worktree contents?" : "Remove worktree?",
      force ? "Discard changes and remove worktree" : "Remove worktree", async () => {
        try {
          await request("/api/sessions/" + encodeURIComponent(item.id) + "/worktree/remove", "POST", force ? { force: true } : {});
        } catch (error) {
          if (force || (error as RequestFailure).status !== 409 || (error as RequestFailure).code !== "worktree_dirty") throw error;
          if ($<HTMLDialogElement>("dialog").open) removeWorktree(item, (error as RequestFailure).message);
          return false;
        }
        await refreshChatWorkspace(item.id).catch(error => notice((error as RequestFailure).message));
      }, [el("code", path)], (force ? dirtyMessage + " " : "Delete this folder. ") + "The branch " + branch + " stays. This chat will use the project folder.");
    if (force) $("confirm").classList.add("thread-delete");
  }

  async function newChat(create = false, worktree = false) {
    if (!deps.workbench.leaveEditor()) return;
    const projectId = activeProject()?.id;
    if (deps.navigationLocked() || !projectId) return;
    deps.workbench.dismissOverlay();
    cancelRouteRestore();
    if (create || deps.currentView.running) {
      const generation = ++state.tracking;
      try {
        const session = await request<OpenSession>("/api/sessions", "POST", { projectId, title: "New chat", ...(worktree ? { worktree } : {}) });
        if (generation !== state.tracking) return;
        selectSession({ ...session, title: "New chat", events: [], settings: {} });
        await refreshSessions();
        if (state.session?.id !== session.id) return;
      } catch (error) {
        if (worktree) throw new Error(worktreeMessage(error as RequestFailure));
        notice((error as RequestFailure).message);
        return;
      }
    } else resetChat();
    focusComposer();
  }

  function resetChat(previousKey = composerKey()) {
    if (!deps.restoringRoute) cancelRouteRestore();
    const openingFreshChat = previousKey === composerKey() && !state.session?.id;
    if (openingFreshChat) {
      state.draftModel = null;
      clearChatDrafts(previousKey);
      deps.effort.drafts.delete(previousKey);
      for (const { id } of state.runtimes) vendorDrafts.delete(id + ":" + previousKey + ":0");
    } else if ($<HTMLTextAreaElement>("prompt").value) {
      state.drafts.set(previousKey, $<HTMLTextAreaElement>("prompt").value);
    }
    state.tracking++;
    closeMentions();
    resetCodeComposer();
    state.session = null;
    state.permission = undefined;
    state.permissionConfirmedFullAccess = false;
    deps.renderPermission();
    state.liveModel = null;
    $<HTMLTextAreaElement>("prompt").value = state.drafts.get(composerKey()) ?? "";
    state.drafts.delete(composerKey());
    $("run-status").textContent = "";
    renderChat();
    deps.closeSlash();
    void loadCommands();
    deps.updateCommandHint();
    deps.syncControls();
  }

  async function changeProject(path?: string | null, method?: HttpMethod, data?: object, { fromRestore = false } = {}) {
    if (deps.navigationLocked() || !state.boot?.native || !deps.workbench.leaveEditor()) return;
    if (!fromRestore) {
      cancelRouteRestore();
      deps.routeSaveHold = true;
    }
    state.tracking++;
    state.operation = true;
    deps.syncControls();
    let changed = false;
    let result: unknown;
    try {
      if (path) result = await request(path, method, data);
      const previous = activeProject()?.id;
      const previousDraft = composerKey();
      await reloadBoot();
      if (activeProject()?.id !== previous) {
        changed = true;
        state.sessions = baseSessions = [];
        deps.sessionsLoaded = false;
        sidebarMatches = null;
        $<HTMLInputElement>("search").value = "";
        for (const control of filterButtons) control.ariaPressed = "false";
        state.agents.clear();
        state.agentHistory = [];
        $("mcp-result").replaceChildren();
        $("memory-count").textContent = "";
        $("memory-directory").textContent = "";
        $("memory-files").replaceChildren();
        resetChat(previousDraft);
        await Promise.all([refreshSessions(), refreshMemory()]);
      }
    } catch (error) {
      if (!fromRestore) deps.routeSaveHold = false;
      throw error;
    } finally {
      $<HTMLDetailsElement>("project-picker").open = false;
      state.operation = false;
      deps.syncControls();
    }
    if (fromRestore) return;
    if (!changed) {
      deps.routeSaveHold = false;
      updateRoute();
      return result;
    }
    const saved = state.boot?.viewState;
    if (saved?.view && saved.projectId === activeProject()?.id) {
      // restoreRoute holds saves synchronously before its first await.
      deps.routeSaveHold = false;
      await restoreRoute(saved);
    } else {
      deps.routeSaveHold = false;
      updateRoute();
    }
    return result;
  }

  function projectEditor(project?: Project) {
    const name = field("Project name", "name", project?.name, { required: true });
    name.lastElementChild.maxLength = 80;
    const fields: HTMLElement[] = [name];
    if (!project) {
      const workspace = field("Working folder (optional)", "workspace", "", { placeholder: "Use the desktop working folder" });
      fields.push(workspace, ...browsePath(workspace.lastElementChild, [["folder", "Choose folder…"]]));
    }
    modal(project ? "Rename project" : "New project", project ? "Save name" : "Create project", (form) =>
      changeProject(project ? `/api/projects/${project.id}` : "/api/projects", project ? "PATCH" : "POST", Object.fromEntries(form)), fields);
  }

  function renderProjects(projects: Project[]) {
    const restore = rowFocus($("projects"), "data-project");
    $("projects").replaceChildren(...projects.map((project) => {
      const item = button(project.name, async () => {
        try {
          if (!project.active) await changeProject("/api/projects/active", "PUT", { id: project.id });
        } catch (error) { notice((error as RequestFailure).message); }
        finally {
          $<HTMLDetailsElement>("project-picker").open = false;
          $("workspace").focus();
        }
      }, "quiet-button project-option");
      if (project.workspace) {
        item.title = project.workspace;
        item.append(el("small", project.workspace));
      }
      item.dataset.project = project.id;
      item.append(el("small", "", "project-running"));
      if (project.active) item.setAttribute("aria-current", "true");
      return item;
    }));
    restore();
  }

  $("breadcrumb-project").onclick = event => {
    event.stopPropagation();
    if (shell.dataset.sidebar !== "expanded") openSidebar(event);
    $<HTMLDetailsElement>("project-shelf").open = true;
    $<HTMLDetailsElement>("project-picker").open = true;
    $("workspace").focus();
  };

  const shell = $("sidebar").closest<HTMLElement>(".shell")!;
  const wideSidebar = matchMedia("(min-width: 1280px)");
  const drawerSidebar = matchMedia("(max-width: 1024px)");
  let sidebarOpener: HTMLElement | null | undefined;

  let sidebarHidden = false;
  try { sidebarHidden = localStorage.getItem("penguin-sidebar-hidden") === "true"; } catch { /* Optional preference. */ }
  let preferRail = false;
  try { preferRail = localStorage.getItem("penguin-sidebar-mode") === "rail"; } catch { /* Optional preference. */ }
  function closeSidebar() {
    const sidebar = $("sidebar");
    const expanded = !sidebarHidden && wideSidebar.matches && !preferRail;
    const focused = document.activeElement;
    const wasOpen = sidebar.classList.contains("open");
    shell.dataset.sidebar = sidebarHidden ? "hidden" : expanded ? "expanded" : drawerSidebar.matches ? "drawer" : "rail";
    $("menu").ariaExpanded = String(expanded);
    if (wasOpen) {
      sidebar.classList.remove("open");
      sidebar.removeAttribute("role");
      sidebar.removeAttribute("aria-modal");
      $<HTMLDetailsElement>("project-picker").open = false;
      $("sidebar-scrim").hidden = true;
      syncModalBackground();
    }
    const lostSplitter = focused === $("sidebar-splitter") && !expanded;
    const lostDrawer = wasOpen && (sidebar.contains(focused) || focused === document.body);
    if ((lostSplitter || lostDrawer || (sidebarHidden && sidebar.contains(focused))) && $("workbench").ariaModal !== "true") {
      const target = sidebarOpener?.checkVisibility() ? sidebarOpener : $("menu");
      target.focus({ preventScroll: true });
    }
    sidebarOpener = null;
  }
  function openSidebar(event: Event) {
    const dismissingWorkbench = $("workbench").ariaModal === "true";
    deps.workbench.dismissOverlay({ navigate: false });
    if (dismissingWorkbench) updateRoute();
    const sidebar = $("sidebar");
    sidebarOpener = event.currentTarget as HTMLElement;
    sidebar.classList.add("open");
    $("menu").ariaExpanded = "true";
    if (drawerSidebar.matches) {
      $("sidebar-scrim").hidden = false;
      sidebar.setAttribute("role", "dialog");
      sidebar.ariaModal = "true";
      syncModalBackground();
    }
    $("search").focus();
  }
  $("menu").onclick = event => {
    if ($("sidebar").classList.contains("open")) return closeSidebar();
    if (!wideSidebar.matches && !sidebarHidden) return openSidebar(event);
    sidebarHidden = !sidebarHidden;
    try { localStorage.setItem("penguin-sidebar-hidden", String(sidebarHidden)); } catch { /* Optional preference. */ }
    for (const menu of $("sidebar").querySelectorAll<HTMLDetailsElement>("details[open]")) {
      if (menu !== $("project-shelf")) menu.open = false;
    }
    closeSidebar();
    if (!wideSidebar.matches) openSidebar(event);
    deps.workbench.resize();
  };
  wideSidebar.addEventListener("change", closeSidebar);
  drawerSidebar.addEventListener("change", closeSidebar);

  $("sidebar-scrim").onclick = closeSidebar;
  $("rail-chats").onclick = openSidebar;
  $("rail-project").onclick = $("breadcrumb-project").onclick;

  $("filter-chats").onclick = () => {
    $("chat-filters").hidden = !$("chat-filters").hidden;
    $("filter-chats").ariaExpanded = String(!$("chat-filters").hidden);
  };
  $("new").onclick = () => newChat();
  $("new-worktree").onclick = prepareWorktree;
  $("search").oninput = () => searchSidebar();
  $("search").onchange = () => rememberSearch();
  $("search").onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      rememberSearch();
      clearTimeout(sidebarTimer);
      refreshSessions(true).catch(error => notice((error as RequestFailure).message));
    } else if (event.key === "Escape" && $<HTMLInputElement>("search").value) {
      event.preventDefault();
      event.stopPropagation();
      $<HTMLInputElement>("search").value = "";
      searchSidebar(0);
    }
  };
  for (const control of filterButtons) control.onclick = () => {
    control.ariaPressed = String(control.ariaPressed !== "true");
    searchSidebar(0);
  };

  $("add-project").onclick = $("empty-add-project").onclick = () => projectEditor();
  $("rename-project").onclick = () => projectEditor(activeProject());
  $("delete-project").onclick = () => {
    const project = activeProject()!;
    modal("Delete project?", "Delete project", () => changeProject(`/api/projects/${project.id}`, "DELETE"), [],
      `Remove “${project.name}” from the project list. Its source files, notes and conversations remain on disk.`);
  };

  return {
    hideSessionPreview, rowFocus, sessionStatus, updateBeacon, renderSessions, recentItems,
    saveRecent, cleanPaletteRecents, rememberSearch, refreshSessions, renderBranchOrigin,
    openSession, revertMessage, editMessage, worktreeBadge, refreshChatWorkspace, newChat,
    resetChat, changeProject, projectEditor, renderProjects, shell, closeSidebar,
  };
}
