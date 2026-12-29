import type { OnboardingDeps, OnboardingStepMeta, OnboardingUi } from "./onboarding-ui.js";

// The "Getting started" checklist dialog.

type ChecklistDeps = Pick<OnboardingDeps, "$" | "el" | "notice" | "state"> & {
  onboardingUi: OnboardingUi;
  onboardingState(): { completedAt?: unknown } | null;
  onboardingSteps(): readonly OnboardingStepMeta[];
  onboardingStepDone(id: string): boolean;
  onboardingDetectedSet(): Set<string>;
  syncOnboarding(patch?: Partial<Record<"addSteps" | "removeSteps", string[]> & Record<"completed" | "dismissed", boolean>>): Promise<void>;
  canOpenSetup(): boolean;
  restoreSetupFocus(opener: HTMLElement | null): void;
  /** Opens the wizard at its first unfinished step. */
  reopenWizard(opener: HTMLElement): void;
};

export function mountOnboardingChecklist(deps: ChecklistDeps) {
  const { $, el, notice, state, onboardingUi, onboardingState, onboardingSteps, onboardingStepDone, onboardingDetectedSet, syncOnboarding,
    canOpenSetup, restoreSetupFocus } = deps;

  function openOnboardingChecklist(opener?: HTMLElement) {
    if (!onboardingState() || !canOpenSetup()) return;
    onboardingUi.checklistOpen = true;
    onboardingUi.checklistOpener = opener ?? document.activeElement as HTMLElement | null;
    $("onboarding-checklist").hidden = false;
    $("onboarding-checklist-status").textContent = "";
    renderOnboardingChecklist();
    $<HTMLDialogElement>("onboarding-checklist").showModal();
    void syncOnboarding().catch((error: Error) => { $("onboarding-checklist-status").textContent = error.message; });
    $("onboarding-checklist").querySelector<HTMLElement>(".onboarding-dialog")?.focus({ preventScroll: true });
  }

  function closeOnboardingChecklist() {
    if (onboardingUi.pending) return;
    onboardingUi.checklistOpen = false;
    $<HTMLDialogElement>("onboarding-checklist").close();
    $("onboarding-checklist").hidden = true;
    const opener = onboardingUi.checklistOpener;
    onboardingUi.checklistOpener = null;
    restoreSetupFocus(opener);
  }

  async function toggleOnboardingStep(id: string, done: boolean) {
    if (onboardingUi.pending) return;
    onboardingUi.pending = true;
    $("onboarding-checklist-status").textContent = "";
    renderOnboardingChecklist();
    try {
      await syncOnboarding(done ? { addSteps: [id] } : { removeSteps: [id] });
    } catch (error) {
      $("onboarding-checklist-status").textContent = (error as Error).message;
    } finally {
      onboardingUi.pending = false;
      renderOnboardingChecklist();
      $<HTMLElement | null>("onboarding-step-" + id)?.focus({ preventScroll: true });
    }
  }

  function renderOnboardingChecklist() {
    if (!state.boot || !onboardingUi.checklistOpen) return;
    const body = $("onboarding-checklist-body");
    const list = el("ul", undefined, "onboarding-step-list");
    const detectedSteps = onboardingDetectedSet();
    for (const step of onboardingSteps()) {
      const done = onboardingStepDone(step.id);
      const detected = detectedSteps.has(step.id);
      const item = el("li", undefined, "onboarding-step-item");
      item.dataset.step = step.id;
      item.dataset.done = String(done);
      const input = el("input");
      input.type = "checkbox";
      input.id = "onboarding-step-" + step.id;
      input.dataset.onboardingStep = step.id;
      input.checked = done;
      input.disabled = onboardingUi.pending || detected;
      if (detected) {
        input.title = "Detected automatically from your current setup.";
        input.setAttribute("aria-description", input.title);
      }
      input.onchange = () => void toggleOnboardingStep(step.id, input.checked);
      const label = el("label");
      label.htmlFor = input.id;
      label.append(el("strong", step.title), el("small", detected ? step.text + " · Detected automatically" : step.text));
      item.append(input, label);
      list.append(item);
    }
    const focused = body.contains(document.activeElement) ? document.activeElement!.id : "";
    body.replaceChildren(list);
    if (focused) $<HTMLElement | null>(focused)?.focus({ preventScroll: true });
    const dismiss = $<HTMLButtonElement>("onboarding-checklist-dismiss");
    const complete = $<HTMLButtonElement>("onboarding-checklist-complete");
    const reopen = $<HTMLButtonElement>("onboarding-checklist-reopen");
    dismiss.disabled = complete.disabled = reopen.disabled = onboardingUi.pending;
    const onboarding = onboardingState();
    const allDone = onboardingSteps().every((step) => onboardingStepDone(step.id));
    dismiss.textContent = allDone ? "Dismiss (all steps done)" : "Dismiss checklist";
    complete.textContent = onboarding?.completedAt ? "Setup completed" : "Mark setup complete";
    complete.disabled = Boolean(onboarding?.completedAt) || onboardingUi.pending;
  }

  async function dismissChecklist() {
    if (onboardingUi.pending) return;
    onboardingUi.pending = true;
    renderOnboardingChecklist();
    try {
      const allDone = onboardingSteps().every((step) => onboardingStepDone(step.id));
      await syncOnboarding({ dismissed: true, ...(allDone ? { completed: true } : {}) });
      onboardingUi.pending = false;
      closeOnboardingChecklist();
      notice("Checklist dismissed.", "info");
    } catch (error) {
      onboardingUi.pending = false;
      $("onboarding-checklist-status").textContent = (error as Error).message;
      if (onboardingUi.checklistOpen) renderOnboardingChecklist();
    }
  }

  async function completeChecklist() {
    if (onboardingUi.pending) return;
    onboardingUi.pending = true;
    renderOnboardingChecklist();
    try {
      await syncOnboarding({ completed: true, dismissed: false });
      onboardingUi.pending = false;
      closeOnboardingChecklist();
      notice("Setup marked complete.", "success");
    } catch (error) {
      onboardingUi.pending = false;
      $("onboarding-checklist-status").textContent = (error as Error).message;
      if (onboardingUi.checklistOpen) renderOnboardingChecklist();
    }
  }

  $("onboarding-checklist-open").onclick = (event) => openOnboardingChecklist(event.currentTarget as HTMLElement);
  $("onboarding-checklist-close").onclick = closeOnboardingChecklist;
  $("onboarding-checklist-dismiss").onclick = () => void dismissChecklist();
  $("onboarding-checklist-complete").onclick = () => void completeChecklist();
  $("onboarding-checklist-reopen").onclick = () => {
    closeOnboardingChecklist();
    deps.reopenWizard($<HTMLElement>("onboarding-checklist-open"));
  };
  return { openOnboardingChecklist, closeOnboardingChecklist, renderOnboardingChecklist };
}
