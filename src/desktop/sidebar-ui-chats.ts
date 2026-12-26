import type { ChoiceOption, RequestFailure } from "./renderer-types.js";
import type { ChatListUi } from "./sidebar-ui-list.js";
import type { OpenSession, SavedSession, SidebarDeps, TimelineMessage } from "./sidebar-ui-types.js";

// The open chat: opens it where the user stopped reading or at a message, starts a new one, links a
// branch to its source, and reverts or edits messages.

/** An edited chat. `continueSession` asks for a new model run. */
interface EditedSession extends OpenSession {
  continueSession?: boolean;
}

interface OpenSessionOptions {
  expectedProjectId?: string;
  fromRoute?: boolean;
  /** Drops the result when the caller has moved on. */
  isStale?: () => boolean;
  findQuery?: string;
  /** Keeps the current view, for a lane that opens its chat beside the others. */
  stay?: boolean;
}

/** Scroll position of a chat, relative to the first visible message. */
interface ReadingPosition {
  top: number;
  index: string | undefined;
  offset: number | undefined;
}

export function worktreeMessage(error: RequestFailure) {
  switch ((error as RequestFailure).code) {
    case "not_trusted": return "Trust this project to create a worktree.";
    case "not_a_git_repository":
    case "not_git_repository": return "This project is not a Git repository.";
    case "worktree_limit": return "This project already has eight worktrees. Remove one before creating another.";
    case "worktree_failed": return "Git could not create the worktree. " + (error as RequestFailure).message;
    default: return (error as RequestFailure).message;
  }
}

export type ChatsUi = ReturnType<typeof mountChats>;

export function mountChats(deps: SidebarDeps, { renderSessions, refreshSessions }: ChatListUi) {
  const {
    displayText, $, request, state, el, button, chatFind, notice, cancelRouteRestore, show, activeProject, pendingHandoff, vendorDrafts,
    composerKey, clearChatDrafts, focusComposer, resetCodeComposer, loadCommands, closeMentions, modal, field, renderSources, renderModel,
  } = deps;

  // ---- Branches ------------------------------------------------------------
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

  // ---- Open a chat ---------------------------------------------------------
  // Keep a bounded set of reading positions, never whole offscreen chat trees.
  const readingPositions = new Map<string, ReadingPosition>();
  function renderChat(stay = false) {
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
    if (!stay) show("chat", { cancelRestore: false });
    const saved = readingPositions.get(state.session?.id!);
    const anchor = saved?.index && deps.responseNode(saved.index);
    scroll.scrollTop = anchor ? scroll.scrollTop + anchor.getBoundingClientRect().top -
      scroll.getBoundingClientRect().top - saved.offset! : saved?.top ?? scroll.scrollHeight;
    deps.syncJump();
  }

  function selectSession(session: OpenSession, stay = false) {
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
    renderChat(stay);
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
    { expectedProjectId, fromRoute = false, isStale, findQuery, stay = false }: OpenSessionOptions = {}): Promise<OpenSession | null> {
    if (id !== state.session?.id && !deps.workbench.leaveEditor()) return null;
    if (!fromRoute) cancelRouteRestore();
    if (deps.navigationLocked() || (deps.currentView.running && id === state.session?.id)) {
      if (id === state.session?.id) {
        if (!stay) show("chat", { cancelRestore: !fromRoute });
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
      selectSession(session, stay);
      if (alreadyVisible) await deps.threads.shown();
      if (generation !== state.tracking || isStale?.()) return null;
      revealChatEvent(eventIndex, findQuery);
      return session;
    } catch (error) { notice((error as RequestFailure).message); return null; }
  }

  // ---- Revert and edit messages --------------------------------------------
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

  // ---- New chats -----------------------------------------------------------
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

  $("new").onclick = () => newChat();

  return { renderBranchOrigin, openSession, revertMessage, editMessage, newChat, resetChat };
}
