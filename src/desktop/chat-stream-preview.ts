import { marked, type Token, type Tokens, type TokensList } from "marked";
import type { StreamingRedactorUpdate } from "../sessions/streaming-redactor.js";

// One 60 Hz frame out of the 80 ms between paints. A single slow paint (e.g.
// the first layout or a GC pause) should not change how an answer streams.
export const RENDER_INTERVAL_MS = 80;
const PAINT_BUDGET_MS = 16;
const LARGE_ANSWER = 40_000;
// Keep short answers interactive even when the first two layouts are slow.
const SLOW_ANSWER = 6_000;

// Keep the text node across paints. A snapshot invalidates the entire
// prefix even when more deltas arrive before the next paint, while a
// bounded tail trim only replaces from `dirtyFrom` to the end.
export function applyStreamUpdate(current: string, data: StreamingRedactorUpdate) {
  if (typeof data.text === "string") return { value: data.text, replaced: true, dirtyFrom: undefined };
  const delta = typeof data.delta === "string" ? data.delta : "";
  const trim = Number.isInteger(data.trim) && data.trim! > 0 ? data.trim! : 0;
  if (!trim) return { value: current + delta, replaced: false, dirtyFrom: undefined };
  const cut = Math.max(0, current.length - trim);
  return { value: current.slice(0, cut) + delta, replaced: false, dirtyFrom: cut };
}

export function renderPlainStream(container: Element, text: string, node: Text | null, renderedLen: number, replaced: boolean,
  dirtyFrom: number | undefined) {
  // An empty correction can restore the Thinking label between two paints.
  if (node?.parentNode !== container) node = null;
  if (!replaced && node && dirtyFrom !== undefined && dirtyFrom <= renderedLen) {
    const cut = Math.max(0, Math.min(dirtyFrom, node.length));
    node.replaceData(cut, node.length - cut, text.slice(cut));
    return node;
  }
  if (!replaced && node && text.length >= renderedLen) {
    node.appendData(text.slice(renderedLen));
    return node;
  }
  node = document.createTextNode(text);
  container.replaceChildren(node);
  return node;
}

interface Prefix {
  source: string;
  body: HTMLElement;
  end: Element;
}

export type RenderAnswer = (container: HTMLElement, text: string, assistant: boolean, streaming: AnswerPreview) => void;

type Render = (tokens: Token[]) => HTMLElement;

/** Explicit links and formatting distinguish Markdown from literal chat prose. */
export function formattedBlock(token: Token) {
  if (token.type === "space") return false;
  if (token.type !== "paragraph") return true;
  return token.tokens!.some(part => part.type === "link"
    ? part.raw.startsWith("[") || part.raw.startsWith("<")
    : ["strong", "em", "del", "codespan", "br", "image"].includes(part.type));
}

/** Only an explicit ```markdown or ```md fence is a document. */
export function isMarkdownFence(token: Token): token is Tokens.Code {
  return token.type === "code" && /^(md|markdown)$/i.test(token.lang?.trim().split(/\s+/)[0] ?? "");
}

// One long paragraph may never have a block boundary. Re-lex it (a later
// delimiter can change emphasis anywhere), but only build DOM for the part
// that changed. Limit this to tokens with a one-to-one mapping to DOM nodes.
// In particular linkification can turn a single text token into many nodes.
function inlineParts(tokens: TokensList) {
  const block = tokens[0];
  if (tokens.length !== 1 || block.type !== "paragraph" || !block.tokens || !formattedBlock(block)) return;
  if (block.tokens.every(part => part.type === "strong" || part.type === "em" || part.type === "codespan"
    || part.type === "del" || part.type === "br" || part.type === "link"
    || part.type === "text" && !/(?:\.\w|:\/\/|&)/.test(part.raw))) return block.tokens;
}

function patchParagraph(body: HTMLElement, previous: Token[], tokens: TokensList, render: Render) {
  const parts = inlineParts(tokens);
  const paragraph = body.firstElementChild;
  if (!parts || !paragraph || paragraph.childNodes.length !== previous.length) return false;
  let common = 0;
  while (common < previous.length && common < parts.length && previous[common].type === parts[common].type
    && previous[common].raw === parts[common].raw) common++;
  if (!common) return false;
  const tail = render([{ ...tokens[0], tokens: parts.slice(common) }]).firstElementChild;
  while (paragraph.childNodes.length > common) paragraph.lastChild!.remove();
  if (tail) paragraph.append(...tail.childNodes);
  return true;
}

/** State belongs to one response, including across a transport reconnect. */
export class AnswerPreview {
  text = "";
  private replaced = false;
  private dirtyFrom?: number;
  private rendered = 0;
  private plainNode: Text | null = null;
  private compact?: { source: string; node: HTMLElement };
  private slowPaints = 0;
  private prefix?: Prefix;
  private inline?: { body: HTMLElement; parts: Token[] };

  update(data: StreamingRedactorUpdate) {
    const next = applyStreamUpdate(this.text, data);
    this.text = next.value;
    this.replaced ||= next.replaced;
    if (next.dirtyFrom !== undefined) this.dirtyFrom = Math.min(this.dirtyFrom ?? Infinity, next.dirtyFrom);
  }

  draw(stage: HTMLElement, render: RenderAnswer, following: HTMLElement | null, fragment = false) {
    if (!this.replaced && this.dirtyFrom === undefined && this.text.length === this.rendered) return;
    const restoreSelection = rememberSelection(stage);
    // Switching changes the height of what is already shown, so switch early only while the reader follows the end.
    const compact = fragment || this.compact && !this.replaced || this.text.length > LARGE_ANSWER ||
      this.incremental && this.text.length >= SLOW_ANSWER && Boolean(following);
    if (compact && this.text.trim()) {
      if (this.compact && !this.text.startsWith(this.compact.source)) this.compact = undefined;
      this.compact ??= this.startCompact(stage, fragment ? undefined : this.prefix);
    } else this.compact = undefined;
    const plain = Boolean(this.compact) || this.literal(this.text);
    stage.classList.toggle("stream-text", plain);
    stage.classList.toggle("chat-text", plain && (!this.compact || this.compact.node === stage));
    if (plain) {
      // Use exactly the delivered source after the retained blocks. The
      // same Text node handles appends and bounded redaction corrections.
      const offset = this.compact?.source.length ?? 0;
      this.prefix = this.inline = undefined;
      this.plainNode = renderPlainStream(this.compact?.node ?? stage, this.text.slice(offset), this.plainNode,
        this.rendered - offset, this.replaced, this.dirtyFrom === undefined ? undefined : this.dirtyFrom - offset);
    } else {
      this.plainNode = null;
      if (this.text.trim()) {
        const start = performance.now();
        render(stage, this.text, true, this);
        // Include layout only when the caller will read it to follow the
        // answer anyway. Do not charge a reasoning paint to this response.
        if (following && !this.incremental) void following.scrollHeight;
        this.recordPaint(performance.now() - start);
      } else {
        // showThinking already replaced the old preview synchronously.
        this.inline = this.prefix = undefined;
      }
    }
    restoreSelection?.(stage);
    this.rendered = this.text.length;
    this.replaced = false;
    this.dirtyFrom = undefined;
  }

  private startCompact(stage: HTMLElement, prefix?: Prefix) {
    // Keep completed paragraphs in place, including the reader's links
    // and selection. No further updates need to re-render these blocks.
    if (prefix?.body.parentElement === stage && this.text.startsWith(prefix.source)) {
      while (prefix.end.nextSibling) prefix.end.nextSibling.remove();
      const node = document.createElement("div");
      node.className = "chat-text";
      prefix.body.append("\n", node);
      return { source: prefix.source, node };
    }
    return { source: "", node: stage };
  }

  get incremental() { return this.slowPaints >= 2; }

  recordPaint(elapsed: number) {
    if (!this.incremental) this.slowPaints = elapsed > PAINT_BUDGET_MS ? this.slowPaints + 1 : 0;
  }

  // Before the compact switch, skip Markdown only for a single line
  // that already renders as plain prose with no links.
  literal(text: string) {
    if (!this.incremental && text.length < SLOW_ANSWER && !(this.plainNode && !this.replaced)) return false;
    return Boolean(text.trim()) && !/[^\p{L}\p{M}\p{N} .,!?'-]|\.\w|^(?: {4}| {0,3}(?:-{3,}|(?:-|\d{1,9}\.)(?: |$)))/u.test(text);
  }

  /**
   * Only a blank line after a complete block is a safe cut. A paragraph
   * can still become a heading or table, and a list, quote or fence can
   * continue across blank lines. Keep their entire open tail in the lexer.
   */
  remember(body: HTMLElement, source: string, tokens: TokensList, previous?: Prefix) {
    this.prefix = previous;
    this.inline = undefined;
    if (!body.classList.contains("markdown") || Object.keys(tokens.links).length) return;
    if (!previous) {
      const parts = inlineParts(tokens);
      if (parts) this.inline = { body, parts };
    }
    let end = previous?.end;
    let formatted = Boolean(previous);
    let offset = 0;
    let cut = 0;
    let last: Element | undefined;
    for (const token of tokens) {
      if (!source.startsWith(token.raw, offset)) break;
      offset += token.raw.length;
      if (token.type === "space") {
        if (end && formatted && token.raw.includes("\n\n")) {
          // Marked includes the indentation of the next line in a space token.
          cut = offset - (token.raw.length - token.raw.lastIndexOf("\n") - 1);
          last = end;
        }
        continue;
      }
      // Inline HTML can carry lexer state (e.g. an unmatched <a>) into the next paragraph.
      if (!["paragraph", "heading", "hr"].includes(token.type) || token.raw.includes("<")) break;
      formatted ||= formattedBlock(token);
      end = (end ? end.nextElementSibling : body.firstElementChild) ?? undefined;
      if (!end) break;
    }
    if (last) this.prefix = { source: (previous?.source ?? "") + source.slice(0, cut), body, end: last };
  }

  patch(container: Element, text: string, render: Render) {
    const { prefix, inline } = this;
    this.prefix = this.inline = undefined;
    if (!prefix && !inline) return false;
    if (!this.incremental && !container.contains(document.activeElement)
      && !document.getSelection()?.containsNode(container, true)) return false;
    if (inline && inline.body.parentElement === container) {
      const tokens = marked.lexer(text);
      if (!patchParagraph(inline.body, inline.parts, tokens, render)) return false;
      this.remember(inline.body, text, tokens);
      return true;
    }
    if (!prefix || prefix.body.parentElement !== container || !text.startsWith(prefix.source)) return false;
    const tail = text.slice(prefix.source.length);
    const tokens = marked.lexer(tail);
    // Reference definitions can change links anywhere in the document.
    // Fenced Markdown documents own their own surfaces and Raw controls.
    if (Object.keys(tokens.links).length || tokens.some(isMarkdownFence)) return false;
    const next = render(tokens);
    while (prefix.end.nextSibling) prefix.end.nextSibling.remove();
    prefix.body.append("\n", ...next.childNodes);
    this.remember(prefix.body, tail, tokens, prefix);
    return true;
  }
}

/** Replacing an open reasoning disclosure can make the browser scroll by
 * its entire height. Keep the visible block in place even if code above
 * it collapses on commit. A reader above the answer keeps the old offset. */
export function rememberAnswerPosition(scroll: HTMLElement, stage: HTMLElement) {
  const top = scroll.scrollTop;
  const bodies = stage.querySelectorAll(":scope > .markdown");
  const y = scroll.getBoundingClientRect().top;
  for (const [part, body] of bodies.entries()) {
    const bounds = body.getBoundingClientRect();
    if (bounds.top >= y || bounds.bottom <= y) continue;
    // The blocks are in document order. Do not measure the whole answer.
    let index = 0, end = body.children.length;
    while (index < end) {
      const middle = Math.floor((index + end) / 2);
      if (body.children[middle].getBoundingClientRect().bottom <= y) index = middle + 1;
      else end = middle;
    }
    const anchor = body.children[index];
    if (anchor) {
      const before = anchor.getBoundingClientRect().top;
      return (node: HTMLElement | null) => {
        const after = node?.querySelectorAll(":scope > .markdown")[part]?.children[index];
        if (after?.tagName === anchor.tagName) scroll.scrollTop += after.getBoundingClientRect().top - before;
        else scroll.scrollTop = top;
      };
    }
  }
  const answer = stage.getBoundingClientRect();
  return (node: HTMLElement | null) => {
    if (node?.isConnected && answer.top < y && answer.bottom > y) {
      scroll.scrollTop += node.getBoundingClientRect().top - answer.top;
    } else scroll.scrollTop = top;
  };
}

// Saved message actions and activity rows can move the response even at
// the same scrollTop. A restored preview lives directly under messages
// until its saved answer takes its place in the last turn.
export function rememberTranscriptPosition(scroll: HTMLElement, messages: HTMLElement, follow: boolean) {
  const lastAnswer = () => messages.querySelector<HTMLElement>(":scope > .restored-response") ??
    messages.querySelector<HTMLElement>(":scope > .chat-turn:last-of-type > .message.assistant > .assistant-response:last-of-type");
  const answer = lastAnswer();
  const top = scroll.scrollTop;
  const position = answer && !follow ? rememberAnswerPosition(scroll, answer) : null;
  const selection = answer && rememberSelection(answer);
  return () => {
    const current = position || selection ? lastAnswer() : null;
    if (current) selection?.(current);
    if (follow) scroll.scrollTop = scroll.scrollHeight;
    else if (position) position(current);
    else scroll.scrollTop = top;
  };
}

/** A reparse can still replace the selected tail. Re-select only if the
 * same text remains at the same offsets, never a redaction replacement. */
export function rememberSelection(root: Element) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return;
  const range = selection.getRangeAt(0);
  const selected = range.toString();
  const before = range.cloneRange();
  before.setStart(root, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length;
  const backwards = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset;
  return (next: Element) => {
    if (!next.isConnected || !selected || selection.toString() === selected) return;
    const walker = document.createTreeWalker(next, NodeFilter.SHOW_TEXT);
    const restored = document.createRange();
    let offset = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const end = offset + node.length;
      if (offset <= start && start < end) restored.setStart(node, start - offset);
      if (end >= start + selected.length) {
        restored.setEnd(node, start + selected.length - offset);
        if (restored.toString() !== selected) return;
        const from = [restored.startContainer, restored.startOffset] as const;
        const to = [restored.endContainer, restored.endOffset] as const;
        if (backwards) selection.setBaseAndExtent(...to, ...from);
        else selection.setBaseAndExtent(...from, ...to);
        return;
      }
      offset = end;
    }
  };
}
