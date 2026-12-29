import type { TrustReview } from "../config/trust-review.js";
import type { ProjectTrustState as FolderTrustState } from "../config/trust.js";
import type { ApiRequest } from "./api-client.js";
import type { ApprovalMode, PermissionPreset, ShellMode } from "./permissions.js";
import type { ButtonFn, DomQuery, ElFn, FieldFn, IconFn, ModalFn, NoticeFn, RuntimeDescriptor } from "./renderer-types.js";
import { feedDockTrust } from "./request-dock-ui.js";
import { bindSandboxChip, syncSandboxChip } from "./sandbox-chip-ui.js";
import { DEFAULT_ACCENT } from "./theme.js";
import { mountTrustReview, type TrustReviewScope } from "./trust-review-ui.js";

type PresetRow = [id: PermissionPreset, label: string, symbol: string, description: string];

/** The folder's trust, and whether changed project settings wait for a review (true in the policy view). */
type ProjectTrustState = FolderTrustState & { review?: TrustReview | true | null };

interface TrustDetails extends ProjectTrustState {
  trustedFolders: { path: string; projectIds?: string[] }[];
  projectSettings?: { requiresTrust?: string[] };
}
interface PolicyView {
  preset: PermissionPreset;
  effective: { approval?: ApprovalMode; policy?: string };
  sandbox: { effectiveMode: string; effectiveNetwork: string; externalMcpEnabled?: boolean };
  rules: { rules: unknown[] };
  trust?: ProjectTrustState;
}

interface Preferences { defaults: Record<string, unknown> & { permissionPreset?: PermissionPreset; sandbox?: ShellMode } }
interface BootState {
  version: string;
  native?: boolean;
  appearance?: unknown;
  trust?: ProjectTrustState;
  defaults: Record<string, unknown> & { customSandbox?: ShellMode; sandbox?: ShellMode };
  preferences: Preferences;
}
interface ChatSession { id?: string; runtime?: string; settings?: { permissionPreset?: PermissionPreset } }
interface Handoff { runtime?: string; permission?: PermissionPreset; originalCatalog?: unknown }
interface VendorDraft { model?: unknown; effort?: unknown }

interface PermissionsState {
  boot?: BootState | null;
  session?: ChatSession | null;
  permission?: PermissionPreset;
  permissionConfirmedFullAccess?: boolean;
  busy: boolean;
  operation: boolean;
  view: string;
  draftRuntime?: string;
  catalog?: unknown;
  runtimes?: RuntimeDescriptor[];
}

const museTrustNotice = "Penguin omits --trust-workspace, but Muse Code still honors folders trusted in " +
  "$XDG_CONFIG_HOME/muse/trust.json (or ~/.config/muse/trust.json when XDG_CONFIG_HOME is unset).";

/** What the folder's trust means, including the limits of vendor controls (SECURITY.md). */
export function trustDescription(trust?: ProjectTrustState | null): string {
  if (!trust?.trusted) return "Untrusted workspace. Project hooks, MCP servers, skills, provider routing and security overrides are disabled. " +
    "Claude Code also skips the project’s CLAUDE.md, Codex and OpenCode its AGENTS.md. " +
    "Antigravity decides for itself what it loads from the project. " + museTrustNotice;
  if (trust.review) return "This project’s hooks, tools or permission settings changed since you trusted it. No agent starts here until you review them.";
  const source = trust.environment ? "The launcher or environment trusts all folders. This cannot be revoked here."
    : trust.source === "parent" ? "Trust inherited from " + trust.folder + "." : "This folder is trusted.";
  return source + " Project hooks, MCP servers, skills, providers and security policies can run or override your settings.";
}

/** The banner above the chat for the runtime its next message goes to, or nothing when no banner is needed. */
export function trustBannerText(trust: ProjectTrustState | null | undefined, runtime: string): string {
  if (!trust) return "";
  if (trust.review) return "Project settings changed · Agents wait for your review.";
  if (trust.trusted) return "";
  if (runtime === "muse") return "Untrusted workspace · " + museTrustNotice;
  return "Untrusted workspace · " + (runtime === "antigravity"
    ? "Antigravity can still load this project’s hooks, tools and settings. Code Penguin cannot prevent that."
    : "Project settings are restricted.");
}

interface AutosaveForm { cancel: () => unknown }

interface PermissionsTrustDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  state: PermissionsState;
  request: ApiRequest;
  notice: NoticeFn;
  ariaShortcut: (key: string) => string;
  formatModelName: (name: string) => string;
  modeOptions: string[][];
  manualForms: Map<string, { settled: () => unknown }>;
  syncDefaultPermission: () => void;
  loadRuntimeSettings: () => Promise<unknown>;
  saveRuntimeSettings: (field: string, values: Record<string, unknown>, options?: { quiet?: boolean }) => Promise<unknown>;
  show: (view: string) => void;
  activeProject: () => { id: string; workspace?: string } | undefined;
  runtimeNames: Record<string, string>;
  handoffs: Map<string | undefined, Handoff>;
  pendingHandoff: () => Handoff | undefined;
  activeRuntime: () => string;
  runtimeInfo: () => { policies: string[] } | undefined;
  vendorDrafts: Map<string, VendorDraft>;
  vendorKey: () => string;
  catalog: () => unknown;
  providerRuntime: () => boolean;
  loadRuntimeModels: () => Promise<unknown>;
  describeDisabled: (control: HTMLButtonElement, reason?: string) => void;
  syncControls: () => void;
  closeMentions: () => void;
  modal: ModalFn;
  field: FieldFn;
  selectSettings: (section: string) => void;
  copyText: (value: string) => Promise<void>;
  renderModel: () => void;
  reloadBoot: () => Promise<unknown>;
  readonly runtimeSettings?: { sandbox: { permissionPreset?: PermissionPreset }; agent?: Record<string, unknown> } | null;
  savingDefaultPermission: boolean;
  permissionSave?: Promise<void>;
  readonly closeSlash: () => void;
  readonly updateCommandHint: () => void;
  readonly renderAppearance: AutosaveForm & { themes: { reset: () => Promise<unknown> } };
  readonly settingsUi: {
    danger: (title: string, description: string, confirm: string, run: () => Promise<string>, options?: { word?: string }) =>
      { row: HTMLElement; start: HTMLButtonElement };
  };
  readonly profiles: () => { label: string; protocol: string; models: unknown }[];
  readonly effort: { saving: boolean };
  readonly agentForm: AutosaveForm;
  readonly composerForm: AutosaveForm;
  readonly notificationForm: AutosaveForm;
  readonly restoreRuntimeForm: (id: string) => () => void;
}

export function mountPermissionsTrust(deps: PermissionsTrustDeps) {
  const {
    $, el, button, icon, state, request, notice, ariaShortcut, formatModelName, modeOptions, manualForms,
    syncDefaultPermission, loadRuntimeSettings, saveRuntimeSettings, show, activeProject, runtimeNames,
    handoffs, pendingHandoff, activeRuntime, runtimeInfo, vendorDrafts, vendorKey, catalog,
    providerRuntime, loadRuntimeModels, describeDisabled, syncControls, closeMentions, modal, field,
    selectSettings, copyText, renderModel, reloadBoot,
  } = deps;

  const permissionPresets: PresetRow[] = [
    ["read-only", "Read Only", "shield", "Reads only. Writes are blocked by the runtime sandbox."],
    ["workspace-write", "Workspace Write", "edit", "No approvals. Writes stay inside the workspace."],
    ["full-access", "Full Access", "warning", "No sandbox and no routine approval prompts. Penguin keeps core safety guards."],
    ["custom", "Custom", "adjustments", "Use the saved runtime defaults."],
  ];

  function defaultPermissionPreset(): PermissionPreset {
    const saved = state.boot?.preferences?.defaults?.permissionPreset;
    return permissionPresets.some(([id]) => id === saved) ? saved! : "custom";
  }

  function activePermissionPreset(): PermissionPreset {
    return pendingHandoff()?.permission || state.permission || state.session?.settings?.permissionPreset || defaultPermissionPreset();
  }

  function permissionShell(preset: PermissionPreset | ShellMode): ShellMode {
    if (preset === "read-only") return "read-only";
    if (preset === "workspace-write") return "workspace-write";
    if (preset === "full-access") return "off";
    return state.boot?.defaults?.customSandbox || state.boot?.preferences?.defaults?.sandbox || state.boot?.defaults?.sandbox || "workspace-write";
  }

  $("default-permission-preset").onchange = (({ currentTarget: select }: Event & { currentTarget: HTMLSelectElement }) => {
    const prev = defaultPermissionPreset();
    const next = select.value as PermissionPreset;
    const full = permissionShell(next) === "off";
    const saveDefault = async (confirmed = false) => {
      deps.savingDefaultPermission = true;
      select.disabled = true;
      try {
        await request("/api/preferences", "PUT", {
          kind: "permissionPreset", preset: next, ...(confirmed ? { confirmFullAccess: true } : {}),
        });
        state.boot!.preferences.defaults.permissionPreset = next;
        if (deps.runtimeSettings) deps.runtimeSettings.sandbox.permissionPreset = next;
        renderPermission();
        await loadRuntimeSettings().catch((error: Error) => notice(error.message));
      } catch (error) {
        select.value = prev;
        notice((error as Error).message);
      } finally {
        deps.savingDefaultPermission = false;
        syncDefaultPermission();
      }
    };
    if (full && permissionShell(prev) !== "off") {
      // Keep the saved choice visible on every dismissal, including Escape and backdrop clicks.
      select.value = prev;
      modal("Enable Full Access by default?", "Enable Full Access", () => saveDefault(true), [],
        "New chats across all runtimes will start without a sandbox or routine approval prompts. Native Penguin keeps its core safety guards. Existing chats keep their saved permissions.", "any");
      return;
    }
    void saveDefault(false);
  }) as (event: Event) => void;

  async function persistPermissionPreset(preset: PermissionPreset, confirmedFullAccess = false) {
    const session = state.session;
    const previous = state.permission;
    state.permission = preset;
    state.permissionConfirmedFullAccess = !session?.id && Boolean(confirmedFullAccess);
    if (!session?.id) return;
    try {
      await request(`/api/sessions/${session.id}/permission`, "PATCH", {
        preset, ...(confirmedFullAccess ? { confirmFullAccess: true } : {}),
      });
      session.settings = { ...session.settings, permissionPreset: preset };
    } catch (error) {
      if (state.session === session) state.permission = previous;
      notice((error as Error).message);
    }
  }

  function permissionNote(preset: PermissionPreset | ShellMode): string {
    const runtime = activeRuntime();
    if (permissionShell(preset) === "off") {
      switch (runtime) {
        case "codex": return "Codex runs without a sandbox (danger-full-access) and approves tool requests automatically.";
        case "opencode": return "OpenCode keeps its own rules and Penguin allows ACP permission requests automatically. No OS sandbox.";
        case "muse": return "Muse Code runs without a sandbox (--disable-sandbox, allowAll) and allows ACP tool permissions automatically.";
        case "antigravity": return "Antigravity runs without a sandbox (--dangerously-skip-permissions) and allows ACP tool permissions automatically.";
        case "claude": return "Claude Code bypasses permissions (bypassPermissions). No OS sandbox.";
        default: return "No OS sandbox or routine approval prompts. Sensitive path denials, env scrubbing, dangerous-command blocks, and browser confirmations for sensitive actions stay active.";
      }
    }
    if (runtime === "codex") {
      // Custom resolves to its shell mode, which selects the same Codex profile.
      return permissionShell(preset) === "read-only" ? "Codex sandbox: read-only. Commands see only the project."
        : "Codex sandbox: workspace-write. Commands see and change only the project.";
    }
    if (preset === "custom" && (runtime === "claude" || runtime === "opencode" || runtime === "muse")) {
      return permissionNote(permissionShell(preset));
    }
    if (runtime === "muse") {
      const trust = shownTrust ?? state.boot?.trust;
      const reviewPending = Boolean(trust?.review);
      const trusted = trust?.trusted === true && !reviewPending;
      const rules = "Muse Code applies its own permission rules first and asks Penguin before unmatched tools. ";
      if (preset === "read-only") {
        return "Muse disables writes, its built-in shell and sandbox network access (--disable-write --disable-shell --sandbox-network restricted). " +
          rules + (reviewPending
            ? "Changed project settings are waiting for your review; no agent starts and Penguin’s shell is withheld until you review them."
            : trusted
              ? "Commands run without approval in Penguin’s read-only sandbox when available. Otherwise no shell commands run."
              : "Penguin’s shell is not attached in untrusted workspaces, so no shell commands run.");
      }
      if (reviewPending) {
        return rules + "Changed project settings are waiting for your review; no agent starts and Penguin’s shell is withheld until you review them.";
      }
      return rules + (trusted
        ? "When Penguin’s sandbox is available, Muse disables its built-in shell (--disable-shell) and commands run in Penguin’s sandbox. Otherwise "
        : "Penguin’s shell is not attached in untrusted workspaces. ") +
        "Muse keeps its own sandboxed shell and asks Penguin before unmatched commands.";
    }
    // Eligible runtimes use Penguin's shell when its sandbox is available.
    const sandboxedShell = preset === "read-only"
      ? "Shell commands run in Penguin’s read-only sandbox without approval. "
      : "Shell commands run in Penguin’s sandbox, limited to the project, without approval. ";
    if (runtime === "opencode") {
      const gate = "OpenCode asks Penguin before each tool. " + sandboxedShell;
      return gate + (preset === "read-only" ? "Plan mode limits files to workspace reads. Fetches need approval."
        : "Build mode allows workspace reads and edits. Fetches and other tools need approval.");
    }
    if (runtime === "claude") {
      const gate = "Penguin checks Claude Code’s can_use_tool requests. " + sandboxedShell;
      return gate + (preset === "read-only" ? "Plan mode blocks edits. Network tools need approval."
        : "Default mode allows workspace reads and edits. Network and MCP tools need approval.");
    }
    if (runtime === "antigravity") {
      if (preset === "custom") return "Antigravity uses its configured permissions.";
      return (preset === "read-only" ? "Antigravity: only read-like tool permissions are allowed. "
        : "Antigravity: tool permissions are limited to the workspace. ") + sandboxedShell.trim();
    }
    const shell = preset === "read-only" ? "Read-only shell" : "Workspace write shell";
    return preset === "custom" ? "Uses permissions.mode and sandbox.mode from configuration."
      : `No approval prompts. Shell isolation: ${shell}.`;
  }

  function fullAccessWarning() {
    return providerRuntime()
      ? "This turns off shell isolation and routine approval prompts for this chat. Penguin’s core safety guards remain active."
      : `Penguin will run ${runtimeNames[activeRuntime()]} without sandbox or approval restrictions in this chat. ${permissionNote("full-access")}`;
  }

  let shownTrust: ProjectTrustState | null | undefined;

  /** Also runs when the runtime changes, because the text depends on it. */
  function renderTrustBanner() {
    const text = trustBannerText(shownTrust, activeRuntime());
    $("trust-banner").hidden = !text;
    if (text) $("trust-banner").querySelector("span")!.textContent = text;
  }

  function renderTrust(trust?: ProjectTrustState | null) {
    shownTrust = trust;
    $("review-trust").textContent = trust?.review ? "Review changes" : "Review trust";
    $("settings-trust").textContent = trustDescription(trust);
    $("project-trust").textContent = trust?.review ? "Review changes" : trust?.trusted ? "Trusted" : "Review trust";
    $("project-trust").dataset.trusted = String(Boolean(trust?.trusted && !trust.review));
    $("project-trust").title = trustDescription(trust);
    const restricted = !trust?.trusted || Boolean(trust.review);
    $("project-card").dataset.trust = restricted ? "restricted" : "trusted";
    feedDockTrust(trust && restricted ? { projectId: activeProject()?.id ?? null, state: trust.review ? "review" : "untrusted" } : null);
    if (state.boot) renderPermission();
    else {
      renderTrustBanner();
      syncSandboxChip();
    }
  }

  const { reviewTrust } = mountTrustReview({ $, el, button, modal, notice, request, reloadBoot, manageFolders: () => manageFolders() });

  /** Changed project settings first; otherwise the trusted folders. */
  const manageTrust = () => manageFolders(true);

  /** After a refused send: shows what changed in the folder this chat works in. */
  async function reviewRefusedRun(scope: TrustReviewScope): Promise<void> {
    try {
      await reloadBoot();
      if (!$<HTMLDialogElement>("dialog").open) await reviewTrust(scope);
    } catch (error) { notice((error as Error).message); }
  }

  async function manageFolders(reviewFirst = false): Promise<void> {
    const project = activeProject();
    const scope = project?.workspace ? "?projectId=" + encodeURIComponent(project.id) : "";
    try {
      const trust = await request<TrustDetails>("/api/trust" + scope);
      if (project?.id !== activeProject()?.id || $<HTMLDialogElement>("dialog").open) return;
      renderTrust(trust);
      if (reviewFirst && trust.review && await reviewTrust(project?.workspace ? { projectId: project.id } : {})) return;
      const workspace = el("strong", trust.workspace);
      workspace.id = "trust-workspace";
      const folders = el("div");
      folders.id = "trusted-folders";
      const fields: HTMLElement[] = [workspace, el("p", trustDescription(trust))];
      const keys = trust.projectSettings?.requiresTrust;
      if (keys?.length) fields.push(el("p", "Project settings that require trust · " + keys.join(", ")));
      if (!trust.trusted) {
        fields.push(field("I trust this folder and its subfolders to run project code.", "trust", false,
          { type: "checkbox", required: true }));
      }
      fields.push(el("h3", "Trusted folders"), folders);
      for (const { path, projectIds } of trust.trustedFolders) {
        const row = el("div", undefined, "trusted-folder");
        row.append(el("span", path));
        folders.append(row);
        if (trust.environment || path === trust.folder && !trust.canRevoke) {
          row.append(el("small", "Managed externally", "muted"));
          continue;
        }
        // The current folder can be trusted again in the reopened dialog.
        // Confirm changes that also affect other workspaces before saving.
        const shared = path !== trust.workspace || projectIds?.length! > 1;
        const revoke = button("Revoke", async () => {
          if (shared && !revoke.dataset.confirm) {
            revoke.dataset.confirm = "true";
            revoke.textContent = "Confirm revoke";
            revoke.setAttribute("aria-label", "Confirm revoking trust for " + path + " and all subfolders");
            return;
          }
          for (const control of folders.querySelectorAll("button")) control.disabled = true;
          $<HTMLButtonElement>("confirm").disabled = true;
          try {
            await request("/api/trust", "PATCH", { path, trusted: false, confirm: true });
            await reloadBoot();
            if (folders.isConnected && $<HTMLDialogElement>("dialog").open) {
              $<HTMLDialogElement>("dialog").close();
              await manageFolders();
            }
          } catch (error) {
            $("dialog-error").textContent = (error as Error).message;
            $("dialog-error").hidden = false;
          } finally {
            $<HTMLButtonElement>("confirm").disabled = false;
            for (const control of folders.querySelectorAll("button")) control.disabled = false;
          }
        }, "danger");
        revoke.setAttribute("aria-label", "Revoke trust for " + path);
        row.append(revoke);
      }
      if (!folders.childElementCount) folders.append(el("p", "No saved folders.", "muted"));
      modal("Workspace trust", trust.trusted ? "Done" : "Trust folder", async () => {
        if (trust.trusted) return;
        await request("/api/trust", "PATCH", { path: trust.workspace, trusted: true, confirm: true });
        await reloadBoot();
      }, fields, "Changes apply from the next run. Trusted folders include all their subfolders.");
      $("cancel").hidden = trust.trusted;
    } catch (error) { notice((error as Error).message); }
  }

  $("review-trust").onclick = manageTrust;
  $("manage-trust").onclick = () => manageFolders();

  function renderSettingsDanger() {
    const zones = ([["security-danger", []], ["advanced-danger", []]] as [string, HTMLElement[]][]).map(([id, rows]): [HTMLElement, HTMLElement[]] => [$(id), rows]);
    const { trust, native } = state.boot!;
    const workspace = activeProject()?.workspace;
    const revoke = deps.settingsUi.danger("Revoke trust for this project", trust?.trusted ? "Project code, hooks and servers stop loading from the next run. This revokes " + (trust.folder ?? workspace) + " and its subfolders."
      : "This project is not trusted.", "Confirm revoke", async () => {
      await request("/api/trust", "PATCH", { path: trust!.folder ?? workspace, trusted: false, confirm: true });
      await reloadBoot();
      return "Trust revoked.";
    });
    revoke.start.disabled = !trust?.trusted || !workspace || trust!.canRevoke === false;
    describeDisabled(revoke.start, !workspace ? "Select a project folder first." : !trust?.trusted ? "This project is not trusted." : "This folder’s trust is managed outside the app.");
    zones[0][1].push(revoke.row);
    const reset = deps.settingsUi.danger("Reset settings to defaults", "Resets appearance, chat input, desktop notifications, agent behavior and instructions. Providers, keys, integrations, projects and chats are kept.",
      "Reset settings", async () => {
        // Drop waiting autosaves and let sent ones finish, so none can write the old values back.
        await Promise.all([deps.renderAppearance.cancel(), deps.agentForm.cancel(), deps.composerForm.cancel(), deps.notificationForm.cancel(), manualForms.get("prompt-settings")!.settled()]);
        try {
          await request("/api/preferences", "PUT", { kind: "appearance", theme: "system", accent: DEFAULT_ACCENT, systemColor: "penguin", density: "normal", palette: {} });
          await deps.renderAppearance.themes.reset();
          await request("/api/preferences", "PUT", { kind: "composer", enterToSend: "true", duringRunMode: "queue", queueAfterRun: "true" });
          await request("/api/preferences", "PUT", { kind: "notifications" });
          await saveRuntimeSettings("agent", { autonomy: 50, maxConcurrentDelegates: 4, communication: "adaptive", alwaysPlan: false, planComplex: true, clarifyEarly: true,
            implementAfterConfirmation: true, confirmApproach: true, promptMode: "standard", customInstructions: "", workflowInstructions: "" }, { quiet: true });
          // The instructions draft goes with the reset. Other pages are not reset and keep theirs.
          deps.restoreRuntimeForm("prompt-settings")();
        } finally {
          // Show what is stored, also after a partial reset.
          await reloadBoot();
          await loadRuntimeSettings();
        }
        return "Settings were reset.";
      }, { word: "RESET" });
    reset.start.disabled = !native;
    describeDisabled(reset.start, "Available in the desktop app.");
    zones[1][1].push(reset.row);
    for (const [host, rows] of zones) if (!host.querySelector(".armed")) host.replaceChildren(...rows);
  }

  // An allow-list, so a new preference can never put a secret on the clipboard.
  $("copy-settings").onclick = async () => {
    const { appearance, defaults, preferences, version } = state.boot!;
    const pick = (source: Record<string, unknown> | undefined, keys: string[]) => Object.fromEntries(keys.filter(key => source?.[key] !== undefined).map(key => [key, source![key]]));
    const data = {
      version, appearance,
      defaults: pick(defaults, ["enterToSend", "duringRunMode", "queueAfterRun", "notifyApprovals", "notifyFinishedRuns", "approvalSound", "autoContinue"]),
      run: pick(preferences.defaults, ["model", "maxTurns", "permissionPreset"]),
      agent: pick(deps.runtimeSettings?.agent, ["autonomy", "maxConcurrentDelegates", "communication", "alwaysPlan", "planComplex", "clarifyEarly", "implementAfterConfirmation", "confirmApproach", "promptMode"]),
      models: deps.profiles().map(profile => ({ provider: profile.label, protocol: profile.protocol, models: profile.models })),
    };
    try {
      await copyText(JSON.stringify(data, null, 2));
      notice("Settings copied without keys, addresses or instructions.", "success");
    } catch { notice("Could not copy the settings.", "warning"); }
  };

  function openChatPermissions() {
    show("chat");
    const picker = $<HTMLDetailsElement>("permission-picker");
    picker.open = true;
    (picker.firstElementChild as HTMLElement).focus();
  }
  $("change-permission").onclick = event => {
    event.stopPropagation();
    openChatPermissions();
  };

  async function loadEffectivePolicy() {
    const summary = $("effective-policy");
    if (!summary || !state.boot) return;
    const params = new URLSearchParams();
    if (state.session?.id) params.set("session", state.session.id);
    if (activeProject()?.id) params.set("projectId", activeProject()!.id);
    try {
      const policy = await request<PolicyView>("/api/permissions?" + params);
      if (!summary.isConnected) return;
      const { effective, sandbox, rules, trust } = policy;
      const mode = modeOptions.find(([value]) => value === effective.approval)?.[1] ?? effective.approval;
      const policyLabel = (value: string) => permissionPresets.find(([id]) => id === value)?.[1] ?? formatModelName(value);
      const text = [policyLabel(policy.preset), effective.policy && effective.policy !== policy.preset && policyLabel(effective.policy), mode, "Shell " + sandbox.effectiveMode,
        "Shell network " + sandbox.effectiveNetwork,
        sandbox.externalMcpEnabled ? "External MCP enabled" : "External MCP blocked",
        rules.rules.length + " rules", trust?.trusted ? "Trusted workspace" : "Untrusted workspace"].filter(Boolean).join(" · ");
      summary.textContent = (policy.preset === activePermissionPreset() ? "Effective policy · " : "Saved policy · ") + text;
      $("settings-permissions").textContent = "This chat · " + text;
    } catch (error) {
      if (!summary.isConnected) return;
      summary.textContent = "Could not read the effective policy. " + (error as Error).message;
      $("settings-permissions").textContent = summary.textContent;
    }
  }
  $<HTMLDetailsElement>("permission-picker").addEventListener("toggle", () => {
    if ($<HTMLDetailsElement>("permission-picker").open) void loadEffectivePolicy();
  });

  function renderPermission() {
    renderTrustBanner();
    syncSandboxChip();
    const active = activePermissionPreset();
    $("ultracode-note").textContent = "Claude plans and runs several agents for larger tasks. Uses your plan limits faster." +
      (active === "read-only" ? " Ultracode stays off under Read Only." : "");
    const picker = $<HTMLDetailsElement>("permission-picker");
    (picker.firstElementChild as HTMLElement).setAttribute("aria-keyshortcuts", ariaShortcut("cycle"));
    const [, label, symbol, description] = permissionPresets.find(([id]) => id === active) ?? permissionPresets[3];
    $("permission-label").textContent = label;
    (picker.firstElementChild as HTMLElement).setAttribute("aria-label", "Permissions for this chat: " + label);
    if ($("picker-permission-label")) $("picker-permission-label").textContent = label;
    $("permission-icon").setAttribute("href", `#i-${symbol}`);
    picker.dataset.mode = active;
    picker.dataset.fullAccess = String(permissionShell(active) === "off");
    (picker.firstElementChild as HTMLElement).title = providerRuntime() ? description : permissionNote(active);

    const apply = (id: PermissionPreset, confirmedFullAccess = false) => {
      if (pendingHandoff()) pendingHandoff()!.permission = id;
      else {
        const save = persistPermissionPreset(id, confirmedFullAccess);
        if (state.session?.id) {
          deps.permissionSave = save.finally(() => {
            deps.permissionSave = undefined;
            renderPermission();
          });
        }
      }
      renderPermission();
      (picker.firstElementChild as HTMLElement).focus();
    };
    const choose = (id: PermissionPreset) => {
      picker.open = false;
      if (state.busy || state.operation || deps.permissionSave) return;
      const targetSession = state.session;
      const targetRuntime = activeRuntime();
      if (!pendingHandoff() && permissionShell(id) === "off" && permissionShell(active) !== "off") {
        modal("Enable Full Access?", "Enable Full Access", () => {
          if (state.session === targetSession && activeRuntime() === targetRuntime) apply(id, true);
        }, [], fullAccessWarning(), "any");
        return;
      }
      apply(id, permissionShell(id) === "off" && state.permissionConfirmedFullAccess);
    };

    const controls = permissionPresets.filter(([id]) => id === "custom" || runtimeInfo()?.policies.includes(id)).map(([id, label, symbol]) => {
      const control = button("", () => choose(id), "quiet-button");
      control.disabled = state.busy || state.operation || Boolean(deps.permissionSave);
      control.dataset.permission = id;
      control.setAttribute("aria-pressed", String(id === active));
      control.title = providerRuntime() ? permissionPresets.find(([candidate]) => candidate === id)?.[3] ?? "" : permissionNote(id);
      control.append(icon(symbol), label);
      return control;
    });
    const configure = button("Security settings…", openSecuritySettings, "quiet-button permission-configure");
    const note = el("p", permissionNote(active), "permission-note");
    if (permissionShell(active) === "off") note.classList.add("permission-danger");
    const summary = el("strong", "This chat · " + label);
    const lock = el("small", "Change permissions when this run ends or stop it first.", "muted permission-lock");
    const effective = el("p", undefined, "muted");
    effective.id = "effective-policy";
    $("permission-mode").replaceChildren(summary, note, effective, ...controls, lock, configure);
    if (picker.open || state.view === "settings") void loadEffectivePolicy();
    for (const control of controls) describeDisabled(control, deps.permissionSave ? "Saving permissions…" : "Wait for the current operation to finish.");
  }

  function switchRuntime(next: string) {
    $<HTMLInputElement>("model-search").value = "";
    deps.closeSlash();
    closeMentions();
    const session = state.session;
    const reverting = session?.runtime === next;
    if (!session || pendingHandoff()) {
      const draft = vendorDrafts.get(vendorKey());
      if (draft) vendorDrafts.set(vendorKey(), { model: draft.model, effort: draft.effort });
    }
    if (!session) {
      if (next !== activeRuntime()) state.permissionConfirmedFullAccess = false;
      state.draftRuntime = next;
    }
    else if (reverting) {
      state.catalog = pendingHandoff()?.originalCatalog;
      handoffs.delete(session.id);
    } else {
      const draft: Handoff = pendingHandoff() ?? { originalCatalog: catalog() };
      draft.runtime = next;
      handoffs.set(session.id, draft);
    }
    renderModel();
    syncControls();
    if (!reverting) void loadRuntimeModels();
    deps.updateCommandHint();
  }

  $("runtime").onchange = () => {
    const next = $<HTMLSelectElement>("runtime").value;
    $<HTMLSelectElement>("runtime").value = activeRuntime();
    if (next !== activeRuntime() && !state.busy && !state.operation && !deps.effort.saving) void switchRuntime(next);
  };

  function openSecuritySettings() {
    $<HTMLDetailsElement>("permission-picker").open = false;
    $<HTMLDetailsElement>("model-picker").open = false;
    show("settings");
    selectSettings("security");
    const select = $<HTMLSelectElement>("default-permission-preset");
    const target = select.disabled ? $("runtime-sandbox-summary") : select;
    target.focus({ preventScroll: true });
    select.closest(".section-block")!.scrollIntoView({ block: "nearest" });
  }

  $("picker-permission").onclick = openSecuritySettings;

  bindSandboxChip({
    chip: $("sandbox-status"),
    next: () => state.boot ? {
      permission: { shell: permissionShell(activePermissionPreset()) },
      runtime: state.runtimes?.find(({ id }) => id === activeRuntime()),
      trust: shownTrust ? { trusted: Boolean(shownTrust.trusted), review: shownTrust.review } : null,
    } : null,
    runtime: wanted => state.runtimes?.find(({ id }) => id === wanted),
  });

  return {
    permissionPresets, defaultPermissionPreset, activePermissionPreset, permissionShell,
    fullAccessWarning, trustDescription, renderTrust, manageTrust, reviewRefusedRun, renderSettingsDanger,
    openChatPermissions, loadEffectivePolicy, renderPermission,
  };
}
