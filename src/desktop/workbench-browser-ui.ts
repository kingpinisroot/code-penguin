import { screenshotReasons } from "./chat-turns.js";
import type { BrowserActivity, BrowserAgentState } from "../browser/agent.js";
import { createLayoutClock } from "./browser-layout.js";
import type { BrowserPoolState, BrowserSlotSummary } from "../browser/pool.js";
import type { BrowserBounds, BrowserLayoutToken } from "./browser-layout.js";
import type { BrowserBridge, DomQuery, RendererDeps, StatePanelFn } from "./renderer-types.js";

/** The state the panel shows. It starts with an empty page, before the pool has reported its tabs. */
type BrowserState = Partial<BrowserPoolState> & Pick<BrowserPoolState, "url" | "title" | "loading" | "canGoBack" | "canGoForward">;

/** Methods that `invoke` calls. `select` is checked before use: the bridge may lack it. */
type BrowserMethod = Exclude<keyof BrowserBridge, "onState">;

/** The dock that holds the Browser tab. */
interface BrowserPanelHost {
  element: HTMLElement;
  /** Name of the workbench tab. */
  tab: string;
  visible(): boolean;
  fullscreen(): boolean;
  reveal(): void;
}

interface BrowserPanelDeps extends Pick<RendererDeps, "el" | "button" | "request"> {
  workbenchState: StatePanelFn;
  host: BrowserPanelHost;
  /** Marks the tab while a run uses a browser that is out of sight. */
  markBrowserPending(pending: boolean): void;
  /** Matches while the workbench is a modal drawer. */
  overlay: MediaQueryList;
}

export interface BrowserPanel {
  hide(): unknown;
  layout(): unknown;
  /** Hides the native view while `show` keeps a menu open. */
  withMenu(show: () => unknown): unknown;
  runStarted(info?: { available: boolean; reason?: string | null } | null): void;
  syncChat(sessionId: string | null | undefined): void;
  syncProject(projectId: string | null): void;
}

const BROWSER_ACTIONS: Record<BrowserActivity["action"], string> = { navigate: "Opened", snapshot: "Read page", screenshot: "Browser screenshot", click: "Clicked", fill: "Filled", wait: "Waited", state: "Checked state" };
const BROWSER_OUTCOMES: Partial<Record<BrowserActivity["outcome"], string>> = { error: "failed", declined: "declined", cancelled: "stopped" };

export function mountBrowser($: DomQuery, menus: readonly (HTMLElement & { open: boolean })[], { el, button, request, workbenchState, host, markBrowserPending, overlay }: BrowserPanelDeps): BrowserPanel {
  const bridge = window.penguinDesktop?.browser;
  const slots = $("browser-slots");
  const viewport = host.element;
  const url = $<HTMLInputElement>("browser-url");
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
    return { hide() {}, layout() {}, withMenu: (show) => show(), runStarted() {}, syncChat() {}, syncProject() {} };
  }
  let lastState: BrowserState | undefined, currentSessionId: string | null | undefined, currentProjectId: string | null = null;
  const slotEligible = (slot: BrowserSlotSummary) => Boolean(slot && (slot.used !== false || slot.agentActive || slot.url || slot.loading));
  // The pool keeps every project's pages. Only this project's tabs, and slots without a project, show here.
  const inProject = (slot: BrowserSlotSummary) => !currentProjectId || !slot.projectId || slot.projectId === currentProjectId;
  const projectSlots = (state: BrowserState | undefined) => Array.isArray(state?.slots) ? state.slots.filter(inProject) : [];
  const chatSlot = (state: BrowserState | undefined) => currentSessionId
    ? projectSlots(state).find(slot => slot.sessionId === currentSessionId && slotEligible(slot)) : undefined;
  const isForeign = (state: BrowserState) => Array.isArray(state?.slots) &&
    state.slots.some(slot => slot.id === state.activeSlotId && !inProject(slot));
  // The tab to show instead of another project's: this chat's, else this project's latest, else a shared one.
  const ownSlot = (state: BrowserState) => {
    const eligible = projectSlots(state).filter(slotEligible);
    return chatSlot(state) ?? eligible.findLast(slot => slot.projectId) ?? eligible.at(-1);
  };
  const isClosable = (slot: BrowserSlotSummary) => !slot.runId && (slot.kind === "run" || Boolean(slot.sessionId || slot.used || slot.url));
  function renderSlots(state: BrowserState) {
    const hadFocus = slots.contains(document.activeElement);
    const tabs = foreignActive && !ownSlot(state) ? [] : projectSlots(state);
    // A single blank browser needs no tab. One with a page keeps it, so it can be closed.
    slots.hidden = !tabs.length || (tabs.length === 1 && !isClosable(tabs[0]) && !tabs[0].used && !tabs[0].url);
    if (slots.hidden) {
      slots.replaceChildren();
      if (hadFocus) $("tab-" + host.tab).focus();
      return;
    }
    // Keep each surviving tab and its keyboard focus across page updates.
    const previous = new Map(([...slots.children] as HTMLElement[]).map((item): [string | undefined, HTMLElement] => [item.dataset.slotId, item]));
    tabs.forEach((slot, index) => {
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
      const tab = item.firstElementChild as HTMLElement;
      const active = slot.active || slot.id === state.activeSlotId;
      const label = slot.label || (slot.kind === "primary" ? "Browser" : "Chat browser");
      tab.classList.toggle("active", active);
      tab.ariaSelected = String(active);
      tab.tabIndex = active ? 0 : -1;
      if (tab.title !== label) tab.lastElementChild!.textContent = tab.title = label;
      const dot = tab.querySelector(".browser-slot-dot");
      if (slot.runId && !dot) {
        tab.prepend(el("span", undefined, "browser-slot-dot"));
        tab.setAttribute("aria-description", "Running");
      } else if (!slot.runId && dot) {
        dot.remove();
        tab.removeAttribute("aria-description");
      }
      const closable = isClosable(slot);
      if (closable && !tab.nextElementSibling) {
        const close = button("×", () => void invoke("closeSlot", slot.id), "browser-slot-close");
        close.setAttribute("aria-label", "Close browser session");
        item.append(close);
      } else if (!closable) tab.nextElementSibling?.remove();
    });
    for (const item of previous.values()) item.remove();
    const selected = slots.querySelector<HTMLElement>(".active");
    if (hadFocus && !slots.contains(document.activeElement)) selected?.focus();
    if (state.activeSlotId !== lastState?.activeSlotId) selected?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  // Move focus only. Activating a different tab can close an unused idle session.
  slots.onkeydown = (event) => {
    const tabs = [...slots.querySelectorAll<HTMLElement>(".browser-slot")];
    const index = tabs.indexOf(event.target as HTMLElement);
    if (index < 0) return;
    const count = tabs.length;
    const next = ({ ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 } as Partial<Record<string, number>>)[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next].focus();
  };
  // Agent control. Every string shown here comes from page content or the
  // model, so it is set as text only.
  let agentRun: string | null = null;
  function renderAgent(agent: BrowserAgentState | null, state: BrowserState, wasForeign = false) {
    const box = $("browser-agent");
    if (foreignActive) {
      // Keep the known run, so returning to its project does not reveal the workbench again.
      box.hidden = true;
      markBrowserPending(false);
      return;
    }
    if (!agent) {
      box.hidden = true;
      if (agentRun !== null) markBrowserPending(false);
      agentRun = null;
      return;
    }
    const activeSlot = (Array.isArray(state.slots) && state.slots.find(slot => slot.active || slot.id === state.activeSlotId)) as BrowserSlotSummary | undefined;
    const currentChat = !activeSlot?.sessionId || activeSlot.sessionId === currentSessionId;
    if (agent.runId !== agentRun) {
      agentRun = agent.runId;
      $<HTMLDetailsElement>("browser-agent-log").open = true;
      $("browser-run-note").hidden = true;
      // Opening the modal drawer would interrupt typing in the current chat.
      markBrowserPending(currentChat && overlay.matches && !host.visible());
      if (currentChat && !overlay.matches) host.reveal();
    } else if (wasForeign) {
      // Restore the narrow-screen indicator without re-opening the desktop workbench.
      markBrowserPending(currentChat && overlay.matches && !host.visible());
    }
    box.hidden = false;
    box.dataset.status = agent.status;
    $("browser-agent-action").textContent = agent.status === "confirming" ? `Waiting for your confirmation · ${agent.action ?? ""}`
      : agent.action ?? (agent.activity.length ? "Waiting for the next step" : "Starting");
    $("browser-agent-activity").replaceChildren(...agent.activity.slice().reverse().map((entry) => {
      const item = document.createElement("li");
      item.dataset.outcome = entry.outcome;
      item.textContent = [BROWSER_ACTIONS[entry.action] ?? entry.action, entry.detail, BROWSER_OUTCOMES[entry.outcome],
        entry.action === "screenshot" ? screenshotReasons[entry.code!] : entry.code].filter(Boolean).join(" · ");
      item.title = item.textContent;
      return item;
    }));
    const stop = $<HTMLButtonElement>("browser-agent-stop");
    stop.disabled = false;
    stop.onclick = async () => {
      stop.disabled = true;
      try { await request("/api/stop", "POST", { id: agent.runId }); }
      catch (error) { stop.disabled = false; report((error as Error).message); }
    };
  }

  let showing = false, visibilityGeneration = 0;
  // Tags every layout call, so the main process and this panel can tell a late one from the current one.
  const clock = createLayoutClock();
  const token = () => clock.next({ width: innerWidth, height: innerHeight });
  let shown: BrowserLayoutToken | undefined; // the last show call
  let measured: BrowserBounds | undefined; // the previous frame's bounds while a show waits for the layout to settle
  // Another project's slot is active in the pool: its view stays hidden behind an empty browser.
  let foreignActive = false, restoring: string | undefined, known = false;
  let nativeMenus = 0;
  let frame = 0;
  let currentUrl = "";
  let emptyPanel: HTMLElement | null | undefined;
  function syncEmptyState(state: BrowserState) {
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
  known = false;
  function report(message: string) {
    status.textContent = message;
    status.title = message;
    status.classList.add("wb-error");
    status.dataset.state = "error";
  }
  function update(state: BrowserState) {
    known = true;
    const wasForeign = foreignActive;
    foreignActive = isForeign(state);
    if (!foreignActive) restoring = undefined;
    const previous = lastState;
    // Copied, so later changes compare with what was shown.
    const current = { ...state, slots: Array.isArray(state.slots) ? state.slots.map(slot => ({ ...slot })) : [] };
    if (foreignActive) {
      state = { ...state, url: "", title: "", loading: false, canGoBack: false, canGoForward: false, error: null, agent: null };
    }
    renderSlots(state);
    syncEmptyState(state);
    const match = chatSlot(state);
    const prevMatch = chatSlot(previous);
    lastState = current;
    if (foreignActive) selectOwn(state);
    // Keep an explicit tab choice until this chat gains a browser or changes runs.
    else if (match && match.id !== state.activeSlotId && (bridge as Partial<BrowserBridge>).select &&
        (!prevMatch || prevMatch.id !== match.id || (Boolean(match.runId) && prevMatch.runId !== match.runId))) {
      void invoke("select", match.id);
    }
    if (document.activeElement !== url && (state.url !== currentUrl || state.loading)) url.value = state.url;
    currentUrl = state.url;
    $<HTMLButtonElement>("browser-back").disabled = !state.canGoBack;
    $<HTMLButtonElement>("browser-forward").disabled = !state.canGoForward;
    $<HTMLButtonElement>("browser-reload").disabled = !state.url;
    toolbar.ariaBusy = String(state.loading);
    status.classList.remove("wb-error");
    status.dataset.state = state.loading ? "loading" : !state.url ? "empty" : "ready";
    status.textContent = state.loading ? "Loading…" : state.title || state.url || "Enter an address to start browsing.";
    status.title = status.textContent;
    if (state.error) {
      const label = { blocked: "Blocked", load: "Load failed", crashed: "Page crashed" }[state.error.kind];
      report(`${label} · ${state.error.description}`);
    }
    renderAgent(state.agent ?? null, state, wasForeign);
    if (foreignActive !== wasForeign) layout();
  }
  function selectOwn(state: BrowserState) {
    const own = (bridge as Partial<BrowserBridge>).select && ownSlot(state);
    if (!own || restoring === own.id) return;
    restoring = own.id;
    void invoke("select", own.id);
  }

  async function invoke<M extends BrowserMethod>(method: M, ...args: Parameters<BrowserBridge[M]>) {
    const generation = visibilityGeneration;
    const stale = () => generation !== visibilityGeneration && ["show", "hide", "getState", "setBounds"].includes(method);
    try {
      const result = await (bridge![method] as (...args: Parameters<BrowserBridge[M]>) => Promise<BrowserPoolState | void>)(...args);
      if (stale()) return false;
      if (result) update(result);
      return true;
    } catch (error) {
      if (stale()) return false;
      if (method === "show") showing = false;
      report((error as Error).message.split("Error: ").at(-1)!);
      return false;
    }
  }
  for (const action of ["back", "forward", "reload"] as const) {
    $(`browser-${action}`).onclick = () => void invoke(action);
  }
  toolbar.onsubmit = (event) => {
    event.preventDefault();
    url.blur();
    void invoke("navigate", url.value.trim(), { projectId: currentProjectId, sessionId: currentSessionId ?? null });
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
  // The browser belongs to the upper slot. Another dock's own viewport element keeps its place.
  function outsideSlot() {
    const slot = viewport.id === "browser-viewport" ? viewport.closest<HTMLElement>("[data-slot]") : null;
    return slot !== null && slot.dataset.slot !== "upper";
  }
  function covered() {
    return foreignActive || outsideSlot() || nativeMenus || document.hidden || !host.visible() || !viewport.isConnected ||
      !$("runs").hidden || viewport.closest("[hidden], [inert], .resizing") || Boolean(document.querySelector("dialog[open], :popover-open")) || $("sidebar").classList.contains("open") ||
      menus.some((menu) => menu.open) || paletteOverlapsBrowser() || document.querySelector("details.session-menu[open], details.artifact-menu[open], #alert:not([hidden])") ||
      document.querySelector("#toasts:not([hidden]) > :not([hidden])") ||
      ((overlay.matches || host.fullscreen()) && ($("approval")?.childElementCount ?? 0) > 0);
  }
  function hide() {
    cancelAnimationFrame(frame);
    frame = 0;
    measured = undefined;
    if (!showing) return;
    showing = false;
    visibilityGeneration++;
    return invoke("hide", token());
  }
  // Native contents paint above the entire DOM. Hide synchronously on overlay
  // changes, but coalesce geometry reads until the next layout frame.
  function layout() {
    if (covered()) return hide();
    if (frame) return;
    frame = requestAnimationFrame(async () => {
      frame = 0;
      const { x, y, width, height } = viewport.getBoundingClientRect();
      if (covered() || !width || !height || !viewport.checkVisibility({ visibilityProperty: true })) return hide();
      const bounds = { x, y, width, height };
      if (showing) return invoke("setBounds", bounds, token());
      // After a reload the pool may still show another project's page. Ask before revealing it.
      if (!known) {
        known = true;
        await invoke("getState");
        return layout();
      }
      // A slot that opens or a width that is still being restored moves the viewport for some frames.
      const settled = measured && measured.x === x && measured.y === y && measured.width === width && measured.height === height;
      measured = settled ? undefined : bounds;
      if (!settled) return layout();
      visibilityGeneration++;
      showing = true;
      shown = token();
      if (await invoke("show", bounds, shown) && showing) await invoke("getState");
    });
  }

  const unsubscribe = bridge.onState((state) => {
    update(state);
    // The main process also hides the view on renderer/project changes. A state from before the last
    // show still reports the hide that came first; showing again for it would make the view flicker.
    const { layoutToken: from } = state;
    const late = from && shown && from.epoch === shown.epoch && from.seq < shown.seq;
    if (!state.visible && showing && !late) {
      showing = false;
      layout();
    }
  });
  new ResizeObserver(layout).observe(viewport);
  const observer = new MutationObserver(layout);
  observer.observe($<HTMLElement>("toasts"), { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
  for (let node: HTMLElement | null = viewport; node; node = node.parentElement) {
    observer.observe(node, { attributes: true, attributeFilter: ["hidden", "inert", "class", "style"] });
    node.addEventListener("scroll", layout, { passive: true });
  }
  for (const node of [...menus, $("dialog"), $("onboarding"), $("onboarding-checklist"), $("approval-inbox"), $("quick-dialog"), $("command-palette"), $("skill-picker"), $("model-inspector"), $("subagent-chat"), $("sidebar"), $("runs"), $("settings-rail"), $("appearance-drawer"), $("setting-popover"), $("settings-filter-menu"), $("slash-palette"), $("mention-palette"), $("code-composer"), $("alert")]) {
    if (node) observer.observe(node, { attributes: true, attributeFilter: ["hidden", "open", "class", "data-open"] });
  }
  if ($("composer")?.parentElement) observer.observe($("composer").parentElement!, { subtree: true, childList: true });
  observer.observe($<HTMLElement>("scroll"), { subtree: true, attributes: true, attributeFilter: ["open"] });
  observer.observe($<HTMLElement>("sessions"), { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
  $("run-cockpit").addEventListener("toggle", layout);
  $("setting-popover")?.addEventListener("toggle", layout);
  $("settings-filter-menu")?.addEventListener("toggle", layout);
  $("workbench-tabs").addEventListener("toggle", layout);
  document.addEventListener("visibilitychange", layout);
  window.addEventListener("pagehide", () => {
    cancelAnimationFrame(frame);
    unsubscribe();
    void hide();
  });
  return {
    layout,
    /** Show only this project's tabs; its last one returns, other projects keep theirs. */
    syncProject(projectId) {
      if (projectId === currentProjectId) return;
      currentProjectId = projectId;
      if (lastState) update(lastState);
    },
    syncChat(sessionId) {
      const changed = sessionId !== currentSessionId;
      currentSessionId = sessionId;
      if (changed) markBrowserPending(false);
      if (!changed || !sessionId || !(bridge as Partial<BrowserBridge>).select || !Array.isArray(lastState?.slots)) return;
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
    hide,
    async withMenu(show) {
      nativeMenus++;
      try {
        await layout();
        await show();
      } finally {
        nativeMenus--;
        layout();
      }
    },
  };
}
