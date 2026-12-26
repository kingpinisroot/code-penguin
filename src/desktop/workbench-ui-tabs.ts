import { destinations, destinationOf } from "./commands.js";
import type { DestinationName } from "./commands.js";
import { isUpperLeaf, type UpperLeaf, type WorkbenchLayout, type WorkbenchLeaf } from "./workbench-layout.js";
import type { StageActions, WorkbenchDeps, WorkbenchState } from "./workbench-ui-types.js";

// The tab strip: the tabs of Git and Tools with their order, pins, history and overflow menu.
// Each project keeps its own choices in local storage.

/** Saved tab choices of one destination. They come from local storage, so nothing is certain. */
interface SavedPanel {
  active?: string;
  pinned?: unknown;
  recent?: unknown;
}

/** Version 1 kept one flat list for all tabs. Version 2 may carry the slots of the layout beside its panels. */
interface SavedTabs extends SavedPanel, Partial<Omit<WorkbenchLayout, "widths">> {
  version?: number;
  panels?: Partial<Record<DestinationName, SavedPanel>>;
}

export type WorkbenchTabs = ReturnType<typeof mountWorkbenchTabs>;

/** Opening a tab also loads its panel and may open the workbench. The stage does both, so its functions are passed in. */
export function mountWorkbenchTabs({ $, el, button, icon }: WorkbenchDeps, state: WorkbenchState,
  { activate, reveal }: Pick<StageActions, "activate" | "reveal">) {
  const tabs = [...$("workbench").querySelectorAll<HTMLElement>('.wb-top [role="tab"]')];
  const tabList = tabs[0].parentElement!;
  const groups = [...$("workbench-groups").querySelectorAll("button")];
  const sectionOf = (name: string) => $("tab-" + name).dataset.group;
  for (const group of groups) {
    group.onclick = () => {
      const match = (name: string) => sectionOf(name) === group.dataset.section;
      if (!match(state.active)) activate((recent.find(match) ?? names.find(match))!);
    };
  }
  const tabMenu = $("workbench-tabs");
  const overflowButton = $<HTMLElement | null>("workbench-overflow");
  const names = tabs.map(tab => tab.id.slice(4));
  const tabLabel = (tab: Element) => tab.getAttribute("aria-label") ?? tab.textContent!.trim();
  const defaults = (): Record<DestinationName, string> => ({ Git: "diffs", Tools: window.penguinDesktop?.browser ? "browser" : "files" });
  let last: Partial<Record<DestinationName, string>> = {};
  let pinned: string[] = [], recent: string[] = [];

  // ---- Saved choices ----------------------------------------------------------
  const tabPreferences = new Map<string, SavedTabs>();
  const storageKey = () => "penguin-tabs:" + (state.project?.id ?? "");
  function rememberTabs() {
    if (!state.project) return;
    try {
      const panels: SavedTabs["panels"] = {};
      for (const key of Object.keys(destinations) as DestinationName[]) {
        const belongs = (name: string) => destinationOf(name) === key;
        panels[key] = { active: last[key], pinned: pinned.filter(belongs), recent: recent.filter(belongs) };
      }
      const { upper, lower, focus, lowerHeight } = state.layout;
      const record: SavedTabs = { version: 2, active: state.active, panels, upper, lower, focus, lowerHeight };
      tabPreferences.set(storageKey(), record);
      localStorage.setItem(storageKey(), JSON.stringify(record));
    }
    catch { /* Keep this window's choices when storage is disabled. */ }
  }
  function syncOverflow() {
    if (!overflowButton) return;
    const overflowing = tabList.scrollWidth > tabList.clientWidth + 1;
    overflowButton.classList.toggle("overflowing", overflowing);
    overflowButton.dataset.overflow = String(overflowing);
  }
  function arrangeTabs() {
    for (const name of [...pinned, ...names.filter(name => !pinned.includes(name))]) {
      const tab = $("tab-" + name);
      tab.classList.toggle("pinned", pinned.includes(name));
      tabList.append(tab);
    }
    syncOverflow();
  }
  function restoreTabs() {
    let saved = tabPreferences.get(storageKey());
    try { if (!saved && state.project) saved = JSON.parse(localStorage.getItem(storageKey())!) as SavedTabs; } catch { /* Use defaults. */ }
    const valid = (values: unknown): string[] => Array.isArray(values)
      ? [...new Set((values as string[]).filter(name => names.includes(name)))] : [];
    last = defaults();
    pinned = [];
    recent = [];
    for (const key of Object.keys(destinations) as DestinationName[]) {
      const prefs: SavedPanel | undefined = saved?.version === 2 ? saved.panels?.[key] : saved;
      const belongs = (name: string | undefined): name is string => destinationOf(name!) === key;
      pinned.push(...valid(prefs?.pinned).filter(belongs));
      const history = valid(prefs?.recent).filter(belongs);
      recent.push(...history);
      last[key] = belongs(prefs?.active) ? prefs!.active : history[0] ?? last[key];
    }
    try {
      if (saved?.version !== 2 && localStorage.getItem("penguin-details-split:" + state.project?.id) === "true") {
        recent = ["details", ...recent.filter(name => name !== "details")];
        if (destinationOf(saved?.active!) !== "Tools") last.Tools = "details";
      }
    } catch { /* Optional storage. */ }
    state.active = names.includes(saved?.active!) ? saved!.active! : last[state.destination ?? "Tools"]!;
    arrangeTabs();
  }

  // ---- Overflow menu ----------------------------------------------------------
  function renderTabMenu() {
    const { active, destination } = state;
    tabMenu.replaceChildren();
    const previous = recent.filter(name => name !== active && destinationOf(name) === destination).slice(0, 3);
    if (previous.length) {
      tabMenu.append(el("small", "Recent tabs"));
      for (const name of previous) {
        const row = button(tabLabel($<HTMLElement>("tab-" + name)), () => reveal(name), "quiet-button");
        row.dataset.recentTab = name;
        tabMenu.append(row);
      }
    }
    tabMenu.append(el("small", "All " + destination + " tabs"));
    for (const tab of tabList.children) {
      const name = tab.id.slice(4);
      if (destinationOf(name) !== destination) continue;
      const row = el("div");
      const open = button(tabLabel(tab), () => reveal(name), "quiet-button");
      open.dataset.tab = name;
      if (name === active) open.setAttribute("aria-current", "true");
      const pin = button("", () => {
        pinned = pinned.includes(name) ? pinned.filter(item => item !== name) : [...pinned, name];
        arrangeTabs();
        rememberTabs();
        renderTabMenu();
        tabMenu.querySelector<HTMLElement>('[data-pin="' + name + '"]')?.focus();
      }, "icon");
      pin.dataset.pin = name;
      pin.ariaPressed = String(pinned.includes(name));
      pin.title = pin.ariaLabel = "Pin " + tabLabel(tab);
      pin.append(icon("pin"));
      row.append(open, pin);
      tabMenu.append(row);
    }
  }
  function positionTabMenu() {
    if (!overflowButton) return;
    const rect = overflowButton.getBoundingClientRect();
    const width = Math.min(240, innerWidth - 16);
    const left = Math.max(8, Math.min(innerWidth - width - 8, rect.right - width));
    const top = Math.max(8, Math.min(innerHeight - 80, rect.bottom + 4));
    tabMenu.style.width = width + "px";
    tabMenu.style.left = left + "px";
    tabMenu.style.top = top + "px";
    tabMenu.style.right = "auto";
    tabMenu.style.bottom = "auto";
    tabMenu.style.maxHeight = Math.max(80, innerHeight - top - 8) + "px";
  }
  function closeTabMenu() {
    if (tabMenu.matches(":popover-open")) tabMenu.hidePopover();
  }
  tabMenu.onbeforetoggle = event => {
    if (event.newState === "open") {
      positionTabMenu();
      renderTabMenu();
      requestAnimationFrame(() => tabMenu.querySelector("button")?.focus());
    }
  };
  tabMenu.onkeydown = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      tabMenu.hidePopover();
      overflowButton?.focus();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [...tabMenu.querySelectorAll("button")];
    if (!items.length) return;
    const index = items.indexOf(event.target as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  };
  tabMenu.addEventListener("toggle", () => {
    const open = tabMenu.matches(":popover-open");
    if (overflowButton) overflowButton.ariaExpanded = String(open);
    if (open) positionTabMenu();
    if (open && !tabMenu.childElementCount) {
      renderTabMenu();
      requestAnimationFrame(() => tabMenu.querySelector("button")?.focus());
    }
  });
  window.addEventListener("resize", () => {
    if (tabMenu.matches(":popover-open")) positionTabMenu();
  });
  if (typeof ResizeObserver === "function") new ResizeObserver(syncOverflow).observe(tabList);

  // ---- Current tab ------------------------------------------------------------
  tabs.forEach(tab => {
    tab.onclick = () => activate(tab.id.slice(4));
    tab.onkeydown = (event) => {
      const ordered = [...tabList.children as HTMLCollectionOf<HTMLElement>].filter(item => !item.hidden);
      const index = ordered.indexOf(tab);
      const count = ordered.length;
      const next = ({ ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 } as Record<string, number | undefined>)[event.key];
      if (next === undefined) return;
      event.preventDefault();
      ordered[next].focus();
      ordered[next].click();
    };
  });
  /** Returns whether that switched between Git and Tools. */
  function selectTab(name: string, destination: DestinationName) {
    const switched = state.destination !== destination;
    state.destination = destination;
    last[destination] = name;
    state.active = name;
    recent = [name, ...recent.filter(item => item !== name)].slice(0, names.length);
    rememberTabs();
    return switched;
  }
  /** Shows the groups and tabs next to the current tab. The stage shows the panels of both slots. */
  function showTabs() {
    const { active: selected, destination } = state;
    const section = sectionOf(selected);
    tabList.ariaLabel = destination!;
    for (const group of groups) {
      group.hidden = destination !== "Tools";
      group.ariaPressed = String(group.dataset.section === section);
    }
    for (const tab of tabs) {
      tab.hidden = tab.dataset.group !== section;
      const current = tab.id === "tab-" + selected;
      tab.ariaSelected = String(current);
      tab.tabIndex = current ? 0 : -1;
    }
  }
  const scrollToTab = () => tabList.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  /** The tab a destination opens with. */
  const lastTab = (destination: DestinationName) => last[destination] ?? defaults()[destination];
  /** Where Back leads from the chat details: another leaf of the upper slot. */
  const previousTab = () => recent.find(name => name !== "details" && isUpperLeaf(name) && destinationOf(name) === "Tools") ?? "files";
  /** The upper leaf of a tool that was shown last. A lower tool has only one leaf to reopen. */
  const recentOf = (leaves: readonly WorkbenchLeaf[]) =>
    recent.find((name): name is UpperLeaf => isUpperLeaf(name) && leaves.includes(name));
  /** The project's record as this window last wrote it, which outlives blocked storage. */
  const saved = (): unknown => tabPreferences.get(storageKey());

  return { names, restoreTabs, closeTabMenu, syncOverflow, selectTab, showTabs, scrollToTab, lastTab, previousTab, recentOf,
    remember: rememberTabs, saved };
}
