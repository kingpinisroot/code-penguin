import { destinations, destinationOf } from "./commands.js";
import type { DestinationName } from "./commands.js";
import {
  LAYOUT_LIMITS, LOWER_LEAVES, TOOLS, clampLowerHeight, closeSlot, defaultWidth, emptyLayout, focusedLeaf,
  isWorkbenchLeaf, layoutStorageKeys, migrateLayout, openLeaf, slotOf, toggleTool, toolOf, widthLimits,
  type ToolName, type WorkbenchLayout, type WorkbenchLeaf,
} from "./workbench-layout.js";
import { mountSplitter } from "./workbench-splitter.js";
import type { ToolRail } from "./workbench-rail.js";
import type { WorkbenchPanels } from "./workbench-ui-panels.js";
import type { WorkbenchTabs } from "./workbench-ui-tabs.js";
import type { Explorer, WorkbenchDeps, WorkbenchProject, WorkbenchRoute, WorkbenchState } from "./workbench-ui-types.js";

// The workbench as a whole: opening and closing its two slots, docking it beside the chat or laying it
// over the page, its sizes, the full screen browser, and what stays open across Settings, routes and projects.

const sheet = matchMedia("(max-width: 700px)");

const stored = (key: string): string | null => {
  try { return localStorage.getItem(key); } catch { return null; }
};
const store = (key: string, value: number) => {
  try { localStorage.setItem(key, String(value)); } catch { /* Storage is optional. */ }
};

export function mountWorkbenchStage(deps: WorkbenchDeps, state: WorkbenchState, tabs: WorkbenchTabs, panels: WorkbenchPanels,
  rail: ToolRail) {
  const { $, syncModalBackground, transientMenus, onNavigate, leaveSettings } = deps;
  const { browser, browserTab, revealBrowser, markBrowserPending, review, activity, sidechat, docs, views, terminals, closeQuickOpen } = panels;
  const { overlay } = state;
  const panel = $("workbench");
  const trigger = (destination: DestinationName) => $<HTMLButtonElement>(destinations[destination].button);
  const tools = trigger("Tools");
  const scrim = $("workbench-scrim");
  const main = document.querySelector("main")!;
  const sidebar = $("sidebar");
  const shell = sidebar.closest<HTMLElement>(".shell")!;
  const notifications = document.querySelector<HTMLElement>(".notifications")!;
  const fullscreenButton = $("browser-fullscreen");
  const slots = panel.querySelector<HTMLElement>(".wb-slots")!;
  const slotHandle = $("workbench-slot-splitter");
  /** Leaves that were on screen at the last render. A leaf that appears is loaded once. */
  let presented = new Set<WorkbenchLeaf>();
  /** The leaf `activate` is about to load itself. */
  let activating: WorkbenchLeaf | undefined;
  let sidechatShown = false;
  /** Destination whose width the dock has. */
  let widthShown: DestinationName | undefined;
  let suspendedRoute: WorkbenchRoute | undefined;
  let openedForDetails = false;
  let suppressNavigation = false;
  const notifyNavigation = (push = false) => {
    if (!suppressNavigation) onNavigate(push);
  };
  window.addEventListener("pagehide", () => {
    // Unloading releases the file preview without writing the reset state back
    // to the URL or durable view state.
    suppressNavigation = true;
    try {
      panels.stopWatching();
      views.files.reset();
    } finally {
      suppressNavigation = false;
    }
  });

  // ---- Drawer and full screen -------------------------------------------------
  // The drawer and sheet share the dock's DOM, including the live browser.
  // Leave native modal dialogs outside the inert background so they can stack.
  function syncOverlay() {
    syncRail();
    const modal = !panel.hidden && (overlay.matches || state.fullscreen);
    scrim.hidden = !modal || state.fullscreen;
    if (modal && sidebar.classList.contains("open")) $("menu").click();
    if (modal) {
      panel.setAttribute("role", "dialog");
      panel.ariaModal = "true";
    } else {
      panel.removeAttribute("role");
      panel.removeAttribute("aria-modal");
    }
    syncModalBackground();
    if (modal && (!panel.contains(document.activeElement) || !document.activeElement!.checkVisibility()) &&
        !document.querySelector("dialog[open], :popover-open")) {
      $("tab-" + state.active).focus({ preventScroll: true });
    }
  }
  notifications.addEventListener("click", event => {
    if (!(event.target as Element).closest("button")) return;
    if (panel.ariaModal === "true") syncOverlay();
    else if (sidebar.ariaModal === "true" && !(event.target as Element).checkVisibility()) $("search").focus();
  });
  function trapFocus(event: KeyboardEvent) {
    if (event.key !== "Tab" || event.defaultPrevented || (event.currentTarget as HTMLElement).ariaModal !== "true") return;
    const stops = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], summary, iframe, [contenteditable], [tabindex]")]
      .filter(node => (node.tabIndex >= 0 || (node.isContentEditable && !node.hasAttribute("tabindex"))) &&
        !node.matches(":disabled") && !node.closest("[inert]") && node.checkVisibility({ visibilityProperty: true }));
    if (document.activeElement === (event.shiftKey ? stops[0] : stops.at(-1))) {
      event.preventDefault();
      (event.shiftKey ? stops.at(-1)! : stops[0]).focus();
    }
  }
  panel.addEventListener("keydown", trapFocus);
  sidebar.addEventListener("keydown", trapFocus);
  window.addEventListener("resize", syncOverlay);
  scrim.onclick = () => setOpen(false);

  function setBrowserFullscreen(on: boolean) {
    state.fullscreen = Boolean(on);
    panel.classList.toggle("browser-fullscreen", state.fullscreen);
    widthSplitter.resize();
    syncOverlay();
    fullscreenButton.ariaPressed = String(state.fullscreen);
    fullscreenButton.title = fullscreenButton.ariaLabel = state.fullscreen ? "Exit full screen" : "Full screen browser";
    fullscreenButton.querySelector("use")!.setAttribute("href", state.fullscreen ? "#i-minimize" : "#i-maximize");
    if (state.fullscreen && state.active !== browserTab) activate(browserTab);
    else browser.layout();
  }
  fullscreenButton.onclick = () => setBrowserFullscreen(!state.fullscreen);
  if ($("composer")?.parentElement) {
    new MutationObserver(() => {
      if (state.fullscreen && ($("approval")?.childElementCount ?? 0) > 0) setBrowserFullscreen(false);
    }).observe($("composer").parentElement!, { subtree: true, childList: true });
  }
  // Check before the address field blurs or the app dismisses an open menu.
  document.addEventListener("keydown", (event) => {
    if (!state.fullscreen || event.key !== "Escape" || document.activeElement === $("browser-url") ||
        $("sidebar").classList.contains("open") || transientMenus.some(menu => menu.open) ||
        document.querySelector("dialog[open], :popover-open, details.session-menu[open], details.artifact-menu[open]")) return;
    event.preventDefault();
    setBrowserFullscreen(false);
    fullscreenButton.focus();
  }, true);
  function exitBrowserFullscreen() {
    if (state.fullscreen) setBrowserFullscreen(false);
  }

  // ---- Slots ------------------------------------------------------------------
  const onScreen = (): WorkbenchLeaf[] => panel.hidden ? []
    : [...(state.layout.upper ? [state.layout.upper] : []), ...state.layout.lower];

  /** Loads what a leaf shows. Only a lower leaf the user opened may take the focus. */
  function show(leaf: WorkbenchLeaf, focus = false) {
    if (leaf === "terminal") void terminals.show({ focus });
    views[leaf]?.load();
    docs.activate(leaf);
  }
  function showSidechat(visible: boolean) {
    if (visible === sidechatShown) return;
    sidechatShown = visible;
    sidechat.visible(visible);
  }
  const syncRail = () => rail.render({ open: onScreen(), hidden: state.suspended || overlay.matches });

  /** Draws the tabs, the slots and the rail from the layout. */
  function render() {
    const { active: selected, destination, layout } = state;
    panel.classList.toggle("details-sheet", selected === "details" && sheet.matches);
    panel.dataset.mode = sheet.matches ? "sheet" : overlay.matches ? "drawer" : "dock";
    $("details-back").hidden = openedForDetails;
    syncRail();
    if (panel.hidden) return;
    panel.ariaLabel = destination!;
    $("git-heading").hidden = destination !== "Git";
    for (const key of Object.keys(destinations) as DestinationName[]) trigger(key).ariaExpanded = String(key === destination);
    tabs.showTabs();
    // The panels stay where they are in the document, so terminals and lists keep their state.
    for (const name of tabs.names) {
      $($("tab-" + name).getAttribute("aria-controls")!).hidden =
        layout.upper !== name && !(layout.lower as readonly string[]).includes(name);
    }
    panel.dataset.upper = layout.upper ?? "";
    panel.dataset.lower = LOWER_LEAVES.filter(leaf => layout.lower.includes(leaf)).join(" ");
    panel.dataset.columns = layout.lower.length > 1 ? "2" : "1";
    slotHandle.hidden = !layout.upper || !layout.lower.length;
    if (slotHandle.hidden) panel.style.setProperty("--wb-lower-h", layout.lowerHeight + "px");
    else lowerSize.resize();
    const focused = document.activeElement;
    if (panel.contains(focused) && (focused!.closest("[hidden]") ||
        (panel.dataset.selected !== selected && focused!.matches('.wb-top [role="tab"]')))) {
      $("tab-" + selected).focus({ preventScroll: true });
    }
    if (layout.upper === "details") activity.markRead();
    panel.dataset.selected = selected;
    showSidechat(layout.lower.includes("sidechat"));
    const now = new Set(onScreen());
    const added = [...now].filter(leaf => !presented.has(leaf));
    presented = now;
    for (const leaf of added) if (leaf !== activating) show(leaf);
    // The native browser measures again: the lower slot changes the room of the upper one.
    browser.layout();
  }

  // ---- Sizes ------------------------------------------------------------------
  // Only the upper slot sets the width, so opening a lower tool never moves the dock or the browser.
  const widthOwner = (): DestinationName => destinationOf(state.layout.upper ?? "") ?? "Tools";
  const widthRange = () => widthLimits({ innerWidth, mainOffsetLeft: main.offsetLeft, railWidth: rail.element.offsetWidth });
  const widthSplitter = mountSplitter({
    handle: $("workbench-splitter"), axis: "horizontal", direction: -1, limits: widthRange,
    defaultSize: () => defaultWidth(widthOwner(), widthRange()),
    apply(width) {
      panel.style.width = overlay.matches ? "" : width + "px";
      render();
    },
    save(width) {
      const owner = widthOwner();
      state.layout = { ...state.layout, widths: { ...state.layout.widths, [owner]: width } };
      if (state.project) store(layoutStorageKeys(state.project.id).panels[owner], width);
      remember();
    },
    resizing: [panel, $("workbench-splitter")],
  });
  const lowerSize = mountSplitter({
    handle: slotHandle, axis: "vertical", direction: -1, defaultSize: () => LAYOUT_LIMITS.lowerHeight,
    limits: () => ({ min: LAYOUT_LIMITS.minLowerHeight, max: clampLowerHeight(Number.MAX_SAFE_INTEGER, slots.clientHeight) }),
    apply(height) {
      panel.style.setProperty("--wb-lower-h", height + "px");
      browser.layout();
    },
    save(height) {
      state.layout = { ...state.layout, lowerHeight: height };
      remember();
    },
    resizing: [panel, slotHandle],
  });
  // Both observers apply a frame later: a new size resizes what other observers watch in the same one.
  new ResizeObserver(() => requestAnimationFrame(() => { if (!panel.hidden && !slotHandle.hidden) lowerSize.resize(); })).observe(slots);
  function fitWidth() {
    const owner = widthOwner();
    if (owner === widthShown) return widthSplitter.resize();
    widthShown = owner;
    widthSplitter.restore(state.layout.widths[owner]);
  }
  const sidebarWidth = mountSplitter({
    handle: $("sidebar-splitter"), axis: "horizontal", direction: 1, defaultSize: () => 268,
    limits: () => ({ min: 248, max: 320 }),
    apply(width) {
      shell.style.setProperty("--sidebar-width", width + "px");
      widthSplitter.resize();
    },
    save: width => store("penguin-sidebar-width", width),
    resizing: [sidebar],
  });
  sidebarWidth.restore(Number(stored("penguin-sidebar-width")));
  window.addEventListener("resize", () => widthSplitter.resize());
  new ResizeObserver(() => requestAnimationFrame(() => widthSplitter.resize())).observe(sidebar);
  /** Keeps a change of the layout: in the tab record now, in the view state with the route. */
  function remember() {
    tabs.remember();
    notifyNavigation(false);
  }

  // ---- Opening and closing ----------------------------------------------------
  /** Lets go of the upper leaf before another one, or none, takes its place. False keeps it. */
  function leaveUpper(next: string | null) {
    const current = state.layout.upper;
    if (!current || current === next) return true;
    if (current === "files" && !views.files.leaveEditor()) return false;
    if (current === browserTab) browser.hide();
    return true;
  }

  /** `user` is false when a saved layout or a route opens the leaf; the focus then stays where it is. */
  function activate(name: string, explicit = true, user = true) {
    tabs.closeTabMenu();
    if (name !== "details") openedForDetails = false;
    const next = destinationOf(name);
    if (!next || !isWorkbenchLeaf(name) || state.suspended) return;
    if (slotOf(name) === "upper" && !leaveUpper(name)) return;
    if (name === browserTab) markBrowserPending(false);
    state.layout = openLeaf(state.layout, name);
    tabs.selectTab(name, next);
    activating = name;
    if (state.fullscreen && name !== browserTab) setBrowserFullscreen(false);
    fitWidth();
    activating = undefined;
    tabs.scrollToTab();
    show(name, user && state.layout.focus === "lower");
    browser.layout();
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(tabs.syncOverflow);
    notifyNavigation(explicit);
  }

  function setOpen(open: boolean, { name = state.active, explicit = true, navigate = true, user = true }:
    { name?: string; explicit?: boolean; navigate?: boolean; user?: boolean } = {}) {
    if (state.suspended) return;
    if (!open && !views.files.leaveEditor()) return;
    if (!open) browser.hide();
    const changed = panel.hidden === open;
    panel.hidden = !open;
    shell.classList.toggle("workbench-open", open);
    if (changed) {
      openedForDetails = open && name === "details";
      if (open && name !== "drafts") void docs.loadDrafts();
      activity.dismissOverlay();
      if (!open) for (const view of Object.values(views)) view.invalidate();
    }
    if (open) {
      activate(name, explicit, user);
      syncOverlay();
    } else {
      tabs.closeTabMenu();
      if (state.fullscreen) setBrowserFullscreen(false);
      syncOverlay();
      delete panel.dataset.selected;
      presented.clear();
      showSidechat(false);
      views.files.release();
      browser.layout();
      $("activity-panel").hidden = true;
      if (state.destination) {
        trigger(state.destination).ariaExpanded = "false";
        // A rail button that closed its tool keeps the focus.
        if (!rail.element.contains(document.activeElement)) trigger(state.destination).focus();
      }
      if (navigate) notifyNavigation(false);
    }
  }

  /** Closes one leaf. The other slot stays, and the workbench closes with its last leaf. */
  function closeLeaf(leaf: WorkbenchLeaf) {
    const slot = slotOf(leaf);
    if (slot === "upper" && !leaveUpper(null)) return;
    const next = closeSlot(state.layout, slot, leaf);
    const focused = focusedLeaf(next);
    state.layout = next;
    if (!focused) {
      tabs.remember();
      return setOpen(false);
    }
    if (slot === "upper" && state.fullscreen) setBrowserFullscreen(false);
    tabs.selectTab(focused, destinationOf(focused)!);
    fitWidth();
    tabs.scrollToTab();
    notifyNavigation(false);
  }

  /** What a rail button does. */
  function toggle(tool: ToolName) {
    if (state.suspended) return;
    const shown = onScreen().find(leaf => toolOf(leaf) === tool);
    if (shown) return closeLeaf(shown);
    // On an empty layout the toggle names the leaf the tool opens with: the one it showed last.
    const last = tabs.recentOf(TOOLS[tool].leaves);
    const opened = toggleTool(emptyLayout(), tool, last ? { [tool]: last } : {});
    setOpen(true, { name: focusedLeaf(opened)!, explicit: !panel.hidden });
  }

  for (const [key, command] of Object.entries(destinations) as [DestinationName, (typeof destinations)[DestinationName]][]) {
    const control = trigger(key);
    control.title = control.ariaLabel = command.label;
    control.onclick = () => {
      if (key === "Tools" && tools.classList.contains("browser-running") && (panel.hidden || state.destination !== key)) return revealBrowser();
      setOpen(Boolean(panel.hidden) || key !== state.destination, { name: tabs.lastTab(key), explicit: !panel.hidden });
    };
  }
  $("workbench-collapse").onclick = $("workbench-close").onclick = () => setOpen(false);

  // Working in a slot makes it the focused one, which the tabs, the route and the breadcrumb name.
  slots.addEventListener("focusin", event => {
    const section = (event.target as Element).closest<HTMLElement>("[data-slot]");
    if (!section || panel.hidden) return;
    const leaf = section.dataset.slot === "upper" ? state.layout.upper
      : state.layout.lower.find(open => section.id === "panel-" + open);
    if (!leaf || leaf === focusedLeaf(state.layout)) return;
    state.layout = openLeaf(state.layout, leaf);
    tabs.selectTab(leaf, destinationOf(leaf)!);
    render();
    notifyNavigation(false);
  });

  function reveal(name: string) {
    if (!destinationOf(name)) return;
    if (state.suspended) leaveSettings();
    setOpen(true, { name });
    $("tab-" + name).focus();
  }
  function openFile(path: string, deleted = false) {
    if (state.suspended) leaveSettings();
    const fromGit = !panel.hidden && !deleted && destinationOf(state.layout.upper ?? "") === "Git";
    setOpen(true, { name: deleted ? "diffs" : "files" });
    if (state.active !== (deleted ? "diffs" : "files")) return;
    (views[state.active] as Explorer).navigate({ path, fromGit, kind: deleted ? "diff" : "file", staged: false });
    $(`${state.active}-expand`).focus({ preventScroll: true });
  }
  $("details-back").onclick = () => reveal(tabs.previousTab());
  function closeDetails() {
    if (!openedForDetails) return reveal(tabs.previousTab());
    setOpen(false);
  }
  function dismissOverlay({ navigate = true } = {}) {
    if (overlay.matches && !panel.hidden) setOpen(false, { navigate });
    else exitBrowserFullscreen();
  }
  function toggleTerminal() {
    if (!panel.hidden && state.layout.lower.includes("terminal")) closeLeaf("terminal");
    else setOpen(true, { name: "terminal" });
  }

  // ---- Settings, routes and projects ------------------------------------------
  function route(): WorkbenchRoute {
    if (state.suspended) return suspendedRoute ?? {};
    // A turn diff is a snapshot. A reload would open the Git diff of its path instead.
    const view = views[state.active];
    return panel.hidden ? {} : { workbenchTab: state.active, details: state.active === "details", filePath: view?.kind === "turn" ? undefined : view?.path };
  }
  function suspend(value: boolean) {
    if (value === state.suspended) return false;
    for (const key of Object.keys(destinations) as DestinationName[]) trigger(key).disabled = value;
    if (value) {
      suspendedRoute = route();
      state.suspended = true;
      browser.hide();
      panel.hidden = true;
      shell.classList.remove("workbench-open");
      if (state.fullscreen) setBrowserFullscreen(false);
      tabs.closeTabMenu();
      if (state.destination) trigger(state.destination).ariaExpanded = "false";
      syncOverlay();
    } else {
      state.suspended = false;
      const kept = suspendedRoute;
      suspendedRoute = undefined;
      if (kept?.workbenchTab && kept.workbenchTab === panel.dataset.selected &&
          (views[state.active]?.kind === "turn" ? undefined : views[state.active]?.path) === kept.filePath) {
        panel.hidden = false;
        shell.classList.add("workbench-open");
        widthSplitter.resize();
        for (const leaf of onScreen()) views[leaf]?.load();
      } else if (kept?.workbenchTab) restore(kept.workbenchTab, kept.filePath);
      syncOverlay();
    }
    return true;
  }
  function restore(name: string | undefined, path?: string) {
    if (state.suspended) {
      suspendedRoute = destinationOf(name!) ? { workbenchTab: name, filePath: path, details: name === "details" } : {};
      return;
    }
    suppressNavigation = true;
    try {
      if (!tabs.names.includes(name!)) {
        if (!panel.hidden) setOpen(false);
        return;
      }
      setOpen(true, { name, user: false });
      if ((name === "files" || name === "diffs") && views[name].path !== path) {
        if (path) views[name].navigate({ path, kind: name === "files" ? "file" : "diff", staged: false });
        else views[name].close();
      }
    } finally {
      suppressNavigation = false;
    }
  }
  /** The layout of a project: the durable one, else what this browser stored, however old. */
  function loadLayout(projectId: string | undefined, durable: unknown): WorkbenchLayout {
    if (!projectId) return emptyLayout();
    const keys = layoutStorageKeys(projectId);
    return migrateLayout({
      durable, tabs: tabs.saved() ?? stored(keys.tabs),
      panels: { Git: stored(keys.panels.Git), Tools: stored(keys.panels.Tools) },
      projectWidth: stored(keys.projectWidth), globalWidth: stored(keys.globalWidth),
    });
  }
  function setProject(next: WorkbenchProject | undefined, durable?: unknown) {
    const changed = next?.id !== state.project?.id || next?.workspace !== state.project?.workspace;
    state.project = next;
    if (!changed) return;
    browser.syncProject(next?.id ?? null);
    terminals.reset();
    closeQuickOpen();
    tabs.restoreTabs();
    state.layout = loadLayout(next?.id, durable);
    state.active = focusedLeaf(state.layout) ?? state.active;
    widthShown = undefined;
    lowerSize.restore(state.layout.lowerHeight);
    presented.clear();
    if (state.suspended) {
      suspendedRoute = {};
      delete panel.dataset.selected;
      showSidechat(false);
    }
    state.destination = undefined;
    docs.project(next);
    review.reset();
    for (const view of Object.values(views)) view.reset();
    panels.watch();
    if (!panel.hidden) {
      suppressNavigation = true;
      try { activate(state.active, false, false); } finally { suppressNavigation = false; }
      syncOverlay();
    }
  }

  syncRail();

  return {
    activate, reveal, openFile, setOpen, closeDetails, dismissOverlay, notifyNavigation, toggle, toggleTerminal, exitBrowserFullscreen,
    resize: () => widthSplitter.resize(), suspend, route, restore, setProject,
    layoutFor: (projectId: string) => state.project?.id === projectId ? state.layout : undefined,
  };
}
