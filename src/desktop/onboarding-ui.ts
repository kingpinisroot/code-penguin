import type { ProjectTrustState } from "../config/trust.js";
import type { PermissionPreset, ShellMode } from "./permissions.js";
import type { OnboardingProgress, OnboardingState } from "./ui-state.js";

type ById = <T extends HTMLElement | null = HTMLElement>(id: string) => T;
type CreateElement = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => HTMLElementTagNameMap[K];
type CreateButton = (label: string, action: (event: MouseEvent) => unknown, className?: string) => HTMLButtonElement;
type SendRequest = <T = unknown>(path: string, method?: string, data?: unknown) => Promise<T>;
type Choice = readonly [value: string, label: string];
/** A label that wraps one control. The caller names the control its options produce. */
type CreateField = <T extends HTMLElement = HTMLInputElement>(label: string, name: string, value?: string,
  options?: { choices?: readonly Choice[]; placeholder?: string }) => HTMLLabelElement & { readonly lastElementChild: T };

interface Project {
  id: string;
  name: string;
  /** Null when no folder was chosen. */
  workspace: string | null;
  active?: boolean;
  /** The launcher's temporary workspace. */
  scratch?: boolean;
}
interface ProviderProfile { id: string; label: string; baseUrl?: string; models?: string[] }
interface ModelDefaults { provider?: string; model?: string; maxTurns?: string; permissionPreset?: PermissionPreset }

/** The stored checklist and the steps it suggests. */
type Checklist = OnboardingState & { steps?: readonly string[] };
type ChecklistPatch = Partial<Record<"addSteps" | "removeSteps", string[]> & Record<"completed" | "dismissed", boolean>>;
interface OnboardingBoot {
  native: boolean;
  projects?: Project[];
  trust?: ProjectTrustState;
  keyStorage?: boolean;
  defaults: { model?: string };
  preferences: { defaults?: ModelDefaults };
  onboarding?: Checklist;
  onboardingProgress?: OnboardingProgress;
  firstRun?: boolean;
}

interface ConnectionTest { state: "active" | "error" | "unavailable"; text: string }
interface OnboardingStepMeta { id: string; label?: string; title: string; text: string }
interface OnboardingUi {
  ready: boolean;
  wizardOpen: boolean;
  checklistOpen: boolean;
  step: number;
  pending: boolean;
  status: string;
  error: string;
  testResults: Map<string, ConnectionTest | { state: "loading"; text: string }>;
  permissionDraft: PermissionPreset | null;
  fullAccessConfirmed: boolean;
  opener: HTMLElement | null;
  checklistOpener: HTMLElement | null;
  modelDraft?: Pick<ModelDefaults, "provider" | "model"> | null;
  testController?: AbortController;
  manualPath?: string;
}

interface OnboardingDeps {
  $: ById;
  el: CreateElement;
  button: CreateButton;
  icon: (name: string) => SVGSVGElement;
  field: CreateField;
  modal: (title: string, action: string, submit: (form: FormData) => unknown, fields?: Node[], description?: string) => void;
  statePanel: (state: "loading" | "empty" | "error", title: string, text: string, actionLabel?: string, onAction?: () => void,
    options?: { id?: string; disabled?: boolean; disabledTitle?: string }) => HTMLElement;
  statusChip: (status: string, reason?: string, label?: string) => HTMLElement;
  request: SendRequest;
  notice: (message: string, severity?: "error" | "warning" | "info" | "success") => void;
  state: { boot?: OnboardingBoot | null };
  activeProject: () => Project | undefined;
  /** Yields nothing when the change is refused, for example while a run holds the project. */
  changeProject: <T = unknown>(path: string, method: string, data: unknown) => Promise<T | undefined>;
  projectEditor: () => void;
  navigationLocked: () => boolean;
  show: (view: string) => void;
  focusComposer: () => void;
  reloadBoot: () => Promise<void>;
  profiles: () => ProviderProfile[];
  providerRuntime: () => boolean;
  providerDialog: (profile: ProviderProfile | undefined,
    options: { testOnSave?: boolean; onSaved?: (profile: ProviderProfile) => void }) => void;
  testProviderConnection: (profile: ProviderProfile, signal: AbortSignal) => Promise<ConnectionTest>;
  modelOptions: (provider: string) => readonly Choice[];
  choices: (select: HTMLSelectElement, values: readonly Choice[], preferred?: string) => void;
  save: (update: ModelDefaults & { kind: "defaults" }) => Promise<unknown>;
  permissionPresets: readonly (readonly [id: PermissionPreset, label: string, symbol: string, description: string])[];
  defaultPermissionPreset: () => PermissionPreset;
  permissionShell: (preset: PermissionPreset) => ShellMode | undefined;
  trustDescription: (trust: ProjectTrustState) => string;
  readonly routeReady: boolean;
  /** Pending while a permission change is saved. */
  readonly permissionSave?: Promise<unknown>;
}

// First-run setup, the persistent setup card and the "Getting started" checklist.
export function mountOnboarding(deps: OnboardingDeps) {
  const {
    $, el, button, icon, field, modal, statePanel, statusChip, request, notice, state,
    activeProject, changeProject, projectEditor, navigationLocked, show, focusComposer, reloadBoot,
    profiles, providerRuntime, providerDialog, testProviderConnection, modelOptions, choices, save,
    permissionPresets, defaultPermissionPreset, permissionShell, trustDescription,
  } = deps;

  const onboardingUi: OnboardingUi = {
    ready: false, wizardOpen: false, checklistOpen: false, step: 0, pending: false,
    status: "", error: "", testResults: new Map(), permissionDraft: null, fullAccessConfirmed: false,
    opener: null, checklistOpener: null,
  };
  const onboardingStepMeta: OnboardingStepMeta[] = [
    { id: "project", label: "Project", title: "Choose a project", text: "Open a folder, pick a recent project, or use the Scratchpad (temporary)." },
    { id: "model", label: "Model", title: "Connect a provider and model", text: "Add a provider, test the connection, and save a default model." },
    { id: "trust", label: "Trust", title: "Review project trust", text: "Project trust enables task hooks, provider routing, security policy, and project skills." },
    { id: "permissions", label: "Permissions", title: "Choose default permissions", text: "New chats inherit this permission preset. Full Access requires explicit confirmation." },
    { id: "first-message", label: "First message", title: "Send a first message", text: "Ask Code Penguin to inspect, explain, or change something in the project." },
  ];
  const onboardingWizardSteps = [
    { key: "project", label: "1 · Project", ids: ["project"] },
    { key: "model", label: "2 · Model", ids: ["model"] },
    { key: "trust", label: "3 · Trust & permissions", ids: ["trust", "permissions"] },
  ];

  function onboardingState() {
    return state.boot?.onboarding ?? null;
  }

  function onboardingSteps() {
    const ids = onboardingState()?.steps;
    if (!Array.isArray(ids) || !ids.length) return onboardingStepMeta;
    return [...new Set(ids)].filter(id => typeof id === "string").map(id =>
      onboardingStepMeta.find(step => step.id === id) ?? { id, title: id, text: "" });
  }

  function onboardingDetectedSet() {
    return new Set<string>(state.boot?.onboardingProgress?.detectedSteps ?? []);
  }

  function onboardingStepDone(id: string) {
    const effective = state.boot?.onboardingProgress?.effectiveSteps ?? onboardingState()?.completedSteps;
    return Boolean(effective?.includes(id));
  }

  function onboardingDoneCount() {
    return onboardingSteps().filter((step) => onboardingStepDone(step.id)).length;
  }

  function firstIncompleteWizardStep() {
    if (!activeProject()) return 0;
    if (!hasConfiguredModel() && onboardingStepDone("project")) return 1;
    const index = onboardingWizardSteps.findIndex((step) => step.ids.some((id) => !onboardingStepDone(id)));
    return index < 0 ? 0 : index;
  }

  function isScratchProject(project: Project | undefined) {
    return project?.scratch === true;
  }

  function projectLabel(project: Project | undefined) {
    return isScratchProject(project) ? "Scratchpad (temporary)" : project?.name ?? "Project";
  }

  function hasConfiguredModel() {
    return profiles().some(profile => profile.models?.length) || onboardingDetectedSet().has("model");
  }

  function onboardingPermissionPreset() {
    return onboardingUi.permissionDraft ?? defaultPermissionPreset();
  }

  function renderChatEmptyState() {
    if (!state.boot) return;
    const project = activeProject();
    const noModel = providerRuntime() && !hasConfiguredModel();
    const empty = $("empty-project");
    empty.textContent = project ? "Start a conversation in " : "Create a project to start a conversation.";
    if (project) empty.append(el("strong", projectLabel(project)), ".");
    $("empty-add-project").hidden = Boolean(project) || !state.boot.native;
    $("empty-open-project").hidden = Boolean(project) || Boolean(state.boot.native);
    $("empty-setup-model").hidden = !project || !noModel;
    $("empty-start-chat").hidden = !project || noModel;
    $("model-setup-banner").hidden = !project || !noModel;
  }

  let progressRequest = 0;
  async function syncOnboarding(patch?: ChecklistPatch): Promise<void> {
    const requestId = ++progressRequest;
    const boot = state.boot!;
    const result = await request<Checklist & OnboardingProgress>("/api/onboarding?detect=1", patch ? "PATCH" : "GET", patch);
    if (requestId !== progressRequest) return;
    if (boot !== state.boot) {
      if (patch) await syncOnboarding();
      return;
    }
    const { detectedSteps, effectiveSteps, remainingSteps, complete, firstRun, ...stored } = result;
    boot.onboarding = stored;
    boot.onboardingProgress = { detectedSteps, effectiveSteps, remainingSteps, complete, firstRun };
    boot.firstRun = firstRun;
    renderOnboardingSurface();
    if (onboardingUi.checklistOpen) renderOnboardingChecklist();
  }

  function renderOnboardingSurface() {
    if (!state.boot) return;
    const onboarding = onboardingState();
    const total = onboardingSteps().length;
    const done = onboardingDoneCount();
    const checklist = $<HTMLElement | null>("onboarding-checklist-open");
    if (checklist) {
      checklist.hidden = !onboarding;
      checklist.setAttribute("aria-label", `Getting started (${done} of ${total} steps complete)`);
      $("onboarding-progress-label").textContent = onboarding ? `${done}/${total}` : "";
    }
    const host = $<HTMLElement | null>("setup-card");
    if (!host) return;
    const skipped = Boolean(onboarding && onboarding.dismissed === true && !onboarding.completedAt && !state.boot.onboardingProgress?.complete && done < total);
    host.hidden = !skipped;
    if (!skipped) {
      host.replaceChildren();
      return;
    }
    const setupText = `${done} of ${total} steps complete. Continue setup or review your checklist.`;
    if (host.childElementCount) {
      host.querySelector("p")!.textContent = setupText;
      return;
    }
    const copy = el("div", undefined, "setup-card-copy");
    copy.append(el("strong", "Finish setting up Code Penguin"),
      el("p", setupText));
    const actions = el("div", undefined, "onboarding-inline-actions");
    actions.append(
      button("Continue setup", () => openOnboardingWizard({ start: firstIncompleteWizardStep() }), "primary"),
      button("Getting started", () => openOnboardingChecklist(), "quiet-button"));
    host.replaceChildren(copy, actions);
    for (const control of actions.children as HTMLCollectionOf<HTMLButtonElement>) control.disabled = !deps.routeReady || navigationLocked() || Boolean(deps.permissionSave);
  }

  function canOpenSetup() {
    return onboardingUi.ready && !navigationLocked() && !deps.permissionSave &&
      !onboardingUi.pending && !document.querySelector("dialog[open]");
  }

  function openOnboardingWizard({ start, opener }: { start?: number; opener?: HTMLElement } = {}) {
    if (!canOpenSetup()) return;
    onboardingUi.wizardOpen = true;
    onboardingUi.opener = opener ?? document.activeElement as HTMLElement | null;
    onboardingUi.step = Number.isInteger(start) ? start! : firstIncompleteWizardStep();
    onboardingUi.permissionDraft = null;
    onboardingUi.fullAccessConfirmed = false;
    onboardingUi.modelDraft = null;
    onboardingUi.testResults.clear();
    onboardingUi.status = "";
    onboardingUi.error = "";
    $("onboarding").hidden = false;
    renderOnboardingWizard();
    $<HTMLDialogElement>("onboarding").showModal();
    focusOnboardingStep();
  }

  function focusOnboardingStep() {
    const heading = $("onboarding-body").querySelector("h2")!;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    $("onboarding").querySelector(".onboarding-dialog")!.scrollTop = 0;
  }

  function restoreSetupFocus(opener: HTMLElement | null) {
    if (opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
    if (document.activeElement === document.body) {
      const target = [$<HTMLTextAreaElement>("prompt"), $<HTMLButtonElement>("onboarding-checklist-open"), $<HTMLButtonElement>("menu")]
        .find(control => !control.disabled && !control.closest("[inert]") && control.checkVisibility());
      target?.focus({ preventScroll: true });
    }
  }

  function closeOnboardingWizard() {
    onboardingUi.wizardOpen = false;
    onboardingUi.testController?.abort();
    $<HTMLDialogElement>("onboarding").close();
    $("onboarding").hidden = true;
    $("onboarding-body").replaceChildren();
    restoreSetupFocus(onboardingUi.opener);
    onboardingUi.opener = null;
  }

  function onboardingStatusLine() {
    const status = $<HTMLElement | null>("onboarding-status");
    if (!status) return;
    status.textContent = onboardingUi.error || onboardingUi.status || "";
    status.dataset.state = onboardingUi.error ? "error" : onboardingUi.status ? "success" : "";
  }

  function renderOnboardingWizard() {
    if (!state.boot || !onboardingUi.wizardOpen) return;
    const previous = document.activeElement as HTMLElement & { disabled?: boolean };
    const progress = $("onboarding-progress");
    progress.replaceChildren(...onboardingWizardSteps.map((step, index) => {
      const item = el("li", step.label);
      item.dataset.step = step.key;
      if (index === onboardingUi.step) item.setAttribute("aria-current", "step");
      if (step.ids.every((id) => onboardingStepDone(id))) item.dataset.done = "true";
      return item;
    }));
    const back = $<HTMLButtonElement>("onboarding-back");
    const next = $<HTMLButtonElement>("onboarding-next");
    const skip = $<HTMLButtonElement>("onboarding-skip");
    back.hidden = onboardingUi.step === 0;
    back.disabled = onboardingUi.pending;
    skip.disabled = onboardingUi.pending;
    next.disabled = onboardingUi.pending;
    next.textContent = onboardingUi.step === 2 ? "Finish setup" : onboardingUi.step === 0 ? "Next: Model" : "Next: Trust & permissions";
    const project = activeProject();
    if (onboardingUi.step === 0) next.disabled = onboardingUi.pending || !project;
    if (onboardingUi.step === 1 && !hasConfiguredModel()) next.disabled = true;
    const needsFullAccessConfirm = onboardingUi.step === 2 && permissionShell(onboardingPermissionPreset()) === "off" && !onboardingUi.fullAccessConfirmed;
    if (needsFullAccessConfirm) {
      next.disabled = true;
      next.title = "Confirm Full Access before continuing.";
      next.setAttribute("aria-description", next.title);
    } else {
      next.title = onboardingUi.step === 2 ? "Save setup and start using Code Penguin" : "Continue setup";
      next.removeAttribute("aria-description");
    }
    onboardingStatusLine();
    const body = $("onboarding-body");
    body.replaceChildren();
    if (onboardingUi.step === 0) renderOnboardingProjectStep(body);
    else if (onboardingUi.step === 1) renderOnboardingModelStep(body);
    else renderOnboardingTrustStep(body);
    if ($<HTMLDialogElement>("onboarding").open && !$<HTMLDialogElement>("dialog").open && (!previous.isConnected || previous.disabled || previous === document.body)) {
      const replacement = previous.id && $<(HTMLElement & { disabled?: boolean }) | null>(previous.id);
      (replacement && !replacement.disabled ? replacement : $("onboarding").querySelector<HTMLElement>(".onboarding-dialog")!).focus({ preventScroll: true });
    }
  }

  function renderOnboardingProjectStep(body: HTMLElement) {
    body.append(el("h2", "Choose a project"),
      el("p", "Code Penguin reads and edits files inside the selected folder. You can switch projects at any time."));
    const project = activeProject();
    const currentLine = el("p", undefined, "onboarding-note");
    if (project) {
      currentLine.append("Current project: ", el("strong", projectLabel(project)), " · ", project.workspace || "No folder selected");
      if (isScratchProject(project)) currentLine.append(" · Temporary workspace");
    } else currentLine.textContent = "No project selected yet.";
    body.append(currentLine);

    const picker = window.penguinDesktop?.chooseSources;
    if (!picker && state.boot!.native) {
      const folder = field("Folder path", "folderPath", onboardingUi.manualPath ?? "", { placeholder: "/path/to/project" });
      folder.classList.add("onboarding-field");
      folder.lastElementChild.id = "onboarding-folder-path";
      folder.lastElementChild.disabled = onboardingUi.pending;
      folder.lastElementChild.oninput = () => { onboardingUi.manualPath = folder.lastElementChild.value; };
      body.append(folder);
    }
    const actions = el("div", undefined, "onboarding-inline-actions");
    if (picker) {
      const choose = button("Open folder…", () => void chooseOnboardingFolder(), "primary");
      choose.id = "onboarding-choose-folder";
      choose.disabled = onboardingUi.pending || !state.boot!.native;
      actions.append(choose);
    } else if (state.boot!.native) {
      const use = button("Use this folder", () => void openOnboardingFolder(onboardingUi.manualPath ?? ""), "primary");
      use.id = "onboarding-use-folder";
      use.disabled = onboardingUi.pending;
      actions.append(use);
    }
    const newProject = button("New project…", () => {
      projectEditor();
      $("dialog").addEventListener("close", () => {
        if (onboardingUi.wizardOpen) renderOnboardingWizard();
      }, { once: true });
    });
    newProject.id = "onboarding-new-project";
    newProject.disabled = onboardingUi.pending || !state.boot!.native;
    if (!state.boot!.native) {
      newProject.title = "Available in the desktop app.";
      newProject.setAttribute("aria-description", newProject.title);
    }
    actions.append(newProject);
    body.append(actions);

    const projects = state.boot!.projects ?? [];
    const scratch = projects.find(isScratchProject);
    const scratchBox = el("div", undefined, "onboarding-provider");
    const scratchHead = el("header");
    scratchHead.append(el("strong", "Scratchpad (temporary)"));
    scratchBox.append(scratchHead,
      el("p", "A temporary workspace that is not tied to a project folder. Use it for quick experiments; files live outside your projects."));
    const scratchAction = el("div", undefined, "onboarding-inline-actions");
    const scratchButton = button(project && isScratchProject(project) ? "Scratchpad selected" : "Use Scratchpad", () => void selectOnboardingProject(scratch!));
    scratchButton.id = "onboarding-scratch";
    scratchButton.disabled = onboardingUi.pending || Boolean(project && isScratchProject(project));
    scratchAction.append(scratchButton);
    scratchBox.append(scratchAction);
    if (scratch) body.append(scratchBox);

    if (projects.length) {
      const list = el("div", undefined, "onboarding-list");
      list.append(el("h3", "Recent projects"));
      for (const item of projects.slice(0, 8)) {
        const row = button("", () => void selectOnboardingProject(item), "onboarding-choice");
        row.type = "button";
        row.dataset.onboardingProject = item.id;
        if (item.id === project?.id) row.setAttribute("aria-current", "true");
        row.disabled = onboardingUi.pending || !state.boot!.native;
        row.append(icon("folder"));
        const copy = el("span");
        copy.append(el("strong", projectLabel(item)),
          el("small", isScratchProject(item) ? "Temporary workspace" + (item.workspace ? " · " + item.workspace : "") : item.workspace || "No folder selected"));
        row.append(copy);
        list.append(row);
      }
      body.append(list);
    }
  }

  async function selectOnboardingProject(project: Project) {
    if (onboardingUi.pending) return;
    onboardingUi.pending = true;
    onboardingUi.error = "";
    onboardingUi.status = `Selecting ${projectLabel(project)}…`;
    renderOnboardingWizard();
    try {
      if (!project.active) await changeProject("/api/projects/active", "PUT", { id: project.id });
      if (activeProject()?.id !== project.id) throw new Error("Could not switch projects.");
      onboardingUi.status = `${projectLabel(project)} ready.`;
    } catch (error) {
      onboardingUi.error = (error as Error).message;
      onboardingUi.status = "";
    } finally {
      onboardingUi.pending = false;
      if (onboardingUi.wizardOpen) renderOnboardingWizard();
    }
  }

  async function chooseOnboardingFolder() {
    const picker = window.penguinDesktop?.chooseSources;
    if (!picker || onboardingUi.pending) return;
    onboardingUi.pending = true;
    onboardingUi.error = "";
    onboardingUi.status = "Waiting for folder selection…";
    renderOnboardingWizard();
    try {
      const paths = await picker("folder", false, activeProject()?.workspace as string | undefined);
      const path = paths?.[0];
      onboardingUi.pending = false;
      if (!path) {
        onboardingUi.status = "";
        if (onboardingUi.wizardOpen) renderOnboardingWizard();
        return;
      }
      await openOnboardingFolder(path);
    } catch (error) {
      onboardingUi.pending = false;
      onboardingUi.error = (error as Error).message;
      onboardingUi.status = "";
      if (onboardingUi.wizardOpen) renderOnboardingWizard();
    }
  }

  async function openOnboardingFolder(rawPath: string) {
    const path = String(rawPath ?? "").trim();
    if (!path) {
      onboardingUi.error = "Choose a folder first.";
      onboardingUi.status = "";
      if (onboardingUi.wizardOpen) renderOnboardingWizard();
      return;
    }
    if (onboardingUi.pending) return;
    onboardingUi.pending = true;
    onboardingUi.error = "";
    onboardingUi.status = "Opening folder…";
    renderOnboardingWizard();
    try {
      const normalized = path.replace(/[\\/]+$/, "");
      let target = (state.boot!.projects ?? []).find((project) => project.workspace && project.workspace.replace(/[\\/]+$/, "") === normalized);
      if (target) {
        if (!target.active) await changeProject("/api/projects/active", "PUT", { id: target.id });
      } else {
        const name = path.split(/[\\/]/).filter(Boolean).at(-1) || "Project";
        target = await changeProject<Project>("/api/projects", "POST", { name: name.slice(0, 80), workspace: path });
      }
      const project = activeProject();
      if (!target?.workspace || !project || project.id !== target.id || project.workspace !== target.workspace) {
        throw new Error("Could not open the selected folder.");
      }
      onboardingUi.status = `${projectLabel(project)} ready.`;
    } catch (error) {
      onboardingUi.error = (error as Error).message;
      onboardingUi.status = "";
    } finally {
      onboardingUi.pending = false;
      if (onboardingUi.wizardOpen) renderOnboardingWizard();
    }
  }

  async function runOnboardingProviderTest(profile: ProviderProfile) {
    const controller = new AbortController();
    onboardingUi.testController?.abort();
    onboardingUi.testController = controller;
    for (const [id, result] of onboardingUi.testResults) {
      if (result.state === "loading") onboardingUi.testResults.delete(id);
    }
    onboardingUi.testResults.set(profile.id, { state: "loading", text: "Testing connection…" });
    onboardingUi.status = "Testing connection…";
    onboardingUi.error = "";
    renderOnboardingWizard();
    const result = await testProviderConnection(profile, controller.signal);
    if (controller.signal.aborted || !onboardingUi.wizardOpen) return;
    onboardingUi.testResults.set(profile.id, result);
    if (onboardingUi.step !== 1) return;
    onboardingUi.status = result.state === "active" ? result.text : "";
    onboardingUi.error = result.state === "active" ? "" : result.text;
    renderOnboardingWizard();
    if (document.activeElement === $("onboarding").querySelector(".onboarding-dialog")) {
      $<HTMLElement | null>("onboarding-test-" + profile.id)?.focus({ preventScroll: true });
    }
  }

  function openOnboardingProviderDialog(profile?: ProviderProfile) {
    if (!state.boot?.native || onboardingUi.pending) return;
    if (!onboardingUi.wizardOpen) return providerDialog(profile, { testOnSave: true });
    providerDialog(profile, {
      onSaved(savedProfile) {
        if (!onboardingUi.wizardOpen) return;
        onboardingUi.modelDraft = { provider: savedProfile.id, model: savedProfile.models?.[0] };
        void runOnboardingProviderTest(savedProfile);
        $("dialog").addEventListener("close", () => $<HTMLElement | null>("onboarding-default-provider")?.focus(), { once: true });
      },
    });
  }

  async function saveOnboardingDefault() {
    if (onboardingUi.pending) return false;
    const provider = $<HTMLSelectElement | null>("onboarding-default-provider")?.value;
    const model = $<HTMLSelectElement | null>("onboarding-default-model")?.value;
    if (!provider || !model) {
      onboardingUi.error = "Choose a provider and model.";
      onboardingStatusLine();
      return false;
    }
    onboardingUi.modelDraft = { provider, model };
    const defaults = state.boot!.preferences.defaults ?? {};
    if (provider === defaults.provider && model === defaults.model) return true;
    onboardingUi.pending = true;
    onboardingUi.status = "Saving default model…";
    onboardingUi.error = "";
    renderOnboardingWizard();
    try {
      await save({ kind: "defaults", provider, model, maxTurns: defaults.maxTurns ?? "" });
      onboardingUi.status = `Default model saved: ${model}.`;
      return true;
    } catch (error) {
      onboardingUi.error = (error as Error).message;
      onboardingUi.status = "";
      return false;
    } finally {
      onboardingUi.pending = false;
      renderOnboardingWizard();
    }
  }

  function renderOnboardingModelStep(body: HTMLElement) {
    body.append(el("h2", "Connect a provider and model"),
      el("p", "Choose from configured providers, test their connection, and save a default model. You can add more providers later in Settings."));
    const list = profiles();
    if (!list.length) {
      const detected = onboardingDetectedSet().has("model");
      body.append(statePanel("empty", detected ? "Configured model detected" : "No provider configured",
        detected ? `Continue with ${state.boot!.defaults.model} or add a provider.`
          : "Add a provider and model IDs. A connection test runs after saving.",
        "Add provider…", () => openOnboardingProviderDialog(),
        { id: "onboarding-no-provider", disabled: !state.boot!.native, disabledTitle: "Available in the desktop app." }));
    } else {
      const defaults = onboardingUi.modelDraft ?? state.boot!.preferences.defaults ?? {};
      const providerValue = defaults.provider && list.some((item) => item.id === defaults.provider) ? defaults.provider : list[0].id;
      const providerField = field<HTMLSelectElement>("Default provider", "onboardingProvider", providerValue, {
        choices: list.map((profile) => [profile.id, profile.label]),
      });
      const providerSelect = providerField.lastElementChild;
      providerSelect.id = "onboarding-default-provider";
      providerSelect.disabled = onboardingUi.pending;
      const modelField = field<HTMLSelectElement>("Default model", "onboardingModel", defaults.model ?? "", {
        choices: modelOptions(providerValue),
      });
      const modelSelect = modelField.lastElementChild;
      modelSelect.id = "onboarding-default-model";
      modelSelect.disabled = onboardingUi.pending;
      choices(modelSelect, modelOptions(providerSelect.value), defaults.model ?? modelOptions(providerSelect.value)[0]?.[0] ?? "");
      modelSelect.onchange = () => {
        onboardingUi.modelDraft = { provider: providerSelect.value, model: modelSelect.value };
      };
      providerSelect.onchange = () => {
        choices(modelSelect, modelOptions(providerSelect.value));
        (modelSelect.onchange as () => void)();
      };
      const defaultsRow = el("div", undefined, "onboarding-defaults");
      defaultsRow.append(providerField, modelField);
      body.append(defaultsRow);
      const actions = el("div", undefined, "onboarding-inline-actions");
      const saveDefault = button("Save default model", () => void saveOnboardingDefault(), "primary");
      saveDefault.id = "onboarding-save-default";
      saveDefault.disabled = onboardingUi.pending;
      const addProvider = button("Add provider…", () => openOnboardingProviderDialog());
      addProvider.id = "onboarding-add-provider";
      addProvider.disabled = onboardingUi.pending || !state.boot!.native;
      if (!state.boot!.native) {
        addProvider.title = "Available in the desktop app.";
        addProvider.setAttribute("aria-description", addProvider.title);
      }
      actions.append(saveDefault, addProvider);
      body.append(actions);

      for (const profile of list) {
        const card = el("div", undefined, "onboarding-provider");
        card.dataset.onboardingProvider = profile.id;
        const result = onboardingUi.testResults.get(profile.id);
        const header = el("header");
        header.append(el("strong", profile.label));
        if (result) header.append(statusChip(result.state === "loading" ? "needs-setup" : result.state, undefined,
          result.state === "loading" ? "Testing…" : result.state === "active" ? "Connected" : result.state === "unavailable" ? "Unavailable" : "Failed"));
        card.append(header);
        card.append(el("small", profile.baseUrl || "No base URL configured."));
        card.append(el("small", profile.models?.length ? profile.models.join(", ") : "No models listed."));
        const row = el("div", undefined, "onboarding-inline-actions");
        const test = button("Test connection", () => void runOnboardingProviderTest(profile));
        test.id = "onboarding-test-" + profile.id;
        test.dataset.onboardingTest = profile.id;
        test.disabled = onboardingUi.pending || result?.state === "loading";
        const edit = button("Edit", () => openOnboardingProviderDialog(profile));
        edit.disabled = onboardingUi.pending || !state.boot!.native || result?.state === "loading";
        if (!state.boot!.native) edit.title = "Available in the desktop app.";
        row.append(test, edit);
        card.append(row);
        const status = el("p", undefined, "provider-refresh-status");
        status.setAttribute("role", "status");
        if (result) {
          status.textContent = result.text;
          status.dataset.state = result.state;
        }
        card.append(status);
        body.append(card);
      }
    }
    body.append(el("p", state.boot!.keyStorage
      ? "API keys are stored in your system keyring."
      : "The system keyring is unavailable. API keys cannot be stored securely until it is unlocked.", "onboarding-note"));
  }

  function toggleOnboardingTrust(checkbox: HTMLInputElement) {
    const trust = state.boot!.trust;
    const path = trust?.workspace;
    const trusted = checkbox.checked;
    checkbox.checked = Boolean(trust?.trusted);
    const project = activeProject();
    if (!path || onboardingUi.pending || !project?.workspace || isScratchProject(project)) return;
    modal(trusted ? "Trust this folder and its subfolders?" : "Revoke folder trust?",
      trusted ? "Trust folder" : "Revoke trust", async () => {
        if (activeProject()?.id !== project.id || state.boot!.trust?.workspace !== path) {
          throw new Error("The project changed. Review the current folder.");
        }
        await request("/api/trust", "PATCH", { path, trusted, ...(trusted ? { confirm: true } : {}) });
        await reloadBoot();
        onboardingUi.fullAccessConfirmed = false;
        onboardingUi.error = "";
        onboardingUi.status = state.boot!.trust?.trusted === trusted
          ? (trusted ? "Project trusted. Changes apply from the next run." : "Project trust revoked.")
          : "Trust is managed by a parent folder or the environment.";
        renderOnboardingWizard();
        $("dialog").addEventListener("close", () => $<HTMLElement | null>("onboarding-trust")?.focus(), { once: true });
      }, [el("strong", path)], trusted
        ? "Project hooks, MCP servers, skills, provider routing and security overrides can run in this folder and its subfolders."
        : "This change also affects projects that inherit trust from this folder.");
  }

  function renderOnboardingTrustStep(body: HTMLElement) {
    body.append(el("h2", "Trust and permissions"),
      el("p", "Review what this project can run and choose the default permission level for new chats."));
    const trust = state.boot!.trust ?? null;
    const trustBox = el("div", undefined, "onboarding-provider");
    const trustHead = el("header");
    trustHead.append(el("strong", "Project trust"));
    if (trust) trustHead.append(statusChip(trust.trusted ? "active" : "needs-trust", trust.trusted ? undefined : "untrusted",
      trust.trusted ? "Trusted" : "Not trusted"));
    trustBox.append(trustHead);
    trustBox.append(el("p", trust ? trustDescription(trust) : "Project trust is unavailable for this project."));
    trustBox.append(el("p", "Trusting a folder enables project hooks, provider routing, security policy, and project skills. Changes apply from the next run."));
    const project = activeProject();
    const scratch = isScratchProject(project);
    const path = project?.workspace && trust?.workspace;
    if (path) trustBox.append(el("strong", path));
    const lockTrust = scratch || !path || trust.environment || trust.source === "parent" || (trust.trusted && !trust.canRevoke);
    const checkLabel = el("label", undefined, "onboarding-check");
    const trustCheck = el("input");
    trustCheck.type = "checkbox";
    trustCheck.id = "onboarding-trust";
    trustCheck.name = "onboardingTrust";
    trustCheck.checked = Boolean(trust?.trusted);
    trustCheck.disabled = onboardingUi.pending || lockTrust;
    trustCheck.onchange = () => void toggleOnboardingTrust(trustCheck);
    let trustLabel = "I trust this folder and its subfolders to run project code.";
    if (scratch) trustLabel = "Trust cannot be changed for the temporary Scratchpad.";
    else if (lockTrust && trust?.trusted) {
      trustLabel = trust.environment ? "Trusted by the launcher or environment. This cannot be revoked here." : "Trust is inherited from a parent folder.";
    }
    checkLabel.append(trustCheck, el("span", trustLabel));
    trustBox.append(checkLabel);
    if (!path) trustBox.append(el("small", "Select a project folder to configure trust."));
    body.append(trustBox);

    const permBox = el("div", undefined, "onboarding-provider");
    const permHead = el("header");
    permHead.append(el("strong", "Default permissions for new chats"));
    const draft = onboardingPermissionPreset();
    permHead.append(statusChip("active", undefined, "Saved: " + (permissionPresets.find(([id]) => id === defaultPermissionPreset())?.[1] ?? defaultPermissionPreset())));
    permBox.append(permHead);
    const presets = el("div", undefined, "onboarding-presets");
    for (const [id, label, , description] of permissionPresets) {
      const option = el("label", undefined, "onboarding-preset");
      const radio = el("input");
      radio.type = "radio";
      radio.id = "onboarding-permission-" + id;
      radio.name = "onboardingPermission";
      radio.value = id;
      radio.checked = draft === id;
      radio.disabled = onboardingUi.pending || !state.boot!.native;
      radio.onchange = () => {
        onboardingUi.permissionDraft = id;
        onboardingUi.fullAccessConfirmed = false;
        onboardingUi.error = "";
        renderOnboardingWizard();
      };
      const copy = el("span");
      copy.append(el("strong", label), el("small", description));
      option.append(radio, copy);
      presets.append(option);
    }
    permBox.append(presets);
    if (permissionShell(draft) === "off") {
      permBox.append(el("p", "This preset disables shell isolation and routine approval prompts for new chats across all runtimes.", "onboarding-danger"));
      const confirmLabel = el("label", undefined, "onboarding-check");
      const confirm = el("input");
      confirm.type = "checkbox";
      confirm.id = "onboarding-full-access-confirm";
      confirm.checked = onboardingUi.fullAccessConfirmed;
      confirm.disabled = onboardingUi.pending;
      confirm.onchange = () => { onboardingUi.fullAccessConfirmed = confirm.checked; if (onboardingUi.wizardOpen) renderOnboardingWizard(); };
      confirmLabel.append(confirm, el("span", "I understand and confirm Full Access as the default for new chats."));
      permBox.append(confirmLabel);
    }
    body.append(permBox);
    body.append(el("p", state.boot!.keyStorage
      ? "System keyring available: provider credentials can be stored securely."
      : "System keyring unavailable: provider credentials cannot be saved securely until it is unlocked.", "onboarding-note"));
  }

  async function skipOnboarding() {
    if (onboardingUi.pending) return;
    onboardingUi.pending = true;
    onboardingUi.error = "";
    onboardingUi.status = "Skipping setup…";
    renderOnboardingWizard();
    try {
      await syncOnboarding({ dismissed: true });
      onboardingUi.pending = false;
      onboardingUi.status = "";
      closeOnboardingWizard();
      renderChatEmptyState();
      notice("Setup skipped. Continue anytime in Settings → About → Getting started.", "info");
    } catch (error) {
      onboardingUi.pending = false;
      closeOnboardingWizard();
      notice(`Could not save your setup preference. Setup may open again on restart. ${(error as Error).message}`);
    }
  }

  async function finishOnboarding() {
    if (onboardingUi.pending) return;
    onboardingUi.pending = true;
    onboardingUi.error = "";
    onboardingUi.status = "Finishing setup…";
    renderOnboardingWizard();
    try {
      const project = activeProject();
      if (!project) throw new Error("Choose a project or the Scratchpad to continue.");
      if (!hasConfiguredModel()) throw new Error("Add a provider and model to continue, or skip setup for now.");
      const preset = onboardingPermissionPreset();
      const savedPreset = defaultPermissionPreset();
      const full = permissionShell(preset) === "off";
      if (full && !onboardingUi.fullAccessConfirmed) {
        throw new Error("Confirm Full Access before saving it as the default.");
      }
      const permissionsDetected = onboardingDetectedSet().has("permissions");
      if (state.boot!.native && (preset !== savedPreset || !permissionsDetected)) {
        await request("/api/preferences", "PUT", {
          kind: "permissionPreset", preset, ...(full ? { confirmFullAccess: true } : {}),
        });
        if (state.boot!.preferences?.defaults) state.boot!.preferences.defaults.permissionPreset = preset;
      }
      const addSteps = ["model"];
      if (project.workspace && !isScratchProject(project)) {
        addSteps.unshift("project");
        if (state.boot!.trust?.trusted) addSteps.push("trust");
      }
      if (state.boot!.native || permissionsDetected) addSteps.push("permissions");
      await syncOnboarding({ addSteps, completed: true, dismissed: false });
      onboardingUi.pending = false;
      onboardingUi.status = "";
      closeOnboardingWizard();
      renderChatEmptyState();
      notice("Setup complete. View your checklist in Settings → About.", "success");
      void reloadBoot().catch((error: Error) => notice(error.message));
    } catch (error) {
      onboardingUi.pending = false;
      onboardingUi.error = (error as Error).message;
      onboardingUi.status = "";
      if (onboardingUi.wizardOpen) renderOnboardingWizard();
    }
  }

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
    openOnboardingWizard({ start: firstIncompleteWizardStep(), opener: $<HTMLElement>("onboarding-checklist-open") });
  };
  $("empty-setup-model").onclick = $("composer-setup-model").onclick = () => openOnboardingProviderDialog();
  $("empty-start-chat").onclick = () => {
    show("chat");
    focusComposer();
  };
  $("empty-open-project").onclick = event => {
    event.stopPropagation();
    $("breadcrumb-project").click();
  };
  $("onboarding-skip").onclick = () => void skipOnboarding();
  $("onboarding-back").onclick = () => {
    if (onboardingUi.pending) return;
    onboardingUi.fullAccessConfirmed = false;
    onboardingUi.step = Math.max(0, onboardingUi.step - 1);
    onboardingUi.error = "";
    onboardingUi.status = "";
    renderOnboardingWizard();
    focusOnboardingStep();
  };
  $("onboarding-next").onclick = async () => {
    if (onboardingUi.pending) return;
    if (onboardingUi.step === 1 && profiles().length && !(await saveOnboardingDefault())) return;
    if (onboardingUi.step < 2) {
      onboardingUi.error = "";
      onboardingUi.status = "";
      onboardingUi.step += 1;
      renderOnboardingWizard();
      focusOnboardingStep();
      return;
    }
    await finishOnboarding();
  };
  // A single native close request can reach both a nested dialog and its parent.
  // The setup dialogs handle their own Escape key and keep Tab inside the step.
  for (const dialog of [$("onboarding"), $("onboarding-checklist")]) {
    dialog.addEventListener("keydown", event => {
      if (event.defaultPrevented || event.isComposing || $<HTMLDialogElement>("dialog").open) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (dialog === $("onboarding")) void skipOnboarding();
        else closeOnboardingChecklist();
      } else if (event.key === "Tab") {
        const controls = [...dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>("button:enabled, input:enabled, select:enabled")]
          .filter(control => control.getClientRects().length && (control.type !== "radio" || (control as HTMLInputElement).checked));
        const first = controls[0];
        const last = controls.at(-1);
        const current = document.activeElement as typeof first | null;
        if (!first || (event.shiftKey ? current === first || !controls.includes(current!) : current === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    });
  }

  return {
    onboardingUi, onboardingState, onboardingDetectedSet, syncOnboarding,
    renderChatEmptyState, renderOnboardingSurface, openOnboardingWizard,
  };
}
