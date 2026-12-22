const artifactErrors = {
  content_too_large: "Artifacts are limited to 256 KiB each and 4 MiB per conversation.",
  storage_limit: "Artifacts are limited to 256 KiB each and 4 MiB per conversation.",
  artifact_limit: "This conversation already has 50 artifacts.",
  title_too_long: "Shorten the title to 120 characters.",
};
const staleFolder = "Proposed for this project's previous folder.";
const size = text => new TextEncoder().encode(text).length;

export function mountDocuments({ $, el, button, icon, request, markdown, notice, reveal, field, modal,
  native, openSession, openNote, codeLabel, copyButton }) {
  const body = $("artifact-body");
  const status = $("artifact-status");
  let sessionId, current, selected, generation = 0, raw = false;
  const base = () => `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`;
  const path = id => base() + "/" + encodeURIComponent(id);

  function preview(artifact) {
    remember(artifact);
    current = artifact;
    selected = artifact.id;
    status.textContent = "";
    const doc = el("article", undefined, "document-page");
    const toolbar = el("div", undefined, "document-actions");
    const code = artifact.format === "code";
    toolbar.append(button("All artifacts", () => list(true)), copyButton(artifact.content),
      button("Edit", () => edit(artifact)), button("Remove", () => remove(artifact), "danger"));
    if (!code) toolbar.append(button(raw ? "Formatted" : "Raw Markdown", () => {
      raw = !raw;
      preview(artifact);
    }));
    const meta = el("div", undefined, "document-meta");
    meta.append(code ? codeLabel(artifact.language) : "Markdown", " · Revision " + artifact.revision);
    doc.append(meta, el("h2", artifact.title), code || raw
      ? el("pre", artifact.content, code ? "artifact-code" : "markdown-source")
      : markdown(artifact.content));
    body.replaceChildren(toolbar, doc);
  }

  async function open(id) {
    const key = ++generation;
    if (selected !== id) {
      body.replaceChildren();
      current = undefined;
      raw = false;
    }
    selected = id;
    status.textContent = current ? "Updating artifact…" : "Opening artifact…";
    try {
      const { artifact } = await request(path(id));
      if (key === generation) preview(artifact);
    } catch (error) {
      if (key !== generation) return;
      if (error.code === "artifact_not_found") return list(true, "This artifact is no longer available.");
      status.textContent = current ? "Preview may be outdated. " + error.message : error.message;
      if (!current) body.replaceChildren(button("All artifacts", () => list(true)));
    }
  }

  async function list(reset = false, message = "") {
    const key = ++generation;
    if (reset) {
      raw = false;
      selected = current = undefined;
      body.replaceChildren();
      body.scrollTop = 0;
    }
    $("artifact-new").disabled = !sessionId;
    if (!sessionId) {
      status.textContent = "Open a saved conversation to view its artifacts.";
      return;
    }
    status.textContent = current ? "Checking for updates…" : "Loading artifacts…";
    try {
      const { artifacts } = await request(base());
      if (key !== generation) return;
      indexArtifacts(artifacts);
      const match = artifacts.find(item => item.id === selected);
      if (match && match.revision !== current?.revision) return open(selected);
      status.textContent = message;
      if (match) return;
      if (selected) status.textContent = "This artifact was removed.";
      selected = current = undefined;
      body.replaceChildren(el("p", artifacts.length ? "Stored with this conversation, outside the workspace."
        : "No artifacts yet. Save a Markdown document from chat or create one here.", "wb-note"));
      for (const item of artifacts.slice().reverse()) {
        const row = button("", () => open(item.id), "document-row");
        row.append(el("strong", item.title), el("small",
          `${item.format === "code" ? item.language || "Code" : "Markdown"} · Revision ${item.revision} · ${item.updatedBy}`));
        body.append(row);
      }
    } catch (error) {
      if (key === generation) status.textContent = (current ? "Preview may be outdated. " : "") + error.message;
    }
  }

  function edit(item) {
    const owner = sessionId;
    const title = field("Title", "title", item?.title, { required: true });
    const text = field("Content", "content", item?.content, { multiline: true, rows: 12, required: true });
    const fields = [title];
    if (!item) {
      const format = field("Format", "format", "markdown", { choices: [["markdown", "Markdown"], ["code", "Code"]] });
      const language = field("Language (optional)", "language", "", { placeholder: "typescript" });
      language.hidden = true;
      format.lastChild.onchange = () => { language.hidden = format.lastChild.value !== "code"; };
      fields.push(format, language);
    }
    const recovery = el("div", undefined, "document-actions");
    modal(item ? "Edit artifact" : "New artifact", "Save artifact", async form => {
      if (sessionId !== owner) throw new Error("Conversation changed. Reopen this artifact.");
      const data = { title: form.get("title"), content: form.get("content") };
      if (data.title.length > 120) throw new Error(artifactErrors.title_too_long);
      if (size(data.content) > 262144) throw new Error(artifactErrors.content_too_large);
      if (item) data.baseRevision = item.revision;
      else {
        data.format = form.get("format");
        if (data.format === "code" && form.get("language").trim()) data.language = form.get("language").trim().toLowerCase();
      }
      try {
        const { artifact } = await request(item ? path(item.id) : base(), item ? "PATCH" : "POST", data);
        if (owner === sessionId) {
          generation++;
          raw = false;
          preview(artifact);
        }
      } catch (error) {
        if (error.code === "revision_conflict") {
          const copy = copyButton(() => text.lastChild.value, "Copy my edits");
          recovery.replaceChildren(copy, button("Reload latest", () => {
            $("dialog").close();
            if (owner === sessionId) void open(item.id);
          }));
          throw new Error(`Revision ${error.details?.revision ?? "changed"} is available. Reloading discards your edits.`);
        }
        throw new Error(artifactErrors[error.code] ?? error.message);
      }
    }, [...fields, text, recovery], "Saved in this conversation. Maximum 256 KiB.");
  }

  function remove(item) {
    const owner = sessionId;
    modal("Remove artifact?", "Remove", async () => {
      if (owner !== sessionId) throw new Error("Conversation changed.");
      await request(path(item.id), "DELETE");
      if (owner === sessionId) void list(true, "Artifact removed.");
    }, [], `Remove “${item.title}”? The conversation is unchanged.`);
  }
  $("artifact-refresh").onclick = () => list();
  $("artifact-new").onclick = () => edit();

  // Block-only saves use the content API. It stores no message origin, so
  // match existing documents by content, including ones written by an agent.
  let catalog;
  const contents = new Map();
  const saving = new Set();

  function indexArtifacts(artifacts) {
    catalog = new Map(artifacts.map(item => [item.id, item]));
    for (const [id, entry] of contents) {
      if (catalog.get(id)?.revision !== entry.revision) contents.delete(id);
    }
    refreshMenus();
  }

  function remember(artifact) {
    if (!catalog || catalog.get(artifact.id)?.revision > artifact.revision) return;
    catalog.set(artifact.id, artifact);
    contents.set(artifact.id, { revision: artifact.revision, content: artifact.content });
    refreshMenus();
  }

  function refreshMenus() {
    $("artifacts-count").textContent = catalog?.size || "";
    for (const menu of $("messages").querySelectorAll(".artifact-menu")) updateMenu(menu);
  }

  function updateMenu(menu) {
    if (!catalog || menu.dataset.owner !== sessionId || !menu.isConnected) return;
    const message = menu.dataset.message;
    const cards = menu.closest(".assistant-response").querySelectorAll(":scope > .markdown-card > .markdown-source");
    const choices = [];
    for (const [index, card] of cards.entries()) {
      const source = card.textContent;
      const bytes = size(source);
      if (!source.trim() || bytes > 262144 || source.includes("\0")) continue;
      const key = "artifact:" + message + ":" + index;
      const linked = localStorage.getItem(key);
      if (catalog.has(linked)) continue;
      if (linked) localStorage.removeItem(key);
      let eligible = true;
      for (const item of catalog.values()) {
        if (item.origin?.messageId === message) { eligible = false; break; }
        if (item.format !== "markdown" || item.bytes !== bytes) continue;
        let entry = contents.get(item.id);
        if (!entry) {
          entry = { revision: item.revision };
          contents.set(item.id, entry);
          request(path(item.id)).then(({ artifact }) => {
            if (contents.get(item.id) === entry) remember(artifact);
          }).catch(() => {
            if (contents.get(item.id) === entry) contents.delete(item.id);
          });
        }
        if (entry.content === undefined || entry.content === source) { eligible = false; break; }
      }
      if (!eligible) continue;
      const title = (source.match(/^#{1,6}\s+(.+)$/m)?.[1]?.trim() || "Markdown").slice(0, 120);
      const label = cards.length > 1 ? "Save as artifact · " + (index + 1) + ". " + title : "Save as artifact";
      const save = button(label, async () => {
        const owner = menu.dataset.owner;
        if (owner !== sessionId || saving.has(source)) return;
        saving.add(source);
        menu.open = false;
        menu.firstElementChild.focus();
        try {
          const { artifact } = await request(base(), "POST", { title, content: source, format: "markdown" });
          localStorage.setItem(key, artifact.id);
          if (owner !== sessionId) return;
          reveal("artifacts");
          generation++;
          raw = false;
          preview(artifact);
        } catch (error) {
          if (sessionId === owner) notice(artifactErrors[error.code] ?? error.message);
        } finally { saving.delete(source); }
      }, "quiet-button save-artifact");
      choices.push(save);
    }
    menu.lastElementChild.replaceChildren(...choices);
    menu.hidden = !choices.length;
    if (menu.hidden) menu.open = false;
  }

  function saveMenu(owner, messageId) {
    const menu = el("details", undefined, "artifact-menu");
    menu.hidden = true;
    menu.dataset.owner = owner;
    menu.dataset.message = messageId;
    const toggle = el("summary", undefined, "msg-action");
    toggle.title = "More response actions";
    toggle.setAttribute("aria-label", toggle.title);
    toggle.append(icon("kebab"));
    menu.append(toggle, el("div", undefined, "action-menu"));
    queueMicrotask(() => updateMenu(menu));
    return menu;
  }

  const drafts = $("draft-body");
  const feedback = $("draft-status");
  const badge = $("draft-count");
  let project, epoch = 0, installed, lastPending;
  const stale = new Set();
  const draftPath = (id, action) => `/api/memory/drafts/${encodeURIComponent(id)}/${action}`;
  const query = status => "/api/memory/drafts?" + new URLSearchParams({ projectId: project.id, status });
  const noteLink = note => button(note.name, () => openNote(project.id, note.name), "quiet-button");

  function accept(draft) {
    const owner = project;
    const slug = draft.title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 59).replace(/-+$/g, "");
    const name = field("Note filename", "name", (slug || "note") + ".md", { required: true });
    name.lastChild.maxLength = 63;
    const content = field("Markdown", "content", draft.content, { required: true, multiline: true, rows: 9 });
    modal("Add to project memory", "Add to project memory", async form => {
      if (owner !== project) throw new Error("Project changed. Review the current drafts.");
      if (size(form.get("content")) > 16384) throw new Error("Keep the note within 16 KiB.");
      try {
        const { note } = await request(draftPath(draft.id, "accept"), "POST", { projectId: owner.id, ...Object.fromEntries(form) });
        if (owner !== project) return;
        feedback.replaceChildren("Saved to project memory as ", noteLink(note));
        void loadDrafts();
      } catch (error) {
        if (owner !== project) return;
        if (error.code === "memory_conflict") {
          if (error.details?.suggestion) name.lastChild.value = error.details.suggestion;
          name.lastChild.focus();
          throw new Error(`A note named ${error.details?.name ?? form.get("name")} already exists. Choose a different filename.`);
        }
        if (["workspace_changed", "workspace_missing"].includes(error.code)) stale.add(draft.id);
        else if (error.code === "desktop_required") installed = false;
        else if (!["already_accepted", "draft_dismissed", "draft_not_found"].includes(error.code)) throw error;
        feedback.textContent = stale.has(draft.id) ? staleFolder : error.message;
        void loadDrafts();
      }
    }, [name, content], "Creates a new note in this project. Existing notes are never overwritten.");
  }

  async function dismiss(draft, actions) {
    const owner = project;
    for (const control of actions.children) control.disabled = true;
    feedback.textContent = "Dismissing proposal…";
    try {
      await request(draftPath(draft.id, "dismiss"), "POST", { projectId: owner.id });
      if (owner === project) feedback.textContent = "Dismissed. Project memory is unchanged.";
    } catch (error) {
      if (owner === project) feedback.textContent = error.message;
    }
    if (owner === project) void loadDrafts();
  }

  function card(draft) {
    const doc = el("article", undefined, "document-page");
    doc.dataset.draft = draft.id;
    const meta = el("div", new Date(draft.createdAt).toLocaleString(), "document-meta");
    const origin = draft.origin?.sessionId;
    if (origin) meta.append(button("Open conversation", () => {
      if (innerWidth <= 1024) $("workbench-close").click();
      void openSession(origin);
    }, "quiet-button"));
    doc.append(el("h3", draft.title), meta, el("p", draft.reason, "draft-reason"), markdown(draft.content));
    if (draft.acceptedAs) doc.append("Saved as ", noteLink(draft.acceptedAs));
    if (draft.status === "pending") {
      const actions = el("div", undefined, "document-actions");
      const add = button("Add to project memory", () => accept(draft), "primary");
      add.disabled = draft.stale || stale.has(draft.id);
      if (add.disabled) doc.append(el("p", staleFolder, "wb-error"));
      if (installed) actions.append(add);
      else doc.append(el("small", "Open the installed app to add this note."));
      actions.append(button("Dismiss", () => dismiss(draft, actions)));
      doc.append(actions);
    }
    return doc;
  }

  function historySection(status, expanded, count) {
    const section = el("details");
    const entries = el("div");
    section.append(el("summary", `${status === "accepted" ? "Accepted" : "Dismissed"} (${count})`), entries);
    section.dataset.status = status;
    section.ontoggle = async () => {
      if (!section.open || !section.isConnected) return;
      entries.textContent = "Loading…";
      try {
        const data = await request(query(status));
        if (section.isConnected && data.projectId === project?.id) {
          entries.replaceChildren(...data.drafts.map(card));
          if (!data.drafts.length) entries.textContent = "No " + status + " drafts.";
        }
      } catch (error) { entries.textContent = error.message; }
    };
    section.open = expanded;
    return section;
  }

  async function loadDrafts() {
    const key = ++epoch;
    if (!project) {
      drafts.textContent = "Select a project to review its drafts.";
      return;
    }
    if (!drafts.children.length) drafts.textContent = "Loading proposals…";
    try {
      const data = await request(query("pending"));
      if (key !== epoch || data.projectId !== project.id) return;
      if (data.pending !== lastPending) {
        badge.textContent = data.pending || "";
        if (lastPending !== undefined && !$("workbench").hidden) {
          $("action-announcement").textContent = "Pending memory drafts: " + data.pending;
        }
        lastPending = data.pending;
      }
      // Accepted and Dismissed appear only once they hold a draft.
      const history = ["accepted", "dismissed"].filter(status => data.counts?.[status] > 0).map(status =>
        historySection(status, Boolean(drafts.querySelector(`[data-status="${status}"][open]`)), data.counts[status]));
      drafts.replaceChildren(el("p", data.pending ? "Only notes you add become project memory." : "No pending proposals.", "wb-note"),
        ...data.drafts.map(card), ...history);
    } catch (error) {
      if (key !== epoch) return;
      lastPending = undefined;
      badge.textContent = "";
      drafts.replaceChildren(el("p", error.message, "wb-error"));
    }
  }
  $("draft-refresh").onclick = () => loadDrafts();

  return {
    project(next) {
      project = next;
      installed = native();
      stale.clear();
      lastPending = undefined;
      badge.textContent = feedback.textContent = drafts.textContent = "";
      void loadDrafts();
    },
    session(id) {
      if (id === sessionId && generation) return;
      sessionId = id;
      catalog = undefined;
      $("artifacts-count").textContent = "";
      contents.clear();
      void list(true);
    },
    activate(name) {
      if (name === "artifacts") void list();
      if (name === "drafts") void loadDrafts();
    },
    loadDrafts,
    refresh() { void list(); void loadDrafts(); },
    event(type, data) {
      if (data.projectId && data.projectId !== project?.id) return;
      if (type === "memory_draft" || type === "memory_draft_changed") {
        if (!data.duplicate) void loadDrafts();
        return;
      }
      if (!sessionId || data.sessionId !== sessionId) return;

      if (type === "artifact" && (!selected || selected === data.artifact.id)) {
        if (current && current.revision > data.artifact.revision) return;
        generation++;
        preview({ ...data.artifact, content: data.content });
        if (!catalog) void list();
      } else if (data.action === "removed" && selected === data.artifactId) {
        void list(true, "This artifact was removed.");
      } else if (!current || current.id !== data.artifactId || current.revision !== data.revision) void list();
    },
    saveMenu,
    async navigate(id, draftId) {
      reveal(id ? "artifacts" : "drafts");
      if (id) return open(id);
      if (!draftId) return;
      feedback.textContent = "";
      const key = epoch + 1;
      await loadDrafts();
      if (key !== epoch) return;
      const draft = drafts.querySelector(`[data-draft="${CSS.escape(draftId)}"]`);
      if (draft) draft.scrollIntoView({ block: "start" });
      else feedback.textContent = "This proposal is no longer pending.";
    },
  };
}
