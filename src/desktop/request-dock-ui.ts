import { renderDecisionFolds, type FoldUi } from "./approval-decisions.js";
import type { DomQuery } from "./renderer-types.js";
import type { DockTrust } from "./request-dock-state.js";
import { dockOf } from "./run-cockpit-dock.js";
import type { CockpitView } from "./run-cockpit-types.js";
import { syncDockSetup } from "./setup-dock-ui.js";

// The DOM side of the request dock above the composer, for the chat on screen: which of the waiting cards
// shows, the counts of `#request-dock`, and the folded decisions the chat keeps. The order and the state are
// request-dock-state.ts, the cards are approvals-ui.ts. Contract: REQUEST_DOCK_CONTRACT.md.

export type DockUi = FoldUi & { $: DomQuery };

/** A decision is not taken this soon after its card took the place of another one. */
const LOCK_MS = 500;

let ui: DockUi | undefined;
let view: CockpitView | undefined;
let unsubscribe: (() => void) | undefined;
let trust: DockTrust | null = null;
let shownCard: HTMLElement | undefined;
let revealed: HTMLElement | undefined;
const lockedUntil = new WeakMap<HTMLElement, number>();

/** Whether a click or shortcut could still have been meant for the card that stood here before. */
export const allowLocked = (card: HTMLElement) => performance.now() < (lockedUntil.get(card) ?? 0);

/** Brings a waiting card up, for a jump to one request. */
export function revealRequest(card: HTMLElement) {
  revealed = card;
  layout();
}

/**
 * Cards stay in the DOM while they wait; one of them shows. A card that is hidden without `data-queued` has
 * been answered and waits for the server to close it.
 */
function layout() {
  if (!ui) return;
  const host = ui.$("request-dock");
  const open = [...ui.$("approval").querySelectorAll<HTMLElement>(":scope > form.approval")]
    .filter(card => !card.hidden || card.dataset.queued !== undefined);
  const active = view && dockOf(view).snapshot().active?.key;
  const shown = open.find(card => card === revealed) ?? open.find(card => card.dataset.requestId === active) ?? open[0];
  if (shown !== shownCard) {
    shownCard = shown;
    if (shown) lockedUntil.set(shown, performance.now() + LOCK_MS);
  }
  for (const card of open) {
    const queued = card !== shown;
    if (queued) card.dataset.queued = "";
    else delete card.dataset.queued;
    // Writing an unchanged value would still wake the observer of the dock.
    if (card.hidden !== queued) card.hidden = queued;
    const badge = card.querySelector<HTMLElement>(".dock-queue");
    if (!badge) continue;
    const text = !queued && open.length > 1 ? "1 / " + open.length : "";
    if (badge.textContent !== text) badge.textContent = text;
    if (badge.hidden === Boolean(text)) badge.hidden = !text;
  }
  host.dataset.count = String(open.length);
  host.dataset.empty = String(!open.length && ui.$("run-note").hidden);
}

/** Draws the closed requests into the chat on screen, after it was drawn anew. */
export function drawFolds() {
  if (ui && view) renderDecisionFolds(view.messages, dockOf(view), ui);
}

/** The setup item belongs to setup-dock-ui.ts. This only tells it which chat is on screen and what the banner says. */
function followSetup() {
  if (ui && view) syncDockSetup(dockOf(view), !ui.$("model-setup-banner").hidden);
}

/** The project's trust, for the dock of whichever chat is on screen. The banner above the chat stays as it is. */
export function feedDockTrust(next: DockTrust | null) {
  trust = next;
  if (view) dockOf(view).setTrust(trust);
}

/** Follows the chat on screen. Called whenever one is opened. */
export function showDock(next: CockpitView, deps: DockUi) {
  if (!ui) {
    ui = deps;
    new MutationObserver(layout).observe(deps.$<HTMLElement>("request-dock"), { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
    new MutationObserver(followSetup)
      .observe(deps.$<HTMLElement>("model-setup-banner"), { attributes: true, attributeFilter: ["hidden"] });
  }
  if (next !== view) {
    unsubscribe?.();
    view = next;
    revealed = undefined;
    unsubscribe = dockOf(next).subscribe(() => {
      layout();
      drawFolds();
    });
  }
  dockOf(next).setTrust(trust);
  followSetup();
  layout();
  drawFolds();
}
