import type { ProjectTrustState } from "../config/trust.js";
import type { ApiRequest } from "./api-client.js";
import type { PermissionPreset, ShellMode } from "./permissions.js";
import type {
  ButtonFn, ChoiceOption, DomQuery, ElFn, FieldFn, IconFn, ModalFn, NoticeFn, ProviderProfile, StatePanelFn,
} from "./renderer-types.js";
import type { OnboardingProgress, OnboardingState } from "./ui-state.js";
import { mountOnboardingChecklist } from "./onboarding-checklist.js";
import { mountOnboardingModelStep } from "./onboarding-model-step.js";
import type { RequestDock } from "./request-dock-state.js";
import { mountSetupDock } from "./setup-dock-ui.js";

export interface Project {
  id: string;
  name: string;
  /** Null when no folder was chosen. */
  workspace: string | null;
  active?: boolean;
  /** The launcher's temporary workspace. */
  scratch?: boolean;
}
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

export interface ConnectionTest { state: "active" | "error" | "unavailable"; text: string }
export interface OnboardingStepMeta { id: string; label?: string; title: string; text: string }
export interface OnboardingUi {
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

export interface OnboardingDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  field: FieldFn;
  modal: ModalFn;
  statePanel: StatePanelFn;
  statusChip: (status: string, reason?: string, label?: string) => HTMLElement;
  request: ApiRequest;
  notice: NoticeFn;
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
  modelOptions: (provider: string) => readonly ChoiceOption[];
  choices: (select: HTMLSelectElement, values: readonly ChoiceOption[], preferred?: string) => void;
  save: (update: ModelDefaults & { kind: "defaults" }) => Promise<unknown>;
  permissionPresets: readonly (readonly [id: PermissionPreset, label: string, symbol: string, description: string])[];
  defaultPermissionPreset: () => PermissionPreset;
  permissionShell: (preset: PermissionPreset) => ShellMode | undefined;
  trustDescription: (trust: ProjectTrustState) => string;
  readonly routeReady: boolean;
  /** Pending while a permission change is saved. */
  readonly permissionSave?: Promise<unknown>;
  /** Whether the selected runtime is ready (installed/signed in), or null while unknown. */
  runtimeReady?: () => boolean | null;
  /** Current chat's request dock, for syncing setup state. */
  currentDock?: () => RequestDock | null;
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

  const modelStep = mountOnboardingModelStep({ $, el, button, field, statePanel, statusChip, state, profiles, providerDialog,
    testProviderConnection, modelOptions, choices, save, onboardingUi, onboardingDetectedSet, renderOnboardingWizard, onboardingStatusLine });
  const { openOnboardingProviderDialog, saveOnboardingDefault, renderOnboardingModelStep } = modelStep;
  const checklist = mountOnboardingChecklist({ $, el, notice, state, onboardingUi, onboardingState, onboardingSteps, onboardingStepDone,
    onboardingDetectedSet, syncOnboarding, canOpenSetup, restoreSetupFocus,
    reopenWizard: opener => openOnboardingWizard({ start: firstIncompleteWizardStep(), opener }) });
  const { openOnboardingChecklist, closeOnboardingChecklist, renderOnboardingChecklist } = checklist;
  const setupDock = mountSetupDock({
    $, el, button,
    onContinue: () => openOnboardingWizard({ start: firstIncompleteWizardStep() }),
    onChecklist: () => openOnboardingChecklist(),
    currentDock: deps.currentDock,
  });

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
    const skipped = Boolean(onboarding && onboarding.dismissed === true && !onboarding.completedAt && !state.boot.onboardingProgress?.complete && done < total);
    setupDock.render({
      visible: skipped,
      done,
      total,
      disabled: !deps.routeReady || navigationLocked() || Boolean(deps.permissionSave),
      setup: {
        projectId: activeProject()?.id ?? null,
        usesProviders: providerRuntime(),
        hasModel: hasConfiguredModel(),
        runtimeReady: deps.runtimeReady ? deps.runtimeReady() : null,
        onboarding,
      },
    });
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
