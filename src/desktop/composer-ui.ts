import { isCodePaste, mountComposerMarkdown } from "./composer-markdown.js";
import type { RenderMode } from "./composer-markdown.js";
import type {
  ApiError, ComposerAttachment, ContextDraft, ContextToken, DraftState, RendererDeps, RunView, SessionEvent, ShortcutKey, SourceKind,
} from "./renderer-types.js";
import type { FailedSend } from "./run-cockpit-ui.js";
import type { SourceReference } from "../sources.js";

type SendOverride = "alternate" | "after";
interface TextRange { start: number; end: number }
/** A draft to show in the editor. Without `context` it has no chips. */
type PromptDraft = Pick<DraftState, "text"> & Partial<Pick<DraftState, "context">>;
/** The chat or project that a file preview is authorized against. */
interface AttachmentContext { projectId?: string; session?: string }
/** What a chip shows. Only files and folders have a path. */
interface AttachmentSource {
  name: string;
  kind: SourceKind | "skill" | "plugin" | "session";
  path?: string;
  missing?: boolean;
}
/** A file before the server has checked it. A dropped path has neither a name nor a kind yet. */
type PickedSource = Pick<SourceReference, "path"> & Partial<SourceReference>;
/** What a reader of new attachments gets. It adds the files it stored itself to `created`. */
interface AttachmentSelection {
  existing: ComposerAttachment[];
  created: PickedSource[];
  /** Throws when the draft is no longer the one the selection started from. */
  checkDraft(): void;
}

/** A message in the guidance tray. Only follow-ups for after the run (`afterRun`) always have a draft and a chat. */
interface GuidanceCard { session?: string; afterRun?: boolean; draft?: DraftState }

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

/** The code block editor. The replaced range and `dismissedAt` are offsets into the prompt. */
interface CodeComposerState {
  open: boolean;
  replaceStart: number | null;
  replaceEnd: number | null;
  /** Start of a fence whose editor was closed. It does not open again for that fence. */
  dismissedAt: number | null;
  fromBackticks: boolean;
}
interface CodeComposerOptions extends Partial<TextRange> { initialCode?: string; lang?: string; fromBackticks?: boolean }

export interface ComposerDeps extends Pick<RendererDeps, "$" | "icon" | "request" | "state" | "el" | "button" | "notice" | "activeProject" | "modal"> {
  ariaShortcut(key: ShortcutKey): string;
  closeMentions(): void;
  // The composer is mounted before the modules that own these, so read them only when they are used.
  readonly syncDraft: () => void;
  readonly syncControls: () => void;
  readonly canQueueAfterRun: () => boolean;
  readonly sendAction: (override?: SendOverride) => string;
  readonly runs: ReadonlyMap<string, Pick<RunView, "sentDraft">>;
  readonly guidanceCards: ReadonlyMap<string | undefined, GuidanceCard>;
  readonly failedSends: ReadonlyMap<string, FailedSend>;
  readonly sameAttachments: (left: readonly ComposerAttachment[], right: readonly ComposerAttachment[]) => boolean;
  readonly removeFailure: (failure: FailedSend) => void;
  readonly runChat: (prompt: string) => Promise<unknown>;
  /** Follow-ups that wait for the chat's run to end, in sending order. */
  readonly queuedFor: (session: string) => GuidanceCard[];
  readonly currentView: Pick<RunView, "running" | "sentDraft">;
  readonly guidance: { send(text: string, mode?: string): Promise<void> };
  readonly followUps: { queueAfterRun(session: string, text: string): void; clearSession(session: string): void };
  readonly updateMentions: (explicitSearch?: boolean) => void;
  readonly openSkillPicker: (tab: "skills" | "plugins", preferred?: string) => void;
  readonly closeSlash: () => void;
  readonly updateSlash: () => void;
  readonly updateCommandHint: () => void;
}

export function mountComposer(deps: ComposerDeps) {
  const {
    ariaShortcut, $, icon, request, state, el, button, notice, activeProject, closeMentions, modal,
  } = deps;

  function composerKey() {
    return state.session?.id ?? `draft:${activeProject()?.id ?? ""}`;
  }

  // Context offsets refer to the plain prompt. A picked file occupies no text,
  // while a mention carries its literal @ token through to the runtime.
  const inlinePrompt = $("pending-attachments");
  const chipTokens = new WeakMap<Node, ContextToken>();
  let renderedPrompt = "";
  let renderedKey: string | undefined;
  const pendingContext = () => state.contextDrafts.get(composerKey()) ?? [];
  // Files at a mention's leading edge must render before its text is consumed.
  const byPosition = (a: ContextToken, b: ContextToken) => a.at - b.at || a.text.length - b.text.length;
  function contextFiles(tokens: ContextDraft) {
    return [...new Map(tokens.filter(t => t.file).map((t): [string, ComposerAttachment] => [t.file!.path, t.file!])).values()];
  }
  const pendingAttachments = () => contextFiles(pendingContext());
  const attachedSkills = (context: ContextDraft) => context.filter(token => token.skill && !token.skill.command);
  const promptEditor = () => rich.active ? rich.root : inlinePrompt.hidden ? $("prompt") : inlinePrompt;
  function snapshotPrompt(): DraftState {
    return { text: $<HTMLTextAreaElement>("prompt").value, context: pendingContext() };
  }

  // Only paths created by this window and never sent are eligible. A draft can
  // move between the editor, history, a follow-up and a retry in the same turn.
  const unsentPastes = new Set<string>();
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
    deps.followUps.clearSession(key);
    discardUnusedPastes();
  }

  function setContext(tokens: ContextDraft, key = composerKey()) {
    const previous = state.contextDrafts.get(key);
    if (tokens.length) state.contextDrafts.set(key, tokens);
    else state.contextDrafts.delete(key);
    if (unsentPastes.size && previous && previous !== tokens &&
        previous.some(t => t.file && unsentPastes.has(t.file.path) && !tokens.some(next => next.file === t.file))) {
      discardUnusedPastes();
    }
  }

  function restorePrompt({ text, context = [] }: PromptDraft, focus = true) {
    $<HTMLTextAreaElement>("prompt").value = text;
    setContext(context);
    closeMentions();
    deps.closeSlash();
    renderAttachmentDraft(true, "restore");
    deps.updateSlash();
    deps.updateMentions();
    deps.updateCommandHint();
    if (focus) focusComposer();
  }

  function editContext(tokens: ContextDraft) {
    setContext(tokens);
    renderAttachmentDraft(false);
    $("prompt").dispatchEvent(new Event("input"));
    if (!codeComposer.open) focusComposer();
  }

  function focusComposer(options?: FocusOptions): void {
    if (rich.active) return rich.focus(options);
    const input = $<HTMLTextAreaElement>("prompt");
    const editor = promptEditor();
    editor.focus(options);
    if (editor !== inlinePrompt || document.activeElement !== inlinePrompt) return;
    const selection = getSelection()!;
    let at = input.selectionEnd;
    for (const node of editor.childNodes) {
      const token = chipTokens.get(node);
      const length = token ? token.text.length : node.textContent!.length;
      if (at < length) {
        if (token) selection.collapse(editor, [...editor.childNodes].indexOf(node));
        else selection.collapse(node, at);
        return;
      }
      at -= length;
    }
    selection.collapse(editor, editor.childNodes.length);
  }

  function mintChip(token: ContextToken) {
    const input = $<HTMLTextAreaElement>("prompt");
    const context = { projectId: state.session?.projectId ?? activeProject()?.id, session: state.session?.id };
    const source: AttachmentSource = token.skill ? { name: token.skill.command ? token.text : token.skill.name, kind: "skill" }
      : token.file ?? (token.excerpt ? { name: token.excerpt, kind: "session" } : { name: token.text, kind: "plugin" });
    const chip: HTMLElement = attachmentItem(source, context, () => {
      if (state.picking) return;
      const current = chipTokens.get(chip)!;
      const remaining = pendingContext().filter(t => t !== current).map(t => t.at > current.at
        ? { ...t, at: t.at - current.text.length } : t);
      input.setRangeText("", current.at, current.at + current.text.length, "end");
      editContext(remaining);
      $("action-announcement").textContent = "Removed " + source.name;
    });
    if (token.skill || source.kind === "plugin") {
      const reopen = button(source.name, () => deps.openSkillPicker(token.skill ? "skills" : "plugins",
        token.skill?.id ?? token.text.slice(1)), "quiet-button attachment-name");
      reopen.title = "Browse " + source.kind + "s";
      chip.querySelector(".attachment-name")!.replaceWith(reopen);
    }
    if (token.excerpt) {
      const expand = button(source.name, () => {
        const current = chipTokens.get(chip)!;
        input.setSelectionRange(current.at, current.at);
        editContext(pendingContext().filter(t => t !== current));
      }, "quiet-button attachment-name");
      expand.ariaLabel = "Edit excerpt from " + source.name;
      chip.title = expand.ariaLabel;
      chip.querySelector(".attachment-name")!.replaceWith(expand);
    }
    chip.contentEditable = "false";
    chip.dataset.kind = source.kind;
    chipTokens.set(chip, token);
    return chip;
  }

  // `mode` says where a change came from. See render() in composer-markdown.ts.
  function renderAttachmentDraft(refresh = true, mode: RenderMode = "keep") {
    const input = $<HTMLTextAreaElement>("prompt");
    const focused = document.activeElement === promptEditor();
    const formatted = rich.render(composerKey(), mode);
    const tokens = pendingContext();
    renderedKey = composerKey();
    renderedPrompt = input.value;
    inlinePrompt.replaceChildren();
    inlinePrompt.hidden = formatted || !tokens.length;
    input.hidden = formatted || !!tokens.length;
    if (!inlinePrompt.hidden) {
      let start = 0;
      for (const token of tokens) {
        inlinePrompt.append(input.value.slice(start, token.at), mintChip(token));
        start = token.at + token.text.length;
      }
      inlinePrompt.append(input.value.slice(start));
    }
    if (focused) focusComposer({ preventScroll: true });
    if (refresh) deps.syncDraft();
  }

  // Keep the textarea API for slash commands, quotes and other programmatic
  // edits. Rebase intact chips around the changed range, dropping replaced mentions.
  function syncPromptContext() {
    const value = $<HTMLTextAreaElement>("prompt").value;
    if (renderedKey !== composerKey()) return renderAttachmentDraft(false, "restore");
    const plain = !rich.active && !pendingContext().length && inlinePrompt.hidden;
    if (plain || (renderedPrompt === value && inlinePrompt.hidden === (rich.active || !pendingContext().length))) {
      renderedPrompt = value;
      if (rich.wants(typed)) renderAttachmentDraft(false, "type");
      return;
    }
    let left = 0, right = 0;
    while (left < value.length && renderedPrompt[left] === value[left]) left++;
    while (right < Math.min(value.length, renderedPrompt.length) - left &&
      renderedPrompt.at(-1 - right) === value.at(-1 - right)) right++;
    const delta = value.length - renderedPrompt.length;
    const tokens: ContextDraft = [];
    for (const token of pendingContext()) {
      if (token.at + token.text.length <= left) tokens.push(token);
      else if (token.at >= renderedPrompt.length - right) tokens.push({ ...token, at: token.at + delta });
      else if (!token.text) tokens.push({ ...token, at: left });
    }
    setContext(tokens);
    renderAttachmentDraft(false, typed ? "type" : "sync");
  }

  function storeDraft(text: string, tokens: ContextDraft) {
    renderedPrompt = $<HTMLTextAreaElement>("prompt").value = text;
    const removed = pendingContext().length - tokens.length;
    if (removed > 0) $("action-announcement").textContent = removed === 1 ? "Context item removed" : removed + " context items removed";
    setContext(tokens);
  }

  const inlineBlocks = new Set(["DIV", "P", "LI", "OL", "UL", "PRE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6"]);
  // Read only text and chips minted by this renderer, never pasted markup.
  function readInlinePrompt(edit: boolean) {
    const selection = getSelection()!;
    const input = $<HTMLTextAreaElement>("prompt");
    const tokens: ContextDraft = [];
    let text = "", anchor: number | undefined, focus: number | undefined;
    function point(node: Node, offset: number) {
      if (selection.anchorNode === node && selection.anchorOffset === offset) anchor = text.length;
      if (selection.focusNode === node && selection.focusOffset === offset) focus = text.length;
    }
    function visit(node: Node) {
      const token = chipTokens.get(node);
      if (token) {
        const current = { ...token, at: text.length };
        tokens.push(current);
        text += token.text;
        if (edit) chipTokens.set(node, current);
      } else if (node.nodeType === Node.TEXT_NODE) {
        if (selection.anchorNode === node) anchor = text.length + selection.anchorOffset;
        if (selection.focusNode === node) focus = text.length + selection.focusOffset;
        text += (node as Text).data;
      } else if (node.nodeName === "BR") {
        if (node.nextSibling) text += "\n";
      } else {
        // Enter and IME edits can create sibling blocks. An empty block with
        // a placeholder BR still represents a line, unlike an empty text node.
        let previous: Node | undefined;
        point(node, 0);
        node.childNodes.forEach((child, i) => {
          if (child.nodeType === Node.TEXT_NODE && !(child as Text).data) {
            point(child, 0);
          } else {
            if (previous && (inlineBlocks.has(previous.nodeName) || inlineBlocks.has(child.nodeName))) text += "\n";
            visit(child);
            previous = child;
          }
          point(node, i + 1);
        });
      }
    }
    visit(inlinePrompt);
    if (edit) {
      if (text.length > input.maxLength) {
        renderAttachmentDraft();
        return notice("Message too long. Use up to 48000 characters.", "warning");
      }
      storeDraft(text, tokens);
    }
    if (anchor !== undefined && focus !== undefined) {
      const start = Math.min(anchor, focus), end = Math.max(anchor, focus);
      if (input.selectionStart !== start || input.selectionEnd !== end) input.setSelectionRange(start, end);
    }
    if (edit) {
      if (!tokens.length) renderAttachmentDraft(false);
      input.dispatchEvent(new InputEvent("input", { inputType: "insertText" }));
    }
  }

  inlinePrompt.oninput = () => readInlinePrompt(true);
  document.addEventListener("selectionchange", () => {
    if (document.activeElement === inlinePrompt) readInlinePrompt(false);
  });

  // Replace draft text and move the context chips behind it along.
  function replaceRange(range: TextRange, text: string, token?: Omit<ContextToken, "at">) {
    const input = $<HTMLTextAreaElement>("prompt");
    const delta = text.length - (range.end - range.start);
    if (input.value.length + delta > input.maxLength) throw new Error("This mention would exceed the message limit.");
    const tokens = pendingContext().filter(t => !t.text || t.at >= range.end || t.at + t.text.length <= range.start)
      .map(t => t.at >= range.end ? { ...t, at: t.at + delta } : t);
    if (token) tokens.push({ at: range.start, ...token });
    input.setRangeText(text, range.start, range.end, "end");
    editContext(tokens.sort(byPosition));
  }

  const rich = mountComposerMarkdown({
    $, notice, pendingContext, setContext, chipTokens, mintChip, replaceRange, focusComposer,
    store: storeDraft, rerender: () => renderAttachmentDraft(false),
  });

  // Dictated text goes to the caret, or to the end of a draft that is not open
  // any more. It never replaces text and never sends.
  function insertDictation(text: string, key: string) {
    const here = key === composerKey();
    const input = $<HTMLTextAreaElement>("prompt");
    const draft = here ? input.value : state.drafts.get(key) ?? "";
    const at = here ? input.selectionEnd : draft.length;
    const spaced = (/\S$/.test(draft.slice(0, at)) ? " " : "") + text + (/^\S/.test(draft.slice(at)) ? " " : "");
    if (draft.length + spaced.length > input.maxLength) throw new Error("The transcript does not fit into this message.");
    if (here) replaceRange({ start: at, end: at }, spaced);
    else {
      state.drafts.set(key, draft + spaced);
      notice("The dictated text is in the draft of the chat where you started.", "info");
    }
  }

  function addMention(range: TextRange, text: string, file?: ComposerAttachment, excerpt?: string, skill?: ContextToken["skill"]) {
    const files = pendingAttachments();
    const duplicate = file && files.some(item => item.path === file.path);
    if (file && !duplicate && files.length >= 16) throw new Error(attachmentLimit);
    replaceRange(range, excerpt ? text : text + " ", duplicate ? undefined : { text, file, excerpt, skill });
  }

  function previewAttachment(file: AttachmentSource, context: AttachmentContext) {
    return request("/api/attachments/preview", "POST", { path: file.path, ...context }, true);
  }

  function showBlobImage(image: HTMLImageElement, blob: Blob) {
    const url = URL.createObjectURL(blob);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
    };
    // Fallback release in case an image is detached before load/error fires.
    const timer = setTimeout(release, 30_000);
    image.addEventListener("load", release, { once: true });
    image.addEventListener("error", release, { once: true });
    image.src = url;
  }

  function attachmentItem(file: AttachmentSource, context: AttachmentContext, remove?: () => void): HTMLElement {
    const row = el(remove ? "span" : "li", undefined, "attachment-chip");
    const isArchive = /\.(?:zip|tar|gz|bz2|xz|7z|rar)$/i.test(file.name);
    const graphic = el("span", undefined, "attachment-graphic");
    const kindIcon = ({ skill: "skills", plugin: "plugin", folder: "folder", session: "chat" } as Partial<Record<AttachmentSource["kind"], string>>)[file.kind];
    graphic.append(icon(kindIcon ?? (isArchive ? "archive" : "file")));
    const label = el("span", file.name + (file.missing ? " · Missing" : ""), "attachment-name");
    row.title = file.missing ? "File not found. Remove it or attach it again." : file.name;
    if (file.missing) row.dataset.missing = "";
    row.append(graphic, label);
    if (remove) {
      const control = button("", remove, "quiet-button attachment-remove");
      control.setAttribute("aria-label", `Remove ${file.name}`);
      control.append(icon("close"));
      row.append(control);
    }
    if (file.kind === "file") {
      void previewAttachment(file, context).then(async (response) => {
        if (response.status === 204 || !row.isConnected) return;
        const blob = await response.blob();
        if (!row.isConnected) return;
        const image = el("img");
        image.alt = "";
        const thumbnail = button("", () => {
          const full = el("img", undefined, "attachment-full");
          full.alt = file.name;
          showBlobImage(full, blob);
          modal(file.name, "Done", () => {}, [full]);
          $("cancel").hidden = true;
        }, "attachment-thumbnail");
        thumbnail.setAttribute("aria-label", `Preview ${file.name}`);
        thumbnail.append(image);
        image.addEventListener("load", () => graphic.replaceChildren(thumbnail), { once: true });
        showBlobImage(image, blob);
      }).catch(() => { /* Keep the file chip when the local preview is unavailable. */ });
    }
    return row;
  }

  const attachmentLimit = "Attach up to 16 files or folders per message.";

  async function addAttachments(read: (selection: AttachmentSelection) => Promise<PickedSource[]>) {
    $<HTMLDetailsElement>("attachment-menu").open = false;
    if (state.picking || !activeProject()) return notice("Choose a project and finish the current selection first.", "warning");
    deps.closeSlash();
    closeMentions();
    const key = composerKey();
    const existing = pendingAttachments();
    const input = $<HTMLTextAreaElement>("prompt");
    const original = input.value;
    const at = input.selectionEnd;
    const created: PickedSource[] = [];
    function checkDraft() {
      if (composerKey() !== key || input.value !== original || !deps.sameAttachments(existing, pendingAttachments())) {
        throw new Error("Draft changed. Add the attachments again.");
      }
    }
    state.picking = true;
    deps.syncControls();
    try {
      const sources = await read({ existing, created, checkDraft });
      checkDraft();
      if (!sources.length) return;
      const picked = [...new Map(sources.map((file): [string, PickedSource] => [file.path, file])).values()]
        .filter(file => !existing.some(old => old.path === file.path));
      if (existing.length + picked.length > 16) throw new Error(attachmentLimit);
      if (!picked.length) throw new Error("Already attached.");
      const { attachments } = await request<{ attachments: SourceReference[] }>("/api/attachments", "POST", { attachments: [...existing, ...picked] });
      checkDraft();
      const added = attachments.filter(file => !existing.some(old => old.path === file.path));
      if (!added.length) throw new Error("Already attached.");
      clearRecall();
      setContext([...pendingContext(), ...added.map(file => ({ at, file, text: "" }))].sort(byPosition));
      renderAttachmentDraft();
      const name = added.length === 1 ? added[0].name : added.length + " items";
      notice(`Attached ${name} · ${attachments.length}/16`, "success");
    } catch (error) { notice((error as Error).message); }
    finally {
      for (const file of created) unsentPastes.add(file.path);
      if (created.length) discardUnusedPastes();
      state.picking = false;
      deps.syncControls();
      if (composerKey() === key) focusComposer();
    }
  }

  function pickAttachments(kind: SourceKind) {
    const choose = window.penguinDesktop?.chooseSources;
    if (!choose) return;
    return addAttachments(async () => (await choose(kind, true, activeProject()!.workspace!) ?? []).map(path => ({ kind, path })));
  }

  async function clipboardImage({ existing, created }: AttachmentSelection) {
    if (existing.length >= 16) throw new Error(attachmentLimit);
    const result = await window.penguinDesktop?.readClipboardImage?.() as { attachment?: Omit<SourceReference, "id">; error?: string } | undefined;
    if (!result?.attachment) throw new Error(result?.error || "No image available. Paste an image directly into the message.");
    created.push(result.attachment);
    return [result.attachment];
  }

  async function transferredSources(files: File[], { existing, created, checkDraft }: AttachmentSelection) {
    const paths = new Set(existing.map(file => file.path));
    const items: PickedSource[] = [];
    for (const file of files) {
      checkDraft();
      const desktop = window.penguinDesktop;
      const path = desktop?.getPathForFile?.(file) ?? desktop?.getPathsForFiles?.([file])?.[0];
      if (path && paths.has(path)) continue;
      if (existing.length + items.length >= 16) throw new Error(attachmentLimit);
      if (path) {
        paths.add(path);
        items.push({ path });
        continue;
      }
      if (!file.type.startsWith("image/")) throw new Error("Use the desktop app to attach local files and folders.");
      if (file.size > 10 * 1024 * 1024) throw new Error("Paste an image up to 10 MiB.");
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(new Error("Could not read the image."));
        reader.readAsDataURL(file);
      });
      checkDraft();
      const { attachment } = await request<{ attachment: SourceReference }>("/api/attachments/pasted-image", "POST", { dataUrl });
      created.push(attachment);
      items.push(attachment);
    }
    if (!items.length && files.length) throw new Error("Already attached.");
    return items;
  }

  const composer = $("composer");
  composer.addEventListener("dragover", event => {
    if (!event.dataTransfer!.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer!.dropEffect = "copy";
    const count = event.dataTransfer!.items?.length;
    composer.dataset.drop = state.picking || !activeProject() ? "Choose a project and finish the current selection first"
      : (count ? "Drop to attach " + count + (count === 1 ? " item" : " items") : "Drop files or folders here") +
        " · " + pendingAttachments().length + "/16 attached";
    composer.classList.add("drag-over");
  });
  composer.addEventListener("dragleave", event => {
    if (!composer.contains(event.relatedTarget as Node | null)) {
      composer.classList.remove("drag-over");
      delete composer.dataset.drop;
    }
  });
  composer.addEventListener("drop", event => {
    composer.classList.remove("drag-over");
    delete composer.dataset.drop;
    const files = Array.from(event.dataTransfer!.files ?? []);
    if (!files.length && !event.dataTransfer!.types?.includes("Files")) return;
    event.preventDefault();
    if (!files.length) return notice("Could not read the dropped files.", "warning");
    void addAttachments(selection => transferredSources(files, selection));
  });

  composer.addEventListener("paste", event => {
    if (!(event.target as Element).closest?.("#prompt, #pending-attachments, #composer-markdown") || !event.clipboardData) return;
    const files = Array.from(event.clipboardData.files ?? []);
    if (files.length) {
      event.preventDefault();
      const desktop = window.penguinDesktop;
      if (files.length === 1 && files[0].type.startsWith("image/") && desktop?.readClipboardImage && !desktop.getPathForFile?.(files[0])) {
        void addAttachments(clipboardImage);
      } else void addAttachments(selection => transferredSources(files, selection));
      return;
    }
    const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
    const input = $<HTMLTextAreaElement>("prompt");
    if (!text && window.penguinDesktop?.readClipboardImage && Array.from(event.clipboardData.types ?? []).some(type => type.startsWith("image/"))) {
      event.preventDefault();
      void addAttachments(clipboardImage);
    } else if (!codeComposer.open && isCodePaste(text)) {
      event.preventDefault();
      const lang = /^(?:import |export |const |let |function )/m.test(text) ? "javascript"
        : /^(?:def |from \S+ import )/m.test(text) ? "python"
        : /^(?:#!.*sh|npm |git )/m.test(text) ? "bash" : "";
      openCodeComposer({ initialCode: text, lang });
      $("action-announcement").textContent = "Pasted code · Review before inserting.";
    } else if (text.length + input.value.length - (input.selectionEnd - input.selectionStart) > input.maxLength) {
      event.preventDefault();
      notice("Paste would exceed the 48000 character message limit.", "warning");
    } else if (rich.paste(text)) event.preventDefault();
  });

  const codeComposer: CodeComposerState = { open: false, replaceStart: null, replaceEnd: null, dismissedAt: null, fromBackticks: false };

  function detectBacktickFence(input: HTMLTextAreaElement) {
    const caret = input.selectionStart ?? input.value.length;
    if (caret !== input.selectionEnd || caret < 3) return null;
    const before = input.value.slice(0, caret);
    if (!before.endsWith("```")) return null;
    const start = caret - 3;
    if (start > 0 && before[start - 1] !== "\n") return null;
    let openFence = 0;
    for (const line of before.slice(0, start).split("\n")) {
      const match = /^(`{3,})(.*)$/.exec(line);
      if (!match) continue;
      const len = match[1].length;
      const info = match[2].trim();
      if (!openFence) openFence = len;
      else if (len >= openFence && !info) openFence = 0;
    }
    return openFence ? null : { start, end: caret };
  }

  function resetCodeComposer() {
    codeComposer.open = false;
    codeComposer.replaceStart = null;
    codeComposer.replaceEnd = null;
    codeComposer.fromBackticks = false;
    codeComposer.dismissedAt = null;
    $("code-composer").hidden = true;
    $("insert-code")?.setAttribute("aria-expanded", "false");
  }

  function openCodeComposer({ start, end, initialCode = "", lang = "", fromBackticks = false }: CodeComposerOptions = {}) {
    const input = $<HTMLTextAreaElement>("prompt");
    const selStart = Number.isInteger(start) ? start! : (input.selectionStart ?? input.value.length);
    const selEnd = Number.isInteger(end) ? end! : (input.selectionEnd ?? selStart);
    deps.closeSlash();
    closeMentions();
    codeComposer.open = true;
    codeComposer.replaceStart = selStart;
    codeComposer.replaceEnd = selEnd;
    codeComposer.fromBackticks = Boolean(fromBackticks);
    $<HTMLInputElement>("code-composer-lang").value = lang;
    $<HTMLTextAreaElement>("code-composer-input").value = initialCode;
    updateCodeCount();
    $("code-composer").hidden = false;
    $("insert-code").setAttribute("aria-expanded", "true");
    $("code-composer-input").focus();
  }

  function closeCodeComposer(keepRaw = true, focusPrompt = true) {
    if (!codeComposer.open) return;
    const dismissedAt = keepRaw && codeComposer.fromBackticks ? codeComposer.replaceStart : null;
    resetCodeComposer();
    codeComposer.dismissedAt = dismissedAt;
    if (focusPrompt) focusComposer();
  }

  function safeFenceFor(code: string) {
    const longest = [...code.matchAll(/`{3,}/g)].reduce((max, match) => Math.max(max, match[0].length), 0);
    return "`".repeat(longest >= 3 ? longest + 1 : 3);
  }

  function insertCodeBlock() {
    if (!codeComposer.open) return;
    const input = $<HTMLTextAreaElement>("prompt");
    const lang = $<HTMLInputElement>("code-composer-lang").value.trim().replace(/\s+/g, "");
    const rawCode = $<HTMLTextAreaElement>("code-composer-input").value.replace(/\r\n?/g, "\n");
    const start = codeComposer.replaceStart ?? (input.selectionStart ?? input.value.length);
    const end = codeComposer.replaceEnd ?? start;
    const fence = safeFenceFor(rawCode);
    const prefix = start > 0 && input.value[start - 1] !== "\n" ? "\n" : "";
    const after = input.value.slice(end);
    const suffix = after && !after.startsWith("\n") ? "\n" : after ? "" : "\n";
    const body = rawCode.endsWith("\n") ? rawCode.slice(0, -1) : rawCode;
    const snippet = `${prefix}${fence}${lang}\n${body}\n${fence}${suffix}`;
    if (input.value.length + snippet.length - (end - start) > input.maxLength) {
      return notice("This code block would exceed the 48000 character message limit.", "warning");
    }
    resetCodeComposer();
    input.setRangeText(snippet, start, end, "end");
    deps.syncDraft();
    deps.updateCommandHint();
    focusComposer();
  }

  // Only the user's own input has a type. Text set by the app stays as it is.
  let typed: string | undefined;
  $("prompt").oninput = event => {
    typed = (event as InputEvent).inputType;
    clearRecall();
    if (codeComposer.dismissedAt !== null && $<HTMLTextAreaElement>("prompt").value.slice(codeComposer.dismissedAt, codeComposer.dismissedAt + 3) !== "```") {
      codeComposer.dismissedAt = null;
    }
    const fence = !state.picking ? detectBacktickFence($<HTMLTextAreaElement>("prompt")) : null;
    deps.syncDraft();
    typed = undefined;
    deps.updateSlash();
    deps.updateMentions();
    deps.updateCommandHint();
    if (fence && codeComposer.dismissedAt !== fence.start) {
      openCodeComposer({ start: fence.start, end: fence.end, fromBackticks: true });
    }
  };
  function updateCodeCount() {
    const count = $<HTMLTextAreaElement>("code-composer-input").value.split("\n").length;
    $("code-composer-count").textContent = count + (count === 1 ? " line" : " lines");
  }
  $("code-composer-input").addEventListener("input", updateCodeCount);
  $("code-composer-input").addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); closeCodeComposer(true); return; }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); insertCodeBlock(); return; }
    if (event.key !== "Tab") return;
    const area = $<HTMLTextAreaElement>("code-composer-input");
    const start = area.selectionStart ?? 0;
    const end = area.selectionEnd ?? start;
    const value = area.value;
    if (!event.shiftKey && start === end) {
      event.preventDefault();
      area.setRangeText("  ", start, end, "end");
      return;
    }
    const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const blockEnd = end > lineStart && value[end - 1] === "\n" ? end - 1 : end;
    const segment = value.slice(lineStart, blockEnd);
    const lines = segment.split("\n");
    if (event.shiftKey) {
      const hasIndent = lines.some((line) => /^(?: {1,2}|\t)/.test(line));
      if (!hasIndent) return;
      event.preventDefault();
      let removedBeforeStart = 0;
      const updated = lines.map((line, index) => {
        const strip = /^ {1,2}/.exec(line)?.[0].length ?? (line.startsWith("\t") ? 1 : 0);
        if (index === 0) removedBeforeStart = Math.min(strip, Math.max(0, start - lineStart));
        return line.slice(strip);
      }).join("\n");
      area.setRangeText(updated, lineStart, blockEnd, "select");
      area.setSelectionRange(Math.max(lineStart, start - removedBeforeStart), lineStart + updated.length);
    } else {
      event.preventDefault();
      const updated = lines.map((line) => "  " + line).join("\n");
      area.setRangeText(updated, lineStart, blockEnd, "select");
      area.setSelectionRange(start + 2, lineStart + updated.length);
    }
  });
  $("code-composer-lang").addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); closeCodeComposer(true); return; }
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) insertCodeBlock();
      else $("code-composer-input").focus();
    }
  });
  $("code-composer-cancel").onclick = () => closeCodeComposer(true);
  $("code-composer-insert").onclick = insertCodeBlock;
  $("insert-code").onclick = () => {
    if (codeComposer.open) { closeCodeComposer(true); return; }
    const input = $<HTMLTextAreaElement>("prompt");
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    openCodeComposer({ start, end, initialCode: input.value.slice(start, end) });
  };

  $("attach-image").onclick = () => void addAttachments(clipboardImage);
  $("attach-mention").onclick = () => {
    $<HTMLDetailsElement>("attachment-menu").open = false;
    const input = $<HTMLTextAreaElement>("prompt");
    const prefix = input.selectionStart && !/\s/.test(input.value[input.selectionStart - 1]) ? " @" : "@";
    if (input.value.length + prefix.length > input.maxLength) return notice("Shorten the message before adding context.", "warning");
    input.setRangeText(prefix, input.selectionStart, input.selectionEnd, "end");
    deps.syncDraft();
    deps.updateSlash();
    deps.updateCommandHint();
    deps.updateMentions(true);
    focusComposer();
  };
  $("attach").onclick = () => void pickAttachments("file");
  $("attach-folder").onclick = () => void pickAttachments("folder");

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
    composerKey, inlinePrompt, pendingContext, contextFiles, pendingAttachments, attachedSkills,
    promptEditor, snapshotPrompt, unsentPastes, discardUnusedPastes, clearChatDrafts, setContext,
    restorePrompt, focusComposer, syncPromptContext, replaceRange, insertDictation, addMention,
    showBlobImage, attachmentItem, codeComposer, resetCodeComposer, openCodeComposer,
    closeCodeComposer, safeFenceFor, insertCodeBlock, submitDraft, promptStashes,
    restoreSavedDrafts, scheduleDraftSave, clearRecall, stashPrompt, recallPrompt,
    openPromptHistory,
  };
}
