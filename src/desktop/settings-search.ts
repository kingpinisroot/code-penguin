import type { ButtonFn, DomQuery, ElFn } from "./renderer-types.js";
import type { SettingsEntity } from "./settings-ui.js";

// The search of the settings rail: what it lists, how it ranks and the pages it remembers.

/** Whatever the search lists: a field, a button, a disclosure or a `data-search` element. */
type SearchControl = HTMLElement & Partial<Pick<HTMLInputElement, "labels" | "name">>;

/** One search result. `name` ranks above `title`, which can carry the group's legend. */
interface SearchHit {
  title: string;
  name: string;
  section: string;
  weight: number;
  terms: string;
  run(): void;
}

export interface SettingsSearchDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  layout: HTMLElement;
  nav: HTMLElement;
  items: readonly HTMLElement[];
  panels: readonly HTMLElement[];
  /** A page's panel and the parts of the page that sit beside it, such as the appearance drawer. */
  rootsOf(panel: HTMLElement): HTMLElement[];
  pages: Record<string, { group: string; terms: string }>;
  aliases: Record<string, string>;
  label(key: string): string;
  scopeOf(node: HTMLElement): string | null;
  focusControl(control: HTMLElement): void;
  navigate(section: string, anchor?: string): void;
  entities(): SettingsEntity[];
}

const filterInfo: Array<[token: string, description: string]> = [
  ["@modified", "Changed from the default"], ["@global", "Applies to every project"], ["@project", "Applies to one project"],
  ["@chat", "Applies to one chat"], ["@device", "Applies to this device"], ["@needs-attention", "Needs an action from you"],
  ["@advanced", "Advanced and diagnostics"], ["@theme", "Theme and colors"], ["@model", "Models and providers"],
  ["@mcp", "MCP servers"], ["@skill", "Skills"], ["@plugin", "Plugins"],
];
const recentsKey = "penguin.settingsRecents";

// Skip generated rows here; entities() supplies models, servers and skills.
const generated = "#model-hero, #model-chat-strip, #atelier-toolbar, #reasoning-matrix, #pricing-table, #fallback-list, #fallback-picker, .model-card, .refresh-diff, #settings-overview, #theme-grid, #theme-stage-facts, #role-meters, [data-catalog-host]";

/** The element's own words, without those of its children. */
export function ownText(node: Node) {
  return [...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE)
    .map(child => child.textContent!.trim()).join(" ").trim();
}

/** The settings opened from the search, newest first. */
export function recentSettings(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(recentsKey) ?? "[]");
    return Array.isArray(saved) ? saved.filter(item => typeof item === "string" && /^[a-z-]+(\.[a-z0-9-]+)*$/.test(item)).slice(0, 5) : [];
  } catch { return []; }
}

// Store destinations only. Search text may contain anything the user typed.
function remember(id: string) {
  try { localStorage.setItem(recentsKey, JSON.stringify([id, ...recentSettings().filter(item => item !== id)].slice(0, 5))); } catch { /* Private window. */ }
}

export function mountSettingsSearch(deps: SettingsSearchDeps) {
  const { $, el, button, layout, nav, items, panels, pages, aliases, label, scopeOf, focusControl, navigate, entities } = deps;
  const search = $<HTMLInputElement>("settings-search");
  const results = $("settings-results");

  function controlHits(filters: string[]) {
    const hits: SearchHit[] = [];
    for (const panel of panels) {
      const key = panel.dataset.settingsPanel!;
      const controls = deps.rootsOf(panel).flatMap(root =>
        [...root.querySelectorAll<SearchControl>("input, select, textarea, summary, button:not([type=submit]), [data-search]")]);
      for (const control of controls) {
        if (control.closest(generated) || control.matches(".setting-menu, .scope, [data-discard]")) continue;
        if (control.closest("#providers") && !control.matches("button")) continue;
        // The drawer's own buttons are not settings.
        if (control.closest(".appearance-drawer-head")) continue;
        const fieldLabel = control.labels?.[0];
        const legend = control.closest("fieldset")?.querySelector("legend")?.textContent;
        const heading = control.closest(".section-block")?.querySelector("h2");
        const name = control.dataset.search || control.ariaLabel || (fieldLabel ? ownText(fieldLabel) || fieldLabel.textContent.trim() : ownText(control));
        const title = [legend, name].filter(Boolean).join(" · ");
        if (!title) continue;
        const provider = control.closest("[data-provider-id]")?.querySelector("h3")?.textContent;
        const setting = control.closest<HTMLElement>("[data-setting-id]");
        const tags = [scopeOf(control), setting?.hasAttribute("data-modified") && "modified",
          (key === "advanced" || control.closest("[data-subsection=diagnostics], #appearance-advanced, [data-setting-id='prompt.workflow-instructions']")) && "advanced",
          setting?.dataset.settingId!.match(/^interface\.(?!density)/) && "theme", key === "models" && "model"];
        if (!filters.every(filter => tags.includes(filter))) continue;
        hits.push({ title, name, section: label(key) + (provider ? " · " + provider : ""), weight: 1,
          terms: [key, pages[key].terms, title, heading && ownText(heading), control.name, control.id, provider].filter(Boolean).join(" "),
          run: () => {
            if (setting) remember(setting.dataset.settingId!);
            navigate(key, setting?.dataset.settingId!.startsWith(key + ".") ? setting.dataset.settingId!.slice(key.length + 1) : undefined);
            focusControl(control);
          } });
      }
    }
    return hits;
  }

  function score(hit: SearchHit, query: string, words: string[]) {
    const name = hit.name.toLowerCase(), title = hit.title.toLowerCase();
    if (!words.every(word => (title + " " + hit.terms.toLowerCase() + " " + hit.section.toLowerCase()).includes(word))) return 0;
    const rank = !query ? 1 : name === query ? 100 : name.startsWith(query) ? 80 : title.includes(query) ? 60
      : words.every(word => title.includes(word)) ? 50 : 20;
    return rank + hit.weight;
  }

  // The narrow layouts show the search instead of the page while it is in use.
  const syncSearching = () => layout.toggleAttribute("data-searching", !results.hidden || document.activeElement === search);

  function find() {
    const query = search.value.toLowerCase().trim();
    const parts = query.split(/\s+/).filter(Boolean);
    const filters = parts.filter(part => part.startsWith("@")).map(part => part.slice(1));
    const words = parts.filter(part => !part.startsWith("@"));
    const plain = words.join(" ");
    results.replaceChildren();
    results.hidden = !query;
    syncSearching();
    nav.hidden = Boolean(query);
    $("settings-count").textContent = "";
    if (!query) return;
    const pageHits: SearchHit[] = filters.length ? [] : items.map(item => {
      const key = item.dataset.settings!;
      const names = Object.keys(aliases).filter(name => aliases[name] === key).join(" ");
      return { title: label(key), name: label(key), section: pages[key].group || "Settings", weight: 0,
        terms: pages[key].terms + " " + names, run: () => navigate(key) };
    });
    const entityHits = entities().filter(item => filters.every(filter => item.tags.includes(filter)))
      .map(item => ({ title: item.title, name: item.title, section: item.section, weight: 0, terms: item.terms ?? "", run: item.run }));
    const hits = [...controlHits(filters), ...pageHits, ...entityHits].map(hit => ({ hit, rank: score(hit, plain, words) }))
      .filter(({ rank }) => rank > 0).sort((a, b) => b.rank - a.rank).slice(0, 60);
    for (const { hit } of hits) {
      const row = button(hit.title, () => { layout.dataset.page = "detail"; hit.run(); });
      row.prepend(el("small", hit.section));
      results.append(row);
    }
    const count = hits.length;
    $("settings-count").textContent = count ? count + (count === 1 ? " result" : " results") : "No matching settings";
    if (count) return;
    results.append(
      button("Clear search", () => { search.value = ""; find(); search.focus(); }),
      ...(filters.length ? [button("Search without filters", () => { search.value = plain; find(); search.focus(); })] : []));
  }

  search.oninput = find;
  search.onfocus = search.onblur = syncSearching;
  search.onkeydown = event => {
    if (event.key === "Enter") (results.firstElementChild as HTMLElement | null)?.click();
    if (event.key === "ArrowDown" && results.firstElementChild) {
      event.preventDefault();
      (results.firstElementChild as HTMLElement).focus();
    }
    // Clearing the search is all this Escape does; a second one leaves the settings.
    if (event.key === "Escape" && search.value) { event.preventDefault(); search.value = ""; find(); }
  };
  results.onkeydown = event => {
    const step = ({ ArrowDown: "nextElementSibling", ArrowUp: "previousElementSibling" } as Record<string, "nextElementSibling" | "previousElementSibling" | undefined>)[event.key];
    if (!step) return;
    event.preventDefault();
    ((document.activeElement![step] ?? search) as HTMLElement).focus();
  };
  $("settings-filter-menu").replaceChildren(...filterInfo.map(([token, description]) => {
    const item = button("", () => {
      $("settings-filter-menu").hidePopover();
      const tokens = search.value.split(/\s+/).filter(Boolean);
      search.value = (tokens.includes(token) ? tokens.filter(part => part !== token) : [token, ...tokens]).join(" ") + " ";
      find();
      search.focus();
    }, "popover-action");
    item.append(el("code", token), el("small", description));
    return item;
  }));
  $("settings-filter-menu").addEventListener("toggle", event => {
    if (event.newState !== "open") return;
    const box = $("settings-filter").getBoundingClientRect();
    const menu = $("settings-filter-menu");
    menu.style.left = Math.max(8, Math.min(box.left, innerWidth - menu.offsetWidth - 8)) + "px";
    menu.style.top = box.bottom + 4 + "px";
  });

  return { find, search };
}
