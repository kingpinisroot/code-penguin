// The review of a trusted project whose hooks, tools or permission settings changed: what changed in each file, and the
// user's approval of exactly that content (src/config/trust-review.ts, /api/trust/review).
import type { TrustReview, TrustReviewDetails } from "../config/trust-review.js";
import type { ApiRequest } from "./api-client.js";
import type { ButtonFn, DomQuery, ElFn, ModalFn, NoticeFn } from "./renderer-types.js";

interface TrustReviewDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  modal: ModalFn;
  notice: NoticeFn;
  request: ApiRequest;
  reloadBoot(): Promise<unknown>;
  /** Opens the list of trusted folders, where trust is revoked. */
  manageFolders(): Promise<void>;
}

/** The chat (its worktree has its own files) or the project to review; neither means the open project. */
export interface TrustReviewScope { session?: string; projectId?: string }

const CHANGES = { added: "New", changed: "Changed", removed: "Removed" } as const;

/** Why the dialog appears, in the user's terms. */
export function reviewReason({ reason, fileCount }: Pick<TrustReview, "reason" | "fileCount">): string {
  if (reason === "too_many_files") {
    return "This project has too many hook, skill and settings files to compare, so changes to them would go unnoticed. " +
      "Remove what does not belong there, or stop trusting the project to run without them.";
  }
  if (reason === "unreadable") {
    return "Some of this project’s hook, skill and settings files cannot be read, so Code Penguin cannot tell whether they changed. " +
      "Make them readable, or stop trusting the project to run without them.";
  }
  const files = fileCount === 1 ? "1 file" : fileCount + " files";
  return (reason === "changed" ? files + " changed since you trusted this project, for example through a pull or an agent’s command. "
    : files + " may have changed since you trusted this project. Code Penguin has no record of what they contained then. ") +
    "These files decide which hooks, tools, skills and permissions the project brings. No agent starts here until you decide.";
}

export function mountTrustReview({ $, el, button, modal, notice, request, reloadBoot, manageFolders }: TrustReviewDeps) {
  function diffView(diff: string): HTMLElement {
    const pre = el("pre", undefined, "trust-diff");
    pre.tabIndex = 0;
    for (const line of diff.replace(/\n$/, "").split("\n")) {
      const row = el("span", line, "code-line");
      row.dataset.side = line.startsWith("@@") ? "meta" : line[0] === "+" ? "add" : line[0] === "-" ? "remove" : "both";
      pre.append(row);
    }
    return pre;
  }

  function fileRow(file: TrustReviewDetails["files"][number], open: boolean, label: string): HTMLElement {
    const row = el("details", undefined, "trust-file") as HTMLDetailsElement;
    row.open = open;
    const summary = el("summary");
    summary.append(el("code", file.path), el("small", label, "muted"));
    row.append(summary, file.diff ? diffView(file.diff) : el("p", file.note, "muted"));
    return row;
  }

  /** Shows the changes that wait for a decision. Resolves to false when there are none. */
  async function reviewTrust(scope: TrustReviewScope = {}): Promise<boolean> {
    const query = new URLSearchParams(Object.entries(scope).filter(([, value]) => value) as [string, string][]);
    const { review } = await request<{ review: TrustReviewDetails | null }>("/api/trust/review?" + query);
    if (!review) return false;
    const workspace = el("strong", review.workspace);
    workspace.id = "trust-review-workspace";
    const files = el("div");
    files.id = "trust-review-files";
    // Without a record nobody knows what is new: the whole file is shown.
    files.append(...review.files.map((file, index) =>
      fileRow(file, index < 3, review.reason === "unrecorded" ? "Current content" : CHANGES[file.change])));
    const hidden = review.fileCount - review.files.length;
    const stop = button("Stop trusting…", () => {
      $<HTMLDialogElement>("dialog").close();
      void manageFolders();
    }, "quiet-button");
    const { fingerprint } = review;
    modal("Review project changes", fingerprint ? "Trust changes" : "Done", async () => {
      if (!fingerprint) return;
      try { await request("/api/trust/review", "POST", { ...scope, fingerprint, confirm: true }); }
      catch (error) {
        if ((error as { code?: string }).code !== "trust_review_changed") throw error;
        // What was on screen is outdated: show the current content instead of approving it unseen.
        await reviewTrust(scope);
        $("dialog-error").textContent = (error as Error).message;
        $("dialog-error").hidden = false;
        return false;
      }
      await reloadBoot();
      notice("Project changes trusted. They apply from the next run.", "success");
    }, [workspace, el("p", reviewReason(review)), files,
      ...(hidden > 0 ? [el("p", hidden + " more files changed and are not listed here. Trusting covers them too.")] : []), stop]);
    return true;
  }

  return { reviewTrust };
}
