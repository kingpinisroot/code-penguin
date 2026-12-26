import type { DomQuery, ElFn } from "./renderer-types.js";
import type { RunSummary } from "./run-registry.js";

// Titlebar run-capacity slots, run counter and approval inbox counter. Keeps `#run-count` and
// `#approval-count` integer-only and preserves exact titlebar `aria-label` strings. The buttons that
// open the lanes view carry `data-view="runs"`, so app-navigation binds them.

export interface RunSlotsDeps {
  $: DomQuery;
  el: ElFn;
  state: { runLimit?: number };
  readonly runSummaries: readonly RunSummary[];
  readonly approvalCount: number;
}

const DEFAULT_RUN_LIMIT = 3;

export function mountRunSlots(deps: RunSlotsDeps) {
  const { $, el, state } = deps;
  const cockpitOpen = $<HTMLButtonElement>("run-cockpit-open");
  const slotsHost = cockpitOpen.querySelector<HTMLElement>(".run-slots");
  const runCountNode = $("run-count");
  const runLimitNode = cockpitOpen.querySelector<HTMLElement>(".run-limit");
  const approvalOpen = $<HTMLButtonElement>("approval-inbox-open");
  const approvalCountNode = $("approval-count");
  const approvalLabelNode = approvalOpen.querySelector<HTMLElement>(".approval-label");

  function sync() {
    const limit = Number.isInteger(state.runLimit) && state.runLimit! > 0 ? state.runLimit! : DEFAULT_RUN_LIMIT;
    const summaries = deps.runSummaries;
    const runCount = summaries.length;

    if (slotsHost) {
      // Keep the slot pip count equal to `state.runLimit`. When more runs exist than slots, show waiting runs first.
      const ordered = summaries.length <= limit
        ? summaries
        : [...summaries.filter(run => (run.pendingApprovals ?? 0) > 0), ...summaries.filter(run => !(run.pendingApprovals ?? 0))];
      while (slotsHost.children.length < limit) {
        const slot = el("i", undefined, "run-slot");
        slot.dataset.state = "empty";
        slotsHost.append(slot);
      }
      while (slotsHost.children.length > limit) slotsHost.lastElementChild?.remove();
      for (let i = 0; i < limit; i++) {
        const slot = slotsHost.children[i] as HTMLElement;
        const run = ordered[i];
        const nextState = !run ? "empty" : (run.pendingApprovals ?? 0) > 0 ? "waiting" : "running";
        if (slot.dataset.state !== nextState) slot.dataset.state = nextState;
      }
    }

    const runCountText = String(runCount);
    if (runCountNode.textContent !== runCountText) runCountNode.textContent = runCountText;
    if (runLimitNode) {
      const limitText = "of " + limit + (limit === 1 ? " run" : " runs");
      if (runLimitNode.textContent !== limitText) runLimitNode.textContent = limitText;
    }
    cockpitOpen.setAttribute("aria-label", "Running conversations · " + runCount);

    const pending = deps.approvalCount;
    const pendingText = String(pending);
    if (approvalCountNode.textContent !== pendingText) approvalCountNode.textContent = pendingText;
    if (approvalLabelNode && approvalLabelNode.textContent !== "need you") approvalLabelNode.textContent = "need you";
    approvalOpen.hidden = !pending;
    approvalOpen.setAttribute("aria-label", "Approval inbox · " + pending + " pending");
  }

  return { sync };
}
