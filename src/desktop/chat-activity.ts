import type { SubagentDisplay, ToolDisplay } from "../core/tool-display.js";
import type { ToolSource } from "../core/tool-sources.js";
import type { ElFn, IconFn } from "./renderer-types.js";

type FormatDuration = (ms: number | undefined) => string;

type TranscriptEntry =
  | { kind: "task" | "assistant"; text: string }
  | { kind: "tool"; toolCallId: string; name: string; display: ToolDisplay };

/** A subagent as the renderer tracks it: the saved record plus what live events add. */
export interface HelperAgent extends Partial<Omit<SubagentDisplay, "id" | "status">> {
  id: string;
  /** The saved states, and "running" while live. */
  status: string;
  /** The phase while `status` is "running". */
  state?: string;
  activity?: string | null;
  lastActivityAt?: number;
  turnId?: string;
  parentToolCallId?: string;
  startedAt?: string | number;
  finishedAt?: string | number;
  providerLabel?: string;
  hasTranscript?: boolean;
  canStop?: boolean;
  toolRevision?: number;
  truncated?: boolean;
  errorTruncated?: boolean;
  entries?: TranscriptEntry[];
}

/** The fields of all live events that change a conversation's activity. */
interface ActivityEvent extends Partial<HelperAgent> {
  prompt?: string;
  success?: boolean;
  text?: string;
  event?: { type: string; data: { id: string; name: string; display?: ToolDisplay } };
  display?: Pick<ToolDisplay, "sources">;
}

interface SavedActivity {
  sources?: ToolSource[];
  subagents?: HelperAgent[];
  truncated?: { sources?: boolean; subagents?: boolean };
  limits?: { sources?: number };
}

interface HelperOutcome { id: string; status?: string; summary?: string; error?: string }
type DiffLine = [mark: " " | "-" | "+", text: string];

const phrases: Record<string, string> = {
  command: "Ran commands", read: "Read files", search: "Searched files", edit: "Edited files",
  web: "Searched the web", browser: "Used the browser", agent: "Ran helpers", memory: "Used memory",
  mcp: "Used tools", other: "Used tools",
};

export const activityIcons: Record<string, string> = {
  command: "terminal", read: "file", search: "search", edit: "edit", web: "globe", browser: "globe",
  mcp: "mcp", agent: "reason", memory: "memory", other: "plugin",
};

export function activityTitle(categories: Array<string | undefined>) {
  return [...new Set(categories.map(category => phrases[category!] ?? phrases.other))]
    .map((phrase, index) => index ? phrase.toLowerCase() : phrase).join(", ");
}

// Keep the original display state (including approval and timeout labels)
// separate from the five lifecycle states shared by all runtimes.
export function toolLifecycle(state: string) {
  if (/queued|pending|waiting/.test(state)) return "pending";
  if (/running|started|progress/.test(state)) return "running";
  if (/stopped|cancel|interrupt/.test(state)) return "cancelled";
  if (/failed|error|timed out|denied|declined/.test(state)) return "error";
  return "success";
}

// Only SGR emphasis and foreground colors can affect the rendered output.
// In particular, OSC hyperlinks never become clickable or inject markup.
const controls = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
// Progress bars repaint one line with carriage returns. Keep the last state.
export function repainted(text: string) {
  if (!text.includes("\r")) return text;
  return text.split("\n").map(line => {
    let end = line.length;
    while (line[end - 1] === "\r") end--;
    return line.slice(end ? line.lastIndexOf("\r", end - 1) + 1 : 0, end);
  }).join("\n");
}
export function ansiOutput(source: string, el: ElFn) {
  const text = repainted(source);
  const pre = el("pre", undefined, "tool-result");
  let bold = false, color = "", start = 0, count = 0;
  function write(value: string) {
    if (!value) return;
    if (bold || color) pre.append(el("span", value, [bold && "ansi-bold", color].filter(Boolean).join(" ")));
    else pre.append(value);
  }
  for (const match of text.matchAll(controls)) {
    if (++count > 1500) break;
    write(text.slice(start, match.index));
    start = match.index + match[0].length;
    const sgr = /^(?:\x1b\[|\x9b)([\d;]*)m$/.exec(match[0]);
    if (!sgr) continue;
    const codes = sgr[1].split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0 || code === 22) bold = false;
      if (code === 1) bold = true;
      if (code === 0 || code === 39) color = "";
      if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) color = "ansi-" + code % 10;
      if (code === 38 || code === 48) i += codes[i + 1] === 2 ? 4 : 2;
    }
  }
  write(text.slice(start).replace(controls, ""));
  return pre;
}

// "1.5s", "0.75 s" or "1m 2s".
const timeSpan = "(?:[\\d.]+[ \\t]*(?:ms|[hms])(?![a-z])[ \\t]*)+";
const timeUnits: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
function milliseconds(span: string | undefined) {
  if (!span) return;
  return [...span.matchAll(/([\d.]+)\s*(ms|[hms])/gi)]
    .reduce((total, [, value, unit]) => total + Number(value) * timeUnits[unit.toLowerCase()], 0);
}

// Match runner totals, never individual test names or suite counts. Covers
// node:test, Vitest, Jest, pytest, cargo, Bun, Mocha and Playwright.
export function testSummary(output: string) {
  const text = repainted(output).replace(controls, "");
  const result = (passed?: string | number, failed?: string | number, skipped?: string | number, duration?: string) => ({
    passed: Number(passed ?? 0), failed: Number(failed ?? 0),
    ...(Number(skipped) ? { skipped: Number(skipped) } : {}),
    durationMs: milliseconds(duration),
  });
  const line = (pattern: RegExp, source = text): Array<string | undefined> => source.match(pattern) ?? [];
  const node = (name: string) => line(new RegExp("^(?:#|ℹ)\\s+" + name + "\\s+([\\d.]+)\\s*$", "m"))[1];
  if (node("pass") && node("fail")) return result(node("pass"), node("fail"), node("skipped"), node("duration_ms") && node("duration_ms") + "ms");

  const cargo = [...text.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored;(?:.*finished in ([\d.]+)s)?/gm)];
  const sum = (index: number) => cargo.reduce((total, match) => total + Number(match[index] ?? 0), 0);
  // A crate without tests still prints a passing total.
  if (sum(1) || sum(2)) {
    return result(sum(1), sum(2), sum(3), cargo.some(match => match[4]) ? sum(4) + "s" : undefined);
  }

  const summary = text.match(/^\s*Tests:?\s+([^\n]*(?:passed|failed)[^\n]*)$/im)
    ?? text.match(/^=*\s*((?:\d+ (?:failed|passed|skipped|warnings?|deselected|errors?|xfailed|xpassed)(?:, )?)+) in [\d.]+s\b/m);
  const totals = summary?.[1];
  const count = (name: string) => totals?.match(new RegExp("(\\d+)\\s+" + name + "\\b", "i"))?.[1];
  if (count("passed") || count("failed")) {
    // Vitest and Jest print the time below the totals, pytest in the same line.
    const duration = line(new RegExp("^\\s*(?:Duration|Time:)\\s+(" + timeSpan + ")", "im"), text.slice(summary!.index))[1]
      ?? line(new RegExp("\\bin (" + timeSpan + ")", "i"), summary![0])[1];
    return result(count("passed"), count("failed"), count("skipped"), duration);
  }

  const bun = [line(/^\s*(\d+) pass$/m)[1], line(/^\s*(\d+) fail$/m)[1]];
  if (bun[0] && bun[1]) return result(bun[0], bun[1], line(/^\s*(\d+) skip$/m)[1]);

  // Mocha says "passing", Playwright "passed". Both put the time in brackets.
  const [, passed, duration] = line(new RegExp("^\\s*(\\d+) (?:passing|passed) \\((" + timeSpan + ")\\)\\s*$", "m"));
  if (passed) {
    return result(passed, line(/^\s*(\d+) (?:failing|failed)\s*$/m)[1],
      line(/^\s*(\d+) (?:pending|skipped)\s*$/m)[1], duration);
  }
}

export function formatDuration(ms: number | undefined) {
  if (!Number.isFinite(ms) || ms! < 0) return "";
  if (ms! < 1000) return `${Math.round(ms!)} ms`;
  if (ms! < 60_000) return `${Math.floor(ms! / 1000)} s`;
  return `${Math.floor(ms! / 60_000)}m ${Math.floor((ms! % 60_000) / 1000)}s`;
}

/** "2:14", or "1:02:05" from an hour on. For the running time in the chat list. */
export function formatClock(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000)) || 0;
  const two = (value: number) => String(value).padStart(2, "0");
  const minutes = Math.floor(total / 60) % 60;
  return (total >= 3600 ? Math.floor(total / 3600) + ":" + two(minutes) : String(minutes)) + ":" + two(total % 60);
}

// Displays describe a call in the past tense, also while it still runs.
const present: Record<string, string> = {
  Applied: "Applying", Called: "Calling", Checked: "Checking", Clicked: "Clicking", Created: "Creating",
  Delegated: "Delegating", Edited: "Editing", Fetched: "Fetching", Filled: "Filling", Found: "Finding", Listed: "Listing",
  Loaded: "Loading", Navigated: "Navigating", Opened: "Opening", Previewed: "Previewing", Proposed: "Proposing", Ran: "Running",
  Read: "Reading", Reloaded: "Reloading", Saved: "Saving", Searched: "Searching", Took: "Taking", Updated: "Updating",
  Used: "Using", Waited: "Waiting", Went: "Going", Wrote: "Writing",
};
const ongoing = new Set(Object.values(present));
/** Whether a label starts with what the call does, in the past or the present tense. */
export const isActionVerb = (word: string) => Object.hasOwn(present, word) || ongoing.has(word) || word === "Asked" || word === "Looked";
export function presentTense(label: string) {
  const verb = label.split(" ", 1)[0];
  return present[verb] ? present[verb] + label.slice(verb.length) : label;
}
function currentAction(row: HTMLElement) {
  if (row.dataset.state!.startsWith("waiting")) return "Waiting for approval";
  const label = presentTense(row.querySelector(".tool-label")!.textContent!.replace(/\s+/g, " ").trim());
  return ongoing.has(label.split(" ", 1)[0]) ? label : "Running " + label;
}

// One disclosure holds the reasoning and tool calls between two visible
// responses. Plugin markers, approvals and a response without text do not end it.
export function openActivity(block: Element, el: ElFn, icon: IconFn, before?: Element | null) {
  let last = before ? before.previousElementSibling : block.lastElementChild;
  while (last?.matches(".plugin-inclusions, .document-cards, .decision-fold, .assistant-response.pending:not(.answering)")) last = last.previousElementSibling;
  if (last?.classList.contains("tool-group")) return last as HTMLDetailsElement;
  const group = el("details", undefined, "tool-group");
  const heading = el("summary");
  heading.append(icon("right"), el("span", undefined, "activity-title"), el("small", undefined, "activity-elapsed"),
    el("small", undefined, "activity-count"), el("small", undefined, "activity-failed"), el("small", undefined, "activity-stopped"));
  heading.querySelector(".activity-elapsed")!.setAttribute("aria-hidden", "true");
  group.append(heading);
  if (last) last.after(group);
  else block.prepend(group);
  group.parentElement!.classList.add("has-activity");
  return group;
}

// Keep each row and its listeners intact as queued calls acquire their display and finish.
export function appendActivity(block: Element, row: HTMLElement & { open?: boolean }, el: ElFn, icon: IconFn, open = false) {
  const group = openActivity(block, el, icon);
  // Verbose rows arrive open. Later rows never reopen a group the reader closed.
  if (!group.querySelector(".tool-status")) group.open ||= (open || row.open) as boolean;
  group.append(row);
  refreshActivity(row, el, icon);
  return group;
}

// Documents stay reachable while the activity that wrote them is collapsed.
// A turn shows each document once, at its latest change.
export function placeDocument(row: Element, id: string, card: HTMLElement) {
  const group = row.closest(".tool-group");
  if (!group) return;
  let last = group;
  while (last.nextElementSibling?.matches(".plugin-inclusions")) last = last.nextElementSibling;
  let list = last.nextElementSibling;
  if (!list?.matches(".document-cards")) {
    list = group.ownerDocument.createElement("div");
    list.className = "document-cards";
    last.after(list);
  }
  card.dataset.documentId = id;
  const previous = [...(group.closest(".chat-turn") ?? list).querySelectorAll<HTMLElement>(".document-card")]
    .find(item => item.dataset.documentId === id);
  if (previous?.parentElement === list) return previous.replaceWith(card);
  previous?.remove();
  list.append(card);
}

export function appendReasoning(group: HTMLDetailsElement, details: HTMLDetailsElement) {
  if (details.open && !group.querySelector(".reasoning")) group.open = true;
  group.append(details);
  renderActivity(group);
}

function renderActivity(group: HTMLElement) {
  // Older runtimes saved one text summary per run. That is not a tool call.
  const rows = [...group.querySelectorAll<HTMLElement>(".tool-status:not([data-recorded])")];
  const { startedAt, action } = group.dataset;
  const live = startedAt !== undefined;
  let active = 0, running = 0, failed = 0, stopped = 0;
  let waiting: HTMLElement | undefined, lastRunning: HTMLElement | undefined;
  for (const row of rows) {
    const { lifecycle, state } = row.dataset;
    if (lifecycle === "error") failed++;
    if (lifecycle === "cancelled") stopped++;
    if (lifecycle === "running" || lifecycle === "pending") {
      active++;
      if (state!.startsWith("waiting")) waiting ??= row;
      if (lifecycle === "running") {
        running++;
        lastRunning = row;
      }
    }
  }
  const duration = group.dataset.untimed === undefined ? formatDuration(elapsedTime(group)) : "";
  let title: string;
  if (live || active) {
    title = waiting ? currentAction(waiting) : running
      ? currentAction(lastRunning!) + (running > 1 ? " and " + (running - 1) + " more" : "")
      : action || "Working…";
  } else if (duration) title = (rows.length ? "Worked for " : "Thought for ") + duration;
  else title = rows.length ? activityTitle(rows.map(row => row.dataset.category)) : "Reasoning";
  const set = (part: string, text: string) => {
    const node = group.firstElementChild!.querySelector(".activity-" + part)!;
    if (node.textContent !== text) node.textContent = text;
  };
  set("title", title);
  (group.firstElementChild as HTMLElement).title = title;
  set("elapsed", live && duration && elapsedTime(group)! >= 1000 ? " · " + duration : "");
  set("count", rows.length ? " · " + rows.length + (rows.length === 1 ? " tool call" : " tool calls") : "");
  set("failed", failed ? " · " + failed + " failed" : "");
  set("stopped", stopped ? " · " + stopped + " stopped" : "");
  group.classList.toggle("running", live || !!active);
  group.classList.toggle("waiting", !!waiting);
  group.classList.toggle("failed", !!failed);
}

// A live activity has a start, a settled one its measured time.
export function startActivity(group: HTMLElement, action?: string, startedAt = Date.now() - (elapsedTime(group) ?? 0)) {
  delete group.dataset.closing;
  group.dataset.startedAt ??= String(startedAt);
  if (action) group.dataset.action = action;
  renderActivity(group);
}

export function settleActivity(group: HTMLElement | null | undefined) {
  if (!group || group.dataset.closing !== undefined) return;
  group.dataset.closing = "";
  closeActivity(group);
}

// A call can outlast the text that follows it. The last one stops the timer.
function closeActivity(group: HTMLElement) {
  if (group.childElementCount === 1) {
    const block = group.parentElement;
    group.remove();
    block?.classList.toggle("has-activity", !!block.querySelector(":scope > .tool-group"));
    return;
  }
  if (group.dataset.startedAt !== undefined &&
      !group.querySelector('.tool-status:is([data-lifecycle="pending"], [data-lifecycle="running"])')) {
    group.dataset.elapsedMs = String(elapsedTime(group));
    group.dataset.measured = "";
    delete group.dataset.startedAt;
  }
  renderActivity(group);
}

// Saved messages only carry the time they were committed.
export function addActivityTime(group: HTMLElement, ms: number | undefined) {
  if (Number.isFinite(ms) && ms! >= 0) group.dataset.elapsedMs = String(Number(group.dataset.elapsedMs ?? 0) + ms!);
  else group.dataset.untimed = "";
  renderActivity(group);
}

export function updateActivityTimers(root: ParentNode) {
  // Tool transitions already update the summary. A clock tick only changes elapsed time.
  for (const group of root.querySelectorAll<HTMLElement>(".tool-group[data-started-at]")) {
    const elapsed = elapsedTime(group);
    const label = group.firstElementChild!.querySelector(".activity-elapsed")!;
    const text = group.dataset.untimed === undefined && elapsed! >= 1000 ? " · " + formatDuration(elapsed) : "";
    if (label.textContent !== text) label.textContent = text;
  }
}

const repeats: Record<string, string> = { command: "commands", mcp: "MCP calls", read: "file reads", search: "file searches", web: "web searches" };

/** Column headings of the tool ledger. A group without tool rows, such as reasoning or helpers only, has none. */
function syncLedgerHead(group: HTMLElement, el: ElFn) {
  const head = group.querySelector(":scope > .ledger-head");
  if (!group.querySelector(":scope > .tool-status, :scope > .tool-batch")) head?.remove();
  else if (!head) {
    const next = el("div", undefined, "ledger-head");
    next.setAttribute("aria-hidden", "true");
    next.append(...["Action", "Target", "Result", "Time"].map(name => el("span", name)));
    group.firstElementChild!.after(next);
  }
}

export function refreshActivity(row: HTMLElement, el: ElFn, icon: IconFn) {
  const group = row.closest<HTMLElement>(".tool-group");
  if (!group) return;
  // Helpers stay visible when the surrounding tool history is collapsed.
  if (row.classList.contains("helper-worker")) {
    let last: Element = group;
    while (last.nextElementSibling?.matches(".helper-worker")) last = last.nextElementSibling;
    last.after(row);
  }
  syncLedgerHead(group, el);
  // A tool history that holds nothing but its summary, followed by helper rows, is hidden (a class, not :has(), keeps style recalculation cheap).
  group.classList.toggle("helpers-only", group.childElementCount === 1 && group.firstElementChild?.matches("summary") &&
    Boolean(group.nextElementSibling?.matches(".helper-worker")));
  if (group.dataset.closing === undefined) renderActivity(group);
  else closeActivity(group);

  // Only fold completed runs. Never bury a pending approval or failure.
  if (row.dataset.state !== "completed" || row.parentElement !== group) return;
  const kind = row.dataset.repeat!;
  if (!repeats[kind]) return;
  const similar = (item: Element | null): item is HTMLElement => (item as HTMLElement | null)?.dataset.repeat === kind && (item as HTMLElement).dataset.state === "completed";
  let first = row;
  while (similar(first.previousElementSibling)) first = first.previousElementSibling;
  const run: HTMLElement[] = [];
  for (let item: Element | null = first; similar(item); item = item.nextElementSibling) run.push(item);
  let batch = first.previousElementSibling as HTMLDetailsElement | null;
  if (!batch?.classList.contains("tool-batch") || batch.dataset.repeat !== kind) {
    if (run.length < 5) return;
    batch = el("details", undefined, "tool-batch");
    batch.dataset.repeat = kind;
    const summary = el("summary");
    summary.append(icon("right"), el("span"));
    batch.append(summary);
    first.before(batch);
  }
  const focus = run.find(item => item.matches(":focus-within"))?.querySelector<HTMLElement>(":focus");
  if (focus || run.some(item => (item as HTMLDetailsElement).open)) batch.open = true;
  batch.append(...run);
  batch.querySelector("summary span")!.textContent = (batch.childElementCount - 1) + " " + repeats[kind];
  focus?.focus({ preventScroll: true });
}

// A running timer has a start, a paused one (waiting for approval) its time so far.
export function elapsedTime(timer: HTMLElement) {
  const { startedAt, elapsedMs } = timer.dataset;
  return startedAt ? Date.now() - Number(startedAt) : elapsedMs ? Number(elapsedMs) : undefined;
}

// A final session fetch rebuilds the transcript. Scope keys to turns since
// runtime item IDs can repeat in later runs.
export function activityDisclosures(root: ParentNode) {
  const entries = function* (): Generator<[key: string, node: HTMLDetailsElement]> {
    const positions = new Map<string | undefined, number>();
    for (const node of root.querySelectorAll<HTMLDetailsElement>(".tool-group, .tool-batch, .tool-status, .helper-worker, .turn-summary, .helper-collapsible[data-collapse-key], .helper-delivery")) {
      if (node.classList.contains("turn-summary")) {
        yield [JSON.stringify([node.closest<HTMLElement>(".chat-turn")!.dataset.turnId, "turn-summary"]), node];
        continue;
      }
      if (node.dataset.collapseKey) {
        const turnId = node.closest<HTMLElement>(".chat-turn")?.dataset.turnId ?? "";
        const callId = node.closest<HTMLElement>("[data-call-id]")?.dataset.callId ?? "";
        yield [JSON.stringify([turnId, callId, "helper", node.dataset.collapseKey]), node];
        continue;
      }
      const turnId = node.closest<HTMLElement>(".chat-turn")?.dataset.turnId;
      const id = node.dataset.callId || node.querySelector<HTMLElement>("[data-call-id]")?.dataset.callId;
      if (id) yield [JSON.stringify([turnId, id, node.classList[0]]), node];
      if (!node.classList.contains("tool-group")) continue;
      // Reasoning has no call ID, so its activity is known by its place in the turn.
      const position = positions.get(turnId) ?? 0;
      positions.set(turnId, position + 1);
      if (!id) yield [JSON.stringify([turnId, "activity", position]), node];
    }
  };
  const saved = new Map<string, { open: boolean; measured?: string | false; elapsed?: string | false | null; spent?: number;
    at: number; focused: boolean }>();
  for (const [key, node] of entries()) {
    const timer = node.classList.contains("tool-status") && node.querySelector<HTMLElement>(".tool-elapsed");
    saved.set(key, { open: node.open, measured: node.dataset.measured !== undefined && node.dataset.elapsedMs, elapsed: timer && timer.textContent, spent: timer ? elapsedTime(timer) : undefined,
      at: Date.now(), focused: node.firstElementChild === document.activeElement });
  }
  return () => {
    for (const [key, node] of entries()) {
      const previous = saved.get(key);
      if (!previous) continue;
      node.open = previous.open;
      // The time measured live is closer than the one between saved messages.
      if (previous.measured && node.dataset.startedAt === undefined) {
        Object.assign(node.dataset, { measured: "", elapsedMs: previous.measured });
        delete node.dataset.untimed;
        renderActivity(node);
      }
      const elapsed = previous.elapsed && node.querySelector<HTMLElement>(".tool-elapsed");
      const { lifecycle } = node.dataset;
      const active = elapsed && previous.spent !== undefined && ["pending", "running"].includes(lifecycle!);
      // A rebuilt row of an active call would count from zero again.
      if (active && lifecycle === "running") elapsed.dataset.startedAt = String(previous.at - previous.spent!);
      else if (active) elapsed.dataset.elapsedMs = String(previous.spent);
      if (elapsed && (active || !elapsed.textContent)) elapsed.textContent = previous.elapsed as string;
      if (previous.focused) (node.firstElementChild as HTMLElement).focus({ preventScroll: true });
    }
  };
}

export function sourceLink(el: ElFn, source: { url: string; title?: string; host?: string }) {
  const link = el("a", undefined, "activity-source");
  link.append(el("strong", source.title || source.host), el("span", source.url));
  if (/^https?:\/\//i.test(source.url)) {
    link.href = source.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  return link;
}

// What a working subagent does. The saved states (completed, failed, stopped)
// stay in `status`; while that is "running", `state` tells the difference.
const helperStates: Record<string, string> = { queued: "queued", running: "working", waiting_approval: "waiting for approval", stopping: "stopping" };
export const helperState = (agent: HelperAgent) => agent.status === "running" ? helperStates[agent.state!] ?? "working" : agent.status;

export function ago(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return !(seconds >= 2) ? "just now" : seconds < 60 ? seconds + "s ago" : Math.floor(seconds / 60) + "m ago";
}

/** "grep · 12s ago": the tool or phase, and when the subagent last did anything. Waiting states need neither. */
export function helperActivity(agent: HelperAgent, now: number) {
  if (agent.status !== "running" || (agent.state ?? "running") !== "running") return "";
  const activity = agent.activity?.startsWith("mcp__") ? agent.activity.slice(5).replace("__", " / ") : agent.activity;
  return [activity, Number.isFinite(agent.lastActivityAt) && ago(now - agent.lastActivityAt!)].filter(Boolean).join(" · ");
}

/** One line for all working subagents. A waiting approval comes first, then whoever moved last. */
export function helperStatus(agents: HelperAgent[], now: number) {
  const active = agents.filter(agent => agent.status === "running");
  if (!active.length) return "";
  const rank: Record<string, number> = { waiting_approval: 3, running: 2, stopping: 1, queued: 0 };
  const lead = active.reduce((best, agent) => {
    const order = rank[agent.state ?? "running"] - rank[best.state ?? "running"];
    return order > 0 || (!order && (agent.lastActivityAt ?? 0) > (best.lastActivityAt ?? 0)) ? agent : best;
  });
  const same = active.filter(agent => helperState(agent) === helperState(lead)).length;
  return [(same > 1 ? same + " subagents " : "Subagent ") + helperState(lead), helperActivity(lead, now)].filter(Boolean).join(" · ");
}

export function helperTarget(el: ElFn, agent: HelperAgent) {
  const host = agent.providerLabel || (agent.runtime === "penguin" && agent.provider) ||
    agent.runtimeLabel || agent.provider || agent.runtime;
  // Keep the model ID intact, including any provider namespace used for routing.
  const label = [host, agent.model].filter(Boolean).join(" · ");
  if (!label) return;
  const badge = el("span", label, "helper-target");
  badge.title = label;
  return badge;
}

export function helperMetadata(el: ElFn, agent: HelperAgent, formatDuration: FormatDuration, status?: string) {
  const metadata = [status, Number.isInteger(agent.turns) && agent.turns! + (agent.turns === 1 ? " turn" : " turns"),
    formatDuration(agent.durationMs), agent.toolsUsed?.join(", ")].filter(Boolean).join(" · ");
  return [helperTarget(el, agent), metadata].filter(Boolean) as Array<HTMLElement | string>;
}

export function backgroundDelivery({ taskIds, outcomes = [] }: { taskIds: string[]; outcomes?: HelperOutcome[] }, agents: Map<string, HelperAgent>) {
  const count = taskIds.length;
  const label = `Code Penguin delivered ${count} helper result${count === 1 ? "" : "s"}`;
  const results = taskIds.map(id => {
    const agent = agents.get(id);
    const outcome = outcomes.find(item => item.id === id) ?? agent;
    const text = (outcome?.error || outcome?.summary || "").replace(/\s+/g, " ").trim();
    return { name: agent?.name || id, status: outcome?.status || "delivered",
      text: text.length > 240 ? text.slice(0, 239) + "…" : text };
  });
  return { label, results };
}

function collapsiblePreview(text: string) {
  return text.replace(/\s+/g, " ").trim().slice(0, 100);
}

export function helperDetail(el: ElFn, agent: HelperAgent, formatDuration: FormatDuration) {
  const body = el("div", undefined, "helper-detail");
  const meta = el("small", undefined, "helper-meta");
  meta.append(...helperMetadata(el, agent, formatDuration, agent.status));
  body.append(meta);
  for (const [key, label] of [["task", "Task"], ["summary", "Result"], ["error", "Error"]] as const) {
    const value = agent[key];
    if (!value || (key === "summary" && agent.summary === agent.error)) continue;
    const isLong = key !== "error" && (value.length > 400 || value.split("\n").length > 6);
    if (isLong) {
      const details = el("details", undefined, "helper-collapsible");
      details.dataset.collapseKey = `${agent.id || agent.name || "helper"}:${key}`;
      const summary = el("summary");
      summary.append(
        el("strong", `${label} (${value.length.toLocaleString()} chars)`),
        el("span", collapsiblePreview(value), "helper-preview"),
      );
      details.append(summary, el("p", value));
      body.append(details);
    } else {
      body.append(el("h3", label), el("p", value, key === "error" ? "danger" : undefined));
    }
    if (agent[(key + "Truncated") as `${typeof key}Truncated`]) body.append(el("small", label + " shortened"));
  }
  return body;
}

export function conversationActivity(saved?: SavedActivity) {
  const sources = new Map(saved?.sources?.map(source => [source.id, source]));
  const agents = new Map(saved?.subagents?.map(agent => [agent.id, agent]));
  const truncated = { ...saved?.truncated };
  function receive(type: string, data: ActivityEvent, at?: number) {
    if (type === "agent_status") {
      const agent = agents.get(data.id!);
      if (agent?.status !== "running") return false;
      if (Number.isFinite(at)) agent.lastActivityAt = at;
      // Nothing but the end follows a stop.
      if (data.status && agent.state !== "stopping") agent.state = data.status;
      if (data.activity) agent.activity = data.activity;
      if (data.startedAt) agent.startedAt = data.startedAt;
      return true;
    }
    if (type === "agent_delta" || type === "agent_event") {
      const agent = agents.get(data.id!);
      if (agent?.status !== "running" || agent.turnId !== data.turnId) return false;
      const entries = agent.entries!;
      if (Number.isFinite(at)) agent.lastActivityAt = at;
      if (type === "agent_delta") {
        agent.activity = "writing";
        if (entries.at(-1)?.kind !== "assistant") entries.push({ kind: "assistant", text: "" });
        const entry = entries.at(-1) as Extract<TranscriptEntry, { text: string }>;
        entry.text += data.text!;
        if (entry.text.length > 100000) {
          entry.text = entry.text.slice(-100000);
          agent.truncated = true;
        }
      } else {
        const { type: kind, data: call } = data.event!;
        if (["tool_start", "tool_end", "tool_error"].includes(kind)) agent.activity = kind === "tool_start" ? call.name : "thinking";
        if (!["tool_start", "tool_end", "tool_error"].includes(kind) || !call.display) return false;
        agent.toolRevision!++;
        const row = entries.find((item): item is Extract<TranscriptEntry, { kind: "tool" }> => item.kind === "tool" && item.toolCallId === call.id);
        if (row) row.display = call.display;
        else entries.push({ kind: "tool", toolCallId: call.id, name: call.name, display: call.display });
      }
      if (entries.length > 100) {
        entries.splice(1, 1);
        agent.truncated = true;
      }
      return true;
    }
    if (type === "agent_started" || type === "agent_finished") {
      // Merge only display fields. Finishes may omit the target and task, or include raw output.
      const { id } = data as { id: string };
      const starting = type === "agent_started";
      const agent: HelperAgent = starting ? { id, status: "running", state: data.status === "queued" ? "queued" : "running", canStop: data.canStop === true,
        activity: data.status === "queued" ? undefined : "starting", lastActivityAt: at, toolRevision: 0 } : { ...agents.get(id)!, id };
      for (const key of ["name", "turnId", "parentToolCallId", "startedAt", "finishedAt", "runtime", "runtimeLabel",
        "model", "provider", "providerLabel", "effort", "background", "delegated", "taskTruncated", "summary", "summaryTruncated",
        "error", "turns", "toolsUsed", "durationMs", "hasTranscript"] as const) {
        if (data[key] != null) (agent as Partial<Record<typeof key, unknown>>)[key] = data[key];
      }
      const task = data.task ?? agent.task ?? data.prompt;
      if (task != null) {
        agent.task = task.slice(0, 16000);
        if (task.length > 16000) agent.taskTruncated = true;
      }
      if (starting) {
        agent.startedAt ??= at;
        agent.entries = [{ kind: "task", text: agent.task! }];
      } else agent.status = data.status ?? (agent.error || data.success === false ? "failed" : "completed");
      agents.set(id, agent);
      return true;
    }
    let changed = false;
    for (const source of data.display?.sources ?? []) {
      if (sources.has(source.id)) continue;
      if (sources.size >= (saved?.limits?.sources ?? 200)) truncated.sources = true;
      else sources.set(source.id, source);
      changed = true;
    }
    return changed;
  }
  return { sources, agents, truncated, receive };
}

// A bounded line diff. For very long answers show the changed middle as a
// replacement instead of allocating a quadratic table in the renderer.
export function responseDiff(before: string, after: string) {
  if (before === after) return [];
  const left = before.split("\n");
  const right = after.split("\n");
  const lines: DiffLine[] = [];
  let i = 0, j = 0, m = left.length, n = right.length;
  while (i < m && j < n && left[i] === right[j]) {
    lines.push([" ", left[i++]]);
    j++;
  }
  while (i < m && j < n && left[m - 1] === right[n - 1]) { m--; n--; }
  const width = n - j + 1;
  const cells = (m - i + 1) * width;
  if (cells <= 500_000) {
    const lengths = new Uint32Array(cells);
    const start = i * width + j;
    for (let a = m - 1; a >= i; a--) {
      for (let b = n - 1; b >= j; b--) {
        const pos = a * width + b - start;
        lengths[pos] = left[a] === right[b] ? 1 + lengths[pos + width + 1]
          : Math.max(lengths[pos + width], lengths[pos + 1]);
      }
    }
    while (i < m && j < n) {
      const pos = i * width + j - start;
      if (left[i] === right[j]) { lines.push([" ", left[i++]]); j++; }
      else if (lengths[pos + width] >= lengths[pos + 1]) lines.push(["-", left[i++]]);
      else lines.push(["+", right[j++]]);
    }
  }
  while (i < m) lines.push(["-", left[i++]]);
  while (j < n) lines.push(["+", right[j++]]);
  while (i < left.length) lines.push([" ", left[i++]]);
  return lines;
}
