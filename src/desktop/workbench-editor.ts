import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { bracketMatching, HighlightStyle, syntaxHighlighting, type LanguageSupport } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { rust } from "@codemirror/lang-rust";
import { go } from "@codemirror/lang-go";
import type { FileResponse } from "./workbench-fs.js";
import type { Notice } from "./workbench-file-actions.js";

declare global {
  interface Window {
    /** Path of the open file with unsaved edits, or null. Read by Electron before it closes the window. */
    penguinUnsavedFile?: () => string | null;
  }
}

/** Error thrown by `request`; `details.hash` accompanies "file_changed". */
interface SaveError {
  code?: string;
  message: string;
  details: { hash: string };
}

interface EditFileOptions {
  $(id: "dialog"): HTMLDialogElement;
  content: HTMLElement;
  actions: HTMLElement;
  pathLabel: HTMLElement;
  data: Pick<FileResponse, "path" | "hash" | "content"> & { projectId: string };
  button(label: string, action: () => void, cls?: string): HTMLButtonElement;
  request(url: string, method: "PUT", body: { projectId: string; path: string; baseHash: string; content: string }): Promise<{ hash: string }>;
  modal(title: string, action: string, submit: () => void, fields: HTMLElement[], description: string): void;
  notice: Notice;
  /** Leave the editor; `force` skips the unsaved changes prompt. */
  finish(force: boolean): void;
}

export interface FileEditor {
  canLeave(): boolean;
  destroy(): void;
}

function language(path: string): Extension {
  const ext = path.split(".").pop()!.toLowerCase();
  if (/^([cm]?[jt]s|[jt]sx)$/.test(ext)) return javascript({ typescript: ext.includes("ts"), jsx: ext.endsWith("x") });
  const languages = new Map(Object.entries<() => LanguageSupport>({ py: python, json, md: markdown, markdown, css, html, htm: html, rs: rust, go }));
  return languages.get(ext)?.() ?? [];
}

const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.heading], color: "var(--twilight)" },
  { tag: [tags.string, tags.regexp, tags.link], color: "var(--accent)" },
  { tag: [tags.number, tags.bool, tags.atom], color: "var(--ember)" },
  { tag: [tags.typeName, tags.propertyName, tags.tagName, tags.function(tags.variableName)], color: "var(--glacier)" },
  { tag: tags.comment, color: "var(--muted)", fontStyle: "italic" },
]);

export function editFile({ $, content, actions, pathLabel, data, button, request, modal, notice, finish }: EditFileOptions): FileEditor {
  const { path, projectId } = data;
  let hash = data.hash, saving = false, disposed = false;
  const saveButton = button("Save", () => save(hash), "wb-action");
  saveButton.dataset.fileAction = "save";
  const cancel = button("Cancel", () => finish(false), "wb-action");
  actions.replaceChildren(saveButton, cancel);
  content.replaceChildren();
  const view = new EditorView({
    parent: content,
    doc: data.content,
    extensions: [
      EditorView.cspNonce.of(document.querySelector<HTMLMetaElement>('meta[name="penguin-style-nonce"]')!.content),
      EditorView.contentAttributes.of({ "aria-label": "Edit " + path }),
      EditorState.lineSeparator.of(data.content.includes("\r\n") ? "\r\n" : "\n"),
      lineNumbers(), history(), bracketMatching(), highlightActiveLine(), search({ top: true }),
      language(path), syntaxHighlighting(highlight),
      keymap.of([{ key: "Mod-s", preventDefault: true, run() { void save(hash); return true; } },
        ...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
      EditorView.updateListener.of(update => { if (update.docChanged) sync(); }),
    ],
  });
  let baseline = view.state.doc;
  const dirty = () => !baseline.eq(view.state.doc);
  function sync() {
    const changed = dirty();
    pathLabel.textContent = (changed ? "● " : "") + path;
    saveButton.disabled = saving || !changed;
    cancel.disabled = saving;
  }
  async function save(baseHash: string): Promise<void> {
    if (disposed || saving || !dirty()) return;
    saving = true;
    sync();
    const snapshot = view.state;
    try {
      const result = await request("/api/workspace/file", "PUT", { projectId, path, baseHash, content: snapshot.sliceDoc() });
      if (disposed) return;
      hash = result.hash;
      baseline = snapshot.doc;
      if (!dirty()) finish(true);
    } catch (error) {
      if (disposed) return;
      if ((error as SaveError).code !== "file_changed") return notice((error as SaveError).message);
      const reload = button("Reload", () => { $("dialog").close(); finish(true); }, "quiet-button");
      modal("File changed on disk", "Overwrite", () => {
        void save((error as SaveError).details.hash);
      }, [reload], "Reload to discard your edits, or overwrite the version on disk with your changes.");
    } finally {
      saving = false;
      if (!disposed) sync();
    }
  }
  function beforeUnload(event: BeforeUnloadEvent) {
    if (dirty()) { event.preventDefault(); event.returnValue = true; }
  }
  window.addEventListener("beforeunload", beforeUnload);
  // The desktop app asks for this before it closes: Electron shows no beforeunload dialog of its own.
  window.penguinUnsavedFile = () => dirty() ? path : null;
  sync();
  view.focus();
  return {
    canLeave: () => !saving && (!dirty() || window.confirm("Discard unsaved changes to " + path + "?")),
    destroy() {
      disposed = true;
      window.removeEventListener("beforeunload", beforeUnload);
      delete window.penguinUnsavedFile;
      view.destroy();
    },
  };
}
