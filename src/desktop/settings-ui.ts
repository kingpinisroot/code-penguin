import { defaults } from "./settings-models-ui.js";
import type { ButtonFn, DomQuery, ElementText, ElFn, IconFn, Notice } from "./renderer-types.js";
export { mountModelAtelier } from "./settings-models-ui.js";
export { mountCatalog } from "./settings-catalog-ui.js";

/** One settings page: its group in the rail and the words that find it. */
interface SettingsPage { group: string; terms: string }
/** What a form reports to the rail. The rail shows the worst one. */
type SaveState = "saved" | "dirty" | "pending" | "saving" | "failed";
interface SaveTracker {
  /** Section key of the page that holds the form. Absent for an ID without an element. */
  page?: string;
  value: string;
  retry?: () => unknown;
  message?: string;
}
type Timer = ReturnType<typeof setTimeout> | number;
type FormField = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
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

/** Something searchable that is not a setting itself, such as a model or an MCP server. */
export interface SettingsEntity {
  title: string;
  section: string;
  terms?: string;
  /** Filters without the "@" that keep this entry. */
  tags: Array<string | undefined>;
  run(): void;
}

/** A card of the overview. It opens the page `key` unless it has its own action. */
export interface SettingsSummaryCard {
  key: string;
  symbol: string;
  status?: "ready" | "attention" | null;
  title: string;
  value: ElementText;
  note?: string;
  run?(): void;
}

export interface SettingsAttentionItem {
  key: string;
  title: string;
  note: string;
  run(): void;
}

export interface AutosaveOptions {
  /** Whether changes are saved now. The desktop window decides by default. */
  enabled?(): boolean;
}

export interface ManualFormOptions {
  read?(): string;
  restore(): void;
  save(): Promise<unknown>;
}

export interface SettingsDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  notice: Notice;
  /** Opens a `.view` section by its ID. */
  show(view: string): void;
  /** Goes to a page, and to one of its settings or subsections. Former names resolve too. */
  navigate(section: string, anchor?: string): void;
  onNavigate?(push: boolean, restoring: boolean): void;
  copy(text: string): Promise<void>;
  entities(): SettingsEntity[];
  facts(): { summary: SettingsSummaryCard[]; attention: SettingsAttentionItem[] };
  /** "config" when a configuration file sets the value. */
  origin(id: string): string | undefined;
  /** Whether this window can save preferences. */
  native(): boolean;
  /** The color palette has no single control to reset. */
  resets: { palette(): void; paletteChanged(): boolean };
  /** Draws rows that only exist on demand before a link looks for them. */
  reveal(section: string, anchor: string): void;
}

// Settings shell: page registry, deep links, search, provenance and save state.
// Section keys are public: links, the command palette and the server's settings
// search use them. Renamed pages keep their former names as aliases.
const pages: Record<string, SettingsPage> = {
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
const aliases: Record<string, string> = {
  general: "interface", appearance: "interface", theme: "interface", chat: "chat-input", composer: "chat-input",
  dictation: "voice", microphone: "voice", speech: "voice",
  keyboard: "shortcuts", keymap: "shortcuts", providers: "models", reasoning: "models", behavior: "agent",
  prompts: "prompt", instructions: "prompt", mcp: "integrations", skills: "integrations", hooks: "integrations",
  plugins: "integrations", extensions: "integrations", project: "workspace", trust: "workspace",
  sources: "memory", permissions: "security", sandbox: "security", system: "advanced",
};
const sectionKey = (value: string) => Object.hasOwn(pages, value) ? value : Object.hasOwn(aliases, value) ? aliases[value] : null;

const scopes: Record<string, [label: string, description: string]> = {
  global: ["Global", "Saved in your profile. Applies to every project on this computer."],
  project: ["Project", "Saved for the selected project only."],
  chat: ["This chat", "Saved with the current chat. Overrides the global default."],
  device: ["Device", "Saved in this window’s local storage. It is not part of your profile."],
};
const filterInfo: Array<[token: string, description: string]> = [
  ["@modified", "Changed from the default"], ["@global", "Applies to every project"], ["@project", "Applies to one project"],
  ["@chat", "Applies to one chat"], ["@device", "Applies to this device"], ["@needs-attention", "Needs an action from you"],
  ["@advanced", "Advanced and diagnostics"], ["@theme", "Theme and colors"], ["@model", "Models and providers"],
  ["@mcp", "MCP servers"], ["@skill", "Skills"], ["@plugin", "Plugins"],
];
const recentsKey = "penguin.settingsRecents";

export function mountSettings({ $, show, button, el, icon, onNavigate, navigate, copy, notice, entities, facts, origin, native, resets, reveal }: SettingsDeps) {
  const layout = document.querySelector<HTMLElement>(".settings-layout")!;
  const nav = $("settings-categories");
  const items = [...nav.querySelectorAll<HTMLElement>("[data-settings]")];
  const panels = [...document.querySelectorAll<HTMLElement>("[data-settings-panel]")];
  const search = $<HTMLInputElement>("settings-search");
  const results = $("settings-results");
  const detail = document.querySelector<HTMLElement>(".settings-detail")!;
  const anchors = $("settings-anchors");
  const popover = $("setting-popover");
  const panelFor = (key: string) => panels.find(panel => panel.dataset.settingsPanel === key);
  const itemFor = (key: string) => items.find(item => item.dataset.settings === key);
  const label = (key: string) => itemFor(key)?.textContent.trim() ?? key;
  const current = () => items.find(item => item.hasAttribute("aria-current"))?.dataset.settings ?? "overview";

  // ---- Pages -------------------------------------------------------------
  function subsections(panel: HTMLElement) {
    return [...panel.querySelectorAll<HTMLElement>("[data-subsection]")].filter(section => !section.hidden);
  }

  const spy = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const chip = anchors.querySelector<HTMLElement>('[data-anchor="' + CSS.escape((entry.target as HTMLElement).dataset.subsection!) + '"]');
      if (chip) chip.dataset.visible = String(entry.isIntersecting);
    }
    const first = anchors.querySelector('[aria-current][data-visible="true"]') ??
      anchors.querySelector('[data-visible="true"]');
    for (const chip of anchors.children) {
      if (chip === first) chip.setAttribute("aria-current", "location");
      else chip.removeAttribute("aria-current");
    }
  }, { root: detail, rootMargin: "-56px 0px 0px 0px" });

  function renderAnchors(panel: HTMLElement) {
    spy.disconnect();
    const sections = subsections(panel);
    anchors.hidden = sections.length < 2;
    anchors.replaceChildren(...sections.map(section => {
      const chip = button(section.dataset.label, () => {
        navigate(panel.dataset.settingsPanel!, section.dataset.subsection);
      }, "anchor-chip");
      chip.dataset.anchor = section.dataset.subsection;
      spy.observe(section);
      return chip;
    }));
  }

  function select(key: string, restoring = false) {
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
    const item = (event.target as Element).closest<HTMLElement>("[data-settings]");
    if (item) navigate(item.dataset.settings!);
  };
  nav.onkeydown = event => {
    const step = ({ ArrowDown: 1, ArrowUp: -1 } as Record<string, number | undefined>)[event.key];
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (!step || index < 0) return;
    event.preventDefault();
    items[(index + step + items.length) % items.length].focus();
  };
  $("settings-back").onclick = () => {
    layout.dataset.page = "list";
    itemFor(current())?.focus();
  };
  for (const link of detail.querySelectorAll<HTMLElement>("[data-open-view]")) {
    link.onclick = () => {
      const view = link.dataset.openView!;
      show(view);
      const heading = $(view + "-title");
      heading.tabIndex = -1;
      heading.focus();
    };
  }

  // ---- Scope highlighting -------------------------------------------------
  const scopeOf = (node: HTMLElement) => {
    const own = node.dataset.scope && Object.hasOwn(scopes, node.dataset.scope) ? node.dataset.scope : null;
    return own ?? node.closest<HTMLElement>("[data-scope-strip]")?.dataset.scopeStrip ??
      node.closest(".section-block")?.querySelector<HTMLElement>("[data-scope-chip]")?.dataset.scopeChip ?? null;
  };
  let scopeChoice = "all";
  function renderScopes(panel: HTMLElement) {
    const host = $("settings-scope-filter");
    const blocks = [...panel.querySelectorAll<HTMLElement>(".section-block, [data-scope-strip]")].filter(block => !block.hidden);
    const present = [...new Set(blocks.map(scopeOf).filter(Boolean) as string[])];
    const choices: Array<[value: string, text: string]> = [...(present.length > 1 ? present.map((key): [string, string] => [key, scopes[key][0]]) : []),
      ...(panel.querySelector("[data-modified]") ? [["modified", "Changed"] as [string, string]] : [])];
    host.hidden = !choices.length;
    const apply = (value: string) => {
      scopeChoice = value;
      for (const chip of host.children as HTMLCollectionOf<HTMLElement>) chip.setAttribute("aria-pressed", String(chip.dataset.scopeFilter === value));
      for (const block of blocks) {
        block.classList.toggle("scope-dimmed", value === "modified" ? !block.querySelector("[data-modified]")
          : value !== "all" && scopeOf(block) !== value);
      }
    };
    const focused = host.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.scopeFilter : undefined;
    host.replaceChildren(...(choices.length ? [["all", "All"] as [string, string], ...choices] : []).map(([value, text]) => {
      const chip = button(text, () => apply(value), "filter-chip");
      chip.dataset.scopeFilter = value;
      return chip;
    }));
    apply(choices.some(([value]) => value === scopeChoice) ? scopeChoice : "all");
    // This row is redrawn after every save. Keep the keyboard position, also when the focused chip is gone.
    if (focused) {
      (host.querySelector<HTMLElement>('[data-scope-filter="' + focused + '"]') ?? host.querySelector<HTMLElement>('[aria-pressed="true"]') ?? $<HTMLElement>("settings-page-title"))
        .focus({ preventScroll: true });
    }
  }

  // ---- Setting IDs ---------------------------------------------------------
  const settingNodes = () => [...detail.querySelectorAll<HTMLElement>("[data-setting-id]")];
  // "section.anchor" wins. Anchors that moved to another page still resolve by
  // their last part, so every link from an earlier version keeps working.
  function settingNode(section: string, anchor: string): HTMLElement | null {
    const wanted = anchor.replaceAll("/", ".");
    // Model rows are drawn on demand.
    reveal(section, wanted);
    const nodes = settingNodes();
    const panel = panelFor(section);
    return nodes.find(node => node.dataset.settingId === section + "." + wanted) ??
      nodes.find(node => node.dataset.settingId!.endsWith("." + wanted)) ??
      (panel && subsections(panel).find(node => node.dataset.subsection === wanted)) ?? null;
  }

  const focusable = 'input, select, textarea, [tabindex="-1"], summary, button:not(.setting-menu, .scope)';
  function controlOf(node: HTMLElement): HTMLElement {
    if (node.matches("input, select, textarea, button")) return node;
    return node.querySelector<HTMLElement>("[data-setting-focus]") ?? node.querySelector<HTMLElement>('input[type="radio"]:checked') ??
      node.querySelector<HTMLElement>("input, select, textarea") ?? node.querySelector<HTMLElement>(focusable) ?? node;
  }

  function flash(node: Element) {
    for (const previous of detail.querySelectorAll(".setting-target")) previous.classList.remove("setting-target");
    node.classList.add("setting-target");
    setTimeout(() => node.classList.remove("setting-target"), 1600);
  }

  function focusControl(control: HTMLElement) {
    for (let disclosure = control.closest("details"); disclosure; disclosure = disclosure.parentElement!.closest("details")) disclosure.open = true;
    // Prompt fields depend on the selected mode. Never change it during search.
    if (control.closest("#prompt-settings [hidden]")) control = ($<HTMLFormElement>("prompt-settings").elements as HTMLFormControlsCollection & { promptMode: HTMLElement }).promptMode;
    if (control.matches(":disabled")) {
      control = control.closest<HTMLElement>("label, .setting, .section-block, .settings-links") ?? control.parentElement!;
      control.tabIndex = -1;
    }
    if (!control.matches("a[href], input, select, textarea, button, summary, [tabindex]")) control.tabIndex = -1;
    control.focus({ preventScroll: true });
    (control.closest("[data-setting-id], label") ?? control).scrollIntoView({ block: "center" });
    flash(control.closest(".setting, [data-setting-id]") ?? control);
  }

  function open(section: string, anchor?: string, restoring = false) {
    const key = sectionKey(section);
    if (!key) return;
    const node = anchor ? settingNode(key, anchor) : null;
    const home = node?.closest<HTMLElement>("[data-settings-panel]")?.dataset.settingsPanel ?? key;
    select(home, restoring);
    if (!node) return home;
    if (node.dataset.subsection === anchor) {
      anchors.querySelector('[data-anchor="' + CSS.escape(anchor!) + '"]')?.setAttribute("aria-current", "location");
      const heading = node.querySelector<HTMLElement>("h2, summary") ?? node;
      if (heading.localName !== "summary") heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      node.scrollIntoView({ block: "start" });
    } else focusControl(controlOf(node));
    return home;
  }

  // ---- Values, defaults and provenance --------------------------------------
  function valueOf(node: HTMLElement): string | boolean | undefined {
    const radio = node.querySelector('input[type="radio"]');
    if (radio) return node.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value ?? "";
    const control = node.querySelector<FormField>("input:not(.setting-menu), select, textarea");
    return !control ? undefined : control.type === "checkbox" ? (control as HTMLInputElement).checked : control.value;
  }
  function nameOf(node: HTMLElement) {
    const legend = node.querySelector("legend");
    const own = node.querySelector("label");
    return (legend?.textContent || (own && text(own)) || own?.textContent || node.dataset.label ||
      node.querySelector("h2, summary") && text(node.querySelector("h2, summary")!) || node.dataset.settingId!).trim();
  }
  const changed = (node: HTMLElement) => {
    const id = node.dataset.settingId!;
    if (id === "interface.palette") return Boolean(resets.paletteChanged());
    return Object.hasOwn(defaults, id) && valueOf(node) !== undefined && valueOf(node) !== (defaults as Record<string, string | boolean>)[id];
  };
  function refreshModified() {
    for (const node of detail.querySelectorAll<HTMLElement>(".setting[data-setting-id]")) {
      node.toggleAttribute("data-modified", changed(node));
    }
  }
  function reset(node: HTMLElement) {
    const id = node.dataset.settingId!;
    if (id === "interface.palette") return resets.palette();
    const value = (defaults as Record<string, string | boolean>)[id];
    const control = node.querySelector('input[type="radio"]')
      ? node.querySelector<HTMLInputElement>('input[type="radio"][value="' + CSS.escape(value as string) + '"]')
      : node.querySelector<FormField>("input, select, textarea");
    if (!control) return;
    if (typeof value === "boolean") (control as HTMLInputElement).checked = value;
    else if (control.type === "radio") (control as HTMLInputElement).checked = true;
    else control.value = value;
    for (const type of ["input", "change"]) control.dispatchEvent(new Event(type, { bubbles: true }));
    refreshModified();
  }

  const linkFor = (id: string) => {
    const [section, ...rest] = id.split(".");
    return "#settings/" + section + "/" + rest.map(encodeURIComponent).join("/");
  };
  async function copied(value: string, message: string) {
    try { await copy(value); notice(message, "success"); }
    catch { notice("Could not copy. Select the text to copy it manually.", "warning"); }
  }

  let popoverOwner: HTMLElement | undefined;
  function openPopover(owner: HTMLElement, title: string, children: Node[]) {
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
    (popover.querySelector<HTMLElement>("button:enabled") ?? popover).focus({ preventScroll: true });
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
  const action = (text: string, symbol: string, run: () => unknown) => {
    const item = button(text, () => { popover.hidePopover(); run(); }, "popover-action");
    item.prepend(icon(symbol));
    return item;
  };
  const linkActions = (id: string) => [
    action("Copy link", "copy", () => void copied(linkFor(id), "Link copied.")),
    action("Copy setting ID", "copy", () => void copied(id, "Setting ID copied.")),
  ];

  function settingMenu(node: HTMLElement, owner: HTMLElement) {
    const id = node.dataset.settingId!;
    const children: HTMLElement[] = [el("strong", nameOf(node)), el("code", id)];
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

  function sourceText(node: HTMLElement) {
    const source = origin(node.dataset.settingId!);
    if (source === "config") return "Set by penguin.json or the user configuration file.";
    if (!changed(node)) return "Built-in default.";
    return ({ project: "Changed for this project.", device: "Changed on this device.", chat: "Changed for this chat." } as Record<string, string | undefined>)[scopeOf(node)!] ?? "Changed in your profile.";
  }

  // Say where values come from only as far as the app can know it.
  function provenance(owner: HTMLElement) {
    const key = owner.dataset.scopeChip!;
    const block = owner.closest<HTMLElement>(".section-block")!;
    const [title, description] = scopes[key];
    const chain = el("ol", undefined, "provenance-chain");
    const steps = ["Built-in default", ...(key === "device" ? ["This device"]
      : ["Configuration file", "Your profile", ...(key === "project" ? ["This project"] : []),
        ...(block.querySelector("[data-scope-strip]") || ["models", "security"].includes(block.closest<HTMLElement>("[data-settings-panel]")!.dataset.settingsPanel!) ? ["This chat"] : [])])];
    chain.append(...steps.map(step => el("li", step)));
    const rows = el("dl", undefined, "provenance-values");
    for (const node of block.querySelectorAll<HTMLElement>(".setting[data-setting-id]")) {
      if (!Object.hasOwn(defaults, node.dataset.settingId!)) continue;
      rows.append(el("dt", nameOf(node)), el("dd", sourceText(node)));
    }
    const id = block.dataset.settingId ?? block.closest<HTMLElement>("[data-settings-panel]")!.dataset.settingsPanel + "." + block.dataset.subsection;
    openPopover(owner, title + " scope", [el("strong", title + " scope"), el("p", description, "muted"), chain,
      el("small", "Later entries override earlier ones.", "muted"), ...(rows.childElementCount ? [rows] : []), ...linkActions(id)]);
  }

  for (const node of detail.querySelectorAll<HTMLElement>(".setting[data-setting-id]")) {
    const menu: HTMLButtonElement = button("", () => settingMenu(node, menu), "icon setting-menu");
    menu.append(icon("kebab"));
    menu.ariaLabel = menu.title = "Options for " + nameOf(node);
    menu.setAttribute("aria-haspopup", "dialog");
    node.append(menu);
  }
  detail.addEventListener("click", event => {
    const chip = (event.target as Element).closest<HTMLElement>("[data-scope-chip]");
    if (chip) provenance(chip);
  });
  for (const chip of detail.querySelectorAll<HTMLElement>("[data-scope-chip]")) {
    chip.setAttribute("aria-haspopup", "dialog");
    chip.title = scopes[chip.dataset.scopeChip!][1];
  }
  for (const type of ["input", "change"]) detail.addEventListener(type, () => refreshModified());

  // ---- Save state -----------------------------------------------------------
  // Every form reports here. The rail shows the worst state, and page dots show
  // where unsaved work is. Drafts survive page changes because hidden panels
  // keep their fields, so only leaving the window needs a guard.
  const trackers = new Map<string, SaveTracker>();
  function setState(id: string, value: string, retry?: () => unknown, message?: string) {
    const tracker = trackers.get(id) ?? { page: $<HTMLElement | null>(id)?.closest<HTMLElement>("[data-settings-panel]")?.dataset.settingsPanel } as SaveTracker;
    Object.assign(tracker, { value, retry, message });
    trackers.set(id, tracker);
    renderSaveState();
  }
  const inState = (...values: SaveState[]) => [...trackers.values()].filter(({ value }) => (values as string[]).includes(value));
  function renderSaveState() {
    const host = $("settings-save-state");
    const [copyNode, control] = host.children as HTMLCollectionOf<HTMLElement>;
    const failed = inState("failed"), saving = inState("saving", "pending"), dirty = inState("dirty");
    host.dataset.state = failed.length ? "failed" : saving.length ? "saving" : dirty.length ? "dirty" : "saved";
    const message = failed.length ? "Couldn’t save" : saving.length ? "Saving…"
      : dirty.length ? "Unsaved changes" : "All changes saved";
    if (copyNode.textContent !== message) copyNode.textContent = message;
    control.hidden = !failed.length && !dirty.length;
    control.textContent = failed.length ? "Retry" : "Show";
    control.onclick = () => failed.length ? failed[0].retry?.() : navigate(dirty[0].page!);
    for (const item of items) {
      const dot = item.querySelector<HTMLElement>(".nav-dot")!;
      const own = [...trackers.values()].filter(({ page }) => page === item.dataset.settings).map(({ value }) => value);
      const state = own.includes("failed") ? "failed" : own.includes("dirty") ? "dirty" : "";
      dot.hidden = !state;
      dot.dataset.state = state;
      dot.ariaLabel = state === "failed" ? "Not saved" : state ? "Unsaved changes" : "";
    }
  }
  const hint = (form: HTMLElement, message: string, state = "") => {
    const node = form.querySelector<HTMLElement>("[data-save-status]");
    if (!node) return;
    node.textContent = message;
    node.dataset.state = state;
  };

  /** Save a form shortly after each change. Writes are serialized; edits made meanwhile go into the next one. */
  const flushers = new Set<() => void>();
  function autosave(id: string, save: (explicit: boolean) => Promise<unknown>, { enabled = native }: AutosaveOptions = {}) {
    const form = $<HTMLFormElement>(id);
    const initialHint = form.querySelector("[data-save-status]")?.textContent ?? "";
    let timer: Timer = 0, running: Promise<void> | null = null, queued = false;
    const stop = () => { clearTimeout(timer); timer = 0; };
    async function flush(explicit = false): Promise<void> {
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
          hint(form, "Not saved. " + (error as Error).message, "failed");
          if (explicit) notice((error as Error).message);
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

  const snapshot = (form: HTMLFormElement) => JSON.stringify(([...form.elements] as FormField[]).filter(field => field.name)
    .map(field => [field.name, field.type === "checkbox" ? (field as HTMLInputElement).checked : field.value]));

  /** A form with explicit Save and Discard. `read` returns its current value, `restore` puts the saved one back. */
  function manual(id: string, { read = () => snapshot($<HTMLFormElement>(id)), restore, save }: ManualFormOptions) {
    const form = $<HTMLFormElement>(id);
    const discard = form.querySelector<HTMLButtonElement>("[data-discard]")!;
    // `saving` identifies the running save. Rebasing (another project, a reset) detaches it from the form.
    let baseline = read(), saving: object | null = null, running: Promise<void> = Promise.resolve();
    const track = (own: object | null) => { saving = own; discard.disabled = Boolean(own); };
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
    const store = async (own: object) => {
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
        if (saving !== own) return notice((error as Error).message);
        track(null);
        setState(id, "failed", submit);
        hint(form, "Not saved. " + (error as Error).message, "failed");
        notice((error as Error).message);
      }
    };
    for (const type of ["input", "change"]) form.addEventListener(type, sync);
    form.onsubmit = event => { event.preventDefault(); void submit(); };
    discard.onclick = () => { restore(); rebase(); form.querySelector<HTMLElement>("input, select, textarea, button")?.focus(); };
    return { sync, rebase, submit, dirty: () => read() !== baseline, settled: () => running };
  }

  const busyStates: Array<string | undefined> = ["dirty", "pending", "saving", "failed"];
  const locked = (id: string) => busyStates.includes(trackers.get(id)?.value);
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
  function danger(title: string, description: string, confirm: string, run: () => Promise<string | undefined>, { word }: { word?: string } = {}) {
    const row = el("div", undefined, "danger-row");
    const copyNode = el("div");
    copyNode.append(el("strong", title), el("p", description, "muted"));
    const controls = el("div", undefined, "row-actions");
    const status = el("p", "", "save-hint");
    status.setAttribute("role", "status");
    let timer: Timer | undefined;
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
        catch (error) { status.textContent = (error as Error).message; }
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
  function text(node: Node) {
    return [...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE)
      .map(child => child.textContent!.trim()).join(" ").trim();
  }

  function recents(): string[] {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(recentsKey) ?? "[]");
      return Array.isArray(saved) ? saved.filter(item => typeof item === "string" && /^[a-z-]+(\.[a-z0-9-]+)*$/.test(item)).slice(0, 5) : [];
    } catch { return []; }
  }
  // Store destinations only. Search text may contain anything the user typed.
  function remember(id: string) {
    try { localStorage.setItem(recentsKey, JSON.stringify([id, ...recents().filter(item => item !== id)].slice(0, 5))); } catch { /* Private window. */ }
  }

  // Skip generated rows here; entities() supplies models, servers and skills.
  const generated = "#model-hero, #model-chat-strip, #atelier-toolbar, #reasoning-matrix, #pricing-table, #fallback-list, #fallback-picker, .model-card, .refresh-diff, #settings-overview, #theme-grid, #theme-stage-facts, #role-meters, [data-catalog-host]";
  function controlHits(filters: string[]) {
    const hits: SearchHit[] = [];
    for (const panel of panels) {
      const key = panel.dataset.settingsPanel!;
      const controls = panel.querySelectorAll<SearchControl>("input, select, textarea, summary, button:not([type=submit]), [data-search]");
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
        const setting = control.closest<HTMLElement>("[data-setting-id]");
        const tags = [scopeOf(control), setting?.hasAttribute("data-modified") && "modified",
          (key === "advanced" || control.closest("[data-subsection=diagnostics], #appearance-advanced, [data-setting-id='prompt.workflow-instructions']")) && "advanced",
          setting?.dataset.settingId!.match(/^interface\.(?!density)/) && "theme", key === "models" && "model"];
        if (!filters.every(filter => tags.includes(filter))) continue;
        hits.push({ title, name, section: label(key) + (provider ? " · " + provider : ""), weight: 1,
          terms: [key, pages[key].terms, title, heading && text(heading), control.name, control.id, provider].filter(Boolean).join(" "),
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
    if (event.key === "Escape") { search.value = ""; find(); }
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

  // ---- Overview ---------------------------------------------------------------
  function renderOverview() {
    const { summary, attention } = facts();
    const blocks: HTMLElement[] = [];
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
    const section = (kind: "attention" | "recent" | "modified", title: string, rows: HTMLElement[]) => {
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
    const modified = [...detail.querySelectorAll<HTMLElement>(".setting[data-modified]")];
    const row = (node: HTMLElement, kind: string) => {
      const id = node.dataset.settingId!;
      const key = id.slice(0, id.indexOf("."));
      const link = button("", () => navigate(key, id.slice(key.length + 1)));
      link.dataset.focusKey = kind + ":" + id;
      link.append(el("span", nameOf(node)), el("small", label(key)), icon("right"));
      return link;
    };
    const visited = recents().map(id => settingNodes().find(node => node.dataset.settingId === id)).filter(Boolean) as HTMLElement[];
    if (visited.length) blocks.push(section("recent", "Recently opened", visited.map(node => row(node, "recent"))));
    if (modified.length) blocks.push(section("modified", "Changed from default", modified.map(node => row(node, "modified"))));
    const host = $("settings-overview");
    const focused = host.contains(document.activeElement) && (document.activeElement as HTMLElement).dataset.focusKey;
    host.replaceChildren(...blocks);
    if (focused) {
      const target = host.querySelector<HTMLElement>('[data-focus-key="' + CSS.escape(focused) + '"]');
      (target ?? $<HTMLElement>("settings-page-title")).focus({ preventScroll: true });
    }
  }

  /** Where a link leads today: controls that moved to another page are named by that page. */
  function resolve(section: string, anchor?: string) {
    const key = sectionKey(section);
    const node = key && anchor ? settingNode(key, anchor) : null;
    if (!node) return { section: key ?? section, anchor };
    return { section: node.closest<HTMLElement>("[data-settings-panel]")!.dataset.settingsPanel!, anchor };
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
      renderScopes(panelFor(current())!);
    },
    dirty: (id: string) => trackers.get(id)?.value === "dirty" || trackers.get(id)?.value === "failed",
    select(key: string, anchor?: string, { restoring = false }: { restoring?: boolean } = {}) {
      search.value = "";
      find();
      return open(key, anchor, restoring);
    },
  };
}
