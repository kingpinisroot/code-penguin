import type { ChangeArtifact } from "../core/changes.js";
import type { ChangesetResponse, FileDiff, GitBlameResponse, GitLogResponse } from "./git-read.js";

type PageKind = "changes" | "log" | "blame";
type CreateElement = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string | number, cls?: string) => HTMLElementTagNameMap[K];

/** What the Git viewer shows. The workbench adds `expanded` before it opens a changeset. */
interface ReviewView {
  kind: PageKind;
  path?: string;
  revision?: string;
  /** Cursors of the pages opened so far; the last one is on screen. */
  pages?: (string | number)[];
  fingerprint?: string | null;
  expanded?: Set<string>;
  scroll?: number;
  restarted?: boolean;
}

type Navigate = (view: ReviewView | { kind: "diff"; path: string; staged: boolean }) => void;

/** The response for the view's kind. Only one of the cursors is present. */
type ReviewPage = (ChangesetResponse | GitLogResponse | GitBlameResponse) & { nextCursor?: string | null; nextStartLine?: number | null };

type PatchInput = Pick<FileDiff, "binary" | "truncated"> & {
  patch: string | null;
  additions?: number | null;
  deletions?: number | null;
  staged?: boolean;
  limits?: { maxBytes: number };
  label?: string;
};

interface ReviewViewsOptions {
  el: CreateElement;
  button(label: string, action: () => void, cls?: string): HTMLButtonElement;
  patch(input: PatchInput): Node;
  /** Fetch an endpoint and show what `render` returns. `recover` returns true for errors it handled. */
  loadInto(target: HTMLElement, endpoint: `git/${PageKind}`, query: Record<string, string | number>,
    render: (data: ReviewPage) => Node, recover: (error: { code?: string }) => boolean | undefined): Promise<void>;
  openFile(path: string, deleted: boolean): void;
}

export interface ReviewViews {
  page(target: HTMLElement, view: ReviewView, navigate: Navigate): void;
  artifact(row: HTMLElement, changes?: ChangeArtifact): void;
  reset(): void;
}

// A changeset fingerprint can survive edits. Include both diff sides in each viewed marker.
export function reviewViews({ el, button, patch, loadInto, openFile }: ReviewViewsOptions): ReviewViews {
  const viewed = new Map<string, number>();
  let fingerprint: string | null | undefined;
  // Retain a small content key per viewed file, never entire pages of patch text.
  function contentKey(staged: FileDiff | null, unstaged: FileDiff | null) {
    const text = JSON.stringify([staged, unstaged]);
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return hash;
  }
  function note(text: string) { return el("p", text, "wb-note"); }
  function details(label: string) {
    const node = el("details", undefined, "wb-detail");
    node.append(el("summary", label));
    return node;
  }
  function page(target: HTMLElement, view: ReviewView, navigate: Navigate) {
    const { kind, path, revision, pages = [] } = view;
    const cursor = pages.at(-1);
    const query: Record<string, string | number> = {};
    if (path) query.path = path;
    if (revision) query.revision = revision;
    if (cursor) {
      if (kind === "blame") query.startLine = cursor;
      else query.cursor = cursor;
      if (kind === "changes") query.fingerprint = view.fingerprint!;
    }
    void loadInto(target, `git/${kind}`, query, (data) => {
      const body = el("div", undefined, "wb-review");
      body.tabIndex = 0;
      const nav = el("div", undefined, "wb-meta");
      const changeset = kind === "changes" ? data as ChangesetResponse : undefined;
      const next = data.nextCursor ?? data.nextStartLine;
      const back = button("Previous", () => navigate({ ...view, scroll: 0, restarted: false, pages: pages.slice(0, -1) }), "wb-action");
      const more = button("Next", () => navigate({ ...view, fingerprint: changeset?.fingerprint, scroll: 0, restarted: false, pages: [...pages, next!] }), "wb-action");
      back.disabled = !pages.length;
      more.disabled = !next;
      const range = changeset?.totalFiles
        ? `${changeset.offset + 1}–${changeset.offset + changeset.files.length} of ${changeset.totalFiles}`
        : `Page ${pages.length + 1}`;
      nav.append(back, el("span", range), more);
      if (view.restarted) body.append(note("Changeset changed · Reloaded the first page"));
      if (changeset) {
        if (fingerprint !== changeset.fingerprint) {
          viewed.clear();
          fingerprint = changeset.fingerprint;
        }
        if (!changeset.repository) body.append(note("This workspace is not a Git repository."));
        else if (!changeset.files.length) body.append(note("Working tree clean"));
        if (changeset.statusTruncated) body.append(note("Partial Git status · Some files are not listed"));
        for (const { entry, staged, unstaged } of changeset.files) {
          const key = entry.path;
          const item = details(key);
          item.open = view.expanded!.has(key);
          item.ontoggle = () => {
            if (!item.isConnected) return;
            if (item.open) view.expanded!.add(key);
            else view.expanded!.delete(key);
          };
          const mark = el("input");
          mark.type = "checkbox";
          const signature = contentKey(staged, unstaged);
          if (viewed.get(key) !== signature) viewed.delete(key);
          mark.checked = viewed.has(key);
          mark.onchange = () => {
            if (mark.checked) {
              viewed.set(key, signature);
              item.open = false;
            } else viewed.delete(key);
          };
          const label = el("label", "Viewed");
          label.prepend(mark);
          label.onclick = (event) => event.stopPropagation();
          (item.firstChild as HTMLElement).append(label);
          for (const side of [true, false]) {
            const diff = side ? staged : unstaged;
            if (!diff) continue;
            item.append(patch({ ...diff, staged: side, limits: { maxBytes: changeset.limits.maxPatchBytesPerFile } }));
            if (diff.truncated) item.append(button("Show larger diff", () => navigate({ kind: "diff", path: key, staged: side }), "wb-action"));
          }
          body.append(item);
        }
      } else if (kind === "log") {
        const { commits } = data as GitLogResponse;
        if (!commits.length) body.append(note(path ? "No commits for this path" : "No commits yet"));
        for (const commit of commits) {
          const item = details(commit.subject || commit.oid);
          (item.firstChild as HTMLElement).append(el("small", `${commit.oid.slice(0, 8)} · ${commit.author.name} · ${commit.author.date.slice(0, 10)}`));
          item.append(el("pre", [commit.oid, commit.author.email, commit.body, commit.bodyTruncated ? "Message truncated" : ""].filter(Boolean).join("\n")));
          if (path) item.append(button("Blame at this commit", () =>
            navigate({ kind: "blame", path, revision: commit.oid }), "wb-action"));
          body.append(item);
        }
      } else {
        const blame = data as GitBlameResponse;
        if (!blame.lines.length) body.append(note("Empty file"));
        if (blame.truncated) body.append(note("Partial page · Git output limit reached"));
        const lines = el("pre", undefined, "wb-blame");
        for (const line of blame.lines) {
          const commit = blame.commits[line.oid];
          const row = el("div");
          const author = el("span", line.uncommitted ? "Uncommitted" : `${line.oid.slice(0, 7)} ${commit.author.name}`);
          if (!line.uncommitted) author.title = `${commit.author.date} · ${commit.summary}`;
          row.append(author, el("small", line.line), el("code", line.content));
          lines.append(row);
        }
        body.append(lines);
      }
      const result = document.createDocumentFragment();
      result.append(body, nav);
      if (view.scroll) requestAnimationFrame(() => { body.scrollTop = view.scroll!; });
      return result;
    }, (error) => {
      if (error.code === "changeset_changed") {
        navigate({ kind, restarted: true });
        return true;
      }
      if (kind === "blame" && error.code === "not_found") {
        target.replaceChildren(note("File absent at this revision. Choose an earlier commit in History."));
        return true;
      }
    });
  }

  function artifact(row: HTMLElement, changes?: ChangeArtifact) {
    if (changes?.version !== 1 || !["writeFile", "editFile", "applyPatch"].includes(changes.tool) ||
        !Array.isArray(changes.files) || !changes.files.length ||
        !changes.files.every((file) => file && typeof file.path === "string" && file.path &&
          !/^(?:\/|~|[A-Za-z]:)|(?:^|\/)\.\.(?:\/|$)|\\/.test(file.path) &&
          ["added", "modified", "deleted", "renamed"].includes(file.status) &&
          (typeof file.patch === "string" || file.patch === null))) return;
    const group = el("div", undefined, "wb-artifact");
    for (const file of changes.files) {
      const item = details(file.previousPath ? `${file.previousPath} → ${file.path}` : file.path);
      const flags = [file.status, file.redacted && "Redacted", file.truncated && "Truncated",
        typeof file.omitted === "string" && file.omitted.replaceAll("_", " ")].filter(Boolean);
      item.append(patch({ ...file, label: flags.join(" · "), truncated: false, binary: false }));
      item.append(button(file.status === "deleted" ? "Open in Diffs" : "Open in Files", () => openFile(file.path, file.status === "deleted"), "wb-action"));
      group.append(item);
    }
    if (changes.omittedFiles) group.append(note(`${changes.omittedFiles} more files omitted`));
    row.firstElementChild!.querySelector(".tool-label")?.append(` · ${changes.files.length} file${changes.files.length > 1 ? "s" : ""}`);
    row.append(group);
  }
  return { page, artifact, reset: () => viewed.clear() };
}
