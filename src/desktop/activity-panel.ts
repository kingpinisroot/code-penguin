import { helperActivity, helperState, helperTarget, sourceLink } from "./chat-activity.js";
import { mountSubagentChat } from "./subagent-chat.js";
import type { ChangeArtifact } from "../core/changes.js";
import type { CheckpointRestoreRecord } from "../sessions/index.js";
import type { conversationActivity, HelperAgent } from "./chat-activity.js";
import type { GitStatusResponse } from "./git-read.js";
import type { ContextUsage } from "./model-usage.js";
import type { ApiError, ProjectRecord, RendererDeps, SavedSessionDetail } from "./renderer-types.js";
import type { CheckpointDiffFile, CheckpointFile, TurnCheckpoint } from "./turn-checkpoints.js";

/** One diff of a turn, ready to render. */
export interface TurnPatch {
  label: string;
  /** Empty when there is nothing to show; the label says why. */
  patch: string;
  additions?: number | null;
  deletions?: number | null;
  binary?: boolean;
}

/** A turn of the rendered transcript. */
export interface TurnRecord {
  section: HTMLElement;
  changes: ChangeArtifact[];
  eventIndex: number;
  prompt?: string;
  /** Epoch milliseconds. A turn without a user message has no start. */
  start?: number;
  end?: number;
}

/** What the panel shows of a chat. A live run has no `turns` until its transcript is rendered. */
export interface PanelActivity extends Pick<ReturnType<typeof conversationActivity>, "agents" | "sources"> {
  turns?: TurnRecord[];
  /** Questions above the drawn turns, by turn ID. The checkpoint history names them. */
  prompts?: ReadonlyMap<string | number, string | undefined>;
  restores?: CheckpointRestoreRecord[];
}

interface ReviewDeps extends Pick<RendererDeps, "$" | "el" | "button" | "icon" | "request" | "notice" | "modal"> {
  formatDuration(ms: number | undefined): string;
  patch(part: TurnPatch): Node;
  openDiff(path: string, patches: TurnPatch[]): void;
  /** False while a run could edit the same files. */
  canRestore(sessionId: string | null | undefined): boolean;
  /** The chat after a restore. Absent when the server could not record it. */
  restored(session: SavedSessionDetail | undefined): void;
}

export interface ActivityPanelDeps extends ReviewDeps, Omit<Parameters<typeof mountSubagentChat>[0], keyof ReviewDeps> {
  reveal(tab: string): void;
  closeDetails(): void;
  repositoryChanged?(projectId: string, repository: boolean): void;
  /** Number of changed files, or 0 without any or outside a repository. */
  changesCounted?(count: number): void;
}

export interface ActivityPanel {
  /** `force` renders again although the same activity object was mutated. */
  sync(id: string | null | undefined, activity: PanelActivity, force?: boolean): void;
  /** Adds receipts to older turns before they are put above the drawn ones. */
  earlier(turns: TurnRecord[]): void;
  git(project: Pick<ProjectRecord, "id" | "name" | "workspace"> | null | undefined): Promise<void>;
  markRead(): void;
  dismissOverlay(): void;
  /** Takes a helper ID or the ID of the tool call that started it. */
  openAgent(id: string | undefined): boolean;
  tick(): void;
  progress(agents: Map<string, HelperAgent>): void;
  context(usage: ContextUsage | null | undefined): void;
  sidechat(exists: boolean, running: boolean): void;
}

interface PanelSection {
  node: HTMLElement;
  heading: HTMLElement;
  count: HTMLElement;
}

interface LineCounts {
  additions?: number | null;
  deletions?: number | null;
}

/** One recorded edit, or a checkpoint's diff of the file. Edits carry `patch`, checkpoints `diff`. */
interface FilePart extends LineCounts {
  path: string;
  status?: string;
  binary?: boolean;
  patch?: string | null;
  diff?: string;
  omitted?: string | null;
  truncated?: boolean;
  redacted?: boolean;
}

/** A changed file of a turn: its recorded edits, its checkpoint entry, or both. */
interface ReviewFile extends FilePart {
  /** Recorded edits, oldest first. */
  parts?: FilePart[];
  /** Status of the first edit. */
  first?: string;
  /** The turn created the file. */
  created?: boolean;
}

type RecordedFile = ReviewFile & { parts: FilePart[] };

interface SkippedFile { path: string; reason?: string }

/** Response of a restore. A refused one has the same fields in its error details. */
interface RestoreReply {
  restored?: string[];
  skipped?: Array<string | SkippedFile>;
  session?: SavedSessionDetail;
}

type FileReason = [path: string, reason: string | undefined];

/** The combined result over all checkpoints of a turn. */
interface RestoreResult {
  restored: string[];
  partial: FileReason[];
  skipped: FileReason[];
  session?: SavedSessionDetail;
  failure?: string;
}

export function mountActivityPanel(options: ActivityPanelDeps): ActivityPanel {
  const { $, el, button, icon, request, reveal, closeDetails, serverNow } = options;
  const chat = mountSubagentChat(options);
  const panel = $("activity-panel");
  const toggle = $("activity-toggle");
  const empty = el("p", "Changes, helpers and sources will appear here as you work.", "muted");
  panel.append(empty);
  const tab = $("tab-details");
  let entries = 0;
  function markRead() {
    toggle.classList.remove("has-updates");
    tab.classList.remove("has-updates");
    tab.removeAttribute("aria-description");
  }
  function layout() {
    const count = (current?.agents.size ?? 0) + (current?.sources.size ?? 0) + Number(!changes.node.hidden);
    if (count > entries && panel.closest("[hidden]")) {
      toggle.classList.add("has-updates");
      tab.classList.add("has-updates");
      tab.setAttribute("aria-description", "New chat details");
    } else if (!count) markRead();
    entries = count;
    $("details-count").textContent = (count || "") as string;
    empty.hidden = Boolean(panel.querySelector(".panel-section:not([hidden])"));
  }
  $("activity-close").onclick = closeDetails;

  function section(symbol: string, title: string, tab?: string): PanelSection {
    const node = el(tab ? "div" : "details", undefined, "panel-section");
    node.hidden = true;
    const heading = tab ? button("", () => reveal(tab), "quiet-button") : el("summary");
    const count = el("small");
    heading.append(icon(symbol), el("strong", title), count, icon("right"));
    node.append(heading);
    panel.append(node);
    return { node, heading, count };
  }
  const changes = section("fork", "Changes", "diffs");
  const repo = el("small");
  changes.heading.querySelector("strong")!.append(repo);
  const sidechat = section("chat", "Sidechat", "sidechat");
  const subagents = section("reason", "Subagents");
  const helpers = el("div", undefined, "panel-helpers");
  subagents.node.append(helpers);
  const reviews = mountReviews(options, section("diff", "Checkpoints"), layout);
  const context = el("div", undefined, "panel-section panel-context");
  context.hidden = true;
  const bar = el("div");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", "Context window");
  bar.ariaValueMin = "0";
  bar.ariaValueMax = "100";
  const usageLabel = el("small");
  context.append(el("strong", "Context window"), usageLabel, bar);
  panel.append(context);
  const sources = el("div", undefined, "panel-section panel-sources");
  sources.hidden = true;
  const links = el("div", undefined, "panel-links");
  const more = button("", () => {
    more.ariaExpanded = String(more.ariaExpanded !== "true");
    renderLinks();
  }, "quiet-button");
  sources.append(el("strong", "Sources"), links, more);
  panel.append(sources);

  let generation = 0;
  let projectId: string | undefined;
  async function git(project: Parameters<ActivityPanel["git"]>[0]) {
    const id = project?.id;
    const check = ++generation;
    if (projectId !== id) {
      projectId = id;
      changes.node.hidden = true;
      options.changesCounted?.(0);
      layout();
    }
    if (!id) return;
    try {
      const status = await request<GitStatusResponse>("/api/git/status?" + new URLSearchParams({ projectId: id }));
      if (check !== generation) return;
      options.repositoryChanged?.(id, status.repository);
      options.changesCounted?.(status.repository ? status.files.length : 0);
      changes.node.hidden = !status.repository || !status.files.length;
      if (!changes.node.hidden) {
        repo.textContent = status.repoName || project!.name || project!.workspace;
        const { stats, files } = status;
        const suffix = stats?.truncated ? "+" : "";
        changes.count.replaceChildren(...(stats ? [
          el("span", "+" + stats.additions + suffix, "wb-plus"), " ",
          el("span", "−" + stats.deletions + suffix, "wb-minus"),
        ] : [files.length + (status.truncated ? "+" : "") + (files.length === 1 ? " file" : " files")]));
        changes.heading.title = "Project-wide Git changes";
      }
    } catch {
      if (check === generation) {
        changes.node.hidden = true;
        options.changesCounted?.(0);
      }
    }
    layout();
  }

  let owner: string | null | undefined, current: PanelActivity | undefined;
  function renderLinks() {
    const all = more.ariaExpanded === "true";
    const records = [...current!.sources.values()];
    sources.hidden = !records.length;
    more.hidden = records.length <= 3;
    more.textContent = all ? "Show fewer" : "Show all (" + records.length + ")";
    links.replaceChildren(...records.slice(0, all ? records.length : 3).map(item => {
      const link = sourceLink(el, item);
      link.title = item.url;
      link.lastElementChild!.textContent = item.host;
      return link;
    }));
  }
  const rowStatus = (agent: HelperAgent) => [helperState(agent), helperActivity(agent, serverNow())].filter(Boolean).join(" · ");
  function tick() {
    if (!current) return;
    chat.tick(current.agents);
    for (const row of helpers.children as HTMLCollectionOf<HTMLElement>) {
      const agent = current.agents.get(row.dataset.id!);
      const status = row.querySelector(".helper-status")!;
      if (agent && status.textContent !== rowStatus(agent)) status.textContent = rowStatus(agent);
    }
  }
  function sync(id: string | null | undefined, activity: PanelActivity, force = false) {
    if (owner === id && current === activity && !force) return;
    if (owner !== id) {
      markRead();
      entries = activity.agents.size + activity.sources.size + Number(!changes.node.hidden);
      chat.dismiss();
      more.ariaExpanded = "false";
      (subagents.node as HTMLDetailsElement).open = false;
      panel.scrollTop = 0;
    }
    // Only a rendered transcript has turns. A live run starts without them.
    if (owner !== id || (current !== activity && activity.turns)) void reviews.sync(id, activity);
    owner = id;
    current = activity;
    renderLinks();
    const { agents } = activity;
    subagents.node.hidden = !agents.size;
    const sorted = [...agents.values()].sort((a, b) => Number(b.status === "running") - Number(a.status === "running"));
    const active = sorted.filter(item => item.status === "running").length;
    const finished = agents.size - active;
    subagents.count.textContent = [active && active + " active", finished && finished + " finished"].filter(Boolean).join(" · ");
    subagents.count.classList.toggle("running", !!active);
    subagents.count.classList.toggle("danger", !active && sorted.some(agent => ["failed", "stopped"].includes(agent.status)));
    const focus = helpers.contains(document.activeElement) && (document.activeElement as HTMLElement).dataset.id;
    helpers.replaceChildren(...sorted.map(agent => {
      const row = button("", () => {
        chat.open(id!, agent.id, agents);
      }, "quiet-button");
      row.dataset.id = agent.id;
      const status = el("small", rowStatus(agent), "helper-status");
      status.dataset.status = agent.status;
      row.append(el("strong", agent.name), status);
      const target = helperTarget(el, agent);
      if (target) row.append(target);
      if (agent.task) row.append(el("span", agent.task));
      if (agent.status !== "running" && agent.error) {
        const reason = el("span", agent.error, "danger");
        reason.title = agent.error;
        row.append(reason);
      }
      return row;
    }));
    if (focus) helpers.querySelector<HTMLElement>('[data-id="' + CSS.escape(focus) + '"]')?.focus({ preventScroll: true });
    void chat.update(agents);
    layout();
  }

  return {
    sync, earlier: reviews.earlier, git, markRead, dismissOverlay: chat.dismiss,
    openAgent(id) {
      if (!owner || !current?.agents?.size) return false;
      const targetId = current.agents.has(id!)
        ? id
        : [...current.agents.values()].find(agent => agent.parentToolCallId === id)?.id;
      if (!targetId) return false;
      chat.open(owner, targetId, current.agents);
      return true;
    },
    tick,
    progress(agents) {
      void chat.update(agents);
      tick();
    },
    context(usage) {
      context.hidden = !usage;
      if (usage) {
        const percent = Math.min(100, usage.utilization * 100);
        const label = (usage.source === "estimated" ? "~" : "") + Math.round(usage.utilization * 100) +
          "% · " + usage.tokens.toLocaleString() + " / " + usage.window.toLocaleString();
        usageLabel.textContent = label;
        bar.ariaValueNow = String(Math.round(percent));
        bar.ariaValueText = label;
        bar.style.setProperty("--used", percent + "%");
        bar.dataset.level = percent >= 95 ? "critical" : percent >= 80 ? "high" : "normal";
      }
      layout();
    },
    sidechat(exists, running) {
      sidechat.node.hidden = !exists;
      sidechat.count.textContent = running ? "Replying" : "";
      layout();
    },
  };
}

// A turn can touch the same path several times. Retain the individual patches
// in order until a checkpoint supplies a single before/after diff.
function changeFiles(changes: ChangeArtifact[]) {
  const files = new Map<string, RecordedFile>();
  function add(path: string, part: FilePart, status: string) {
    if (!validPath(path)) return;
    const entry: RecordedFile = files.get(path) ?? { path, additions: 0, deletions: 0, parts: [] };
    entry.first ??= status;
    entry.status = entry.parts.length ? turnStatus(entry.first, status) : status;
    entry.parts.push(part);
    files.set(path, entry);
    return entry;
  }
  for (const change of changes) {
    for (const file of change.files ?? []) {
      // Like a checkpoint, list both sides of a rename. Count its lines once.
      if (file.previousPath && validPath(file.path)) {
        add(file.previousPath, { ...file, status: "renamed to " + file.path }, "deleted");
      }
      const entry = add(file.path, file, file.status);
      if (entry) addLines(entry, file);
    }
  }
  return files;
}

// The first edit tells whether the file existed before the turn, the last one
// whether it still exists.
function turnStatus(first: string, last: string) {
  if (last !== "added" && last !== "modified") return last;
  return first === "added" ? "added" : "modified";
}

function addLines(entry: LineCounts, file: LineCounts) {
  for (const key of ["additions", "deletions"] as const) {
    entry[key] = entry[key] != null && Number.isFinite(file[key]) ? entry[key]! + file[key]! : null;
  }
}

function validPath(path: unknown): path is string {
  return (typeof path === "string" && path && !/^(?:\/|~|[A-Za-z]:)|(?:^|\/)\.{1,2}(?:\/|$)|\\|\0/.test(path)) as boolean;
}

type FileTotals = Partial<TurnCheckpoint["totals"]>;

function lineTotals(files: LineCounts[], totals?: FileTotals): string[] {
  const sum = (key: keyof LineCounts) => totals?.[key] ?? (files.every(file => Number.isFinite(file[key]))
    ? files.reduce((total, file) => total + file[key]!, 0) : null);
  const added = sum("additions"), removed = sum("deletions");
  return added == null || removed == null ? [] : ["+" + added, "−" + removed];
}

function fileCount(files: LineCounts[], truncated: boolean | undefined, totals?: FileTotals) {
  const count = Number.isInteger(totals?.files) ? totals!.files! : files.length;
  const partial = truncated && count === files.length;
  return [count + (partial ? "+" : "") + (count === 1 && !partial ? " file" : " files") + " changed",
    ...lineTotals(files, totals)].join(" ");
}

const skipReasons: Record<string, string> = {
  already_restored: "already restored", changed_since: "changed since this turn", unsafe_path: "path is not writable",
  snapshot_missing: "snapshot missing", write_failed: "could not be written", too_large: "too large to save",
  size_limit: "storage limit reached", unreadable: "could not be read", not_captured: "no copy from before this turn",
  run_started: "another run started",
};
const reasonText = (reason: string | undefined) => skipReasons[reason!] ?? String(reason ?? "skipped").replaceAll("_", " ");

function restoreMessage({ restored, partial, skipped }: RestoreResult) {
  const limited = <T>(items: T[], text: (item: T) => string) => items.slice(0, 5).map(text).join(", ") + (items.length > 5 ? " and " + (items.length - 5) + " more" : "");
  const explained = ([path, reason]: FileReason) => path + " (" + reasonText(reason) + ")";
  return [restored.length ? "Restored " + limited(restored, path => path) : !partial.length && "Nothing restored",
    partial.length && "Partially undone " + limited(partial, explained),
    skipped.length && "Skipped " + limited(skipped, explained)]
    .filter(Boolean).join(" · ");
}

// What restoring does to a file. A file the turn both created and deleted
// was absent before, too.
function restoreEffect(file: ReviewFile) {
  if (file.status === "added") return "Will be deleted";
  if (file.status === "deleted") return file.created ? "Stays deleted" : "Will be recreated";
  return "Will be reverted";
}

// Keep marks survive a reload. Limit them to the chats reviewed last.
const keptStorage = "penguin.keptChanges";
function storedKept(): Map<string, string[]> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(keptStorage)!);
    return new Map(Array.isArray(saved) ? saved.filter((entry: unknown): entry is [string, string[]] => Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1])) : []);
  } catch { return new Map(); }
}
function storeKept(sessionId: string, keys: Set<string>) {
  const saved = storedKept();
  saved.delete(sessionId);
  if (keys.size) saved.set(sessionId, [...keys]);
  try { localStorage.setItem(keptStorage, JSON.stringify([...saved].slice(-50))); } catch { /* Private window. */ }
}

function mountReviews(options: ReviewDeps, history: PanelSection, layout: () => void) {
  const { $, el, button, icon, request, formatDuration, notice, modal, patch, openDiff, canRestore, restored } = options;
  const list = el("div", undefined, "checkpoint-list");
  history.node.id = "checkpoint-history";
  history.node.append(list);
  let owner: string | null | undefined, generation = 0, current: TurnRecord[] = [], restores: CheckpointRestoreRecord[] = [],
    asked: PanelActivity["prompts"], saved: TurnCheckpoint[] = [],
    shown: string | undefined, returnTo: string | undefined;
  // Transcript and history are rebuilt after every run and restore, so nodes
  // look their review state up by key. It belongs to the shown chat.
  const kept = new Set<string>(), undone = new Set<string>(), open = new Set<string>();
  const messages = new Map<string, { text: string; severity: "warning" | "success" }>(), feedback = new Map<string, HTMLElement>(),
    headings = new Map<string, HTMLElement>();
  const pending = new WeakMap<TurnCheckpoint, Promise<{ files?: CheckpointDiffFile[] }>>();
  const keyOf = (...parts: unknown[]) => JSON.stringify(parts);
  const endpoint = (checkpoint: TurnCheckpoint) => "/api/checkpoints/" + encodeURIComponent(checkpoint.id);

  function remember(details: HTMLDetailsElement, key: string) {
    details.open = open.has(key);
    headings.set(key, details.firstElementChild as HTMLElement);
    details.addEventListener("toggle", () => {
      if (details.open) open.add(key);
      else open.delete(key);
    });
  }

  function feedbackNode(key: string) {
    const node = el("p", undefined, "review-feedback");
    node.setAttribute("role", "status");
    feedback.set(key, node);
    showFeedback(key);
    return node;
  }
  function showFeedback(key: string) {
    const node = feedback.get(key);
    if (!node) return;
    node.textContent = messages.get(key)?.text ?? "";
    node.dataset.severity = messages.get(key)?.severity ?? "";
  }

  // A continued turn has one checkpoint per run. Undo them from newest to
  // oldest, so each restore finds the file as that run left it. A file that
  // stops halfway holds the state between two runs: report it as partial.
  async function apply(checkpoints: TurnCheckpoint[], paths: string[], allowed: () => boolean): Promise<RestoreResult> {
    const done = new Set<string>(), partial = new Map<string, string | undefined>(), skipped = new Map<string, string | undefined>();
    let session: SavedSessionDetail | undefined, failure: string | undefined, requested = false;
    for (const [index, checkpoint] of checkpoints.entries()) {
      const older = (path: string) => checkpoints.slice(index + 1).some(item => item.files.some(file => file.path === path));
      const wanted = paths.filter(path => !skipped.has(path) && !partial.has(path) &&
        checkpoint.files.some(file => file.path === path));
      if (!wanted.length) continue;
      let result: RestoreReply;
      // The server only locks each single restore. A run can start in between.
      if (requested && !allowed()) result = { skipped: wanted.map(path => ({ path, reason: "run_started" })) };
      else try {
        requested = true;
        result = await request<RestoreReply>(endpoint(checkpoint) + "/restore", "POST", { paths: wanted, confirm: true });
        session = result.session ?? session;
      } catch (error) {
        // A conflict restores nothing. A failed audit record still restored the files.
        if (Array.isArray((error as ApiError).details?.skipped)) result = (error as ApiError).details as RestoreReply;
        else if (done.size || partial.size) result = { skipped: wanted.map(path => ({ path, reason: (error as Error).message })) };
        else throw error;
        if ((error as ApiError).code === "audit_failed") failure = (error as Error).message;
      }
      for (const path of result.restored ?? []) {
        done.add(path);
        undone.add(keyOf(checkpoint.id, path));
      }
      for (const item of result.skipped ?? []) {
        const { path, reason }: SkippedFile = typeof item === "string" ? { path: item } : item;
        if (reason === "already_restored") {
          undone.add(keyOf(checkpoint.id, path));
          if (!older(path) && !done.has(path)) skipped.set(path, reason);
        } else if (done.delete(path)) partial.set(path, reason);
        else skipped.set(path, reason);
      }
    }
    return { restored: [...done], partial: [...partial], skipped: [...skipped], session, failure };
  }

  function restore(checkpoints: TurnCheckpoint[], files: ReviewFile[], feedbackKey: string, focusKey: string) {
    const sessionId = owner;
    if (!files.length) return;
    const allowed = () => owner === sessionId && canRestore(sessionId);
    if (!allowed()) return notice("Finish the active runs in this project before restoring files.", "warning");
    const names = el("ul", undefined, "restore-paths");
    for (const file of files) {
      const item = el("li", file.path);
      item.append(el("small", restoreEffect(file)));
      names.append(item);
    }
    const label = files.length === 1 ? "Restore file" : "Restore " + files.length + " files";
    const fields: HTMLElement[] = [names];
    if (checkpoints.some(item => item.superseded)) {
      fields.unshift(el("p", "The message of this turn was edited since. These files come from the earlier version of the turn.", "danger"));
    }
    modal("Restore files from before this turn?", label, async () => {
      if (!allowed()) throw new Error("Chat changed or busy. Reopen this checkpoint.");
      const result = await apply(checkpoints, files.map(file => file.path), allowed);
      const text = [restoreMessage(result), result.failure].filter(Boolean).join(" · ");
      const severity = result.partial.length || result.skipped.length || result.failure ? "warning" : "success";
      if (sessionId !== owner) return notice(text, severity);
      messages.set(feedbackKey, { text, severity });
      // The nodes are only rebuilt when a file was restored.
      showFeedback(feedbackKey);
      if (!result.restored.length && !result.partial.length && result.skipped.some(([, reason]) => reason !== "already_restored")) {
        throw new Error(text);
      }
      notice(text, severity);
      returnTo = focusKey;
      const before = generation;
      restored(result.session);
      // Without a session payload the transcript stays. Only refresh the reviews.
      if (generation === before) void sync(owner, { turns: current, prompts: asked, restores });
    }, fields, "Files edited since this turn are skipped. The chat stays as it is, and the agent is not told about the restore.");
    $("cancel").focus();
  }

  async function savedFile(checkpoint: TurnCheckpoint, path: string) {
    // Share one in-flight request between files and the two review surfaces.
    let detail = pending.get(checkpoint);
    if (!detail) {
      detail = request<{ files?: CheckpointDiffFile[] }>(endpoint(checkpoint)).finally(() => pending.delete(checkpoint));
      pending.set(checkpoint, detail);
    }
    const file = (await detail).files?.find(item => item.path === path);
    if (!file) throw new Error("File missing from checkpoint.");
    return file;
  }

  function diffParts(file: ReviewFile, saved: FilePart[]): TurnPatch[] {
    // Saved entries without a diff carry a note. Show recorded patches instead
    // of notes only, but never drop a note between usable diffs.
    const usable = saved.some(item => item.diff && !item.omitted);
    const recorded = file.parts?.some(part => part.patch);
    const parts = saved.length && (usable || !recorded) ? saved : file.parts ?? [file];
    return parts.map((part, index) => {
      const text = part.diff ?? part.patch;
      const label = [parts.length > 1 && "Edit " + (index + 1), part.status, part.redacted && "Redacted",
        part.truncated && "Shortened", part.omitted && part.omitted !== "binary" && String(part.omitted).replaceAll("_", " "),
        !text && !part.binary && "Diff unavailable"].filter(Boolean).join(" · ");
      return { label: label || "Turn diff", patch: typeof text === "string" ? text : "",
        additions: part.additions, deletions: part.deletions, binary: part.binary };
    });
  }

  function showFile(file: ReviewFile, checkpoints: TurnCheckpoint[], key: string) {
    const details = el("details", undefined, "review-file");
    details.dataset.path = file.path;
    const heading = el("summary");
    const [added, removed] = file.binary || !file.additions && !file.deletions ? [] as string[] : lineTotals([file]);
    heading.append(icon("right"), el("span", file.path, "review-path"));
    if (file.status && file.status !== "modified") heading.append(el("small", file.status));
    if (added) heading.append(el("span", added, "wb-plus"), el("span", removed, "wb-minus"));
    const actions = el("div", undefined, "review-actions");
    const body = el("div", undefined, "turn-patch");
    details.append(heading, actions, body);

    let loading: Promise<TurnPatch[]> | undefined;
    const parts = () => loading ??= Promise.all([...checkpoints].reverse().map(item => savedFile(item, file.path)))
      .then(saved => diffParts(file, saved)).catch((error: unknown) => { loading = undefined; throw error; });
    actions.append(button("Open in Diffs", async () => {
      try { openDiff(file.path, await parts()); } catch (error) { notice((error as Error).message); }
    }, "wb-action open-turn-diff"));
    async function load() {
      if (!details.open || body.childElementCount) return;
      body.textContent = "Loading diff…";
      try { body.replaceChildren(...(await parts()).map(part => patch(part))); }
      catch (error) {
        body.replaceChildren(el("p", (error as Error).message, "danger"), button("Retry", () => { body.replaceChildren(); void load(); }, "wb-action"),
          ...(file.parts ? diffParts(file, []).map(part => patch(part)) : []));
      }
    }
    details.addEventListener("toggle", load);
    remember(details, key);
    return { details, heading, actions };
  }

  function turnFile(file: ReviewFile, checkpoints: TurnCheckpoint[], scope: string, start: number | undefined) {
    const key = keyOf(scope, file.path);
    const { details, heading, actions } = showFile(file, checkpoints, key);
    const state = el("small", undefined, "review-state");
    heading.append(state);
    const blocked = checkpoints.map(item => item.files.find(entry => entry.path === file.path))
      .find(entry => entry!.restorable === false);
    const reverted = checkpoints.length > 0 && checkpoints.every(item => undone.has(keyOf(item.id, file.path)));
    const partial = !reverted && checkpoints.length > 0 && undone.has(keyOf(checkpoints[0].id, file.path));
    // An edited message keeps its turn ID, but not its time.
    const keptKey = keyOf(scope, file.path, start);
    const keep = button("Keep", () => {
      if (!kept.delete(keptKey)) kept.add(keptKey);
      storeKept(owner!, kept);
      mark();
    }, "wb-action keep-change");
    const undo = button(reverted ? "Undone" : "Undo", () => restore(checkpoints, [file], scope, key), "wb-action undo-change");
    undo.disabled = reverted || !checkpoints.length || Boolean(blocked);
    undo.title = reverted ? "This file is back to how it was before the turn" : !checkpoints.length ? "No checkpoint for this file"
      : blocked ? "Cannot undo · " + reasonText(blocked.reason) : "Put this file back to how it was before the turn";
    keep.title = "Mark this change as reviewed";
    keep.disabled = reverted;
    function mark() {
      const keeping = kept.has(keptKey) && !reverted;
      keep.ariaPressed = String(keeping);
      keep.textContent = keeping ? "Kept" : "Keep";
      state.textContent = reverted ? "Undone" : partial ? "Partially undone" : keeping ? "Kept" : "";
      heading.classList.toggle("kept", keeping);
      heading.classList.toggle("undone", reverted);
    }
    mark();
    actions.prepend(keep, undo);
    if (undo.disabled && !reverted) actions.append(el("small", undo.title));
    return details;
  }

  function historyItem(checkpoint: TurnCheckpoint, prompt: string) {
    const item = el("details", undefined, "checkpoint");
    item.dataset.checkpointId = checkpoint.id;
    const date = new Date(checkpoint.createdAt);
    const when = Number.isFinite(+date) ? date.toLocaleString() : checkpoint.id;
    const heading = el("summary");
    const label = el("span");
    label.append(el("strong", prompt || when), el("small", [prompt && when,
      fileCount(checkpoint.files, checkpoint.truncated, checkpoint.totals),
      checkpoint.superseded && "Message edited since"].filter(Boolean).join(" · ")));
    heading.append(icon("right"), label);
    item.append(heading);
    function fill() {
      if (!item.open || item.childElementCount > 1) return;
      const selected = new Map<string, CheckpointFile>(), boxes: HTMLInputElement[] = [];
      const submit = button("Restore selected", () => restore([checkpoint], [...selected.values()], checkpoint.id, checkpoint.id), "wb-action restore-selected");
      const all = button("Select all", () => {
        const check = selected.size < boxes.length;
        for (const box of boxes) if (box.checked !== check) box.click();
      }, "wb-action select-all");
      function count() {
        submit.disabled = !selected.size;
        submit.textContent = selected.size ? "Restore selected (" + selected.size + ")" : "Restore selected";
        all.textContent = boxes.length && selected.size === boxes.length ? "Clear selection" : "Select all";
      }
      for (const file of checkpoint.files) {
        const row = el("div", undefined, "checkpoint-file");
        const box = el("input");
        box.type = "checkbox";
        box.ariaLabel = "Restore " + file.path;
        box.onchange = () => {
          if (box.checked) selected.set(file.path, file);
          else selected.delete(file.path);
          count();
        };
        const { details, heading } = showFile(file, [checkpoint], keyOf(checkpoint.id, "history", file.path));
        if (file.restorable === false) {
          box.disabled = true;
          box.title = "Cannot restore · " + reasonText(file.reason);
          heading.append(el("small", box.title, "review-state"));
        } else {
          boxes.push(box);
          if (undone.has(keyOf(checkpoint.id, file.path))) heading.append(el("small", "Restored", "review-state"));
        }
        row.append(box, details);
        item.append(row);
      }
      if (checkpoint.truncated) item.append(el("small", "Partial checkpoint · " +
        (checkpoint.omittedFiles ? checkpoint.omittedFiles + " more files not saved" : "some changes omitted"), "review-note"));
      if (boxes.length) {
        const controls = el("div", undefined, "checkpoint-actions");
        controls.append(submit, all);
        all.hidden = boxes.length < 2;
        count();
        item.append(controls);
      } else item.append(el("small", "No files available to restore", "review-note"));
      item.append(feedbackNode(checkpoint.id));
    }
    item.addEventListener("toggle", fill);
    remember(item, checkpoint.id);
    // Rebuild an open checkpoint with its feedback before the queued toggle fires.
    fill();
    return item;
  }

  function turnSummary(record: TurnRecord) {
    const { section, changes, start, end } = record;
    const scope = keyOf("turn", owner, section.dataset.turnId ?? record.eventIndex);
    const rows = [...section.querySelectorAll<HTMLElement>(".tool-status")];
    const commands = rows.filter(row => row.dataset.category === "command").length;
    const duration = formatDuration(end! - start!);
    const artifacts = changeFiles(changes);
    const plugins = [...section.querySelectorAll<HTMLElement>(".plugin-inclusion")];
    const summary = el("details", undefined, "turn-summary turn-receipt");
    const heading = el("summary");
    const label = el("span");
    heading.append(icon("right"), label);
    const activity = el("div", undefined, "turn-activity");
    const review = el("div", undefined, "turn-changes");
    summary.append(heading, activity, review, feedbackNode(scope));
    section.querySelector(":scope > .turn-summary")?.remove();
    section.append(summary);
    const work = commands ? commands + (commands === 1 ? " command" : " commands")
      : rows.length ? rows.length + (rows.length === 1 ? " tool call" : " tool calls") : "";
    if (Number.isFinite(start) && Number.isFinite(end)) {
      activity.append(el("small", new Date(start!).toLocaleTimeString() + " – " + new Date(end!).toLocaleTimeString()));
    }
    if (plugins.length) activity.append(el("small", "Plugins · " + plugins.map(chip => chip.dataset.label).join(", ")));
    function fill() {
      if (!summary.open || activity.querySelector("button")) return;
      for (const row of rows) {
        const text = [".tool-label", ".tool-state", ".tool-elapsed"].map(part => row.querySelector(part)!.textContent).filter(Boolean);
        const link = button(text.join(" · "), () => {
          for (let node: HTMLElement | null = row; node && node !== section; node = node.parentElement) if (node.tagName === "DETAILS") (node as HTMLDetailsElement).open = true;
          (row.firstElementChild as HTMLElement).focus();
        }, "quiet-button");
        link.title = text[0];
        link.dataset.lifecycle = row.dataset.lifecycle;
        activity.append(link);
      }
    }
    summary.addEventListener("toggle", fill);
    remember(summary, scope);
    return function update(checkpoints: TurnCheckpoint[]) {
      const files = new Map<string, ReviewFile>(artifacts);
      const sources = (path: string) => checkpoints.filter(item => item.files.some(file => file.path === path));
      for (const path of new Set(checkpoints.flatMap(item => item.files.map(file => file.path)))) {
        const saved = sources(path).map(item => item.files.find(file => file.path === path)!);
        const first = saved.at(-1)!.status;
        const entry: ReviewFile = { ...files.get(path), ...saved[0], created: first === "added",
          status: saved.length > 1 ? turnStatus(first, saved[0].status) : first };
        for (const older of saved.slice(1)) addLines(entry, older);
        files.set(path, entry);
      }
      const partial = checkpoints.some(item => item.truncated) || changes.some(change => change.omittedFiles);
      // Only checkpoints count each omitted file once.
      const omitted = checkpoints.length === 1 && checkpoints[0].omittedFiles;
      const totals = omitted ? { files: files.size + omitted } : undefined;
      const parts = [work, files.size && fileCount([...files.values()], partial, totals),
        plugins.length && plugins.length + (plugins.length === 1 ? " plugin" : " plugins")].filter(Boolean);
      if (!parts.length) parts.push("Details");
      const reverted = [...files.keys()].filter(path => sources(path).length &&
        sources(path).every(item => undone.has(keyOf(item.id, path)))).length;
      label.textContent = [...parts, reverted && reverted + " undone", duration].filter(Boolean).join(" · ");
      // One activity line already says all of this. The receipt adds changed files and totals over several lines.
      summary.hidden = !files.size && section.querySelectorAll(".tool-group").length === 1;
      if (!files.size) return;
      review.replaceChildren(el("strong", "Changed files"),
        ...[...files.values()].map(file => turnFile(file, sources(file.path), scope, start)));
      if (partial) review.append(el("small", "Some changes omitted", "review-note"));
    };
  }

  function showHistory(checkpoints: TurnCheckpoint[]) {
    const prompts = new Map<string | number, string | undefined>([...asked ?? [],
      ...current.map(({ section, eventIndex, prompt }): [string | number, string | undefined] => [section.dataset.turnId ?? eventIndex, prompt])]);
    const preview = (item: TurnCheckpoint) => item.superseded ? "" :
      (prompts.get(item.turnId) ?? prompts.get(item.eventIndex) ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    const content = JSON.stringify([owner, checkpoints.map(item => [item, preview(item)]), [...undone]]);
    // An unrelated render must not drop the selection or the focused row.
    if (shown === content && list.childElementCount) return;
    shown = content;
    history.count.textContent = String(checkpoints.length);
    list.replaceChildren(...checkpoints.map(item => historyItem(item, preview(item))));
  }

  // Rebuilding the nodes drops the focus the closed dialog would return to.
  function focusReturn() {
    if (!returnTo) return;
    if ($<HTMLDialogElement>("dialog").open) {
      $("dialog").addEventListener("close", () => requestAnimationFrame(focusReturn), { once: true });
      return;
    }
    if (document.activeElement === document.body) headings.get(returnTo)?.focus({ preventScroll: true });
    returnTo = undefined;
  }

  const updates = new WeakMap<TurnRecord, ReturnType<typeof turnSummary>>();
  function summarize(record: TurnRecord) {
    const { section, eventIndex } = record;
    // An edited message keeps its turn ID, so older checkpoints can still name it.
    const own = saved.filter(item => !item.superseded && (item.turnId && section.dataset.turnId
      ? item.turnId === section.dataset.turnId : Number.isInteger(eventIndex) && item.eventIndex === eventIndex));
    if (updates.has(record) && !own.length) return;
    if (!updates.has(record)) updates.set(record, turnSummary(record));
    updates.get(record)!(own);
  }

  function earlier(turns: TurnRecord[]) {
    current = [...turns, ...current];
    turns.forEach(summarize);
  }

  async function sync(id: string | null | undefined, activity: Pick<PanelActivity, "turns" | "prompts" | "restores">): Promise<void> {
    const { turns = [], restores: records = [] } = activity;
    const check = ++generation;
    if (id !== owner) {
      owner = id;
      (history.node as HTMLDetailsElement).open = false;
      history.node.hidden = true;
      shown = undefined;
      list.replaceChildren();
      for (const state of [messages, feedback, headings, undone, open, kept]) state.clear();
      for (const key of storedKept().get(id!) ?? []) kept.add(key);
      returnTo = undefined;
    }
    current = turns;
    asked = activity.prompts;
    restores = records;
    saved = [];
    for (const record of records) for (const path of record.restored ?? []) undone.add(keyOf(record.checkpointId, path));
    for (const record of turns) {
      updates.delete(record);
      summarize(record);
    }
    if (!id) return;
    const finish = (visible: boolean) => {
      history.node.hidden = !visible;
      layout();
      focusReturn();
    };
    let checkpoints: TurnCheckpoint[];
    try {
      const result = await request<{ checkpoints?: TurnCheckpoint[] }>("/api/sessions/" + encodeURIComponent(id) + "/checkpoints");
      if (generation !== check) return;
      checkpoints = (Array.isArray(result.checkpoints) ? result.checkpoints : []).filter(item => item?.id && Array.isArray(item.files))
        .map(item => ({ ...item, files: item.files.filter(file => validPath(file?.path)) }))
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    } catch (error) {
      if (check !== generation) return;
      // Servers without checkpoints keep the summaries and the recorded patches.
      if ((error as ApiError).status === 404 || (error as ApiError).status === 405) return finish(false);
      shown = undefined;
      history.count.textContent = "";
      list.replaceChildren(el("p", "Checkpoint history unavailable", "muted"),
        button("Retry", () => sync(id, { ...activity, turns: current }), "wb-action"));
      return finish(true);
    }
    const scroll = $("scroll");
    const follow = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 32;
    saved = checkpoints;
    current.forEach(summarize);
    if (follow) scroll.scrollTop = scroll.scrollHeight;
    if (checkpoints.length) showHistory(checkpoints);
    finish(checkpoints.length > 0);
  }
  return { sync, earlier };
}
