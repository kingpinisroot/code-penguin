import { screenshotReasons } from "./chat-turns.js";

const BROWSER_ACTIONS = { navigate: "Opened", snapshot: "Read page", screenshot: "Browser screenshot", click: "Clicked", fill: "Filled", wait: "Waited", state: "Checked state" };
const BROWSER_OUTCOMES = { error: "failed", declined: "declined", cancelled: "stopped" };

export function mountBrowser($, menus, { el, button, request, workbenchState, host, markBrowserPending, overlay }) {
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
    return { hide() {}, layout() {}, withMenu: (show) => show(), runStarted() {}, syncChat() {}, syncProject() {} };
  }
  let lastState, currentSessionId, currentProjectId = null;
  const slotEligible = (slot) => Boolean(slot && (slot.used !== false || slot.agentActive || slot.url || slot.loading));
  // The pool keeps every project's pages. Only this project's tabs, and slots without a project, show here.
  const inProject = (slot) => !currentProjectId || !slot.projectId || slot.projectId === currentProjectId;
  const projectSlots = (state) => Array.isArray(state?.slots) ? state.slots.filter(inProject) : [];
  const chatSlot = (state) => currentSessionId
    ? projectSlots(state).find(slot => slot.sessionId === currentSessionId && slotEligible(slot)) : undefined;
  const isForeign = (state) => Array.isArray(state?.slots) &&
    state.slots.some(slot => slot.id === state.activeSlotId && !inProject(slot));
  // The tab to show instead of another project's: this chat's, else this project's latest, else a shared one.
  const ownSlot = (state) => {
    const eligible = projectSlots(state).filter(slotEligible);
    return chatSlot(state) ?? eligible.findLast(slot => slot.projectId) ?? eligible.at(-1);
  };
  const isClosable = (slot) => !slot.runId && (slot.kind === "run" || Boolean(slot.sessionId || slot.used || slot.url));
  function renderSlots(state) {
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
    const previous = new Map([...slots.children].map(item => [item.dataset.slotId, item]));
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
      const closable = isClosable(slot);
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
  function renderAgent(agent, state, wasForeign = false) {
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
    const activeSlot = Array.isArray(state.slots) && state.slots.find(slot => slot.active || slot.id === state.activeSlotId);
    const currentChat = !activeSlot?.sessionId || activeSlot.sessionId === currentSessionId;
    if (agent.runId !== agentRun) {
      agentRun = agent.runId;
      $("browser-agent-log").open = true;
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

  let showing = false, visibilityGeneration = 0;
  // Another project's slot is active in the pool: its view stays hidden behind an empty browser.
  let foreignActive = false, restoring, known = false;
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
  known = false;
  function report(message) {
    status.textContent = message;
    status.title = message;
    status.classList.add("wb-error");
    status.dataset.state = "error";
  }
  function update(state) {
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
    else if (match && match.id !== state.activeSlotId && bridge.select &&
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
    renderAgent(state.agent ?? null, state, wasForeign);
    if (foreignActive !== wasForeign) layout();
  }
  function selectOwn(state) {
    const own = bridge.select && ownSlot(state);
    if (!own || restoring === own.id) return;
    restoring = own.id;
    void invoke("select", own.id);
  }

  async function invoke(method, ...args) {
    const generation = visibilityGeneration;
    const stale = () => generation !== visibilityGeneration && ["show", "hide", "getState", "setBounds"].includes(method);
    try {
      const result = await bridge[method](...args);
      if (stale()) return false;
      if (result) update(result);
      return true;
    } catch (error) {
      if (stale()) return false;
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
  function covered() {
    return foreignActive || nativeMenu || document.hidden || !host.visible() || !viewport.isConnected ||
      viewport.closest("[hidden], [inert], .resizing") || Boolean(document.querySelector("dialog[open], :popover-open")) || $("sidebar").classList.contains("open") ||
      menus.some((menu) => menu.open) || paletteOverlapsBrowser() || document.querySelector("details.session-menu[open], details.artifact-menu[open], #alert:not([hidden])") ||
      document.querySelector("#toasts:not([hidden]) > :not([hidden])") ||
      ((overlay.matches || host.fullscreen()) && ($("approval")?.childElementCount ?? 0) > 0);
  }
  function hide() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!showing) return;
    showing = false;
    visibilityGeneration++;
    return invoke("hide");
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
      if (showing) return invoke("setBounds", bounds);
      // After a reload the pool may still show another project's page. Ask before revealing it.
      if (!known) {
        known = true;
        await invoke("getState");
        return layout();
      }
      visibilityGeneration++;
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
    hide,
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
