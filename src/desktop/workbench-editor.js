import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { bracketMatching, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { rust } from "@codemirror/lang-rust";
import { go } from "@codemirror/lang-go";

function language(path) {
  const ext = path.split(".").pop().toLowerCase();
  if (/^([cm]?[jt]s|[jt]sx)$/.test(ext)) return javascript({ typescript: ext.includes("ts"), jsx: ext.endsWith("x") });
  const languages = new Map(Object.entries({ py: python, json, md: markdown, markdown, css, html, htm: html, rs: rust, go }));
  return languages.get(ext)?.() ?? [];
}

const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.heading], color: "var(--twilight)" },
  { tag: [tags.string, tags.regexp, tags.link], color: "var(--accent)" },
  { tag: [tags.number, tags.bool, tags.atom], color: "var(--ember)" },
  { tag: [tags.typeName, tags.propertyName, tags.tagName, tags.function(tags.variableName)], color: "var(--glacier)" },
  { tag: tags.comment, color: "var(--muted)", fontStyle: "italic" },
]);

export function editFile({ $, content, actions, pathLabel, data, button, request, modal, notice, finish }) {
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
      EditorView.cspNonce.of(document.querySelector('meta[name="penguin-style-nonce"]').content),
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
  async function save(baseHash) {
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
      if (error.code !== "file_changed") return notice(error.message);
      const reload = button("Reload", () => { $("dialog").close(); finish(true); }, "quiet-button");
      modal("File changed on disk", "Overwrite", () => {
        void save(error.details.hash);
      }, [reload], "Reload to discard your edits, or overwrite the version on disk with your changes.");
    } finally {
      saving = false;
      if (!disposed) sync();
    }
  }
  function beforeUnload(event) {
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
