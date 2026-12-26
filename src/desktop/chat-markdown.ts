import { marked } from "marked";
import type { HLJSApi } from "highlight.js";
import type { Token, Tokens } from "marked";
import { linkify } from "./chat-links.js";
import type { ButtonFn, DesktopState, DomQuery, ElFn, IconFn, ModalFn, Notice, PermissionPreset, ProjectRecord } from "./renderer-types.js";

/** Forward vertical wheel events at a scroll container's edge to the nearest outer scroller. */
export function chainEdgeWheel(target: HTMLElement): void {
  target.addEventListener("wheel", event => {
    if (event.ctrlKey || !event.deltaY || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const dy = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaMode === 2 ? event.deltaY * target.clientHeight : event.deltaY;
    const max = target.scrollHeight - target.clientHeight;
    const atEdge = max <= 1 || (dy < 0 && target.scrollTop <= 0) || (dy > 0 && target.scrollTop >= max - 1);
    if (!atEdge) return;
    const outer = target.closest(".chat-scroll, .document-scroll, #sidechat-history, .review-scroll, .settings-detail");
    if (!outer || outer.scrollHeight <= outer.clientHeight + 1) return;
    event.preventDefault();
    outer.scrollTop += dy;
  }, { passive: false });
}

/** Numbers the fences of one message, so that each keeps its own view settings. */
interface FenceScope { messageKey: string; index: number }

/** What the reader changed on a code block. */
interface CodeViewSettings { wrap?: boolean; split?: boolean; collapsed?: boolean; height?: number }
interface CodeView extends CodeViewSettings { save(change: CodeViewSettings): void }

type CodeAction = "wrap" | "diff" | "open" | "insert" | "run" | "collapse";
type ChatSegment = { prose: Token[]; fence?: undefined } | { fence: Tokens.Code; prose?: undefined };

export interface ChatMarkdownDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  copyIcon(source: () => string, label: string): HTMLButtonElement;
  state: Pick<DesktopState, "picking"> & { session?: { id: string } | null };
  hljs: HLJSApi;
  notice: Notice;
  modal: ModalFn;
  activeProject(): ProjectRecord | undefined;
  activePermissionPreset(): PermissionPreset;
  composerKey(): string;
  safeFenceFor(code: string): string;
  syncDraft(): void;
  focusComposer(): void;
  openCodeComposer(options: { initialCode: string; lang: string }): void;
  insertCodeBlock(): void;
  // Mounted later, so these are read when they are needed.
  readonly workbench: { openFile(path: string): unknown };
  readonly codeComposer: { open: boolean };
}

export function codeOnly(tokens: Token[]) {
  return tokens.some(token => token.type === "code") &&
    tokens.every(token => token.type === "code" || token.type === "space");
}

export function createChatMarkdown(deps: ChatMarkdownDeps) {
  const {
    $, el, button, icon, copyIcon, state, hljs, notice, modal, activeProject, activePermissionPreset,
    composerKey, safeFenceFor, syncDraft, focusComposer, openCodeComposer, insertCodeBlock,
  } = deps;

  const renderer = new marked.Renderer();
  const escapeText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  renderer.html = ({ text }) => escapeText(text);
  renderer.image = ({ text }) => escapeText(text);

  const allowedTags = new Set("P BR H1 H2 H3 H4 H5 H6 UL OL LI BLOCKQUOTE HR PRE CODE EM STRONG DEL TABLE THEAD TBODY TR TH TD A".split(" "));
  const languageMarks = new Map<string | undefined, [mark: string, title: string, symbol?: string]>([
    ["javascript", ["JS", "JavaScript", "javascript"]], ["typescript", ["TS", "TypeScript", "typescript"]],
    ["python", ["Py", "Python", "python"]], ["bash", [">_", "Bash", "terminal"]], ["shell", [">_", "Shell", "terminal"]],
    ["json", ["{}", "JSON", "json"]], ["markdown", ["M↓", "Markdown", "markdown"]],
    ["css", ["#", "CSS"]], ["xml", ["<>", "XML"]], ["html", ["<>", "HTML"]],
    ["rust", ["Rs", "Rust", "rust"]], ["go", ["Go", "Go"]], ["sql", ["DB", "SQL"]],
  ]);
  function codeLabel(language?: string) {
    const name = language?.toLowerCase();
    const canonical = ({ __proto__: null, js: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript",
      py: "python", sh: "bash", md: "markdown" } as Record<string, string | null | undefined>)[name!] ?? name;
    const [mark, title, symbol] = languageMarks.get(canonical) ?? ["</>", hljs.getLanguage(name || "")?.name || language || "Code"];
    const label = el("span", title, "code-language");
    if (symbol) label.prepend(icon(symbol));
    label.dataset.mark = mark;
    label.dataset.language = canonical || "plain";
    return label;
  }

  function setDocumentMode(card: Element | undefined, showRaw: boolean) {
    if (!card) return;
    card.querySelector<HTMLElement>(":scope > .markdown")!.hidden = showRaw;
    card.querySelector<HTMLElement>(":scope > .markdown-source")!.hidden = !showRaw;
    const [formatted, raw] = card.querySelectorAll(":scope > .markdown-header .markdown-modes button");
    formatted.setAttribute("aria-pressed", String(!showRaw));
    raw.setAttribute("aria-pressed", String(showRaw));
  }

  /** Positions of the Markdown surfaces in `root` that currently show their source. */
  function rawCardIndexes(root: ParentNode) {
    return [...root.querySelectorAll(".markdown-card")]
      .flatMap((card, index) => card.querySelector<HTMLElement>(":scope > .markdown")!.hidden ? [index] : []);
  }

  function restoreRawCards(root: ParentNode, indexes?: Iterable<number>) {
    const cards = root.querySelectorAll(".markdown-card");
    for (const index of indexes ?? []) setDocumentMode(cards[index], true);
  }

  function markdownCard() {
    const card = el("section", undefined, "markdown-card");
    card.setAttribute("aria-label", "Markdown document");
    const header = el("header", undefined, "markdown-header");
    const title = el("strong", "Markdown", "markdown-title");
    title.prepend(icon("markdown"));
    const body = el("div", undefined, "markdown");
    const raw = el("pre", undefined, "markdown-source");
    const group = el("div", undefined, "markdown-modes");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Document view");
    for (const [label, symbol, showRaw] of [["Formatted", "file", false], ["Raw", "raw", true]] as const) {
      const control = button(undefined, () => setDocumentMode(card, showRaw), "msg-action");
      control.title = label;
      control.setAttribute("aria-label", label);
      control.append(icon(symbol));
      group.append(control);
    }
    // Read the latest source even when the response is still streaming.
    header.append(title, group, copyIcon(() => raw.textContent, "Copy Markdown"));
    card.append(header, body, raw);
    setDocumentMode(card, false);
    return card;
  }

  // Show leading YAML front matter (as in SKILL.md) as a YAML panel instead of
  // letting its closing `---` turn the last field into a setext heading.
  function frontMatterAsCode(source: string) {
    const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
    if (!match) return source;
    const longest = Math.max(0, ...Array.from(match[1].matchAll(/`+/g), run => run[0].length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    return `${fence}yaml\n${match[1]}\n${fence}\n\n${source.slice(match[0].length)}`;
  }

  /** Fill a Markdown surface with one fenced document; unchanged sources keep their DOM. */
  function fillMarkdownCard(card: Element, source: string, streaming = false, scope?: FenceScope) {
    const raw = card.querySelector(":scope > .markdown-source")!;
    if (raw.textContent === source && card.querySelector(":scope > .markdown")!.hasChildNodes()) return;
    card.querySelector(":scope > .markdown")!.replaceChildren(...renderMarkdown(marked.lexer(frontMatterAsCode(source)), streaming, scope).childNodes);
    raw.textContent = source;
  }

  function standaloneCode(tokens: Token[], streaming = false, scope?: FenceScope) {
    const blocks = renderMarkdown(tokens, streaming, scope);
    blocks.className = "standalone-code";
    return blocks;
  }

  // Plain prose stays literal text. Any block structure, inline formatting or
  // explicit link renders as Markdown in the ordinary chat layout. GFM's
  // implicit URL links do not count.
  function markdownKind(tokens: Token[]) {
    if (codeOnly(tokens)) return "code";
    const formatted = tokens.some(token => {
      if (token.type === "space") return false;
      if (token.type !== "paragraph") return true;
      return token.tokens!.some(part => part.type === "link"
        ? part.raw.startsWith("[") || part.raw.startsWith("<")
        : ["strong", "em", "del", "codespan", "br", "image"].includes(part.type));
    });
    return formatted ? "markdown" : "plain";
  }

  function proseBody(tokens: Token[], text: string, streaming: boolean, scope?: FenceScope) {
    const kind = markdownKind(tokens);
    if (kind === "code") return standaloneCode(tokens, streaming, scope);
    return linkify(kind === "plain" ? el("div", text, "chat-text") : renderMarkdown(tokens, streaming, scope), icon);
  }

  /** Only an explicit ```markdown or ```md fence is a document; nothing else is. */
  function isMarkdownFence(token: Token): token is Tokens.Code {
    return token.type === "code" && /^(md|markdown)$/i.test(token.lang?.trim().split(/\s+/)[0] ?? "");
  }

  /** Split assistant tokens into prose runs and Markdown fences, in order. */
  function chatSegments(tokens: Token[]) {
    const segments: ChatSegment[] = [];
    let prose: Token[] = [];
    const flush = () => {
      if (prose.some(token => token.type !== "space")) segments.push({ prose });
      prose = [];
    };
    for (const token of tokens) {
      if (isMarkdownFence(token)) {
        flush();
        segments.push({ fence: token });
      } else prose.push(token);
    }
    flush();
    return segments;
  }

  function renderChatContent(container: Element, text: string, assistant: boolean, streaming = false, messageKey?: string | null) {
    // All segments of one message share a fence counter, including embedded documents.
    const scope = (messageKey && { messageKey, index: 0 }) as FenceScope | undefined;
    const tokens = marked.lexer(text);
    const segments = assistant ? chatSegments(tokens) : [];
    if (!segments.some(segment => segment.fence)) {
      const body = proseBody(tokens, assistant ? text.trimEnd() : text, streaming, scope);
      if (streaming) container.replaceChildren(body);
      else container.append(body);
      return;
    }

    // Each fenced document gets its own surface. Prose before, between and
    // after them stays in the ordinary chat layout.
    const reuse = streaming ? [...container.querySelectorAll(":scope > .markdown-card")] : [];
    const nodes = segments.map(segment => {
      if (segment.fence) {
        const card = reuse.shift() ?? markdownCard();
        fillMarkdownCard(card, segment.fence.text, streaming, scope);
        return card;
      }
      const node = proseBody(segment.prose, segment.prose.map(token => token.raw).join("").trim(), streaming, scope);
      node.classList.add("document-prose");
      return node;
    });
    if (!streaming) {
      container.append(...nodes);
      return;
    }
    // Keep existing surfaces in place so their mode, focus and selection
    // survive streaming updates; replace only the prose around them.
    const keep = new Set<Node>(nodes);
    for (const child of [...container.childNodes]) if (!keep.has(child)) child.remove();
    let cursor = container.firstChild;
    for (const node of nodes) {
      if (node === cursor) cursor = cursor.nextSibling;
      else container.insertBefore(node, cursor);
    }
  }

  function markdown(text: string) {
    return renderMarkdown(marked.lexer(text));
  }

  // Rebuild line spans from the highlighter DOM. Multi-line tokens keep their
  // classes across newlines, and neither the gutter nor the toolbar enters Copy.
  // Fences without a language are guessed among common grammars. A weak guess
  // (command output, prose, short snippets) stays plain.
  const AUTO_LANGUAGES = ["bash", "javascript", "typescript", "python", "json", "yaml", "css", "xml", "sql", "rust", "go",
    "java", "c", "cpp", "csharp", "php", "ruby", "diff", "ini"];
  const AUTO_MIN_RELEVANCE = 4;
  function codeLines(text: string, language: string, kind: string) {
    const code = el("code");
    const source = el("code", text);
    if (kind === "code" && language && text.length < 100000 && hljs.getLanguage(language))
      source.innerHTML = hljs.highlight(text, { language, ignoreIllegals: true }).value;
    else if (kind === "code" && !language && text.length < 20000) {
      const guess = hljs.highlightAuto(text, AUTO_LANGUAGES);
      if (guess.language && guess.relevance >= AUTO_MIN_RELEVANCE) source.innerHTML = guess.value;
    }
    let line = el("span", undefined, "code-line");
    code.append(line);
    function visit(node: Node, classes: string) {
      if (node.nodeType !== Node.TEXT_NODE) {
        for (const child of node.childNodes) visit(child, [classes, (node as Element).className].filter(Boolean).join(" "));
        return;
      }
      (node as Text).data.split("\n").forEach((value, index) => {
        if (index) {
          line = el("span", undefined, "code-line");
          code.append("\n", line);
        }
        if (value) line.append(classes ? el("span", value, classes) : value);
      });
    }
    visit(source, "");
    if (kind === "diff") {
      let row = 1, removed = 0, headers = 0;
      for (const item of code.children as HTMLCollectionOf<HTMLElement>) {
        const value = item.textContent;
        const prefix = value[0];
        // "--- a/file" and "+++ b/file" name the files. Alone, either is a change.
        if (value.startsWith("--- ") && item.nextElementSibling?.textContent.startsWith("+++ ")) headers = 2;
        const side = headers-- > 0 || value.startsWith("@@") ? "meta" : prefix === "+" ? "add" : prefix === "-" ? "remove" : "both";
        item.dataset.side = side;
        if (side === "remove") removed++;
        else if (side !== "add") removed = 0;
        const paired = side === "add" && removed;
        item.style.setProperty("--diff-row", String(paired ? row - removed : row));
        if (paired) removed--;
        else row++;
      }
    }
    return code;
  }

  // The transcript is rebuilt when a run ends. Keep what the reader changed.
  const codeViews = new Map<string, CodeViewSettings>();
  try { for (const entry of JSON.parse(sessionStorage.getItem("penguin.codeViews") || "[]") as Array<[string, CodeViewSettings]>) codeViews.set(...entry); } catch { /* Private window. */ }
  function codeView(text: string, info: string, occurrence?: string): CodeView {
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash, 31) + text.charCodeAt(i) | 0;
    const legacy = [state.session?.id, info, text.length, hash].join(":");
    const key = occurrence ? legacy + ":" + occurrence : legacy;
    return { ...(codeViews.get(key) ?? codeViews.get(legacy)), save(change) {
      Object.assign(this, change);
      codeViews.delete(key);
      codeViews.set(key, { wrap: this.wrap, split: this.split, collapsed: this.collapsed, height: this.height });
      if (codeViews.size > 200) codeViews.delete(codeViews.keys().next().value!);
      try { sessionStorage.setItem("penguin.codeViews", JSON.stringify([...codeViews])); } catch { /* This window only. */ }
    } };
  }

  // Keep terminal colors while showing only the first lines of an output.
  function firstLines(nodes: Node[], count: number) {
    const lines: Node[] = [];
    for (const node of nodes) {
      const copy = node.cloneNode(true);
      const parts = copy.textContent!.split("\n");
      lines.push(copy);
      if (parts.length > count) {
        copy.textContent = parts.slice(0, count).join("\n");
        break;
      }
      count -= parts.length - 1;
    }
    return lines;
  }

  function codeWindow(raw: string, info = "", streaming = false, output?: HTMLElement, occurrence?: string) {
    const text = output ? raw.replace(/\n$/, "") : raw;
    const [first, second] = info.trim().split(/\s+/);
    const title = /^(?:file|path)=/.test(first) || first.includes(".") ? first : second;
    const target = title ?? (/^(diff|patch)$/i.test(first) && /^\+\+\+ (?:b\/)?([^\s]+)/m.exec(text)?.[1]);
    const path = target && target.replace(/^(?:file|path)=/, "").replace(/^["']|["']$/g, "");
    const filename = path && /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+\.[\w-]+$/.test(path) ? path : "";
    const language = (title === first ? filename.split(".").pop()! : first).toLowerCase();
    const lines = text.split("\n");
    const diff = ["diff", "patch"].includes(language) || (!language && lines.some(line => /^[+-]/.test(line)) &&
      lines.every(line => !line || /^(?:[+ -]|@@)/.test(line)));
    const kind = output ? language : diff ? "diff" : ["log", "output"].includes(language) ? language : "code";
    const block = el("div", undefined, "code-block shard");
    Object.assign(block.dataset, { kind, language, state: streaming ? "streaming" : "ready" });
    const head = el("div", undefined, "code-head");
    head.append(codeLabel(language || (kind === "code" ? "" : kind)));
    if (filename) head.append(el("span", filename, "code-title"));
    head.append(el("span", streaming ? "Writing…" : lines.length + (lines.length === 1 ? " line" : " lines"), "code-meta"));
    const actions = el("div", undefined, "code-actions");
    actions.setAttribute("role", "group");
    actions.ariaLabel = "Code actions";
    head.append(actions);
    const pre = output ?? el("pre");
    pre.classList.add("code-viewport");
    pre.tabIndex = 0;
    pre.setAttribute("role", "region");
    pre.ariaLabel = filename || language || kind;
    chainEdgeWheel(pre);
    block.append(head, pre);
    const copy = copyIcon(() => raw, "Copy code");
    copy.dataset.codeAction = "copy";
    actions.append(copy);
    function setActionIcon(control: HTMLElement, glyph: string, label: string) {
      control.replaceChildren(icon(glyph));
      control.title = label;
      control.setAttribute("aria-label", label);
    }
    function action(name: CodeAction, label: string, handler: () => void) {
      const control = button(undefined, handler, "quiet-button");
      setActionIcon(control, ({ open: "workbench", run: "terminal", collapse: "up" } as Partial<Record<CodeAction, string>>)[name] ?? name, label);
      control.dataset.codeAction = name;
      actions.append(control);
      return control;
    }
    const view = codeView(streaming ? "" : text, info, occurrence);
    function toggle(name: CodeAction, label: string, yes: string, no: string, key: "wrap" | "split", initial = false) {
      const control = action(name, label, () => {
        view.save({ [key]: !view[key] });
        set();
      });
      function set() {
        block.dataset[name] = view[key] ? yes : no;
        control.setAttribute("aria-pressed", String(view[key]));
      }
      view[key] ??= initial;
      set();
    }
    toggle("wrap", "Wrap long lines", "on", "off", "wrap", ["log", "output"].includes(kind));
    if (streaming) {
      block.dataset.collapsed = "false";
      pre.append(el("code", text));
      return block;
    }
    if (kind === "diff") toggle("diff", "Show diff side by side", "split", "unified", "split");
    if (filename) action("open", "Open in Files", () => deps.workbench.openFile(filename));
    if (!output && !["log", "output"].includes(kind)) {
      const insert = (run: boolean) => {
        if (deps.codeComposer.open || state.picking || $<HTMLDialogElement>("dialog").open) return notice("Finish the current edit first.", "warning");
        if (run) {
          const owner = composerKey();
          modal("Review shell command", "Insert run request", () => {
            if (owner !== composerKey()) throw new Error("Chat changed. Review the command again.");
            const input = $<HTMLTextAreaElement>("prompt");
            const fence = safeFenceFor(text);
            const request = "\nRun this command in the project workspace:\n" + fence + language + "\n" + text + "\n" + fence + "\n";
            if (input.value.length + request.length > input.maxLength) throw new Error("Shorten the message first.");
            input.setRangeText(request, input.value.length, input.value.length, "end");
            syncDraft();
            $("dialog").addEventListener("close", () => focusComposer(), { once: true });
          }, [el("pre", text)], [activeProject()?.workspace, activePermissionPreset(), "Review and send from the composer."].filter(Boolean).join(" · "));
        } else {
          openCodeComposer({ initialCode: text, lang: language });
          insertCodeBlock();
        }
      };
      action("insert", "Insert into message", () => insert(false));
      if (["bash", "sh", "shell", "zsh"].includes(language)) action("run", "Review command before inserting a run request", () => insert(true));
    }
    const grip = el("div", undefined, "code-resize");
    grip.tabIndex = 0;
    grip.setAttribute("role", "separator");
    grip.setAttribute("aria-orientation", "horizontal");
    grip.ariaLabel = "Resize code block";
    block.append(grip);
    const describeGrip = (height: number) => {
      grip.setAttribute("aria-valuenow", String(Math.round(height)));
      grip.setAttribute("aria-valuemin", "64");
      grip.setAttribute("aria-valuemax", String(Math.round(innerHeight * 0.7)));
    };
    const resize = (height: number) => {
      const value = Math.max(64, Math.min(innerHeight * 0.7, height));
      pre.style.height = value + "px";
      describeGrip(value);
    };
    const saveHeight = () => view.save({ height: parseFloat(pre.style.height) || undefined });
    grip.title = "Drag to resize. Double-click to reset.";
    grip.onfocus = () => describeGrip(pre.offsetHeight);
    grip.onpointerdown = event => {
      grip.setPointerCapture(event.pointerId);
      const start = pre.offsetHeight - event.clientY;
      grip.onpointermove = move => resize(start + move.clientY);
    };
    grip.onlostpointercapture = () => {
      grip.onpointermove = null;
      saveHeight();
    };
    grip.ondblclick = () => {
      pre.style.height = "";
      saveHeight();
    };
    grip.onkeydown = event => {
      if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      resize(pre.offsetHeight + (event.key === "ArrowUp" ? -24 : 24));
      saveHeight();
    };
    const outputNodes = output ? [...pre.childNodes] : [];
    let collapse: HTMLButtonElement | undefined;
    function setCollapsed(collapsed: boolean) {
      view.save({ collapsed });
      display(collapsed);
    }
    const more = button("", () => {
      setCollapsed(false);
      // This button is now hidden. Continue in the code it revealed.
      pre.focus({ preventScroll: true });
    }, "quiet-button code-foot");
    more.dataset.codeAction = "expand";
    if (lines.length >= 12) {
      collapse = action("collapse", "Collapse", () => setCollapsed(block.dataset.collapsed !== "true"));
      block.append(more);
    }
    function display(collapsed: boolean) {
      block.dataset.collapsed = String(collapsed);
      const visible = collapsed ? (lines.length > 24 ? 24 : 1) : lines.length;
      grip.hidden = collapsed;
      more.hidden = !collapsed;
      pre.style.height = !collapsed && view.height ? view.height + "px" : "";
      if (collapse) {
        setActionIcon(collapse, collapsed ? "down" : "up", collapsed ? "Expand code" : "Collapse code");
        collapse.setAttribute("aria-expanded", String(!collapsed));
        more.textContent = "Show " + (lines.length - visible) + " more lines";
      }
      if (!output) pre.replaceChildren(codeLines(collapsed ? lines.slice(0, visible).join("\n") : text, language, kind));
      else if (collapsed) pre.replaceChildren(...firstLines(outputNodes, visible));
      else pre.replaceChildren(...outputNodes);
    }
    display(lines.length >= 12 && (view.collapsed ?? lines.length > 24));
    return block;
  }

  function renderMarkdown(tokens: Token[], streaming = false, scope?: FenceScope) {
    const body = el("div", undefined, "markdown");
    const fences: Tokens.Code[] = [];
    let codeIndex = 0;
    const local: typeof renderer = Object.create(renderer);
    local.code = token => {
      fences.push(token);
      return "<pre><code></code></pre>";
    };
    const documentFragment = new DOMParser().parseFromString(marked.parser(tokens, { renderer: local }), "text/html").body;
    // Text nodes are done after the first check. Everything below it reads elements.
    function clean(source: Element): Node {
      if (source.nodeType === Node.TEXT_NODE) return document.createTextNode(source.textContent);
      if (!allowedTags.has(source.tagName)) return document.createTextNode(source.getAttribute?.("alt") ?? source.textContent);
      if (source.tagName === "PRE" && source.firstElementChild?.tagName === "CODE") {
        const token = fences[codeIndex++];
        return codeWindow(token.text, token.lang, streaming, undefined, scope && scope.messageKey + ":" + scope.index++);
      }
      const node = el(source.tagName.toLowerCase());
      if (source.tagName === "A") {
        const link = source.getAttribute("href") ?? "";
        if (/^https?:\/\//i.test(link)) {
          (node as HTMLAnchorElement).href = link;
          (node as HTMLAnchorElement).target = "_blank";
          (node as HTMLAnchorElement).rel = "noopener noreferrer";
        }
      }
      if (source.tagName === "OL" && /^\d+$/.test(source.getAttribute("start") ?? "")) (node as HTMLOListElement).start = +source.getAttribute("start")!;
      node.append(...Array.from(source.childNodes as NodeListOf<Element>, clean));
      return node;
    }
    body.append(...Array.from(documentFragment.childNodes as NodeListOf<Element>, clean));
    return body;
  }

  return {
    rawCardIndexes, restoreRawCards, renderChatContent, markdown, codeLines, codeLabel, codeWindow, standaloneCode,
  };
}
