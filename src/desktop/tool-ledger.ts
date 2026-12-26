import { isActionVerb } from "./chat-activity.js";
import type { ElFn, IconFn } from "./renderer-types.js";

// The aligned tool ledger: each row reads Action · Target · Result · Time. The verb has a column of its own,
// while `.tool-label` keeps the whole sentence as its text. A verb shown in the column is therefore repeated
// there for screen readers only. Rows are drawn from the safe display (TOOL_EVENTS_CONTRACT.md).

/** The action of a row whose label does not start with a verb. */
const categoryVerbs: Record<string, string> = {
  command: "Bash", read: "Read", search: "Search", edit: "Edit", web: "Web", browser: "Browser",
  mcp: "Call", agent: "Agent", memory: "Memory", other: "Tool",
};

export interface ToolCells {
  /** The collapsed line of the row: action, target, result, time and the chevron, which stays last. */
  summary: HTMLElement;
  label: HTMLElement;
  result: HTMLElement;
}

export function toolCells(el: ElFn, icon: IconFn, symbol: string, status: HTMLElement, elapsed: HTMLElement,
  extras: HTMLElement[]): ToolCells {
  const summary = el("summary", undefined, "ledger-row");
  const action = el("span", undefined, "tool-action");
  action.append(toolIcon(icon, symbol), el("span", undefined, "tool-verb"));
  const label = el("span", undefined, "tool-label");
  const result = el("span", undefined, "tool-result-cell");
  result.append(...extras, status);
  const chevron = icon("right");
  chevron.classList.add("tool-chevron");
  summary.append(action, label, result, elapsed, chevron);
  return { summary, label, result };
}

function toolIcon(icon: IconFn, symbol: string) {
  const node = icon(symbol);
  node.classList.add("tool-icon");
  return node;
}

export function setToolIcon(row: HTMLElement, icon: IconFn, symbol: string) {
  row.querySelector(":scope > summary > .tool-action > .tool-icon")?.replaceWith(toolIcon(icon, symbol));
}

export interface LabelOptions {
  category: string;
  /** Fixed action of the row, such as "Bash" for a shell command. */
  action?: string;
  /** The text is a command as typed. Its first word is not split off as a verb. */
  literal?: boolean;
  /** Draws the target, for example as highlighted code. Its text must be the text it is given. */
  render?: (target: string) => Array<Node | string>;
}

/** Writes `text` into the row's label, split into the action column and the target. */
export function setLabel(el: ElFn, cells: ToolCells, text: string, { category, action, literal, render }: LabelOptions) {
  const space = text.indexOf(" ");
  const first = space < 0 ? text : text.slice(0, space);
  const spoken = !literal && isActionVerb(first);
  const verb = action ?? (spoken ? first : categoryVerbs[category] ?? categoryVerbs.other);
  // What the action column already says is not shown a second time.
  const hidden = text === verb ? text : spoken && space > 0 ? text.slice(0, space + 1) : "";
  const target = text.slice(hidden.length);
  const node = el("span", undefined, "tool-target");
  if (target) node.append(...render?.(target) ?? [target]);
  node.title = text;
  cells.label.replaceChildren(...(hidden ? [el("span", hidden, "sr-only"), node] : [node]));
  cells.label.title = text;
  const column = cells.summary.querySelector(".tool-verb")!;
  column.textContent = verb;
  if (hidden && verb === first) column.setAttribute("aria-hidden", "true");
  else column.removeAttribute("aria-hidden");
}

/** The exit code of a finished command, from the detail of its state ("exit 0"). Other details leave the cell alone. */
export function showExit(el: ElFn, cells: ToolCells, detail: string | false | undefined, running: boolean) {
  const code = /^exit (-?\d+)$/.exec(detail || "")?.[1];
  const current = cells.result.querySelector<HTMLElement>(".tool-exit");
  if (code === undefined) {
    if (running) current?.remove();
    return;
  }
  const node = current ?? el("span", undefined, "tool-exit");
  node.textContent = detail as string;
  node.dataset.ok = String(code === "0");
  if (!current) cells.result.querySelector(".tool-state")!.before(node);
}

interface ChangedFile { patch: string | null; truncated?: boolean }

/** Added and removed lines of a unified patch. */
function patchLines(patch: string): [added: number, removed: number] {
  let added = 0, removed = 0, inHunk = !/^@@/m.test(patch);
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (line.startsWith("diff --git")) inHunk = false;
    else if (!inHunk || line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    else if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return [added, removed];
}

/** "+18 / -3" for a row that changed files. Nothing when a patch is missing or cut, because the count would be wrong. */
export function showDiff(el: ElFn, row: HTMLElement, files: readonly ChangedFile[], omitted?: number) {
  const cell = row.querySelector<HTMLElement>(":scope > summary > .tool-result-cell");
  if (!cell) return;
  cell.querySelector(".tool-diff")?.remove();
  if (omitted || files.some(file => file.patch === null || file.truncated)) return;
  let added = 0, removed = 0;
  for (const file of files) {
    const [plus, minus] = patchLines(file.patch!);
    added += plus;
    removed += minus;
  }
  if (!added && !removed) return;
  const diff = el("span", undefined, "tool-diff");
  diff.append(el("span", "+" + added, "diff-add"), " / ", el("span", "-" + removed, "diff-del"));
  cell.querySelector(".tool-state")!.before(diff);
}
