import type { ElFn, IconFn } from "./renderer-types.js";
import type { RequestDock, ResolvedOutcome, ResolvedRequestRecord } from "./request-dock-state.js";

// A closed request stays in the chat as one folded line, in the turn and next to the tool call that asked.
// It is drawn from the dock's `ResolvedRequestRecord` only, which holds redacted text: never arguments,
// answers or secrets. The records live in memory and are not saved with the chat (REQUEST_DOCK_CONTRACT.md).

export interface FoldUi {
  el: ElFn;
  icon: IconFn;
  /** Redacts anything that looks like a credential. */
  displayText(value: unknown): string;
}

const badges: Record<ResolvedOutcome, [label: string, symbol: string]> = {
  allowed: ["Allowed once", "check"],
  "allowed-run": ["Allowed for this run", "check"],
  answered: ["Answered", "check"],
  denied: ["Denied", "close"],
  declined: ["Declined", "close"],
  expired: ["Expired", "warning"],
  cancelled: ["Cancelled", "stop"],
  withdrawn: ["Withdrawn", "info"],
};

function fill(row: HTMLElement, record: ResolvedRequestRecord, { el, icon, displayText }: FoldUi) {
  const [label, symbol] = badges[record.outcome];
  const summary = displayText(record.summary || record.tool);
  const text = el("span", summary, "decision-summary");
  text.title = summary;
  const decided = new Date(record.decidedAt);
  const time = el("small", decided.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }), "decision-time");
  time.title = decided.toLocaleString();
  row.dataset.decision = record.outcome;
  row.replaceChildren(icon(symbol), el("span", label, "decision-badge"), text, time);
}

/** The line of a record, reused and brought up to date when the chat already shows it. */
function foldFor(root: HTMLElement, record: ResolvedRequestRecord, ui: FoldUi) {
  let row = root.querySelector<HTMLElement>('.decision-fold[data-approval-id="' + CSS.escape(record.id) + '"]');
  if (!row) {
    row = ui.el("div", undefined, "decision-fold");
    row.dataset.approvalId = record.id;
    fill(row, record, ui);
  } else if (row.dataset.decision !== record.outcome) fill(row, record, ui);
  return row;
}

/** Puts the closed requests of the drawn turns in place. Safe to repeat after every change of the dock or the chat. */
export function renderDecisionFolds(root: HTMLElement, dock: RequestDock, ui: FoldUi) {
  for (const turn of root.querySelectorAll<HTMLElement>(":scope > .chat-turn")) {
    const turnId = turn.dataset.turnId;
    const placed = new Set<string>();
    for (const call of turn.querySelectorAll<HTMLElement>(".tool-status[data-call-id], .helper-worker[data-call-id]")) {
      let after: Element = call;
      for (const record of dock.resolvedFor({ turnId, callId: call.dataset.callId })) {
        if (placed.has(record.id)) continue;
        const row = foldFor(root, record, ui);
        if (after.nextElementSibling !== row) after.after(row);
        after = row;
        placed.add(record.id);
      }
    }
    // Requests without a drawn call, such as a form of the runtime itself, stay where the turn stood when they closed.
    for (const record of dock.resolvedFor({ turnId })) {
      if (placed.has(record.id)) continue;
      const row = foldFor(root, record, ui);
      if (!turn.contains(row)) (turn.querySelector(":scope > .message.assistant") ?? turn).append(row);
    }
  }
}
