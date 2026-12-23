import type { CatalogKind } from "./catalog.js";
import type { ThemeDefinition } from "./theme.js";

// ---- Catalog -------------------------------------------------------------------
const entryKind: Record<CatalogKind, string> = { theme: "Theme", model: "Model", mcp: "MCP server", plugin: "Plugin", skill: "Skill" };

interface CatalogEntry {
  id: string;
  kind: CatalogKind;
  name: string;
  description: string;
  icon?: string;
  version: string;
  author: string;
  tags?: string[];
  installed: boolean;
  action: "configure" | "install";
  requiresNetwork: boolean;
  theme?: ThemeDefinition;
  configuration?: { providerName?: string; baseUrl?: string; modelId?: string };
}

interface CatalogData {
  categories?: Array<{ id: CatalogKind; name: string }>;
  entries: CatalogEntry[];
}

type CatalogFilter = CatalogKind | "all";

/** A plain list of one kind, without tabs or search. */
interface FixedCatalogView {
  fixed: true;
  kind: CatalogFilter;
  query: string;
  addressed?: undefined;
  panel: HTMLElement;
}

interface FullCatalogView {
  fixed?: undefined;
  kind: CatalogFilter;
  query: string;
  addressed: boolean;
  host: HTMLElement;
  prefix: string;
  tabs: HTMLElement;
  search: HTMLInputElement;
  panel: HTMLElement;
  count: HTMLElement;
}

type CatalogView = FixedCatalogView | FullCatalogView;
type RequestFailure = Error & { status?: number };

interface CatalogDeps {
  modelFamilyLogo: (model: string, name: string) => string;
  hosts: Iterable<HTMLElement>;
  el: <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => HTMLElementTagNameMap[K];
  button: (label: string | undefined, action: () => void, className?: string) => HTMLButtonElement;
  icon: (name: string) => SVGElement;
  statePanel: (state: string, title: string, text: string, actionLabel?: string, onAction?: () => void) => HTMLElement;
  request: <T = unknown>(url: string, method?: string, data?: unknown) => Promise<T>;
  native: () => boolean;
  install: Partial<Record<CatalogKind, (entry: CatalogEntry, response: unknown) => Promise<string> | string>>;
  manage: (entry: CatalogEntry) => string | void;
  sources?: () => Array<HTMLElement | null | undefined | false>;
}

/**
 * One local catalog in every [data-catalog-host]. The index ships with the app,
 * so opening it needs no network. A host that names a kind is a plain list of
 * what is not set up yet; models appear only there, beside their providers. `install` and `manage` hold the next step for
 * each kind and return the sentence that reports it.
 */
export function mountCatalog({ modelFamilyLogo, hosts, el, button, icon, statePanel, request, native, install, manage, sources }: CatalogDeps) {
  let data: CatalogData | null = null, phase: "idle" | "loading" | "ready" | "missing" | "failed" = "idle", failure = "", generation = 0, wanted = "";
  const working = new Set<string>();
  const results = new Map<string, { state: "done" | "failed"; text: string }>();
  const keyOf = (entry: CatalogEntry) => entry.kind + "." + entry.id;
  const kindIcon: Record<CatalogKind, string> = { theme: "interface", model: "models", mcp: "mcp", plugin: "plugin", skill: "skills" };

  const views = [...hosts].map((host, index): CatalogView => {
    // Setting IDs are unique, so only the Settings page carries them.
    const addressed = Boolean(host.closest('[data-settings-panel="catalog"]'));
    const prefix = "catalog-" + index;
    if (host.dataset.catalogHost) {
      const panel = el("div", undefined, "catalog-list");
      host.replaceChildren(panel);
      return { kind: host.dataset.catalogHost as CatalogKind, query: "", fixed: true, panel };
    }
    const view = { kind: "all", query: "", addressed } as FullCatalogView;
    const tabs = el("div", undefined, "catalog-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.ariaLabel = "Catalog sections";
    const search = el("input", undefined, "catalog-search");
    search.type = "search";
    search.placeholder = "Search the catalog";
    search.ariaLabel = "Search the catalog";
    search.autocomplete = "off";
    if (addressed) {
      search.dataset.settingId = "catalog.search";
      search.dataset.settingFocus = "";
    }
    const searchField = el("div", undefined, "catalog-search-field");
    searchField.append(icon("search"), search);
    const panel = el("div", undefined, "catalog-list");
    panel.id = prefix + "-list";
    panel.setAttribute("role", "tabpanel");
    const count = el("p", "", "catalog-count");
    count.setAttribute("role", "status");
    const filters = el("div", undefined, "catalog-filters");
    filters.append(tabs, count);
    const tools = el("div", undefined, "catalog-tools");
    tools.append(searchField, filters);
    host.replaceChildren(tools, panel);
    const available = (sources?.().filter(Boolean) ?? []) as HTMLElement[];
    if (available.length) {
      const more = el("section", undefined, "catalog-more");
      const title = el("h3", "More sources");
      title.id = prefix + "-sources";
      more.setAttribute("aria-labelledby", title.id);
      const list = el("div", undefined, "catalog-sources");
      list.append(...available);
      more.append(title, list);
      host.append(more);
    }
    Object.assign(view, { host, prefix, tabs, search, panel, count });
    search.oninput = () => { view.query = search.value; render(view); };
    tabs.onkeydown = event => {
      const items = [...tabs.children] as HTMLElement[];
      const at = items.indexOf(document.activeElement as HTMLElement);
      const to = ({ ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: items.length - 1 } as Record<string, number | undefined>)[event.key];
      if (to === undefined || at < 0) return;
      event.preventDefault();
      items[(to + items.length) % items.length].click();
      tabs.querySelector<HTMLElement>('[aria-selected="true"]')!.focus();
    };
    return view;
  });

  function matches(entry: CatalogEntry, view: Pick<CatalogView, "kind" | "query" | "fixed">) {
    if (view.fixed) return entry.kind === view.kind && !entry.installed;
    if (entry.kind === "model" || (view.kind !== "all" && entry.kind !== view.kind)) return false;
    const text = [entry.name, entry.id, entry.description, entry.author, entryKind[entry.kind], ...(entry.tags ?? [])].filter(Boolean).join(" ").toLowerCase();
    return view.query.toLowerCase().split(/\s+/).every(word => text.includes(word));
  }

  function card(entry: CatalogEntry, view: Pick<CatalogView, "addressed">) {
    const key = keyOf(entry);
    const node = el("article", undefined, "catalog-item");
    node.dataset.catalogEntry = key;
    if (view.addressed) node.dataset.settingId = "catalog." + key;
    const tile = el("span", entry.icon || entry.name.slice(0, 2).toUpperCase(), "catalog-monogram");
    tile.ariaHidden = "true";
    tile.dataset.kind = entry.kind;
    if (entry.kind === "model") tile.replaceChildren(icon(modelFamilyLogo(entry.configuration?.modelId || entry.id, entry.name)));
    if (entry.theme) {
      tile.style.setProperty("--tile", entry.theme.seeds.background);
      tile.style.setProperty("--tile-ink", entry.theme.seeds.accent);
    }
    const heading = el("div", undefined, "catalog-item-title");
    const meta = el("small", (entry.kind === "model" ? [entry.author] : [entryKind[entry.kind], entry.author, "v" + entry.version]).filter(Boolean).join(" · "));
    meta.prepend(icon(kindIcon[entry.kind]));
    heading.append(el("h3", entry.name), meta);
    const header = el("header");
    header.append(tile, heading);
    if (entry.installed) {
      const chip = el("span", "Installed", "catalog-installed");
      chip.prepend(icon("check"));
      header.append(chip);
    }
    const result = results.get(key);
    const busy = working.has(key);
    const label = entry.installed ? ({ theme: "Use theme", mcp: "Manage", plugin: "Manage", skill: "Manage" } as Partial<Record<CatalogKind, string>>)[entry.kind]
      : { theme: "Install and use", model: "Set up…", mcp: "Add server", plugin: "Install plugin", skill: "Install skill" }[entry.kind];
    const act = button(busy ? "Installing…" : label, () => void run(entry), entry.installed ? "" : "primary");
    act.dataset.catalogAction = key;
    act.ariaLabel = act.textContent + ": " + entry.name;
    // Managing what is installed only navigates. Everything else changes the profile.
    const locked = !native() && (!entry.installed || entry.kind === "theme");
    act.disabled = locked;
    act.setAttribute("aria-busy", String(busy));
    if (locked) {
      act.title = "Available in the desktop app.";
      act.setAttribute("aria-description", act.title);
    }
    const footer = el("footer");
    footer.append(act, ...(entry.requiresNetwork && !entry.installed ? [el("small", "Downloads the plugin’s repository", "muted")] : []));
    node.append(header, el("p", entry.description, "catalog-description"), footer);
    if (result) {
      const line = el("p", result.text, "catalog-result");
      line.dataset.state = result.state;
      line.setAttribute("role", result.state === "failed" ? "alert" : "status");
      node.append(line);
    }
    return node;
  }

  async function run(entry: CatalogEntry) {
    const key = keyOf(entry);
    if (working.has(key)) return;
    results.delete(key);
    // These open a page or a dialog, which then has the focus.
    if (entry.installed || entry.action === "configure") {
      const text = manage(entry);
      if (text) results.set(key, { state: "done", text });
      return renderAll();
    }
    working.add(key);
    renderAll();
    try {
      const response = await request("/api/catalog/install", "POST", { kind: entry.kind, id: entry.id });
      entry.installed = true;
      results.set(key, { state: "done", text: await install[entry.kind]!(entry, response) });
    } catch (error) {
      results.set(key, { state: "failed", text: entry.installed ? "Installed, but the app could not refresh. " + (error as RequestFailure).message : "Not installed. " + (error as RequestFailure).message });
    } finally {
      working.delete(key);
      renderAll();
    }
    await load();
  }

  function renderFixed({ panel, ...view }: FixedCatalogView) {
    const focused = panel.contains(document.activeElement) && (document.activeElement as HTMLElement).dataset.catalogAction;
    const shown = data?.entries.filter(entry => matches(entry, view)) ?? [];
    panel.ariaBusy = String(phase === "loading");
    panel.replaceChildren(...(phase === "failed" ? [statePanel("error", "Could not load the suggestions", failure, "Retry", () => void load())]
      : phase === "missing" ? [el("p", "This version of the app has no suggestions. Use Add provider instead.", "muted")]
      : !data ? [statePanel("loading", "Loading suggestions…", "")]
      : shown.length ? shown.map(entry => card(entry, view))
      : [el("p", "Every suggested model is set up.", "muted")]));
    if (focused) panel.querySelector<HTMLElement>('[data-catalog-action="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
  }

  function render(view: CatalogView) {
    if (view.fixed) return renderFixed(view);
    const { tabs, panel, count, prefix } = view;
    const tabFocused = tabs.contains(document.activeElement);
    const focused = panel.contains(document.activeElement) && (document.activeElement as HTMLElement).dataset.catalogAction;
    const categories: Array<{ id: CatalogFilter; name: string }> = [{ id: "all", name: "All" }, ...(data?.categories ?? (Object.entries(entryKind) as Array<[CatalogKind, string]>).map(([id, name]) => ({ id, name: name + "s" }))).filter(({ id }) => id !== "model")];
    tabs.replaceChildren(...categories.map(({ id, name }) => {
      const tab = button(name, () => { view.kind = id; render(view); }, "filter-chip");
      tab.id = prefix + "-tab-" + id;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(view.kind === id));
      tab.setAttribute("aria-controls", panel.id);
      tab.tabIndex = view.kind === id ? 0 : -1;
      if (view.addressed) tab.dataset.settingId = "catalog.kind-" + id;
      return tab;
    }));
    const selected = tabs.querySelector<HTMLElement>('[aria-selected="true"]')!;
    panel.setAttribute("aria-labelledby", selected.id);
    if (tabFocused) selected.focus();
    view.search.disabled = !data;
    panel.ariaBusy = String(phase === "loading");
    const shown = data?.entries.filter(entry => matches(entry, view)) ?? [];
    count.textContent = data ? shown.length + (shown.length === 1 ? " entry" : " entries") : "";
    const name = categories.find(({ id }) => id === view.kind)!.name;
    const reset = () => { view.kind = "all"; view.query = view.search.value = ""; render(view); view.search.focus(); };
    panel.replaceChildren(...(!data && phase !== "failed" && phase !== "missing" ? [statePanel("loading", "Loading the catalog…", "")]
      : phase === "missing" ? [statePanel("empty", "The catalog is not available", "This version of the app has no local catalog. The sources below still work.")]
      : phase === "failed" ? [statePanel("error", "Could not load the catalog", failure, "Retry", () => void load())]
      : shown.length ? shown.map(entry => card(entry, view))
      : view.query.trim() ? [statePanel("empty", "No match for “" + view.query.trim() + "”", "Try a name, author or tag" + (view.kind === "all" ? "." : ", or search every section."), "Show everything", reset)]
      : [statePanel("empty", "No " + name.toLowerCase() + " in the catalog", "Another section may have what you need.", "Show everything", reset)]));
    if (focused) panel.querySelector<HTMLElement>('[data-catalog-action="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
  }
  const renderAll = () => views.forEach(render);

  async function load() {
    const own = ++generation;
    phase = "loading";
    if (!data) renderAll();
    try {
      const next = await request<CatalogData>("/api/catalog");
      if (own !== generation) return;
      data = next;
      phase = "ready";
    } catch (error) {
      if (own !== generation) return;
      phase = (error as RequestFailure).status === 404 ? "missing" : "failed";
      failure = (error as RequestFailure).message;
    }
    renderAll();
    if (wanted && data) focusEntry();
  }

  function focusEntry() {
    const view = views.find(({ addressed }) => addressed) as FullCatalogView;
    const node = view.panel.querySelector('[data-catalog-entry="' + CSS.escape(wanted) + '"]');
    wanted = "";
    if (!node || node.closest("[hidden]")) return;
    node.querySelector<HTMLElement>("[data-catalog-action]")!.focus({ preventScroll: true });
    node.scrollIntoView({ block: "center" });
  }

  renderAll();
  return {
    /** Read the installed state again whenever a catalog is shown. */
    open() { void load(); },
    reveal(anchor: string) {
      if (!/^(theme|mcp|plugin|skill)\.[a-z0-9-]+$/.test(anchor)) return;
      const view = views.find(({ addressed }) => addressed) as FullCatalogView;
      view.kind = "all";
      view.query = view.search.value = "";
      if (!data) wanted = anchor;
      render(view);
    },
    entities: (open: (kind: CatalogKind, anchor: string) => unknown) => (data?.entries ?? []).filter(entry => entry.kind !== "model" || !entry.installed).map(entry => ({ title: entry.name,
      section: entry.kind === "model" ? "Models · Quick setup" : "Catalog · " + entryKind[entry.kind],
      terms: "catalog install " + (entry.tags ?? []).join(" "), tags: [entry.kind], run: () => open(entry.kind, keyOf(entry)) })),
  };
}
