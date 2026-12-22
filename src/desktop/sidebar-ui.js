export function mountSidebar(deps) {
  const {
    displayText, $, icon, request, sendRequest, state, el, button, chatFind, detailControl,
    cycleDetailLevel, notice, cancelRouteRestore, updateRoute, restoreRoute, show, activeProject,
    pendingHandoff, vendorDrafts, composerKey, clearChatDrafts, focusComposer, resetCodeComposer,
    loadCommands, closeMentions, modal, field, browsePath, renderSources, refreshMemory,
    renderModel, reloadBoot, syncModalBackground, downloadSession, showUsage, trackDisclosure,
  } = deps;

  chatMenuAction(detailControl, cycleDetailLevel);

  let sessionPreviewNode;
  let sessionPreviewAnchor;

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

  function showSessionPreview(target, item) {
    hideSessionPreview();
    const preview = item.preview;
    const text = preview?.lastMessage || preview?.firstPrompt;
    const meta = [];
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
    if (!sessionPreviewAnchor.contains(event.target)) hideSessionPreview();
  });

  // Restore the same control in a keyed row, even when sorting moved the row.
  function rowFocus(list, attribute) {
    const active = document.activeElement;
    const row = active?.closest("[" + attribute + "]");
    if (!row || !list.contains(row)) return () => {};
    const id = row.getAttribute(attribute);
    const controls = "button, summary, input, select, a[href]";
    const index = [...row.querySelectorAll(controls)].indexOf(active);
    return () => {
      const next = list.querySelector("[" + attribute + '="' + CSS.escape(id) + '"]');
      const target = index < 0 ? next : next?.querySelectorAll(controls)[index];
      if (!target || target.disabled) return;
      const menu = target.closest("details");
      if (menu && target.tagName !== "SUMMARY") menu.open = true;
      target.focus({ preventScroll: true });
    };
  }

  function runFailed(outcome) {
    return outcome?.error || ["Run failed", "Run interrupted", "Cancelled"].includes(outcome?.status);
  }

  function sessionStatus(item) {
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
    shell.querySelector(".titlebar").dataset.beacon = approval ? "approval" : failed ? "error" : running ? "running" : "idle";
  }

  function renderSessions() {
    const scrollTop = $("sessions").scrollTop;
    const focused = document.activeElement;
    const hadFocus = $("sessions").contains(focused);
    const focusedGroup = focused?.closest(".session-group")?.dataset.group;
    const restore = rowFocus($("sessions"), "data-session-id");
    const previewId = sessionPreviewAnchor?.closest(".session-row")?.dataset.sessionId;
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
      .map(name => [name, []]));
    const now = Date.now();
    const day = new Date(now);
    const today = day.setHours(0, 0, 0, 0);
    const yesterday = day.setDate(day.getDate() - 1);
    for (const item of items) {
      const status = sessionStatus(item);
      const updated = Date.parse(item.updatedAt);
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
      groups.get(name).push(row);
    }
    const previous = new Map([...$("sessions").querySelectorAll(".session-group")].map(group => [group.dataset.group, group]));
    const sections = [];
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
          extra[0].querySelector(".session").focus();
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
    if (selected) renderChatMenu($("chat-actions").querySelector(".action-menu"), selected, true);
    deps.syncSessionControls(state.busy || state.operation, deps.navigationLocked());
    restore();
    if (hadFocus && document.activeElement === document.body) {
      const group = sections.find(section => section.dataset.group === focusedGroup);
      const more = focused.matches(".show-all") && group?.querySelector(".show-all");
      (more || group?.querySelector("summary") || $("sessions")).focus({ preventScroll: true });
    }
    $("sessions").scrollTop = scrollTop;
    // Background refreshes keep an open preview, and restoring focus must not reopen a dismissed one.
    hideSessionPreview();
    const previewed = previewId && items.find(item => item.id === previewId);
    const anchor = previewed && $("sessions").querySelector(`[data-session-id="${CSS.escape(previewId)}"] .session`);
    if (anchor?.getClientRects().length) showSessionPreview(anchor, previewed);
  }

  function sessionMenu(item) {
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
      for (const other of document.querySelectorAll("details.session-menu[open], details.artifact-menu[open]")) {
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

  function chatMenuAction(control, action) {
    control.onclick = () => {
      const menu = control.closest("details");
      menu.open = false;
      menu.querySelector("summary").focus({ preventScroll: true });
      action();
    };
  }

  function renderChatMenu(body, item, header = false) {
    const focused = body.contains(document.activeElement) ? document.activeElement : null;
    const entries = [];
    function add(id, label, action, symbol, runSafe = false, hint = "") {
      const control = (header && body.querySelector("#" + id)) || button(label);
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
      } catch (error) { notice(error.message); }
    }, "pin");
    add("read-chat", item.unread ? "Mark read" : "Mark unread", () =>
      deps.threads.markRead(item.id, !item.unread).catch(error => notice(error.message)), "check");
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

  function renameSession(item) {
    const name = field("Chat name", "title", item.title === "New chat" ? "" : displayText(item.title), { required: true, placeholder: "New chat" });
    name.lastElementChild.maxLength = 100;
    modal("Rename chat", "Save name", async (form) => {
      const title = form.get("title").trim();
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

  async function openWorkspaceFolder(id) {
    try { await request(`/api/sessions/${id}/open-workspace`, "POST", {}); }
    catch (error) { notice(error.message); }
  }

  function recentItems(key) {
    try {
      const items = JSON.parse(localStorage.getItem(key));
      if (Array.isArray(items)) return items.slice(0, 8);
    } catch { /* Local history is optional. */ }
    return [];
  }

  function saveRecent(key, items) {
    try { localStorage.setItem(key, JSON.stringify(items.slice(0, 8))); } catch { /* Private window. */ }
  }

  // Chat recents persist only the id and title, and disappear once the chat is gone.
  function cleanPaletteRecents(key, sessions) {
    const stored = recentItems(key);
    const chatIds = new Set(sessions.map(item => item.id));
    let changed = false;
    const cleaned = [];
    for (const entry of stored) {
      const id = typeof entry?.id === "string" ? entry.id : "";
      if (!id.startsWith("chat:")) {
        cleaned.push(entry);
        continue;
      }
      const label = typeof entry?.label === "string" ? entry.label : "";
      const valid = chatIds.has(id.slice(5)) && label && Object.keys(entry).every(name => name === "id" || name === "label");
      if (!valid) changed = true;
      if (!chatIds.has(id.slice(5)) || !label) continue;
      cleaned.push(valid ? entry : { id, label });
    }
    if (changed) saveRecent(key, cleaned);
    return cleaned;
  }

  const filterButtons = [...$("chat-filters").querySelectorAll("[data-filter]")];
  function chatFilters() {
    const filters = { query: $("search").value.trim() };
    for (const control of filterButtons) filters[control.dataset.filter] = control.ariaPressed === "true";
    return filters;
  }

  function rememberSearch(save = true) {
    const key = "penguin-search:" + activeProject()?.id;
    const query = $("search").value.trim();
    const items = recentItems(key).filter(item => typeof item === "string");
    if (save && query && displayText(query) === query && items[0] !== query) {
      const next = [query, ...items.filter(item => item !== query)].slice(0, 8);
      saveRecent(key, next);
      items.splice(0, items.length, ...next);
    }
    $("recent-searches").replaceChildren(...items.map(item => new Option(item, item)));
  }

  let sidebarRequest = 0, sidebarTimer, sidebarMatches;

  let baseSessions = [];

  function searchSidebar(delay = 150) {
    clearTimeout(sidebarTimer);
    sidebarRequest++;
    sidebarMatches = null;
    state.sessions = baseSessions;
    renderSessions();
    sidebarTimer = setTimeout(() => refreshSessions(true).catch(error => notice(error.message)), delay);
  }

  async function refreshSessions(searchOnly = false) {
    clearTimeout(sidebarTimer);
    const generation = ++sidebarRequest;
    const id = activeProject()?.id;
    const { query, pinned, unread, archived } = chatFilters();
    const params = new URLSearchParams({ limit: 100, projectId: id });
    const all = "/api/threads?" + params;
    if (query) params.set("query", query);
    if (pinned) params.set("pinned", "true");
    if (unread) params.set("unread", "true");
    if (archived) params.set("archived", "only");
    const filtered = query || pinned || unread || archived;
    let page, base;
    try {
      [page, base] = await Promise.all([
        id ? deps.threads.api("/api/threads?" + params) : { items: [] },
        id && filtered && !searchOnly ? deps.threads.api(all) : null,
      ]);
    } catch (error) {
      if (generation !== sidebarRequest) return;
      throw error;
    }
    if (generation !== sidebarRequest || id !== activeProject()?.id) return;
    if (!filtered || base) baseSessions = (base ?? page).items;
    sidebarMatches = filtered ? new Set(page.items.map(item => item.id)) : null;
    // Preserve the unfiltered context for branch links, mentions and read updates.
    state.sessions = filtered ? [...page.items, ...baseSessions.filter(item => !sidebarMatches.has(item.id))] : baseSessions;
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
    const label = { fork: "Forked from", edit: "Edited from", regenerate: "Regenerated from" }[session.branchType];
    origin.append(el("span", label ?? "Branched from"));
    const parent = state.sessions.find(({ id }) => id === session.parentSessionId);
    if (parent) {
      const link = button(displayText(parent.title || "Untitled chat"), () => openSession(parent.id, session.branchFromEventIndex), "quiet-button");
      link.title = "Open the source message";
      link.disabled = state.busy;
      origin.append(link);
    } else {
      const detached = state.sessions.find(item => item.id === session.id)?.parentSessionDeleted;
      origin.append(el("span", detached ? "a deleted chat" : "a chat outside the current list"));
    }
    if (["edit", "regenerate"].includes(session.branchType) && ["user", "tool"].includes(session.messages?.at(-1)?.role)) {
      const resume = button("Generate reply", () => deps.runChat("", true), "quiet-button");
      resume.id = "resume-branch";
      resume.hidden = state.busy;
      origin.append(resume);
    }
  }

  // Keep a bounded set of reading positions, never whole offscreen chat trees.
  const readingPositions = new Map();
  function renderChat() {
    const scroll = $("scroll");
    const oldId = deps.currentView.sessionId;
    if (oldId && scroll.clientHeight) {
      readingPositions.delete(oldId);
      if (!deps.followingChat(scroll)) {
        const top = scroll.getBoundingClientRect().top;
        const anchor = [...deps.currentView.messages.querySelectorAll("[data-event-index]")]
          .find(node => node.getBoundingClientRect().bottom > top);
        readingPositions.set(oldId, { top: scroll.scrollTop, index: anchor?.dataset.eventIndex,
          offset: anchor && anchor.getBoundingClientRect().top - top });
        if (readingPositions.size > 100) readingPositions.delete(readingPositions.keys().next().value);
      }
    }
    deps.mountConversation(state.session);
    deps.syncControls();
    renderBranchOrigin();
    renderSessions();
    renderSources();
    renderModel();
    show("chat", { cancelRestore: false });
    const saved = readingPositions.get(state.session?.id);
    const anchor = saved?.index && deps.responseNode(saved.index);
    scroll.scrollTop = anchor ? scroll.scrollTop + anchor.getBoundingClientRect().top -
      scroll.getBoundingClientRect().top - saved.offset : saved?.top ?? scroll.scrollHeight;
    deps.syncJump();
  }

  function selectSession(session) {
    if (state.session?.id !== session.id) {
      state.permission = session.settings?.permissionPreset;
      state.permissionConfirmedFullAccess = false;
      const prompt = $("prompt");
      if (prompt.value) state.drafts.set(composerKey(), prompt.value);
      else state.drafts.delete(composerKey());
      prompt.value = state.drafts.get(session.id) ?? "";
      state.drafts.delete(session.id);
    }
    closeMentions();
    resetCodeComposer();
    state.session = session;
    if (pendingHandoff()) state.catalog = pendingHandoff().catalog;
    renderChat();
    void loadCommands();
    deps.updateCommandHint();
    deps.syncDraft();
  }

  function revealChatEvent(eventIndex, findQuery) {
    if (!Number.isInteger(eventIndex)) return;
    const message = deps.responseNode(eventIndex);
    message?.focus({ preventScroll: true });
    message?.scrollIntoView({ block: "center" });
    if (findQuery) {
      message?.animate([{ backgroundColor: "var(--accent-surface)" }, { backgroundColor: "transparent" }], 1400);
      chatFind.open(findQuery, message);
    }
  }

  async function openSession(id, eventIndex, { expectedProjectId, fromRoute = false, isStale, findQuery } = {}) {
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
      const session = deps.runFor(id)?.session ?? await request(`/api/sessions/${id}`);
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
    } catch (error) { notice(error.message); return null; }
  }

  function messagePreview(item) {
    const author = item.role === "user" ? "You" : "Assistant";
    const text = item.content?.trim() || item.attachments?.map(file => file.name).join(", ") || "Attachment";
    return author + " · " + displayText(text).replace(/\s+/g, " ").slice(0, 90);
  }

  function revertMessage(sessionId, eventIndex) {
    const timeline = state.session.timeline ?? deps.timelineFallback(state.session.events);
    const choices = timeline.filter(item => item.role === "user" && !item.background && item.actions?.includes("edit"))
      .map(item => [String(item.eventIndex), messagePreview(item)]);
    const fields = [field("Hide starting at", "eventIndex", String(eventIndex), { choices })];
    const draft = $("prompt").value;
    if (draft) fields.push(field("Replace my existing draft with the reverted prompt", "replace", false, { type: "checkbox" }));
    modal("Revert chat?", "Revert messages", async form => {
      if (state.busy || state.session?.id !== sessionId) throw new Error("Reopen the message in its chat.");
      const { prompt } = await deps.threads.api("/api/threads/" + encodeURIComponent(sessionId) + "/revert", "POST",
        { eventIndex: Number(form.get("eventIndex")) });
      await openSession(sessionId);
      if (state.session?.id === sessionId && $("prompt").value === draft && (!draft || form.has("replace"))) {
        $("prompt").value = displayText(prompt);
        $("prompt").dispatchEvent(new Event("input"));
      }
      await refreshSessions();
    }, fields, "Hide this message and all later messages. Workspace files stay unchanged. Use /redo before sending another message to restore a turn.");
  }

  function editMessage(sessionId, eventIndex, content) {
    const article = deps.responseNode(eventIndex);
    const existing = $("editing-message");
    if (existing) {
      existing.querySelector("textarea").focus();
      return;
    }
    const timeline = state.session.timeline ?? deps.timelineFallback(state.session.events);
    const later = timeline.filter(item => item.eventIndex > eventIndex && ["user", "assistant"].includes(item.role)).length;
    const form = el("form", undefined, "inline-edit");
    form.id = "editing-message";
    const body = field("Edit message", "content", content, { multiline: true, rows: 5, required: true });
    const input = body.lastElementChild;
    input.maxLength = $("prompt").maxLength;
    const warning = later ? later + " later " + (later === 1 ? "message will" : "messages will") + " be replaced. Fork as a branch to keep them." : "";
    const actions = el("div", undefined, "row-actions");
    const error = el("small");
    error.role = "alert";
    const cancel = () => {
      form.remove();
      delete article.dataset.editing;
      deps.syncDraft();
      article.querySelector('[data-message-action="edit"]').focus();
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
      for (const control of form.elements) control.disabled = true;
      try {
        await saveEditedMessage(sessionId, eventIndex, input.value, event.submitter?.value === "fork", form);
      } catch (failure) {
        error.textContent = failure.message;
        if (form.dataset.branchId) {
          actions.querySelector('[value="fork"]')?.remove();
          description.textContent = "Branch created. Retrying will send the edit in that branch.";
          send.textContent = "Retry in branch";
        }
        for (const control of form.elements) control.disabled = false;
        input.focus();
      }
    };
    article.append(form);
    article.dataset.editing = "";
    deps.syncDraft();
    input.focus();
  }

  async function saveEditedMessage(sessionId, eventIndex, content, fork, form) {
    if (state.busy || state.session?.id !== sessionId) throw new Error("Reopen the message in its conversation.");
    state.tracking++;
    state.busy = true;
    deps.syncControls();
    $("run-status").textContent = "Saving edited message…";
    let updated;
    try {
      if (fork && !form.dataset.branchId) {
        // The thread fork is verbatim. The session fork would summarize the prefix.
        const { thread } = await deps.threads.api("/api/threads/" + encodeURIComponent(sessionId) + "/fork", "POST", { eventIndex });
        form.dataset.branchId = thread.id;
      }
      if (form.dataset.branchId) {
        sessionId = form.dataset.branchId;
        const branch = await request("/api/sessions/" + sessionId);
        const last = branch.timeline.at(-1);
        if (last?.role !== "user") throw new Error("Open the new branch to edit this message.");
        eventIndex = last.eventIndex;
      }
      updated = await request("/api/sessions/" + sessionId + "/edit", "POST", { eventIndex, content });
      selectSession(updated);
      await refreshSessions().catch((error) => notice(error.message));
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

  function worktreeBadge(node, tree) {
    node.hidden = !tree;
    if (!tree) return;
    node.classList.toggle("missing", Boolean(tree.missing));
    node.title = tree.missing ? "Worktree missing. Using the project folder instead of " + tree.path : tree.path;
    node.replaceChildren(icon("fork"), (tree.missing ? "Missing · " : "") + tree.branch);
  }

  function worktreeMessage(error) {
    switch (error.code) {
      case "not_trusted": return "Trust this project to create a worktree.";
      case "not_a_git_repository":
      case "not_git_repository": return "This project is not a Git repository.";
      case "worktree_limit": return "This project already has eight worktrees. Remove one before creating another.";
      case "worktree_failed": return "Git could not create the worktree. " + error.message;
      default: return error.message;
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
    $("confirm").disabled = true;
    try {
      // The base always comes from the main checkout, even inside another worktree.
      const git = await sendRequest("/api/git/status?" + new URLSearchParams({ projectId }));
      if (!status.isConnected || !$("dialog").open) return;
      if (!git.repository) status.textContent = "This project is not a Git repository.";
      else if (!git.branch?.oid) status.textContent = "Make the first commit in this project before creating a worktree.";
      else {
        status.textContent = "Start from " + (git.branch.head || git.branch.oid.slice(0, 12)) +
          " in a separate folder. Uncommitted changes stay in the project folder.";
        $("confirm").disabled = false;
      }
    } catch (error) { status.textContent = worktreeMessage(error); }
  }

  async function refreshChatWorkspace(id) {
    if (state.session?.id === id) {
      const session = await request("/api/sessions/" + encodeURIComponent(id));
      if (state.session?.id === id) {
        state.session.worktree = session.worktree;
        state.session.workspaceFolder = session.workspaceFolder;
        deps.syncControls();
      }
    }
    await refreshSessions();
  }

  function removeWorktree(item, dirtyMessage) {
    const force = dirtyMessage !== undefined;
    const { path, branch } = item.worktree;
    modal(force ? "Permanently delete worktree contents?" : "Remove worktree?",
      force ? "Discard changes and remove worktree" : "Remove worktree", async () => {
        try {
          await request("/api/sessions/" + encodeURIComponent(item.id) + "/worktree/remove", "POST", force ? { force: true } : {});
        } catch (error) {
          if (force || error.status !== 409 || error.code !== "worktree_dirty") throw error;
          if ($("dialog").open) removeWorktree(item, error.message);
          return false;
        }
        await refreshChatWorkspace(item.id).catch(error => notice(error.message));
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
        const session = await request("/api/sessions", "POST", { projectId, title: "New chat", ...(worktree ? { worktree } : {}) });
        if (generation !== state.tracking) return;
        selectSession({ ...session, title: "New chat", events: [], settings: {} });
        await refreshSessions();
        if (state.session?.id !== session.id) return;
      } catch (error) {
        if (worktree) throw new Error(worktreeMessage(error));
        notice(error.message);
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
    } else if ($("prompt").value) {
      state.drafts.set(previousKey, $("prompt").value);
    }
    state.tracking++;
    closeMentions();
    resetCodeComposer();
    state.session = null;
    state.permission = undefined;
    state.permissionConfirmedFullAccess = false;
    deps.renderPermission();
    state.liveModel = null;
    $("prompt").value = state.drafts.get(composerKey()) ?? "";
    state.drafts.delete(composerKey());
    $("run-status").textContent = "";
    renderChat();
    deps.closeSlash();
    void loadCommands();
    deps.updateCommandHint();
    deps.syncControls();
  }

  async function changeProject(path, method, data, { fromRestore = false } = {}) {
    if (deps.navigationLocked() || !state.boot?.native || !deps.workbench.leaveEditor()) return;
    if (!fromRestore) {
      cancelRouteRestore();
      deps.routeSaveHold = true;
    }
    state.tracking++;
    state.operation = true;
    deps.syncControls();
    let changed = false;
    let result;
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
        $("search").value = "";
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
      $("project-picker").open = false;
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

  function projectEditor(project) {
    const name = field("Project name", "name", project?.name, { required: true });
    name.lastElementChild.maxLength = 80;
    const fields = [name];
    if (!project) {
      const workspace = field("Working folder (optional)", "workspace", "", { placeholder: "Use the desktop working folder" });
      fields.push(workspace, ...browsePath(workspace.lastElementChild, [["folder", "Choose folder…"]]));
    }
    modal(project ? "Rename project" : "New project", project ? "Save name" : "Create project", (form) =>
      changeProject(project ? `/api/projects/${project.id}` : "/api/projects", project ? "PATCH" : "POST", Object.fromEntries(form)), fields);
  }

  function renderProjects(projects) {
    const restore = rowFocus($("projects"), "data-project");
    $("projects").replaceChildren(...projects.map((project) => {
      const item = button(project.name, async () => {
        try {
          if (!project.active) await changeProject("/api/projects/active", "PUT", { id: project.id });
        } catch (error) { notice(error.message); }
        finally {
          $("project-picker").open = false;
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
    $("project-shelf").open = true;
    $("project-picker").open = true;
    $("workspace").focus();
  };

  const shell = $("sidebar").closest(".shell");
  const wideSidebar = matchMedia("(min-width: 1280px)");
  const drawerSidebar = matchMedia("(max-width: 1024px)");
  let sidebarOpener;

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
      $("project-picker").open = false;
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
  function openSidebar(event) {
    const dismissingWorkbench = $("workbench").ariaModal === "true";
    deps.workbench.dismissOverlay({ navigate: false });
    if (dismissingWorkbench) updateRoute();
    const sidebar = $("sidebar");
    sidebarOpener = event.currentTarget;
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
    for (const menu of $("sidebar").querySelectorAll("details[open]")) {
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
      refreshSessions(true).catch(error => notice(error.message));
    } else if (event.key === "Escape" && $("search").value) {
      event.preventDefault();
      event.stopPropagation();
      $("search").value = "";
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
    const project = activeProject();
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
