import { $, button, el, field } from "./app-dom.js";
import type { AppContext } from "./app-types.js";
import type { ProjectRecord, SessionDetail, SourceKind } from "./renderer-types.js";

// The files a project or a chat gives its runs, and the project's memory notes.

interface MemoryNote { content: string; revision: string }
type SourceEntry = Pick<ProjectRecord["sources"][number], "path"> & Partial<ProjectRecord["sources"][number]>;

type SourcesDeps = Pick<AppContext,
  "state" | "request" | "notice" | "modal" | "browsePath" | "activeProject" | "settingsBusy" | "sidebar" | "renderer">;

export function mountAppSources(deps: SourcesDeps) {
  const { state, request, notice, modal, browsePath, activeProject, settingsBusy } = deps;

  // ---- Sources --------------------------------------------------------------------

  function sourceList(sources: readonly SourceEntry[], empty: string, remove?: (index: number) => void) {
    if (!sources.length) return el("p", empty, "empty-row");
    const list = el("ul", undefined, "source-list");
    for (const [index, source] of sources.entries()) {
      const row = el("li");
      const name = source.name || source.path.split("/").filter(Boolean).at(-1) || source.path;
      const label = el("div", undefined, "source-label");
      label.append(el("strong", name), el("small", source.path));
      row.append(label);
      if (source.kind) row.append(el("span", source.kind === "folder" ? "Folder" : "File", "source-kind"));
      if (remove) {
        const control = button("Remove", () => remove(index), "quiet-button");
        control.setAttribute("aria-label", `Remove ${name}`);
        row.append(control);
      }
      list.append(row);
    }
    return list;
  }

  function renderSources() {
    const project = activeProject();
    const attachments = state.session?.attachments ?? [];
    $("source-count").textContent = (project?.sources.length || "") as string;
    $("project-path").textContent = project?.workspace ?? (project ? "Runs use the desktop working folder." : "");
    $("project-sources").replaceChildren(sourceList(project?.sources ?? [], "No project sources added."));
    $("chat-attachments").replaceChildren(sourceList(attachments, state.session ? "No conversation sources added." : "Open a saved chat to edit its conversation sources."));
  }

  function sourceEditor(forProject: boolean) {
    const project = activeProject();
    if ((forProject ? settingsBusy() : state.busy) || !project) return;
    const session = state.session;
    if (!forProject && !session?.id) return;
    const selected: SourceEntry[] = [...(forProject ? project.sources : session!.attachments ?? [])];
    const list = el("div");
    const controls = el("div", undefined, "source-controls");
    const nativePicker = window.penguinDesktop?.chooseSources;
    const pathField = nativePicker ? null : field("Absolute paths, one per line", "paths", "", { multiline: true });
    const refresh = () => {
      list.replaceChildren(sourceList(selected, "No files or folders selected.", (index) => {
        selected.splice(index, 1);
        refresh();
        const remaining = list.querySelectorAll("button");
        (remaining[Math.min(index, remaining.length - 1)] ?? controls.firstElementChild as HTMLElement).focus();
      }));
    };
    const addPaths = (paths: readonly string[], kind?: SourceKind) => {
      for (const path of paths) {
        if (path && !selected.some((source) => source.path === path)) selected.push(kind ? { path, kind } : { path });
      }
      refresh();
    };
    if (nativePicker) {
      for (const [kind, label] of [["file", "Add files…"], ["folder", "Add folders…"]] as const) {
        controls.append(button(label, async () => {
          const errorBox = $("dialog-error");
          errorBox.hidden = true;
          const buttons = [...controls.querySelectorAll("button"), $("confirm")];
          for (const control of buttons) control.disabled = true;
          try { addPaths(await nativePicker(kind) ?? [], kind); }
          catch (error) {
            errorBox.textContent = (error as Error).message;
            errorBox.hidden = false;
          } finally {
            for (const control of buttons) control.disabled = false;
            if ($("dialog").open) buttons[kind === "file" ? 0 : 1].focus();
          }
        }));
      }
    } else {
      controls.append(button("Add paths", () => {
        addPaths(pathField!.lastElementChild.value.split("\n").map((path) => path.trim()));
        pathField!.lastElementChild.value = "";
        pathField!.lastElementChild.focus();
      }));
    }
    refresh();
    const fields = pathField ? [pathField, controls, list] : [controls, list];
    modal(forProject ? "Project sources" : "Chat sources", "Save sources", async () => {
      if (activeProject()?.id !== project.id || (!forProject && state.session !== session)) {
        throw new Error("Reopen the source editor for the current conversation.");
      }
      if (pathField) addPaths(pathField.lastElementChild.value.split("\n").map((path) => path.trim()));
      if (forProject) {
        const { sources } = await request<Pick<ProjectRecord, "sources">>(`/api/projects/${project.id}/sources`, "PUT", { sources: selected });
        project.sources = sources;
      } else if (session?.id) {
        const { attachments } = await request<{ attachments: NonNullable<SessionDetail["attachments"]> }>(`/api/sessions/${session.id}/sources`, "PUT", { attachments: selected });
        session.attachments = attachments;
        const row = state.sessions.find(({ id }) => id === session.id);
        if (row) row.attachmentCount = attachments.length;
        deps.sidebar.renderSessions();
      }
      renderSources();
    }, fields, forProject ? "These files and folders are available to every chat in this project." :
      "These files and folders are available only in this chat.");
  }

  // ---- Project memory -------------------------------------------------------------

  async function refreshMemory() {
    const id = activeProject()?.id;
    if (!id) return;
    const status = $("memory-status");
    status.textContent = "Reading project notes…";
    try {
      const { directory, files } = await request<{ directory: string; files: string[] }>(`/api/memory?projectId=${encodeURIComponent(id)}`);
      if (activeProject()?.id !== id) return;
      $("memory-directory").textContent = directory + "/";
      $("memory-count").textContent = (files.length || "") as string;
      $("memory-open").setAttribute("aria-label", `Project memory (${files.length} ${files.length === 1 ? "note" : "notes"})`);
      $("memory-files").replaceChildren(...files.map((name) => {
        const row = el("li");
        row.append(button(name, () => readNote(id, name), "note-file"));
        return row;
      }));
      status.textContent = files.length ? "" : state.boot?.native
        ? "No project notes yet. Add a note to capture a decision or convention."
        : "No project notes yet. Add a Markdown file in the memory directory to get started.";
    } catch (error) {
      if (activeProject()?.id === id) status.textContent = (error as Error).message;
    }
  }

  async function readNote(id: string, name: string) {
    try {
      const note = await request<MemoryNote>(`/api/memory?${new URLSearchParams({ projectId: id, name })}`);
      if (activeProject()?.id !== id || state.view !== "memory" || $("dialog").open) return;
      const preview = deps.renderer.markdown(note.content);
      if (!note.content.trim()) preview.append(el("p", "This note is empty.", "muted"));
      const fields: Node[] = [el("code", $("memory-directory").textContent + name, "note-path"), preview];
      if (state.boot!.native && !settingsBusy()) {
        fields.push(button("Edit Markdown", () => noteEditor(name, note)));
      }
      modal(name, "Done", () => {}, fields);
      $("cancel").hidden = true;
    } catch (error) { notice((error as Error).message); }
  }

  function noteEditor(name?: string, note?: MemoryNote) {
    const projectId = activeProject()?.id;
    const filename = field("Filename", "name", name, {
      required: true, placeholder: "architecture.md", pattern: "[a-z0-9][a-z0-9\\-]{0,62}\\.md",
      title: "Use lowercase letters, numbers and hyphens, followed by .md.",
    });
    filename.lastElementChild.readOnly = Boolean(name);
    const body = field("Markdown", "content", note?.content, { multiline: true, rows: 11 });
    body.lastElementChild.className = "note-editor";
    const fields = name ? [el("code", $("memory-directory").textContent + name, "note-path"), body] : [filename, body];
    modal(name ? `Edit ${name}` : "New project note", "Save note", async (form) => {
      await request("/api/memory", "PUT", {
        projectId, name: name ?? form.get("name"), content: form.get("content"), revision: note?.revision ?? null,
      });
      await refreshMemory();
      $("memory-status").textContent = "Note saved.";
    }, fields);
    (name ? body : filename).lastElementChild.focus();
  }

  function importNote() {
    const projectId = activeProject()?.id;
    const path = field("Markdown file", "path", "", { required: true });
    modal("Import Markdown", "Import note", async (form) => {
      const note = await request<{ name: string }>("/api/memory/import", "POST", { projectId, path: (form.get("path") as string).trim() });
      await refreshMemory();
      $("memory-status").textContent = `Imported ${note.name}.`;
    }, [path, ...browsePath(path.lastElementChild, [["file", "Choose Markdown file…"]])],
    "Penguin copies the Markdown into this project's memory.");
  }

  return { renderSources, sourceEditor, refreshMemory, readNote, noteEditor, importNote };
}
