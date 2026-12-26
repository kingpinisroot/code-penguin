import { keymap, matchesKey, shortcut, ariaShortcut } from "./commands.js";
import { sourceLink } from "./chat-activity.js";
import type { GitBranch } from "./git-read.js";
import type { gitCommit, gitPullRequest, gitPush } from "./git-write.js";
import type { ApiError, GitStatusEntry, RendererDeps } from "./renderer-types.js";

type GitWriteOperation = "stage" | "unstage" | "commit" | "push" | "pull-request";
type PushPreview = Awaited<ReturnType<typeof gitPush>>["preview"];
type PullRequestPreview = Awaited<ReturnType<typeof gitPullRequest>>["preview"];

/** Body of a Git write. Each operation reads its own fields. */
interface GitWriteInput {
  paths?: string[];
  message?: string;
  confirm?: boolean;
  /** HEAD as the confirmed preview showed it. */
  sha?: string;
  /** Where the confirmed push preview goes. */
  remote?: string;
  remoteBranch?: string;
  title?: string;
  body?: string;
  base?: string;
}

/** The fields of all Git write responses. The one that is present tells what happened. */
interface GitWriteResult {
  projectId: string;
  commit?: Awaited<ReturnType<typeof gitCommit>>["commit"];
  pushed?: boolean;
  /** Belongs to a push or a pull request, depending on the operation. */
  preview?: PushPreview | PullRequestPreview;
  // Pull requests
  created?: boolean;
  existing?: boolean;
  via?: "gh" | "browser";
  url?: string;
}

interface GitControlsDeps extends Pick<RendererDeps, "$" | "el" | "button" | "request" | "modal" | "field"> {
  projectId: string;
  /** False once another project replaced these controls. */
  current(): boolean;
  refresh(): void;
  /** Scrolling container of the changed files. */
  list: HTMLElement;
  /** Pinned below the list: commit message, actions, branch and feedback. */
  dock: HTMLElement;
  /** Above the list: stage or unstage everything. */
  bulk: HTMLElement;
}

export interface GitControls {
  /** `null` hides the controls outside a repository. Without a branch, the last one stays. */
  status(files: GitStatusEntry[] | null, branch?: GitBranch | null): void;
  indexButton(files: GitStatusEntry[], unstage: boolean, all?: boolean): HTMLButtonElement;
}

/** What the last status says about the branch. It knows nothing about pull requests, so it claims nothing. */
function upstreamText({ head, upstream, ahead, behind }: GitBranch) {
  if (!head) return "Detached HEAD";
  if (!upstream) return head + " · No upstream branch";
  if (ahead === null || behind === null) return `${head} → ${upstream} · Upstream not found locally`;
  return `${head} → ${upstream} · ${ahead} ahead · ${behind} behind`;
}

export function gitControls({ $, el, button, request, modal, field, projectId, current, refresh, list, dock, bulk }: GitControlsDeps): GitControls {
  const label = el("label", "Commit message", "git-dock-label");
  label.htmlFor = "git-message";
  const message = el("textarea");
  message.id = label.htmlFor;
  message.placeholder = "Commit message";
  message.ariaLabel = message.placeholder;
  message.rows = 2;
  message.maxLength = 10000;
  const actions = el("div", undefined, "wb-git-actions");
  const commit = button("Commit", () => write("commit", { message: message.value }), "wb-action primary");
  commit.title = keymap.commit[1] + " (" + shortcut("commit") + ")";
  commit.setAttribute("aria-keyshortcuts", ariaShortcut("commit"));
  const push = button("Push", () => write("push"), "wb-action git-push");
  const pr = button("Pull request", () => write("pull-request"), "wb-action git-pr");
  const commitCount = el("span", undefined, "git-count");
  const pushMeta = el("span", undefined, "git-meta");
  const prMeta = el("span", undefined, "git-meta");
  commitCount.hidden = pushMeta.hidden = prMeta.hidden = true;
  commit.append(commitCount);
  push.append(pushMeta);
  pr.append(prMeta);
  const upstream = el("p", undefined, "git-upstream");
  const feedback = el("div", undefined, "wb-git-feedback");
  feedback.setAttribute("role", "status");
  actions.append(commit, push, pr);
  dock.replaceChildren(label, message, actions, upstream, feedback);
  let busy = false, staged = false;

  function sync() {
    message.disabled = busy || !staged;
    commit.disabled = message.disabled || !message.value.trim();
    push.disabled = pr.disabled = busy;
    for (const area of [list, bulk]) {
      for (const control of area.querySelectorAll<HTMLButtonElement>(".wb-git-index")) control.disabled = busy;
    }
  }
  message.oninput = () => { commit.disabled = message.disabled || !message.value.trim(); };
  message.onkeydown = event => {
    if (matchesKey(event, "commit") && !event.isComposing && !event.repeat && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      commit.click();
    }
  };

  function indexButton(files: GitStatusEntry[], unstage: boolean, all = false) {
    const verb = unstage ? "Unstage" : "Stage";
    const control = button(verb + (all ? " all" : ""), () => {
      const paths = files.flatMap(file => file.origPath && (unstage ? file.index : file.worktree) === "R"
        ? [file.origPath, file.path] : [file.path]);
      void write(unstage ? "unstage" : "stage", { paths: [...new Set(paths)] });
    }, "wb-action wb-git-index");
    control.disabled = busy;
    if (!all) control.ariaLabel = verb + " " + files[0].path;
    return control;
  }

  function status(files: GitStatusEntry[] | null, branch?: GitBranch | null) {
    dock.hidden = !files;
    bulk.replaceChildren();
    const added = files?.filter(file => file.staged) ?? [];
    const changes = files?.filter(file => file.unstaged || file.untracked) ?? [];
    staged = added.length > 0;
    if (changes.length) bulk.append(indexButton(changes, false, true));
    if (staged) bulk.append(indexButton(added, true, true));
    bulk.hidden = !bulk.childElementCount;
    commitCount.textContent = staged ? String(added.length) : "";
    commitCount.hidden = !staged;
    if (branch !== undefined) {
      upstream.textContent = branch ? upstreamText(branch) : "";
      pushMeta.textContent = [branch?.ahead ? "↑" + branch.ahead : "", branch?.behind ? "↓" + branch.behind : ""].filter(Boolean).join(" ");
      pushMeta.hidden = !pushMeta.textContent;
    }
    sync();
  }
  status(null);

  function previewPush(data: PushPreview) {
    const fields = [el("strong", `${data.branch} → ${data.remote}/${data.remoteBranch}`),
      el("p", data.url, "muted")];
    if (data.setsUpstream) fields.push(el("p", "This push sets the upstream for this branch."));
    if (data.behind) fields.push(el("p", `Behind by ${data.behind}. The remote may reject this push.`, "wb-git-error"));
    const commits = el("ul", undefined, "wb-git-commits");
    for (const entry of data.commits) commits.append(el("li", entry.sha + " " + entry.subject));
    if (data.ahead) fields.push(el("p", `${data.ahead} ahead · Showing ${data.commits.length} commits`), commits);
    else if (!data.setsUpstream) fields.push(el("p", "Nothing to push."));
    // The server refuses the push when the commit or its destination no longer match this preview.
    modal("Push changes?", "Push", () => {
      void write("push", { confirm: true, sha: data.sha, remote: data.remote, remoteBranch: data.remoteBranch });
    }, fields);
  }

  function previewRequest(data: PullRequestPreview) {
    if (data.needsPush) {
      modal("Push before opening a pull request", "Push…", () => { void write("push"); },
        [el("p", `Push ${data.head} first, then reopen Pull request.`)]);
      return;
    }
    const browser = data.via === "browser";
    const fields = [field("Base branch", "base", data.base, { required: true }),
      field("Title", "title", data.title, { required: true }),
      field("Description", "body", data.body, { multiline: true, rows: 5 })];
    modal("Pull request from " + data.head, browser ? "Open in browser" : "Create pull request", form => {
      void write("pull-request", { ...Object.fromEntries(form), confirm: true, sha: data.sha });
    }, fields, browser ? "The comparison opens in your browser. Copy any title and description edits there before submitting."
      : "GitHub CLI (gh) will create this pull request.");
  }

  async function write(operation: GitWriteOperation, input: GitWriteInput = {}) {
    if (busy || !current()) return;
    busy = true;
    sync();
    feedback.classList.remove("wb-git-error");
    feedback.textContent = "Working…";
    try {
      const paths = input.paths;
      let result!: GitWriteResult;
      // The write API accepts at most 500 paths per request.
      for (let offset = 0; offset < (paths?.length ?? 1); offset += 500) {
        result = await request<GitWriteResult>("/api/git/" + operation, "POST", { projectId,
          ...(paths ? { paths: paths.slice(offset, offset + 500) } : input) });
        if (!current() || result.projectId !== projectId) return;
      }
      feedback.replaceChildren();
      if (result.commit) {
        message.value = "";
        feedback.textContent = "Committed " + result.commit.shortSha;
      } else if (result.url) {
        const link = sourceLink(el, { title: result.existing ? "Existing pull request" :
          result.created ? "Pull request created" : "Open comparison", url: result.url });
        feedback.append(link);
        if (result.via === "browser") {
          const draft = el("details");
          draft.append(el("summary", "Copy your draft"), el("pre", input.title + "\n\n" + input.body));
          feedback.append(draft);
          link.click();
        }
      } else if ("pushed" in result) {
        feedback.textContent = result.pushed ? "Pushed to " + (result.preview as PushPreview).remote : "Already up to date";
      } else if (result.preview) {
        if (operation === "push") previewPush(result.preview as PushPreview);
        else previewRequest(result.preview as PullRequestPreview);
        return;
      }
      if (paths || result.commit) status([]);
      refresh();
    } catch (error) {
      if (!current()) return;
      feedback.classList.add("wb-git-error");
      feedback.textContent = (error as ApiError).message;
      if ((error as ApiError).code === "not_trusted") {
        feedback.textContent = "Trust this project before making Git changes. ";
        feedback.append(button("Review trust", () => $("project-trust").click(), "wb-action"));
      }
      if ((error as ApiError).details?.output) {
        const details = el("details");
        details.append(el("summary", "Command output"), el("pre", (error as ApiError).details!.output as string));
        feedback.append(details);
      }
      if (input.paths?.length! > 500) refresh();
    } finally {
      busy = false;
      if (current()) sync();
    }
  }
  return { status, indexButton };
}
