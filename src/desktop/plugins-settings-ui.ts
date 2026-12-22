import type { PluginCatalogEntry, PluginInstallationStatus } from "../plugins/catalog.js";
import type { InstalledPlugin, PluginInstallOrigin } from "../plugins/index.js";
import type { ClaudeInstalledPlugin, InspectedPlugin, PluginSourceInspection } from "../plugins/installer.js";

type ById = <T extends HTMLElement = HTMLElement>(id: string) => T;
type CreateElement = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => HTMLElementTagNameMap[K];
type CreateButton = (label: string, action: (event: MouseEvent) => unknown, className?: string) => HTMLButtonElement;
type SendRequest = <T = unknown>(path: string, method?: string, data?: unknown, raw?: boolean, signal?: AbortSignal) => Promise<T>;
type Notify = (message: string, severity?: "error" | "warning" | "info" | "success") => void;
type OpenModal = (title: string, action: string, submit: (form: FormData) => unknown, fields?: Node[],
  description?: string, closedBy?: "any" | "closerequest" | "none") => void;

type PluginTab = "installed" | "catalog" | "claude";
/** An inventory entry. Plugins of vendor runtimes have another `kind` and are not listed here. */
type PluginView = Omit<InstalledPlugin, "kind"> & { kind: string; iconUrl?: string };
type CatalogPlugin = PluginCatalogEntry & { installationStatus: PluginInstallationStatus; installedPluginId?: string };
type ClaudeLocalPlugin = ClaudeInstalledPlugin & { iconUrl?: string };
interface PluginCatalog { categories: { id: string; name: string }[]; entries: CatalogPlugin[] }

/** Skill, agent, hook and server totals: counted by the server or taken from the lists. */
interface PillCounts {
  skillCount?: number;
  agentCount?: number;
  hookCount?: number;
  mcpCount?: number;
  skills?: unknown[];
  agents?: unknown[];
  hooks?: unknown[];
  mcpServers?: unknown[];
}
type PillLabel = string | false | null | undefined;

/** One card draws a `CatalogPlugin` or a `ClaudeLocalPlugin`, so only shared fields are required. */
interface PluginCardEntry extends PillCounts, Partial<Pick<CatalogPlugin,
  "provider" | "logoUrl" | "format" | "featured" | "license" | "highlights" | "repository" | "documentationUrl" |
  "installationStatus" | "installedPluginId">>, Partial<Pick<ClaudeLocalPlugin,
  "key" | "version" | "iconUrl" | "scope" | "marketplace" | "alreadyInstalled">> {
  id: string;
  name: string;
  displayName?: string;
  description?: string;
}

interface PluginBoot {
  projectId?: string | null;
  native?: boolean;
  plugins: PluginView[];
  integrations?: unknown;
  skills?: unknown;
  capabilities?: unknown;
}
interface FieldOptions { type?: string; required?: boolean; placeholder?: string; choices?: [value: string, label: string][] }

interface PluginsSettingsDeps {
  $: ById;
  el: CreateElement;
  button: CreateButton;
  icon: (name: string) => SVGSVGElement;
  state: { boot?: PluginBoot | null; operation: boolean; view: string };
  request: SendRequest;
  notice: Notify;
  savedNotice: (message: string, result: unknown) => void;
  statePanel: (state: "loading" | "empty" | "error", title: string, text: string, actionLabel?: string,
    onAction?: () => unknown, options?: { id?: string }) => HTMLElement;
  prependPluginIcon: (parent: HTMLElement, url: string | undefined, className: string) => void;
  modal: OpenModal;
  /** The control is the label's last element. */
  field: (label: string, name: string, value?: string | boolean, options?: FieldOptions) => HTMLLabelElement;
  browsePath: (input: HTMLInputElement, choices: [kind: "file" | "folder", label: string][]) => HTMLElement[];
  record: (title: string, description?: string, actions?: Node[], status?: string) => HTMLElement;
  choices: (select: HTMLSelectElement, values: [value: string, label: string][], preferred?: string) => void;
  describeDisabled: (control: HTMLButtonElement, reason?: string) => void;
  syncControls: () => void;
  reloadBoot: () => Promise<unknown>;
  statusChip: (status: string, reason?: string) => HTMLElement;
  integrationItemFor: (kind: "plugins", id: string) => { status: string; reason?: string } | undefined;
  renderIntegrationsOverview: () => void;
  readonly catalogLink: (label: string, url: string) => HTMLAnchorElement;
  /** Settles once the change in progress has been saved and shown. */
  pluginChange: Promise<void>;
}

export function mountPluginsSettings(deps: PluginsSettingsDeps) {
  const {
    $, el, button, icon, state, request, notice, savedNotice, statePanel, prependPluginIcon,
    modal, field, browsePath, record, choices, describeDisabled, syncControls, reloadBoot,
    statusChip, integrationItemFor, renderIntegrationsOverview,
  } = deps;

  function editorButton(label: string, action: (event: MouseEvent) => unknown, cls?: string) {
    const item = button(label, action, cls);
    item.dataset.edit = "";
    return item;
  }

  function installedRow(id: string) {
    return $("plugin-list").querySelector<HTMLElement>(`[data-plugin="${CSS.escape(id)}"]`);
  }

  function viewInstalledPlugin(id: string) {
    showPluginView("installed");
    const row = installedRow(id);
    row?.scrollIntoView({ block: "center" });
    row?.focus({ preventScroll: true });
  }

  function describePluginCapabilities(plugin?: PluginView) {
    const parts: string[] = [];
    for (const [list, noun] of [
      [plugin?.skills, "skill"], [plugin?.agents, "agent"],
      [plugin?.hooks, "hook"], [plugin?.mcpServers, "MCP server"],
    ] as [unknown[] | undefined, string][]) {
      if (list?.length) parts.push(`${list.length} ${noun}${list.length === 1 ? "" : "s"}`);
    }
    return parts.length ? ` (${parts.join(", ")})` : "";
  }

  async function changePlugin(path: string, method: "POST" | "PUT" | "PATCH" | "DELETE", data?: unknown) {
    if (state.operation) throw new Error("Wait for the current operation to finish.");
    let saved: () => void;
    deps.pluginChange = new Promise<void>(resolve => { saved = resolve; });
    state.operation = true;
    syncControls();
    try {
      const result = await request<{ plugin?: PluginView }>(path, method, data);
      const { plugin } = result;
      // A successful write can change commands, helpers and permissions together.
      // Keep the dialog locked through refresh, but don't resubmit a saved change
      // if refreshing the inventory fails.
      let refreshed = false;
      try {
        await reloadBoot();
        if (!$("plugins-catalog").hidden) await loadPluginView("catalog");
        if (!$("plugins-claude").hidden) await loadPluginView("claude");
        refreshed = true;
      } catch (error) {
        notice(`Plugin change saved. Could not refresh plugins: ${(error as Error).message}`);
      }
      if (refreshed) {
        const label = plugin?.displayName || plugin?.name;
        if (plugin?.error && method !== "DELETE") {
          notice(`Plugin error (${label}): ${plugin.error}`);
        } else if (method === "PATCH" && plugin) {
          savedNotice(plugin.enabled && !plugin.error
            ? `Plugin loaded: ${label}${describePluginCapabilities(plugin)}`
            : `Plugin disabled: ${label}`, result);
        } else if (method === "POST" && plugin) {
          savedNotice(plugin.enabled && !plugin.error
            ? `Plugin loaded: ${label}${describePluginCapabilities(plugin)}`
            : `Plugin installed: ${label}`, result);
        } else if (method === "PUT" && plugin) {
          savedNotice(plugin.enabled && !plugin.error
            ? `Plugin loaded: ${label}${describePluginCapabilities(plugin)}`
            : `Permissions updated for ${label}.`, result);
        } else if (method === "DELETE") {
          savedNotice("Plugin uninstalled.", result);
        }
      }
      const restorePluginFocus = () => {
        if (state.view !== "plugins" || $<HTMLDialogElement>("dialog").open) return;
        if (!$("plugins-installed").hidden) {
          const row = plugin && installedRow(plugin.id);
          (row ?? $("install-plugin")).focus();
        } else {
          const card = [...$("plugins").querySelectorAll<HTMLElement>(".plugin-card")].find(item =>
            item.dataset.pluginId === plugin?.id && !item.closest("[hidden]"));
          card?.focus();
        }
      };
      if ($<HTMLDialogElement>("dialog").open) $<HTMLDialogElement>("dialog").addEventListener("close", restorePluginFocus, { once: true });
      else restorePluginFocus();
    } finally {
      state.operation = false;
      saved!();
      syncControls();
    }
  }

  let integrationRequest = 0;
  async function refreshIntegrationCounts() {
    const boot = state.boot;
    if (!boot) return false;
    const requestId = ++integrationRequest;
    const data = await request<PluginBoot>("/api/bootstrap");
    if (boot !== state.boot || requestId !== integrationRequest || boot.projectId !== data.projectId) return false;
    boot.integrations = data.integrations;
    boot.plugins = data.plugins;
    boot.skills = data.skills;
    boot.capabilities = data.capabilities;
    renderIntegrationsOverview();
    const focused = document.activeElement?.closest<HTMLElement>("[data-plugin]")?.dataset.plugin;
    renderPlugins();
    if (focused) installedRow(focused)?.focus({ preventScroll: true });
    return true;
  }

  function pluginFormat(entry: Pick<PluginCardEntry, "format">) {
    if (entry.format === "openai") return "OpenAI / Codex";
    if (entry.format === "claude-code") return "Claude Code";
    return "";
  }

  function pluginImportSummary(entry: InspectedPlugin) {
    const lines: string[] = [];
    if (entry.format === "openai" && !entry.skillCount && !entry.mcpCount) {
      lines.push("No supported skills or MCP servers were found.");
    }
    if (entry.permissions?.length) lines.push("Requested permissions: " +
      entry.permissions.map(key => permissionNames[key] ?? key).join(", "));
    if (entry.ignored?.length) lines.push("Not imported: " + entry.ignored.join(", "));
    return lines.join("\n");
  }

  function installPlugin() {
    const path = field("GitHub repository, HTTPS URL or local folder", "path", "", {
      required: true, placeholder: "google/elephant-goldfish-model",
    });
    const input = path.lastElementChild as HTMLInputElement;
    const inspectFolder = field("Inspect folder before installing", "marketplace", false, { type: "checkbox" });
    const browse = browsePath(input, [["folder", "Choose folder…"]]);
    const install = (data: unknown) => changePlugin("/api/plugins/install", "POST", data);
    const fields = [path, ...browse, inspectFolder];
    modal("Install plugin", "Install plugin", async form => {
      const source = (form.get("path") as string).trim();
      if (!source) throw new Error("Enter a repository, HTTPS URL or absolute folder path.");
      const local = /^(?:\/|[a-z]:[\\/])/i.test(source);
      if (local && !form.has("marketplace")) {
        try {
          return await install({ path: source });
        } catch (error) {
          // Marketplace-only folders have no root plugin manifest.
          if (!["penguin-plugin.json, .claude-plugin/plugin.json, .codex-plugin/plugin.json or an Agent Plugins plugin.json is required.",
            "penguin-plugin.json or .claude-plugin/plugin.json is required.",
            "Claude plugin manifest needs a lowercase plugin name."].includes((error as Error).message)) throw error;
        }
      }
      $("confirm").textContent = "Inspecting…";
      const controller = new AbortController();
      const cancelInspect = () => controller.abort();
      $<HTMLDialogElement>("dialog").addEventListener("close", cancelInspect, { once: true });
      let inspected: PluginSourceInspection;
      try {
        inspected = await request("/api/plugins/marketplace/inspect", "POST", { source }, false, controller.signal);
      } catch (error) {
        if (controller.signal.aborted && (!input.isConnected || !$<HTMLDialogElement>("dialog").open)) return false;
        throw error;
      } finally {
        $<HTMLDialogElement>("dialog").removeEventListener("close", cancelInspect);
        if (input.isConnected && $<HTMLDialogElement>("dialog").open) $("confirm").textContent = "Install plugin";
      }
      if (controller.signal.aborted || !input.isConnected || !$<HTMLDialogElement>("dialog").open) return false;
      const { plugins, marketplace } = inspected;
      if (source !== input.value.trim()) throw new Error("The source changed. Check it and try again.");
      if (!plugins.length) throw new Error("No plugins found at this source.");
      if (plugins.length === 1) {
        const [entry] = plugins;
        if (!entry.installable) throw new Error(entry.error || "This plugin cannot be installed.");
        if (entry.alreadyInstalled) throw new Error(`${entry.name} is already installed.`);
        const data = marketplace ? { source, pluginName: entry.name } : { source };
        if (entry.format !== "openai") return install(data);
        modal(entry.displayName || entry.name, "Install plugin", () => install(data),
          [pluginPills(entry, [pluginFormat(entry)]), el("p", pluginImportSummary(entry), "plugin-import-summary")],
          "The plugin starts disabled. Review permissions before enabling it.");
        return false;
      }
      const picker = field("Plugin", "pluginName", "", { required: true, choices: [["", "Choose a plugin…"]] });
      const select = picker.lastElementChild as HTMLSelectElement;
      const detail = el("p", "", "muted");
      detail.id = "plugin-choice-description";
      const summary = el("p", "", "plugin-import-summary");
      summary.id = "plugin-choice-summary";
      detail.setAttribute("role", "status");
      select.setAttribute("aria-describedby", detail.id + " " + summary.id);
      for (const entry of plugins) {
        const status = entry.alreadyInstalled ? " · Installed" : !entry.installable ? " · Unavailable" : "";
        const option = new Option([entry.displayName || entry.name, pluginFormat(entry)].filter(Boolean).join(" · ") + status, entry.name);
        option.disabled = entry.alreadyInstalled || !entry.installable;
        select.add(option);
      }
      select.onchange = () => {
        const entry = plugins.find(entry => entry.name === select.value);
        detail.textContent = entry?.description ?? "";
        summary.textContent = entry ? pluginImportSummary(entry) : "";
      };
      if (!plugins.some(entry => entry.installable && !entry.alreadyInstalled)) detail.textContent = "No new plugins available.";
      modal("Choose a plugin", "Install plugin", choice => install({ source, pluginName: choice.get("pluginName") }),
        [picker, detail, summary], marketplace!.displayName || marketplace!.name);
      select.focus();
      return false;
    }, fields, "Install Claude Code or OpenAI / Codex plugins from a repository or local folder. New plugins start disabled.");
  }

  const permissionNames: Record<string, string> = {
    "tools.register": "Register tools", "commands.register": "Register commands",
    "agents.register": "Register helper agents", "mcp.register": "Register MCP servers",
    "hooks.register": "Register hooks", "ui.register": "Register interface elements",
    "filesystem.read": "Read files", "filesystem.write": "Write files",
    network: "Access the network", "shell.execute": "Run shell commands",
  };

  function pluginPermissions(plugin: PluginView) {
    const fields = plugin.permissions.map((permission) => {
      const label = field(permissionNames[permission] ?? permission, "granted", plugin.grantedPermissions.includes(permission), { type: "checkbox" });
      (label.lastElementChild as HTMLInputElement).value = permission;
      label.prepend(label.lastElementChild!);
      label.append(el("small", permission));
      label.className = "plugin-permission";
      return label;
    });
    modal(`Permissions for ${plugin.name}`, "Save permissions", (form) =>
      changePlugin(`/api/plugins/${plugin.id}/permissions`, "PUT", { granted: form.getAll("granted") }), fields,
    plugin.enabled ? "Revoking a requested permission also disables this plugin." : "Grant every requested permission to enable this plugin.");
  }

  function pluginLogo(url?: string) {
    const logo = el("span", undefined, "catalog-logo");
    logo.setAttribute("aria-hidden", "true");
    prependPluginIcon(logo, url, "plugin-icon");
    if (!logo.firstChild) logo.append(icon("plugin"));
    return logo;
  }

  function pluginLink(parent: HTMLElement, label: string, url?: string) {
    if (!url) return;
    const link = deps.catalogLink(label, url);
    if (link.hasAttribute("href")) parent.append(link);
  }

  function pluginPills(entry: PillCounts, labels: PillLabel[] = []) {
    const pills = el("div", undefined, "plugin-meta-pills");
    for (const [count, noun] of [
      [entry.skillCount ?? entry.skills?.length, "skill"], [entry.agentCount ?? entry.agents?.length, "agent"],
      [entry.hookCount ?? entry.hooks?.length, "hook"], [entry.mcpCount ?? entry.mcpServers?.length, "MCP server"],
    ] as [number | undefined, string][]) {
      if (count) labels.push(`${count} ${noun}${count === 1 ? "" : "s"}`);
    }
    for (const label of labels.filter(Boolean) as string[]) pills.append(el("span", label));
    return pills;
  }

  function pluginOrigin(origin?: PluginInstallOrigin) {
    if (origin?.catalogId) return "catalog: " + origin.catalogId;
    if (origin?.kind === "claude-import") return "Claude Code import";
    if (origin?.kind === "github") return "github: " + origin.repo;
    if (origin?.kind === "git") return "git: " + origin.url;
    return "local";
  }

  function renderPlugins() {
    const installed = state.boot!.plugins.filter(({ kind }) => kind === "penguin").sort((a, b) => a.name.localeCompare(b.name));
    const list = $("plugin-list");
    list.replaceChildren(...installed.map((plugin) => {
      const path = `/api/plugins/${plugin.id}`;
      const toggle = button(plugin.enabled ? "Disable" : "Enable", () =>
        changePlugin(path, "PATCH", { enabled: !plugin.enabled }).catch((error: Error) => notice(error.message)));
      const granted = plugin.permissions.filter((permission) => plugin.grantedPermissions.includes(permission)).length;
      toggle.disabled = !plugin.enabled && (!plugin.compatible || granted !== plugin.permissions.length);
      if (toggle.disabled) {
        toggle.title = plugin.compatibilityError || "Grant every requested permission to enable this plugin.";
        describeDisabled(toggle, toggle.title);
      }
      const actions = [toggle];
      if (plugin.permissions.length) actions.push(button("Permissions…", () => pluginPermissions(plugin)));
      actions.push(button("Uninstall", () => modal(`Uninstall ${plugin.name}?`, "Uninstall plugin", () =>
        changePlugin(path, "DELETE"), [], "Remove the installed copy and its saved permissions from Penguin."), "danger"));
      const status = plugin.error ? "Unavailable" : !plugin.compatible ? "Incompatible" : plugin.enabled ? "Enabled" : "Disabled";
      const row = record(plugin.displayName || plugin.name, plugin.description, actions, status);
      row.tabIndex = -1;
      row.classList.add("plugin-card");
      row.dataset.plugin = plugin.id;
      const details = row.firstElementChild!;
      const title = details.firstElementChild!;
      const item = integrationItemFor("plugins", "plugin:" + plugin.id);
      const statusKey = item?.status ?? (plugin.error || !plugin.compatible ? "unavailable" : !plugin.enabled ? "off" : "active");
      title.append(" ", statusChip(statusKey, item?.reason));
      title.prepend(pluginLogo(plugin.iconUrl));
      if (!plugin.error) {
        title.append(el("span", `v${plugin.version}`, "plugin-version"));
        const meta = el("p", [plugin.author?.name, pluginOrigin(plugin.installOrigin)].filter(Boolean).join(" · "), "plugin-meta");
        pluginLink(meta, "Homepage", plugin.homepage);
        pluginLink(meta, "Repository", plugin.repository);
        details.append(meta, pluginPills(plugin, [plugin.enabled && !plugin.error && "Plugin loaded", pluginFormat(plugin)]));
        if (plugin.format === "openai" && !plugin.skills?.length && !plugin.mcpServers?.length) {
          details.append(el("p", "No supported skills or MCP servers were found.", "plugin-issue"));
        }
        if (plugin.ignored?.length) {
          const ignored = el("details", undefined, "plugin-ignored");
          ignored.append(el("summary", `Ignored (${plugin.ignored.length})`));
          for (const reason of plugin.ignored) ignored.append(el("p", reason));
          details.append(ignored);
        }
        details.append(el("small", plugin.permissions.length ? `${granted} of ${plugin.permissions.length} permissions granted` : "No permissions requested"));
      }
      if (plugin.compatibilityError) details.append(el("p", plugin.compatibilityError, "plugin-issue"));
      return row;
    }));
    if (!installed.length) {
      list.append(statePanel("empty", "No plugins installed",
        "No plugins installed. Browse the catalog or install from a repository or folder.",
        state.boot!.native ? "Install plugin…" : "Browse catalog",
        () => state.boot!.native ? installPlugin() : showPluginView("catalog"), { id: "plugins-empty" }));
    }
  }

  let pluginCatalog: PluginCatalog | undefined;
  let pluginViewRequest = 0;

  function showPluginView(view: PluginTab) {
    for (const tab of document.querySelectorAll(".plugin-views button")) {
      const id = tab.getAttribute("aria-controls");
      const selected = id === "plugins-" + view;
      tab.setAttribute("aria-pressed", String(selected));
      $(id!).hidden = !selected;
    }
    if (view !== "installed") void loadPluginView(view);
  }

  async function loadPluginView(view: PluginTab): Promise<void> {
    const current = ++pluginViewRequest;
    const catalog = view === "catalog";
    const list = $(`plugin-${view}-list`);
    const status = $(`plugin-${view}-status`);
    const category = $<HTMLSelectElement>("plugin-catalog-category");
    if (catalog) {
      pluginCatalog = undefined;
      category.disabled = true;
    }
    list.replaceChildren();
    status.textContent = catalog ? "Loading catalog…" : "Looking for local Claude Code plugins…";
    status.dataset.state = "loading";
    list.replaceChildren(statePanel("loading", catalog ? "Loading plugin catalog…" : "Looking for local Claude Code plugins…", ""));
    try {
      const data = await request<PluginCatalog & { plugins: ClaudeLocalPlugin[] }>(catalog ? "/api/plugins/catalog" : "/api/plugins/claude-local");
      if (current !== pluginViewRequest) return;
      status.dataset.state = "";
      if (catalog) {
        pluginCatalog = data;
        choices(category, [["", "All categories"], ...data.categories.map(({ id, name }): [string, string] => [id, name])], category.value);
        category.disabled = false;
        renderPluginCatalog();
      } else {
        status.textContent = data.plugins.length ? "Import a disabled copy without changing Claude Code." : "No local Claude Code plugins found.";
        if (data.plugins.length) list.replaceChildren(...data.plugins.map(entry => pluginCard(entry, false)));
        else list.replaceChildren(statePanel("empty", "No local Claude Code plugins found",
          "Local Claude Code plugin folders appear here when they are available on this machine.",
          "Refresh", () => loadPluginView(view)));
      }
    } catch (error) {
      if (current !== pluginViewRequest) return;
      status.textContent = "";
      status.dataset.state = "error";
      list.replaceChildren(statePanel("error", "Could not load plugins", (error as Error).message, "Retry", () => loadPluginView(view)));
    }
  }

  function renderPluginCatalog() {
    if (!pluginCatalog) return;
    const category = $<HTMLSelectElement>("plugin-catalog-category").value;
    const format = $<HTMLSelectElement>("plugin-catalog-format").value;
    const query = $<HTMLInputElement>("plugin-catalog-search").value.trim().toLowerCase();
    const entries = pluginCatalog.entries.filter(entry => (!category || entry.category === category) && (!format || entry.format === format) &&
      [entry.id, entry.name, entry.description, entry.provider.name, pluginFormat(entry), ...(entry.highlights ?? [])].join(" ").toLowerCase().includes(query));
    $("plugin-catalog-status").textContent = entries.length
      ? `${entries.length} plugin${entries.length === 1 ? "" : "s"}` : "No matching plugins.";
    $("plugin-catalog-status").dataset.state = entries.length ? "" : "empty";
    $("plugin-catalog-list").replaceChildren(...(entries.length ? entries.map(entry => pluginCard(entry, true)) : [
      statePanel("empty", "No matching plugins", "Try a different search, format or category.", "Clear filters", () => {
        $<HTMLInputElement>("plugin-catalog-search").value = "";
        $<HTMLSelectElement>("plugin-catalog-category").value = "";
        $<HTMLSelectElement>("plugin-catalog-format").value = "";
        renderPluginCatalog();
      }),
    ]));
  }

  function pluginCard(entry: PluginCardEntry, catalog: boolean) {
    const card = el("article", undefined, "catalog-entry plugin-card");
    card.dataset.pluginId = entry.installedPluginId ?? entry.id;
    card.tabIndex = -1;
    const header = el("header");
    const title = el("div");
    title.append(el("h3", entry.displayName || entry.name));
    title.append(el("p", catalog ? `${entry.provider!.name} · ${entry.provider!.type}` : `v${entry.version}`, "muted"));
    header.append(pluginLogo(catalog ? entry.logoUrl : entry.iconUrl), title);
    const installed = catalog ? entry.installationStatus !== "not-installed" : entry.alreadyInstalled;
    const labels = catalog ? [pluginFormat(entry), entry.featured && "Featured", entry.license,
      installed && (entry.installationStatus === "enabled" ? "Enabled" : "Installed")] : [entry.scope, entry.marketplace];
    card.append(header, pluginPills(entry, labels));
    if (entry.description) card.append(el("p", entry.description));
    if (entry.highlights?.length) {
      const highlights = el("ul");
      highlights.append(...entry.highlights.map(text => el("li", text)));
      card.append(highlights);
    }
    const actions = el("div", undefined, "row-actions");
    if (catalog) {
      pluginLink(actions, "Repository", entry.repository);
      pluginLink(actions, "Documentation", entry.documentationUrl);
    }
    if (installed) {
      if (catalog) actions.append(button("View installed", () => viewInstalledPlugin(entry.installedPluginId!)));
      else actions.append(el("span", "Installed", "status enabled"));
    } else {
      const label = catalog ? "Install" : "Import";
      const install = button(label, async () => {
        install.disabled = true;
        install.textContent = catalog ? "Installing…" : "Importing…";
        try {
          await changePlugin("/api/plugins/install", "POST", catalog ? { catalogId: entry.id } : { claudeLocalKey: entry.key });
        } catch (error) {
          notice((error as Error).message);
          install.disabled = false;
          install.textContent = label;
          if (install.isConnected) install.focus();
        }
      }, "primary");
      install.setAttribute("aria-label", `${label} ${entry.displayName || entry.name}`);
      actions.append(install);
    }
    card.append(actions);
    return card;
  }

  return {
    editorButton, viewInstalledPlugin, refreshIntegrationCounts, installPlugin,
    renderPlugins, showPluginView, loadPluginView, renderPluginCatalog,
  };
}
