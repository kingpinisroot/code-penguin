import { destinations, destinationOf } from "./commands.js";
import type { DestinationName } from "./commands.js";
import type { WorkbenchPanels } from "./workbench-ui-panels.js";
import type { WorkbenchTabs } from "./workbench-ui-tabs.js";
import type { Explorer, WorkbenchDeps, WorkbenchProject, WorkbenchRoute, WorkbenchState } from "./workbench-ui-types.js";

// The workbench as a whole: opening it at a tab, docking it beside the chat or laying it over the
// page, its width, the full screen browser, and what stays open across Settings, routes and projects.

interface SplitterOptions {
  initial: number;
  /** 1 for a panel left of its handle, -1 for one to the right. */
  direction: 1 | -1;
  limits(): { min: number; max: number };
  apply(width: number): void;
}

const sheet = matchMedia("(max-width: 700px)");

export function mountWorkbenchStage(deps: WorkbenchDeps, state: WorkbenchState, tabs: WorkbenchTabs, panels: WorkbenchPanels) {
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
    stageWidth.resize();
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

  // ---- Opening and closing ----------------------------------------------------
  function activate(name: string, explicit = true) {
    tabs.closeTabMenu();
    if (name !== "details") openedForDetails = false;
    const next = destinationOf(name);
    if (!next || state.suspended) return;
    if (state.active === "files" && name !== state.active && !views.files.leaveEditor()) return;
    if (state.active === browserTab && name !== state.active) browser.hide();
    if (name === browserTab) markBrowserPending(false);
    const switched = tabs.selectTab(name, next);
    if (state.fullscreen && name !== browserTab) setBrowserFullscreen(false);
    if (switched) restoreWidth();
    else stageWidth.resize();
    tabs.scrollToTab();
    if (name === "terminal") void terminals.show();
    views[name]?.load();
    docs.activate(name);
    browser.layout();
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(tabs.syncOverflow);
    notifyNavigation(explicit);
  }

  function setOpen(open: boolean, { name = state.active, explicit = true, navigate = true }: { name?: string; explicit?: boolean; navigate?: boolean } = {}) {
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
      activate(name, explicit);
      syncOverlay();
    } else {
      tabs.closeTabMenu();
      if (state.fullscreen) setBrowserFullscreen(false);
      syncOverlay();
      delete panel.dataset.selected;
      sidechat.visible(false);
      views.files.release();
      browser.layout();
      $("activity-panel").hidden = true;
      trigger(state.destination!).ariaExpanded = "false";
      trigger(state.destination!).focus();
      if (navigate) notifyNavigation(false);
    }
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

  function reveal(name: string) {
    if (!destinationOf(name)) return;
    if (state.suspended) leaveSettings();
    setOpen(true, { name });
    $("tab-" + name).focus();
  }
  function openFile(path: string, deleted = false) {
    if (state.suspended) leaveSettings();
    const fromGit = state.destination === "Git" && !panel.hidden && !deleted;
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
    if (!panel.hidden && state.active === "terminal") setOpen(false);
    else setOpen(true, { name: "terminal" });
  }

  // ---- Width ------------------------------------------------------------------
  const available = () => innerWidth - main.offsetLeft - 480;
  function showStage(width: number) {
    const { active: selected, destination } = state;
    const details = selected === "details";
    panel.style.width = overlay.matches ? "" : width + "px";
    panel.classList.toggle("details-sheet", details && sheet.matches);
    panel.dataset.mode = sheet.matches ? "sheet" : overlay.matches ? "drawer" : "dock";
    $("details-back").hidden = openedForDetails;
    if (panel.hidden) return;
    panel.ariaLabel = destination!;
    $("git-heading").hidden = destination !== "Git";
    for (const key of Object.keys(destinations) as DestinationName[]) trigger(key).ariaExpanded = String(key === destination);
    tabs.showTabs();
    if (panel.contains(document.activeElement) && (document.activeElement!.closest("[hidden]") ||
        (panel.dataset.selected !== selected && document.activeElement!.matches('[role="tab"]')))) {
      $("tab-" + selected).focus({ preventScroll: true });
    }
    if (details) activity.markRead();
    if (panel.dataset.selected !== selected) sidechat.visible(selected === "sidechat");
    panel.dataset.selected = selected;
    browser.layout();
  }
  const stageWidth = installSplitter(panel, $("workbench-splitter"), {
    initial: 440, direction: -1, apply: showStage,
    limits() {
      return { min: 360, max: Math.max(360, Math.min(720, available())) };
    },
  });
  function restoreWidth() {
    const { project } = state;
    stageWidth.restore(project && "penguin-panel-v2:" + project.id + ":" + state.destination,
      project && "penguin-workbench-width:" + project.id, destinations[state.destination!].width);
  }
  const sidebarWidth = installSplitter(sidebar, $("sidebar-splitter"), {
    initial: 280, direction: 1, limits: () => ({ min: 248, max: 320 }),
    apply(width) {
      shell.style.setProperty("--sidebar-width", width + "px");
      stageWidth.resize();
    },
  });
  sidebarWidth.restore("penguin-sidebar-width");
  window.addEventListener("resize", () => stageWidth.resize());
  new ResizeObserver(() => stageWidth.resize()).observe(sidebar);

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
        stageWidth.resize();
        syncOverlay();
        views[state.active]?.load();
      } else if (kept?.workbenchTab) restore(kept.workbenchTab, kept.filePath);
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
      setOpen(true, { name });
      if ((name === "files" || name === "diffs") && views[name].path !== path) {
        if (path) views[name].navigate({ path, kind: name === "files" ? "file" : "diff", staged: false });
        else views[name].close();
      }
    } finally {
      suppressNavigation = false;
    }
  }
  function setProject(next: WorkbenchProject | undefined) {
    const changed = next?.id !== state.project?.id || next?.workspace !== state.project?.workspace;
    state.project = next;
    if (!changed) return;
    browser.syncProject(next?.id ?? null);
    terminals.reset();
    closeQuickOpen();
    tabs.restoreTabs();
    if (state.suspended) {
      suspendedRoute = {};
      delete panel.dataset.selected;
      sidechat.visible(false);
    }
    state.destination = undefined;
    docs.project(next);
    review.reset();
    for (const view of Object.values(views)) view.reset();
    panels.watch();
    if (!panel.hidden) {
      suppressNavigation = true;
      try { activate(state.active, false); } finally { suppressNavigation = false; }
      syncOverlay();
    }
  }

  return {
    activate, reveal, openFile, setOpen, closeDetails, dismissOverlay, notifyNavigation, toggleTerminal, exitBrowserFullscreen,
    resize: stageWidth.resize, suspend, route, restore, setProject,
  };
}

// Save only explicit edits. A smaller window must never replace a preferred width.
function installSplitter(panel: HTMLElement, handle: HTMLElement, { initial, direction, limits, apply }: SplitterOptions) {
  const shell = panel.closest(".shell")!;
  const widths = new Map<string, number>();
  let preferred = initial, key: string | undefined, offset: number, startWidth: number;
  handle.title = "Drag to resize · Double-click to reset";
  function resize(value = preferred) {
    const { min, max } = limits();
    const width = Math.round(Math.max(min, Math.min(max, value)));
    handle.ariaValueMin = String(min);
    handle.ariaValueMax = String(max);
    handle.ariaValueNow = String(width);
    apply(width);
  }
  function save(value = Number(handle.ariaValueNow)) {
    preferred = value;
    if (key) widths.set(key, preferred);
    try { if (key) localStorage.setItem(key, String(preferred)); } catch { /* Storage is optional. */ }
  }
  handle.ondblclick = () => {
    save(initial);
    resize();
  };
  handle.onpointerdown = event => {
    if (event.button !== 0) return;
    startWidth = Number(handle.ariaValueNow);
    offset = startWidth - direction * event.clientX;
    handle.setPointerCapture(event.pointerId);
    panel.classList.add("resizing");
    shell.classList.add("is-resizing");
  };
  handle.onpointermove = event => {
    if (handle.hasPointerCapture(event.pointerId)) resize(direction * event.clientX + offset);
  };
  handle.onlostpointercapture = () => {
    panel.classList.remove("resizing");
    shell.classList.remove("is-resizing");
    if (Number(handle.ariaValueNow) !== startWidth) save();
  };
  handle.onkeydown = event => {
    const width = Number(handle.ariaValueNow);
    const next = ({ ArrowLeft: width - 24 * direction, ArrowRight: width + 24 * direction, Home: 0, End: innerWidth } as Record<string, number | undefined>)[event.key];
    if (next === undefined) return;
    event.preventDefault();
    resize(next);
    if (Number(handle.ariaValueNow) !== width) save();
  };
  return {
    resize,
    restore(storageKey: string | undefined, legacyKey?: string, defaultWidth = initial) {
      initial = defaultWidth;
      key = storageKey;
      preferred = initial;
      try {
        const saved = key && Number(widths.get(key) ?? localStorage.getItem(key) ??
          (legacyKey && localStorage.getItem(legacyKey)) ?? (direction < 0 ? localStorage.getItem("workbench-width") : null));
        if (Number.isFinite(saved) && (saved as number) > 0) preferred = saved as number;
      } catch { /* Storage can be disabled. */ }
      resize();
    },
  };
}
