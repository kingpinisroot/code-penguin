import { diffBanners } from "./workbench-diff-banner.js";
import { editFile } from "./workbench-editor.js";
import { gitControls } from "./workbench-git.js";
import { patchExcerpt } from "./review-findings.js";
import dart from "highlight.js/lib/languages/dart";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import elixir from "highlight.js/lib/languages/elixir";
import haskell from "highlight.js/lib/languages/haskell";
import protobuf from "highlight.js/lib/languages/protobuf";
import scala from "highlight.js/lib/languages/scala";
import type { Finding } from "../review/findings.js";
import type { ActivityPanel } from "./activity-panel.js";
import type { AIReview } from "./workbench-ai-review.js";
import type { GitDiffResponse, GitStatusEntry, GitStatusResponse } from "./git-read.js";
import type { ApiError, StatePanelFn, StatePanelKind } from "./renderer-types.js";
import type { FileEditor } from "./workbench-editor.js";
import type { FileResponse, TreeResponse } from "./workbench-fs.js";
import type { GitControls } from "./workbench-git.js";
import type { ReviewViews } from "./workbench-review.js";
import type { WorkbenchTabs } from "./workbench-ui-tabs.js";
import type {
  Explorer, ExplorerView, LiveEvent, StageActions, Workbench, WorkbenchDeps, WorkbenchState,
} from "./workbench-ui-types.js";

// The Files and Diffs tabs: the list, the viewer below it, and how files, patches and failures are
// loaded and drawn. Reviews and turn diffs in other tabs use the same loader and patch view.

/** Chosen lines of one hunk. Without `lines`, the whole hunk. */
interface StagedHunk {
  index: number;
  lines?: number[];
}

/** A diff from Git, a turn or a change artifact. A `label` replaces the staged state. */
interface PatchInput {
  patch: string | null;
  staged?: boolean;
  additions?: number | null;
  deletions?: number | null;
  binary?: boolean;
  truncated?: boolean;
  limits?: { maxBytes: number };
  label?: string;
  hash?: string;
  status?: Pick<GitStatusEntry, "origPath"> | null;
}

const bytes = (size: number) => size < 1024 ? `${size} B` : size < 1048576
  ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1048576).toFixed(1)} MiB`;

function failureText({ code, message, details }: ApiError) {
  if (code === "untracked_file") return "Untracked file · Blame is available after Git tracks the file.";
  if (code === "binary_file" && !details?.size) return "Binary file · Line annotations unavailable.";
  if (code === "binary_file") return `Binary file · ${bytes(details!.size as number)}. Only UTF-8 text can be previewed.`;
  if (code === "file_too_large") return `File size ${bytes(details!.size as number)} exceeds the ${bytes(details!.limit as number)} preview limit.`;
  if (code === "not_a_git_repository") return "This workspace is not a Git repository.";
  return message;
}

type WorkbenchViewers = ReturnType<typeof mountViewers>;

/** Loads data into an element of the workbench and draws state panels, files and patches. */
export function mountViewers({ $, el, button, statePanel, request, hljs }: WorkbenchDeps, state: WorkbenchState,
  { dismissOverlay }: Pick<StageActions, "dismissOverlay">) {
  for (const [name, grammar] of Object.entries({ dart, dockerfile, elixir, haskell, protobuf, scala })) {
    hljs.registerLanguage(name, grammar);
  }
  function workbenchState(kind: StatePanelKind, ...args: Parameters<StatePanelFn> extends [StatePanelKind, ...infer Rest] ? Rest : never) {
    const panel = statePanel(kind, ...args);
    panel.classList.add("wb-state");
    if (kind === "error") panel.classList.add("wb-error");
    return panel;
  }

  // ---- Loading ----------------------------------------------------------------
  // Keep list positions in this window only. A workspace reset replaces the
  // rows, so apply the stored offset after its asynchronous response arrives.
  const listOffsets = new Map<string, number>();
  const listKey = (list: Element) => JSON.stringify([state.project?.id, state.project?.workspace, list.parentElement!.id]);
  for (const list of $("workbench").querySelectorAll(".wb-list")) {
    list.addEventListener("scroll", () => {
      if (list.clientHeight && list.scrollHeight > list.clientHeight) listOffsets.set(listKey(list), list.scrollTop);
    });
  }

  // The pending node belongs to a single request. Closing a preview, refreshing
  // a list or switching projects detaches it, including nested folder requests.
  type LoadQuery = Record<string, string | number | boolean | undefined>;
  type LoadRecovery = (error: ApiError) => boolean | undefined;
  function loadInto<T>(target: HTMLElement, endpoint: string, query: LoadQuery,
    render: (data: T & { projectId: string }) => Node, recover?: LoadRecovery): Promise<void> {
    return loadWith(url => request<T & { projectId: string }>(url, "GET", undefined, false), target, endpoint, query, render, recover);
  }
  // A preview is the raw response. Everything else is parsed.
  function loadPreview(target: HTMLElement, query: LoadQuery,
    render: (data: { projectId: string; kind: string | null; blob: Blob }) => Node): Promise<void> {
    return loadWith(async url => {
      const response = await request(url, "GET", undefined, true);
      return {
        projectId: decodeURIComponent(response.headers.get("X-Penguin-Project-Id")!),
        kind: response.headers.get("X-Penguin-Preview-Kind"), blob: await response.blob(),
      };
    }, target, "workspace/preview", query, render);
  }
  async function loadWith<T extends { projectId: string }>(read: (url: string) => Promise<T>, target: HTMLElement, endpoint: string,
    query: LoadQuery, render: (data: T) => Node, recover?: LoadRecovery): Promise<void> {
    const retry = () => { if (target.isConnected) void loadWith(read, target, endpoint, query, render, recover); };
    const pending = workbenchState("loading", "Loading…", "");
    target.replaceChildren(pending);
    if (!state.project) {
      target.replaceChildren(workbenchState("empty", "No project selected",
        "Choose a project to browse its workspace.", "Choose project", event => {
          event.stopPropagation();
          dismissOverlay();
          $("breadcrumb-project").click();
        }));
      return;
    }
    const params = new URLSearchParams({ projectId: state.project.id, ...query } as Record<string, string>);
    try {
      const data = await read(`/api/${endpoint}?${params}`);
      if (!pending.isConnected || data.projectId !== state.project?.id) return;
      pending.replaceWith(render(data));
      const list = target.closest(".wb-list");
      if (list && listOffsets.has(listKey(list))) list.scrollTop = listOffsets.get(listKey(list))!;
    } catch (error) {
      if (!pending.isConnected || recover?.(error as ApiError)) return;
      target.replaceChildren(workbenchState("error", "Could not load", failureText(error as ApiError), "Retry", retry));
    }
  }

  // ---- Files and patches ------------------------------------------------------
  function source({ language, content, lineCount, size, eol }: FileResponse) {
    const fragment = document.createDocumentFragment();
    const pre = el("pre", undefined, "wb-code");
    pre.tabIndex = 0;
    const code = el("code", content);
    // Keep minified files and very large inputs off the synchronous tokenizer.
    const highlight = language && hljs.getLanguage(language) && size <= 128 * 1024 &&
      content.split("\n").every((line) => line.length < 10000);
    if (highlight) code.innerHTML = hljs.highlight(content, { language, ignoreIllegals: true }).value;
    const gutter = el("span", Array.from({ length: lineCount }, (_, i) => i + 1).join("\n"), "wb-lines");
    gutter.ariaHidden = "true";
    pre.append(gutter, code);
    const meta = [highlight ? language : "Plain text", bytes(size), eol === "none" ? "" : eol.toUpperCase(), "Read only"];
    fragment.append(pre, el("div", meta.filter(Boolean).join(" · "), "wb-meta"));
    return fragment;
  }

  function patch({ patch, staged, additions, deletions, binary, truncated, limits, label, hash, status }: PatchInput,
    finding?: Finding, apply?: (hunks: StagedHunk[]) => Promise<void>) {
    const fragment = document.createDocumentFragment();
    const meta = el("div", label ?? (staged ? "Staged" : "Working tree"), "wb-meta");
    if (binary) meta.append(" · Binary file");
    else if (truncated) meta.append(` · Patch truncated at ${bytes(limits!.maxBytes)}`);
    else if (additions != null && deletions != null) meta.append(el("b", `+${additions}`, "wb-plus"), el("b", `−${deletions}`, "wb-minus"));
    fragment.append(meta);
    if (!patch) {
      if (!label && !truncated && !binary) fragment.append(el("p", "No differences", "wb-note"));
      return fragment;
    }
    const pre = el("pre", undefined, "wb-patch");
    pre.tabIndex = 0;
    const lines = patch.match(/[^\n]*\n|[^\n]+$/g)!;
    const writable = apply && hash && !binary && !truncated && !status?.origPath;
    const verb = staged ? "Unstage" : "Stage";
    const failure = el("p", undefined, "approval-error");
    function hunkAction(index: number, selected: Set<number>) {
      return button(verb + " hunk", async () => {
        pre.inert = true;
        try {
          const hunk: StagedHunk = { index };
          if (selected.size) hunk.lines = [...selected].sort((a, b) => a - b);
          await apply!([hunk]);
        } catch (error) {
          failure.textContent = ((error as ApiError).details?.output || (error as Error).message) as string;
          meta.after(failure);
        } finally {
          pre.inert = false;
        }
      }, "wb-action");
    }
    // Keep hunk actions without creating a DOM node for every line of a huge patch.
    if (lines.length > 20000) {
      let index = 0;
      for (const part of writable ? patch.split(/(?=^@@ )/m) : [patch]) {
        if (writable && part.startsWith("@@ ")) pre.append(hunkAction(index++, new Set()));
        pre.append(part);
      }
      meta.append(" · Plain text");
      fragment.append(pre);
      return fragment;
    }
    let index = -1, offset!: number, action!: HTMLButtonElement, selected!: Set<number>;
    let inHunk = false;
    // Line numbers for the gutter. CSS draws them, so the text of a row stays the patch line.
    let columns = 0, oldLine = 0, newLine = 0;
    for (const line of lines) {
      if (line.startsWith("@@")) inHunk = true;
      const style = !inHunk || line.startsWith("@@") ? "wb-hunk"
        : line.startsWith("+") ? "wb-plus" : line.startsWith("-") ? "wb-minus" : "";
      const row = el("span", line, style);
      const header = /^(@@+) -(\d+)(?:,\d+)?(?: -\d+(?:,\d+)?)? \+(\d+)/.exec(line);
      if (header) {
        columns = header[1].length - 1;
        oldLine = Number(header[2]);
        newLine = Number(header[3]);
      } else if (columns && /^[ +-]/.test(line)) {
        const prefix = line.slice(0, columns);
        // A removed line has its old number. A combined diff has two old sides and numbers neither.
        if (!prefix.includes("-")) row.dataset.ln = String(newLine++);
        else if (columns === 1) row.dataset.ln = String(oldLine);
        if (columns === 1 && prefix !== "+") oldLine++;
      }
      if (writable && inHunk) {
        if (line.startsWith("@@")) {
          offset = 0;
          selected = new Set();
          action = hunkAction(++index, selected);
          row.prepend(action);
        } else if (style) {
          const changes = selected, number = offset++, control = action;
          const check = el("input");
          check.type = "checkbox";
          check.ariaLabel = "Select change " + (number + 1) + " in hunk " + (index + 1);
          check.onchange = () => {
            if (check.checked) changes.add(number);
            else changes.delete(number);
            control.textContent = verb + (changes.size ? " selected lines" : " hunk");
          };
          row.prepend(check);
        }
      }
      pre.append(row);
    }
    const marked = finding ? patchExcerpt(patch, finding).filter(row => row.hit).map(row => pre.children[row.index]) : [];
    for (const line of marked) line.classList.add("wb-target");
    if (marked.length) requestAnimationFrame(() => marked[0].scrollIntoView({ block: "center" }));
    fragment.append(pre);
    return fragment;
  }

  return { workbenchState, loadInto, loadPreview, source, patch };
}

/** What the two tabs use of the rest of the workbench. */
interface ExplorerNeighbors {
  activity: Pick<ActivityPanel, "git">;
  ai: Pick<AIReview, "findingsFor" | "applyFix" | "busy">;
  review: Pick<ReviewViews, "page">;
  fileActions: Workbench["fileActions"];
  lastTab: WorkbenchTabs["lastTab"];
}

export function mountExplorers(deps: WorkbenchDeps, state: WorkbenchState, viewers: WorkbenchViewers, neighbors: ExplorerNeighbors,
  { reveal, openFile, notifyNavigation }: StageActions): Record<"files" | "diffs", Explorer> {
  const { $, el, button, icon, request, modal, markdown, notice, documents } = deps;
  const { workbenchState, loadInto, loadPreview, source, patch } = viewers;
  const { activity, ai, review, fileActions, lastTab } = neighbors;
  const panel = $("workbench");

  function explorer(name: "files" | "diffs"): Explorer {
    const root = $(`panel-${name}`);
    const heading = root.querySelector<HTMLElement>(".wb-heading")!;
    const list = root.querySelector<HTMLElement>(".wb-list")!;
    const viewer = root.querySelector<HTMLElement>(".wb-viewer")!;
    const pathLabel = root.querySelector<HTMLElement>(".wb-path")!;
    const content = root.querySelector<HTMLElement>(".wb-content")!;
    const expand = $(`${name}-expand`);
    const files = name === "files";
    const actions = viewer.querySelector<HTMLElement>(".wb-actions") ?? el("div", undefined, "wb-actions");
    if (!actions.parentElement) content.before(actions);
    const banners = files ? undefined : diffBanners({ el, button, icon, notice, ai,
      bar: viewer.querySelector<HTMLElement>(".git-findings-bar")!, openReview: () => reveal("review") });
    /** The loaded patch of the diff on screen. */
    let diff: GitDiffResponse | undefined;
    const expanded = new Set<string>();
    let current: ExplorerView | undefined, dirty = false, blobUrl: string | undefined, editor: FileEditor | undefined;
    function leaveEditor() {
      if (!editor) return true;
      if (!editor.canLeave()) return false;
      navigate(current!, true);
      return true;
    }
    function release() {
      editor?.destroy();
      editor = undefined;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      blobUrl = undefined;
      content.replaceChildren();
    }
    function action(label: string, handler: () => void) {
      actions.append(button(label, handler, "wb-action"));
    }

    // ---- Viewer ---------------------------------------------------------------
    function navigate(view: ExplorerView, force = false) {
      if (!force && editor && !editor.canLeave()) return;
      const { path, kind, staged } = view;
      current = view;
      if (name === state.active && !panel.hidden) notifyNavigation(false);
      if (files) {
        for (const row of list.querySelectorAll<HTMLElement>(".wb-row")) {
          if (row.title === path) row.setAttribute("aria-current", "true");
          else row.removeAttribute("aria-current");
        }
      }
      release();
      diff = undefined;
      banners?.clear();
      dirty = false;
      actions.replaceChildren();
      viewer.hidden = false;
      viewer.dataset.view = kind;
      root.dataset.viewing = "true";
      const title = ({ log: "History", blame: "Blame", changes: "Changeset", turn: "Turn diff" } as Partial<Record<ExplorerView["kind"], string>>)[kind];
      pathLabel.textContent = pathLabel.title = [title, path, view.revision?.slice(0, 8)].filter(Boolean).join(" · ");
      if (kind === "changes" && !view.expanded) view.expanded = new Set();
      if (path) {
        if (view.fromGit) action("Back to Git", () => reveal(lastTab("Git")));
        if (kind !== "file") action("File", () => openFile(path));
        const inspect = (kind: "log" | "blame") => {
          if (files) reveal("diffs");
          views.diffs.navigate({ kind, path });
        };
        if (kind !== "log") action("History", () => inspect("log"));
        if (kind !== "blame" && !/\.(png|jpe?g|gif|webp|avif|bmp|ico|pdf)$/i.test(path)) {
          action("Blame", () => inspect("blame"));
        }
        for (const { label, run } of fileActions()) action(label, () => run(path));
      }
      if (kind === "turn") {
        showList(false);
        const snapshot = el("div", undefined, "wb-review");
        for (const part of view.patches) snapshot.append(patch(part));
        content.append(snapshot);
      } else if (kind === "diff") {
        void loadInto<GitDiffResponse>(content, "git/diff", { path, staged }, data => {
          diff = data;
          return patch(data, view.finding, async hunks => {
            try {
              await request("/api/git/stage-hunks", "POST", { projectId: data.projectId, path, staged: Boolean(staged), diffHash: data.hash, hunks });
            } catch (error) {
              if ((error as ApiError).code !== "diff_changed") throw error;
            }
            if (current === view) {
              void activity.git(state.project);
              refresh();
            }
          });
        }).then(() => { if (current === view) annotate(); });
      } else if (kind !== "file") {
        review.page(content, view, navigate);
      } else if (/\.pdf$/i.test(path)) {
        const available = window.penguinDesktop?.workbench?.openFile;
        content.append(el("p", available ? "Use Open externally to view this PDF in your system viewer."
          : "Open this PDF in a system viewer. Inline PDF previews are unavailable.", "wb-note"));
      } else if (/\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(path)) {
        void loadPreview(content, { path }, ({ kind, blob }) => {
          if (kind !== "image" || !blob.type.startsWith("image/")) throw new Error("Unsupported image format.");
          const image = el("img", undefined, "wb-image");
          image.alt = path;
          image.onerror = () => {
            if (image.isConnected) image.replaceWith(el("p", "Image could not be decoded.", "wb-note"));
          };
          blobUrl = URL.createObjectURL(blob);
          image.src = blobUrl;
          return image;
        });
      } else {
        void loadInto<FileResponse>(content, "workspace/file", { path }, (data) => {
          if (files && data.hash) {
            actions.prepend(button("Edit", () => {
              showList(false);
              editor = editFile({ $, content, actions, pathLabel, data, button, request, modal, notice,
                finish: force => navigate(view, force) });
            }, "wb-action"));
          }
          if (data.language !== "markdown") return source(data);
          action(view.raw ? "Preview" : "Source", () => navigate({ ...view, raw: !view.raw }));
          return view.raw ? source(data) : markdown(data.content);
        });
      }
    }
    function annotate() {
      if (current?.kind !== "diff" || !diff) return;
      void banners?.show(content, { path: current.path, staged: Boolean(current.staged), patch: diff.patch, marked: Boolean(current.finding) });
    }
    if (!files) {
      $("review-all").onclick = () => { navigate({ kind: "changes" }); showList(false); };
      $("git-history").onclick = () => { navigate({ kind: "log" }); showList(false); };
    }

    function showList(show: boolean) {
      list.hidden = !show;
      expand.ariaExpanded = String(show);
    }
    expand.onclick = () => showList(Boolean(list.hidden));
    function close(force: unknown = false) {
      if (force !== true && editor && !editor.canLeave()) return;
      current = undefined;
      if (name === state.active && !panel.hidden) notifyNavigation(false);
      release();
      diff = undefined;
      banners?.clear();
      actions.replaceChildren();
      list.querySelector("[aria-current]")?.removeAttribute("aria-current");
      viewer.hidden = true;
      delete viewer.dataset.view;
      root.dataset.viewing = "false";
      showList(true);
    }
    $(`${name}-close`).onclick = close;

    // ---- List -----------------------------------------------------------------
    function preview(row: HTMLElement, path: string, staged?: boolean) {
      if (!files) {
        list.querySelector("[aria-current]")?.removeAttribute("aria-current");
        row.setAttribute("aria-current", "true");
      }
      navigate({ kind: files ? "file" : "diff", path, staged });
      row.scrollIntoView({ block: "nearest" });
    }

    function folder(target: HTMLElement, path: string) {
      void loadInto<TreeResponse>(target, "workspace/tree", { path, depth: 1 }, ({ entries, truncated, limits }) => {
        const items = document.createDocumentFragment();
        if (!entries.length) {
          items.append(workbenchState("empty", "Empty folder",
            "This folder has no files or subfolders.", "Refresh", () => refresh()));
        }
        for (const entry of entries) {
          const row = button("", null!, "wb-row");
          row.title = entry.path;
          const directory = entry.type === "directory";
          if (directory) {
            const children = el("div", undefined, "wb-children");
            children.hidden = true;
            children.dataset.directory = entry.path;
            row.ariaExpanded = "false";
            row.append(icon("right"));
            row.onclick = () => {
              children.hidden = !children.hidden;
              row.ariaExpanded = String(!children.hidden);
              if (!children.hidden) {
                expanded.add(entry.path);
                folder(children, entry.path);
              } else {
                expanded.delete(entry.path);
                children.replaceChildren();
              }
            };
            items.append(row, children);
            if (expanded.has(entry.path)) (row.onclick as () => void)();
          } else {
            if (current?.path === entry.path) row.setAttribute("aria-current", "true");
            row.onclick = () => preview(row, entry.path);
            items.append(row);
          }
          row.append(icon(directory ? "folder" : "file"), el("span", entry.name));
          if (entry.symlink) row.append(el("small", "Link"));
          if (!directory) row.append(el("small", bytes(entry.size!)));
        }
        if (truncated) items.append(el("p", `Listing limited to ${limits.maxEntries} entries.`, "wb-note"));
        return items;
      });
    }

    let git: GitControls | undefined;
    const rows = el("div");
    function loadChanges() {
      if (!git && state.project) {
        const controls: GitControls = gitControls({ $, el, button, request, modal: documents.modal, field: documents.field,
          projectId: state.project.id, current: () => git === controls, list, dock: $("git-dock"),
          bulk: root.querySelector<HTMLElement>(".wb-git-bulk")!,
          refresh() {
            void activity.git(state.project);
            refresh();
          },
        });
        git = controls;
        list.append(rows);
      }
      void loadInto<GitStatusResponse>(git ? rows : list, "git/status", {}, changes);
    }

    function changes({ repository, branch, counts, files, truncated, limits }: GitStatusResponse) {
      git?.status(repository ? files : null, branch);
      if (!repository) {
        return workbenchState("empty", "This workspace is not a Git repository.",
          "Open a folder that uses Git to review changes.", "Show files", () => $("tab-files")?.click());
      }
      heading.textContent = branch?.head || branch?.oid?.slice(0, 8) || "Detached HEAD";
      heading.prepend(icon("fork"));
      if (branch?.ahead != null) heading.append(el("small", ` · ${branch.ahead} ahead · ${branch.behind} behind`, "muted"));
      heading.title = branch?.upstream ?? "";
      const items = document.createDocumentFragment();
      if (truncated) items.append(el("p", `Partial Git status · up to ${limits.maxFiles} files.`, "wb-note"));
      if (!files.length && !truncated) {
        items.append(workbenchState("empty", "Working tree clean",
          "Changed files appear here after edits or a run.", "Refresh", () => refresh()));
      }
      for (const [key, label] of [["conflicted", "Conflicts"], ["staged", "Staged"], ["unstaged", "Changes"], ["untracked", "Untracked"]] as const) {
        if (!counts[key]) continue;
        const group = el("details");
        group.open = true;
        const summary = el("summary", label);
        summary.append(el("small", counts[key]));
        group.append(summary);
        const staged = key === "staged";
        for (const file of files) {
          if (!file[key]) continue;
          const row = button("", () => preview(row, file.path, staged), "wb-row");
          if (current?.path === file.path && current.staged === staged) row.setAttribute("aria-current", "true");
          row.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
          row.dataset.path = file.path;
          row.dataset.status = file.conflicted ? "U" : staged ? file.index : file.worktree;
          row.append(icon("file"), el("span", row.title), el("b", row.dataset.status));
          const line = el("div", undefined, "wb-git-file");
          line.append(row);
          if (!file.conflicted && git) line.append(git.indexButton([file], staged));
          group.append(line);
        }
        items.append(group);
      }
      return items;
    }

    // ---- Lifecycle ------------------------------------------------------------
    function load() {
      if (dirty) return refresh();
      if (list.hasChildNodes()) return;
      heading.textContent = files ? state.project?.name ?? "Workspace" : "Git changes";
      heading.title = files ? state.project?.workspace ?? "" : "";
      if (files) folder(list, "");
      else loadChanges();
    }
    function reset() {
      close(true);
      git = undefined;
      for (const area of files ? [] : [$("git-dock"), root.querySelector<HTMLElement>(".wb-git-bulk")!]) {
        area.hidden = true;
        area.replaceChildren();
      }
      expanded.clear();
      list.replaceChildren();
      dirty = false;
    }
    function refresh(event?: LiveEvent) {
      dirty = false;
      const workspace = event?.type === "workspace_changed";
      const all = !event || event.overflow;
      if (!files) loadChanges();
      else if (all) {
        list.replaceChildren();
        load();
      } else if (workspace) {
        if (event.directories!.includes("")) folder(list, "");
        else for (const node of list.querySelectorAll<HTMLElement>("[data-directory]")) {
          if (node.isConnected && !node.hidden && event.directories!.includes(node.dataset.directory!)) {
            folder(node, node.dataset.directory!);
          }
        }
      }
      if (!current || editor) return;
      if (current.kind === "file" && !all && !event.paths?.includes(current.path!)) return;
      if (current.kind === "log" && workspace && !all) return;
      // The lines of a finding belong to the diff it was opened from.
      delete current.finding;
      if (current.kind === "changes") current.scroll = content.querySelector(".wb-review")?.scrollTop ?? current.scroll;
      navigate(current);
    }
    $(`${name}-refresh`).onclick = () => refresh();
    return { load, reset, leaveEditor, navigate, refresh, release, close, annotate, get path() { return current?.path; }, get kind() { return current?.kind; }, invalidate() { dirty = true; } };
  }

  const views = { files: explorer("files"), diffs: explorer("diffs") };
  return views;
}
