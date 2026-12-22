import type { PluginManifest } from "../plugins/index.js";
import type { CatalogKind } from "./catalog.js";
import type { ChatCommand } from "./chat.js";
import type { IntegrationItem, IntegrationKind, IntegrationsModel, IntegrationStatusResult } from "./integrations.js";
import type { SearchItem, SearchKind } from "./search.js";
import type { Notice } from "./workbench-file-actions.js";

/** IDs of index.html always exist. Name the element type for anything beyond `HTMLElement`. */
type DomQuery = <T extends HTMLElement = HTMLElement>(id: string) => T;
type ElementFactory = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string | null, cls?: string) => HTMLElementTagNameMap[K];
type ButtonFactory = (label: string, action: (event: PointerEvent) => unknown, cls?: string) => HTMLButtonElement;
type IconFactory = (name: string) => SVGSVGElement;
type RequestFn = <T>(path: string, method?: string, data?: object) => Promise<T>;
type StatePanelFactory = (state: string, title: string, text?: string, actionLabel?: string,
  onAction?: (event: PointerEvent) => void) => HTMLElement;

type Counts = Record<string, number>;

/** One integration as the hub lists it. The fallback built from the bootstrap knows only the required fields. */
interface HubItem extends Pick<IntegrationItem, "id" | "name" | "toggleable">, Partial<Pick<IntegrationItem, "reasonLabel" | "runtimes">> {
  status: string;
  reason?: string;
}
interface HubGroup { items: HubItem[]; total: number; counts: Counts; byRuntime: Record<string, Counts> }
/** Availability of a server at one step on its way into a chat. */
type StepResult = Pick<HubItem, "status" | "reason">;
interface KindMeta { key: IntegrationKind; label: string; icon: string; description: string }

interface McpServer {
  name: string;
  disabled?: boolean;
  custom?: boolean;
  scope?: "global" | "project" | "config";
  enabledInProject?: boolean;
  projectOptIn?: boolean;
  credentialSource?: string;
}
/** Older bootstraps report `state` and `reason`; the current one leaves them out. */
interface BootSkill { id?: string; name: string; enabled?: boolean; trusted?: boolean; state?: string; reason?: string }
interface BootHook { id?: string; event: string; status?: string; toggleable?: boolean }
/** An installed plugin (`kind: "penguin"`) or an inventory entry, which lacks the optional fields. */
interface BootPlugin extends Partial<Pick<PluginManifest, "displayName" | "permissions">> {
  kind: string;
  id: string;
  name: string;
  enabled: boolean;
  grantedPermissions?: string[];
  compatible?: boolean;
  error?: string;
}

interface HubState {
  boot: {
    native: boolean;
    integrations?: IntegrationsModel;
    mcp?: McpServer[];
    skills?: BootSkill[];
    hooks?: BootHook[];
    plugins?: BootPlugin[];
  } | null;
  runtimes?: Array<{ id: string; label: string }>;
  session: { id?: string } | null;
  commands: ChatCommand[];
  view: string;
}

interface CatalogEntry {
  kind: CatalogKind;
  id: string;
  name: string;
}
interface ThemeEntry extends CatalogEntry { theme: { appearance: string } }
/** A suggested model carries the values that fill in the provider form. */
interface ModelEntry extends CatalogEntry { configuration: { providerName: string; baseUrl: string; modelId: string } }

interface CatalogOptions {
  modelFamilyLogo: ModelFamilyLogo;
  hosts: NodeListOf<HTMLElement>;
  el: ElementFactory;
  button: ButtonFactory;
  icon: IconFactory;
  statePanel: StatePanelFactory;
  request: RequestFn;
  native: () => boolean;
  sources: () => HTMLElement[];
  /** Runs after the server installed an entry and returns the message to show. */
  install: {
    theme: (entry: ThemeEntry) => Promise<string>;
    mcp: (entry: CatalogEntry) => Promise<string>;
    plugin: () => Promise<string>;
    skill: () => Promise<string>;
  };
  manage: (entry: CatalogEntry) => string | null | undefined;
}
interface CatalogUi {
  open: () => void;
  reveal: (anchor: string) => void;
  entities: (open: (kind: CatalogKind, key: string) => void) =>
    Array<{ title: string; section: string; terms: string; tags: string[]; run: () => void }>;
}

type ModelFamilyLogo = (modelId: string | null | undefined, modelName?: string, fallback?: string) => string;

interface LayoutAction {
  id: string;
  key?: string;
  symbol: string;
  label: string;
  scope: string;
  available: () => boolean;
  run: () => void;
}

/** A row of the command palette. Search hits name their target; `run` is absent when the palette opens it. */
export interface PaletteAction {
  id: string;
  label: string;
  sublabel: string;
  symbol: string;
  run?: () => void;
  kind?: "command" | "message" | "chat" | "file" | "settings" | "integration";
  command?: string;
  chatId?: string;
  eventIndex?: number;
  snippet?: string;
  filePath?: string;
  settingsSection?: string;
  anchor?: string | null;
  view?: IntegrationKind;
  integrationId?: string;
  status?: string;
  statusLabel?: string;
  reason?: string | null;
  reasonLabel?: string;
}

/** Target of a search hit. `paletteHit` checks every field before it uses one. */
interface HitPayload {
  chatId?: string;
  eventIndex?: number;
  view?: IntegrationKind;
  filePath?: unknown;
  command?: unknown;
  settingsSection?: unknown;
  anchor?: unknown;
  integrationId?: unknown;
  status?: unknown;
  reason?: unknown;
}

interface ProviderProfile { id: string; label: string; baseUrl: string }
interface ProviderDialogOptions { suggestion: { label: string; baseUrl: string; model: string }; onSaved: () => void }

export interface IntegrationsHubDeps {
  $: DomQuery;
  el: ElementFactory;
  button: ButtonFactory;
  icon: IconFactory;
  state: HubState;
  request: RequestFn;
  notice: Notice;
  statePanel: StatePanelFactory;
  activeProject: () => { id: string } | undefined;
  reasonLabels: Record<string, string | undefined>;
  /** Remembers the focused row and returns a function that focuses it again. */
  rowFocus: (list: HTMLElement, attribute: string) => () => void;
  show: (view: string, options?: { push?: boolean }) => void;
  settingsBusy: () => boolean;
  manageTrust: () => void;
  mountCatalog: (options: CatalogOptions) => CatalogUi;
  modelFamilyLogo: ModelFamilyLogo;
  reloadBoot: () => Promise<void>;
  save: (update: { kind: string; name: string }) => Promise<unknown>;
  syncControls: () => void;
  runtimeNames: Record<string, string | undefined>;
  runtimeLogo: (id: string) => SVGSVGElement;
  runtimeInfo: () => { features: { commands: boolean } } | undefined;
  focusComposer: () => void;
  layoutCommands: ($: DomQuery) => LayoutAction[];
  shortcut: (key: string) => string;
  destinationOf: (leaf: string) => string | undefined;
  newChat: (create?: boolean) => void;
  cycleDetailLevel: () => void;
  selectSettings: (section: string, anchor?: string | null) => void;
  displayText: (value: unknown) => string;
  routeChatId: RegExp;
  routeSection: RegExp;
  routeAnchor: RegExp;
  settingsUi: { refresh: () => void };
  skills: { filter: () => void };
  renderAppearance: { themes: { applied: (id: string) => Promise<void>; currentName: () => string | undefined; choose: (id: string) => void } };
  profiles: () => ProviderProfile[];
  providerDialog: (profile: ProviderProfile | undefined, options: ProviderDialogOptions) => void;
  mcpDialog: (server?: McpServer) => void;
  hookDialog: () => void;
  installPlugin: () => void;
  showPluginView: (view: string) => void;
  showMcpCatalog: (open: boolean) => void;
  importSkill: () => void;
  editorButton: ButtonFactory;
  renderServers: () => void;
  threads: { picker: () => void };
  workbench: { reveal: (name: string) => void };
  transcriptDetail: string;
}

export function mountIntegrationsHub(deps: IntegrationsHubDeps) {
  const {
    $, el, button, icon, state, request, notice, statePanel, activeProject, reasonLabels, rowFocus,
    show, settingsBusy, manageTrust, mountCatalog, modelFamilyLogo, reloadBoot, save, syncControls,
    runtimeNames, runtimeLogo, runtimeInfo, focusComposer, layoutCommands, shortcut, destinationOf,
    newChat, cycleDetailLevel, selectSettings, displayText, routeChatId, routeSection, routeAnchor,
  } = deps;

  const integrationStatusFallback: Record<string, string | undefined> = {
    active: "Active", off: "Off", "opt-in": "Opt-in required", "needs-trust": "Needs project trust",
    "permission-required": "Permission required", unavailable: "Unavailable",
    "needs-setup": "Needs setup", "vendor-managed": "Managed by runtime",
  };
  function integrationModel() {
    return state.boot?.integrations ?? null;
  }
  function integrationStatusLabel(status?: string) {
    return (integrationModel()?.statusLabels as Record<string, string | undefined> | undefined)?.[status!] ?? integrationStatusFallback[status!] ?? status ?? "";
  }
  function integrationReasonLabel(reason?: string) {
    if (!reason) return "";
    return (integrationModel()?.reasonLabels as Record<string, string | undefined> | undefined)?.[reason] ?? reasonLabels[reason] ?? "";
  }

  const integrationStatusOrder = [
    "active", "opt-in", "needs-trust", "permission-required", "needs-setup", "off", "unavailable", "vendor-managed",
  ];
  const integrationKinds: KindMeta[] = [
    { key: "mcp", label: "MCP servers", icon: "mcp", description: "External servers shared across projects and runtimes." },
    { key: "skills", label: "Skills", icon: "skills", description: "Instructions and slash commands available to chats." },
    { key: "hooks", label: "Hooks", icon: "hook", description: "Shell commands that run on lifecycle events." },
    { key: "plugins", label: "Plugins", icon: "plugin", description: "Installed extensions with explicit permissions." },
  ];

  const statusIcons: Record<string, string | undefined> = {
    active: "check", "opt-in": "hand", "needs-trust": "shield", "permission-required": "shield", "needs-setup": "warning",
    unavailable: "close", error: "close", "vendor-managed": "gear",
  };
  const attentionStatuses = ["needs-trust", "permission-required", "needs-setup", "unavailable"];

  // The one status label used everywhere. Icon, text and tooltip never rely on color alone.
  function statusChip(status?: string, reason?: string, label?: string) {
    const key = status || "off";
    const name = label ?? (integrationStatusLabel(key) || key);
    const chip = el("span", name, "status-chip");
    chip.dataset.status = key;
    if (statusIcons[key]) chip.prepend(icon(statusIcons[key]!));
    if (reason) {
      chip.dataset.reason = reason;
      chip.title = integrationReasonLabel(reason) || integrationReasonLabel(key) || reason;
      chip.setAttribute("role", "img");
      chip.ariaLabel = chip.title === name ? name : name + ": " + chip.title;
    }
    return chip;
  }

  function emptyIntegrationCounts(): Counts {
    const statuses = integrationModel()?.statuses ?? integrationStatusOrder;
    return Object.fromEntries(statuses.map((status) => [status, 0]));
  }

  function fallbackIntegrationGroup(kind: IntegrationKind): HubGroup {
    const counts = emptyIntegrationCounts();
    const add = (status: string) => { counts[status] = (counts[status] ?? 0) + 1; };
    let items: HubItem[] = [];
    if (state.boot) {
      if (kind === "mcp") {
        items = (state.boot.mcp ?? []).map((server) => {
          const status = server.disabled ? "off" : server.projectOptIn ? "opt-in"
            : server.enabledInProject === false ? "off"
            : server.credentialSource === "required" ? "needs-setup" : "active";
          add(status);
          return { id: "mcp:" + server.name, name: server.name, status, toggleable: true };
        });
      } else if (kind === "skills") {
        items = (state.boot.skills ?? []).map((skill) => {
          const status = skill.enabled === false || skill.state === "untrusted" && skill.reason === "user" ? "off"
            : skill.trusted === false || skill.state === "untrusted" ? "needs-trust" : "active";
          add(status);
          return { id: "skill:" + (skill.id ?? skill.name), name: skill.name ?? skill.id!, status, toggleable: true };
        });
      } else if (kind === "hooks") {
        items = (state.boot.hooks ?? []).map((hook, index) => {
          const status = hook.status ?? "active";
          add(status);
          return { id: hook.id ?? "hook:" + index, name: hook.event, status, toggleable: Boolean(hook.toggleable) };
        });
      } else {
        items = (state.boot.plugins ?? []).filter((plugin) => plugin.kind === "penguin").map((plugin) => {
          const granted = (plugin.permissions ?? []).filter((permission) => plugin.grantedPermissions?.includes(permission)).length;
          const status = plugin.error || !plugin.compatible ? "unavailable"
            : !plugin.enabled ? ((plugin.permissions?.length && granted! < plugin.permissions.length) ? "permission-required" : "off")
            : "active";
          add(status);
          return { id: "plugin:" + plugin.id, name: plugin.displayName || plugin.name, status, toggleable: true };
        });
      }
    }
    return { items, total: items.length, counts, byRuntime: {} };
  }

  function integrationGroupFor(kind: IntegrationKind): HubGroup {
    const model = integrationModel();
    return model?.[kind] ?? fallbackIntegrationGroup(kind);
  }

  function integrationItemFor(kind: IntegrationKind, id: string) {
    const group = integrationModel()?.[kind];
    return group?.items?.find((item) => item.id === id);
  }

  function integrationActionMeta(kind: IntegrationKind) {
    const native = Boolean(state.boot?.native);
    if (kind === "mcp") return native
      ? { label: "Add server", run: () => deps.mcpDialog() }
      : { label: "Open MCP servers", run: () => show("mcp") };
    if (kind === "skills") return native
      ? { label: "Add skill", run: () => { const control = $<HTMLButtonElement>("add-skill"); if (control && !control.disabled) control.click(); else show("skills"); } }
      : { label: "Open skills", run: () => show("skills") };
    if (kind === "hooks") return native
      ? { label: "Add hook", run: () => deps.hookDialog() }
      : { label: "Open hooks", run: () => show("hooks") };
    return native
      ? { label: "Install plugin", run: () => deps.installPlugin() }
      : { label: "Open plugins", run: () => { show("plugins"); deps.showPluginView("catalog"); } };
  }

  function integrationSummary(kinds = integrationKinds) {
    let total = 0, active = 0;
    const attention: Array<HubItem & { kind: IntegrationKind }> = [];
    for (const { key } of kinds) {
      const { items = [], total: count = 0, counts = {} } = integrationGroupFor(key);
      total += count;
      active += counts.active ?? 0;
      attention.push(...items.filter(item => attentionStatuses.includes(item.status)).map(item => ({ ...item, kind: key })));
    }
    return { total, active, attention };
  }

  // A plain sentence per page. Counts stay out of headers and the sidebar.
  function renderHubState() {
    for (const host of document.querySelectorAll<HTMLElement>("[data-hub-state]")) {
      const kind = host.dataset.hubState;
      const meta = integrationKinds.find(({ key }) => key === kind);
      const { total, active, attention } = integrationSummary(meta ? [meta] : undefined);
      const noun = meta?.label ?? "Integrations";
      if (attention.length) {
        const pill = button("Needs attention", () => {
          openIntegration(attention[0].kind, attention[0].id);
        }, "attention-pill");
        pill.prepend(icon("warning"));
        pill.title = "Open " + attention[0].name;
        host.replaceChildren(pill, el("span", attention.length === 1 ? attention[0].name + " needs an action before it can be used." : "Some entries need an action before they can be used."));
      } else {
        host.replaceChildren(el("span", !total ? noun + " are not configured yet."
          : active ? noun + " are ready to use." : noun + " are configured but turned off."));
      }
    }
    const pill = document.querySelector<HTMLElement>("[data-attention-pill]")!;
    const { attention } = integrationSummary();
    pill.hidden = !attention.length;
    pill.textContent = attention.length ? "Needs attention" : "";
  }

  /** Share of each status as a ring. The list next to it says the same in words. */
  function statusRing(meta: KindMeta, counts: Counts, statuses: readonly string[]) {
    const total = statuses.reduce((sum, status) => sum + counts[status], 0);
    const ring = el("div", undefined, "status-ring");
    let position = 0;
    const stops = statuses.map(status => {
      const start = position;
      position += counts[status] / total * 100;
      const color = status === "active" ? "var(--success)" : status === "unavailable" ? "var(--danger)"
        : attentionStatuses.includes(status) || status === "opt-in" ? "var(--warning)" : "var(--border-strong)";
      return `${color} ${start.toFixed(2)}% ${position.toFixed(2)}%`;
    });
    if (total) ring.style.setProperty("--ring", `conic-gradient(${stops.join(", ")})`);
    ring.setAttribute("aria-hidden", "true");
    ring.append(icon(meta.icon));
    return ring;
  }

  function renderIntegrationsOverview() {
    if (!state.boot) return;
    const statuses = (integrationModel()?.statuses ?? integrationStatusOrder) as readonly string[];
    const { total, active, attention } = integrationSummary();
    for (const meta of integrationKinds) {
      const host = document.querySelector(`[data-settings-integration="${meta.key}"]`);
      if (!host) continue;
      const own = integrationSummary([meta]);
      host.replaceChildren(own.attention.length ? statusChip(own.attention[0].status)
        : statusChip(own.active ? "active" : "off", undefined, own.active ? undefined : own.total ? undefined : "Not configured"));
    }
    const dot = $("integration-status");
    dot.dataset.state = attention.length ? "attention" : active ? "active" : "off";
    dot.title = dot.ariaLabel = attention.length ? "Needs attention" : active ? "Active" : total ? "Off" : "Not configured";
    $("settings-integrations-summary").textContent = !total ? "No integrations are configured yet. Open a category to add or enable one."
      : attention.length ? "Some integrations need an action before they can be used." : "Configured integrations are ready.";
    renderHubState();
    for (const host of document.querySelectorAll<HTMLElement>(".integrations-overview")) {
      const restore = rowFocus(host, "data-integration-kind");
      host.replaceChildren(...integrationKinds.map((meta) => {
        const counts = integrationGroupFor(meta.key).counts ?? {};
        const shown = statuses.filter((status) => (counts[status] ?? 0) > 0);
        const card = el("article", undefined, "integration-card");
        card.dataset.integrationKind = meta.key;
        const head = el("header", undefined, "integration-card-head");
        const title = button(meta.label, () => show(meta.key), "integration-card-title");
        title.setAttribute("aria-label", "Open " + meta.label);
        head.append(statusRing(meta, counts, shown), title);
        const chips = el("div", undefined, "integration-card-chips");
        if (shown.length) {
          chips.append(...shown.map(status => statusChip(status, undefined, `${integrationStatusLabel(status) || status} · ${counts[status]}`)));
        } else {
          const chip = statusChip("off", undefined, "Not configured");
          chip.title = "Nothing configured yet.";
          chips.append(chip);
        }
        const actionMeta = integrationActionMeta(meta.key);
        const action = button(actionMeta.label, actionMeta.run, "state-action");
        action.dataset.integrationAction = meta.key;
        action.disabled = state.boot!.native && meta.key !== "skills" && settingsBusy();
        card.append(head, el("p", meta.description, "muted"), chips, action);
        return card;
      }));
      restore();
    }
    $("hub-attention").hidden = !attention.length;
    $("hub-attention-list").replaceChildren(...attention.map(item => {
      const meta = integrationKinds.find(({ key }) => key === item.kind)!;
      const row = el("div", undefined, "attention-row");
      const copy = el("div");
      copy.append(el("strong", item.name), el("small", meta.label + " · " + (item.reasonLabel || integrationReasonLabel(item.reason) || integrationStatusLabel(item.status))));
      const trust = item.status === "needs-trust";
      row.append(icon(meta.icon), copy, statusChip(item.status, item.reason),
        button(trust ? "Review trust" : "Open", trust ? manageTrust : () => openIntegration(item.kind, item.id)));
      return row;
    }));
    deps.settingsUi.refresh();
  }

  // ---- Hub: one filter row per list, and one catalog for every kind -----------
  const hubFilters = new Map([["mcp", "all"], ["skills", "all"], ["hooks", "all"]]);
  const hubFilterOptions = [["all", "All"], ["active", "Active"], ["attention", "Needs attention"], ["off", "Off"]];
  function setHubFilter(view: string, value: string) {
    hubFilters.set(view, value);
    if (view === "skills") deps.skills.filter();
    else applyHubFilter(view);
  }
  function applyHubFilter(view: string) {
    const host = document.querySelector<HTMLElement>(`[data-hub-filters="${view}"]`)!;
    const rows = [...$(view).querySelectorAll<HTMLElement>("[data-integration-status]")];
    const value = hubFilters.get(view);
    const matches = (status: string) => value === "all" || (value === "attention" ? attentionStatuses.includes(status) || status === "opt-in"
      : value === "off" ? ["off", "vendor-managed"].includes(status) : status === value);
    let visible = 0;
    for (const row of rows) {
      row.hidden = !matches(row.dataset.integrationStatus!) || row.dataset.searchMiss === "true";
      if (!row.hidden) visible++;
    }
    host.hidden = rows.length < 2 && value === "all";
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.hubFilter;
    const within = host.contains(document.activeElement);
    host.replaceChildren(...hubFilterOptions.map(([id, label]) => {
      const chip = button(label, () => setHubFilter(view, id), "filter-chip");
      chip.dataset.hubFilter = id;
      chip.setAttribute("aria-pressed", String(id === value));
      return chip;
    }), ...(rows.length && !visible ? [el("span", "No entries match this filter.", "muted")] : []));
    if (within) (host.querySelector<HTMLElement>(`[data-hub-filter="${focused}"]`) ?? host.querySelector<HTMLElement>('[aria-pressed="true"]'))?.focus();
  }

  const integrationToggle = $("integrations-toggle");
  const integrationLinks = $("integration-links");
  integrationToggle.onclick = () => {
    integrationLinks.hidden = !integrationLinks.hidden;
    integrationToggle.ariaExpanded = String(!integrationLinks.hidden);
  };
  for (const tab of $("integration-hub").querySelectorAll<HTMLElement>("nav button")) {
    const link = button(tab.textContent.trim(), () => tab.click(), "quiet-button");
    link.dataset.hubTarget = tab.dataset.view ?? "catalog";
    integrationLinks.append(link);
  }

  function showHubCatalog(open: boolean) {
    $("integrations-title").textContent = open ? "Catalog" : "Integrations";
    ($("integrations-title").nextElementSibling as HTMLElement).hidden = open;
    const target = open ? "catalog" : state.view;
    for (const link of integrationLinks.children as HTMLCollectionOf<HTMLElement>) {
      if (link.dataset.hubTarget === target) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    $("hub-overview").hidden = open;
    $("hub-catalog").hidden = !open;
    const overview = $("integration-hub").querySelector('[data-view="integrations"]')!;
    if (open) {
      overview.removeAttribute("aria-current");
      $("hub-catalog-tab").setAttribute("aria-current", "page");
    } else {
      $("hub-catalog-tab").removeAttribute("aria-current");
      if (state.view === "integrations") overview.setAttribute("aria-current", "page");
    }
  }
  $("hub-catalog-tab").onclick = () => {
    show("integrations");
    showHubCatalog(true);
    catalogUi.open();
  };
  function catalogSources() {
    const entry = (symbol: string, title: string, description: string, label: string, run: () => void, native = false) => {
      const card = el("article", undefined, "catalog-card");
      const open = button(label, run);
      if (native) open.dataset.catalogNative = "";
      card.append(icon(symbol), el("strong", title), el("p", description, "muted"), open);
      return card;
    };
    const plugins = (view: string) => () => { show("plugins"); deps.showPluginView(view); };
    return [
      entry("mcp", "MCP servers", "Hosted and local servers with their transport, sign-in and permissions.", "Browse MCP servers",
        () => { show("mcp"); deps.showMcpCatalog(true); }),
      entry("plugin", "Plugins", "Skills, agents, hooks and servers bundled by their authors.", "Browse plugins", plugins("catalog")),
      entry("claude", "Claude Code", "Review plugins already installed for Claude Code and import a copy.", "Import from Claude Code", plugins("claude")),
      entry("skills", "Skill files", "Preview a SKILL.md from disk before enabling it.", "Import skill…", () => { show("skills"); deps.importSkill(); }, true)];
  }
  const catalogUi: CatalogUi = mountCatalog({ modelFamilyLogo, hosts: document.querySelectorAll("[data-catalog-host]"), el, button, icon, statePanel, request,
    native: () => Boolean(state.boot?.native), sources: catalogSources,
    install: {
      async theme(entry) {
        await deps.renderAppearance.themes.applied(entry.id);
        return deps.renderAppearance.themes.currentName() === entry.name ? "Installed and in use."
          : "Installed and set for " + entry.theme.appearance + " mode.";
      },
      async mcp(entry) {
        await reloadBoot();
        return "Added. No project uses it yet. Choose Manage to enable " + entry.name + " for a project.";
      },
      async plugin() {
        await reloadBoot();
        return "Installed. Choose Manage to review its permissions and enable it.";
      },
      async skill() {
        await reloadBoot();
        return "Installed and enabled.";
      },
    },
    manage(entry) {
      if (entry.kind === "theme") {
        deps.renderAppearance.themes.choose(entry.id);
        return $("theme-status").textContent;
      }
      if (entry.kind !== "model") return void openIntegration(({ mcp: "mcp", plugin: "plugins", skill: "skills" } as Record<string, string>)[entry.kind], entry.kind + ":" + entry.id);
      const { providerName, baseUrl, modelId } = (entry as ModelEntry).configuration;
      const host = new URL(baseUrl).host;
      const profile = deps.profiles().find(item => URL.canParse(item.baseUrl) && new URL(item.baseUrl).host === host);
      deps.providerDialog(profile, { suggestion: { label: providerName, baseUrl, model: modelId }, onSaved() {
        notice(entry.name + " was set up.", "success");
        catalogUi.open();
      } });
    },
  });

  function mcpStepper(server: McpServer) {
    const item = integrationItemFor("mcp", "mcp:" + server.name);
    const runtime = integrationModel()?.defaultRuntime ?? "penguin";
    const runtimeLabel = runtimeNames[runtime] ?? (runtime ? runtime.charAt(0).toUpperCase() + runtime.slice(1) : "Penguin");
    const scope = server.scope ?? (server.custom ? "project" : "config");
    const scopeLabel = scope === "global" ? "Server (global)" : scope === "project" ? "Server (this project)" : "Server (penguin.json)";
    const serverResult: StepResult = server.disabled ? { status: "off", reason: "disabled" } : { status: "active" };
    let projectResult: StepResult;
    if (server.disabled) projectResult = { status: "off", reason: "disabled" };
    else if (server.projectOptIn) projectResult = { status: "opt-in", reason: "opt-in" };
    else if (item?.status === "needs-trust") projectResult = { status: "needs-trust", reason: "untrusted" };
    else if (server.enabledInProject === false) projectResult = { status: "off", reason: "user" };
    else projectResult = { status: "active" };
    const runtimeResult: StepResult = item?.runtimes?.[runtime] ?? (item
      ? { status: item.status, reason: item.reason }
      : { status: projectResult.status, reason: projectResult.reason });
    const steps: Array<[key: string, label: string, result: StepResult]> = [
      ["server", scopeLabel, serverResult],
      ["project", "Active in this project", projectResult],
      ["runtime", `Available in runtime ${runtimeLabel}`, runtimeResult],
    ];
    const list = el("ol", undefined, "mcp-stepper");
    list.setAttribute("aria-label", server.name + " availability");
    for (const [key, label, result] of steps) {
      const status = result?.status ?? "off";
      const step = el("li", undefined, "mcp-step");
      step.dataset.step = key;
      step.dataset.status = status;
      step.append(el("span", label, "mcp-step-label"), statusChip(status, result?.reason));
      list.append(step);
    }
    // Offer the fix on the first step that stops the server, and only there.
    const blocked = ([...list.children] as HTMLElement[]).find(step => step.dataset.status !== "active");
    const fix = blocked && mcpStepAction(server, blocked.dataset.step!, blocked.dataset.status!);
    if (fix) blocked.append(fix);
    return list;
  }

  function mcpStepAction(server: McpServer, step: string, status: string) {
    if (status === "needs-trust") return button("Review trust", manageTrust, "step-action");
    if (!state.boot!.native) return null;
    const custom = (server.scope ?? (server.custom ? "project" : "config")) !== "config";
    if (step === "server") return custom ? deps.editorButton("Enable server", () =>
      save({ kind: "toggleMcp", name: server.name }).catch((error: Error) => notice(error.message)), "step-action") : null;
    if (step === "project" && ["opt-in", "off"].includes(status) && server.scope === "global" && activeProject()) {
      return deps.editorButton("Enable here", async event => {
        (event.currentTarget as HTMLButtonElement).disabled = true;
        try {
          await request("/api/capabilities", "PATCH", { runtime: "penguin", id: "mcp:" + server.name, projectId: activeProject()!.id, enabled: true });
          await reloadBoot();
        } catch (error) {
          notice((error as Error).message);
          deps.renderServers();
          syncControls();
        }
      }, "step-action");
    }
    if (status === "needs-setup" && custom) return deps.editorButton("Add credential…", () => deps.mcpDialog(server), "step-action");
    return null;
  }

  /** Availability of one server in every runtime, with the reason when it is not available. */
  function runtimeMatrix(server: McpServer) {
    const item = integrationItemFor("mcp", "mcp:" + server.name);
    const entries = state.runtimes!.filter(({ id }) => item?.runtimes?.[id]);
    if (!entries.length) return null;
    const details = el("details", undefined, "runtime-matrix");
    details.open = openMatrices.has(server.name);
    details.ontoggle = () => details.open ? openMatrices.add(server.name) : openMatrices.delete(server.name);
    const table = el("table");
    const body = el("tbody");
    body.append(...entries.map(({ id, label }) => {
      const { status, reason } = item!.runtimes[id];
      const row = el("tr");
      row.dataset.runtime = id;
      const name = el("th", label);
      name.scope = "row";
      name.prepend(runtimeLogo(id));
      const cell = el("td");
      cell.append(statusChip(status, reason));
      row.append(name, cell, el("td", integrationReasonLabel(reason) || (status === "active" ? "Available to chats in this runtime" : ""), "muted"));
      return row;
    }));
    table.append(el("caption", server.name + " in each runtime", "sr-only"), body);
    details.append(el("summary", "Runtime availability"), table,
      button("Change runtime access", () => { $("mcp").querySelector(".capability-panel")?.scrollIntoView({ block: "start" }); $("mcp").querySelector<HTMLElement>(".capability-panel .runtime-tab")?.focus({ preventScroll: true }); }, "quiet-button"));
    return details;
  }
  const openMatrices = new Set<string>();

  function paletteSymbol(item: SearchItem, fallback: string) {
    const ref = typeof item?.icon === "string" ? item.icon : "";
    if (/^i-[a-z0-9-]+$/.test(ref) && document.getElementById(ref)) return ref.slice(2);
    return fallback;
  }

  function focusIntegrationTarget(view: string, integrationId: string) {
    const viewNode = $(view);
    if (!viewNode) return false;
    const raw = String(integrationId ?? "");
    const name = raw.includes(":") ? raw.slice(raw.indexOf(":") + 1) : raw;
    const candidates: Array<HTMLElement | null> = [];
    if (raw) {
      candidates.push(viewNode.querySelector('[data-capability="' + CSS.escape(raw) + '"]'));
      candidates.push(viewNode.querySelector('[data-integration="' + CSS.escape(raw) + '"]'));
    }
    if (name) {
      if (view === "mcp") candidates.push(viewNode.querySelector('[data-server="' + CSS.escape(name) + '"]'));
      else if (view === "plugins") candidates.push(viewNode.querySelector('[data-plugin="' + CSS.escape(name) + '"]'));
      else if (view === "skills") candidates.push(viewNode.querySelector('[data-skill="' + CSS.escape(name) + '"]'));
    }
    const row = candidates.find(Boolean);
    if (!row) return false;
    for (const previous of document.querySelectorAll(".integration-target")) previous.classList.remove("integration-target");
    row.classList.add("integration-target");
    if (!row.matches("button, a[href], input, select, textarea, summary")) row.tabIndex = -1;
    row.scrollIntoView({ block: "center" });
    row.focus({ preventScroll: true });
    return true;
  }

  function openIntegration(view: string, integrationId: string) {
    if (!["mcp", "skills", "hooks", "plugins"].includes(view)) return;
    show(view);
    if (view === "mcp") deps.showMcpCatalog(false);
    if (view === "plugins") deps.showPluginView("installed");
    // A filter must not hide the row this link points to.
    if (view === "skills" && $<HTMLInputElement>("skills-search").value) {
      $<HTMLInputElement>("skills-search").value = "";
      deps.skills.filter();
    }
    if (hubFilters.has(view) && hubFilters.get(view) !== "all") setHubFilter(view, "all");
    if (focusIntegrationTarget(view, integrationId)) return;
    // Capability panels and skills render asynchronously after the view opens.
    let attempts = 0;
    const timer = setInterval(() => {
      if (state.view !== view || focusIntegrationTarget(view, integrationId) || ++attempts > 25) clearInterval(timer);
    }, 80);
  }

  function insertComposerCommand(name: string) {
    show("chat");
    const input = $<HTMLTextAreaElement>("prompt");
    const prefix = "/" + name + " ";
    if (prefix.length + input.value.length > input.maxLength) return notice("Shorten the draft before inserting a command.");
    input.value = prefix + input.value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    focusComposer();
  }

  const layoutActions = layoutCommands($);

  function paletteCommands() {
    const items: PaletteAction[] = [];
    function add(id: string, label: string, run: () => void, sublabel = "", symbol = "right") {
      items.push({ id: "action:" + id, label, sublabel, run, symbol });
    }
    if (!$<HTMLButtonElement>("new").disabled) add("new", "New chat", () => newChat(true), shortcut("newChat"), "new-chat");
    if (!$<HTMLButtonElement>("thread-picker-open").disabled) add("browse", "Browse chats", deps.threads.picker, "Search and filter", "archive");
    for (const action of layoutActions) {
      if (action.available()) add(action.id, action.label, action.run, action.key ? shortcut(action.key) : action.id === "new-worktree" ? "Git" : "Layout", action.symbol);
    }
    if (state.view === "chat") add("detail", "Cycle transcript detail · " + deps.transcriptDetail, cycleDetailLevel, shortcut("detail"), "details");
    for (const view of document.querySelectorAll("main > .view")) {
      const nav = document.querySelector<HTMLButtonElement>('[data-view="' + view.id + '"]');
      if (nav?.disabled) continue;
      const label = nav?.querySelector("span:last-of-type")?.textContent ?? $(view.id + "-title")?.textContent;
      if (label) add(view.id, label, () => show(view.id), "Go to view");
    }
    for (const control of $("settings-categories").querySelectorAll<HTMLElement>("[data-settings]")) {
      add("settings:" + control.dataset.settings, control.textContent.trim(), () => {
        selectSettings(control.dataset.settings!);
        show("settings");
        control.focus();
      }, "Settings", "gear");
    }
    for (const tab of document.querySelectorAll('.wb-top [role="tab"]')) {
      add(tab.id, tab.getAttribute("aria-label") ?? tab.textContent.trim(), () => deps.workbench.reveal(tab.id.slice(4)), destinationOf(tab.id.slice(4)), "workbench");
    }
    for (const command of state.commands) {
      if ((!runtimeInfo()?.features.commands && command.name !== "continue") || (command.requiresSession && !state.session?.id)) continue;
      add("/" + command.name, "/" + command.name, () => insertComposerCommand(command.name), displayText(command.label), "chat");
    }
    return items;
  }

  // Only route to known controls. In particular a command hit may fill the
  // composer, but cannot execute arbitrary server-provided actions.
  function paletteHit(kind: SearchKind, item: SearchItem, commands: PaletteAction[]): PaletteAction | null {
    const payload: HitPayload = item.payload ?? {};
    const { chatId, filePath, command, settingsSection, anchor, view, integrationId, status, reason } = payload;
    const label = displayText(item.label);
    const sublabel = displayText(item.snippet || item.sublabel);
    if (kind === "commands") {
      const name = typeof command === "string" ? command : "";
      if (!name || name.length > 128 || /[\s\x00-\x1f]/.test(name)) return null;
      const existing = commands.find(action => action.id === "action:/" + name);
      if (existing) return existing;
      if (!runtimeInfo()?.features.commands && name !== "continue") return null;
      return { id: "action:/" + name, kind: "command", command: name, label: label || "/" + name,
        sublabel: sublabel || displayText(item.sublabel), symbol: paletteSymbol(item, "chat"),
        run: () => insertComposerCommand(name) };
    }
    if (kind === "messages" && routeChatId.test(chatId ?? "") && Number.isSafeInteger(payload.eventIndex) && payload.eventIndex! >= 0) {
      const { eventIndex } = payload;
      return { id: `message:${chatId}:${eventIndex}`, kind: "message", chatId, eventIndex, label,
        sublabel: displayText(item.sublabel), snippet: displayText(item.snippet), symbol: paletteSymbol(item, "chat") };
    }
    if (kind === "threads" && routeChatId.test(chatId ?? "")) {
      return { id: "chat:" + chatId, kind: "chat", chatId, label, sublabel, symbol: paletteSymbol(item, "chat") };
    }
    if (kind === "files" && typeof filePath === "string" && filePath) {
      return { id: "file:" + filePath, kind: "file", filePath, label, sublabel, symbol: paletteSymbol(item, "file") };
    }
    if (kind === "settings" && typeof settingsSection === "string" && routeSection.test(settingsSection)) {
      const safeAnchor = typeof anchor === "string" && routeAnchor.test(anchor) ? anchor : null;
      const id = "action:settings:" + settingsSection + (safeAnchor ? ":" + safeAnchor : "");
      return { id, kind: "settings", settingsSection, anchor: safeAnchor, label, sublabel,
        symbol: paletteSymbol(item, "gear"), run() {
          show("settings", { push: false });
          selectSettings(settingsSection, safeAnchor);
        } };
    }
    if (kind === "integrations" && ["mcp", "skills", "hooks", "plugins"].includes(view!)
        && typeof integrationId === "string" && integrationId) {
      const statusKey = typeof status === "string" ? status : "";
      const reasonKey = typeof reason === "string" ? reason : "";
      return { id: item.id, kind: "integration", view, integrationId, status: statusKey,
        statusLabel: integrationStatusLabel(statusKey), reason: reasonKey || null,
        reasonLabel: integrationReasonLabel(reasonKey), label, sublabel,
        symbol: paletteSymbol(item, view === "plugins" ? "plugin" : view === "hooks" ? "hook" : view!),
        run: () => openIntegration(view!, integrationId) };
    }
    return null;
  }

  return {
    integrationStatusLabel, integrationReasonLabel, integrationKinds, attentionStatuses, statusChip,
    integrationGroupFor, integrationItemFor, integrationSummary, renderIntegrationsOverview,
    applyHubFilter, showHubCatalog, catalogUi, mcpStepper, runtimeMatrix, openIntegration,
    insertComposerCommand, layoutActions, paletteCommands, paletteHit,
  };
}
