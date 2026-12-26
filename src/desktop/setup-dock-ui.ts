import type { ButtonFn, DomQuery, ElFn } from "./renderer-types.js";
import type { RequestDock } from "./request-dock-state.js";
import { setupDockOf, setupItem, setupProgress, type SetupInput } from "./setup-dock-state.js";

// Persistent setup dock (`#setup-card.setup-dock`) between `#request-dock` and `#composer`.
// Preserves exact text ("Finish setting up Code Penguin", "N of 5 steps complete") and exact two
// `<button>` elements ("Continue setup", "Getting started") while rendering the 3-step dock
// progress as non-button `ol.setup-dock-steps` items and toggling `.composer-wrap[data-setup-dock]`.

const STEP_LABELS = ["1. Project", "2. Model", "3. Runtime"] as const;

export interface SetupDockDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  onContinue(): void;
  onChecklist(): void;
  currentDock?(): RequestDock | null;
}

export interface SetupDockRenderInput {
  visible: boolean;
  done: number;
  total: number;
  disabled: boolean;
  setup: SetupInput;
}

export function mountSetupDock(deps: SetupDockDeps) {
  const { $, el, button } = deps;

  function render({ visible, done, total, disabled, setup }: SetupDockRenderInput) {
    const host = $<HTMLElement | null>("setup-card");
    if (!host) return;
    const wrap = host.closest<HTMLElement>(".composer-wrap");

    const dock = deps.currentDock?.();
    const dockSetup = setupDockOf(setup);
    if (dock) dock.setSetup(dockSetup);
    const activeSetup = dock ? setupItem(dock.snapshot()) : null;

    const progress = setupProgress(setup);
    const step = progress?.step ?? (activeSetup ? (activeSetup.setup.needs === "project" ? 1 : activeSetup.setup.needs === "provider" ? 2 : 3) : 3);

    host.hidden = !visible;
    if (wrap) {
      if (visible) wrap.dataset.setupDock = "true";
      else delete wrap.dataset.setupDock;
    }

    if (!visible) {
      delete host.dataset.step;
      host.replaceChildren();
      return;
    }

    host.dataset.step = String(step);
    const setupText = `${done} of ${total} steps complete. Continue setup or review your checklist.`;

    if (!host.childElementCount) {
      const copy = el("div", undefined, "setup-card-copy");
      copy.append(el("strong", "Finish setting up Code Penguin"), el("p", setupText));

      const steps = el("ol", undefined, "setup-dock-steps");
      steps.setAttribute("aria-label", "Setup milestones");
      for (const label of STEP_LABELS) steps.append(el("li", label));

      const actions = el("div", undefined, "onboarding-inline-actions");
      actions.append(
        button("Continue setup", () => deps.onContinue(), "primary"),
        button("Getting started", () => deps.onChecklist(), "quiet-button"),
      );
      host.replaceChildren(copy, steps, actions);
    } else {
      const paragraph = host.querySelector<HTMLElement>(".setup-card-copy p");
      if (paragraph && paragraph.textContent !== setupText) paragraph.textContent = setupText;
    }

    for (const control of host.querySelectorAll<HTMLButtonElement>(".onboarding-inline-actions button")) {
      control.disabled = disabled;
    }
  }

  return { render };
}
