import { $, el } from "./app-dom.js";
import { displayText } from "./threads-ui.js";
import type { AppContext, Route } from "./app-types.js";
import type { ViewName } from "./renderer-types.js";
import type { ViewState } from "./ui-state.js";

// The address, the history and the view they show. Links, saved views and the navigation controls
// all go through `show` and `restoreRoute`.

type SavedRoute = Omit<ViewState, "updatedAt">;

// The workbench viewers name what they show in data-view too.
const NAVIGATION = "[data-view]:not(.wb-viewer)";

const hubViews = new Set<string>(["integrations", "mcp", "skills", "hooks", "plugins"]);
export const routeChatId = /^[a-z0-9][a-z0-9-]{0,127}$/i;
export const routeSection = /^[a-z][a-z0-9-]{0,47}$/;
// A row inside a setting adds a second part, such as reasoning.gpt-5.
export const routeAnchor = /^[a-z0-9][a-z0-9-]{0,47}(?:\.[a-z0-9][a-z0-9-]{0,95})?$/;

export function safeRouteFilePath(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value)) return null;
  if (/^([/\\]|[A-Za-z]:)/.test(value) ||
      value.split(/[\\/]/).some(part => part === "." || part === "..")) return null;
  const segments = value.replace(/\\/g, "/").split("/").filter(Boolean);
  return segments.length ? segments.join("/") : null;
}

type NavigationDeps = Pick<AppContext,
  "state" | "request" | "notice" | "chatFind" | "activeProject" | "sessionInProject" | "settingsBusy" | "catalogData" | "settings" | "chat" |
  "sources" | "boot" | "composer" | "sidebar" | "permissions" | "cockpit" | "hub" | "plugins" | "mcp" | "approvals" | "runLanes" | "settingsRail" | "skills" | "openCommandPalette" |
  "threads" | "workbench">;

export function mountAppNavigation(deps: NavigationDeps) {
  const { state, request, notice, chatFind, activeProject, sessionInProject, settingsBusy } = deps;

  // Keep legacy #view links short. More specific routes carry only the parameters
  // needed to reproduce the visible destination in this project.
  let restoringRoute = false, routeReady = false, routeSaveHold = false, routeGeneration = 0;
  const pendingViews = new Map<string, { value: SavedRoute; timer: ReturnType<typeof setTimeout> }>();
  const viewEndpoint = (id: string) => "/api/view-state?" + new URLSearchParams({ projectId: id });
  const selectedSection = () => $("settings-categories").querySelector<HTMLElement>("[aria-current]");
  function cancelRouteRestore() {
    routeGeneration++;
    restoringRoute = false;
  }
  function saveView(id: string) {
    const pending = pendingViews.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingViews.delete(id);
    void request(viewEndpoint(id), "PUT", pending.value).catch(() => { /* Older servers still support hash links. */ });
  }

  /** Sends the views whose save still waits. */
  function saveViews() {
    for (const id of [...pendingViews.keys()]) saveView(id);
  }

  function updateRoute(push = false) {
    if (!state.boot) return;
    const project = activeProject();
    const session = sessionInProject(project);
    const { workbenchTab, filePath, details } = deps.workbench.route;
    const section = selectedSection();
    $("breadcrumb-project").textContent = displayText(project?.name) || "Projects";
    $("breadcrumb-project").title = "Choose project · " + $("breadcrumb-project").textContent;
    $("breadcrumb-area").textContent = document.querySelector(`[data-view="${state.view}"] span:not([aria-hidden="true"])`)?.textContent ??
      $(state.view + "-title")?.textContent ?? "Chat";
    const leaf = $("breadcrumb");
    leaf.textContent = state.view === "chat" ? displayText(session?.title) :
      state.view === "settings" ? (section?.textContent?.trim() ?? "") : "";
    leaf.title = leaf.textContent;
    leaf.hidden = !leaf.textContent;
    const tab = $("breadcrumb-tab");
    tab.hidden = !workbenchTab || state.view === "settings" || state.view === "runs";
    const tabLabel = workbenchTab ? ($("tab-" + workbenchTab)?.ariaLabel ?? $("tab-" + workbenchTab)?.getAttribute("aria-label")) : "";
    const stage = $("breadcrumb-stage");
    if (stage.dataset.tab !== (workbenchTab || "")) {
      stage.dataset.tab = workbenchTab || "";
      stage.title = stage.ariaLabel = tabLabel!;
      stage.replaceChildren(el("span", tabLabel));
      if (workbenchTab) stage.append($("tab-" + workbenchTab).querySelector("svg")!.cloneNode(true));
    }
    $("breadcrumb-file").hidden = !filePath;
    $("breadcrumb-file").textContent = filePath ? " › " + filePath : "";
    $("breadcrumb-file").title = filePath || "";
    tab.title = tab.textContent;
    if (!routeReady || restoringRoute || routeSaveHold || (state.operation && state.session?.projectId && project?.id !== state.session.projectId)) return;

    const value: SavedRoute = { view: state.view, chatId: session?.id ?? null, settingsSection: section?.dataset?.settings ?? null,
      workbenchTab: workbenchTab ?? null, filePath: filePath ?? null };
    const params = new URLSearchParams();
    if (value.chatId) params.set("chatId", value.chatId);
    if (state.view === "settings") params.set("settingsSection", value.settingsSection!);
    if (workbenchTab) params.set("workbenchTab", workbenchTab);
    if (details) params.set("details", "open");
    if (state.view === "settings" && deps.settings.settingsAnchor?.section === value.settingsSection) params.set("anchor", deps.settings.settingsAnchor.anchor!);
    if (filePath) params.set("filePath", filePath);
    if (params.size && project) params.set("projectId", project.id);
    const hash = "#" + state.view + (params.size ? "?" + params : "");
    if (location.hash !== hash) {
      const historyState = { ...value };
      if (push) history.pushState(historyState, "", hash);
      else history.replaceState(historyState, "", hash);
    }
    if (!project) return;
    const id = project.id;
    // The slots and sizes go to the server only. History entries keep the route alone.
    const layout = deps.workbench.layoutFor(id);
    clearTimeout(pendingViews.get(id)?.timer);
    pendingViews.set(id, { value: layout ? { ...value, layout } : value, timer: setTimeout(() => saveView(id), 250) });
  }

  function hashRoute(): Route {
    const hash = location.hash.slice(1);
    const [name, ...parts] = hash.split("?")[0].split("/");
    const detail = parts[0] ?? null;
    const params = new URLSearchParams(hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "");
    const view = name === "workbench" ? "chat" : name || "chat";
    return {
      projectId: params.get("projectId"), view,
      chatId: params.get("chatId") || (name === "chat" ? detail : null),
      settingsSection: params.get("settingsSection") || (name === "settings" ? detail : null),
      anchor: params.get("anchor") || (name === "settings" && parts.length > 1 ? parts.slice(1, 3).join(".") : null),
      details: params.has("details") ? params.get("details") === "open" : undefined,
      workbenchTab: params.get("workbenchTab") || (name === "workbench" ? detail : null),
      filePath: params.get("filePath") || (name === "workbench" && parts.length > 1 ? parts.slice(1).join("/") : null),
    };
  }

  async function restoreRoute(route: Route,
    { restoreWorkbench = true, keepWorkbenchWhenMissing = false }: { restoreWorkbench?: boolean; keepWorkbenchWhenMissing?: boolean } = {}) {
    const generation = ++routeGeneration;
    restoringRoute = true;
    try {
      if (route.projectId && route.projectId !== activeProject()?.id) {
        if (state.boot!.projects.some(project => project.id === route.projectId)) {
          await deps.sidebar.changeProject("/api/projects/active", "PUT", { id: route.projectId }, { fromRestore: true });
        }
        if (generation !== routeGeneration) return;
        if (route.projectId !== activeProject()?.id) return notice("Choose the linked project to open this view.");
      }
      if (generation !== routeGeneration) return;
      const projectId = activeProject()?.id;
      if (route.chatId && routeChatId.test(route.chatId) &&
          (route.chatId !== state.session?.id || (state.session?.projectId && state.session.projectId !== projectId))) {
        const session = await deps.sidebar.openSession(route.chatId, undefined, {
          expectedProjectId: projectId, fromRoute: true,
          isStale: () => generation !== routeGeneration,
        });
        if (generation !== routeGeneration) return;
        if (!session) return;
      } else if (route.view === "chat" && !route.chatId && state.session && !deps.chat.navigationLocked()) deps.sidebar.resetChat();
      if (generation !== routeGeneration) return;
      const view = $(route.view!)?.classList.contains("view") ? route.view as ViewName : "chat";
      if (view !== state.view) show(view, { push: false, cancelRestore: false });
      if (route.settingsSection) {
        const anchor = typeof route.anchor === "string" && routeAnchor.test(route.anchor) ? route.anchor : undefined;
        deps.settings.selectSettings(route.settingsSection, anchor, { restoring: true });
      }
      if (restoreWorkbench) {
        const filePath = safeRouteFilePath(route.filePath);
        const tab = route.workbenchTab ?? (filePath ? "files" : route.details ? "details" : null);
        if (tab || !keepWorkbenchWhenMissing || route.details === false) deps.workbench.restore(tab as string | undefined, filePath as string | undefined, route.details);
      }
    } catch (error) { notice((error as Error).message); }
    finally {
      if (generation === routeGeneration) {
        restoringRoute = false;
        updateRoute();
      }
    }
  }

  function show(name: string, { push = true, cancelRestore = true }: { push?: boolean; cancelRestore?: boolean } = {}) {
    if (name !== "chat") chatFind.close();
    if (!$(name)?.classList.contains("view")) return;
    if (cancelRestore) cancelRouteRestore();
    deps.sidebar.hideSessionPreview();
    const changed = state.view !== name;
    const wasRuns = state.view === "runs";
    const restoreChatScroll = wasRuns && name !== "runs" ? deps.runLanes.leaveRuns() : undefined;
    state.view = name as ViewName;
    // The title bar shows the run status of the open chat, so only the chat view shows it.
    // Not data-view: that marks the navigation buttons.
    document.documentElement.dataset.shownView = name;
    deps.settingsRail.syncView(name as ViewName);
    if (changed && name === "chat" && !state.busy) void deps.threads.shown();
    void deps.boot.loadCapabilities();
    for (const section of document.querySelectorAll<HTMLElement>(".view")) section.hidden = section.id !== name;
    restoreChatScroll?.();
    const suspendWorkbench = name === "settings" || name === "runs";
    const suspensionChanged = deps.workbench.suspend(suspendWorkbench);
    if (cancelRestore && !suspensionChanged && !suspendWorkbench) deps.workbench.dismissOverlay({ navigate: false });
    deps.sidebar.closeSidebar();
    for (const nav of document.querySelectorAll<HTMLElement>(NAVIGATION)) {
      if (nav.dataset.view === name || (nav.id === "integrations-open" && hubViews.has(name))) nav.setAttribute("aria-current", "page");
      else nav.removeAttribute("aria-current");
    }
    $("integration-hub").hidden = !hubViews.has(name);
    deps.hub.showHubCatalog(false);
    $("back-to-chat").hidden = name === "chat";
    deps.chat.syncNextRunNote();
    updateRoute(push && (changed || name === "chat"));
    if (changed) {
      const heading = $(name + "-title") ?? $("area");
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    deps.sidebar.worktreeBadge($("chat-worktree"), name === "chat" && state.session?.worktree);
    $("chat-actions").hidden = name !== "chat" || !state.session?.id;
    $("chat-actions").open = false;
    $("project-picker").open = false;
    $("model-picker").open = false;
    if (name === "runs") {
      deps.runLanes.enterRuns();
      deps.approvals.renderInbox();
      if (state.boot) {
        void deps.cockpit.restoreRuns();
        void deps.approvals.refreshInbox();
      }
    }
    if (name === "agents") {
      deps.mcp.renderAgents();
      if (!state.busy) void deps.mcp.loadAgents();
    }
    if (name === "skills") void deps.skills.load();
    if (name === "memory") void deps.sources.refreshMemory();
    if (name === "files") deps.sources.renderSources();
    if (name === "mcp" && !$("mcp-catalog").hidden && !deps.catalogData) void deps.mcp.loadMcpCatalog();
    if (name === "settings" && state.boot) deps.settings.settingsUi.refresh();
    if (name === "settings" && state.boot) void deps.permissions.loadEffectivePolicy();
    if (name === "settings" && state.boot) void deps.settings.loadRuntimeSettings().catch((error) => notice(error.message));
    if (name === "plugins" && !settingsBusy()) {
      void deps.plugins.refreshIntegrationCounts().catch((error) => notice(error.message));
      if (!$("plugins-catalog").hidden) void deps.plugins.loadPluginView("catalog");
      if (!$("plugins-claude").hidden) void deps.plugins.loadPluginView("claude");
    }
  }

  function syncModalBackground() {
    const sidebar = $("sidebar");
    const workbenchModal = $("workbench").ariaModal === "true";
    const modal = workbenchModal || sidebar.ariaModal === "true";
    const main = document.querySelector("main")!;
    if (main.inert && !modal && $("approval")?.childElementCount) deps.approvals.chatDecisionAfter = performance.now() + 500;
    sidebar.inert = workbenchModal;
    const rail = $("tool-rail");
    rail.inert = modal || Boolean(rail.hidden);
    deps.sidebar.shell.querySelector<HTMLElement>(".titlebar")!.inert = main.inert = modal;
    // Keep alerts inside the active dialog's accessibility tree and Tab order.
    const notifications = document.querySelector(".notifications")!;
    const parent = workbenchModal ? $("workbench") : modal ? sidebar : document.body;
    if (notifications.parentElement !== parent) parent.append(notifications);
  }

  /** Attaches the sidebar, the title bar and the address. */
  function bindControls() {
    for (const nav of document.querySelectorAll<HTMLElement>(NAVIGATION)) nav.onclick = () => show(nav.dataset.view as ViewName);
    $("back-to-chat").onclick = () => show("chat");
    addEventListener("hashchange", () => {
      if (routeReady) void restoreRoute(hashRoute(), { keepWorkbenchWhenMissing: history.state?.workbenchTab !== null });
    });
    $("breadcrumb-area").onclick = () => {
      if (!$("workbench").hidden) $("workbench-close").click();
      if (state.view === "chat") return deps.threads.picker();
      if (state.view === "settings") {
        return deps.settings.settingsUi.openSearch();
      }
      const heading = $(state.view + "-title");
      heading?.focus();
      heading?.scrollIntoView({ block: "start" });
    };
    $("breadcrumb").onclick = () => {
      if (state.view === "settings") {
        deps.settings.selectSettings(selectedSection()!.dataset.settings!);
        selectedSection()!.focus();
      } else if (state.session) deps.threads.manage(state.session.id);
    };
    $("breadcrumb-tab").onclick = event => {
      if (event.target === $("breadcrumb-file")) deps.openCommandPalette("@");
      else $("tab-" + deps.workbench.route.workbenchTab)?.focus();
    };
    $("workbench-back").onclick = () => {
      $("workbench-close").click();
      if (state.view !== "chat") show("chat");
      deps.composer.focusComposer();
    };
    for (const item of $("sidebar").querySelectorAll<HTMLElement>("nav button[data-view]")) {
      item.ariaLabel = item.title = item.querySelector("span:last-of-type")!.textContent;
    }
    deps.sidebar.closeSidebar();
  }

  return {
    show, updateRoute, hashRoute, restoreRoute, cancelRouteRestore, saveViews, selectedSection, syncModalBackground, bindControls,
    get restoringRoute() { return restoringRoute; },
    get routeReady() { return routeReady; },
    set routeReady(value) { routeReady = value; },
    get routeSaveHold() { return routeSaveHold; },
    set routeSaveHold(value) { routeSaveHold = value; },
  };
}
