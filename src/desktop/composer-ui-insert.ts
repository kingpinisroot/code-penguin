import { isCodePaste } from "./composer-markdown.js";
import { attachmentLimit, byPosition } from "./composer-ui-prompt.js";
import type { PromptUi } from "./composer-ui-prompt.js";
import type { CodeComposerState, ComposerDeps, DraftActions, TextRange } from "./composer-ui-types.js";
import type { ComposerAttachment, SourceKind } from "./renderer-types.js";
import type { SourceReference } from "../sources.js";

// What goes into the prompt besides plain typing: attached files and images, drops, pastes and code
// blocks from the code composer.

/** A file before the server has checked it. A dropped path has neither a name nor a kind yet. */
type PickedSource = Pick<SourceReference, "path"> & Partial<SourceReference>;
/** What a reader of new attachments gets. It adds the files it stored itself to `created`. */
interface AttachmentSelection {
  existing: ComposerAttachment[];
  created: PickedSource[];
  /** Throws when the draft is no longer the one the selection started from. */
  checkDraft(): void;
}
interface CodeComposerOptions extends Partial<TextRange> { initialCode?: string; lang?: string; fromBackticks?: boolean }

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

export function safeFenceFor(code: string) {
  const longest = [...code.matchAll(/`{3,}/g)].reduce((max, match) => Math.max(max, match[0].length), 0);
  return "`".repeat(longest >= 3 ? longest + 1 : 3);
}

export type InsertionsUi = ReturnType<typeof mountInsertions>;

export function mountInsertions(deps: ComposerDeps, codeComposer: CodeComposerState, {
  composerKey, pendingContext, pendingAttachments, unsentPastes, setContext, focusComposer, renderAttachmentDraft, syncTyped, rich,
}: PromptUi, { clearRecall, discardUnusedPastes }: DraftActions) {
  const { $, request, state, notice, activeProject, closeMentions } = deps;

  // ---- Attachments ---------------------------------------------------------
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

  // ---- Drop and paste ------------------------------------------------------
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

  // ---- Code composer -------------------------------------------------------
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

  $("prompt").oninput = event => {
    clearRecall();
    if (codeComposer.dismissedAt !== null && $<HTMLTextAreaElement>("prompt").value.slice(codeComposer.dismissedAt, codeComposer.dismissedAt + 3) !== "```") {
      codeComposer.dismissedAt = null;
    }
    const fence = !state.picking ? detectBacktickFence($<HTMLTextAreaElement>("prompt")) : null;
    syncTyped((event as InputEvent).inputType);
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

  // ---- Attachment menu -----------------------------------------------------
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

  return { resetCodeComposer, openCodeComposer, closeCodeComposer, insertCodeBlock };
}
