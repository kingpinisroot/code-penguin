// Settings shell: page registry, deep links, search, provenance and save state.
// Section keys are public: links, the command palette and the server's settings
// search use them. Renamed pages keep their former names as aliases.
const pages = {
  overview: { group: "", terms: "start home summary" },
  interface: { group: "General", terms: "general appearance theme themes gallery colors look density" },
  "chat-input": { group: "General", terms: "composer queue steer send" },
  voice: { group: "General", terms: "dictation microphone speech transcribe whisper parakeet stt" },
  background: { group: "General", terms: "tray window close start login autostart" },
  notifications: { group: "General", terms: "alerts toasts messages sound" },
  shortcuts: { group: "General", terms: "keyboard keymap hotkeys keys" },
  models: { group: "Intelligence", terms: "providers reasoning effort pricing fallbacks runtimes api key usage subscriptions limits tokens" },
  agent: { group: "Intelligence", terms: "behavior autonomy planning" },
  prompt: { group: "Intelligence", terms: "prompts system instructions agent behavior" },
  integrations: { group: "Extensions", terms: "mcp servers skills hooks plugins extensions" },
  catalog: { group: "Extensions", terms: "marketplace browse install discover themes models mcp servers plugins skills" },
  workspace: { group: "Workspace", terms: "project trust folder instructions" },
  memory: { group: "Workspace", terms: "notes sources files" },
  security: { group: "System", terms: "permissions sandbox isolation access" },
  advanced: { group: "System", terms: "reset export diagnostics" },
  about: { group: "System", terms: "version license" },
};
const aliases = {
  general: "interface", appearance: "interface", theme: "interface", chat: "chat-input", composer: "chat-input",
  dictation: "voice", microphone: "voice", speech: "voice",
  keyboard: "shortcuts", keymap: "shortcuts", providers: "models", reasoning: "models", behavior: "agent",
  prompts: "prompt", instructions: "prompt", mcp: "integrations", skills: "integrations", hooks: "integrations",
  plugins: "integrations", extensions: "integrations", project: "workspace", trust: "workspace",
  sources: "memory", permissions: "security", sandbox: "security", system: "advanced",
};
const sectionKey = value => Object.hasOwn(pages, value) ? value : Object.hasOwn(aliases, value) ? aliases[value] : null;

// Values a fresh profile starts with. Resetting writes them through the live
// controls, so the same validation and save path applies.
const defaults = {
  "interface.light-theme": "", "interface.dark-theme": "", "interface.theme": "system", "interface.accent": "green", "interface.system-color": "penguin", "interface.density": "normal",
  "chat-input.enter-to-send": "true", "chat-input.during-run": "queue", "chat-input.queue-after-run": true,
  "chat-input.escape-interrupt": false,
  "voice.language": "", "voice.device": "auto", "voice.unload-after": "5", "voice.trim-silence": true, "voice.remove-fillers": true,
  "voice.cleanup": false, "voice.dictionary": "", "voice.project-dictionary": "",
  "background.tray": false, "background.login": false,
  "notifications.message-duration": "normal",
  "notifications.approvals": true, "notifications.finished-runs": true, "notifications.approval-sound": true,
  "models.max-turns": "", "models.auto-continue": "0",
  "agent.autonomy": "50", "agent.max-concurrent-delegates": "4", "agent.communication": "adaptive", "agent.always-plan": false, "agent.plan-complex": true,
  "agent.clarify-early": true, "agent.implement-after-confirmation": true, "agent.confirm-approach": true,
  "prompt.system-prompt": "standard", "prompt.custom-instructions": "", "prompt.workflow-instructions": "",
  "workspace.project-instructions": "", "workspace.load-instruction-files": true,
};
const scopes = {
  global: ["Global", "Saved in your profile. Applies to every project on this computer."],
  project: ["Project", "Saved for the selected project only."],
  chat: ["This chat", "Saved with the current chat. Overrides the global default."],
  device: ["Device", "Saved in this window’s local storage. It is not part of your profile."],
};
const filterInfo = [
  ["@modified", "Changed from the default"], ["@global", "Applies to every project"], ["@project", "Applies to one project"],
  ["@chat", "Applies to one chat"], ["@device", "Applies to this device"], ["@needs-attention", "Needs an action from you"],
  ["@advanced", "Advanced and diagnostics"], ["@theme", "Theme and colors"], ["@model", "Models and providers"],
  ["@mcp", "MCP servers"], ["@skill", "Skills"], ["@plugin", "Plugins"],
];
const recentsKey = "penguin.settingsRecents";

export function mountSettings({ $, show, button, el, icon, onNavigate, navigate, copy, notice, entities, facts, origin, native, resets, reveal }) {
  const layout = document.querySelector(".settings-layout");
  const nav = $("settings-categories");
  const items = [...nav.querySelectorAll("[data-settings]")];
  const panels = [...document.querySelectorAll("[data-settings-panel]")];
  const search = $("settings-search");
  const results = $("settings-results");
  const detail = document.querySelector(".settings-detail");
  const anchors = $("settings-anchors");
  const popover = $("setting-popover");
  const panelFor = key => panels.find(panel => panel.dataset.settingsPanel === key);
  const itemFor = key => items.find(item => item.dataset.settings === key);
  const label = key => itemFor(key)?.textContent.trim() ?? key;
  const current = () => items.find(item => item.hasAttribute("aria-current"))?.dataset.settings ?? "overview";

  // ---- Pages -------------------------------------------------------------
  function subsections(panel) {
    return [...panel.querySelectorAll("[data-subsection]")].filter(section => !section.hidden);
  }

  const spy = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const chip = anchors.querySelector('[data-anchor="' + CSS.escape(entry.target.dataset.subsection) + '"]');
      if (chip) chip.dataset.visible = String(entry.isIntersecting);
    }
    const first = anchors.querySelector('[aria-current][data-visible="true"]') ??
      anchors.querySelector('[data-visible="true"]');
    for (const chip of anchors.children) {
      if (chip === first) chip.setAttribute("aria-current", "location");
      else chip.removeAttribute("aria-current");
    }
  }, { root: detail, rootMargin: "-56px 0px 0px 0px" });

  function renderAnchors(panel) {
    spy.disconnect();
    const sections = subsections(panel);
    anchors.hidden = sections.length < 2;
    anchors.replaceChildren(...sections.map(section => {
      const chip = button(section.dataset.label, () => {
        navigate(panel.dataset.settingsPanel, section.dataset.subsection);
      }, "anchor-chip");
      chip.dataset.anchor = section.dataset.subsection;
      spy.observe(section);
      return chip;
    }));
  }

  function select(key, restoring = false) {
    const panel = panelFor(key);
    if (!panel) return false;
    for (const item of items) {
      if (item.dataset.settings === key) item.setAttribute("aria-current", "true");
      else item.removeAttribute("aria-current");
    }
    for (const item of panels) item.hidden = item !== panel;
    const index = Object.keys(pages).indexOf(key);
    $("settings-index").textContent = index ? String(index).padStart(2, "0") + " / " + pages[key].group : "Start";
    $("settings-page-title").textContent = label(key);
    layout.dataset.page = "detail";
    if (key === "overview") renderOverview();
    renderAnchors(panel);
    scopeChoice = "all";
    renderScopes(panel);
    detail.scrollTop = 0;
    onNavigate?.(true, restoring);
    return true;
  }

  nav.onclick = event => {
    const item = event.target.closest("[data-settings]");
    if (item) navigate(item.dataset.settings);
  };
  nav.onkeydown = event => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    const index = items.indexOf(document.activeElement);
    if (!step || index < 0) return;
    event.preventDefault();
    items[(index + step + items.length) % items.length].focus();
  };
  $("settings-back").onclick = () => {
    layout.dataset.page = "list";
    itemFor(current())?.focus();
  };
  for (const link of detail.querySelectorAll("[data-open-view]")) {
    link.onclick = () => {
      const view = link.dataset.openView;
      show(view);
      const heading = $(view + "-title");
      heading.tabIndex = -1;
      heading.focus();
    };
  }

  // ---- Scope highlighting -------------------------------------------------
  const scopeOf = node => {
    const own = node.dataset.scope && Object.hasOwn(scopes, node.dataset.scope) ? node.dataset.scope : null;
    return own ?? node.closest("[data-scope-strip]")?.dataset.scopeStrip ??
      node.closest(".section-block")?.querySelector("[data-scope-chip]")?.dataset.scopeChip ?? null;
  };
  let scopeChoice = "all";
  function renderScopes(panel) {
    const host = $("settings-scope-filter");
    const blocks = [...panel.querySelectorAll(".section-block, [data-scope-strip]")].filter(block => !block.hidden);
    const present = [...new Set(blocks.map(scopeOf).filter(Boolean))];
    const choices = [...(present.length > 1 ? present.map(key => [key, scopes[key][0]]) : []),
      ...(panel.querySelector("[data-modified]") ? [["modified", "Changed"]] : [])];
    host.hidden = !choices.length;
    const apply = value => {
      scopeChoice = value;
      for (const chip of host.children) chip.setAttribute("aria-pressed", String(chip.dataset.scopeFilter === value));
      for (const block of blocks) {
        block.classList.toggle("scope-dimmed", value === "modified" ? !block.querySelector("[data-modified]")
          : value !== "all" && scopeOf(block) !== value);
      }
    };
    const focused = host.contains(document.activeElement) ? document.activeElement.dataset.scopeFilter : undefined;
    host.replaceChildren(...(choices.length ? [["all", "All"], ...choices] : []).map(([value, text]) => {
      const chip = button(text, () => apply(value), "filter-chip");
      chip.dataset.scopeFilter = value;
      return chip;
    }));
    apply(choices.some(([value]) => value === scopeChoice) ? scopeChoice : "all");
    // This row is redrawn after every save. Keep the keyboard position, also when the focused chip is gone.
    if (focused) {
      (host.querySelector('[data-scope-filter="' + focused + '"]') ?? host.querySelector('[aria-pressed="true"]') ?? $("settings-page-title"))
        .focus({ preventScroll: true });
    }
  }

  // ---- Setting IDs ---------------------------------------------------------
  const settingNodes = () => [...detail.querySelectorAll("[data-setting-id]")];
  // "section.anchor" wins. Anchors that moved to another page still resolve by
  // their last part, so every link from an earlier version keeps working.
  function settingNode(section, anchor) {
    const wanted = anchor.replaceAll("/", ".");
    // Model rows are drawn on demand.
    reveal(section, wanted);
    const nodes = settingNodes();
    const panel = panelFor(section);
    return nodes.find(node => node.dataset.settingId === section + "." + wanted) ??
      nodes.find(node => node.dataset.settingId.endsWith("." + wanted)) ??
      (panel && subsections(panel).find(node => node.dataset.subsection === wanted)) ?? null;
  }

  const focusable = 'input, select, textarea, [tabindex="-1"], summary, button:not(.setting-menu, .scope)';
  function controlOf(node) {
    if (node.matches("input, select, textarea, button")) return node;
    return node.querySelector("[data-setting-focus]") ?? node.querySelector('input[type="radio"]:checked') ??
      node.querySelector("input, select, textarea") ?? node.querySelector(focusable) ?? node;
  }

  function flash(node) {
    for (const previous of detail.querySelectorAll(".setting-target")) previous.classList.remove("setting-target");
    node.classList.add("setting-target");
    setTimeout(() => node.classList.remove("setting-target"), 1600);
  }

  function focusControl(control) {
    for (let disclosure = control.closest("details"); disclosure; disclosure = disclosure.parentElement.closest("details")) disclosure.open = true;
    // Prompt fields depend on the selected mode. Never change it during search.
    if (control.closest("#prompt-settings [hidden]")) control = $("prompt-settings").elements.promptMode;
    if (control.matches(":disabled")) {
      control = control.closest("label, .setting, .section-block, .settings-links") ?? control.parentElement;
      control.tabIndex = -1;
    }
    if (!control.matches("a[href], input, select, textarea, button, summary, [tabindex]")) control.tabIndex = -1;
    control.focus({ preventScroll: true });
    (control.closest("[data-setting-id], label") ?? control).scrollIntoView({ block: "center" });
    flash(control.closest(".setting, [data-setting-id]") ?? control);
  }

  function open(section, anchor, restoring = false) {
    const key = sectionKey(section);
    if (!key) return;
    const node = anchor ? settingNode(key, anchor) : null;
    const home = node?.closest("[data-settings-panel]")?.dataset.settingsPanel ?? key;
    select(home, restoring);
    if (!node) return home;
    if (node.dataset.subsection === anchor) {
      anchors.querySelector('[data-anchor="' + CSS.escape(anchor) + '"]')?.setAttribute("aria-current", "location");
      const heading = node.querySelector("h2, summary") ?? node;
      if (!heading.matches("summary")) heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      node.scrollIntoView({ block: "start" });
    } else focusControl(controlOf(node));
    return home;
  }

  // ---- Values, defaults and provenance --------------------------------------
  function valueOf(node) {
    const radio = node.querySelector('input[type="radio"]');
    if (radio) return node.querySelector('input[type="radio"]:checked')?.value ?? "";
    const control = node.querySelector("input:not(.setting-menu), select, textarea");
    return !control ? undefined : control.type === "checkbox" ? control.checked : control.value;
  }
  function nameOf(node) {
    const legend = node.querySelector("legend");
    const own = node.querySelector("label");
    return (legend?.textContent || (own && text(own)) || own?.textContent || node.dataset.label ||
      node.querySelector("h2, summary") && text(node.querySelector("h2, summary")) || node.dataset.settingId).trim();
  }
  const changed = node => {
    const id = node.dataset.settingId;
    if (id === "interface.palette") return Boolean(resets.paletteChanged());
    return Object.hasOwn(defaults, id) && valueOf(node) !== undefined && valueOf(node) !== defaults[id];
  };
  function refreshModified() {
    for (const node of detail.querySelectorAll(".setting[data-setting-id]")) {
      node.toggleAttribute("data-modified", changed(node));
    }
  }
  function reset(node) {
    const id = node.dataset.settingId;
    if (id === "interface.palette") return resets.palette();
    const value = defaults[id];
    const control = node.querySelector('input[type="radio"]')
      ? node.querySelector('input[type="radio"][value="' + CSS.escape(value) + '"]')
      : node.querySelector("input, select, textarea");
    if (!control) return;
    if (typeof value === "boolean") control.checked = value;
    else if (control.type === "radio") control.checked = true;
    else control.value = value;
    for (const type of ["input", "change"]) control.dispatchEvent(new Event(type, { bubbles: true }));
    refreshModified();
  }

  const linkFor = id => {
    const [section, ...rest] = id.split(".");
    return "#settings/" + section + "/" + rest.map(encodeURIComponent).join("/");
  };
  async function copied(value, message) {
    try { await copy(value); notice(message, "success"); }
    catch { notice("Could not copy. Select the text to copy it manually.", "warning"); }
  }

  let popoverOwner;
  function openPopover(owner, title, children) {
    if (popover.matches(":popover-open")) popover.hidePopover();
    popoverOwner = owner;
    popover.setAttribute("aria-label", title);
    popover.replaceChildren(...children);
    popover.showPopover();
    const box = owner.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = popover;
    popover.style.left = Math.max(8, Math.min(box.right - width, innerWidth - width - 8)) + "px";
    popover.style.top = (box.bottom + height + 8 > innerHeight ? Math.max(8, box.top - height - 4) : box.bottom + 4) + "px";
    // The first action is often disabled, such as resetting a value that is already the default.
    popover.tabIndex = -1;
    (popover.querySelector("button:enabled") ?? popover).focus({ preventScroll: true });
  }
  // A dialog only while open: the composer's Enter guard blocks sending for any exposed dialog.
  popover.addEventListener("beforetoggle", event => {
    if (event.newState === "open") popover.setAttribute("role", "dialog");
    else popover.removeAttribute("role");
  });
  popover.addEventListener("toggle", event => {
    const open = event.newState === "open";
    popoverOwner?.setAttribute("aria-expanded", String(open));
    if (!open && (popover.contains(document.activeElement) || document.activeElement === document.body)) {
      popoverOwner?.focus({ preventScroll: true });
    }
  });
  const action = (text, symbol, run) => {
    const item = button(text, () => { popover.hidePopover(); run(); }, "popover-action");
    item.prepend(icon(symbol));
    return item;
  };
  const linkActions = id => [
    action("Copy link", "copy", () => void copied(linkFor(id), "Link copied.")),
    action("Copy setting ID", "copy", () => void copied(id, "Setting ID copied.")),
  ];

  function settingMenu(node, owner) {
    const id = node.dataset.settingId;
    const children = [el("strong", nameOf(node)), el("code", id)];
    if (Object.hasOwn(defaults, id) || id === "interface.palette") {
      const isChanged = changed(node);
      children.push(el("p", sourceText(node), "muted"));
      const item = action("Reset to default", "revert", () => reset(node));
      // Behavior and instructions are also editable in the browser; the profile is not.
      const locked = controlOf(node).matches(":disabled") ||
        !(native() || scopeOf(node) === "device" || /^(agent|prompt|workspace)\./.test(id));
      item.disabled = !isChanged || locked;
      item.title = !isChanged ? "Already the default." : locked ? "Available when this setting can be changed." : "";
      children.push(item);
    }
    openPopover(owner, "Options for " + nameOf(node), [...children, ...linkActions(id)]);
  }

  function sourceText(node) {
    const source = origin(node.dataset.settingId);
    if (source === "config") return "Set by penguin.json or the user configuration file.";
    if (!changed(node)) return "Built-in default.";
    return { project: "Changed for this project.", device: "Changed on this device.", chat: "Changed for this chat." }[scopeOf(node)] ?? "Changed in your profile.";
  }

  // Say where values come from only as far as the app can know it.
  function provenance(owner) {
    const key = owner.dataset.scopeChip;
    const block = owner.closest(".section-block");
    const [title, description] = scopes[key];
    const chain = el("ol", undefined, "provenance-chain");
    const steps = ["Built-in default", ...(key === "device" ? ["This device"]
      : ["Configuration file", "Your profile", ...(key === "project" ? ["This project"] : []),
        ...(block.querySelector("[data-scope-strip]") || ["models", "security"].includes(block.closest("[data-settings-panel]").dataset.settingsPanel) ? ["This chat"] : [])])];
    chain.append(...steps.map(step => el("li", step)));
    const rows = el("dl", undefined, "provenance-values");
    for (const node of block.querySelectorAll(".setting[data-setting-id]")) {
      if (!Object.hasOwn(defaults, node.dataset.settingId)) continue;
      rows.append(el("dt", nameOf(node)), el("dd", sourceText(node)));
    }
    const id = block.dataset.settingId ?? block.closest("[data-settings-panel]").dataset.settingsPanel + "." + block.dataset.subsection;
    openPopover(owner, title + " scope", [el("strong", title + " scope"), el("p", description, "muted"), chain,
      el("small", "Later entries override earlier ones.", "muted"), ...(rows.childElementCount ? [rows] : []), ...linkActions(id)]);
  }

  for (const node of detail.querySelectorAll(".setting[data-setting-id]")) {
    const menu = button("", () => settingMenu(node, menu), "icon setting-menu");
    menu.append(icon("kebab"));
    menu.ariaLabel = menu.title = "Options for " + nameOf(node);
    menu.setAttribute("aria-haspopup", "dialog");
    node.append(menu);
  }
  detail.addEventListener("click", event => {
    const chip = event.target.closest("[data-scope-chip]");
    if (chip) provenance(chip);
  });
  for (const chip of detail.querySelectorAll("[data-scope-chip]")) {
    chip.setAttribute("aria-haspopup", "dialog");
    chip.title = scopes[chip.dataset.scopeChip][1];
  }
  for (const type of ["input", "change"]) detail.addEventListener(type, () => refreshModified());

  // ---- Save state -----------------------------------------------------------
  // Every form reports here. The rail shows the worst state, and page dots show
  // where unsaved work is. Drafts survive page changes because hidden panels
  // keep their fields, so only leaving the window needs a guard.
  const trackers = new Map();
  function setState(id, value, retry, message) {
    const tracker = trackers.get(id) ?? { page: $(id)?.closest("[data-settings-panel]")?.dataset.settingsPanel };
    Object.assign(tracker, { value, retry, message });
    trackers.set(id, tracker);
    renderSaveState();
  }
  const inState = (...values) => [...trackers.values()].filter(({ value }) => values.includes(value));
  function renderSaveState() {
    const host = $("settings-save-state");
    const [copyNode, control] = host.children;
    const failed = inState("failed"), saving = inState("saving", "pending"), dirty = inState("dirty");
    host.dataset.state = failed.length ? "failed" : saving.length ? "saving" : dirty.length ? "dirty" : "saved";
    const message = failed.length ? "Couldn’t save" : saving.length ? "Saving…"
      : dirty.length ? "Unsaved changes" : "All changes saved";
    if (copyNode.textContent !== message) copyNode.textContent = message;
    control.hidden = !failed.length && !dirty.length;
    control.textContent = failed.length ? "Retry" : "Show";
    control.onclick = () => failed.length ? failed[0].retry?.() : navigate(dirty[0].page);
    for (const item of items) {
      const dot = item.querySelector(".nav-dot");
      const own = [...trackers.values()].filter(({ page }) => page === item.dataset.settings).map(({ value }) => value);
      const state = own.includes("failed") ? "failed" : own.includes("dirty") ? "dirty" : "";
      dot.hidden = !state;
      dot.dataset.state = state;
      dot.ariaLabel = state === "failed" ? "Not saved" : state ? "Unsaved changes" : "";
    }
  }
  const hint = (form, message, state = "") => {
    const node = form.querySelector("[data-save-status]");
    if (!node) return;
    node.textContent = message;
    node.dataset.state = state;
  };

  /** Save a form shortly after each change. Writes are serialized; edits made meanwhile go into the next one. */
  const flushers = new Set();
  function autosave(id, save, { enabled = native } = {}) {
    const form = $(id);
    const initialHint = form.querySelector("[data-save-status]")?.textContent ?? "";
    let timer = 0, running = null, queued = false;
    const stop = () => { clearTimeout(timer); timer = 0; };
    async function flush(explicit = false) {
      stop();
      if (running) { queued = true; return running; }
      if (!form.reportValidity()) return setState(id, "failed", () => void flush(), "invalid");
      setState(id, "saving");
      hint(form, "Saving…", "saving");
      running = (async () => {
        try {
          await save(explicit);
          // An edit made meanwhile is still waiting, so its fields must stay protected.
          if (queued || timer) setState(id, "pending");
          else { setState(id, "saved"); hint(form, "Saved", "saved"); }
        } catch (error) {
          setState(id, "failed", () => void flush());
          hint(form, "Not saved. " + error.message, "failed");
          if (explicit) notice(error.message);
        } finally { running = null; }
      })();
      await running;
      if (queued) { queued = false; return flush(); }
      refreshModified();
    }
    form.addEventListener("change", () => schedule());
    form.addEventListener("input", () => schedule());
    function schedule() {
      if (!enabled()) return;
      setState(id, "pending");
      stop();
      timer = setTimeout(() => void flush(), 400);
    }
    form.onsubmit = event => { event.preventDefault(); void flush(true); };
    flushers.add(() => { if (timer) void flush(); });
    return {
      /** Drop edits that were not sent yet and wait for a save that was. The caller restores the fields. */
      async cancel() {
        stop();
        queued = false;
        await running;
        stop();
        queued = false;
        setState(id, "saved");
        hint(form, initialHint);
      },
    };
  }

  const snapshot = form => JSON.stringify([...form.elements].filter(field => field.name)
    .map(field => [field.name, field.type === "checkbox" ? field.checked : field.value]));

  /** A form with explicit Save and Discard. `read` returns its current value, `restore` puts the saved one back. */
  function manual(id, { read = () => snapshot($(id)), restore, save }) {
    const form = $(id);
    const discard = form.querySelector("[data-discard]");
    // `saving` identifies the running save. Rebasing (another project, a reset) detaches it from the form.
    let baseline = read(), saving = null, running = Promise.resolve();
    const track = own => { saving = own; discard.disabled = Boolean(own); };
    const sync = () => {
      const dirty = read() !== baseline;
      discard.hidden = !dirty;
      if (saving) return;
      setState(id, dirty ? "dirty" : "saved");
      hint(form, dirty ? "Unsaved changes" : "", dirty ? "dirty" : "");
    };
    const rebase = () => { track(null); baseline = read(); sync(); refreshModified(); };
    const submit = () => {
      if (!saving) running = store({});
      return running;
    };
    const store = async own => {
      track(own);
      setState(id, "saving");
      hint(form, "Saving…", "saving");
      try {
        const sent = read();
        await save();
        if (saving !== own) return;
        track(null);
        // Show what was stored. Edits made while the request ran stay unsaved.
        if (read() === sent) { restore(); baseline = read(); }
        else baseline = sent;
        sync();
        refreshModified();
        if (read() === baseline) hint(form, "Saved", "saved");
      } catch (error) {
        if (saving !== own) return notice(error.message);
        track(null);
        setState(id, "failed", submit);
        hint(form, "Not saved. " + error.message, "failed");
        notice(error.message);
      }
    };
    for (const type of ["input", "change"]) form.addEventListener(type, sync);
    form.onsubmit = event => { event.preventDefault(); void submit(); };
    discard.onclick = () => { restore(); rebase(); form.querySelector("input, select, textarea, button")?.focus(); };
    return { sync, rebase, submit, dirty: () => read() !== baseline, settled: () => running };
  }

  const busyStates = ["dirty", "pending", "saving", "failed"];
  const locked = id => busyStates.includes(trackers.get(id)?.value);
  let leaveAllowed = 0;
  addEventListener("beforeunload", event => {
    // Autosaved fields need no decision: send what still waits. Only drafts and failed saves hold the window.
    for (const flush of flushers) flush();
    const unsaved = inState("dirty", "failed");
    if (!unsaved.length || Date.now() < leaveAllowed) return;
    event.preventDefault();
    event.returnValue = true;
    // The desktop window shows no dialog of its own, so explain why it stayed
    // open and let the next attempt through.
    if (!window.penguinDesktop) return;
    leaveAllowed = Date.now() + 10_000;
    // Leave the page alone until the close has been canceled.
    setTimeout(() => {
      show("settings");
      navigate(unsaved[0].page ?? current());
      notice("Settings have unsaved changes. Save them, or close again within 10 seconds to discard them.", "warning");
    });
  });

  // ---- Danger zones -----------------------------------------------------------
  /** A destructive action that needs a second step: another press, or a typed word. */
  function danger(title, description, confirm, run, { word } = {}) {
    const row = el("div", undefined, "danger-row");
    const copyNode = el("div");
    copyNode.append(el("strong", title), el("p", description, "muted"));
    const controls = el("div", undefined, "row-actions");
    const status = el("p", "", "save-hint");
    status.setAttribute("role", "status");
    let timer;
    const start = button(title, arm, "danger");
    function rest() {
      clearTimeout(timer);
      controls.replaceChildren(start);
    }
    function arm() {
      status.textContent = "";
      const go = button(confirm, async () => {
        clearTimeout(timer);
        go.disabled = true;
        try { status.textContent = await run() ?? "Done."; }
        catch (error) { status.textContent = error.message; }
        rest();
      }, "danger armed");
      const cancel = button("Cancel", () => { rest(); start.focus(); });
      const input = word ? el("input") : null;
      if (input) {
        input.ariaLabel = "Type " + word + " to confirm";
        input.placeholder = "Type " + word;
        input.autocomplete = "off";
        go.disabled = true;
        input.oninput = () => { go.disabled = input.value.trim() !== word; };
      } else timer = setTimeout(rest, 6000);
      controls.replaceChildren(...(input ? [input] : []), go, cancel);
      (input ?? go).focus();
    }
    row.onkeydown = event => {
      if (event.key !== "Escape" || controls.contains(start)) return;
      event.stopPropagation();
      rest();
      start.focus();
    };
    rest();
    row.append(copyNode, controls, status);
    return { row, start };
  }

  // ---- Search -----------------------------------------------------------------
  // Hoisted: nameOf() already needs this while the setting menus are built at mount.
  function text(node) {
    return [...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE)
      .map(child => child.textContent.trim()).join(" ").trim();
  }

  function recents() {
    try {
      const saved = JSON.parse(localStorage.getItem(recentsKey) ?? "[]");
      return Array.isArray(saved) ? saved.filter(item => typeof item === "string" && /^[a-z-]+(\.[a-z0-9-]+)*$/.test(item)).slice(0, 5) : [];
    } catch { return []; }
  }
  // Store destinations only. Search text may contain anything the user typed.
  function remember(id) {
    try { localStorage.setItem(recentsKey, JSON.stringify([id, ...recents().filter(item => item !== id)].slice(0, 5))); } catch { /* Private window. */ }
  }

  // Skip generated rows here; entities() supplies models, servers and skills.
  const generated = "#model-hero, #model-chat-strip, #atelier-toolbar, #reasoning-matrix, #pricing-table, #fallback-list, #fallback-picker, .model-card, .refresh-diff, #settings-overview, #theme-grid, #theme-stage-facts, #role-meters, [data-catalog-host]";
  function controlHits(filters) {
    const hits = [];
    for (const panel of panels) {
      const key = panel.dataset.settingsPanel;
      const controls = panel.querySelectorAll("input, select, textarea, summary, button:not([type=submit]), [data-search]");
      for (const control of controls) {
        if (control.closest(generated) || control.matches(".setting-menu, .scope, [data-discard]")) continue;
        if (control.closest("#providers") && !control.matches("button")) continue;
        const fieldLabel = control.labels?.[0];
        const legend = control.closest("fieldset")?.querySelector("legend")?.textContent;
        const heading = control.closest(".section-block")?.querySelector("h2");
        const name = control.dataset.search || control.ariaLabel || (fieldLabel ? text(fieldLabel) || fieldLabel.textContent.trim() : text(control));
        const title = [legend, name].filter(Boolean).join(" · ");
        if (!title) continue;
        const provider = control.closest("[data-provider-id]")?.querySelector("h3")?.textContent;
        const setting = control.closest("[data-setting-id]");
        const tags = [scopeOf(control), setting?.hasAttribute("data-modified") && "modified",
          (key === "advanced" || control.closest("[data-subsection=diagnostics], #appearance-advanced, [data-setting-id='prompt.workflow-instructions']")) && "advanced",
          setting?.dataset.settingId.match(/^interface\.(?!density)/) && "theme", key === "models" && "model"];
        if (!filters.every(filter => tags.includes(filter))) continue;
        hits.push({ title, name, section: label(key) + (provider ? " · " + provider : ""), weight: 1,
          terms: [key, pages[key].terms, title, heading && text(heading), control.name, control.id, provider].filter(Boolean).join(" "),
          run: () => {
            if (setting) remember(setting.dataset.settingId);
            navigate(key, setting?.dataset.settingId.startsWith(key + ".") ? setting.dataset.settingId.slice(key.length + 1) : undefined);
            focusControl(control);
          } });
      }
    }
    return hits;
  }

  function score(hit, query, words) {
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
    const pageHits = filters.length ? [] : items.map(item => {
      const key = item.dataset.settings;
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
    if (event.key === "Enter") results.firstElementChild?.click();
    if (event.key === "ArrowDown" && results.firstElementChild) {
      event.preventDefault();
      results.firstElementChild.focus();
    }
    if (event.key === "Escape") { search.value = ""; find(); }
  };
  results.onkeydown = event => {
    const step = { ArrowDown: "nextElementSibling", ArrowUp: "previousElementSibling" }[event.key];
    if (!step) return;
    event.preventDefault();
    (document.activeElement[step] ?? search).focus();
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

  // ---- Overview ---------------------------------------------------------------
  function renderOverview() {
    const { summary, attention } = facts();
    const blocks = [];
    const board = el("div", undefined, "overview-board");
    board.append(...summary.map(({ key, symbol, status, title, value, note, run }) => {
      const card = button("", run ?? (() => navigate(key)), "overview-card");
      card.dataset.focusKey = "card:" + key;
      const heading = el("small");
      heading.append(icon(symbol), el("span", title), icon("right"));
      const primary = el("strong", value);
      if (status) {
        card.dataset.status = status;
        primary.prepend(icon(status === "ready" ? "check" : "warning"));
      }
      card.append(heading, primary);
      if (note) card.append(el("span", note));
      return card;
    }));
    const section = (kind, title, rows) => {
      const block = el("section", undefined, "overview-section overview-" + kind);
      const heading = el("h2", title);
      if (kind === "attention") heading.prepend(icon("warning"));
      if (kind === "modified") heading.append(el("small", String(rows.length)));
      const list = el("div", undefined, "settings-links");
      list.append(...rows);
      block.append(heading, list);
      return block;
    };
    if (attention.length) blocks.push(section("attention", "Needs attention", attention.map(({ key, title, note, run }) => {
      const row = button("", run);
      row.dataset.focusKey = "attention:" + key;
      row.append(el("span", title), el("small", note), icon("right"));
      return row;
    })));
    blocks.push(board);
    const modified = [...detail.querySelectorAll(".setting[data-modified]")];
    const row = (node, kind) => {
      const id = node.dataset.settingId;
      const key = id.slice(0, id.indexOf("."));
      const link = button("", () => navigate(key, id.slice(key.length + 1)));
      link.dataset.focusKey = kind + ":" + id;
      link.append(el("span", nameOf(node)), el("small", label(key)), icon("right"));
      return link;
    };
    const visited = recents().map(id => settingNodes().find(node => node.dataset.settingId === id)).filter(Boolean);
    if (visited.length) blocks.push(section("recent", "Recently opened", visited.map(node => row(node, "recent"))));
    if (modified.length) blocks.push(section("modified", "Changed from default", modified.map(node => row(node, "modified"))));
    const host = $("settings-overview");
    const focused = host.contains(document.activeElement) && document.activeElement.dataset.focusKey;
    host.replaceChildren(...blocks);
    if (focused) {
      const target = host.querySelector('[data-focus-key="' + CSS.escape(focused) + '"]');
      (target ?? $("settings-page-title")).focus({ preventScroll: true });
    }
  }

  /** Where a link leads today: controls that moved to another page are named by that page. */
  function resolve(section, anchor) {
    const key = sectionKey(section);
    const node = key && anchor ? settingNode(key, anchor) : null;
    if (!node) return { section: key ?? section, anchor };
    return { section: node.closest("[data-settings-panel]").dataset.settingsPanel, anchor };
  }

  return {
    find, resolve, openPopover, action, linkActions, autosave, manual, danger, locked, setState,
    openSearch() {
      show("settings");
      navigate("overview");
      // On narrow windows the list, not the page, holds the search field.
      layout.dataset.page = "list";
      search.focus();
    },
    /** Redraw whatever depends on saved data. */
    refresh() {
      refreshModified();
      if (current() === "overview") renderOverview();
      renderScopes(panelFor(current()));
    },
    dirty: id => trackers.get(id)?.value === "dirty" || trackers.get(id)?.value === "failed",
    select(key, anchor, { restoring = false } = {}) {
      search.value = "";
      find();
      return open(key, anchor, restoring);
    },
  };
}

const reasoningSources = {
  discovered: ["Reported", "The provider reports these reasoning options."],
  documented: ["Documented", "From the provider's API documentation."],
  configured: ["Set by you", "Configured by you. The provider does not confirm it."],
  unknown: ["Unverified", "Neither reported by the provider nor configured. Options may be inferred from the model name."],
};
const capabilityInfo = [["reasoning", "Reasoning", "reason"], ["tools", "Tools", "hook"], ["images", "Images", "artifacts"], ["cache", "Prompt cache", "drafts"]];
const modelFilters = [["all", "All"], ["enabled", "Enabled"], ["disabled", "Disabled"], ["reasoning", "Reasoning"],
  ["tools", "Tools"], ["images", "Images"], ["unpriced", "No price"]];
const testKey = "penguin.providerTests";
const cardLimit = 24;
const shortHash = value => {
  let hash = 2166136261;
  for (const character of value) hash = Math.imul(hash ^ character.codePointAt(0), 16777619);
  return (hash >>> 0).toString(36);
};
const slug = value => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "model";

/**
 * Models & Providers: default, spec cards, reasoning, prices and fallback order.
 * The server resolves every value in `modelDetails`; this view never guesses one.
 */
export function mountModelAtelier({ $, el, button, icon, state, ui, request, save, saveDefaults, notice, savedNotice, modal, field, editorButton,
  profiles, modelPreference, desktopModelName, formatModelName, formatTokens, effortLabel, reasoningLevels, providerDialog, modelSettingsDialog,
  testProviderConnection, statusChip, statePanel, reloadBoot, syncControls, settingsBusy, describeDisabled, modelFamilyLogo, navigate, chat, show, focusComposer }) {
  let view = "cards", filter = "all";
  const expanded = new Set(), diffs = new Map(), statuses = new Map();
  const native = () => Boolean(state.boot?.native);

  // ---- Data ---------------------------------------------------------------
  const modelsOf = profile => [...new Set([...profile.models, ...(profile.disabledModels ?? [])])];
  // Bootstrap describes enabled models. Details of disabled ones load once, when there are any.
  const managed = new WeakMap();
  function managedDetails(profile, model) {
    const boot = state.boot;
    const entry = managed.get(boot);
    if (entry) return entry.details?.get(profile.id)?.[model];
    managed.set(boot, {});
    void request("/api/bootstrap?includeDisabled=true").then(data => {
      managed.set(boot, { details: new Map((data.preferences.providers ?? []).map(item => [item.id, item.modelDetails ?? {}])) });
      if (boot === state.boot) render();
    }).catch(() => { /* Cards keep showing what the preferences contain. */ });
    return undefined;
  }
  function describe(profile, model) {
    const saved = modelPreference(profile, model) ?? {};
    const disabled = Boolean(profile.disabledModels?.includes(model));
    const details = profile.modelDetails?.[model] ?? (disabled ? managedDetails(profile, model) : undefined);
    return {
      profile, id: model, name: desktopModelName(profile, model), enabled: !disabled && saved.enabled !== false,
      contextWindow: details?.contextWindow ?? saved.discovered?.contextWindow ?? saved.contextWindow ?? null,
      contextWindowSource: details?.contextWindowSource ?? null,
      maxTokens: details?.maxTokens ?? saved.maxTokens ?? null,
      pricing: details?.pricing ?? saved.pricing ?? null, pricingSource: details?.pricingSource ?? (saved.pricing ? "model" : null),
      capabilities: details?.capabilities ?? {}, capabilitySources: details?.capabilitySources ?? {},
      reasoning: details?.reasoning ?? { supported: null, default: "default", modes: profile.reasoningByModel?.[model]?.modes ?? ["default"], source: "unknown" },
    };
  }
  const allModels = () => profiles().flatMap(profile => modelsOf(profile).map(model => describe(profile, model)));
  const find = (provider, model) => {
    const profile = profiles().find(({ id }) => id === provider);
    return profile && modelsOf(profile).includes(model) ? describe(profile, model) : null;
  };
  const selected = () => state.boot?.preferences.defaults ?? {};
  const isDefault = item => selected().provider === item.profile.id && selected().model === item.id;
  const locked = () => !native() || settingsBusy();
  // Different models can share a slug ("gpt-4.1" and "gpt-4-1"). The first keeps the plain
  // anchor, so saved links stay valid; the others add a hash of their exact ids.
  const anchorMaps = new WeakMap();
  const modelKey = (profile, model) => JSON.stringify([profile.id, model]);
  function anchorOf(item) {
    let anchors = anchorMaps.get(state.boot);
    if (!anchors) {
      const all = profiles(), used = new Set();
      anchors = new Map();
      for (const profile of all) {
        for (const model of modelsOf(profile)) {
          const id = modelKey(profile, model);
          const shared = all.some(other => other !== profile && modelsOf(other).includes(model));
          let anchor = "reasoning." + slug(model) + (shared ? "-" + slug(profile.label) : "");
          if (used.has(anchor)) anchor += "-" + shortHash(id);
          used.add(anchor);
          anchors.set(id, anchor);
        }
      }
      anchorMaps.set(state.boot, anchors);
    }
    return anchors.get(modelKey(item.profile, item.id)) ?? "reasoning." + slug(item.id);
  }

  function price(pricing, key = "input") {
    const value = key === "read" || key === "write" ? pricing?.cache?.[key] : pricing?.[key];
    if (value === undefined || value === null) return null;
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: pricing.currency, maximumFractionDigits: 4 }).format(value);
    } catch { return value + " " + pricing.currency; }
  }
  const priceText = item => item.pricing
    ? price(item.pricing) + " in · " + price(item.pricing, "output") + " out" : "Not set";

  // ---- Writes ---------------------------------------------------------------
  // One model update at a time; each answer carries the state the next one needs.
  let writes = Promise.resolve();
  function report(message, stateName = "") {
    $("atelier-status").textContent = message;
    $("atelier-status").dataset.state = stateName;
  }
  function explainSelection(result) {
    const changes = result?.selectionChanges;
    if (!changes) return;
    const parts = [];
    if (changes.default) {
      const to = changes.default.to && find(changes.default.to.provider, changes.default.to.model);
      parts.push(to ? to.name + " is now the default model" : "No default model is set");
    }
    if (changes.removedFallbacks) parts.push("removed from the fallback order: " + changes.removedFallbacks.map(({ provider, model }) => find(provider, model)?.name ?? formatModelName(model)).join(", "));
    notice(parts.join("; ").replace(/^[a-z]/, letter => letter.toUpperCase()) + ".", "warning");
  }
  function patch(item, update, message) {
    const write = async () => {
      ui.setState("providers", "saving");
      report("Saving " + item.name + "…", "saving");
      try {
        const result = await save({ kind: "providerModelSettings", id: item.profile.id, model: item.id, partial: true, ...update });
        ui.setState("providers", "saved");
        report(message + (result?.activeRuns ? " · Applies to the next run" : ""), "saved");
        explainSelection(result);
        return true;
      } catch (error) {
        ui.setState("providers", "failed", () => void patch(item, update, message));
        report("Not saved. " + error.message, "failed");
        render();
        throw error;
      }
    };
    const result = writes.then(write);
    writes = result.catch(() => {});
    return result;
  }
  const quietly = promise => void promise.catch(error => notice(error.message));
  const setReasoning = (item, mode) => quietly(patch(item, { reasoning: { default: mode === "default" ? null : mode } },
    item.name + " · Reasoning " + effortLabel(mode)));
  const configure = (item, reasoning, message) => quietly(patch(item, { reasoning }, item.name + " · " + message));
  async function makeDefault(item) {
    const { maxTurns, autoContinue } = selected();
    try {
      await saveDefaults({ provider: item.profile.id, model: item.id, maxTurns: maxTurns ?? "", autoContinue: String(autoContinue ?? state.boot.defaults.autoContinue ?? "0") });
    } catch (error) { notice(error.message); }
  }

  // ---- Shared pieces --------------------------------------------------------
  // Re-rendering must not lose the keyboard position, so controls carry a stable key.
  const keyed = (node, key) => { node.dataset.focusKey = key; return node; };
  function keepFocus(update) {
    const active = document.activeElement;
    const key = active?.dataset?.focusKey;
    update();
    if (key && !active.isConnected) document.querySelector('[data-focus-key="' + CSS.escape(key) + '"]')?.focus({ preventScroll: true });
  }
  const key = (item, name) => name + ":" + item.profile.id + ":" + item.id;
  const lockNote = () => native() ? "Wait for the current operation to finish." : "Available in the desktop app.";
  function guard(control) {
    control.dataset.edit = "";
    control.disabled = locked();
    describeDisabled(control, lockNote());
    return control;
  }

  function capabilityRail(item) {
    const list = el("ul", undefined, "capability-rail");
    list.setAttribute("aria-label", "Capabilities");
    for (const [name, label, symbol] of capabilityInfo) {
      const value = item.capabilities[name];
      const entry = el("li", undefined, "capability");
      entry.dataset.value = value === undefined ? "unknown" : String(value);
      const source = item.capabilitySources[name];
      const status = value === undefined ? "unknown" : value ? "supported" : "not supported";
      entry.title = label + " · " + status + (source ? " · " + reasoningSources[source][0] : "");
      entry.append(icon(symbol), el("span", label), el("span", " " + status, "sr-only"));
      list.append(entry);
    }
    return list;
  }

  /** The four states a user can see: on, off, an effort level, or unknown. */
  function reasoningState({ reasoning }) {
    const { supported, modes, toggle } = reasoning;
    const mode = reasoning.default;
    if (supported === false) return ["unsupported", "Not supported"];
    if (modes.length <= 1) return supported ? ["auto", "Managed by model"] : ["unknown", "Unknown"];
    if (mode === "none") return ["off", "Off"];
    if (mode === "on") return ["on", "On"];
    if (mode === "default") return ["auto", toggle && !modes.some(level => !["default", "none", "on"].includes(level)) ? "Auto · On or off" : "Auto"];
    return ["effort", effortLabel(mode)];
  }

  function modeChips(item, modes, active, choose, name) {
    const group = el("div", undefined, "mode-chips");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", name);
    group.append(...modes.map(mode => {
      const chip = keyed(button(effortLabel(mode), () => { if (mode !== active) choose(mode); }, "mode-chip"), key(item, "mode-" + mode));
      chip.dataset.mode = mode;
      chip.setAttribute("aria-pressed", String(mode === active));
      if (mode === "default") chip.title = "Let the provider decide";
      return guard(chip);
    }));
    return group;
  }

  function reasoningRow(item) {
    const { reasoning } = item;
    const [stateName, label] = reasoningState(item);
    const row = el("div", undefined, "reasoning-row");
    row.dataset.settingId = "models." + anchorOf(item);
    row.dataset.reasoningState = stateName;
    const heading = el("div", undefined, "reasoning-head");
    const [sourceLabel, sourceHelp] = reasoningSources[reasoning.source] ?? reasoningSources.unknown;
    const badge = el("span", sourceLabel, "source-badge");
    badge.dataset.source = reasoning.source;
    badge.title = sourceHelp;
    heading.append(icon("reason"), el("span", "Reasoning"), el("strong", label, "reasoning-value"), badge);
    row.append(heading);
    if (reasoning.modes.length > 1 && reasoning.supported !== false) {
      row.append(modeChips(item, reasoning.modes, reasoning.default, mode => setReasoning(item, mode), "Reasoning for " + item.name));
      return row;
    }
    if (["discovered", "documented"].includes(reasoning.source)) return row;
    const group = el("div", undefined, "mode-chips");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Configure reasoning for " + item.name);
    const option = (text, name, value, message) =>
      guard(keyed(button(text, () => configure(item, value, message), "mode-chip"), key(item, name)));
    if (stateName === "unknown") {
      // Two actions at most. "Not supported" is also available under Details and pricing.
      const levels = option("Has effort levels", "set-levels", { supported: true, modes: ["low", "medium", "high"] }, "Reasoning effort enabled");
      group.append(...(item.profile.protocol === "anthropic"
        ? [levels, option("Not supported", "set-none", { supported: false }, "Reasoning marked as not supported")]
        : [option("Has on/off switch", "set-toggle", { toggle: { off: "none", on: "on" } }, "Reasoning can be switched"), levels]));
    } else group.append(option("Clear configuration", "set-auto", null, "Reasoning set to automatic"));
    row.append(group);
    return row;
  }

  function spec(rows) {
    const list = el("dl", undefined, "spec");
    for (const [name, value, note] of rows) {
      const entry = el("div");
      const definition = el("dd", value);
      if (note) definition.title = note;
      entry.append(el("dt", name), definition);
      list.append(entry);
    }
    return list;
  }
  const specRows = item => [
    ["Context", item.contextWindow ? formatTokens.format(item.contextWindow) : "Unknown",
      item.contextWindowSource ? reasoningSources[item.contextWindowSource][0] : "Set it in the model details."],
    ["Max output", item.maxTokens ? formatTokens.format(item.maxTokens) : "Provider default"],
    ["Price / 1M tokens", priceText(item), item.pricingSource === "config" ? "From cost.prices in your configuration file." : "Prices are entered by you and never downloaded."],
  ];

  function enableSwitch(item) {
    const toggle = keyed(button("", () => quietly(patch(item, { enabled: !item.enabled }, item.name + (item.enabled ? " disabled" : " enabled"))), "capability-toggle"), key(item, "enable"));
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-checked", String(item.enabled));
    toggle.setAttribute("aria-label", "Offer " + item.name + " in pickers and fallbacks");
    return guard(toggle);
  }

  // A provider keeps at least one model, so its last one goes with the provider.
  const lastModel = item => modelsOf(item.profile).length < 2;
  const removeHelp = item => lastModel(item) ? "The provider’s only model. Remove the provider instead." : "";
  function removeModel(item) {
    modal("Remove " + item.name + "?", "Remove model", async () => {
      // Read the list again: it can have changed while the dialog was open.
      const profile = profiles().find(({ id }) => id === item.profile.id);
      if (!profile) return;
      const models = modelsOf(profile).filter(model => model !== item.id);
      if (!models.length) throw new Error(removeHelp(item));
      explainSelection(await save({ kind: "provider", id: profile.id, label: profile.label, baseUrl: profile.baseUrl,
        models: models.join("\n"), includeDisabled: true }));
      report(item.name + " removed", "saved");
    }, [], item.id + " and its settings are removed from " + item.profile.label +
      ". Chats keep their history. Add the model again at any time with Edit or Refresh model list.");
  }

  function modelMenu(item, owner) {
    const id = "models." + anchorOf(item);
    const standard = ui.action("Set as default", "check", () => void makeDefault(item));
    standard.disabled = locked() || isDefault(item) || !item.enabled;
    standard.title = isDefault(item) ? "Already the default." : !item.enabled ? "Enable the model first." : "";
    const remove = ui.action("Remove model…", "trash", () => removeModel(item));
    remove.classList.add("danger");
    remove.disabled = locked() || lastModel(item);
    remove.title = removeHelp(item);
    ui.openPopover(owner, "Options for " + item.name, [el("strong", item.name), el("code", item.id),
      ui.action("Details and pricing…", "adjustments", () => inspect(item)), standard, ...ui.linkActions(id), remove]);
  }

  // ---- Cards ------------------------------------------------------------------
  function card(item) {
    const node = el("article", undefined, "model-card");
    node.dataset.model = item.id;
    node.dataset.enabled = String(item.enabled);
    if (isDefault(item)) node.dataset.default = "";
    node.setAttribute("aria-label", item.name);
    const head = el("header");
    const logo = icon(modelFamilyLogo(item.id, item.name));
    logo.classList.add("runtime-logo");
    const title = el("div", undefined, "model-title");
    const name = keyed(button(item.name, () => inspect(item), "model-name"), key(item, "name"));
    name.title = "Open details for " + item.name;
    title.append(name, el("code", item.id));
    const more = keyed(button("", () => modelMenu(item, more), "icon"), key(item, "menu"));
    more.append(icon("kebab"));
    more.ariaLabel = more.title = "Options for " + item.name;
    more.setAttribute("aria-haspopup", "dialog");
    head.append(logo, title, ...(isDefault(item) ? [el("span", "Default", "default-mark")] : []), enableSwitch(item), more);
    node.append(head, spec(specRows(item)), capabilityRail(item), reasoningRow(item));
    return node;
  }

  function matches(item) {
    const words = $("model-filter-search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const terms = (item.name + " " + item.id + " " + item.profile.label).toLowerCase();
    if (!words.every(word => terms.includes(word))) return false;
    switch (filter) {
      case "enabled": return item.enabled;
      case "disabled": return !item.enabled;
      case "reasoning": return item.reasoning.supported === true || item.reasoning.modes.length > 1;
      case "tools": case "images": return item.capabilities[filter] === true;
      case "unpriced": return !item.pricing;
      default: return true;
    }
  }

  // ---- Providers ----------------------------------------------------------------
  function savedTests() {
    try { return JSON.parse(localStorage.getItem(testKey) ?? "{}") ?? {}; } catch { return {}; }
  }
  function recordTest(profile, result) {
    const tests = savedTests();
    tests[profile.id] = { state: result.state, at: Date.now() };
    try { localStorage.setItem(testKey, JSON.stringify(tests)); } catch { /* Private window. */ }
  }
  function health(profile) {
    const test = savedTests()[profile.id];
    const at = Number.isFinite(test?.at) ? new Date(test.at) : null;
    const chip = !at ? statusChip("off", undefined, "Not tested")
      : test.state === "active" ? statusChip("active", undefined, "Reachable") : statusChip("unavailable", undefined, "Unreachable");
    chip.title = at ? "Last checked on this device · " + at.toLocaleString() : "Run Test connection to check this provider.";
    return chip;
  }

  function differences(before, profile) {
    const now = modelsOf(profile);
    const signature = (details, model) => JSON.stringify(details?.[model] ?? null);
    return { added: now.filter(model => !before.models.includes(model)),
      updated: before.models.filter(model => now.includes(model) && signature(before.details, model) !== signature(profile.modelDetails, model)) };
  }
  function diffPanel(profile) {
    const diff = diffs.get(profile.id);
    if (!diff) return [];
    const panel = el("div", undefined, "refresh-diff");
    panel.setAttribute("role", "status");
    const names = models => models.slice(0, 6).map(model => desktopModelName(profile, model)).join(", ") + (models.length > 6 ? " and " + (models.length - 6) + " more" : "");
    const line = (stateName, title, models) => {
      const row = el("p");
      row.dataset.change = stateName;
      row.append(el("strong", title), " " + names(models));
      return row;
    };
    const rows = [...(diff.added?.length ? [line("added", "New", diff.added)] : []), ...(diff.updated?.length ? [line("updated", "Updated details", diff.updated)] : []),
      ...(diff.unlisted?.length ? [line("removed", "Saved, but not listed by the provider", diff.unlisted)] : []),
      ...(diff.available?.length ? [line("added", "Available at the provider", diff.available)] : [])];
    panel.append(...(rows.length ? rows : [el("p", "The model list is up to date.")]));
    if (diff.unlisted?.length) panel.append(el("small", "Saved models stay until you remove them in Edit.", "muted"));
    if (diff.available?.length) panel.append(el("small", "Refresh the model list to add them.", "muted"));
    panel.append(button("Dismiss", () => { diffs.delete(profile.id); render(); }, "quiet-button"));
    return [panel];
  }

  async function refreshModels(profile) {
    if (state.operation) return;
    const before = { models: modelsOf(profile), details: profile.modelDetails };
    const status = stateName => { statuses.set(profile.id, stateName); render(); };
    state.operation = true;
    status({ state: "loading", text: "Refreshing model list…" });
    syncControls();
    let updated = false;
    try {
      const { models } = await request(`/api/providers/${encodeURIComponent(profile.id)}/models/refresh`, "POST");
      await reloadBoot();
      updated = true;
      const next = profiles().find(({ id }) => id === profile.id);
      if (next) diffs.set(profile.id, differences(before, next));
      statuses.delete(profile.id);
      notice(`Refreshed ${profile.label}. ${models.length} model${models.length === 1 ? "" : "s"} available.`, "success");
    } catch (error) { statuses.set(profile.id, { state: "error", text: error.message }); }
    finally {
      state.operation = false;
      render();
      syncControls();
      if (updated) $("providers").querySelector(`[data-provider-id="${CSS.escape(profile.id)}"] button`)?.focus();
    }
  }

  async function testModels(profile) {
    if (state.operation || statuses.get(profile.id)?.state === "loading") return;
    statuses.set(profile.id, { state: "loading", text: "Testing connection…" });
    render();
    const result = await testProviderConnection(profile);
    recordTest(profile, result);
    statuses.set(profile.id, { state: result.state, text: result.text });
    if (result.models) {
      const listed = result.models.map(model => typeof model === "string" ? model : model?.id).filter(model => typeof model === "string");
      const saved = modelsOf(profile);
      const diff = { unlisted: saved.filter(model => !listed.includes(model)), available: listed.filter(model => !saved.includes(model)) };
      if (listed.length && (diff.unlisted.length || diff.available.length)) diffs.set(profile.id, diff);
      else diffs.delete(profile.id);
    }
    render();
  }

  function providerSection(profile, items, searching) {
    const section = el("section", undefined, "provider-section");
    section.dataset.providerId = profile.id;
    const head = el("header", undefined, "provider-head");
    const copy = el("div");
    const title = el("h3", profile.label);
    const status = statuses.get(profile.id);
    const line = el("p", status?.text, "provider-refresh-status");
    line.setAttribute("role", "status");
    if (status) line.dataset.state = status.state;
    const address = el("p", profile.baseUrl || "Update the base URL to use this provider.", "provider-address");
    const facts = el("div", undefined, "provider-facts");
    facts.append(health(profile), el("span", profile.hasKey ? "Key saved" : "No key saved"), el("span", profile.protocol === "anthropic" ? "Anthropic API" : "OpenAI-compatible API"));
    copy.append(title, address, facts, line);
    const actions = el("div", undefined, "row-actions");
    const provider = (name, run, cls) => guard(keyed(editorButton(name, run, cls), "provider-" + name + ":" + profile.id));
    actions.append(provider("Refresh model list", () => void refreshModels(profile)), provider("Test connection", () => void testModels(profile)),
      provider("Model settings", () => modelSettingsDialog(profile)), provider("Edit", () => providerDialog(profile)),
      provider("Remove", () => modal("Remove provider?", "Remove provider", async () => explainSelection(await save({ kind: "removeProvider", id: profile.id })), [],
        profile.label + " and its model settings are removed. Chats keep their history."), "danger"));
    head.append(copy, actions);
    const grid = el("div", undefined, "model-grid");
    const all = expanded.has(profile.id) || searching;
    grid.append(...items.slice(0, all ? undefined : cardLimit).map(card));
    section.append(head, ...diffPanel(profile), grid);
    if (!items.length) section.append(el("p", "No models match this filter.", "muted"));
    if (!all && items.length > cardLimit) {
      section.append(button("Show all models", () => { expanded.add(profile.id); render(); }, "quiet-button"));
    }
    return section;
  }

  // ---- Tables ---------------------------------------------------------------------
  function table(caption, headings, rows) {
    const host = el("table", undefined, "atelier-table");
    const head = el("tr");
    head.append(...headings.map(text => { const cell = el("th", text); cell.scope = "col"; return cell; }));
    const top = el("thead"), body = el("tbody");
    top.append(head);
    body.append(...rows);
    host.append(el("caption", caption, "sr-only"), top, body);
    const scroll = el("div", undefined, "table-scroll");
    scroll.append(host);
    return scroll;
  }
  function modelCell(item) {
    const cell = el("th");
    cell.scope = "row";
    cell.append(keyed(button(item.name, () => inspect(item), "model-name"), key(item, "table")), el("small", item.profile.label));
    return cell;
  }
  function matrix(items) {
    const order = ["default", "none", "on", "minimal", "low", "medium", "high", "xhigh", "max"];
    const modes = order.filter(mode => mode === "default" || items.some(item => item.reasoning.modes.includes(mode)));
    return table("Default reasoning per model", ["Model", ...modes.map(effortLabel), "Source"], items.map(item => {
      const row = el("tr");
      const { reasoning } = item;
      row.append(modelCell(item), ...modes.map(mode => {
        const cell = el("td");
        if (reasoning.supported === false || !reasoning.modes.includes(mode)) {
          cell.append(el("span", "–", "muted"), el("span", "Not available", "sr-only"));
          return cell;
        }
        const active = reasoning.default === mode;
        const pick = keyed(button("", () => { if (!active) setReasoning(item, mode); }, "matrix-cell"), key(item, "cell-" + mode));
        pick.ariaLabel = item.name + " · " + effortLabel(mode);
        pick.title = effortLabel(mode);
        pick.setAttribute("aria-pressed", String(active));
        if (active) pick.append(icon("check"));
        cell.append(guard(pick));
        return cell;
      }));
      const source = el("td");
      const [label, help] = reasoningSources[reasoning.source] ?? reasoningSources.unknown;
      const badge = el("span", reasoning.supported === false ? "Not supported" : label, "source-badge");
      badge.dataset.source = reasoning.source;
      badge.title = help;
      source.append(badge);
      row.append(source);
      return row;
    }));
  }
  function prices(items) {
    return table("Prices per million tokens", ["Model", "Input", "Output", "Cache read", "Cache write", "Source", ""], items.map(item => {
      const row = el("tr");
      const edit = keyed(button(item.pricing ? "Edit" : "Add price", () => inspect(item, "input"), "quiet-button"), key(item, "price"));
      const last = el("td");
      last.append(guard(edit));
      edit.ariaLabel = edit.textContent + " for " + item.name;
      row.append(modelCell(item), ...["input", "output", "read", "write"].map(name => el("td", price(item.pricing, name) ?? "–")),
        el("td", { model: "Set by you", config: "Configuration file" }[item.pricingSource] ?? "Not set"), last);
      return row;
    }));
  }

  // ---- Default and current chat -------------------------------------------------------
  function renderHero() {
    const host = $("model-hero");
    const item = find(selected().provider, selected().model);
    const chip = el("button", "Global", "scope");
    chip.type = "button";
    chip.dataset.scopeChip = "global";
    chip.title = "Applies to new chats in every project.";
    const eyebrow = el("p", undefined, "hero-eyebrow");
    eyebrow.append("Default model ", chip);
    if (!item) {
      host.replaceChildren(eyebrow, el("h2", "No default model"), el("p", profiles().length ? "Choose a provider and model below."
        : "Add a provider to choose the model new chats start with.", "muted"));
      return;
    }
    const details = keyed(button("Details and pricing…", () => inspect(item)), "hero-details");
    const actions = el("div", undefined, "row-actions");
    actions.append(details);
    const title = el("h2", item.name);
    const row = reasoningRow(item);
    // The card below owns the link target.
    delete row.dataset.settingId;
    for (const control of row.querySelectorAll("[data-focus-key]")) control.dataset.focusKey = "hero-" + control.dataset.focusKey;
    host.replaceChildren(eyebrow, title, el("p", item.profile.label + " · " + item.id, "muted"), spec(specRows(item)), capabilityRail(item), row, actions);
  }

  function renderChat() {
    const host = $("model-chat-strip");
    const current = state.boot && chat();
    host.hidden = !current;
    if (!current) return;
    const { title, model, provider, data, busy, mode } = current;
    const item = find(provider, model);
    const copy = el("div");
    const scope = el("span", "This chat", "scope");
    const name = el("strong", item?.name ?? (model ? formatModelName(model) : "No model"));
    const overridden = data && data.effective !== "default";
    const other = item && !isDefault(item);
    copy.append(el("p", title, "hero-eyebrow"), name, scope,
      el("small", [other ? "Uses another model than the global default" : "Uses the global default model",
        !data ? "" : overridden ? "reasoning is set for this chat" : "reasoning follows the model default"].filter(Boolean).join(" · "), "muted"));
    const parts = [copy];
    if (data?.modes.length > 1 && item) {
      const chips = modeChips(item, data.modes, mode, current.setReasoning, "Reasoning for this chat");
      for (const control of chips.children) {
        control.dataset.focusKey = "chat-" + control.dataset.mode;
        delete control.dataset.edit;
        control.disabled = busy;
        describeDisabled(control, "Wait for this chat’s response to finish.");
        if (control.dataset.mode === "default") {
          const inherited = data.modelDefault && data.modelDefault !== "default" ? effortLabel(data.modelDefault) : "Auto";
          control.textContent = "Model default · " + inherited;
          control.title = "Use the global setting of this model";
        }
      }
      parts.push(chips);
    } else parts.push(el("p", data?.reasoningSupported === false ? "This model has no reasoning options." : "No reasoning options are known for this model.", "muted"));
    const actions = el("div", undefined, "row-actions");
    const standard = find(selected().provider, selected().model);
    if (other && standard) {
      const reset = keyed(button("Use default model", () => current.setModel(standard.profile.id, standard.id)), "chat-reset");
      reset.disabled = busy;
      describeDisabled(reset, "Wait for this chat’s response to finish.");
      actions.append(reset);
    }
    actions.append(keyed(button("Open in composer", current.open), "chat-open"));
    host.replaceChildren(...parts, actions);
  }

  // ---- Fallback order ------------------------------------------------------------------
  let order = [];
  const savedOrder = () => (selected().fallbacks ?? []).map(({ provider, model }) => ({ provider, model }));
  const fallbackForm = ui.manual("fallback-form", {
    read: () => JSON.stringify(order),
    restore: () => { order = savedOrder(); $("fallback-picker").hidden = true; renderFallbacks(); },
    save: async () => {
      const result = await save({ kind: "providerFallbacks", fallbacks: order });
      savedNotice("Fallback order saved.", result);
    },
  });
  function move(from, to) {
    if (to < 0 || to >= order.length || from === to) return;
    order.splice(to, 0, ...order.splice(from, 1));
    changedOrder("fallback-" + (to > from ? "down" : "up") + ":" + JSON.stringify(order[to]));
  }
  function changedOrder(focus) {
    renderFallbacks();
    fallbackForm.sync();
    const target = focus && document.querySelector('[data-focus-key="' + CSS.escape(focus) + '"]');
    (target?.disabled ? target.parentElement.querySelector("button:enabled") : target)?.focus();
  }
  let dragged = null;
  function renderFallbacks() {
    const list = $("fallback-list");
    list.replaceChildren(...order.map((target, index) => {
      const item = find(target.provider, target.model);
      const id = JSON.stringify(target);
      const row = el("li", undefined, "fallback-row");
      row.draggable = !locked();
      row.ondragstart = event => { dragged = index; event.dataTransfer.effectAllowed = "move"; row.classList.add("dragging"); };
      row.ondragend = () => { dragged = null; row.classList.remove("dragging"); };
      row.ondragover = event => { if (dragged !== null) event.preventDefault(); };
      row.ondrop = event => { event.preventDefault(); if (dragged !== null) move(dragged, index); };
      const copy = el("div");
      copy.append(el("strong", item?.name ?? formatModelName(target.model)), el("small", item ? item.profile.label : "No longer available"));
      const control = (name, symbol, run, disabled) => {
        const node = keyed(button("", run, "icon"), "fallback-" + name + ":" + id);
        node.append(icon(symbol));
        node.ariaLabel = node.title = { up: "Move up", down: "Move down", remove: "Remove" }[name] + " · " + copy.firstElementChild.textContent;
        node.disabled = disabled || locked();
        return node;
      };
      row.append(el("span", String(index + 1).padStart(2, "0"), "row-index"), copy,
        control("up", "up", () => move(index, index - 1), index === 0), control("down", "down", () => move(index, index + 1), index === order.length - 1),
        control("remove", "close", () => { order.splice(index, 1); changedOrder(); $("edit-fallbacks").focus(); }));
      return row;
    }));
    if (!order.length) list.append(el("li", "No fallbacks. A failed request is reported instead.", "muted"));
    if (!$("fallback-picker").hidden) renderPicker();
  }
  function renderPicker(query = $("fallback-search")?.value ?? "") {
    const host = $("fallback-picker");
    if (!$("fallback-search")) {
      const label = el("label", "Add a fallback model");
      const input = el("input");
      input.id = "fallback-search";
      input.type = "search";
      input.placeholder = "Search enabled models";
      input.autocomplete = "off";
      input.oninput = () => renderPicker();
      input.onkeydown = event => {
        if (event.key === "Escape") { event.stopPropagation(); host.hidden = true; $("edit-fallbacks").focus(); }
        if (event.key === "Enter") { event.preventDefault(); host.querySelector(".fallback-choice")?.click(); }
      };
      label.append(input);
      host.replaceChildren(label, el("div", undefined, "fallback-choices"));
    }
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const used = new Set(order.map(target => JSON.stringify(target)));
    const open = allModels().filter(item => item.enabled && !isDefault(item) && !used.has(JSON.stringify({ provider: item.profile.id, model: item.id })) &&
      words.every(word => (item.name + " " + item.id + " " + item.profile.label).toLowerCase().includes(word)));
    const choices = host.lastElementChild;
    choices.replaceChildren(...open.slice(0, 30).map(item => {
      const choice = button("", () => {
        order.push({ provider: item.profile.id, model: item.id });
        changedOrder();
        if (order.length >= 10) { host.hidden = true; $("edit-fallbacks").focus(); } else $("fallback-search").focus();
      }, "fallback-choice");
      choice.append(el("strong", item.name), el("small", item.profile.label));
      return choice;
    }));
    if (!open.length) choices.append(el("p", "No other enabled models match.", "muted"));
  }
  $("edit-fallbacks").onclick = () => {
    const host = $("fallback-picker");
    if (order.length >= 10) return notice("The fallback order holds up to 10 models.", "warning");
    host.hidden = !host.hidden;
    if (host.hidden) return;
    renderPicker("");
    $("fallback-search").value = "";
    $("fallback-search").focus();
  };

  // ---- Inspector ------------------------------------------------------------------------
  const inspector = $("model-inspector");
  const inspectorForm = $("model-inspector-form");
  let inspected = null, inspectorBaseline = "", discardArmed = false;
  const inspectorValues = () => JSON.stringify([...new FormData(inspectorForm)]);
  function inspect(item, focus) {
    inspected = item;
    discardArmed = false;
    const saved = modelPreference(item.profile, item.id) ?? {};
    const advertised = saved.discovered?.reasoning;
    const reported = Boolean(advertised && !advertised.levelsUnknown) || item.reasoning.source === "documented";
    $("model-inspector-title").textContent = item.name;
    $("model-inspector-id").textContent = item.profile.label + " · " + item.id;
    $("model-inspector-error").textContent = "";
    $("model-inspector-discard").textContent = "Cancel";
    const group = (title, ...nodes) => {
      const block = el("fieldset", undefined, "inspector-group");
      block.append(el("legend", title), ...nodes);
      return block;
    };
    const name = field("Display name", "name", saved.name ?? "", { placeholder: saved.discovered?.name || formatModelName(item.id) });
    name.lastElementChild.maxLength = 160;
    const enabled = field("Offer in pickers, defaults and fallbacks", "enabled", item.enabled, { type: "checkbox" });
    enabled.prepend(enabled.lastElementChild);
    enabled.className = "runtime-check";
    const detected = saved.discovered?.contextWindow;
    const context = field("Context window (tokens)", "contextWindow", saved.contextWindow ?? "", { type: "number", min: 1, placeholder: detected ? "Reported · " + formatTokens.format(detected) : "Unknown" });
    if (detected) context.append(el("small", "The value reported by the provider is used.", "muted"));
    const output = field("Max output tokens", "maxTokens", saved.maxTokens ?? "", { type: "number", min: 1, max: 1_000_000, placeholder: item.profile.protocol === "anthropic" ? "Default (16,384)" : "Provider default" });

    const anthropic = item.profile.protocol === "anthropic";
    const configured = saved.reasoning;
    const graded = configured?.levels?.some(level => !["none", "on"].includes(level));
    const initial = reported || !configured ? "automatic" : configured.reasoningSupported === false ? "unsupported"
      : configured.control === "thinking.type" ? "toggle" : "levels";
    const support = field("Support", "support", initial, { choices: [["automatic", "Automatic"], ...(anthropic ? [] : [["toggle", "On/off switch"]]), ["levels", "Effort levels"], ["unsupported", "Not supported"]] });
    support.lastElementChild.disabled = reported;
    if (reported) support.append(el("small", "Stated by the provider, so it cannot be changed here.", "muted"));
    const levels = el("div", undefined, "inspector-levels");
    levels.append(...reasoningLevels(anthropic ? "output_config.effort" : "reasoning_effort").map(level => {
      const choice = field(effortLabel(level), "level", graded ? configured.levels.includes(level) : ["low", "medium", "high"].includes(level), { type: "checkbox" });
      choice.lastElementChild.value = level;
      choice.prepend(choice.lastElementChild);
      return choice;
    }));
    const standard = field("Default reasoning", "default", "default", { choices: [["default", "Auto"]] });
    const syncReasoning = () => {
      const kind = support.lastElementChild.value;
      levels.hidden = kind !== "levels";
      const modes = kind === "toggle" ? ["none", "on"] : kind === "levels" ? [...levels.querySelectorAll("input:checked")].map(input => input.value)
        : kind === "unsupported" ? [] : initial === "automatic" ? item.reasoning.modes.filter(mode => mode !== "default") : [];
      const chosen = standard.lastElementChild.value === "default" && !standard.dataset.ready ? item.reasoning.default : standard.lastElementChild.value;
      standard.lastElementChild.replaceChildren(...["default", ...modes].map(mode => new Option(effortLabel(mode), mode)));
      standard.lastElementChild.value = modes.includes(chosen) ? chosen : "default";
      standard.lastElementChild.disabled = !modes.length;
      standard.dataset.ready = "true";
    };
    support.lastElementChild.onchange = syncReasoning;
    levels.onchange = syncReasoning;
    syncReasoning();

    const rates = saved.pricing;
    const rate = (label, key, value) => field(label, key, value ?? "", { type: "number", min: 0, placeholder: "Not set" });
    const priceFields = el("div", undefined, "fields");
    priceFields.append(rate("Input", "input", rates?.input), rate("Output", "output", rates?.output),
      rate("Cache read", "read", rates?.cache?.read), rate("Cache write", "write", rates?.cache?.write),
      field("Currency", "currency", rates?.currency ?? item.pricing?.currency ?? "USD", { pattern: "[A-Za-z]{3}", title: "Three-letter currency code" }));
    for (const input of priceFields.querySelectorAll('input[type="number"]')) input.step = "any";
    const shared = item.pricingSource === "config" ? "Currently " + priceText(item) + " from cost.prices in your configuration file. A price here overrides it." : "";

    const capabilities = el("div", undefined, "fields");
    for (const [key, label] of capabilityInfo.slice(1)) {
      const found = item.capabilitySources[key] === "discovered";
      const own = saved.capabilities?.[key];
      const choice = field(label, "capability-" + key, found ? String(item.capabilities[key]) : own === undefined ? "" : String(own),
        { choices: [["", "Unknown"], ["true", "Supported"], ["false", "Not supported"]] });
      choice.lastElementChild.disabled = found;
      if (found) choice.append(el("small", "Reported by the provider", "muted"));
      capabilities.append(choice);
    }
    $("model-inspector-body").replaceChildren(
      group("Identity", name, enabled), group("Limits", context, output), group("Reasoning", support, levels, standard),
      group("Price per 1M tokens", priceFields, el("small", shared || "Used for cost estimates. Penguin never downloads prices.", "muted")), group("Capabilities", capabilities));
    if (locked()) for (const control of $("model-inspector-body").querySelectorAll("input, select")) control.disabled = true;
    const remove = $("model-inspector-remove");
    remove.disabled = locked() || lastModel(item);
    remove.title = removeHelp(item);
    const submit = inspectorForm.querySelector("[type=submit]");
    submit.disabled = locked();
    describeDisabled(submit, lockNote());
    inspectorBaseline = inspectorValues();
    if (!inspector.open) inspector.showModal();
    (focus ? inspectorForm.elements.namedItem(focus) : $("model-inspector-title")).focus();
  }
  /** Close, or ask once more while there are unsaved edits. */
  function closeInspector() {
    if (inspectorValues() !== inspectorBaseline && !discardArmed) {
      discardArmed = true;
      $("model-inspector-discard").textContent = "Discard changes";
      $("model-inspector-error").textContent = "Unsaved changes. Save them, or choose Discard changes.";
      $("model-inspector-discard").focus();
      return;
    }
    inspector.close();
  }
  inspector.oncancel = event => { event.preventDefault(); closeInspector(); };
  $("model-inspector-close").onclick = $("model-inspector-discard").onclick = closeInspector;
  $("model-inspector-remove").onclick = () => {
    inspector.close();
    removeModel(inspected);
  };
  inspectorForm.oninput = () => {
    if (!discardArmed) return;
    discardArmed = false;
    $("model-inspector-discard").textContent = "Cancel";
    $("model-inspector-error").textContent = "";
  };
  inspectorForm.onsubmit = async event => {
    event.preventDefault();
    const item = inspected, submit = event.submitter ?? inspectorForm.querySelector("[type=submit]");
    const error = $("model-inspector-error");
    if (!item || submit.disabled) return;
    const invalid = inspectorForm.querySelector(":invalid:not(fieldset)");
    if (invalid) {
      error.textContent = (invalid.closest("label")?.firstChild.textContent ?? "Field") + ": " + invalid.validationMessage;
      return invalid.focus();
    }
    const fields = inspectorForm.elements;
    const value = name => fields.namedItem(name).value.trim();
    const empty = ["input", "output", "read", "write"].every(name => !value(name));
    const support = fields.namedItem("support");
    const chosen = value("default") === "default" ? null : value("default");
    const reasoning = support.disabled || support.value === "automatic" ? { default: chosen }
      : support.value === "unsupported" ? { supported: false }
      : support.value === "toggle" ? { toggle: { off: "none", on: "on" }, default: chosen }
      : { supported: true, modes: [...inspectorForm.querySelectorAll('[name="level"]:checked')].map(input => input.value), default: chosen,
        // Keep a separate off switch that was configured beside the effort levels.
        ...(modelPreference(item.profile, item.id)?.reasoning?.toggle ? { toggle: { off: "none", on: "on" } } : {}) };
    // "Automatic" drops an earlier configuration before the default is applied.
    const clears = !support.disabled && support.value === "automatic" && modelPreference(item.profile, item.id)?.reasoning;
    const capabilities = Object.fromEntries(capabilityInfo.slice(1).filter(([key]) => !fields.namedItem("capability-" + key).disabled)
      .map(([key]) => [key, { true: true, false: false }[value("capability-" + key)] ?? null]));
    submit.disabled = true;
    error.textContent = "";
    try {
      await patch(item, { name: value("name"), contextWindow: value("contextWindow"), maxTokens: value("maxTokens"), enabled: fields.namedItem("enabled").checked,
        pricing: empty ? null : { input: value("input"), output: value("output"), cache: { read: value("read"), write: value("write") }, currency: value("currency") },
        capabilities, reasoning: clears ? null : reasoning }, item.name + " saved");
      inspector.close();
    } catch (failure) { error.textContent = failure.message; }
    finally { submit.disabled = locked(); }
  };

  // ---- Page ------------------------------------------------------------------------------
  function renderTools(items) {
    $("atelier-toolbar").hidden = !items.length;
    $("model-filters").replaceChildren(...modelFilters.map(([id, label]) => {
      const chip = keyed(button(label, () => { filter = id; render(); }, "filter-chip"), "filter-" + id);
      chip.setAttribute("aria-pressed", String(filter === id));
      return chip;
    }));
    $("atelier-views").replaceChildren(...[["cards", "Cards"], ["matrix", "Reasoning"], ["pricing", "Pricing"]].map(([id, label]) => {
      const tab = keyed(button(label, () => { view = id; render(); }, "filter-chip"), "view-" + id);
      tab.dataset.atelierView = id;
      tab.setAttribute("aria-pressed", String(view === id));
      return tab;
    }));
  }
  function renderDanger() {
    const rows = [
      ...profiles().map(profile => ui.danger("Remove " + profile.label, "Deletes this provider, its saved key and its model settings.", "Confirm removal",
        async () => { explainSelection(await save({ kind: "removeProvider", id: profile.id })); return "Removed."; })),
      ui.danger("Clear fallback order", "Failed requests are reported instead of trying another model.", "Confirm clearing",
        async () => { await save({ kind: "providerFallbacks", fallbacks: [] }); return "Fallback order cleared."; }),
    ];
    for (const { start } of rows) guard(start);
    $("models-danger").replaceChildren(...rows.map(({ row }) => row));
  }
  function render() {
    if (!state.boot) return;
    keepFocus(() => {
      const items = allModels();
      const visible = items.filter(matches);
      const searching = Boolean($("model-filter-search").value.trim());
      renderTools(items);
      renderHero();
      renderChat();
      const container = $("providers");
      container.hidden = view !== "cards" && items.length > 0;
      $("reasoning-matrix").hidden = view !== "matrix" || !items.length;
      $("pricing-table").hidden = view !== "pricing" || !items.length;
      container.replaceChildren(...profiles().filter(profile => !(searching || filter !== "all") || visible.some(item => item.profile === profile))
        .map(profile => providerSection(profile, visible.filter(item => item.profile === profile), searching)));
      $("reasoning-matrix").replaceChildren(...(view === "matrix" ? [matrix(visible)] : []));
      $("pricing-table").replaceChildren(...(view === "pricing" ? [prices(visible)] : []));
      if (!profiles().length) {
        container.append(statePanel("empty", "No providers configured",
          "Add the providers and models you want available in chat.",
          "Add provider…", () => providerDialog(undefined, { testOnSave: true }),
          { disabled: !native(), disabledTitle: "Available in the desktop app." }));
      } else if (!visible.length) {
        // Without any models the tables are hidden, so the message belongs to the list.
        (view === "cards" || !items.length ? container : view === "matrix" ? $("reasoning-matrix") : $("pricing-table")).replaceChildren(
          statePanel("empty", "No matching models", "Try another search or filter.", "Clear filters", () => {
            filter = "all";
            $("model-filter-search").value = "";
            render();
          }));
      }
      if (!fallbackForm.dirty()) order = savedOrder();
      renderFallbacks();
      if (!ui.locked("fallback-form")) fallbackForm.rebase();
      // Keep an armed confirmation in place while other parts refresh.
      if (!$("models-danger").querySelector(".armed")) renderDanger();
    });
  }
  let searchTimer;
  $("model-filter-search").oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(render, 120);
  };

  return {
    render, inspect,
    renderChat: () => keepFocus(renderChat),
    /** Draw the row a link points to: tables on demand, cards beyond the first page, models behind a filter. */
    reveal(anchor) {
      if (!state.boot) return;
      const wanted = anchor === "reasoning" ? "matrix" : anchor === "pricing" ? "pricing" : anchor.startsWith("reasoning.") ? "cards" : null;
      if (!wanted) return;
      const item = wanted === "cards" && allModels().find(entry => anchorOf(entry) === anchor);
      if (wanted === "cards" && !item) return;
      if (view === wanted && (!item || document.querySelector('[data-setting-id="models.' + CSS.escape(anchor) + '"]'))) return;
      view = wanted;
      filter = "all";
      $("model-filter-search").value = "";
      if (item) expanded.add(item.profile.id);
      render();
    },
    entities: () => allModels().map(item => ({ title: item.name, section: "Models · " + item.profile.label, terms: item.id + " reasoning model",
      tags: ["model", "global", ...(item.enabled ? [] : ["disabled"])], run: () => navigate("models", anchorOf(item)) })),
  };
}

// ---- Catalog -------------------------------------------------------------------
const entryKind = { theme: "Theme", model: "Model", mcp: "MCP server", plugin: "Plugin", skill: "Skill" };

/**
 * One local catalog in every [data-catalog-host]. The index ships with the app,
 * so opening it needs no network. A host that names a kind is a plain list of
 * what is not set up yet; models appear only there, beside their providers. `install` and `manage` hold the next step for
 * each kind and return the sentence that reports it.
 */
export function mountCatalog({ modelFamilyLogo, hosts, el, button, icon, statePanel, request, native, install, manage, sources }) {
  let data = null, phase = "idle", failure = "", generation = 0, wanted = "";
  const working = new Set();
  const results = new Map();
  const keyOf = entry => entry.kind + "." + entry.id;
  const kindIcon = { theme: "interface", model: "models", mcp: "mcp", plugin: "plugin", skill: "skills" };

  const views = [...hosts].map((host, index) => {
    // Setting IDs are unique, so only the Settings page carries them.
    const addressed = Boolean(host.closest('[data-settings-panel="catalog"]'));
    const prefix = "catalog-" + index;
    if (host.dataset.catalogHost) {
      const panel = el("div", undefined, "catalog-list");
      host.replaceChildren(panel);
      return { kind: host.dataset.catalogHost, query: "", fixed: true, panel };
    }
    const view = { kind: "all", query: "", addressed };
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
    const available = sources?.().filter(Boolean) ?? [];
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
      const items = [...tabs.children];
      const at = items.indexOf(document.activeElement);
      const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: items.length - 1 }[event.key];
      if (to === undefined || at < 0) return;
      event.preventDefault();
      items[(to + items.length) % items.length].click();
      tabs.querySelector('[aria-selected="true"]').focus();
    };
    return view;
  });

  function matches(entry, view) {
    if (view.fixed) return entry.kind === view.kind && !entry.installed;
    if (entry.kind === "model" || (view.kind !== "all" && entry.kind !== view.kind)) return false;
    const text = [entry.name, entry.id, entry.description, entry.author, entryKind[entry.kind], ...(entry.tags ?? [])].filter(Boolean).join(" ").toLowerCase();
    return view.query.toLowerCase().split(/\s+/).every(word => text.includes(word));
  }

  function card(entry, view) {
    const key = keyOf(entry);
    const node = el("article", undefined, "catalog-item");
    node.dataset.catalogEntry = key;
    if (view.addressed) node.dataset.settingId = "catalog." + key;
    const tile = el("span", entry.icon || entry.name.slice(0, 2).toUpperCase(), "catalog-monogram");
    tile.ariaHidden = "true";
    tile.dataset.kind = entry.kind;
    if (entry.kind === "model") tile.replaceChildren(icon(modelFamilyLogo(entry.model?.modelId || entry.id, entry.name)));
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
    const label = entry.installed ? { theme: "Use theme", mcp: "Manage", plugin: "Manage", skill: "Manage" }[entry.kind]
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

  async function run(entry) {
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
      results.set(key, { state: "done", text: await install[entry.kind](entry, response) });
    } catch (error) {
      results.set(key, { state: "failed", text: entry.installed ? "Installed, but the app could not refresh. " + error.message : "Not installed. " + error.message });
    } finally {
      working.delete(key);
      renderAll();
    }
    await load();
  }

  function renderFixed({ panel, ...view }) {
    const focused = panel.contains(document.activeElement) && document.activeElement.dataset.catalogAction;
    const shown = data?.entries.filter(entry => matches(entry, view)) ?? [];
    panel.ariaBusy = String(phase === "loading");
    panel.replaceChildren(...(phase === "failed" ? [statePanel("error", "Could not load the suggestions", failure, "Retry", () => void load())]
      : phase === "missing" ? [el("p", "This version of the app has no suggestions. Use Add provider instead.", "muted")]
      : !data ? [statePanel("loading", "Loading suggestions…", "")]
      : shown.length ? shown.map(entry => card(entry, view))
      : [el("p", "Every suggested model is set up.", "muted")]));
    if (focused) panel.querySelector('[data-catalog-action="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
  }

  function render(view) {
    if (view.fixed) return renderFixed(view);
    const { tabs, panel, count, prefix } = view;
    const tabFocused = tabs.contains(document.activeElement);
    const focused = panel.contains(document.activeElement) && document.activeElement.dataset.catalogAction;
    const categories = [{ id: "all", name: "All" }, ...(data?.categories ?? Object.entries(entryKind).map(([id, name]) => ({ id, name: name + "s" }))).filter(({ id }) => id !== "model")];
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
    const selected = tabs.querySelector('[aria-selected="true"]');
    panel.setAttribute("aria-labelledby", selected.id);
    if (tabFocused) selected.focus();
    view.search.disabled = !data;
    panel.ariaBusy = String(phase === "loading");
    const shown = data?.entries.filter(entry => matches(entry, view)) ?? [];
    count.textContent = data ? shown.length + (shown.length === 1 ? " entry" : " entries") : "";
    const name = categories.find(({ id }) => id === view.kind).name;
    const reset = () => { view.kind = "all"; view.query = view.search.value = ""; render(view); view.search.focus(); };
    panel.replaceChildren(...(!data && phase !== "failed" && phase !== "missing" ? [statePanel("loading", "Loading the catalog…", "")]
      : phase === "missing" ? [statePanel("empty", "The catalog is not available", "This version of the app has no local catalog. The sources below still work.")]
      : phase === "failed" ? [statePanel("error", "Could not load the catalog", failure, "Retry", () => void load())]
      : shown.length ? shown.map(entry => card(entry, view))
      : view.query.trim() ? [statePanel("empty", "No match for “" + view.query.trim() + "”", "Try a name, author or tag" + (view.kind === "all" ? "." : ", or search every section."), "Show everything", reset)]
      : [statePanel("empty", "No " + name.toLowerCase() + " in the catalog", "Another section may have what you need.", "Show everything", reset)]));
    if (focused) panel.querySelector('[data-catalog-action="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
  }
  const renderAll = () => views.forEach(render);

  async function load() {
    const own = ++generation;
    phase = "loading";
    if (!data) renderAll();
    try {
      const next = await request("/api/catalog");
      if (own !== generation) return;
      data = next;
      phase = "ready";
    } catch (error) {
      if (own !== generation) return;
      phase = error.status === 404 ? "missing" : "failed";
      failure = error.message;
    }
    renderAll();
    if (wanted && data) focusEntry();
  }

  function focusEntry() {
    const view = views.find(({ addressed }) => addressed);
    const node = view.panel.querySelector('[data-catalog-entry="' + CSS.escape(wanted) + '"]');
    wanted = "";
    if (!node || node.closest("[hidden]")) return;
    node.querySelector("[data-catalog-action]").focus({ preventScroll: true });
    node.scrollIntoView({ block: "center" });
  }

  renderAll();
  return {
    /** Read the installed state again whenever a catalog is shown. */
    open() { void load(); },
    reveal(anchor) {
      if (!/^(theme|mcp|plugin|skill)\.[a-z0-9-]+$/.test(anchor)) return;
      const view = views.find(({ addressed }) => addressed);
      view.kind = "all";
      view.query = view.search.value = "";
      if (!data) wanted = anchor;
      render(view);
    },
    entities: open => (data?.entries ?? []).filter(entry => entry.kind !== "model" || !entry.installed).map(entry => ({ title: entry.name,
      section: entry.kind === "model" ? "Models · Quick setup" : "Catalog · " + entryKind[entry.kind],
      terms: "catalog install " + (entry.tags ?? []).join(" "), tags: [entry.kind], run: () => open(entry.kind, keyOf(entry)) })),
  };
}
