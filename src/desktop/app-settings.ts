import { $, button, choices, copyText, el, field, icon, statePanel } from "./app-dom.js";
import { mountAppearanceDrawer, type WallpaperSnapshot } from "./appearance-drawer-ui.js";
import { mountAppearance } from "./appearance.js";
import { desktopModelName } from "../llm/model-names.js";
import { SETTINGS_RAIL_VIEWS } from "./settings-rail-ui.js";
import { mountSettings } from "./settings-ui.js";
import { displayText } from "./threads-ui.js";
import type { AppContext } from "./app-types.js";
import type { AgentSettings, AUTONOMY_RANGES, ProjectContext } from "../runtime/settings.js";
import type { EnforcementReport } from "../sandbox/contract.js";
import type { BootPayload, HttpMethod, NextRunResult, PermissionPreset, ShellMode } from "./renderer-types.js";
import type { SettingsAttentionItem, SettingsEntity, SettingsSummaryCard } from "./settings-ui.js";
import type { WallpaperState } from "./wallpaper.js";

// The settings pages: the wallpaper, the runtime settings of the server, the appearance, the run
// defaults and the forms that save them.

// ---- API payloads ---------------------------------------------------------------

/** `GET /api/runtime/settings`. */
interface RuntimeSettings extends NextRunResult {
  agent: AgentSettings;
  project: ProjectContext;
  autonomyRanges: typeof AUTONOMY_RANGES;
  core: { version: string | number; text: string };
  projectWorkspace: string | null;
  sandbox: SandboxSettings;
}
interface SandboxSettings {
  customSandbox?: ShellMode;
  /** Shell mode saved by an earlier desktop version, or empty. */
  desktopMode?: string;
  permissionPreset?: PermissionPreset;
  effectiveMode: ShellMode;
  effectiveNetwork: string;
  permissionMode: string;
  /** Only after an isolation test. */
  diagnostic: { status: string; detail: string } | null;
  enforcement: EnforcementReport;
  httpMcpEnforcement: EnforcementReport | null;
}

export const modeOptions: [value: string, label: string][] = [["default", "Default approvals"], ["plan", "Plan only"], ["accept-edits", "Accept edits"], ["bypass", "Bypass approvals"]];

type SettingsUi = ReturnType<typeof mountSettings>;
type SavedForm = ReturnType<SettingsUi["autosave"]>;

type SettingsDeps = Pick<AppContext,
  "state" | "request" | "notice" | "modal" | "activeProject" | "settingsBusy" | "navigation" | "models" | "chat" | "boot" | "runtimePicker" |
  "permissions" | "hub" | "dictation" | "mcp">;

export function mountAppSettings(deps: SettingsDeps) {
  const { state, request, notice, modal, activeProject, settingsBusy } = deps;

  // ---- Wallpaper ------------------------------------------------------------------

  let wallpaperUrl: string | null | undefined, wallpaperVersion: string | undefined;
  let wallpaperSnapshot: WallpaperSnapshot = { enabled: false, dim: 0, blur: 0, version: null };
  function syncWallpaperSnapshot() {
    wallpaperSnapshot = {
      enabled: $("wallpaper-enabled").checked,
      dim: $("wallpaper-dim").valueAsNumber || 0,
      blur: $("wallpaper-blur").valueAsNumber || 0,
      version: wallpaperVersion ?? null,
    };
  }
  function previewWallpaper() {
    const chat = $("chat");
    chat.classList.toggle("has-wallpaper", Boolean(wallpaperUrl && $("wallpaper-enabled").checked));
    for (const key of ["dim", "blur"]) {
      const slider = $<HTMLInputElement>("wallpaper-" + key);
      const value = slider.value + (key === "dim" ? "%" : "px");
      slider.nextElementSibling!.textContent = value;
      chat.style.setProperty("--wallpaper-" + key, value);
      $("wallpaper-preview").style.setProperty("--wallpaper-" + key, value);
    }
  }
  async function wallpaper(method: HttpMethod, data?: object): Promise<boolean> {
    const controls = $("wallpaper-controls");
    const status = $("wallpaper-status");
    controls.disabled = true;
    status.textContent = "";
    try {
      const { wallpaper: item } = await request<{ wallpaper: WallpaperState | null }>("/api/wallpaper", method, data);
      if (!item || !wallpaperUrl || item.version !== wallpaperVersion) {
        const image = item && await request("/api/wallpaper/image?v=" + encodeURIComponent(item.version), "GET", undefined, true);
        if (wallpaperUrl) URL.revokeObjectURL(wallpaperUrl);
        wallpaperUrl = image && URL.createObjectURL(await image.blob());
        wallpaperVersion = item?.version;
        document.documentElement.style.setProperty("--wallpaper", wallpaperUrl ? 'url("' + wallpaperUrl + '")' : "none");
      }
      $("wallpaper-options").hidden = !item;
      $("wallpaper-enabled").checked = Boolean(item?.enabled);
      $("wallpaper-dim").value = String(item?.dim ?? 0);
      $("wallpaper-blur").value = String(item?.blur ?? 0);
      previewWallpaper();
      syncWallpaperSnapshot();
      if (method === "PUT" || method === "DELETE") appearanceDrawer?.invalidate();
      return true;
    } catch (error) {
      status.textContent = (error as Error).message;
      return false;
    } finally {
      controls.disabled = false;
    }
  }
  $("wallpaper-import").onclick = () => $("wallpaper-file").click();
  $("wallpaper-file").onchange = async event => {
    const file = (event.target as HTMLInputElement).files![0];
    (event.target as HTMLInputElement).value = "";
    if (!file) return;
    if (file.size > 16 * 1024 * 1024) {
      $("wallpaper-status").textContent = "Choose a file up to 16 MiB.";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => void wallpaper("PUT", { input: reader.result });
    reader.onerror = () => { $("wallpaper-status").textContent = "Could not read the file."; };
    if (/\.(json|css)$/i.test(file.name)) reader.readAsText(file);
    else reader.readAsDataURL(file);
  };
  $("wallpaper-remove").onclick = () => void wallpaper("DELETE");
  for (const key of ["enabled", "dim", "blur"]) {
    const control = $<HTMLInputElement>("wallpaper-" + key);
    control.oninput = () => {
      appearanceDrawer?.beforeEdit();
      previewWallpaper();
      syncWallpaperSnapshot();
      appearanceDrawer?.afterEdit();
    };
    control.onchange = () => {
      appearanceDrawer?.beforeEdit();
      syncWallpaperSnapshot();
      appearanceDrawer?.afterEdit();
      void wallpaper("PATCH", { [key]: key === "enabled" ? control.checked : control.valueAsNumber });
    };
  }

  // ---- Runtime settings -----------------------------------------------------------

  let runtimeSettings: RuntimeSettings | undefined;
  let savingDefaultPermission = false;
  // Settings forms with their own Save button, and project drafts kept while another project is open.
  const manualForms = new Map<string, ReturnType<typeof settingsUi.manual>>();
  const projectDrafts = new Map<string | undefined, ProjectContext>();
  let projectFormOwner: string | undefined;
  const projectContextFields = () => {
    const { instructions, loadInstructionFiles } = $("project-behavior").elements;
    return { instructions: instructions.value, loadInstructionFiles: loadInstructionFiles.checked };
  };

  function syncDefaultPermission() {
    const select = $("default-permission-preset");
    select.value = deps.permissions.defaultPermissionPreset();
    select.disabled = !state.boot?.native || !runtimeSettings || settingsBusy() || savingDefaultPermission;
    deps.runtimePicker.describeDisabled(select, !state.boot?.native ? "Available in the desktop app." : !runtimeSettings ? "Loading security settings."
      : savingDefaultPermission ? "Saving permissions…" : "Wait for the current operation to finish.");
  }

  function runtimeSettingsPath(probe = false) {
    const params = new URLSearchParams();
    if (activeProject()?.id) params.set("projectId", activeProject()!.id);
    if (probe) params.set("probe", "true");
    return `/api/runtime/settings?${params}`;
  }

  function describeAgentSettings() {
    const autonomy = Number($("autonomy").value);
    const range = runtimeSettings?.autonomyRanges.find((range) => autonomy <= range.max);
    $("autonomy-value").textContent = range ? `${autonomy} · ${range.label}` : String(autonomy);
    $("autonomy-description").textContent = range?.description ?? "";
    const mode = $("prompt-settings").elements.promptMode.value;
    $("custom-instructions").hidden = mode === "standard";
    $("workflow-instructions").hidden = mode !== "advanced";
  }

  function describeSandboxEnforcement({ enforcement, diagnostic }: Pick<SandboxSettings, "enforcement" | "diagnostic">) {
    if (diagnostic?.status === "blocked") return `Isolation test blocked. ${diagnostic.detail}`;
    switch (enforcement.status) {
      case "full":
        return diagnostic?.status === "available"
          ? "Full enforcement verified for the saved settings."
          : "Bubblewrap is required. Test the saved settings to verify isolation.";
      case "partial":
        return `Partial enforcement. ${enforcement.limitations.join(" ")}`;
      case "unavailable":
        return `Enforcement unavailable. ${enforcement.limitations.join(" ")}`;
    }
  }

  /** Bind the project form to another project. A draft belongs to the project it was written for. */
  function claimProjectForm(project: string | undefined) {
    if (projectFormOwner === project) return false;
    if (projectFormOwner && settingsUi.locked("project-behavior")) projectDrafts.set(projectFormOwner, projectContextFields());
    projectFormOwner = project;
    settingsUi.setState("project-behavior", "saved");
    return true;
  }

  // Runtime settings describe one project. Drop them when the selection changes, so
  // nothing can restore or save the previous project's values in the new one.
  function syncRuntimeProject() {
    if (!claimProjectForm(activeProject()?.id)) return;
    runtimeSettings = undefined;
    for (const id of ["agent-settings", "prompt-settings", "project-behavior"]) $(id).querySelector("fieldset")!.disabled = true;
    $("project-behavior").reset();
    $("runtime-project-folder").textContent = "";
    manualForms.get("project-behavior")?.rebase();
    syncDefaultPermission();
    // Opening Settings loads them otherwise.
    if (state.view === "settings") void loadRuntimeSettings().catch((error) => notice(error.message));
  }

  /** `data` must describe the active project. */
  function renderRuntimeSettings(data: RuntimeSettings) {
    runtimeSettings = data;
    const project = activeProject()?.id;
    claimProjectForm(project);
    for (const [form, values] of [
      [$("agent-settings"), data.agent], [$("prompt-settings"), data.agent],
      [$("project-behavior"), data.project],
    ] as Array<[form: HTMLFormElement, values: object]>) {
      form.querySelector("fieldset")!.disabled = form.id === "project-behavior" && !data.projectWorkspace;
      // Fields with unsaved edits keep them until they are saved or discarded.
      if (settingsUi.locked(form.id)) continue;
      for (const [name, value] of Object.entries(values) as Array<[string, unknown]>) {
        const field = form.elements.namedItem(name) as HTMLInputElement | null;
        if (!field) continue;
        if (field.type === "checkbox") field.checked = value as boolean;
        else field.value = Array.isArray(value) ? value.join("\n") : value as string;
      }
      manualForms.get(form.id)?.rebase();
    }
    if (projectDrafts.has(project)) {
      const draft = projectDrafts.get(project)!;
      projectDrafts.delete(project);
      const { instructions, loadInstructionFiles } = $("project-behavior").elements;
      instructions.value = draft.instructions;
      loadInstructionFiles.checked = draft.loadInstructionFiles;
      manualForms.get("project-behavior")!.sync();
    }
    $("core-prompt-version").textContent = `Protected core prompt v${data.core.version}`;
    $("core-prompt").textContent = data.core.text;
    $("runtime-project-folder").textContent = data.projectWorkspace ?? "Choose a project folder to save project behavior.";
    const prevCustom = state.boot?.defaults?.customSandbox;
    if (data.sandbox.customSandbox && state.boot?.defaults) state.boot.defaults.customSandbox = data.sandbox.customSandbox;
    if ((data.sandbox.permissionPreset && data.sandbox.permissionPreset !== deps.permissions.defaultPermissionPreset()) ||
        (data.sandbox.customSandbox && data.sandbox.customSandbox !== prevCustom)) {
      if (data.sandbox.permissionPreset) state.boot!.preferences.defaults.permissionPreset = data.sandbox.permissionPreset;
      deps.permissions.renderPermission();
    }
    syncDefaultPermission();
    const { effectiveMode, effectiveNetwork, permissionMode, httpMcpEnforcement } = data.sandbox;
    const isolation = { "workspace-write": "Workspace write", "read-only": "Read-only workspace", off: "Host execution" };
    const approval = modeOptions.find(([value]) => value === permissionMode)?.[1] ?? permissionMode;
    $("runtime-sandbox-summary").textContent = `Saved policy · ${isolation[effectiveMode]} · ${effectiveNetwork === "host" ? "Host shell network" : "Shell network blocked"} · ${approval}`;
    $("sandbox-mcp-status").textContent = httpMcpEnforcement
      ? `Configured MCP integrations are allowed. HTTP MCP enforcement is ${httpMcpEnforcement.status}. HTTP servers use the app’s network access outside the shell sandbox.`
      : "Configured MCP integrations are blocked by the saved policy.";
    $("legacy-sandbox-policy").hidden = !data.sandbox.desktopMode;
    $("sandbox-diagnostic").textContent = describeSandboxEnforcement(data.sandbox);
    describeAgentSettings();
    settingsUi.refresh();
  }

  // Several forms save into these settings, and every answer describes all of them.
  // Writes therefore run one after another (the server refuses overlapping ones),
  // and a load only counts when no write or newer load started after it.
  let runtimeWrites: Promise<unknown> = Promise.resolve();
  let runtimeRevision = 0;
  let runtimeLoad = 0;
  async function loadRuntimeSettings() {
    const projectId = activeProject()?.id;
    const load = ++runtimeLoad;
    const current = () => load === runtimeLoad && projectId === activeProject()?.id;
    for (;;) {
      let writes;
      do { writes = runtimeWrites; await writes; } while (writes !== runtimeWrites);
      if (!current()) return;
      const revision = runtimeRevision;
      const data = await request<RuntimeSettings>(runtimeSettingsPath());
      if (!current()) return;
      if (revision === runtimeRevision) return renderRuntimeSettings(data);
    }
  }

  async function saveRuntimeSettings(field: string, values: object, { quiet = false }: { quiet?: boolean } = {}) {
    const projectId = activeProject()?.id;
    const path = runtimeSettingsPath();
    runtimeRevision++;
    const write = runtimeWrites.then(() => request<RuntimeSettings>(path, "PATCH", { [field]: values }));
    runtimeWrites = write.catch(() => {});
    const data = await write;
    if (projectId === activeProject()?.id) renderRuntimeSettings(data);
    // The answer describes another project, but agent settings are shared between them.
    else if (runtimeSettings) await loadRuntimeSettings().catch((error) => notice(error.message));
    if (!quiet) deps.chat.savedNotice("Settings saved.", data);
  }

  // ---- Pages ----------------------------------------------------------------------

  let renderAppearance: ReturnType<typeof mountAppearance>;
  let appearanceDrawer: ReturnType<typeof mountAppearanceDrawer> | undefined;
  let settingsUi: SettingsUi;
  let settingsAnchor: { section: string; anchor?: string } | null | undefined;

  function renderBackground(prefs: Partial<NonNullable<BootPayload["background"]>> = {}) {
    if (settingsUi.locked("background-settings")) return;
    const { keepRunning, startAtLogin } = $("background-settings").elements;
    keepRunning.checked = !!prefs.keepRunning;
    keepRunning.disabled = !prefs.trayAvailable;
    $("tray-hint").textContent = prefs.trayAvailable
      ? "Runs can continue after you close the window. Choose Quit from the tray to stop Code Penguin."
      : "Keeping Code Penguin open requires a system tray icon.";
    startAtLogin.checked = !!prefs.startAtLogin;
    startAtLogin.disabled = !prefs.startAtLoginAvailable;
    $("login-hint").hidden = !startAtLogin.disabled;
  }

  function selectSettings(section: string, anchor?: string | null, options?: { restoring?: boolean }) {
    if (!options?.restoring && SETTINGS_RAIL_VIEWS.has(state.view) && state.view !== "settings") {
      deps.navigation.show("settings");
    }
    const target = settingsUi.resolve(section, anchor as string | undefined);
    settingsAnchor = target.anchor ? target : null;
    settingsUi.select(target.section, target.anchor, options);
  }

  /** Until this ran, `renderAppearance` and `settingsUi` are unset. */
  function mountPages() {
    renderAppearance = mountAppearance({ $, state, request,
      onState: (value, id = "appearance", retry) => settingsUi.setState(id, value, retry),
      onBeforeEdit: () => appearanceDrawer?.beforeEdit(),
      onAfterEdit: () => appearanceDrawer?.afterEdit(),
      onInvalidate: () => appearanceDrawer?.invalidate(),
      ui: { el, button, icon, statePanel, modal, field, notice, copy: copyText, menu: (...args) => settingsUi.openPopover(...args),
        action: (...args) => settingsUi.action(...args), linkActions: id => settingsUi.linkActions(id) } });
    appearanceDrawer = mountAppearanceDrawer({
      $,
      readLook: () => renderAppearance.currentLook(),
      readSlots: () => renderAppearance.themes.slots(),
      readWallpaper: () => wallpaperSnapshot,
      restoreLook: look => renderAppearance.restoreLook(look),
      restoreSlots: slots => renderAppearance.themes.restoreSlots(slots),
      restoreWallpaper: target => wallpaper("PATCH", { enabled: target.enabled, dim: target.dim, blur: target.blur }),
      announce: message => renderAppearance.announce(message),
    });
    settingsUi = mountSettings({ $, show: deps.navigation.show, button, el, icon, notice, copy: copyText, navigate: selectSettings,
      onNavigate: (push, restoring) => {
        const currentSection = deps.navigation.selectedSection()?.dataset.settings;
        appearanceDrawer?.syncSection(currentSection);
        if (settingsAnchor?.section !== currentSection) settingsAnchor = null;
        if (["catalog", "models"].includes(currentSection!)) deps.hub.catalogUi.open();
        if (currentSection === "voice") void deps.dictation.refresh();
        // The tray can appear after the app started, for example at login.
        if (currentSection === "background") {
          void request<BootPayload>("/api/bootstrap").then(data => renderBackground(data.background), () => {});
        }
        if (state.view !== "settings") return;
        if (!restoring) deps.navigation.cancelRouteRestore();
        deps.navigation.updateRoute(push);
      },
      native: () => Boolean(state.boot?.native),
      // Only the configuration file and the profile can be told apart for run defaults.
      origin: id => {
        const key = ({ "models.auto-continue": "autoContinue", "chat-input.enter-to-send": "enterToSend", "chat-input.during-run": "duringRunMode" } as
          Record<string, "autoContinue" | "enterToSend" | "duringRunMode" | undefined>)[id];
        const raw = key && state.boot?.preferences.defaults?.[key];
        return key && raw === undefined && state.boot && String(state.boot.defaults[key]) !== { autoContinue: "0", enterToSend: "true", duringRunMode: "queue" }[key]
          ? "config" : undefined;
      },
      resets: { palette: () => renderAppearance.resetPalette(), paletteChanged: () => renderAppearance.paletteChanged() },
      reveal(section, anchor) {
        if (section === "models") deps.mcp.atelier.reveal(anchor);
        if (section === "interface") renderAppearance.themes.reveal(anchor);
        if (section === "catalog") deps.hub.catalogUi.reveal(anchor);
      },
      entities: settingsEntities,
      facts: settingsFacts,
    });
  }

  // Searchable things that live on settings pages but are not settings themselves.
  function settingsEntities(): SettingsEntity[] {
    if (!state.boot) return [];
    const integrations = deps.hub.integrationKinds.flatMap(({ key, label }) => (deps.hub.integrationGroupFor(key).items ?? []).map(item => ({
      title: item.name ?? item.id, section: label + " · " + (deps.hub.integrationStatusLabel(item.status) || item.status),
      terms: key + " integration", tags: [{ mcp: "mcp", skills: "skill", hooks: "hook", plugins: "plugin" }[key],
        ...(deps.hub.attentionStatuses.includes(item.status) ? ["needs-attention"] : [])],
      run: () => deps.hub.openIntegration(key, item.id),
    })));
    const trust = state.boot.trust && !state.boot.trust.trusted && activeProject()
      ? [{ title: "Review project trust", section: "Project & Trust", terms: "trust", tags: ["needs-attention", "project"], run: () => selectSettings("workspace", "trust") }] : [];
    return [...deps.mcp.atelier.entities(), ...renderAppearance.themes.entities(id => selectSettings("interface", "themes." + id)),
      ...deps.hub.catalogUi.entities((kind, id) => kind === "model" ? selectSettings("models", "quick-setup") : selectSettings("catalog", id)), ...integrations, ...trust];
  }

  function settingsFacts(): { summary: SettingsSummaryCard[]; attention: SettingsAttentionItem[] } {
    if (!state.boot) return { summary: [], attention: [] };
    const { defaults: choice } = state.boot.preferences;
    const profile = deps.models.profiles().find(({ id }) => id === choice?.provider);
    const model = profile && choice.model ? desktopModelName(profile, choice.model) : "";
    const { total, active, attention } = deps.hub.integrationSummary();
    const trust = state.boot.trust;
    const project = activeProject();
    const preset = deps.permissions.permissionPresets.find(([id]) => id === deps.permissions.defaultPermissionPreset())?.[1] ?? "Custom";
    return {
      summary: [
        { key: "models", symbol: model ? deps.runtimePicker.modelFamilyLogo(choice.model!, model, "models") : "models", status: !deps.models.profiles().length ? "attention" : null,
          title: "Default model", value: model || "Not set", note: profile?.label ?? "Add a provider to start" },
        { key: "security", symbol: "shield", title: "Permissions for new chats", value: preset },
        { key: "workspace", symbol: "workspace", status: project && trust ? trust.trusted ? "ready" : "attention" : null,
          title: "Project trust", value: !project ? "No project" : trust?.trusted ? "Trusted" : "Restricted", note: project ? displayText(project.name) : "" },
        { key: "integrations", symbol: "plugin", status: attention.length ? "attention" : active ? "ready" : null,
          title: "Integrations", value: attention.length ? "Needs attention" : active ? "Ready" : total ? "Off" : "Not configured" },
        { key: "interface", symbol: "interface", title: "Theme", value: { system: "System", light: "Light", dark: "Dark" }[state.boot.appearance.theme] ?? state.boot.appearance.theme,
          note: renderAppearance.themes.currentName() ?? "" },
        { key: "agent", symbol: "adjustments", title: "Autonomy", value: $("autonomy-value").textContent || "Loading…" },
      ],
      attention: [
        ...(!deps.models.profiles().length ? [{ key: "models", title: "Add a model provider", note: "Chats need one to run", run: () => selectSettings("models", "providers") }] : []),
        ...(project && trust && !trust.trusted ? [{ key: "workspace", title: "Review project trust", note: "Project settings are restricted", run: () => selectSettings("workspace", "trust") }] : []),
        ...attention.slice(0, 5).map(item => ({ key: item.kind + ":" + item.id, title: item.name, note: deps.hub.integrationStatusLabel(item.status), run: () => deps.hub.openIntegration(item.kind, item.id) })),
      ],
    };
  }

  // ---- Run defaults ---------------------------------------------------------------

  function defaultModelChoices(preferred?: string) {
    const provider = $("default-provider").value;
    $("default-model").disabled = !provider;
    choices($("default-model"), provider ? deps.models.modelOptions(provider) : [["", "Choose a provider first"]], preferred);
  }

  function utilityModelChoices(preferred?: string) {
    const provider = $<HTMLSelectElement>("utility-provider").value;
    const model = $<HTMLSelectElement>("utility-model");
    const autoTitle = $<HTMLInputElement>("utility-auto-title");
    const handoffSummary = $<HTMLInputElement>("utility-handoff-summary");
    model.disabled = !provider;
    autoTitle.disabled = !provider;
    handoffSummary.disabled = !provider;
    choices(model, provider ? deps.models.modelOptions(provider) : [["", "Off (disabled)"]], preferred);
  }

  function renderUtilityModel(draft?: { provider?: string; model?: string; autoTitle?: boolean; handoffSummary?: boolean }) {
    const saved = state.boot!.preferences.defaults?.utilityModel ?? null;
    const values = draft ?? {
      provider: saved?.provider ?? "",
      model: saved?.model ?? "",
      autoTitle: saved?.autoTitle !== false,
      handoffSummary: saved?.handoffSummary !== false,
    };
    const options = [["", "Off (disabled)"], ...deps.models.providerOptions(true).filter(([id]) => Boolean(id))] as Array<[string, string]>;
    choices($<HTMLSelectElement>("utility-provider"), options, values.provider ?? "");
    $<HTMLInputElement>("utility-auto-title").checked = values.autoTitle !== false;
    $<HTMLInputElement>("utility-handoff-summary").checked = values.handoffSummary !== false;
    utilityModelChoices(values.model);
    if (!draft) manualForms.get("utility-model-form")?.rebase();
  }

  async function saveUtilityModel() {
    const provider = $<HTMLSelectElement>("utility-provider").value;
    const model = $<HTMLSelectElement>("utility-model").value;
    const autoTitle = $<HTMLInputElement>("utility-auto-title").checked;
    const handoffSummary = $<HTMLInputElement>("utility-handoff-summary").checked;
    await deps.boot.save({ kind: "utilityModel", provider, model: provider ? model : "", autoTitle, handoffSummary });
    notice(provider ? "Background model saved." : "Background model turned off.", "success");
  }

  function renderRunDefaults(draft?: Partial<Record<string, string>>) {
    const { preferences, defaults: effective } = state.boot!;
    const values = draft ?? { provider: preferences.defaults?.provider ?? "", model: preferences.defaults?.model,
      maxTurns: preferences.defaults?.maxTurns ?? "", autoContinue: effective.autoContinue ?? "0" };
    choices($("default-provider"), deps.models.providerOptions(true), values.provider ?? "");
    $("default-provider").options[0].disabled = true;
    defaultModelChoices(values.model);
    const { maxTurns, autoContinue } = $("defaults").elements;
    maxTurns.value = values.maxTurns!;
    autoContinue.value = values.autoContinue!;
    if (!draft) manualForms.get("defaults")?.rebase();
  }

  async function saveRunDefaults(values: object) {
    const result = await deps.boot.save({ ...values, kind: "defaults" });
    state.draftModel = null;
    state.permission = undefined;
    state.permissionConfirmedFullAccess = false;
    deps.boot.renderBoot();
    await loadRuntimeSettings();
    deps.chat.savedNotice("Run defaults saved.", result);
  }

  // ---- Forms ----------------------------------------------------------------------

  let agentForm: SavedForm, notificationForm: SavedForm, composerForm: SavedForm;
  const agentFields = () => {
    const fields = $("agent-settings").elements;
    return {
      autonomy: Number(fields.autonomy.value), maxConcurrentDelegates: Number(fields.maxConcurrentDelegates.value),
      communication: fields.communication.value,
      alwaysPlan: fields.alwaysPlan.checked, planComplex: fields.planComplex.checked,
      clarifyEarly: fields.clarifyEarly.checked, implementAfterConfirmation: fields.implementAfterConfirmation.checked,
      confirmApproach: fields.confirmApproach.checked,
    };
  };
  const restoreRuntimeForm = (id: string) => () => {
    settingsUi.setState(id, "saved");
    // Never restore values that were loaded for another project.
    if (runtimeSettings && projectFormOwner === activeProject()?.id) renderRuntimeSettings(runtimeSettings);
  };

  /** Attaches the forms to `settingsUi`. */
  function bindForms() {
    $("autonomy").oninput = describeAgentSettings;
    $("prompt-settings").elements.promptMode.onchange = describeAgentSettings;
    agentForm = settingsUi.autosave("agent-settings", explicit => saveRuntimeSettings("agent", agentFields(), { quiet: !explicit }), { enabled: () => Boolean(runtimeSettings) });
    manualForms.set("prompt-settings", settingsUi.manual("prompt-settings", {
      restore: restoreRuntimeForm("prompt-settings"),
      save() {
        const { promptMode, customInstructions, workflowInstructions } = $("prompt-settings").elements;
        return saveRuntimeSettings("agent", { promptMode: promptMode.value, customInstructions: customInstructions.value, workflowInstructions: workflowInstructions.value });
      },
    }));
    manualForms.set("project-behavior", settingsUi.manual("project-behavior", {
      restore: restoreRuntimeForm("project-behavior"),
      async save() {
        const owner = projectFormOwner;
        if (!runtimeSettings || owner !== activeProject()?.id) throw new Error("The project changed. Reopen this page to edit its instructions.");
        const sent = projectContextFields();
        await saveRuntimeSettings("projectContext", sent);
        // The project was switched while this was saved, and nothing was edited since.
        if (JSON.stringify(projectDrafts.get(owner)) === JSON.stringify(sent)) projectDrafts.delete(owner);
      },
    }));
    $("reset-prompt").onclick = async () => {
      try {
        await saveRuntimeSettings("agent", { promptMode: "standard", customInstructions: "", workflowInstructions: "" });
        restoreRuntimeForm("prompt-settings")();
      } catch (error) { notice((error as Error).message); }
    };
    $("probe-sandbox").onclick = async () => {
      const control = $("probe-sandbox");
      const status = $("sandbox-diagnostic");
      const settings = runtimeSettings;
      const projectId = activeProject()?.id;
      const isCurrent = () => settings === runtimeSettings && projectId === activeProject()?.id;
      control.disabled = true;
      status.textContent = "Testing saved isolation…";
      try {
        const { sandbox } = await request<RuntimeSettings>(runtimeSettingsPath(true));
        if (isCurrent()) status.textContent = describeSandboxEnforcement(sandbox);
      } catch (error) {
        if (isCurrent()) status.textContent = `Could not test saved isolation. ${(error as Error).message}`;
      }
      finally { control.disabled = false; }
    };
    $("default-provider").onchange = () => defaultModelChoices();
    manualForms.set("defaults", settingsUi.manual("defaults", {
      restore: () => renderRunDefaults(),
      save: () => saveRunDefaults(Object.fromEntries(new FormData($("defaults")))),
    }));
    $<HTMLSelectElement>("utility-provider").onchange = () => utilityModelChoices();
    manualForms.set("utility-model-form", settingsUi.manual("utility-model-form", {
      restore: () => renderUtilityModel(),
      save: () => saveUtilityModel(),
    }));
    $("notification-settings").elements.notifyApprovals.onchange = event => {
      $("notification-settings").elements.approvalSound.disabled = !(event.target as HTMLInputElement).checked;
    };
    settingsUi.autosave("background-settings", async () => {
      const { keepRunning, startAtLogin } = $("background-settings").elements;
      await deps.boot.save({ kind: "background", keepRunning: keepRunning.checked, startAtLogin: startAtLogin.checked });
    });
    notificationForm = settingsUi.autosave("notification-settings", async explicit => {
      const { notifyApprovals, notifyFinishedRuns, approvalSound } = $("notification-settings").elements;
      await deps.boot.save({ kind: "notifications", notifyApprovals: notifyApprovals.checked,
        notifyFinishedRuns: notifyFinishedRuns.checked, approvalSound: approvalSound.checked });
      if (explicit) notice("Desktop notification settings saved.", "success");
    });
    composerForm = settingsUi.autosave("composer-settings", async explicit => {
      const { enterToSend, duringRunMode, queueAfterRun } = $("composer-settings").elements;
      await deps.boot.save({ kind: "composer", enterToSend: enterToSend.value, duringRunMode: duringRunMode.value, queueAfterRun: String(queueAfterRun.checked) });
      if (explicit) notice("Chat input settings saved.", "success");
    });
  }

  return {
    wallpaper, syncDefaultPermission, loadRuntimeSettings, saveRuntimeSettings, syncRuntimeProject, renderBackground, selectSettings,
    renderRunDefaults, renderUtilityModel, saveRunDefaults, restoreRuntimeForm, manualForms, mountPages, bindForms,
    get runtimeSettings() { return runtimeSettings; },
    get savingDefaultPermission() { return savingDefaultPermission; },
    set savingDefaultPermission(value) { savingDefaultPermission = value; },
    get settingsAnchor() { return settingsAnchor; },
    get renderAppearance() { return renderAppearance; },
    get settingsUi() { return settingsUi; },
    get agentForm() { return agentForm; },
    get notificationForm() { return notificationForm; },
    get composerForm() { return composerForm; },
  };
}
