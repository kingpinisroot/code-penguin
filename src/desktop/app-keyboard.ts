import { $, button, el, trackDisclosure } from "./app-dom.js";
import { ariaShortcut, keymap, matchesKey, shortcut } from "./commands.js";
import type { AppContext } from "./app-types.js";
import type { CommandKey, KeyBinding } from "./commands.js";
import type { mountComposerPalettes } from "./composer-palettes-ui.js";
import type { CommandItem, ShortcutBindings } from "./renderer-types.js";

// Shortcuts and their settings, the state of the slash and mention menus, and the keys of the
// window and the composer.

type KeymapEntries = Array<[key: CommandKey, spec: KeyBinding]>;
type PaletteDeps = Parameters<typeof mountComposerPalettes>[0];

const defaultKeys = Object.fromEntries(Object.entries(keymap).map(([key, spec]) => [key, spec[0]])) as Record<CommandKey, string>;
const fixedKeys = new Set<string>(["send", "newline", "older", "newer", "escape"]);

type KeyboardDeps = Pick<AppContext,
  "state" | "request" | "notice" | "modal" | "chatFind" | "activeProject" | "permissionSave" | "settings" | "models" | "chat" | "composer" |
  "sidebar" | "runtimePicker" | "permissions" | "approvals" | "settingsRail" | "hub" | "palettes" | "dictation" | "openCommandPalette" | "workbench">;

export function mountAppKeyboard(deps: KeyboardDeps) {
  const { state, request, notice, modal, chatFind, activeProject } = deps;

  // ---- Shortcuts ------------------------------------------------------------------

  function shortcutLists() {
    const list = el("div", undefined, "shortcut-list");
    const chatList = el("div", undefined, "shortcut-list");
    const composerList = el("div", undefined, "shortcut-list composer-shortcuts");
    const composerKeys = ["history", "cycle", "older", "newer", "dictate", "stash", "interrupt"];
    for (const [key, [, label]] of Object.entries(keymap) as KeymapEntries) {
      if (key === "send" && !state.boot?.defaults.enterToSend) continue;
      const text = key === "alternate" && !state.boot?.defaults.enterToSend ? keymap.send[1] : label;
      (["detail", "find"].includes(key) ? chatList : composerKeys.includes(key) ? composerList : list).append(el("kbd", shortcut(key)), el("span", text));
    }
    return [list, el("strong", "In chat"), chatList, el("strong", "In the composer"), composerList];
  }

  function showShortcuts() {
    modal("Keyboard shortcuts", "Done", () => {}, shortcutLists(), "Run shortcuts depend on the active runtime and chat settings.");
    $("cancel").hidden = true;
  }

  function refreshShortcutHints() {
    for (const [key, [, label, id]] of Object.entries(keymap) as KeymapEntries) {
      if (!id) continue;
      const control = $(id);
      control.setAttribute("aria-keyshortcuts", ariaShortcut(key));
      control.title = (key === "escape" ? control.ariaLabel : label) + " (" + shortcut(key) + ")";
      const hint = control.querySelector("kbd") ?? control.closest(".chat-search")?.querySelector("kbd");
      if (hint) hint.textContent = shortcut(key);
    }
    const commit = document.querySelector<HTMLElement>(".wb-git-actions .primary");
    if (commit) {
      commit.title = keymap.commit[1] + " (" + shortcut("commit") + ")";
      commit.setAttribute("aria-keyshortcuts", ariaShortcut("commit"));
    }
    $("permission-picker").firstElementChild.setAttribute("aria-keyshortcuts", ariaShortcut("cycle"));
    $("command-open").title = "Command palette (" + shortcut("search") + ")";
    $("shortcuts-open").textContent = shortcut("shortcuts");
    $("shortcuts-open").onclick = showShortcuts;
    $("sidebar").querySelector('[data-view="settings"]')!.setAttribute("aria-keyshortcuts", ariaShortcut("settings"));
  }

  let shortcutBindings: ShortcutBindings = {};
  function renderBindings(bindings: ShortcutBindings) {
    const host = $("settings-shortcuts");
    const status = $("shortcut-status");
    host.replaceChildren();
    for (const [key, spec] of Object.entries(keymap) as KeymapEntries) {
      spec[0] = fixedKeys.has(key) ? defaultKeys[key] : bindings[key] ?? defaultKeys[key];
    }
    refreshShortcutHints();
    async function persist(changes: Record<string, string | null>) {
      host.inert = true;
      $("reset-shortcuts").disabled = true;
      try {
        const next: Record<string, string | null> = { ...bindings, ...changes };
        for (const key of Object.keys(next)) {
          if (fixedKeys.has(key) || next[key] === null) delete next[key];
        }
        const result = await request<{ bindings: ShortcutBindings }>("/api/shortcuts", "PUT", { bindings: next });
        shortcutBindings = result.bindings;
        renderBindings(shortcutBindings);
        deps.runtimePicker.syncDraft();
        status.textContent = "Saved";
      } catch (error) {
        status.textContent = (error as Error).message;
      } finally {
        host.inert = false;
        $("reset-shortcuts").disabled = false;
      }
    }
    $("reset-shortcuts").onclick = () => persist(Object.fromEntries(Object.keys(keymap)
      .filter(key => !fixedKeys.has(key)).map(key => [key, null])));
    for (const [key, [binding, label]] of Object.entries(keymap) as KeymapEntries) {
      const row = el("div", undefined, "binding-row");
      row.dataset.command = key;
      row.append(el("span", label));
      if (fixedKeys.has(key)) row.append(el("kbd", shortcut(key)), el("small", "Fixed", "muted"));
      else {
        const record = button(shortcut(key), () => {
          record.focus();
          record.textContent = "Press keys…";
          record.onkeydown = event => {
            event.preventDefault();
            event.stopPropagation();
            if (event.repeat || event.isComposing || ["Control", "Meta", "Alt", "Shift"].includes(event.key)) return;
            const letter = event.key.length === 1 ? event.key.toLowerCase() : event.key;
            const chord = [event.ctrlKey || event.metaKey ? "Mod" : "", event.altKey ? "Alt" : "",
              event.shiftKey && letter !== "?" ? "Shift" : "", letter].filter(Boolean).join("+");
            (record.onblur as () => void)();
            if (letter === "Escape") return;
            if (!/^[^\s+]{1,16}$/.test(letter)) {
              status.textContent = "Choose a different key.";
              return;
            }
            const conflict = (Object.entries(keymap) as KeymapEntries).find(([other, [value]]) =>
              other !== key && value.toLowerCase() === chord.toLowerCase());
            if (conflict) {
              status.textContent = shortcut(conflict[0]) + " is already assigned to “" + conflict[1][1] + "”.";
              return;
            }
            void persist({ [key]: chord });
          };
        });
        record.ariaLabel = "Record shortcut for " + label;
        record.onblur = () => {
          record.onkeydown = null;
          record.textContent = shortcut(key);
        };
        const reset = button("Reset", () => persist({ [key]: null }), "quiet-button");
        reset.disabled = binding === defaultKeys[key];
        row.append(record, reset);
      }
      host.append(row);
    }
  }

  // ---- Slash commands and mentions ------------------------------------------------

  const slash: PaletteDeps["slash"] = { open: false, active: 0, items: [] };

  async function loadCommands() {
    const session = state.session?.id;
    const projectId = state.session?.projectId ?? activeProject()?.id;
    if (!session && !projectId) {
      state.commands = [];
      state.commandsKey = "";
      return;
    }
    const key = session ? `session:${session}` : `project:${projectId}`;
    if (state.commandsKey === key) return;
    if (state.commandsLoading) {
      state.commandsPending = key;
      return;
    }
    state.commandsKey = key;
    state.commandsLoading = true;
    try {
      const url = session
        ? `/api/commands?session=${encodeURIComponent(session)}`
        : `/api/commands?projectId=${encodeURIComponent(projectId!)}`;
      const { commands } = await request<{ commands: CommandItem[] }>(url);
      state.commands = commands.filter(({ name }) => name !== "model" && name !== "reasoning");
    } catch { state.commands = []; }
    finally {
      state.commandsLoading = false;
      if (state.commandsPending && state.commandsPending !== state.commandsKey) {
        state.commandsPending = "";
        void loadCommands();
      } else state.commandsPending = "";
    }
    if (slash.open) deps.palettes.updateSlash();
    deps.palettes.updateCommandHint();
  }

  const mentions: PaletteDeps["mentions"] = { generation: 0, active: 0, rows: [], timer: undefined, range: null, menu: undefined };

  function mentionRange() {
    const input = $("prompt");
    const end = input.selectionStart;
    if (end !== input.selectionEnd) return null;
    const match = /(?:^|\s)@([^\s@]{0,256})$/.exec(input.value.slice(0, end));
    if (!match) return null;
    const start = end - match[1].length - 1;
    if (deps.composer.pendingContext().some(t => t.at < end && t.at + t.text.length > start)) return null;
    return { start, end, query: match[1] };
  }

  function closeMentions() {
    if (!mentions.range) return;
    clearTimeout(mentions.timer);
    mentions.generation++;
    mentions.range = null;
    mentions.menu = undefined;
    mentions.preferred = null;
    mentions.rows = [];
    $("mention-palette").hidden = true;
    if (!slash.open) deps.composer.promptEditor().removeAttribute("aria-activedescendant");
  }

  // ---- Keys -----------------------------------------------------------------------

  const transientMenus = ["chat-actions", "project-picker", "model-picker", "permission-picker", "attachment-menu"].map($) as HTMLDetailsElement[];
  const escapeInterrupt = $("escape-interrupt");
  let pendingEscape: { run: string; time: number } | null = null;
  let composing = false;

  async function cyclePermission() {
    const owner = deps.chat.currentView;
    const runtime = deps.models.activeRuntime();
    // An earlier shortcut may start another save before this one resumes.
    while (deps.permissionSave && !state.busy && !state.operation) {
      const preset = deps.permissions.activePermissionPreset();
      await deps.permissionSave;
      if (owner !== deps.chat.currentView || state.view !== "chat" || runtime !== deps.models.activeRuntime() || $("dialog").open) return;
      if (!deps.permissionSave && preset !== deps.permissions.activePermissionPreset()) return;
    }
    const options = [...$("permission-mode").querySelectorAll<HTMLButtonElement>("[data-permission]")];
    const next = options[(options.findIndex(option => option.ariaPressed === "true") + 1) % options.length];
    if (!next || next.disabled || state.busy || state.operation) {
      return notice(state.run ? "Permissions are locked until the run ends." : "Wait for the current operation to finish.", "warning");
    }
    // Delegate to the picker so Full Access follows the same confirmation flow.
    next.click();
    if ($("dialog").open) {
      $("dialog").addEventListener("close", () => deps.composer.focusComposer(), { once: true });
    } else {
      deps.composer.focusComposer();
      $("action-announcement").textContent = "Permissions · " + $("permission-label").textContent;
    }
  }

  function windowKey(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape" && document.querySelector(":popover-open")) return;
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey &&
        ((event.target as HTMLElement).isContentEditable || (event.target as Element).closest?.("input, textarea, select, [role=textbox], .xterm, .cm-editor"))) return;
    if (state.view === "chat" && matchesKey(event, "terminal")) {
      event.preventDefault();
      if (!event.repeat) deps.workbench.toggleTerminal();
      return;
    }
    if ((event.target as Element).closest?.(".xterm, .cm-editor")) return;
    const layout = deps.hub.layoutActions.find(action => action.key && matchesKey(event, action.key as CommandKey));
    if (layout && layout.available()) {
      if (layout.key !== "quickOpen" && ((event.target as HTMLElement).isContentEditable ||
          (event.target as Element).closest?.("input, textarea, select, [role=textbox], .xterm, .cm-editor"))) return;
      event.preventDefault();
      if (!event.repeat) layout.run();
      return;
    }
    if (state.view === "chat" && matchesKey(event, "find")) {
      event.preventDefault();
      chatFind.open();
      return;
    }
    if (event.key === "Escape" && !$("chat-find").hidden) {
      event.preventDefault();
      chatFind.close();
      return;
    }
    if (state.view === "chat" && matchesKey(event, "detail")) {
      event.preventDefault();
      if (!event.repeat) deps.chat.cycleDetailLevel();
      return;
    }
    if (state.view === "chat" && matchesKey(event, "dictate")) {
      event.preventDefault();
      if (!event.repeat && !$("dictation").disabled) deps.dictation.shortcut();
      return;
    }
    const openMenu = transientMenus.find((menu) => menu.open);
    if (event.key === "Escape" && openMenu) {
      openMenu.open = false;
      (openMenu.firstElementChild as HTMLElement).focus();
      return;
    }
    if (event.key === "Escape") {
      for (const menu of document.querySelectorAll<HTMLDetailsElement>("details.session-menu[open], details.artifact-menu[open]")) {
        menu.open = false;
        menu.querySelector("summary")?.focus();
        return;
      }
      if (deps.composer.codeComposer.open) {
        deps.composer.closeCodeComposer(true);
        return;
      }
      if (slash.open) {
        deps.palettes.closeSlash();
        deps.composer.focusComposer();
        return;
      }
      if (mentions.range) {
        closeMentions();
        deps.composer.focusComposer();
        return;
      }
      if (state.view === "chat" && deps.dictation.escape()) {
        event.preventDefault();
        return;
      }
    }
    if (event.key === "Escape" && $("sidebar").classList.contains("open")) {
      deps.sidebar.closeSidebar();
      return;
    }
    if (matchesKey(event, "escape") && !$("workbench").hidden) {
      event.preventDefault();
      $("workbench-close").click();
      return;
    }
    if (matchesKey(event, "interrupt") && escapeInterrupt.checked && state.run && event.target === deps.composer.promptEditor()) {
      event.preventDefault();
      if (event.repeat || event.isComposing || $("stop").disabled) return;
      const now = performance.now();
      if (pendingEscape?.run === state.run && now - pendingEscape.time <= 600) {
        pendingEscape = null;
        $("stop").click();
      } else {
        pendingEscape = { run: state.run, time: now };
      }
      return;
    }
    if (event.key === "Escape" && !event.repeat && deps.settingsRail.active()) {
      event.preventDefault();
      deps.settingsRail.exit();
      return;
    }
    if (matchesKey(event, "settings")) {
      event.preventDefault();
      if (!event.repeat && state.boot) deps.settings.settingsUi.openSearch();
      return;
    }
    if (matchesKey(event, "newChat")) { event.preventDefault(); if (!event.repeat) void deps.sidebar.newChat(true); }
    if (matchesKey(event, "search")) {
      event.preventDefault();
      if (!event.repeat) deps.openCommandPalette();
    }
  }

  function editorKey(event: KeyboardEvent, editor: HTMLElement) {
    if (event.defaultPrevented || event.target !== editor) return;
    if (composing || event.isComposing || event.keyCode === 229) return;
    const cycle = !mentions.range && !slash.open && matchesKey(event, "cycle");
    if (cycle || matchesKey(event, "history") || matchesKey(event, "stash")) {
      if (event.repeat || state.picking || deps.composer.codeComposer.open) return;
      event.preventDefault();
      closeMentions();
      deps.palettes.closeSlash();
      // Permissions are locked during a run, so the key leads to the request that waits for an answer.
      if (cycle) return deps.approvals.focusApproval() ? undefined : cyclePermission();
      if (matchesKey(event, "history")) return deps.composer.openPromptHistory();
      const draft = deps.composer.snapshotPrompt();
      deps.composer.clearRecall();
      if (draft.text || draft.context.length) {
        deps.composer.stashPrompt(draft);
        deps.composer.restorePrompt({ text: "" });
        notice("Draft stashed. Press " + shortcut("stash") + " in an empty composer to restore it.", "success");
      } else {
        const item = deps.composer.promptStashes.get(deps.composer.composerKey())?.shift();
        if (item) deps.composer.restorePrompt(item);
        else notice("No stashed prompts in this chat.", "info");
      }
      return;
    }
    if (event.key === "Enter" && (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) return;
    if (!mentions.range && !slash.open && (matchesKey(event, "older") || matchesKey(event, "newer"))) {
      if (deps.composer.recallPrompt(event.key === "ArrowUp" ? -1 : 1)) event.preventDefault();
      return;
    }
    if (mentions.range) {
      if (mentions.menu && (event.key === "Escape" || (event.key === "ArrowLeft" && mentions.range.query.endsWith("/")))) {
        event.preventDefault();
        return deps.palettes.openPluginMenu();
      }
      if (event.key === "Escape") { event.preventDefault(); closeMentions(); return; }
      if (event.key === "ArrowRight" && mentions.rows[mentions.active]?.menu) {
        event.preventDefault();
        return deps.palettes.openPluginMenu((mentions.rows[mentions.active] as { id: string }).id);
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const item = mentions.rows[mentions.active];
        if (item) { event.preventDefault(); void deps.palettes.selectMention(item); return; }
        if (event.key === "Tab") closeMentions();
        else event.preventDefault();
        return;
      }
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        const count = mentions.rows.length;
        event.preventDefault();
        if (!count) return;
        mentions.preferred = null;
        mentions.active = (mentions.active + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
        deps.composer.promptEditor().setAttribute("aria-activedescendant", `mention-option-${mentions.active}`);
        [...$("mention-palette").querySelectorAll(".mention-item")].forEach((row, index) => {
          row.setAttribute("aria-selected", String(index === mentions.active));
          if (index === mentions.active) row.scrollIntoView({ block: "nearest" });
        });
        return;
      }
    }
    if (slash.open) {
      if (event.key === "ArrowDown") { event.preventDefault(); deps.palettes.moveSlashActive(1); return; }
      if (event.key === "ArrowUp") { event.preventDefault(); deps.palettes.moveSlashActive(-1); return; }
      if (event.key === "Tab" || event.key === "Enter") {
        const command = slash.items[slash.active];
        if (command) {
          event.preventDefault();
          deps.palettes.completeSlash(command);
          return;
        }
        if (event.key === "Tab") { deps.palettes.closeSlash(); return; }
      }
      if (event.key === "Escape") { event.preventDefault(); deps.palettes.closeSlash(); return; }
    }
  }

  function sendKey(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || composing || event.keyCode === 229 || state.view !== "chat") return;
    const override = matchesKey(event, "after") ? "after" : matchesKey(event, "alternate") ? "alternate" : null;
    if (!override && (!matchesKey(event, "send") || !state.boot?.defaults.enterToSend)) return;
    const target = event.target instanceof Element ? event.target : document.activeElement;
    const inPrompt = target === $("prompt") || target === deps.composer.inlinePrompt;
    if (document.querySelector("dialog[open], details.session-menu[open], details.artifact-menu[open], [role=dialog]:not([hidden])") ||
        transientMenus.some(menu => menu.open) || $("sidebar").classList.contains("open")) return;
    if (!inPrompt && ((target as HTMLElement).isContentEditable || target!.closest(
      "input, textarea, select, button, a, summary, form, menu, [role=button], [role=menu], [role=menuitem], [role=textbox], #workbench, #activity-panel, #approval"
    ) || slash.open || mentions.range || $("approval").childElementCount || document.querySelector("main")!.inert)) return;
    if (event.repeat) { event.preventDefault(); return; }
    const action = override === "alternate" && !state.boot?.defaults.enterToSend ? null : override;
    if (deps.composer.submitDraft(action as "alternate" | "after" | undefined)) event.preventDefault();
  }

  function closeMenus(event: MouseEvent) {
    for (const menu of transientMenus) {
      if (!event.composedPath().includes(menu)) menu.open = false;
    }
    for (const menu of document.querySelectorAll<HTMLDetailsElement>("details.session-menu[open], details.artifact-menu[open]")) {
      if (!event.composedPath().includes(menu)) menu.open = false;
    }
    if (deps.composer.codeComposer.open && event.target instanceof Element && !event.target.closest("#code-composer, #insert-code") &&
        !$("code-composer-input").value.trim()) {
      deps.composer.closeCodeComposer(true, false);
    }
    // A clicked palette row may already be replaced. "Choose skill" opens the menu from its dialog.
    const origin = event.composedPath();
    if (!origin.includes($("composer")) && !origin.includes($("skill-picker"))) {
      if (slash.open) deps.palettes.closeSlash();
      closeMentions();
    }
    if ($("sidebar").classList.contains("open") && !$("sidebar").contains(event.target as Node) && !$("menu").contains(event.target as Node) &&
        !event.composedPath().includes($("command-palette"))) {
      $("menu").click();
    }
  }

  /** Attaches the menus and the keys. Other mounts listen on the document too, so app.ts keeps the place of this call. */
  function bindKeys() {
    transientMenus.forEach(trackDisclosure);
    document.addEventListener("keydown", windowKey);
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape") pendingEscape = null;
    }, true);
    window.addEventListener("blur", () => { pendingEscape = null; }, true);
    try { escapeInterrupt.checked = localStorage.getItem("penguin.escapeInterrupt") !== "false"; } catch { /* Private window. */ }
    escapeInterrupt.onchange = () => {
      try { localStorage.setItem("penguin.escapeInterrupt", String(escapeInterrupt.checked)); }
      catch { notice("Escape preference applies only in this window.", "warning"); }
    };
    document.addEventListener("compositionstart", () => { composing = true; });
    document.addEventListener("compositionend", () => { composing = false; });
    for (const editor of [deps.composer.inlinePrompt, $("prompt")]) editor.addEventListener("keydown", event => editorKey(event, editor));
    document.addEventListener("keydown", sendKey);
    document.addEventListener("click", closeMenus);
  }

  return {
    showShortcuts, renderBindings, loadCommands, slash, mentions, mentionRange, closeMentions, transientMenus, bindKeys,
    get shortcutBindings() { return shortcutBindings; },
    set shortcutBindings(value) { shortcutBindings = value; },
  };
}
