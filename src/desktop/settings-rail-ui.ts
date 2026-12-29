import type { DomQuery, ViewName } from "./renderer-types.js";

// Single-rail settings/integrations navigation: switches `.shell[data-settings-rail="true"]`,
// mirrors `data-page` and `data-searching` between `.settings-layout` and `aside#settings-rail`
// so responsive narrow and compact-rail layouts match `styles/settings-rail.css`, and wires
// `#settings-exit` / Escape-from-settings back to chat.

export const SETTINGS_RAIL_VIEWS: ReadonlySet<string> = new Set([
  "settings", "integrations", "mcp", "skills", "hooks", "plugins",
]);

export interface SettingsRailDeps {
  $: DomQuery;
  state: { view: ViewName };
  show(view: ViewName, options?: { push?: boolean; cancelRestore?: boolean }): void;
  focusComposer(options?: FocusOptions): void;
}

export function mountSettingsRail({ $, state, show, focusComposer }: SettingsRailDeps) {
  const shell = document.querySelector<HTMLElement>(".shell")!;
  const rail = $("settings-rail");
  const layout = document.querySelector<HTMLElement>(".settings-layout")!;
  const exitBtn = $<HTMLButtonElement>("settings-exit");

  function syncAttributes() {
    const inSettings = state.view === "settings";
    // On non-settings rail views (e.g. MCP, Skills), keep mobile rail collapsed to detail mode unless searching.
    const page = inSettings ? (layout.dataset.page ?? "detail") : "detail";
    if (rail.dataset.page !== page) rail.dataset.page = page;
    const searching = layout.hasAttribute("data-searching");
    rail.toggleAttribute("data-searching", searching);
  }

  function syncView(view: ViewName = state.view) {
    const active = SETTINGS_RAIL_VIEWS.has(view);
    if (active) shell.dataset.settingsRail = "true";
    else delete shell.dataset.settingsRail;
    rail.hidden = !active;
    syncAttributes();
  }

  function exit() {
    show("chat");
    focusComposer({ preventScroll: true });
  }

  exitBtn.onclick = exit;

  const observer = new MutationObserver(syncAttributes);
  observer.observe(layout, { attributes: true, attributeFilter: ["data-page", "data-searching"] });

  syncView(state.view);

  return {
    syncView,
    exit,
    active: () => SETTINGS_RAIL_VIEWS.has(state.view),
  };
}
