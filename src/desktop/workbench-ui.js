import { gitControls } from "./workbench-git.js";
import { mountActivityPanel } from "./activity-panel.js";
import { mountDocuments } from "./workbench-documents.js";
import { screenshotReasons } from "./chat-turns.js";
import { mountSidechat } from "./workbench-sidechat.js";
import { quickOpen, watchWorkspace } from "./workbench-live.js";
import { patchExcerpt } from "./review-findings.js";
import { mountAIReview } from "./workbench-ai-review.js";
import { reviewViews } from "./workbench-review.js";
import dart from "highlight.js/lib/languages/dart";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import elixir from "highlight.js/lib/languages/elixir";
import haskell from "highlight.js/lib/languages/haskell";
import protobuf from "highlight.js/lib/languages/protobuf";
import scala from "highlight.js/lib/languages/scala";

const bytes = (size) => size < 1024 ? `${size} B` : size < 1048576
  ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1048576).toFixed(1)} MiB`;
const overlay = matchMedia("(max-width: 1024px)");
const sheet = matchMedia("(max-width: 700px)");

function failureText({ code, message, details }) {
  if (code === "untracked_file") return "Untracked file · Blame is available after Git tracks the file.";
  if (code === "binary_file" && !details?.size) return "Binary file · Line annotations unavailable.";
  if (code === "binary_file") return `Binary file · ${bytes(details.size)}. Only UTF-8 text can be previewed.`;
  if (code === "file_too_large") return `File size ${bytes(details.size)} exceeds the ${bytes(details.limit)} preview limit.`;
  if (code === "not_a_git_repository") return "This workspace is not a Git repository.";
  return message;
}

export function mountWorkbench({ $, syncModalBackground, el, button, statePanel, icon, request, hljs, transientMenus, markdown, notice, syncProject, chat, documents, formatDuration, onNavigate, browserHost, serverNow, stopHelper }) {
  for (const [name, grammar] of Object.entries({ dart, dockerfile, elixir, haskell, protobuf, scala })) {
    hljs.registerLanguage(name, grammar);
  }
  const panel = $("workbench");
  const toggle = $("workbench-toggle");
  const scrim = $("workbench-scrim");
  const main = document.querySelector("main");
  const sidebar = $("sidebar");
  const shell = sidebar.closest(".shell");
  const notifications = document.querySelector(".notifications");
  const tabs = [...panel.querySelectorAll('.wb-top [role="tab"]')];
  const tabList = tabs[0].parentElement;
  const groups = [...$("workbench-groups").children];
  const sectionOf = name => $("tab-" + name).dataset.group;
  for (const group of groups) {
    group.onclick = () => {
      const match = name => sectionOf(name) === group.dataset.section;
      if (!match(active)) activate(recent.find(match) ?? names.find(match));
    };
  }
  const tabMenu = $("workbench-tabs");
  const overflowButton = $("workbench-overflow");
  const names = tabs.map(tab => tab.id.slice(4));
  const tabLabel = tab => tab.getAttribute("aria-label") ?? tab.textContent.trim();
  let pinned = [], recent = [];
  const storageKey = () => "penguin-tabs:" + (project?.id ?? "");
  function rememberTabs() {
    if (!project) return;
    try { localStorage.setItem(storageKey(), JSON.stringify({ active, pinned, recent })); }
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
    let saved;
    try { if (project) saved = JSON.parse(localStorage.getItem(storageKey())); } catch { /* Use defaults. */ }
    const valid = values => Array.isArray(values) ? [...new Set(values.filter(name => names.includes(name)))] : [];
    active = names.includes(saved?.active) ? saved.active : "files";
    pinned = valid(saved?.pinned);
    recent = valid(saved?.recent);
    arrangeTabs();
  }
  function renderTabMenu() {
    tabMenu.replaceChildren();
    const previous = recent.filter(name => name !== active).slice(0, 3);
    if (previous.length) {
      tabMenu.append(el("small", "Recent tabs"));
      for (const name of previous) {
        const row = button(tabLabel($("tab-" + name)), () => reveal(name), "quiet-button");
        row.dataset.recentTab = name;
        tabMenu.append(row);
      }
    }
    tabMenu.append(el("small", "All tabs"));
    for (const tab of tabList.children) {
      const name = tab.id.slice(4);
      const row = el("div");
      const open = button(tabLabel(tab), () => reveal(name), "quiet-button");
      open.dataset.tab = name;
      if (name === active) open.setAttribute("aria-current", "true");
      const pin = button("", () => {
        pinned = pinned.includes(name) ? pinned.filter(item => item !== name) : [...pinned, name];
        arrangeTabs();
        rememberTabs();
        renderTabMenu();
        tabMenu.querySelector('[data-pin="' + name + '"]')?.focus();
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
    const index = items.indexOf(event.target);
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
  function workbenchState(state, ...args) {
    const panel = statePanel(state, ...args);
    panel.classList.add("wb-state");
    if (state === "error") panel.classList.add("wb-error");
    return panel;
  }
  // Internal host contract: tab names must be registered workbench tabs.
  // Independent docks can supply reveal(), visible() and fullscreen() hooks.
  const viewport = browserHost?.element instanceof Element ? browserHost.element : $("browser-viewport");
  const browserTab = names.includes(browserHost?.tab) ? browserHost.tab : "browser";
  const ownerTab = $("tab-" + browserTab);
  const toggleLabel = toggle.ariaLabel;
  function markBrowserPending(pending) {
    toggle.classList.toggle("browser-running", pending);
    ownerTab.classList.toggle("browser-running", pending);
    toggle.title = toggle.ariaLabel = pending ? "Show browser activity" : toggleLabel;
  }
  const host = {
    element: viewport,
    tab: browserTab,
    visible: typeof browserHost?.visible === "function" ? () => browserHost.visible()
      : () => viewport.isConnected && viewport.checkVisibility({ visibilityProperty: true }),
    fullscreen: () => fullscreen || (typeof browserHost?.fullscreen === "function" && browserHost.fullscreen()),
    reveal() {
      if (typeof browserHost?.reveal === "function") return browserHost.reveal();
      if (!panel.contains(viewport)) return viewport.scrollIntoView({ block: "nearest" });
      active = browserTab;
      setOpen(true);
    },
  };
  const browser = mountBrowser($, transientMenus, {
    el, button, request, workbenchState, host, markBrowserPending,
  });
  const review = reviewViews({ el, button, patch, loadInto, openFile });
  const ai = mountAIReview({ $, el, button, request, chat, projectId: () => project?.id,
    visible: () => !panel.hidden && active === "review", close: () => setOpen(false),
    openFinding(finding) {
      reveal("diffs");
      views.diffs.navigate({ kind: "diff", path: finding.path, staged: finding.diff === "staged", finding });
      $("diffs-expand").focus({ preventScroll: true });
    } });
  function reveal(name) {
    active = name;
    setOpen(true);
    $(`tab-${name}`).focus();
  }
  let openedForDetails = false, splitRequested = false;
  const previousTab = () => recent.find(name => name !== "details") ?? "files";
  function setSplit(enabled) {
    splitRequested = enabled;
    try {
      if (project) localStorage.setItem("penguin-details-split:" + project.id, String(enabled));
    } catch { /* Keep the choice in this window. */ }
  }
  $("details-back").onclick = () => reveal(previousTab());
  $("details-split").onclick = () => {
    setSplit(!splitRequested);
    reveal(splitRequested ? previousTab() : "details");
  };
  function closeDetails() {
    const previous = previousTab();
    if (panel.classList.contains("details-split")) setSplit(false);
    if (!openedForDetails) return reveal(previous);
    setOpen(false);
    active = previous;
    rememberTabs();
  }
  const activity = mountActivityPanel({ $, el, button, icon, request, formatDuration, markdown, reveal, closeDetails, serverNow, stopHelper,
    toolActivity: chat.toolActivity, reasoningBlock: chat.reasoningBlock,
    notice, modal: documents.modal, patch, canRestore: chat.canRestore,
    restored(session) {
      chat.restored(session);
      void activity.git(project);
      for (const name of ["files", "diffs"]) {
        if (active === name && !panel.hidden) views[name].refresh();
        else views[name].invalidate();
      }
    },
    openDiff(path, patches) {
      reveal("diffs");
      views.diffs.navigate({ kind: "turn", path, patches });
      $("diffs-expand").focus({ preventScroll: true });
    },
  });
  const sidechat = mountSidechat({ $, el, button, request, markdown, chat, presence: activity.sidechat });
  const docs = mountDocuments({ $, el, button, icon, request, markdown, notice, reveal, ...documents });
  const views = { files: explorer("files"), diffs: explorer("diffs"), review: ai };
  let active = "files";
  let fullscreen = false;
  const fullscreenButton = $("browser-fullscreen");
  let project, stopWatch;
  const closeQuickOpen = quickOpen({ $, el, request, choose: openFile, currentProject: () => project });
  function openFile(path, deleted = false) {
    active = deleted ? "diffs" : "files";
    setOpen(true);
    views[active].navigate({ path, kind: deleted ? "diff" : "file", staged: false });
    $(`${active}-expand`).focus({ preventScroll: true });
  }
  function watch() {
    stopWatch?.();
    stopWatch = undefined;
    void activity.git(project);
    if (project) {
      stopWatch = watchWorkspace({ projectId: project.id, request, status: $("wb-watch"),
        syncProject: () => syncProject().catch((error) => notice(error.message)),
        refresh(event) {
          if (event?.type === "artifact_changed" || event?.type === "memory_draft_changed") return docs.event(event.type, event);
          void activity.git(project);
          if (!event) docs.refresh();
          for (const [name, view] of Object.entries(views)) {
            if (!panel.hidden && active === name) view.refresh(event);
            else view.invalidate();
          }
        },
      });
    }
  }
  let suppressNavigation = false;
  const notifyNavigation = (push = false) => {
    if (!suppressNavigation) onNavigate(push);
  };
  window.addEventListener("pagehide", () => {
    // Unloading releases the file preview without writing the reset state back
    // to the URL or durable view state.
    suppressNavigation = true;
    try {
      stopWatch?.();
      views.files.reset();
    } finally {
      suppressNavigation = false;
    }
  });

  // The drawer and sheet share the dock's DOM, including the live browser.
  // Leave native modal dialogs outside the inert background so they can stack.
  function syncOverlay() {
    const modal = !panel.hidden && (overlay.matches || fullscreen);
    scrim.hidden = !modal || fullscreen;
    if (modal && sidebar.classList.contains("open")) $("menu").click();
    if (modal) {
      panel.setAttribute("role", "dialog");
      panel.ariaModal = "true";
    } else {
      panel.removeAttribute("role");
      panel.removeAttribute("aria-modal");
    }
    syncModalBackground();
    if (modal && (!panel.contains(document.activeElement) || !document.activeElement.checkVisibility()) &&
        !document.querySelector("dialog[open], :popover-open")) {
      $("tab-" + active).focus({ preventScroll: true });
    }
  }
  notifications.addEventListener("click", event => {
    if (!event.target.closest("button")) return;
    if (panel.ariaModal === "true") syncOverlay();
    else if (sidebar.ariaModal === "true" && !event.target.checkVisibility()) $("search").focus();
  });
  function trapFocus(event) {
    if (event.key !== "Tab" || event.defaultPrevented || event.currentTarget.ariaModal !== "true") return;
    const stops = [...event.currentTarget.querySelectorAll("button, input, select, textarea, a[href], summary, iframe, [contenteditable], [tabindex]")]
      .filter(node => (node.tabIndex >= 0 || (node.isContentEditable && !node.hasAttribute("tabindex"))) &&
        !node.matches(":disabled") && !node.closest("[inert]") && node.checkVisibility({ visibilityProperty: true }));
    if (document.activeElement === (event.shiftKey ? stops[0] : stops.at(-1))) {
      event.preventDefault();
      (event.shiftKey ? stops.at(-1) : stops[0]).focus();
    }
  }
  panel.addEventListener("keydown", trapFocus);
  sidebar.addEventListener("keydown", trapFocus);
  window.addEventListener("resize", syncOverlay);
  scrim.onclick = () => setOpen(false);

  function setBrowserFullscreen(on) {
    fullscreen = Boolean(on);
    panel.classList.toggle("browser-fullscreen", fullscreen);
    stageWidth.resize();
    syncOverlay();
    fullscreenButton.ariaPressed = String(fullscreen);
    fullscreenButton.title = fullscreenButton.ariaLabel = fullscreen ? "Exit full screen" : "Full screen browser";
    fullscreenButton.querySelector("use").setAttribute("href", fullscreen ? "#i-minimize" : "#i-maximize");
    if (fullscreen && active !== browserTab) activate(browserTab);
    else browser.layout();
  }
  fullscreenButton.onclick = () => setBrowserFullscreen(!fullscreen);
  if ($("composer")?.parentElement) {
    new MutationObserver(() => {
      if (fullscreen && ($("approval")?.childElementCount ?? 0) > 0) setBrowserFullscreen(false);
    }).observe($("composer").parentElement, { subtree: true, childList: true });
  }
  // Check before the address field blurs or the app dismisses an open menu.
  document.addEventListener("keydown", (event) => {
    if (!fullscreen || event.key !== "Escape" || document.activeElement === $("browser-url") ||
        $("sidebar").classList.contains("open") || transientMenus.some(menu => menu.open) ||
        document.querySelector("dialog[open], :popover-open, details.session-menu[open], details.artifact-menu[open]")) return;
    event.preventDefault();
    setBrowserFullscreen(false);
    fullscreenButton.focus();
  }, true);

  function activate(name, explicit = true) {
    if (tabMenu.matches(":popover-open")) tabMenu.hidePopover();
    if (name !== "details") openedForDetails = false;
    if (name === "details") splitRequested = false;
    if (name === browserTab) markBrowserPending(false);
    active = name;
    recent = [name, ...recent.filter(item => item !== name)].slice(0, names.length);
    rememberTabs();
    if (fullscreen && name !== browserTab) setBrowserFullscreen(false);
    stageWidth.resize();
    tabList.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    views[name]?.load();
    docs.activate(name);
    browser.layout();
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(syncOverflow);
    notifyNavigation(explicit);
  }

  function dismissOverlay({ navigate = true } = {}) {
    if (overlay.matches && !panel.hidden) setOpen(false, { navigate });
    else if (fullscreen) setBrowserFullscreen(false);
  }

  function setOpen(open, { explicit = true, navigate = true } = {}) {
    const changed = panel.hidden === open;
    panel.hidden = !open;
    shell.classList.toggle("workbench-open", open);
    if (changed) {
      openedForDetails = open && active === "details";
      if (open && active !== "drafts") void docs.loadDrafts();
      activity.dismissOverlay();
      if (!open) for (const view of Object.values(views)) view.invalidate();
    }
    toggle.ariaExpanded = String(open);
    syncOverlay();
    if (open) activate(active, explicit);
    else {
      if (tabMenu.matches(":popover-open")) tabMenu.hidePopover();
      if (fullscreen) setBrowserFullscreen(false);
      delete panel.dataset.selected;
      sidechat.visible(false);
      views.files.release();
      browser.layout();
      $("activity-panel").hidden = true;
      $("activity-toggle").ariaExpanded = "false";
      const returnTo = active === "details" && $("activity-toggle").offsetWidth ? $("activity-toggle") : toggle;
      returnTo.focus();
      if (navigate) notifyNavigation(false);
    }
  }
  toggle.onclick = () => {
    if (panel.hidden && toggle.classList.contains("browser-running")) {
      markBrowserPending(false);
      host.reveal();
    } else setOpen(panel.hidden, { explicit: false });
  };
  $("workbench-collapse").onclick = $("workbench-close").onclick = () => setOpen(false);
  tabs.forEach(tab => {
    tab.onclick = () => activate(tab.id.slice(4));
    tab.onkeydown = (event) => {
      const ordered = [...tabList.children].filter(item => !item.hidden);
      const index = ordered.indexOf(tab);
      const count = ordered.length;
      const next = { ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      ordered[next].focus();
      ordered[next].click();
    };
  });
  // Split needs 480 px for chat, 400 for the primary dock and 320 for Details
  // after subtracting the sidebar (1480 px total with the default expanded sidebar).
  const available = () => innerWidth - main.offsetLeft - 480;
  const canSplit = () => innerWidth >= 1280 && available() >= 720;
  function showStage(width) {
    const splitAvailable = canSplit();
    const split = splitRequested && splitAvailable && !fullscreen;
    const details = active === "details" || split;
    const selected = active;
    panel.style.width = overlay.matches ? "" : (width + (split ? 320 : 0)) + "px";
    panel.classList.toggle("details-split", split);
    panel.classList.toggle("details-sheet", details && sheet.matches);
    panel.dataset.mode = sheet.matches ? "sheet" : overlay.matches ? "drawer" : "dock";
    $("details-split").hidden = !splitAvailable;
    $("details-split").ariaPressed = String(split);
    $("details-split").textContent = split ? "Unsplit" : "Split";
    $("details-back").hidden = split || openedForDetails;
    if (panel.hidden) return;
    const section = sectionOf(selected);
    for (const group of groups) group.ariaPressed = String(group.dataset.section === section);
    for (const tab of tabs) {
      tab.hidden = tab.dataset.group !== section;
      const current = tab.id === "tab-" + selected;
      tab.ariaSelected = String(current);
      tab.tabIndex = current ? 0 : -1;
      $(tab.getAttribute("aria-controls")).hidden = !current && !(split && tab.id === "tab-details");
    }
    if (panel.contains(document.activeElement) && (document.activeElement.closest("[hidden]") ||
        (panel.dataset.selected !== selected && document.activeElement.matches('[role="tab"]')))) {
      $("tab-" + selected).focus({ preventScroll: true });
    }
    $("activity-toggle").ariaExpanded = String(details);
    if (details) activity.markRead();
    if (panel.dataset.selected !== selected) sidechat.visible(selected === "sidechat");
    panel.dataset.selected = selected;
    browser.layout();
  }
  const stageWidth = installSplitter(panel, $("workbench-splitter"), {
    initial: 440, direction: -1, apply: showStage,
    limits() {
      const wide = innerWidth >= 1280;
      const extra = splitRequested && canSplit() ? 320 : 0;
      const min = extra ? 400 : wide ? 420 : 360;
      const max = overlay.matches ? 420 : Math.min(wide ? 560 : 420, available() - extra);
      return { min, max };
    },
  });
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

  // The pending node belongs to a single request. Closing a preview, refreshing
  // a list or switching projects detaches it, including nested folder requests.
  async function loadInto(target, endpoint, query, render, recover) {
    const retry = () => { if (target.isConnected) void loadInto(target, endpoint, query, render, recover); };
    const pending = workbenchState("loading", "Loading…", "");
    target.replaceChildren(pending);
    if (!project) {
      target.replaceChildren(workbenchState("empty", "No project selected",
        "Choose a project to browse its workspace.", "Choose project", event => {
          event.stopPropagation();
          dismissOverlay();
          $("breadcrumb-project").click();
        }));
      return;
    }
    const params = new URLSearchParams({ projectId: project.id, ...query });
    try {
      const preview = endpoint === "workspace/preview";
      const response = await request(`/api/${endpoint}?${params}`, "GET", undefined, preview);
      const data = preview ? {
        projectId: decodeURIComponent(response.headers.get("X-Penguin-Project-Id")),
        kind: response.headers.get("X-Penguin-Preview-Kind"), blob: await response.blob(),
      } : response;
      if (!pending.isConnected || data.projectId !== project?.id) return;
      pending.replaceWith(render(data));
    } catch (error) {
      if (!pending.isConnected || recover?.(error)) return;
      target.replaceChildren(workbenchState("error", "Could not load", failureText(error), "Retry", retry));
    }
  }

  function explorer(name) {
    const root = $(`panel-${name}`);
    const heading = root.querySelector(".wb-heading");
    const list = root.querySelector(".wb-list");
    const viewer = root.querySelector(".wb-viewer");
    const pathLabel = root.querySelector(".wb-path");
    const content = root.querySelector(".wb-content");
    const expand = $(`${name}-expand`);
    const files = name === "files";
    const actions = el("div", undefined, "wb-actions");
    content.before(actions);
    const expanded = new Set();
    let current, dirty = false, blobUrl;
    function release() {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      blobUrl = undefined;
      content.replaceChildren();
    }
    function action(label, handler) {
      actions.append(button(label, handler, "wb-action"));
    }
    function fileActions(path) {
      const desktop = window.penguinDesktop;
      const bridge = desktop?.workbench;
      for (const [method, label] of [["revealFile", "Reveal"], ["openFile", "Open externally"]]) {
        if (bridge?.[method]) action(label, async () => {
          const result = await bridge[method]({ projectId: project.id, path });
          if (!result.ok) notice(result.error);
        });
      }
      if (desktop?.copyCode || navigator.clipboard?.writeText) action("Copy path", async () => {
        try {
          if (desktop?.copyCode) await desktop.copyCode(path);
          else await navigator.clipboard.writeText(path);
          notice("Workspace-relative path copied.", "success");
        } catch { notice("Could not copy the path."); }
      });
    }
    function navigate(view) {
      const { path, kind, staged } = view;
      current = view;
      if (name === active && !panel.hidden) notifyNavigation(false);
      if (files) {
        for (const row of list.querySelectorAll(".wb-row")) {
          if (row.title === path) row.setAttribute("aria-current", "true");
          else row.removeAttribute("aria-current");
        }
      }
      release();
      dirty = false;
      actions.replaceChildren();
      viewer.hidden = false;
      const title = { log: "History", blame: "Blame", changes: "Changeset", turn: "Turn diff" }[kind];
      pathLabel.textContent = pathLabel.title = [title, path, view.revision?.slice(0, 8)].filter(Boolean).join(" · ");
      if (kind === "changes" && !view.expanded) view.expanded = new Set();
      if (path) {
        if (kind !== "file") action("File", () => openFile(path));
        if (kind !== "log") action("History", () => navigate({ kind: "log", path }));
        if (kind !== "blame" && !/\.(png|jpe?g|gif|webp|avif|bmp|ico|pdf)$/i.test(path)) {
          action("Blame", () => navigate({ kind: "blame", path }));
        }
        fileActions(path);
      }
      if (kind === "turn") {
        showList(false);
        const snapshot = el("div", undefined, "wb-review");
        for (const part of view.patches) snapshot.append(patch(part));
        content.append(snapshot);
      } else if (kind === "diff") {
        void loadInto(content, "git/diff", { path, staged }, data => patch(data, view.finding));
      } else if (kind !== "file") {
        review.page(content, view, navigate);
      } else if (/\.pdf$/i.test(path)) {
        const available = window.penguinDesktop?.workbench?.openFile;
        content.append(el("p", available ? "Use Open externally to view this PDF in your system viewer."
          : "Open this PDF in a system viewer. Inline PDF previews are unavailable.", "wb-note"));
      } else if (/\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(path)) {
        void loadInto(content, "workspace/preview", { path }, ({ kind, blob }) => {
          if (kind !== "image" || !blob.type.startsWith("image/")) throw new Error("Unsupported image format.");
          const image = el("img", undefined, "wb-image");
          image.alt = path;
          image.onerror = () => {
            if (image.isConnected) image.replaceWith(el("p", "Image could not be decoded.", "wb-note"));
          };
          blobUrl = URL.createObjectURL(blob);
          image.src = blobUrl;
          return image;
        });
      } else {
        void loadInto(content, "workspace/file", { path }, (data) => {
          if (data.language !== "markdown") return source(data);
          action(view.raw ? "Preview" : "Source", () => navigate({ ...view, raw: !view.raw }));
          return view.raw ? source(data) : markdown(data.content);
        });
      }
    }
    if (!files) {
      $("review-all").onclick = () => { navigate({ kind: "changes" }); showList(false); };
      $("git-history").onclick = () => { navigate({ kind: "log" }); showList(false); };
    }

    function showList(show) {
      list.hidden = !show;
      expand.ariaExpanded = String(show);
    }
    expand.onclick = () => showList(list.hidden);
    function close() {
      current = undefined;
      if (name === active && !panel.hidden) notifyNavigation(false);
      release();
      actions.replaceChildren();
      list.querySelector("[aria-current]")?.removeAttribute("aria-current");
      viewer.hidden = true;
      showList(true);
    }
    $(`${name}-close`).onclick = close;

    function preview(row, path, staged) {
      list.querySelector("[aria-current]")?.removeAttribute("aria-current");
      row.setAttribute("aria-current", "true");
      navigate({ kind: files ? "file" : "diff", path, staged });
      row.scrollIntoView({ block: "nearest" });
    }

    function folder(target, path) {
      void loadInto(target, "workspace/tree", { path, depth: 1 }, ({ entries, truncated, limits }) => {
        const items = document.createDocumentFragment();
        if (!entries.length) {
          items.append(workbenchState("empty", "Empty folder",
            "This folder has no files or subfolders.", "Refresh", () => refresh()));
        }
        for (const entry of entries) {
          const row = button("", null, "wb-row");
          row.title = entry.path;
          const directory = entry.type === "directory";
          if (directory) {
            const children = el("div", undefined, "wb-children");
            children.hidden = true;
            children.dataset.directory = entry.path;
            row.ariaExpanded = "false";
            row.append(icon("right"));
            row.onclick = () => {
              children.hidden = !children.hidden;
              row.ariaExpanded = String(!children.hidden);
              if (!children.hidden) {
                expanded.add(entry.path);
                folder(children, entry.path);
              } else {
                expanded.delete(entry.path);
                children.replaceChildren();
              }
            };
            items.append(row, children);
            if (expanded.has(entry.path)) row.onclick();
          } else {
            if (current?.path === entry.path) row.setAttribute("aria-current", "true");
            row.onclick = () => preview(row, entry.path);
            items.append(row);
          }
          row.append(icon(directory ? "folder" : "file"), el("span", entry.name));
          if (entry.symlink) row.append(el("small", "Link"));
          if (!directory) row.append(el("small", bytes(entry.size)));
        }
        if (truncated) items.append(el("p", `Listing limited to ${limits.maxEntries} entries.`, "wb-note"));
        return items;
      });
    }

    let git;
    const rows = el("div");
    function loadChanges() {
      if (!git && project) {
        const controls = gitControls({ $, el, button, request, modal: documents.modal, field: documents.field,
          projectId: project.id, current: () => git === controls, list,
          refresh() {
            void activity.git(project);
            refresh();
          },
        });
        git = controls;
        list.append(git.box, rows);
      }
      void loadInto(git ? rows : list, "git/status", {}, changes);
    }

    function changes({ repository, branch, counts, files, truncated, limits }) {
      git?.status(repository ? files : null);
      if (!repository) {
        return workbenchState("empty", "This workspace is not a Git repository.",
          "Open a folder that uses Git to review changes.", "Show files", () => $("tab-files")?.click());
      }
      heading.textContent = branch?.head || branch?.oid?.slice(0, 8) || "Detached HEAD";
      heading.prepend(icon("fork"));
      if (branch?.ahead != null) heading.append(el("small", ` · ${branch.ahead} ahead · ${branch.behind} behind`, "muted"));
      heading.title = branch?.upstream ?? "";
      const items = document.createDocumentFragment();
      if (truncated) items.append(el("p", `Partial Git status · up to ${limits.maxFiles} files.`, "wb-note"));
      if (!files.length && !truncated) {
        items.append(workbenchState("empty", "Working tree clean",
          "Changed files appear here after edits or a run.", "Refresh", () => refresh()));
      }
      for (const [key, label] of [["conflicted", "Conflicts"], ["staged", "Staged"], ["unstaged", "Changes"], ["untracked", "Untracked"]]) {
        if (!counts[key]) continue;
        const group = el("details");
        group.open = true;
        const summary = el("summary", label);
        summary.append(el("small", counts[key]));
        group.append(summary);
        const staged = key === "staged";
        for (const file of files) {
          if (!file[key]) continue;
          const row = button("", () => preview(row, file.path, staged), "wb-row");
          if (current?.path === file.path && current.staged === staged) row.setAttribute("aria-current", "true");
          row.title = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
          row.dataset.status = file.conflicted ? "U" : staged ? file.index : file.worktree;
          row.append(icon("file"), el("span", row.title), el("b", row.dataset.status));
          const line = el("div", undefined, "wb-git-file");
          line.append(row);
          if (!file.conflicted && git) line.append(git.indexButton([file], staged));
          group.append(line);
        }
        items.append(group);
      }
      return items;
    }

    function load() {
      if (dirty) return refresh();
      if (list.hasChildNodes()) return;
      heading.textContent = files ? project?.name ?? "Workspace" : "Git changes";
      heading.title = files ? project?.workspace ?? "" : "";
      if (files) folder(list, "");
      else loadChanges();
    }
    function reset() {
      close();
      git = undefined;
      expanded.clear();
      list.replaceChildren();
      dirty = false;
    }
    function refresh(event) {
      dirty = false;
      const workspace = event?.type === "workspace_changed";
      const all = !event || event.overflow;
      if (!files) loadChanges();
      else if (all) {
        list.replaceChildren();
        load();
      } else if (workspace) {
        if (event.directories.includes("")) folder(list, "");
        else for (const node of list.querySelectorAll("[data-directory]")) {
          if (node.isConnected && !node.hidden && event.directories.includes(node.dataset.directory)) {
            folder(node, node.dataset.directory);
          }
        }
      }
      if (!current) return;
      if (current.kind === "file" && !all && !event.paths?.includes(current.path)) return;
      if (current.kind === "log" && workspace && !all) return;
      // The lines of a finding belong to the diff it was opened from.
      delete current.finding;
      if (current.kind === "changes") current.scroll = content.querySelector(".wb-review")?.scrollTop ?? current.scroll;
      navigate(current);
    }
    $(`${name}-refresh`).onclick = () => refresh();
    return { load, reset, navigate, refresh, release, close, get path() { return current?.path; }, get kind() { return current?.kind; }, invalidate() { dirty = true; } };
  }

  function source({ language, content, lineCount, size, eol }) {
    const fragment = document.createDocumentFragment();
    const pre = el("pre", undefined, "wb-code");
    pre.tabIndex = 0;
    const code = el("code", content);
    // Keep minified files and very large inputs off the synchronous tokenizer.
    const highlight = language && hljs.getLanguage(language) && size <= 128 * 1024 &&
      content.split("\n").every((line) => line.length < 10000);
    if (highlight) code.innerHTML = hljs.highlight(content, { language, ignoreIllegals: true }).value;
    const gutter = el("span", Array.from({ length: lineCount }, (_, i) => i + 1).join("\n"), "wb-lines");
    gutter.ariaHidden = "true";
    pre.append(gutter, code);
    const meta = [highlight ? language : "Plain text", bytes(size), eol === "none" ? "" : eol.toUpperCase(), "Read only"];
    fragment.append(pre, el("div", meta.filter(Boolean).join(" · "), "wb-meta"));
    return fragment;
  }

  function patch({ patch, staged, additions, deletions, binary, truncated, limits, label }, finding) {
    const fragment = document.createDocumentFragment();
    const meta = el("div", label ?? (staged ? "Staged" : "Working tree"), "wb-meta");
    if (binary) meta.append(" · Binary file");
    else if (truncated) meta.append(` · Patch truncated at ${bytes(limits.maxBytes)}`);
    else if (additions != null && deletions != null) meta.append(el("b", `+${additions}`, "wb-plus"), el("b", `−${deletions}`, "wb-minus"));
    fragment.append(meta);
    if (!patch) {
      if (!label && !truncated && !binary) fragment.append(el("p", "No differences", "wb-note"));
      return fragment;
    }
    const pre = el("pre", undefined, "wb-patch");
    pre.tabIndex = 0;
    const lines = patch.match(/[^\n]*\n|[^\n]+$/g);
    // A patch of single-character lines can otherwise create 250k DOM nodes.
    if (lines.length > 20000) {
      pre.textContent = patch;
      meta.append(" · Plain text");
      fragment.append(pre);
      return fragment;
    }
    let inHunk = false;
    for (const line of lines) {
      if (line.startsWith("@@")) inHunk = true;
      const style = !inHunk || line.startsWith("@@") ? "wb-hunk"
        : line.startsWith("+") ? "wb-plus" : line.startsWith("-") ? "wb-minus" : "";
      pre.append(el("span", line, style));
    }
    const marked = finding ? patchExcerpt(patch, finding).filter(row => row.hit).map(row => pre.children[row.index]) : [];
    for (const line of marked) line.classList.add("wb-target");
    if (marked.length) requestAnimationFrame(() => marked[0].scrollIntoView({ block: "center" }));
    fragment.append(pre);
    return fragment;
  }

  return {
    reveal, openFile, dismissOverlay,
    get route() {
      // A turn diff is a snapshot. A reload would open the Git diff of its path instead.
      const view = views[active];
      return panel.hidden ? {} : { workbenchTab: active, details: splitRequested || active === "details", filePath: view?.kind === "turn" ? undefined : view?.path };
    },
    restore(name, path, details) {
      suppressNavigation = true;
      try {
        if (!names.includes(name)) {
          if (!panel.hidden) setOpen(false);
          return;
        }
        if (details !== undefined) splitRequested = details && name !== "details";
        active = name;
        setOpen(true);
        if (name === "files" || name === "diffs") {
          if (path) views[name].navigate({ path, kind: name === "files" ? "file" : "diff", staged: false });
          else views[name].close();
        }
      } finally {
        suppressNavigation = false;
      }
    },
    setProject(next) {
      const changed = next?.id !== project?.id || next?.workspace !== project?.workspace;
      project = next;
      if (!changed) return;
      closeQuickOpen();
      restoreTabs();
      splitRequested = false;
      try { splitRequested = active !== "details" && localStorage.getItem("penguin-details-split:" + project?.id) === "true"; }
      catch { /* Storage can be disabled. */ }
      stageWidth.restore(project?.id && "penguin-workbench-width:" + project.id, "workbench-width");
      docs.project(next);
      review.reset();
      for (const view of Object.values(views)) view.reset();
      watch();
      if (!panel.hidden) {
        suppressNavigation = true;
        try { activate(active, false); } finally { suppressNavigation = false; }
        syncOverlay();
      }
    },
    activity,
    syncChat(id, locked, conversation) {
      browser.syncChat(id);
      activity.sync(id, conversation);
      docs.session(id);
      ai.syncChat(id, locked);
      sidechat.sync(id);
    },
    docs,
    syncSideModel: sidechat.controls,
    refreshReview: ai.refresh,
    artifact: review.artifact,
    withMenu: browser.withMenu,
    browserRun: browser.runStarted,
    exitBrowserFullscreen() { if (fullscreen) setBrowserFullscreen(false); },
  };
}

// Save only explicit edits. A smaller window must never replace a preferred width.
function installSplitter(panel, handle, { initial, direction, limits, apply }) {
  let preferred = initial, key, offset, startWidth;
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
    const next = { ArrowLeft: width - 24 * direction, ArrowRight: width + 24 * direction, Home: 0, End: innerWidth }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    resize(next);
    if (Number(handle.ariaValueNow) !== width) save();
  };
  return {
    resize,
    restore(storageKey, legacyKey) {
      key = storageKey;
      preferred = initial;
      try {
        const saved = key && Number(localStorage.getItem(key) ?? (legacyKey && localStorage.getItem(legacyKey)));
        if (Number.isFinite(saved) && saved > 0) preferred = saved;
      } catch { /* Storage can be disabled. */ }
      resize();
    },
  };
}

const BROWSER_ACTIONS = { navigate: "Opened", snapshot: "Read page", screenshot: "Browser screenshot", click: "Clicked", fill: "Filled", wait: "Waited", state: "Checked state" };
const BROWSER_OUTCOMES = { error: "failed", declined: "declined", cancelled: "stopped" };

function mountBrowser($, menus, { el, button, request, workbenchState, host, markBrowserPending }) {
  const bridge = window.penguinDesktop?.browser;
  const slots = $("browser-slots");
  const viewport = host.element;
  const url = $("browser-url");
  const status = $("browser-status");
  const toolbar = $("browser-toolbar");
  if (!bridge) {
    slots.hidden = true;
    slots.replaceChildren();
    toolbar.hidden = true;
    status.textContent = "The embedded browser is available in the Electron desktop app.";
    status.dataset.state = "empty";
    const panel = workbenchState("empty", "Browser unavailable",
      "The embedded browser is available in the Electron desktop app.",
      "Close workbench", () => $("workbench-close").click());
    panel.id = "browser-empty";
    viewport.replaceChildren(panel);
    return { layout() {}, withMenu: (show) => show(), runStarted() {}, syncChat() {} };
  }
  let lastState, currentSessionId;
  const slotEligible = (slot) => Boolean(slot && (slot.used !== false || slot.agentActive || slot.url || slot.loading));
  const chatSlot = (state) => currentSessionId && Array.isArray(state?.slots)
    ? state.slots.find(slot => slot.sessionId === currentSessionId && slotEligible(slot)) : undefined;
  function renderSlots(state) {
    const hadFocus = slots.contains(document.activeElement);
    slots.hidden = !Array.isArray(state.slots) || state.slots.length <= 1;
    if (slots.hidden) {
      slots.replaceChildren();
      if (hadFocus) $("tab-" + host.tab).focus();
      return;
    }
    // Keep each surviving tab and its keyboard focus across page updates.
    const previous = new Map([...slots.children].map(item => [item.dataset.slotId, item]));
    state.slots.forEach((slot, index) => {
      let item = previous.get(slot.id);
      previous.delete(slot.id);
      if (!item) {
        item = el("div", undefined, "browser-slot-item");
        item.dataset.slotId = slot.id;
        const tab = button("", () => void invoke("select", slot.id), "browser-slot");
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-controls", viewport.id);
        tab.append(el("span"));
        item.append(tab);
      }
      if (slots.children[index] !== item) slots.insertBefore(item, slots.children[index] ?? null);
      const tab = item.firstElementChild;
      const active = slot.active || slot.id === state.activeSlotId;
      const label = slot.label || (slot.kind === "primary" ? "Browser" : "Chat browser");
      tab.classList.toggle("active", active);
      tab.ariaSelected = String(active);
      tab.tabIndex = active ? 0 : -1;
      if (tab.title !== label) tab.lastElementChild.textContent = tab.title = label;
      const dot = tab.querySelector(".browser-slot-dot");
      if (slot.runId && !dot) {
        tab.prepend(el("span", undefined, "browser-slot-dot"));
        tab.setAttribute("aria-description", "Running");
      } else if (!slot.runId && dot) {
        dot.remove();
        tab.removeAttribute("aria-description");
      }
      const closable = slot.kind === "run" && !slot.runId;
      if (closable && !tab.nextElementSibling) {
        const close = button("×", () => void invoke("closeSlot", slot.id), "browser-slot-close");
        close.setAttribute("aria-label", "Close browser session");
        item.append(close);
      } else if (!closable) tab.nextElementSibling?.remove();
    });
    for (const item of previous.values()) item.remove();
    const selected = slots.querySelector(".active");
    if (hadFocus && !slots.contains(document.activeElement)) selected?.focus();
    if (state.activeSlotId !== lastState?.activeSlotId) selected?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  // Move focus only. Activating a different tab can close an unused idle session.
  slots.onkeydown = (event) => {
    const tabs = [...slots.querySelectorAll(".browser-slot")];
    const index = tabs.indexOf(event.target);
    if (index < 0) return;
    const count = tabs.length;
    const next = { ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next].focus();
  };
  // Agent control. Every string shown here comes from page content or the
  // model, so it is set as text only.
  let agentRun = null;
  function renderAgent(agent, state) {
    const box = $("browser-agent");
    if (!agent) {
      box.hidden = true;
      if (agentRun !== null) markBrowserPending(false);
      agentRun = null;
      return;
    }
    if (agent.runId !== agentRun) {
      agentRun = agent.runId;
      $("browser-agent-log").open = true;
      $("browser-run-note").hidden = true;
      const activeSlot = Array.isArray(state.slots) && state.slots.find(slot => slot.active || slot.id === state.activeSlotId);
      const currentChat = !activeSlot?.sessionId || activeSlot.sessionId === currentSessionId;
      // Opening the modal drawer would interrupt typing in the current chat.
      markBrowserPending(currentChat && overlay.matches && !host.visible());
      if (currentChat && !overlay.matches) host.reveal();
    }
    box.hidden = false;
    box.dataset.status = agent.status;
    $("browser-agent-action").textContent = agent.status === "confirming" ? `Waiting for your confirmation · ${agent.action ?? ""}`
      : agent.action ?? (agent.activity.length ? "Waiting for the next step" : "Starting");
    $("browser-agent-activity").replaceChildren(...agent.activity.slice().reverse().map((entry) => {
      const item = document.createElement("li");
      item.dataset.outcome = entry.outcome;
      item.textContent = [BROWSER_ACTIONS[entry.action] ?? entry.action, entry.detail, BROWSER_OUTCOMES[entry.outcome],
        entry.action === "screenshot" ? screenshotReasons[entry.code] : entry.code].filter(Boolean).join(" · ");
      item.title = item.textContent;
      return item;
    }));
    const stop = $("browser-agent-stop");
    stop.disabled = false;
    stop.onclick = async () => {
      stop.disabled = true;
      try { await request("/api/stop", "POST", { id: agent.runId }); }
      catch (error) { stop.disabled = false; report(error.message); }
    };
  }

  let showing = false;
  let nativeMenu = false;
  let frame = 0;
  let currentUrl = "";
  let emptyPanel;
  function syncEmptyState(state) {
    if (!state?.url && !state?.loading && !state?.error) {
      if (!emptyPanel?.isConnected || emptyPanel.dataset.state !== "empty") {
        emptyPanel = workbenchState("empty", "Start browsing",
          "Enter a URL or localhost address above. Ask Code Penguin to use the browser when you want it controlled.",
          "Focus address bar", () => { url.focus(); url.select(); });
        emptyPanel.id = "browser-empty";
        viewport.replaceChildren(emptyPanel);
      }
      return;
    }
    if (state?.error) {
      const label = { blocked: "Blocked", load: "Load failed", crashed: "Page crashed" }[state.error.kind] ?? "Page failed";
      emptyPanel = workbenchState("error", label, state.error.description || "The page could not be loaded.",
        "Retry", () => void invoke("reload"));
      emptyPanel.id = "browser-empty";
      viewport.replaceChildren(emptyPanel);
      return;
    }
    if (emptyPanel?.isConnected) emptyPanel.remove();
    emptyPanel = null;
  }
  update({ url: "", title: "", canGoBack: false, canGoForward: false, loading: false });
  function report(message) {
    status.textContent = message;
    status.title = message;
    status.classList.add("wb-error");
    status.dataset.state = "error";
  }
  function update(state) {
    renderSlots(state);
    syncEmptyState(state);
    const match = chatSlot(state);
    const prevMatch = chatSlot(lastState);
    // Keep an explicit tab choice until this chat gains a browser or changes runs.
    lastState = { activeSlotId: state.activeSlotId,
      slots: Array.isArray(state.slots) ? state.slots.map(slot => ({ ...slot })) : [] };
    if (match && match.id !== state.activeSlotId && bridge.select &&
        (!prevMatch || prevMatch.id !== match.id || (Boolean(match.runId) && prevMatch.runId !== match.runId))) {
      void invoke("select", match.id);
    }
    if (document.activeElement !== url && (state.url !== currentUrl || state.loading)) url.value = state.url;
    currentUrl = state.url;
    $("browser-back").disabled = !state.canGoBack;
    $("browser-forward").disabled = !state.canGoForward;
    $("browser-reload").disabled = !state.url;
    toolbar.ariaBusy = String(state.loading);
    status.classList.remove("wb-error");
    status.dataset.state = state.loading ? "loading" : !state.url ? "empty" : "ready";
    status.textContent = state.loading ? "Loading…" : state.title || state.url || "Enter an address to start browsing.";
    status.title = status.textContent;
    if (state.error) {
      const label = { blocked: "Blocked", load: "Load failed", crashed: "Page crashed" }[state.error.kind];
      report(`${label} · ${state.error.description}`);
    }
    renderAgent(state.agent ?? null, state);
  }

  async function invoke(method, arg) {
    try {
      const result = await (arg === undefined ? bridge[method]() : bridge[method](arg));
      if (result) update(result);
      return true;
    } catch (error) {
      if (method === "show") showing = false;
      report(error.message.split("Error: ").at(-1));
      return false;
    }
  }
  for (const action of ["back", "forward", "reload"]) {
    $(`browser-${action}`).onclick = () => void invoke(action);
  }
  toolbar.onsubmit = (event) => {
    event.preventDefault();
    url.blur();
    void invoke("navigate", url.value.trim());
  };
  url.onfocus = () => url.select();
  url.onkeydown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      url.value = currentUrl;
      url.blur();
    }
  };

  function paletteOverlapsBrowser() {
    const palette = document.querySelector(".slash-palette:not([hidden]), #code-composer:not([hidden])");
    if (!palette) return false;
    const a = palette.getBoundingClientRect();
    const b = viewport.getBoundingClientRect();
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }
  function covered() {
    return nativeMenu || document.hidden || !host.visible() || !viewport.isConnected ||
      viewport.closest("[hidden], [inert], .resizing") || Boolean(document.querySelector("dialog[open], :popover-open")) || $("sidebar").classList.contains("open") ||
      menus.some((menu) => menu.open) || paletteOverlapsBrowser() || document.querySelector("details.session-menu[open], details.artifact-menu[open], #alert:not([hidden])") ||
      document.querySelector("#toasts:not([hidden]) > :not([hidden])") ||
      ((overlay.matches || host.fullscreen()) && ($("approval")?.childElementCount ?? 0) > 0);
  }
  function hide() {
    if (!showing) return;
    showing = false;
    return invoke("hide");
  }
  // Native contents paint above the entire DOM. Hide synchronously on overlay
  // changes, but coalesce geometry reads until the next layout frame.
  function layout() {
    if (covered()) {
      cancelAnimationFrame(frame);
      frame = 0;
      return hide();
    }
    if (frame) return;
    frame = requestAnimationFrame(async () => {
      frame = 0;
      const { x, y, width, height } = viewport.getBoundingClientRect();
      if (covered() || !width || !height || !viewport.checkVisibility({ visibilityProperty: true })) return hide();
      const bounds = { x, y, width, height };
      if (showing) return invoke("setBounds", bounds);
      showing = true;
      if (await invoke("show", bounds) && showing) await invoke("getState");
    });
  }

  const unsubscribe = bridge.onState((state) => {
    update(state);
    // The main process also hides the view on renderer/project changes.
    if (!state.visible && showing) {
      showing = false;
      layout();
    }
  });
  new ResizeObserver(layout).observe(viewport);
  const observer = new MutationObserver(layout);
  observer.observe($("toasts"), { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
  for (let node = viewport; node; node = node.parentElement) {
    observer.observe(node, { attributes: true, attributeFilter: ["hidden", "inert", "class", "style"] });
    node.addEventListener("scroll", layout, { passive: true });
  }
  for (const node of [...menus, $("dialog"), $("onboarding"), $("onboarding-checklist"), $("approval-inbox"), $("quick-dialog"), $("command-palette"), $("subagent-chat"), $("sidebar"), $("slash-palette"), $("mention-palette"), $("code-composer"), $("alert")]) {
    if (node) observer.observe(node, { attributes: true, attributeFilter: ["hidden", "open", "class"] });
  }
  if ($("composer")?.parentElement) observer.observe($("composer").parentElement, { subtree: true, childList: true });
  observer.observe($("scroll"), { subtree: true, attributes: true, attributeFilter: ["open"] });
  observer.observe($("sessions"), { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
  $("run-cockpit").addEventListener("toggle", layout);
  $("workbench-tabs").addEventListener("toggle", layout);
  document.addEventListener("visibilitychange", layout);
  window.addEventListener("pagehide", () => {
    cancelAnimationFrame(frame);
    unsubscribe();
    void hide();
  });
  return {
    layout,
    syncChat(sessionId) {
      const changed = sessionId !== currentSessionId;
      currentSessionId = sessionId;
      if (changed) markBrowserPending(false);
      if (!changed || !sessionId || !bridge.select || !Array.isArray(lastState?.slots)) return;
      const match = chatSlot(lastState);
      if (match && match.id !== lastState.activeSlotId) void invoke("select", match.id);
    },
    /** Say when a run cannot use this browser (the `started` event's `browser` field). */
    runStarted(info) {
      const note = $("browser-run-note");
      const reason = info && !info.available && info.reason && !/only available in the Code Penguin desktop app/.test(info.reason) ? info.reason : "";
      note.textContent = reason;
      note.hidden = !reason;
    },
    async withMenu(show) {
      nativeMenu = true;
      try {
        await layout();
        await show();
      } finally {
        nativeMenu = false;
        layout();
      }
    },
  };
}
