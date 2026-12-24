import { contextFiles } from "./composer-ui-prompt.js";
import type { InsertionsUi } from "./composer-ui-insert.js";
import type { PromptUi } from "./composer-ui-prompt.js";
import type { CodeComposerState, ComposerDeps, SendOverride } from "./composer-ui-types.js";
import type { ApiError, ContextDraft, DraftState, SessionEvent } from "./renderer-types.js";

// Drafts of all chats: sending the current one, saving them in local storage, stashes and the prompt
// history.

/** A draft in local storage, with its stashes and when it last changed. */
interface StoredDraft extends DraftState { stashes?: DraftState[]; updatedAt?: number }
interface RestoredDraft {
  text: string;
  at?: number;
  /** Its files were looked up on the server. */
  checked?: boolean;
}
/** Walks through the prompt history. `original` is the draft it started from, at index -1. */
interface Recall { key: string; original: DraftState; items: DraftState[]; index: number }
/** Saved user messages come as transcript messages, or as events from an older server. */
type HistoryEvent = Pick<SessionEvent, "role" | "content" | "attachments" | "background" | "reverted">;

export function mountDrafts(deps: ComposerDeps, codeComposer: CodeComposerState, {
  composerKey, inlinePrompt, pendingContext, snapshotPrompt, unsentPastes, restorePrompt, focusComposer, renderAttachmentDraft, rich,
}: PromptUi, { resetCodeComposer }: InsertionsUi) {
  const { ariaShortcut, $, request, state, el, notice, closeMentions, modal } = deps;

  // ---- Cleanup -------------------------------------------------------------
  // Only paths created by this window and never sent are eligible. A draft can
  // move between the editor, history, a follow-up and a retry in the same turn.
  let discardScheduled = false;
  function discardUnusedPastes() {
    if (!unsentPastes.size || discardScheduled) return;
    discardScheduled = true;
    queueMicrotask(() => {
      discardScheduled = false;
      const unused = new Set(unsentPastes);
      function keep(context: ContextDraft | undefined) {
        for (const token of context ?? []) if (token.file) unused.delete(token.file.path);
      }
      for (const context of state.contextDrafts.values()) keep(context);
      for (const drafts of promptStashes.values()) for (const draft of drafts) keep(draft.context);
      keep(recall?.original.context);
      for (const card of deps.guidanceCards.values()) keep(card.draft?.context);
      for (const view of deps.runs.values()) keep(view.sentDraft?.context);
      for (const failure of deps.failedSends.values()) {
        for (const file of failure.attachments) unused.delete(file.path);
      }
      for (const path of unused) {
        unsentPastes.delete(path);
        void request("/api/attachments/pasted-image/discard", "POST", { path }).catch(() => {
          // The cache also expires files if cleanup is unavailable.
        });
      }
    });
  }

  function clearChatDrafts(key: string) {
    state.drafts.delete(key);
    state.contextDrafts.delete(key);
    promptStashes.delete(key);
    if (recall?.key === key) clearRecall();
    for (const failure of deps.failedSends.values()) if (failure.key === key) deps.removeFailure(failure);
    deps.outcomes.delete(key);
    deps.followUps.clearSession(key);
    discardUnusedPastes();
  }

  // ---- Sending -------------------------------------------------------------
  $("composer").onsubmit = event => {
    event.preventDefault();
    submitDraft();
  };
  function submitDraft(override?: SendOverride) {
    deps.syncDraft();
    if ($<HTMLButtonElement>("send").disabled) return false;
    if (override === "after" && !deps.canQueueAfterRun()) {
      notice("Queue after run requires an active chat and follow-ups enabled in Settings.", "warning");
      return true;
    }
    deps.closeSlash();
    closeMentions();
    resetCodeComposer();
    const prompt = $<HTMLTextAreaElement>("prompt").value.trim();
    clearRecall();
    const action = deps.sendAction(override);
    if (action === "Queue after run") deps.followUps.queueAfterRun(state.session!.id, prompt);
    else if (action === "Send") void deps.runChat(prompt);
    else void deps.guidance.send(prompt, action.toLowerCase());
    return true;
  }

  // ---- Saved drafts --------------------------------------------------------
  // Session IDs are unique. Unsent new chats use draft:<projectId>. Store
  // references only, never clipboard bytes, expanded skills or approval data.
  const promptStashes = new Map<string, DraftState[]>();
  const draftStore = "penguin.draft.v1";
  let draftTimer: ReturnType<typeof setTimeout> | undefined;
  let draftWarning = false;
  // When each draft last changed, and which ones came from an earlier window.
  const draftTimes = new Map<string, { content: string; at?: number }>();
  const restoredDrafts = new Map<string, RestoredDraft>();
  function restoreSavedDrafts() {
    let requeued = 0;
    try {
      // Stored by an earlier window and therefore unchecked.
      const saved = JSON.parse(localStorage.getItem(draftStore) || "[]") as Array<[key: unknown, draft: Partial<StoredDraft> | null]>;
      function valid<T extends Partial<DraftState>>(draft: T | null | undefined): draft is T & DraftState {
        return typeof draft?.text === "string" && Array.isArray(draft.context) &&
          draft.context.every(token => Number.isInteger(token?.at) && token.at >= 0 &&
            typeof token.text === "string" && draft.text!.slice(token.at, token.at + token.text.length) === token.text &&
            (!token.file || (typeof token.file.path === "string" && typeof token.file.name === "string")));
      }
      for (const [key, draft] of saved) {
        if (typeof key !== "string" || !valid(draft)) continue;
        if (draft.text) state.drafts.set(key, draft.text);
        if (draft.context.length) state.contextDrafts.set(key, draft.context);
        if (Array.isArray(draft.stashes)) {
          const stashes = draft.stashes.filter(valid);
          requeued += stashes.filter(item => item.queued).length;
          if (stashes.length) promptStashes.set(key, stashes.map(({ queued, ...item }) => item));
        }
        if (draft.text || draft.context.length) restoredDrafts.set(key, { text: draft.text, at: draft.updatedAt });
        draftTimes.set(key, { content: JSON.stringify([draft.text, draft.context]), at: draft.updatedAt });
      }
      $<HTMLTextAreaElement>("prompt").value = state.drafts.get(composerKey()) ?? "";
      state.drafts.delete(composerKey());
    } catch { /* Local storage may be unavailable or from an older client. */ }
    // A queue never sends by itself after a restart.
    if (requeued) notice(requeued + (requeued === 1 ? " queued follow-up is" : " queued follow-ups are") + " now stashed · Open History to restore.", "info");
  }

  function refreshRestoredDraft() {
    const key = composerKey();
    const draft = restoredDrafts.get(key);
    if (draft && draft.text !== $<HTMLTextAreaElement>("prompt").value) restoredDrafts.delete(key);
    const note = $("draft-restored");
    note.hidden = !restoredDrafts.has(key);
    if (note.hidden) return;
    const minutes = Math.floor((Date.now() - draft!.at!) / 60000);
    note.firstElementChild!.textContent = "Draft restored" + (!Number.isFinite(minutes) ? "" : minutes < 1 ? " · just now"
      : minutes < 60 ? " · " + minutes + " min ago" : minutes < 1440 ? " · " + Math.floor(minutes / 60) + " h ago"
      : " · " + Math.floor(minutes / 1440) + " d ago");
    if (draft!.checked) return;
    draft!.checked = true;
    // Only references were saved. Say which files are gone before sending.
    for (const token of pendingContext()) {
      if (!token.file) continue;
      const { path, kind } = token.file;
      request("/api/attachments", "POST", { attachments: [{ path, kind }] }).catch((error: ApiError) => {
        if (error.status !== 400 && error.status !== 404) return;
        token.file!.missing = true;
        if (composerKey() === key && pendingContext().some(item => item.file === token.file)) renderAttachmentDraft(false);
      });
    }
  }
  $("draft-discard").onclick = () => {
    restoredDrafts.delete(composerKey());
    restorePrompt({ text: "" });
    $("action-announcement").textContent = "Draft discarded";
  };

  function scheduleDraftSave() {
    const count = promptStashes.get(composerKey())?.length;
    $("stash-count").textContent = count ? " · " + count + " stashed" : "";
    refreshRestoredDraft();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDrafts, 400);
  }

  function saveDrafts() {
    if (!state.boot) return;
    const current = composerKey();
    const keys = new Set([...promptStashes.keys(), ...state.contextDrafts.keys(), ...state.drafts.keys(),
      ...[...deps.guidanceCards.values()].filter(card => card.afterRun).map(card => card.session!)]);
    keys.delete(current);
    keys.add(current);
    const saved: Array<[key: string, draft: StoredDraft]> = [];
    function reference({ text, context, stashed, queued }: DraftState): DraftState {
      return { text, stashed, queued, context: context.map(({ at, text, excerpt, file, skill }) =>
        ({ at, text, excerpt, skill, file: file && { path: file.path, id: file.id, name: file.name, kind: file.kind } })) };
    }
    for (const key of keys) {
      const text = key === current ? $<HTMLTextAreaElement>("prompt").value : state.drafts.get(key) ?? "";
      const draft = reference({ text, context: state.contextDrafts.get(key) ?? [] });
      const queued = deps.queuedFor(key).map(card => ({ ...card.draft!, stashed: true, queued: true }));
      const stashes = [...queued, ...promptStashes.get(key) ?? []].slice(0, 20).map(reference);
      if (!text && !draft.context.length && !stashes.length) {
        draftTimes.delete(key);
        continue;
      }
      const content = JSON.stringify([draft.text, draft.context]);
      if (draftTimes.get(key)?.content !== content) draftTimes.set(key, { content, at: Date.now() });
      saved.push([key, { ...draft, stashes, updatedAt: draftTimes.get(key)!.at }]);
    }
    try {
      localStorage.setItem(draftStore, JSON.stringify(saved.slice(-200)));
    } catch {
      if (!draftWarning) notice("Drafts could not be saved on this device.", "warning");
      draftWarning = true;
    }
  }
  window.addEventListener("pagehide", saveDrafts);

  // ---- Stashes and history -------------------------------------------------
  let recall: Recall | null | undefined;
  function clearRecall() {
    if (!recall) return;
    recall = null;
    discardUnusedPastes();
  }
  function stashPrompt(draft: DraftState) {
    const key = composerKey();
    const items = promptStashes.get(key) ?? [];
    promptStashes.set(key, [{ ...draft, stashed: true }, ...items].slice(0, 20));
    if (items.length >= 20) discardUnusedPastes();
  }

  function promptHistory(): DraftState[] {
    const items = [...(promptStashes.get(composerKey()) ?? [])];
    if (deps.currentView.running && deps.currentView.sentDraft) items.push(deps.currentView.sentDraft);
    const timeline: HistoryEvent[] = state.session?.timeline ?? state.session?.events ?? [];
    for (let i = timeline.length - 1; i >= 0; i--) {
      const item = timeline[i];
      if (item.role !== "user" || item.background || item.reverted || (!item.content && !item.attachments?.length)) continue;
      const text = item.content ?? "";
      items.push({ text, context: (item.attachments ?? []).map(file => ({ file, text: "", at: text.length })) });
    }
    return items;
  }

  function recallPrompt(direction: number) {
    const input = $<HTMLTextAreaElement>("prompt");
    if (input.selectionStart !== input.selectionEnd || state.picking || codeComposer.open) return false;
    if (direction < 0 && input.value.slice(0, input.selectionStart).includes("\n")) return false;
    if (direction > 0 && input.value.slice(input.selectionEnd).includes("\n")) return false;
    if (recall?.key !== composerKey()) clearRecall();
    if (!recall) {
      if (direction > 0) return false;
      const items = promptHistory();
      if (!items.length) return false;
      recall = { key: composerKey(), original: snapshotPrompt(), items, index: -1 };
    }
    const index = Math.max(-1, Math.min(recall.items.length - 1, recall.index - direction));
    const next = index < 0 ? recall.original : recall.items[index];
    recall.index = index;
    restorePrompt(next);
    if (index < 0) clearRecall();
    return true;
  }

  function openPromptHistory() {
    if (state.picking || codeComposer.open) return notice("Finish inserting code or context first.", "warning");
    closeMentions();
    deps.closeSlash();
    const key = composerKey();
    const items = promptHistory();
    const search = el("input");
    search.id = "prompt-history-search";
    search.type = "search";
    search.placeholder = "Search prompts and attachments";
    search.ariaLabel = search.placeholder;
    const list = el("select");
    list.id = "prompt-history-list";
    list.size = 6;
    list.ariaLabel = "Prompts in this chat";
    const preview = el("pre", "", "prompt-preview");
    preview.id = "prompt-history-preview";
    preview.setAttribute("aria-live", "polite");
    preview.setAttribute("aria-atomic", "true");
    search.setAttribute("aria-controls", list.id + " " + preview.id);
    list.setAttribute("aria-controls", preview.id);
    const describe = (item: DraftState) => [item.text, ...contextFiles(item.context).map(file => file.name)].filter(Boolean).join("\n");
    // Without a selection the value is empty, and Number("") would pick the first prompt.
    const selectedItem = (): DraftState | undefined => list.value === "" ? undefined : items[Number(list.value)];
    function update() {
      const item = selectedItem();
      preview.textContent = item ? describe(item) : items.length ? "No matching prompts." : "No messages or stashes in this chat yet.";
    }
    function filter() {
      const query = search.value.trim().toLowerCase();
      list.replaceChildren();
      items.forEach((item, index) => {
        const text = describe(item);
        if (text.toLowerCase().includes(query)) list.add(new Option((item.stashed ? "Stashed · " : "") + text.slice(0, 160), String(index)));
      });
      list.selectedIndex = list.options.length ? 0 : -1;
      update();
    }
    search.oninput = filter;
    search.onkeydown = event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      list.selectedIndex = Math.min(list.length - 1, Math.max(0, list.selectedIndex + (event.key === "ArrowDown" ? 1 : -1)));
      update();
    };
    list.onchange = update;
    list.ondblclick = () => $<HTMLFormElement>("dialog-form").requestSubmit();
    filter();
    modal("Prompt history", "Restore prompt", () => {
      const item = selectedItem();
      if (!item) throw new Error("Choose a prompt first.");
      if (composerKey() !== key) throw new Error("Chat changed. Reopen prompt history.");
      const current = snapshotPrompt();
      if (current.text || current.context.length) stashPrompt(current);
      clearRecall();
      restorePrompt(item, false);
      $("dialog").addEventListener("close", () => focusComposer(), { once: true });
    }, [search, list, preview], "Restoring a prompt stashes your current draft in this window.");
    search.focus();
  }

  $("prompt-history").onclick = openPromptHistory;
  for (const editor of [inlinePrompt, $("prompt"), rich.root]) {
    editor.setAttribute("aria-keyshortcuts", (["cycle", "history", "stash"] as const).map(ariaShortcut).join(" "));
  }

  return {
    discardUnusedPastes, clearChatDrafts, submitDraft, promptStashes, restoreSavedDrafts, scheduleDraftSave, clearRecall, stashPrompt,
    recallPrompt, openPromptHistory,
  };
}
