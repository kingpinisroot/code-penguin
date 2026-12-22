// Native right-click menus. Each menu is built from what is under the pointer
// and mostly presses the buttons already on screen, so locked, running and
// missing states stay in one place. Types: ipc-types.ts.
import type { ContextMenuAction, ContextMenuEditRole, PenguinDesktopBridge } from "./ipc-types.js";
import type { FileAction, Notice } from "./workbench-file-actions.js";

export interface MenuCommand {
  /** Unique within one menu. */
  key: string;
  label: string;
  disabled?: boolean;
  run(): void | Promise<void>;
}
export type MenuEntry = { role: ContextMenuEditRole } | "separator" | MenuCommand;
type MenuHandler = MenuCommand["run"];
type OptionalEntry = MenuEntry | undefined;

export interface MentionRange { start: number; end: number }

export interface ContextMenuDeps {
  notice: Notice;
  copyText(value: string): Promise<void>;
  /** Identifies the open chat or draft. */
  chatKey(): string;
  focusComposer(options?: FocusOptions): void;
  /** False while no project is open, another selection runs, or the runtime reads no files. */
  canAttach(): boolean;
  /** The composer's own `@` flow; it reports its errors itself. */
  selectMention(item: { kind: "file" | "folder"; path: string }, range: MentionRange): Promise<void>;
  /** Throws when the text does not fit. */
  replaceRange(range: MentionRange, text: string): void;
  workbench: {
    /** Hides the embedded browser until the promise settles. */
    withMenu(show: () => Promise<void>): Promise<void>;
    openFile(path: string): void;
    fileActions(): FileAction[];
  };
}

const cut: MenuEntry = { role: "cut" };
const copy: MenuEntry = { role: "copy" };
const paste: MenuEntry = { role: "paste" };
const selectAll: MenuEntry = { role: "selectAll" };
const editEntries: readonly MenuEntry[] = [cut, copy, paste, selectAll];
const textInputs = new Set(["text", "search", "url", "tel", "email", "password", "number"]);
/** Electron can report a click just before or just after the menu closes. */
const clickGraceMs = 1000;

/** Drops missing rows and every separator that does not stand between two rows. */
export function tidyEntries(entries: readonly OptionalEntry[]): MenuEntry[] {
  const tidy: MenuEntry[] = [];
  let separate = false;
  for (const entry of entries) {
    if (entry === undefined) continue;
    if (entry === "separator") {
      separate = tidy.length > 0;
      continue;
    }
    if (separate) tidy.push("separator");
    separate = false;
    tidy.push(entry);
  }
  return tidy;
}

/** The web address of a link, or undefined for scripts, files, credentials and the app's own pages. */
export function webAddress(href: string, appOrigin: string): string | undefined {
  if (!URL.canParse(href)) return undefined;
  const url = new URL(href);
  const web = url.protocol === "http:" || url.protocol === "https:";
  return web && url.origin !== appOrigin && !url.username && !url.password ? url.href : undefined;
}

export interface PendingMenu {
  actions: ContextMenuAction[];
  /** Call when the menu has closed. */
  closed(): void;
}

/**
 * Holds the handlers of the latest menu only. IDs carry a random part per menu,
 * so a late or repeated event of an older menu, or of the page before a reload,
 * finds nothing. One menu yields one action.
 */
export function menuSession(newId: () => string = () => crypto.randomUUID(), graceMs = clickGraceMs) {
  let handlers = new Map<string, MenuHandler>();
  return {
    open(entries: readonly MenuEntry[]): PendingMenu {
      const generation = newId();
      const current = new Map<string, MenuHandler>();
      handlers = current;
      const actions = entries.map((entry): ContextMenuAction => {
        if (entry === "separator") return { type: "separator" };
        if ("role" in entry) return { role: entry.role };
        const id = `${generation}:${entry.key}`;
        if (!entry.disabled) current.set(id, entry.run);
        return { id, label: entry.label, disabled: Boolean(entry.disabled) };
      });
      return { actions, closed: () => { setTimeout(() => current.clear(), graceMs); } };
    },
    /** Removes and returns the handler of an action. */
    take(actionId: string): MenuHandler | undefined {
      const handler = handlers.get(actionId);
      if (handler) handlers.clear();
      return handler;
    },
  };
}

/** The document's selected text when some of it lies inside `root`. */
function selectedText(root: Node): string {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return "";
  const selected = selection.getRangeAt(0);
  if (!selected.intersectsNode(root)) return "";
  const inside = document.createRange();
  inside.selectNodeContents(root);
  if (selected.compareBoundaryPoints(Range.START_TO_START, inside) > 0) inside.setStart(selected.startContainer, selected.startOffset);
  if (selected.compareBoundaryPoints(Range.END_TO_END, inside) < 0) inside.setEnd(selected.endContainer, selected.endOffset);
  // A triple click ends at the start of the next block without selecting any of it.
  return inside.toString().trim() ? selection.toString() : "";
}

type TextField = HTMLInputElement | HTMLTextAreaElement;

function textFieldAt(target: Element): TextField | undefined {
  const field = target.closest("textarea, input");
  if (field instanceof HTMLTextAreaElement) return field.disabled ? undefined : field;
  if (field instanceof HTMLInputElement && textInputs.has(field.type)) return field.disabled ? undefined : field;
  return undefined;
}

function hasSelection(target: Element, field?: TextField): boolean {
  // The terminal draws its own selection. Email and number fields do not report theirs.
  if (target.closest(".xterm") || field?.selectionStart === null) return true;
  if (field) return field.selectionStart !== field.selectionEnd;
  return Boolean(getSelection()?.toString());
}

/** Copy and Select All for text that cannot be edited. */
function readEntries(target: Element, field?: TextField): MenuEntry[] {
  return [hasSelection(target, field) ? copy
    : { key: "copy", label: "Copy", disabled: true, run() { /* Nothing is selected. */ } }, selectAll];
}

export function mountContextMenu(deps: ContextMenuDeps): void {
  const { notice, copyText, chatKey, workbench } = deps;
  const session = menuSession();

  /**
   * Presses an existing button. Lists and messages can be rendered again while
   * the menu is open, so the button is looked up again when the row is chosen.
   */
  function press(key: string, label: string, find: () => Element | null | undefined): MenuCommand | undefined {
    const control = find();
    if (!(control instanceof HTMLButtonElement)) return undefined;
    return { key, label, disabled: control.disabled, run() {
      const current = find();
      if (current instanceof HTMLButtonElement && !current.disabled) current.click();
      else notice("This action is no longer available.", "info");
    } };
  }

  function copySelection(root: Node): MenuCommand | undefined {
    const text = selectedText(root);
    return text ? { key: "copy-selection", label: "Copy selection", run: () => copyText(text) } : undefined;
  }

  async function attach(kind: "file" | "folder", path: string): Promise<void> {
    const input = document.getElementById("prompt");
    if (!(input instanceof HTMLTextAreaElement)) return;
    if (!deps.canAttach()) return notice("Finish the current selection first.", "warning");
    let at = input.selectionEnd;
    if (at && !/\s/.test(input.value.charAt(at - 1))) {
      deps.replaceRange({ start: at, end: at }, " ");
      at += 1;
    }
    const before = input.value;
    await deps.selectMention({ kind, path }, { start: at, end: at });
    // The composer can be covered by the workbench.
    if (input.value !== before) notice(`Added @${path} to your message.`, "success");
  }

  function pathEntries(path: string, kind: "file" | "folder", { exists = true, open = true, attachable = true } = {}): OptionalEntry[] {
    const actions = new Map(workbench.fileActions().map(action => [action.id, action]));
    const entry = (id: FileAction["id"], label: string, disabled = false): MenuCommand | undefined => {
      const action = actions.get(id);
      return action && { key: id + "-path", label, disabled, run: () => action.run(path) };
    };
    return [
      entry("copy", "Copy relative path"),
      entry("reveal", "Reveal in File Manager", !exists),
      open ? entry("open", "Open externally") : undefined,
      attachable ? { key: "attach", label: "Attach to chat (@)", disabled: !deps.canAttach(), run: () => attach(kind, path) } : undefined,
    ];
  }

  function editorEntries(target: Element, path: string): OptionalEntry[] {
    const viewer = target.closest(".wb-viewer");
    const editor = viewer?.querySelector<HTMLElement>(".cm-content");
    // The gutter and toolbar take no focus. Cut and paste need it.
    if (editor && !editor.contains(document.activeElement)) editor.focus({ preventScroll: true });
    return [
      press("save", "Save", () => viewer?.querySelector('[data-file-action="save"]'))
        ?? { key: "save", label: "Save", disabled: true, run() { /* Not editing. */ } },
      "separator",
      ...editor ? editEntries : readEntries(target),
      "separator",
      ...pathEntries(path, "file"),
    ];
  }

  function treeEntries(row: HTMLElement): OptionalEntry[] {
    const path = row.title;
    const kind = row.hasAttribute("aria-expanded") ? "folder" : "file";
    const find = () => row.isConnected ? row
      : [...document.querySelectorAll<HTMLElement>("#panel-files .wb-list .wb-row")].find(other => other.title === path);
    const [copyPath, reveal, open, attachPath] = pathEntries(path, kind, { open: kind === "file" });
    return [
      press("open", row.getAttribute("aria-expanded") === "true" ? "Collapse" : "Open", find),
      attachPath,
      "separator",
      copyPath,
      reveal,
      open,
    ];
  }

  function gitEntries(line: Element): OptionalEntry[] {
    const row = line.querySelector<HTMLElement>(".wb-row");
    const path = row?.dataset.path;
    if (!row || !path) return [];
    const verb = line.querySelector(".wb-git-index")?.textContent ?? "";
    // One file can be listed as both staged and changed.
    const find = () => line.isConnected ? line : [...document.querySelectorAll("#panel-diffs .wb-git-file")].find(other =>
      other.querySelector<HTMLElement>(".wb-row")?.dataset.path === path &&
      (other.querySelector(".wb-git-index")?.textContent ?? "") === verb);
    const exists = row.dataset.status !== "D";
    return [
      press("index", verb, () => find()?.querySelector(".wb-git-index")),
      "separator",
      { key: "open", label: "Open file", disabled: !exists, run: () => workbench.openFile(path) },
      press("diff", "View diff", () => find()?.querySelector(".wb-row")),
      "separator",
      ...pathEntries(path, "file", { exists, open: false, attachable: false }),
    ];
  }

  function codeEntries(block: HTMLElement): OptionalEntry[] {
    const action = (name: string, label: string) =>
      press("code-" + name, label, () => block.querySelector(`[data-code-action="${name}"]`));
    return [
      action("copy", "Copy code"),
      copySelection(block),
      "separator",
      action("insert", "Insert into composer"),
      action("open", "Open in Files"),
      action("wrap", block.dataset.wrap === "on" ? "Unwrap lines" : "Wrap lines"),
      action("collapse", block.dataset.collapsed === "true" ? "Expand" : "Collapse"),
    ];
  }

  function linkEntries(target: Element): MenuCommand[] {
    const anchor = target.closest("a[href]");
    const url = anchor instanceof HTMLAnchorElement ? webAddress(anchor.href, location.origin) : undefined;
    if (!url) return [];
    return [
      // The main process opens it in the system browser.
      { key: "open-link", label: "Open link", run() { window.open(url, "_blank", "noopener,noreferrer"); } },
      { key: "copy-link", label: "Copy link", run: () => copyText(url) },
    ];
  }

  function messageEntries(message: HTMLElement): OptionalEntry[] {
    const chat = chatKey();
    const key = message.dataset.reasoningKey;
    const find = () => message.isConnected ? message : key && chat === chatKey()
      ? document.querySelector(`#messages [data-reasoning-key="${CSS.escape(key)}"]`) : undefined;
    const action = (name: string, label: string, selector = `[data-message-action="${name}"]`) => {
      const command = press("message-" + name, label, () => find()?.querySelector(`.message-actions ${selector}`));
      return command?.disabled ? undefined : command;
    };
    return [
      action("copy", "Copy message", '[aria-label="Copy message"]'),
      action("quote", "Quote"),
      "separator",
      action("edit", "Edit"),
      action("revert", "Revert"),
      action("regenerate", "Regenerate"),
      action("fork", "Fork"),
    ];
  }

  function sessionEntries(row: HTMLElement): OptionalEntry[] {
    const id = row.dataset.sessionId;
    if (!id) return [];
    // The list is rebuilt whenever a chat changes.
    const action = (key: string, label: string, selector = `[data-chat-action="${key}"]`) => press("chat-" + key, label, () =>
      document.querySelector(`#sessions .session-row[data-session-id="${CSS.escape(id)}"] ${selector}`));
    return [
      action("open", "Open chat", ".session"),
      "separator",
      action("rename", "Rename"),
      action("fork-chat", "Fork"),
      action("export", "Export"),
      action("delete", "Delete"),
    ];
  }

  function composerEntries(editor: Element): OptionalEntry[] {
    const button = (id: string) => () => document.getElementById(id);
    // A chip inside the message takes the focus, but edits belong to the message.
    if (document.activeElement !== editor) deps.focusComposer({ preventScroll: true });
    const toggle = document.getElementById("markdown-toggle");
    const coding = document.getElementById("insert-code")?.getAttribute("aria-expanded") === "true";
    return [
      ...editEntries,
      "separator",
      press("insert-code", coding ? "Close code block" : "Insert code block", button("insert-code")),
      toggle && !toggle.hidden ? press("markdown", toggle.ariaLabel ?? "Show formatted Markdown", button("markdown-toggle")) : undefined,
      press("history", "Prompt history", button("prompt-history")),
    ];
  }

  /** The most specific context wins. A link adds its rows to the text around it. */
  function entriesFor(target: Element): MenuEntry[] {
    const composer = target.closest("#prompt, #pending-attachments, #composer-markdown");
    if (composer) return tidyEntries(composerEntries(composer));
    const row = target.closest<HTMLElement>("#panel-files .wb-list .wb-row");
    if (row) return tidyEntries(treeEntries(row));
    const change = target.closest("#panel-diffs .wb-git-file");
    if (change) return tidyEntries(gitEntries(change));
    const chat = target.closest<HTMLElement>("#sessions .session-row");
    if (chat) return tidyEntries(sessionEntries(chat));

    const field = textFieldAt(target);
    if (field) {
      field.focus();
      return field.readOnly ? readEntries(target, field) : [...editEntries];
    }
    const viewer = target.closest("#panel-files .wb-viewer");
    const path = viewer?.querySelector<HTMLElement>(".wb-path")?.title;
    if (!path && target instanceof HTMLElement && target.isContentEditable) return [...editEntries];

    const links = linkEntries(target);
    const block = target.closest<HTMLElement>(".code-block.shard");
    if (block) return tidyEntries([...links, "separator", ...codeEntries(block)]);
    if (path) return tidyEntries([...links, "separator", ...editorEntries(target, path)]);

    const message = target.closest<HTMLElement>(".message.user, .assistant-response");
    const text = message ?? (links.length ? target.closest("a") : null);
    const entries = tidyEntries([
      text ? copySelection(text) : undefined, ...links, "separator", ...message ? messageEntries(message) : [],
    ]);
    // Answers still being written have no actions yet.
    return entries.length ? entries : readEntries(target);
  }

  window.penguinDesktop?.onContextMenuAction?.((actionId) => {
    const run = session.take(actionId);
    if (run) void (async () => run())().catch(report);
  });

  function report(error: unknown): void {
    notice(error instanceof Error ? error.message : String(error));
  }

  async function show(bridge: PenguinDesktopBridge, x: number, y: number, entries: readonly MenuEntry[]): Promise<void> {
    const { actions, closed } = session.open(entries);
    try {
      await workbench.withMenu(async () => { await bridge.showContextMenu({ x, y, actions }); });
    } catch (error) {
      report(error);
    } finally {
      closed();
    }
  }

  document.addEventListener("contextmenu", (event) => {
    const bridge = window.penguinDesktop;
    const { target } = event;
    if (!bridge?.showContextMenu || !(target instanceof Element)) return;
    event.preventDefault();
    let { clientX: x, clientY: y } = event;
    if (!x && !y) {
      const bounds = target.getBoundingClientRect();
      x = bounds.left;
      y = bounds.bottom;
    }
    void show(bridge, x, y, entriesFor(target));
  });
}
