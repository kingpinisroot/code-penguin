import { $, button, choices, el, pretty, record, statePanel, usageTable } from "./app-dom.js";
import type { AppContext } from "./app-types.js";
import type { ResolvedCapability } from "../runtime/capabilities.js";
import type { IntegrationStatus } from "./integrations.js";
import type { mountMcpProviders } from "./mcp-providers-ui.js";
import type { ApiError, BootPayload, NextRunResult, RuntimeDescriptor, ShortcutBindings, ViewName } from "./renderer-types.js";

// The saved state of the server: how it is loaded, saved and drawn, the access of each runtime to
// the integrations, and the start of the app.

/** Events of `POST /api/tools`. */
type ToolInfo = Pick<BootPayload["tools"][number], "name" | "description">;
interface McpConnection { name: string; status: McpConnectionState }
interface McpResources { name: string; resources: Array<{ name: string; mimeType?: string }>; truncated?: boolean }
type McpConnectionState = Parameters<ReturnType<typeof mountMcpProviders>["mcpConnections"]["set"]>[1];

const agentColors = new Set<string | undefined>(["yellow", "blue", "green", "red", "orange", "purple", "cyan", "pink", "magenta", "gray", "grey"]);
const integrationTypes = new Map<ViewName, ResolvedCapability["type"]>([["mcp", "mcp"], ["hooks", "hook"], ["plugins", "plugin"]]);
export const reasonLabels: Record<string, string | undefined> = {
  user: "Off for this runtime", "opt-in": "Requires your consent", vendor: "Managed by the vendor",
  runtime: "Unavailable for this runtime", disabled: "Disabled in configuration", untrusted: "Source is untrusted",
  incompatible: "Incompatible version", "missing-permission": "Permission required",
  dependency: "Requires another capability", conflict: "Conflicting capability",
};

type BootDeps = Pick<AppContext,
  "state" | "request" | "stream" | "notice" | "prependPluginIcon" | "activeProject" | "settingsBusy" | "navigation" | "settings" | "models" |
  "chat" | "keyboard" | "sources" | "composer" | "sidebar" | "runtimePicker" | "permissions" | "cockpit" | "renderer" | "runSlots" | "runLanes" | "hub" | "plugins" |
  "mcp" | "skills" | "workbench" | "onboarding">;

export function mountAppBoot(deps: BootDeps) {
  const { state, request, stream, notice, prependPluginIcon, activeProject, settingsBusy } = deps;

  // ---- Saved state ----------------------------------------------------------------

  function renderBoot() {
    const data = state.boot!;
    const project = activeProject();
    deps.workbench.setProject(project, project && data.viewState?.projectId === project.id ? data.viewState.layout : undefined);
    deps.sidebar.rememberSearch(false);
    deps.navigation.updateRoute();
    $("workspace-name").textContent = project?.name ?? "Choose a project";
    $("workspace").title = project?.workspace ?? "";
    const directory = $("workspace-directory");
    directory.textContent = project?.workspace ?? (project ? "No folder selected" : "—");
    directory.title = project?.workspace ?? "";
    $("composer").hidden = !project;
    $("send-hint").hidden = !project;
    deps.sidebar.renderProjects(data.projects ?? []);
    $("version").textContent = `v${data.version}`;
    choices($("provider"), deps.models.providerOptions(), state.draftModel?.provider ?? data.preferences.defaults?.provider);
    $("provider").options[0].disabled = true;
    choices($("model"), deps.models.modelOptions($("provider").value), state.draftModel?.model ?? data.preferences.defaults?.model);
    deps.permissions.renderPermission();
    deps.settings.syncRuntimeProject();
    deps.settings.renderRunDefaults(deps.settings.settingsUi.locked("defaults") ? Object.fromEntries(new FormData($("defaults"))) as Record<string, string> : undefined);
    deps.settings.renderUtilityModel(deps.settings.settingsUi.locked("utility-model-form") ? {
      provider: $<HTMLSelectElement>("utility-provider").value,
      model: $<HTMLSelectElement>("utility-model").value,
      autoTitle: $<HTMLInputElement>("utility-auto-title").checked,
      handoffSummary: $<HTMLInputElement>("utility-handoff-summary").checked,
    } : undefined);
    $("run-auto").placeholder = "Default (" + (data.defaults.autoContinue ?? "0") + ")";
    deps.settings.renderBackground(data.background);
    if (!deps.settings.settingsUi.locked("notification-settings")) {
      const form = $("notification-settings");
      const { notifyApprovals, notifyFinishedRuns, approvalSound } = form.elements;
      notifyApprovals.checked = data.defaults.notifyApprovals !== false;
      notifyFinishedRuns.checked = data.defaults.notifyFinishedRuns !== false;
      approvalSound.checked = data.defaults.approvalSound !== false;
      approvalSound.disabled = !notifyApprovals.checked;
      if (!data.native) form.querySelector("[data-save-status]")!.textContent = "Preview only · Save in the desktop app";
    }
    if (!deps.settings.settingsUi.locked("composer-settings")) {
      const { enterToSend, duringRunMode, queueAfterRun } = $("composer-settings").elements;
      enterToSend.value = String(data.defaults.enterToSend);
      duringRunMode.value = data.defaults.duringRunMode ?? "queue";
      queueAfterRun.checked = data.defaults.queueAfterRun !== false;
      if (!data.native) $("composer-settings").querySelector("[data-save-status]")!.textContent = "Preview only · Save in the desktop app";
    }
    deps.keyboard.renderBindings(deps.keyboard.shortcutBindings);
    $("about-facts").replaceChildren(...usageTable([["Version", data.version], ["Saved keys", data.keyStorage ? "System keyring" : "Keyring unavailable"],
      ["Surface", data.native ? "Desktop app" : "Browser preview · settings are read-only"]]).children);
    deps.settings.renderAppearance(data.appearance);
    deps.permissions.renderTrust(data.trust);
    $("settings-runtimes").replaceChildren(...state.runtimes!.map(runtime => {
      const row = record(runtime.label, runtime.installed ? "Installed" : "Unavailable");
      row.dataset.search = runtime.label + " runtime";
      row.tabIndex = -1;
      return row;
    }));
    const roster = $("agent-roster");
    roster.replaceChildren(...data.agents.map((helper) => {
      const row = record(helper.name, helper.description, [], helper.permissionMode === "plan" ? "Read-only" : "Workspace policy");
      const title = row.querySelector("h3")!;
      if (agentColors.has(helper.color)) {
        const dot = el("span", undefined, "agent-color-dot");
        dot.dataset.agentColor = helper.color;
        dot.setAttribute("aria-hidden", "true");
        title.prepend(dot);
      }
      prependPluginIcon(title, helper.iconUrl, "agent-icon");
      return row;
    }));
    deps.mcp.renderProviders();
    deps.settings.settingsUi.find();
    deps.plugins.renderPlugins();
    deps.mcp.renderServers();
    void deps.skills.load();
    deps.mcp.renderHooks();
    const tools = data.plugins.find(({ kind }) => kind === "builtin")?.capabilities ?? [];
    const descriptions = new Map(data.tools.map(({ name, description }) => [name, description]));
    $("builtin-tools").replaceChildren(...tools.map((name) => record(name, descriptions.get(name))));
    deps.sources.renderSources();
    deps.models.renderModel();
    void deps.keyboard.loadCommands();
    deps.hub.renderIntegrationsOverview();
    deps.permissions.renderSettingsDanger();
    deps.onboarding.renderOnboardingSurface();
    deps.runSlots.sync();
    deps.runLanes.sync();
    deps.runtimePicker.syncControls();
  }
  async function reloadBoot() {
    state.commandsKey = deps.models.effort.key = "";
    const [boot, runtime, shortcuts] = await Promise.all([
      request<BootPayload>("/api/bootstrap"), request<{ descriptors: RuntimeDescriptor[] }>("/api/runtimes"),
      !state.boot && request<{ bindings: ShortcutBindings }>("/api/shortcuts").catch(error => {
        $("shortcut-status").textContent = (error as Error).message;
        return null;
      }),
    ]);
    if (shortcuts) deps.keyboard.shortcutBindings = shortcuts.bindings;
    for (const name of deps.mcp.oauthPolls.keys()) {
      const server = boot.mcp.find((item) => item.name === name);
      if (state.boot?.projectId !== boot.projectId || !server || server.disabled ||
          server.transport !== "http" || server.url !== state.boot?.mcp.find((item) => item.name === name)?.url) deps.mcp.stopOAuth(name);
    }
    const initialBoot = !state.boot;
    state.boot = boot;
    if (initialBoot) {
      deps.composer.restoreSavedDrafts();
      void deps.settings.wallpaper("GET");
    }
    state.runtimes = runtime.descriptors;
    for (const { id, label } of state.runtimes) deps.models.runtimeNames[id] = label;
    state.catalog = null;
    deps.mcp.mcpConnections.clear();
    deps.mcp.mcpToolCounts.clear();
    renderBoot();
    void loadCapabilities();
    if (state.view === "mcp" && !$("mcp-catalog").hidden) void deps.mcp.loadMcpCatalog();
  }
  async function save(update: object) {
    const result = await request<NextRunResult>("/api/preferences", "PUT", update);
    await reloadBoot();
    return result;
  }

  // ---- Integrations ---------------------------------------------------------------

  async function loadCapabilities(runtime = deps.models.activeRuntime()) {
    const view = state.view;
    const type = integrationTypes.get(view);
    if (!type || !state.boot) return;
    const panel = el("section", undefined, "capability-panel");
    panel.setAttribute("aria-label", "Runtime access");
    const title = $(view).querySelector(".section-title")!;
    const previous = $(view).querySelector(".capability-panel");
    const restore = deps.sidebar.rowFocus($(view), "data-capability");
    const tabFocused = previous?.contains(document.activeElement) && document.activeElement!.matches("[data-runtime]");
    if (previous) previous.replaceWith(panel);
    else if (view === "plugins") $("plugin-list").after(panel);
    else title.after(panel);
    const tabs = el("div", undefined, "capability-tabs");
    const list = el("div", "Checking runtime access…");
    const summary = el("span", "", "sr-only");
    summary.setAttribute("role", "status");
    panel.append(summary);
    panel.append(el("h2", "Runtime access"), tabs, list);
    const counts = state.boot.capabilities.activeByRuntime;
    const projectId = activeProject()?.id;
    const params = new URLSearchParams({ runtime, includeInactive: "true" });
    if (projectId) params.set("projectId", projectId);
    const renderTabs = () => tabs.replaceChildren(...state.runtimes!.map(({ id, label }) => {
      const tab = button(label, () => loadCapabilities(id), "runtime-tab");
      tab.dataset.runtime = id;
      tab.prepend(deps.runtimePicker.runtimeLogo(id));
      const dot = el("i", undefined, "runtime-dot");
      dot.dataset.state = counts[id] ? "active" : "off";
      tab.append(dot);
      dot.setAttribute("aria-hidden", "true");
      tab.title = counts[id] ? "Has active integrations" : "No active integrations";
      tab.setAttribute("aria-label", label + (counts[id] ? ", " + counts[id] + " active" : ", none active"));
      tab.setAttribute("aria-pressed", String(runtime === id));
      return tab;
    }));
    renderTabs();
    if (tabFocused) tabs.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
    try {
      const { entries } = await request<{ entries: ResolvedCapability[] }>("/api/capabilities?" + params);
      if (!panel.isConnected) return;
      counts[runtime] = entries.filter((entry) => entry.state === "active").length;
      const restoreTab = deps.sidebar.rowFocus(tabs, "data-runtime");
      renderTabs();
      restoreTab();
      const rows = entries.filter((entry) => entry.type === type).map((entry) => {
        const row = el("div", undefined, "capability-row");
        row.dataset.capability = entry.id;
        const copy = el("div");
        copy.append(el("strong", entry.name));
        if (entry.reason) {
          const reason = el("small", deps.hub.integrationReasonLabel(entry.reason) || entry.reason);
          reason.dataset.reason = entry.reason;
          copy.append(reason);
        }
        const status: IntegrationStatus = entry.state === "active" ? "active"
          : entry.state === "vendor-managed" ? "vendor-managed"
          : entry.state === "unsupported" ? "unavailable"
          : (({ user: "off", disabled: "off", "opt-in": "opt-in", untrusted: "needs-trust",
            "missing-permission": "permission-required", incompatible: "unavailable", conflict: "unavailable",
            dependency: "unavailable", runtime: "unavailable", vendor: "vendor-managed" } as Record<string, IntegrationStatus | undefined>)[entry.reason!] ?? "off");
        const badge = el("span", deps.hub.integrationStatusLabel(status) || entry.reason || entry.state, "capability-status status-chip");
        badge.dataset.status = status;
        if (entry.reason) badge.title = deps.hub.integrationReasonLabel(entry.reason) || entry.reason;
        row.append(copy, badge);
        if (entry.toggleable) {
          const enabled = entry.state === "active";
          const toggle = button("", async () => {
            for (const control of panel.querySelectorAll("button")) control.disabled = true;
            try {
              await request("/api/capabilities", "PATCH", { runtime, projectId, id: entry.id, enabled: !enabled });
              if (entry.type === "mcp") {
                await reloadBoot();
                await loadCapabilities(runtime);
              } else if (await deps.plugins.refreshIntegrationCounts() && entry.type === "hook") deps.mcp.renderHooks();
            } catch (error) {
              notice((error as Error).message);
            } finally {
              if (panel.isConnected && state.view === view) {
                await loadCapabilities(runtime);
                deps.models.renderModel();
              }
            }
          }, "capability-toggle");
          toggle.setAttribute("role", "switch");
          toggle.setAttribute("aria-checked", String(enabled));
          toggle.setAttribute("aria-label", entry.name + " for " + deps.models.runtimeNames[runtime]);
          if (entry.reason) toggle.setAttribute("aria-description", deps.hub.integrationReasonLabel(entry.reason) || entry.reason);
          toggle.disabled = settingsBusy();
          row.append(toggle);
        }
        return row;
      });
      summary.textContent = deps.models.runtimeNames[runtime] + " · " + rows.length + " configured entries";
      list.replaceChildren(...(rows.length ? rows : [el("p", "No configured entries in this project.", "muted")]));
      if (document.activeElement === document.body) restore();
    } catch (error) {
      list.textContent = summary.textContent = (error as Error).message;
      list.append(button("Retry", () => loadCapabilities(runtime)));
    }
  }

  async function discover(server?: string) {
    if (state.busy) return;
    state.busy = true;
    deps.runtimePicker.syncControls();
    const result = $("mcp-result");
    const status = el("p", server ? `Checking ${server}…` : "Checking configured servers…", "muted");
    status.setAttribute("role", "status");
    result.replaceChildren(status);
    if (server) {
      deps.mcp.mcpConnections.delete(server);
      deps.mcp.mcpToolCounts.delete(server);
    } else {
      deps.mcp.mcpConnections.clear();
      deps.mcp.mcpToolCounts.clear();
    }
    let hasResults = false;
    let discoveredTools: ToolInfo[] = [];
    try {
      await stream("/api/tools", { projectId: activeProject()?.id, mcpServer: server }, ({ type, data }) => {
        if (type === "tools") {
          hasResults = true;
          const tools = (data as ToolInfo[]).filter((tool) => tool.name.startsWith("mcp__"));
          discoveredTools = tools;
          status.textContent = tools.length ? `${tools.length} MCP tool${tools.length === 1 ? "" : "s"} available` : "No MCP tools were returned.";
          for (const tool of tools) result.append(deps.renderer.activity(tool.name, tool.description));
        } else if (type === "mcp_connection") {
          deps.mcp.mcpConnections.set((data as McpConnection).name, (data as McpConnection).status);
        } else if (type === "mcp_resources") {
          result.append(deps.renderer.activity(`${(data as McpResources).name} resources`, (data as McpResources).resources.map(({ name, mimeType }) =>
            mimeType ? `${name} · ${mimeType}` : name).join("\n") + ((data as McpResources).truncated ? "\n… Additional resources available" : "")));
        } else if (type === "error" || type === "log") {
          result.append(el("p", typeof data === "string" ? data : pretty(data), "connection-issue"));
        }
      });
      if (hasResults) {
        const checked = server ? [server] : [...deps.mcp.mcpConnections.keys()];
        for (const name of checked) {
          if (deps.mcp.mcpConnections.get(name) !== "connected") continue;
          const prefix = `mcp__${name.replace(/[^a-zA-Z0-9_-]/g, "_")}__`;
          deps.mcp.mcpToolCounts.set(name, discoveredTools.filter(tool => tool.name.startsWith(prefix)).length);
        }
      }
      if (!hasResults) status.textContent = "Connection check ended before returning tools.";
    } catch (error) { status.textContent = (error as Error).message; }
    finally {
      state.busy = false;
      deps.mcp.renderServers();
      deps.mcp.renderMcpCatalog();
      deps.runtimePicker.syncControls();
    }
  }

  // ---- Start ----------------------------------------------------------------------

  function renderBootFailure(error: ApiError) {
    const host = $("boot-state");
    if (!host) return;
    const settings = error?.code === "config_invalid";
    $("workspace-name").textContent = settings ? "Settings error" : "Connection failed";
    $("composer").hidden = true;
    deps.renderer.setEmpty(false);
    host.hidden = false;
    host.replaceChildren(statePanel("error", settings ? "Could not load your settings" : "Could not connect to the local server",
      error?.message || "Check that Code Penguin is still running, then try again.",
      "Retry", () => location.reload()));
  }

  /** Loads the saved state and opens the view from the address, the last run or the last visit. */
  function start() {
    return reloadBoot().then(async () => {
      const id = activeProject()?.id;
      await Promise.all([deps.sidebar.refreshSessions(), deps.sources.refreshMemory(), deps.cockpit.restoreRuns()]);
      deps.chat.reloadSequences.clear();
      const focused = deps.chat.runs.get(deps.chat.focusedRunId!);
      const route = id && state.boot?.viewState?.projectId === id ? state.boot.viewState : null;
      deps.navigation.routeReady = true;
      // On reload, restore the workbench tab and file from the route or durable view
      // state, while an explicitly collapsed panel stays collapsed.
      if (location.hash) {
        const hashed = deps.navigation.hashRoute();
        // A chat opened while startup requests were still in flight must not be cleared by an empty #chat hash.
        if (hashed.view === "chat" && !hashed.chatId && state.session &&
            (!hashed.projectId || hashed.projectId === state.session.projectId)) {
          hashed.chatId = state.session.id;
          if (!hashed.projectId && state.session.projectId) hashed.projectId = state.session.projectId;
        }
        const saved = route && (!hashed.projectId || hashed.projectId === route.projectId) ? route : null;
        const historyState = history.state;
        const collapsed = Boolean(historyState && typeof historyState === "object" &&
          "workbenchTab" in historyState && !historyState.workbenchTab && !historyState.filePath);
        if (saved && !collapsed) {
          if (!hashed.workbenchTab && !hashed.filePath && hashed.details === undefined) {
            hashed.workbenchTab = saved.workbenchTab;
            hashed.filePath = saved.filePath;
          } else if (hashed.workbenchTab && !hashed.filePath && saved.workbenchTab === hashed.workbenchTab) {
            hashed.filePath = saved.filePath;
          }
        }
        const restoreWorkbench = Boolean(hashed.workbenchTab || hashed.filePath || hashed.details);
        await deps.navigation.restoreRoute(hashed, { restoreWorkbench });
      }
      else if (focused?.sessionId && focused.projectId === activeProject()?.id && !state.session) await deps.sidebar.openSession(focused.sessionId);
      else if (route?.view && route.projectId === activeProject()?.id && !state.session) {
        await deps.navigation.restoreRoute(route, { restoreWorkbench: Boolean(route.workbenchTab || route.filePath) });
      }
      else deps.navigation.updateRoute();
      deps.onboarding.onboardingUi.ready = true;
      deps.runtimePicker.syncControls();
      if (!deps.chat.runs.size && state.boot!.firstRun && !deps.onboarding.onboardingState()?.dismissed && !deps.onboarding.onboardingState()?.completedAt) deps.onboarding.openOnboardingWizard();
    }).catch((error) => {
      if (!state.boot) renderBootFailure(error);
      notice((error as Error).message);
    });
  }

  return { save, reloadBoot, renderBoot, loadCapabilities, discover, start };
}
