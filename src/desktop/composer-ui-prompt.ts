import { mountComposerMarkdown } from "./composer-markdown.js";
import type { RenderMode } from "./composer-markdown.js";
import type { CodeComposerState, ComposerDeps, DraftActions, TextRange } from "./composer-ui-types.js";
import type { ComposerAttachment, ContextDraft, ContextToken, DraftState, SourceKind } from "./renderer-types.js";

// The prompt: plain text with context chips at offsets into it. It shows as a text area, as text with
// inline chips or as formatted Markdown, and the text area always holds the text.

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

export const attachmentLimit = "Attach up to 16 files or folders per message.";

// Files at a mention's leading edge must render before its text is consumed.
export const byPosition = (a: ContextToken, b: ContextToken) => a.at - b.at || a.text.length - b.text.length;

export function contextFiles(tokens: ContextDraft) {
  return [...new Map(tokens.filter(t => t.file).map((t): [string, ComposerAttachment] => [t.file!.path, t.file!])).values()];
}

export const attachedSkills = (context: ContextDraft) => context.filter(token => token.skill && !token.skill.command);

const inlineBlocks = new Set(["DIV", "P", "LI", "OL", "UL", "PRE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6"]);

export type PromptUi = ReturnType<typeof mountPrompt>;

export function mountPrompt(deps: ComposerDeps, codeComposer: CodeComposerState, { discardUnusedPastes }: DraftActions) {
  const { $, icon, request, state, el, button, notice, activeProject, closeMentions, modal } = deps;

  // ---- Draft and context ---------------------------------------------------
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
  const pendingAttachments = () => contextFiles(pendingContext());
  const promptEditor = () => rich.active ? rich.root : inlinePrompt.hidden ? $("prompt") : inlinePrompt;
  function snapshotPrompt(): DraftState {
    return { text: $<HTMLTextAreaElement>("prompt").value, context: pendingContext() };
  }

  /** Pasted images that this window stored and has not sent. */
  const unsentPastes = new Set<string>();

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

  // ---- Chips ---------------------------------------------------------------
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

  // ---- Rendering and editing -----------------------------------------------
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

  // Only the user's own input has a type. Text set by the app stays as it is.
  let typed: string | undefined;
  function syncTyped(inputType: string | undefined) {
    typed = inputType;
    deps.syncDraft();
    typed = undefined;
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

  // ---- Inserting text ------------------------------------------------------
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

  return {
    composerKey, inlinePrompt, pendingContext, pendingAttachments, promptEditor, snapshotPrompt, unsentPastes, setContext, restorePrompt,
    focusComposer, showBlobImage, attachmentItem, renderAttachmentDraft, syncTyped, syncPromptContext, replaceRange, rich, insertDictation,
    addMention,
  };
}
