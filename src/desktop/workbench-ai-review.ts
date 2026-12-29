import { safeFixPrompt } from "./review-anchors.js";
import { findingCard } from "./review-findings.js";
import type { Finding, Rejection, REVIEW_LIMITS } from "../review/findings.js";
import type { InvalidReviewer, ReviewerDefinition } from "../review/instructions.js";
import type { appendReviewRecord, FileCoverage, ReviewRecord, StaleReason } from "../review/record.js";
import type { ChangesetFile, ChangesetResponse } from "./git-read.js";
import type { ApiError, RendererDeps, RequestFn } from "./renderer-types.js";

type ChangesetPage = ChangesetResponse & { projectId: string };

/** The whole changeset. Files beyond the retained size keep only their entry. */
type LoadedChangeset = Omit<ChangesetPage, "files"> & { files: Map<string, Pick<ChangesetFile, "entry"> & Partial<ChangesetFile>> };

/** How a review compares with the current changes. */
interface Staleness {
  stale: boolean;
  staleReason: StaleReason;
}

/** Whether a finished review was saved. */
interface Persistence {
  persisted: boolean;
  persistError: Awaited<ReturnType<typeof appendReviewRecord>>["persistError"];
}

/** A listed review, or one that finished in this window. Only the latter says whether it was saved. */
type ReviewItem = ReviewRecord & Staleness & Partial<Persistence>;

/** `GET /api/review`. */
interface ReviewListing {
  projectId: string;
  sessionId: string | null;
  reviewers: Omit<ReviewerDefinition, "instructions">[];
  invalidReviewers: InvalidReviewer[];
  /** Newest first. */
  reviews: ReviewItem[];
  limits: typeof REVIEW_LIMITS;
}

/** What a coverage summary shows: a review, its `started` event or the details of an error. */
type Coverage = Pick<ReviewRecord, "files"> & Partial<Pick<ReviewRecord, "filesOmitted" | "changesetTruncated" | "instructions">>;

/** The events of `POST /api/review/run` that the panel shows. */
type ReviewEvent =
  | { type: "started"; data: { id: string } & Pick<ReviewRecord, "reviewer" | "files" | "filesOmitted" | "changesetTruncated" | "instructions"> }
  | { type: "activity"; data: { tool: string; path: string | null } }
  | { type: "finding"; data: { finding: Finding } }
  | { type: "finding_rejected"; data: Rejection }
  | { type: "error"; data: string }
  | { type: "review"; data: { review: ReviewRecord } & Staleness & Persistence }
  | { type: "finished"; data: { code: number; stopped: boolean } };

interface ReviewRunInput {
  projectId: string | undefined;
  session: string | null | undefined;
  fingerprint: string | null;
  reviewer: string;
  focus?: string;
}

/** A review that runs in this window. */
interface ActiveReview {
  /** Run ID, once the server has started it. */
  id?: string;
  findings: Finding[];
  cards: HTMLElement;
  activity: HTMLElement;
  record?: ReviewItem;
  finished?: boolean;
  stopping?: boolean;
}

interface AIReviewDeps extends Pick<RendererDeps, "$" | "el" | "button" | "request"> {
  chat: {
    stream(path: string, input: ReviewRunInput, event: (event: ReviewEvent) => void): Promise<unknown>;
    /** Blocks the chat while a review runs. */
    lock(active: boolean): void;
    /** Adds a prompt to the composer without sending it. */
    draft(prompt: string): void;
  };
  projectId(): string | undefined;
  visible(): boolean;
  close(): void;
  openFinding(finding: Finding): void;
  /** The findings that apply may differ now: another chat, or a finished review. */
  reviewsChanged?(): void;
}

export interface AIReview {
  load(options?: { retry?: boolean; completed?: ActiveReview }): Promise<void>;
  reset(): void;
  invalidate(): void;
  refresh(): void;
  syncChat(id: string | null | undefined, busy: boolean): void;
  /** Findings of the chat's newest current review for one side of a file. Never those of a stale one. */
  findingsFor(path: string, staged: boolean): Promise<{ reviewId: string; findings: Finding[] } | undefined>;
  /** Drafts the fix of a finding that the server still lists as current. */
  applyFix(reviewId: string, findingId: string): Promise<"drafted" | "busy" | "outdated">;
  /** True while a fix cannot be drafted. */
  busy(): boolean;
}

/** `nothing_to_review` lists the skipped files in its details. */
function isCoverage(details: ApiError["details"]): details is Record<string, unknown> & Coverage {
  return Array.isArray(details?.files);
}

const words = (text: string | null | undefined) => text?.replaceAll("_", " ");
const staleReasons: Record<NonNullable<StaleReason>, string> = {
  changeset: "Files, staging or HEAD changed.",
  content: "File or index content changed. Lines may have moved.",
  unavailable: "The workspace or repository is unavailable.",
};
const coverageReasons: Record<string, string[]> = {
  reviewed: ["Reviewed"],
  truncated: ["Partly reviewed", "Only the first 64 KiB of these patches were shown."],
  budget: ["Over the size limit", "One review covers up to 100 files and 192 KiB. Commit or stage less, or use a reviewer with a narrower scope."],
  binary: ["Binary files"], submodule: ["Submodules"], empty: ["No content changes"],
  reviewer_scope: ["Outside this reviewer's scope"],
};
const errors: Record<string, string> = {
  busy: "The run slot is busy. Wait for the current operation to finish.",
  session_busy: "Another window is running this chat. Try again when it finishes.",
  changeset_changed: "The changeset changed. Refresh and retry.",
  provider_unavailable: "Configure a model provider for this chat to run a review.",
  nothing_to_review: "All files were skipped. Check file types and reviewer scope.",
  project_mismatch: "Choose a chat in this project.",
  empty_changeset: "No changes to review.",
  not_a_git_repository: "This workspace is not a Git repository.",
};

// A page can end early at the byte limit. Always follow the opaque cursor.
// Keep both sides for findings, without caching up to 2000 full patches.
export async function changeset(request: RequestFn, projectId: string, wanted: ReadonlySet<string>, signal: AbortSignal): Promise<LoadedChangeset> {
  const params = new URLSearchParams({ projectId, limit: "50" });
  const files: LoadedChangeset["files"] = new Map();
  let first: ChangesetPage | undefined, page: ChangesetPage, retained = 0;
  do {
    page = await request<ChangesetPage>("/api/git/changes?" + params, "GET", undefined, false, signal);
    signal.throwIfAborted();
    first ??= page;
    if (page.projectId !== projectId || page.fingerprint !== first.fingerprint || page.offset !== files.size) {
      throw Object.assign(new Error(), { code: "changeset_changed" });
    }
    for (const file of page.files) {
      const path = file.entry.path;
      const keep = retained < 4 * 1024 * 1024 || wanted.has(path);
      if (keep) retained += (file.staged?.patch.length ?? 0) + (file.unstaged?.patch.length ?? 0);
      files.set(path, keep ? file : { entry: file.entry });
    }
    params.set("cursor", page.nextCursor!);
    params.set("fingerprint", first.fingerprint!);
  } while (page.nextCursor!);
  return { ...first, files };
}

export function mountAIReview(ui: AIReviewDeps): AIReview {
  const { $, el, request, chat, projectId, visible, close } = ui;
  const reviewer = $<HTMLSelectElement>("reviewer"), focus = $<HTMLTextAreaElement>("review-focus"), history = $<HTMLSelectElement>("review-saved");
  const results = $("review-results"), status = $("review-status"), problem = $("review-error");
  const start = $<HTMLButtonElement>("review-run"), stop = $<HTMLButtonElement>("review-stop"), refresh = $<HTMLButtonElement>("review-refresh");
  let session: string | null | undefined, locked: boolean | undefined, loading: boolean | undefined,
    changes: LoadedChangeset | null | undefined, options: ReviewListing | null | undefined, running: ActiveReview | null | undefined;
  let dirty = true;
  let records: ReviewItem[] = [], selected: string | null | undefined, pending: AbortController | undefined;
  // Session-limit records can only recover their streamed findings in this window.
  const temporary = new Map<string, ReviewItem>();
  const note = (text: string) => el("p", text, "muted");
  function details(text: string) {
    const group = el("details");
    group.append(el("summary", text));
    return group;
  }
  function report(error: ApiError) {
    problem.hidden = false;
    problem.textContent = errors[error.code!] ?? error.message;
    if (error.code === "invalid_reviewer" && error.details?.error) problem.append(" · " + error.details.error);
    if (isCoverage(error.details)) problem.append(coverage(error.details));
  }
  function controls() {
    const wait = !session ? "Open a saved chat to run a review."
      : locked && !running ? "Wait for the active chat or operation to finish." : "";
    start.hidden = Boolean(running);
    stop.hidden = !running;
    stop.disabled = !running?.id || Boolean(running.stopping || running.record);
    start.disabled = Boolean(wait || loading || !changes?.fingerprint || !changes.totalFiles || !reviewer.value);
    refresh.disabled = reviewer.disabled = history.disabled = Boolean(loading || running);
    focus.disabled = Boolean(running);
    for (const fix of results.querySelectorAll<HTMLButtonElement>(".review-fix")) fix.disabled = Boolean(locked || loading || running);
    for (const fix of $("workbench").querySelectorAll<HTMLButtonElement>(".ai-banner-fix")) fix.disabled = busy();
    const reason = loading ? "Loading reviewers and changes…" : wait ||
      (!changes?.totalFiles ? "No changes to review." : !reviewer.value ? "Select a reviewer." : "");
    if (start.disabled) start.setAttribute("aria-description", reason || "Review unavailable.");
    else start.removeAttribute("aria-description");
    if (!running && status.textContent !== (loading ? reason : wait)) status.textContent = loading ? reason : wait;
    $("tab-review").classList.toggle("review-running", Boolean(running));
  }
  function reviewerInfo() {
    const node = $("review-info");
    node.replaceChildren();
    const item = options?.reviewers.find(r => r.id === reviewer.value);
    if (item) {
      const limits = options!.limits;
      const fold = details(`${item.maxTurns} turns · ${limits.maxFiles} files · ${limits.maxPatchBytes / 1024} KiB`);
      fold.append(note(item.description), note("Scope · " + (item.paths.join(", ") || "All changed files")),
        note("Read tools · " + (item.tools.join(", ") || "None")),
        note(`${limits.maxFindings} findings · ${limits.maxFindingBytes / 1024} KiB · ${limits.timeoutMs / 60000} min`),
        note(`Last ${limits.maxSavedReviews} reviews · Findings kept for the latest ${limits.maxReviewsWithFindings}`));
      node.append(fold);
    } else node.append(note("No valid reviewers available."));
    for (const issue of options!.invalidReviewers) node.append(el("p", issue.source + " · " + issue.error, "review-warning"));
  }
  function coverage(record: Coverage) {
    const groups = Map.groupBy(record.files, (file): string => file.review === "reviewed" ? "reviewed" : file.reason ?? file.review);
    const count = (review: FileCoverage["review"]) => record.files.filter(file => file.review === review).length;
    const partial = count("partial"), skipped = count("skipped");
    const fold = details([`${count("reviewed") + partial} of ${record.files.length + (record.filesOmitted ?? 0)} files reviewed`,
      partial && partial + " partial", skipped && skipped + " skipped"].filter(Boolean).join(" · "));
    fold.className = "review-coverage";
    // What was read comes first, then one group per reason for everything that was not.
    for (const reason of ["reviewed", ...[...groups.keys()].filter(key => key !== "reviewed")]) {
      const files = groups.get(reason);
      if (!files) continue;
      const [title, help] = coverageReasons[reason] ?? [words(reason)!];
      const group = el("section");
      const heading = el("h4", title);
      heading.append(el("small", files.length));
      const list = el("ul");
      list.append(...files.map(file => {
        const item = el("li", file.path);
        item.title = file.path;
        return item;
      }));
      group.append(heading, ...(help ? [note(help)] : []), list);
      fold.append(group);
    }
    if (record.filesOmitted) fold.append(note(record.filesOmitted + " file entries omitted"));
    if (record.changesetTruncated) fold.append(note("Git status truncated"));
    for (const instruction of record.instructions ?? []) fold.append(note(instruction.source + " · " + instruction.files + " files"));
    return fold;
  }
  function draw(record: ReviewItem | undefined) {
    results.replaceChildren();
    if (!record) {
      if (session && options) results.append(note("No saved reviews in this chat."));
      return;
    }
    const stale = record.staleReason || (record.stale || !changes?.repository ? "unavailable"
      : record.fingerprint !== changes.fingerprint ? "changeset" : null);
    const heading = el("div", undefined, "review-outcome");
    heading.dataset.status = record.status;
    heading.append(el("strong", [record.status, words(record.reason)].filter(Boolean).join(" · ")),
      el("span", record.findings.length + " findings"));
    results.append(heading);
    if (stale) results.append(el("p", "Stale · " + staleReasons[stale] + " Run a new review to refresh.", "review-warning"));
    if (record.model) results.append(note([record.model.provider, record.model.model].filter(Boolean).join(" · ")));
    if (record.summary) results.append(el("p", record.summary));
    if (record.persisted === false) results.append(el("p", "Not saved · " + words(record.persistError), "review-warning"));
    if (record.findingsRemoved) results.append(note(record.findingsRemoved === "retention"
      ? "Older review · Findings expired." : "Session limit · Findings were not saved."));
    if (record.findingsOmitted) results.append(note(record.findingsOmitted + " findings omitted due to review limits."));
    if (record.rejected.total) results.append(note(`${record.rejected.total} rejected · ` +
      Object.entries(record.rejected.reasons).map(([reason, count]) => `${words(reason)} (${count})`).join(", ")));
    results.append(coverage(record));
    for (const f of record.findings) results.append(findingCard(ui, f, stale ? null : changes!.files.get(f.path), stale ? null : draft, ui.openFinding));
  }
  function compose(finding: Finding) {
    if (innerWidth <= 1024) close();
    chat.draft(safeFixPrompt(finding));
  }
  function draft(finding: Finding) {
    if (locked || running || loading || dirty) return;
    compose(finding);
  }
  // A load that was given up leaves `loading` set until the next one.
  const busy = () => Boolean(locked || running || (loading && !pending?.signal.aborted));
  /** The chat's reviews as the server judges them now. Undefined when the chat or project moved on. */
  async function listing(): Promise<ReviewListing | undefined> {
    const id = projectId(), chatId = session;
    if (!id || !chatId) return;
    const data = await request<ReviewListing>("/api/review?" + new URLSearchParams({ projectId: id, session: chatId }), "GET", undefined, false);
    if (data.projectId === id && data.sessionId === chatId && projectId() === id && session === chatId) return data;
  }
  async function findingsFor(path: string, staged: boolean) {
    const review = (await listing())?.reviews.find(item => !item.stale && !item.staleReason);
    if (!review) return;
    const side = staged ? "staged" : "unstaged";
    return { reviewId: review.id, findings: review.findings.filter(finding => finding.path === path && finding.diff === side) };
  }
  async function applyFix(reviewId: string, findingId: string) {
    if (busy()) return "busy";
    const review = (await listing())?.reviews.find(item => item.id === reviewId);
    const finding = review && !review.stale && !review.staleReason ? review.findings.find(item => item.id === findingId) : undefined;
    if (!finding) return "outdated";
    if (busy()) return "busy";
    compose(finding);
    return "drafted";
  }
  function showHistory() {
    $("review-history").hidden = !records.length;
    history.replaceChildren(...records.map(r => new Option(
      [r.reviewer.name, new Date(r.completedAt).toLocaleString(), r.status, r.stale && "stale"].filter(Boolean).join(" · "), r.id)));
    if (records.some(r => r.id === selected)) history.value = selected!;
    selected = history.value;
    draw(records.find(r => r.id === selected));
    controls();
  }
  function reset() {
    pending?.abort();
    loading = false;
    changes = options = selected = null;
    temporary.clear();
    records = [];
    focus.value = "";
    reviewer.replaceChildren();
    $("review-info").replaceChildren();
    $("review-files").replaceChildren();
    $("review-scope").textContent = "";
    problem.hidden = true;
    dirty = true;
    showHistory();
  }
  async function load({ retry = true, completed }: { retry?: boolean; completed?: ActiveReview } = {}): Promise<void> {
    if (!dirty || running || !visible()) return;
    dirty = false;
    pending?.abort();
    pending = new AbortController();
    const { signal } = pending;
    const id = projectId();
    if (!id) { status.textContent = "Choose a project to review changes."; return; }
    loading = true;
    controls();
    results.replaceChildren();
    if (!completed) problem.hidden = true;
    const params = new URLSearchParams({ projectId: id });
    if (session) params.set("session", session);
    try {
      const data = await request<ReviewListing>("/api/review?" + params, "GET", undefined, false, signal);
      if (signal.aborted) return;
      if (data.projectId !== id || data.sessionId !== (session ?? null)) throw new Error("Chat changed. Refresh the review.");
      options = data;
      const previous = reviewer.value;
      reviewer.replaceChildren(...data.reviewers.map(r => new Option(r.name + " · " + r.scope, r.id)));
      if (data.reviewers.some(r => r.id === previous)) reviewer.value = previous;
      focus.maxLength = data.limits.maxFocusChars;
      reviewerInfo();
      records = data.reviews;
      // The final event is authoritative even if a subsequent list request
      // does not yet include it. Never reuse unchecked line anchors.
      const latest = completed?.record;
      if (latest?.persisted && !records.some(item => item.id === latest.id)) {
        records.unshift({ ...latest, stale: true, staleReason: latest.staleReason || "unavailable" });
      }
      for (const local of temporary.values()) {
        const saved = records.find(r => r.id === local.id);
        if (saved?.findingsRemoved === "session_limit") saved.findings = local.findings;
        else if (!saved && !local.persisted) records.unshift({ ...local, stale: true, staleReason: "unavailable" });
      }
      const current = records.find(r => r.id === selected) ?? records[0];
      const wanted = new Set(current?.findings.map(f => f.path));
      const snapshot = await changeset(request, id, wanted, signal);
      if (signal.aborted) return;
      changes = snapshot;
      $("review-scope").textContent = !changes.repository ? "No Git repository" :
        !changes.totalFiles ? "Working tree clean" : `${changes.totalFiles}${changes.statusTruncated ? "+" : ""} changed files`;
      const files = details("Changeset · " + (changes.branch?.head || "Workspace"));
      for (const { entry } of changes.files.values()) files.append(note(entry.path + " · " + entry.kind));
      if (changes.statusTruncated) files.append(note("Git status truncated"));
      $("review-files").replaceChildren(...(changes.totalFiles ? [files] : []));
    } catch (error) {
      if (signal.aborted) return;
      if ((error as ApiError).code === "changeset_changed" && retry) { dirty = true; return load({ retry: false, completed }); }
      changes = null;
      $("review-scope").textContent = "Review unavailable";
      $("review-files").replaceChildren();
      report(error as ApiError);
    } finally {
      if (!signal.aborted) {
        loading = false;
        showHistory();
      }
    }
  }

  function onEvent({ type, data }: ReviewEvent) {
    const run = running!;
    switch (type) {
      case "started":
        run.id = data.id;
        results.replaceChildren(coverage(data), run.activity, run.cards);
        status.textContent = "Reviewing with " + data.reviewer.name + "…";
        controls();
        break;
      case "activity":
        run.activity.append(note([data.tool, data.path].filter(Boolean).join(" · ")));
        run.activity.firstChild!.textContent = "Activity · " + (run.activity.childElementCount - 1);
        if (!run.stopping) status.textContent = [data.tool, data.path].filter(Boolean).join(" · ");
        break;
      case "finding":
        run.findings.push(data.finding);
        // Wait for the final staleness check before annotating patches.
        run.cards.append(findingCard(ui, data.finding));
        if (!run.stopping) status.textContent = `Reviewing · ${run.findings.length} findings`;
        break;
      case "finding_rejected":
        run.activity.append(note(["Rejected", words(data.reason), data.field, data.path].filter(Boolean).join(" · ")));
        run.activity.firstChild!.textContent = "Activity · " + (run.activity.childElementCount - 1);
        if (!run.stopping) status.textContent = "Finding rejected · " + words(data.reason);
        break;
      case "error":
        report(new Error(data));
        break;
      case "review": {
        const { review, ...meta } = data;
        const record: ReviewItem = { ...review, ...meta };
        if (record.findingsRemoved === "session_limit") record.findings = run.findings;
        if (!record.persisted || record.findingsRemoved === "session_limit") {
          temporary.set(record.id, record);
          if (temporary.size > options!.limits.maxReviewsWithFindings) temporary.delete(temporary.keys().next().value!);
        }
        run.record = record;
        records = [record, ...records].slice(0, options!.limits.maxSavedReviews);
        selected = record.id;
        // Re-read the matching patch even when the path fingerprint is
        // unchanged: content may have changed before the reviewer started.
        if (record.findings.length && !record.stale && record.persisted) dirty = true;
        status.textContent = "Finishing review…";
        break;
      }
      case "finished":
        run.finished = true;
        status.textContent = data.stopped ? "Cancelled" : data.code ? "Review failed" : "Review finished";
        break;
    }
  }
  async function runReview() {
    if (start.disabled || running || dirty || locked) return;
    const input: ReviewRunInput = { projectId: projectId(), session, fingerprint: changes!.fingerprint, reviewer: reviewer.value };
    if (focus.value.trim()) input.focus = focus.value.trim();
    running = { findings: [], cards: el("div", undefined, "review-cards"), activity: details("Activity") };
    problem.hidden = true;
    results.replaceChildren();
    $("review-history").hidden = true;
    status.textContent = "Preparing changes…";
    chat.lock(true);
    try {
      await chat.stream("/api/review/run", input, onEvent);
      if (!running.finished || !running.record) throw new Error("Review stream interrupted. Refresh to check saved results.");
    } catch (error) {
      report(error as ApiError);
      if ((error as ApiError).code === "changeset_changed" || (error as ApiError).code === "empty_changeset") dirty = true;
    } finally {
      const completed = running;
      running = null;
      chat.lock(false);
      if (dirty) await load({ completed });
      else if (completed.record || !completed.id) showHistory();
      if (completed.record && selected === completed.record.id && completed.activity.childElementCount > 1) {
        results.append(completed.activity);
      }
      controls();
      ui.reviewsChanged?.();
    }
  }
  stop.onclick = async () => {
    const run = running;
    if (!run?.id || run.stopping) return;
    run.stopping = true;
    status.textContent = "Stopping review…";
    controls();
    try { await request("/api/stop", "POST", { id: run.id }); }
    catch (error) {
      if (running !== run) return;
      run.stopping = false;
      status.textContent = "Review still running";
      report(error as ApiError);
      controls();
    }
  };
  function invalidate() {
    dirty = true;
    pending?.abort();
  }
  function refreshView() {
    invalidate();
    void load();
  }
  reviewer.onchange = reviewerInfo;
  history.onchange = () => {
    selected = history.value;
    const record = records.find(r => r.id === selected)!;
    if (!record.stale && changes && record.findings.some(f => !changes!.files.get(f.path)?.[f.diff])) refreshView();
    else {
      draw(record);
      controls();
    }
  };
  start.onclick = runReview;
  refresh.onclick = refreshView;
  return {
    load, reset, invalidate, refresh: refreshView, findingsFor, applyFix, busy,
    syncChat(id, chatBusy) {
      const changed = session !== id;
      locked = chatBusy;
      if (changed) {
        session = id;
        reset();
        void load();
        ui.reviewsChanged?.();
      } else controls();
    },
  };
}
