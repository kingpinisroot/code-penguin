import type { RepoMap } from "../context/repomap.js";
import type { InstructionRule } from "../context/rules.js";
import type { IdleCompactionResult, ThreadPickerDetail } from "../sessions/threads-mutations.js";
import type { ThreadPage, ThreadUsageBreakdown } from "../sessions/threads-query.js";
import type { RateLimitRecord } from "../usage/rateLimits.js";
import type { ApiError, ChoiceOption, HttpMethod, RendererDeps, ThreadSummary } from "./renderer-types.js";
import type { SubscriptionProvider } from "./subscription-limits.js";
import { renderUsage } from "./thread-usage.js";

export interface ThreadsDeps extends Pick<RendererDeps,
  "$" | "el" | "button" | "icon" | "field" | "modal" | "request" | "notice" | "state" | "activeProject">,
  Omit<Parameters<typeof renderUsage>[0], "el"> {
  openSession(id: string): Promise<unknown>;
  refreshSessions(): Promise<unknown>;
  renderSessions(): void;
  resetChat(): void;
  clearChatDrafts(id: string): void;
  runtimeLogo(runtime: string): Element;
  /** Labels by runtime ID, filled once the runtimes have loaded. */
  runtimeNames: Record<string, string | undefined>;
}

/** Opens the chat details at one step instead of the overview. */
export type ThreadAction = "archive" | "delete" | "stop-delete" | "fork";

/** One rule of `GET /api/context/rules`. */
type RulePreview = Omit<InstructionRule, "body"> & { bytes: number; active: boolean; omitted: boolean };
interface RateLimits { providers?: RateLimitRecord[] }

// Previews are already redacted by the server. Titles, tags and identifiers
// may come from older headers. Keep them plain text throughout the picker.
export function displayText(value: unknown) {
  return String(value ?? "")
    .replace(/\b(?:Bearer\s+|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w./+=-]+/gi, "[redacted]")
    .replace(/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd)\s*["']?\s*[:=]\s*["']?[^\s"',;]+/gi, "[redacted]");
}

const errors: Record<string, string | undefined> = {
  busy: "Another operation is running. Wait for it to finish and try again.",
  session_busy: "A chat affected by this action has an active run. Stop it before trying again.",
  stop_timeout: "The run did not stop in time. Nothing was deleted.",
  pending_tool_calls: "Wait for all pending tool calls to return before adding a message.",
  external_runtime: "This action is managed by the original runtime.",
  not_found: "This chat is no longer available.",
  invalid_id: "This chat ID is invalid.",
  invalid_parameter: "Check the entered values and reload the chat if it has changed.",
};
const title = (thread: Pick<ThreadSummary, "title">) => displayText(thread.title || "New chat");
const endpoint = (id: string) => "/api/threads/" + encodeURIComponent(id);

export function mountThreads(ui: ThreadsDeps) {
  const { $, el, button, icon, field, modal, request, notice, state, activeProject, openSession,
    refreshSessions, renderSessions, resetChat, clearChatDrafts, runtimeLogo, runtimeNames } = ui;
  const dialog = $<HTMLDialogElement>("dialog");
  const hint = (text: string) => el("p", text, "muted");
  const visible = (node: Node) => dialog.open && node.isConnected;
  let writing: Promise<unknown> = Promise.resolve();

  /** Name the expected payload. Only its version is checked. */
  async function api<T = unknown>(path: string, method: HttpMethod = "GET", data?: object, signal?: AbortSignal): Promise<T> {
    try {
      const result = await request<T & { version?: number }>(path, method, data, false, signal);
      if (result.version !== 1) throw new Error();
      return result;
    } catch (error) {
      const message = errors[(error as ApiError).code!] ?? "Could not complete the request. Please try again.";
      throw Object.assign(new Error(message), { code: (error as ApiError).code });
    }
  }

  // Serialize this window's thread writes; the server orders them with transcript appends.
  function write<T = unknown>(id: string, suffix: string, method: HttpMethod, data: object) {
    const pending = writing.then(() => api<T>(endpoint(id) + suffix, method, data));
    writing = pending.catch(() => {});
    return pending;
  }
  async function markRead(id: string, unread = false) {
    const { thread } = await write<{ thread: ThreadSummary }>(id, "/read", "POST", { unread });
    const row = state.sessions.find(item => item.id === id);
    if (row && row.unread !== thread.unread) {
      row.unread = thread.unread;
      renderSessions();
    }
    return thread;
  }
  function shown() {
    if (!state.session?.id || state.view !== "chat" || state.run || document.hidden) return;
    return markRead(state.session.id).catch(error => notice(error.message));
  }
  function sheet(name: string, root: HTMLElement) {
    modal(name, "Close", () => {}, [root]);
    $("cancel").hidden = true;
    $<HTMLFormElement>("dialog-form").onsubmit = event => {
      event.preventDefault();
      if (event.submitter === $("confirm")) dialog.close();
    };
  }
  function failure(node: Element, error: unknown, retry: () => unknown) {
    const message = el("p", (error as Error).message, "thread-error");
    message.role = "alert";
    node.replaceChildren(message, button("Try again", retry));
  }
  function reload() {
    return refreshSessions().catch(() => notice("Saved. Refresh the conversation list to see the latest changes."));
  }
  function resume(id: string) {
    dialog.close();
    void openSession(id);
  }

  function picker() {
    const projectId = activeProject()?.id;
    if (!projectId || (state.busy && !state.run)) return;
    const root = el("div", undefined, "thread-picker");
    const filters = el("div", undefined, "thread-filters");
    const search = field("Search chats", "q", $<HTMLInputElement>("search").value, { type: "search", placeholder: "Title, message, tag or ID" });
    const input = search.lastElementChild as HTMLInputElement;
    input.maxLength = 200;
    input.id = "thread-search";
    const archive = field("Location", "archived", "exclude", { choices: [
      ["exclude", "Active chats"], ["only", "Archived"], ["include", "All chats"],
    ] });
    const order = field("Sort by", "sort", "updated", { choices: [["updated", "Last updated"], ["created", "Date created"]] });
    const pinned = field("Pinned", "pinned", false, { type: "checkbox" });
    const unread = field("Unread", "unread", false, { type: "checkbox" });
    filters.append(search, archive, order, pinned, unread);
    const layout = el("div", undefined, "thread-layout");
    const column = el("div", undefined, "thread-column");
    const list = el("div", undefined, "thread-list");
    const preview = el("div", undefined, "thread-preview");
    list.setAttribute("aria-label", "Conversations · Arrow keys to preview, Enter to resume");
    list.setAttribute("role", "group");
    const pages = el("div", undefined, "thread-pages");
    const status = el("small");
    status.role = "status";
    const previous = button("Previous", () => load(cursors.slice(0, -1)));
    const next = button("Next", () => load([...cursors, nextCursor!]));
    pages.append(previous, status, next);
    column.append(list, pages);
    layout.append(column, preview);
    root.append(filters, layout);
    sheet("Resume chat", root);
    let cursors: string[] = [], nextCursor: string | null | undefined, controller: AbortController | undefined,
      timer: ReturnType<typeof setTimeout> | undefined;
    function select(row: HTMLElement, id: string) {
      for (const other of list.children as HTMLCollectionOf<HTMLElement>) {
        other.removeAttribute("aria-current");
        other.tabIndex = -1;
      }
      row.tabIndex = 0;
      row.setAttribute("aria-current", "true");
      preview.scrollTop = 0;
      detail(preview, id, () => load(cursors, id));
    }
    function rowFor(item: ThreadSummary) {
      const row = button("", () => select(row, item.id), "thread-row");
      const heading = el("strong", title(item));
      heading.prepend(runtimeLogo(item.runtime));
      if (item.pinned) heading.append(icon("pin"));
      if (item.unread) heading.append(el("small", "Unread", "thread-unread"));
      const date = new Date(item.updatedAt).toLocaleDateString();
      row.append(heading, el("small", [item.archived && "Archived", date, item.model, ...item.tags.map(tag => "#" + tag)]
        .filter(Boolean).map(displayText).join(" · ")));
      row.onkeydown = event => {
        if (event.key === "Enter") {
          event.preventDefault();
          resume(item.id);
          return;
        }
        if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        const target = event.key === "ArrowDown" ? row.nextElementSibling as HTMLElement | null : row.previousElementSibling as HTMLElement | null;
        if (target) { target.focus(); target.click(); }
      };
      return row;
    }
    async function load(stack: string[] = [], preferred?: string): Promise<void> {
      clearTimeout(timer);
      controller?.abort();
      if (!visible(root)) return;
      controller = new AbortController();
      const { signal } = controller;
      const params = new URLSearchParams({ projectId, limit: 20, archived: (archive.lastElementChild as HTMLSelectElement).value,
        sort: (order.lastElementChild as HTMLSelectElement).value, q: input.value.trim() } as unknown as Record<string, string>);
      for (const filter of [pinned, unread]) {
        const control = filter.lastElementChild as HTMLInputElement;
        if (control.checked) params.set(control.name, "true");
      }
      if (stack.length) params.set("cursor", stack.at(-1)!);
      next.disabled = previous.disabled = true;
      status.textContent = "Loading…";
      list.replaceChildren();
      preview.replaceChildren();
      try {
        const data = await api<ThreadPage>("/api/threads?" + params, "GET", undefined, signal);
        if (!visible(root) || signal.aborted) return;
        if (stack.length && !data.items.length) return load();
        cursors = stack;
        nextCursor = data.nextCursor;
        next.disabled = !nextCursor;
        previous.disabled = !stack.length;
        status.textContent = data.total ? `${stack.length * 20 + 1}–${stack.length * 20 + data.items.length} of ${data.total}` : "0 chats";
        if (!data.items.length) {
          list.append(hint("No chats match these filters."));
          return;
        }
        list.replaceChildren(...data.items.map(rowFor));
        const index = Math.max(0, data.items.findIndex(item => item.id === preferred));
        select(list.children[index] as HTMLElement, data.items[index].id);
        list.children[index].scrollIntoView({ block: "nearest" });
      } catch (error) {
        if (signal.aborted || !visible(root)) return;
        if (stack.length && (error as ApiError).code === "invalid_cursor") return load();
        status.textContent = "Unavailable";
        failure(list, error, () => load(stack));
      }
    }
    filters.onchange = event => { if (event.target !== input) void load(); };
    input.oninput = () => {
      controller?.abort();
      clearTimeout(timer);
      list.replaceChildren();
      preview.replaceChildren();
      next.disabled = previous.disabled = true;
      status.textContent = "Searching…";
      timer = setTimeout(load, 180);
    };
    input.onkeydown = event => {
      if (event.key === "ArrowDown" || event.key === "Enter") {
        event.preventDefault();
        list.querySelector("button")?.focus();
      }
    };
    dialog.addEventListener("close", function cleanup() {
      if (visible(root)) return;
      dialog.removeEventListener("close", cleanup);
      controller?.abort();
      clearTimeout(timer);
    });
    input.focus();
    input.select();
    void load();
  }

  async function detail(target: Element, id: string, refresh: () => void, action?: ThreadAction, point?: number) {
    $("dialog-error").hidden = true;
    const loading = hint("Loading conversation…");
    target.replaceChildren(loading);
    try {
      const data = await api<ThreadPickerDetail>(endpoint(id) + "/preview");
      if (!visible(loading)) return;
      const item = data.summary;
      if (action === "archive" || action === "delete") return await confirmRemoval(data, action, loading);
      if (action === "stop-delete") return await confirmRemoval(data, "delete", loading, true);
      if (action === "fork" && data.resumable) {
        if (point === undefined || data.forkPoints.includes(point)) return fork(data, point);
        $("dialog-error").textContent = "This message is not a completed fork point. Choose another message with Fork.";
        $("dialog-error").hidden = false;
      }
      const header = el("div", undefined, "thread-heading");
      const metadata = el("div");
      metadata.append(el("h3", title(item)), hint([runtimeNames[item.runtime], item.model, `${item.messageCount} messages`,
        item.archived && "Archived", item.parentSessionDeleted && "Original deleted",
        item.checkpointId && "Checkpoint " + item.checkpointId].filter(Boolean).map(displayText).join(" · ")));
      header.append(metadata, button(item.id === state.session?.id ? "Return to chat" : "Resume", () => resume(id), "primary"));
      target.replaceChildren(header);
      const tags = el("div", undefined, "thread-tags");
      for (const tag of item.tags) tags.append(el("small", displayText(tag)));
      if (tags.children.length) target.append(tags);
      const edits = el("div", undefined, "thread-actions");
      async function change(operation: () => Promise<unknown>) {
        for (const control of edits.children as HTMLCollectionOf<HTMLButtonElement>) control.disabled = true;
        try {
          await operation();
          await reload();
          if (visible(edits)) refresh();
        } catch (error) {
          if (visible(edits)) {
            for (const control of edits.children as HTMLCollectionOf<HTMLButtonElement>) control.disabled = false;
            $("dialog-error").textContent = (error as Error).message;
            $("dialog-error").hidden = false;
          }
        }
      }
      edits.append(button(item.pinned ? "Unpin" : "Pin", () => change(() => write(id, "", "PATCH", { pinned: !item.pinned }))),
        button(item.unread ? "Mark read" : "Mark unread", () => change(() => markRead(id, !item.unread))),
        button("Edit tags", () => editTags(item)),
        button("Usage", () => usage(id)));
      target.append(edits);
      const actions = el("div", undefined, "thread-actions");
      if (data.resumable) {
        const revertAction = button("Revert…", () => revert(data));
        revertAction.disabled = !data.revertPoints.length;
        actions.append(button("Fork…", () => fork(data)), revertAction,
          button("Inject message…", () => inject(item)), button("Compact…", () => compact(item)));
      } else target.append(hint("Open this chat to continue in its runtime. Fork, revert, inject and compact are unavailable here."));
      if (data.compaction) target.append(hint(`Compacted context · ${data.compaction.droppedMessages} earlier messages excluded`));
      if (data.canRedo) target.append(hint("Use /redo in the chat to restore a hidden turn."));
      actions.append(button(item.archived ? "Restore…" : "Archive…", () => manage(id, "archive")));
      // While a run is active, history-changing actions stay disabled. The
      // running chat can still be deleted, after its run has been stopped.
      const running = runningChat(id);
      if (running || (state.busy && !state.run)) for (const control of actions.children as HTMLCollectionOf<HTMLButtonElement>) control.disabled = true;
      actions.append(running ? button("Stop and delete…", () => manage(id, "stop-delete"), "danger")
        : button("Delete…", () => manage(id, "delete"), "danger"));
      if (state.busy && !state.run && !running) (actions.lastElementChild as HTMLButtonElement).disabled = true;
      target.append(actions);
      if (running || (state.busy && !state.run)) {
        target.append(hint(running ? "This chat is running. Stop the run to fork, revert, inject, compact or archive it."
          : "A run is active. Wait for it to finish to change this chat's history."));
      }
      target.append(el("h3", "Recent messages"));
      if (!data.recent.length) target.append(hint("No messages yet."));
      for (const entry of data.recent) {
        const message = el("div", undefined, "thread-excerpt");
        message.append(el("small", entry.role === "user" ? "You" : "Assistant"), el("p", displayText(entry.text)));
        target.append(message);
      }
    } catch (error) {
      if (visible(loading)) failure(target, error, () => detail(target, id, refresh, action, point));
    }
  }
  const runningChat = (id: string | undefined) => Boolean(state.runFor!(id));
  function manage(id: string | undefined, action?: ThreadAction, point?: number) {
    // Details stay readable during a run; history changes wait for it to end.
    if (action === "delete" && runningChat(id)) action = "stop-delete";
    if (!id || (runningChat(id) && action && action !== "stop-delete")) return;
    const root = el("div", undefined, "thread-preview");
    sheet("Chat details", root);
    void detail(root, id, () => manage(id), action, point);
  }

  async function confirmRemoval(data: ThreadPickerDetail, action: "archive" | "delete", loading: HTMLElement, stopRun = false) {
    const item = data.summary;
    const queue = [...data.children];
    const seen = new Set([item.id]);
    // Never enable a destructive confirmation on a partial branch count.
    for (const id of queue) {
      if (seen.has(id)) continue;
      seen.add(id);
      loading.textContent = `Checking branches… ${seen.size - 1}`;
      const child = await api<ThreadPickerDetail>(endpoint(id) + "/preview");
      if (!visible(loading)) return;
      queue.push(...child.children);
    }
    const count = seen.size - 1;
    const remove = action === "delete";
    const verb = stopRun ? "Stop and delete" : remove ? "Delete" : item.archived ? "Restore" : "Archive";
    const branches = field("Branches", "descendants", "detach", { choices: [
      ["detach", remove ? "Keep all branches and detach them" : "Only this chat"],
      ["delete", `${verb} this chat and all ${count} branches`],
    ] });
    const warning = hint(stopRun ? "This stops the running turn, waits for its tools to finish and then permanently deletes the selected transcripts. Workspace files and checkpoints stay intact."
      : remove ? "This permanently deletes the selected transcripts. Workspace files and checkpoints stay intact."
      : item.archived ? "Restored chats appear in the sidebar again." : "Archived chats remain available under Archived in Resume chat.");
    if (remove && (item.worktree || count)) warning.append(" Worktree folders and Git branches are kept.");
    modal(`${verb} chat?`, verb + " chat", async form => {
      const cascade = form.get("descendants") === "delete";
      if (remove) {
        const stopping = stopRun && runningChat(item.id);
        // The stopped run must not reload the chat it is about to lose.
        if (stopping) state.stopDeleting = item.id;
        let deleted: string[];
        try {
          ({ deleted } = await write<{ deleted: string[] }>(item.id, "?descendants=" + (cascade ? "delete" : "detach") + (stopping ? "&stopRun=true" : ""), "DELETE", {}));
        } catch (error) {
          if (stopping && state.session?.id === item.id) void openSession(item.id);
          throw error;
        } finally { if (stopping) state.stopDeleting = null; }
        if (deleted.includes(state.session?.id!)) {
          $<HTMLTextAreaElement>("prompt").value = "";
          resetChat();
        }
        for (const id of deleted) clearChatDrafts(id);
      } else {
        const result = await write<{ updated: string[] }>(item.id, "", "PATCH", { archived: !item.archived, descendants: cascade });
        if (!item.archived && result.updated.includes(state.session?.id!)) resetChat();
      }
      await reload();
    }, count ? [branches, warning] : [warning], `“${title(item)}” · ${count} descendant branch${count === 1 ? "" : "es"}`);
    (branches.lastElementChild as HTMLSelectElement).onchange = event => {
      $("confirm").textContent = (event.target as HTMLSelectElement).value === "delete" ? `${verb} ${count + 1} chats` : verb + " chat";
    };
    if (remove) $("confirm").classList.add("thread-delete");
    $("cancel").focus();
  }

  function editTags(item: ThreadSummary) {
    const tags = field("Tags, separated by commas", "tags", item.tags.map(displayText).join(", "));
    modal("Edit tags", "Save tags", async form => {
      const values = (form.get("tags") as string).split(",").map(tag => tag.trim()).filter(Boolean);
      if (values.length > 16 || values.some(tag => !/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,39}$/u.test(tag))) {
        throw new Error("Use at most 16 tags of up to 40 characters. Start with a letter or digit.");
      }
      await write(item.id, "", "PATCH", { tags: values });
      await reload();
    }, [tags], "Letters, digits, spaces, dots, underscores and hyphens are allowed.");
    (tags.lastElementChild as HTMLInputElement).focus();
  }
  function points(data: ThreadPickerDetail, indexes: number[]) {
    return indexes.map((index): ChoiceOption => {
      const recent = data.recent.find(entry => entry.eventIndex === index);
      return [String(index), `Event ${index}` + (recent ? ` · ${recent.role === "user" ? "You" : "Assistant"} · ${displayText(recent.text).slice(0, 70)}` : "")];
    });
  }
  function fork(data: ThreadPickerDetail, point?: number) {
    const choices: ChoiceOption[] = [["", "Through last completed turn"], ...points(data, data.forkPoints)];
    const from = field("Copy through", "eventIndex", String(point ?? ""), { choices });
    const name = field("New chat name (optional)", "title");
    (name.lastElementChild as HTMLInputElement).maxLength = 100;
    const checkpoint = field("Checkpoint ID (optional)", "checkpointId");
    (checkpoint.lastElementChild as HTMLInputElement).maxLength = 128;
    modal("Fork chat", "Create fork", async form => {
      const checkpointId = (form.get("checkpointId") as string).trim();
      if (checkpointId && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(checkpointId)) throw new Error("Invalid checkpoint ID.");
      const { thread } = await write<{ thread: ThreadSummary }>(data.summary.id, "/fork", "POST", {
        eventIndex: form.get("eventIndex") === "" ? undefined : Number(form.get("eventIndex")),
        title: (form.get("title") as string).trim() || undefined, checkpointId: checkpointId || undefined,
      });
      await reload();
      await openSession(thread.id);
    }, [from, name, checkpoint], "Copy the conversation verbatim without calling a model. A checkpoint link does not restore files.");
  }
  function revert(data: ThreadPickerDetail) {
    const id = data.summary.id;
    const from = field("Hide starting at", "eventIndex", String(data.revertPoints.at(-1)), { choices: points(data, data.revertPoints) });
    const draft = id === state.session?.id ? $<HTMLTextAreaElement>("prompt").value : state.drafts.get(id);
    const fields: HTMLElement[] = [from];
    if (draft) fields.push(field("Replace my existing draft with the reverted prompt", "replace", false, { type: "checkbox" }));
    modal("Revert conversation?", "Revert messages", async form => {
      const { prompt } = await write<{ prompt: string }>(id, "/revert", "POST", { eventIndex: Number(form.get("eventIndex")) });
      await openSession(id);
      if (state.session?.id === id && (!draft || form.has("replace"))) {
        $<HTMLTextAreaElement>("prompt").value = displayText(prompt);
        $("prompt").dispatchEvent(new Event("input"));
      }
      await reload();
    }, fields, "Hide the selected user message and everything after it. Workspace files stay unchanged. Use /redo to restore one turn at a time. Sending a new message discards redo history.");
  }
  function inject(item: ThreadSummary) {
    const role = field("Role", "role", "user", { choices: [["user", "User"], ["assistant", "Assistant"]] });
    const content = field("Message", "content", "", { required: true, multiline: true, rows: 6 });
    modal("Inject message", "Add to transcript", async form => {
      const text = form.get("content") as string;
      if (!text.trim() || new TextEncoder().encode(text).length > 48 * 1024) throw new Error("Enter a message of up to 48 KiB.");
      await write(item.id, "/inject", "POST", { role: form.get("role"), content: text });
      await openSession(item.id);
      await reload();
    }, [role, content], `Append to “${title(item)}” without running the model. This becomes part of future context. Do not include credentials.`);
    (content.lastElementChild as HTMLTextAreaElement).focus();
  }
  function compact(item: ThreadSummary) {
    const keep = field("Recent messages to keep (optional)", "keep", "", { type: "number", min: 2, max: 10000 });
    const focus = field("Focus (optional)", "focus");
    (focus.lastElementChild as HTMLInputElement).maxLength = 2000;
    const force = field("Compact even if recently active", "force", false, { type: "checkbox" });
    modal("Compact context", "Compact", async form => {
      const result = await write<IdleCompactionResult>(item.id, "/compact", "POST", { force: form.has("force"),
        keepMessages: form.get("keep") ? Number(form.get("keep")) : undefined, focus: (form.get("focus") as string).trim() || undefined });
      notice(result.status === "compacted" ? `Next run excludes ${result.boundary.droppedMessages} earlier messages.` :
        "Compaction skipped · " + result.reason.replaceAll("-", " "));
    }, [keep, focus, force], "Keep the transcript intact and shorten the context for the next run. No files are changed.");
  }

  function usage(id: string | undefined, fields: Node[] = [], openLimits = false) {
    const root = el("div", undefined, "thread-usage");
    const tokens = el("div", undefined, "usage-pane");
    tokens.append(...fields, root);
    const limits = el("div", undefined, "usage-pane");
    const nav = el("div", undefined, "usage-switch");
    nav.setAttribute("role", "group");
    nav.ariaLabel = "Usage views";
    const tokenButton = button("Token usage", () => select(false));
    const limitButton = button("Limits", () => select(true));
    nav.append(tokenButton, limitButton);
    let lastCheck = 0;
    function select(showLimits: boolean) {
      tokens.hidden = showLimits;
      limits.hidden = !showLimits;
      tokenButton.setAttribute("aria-pressed", String(!showLimits));
      limitButton.setAttribute("aria-pressed", String(showLimits));
      if (showLimits && (!limits.childElementCount || Date.now() - lastCheck >= 60_000)) void loadLimits();
    }
    async function loadLimits() {
      lastCheck = Date.now();
      limits.replaceChildren(hint("Checking subscription limits…"));
      try {
        const { providers } = await api<{ providers: SubscriptionProvider[] }>("/api/usage/subscriptions");
        if (!visible(limits)) return;
        limits.replaceChildren();
        const header = el("div", undefined, "limit-heading");
        header.append(el("strong", "Subscription usage"), button("Refresh", loadLimits, "quiet-button"));
        limits.append(header, hint("Account limits across chats. Readings may be cached for up to a minute."));
        if (!providers.length) limits.append(hint("No subscription limits reported."));
        for (const provider of providers) {
          const card = el("section", undefined, "limit-provider");
          const title = el("h3");
          const glyph = ["codex", "claude", "antigravity", "opencode"].includes(provider.id) ? provider.id : "plugin";
          title.append(icon(glyph), displayText(provider.name));
          card.append(title);
          if (!provider.windows.length) card.append(hint(displayText(provider.unavailable || "Not reported")));
          for (const bucket of provider.windows) {
            const percent = bucket.usedPercent;
            if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
              card.append(hint("Usage unavailable"));
              continue;
            }
            const label = displayText(bucket.label);
            const line = el("div", undefined, "limit-heading");
            line.append(el("span", label), el("strong", percent.toLocaleString(undefined, { maximumFractionDigits: 1 }) + "% used"));
            const bar = el("progress");
            bar.max = 100;
            bar.value = percent;
            bar.ariaLabel = displayText(provider.name) + " · " + label;
            card.append(line, bar);
            if (Number.isFinite(Date.parse(bucket.resetAt!))) {
              card.append(hint("Resets " + new Date(bucket.resetAt!).toLocaleString()));
            }
          }
          limits.append(card);
        }
      } catch {
        if (visible(limits)) limits.replaceChildren(hint("Could not load subscription limits."), button("Retry", loadLimits));
      }
    }
    modal("Chat usage", "Done", () => {}, [nav, tokens, limits]);
    select(openLimits);
    $("cancel").hidden = true;
    async function load() {
      root.replaceChildren(hint("Loading usage…"));
      try {
        const [data, limits] = await Promise.all([api<ThreadUsageBreakdown>(endpoint(id!) + "/usage"), api<RateLimits>("/api/usage/rate-limits").catch((): RateLimits => ({}))]);
        if (visible(root)) root.replaceChildren(renderUsage(ui, data, limits.providers, displayText));
      } catch (error) {
        if (visible(root)) failure(root, error, load);
      }
    }
    if (id) void load();
    else root.append(hint("No recorded runs yet."));
  }

  function context() {
    const projectId = activeProject()?.id;
    const paths = field("Workspace-relative paths (one per line)", "paths", "", { multiline: true, rows: 2 });
    const budget = field("Map token budget", "budget", 1024, { type: "number", min: 64, max: 16384, required: true });
    const result = el("div", undefined, "thread-preview");
    const root = el("div", undefined, "thread-context");
    const refresh = button("Preview", load);
    root.append(paths, budget, refresh, result);
    sheet("Workspace context", root);
    async function load() {
      const input = budget.lastElementChild as HTMLInputElement;
      if (!input.reportValidity()) return;
      const files = (paths.lastElementChild as HTMLTextAreaElement).value.split("\n").map(line => line.trim()).filter(Boolean);
      if (files.length > 32 || files.some(path => path.startsWith("/") || path.split("/").includes("..") || path.length > 1024)) {
        result.replaceChildren(hint("Use up to 32 paths inside the workspace."));
        return;
      }
      const rules = new URLSearchParams({ projectId } as Record<string, string>);
      const map = new URLSearchParams({ projectId, budget: input.value } as Record<string, string>);
      for (const path of files) { rules.append("path", path); map.append("focus", path); }
      result.replaceChildren(hint("Loading workspace context…"));
      refresh.disabled = true;
      try {
        const [policy, repo] = await Promise.all([api<{ rules: RulePreview[] }>("/api/context/rules?" + rules), api<RepoMap>("/api/context/repo-map?" + map)]);
        if (!visible(root)) return;
        result.replaceChildren(el("h3", "Rules"));
        if (!policy.rules.length) result.append(hint("No rules found."));
        for (const rule of policy.rules) result.append(el("p", displayText(rule.name) + " · " +
          (rule.omitted ? "Omitted" : rule.active ? "Active" : "Inactive") + " · " + displayText(rule.activation)));
        result.append(el("h3", "Repository map"), hint(`${repo.files.length} of ${repo.totalFiles} files · ${repo.tokens} tokens${repo.truncated ? " · Truncated" : ""}`));
        for (const file of repo.files) result.append(el("p", `${displayText(file.path)} · ${file.symbols.length} symbols`));
      } catch (error) {
        if (visible(root)) failure(result, error, load);
      } finally { refresh.disabled = false; }
    }
    void load();
  }
  $("thread-picker-open").onclick = picker;
  $("thread-manage").onclick = () => {
    $<HTMLDetailsElement>("chat-actions").open = false;
    manage(state.session?.id);
  };
  return { picker, manage, shown, usage, context, markRead, api };
}
