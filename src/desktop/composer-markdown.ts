/// <reference lib="es2023.array" />
import {
  CHIP, PLACEHOLDER, indentWidth, parseBlocks, buildTree, formatsOf, isContent, markAt, tidy, toSource, fold, unfold, removeSelection, insertText, insertNewline, mergeBackward, mergeForward, removeCharacter, toggleFormat, selectedItems,
} from "./composer-markdown-source.js";
import type { Chip, ChipToken, EditorItem, ElementNode, LineFormat, TreeNode } from "./composer-markdown-source.js";
import type { ContextToken, DomQuery, Notice } from "./renderer-types.js";
export { isCodePaste } from "./composer-markdown-source.js";

/** What a draft change came from. See `shouldFormat`. */
export type RenderMode = "restore" | "type" | "sync" | "keep";

export interface ComposerMarkdownDeps {
  $: DomQuery;
  notice: Notice;
  pendingContext(): ContextToken[];
  setContext(tokens: ContextToken[]): void;
  /** The token of every chip node, in all editors. */
  chipTokens: WeakMap<Node, ContextToken>;
  mintChip(token: ContextToken): HTMLElement;
  /** Saves the draft: its Markdown and its chips. */
  store(text: string, tokens: ContextToken[]): void;
  rerender(): void;
  replaceRange(range: { start: number; end: number }, text: string): void;
  focusComposer(): void;
}

type ElementData = ElementNode["data"];
/** A browser position, as the DOM selection methods take it. */
type Point = [node: Node, offset: number];
type Points = Partial<Record<"start" | "end", Point>>;
/** A position in the document: a line and an offset into its source. */
interface Place { line: number; offset: number }
/** One state of the undo history. */
interface Snapshot { text: string; tokens: ChipToken[]; start: number; end: number }
interface EditOptions { range?: AbstractRange; kind?: string }
interface CheckedFormats extends ReturnType<typeof formatsOf> { source?: string; tokens?: ContextToken[] }

export function mountComposerMarkdown({ $, notice, pendingContext, setContext, chipTokens, mintChip, store, rerender, replaceRange, focusComposer }: ComposerMarkdownDeps) {
  const root = $("composer-markdown");
  const input = $<HTMLTextAreaElement>("prompt");
  const toggle = $("markdown-toggle");
  const meta = new WeakMap<Node, ElementData & { signature: string }>();
  let active = false, composing = false, traveling = false;
  let key: string | undefined, override: "raw" | "rich" | undefined, placeholder: Text | undefined;
  let shown: Snapshot = { text: "", tokens: [], start: 0, end: 0 };
  let undo: Snapshot[] = [], redo: Snapshot[] = [], lastEdit = { kind: "", at: 0 };

  // Rendering. Nodes come only from the parser above, never from markup in the text.
  function chipNode(chip: Chip): Node {
    if (chip.node) return chip.node;
    const { token } = chip;
    const known = [...root.querySelectorAll<HTMLElement>(".attachment-chip")].find(node => {
      const other = chipTokens.get(node);
      return other && other.file === token.file && other.skill === token.skill && other.excerpt === token.excerpt &&
        other.text === token.text && ("missing" in node.dataset) === Boolean(token.file?.missing);
    });
    chip.node = known ?? mintChip(token);
    chipTokens.set(chip.node, token);
    return chip.node;
  }
  const signature = ({ tag, data }: ElementNode) => JSON.stringify([tag, data]);
  function build(node: TreeNode): Node {
    if (node.text !== undefined) return document.createTextNode(node.text);
    if (node.chip) return chipNode(node.chip);
    const { tag, data } = node;
    const element = document.createElement(tag);
    if (tag === "A") {
      (element as HTMLAnchorElement).href = data.href!;
      element.title = data.href!;
    }
    if (tag === "OL") (element as HTMLOListElement).start = data.start!;
    if (data.indent) element.dataset.depth = String(Math.min(5, Math.ceil(indentWidth(data.indent) / 2)));
    if (tag === "PRE") {
      element.spellcheck = false;
      if (data.info!.trim()) element.dataset.language = data.info!.trim();
    }
    meta.set(element, { ...data, signature: signature(node) });
    element.append(...node.kids.map(build));
    return element;
  }
  function matches(element: Node, node: TreeNode): boolean {
    if (node.text !== undefined) return element.nodeType === Node.TEXT_NODE && (element as Text).data === node.text;
    if (node.chip) return element === chipNode(node.chip);
    return meta.get(element)?.signature === signature(node) && element.childNodes.length === node.kids.length &&
      node.kids.every((kid, index) => matches(element.childNodes[index], kid));
  }
  function patch(element: Node, node: TreeNode): boolean {
    if (node.text !== undefined) {
      if (element.nodeType !== Node.TEXT_NODE) return false;
      if ((element as Text).data !== node.text) (element as Text).data = node.text;
      return true;
    }
    if (node.chip) return element === chipNode(node.chip);
    if (meta.get(element)?.signature !== signature(node)) return false;
    patchChildren(element, node.kids);
    return true;
  }
  function patchChildren(parent: Node, kids: TreeNode[]) {
    const old = [...parent.childNodes];
    const limit = Math.min(old.length, kids.length);
    let head = 0, tail = 0;
    while (head < limit && matches(old[head], kids[head])) head++;
    while (tail < limit - head && matches(old.at(-1 - tail)!, kids.at(-1 - tail)!)) tail++;
    const rest = old[old.length - tail] ?? null;
    const placed = new Set<Node>();
    let previous: Node | null = old[head - 1] ?? null;
    const following = () => previous ? previous.nextSibling : parent.firstChild;
    for (let index = head; index < kids.length - tail; index++) {
      const candidate = index < old.length - tail ? old[index] : undefined;
      const usable = candidate?.parentNode === parent && !placed.has(candidate) && patch(candidate, kids[index]);
      const node = usable ? candidate : build(kids[index]);
      if (following() !== node) parent.insertBefore(node, following());
      placed.add(node);
      previous = node;
    }
    while (following() !== rest) following()!.remove();
  }

  const isGroup = (node: Node) => ["UL", "OL", "BLOCKQUOTE"].includes(node.nodeName);
  const lineElements = () => [...root.childNodes].flatMap(node =>
    isGroup(node) ? [...node.childNodes] : node.nodeName === "PRE" ? [node.firstChild ?? node] : [node]);

  // Reading. `points` holds the selection as [node, offset] pairs.
  function flatten(points: Points = {}) {
    const items: EditorItem[] = [];
    const marks = Object.entries(points);
    function mark(node: Node, offset: number) {
      for (const [name, [at, position]] of marks) if (at === node && position === offset) items.push({ mark: name });
    }
    function visit(node: Node) {
      const token = chipTokens.get(node);
      if (token) items.push({ chip: { token, node } });
      else if (node.nodeType === Node.TEXT_NODE) {
        let from = 0;
        const add = (to?: number) => {
          const text = (node as Text).data.slice(from, to).replaceAll(node === placeholder ? PLACEHOLDER : CHIP, "");
          if (text) items.push({ text });
        };
        for (const [name, [at, position]] of marks) {
          if (at !== node) continue;
          add(position);
          from = position;
          items.push({ mark: name });
        }
        add();
      } else if (node.nodeName !== "BR") {
        let { open, close } = meta.get(node) ?? {};
        const code = node.nodeName === "CODE";
        if (open && code) {
          const runs = new Set([...node.textContent!.matchAll(/`+/g)].map(([run]) => run.length));
          while (runs.has(open.length)) open += "`";
          const pad = (side: number) => /^`|`$/.test(node.textContent!.at(side) ?? "") ? " " : "";
          [open, close] = [open + pad(0), pad(-1) + open];
        }
        if (open) items.push({ open, close, code, id: node });
        node.childNodes.forEach((child, index) => { mark(node, index); visit(child); });
        mark(node, node.childNodes.length);
        if (open) items.push({ close, code, id: node });
      }
    }
    for (const block of root.childNodes) {
      const data: ElementData = meta.get(block) ?? {};
      const { nodeName } = block;
      if (isGroup(block)) {
        block.childNodes.forEach((child, index) => {
          items.push({ line: nodeName === "BLOCKQUOTE" ? { type: "QUOTE" }
            : { type: "LI", ordered: nodeName === "OL", indent: data.indent ?? "", delimiter: data.delimiter ?? ".", number: (data.start ?? 1) + index } as LineFormat });
          visit(child);
        });
      } else {
        items.push({ line: /^H[1-6]$/.test(nodeName) ? { type: "H", level: Number(nodeName[1]) } : nodeName === "HR" ? { type: "HR" }
          : nodeName === "PRE" ? { type: "PRE", fence: data.fence ?? "```", info: data.info ?? "" } : { type: "P" } });
        visit(block);
      }
    }
    if (!items.length) items.push({ line: { type: "P" } });
    for (const name of ["start", "end"] as const) if (points[name] && markAt(items, name) < 0) items.push({ mark: name });
    return items;
  }

  /** Turn any browser position into one that belongs to a line. */
  function settle(node: Node, offset: number, after: boolean): Point {
    for (let parent: Node | null = node; parent && parent !== root; parent = parent.parentNode) {
      if (!chipTokens.has(parent)) continue;
      return [parent.parentNode!, [...parent.parentNode!.childNodes].indexOf(parent as ChildNode) + (after ? 1 : 0)];
    }
    if (node.nodeName === "BR") return [node.parentNode!, [...node.parentNode!.childNodes].indexOf(node as ChildNode)];
    while (node === root || isGroup(node) || node.nodeName === "PRE") {
      const child = node.childNodes[offset];
      const next = child ?? node.lastChild;
      if (!next) break;
      offset = child ? 0 : next.nodeType === Node.TEXT_NODE ? (next as Text).data.length : next.childNodes.length;
      node = next;
    }
    return [node, offset];
  }
  function selectionPoints(range?: AbstractRange): Required<Points> | undefined {
    if (!range) {
      const selection = getSelection()!;
      if (!selection.rangeCount) return;
      range = selection.getRangeAt(0);
    }
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return;
    const collapsed = range.startContainer === range.endContainer && range.startOffset === range.endOffset;
    const start = settle(range.startContainer, range.startOffset, false);
    return { start, end: collapsed ? start : settle(range.endContainer, range.endOffset, true) };
  }

  /** The DOM position `offset` characters into the source of a line. */
  function locate(line: Node, offset: number): Point {
    let at = 0, found: Point | undefined;
    function walk(parent: Node) {
      const nodes = [...parent.childNodes].filter(node => node.nodeName !== "BR");
      nodes.forEach((node, index) => {
        if (found) return;
        const { open, close } = meta.get(node) ?? {};
        if (node.nodeType === Node.TEXT_NODE) {
          if (offset <= at + (node as Text).data.length) found = [node, Math.max(0, offset - at)];
          at += (node as Text).data.length;
        } else if (offset <= at) found = [parent, index];
        else if (!open) at++;
        else {
          at += open.length;
          walk(node);
          if (!found && offset < at + close!.length) found = [node, node.childNodes.length];
          at += close!.length;
        }
      });
      if (!found && parent === line) found = [parent, nodes.length];
    }
    walk(line);
    return found!;
  }

  function select(start: Place, end = start) {
    const elements = lineElements();
    const [from, to] = [start, end].map(point => locate(elements[point.line], point.offset));
    getSelection()!.setBaseAndExtent(...from, ...to);
    // Setting a selection does not scroll to it.
    const range = document.createRange();
    range.setStart(...to);
    const caret = range.getClientRects()[0] ?? (elements[end.line] as Element).getBoundingClientRect();
    const box = root.getBoundingClientRect();
    if (caret.bottom > box.bottom - 5) root.scrollTop += caret.bottom - box.bottom + 8;
    else if (caret.top < box.top + 5) root.scrollTop -= box.top - caret.top + 8;
  }

  /** Draw a folded document and return its canonical form. */
  function draw(source: string, chips: Chip[], carets: number[]) {
    let { lines, points } = parseBlocks(source, chips, carets);
    patchChildren(root, buildTree(lines, chips));
    let result = toSource(flatten());
    const positions = () => points.map(({ line, offset }) => Math.min(result.lines[line].end, result.lines[line].start + offset));
    if (result.source !== source) {
      ({ lines, points } = parseBlocks(result.source, result.chips, positions()));
      patchChildren(root, buildTree(lines, result.chips));
      result = toSource(flatten());
    }
    placeholder = undefined;
    return { result, points, ...unfold(result, positions()) };
  }

  function record(text: string, tokens: ChipToken[], [start, end = start]: number[]) {
    shown = { text, tokens, start, end };
    if (input.value !== text || tokens.length || pendingContext().length) store(text, tokens);
    for (const [index, node] of [...root.querySelectorAll(".attachment-chip")].entries()) chipTokens.set(node, tokens[index]);
    if (input.selectionStart !== start || input.selectionEnd !== end) input.setSelectionRange(start, end);
  }
  function remember(kind: string) {
    const now = Date.now();
    if (kind !== "type" || lastEdit.kind !== "type" || now - lastEdit.at > 800) undo = [...undo.slice(-199), shown];
    lastEdit = { kind, at: now };
    redo = [];
  }

  /** Apply one edit: draw the changed items, then hand the Markdown to the textarea. */
  function commit(items: EditorItem[] | undefined, kind = "edit") {
    if (!items) return;
    const doc = toSource(tidy(items));
    const next = unfold(doc);
    if (next.text.length > input.maxLength && next.text.length > input.value.length) {
      notice("Message too long. Use up to 48000 characters.", "warning");
      return;
    }
    const caret = doc.marks.start ?? doc.source.length;
    const drawn = draw(doc.source, doc.chips, [caret, doc.marks.end ?? caret]);
    select(...drawn.points as [Place, Place]);
    remember(kind);
    record(drawn.text, drawn.tokens, drawn.positions);
    if (!drawn.text) rerender();
    input.dispatchEvent(new Event("input"));
  }
  function edit(change: (items: EditorItem[], selected: boolean) => EditorItem[] | undefined, { range, kind }: EditOptions = {}) {
    const items = flatten(selectionPoints(range) ?? { start: [root, -1], end: [root, -1] });
    const start = markAt(items, "start"), end = markAt(items, "end");
    const selected = items.slice(start, end).some(item => item.line || isContent(item));
    if (selected) removeSelection(items);
    // Selecting and deleting everything also removes the marker of the first line.
    if (selected && !items.some(isContent) && items.filter(item => item.line).length === 1) items[0] = { line: { type: "P" } };
    commit(change(items, selected), kind);
  }

  function erase(type: string, range: AbstractRange) {
    const forward = type.endsWith("Forward");
    edit((items, selected) => selected ? items : (forward ? mergeForward : mergeBackward)(items) ?? eraseRange(range, forward), { kind: "erase" });
  }
  // The browser knows how far a word or a line reaches.
  function eraseRange(range: AbstractRange, forward: boolean) {
    const items = flatten(selectionPoints(range));
    const start = markAt(items, "start"), end = markAt(items, "end");
    if (items.slice(start, end).some(item => item.line || isContent(item))) return removeSelection(items);
    return removeCharacter(flatten(selectionPoints()), forward ? 1 : -1);
  }

  function travel(from: Snapshot[], to: Snapshot[]) {
    const next = from.pop();
    if (!next) return;
    to.push(shown);
    lastEdit = { kind: "", at: 0 };
    traveling = true;
    input.value = next.text;
    setContext(next.tokens);
    input.setSelectionRange(next.start, next.end);
    rerender();
    traveling = false;
    focusComposer();
    input.dispatchEvent(new Event("input"));
  }

  root.addEventListener("beforeinput", event => {
    const type = event.inputType;
    if (event.isComposing || type === "insertCompositionText") return;
    event.preventDefault();
    const range = event.getTargetRanges()[0];
    if (type === "historyUndo") travel(undo, redo);
    else if (type === "historyRedo") travel(redo, undo);
    else if (type === "formatBold" || type === "formatItalic") {
      commit(toggleFormat(flatten(selectionPoints()), type === "formatBold" ? "**" : "*"));
    } else if (type === "insertParagraph" || type === "insertLineBreak") edit(insertNewline);
    else if (type.startsWith("delete")) erase(type, range);
    else {
      const text = event.data ?? event.dataTransfer?.getData("text/plain");
      if (text) insert(text, type === "insertText" ? { kind: /\s/.test(text) ? "space" : "type" } : { range });
    }
  });
  function insert(text: string, options?: EditOptions) {
    const clean = text.replace(/\r\n?/g, "\n").replaceAll(CHIP, "");
    edit(items => insertText(items, clean), options);
  }

  // Input methods write into the page themselves. Read along, and format afterwards.
  document.addEventListener("compositionstart", () => {
    composing = true;
    if (!active || document.activeElement !== root) return;
    const selection = getSelection()!;
    const { anchorNode: node, anchorOffset: offset } = selection;
    const before = node?.nodeType === Node.TEXT_NODE ? !offset && node.previousSibling : node?.childNodes[offset - 1];
    if (!selection.isCollapsed || !before || !meta.get(before)?.open) return;
    // Without a text node of its own, new text would continue the format in front of it.
    placeholder = document.createTextNode(PLACEHOLDER);
    before.after(placeholder);
    selection.collapse(placeholder, 1);
  });
  root.addEventListener("input", () => {
    if (!composing) return edit(items => items);
    const { text, tokens, positions } = unfold(toSource(tidy(flatten())), []);
    record(text, tokens, positions.length ? positions : [text.length]);
    input.dispatchEvent(new Event("input"));
  });
  document.addEventListener("compositionend", event => {
    composing = false;
    if (active && event.target === root) edit(items => items);
    else if (event.target === input || event.target === $("pending-attachments")) {
      input.dispatchEvent(new InputEvent("input", { inputType: "insertText" }));
    }
  });

  document.addEventListener("selectionchange", () => {
    if (!active || composing || document.activeElement !== root) return;
    const points = selectionPoints();
    if (!points) return;
    const doc = toSource(flatten(points));
    const [start, end] = unfold(doc, [doc.marks.start, doc.marks.end]).positions;
    if (input.selectionStart !== start || input.selectionEnd !== end) input.setSelectionRange(start, end);
  });

  /** Leave a format at the end of a line, where the browser has nowhere to go. */
  function stepOut() {
    const selection = getSelection()!;
    const { anchorNode: node, anchorOffset: offset } = selection;
    if (!selection.isCollapsed || node?.nodeType !== Node.TEXT_NODE || offset < (node as Text).data.length) return false;
    let edge = node;
    while (edge.parentNode !== root && meta.get(edge.parentNode!)?.open && !edge.nextSibling) edge = edge.parentNode!;
    if (edge === node || edge.nextSibling) return false;
    selection.collapse(edge.parentNode, edge.parentNode!.childNodes.length);
    return true;
  }

  // Menus, history and sending listen on the textarea. Let them see each key first.
  root.addEventListener("keydown", event => {
    if (event.target !== root || composing || event.isComposing || event.keyCode === 229) return;
    const { key: pressed, code, ctrlKey, metaKey, altKey, shiftKey, repeat } = event;
    const copy = new KeyboardEvent("keydown", { bubbles: pressed === "Enter", cancelable: true, key: pressed, code, ctrlKey, metaKey,
      altKey, shiftKey, repeat, modifierAltGraph: event.getModifierState("AltGraph") });
    input.dispatchEvent(copy);
    if (copy.defaultPrevented) return event.preventDefault();
    if (pressed === "ArrowRight" && !ctrlKey && !metaKey && !altKey && !shiftKey && stepOut()) return event.preventDefault();
    if (!(ctrlKey || metaKey) || altKey) return;
    const letter = pressed.toLowerCase();
    if (letter !== "z" && letter !== "y") return;
    event.preventDefault();
    if (letter === "z" && !shiftKey) travel(undo, redo);
    else travel(redo, undo);
  });

  for (const type of ["copy", "cut"] as const) root.addEventListener(type, event => {
    const points = selectionPoints();
    if (!points || getSelection()!.isCollapsed) return;
    event.preventDefault();
    event.clipboardData!.setData("text/plain", unfold(toSource(tidy(selectedItems(flatten(points))))).text);
    if (type === "cut") edit(items => items);
  });

  const folded = () => fold(input.value, pendingContext(), [input.selectionStart, input.selectionEnd]);
  const chipsOf = (tokens: ContextToken[]): Chip[] => tokens.map(token => ({ token }));
  // Nothing has an undefined source, so the first call always fills it.
  let checked = {} as CheckedFormats;
  function formats() {
    const { source } = folded();
    const context = pendingContext();
    const tokens = context.length ? context : undefined;
    if (checked.source !== source || checked.tokens !== tokens) checked = { source, tokens, ...formatsOf(source, chipsOf(context)) };
    return checked;
  }
  function refreshToggle() {
    toggle.hidden = !active && !formats().any;
    const label = active ? "Show raw Markdown" : "Show formatted Markdown";
    if (toggle.ariaLabel === label) return;
    toggle.ariaLabel = toggle.title = label;
    toggle.querySelector("use")!.setAttribute("href", active ? "#i-raw" : "#i-markdown");
  }
  toggle.onclick = () => {
    override = active ? "raw" : "rich";
    rerender();
    focusComposer();
  };

  /**
   * `restore` opens another draft and `type` follows the user's own input. Both
   * format Markdown. `sync` is a change made by the app, and `keep` an edit in place.
   */
  function shouldFormat(nextKey: string, mode: RenderMode) {
    if (nextKey !== key || mode === "restore" || !input.value) override = undefined;
    const same = nextKey === key;
    key = nextKey;
    if (!input.value || override === "raw") return false;
    if (override === "rich" || (mode === "keep" && active && same)) return true;
    return mode === "restore" || mode === "type" ? formats().rich : active && same && formats().any;
  }

  return {
    root,
    get active() { return active; },
    /** Whether the user's last input in a plain draft completed some Markdown. */
    wants(inputType?: string) {
      if (!input.value) override = undefined;
      refreshToggle();
      if (!inputType || composing || active || override === "raw") return false;
      return formats().rich;
    },
    /** Show the draft here if it is formatted. Otherwise the plain editors take over. */
    render(nextKey: string, mode: RenderMode) {
      const previous = key;
      const format = shouldFormat(nextKey, mode);
      if (!format) {
        active = false;
        root.hidden = true;
        root.replaceChildren();
        undo = [];
        redo = [];
        refreshToggle();
        return false;
      }
      if (!active || previous !== key) [undo, redo] = [[], []];
      else if (!traveling && shown.text !== input.value) remember("app");
      active = true;
      root.hidden = false;
      const { source, positions } = folded();
      const drawn = draw(source, chipsOf(pendingContext()), positions);
      record(drawn.text, drawn.tokens, drawn.positions);
      refreshToggle();
      return true;
    },
    focus(options?: FocusOptions) {
      root.focus(options);
      if (document.activeElement !== root) return;
      const { positions } = folded();
      const { lines } = toSource(flatten());
      select(...positions.map(position => {
        const line = Math.max(0, lines.findLastIndex(({ start }) => start <= position));
        return { line, offset: Math.min(position, lines[line].end) - lines[line].start };
      }) as [Place, Place]);
    },
    /** Take a paste that contains Markdown, or any paste into the formatted editor. */
    paste(text: string) {
      if (!text) return false;
      if (active) {
        insert(text);
        return true;
      }
      if (override === "raw" || !formatsOf(text).any) return false;
      override = "rich";
      replaceRange({ start: input.selectionStart, end: input.selectionEnd }, text);
      return true;
    },
  };
}
