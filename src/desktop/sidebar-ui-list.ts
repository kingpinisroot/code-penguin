import { describeRunEnd, runNeedsLook } from "../sessions/run-end.js";
import { formatClock } from "./chat-activity.js";
import type { RequestFailure } from "./renderer-types.js";
import { sessionNeedsAttention } from "./sandbox-status.js";
import type { SessionItem, SidebarDeps, Worktree } from "./sidebar-ui-types.js";

// The chat list: its rows with their status, preview and menu, grouped by what needs attention, and
// the search, filters and requests that fill it.

interface SessionPage {
  items: SessionItem[];
  nextCursor?: string | null;
}

type SessionStatus = "" | "approval" | "running" | "error" | "done" | "unread";

/** The chat groups in the order they are shown. What needs the user comes before what is merely recent. */
const GROUPS = [
  ["needs-you", "Needs you"], ["running", "Running"], ["unread", "Unread"], ["pinned", "Pinned"],
  ["today", "Today"], ["yesterday", "Yesterday"], ["earlier", "Earlier"], ["archived", "Archived"],
] as const;
type GroupId = (typeof GROUPS)[number][0];

interface ChatFilters {
  query: string;
  pinned?: boolean;
  unread?: boolean;
  archived?: boolean;
}

/** A control inside a keyed row. Summaries and links have no `disabled`. */
type RowControl = HTMLElement & { disabled?: boolean };

/** A recent palette choice, read back unchecked from local storage. */
type RecentEntry = { id?: unknown; label?: unknown } | null;

/** What the list needs from the parts above it. */
interface ListActions {
  openSession(id: string): Promise<unknown>;
  renderBranchOrigin(): void;
  removeWorktree(item: SessionItem): void;
}

// Restore the same control in a keyed row, even when sorting moved the row.
export function rowFocus(list: HTMLElement, attribute: string) {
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

export function recentItems(key: string): unknown[] {
  try {
    const items: unknown = JSON.parse(localStorage.getItem(key)!);
    if (Array.isArray(items)) return items.slice(0, 8);
  } catch { /* Local history is optional. */ }
  return [];
}

export function saveRecent(key: string, items: unknown[]) {
  try { localStorage.setItem(key, JSON.stringify(items.slice(0, 8))); } catch { /* Private window. */ }
}

// Chat recents persist only the id and title, and disappear once the chat is gone.
export function cleanPaletteRecents(key: string, sessions: SessionItem[]) {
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

export type ChatListUi = ReturnType<typeof mountChatList>;

export function mountChatList(deps: SidebarDeps, { openSession, renderBranchOrigin, removeWorktree }: ListActions) {
  const {
    displayText, $, icon, request, state, el, button, detailControl, cycleDetailLevel, notice, updateRoute, activeProject, modal, field,
    downloadSession, showUsage, trackDisclosure,
  } = deps;

  chatMenuAction(detailControl, cycleDetailLevel);

  // ---- Preview -------------------------------------------------------------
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

  // ---- Status --------------------------------------------------------------
  const shell = $("sidebar").closest<HTMLElement>(".shell")!;

  function sessionStatus(item: SessionItem): SessionStatus {
    const running = deps.runFor(item.id);
    if (running?.pendingApprovals) return "approval";
    if (running) return "running";
    const end = lastEnd(item);
    if (runNeedsLook(end)) return "error";
    if (!item.unread) return "";
    return end?.state === "completed" ? "done" : "unread";
  }

  /** What this window saw last counts more than what the list said when it was loaded. */
  const lastEnd = (item: SessionItem) => deps.outcomes.get(item.id)?.end ?? item.runEnd;

  function updateBeacon() {
    const approval = Number($("approval-count").textContent) || [...deps.runs.values()].some(view => view.pendingApprovals);
    const failed = deps.currentView.error || [...deps.runs.values()].some(view => view.error) || [...deps.outcomes.values()].some(({ end }) => runNeedsLook(end));
    const running = deps.runs.size || Number($("run-count").textContent);
    shell.querySelector<HTMLElement>(".titlebar")!.dataset.beacon = approval ? "approval" : failed ? "error" : running ? "running" : "idle";
  }

  // ---- Rows ----------------------------------------------------------------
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
    const groups = new Map(GROUPS.map(([id]): [GroupId, HTMLDivElement[]] => [id, []]));
    const now = Date.now();
    const day = new Date(now);
    const today = day.setHours(0, 0, 0, 0);
    const yesterday = day.setDate(day.getDate() - 1);
    for (const item of items) {
      const status = sessionStatus(item);
      const updated = Date.parse(item.updatedAt as string);
      const run = deps.runFor(item.id);
      const attention = sessionNeedsAttention({ pendingApprovals: run?.pendingApprovals, running: Boolean(run), runEnd: lastEnd(item) });
      const groupId: GroupId = archived ? "archived" : attention ? "needs-you" : run ? "running"
        : item.unread ? "unread" : item.pinned ? "pinned" : updated >= today ? "today" : updated >= yesterday ? "yesterday" : "earlier";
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
      open.append(title);
      if (groupId === "running" && run!.startedAt !== undefined) {
        // updateTimers (run-cockpit-status.ts) counts it up.
        const elapsed = el("small", formatClock(now - run!.startedAt), "session-elapsed");
        elapsed.dataset.startedAt = String(run!.startedAt);
        elapsed.title = "Running time";
        if (workers) open.append(time);
        open.append(elapsed);
      } else open.append(time);
      if (item.pinned) open.prepend(icon("pin"));
      if (status) {
        row.dataset.status = status;
        const label = { approval: "Approval needed", running: "Running", unread: "Unread", error: describeRunEnd(lastEnd(item) ?? { state: "failed" }).status, done: "Completed · Unread" };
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
      groups.get(groupId)!.push(row);
    }
    const previous = new Map([...$("sessions").querySelectorAll<HTMLDetailsElement>(".session-group")]
      .map((group): [string | undefined, HTMLDetailsElement] => [group.dataset.group, group]));
    const sections: HTMLDetailsElement[] = [];
    for (const [id, label] of GROUPS) {
      const rows = groups.get(id)!;
      if (!rows.length) continue;
      const group = el("details", undefined, "session-group");
      group.dataset.group = id;
      group.open = Boolean(query || pinned || unread || archived || id === "needs-you" || id === "running"
        || (previous.get(id)?.open ?? id !== "earlier"));
      group.toggleAttribute("data-expanded", Boolean(previous.get(id)?.hasAttribute("data-expanded")));
      const heading = el("summary");
      heading.append(el("span", label, "group-name"), el("small", rows.length, "group-count"));
      group.append(heading, ...rows);
      if (id === "unread" && rows.length > 5 && !query && !unread && !previous.get(id)?.hasAttribute("data-expanded")) {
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

  function worktreeBadge(node: HTMLElement, tree: Worktree | false | null | undefined) {
    node.hidden = !tree;
    if (!tree) return;
    node.classList.toggle("missing", Boolean(tree.missing));
    node.title = tree.missing ? "Worktree missing. Using the project folder instead of " + tree.path : tree.path;
    node.replaceChildren(icon("fork"), (tree.missing ? "Missing · " : "") + tree.branch);
  }

  // ---- Row menu ------------------------------------------------------------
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
      item.titleSource = "user";
      if (state.session?.id === item.id) {
        state.session.title = title;
        state.session.titleSource = "user";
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

  // ---- Search and filters --------------------------------------------------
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
    const params = new URLSearchParams({ limit: "100", projectId: String(id) });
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

  /** Drops the chats, the search and the filters of the previous project. */
  function clearSessions() {
    state.sessions = baseSessions = [];
    deps.sessionsLoaded = false;
    sidebarMatches = null;
    $<HTMLInputElement>("search").value = "";
    for (const control of filterButtons) control.ariaPressed = "false";
  }

  $("filter-chats").onclick = () => {
    $("chat-filters").hidden = !$("chat-filters").hidden;
    $("filter-chats").ariaExpanded = String(!$("chat-filters").hidden);
  };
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

  return {
    shell, hideSessionPreview, sessionStatus, updateBeacon, renderSessions, worktreeBadge, rememberSearch, refreshSessions, clearSessions,
  };
}
