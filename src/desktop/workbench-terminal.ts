import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { matchesKey } from "./commands.js";
import type { ApiError, RendererDeps, TerminalInfo } from "./renderer-types.js";
import type { TerminalEvent } from "./terminals.js";

/** The private `_core` of xterm 6.0.0, as far as openTerminal() adapts it. */
type TerminalCore = { _renderService?: { _renderer?: { value?: { _rowFactory?: {
  _addStyle?: (cell: HTMLElement, declaration: string) => void;
} } } } } | undefined;

interface TerminalItem {
  host: HTMLElement;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  tab: HTMLButtonElement;
  url: string;
  /** Aborted when the tab is disposed. */
  controller: AbortController;
  /** The current output stream, or the last one. */
  stream?: AbortController;
  dispose(): void;
}

interface TerminalsDeps extends Pick<RendererDeps, "$" | "el" | "button" | "request" | "notice"> {
  /** Where a new terminal opens. */
  context(): { projectId?: string; session?: string | null };
}

export interface TerminalShowOptions {
  /** False to restore the panel without taking the focus from where the user is typing. Default true. */
  focus?: boolean;
}

export interface Terminals {
  show(options?: TerminalShowOptions): Promise<void>;
  reset(): void;
}

// xterm 6 creates the viewport and both DOM renderer styles synchronously in open().
function openTerminal(term: Terminal, host: HTMLElement) {
  const nonce = document.querySelector<HTMLMetaElement>('meta[name="penguin-style-nonce"]')!.content;
  const create = document.createElement;
  document.createElement = function (this: Document, tag: string, options?: ElementCreationOptions) {
    // Electron's types add a "webview" overload, which call() would pick by itself.
    const node = create.call<Document, [string, ElementCreationOptions?], HTMLElement>(this, tag, options);
    if (tag === "style") node.nonce = nonce;
    return node;
  } as typeof document.createElement;
  try { term.open(host); }
  finally { document.createElement = create; }

  // xterm 6.0.0 also uses setAttribute("style", ...) for truecolor cells.
  // Nonces cover stylesheets only. Keep the CSSOM adapter on this renderer
  // instance and revisit this private hook when upgrading xterm.
  const core = "_core" in term ? term._core as TerminalCore : undefined;
  const rows = core?._renderService?._renderer?.value?._rowFactory;
  if (rows?._addStyle) rows._addStyle = (cell, declaration) => {
    const [property, value] = declaration.split(":");
    if (property === "color" || property === "background-color") cell.style.setProperty(property, value);
  };
}

function openLink(event: MouseEvent, uri: string) {
  if (event.isTrusted && /^https?:\/\//i.test(uri)) window.open(uri, "_blank", "noopener,noreferrer");
}

function theme(panel: HTMLElement) {
  // Resolve light-dark() and custom palette values to concrete RGB colors.
  const style = getComputedStyle(panel);
  return { background: style.backgroundColor, foreground: style.color, cursor: style.borderTopColor };
}

export function mountTerminals({ $, el, button, request, notice, context }: TerminalsDeps): Terminals {
  const panel = $("panel-terminal");
  const bar = el("div", undefined, "wb-bar");
  const tabs = el("div", undefined, "terminal-tabs");
  const add = button("+", () => create(), "icon");
  add.title = add.ariaLabel = "New terminal";
  const empty = "Open a terminal with + to run your own shell outside the agent sandbox.";
  const status = el("p", empty, "wb-note");
  const find = el("div", undefined, "wb-bar terminal-find");
  const query = el("input");
  query.placeholder = query.ariaLabel = "Find in terminal";
  find.hidden = true;
  const items = new Map<string, TerminalItem>();
  // HTTP/1.1 connections are shared with chat, the watcher and input requests.
  // Keep the two most recent streams live and replay older tabs on demand.
  const live = new Set<TerminalItem>();
  let selected: TerminalItem | undefined, loaded = false, generation = 0;
  // Whether a caller of show() wants the focus once the running load is done.
  let focusLoaded = false;
  function search(back: boolean) {
    if (!selected) return;
    fit();
    if (back) selected.search.findPrevious(query.value);
    else selected.search.findNext(query.value);
  }
  function hideSearch() {
    find.hidden = true;
    fit();
    selected?.search.clearDecorations();
    selected?.term.focus();
  }
  query.oninput = () => search(false);
  query.onkeydown = event => {
    if (event.key === "Escape") hideSearch();
    else if (event.key === "Enter") search(event.shiftKey);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  find.append(query, button("Previous", () => search(true), "wb-action"),
    button("Next", () => search(false), "wb-action"), button("Close", hideSearch, "wb-action"));
  bar.append(tabs, add);
  panel.append(bar, find, status);

  function fit() {
    if (!selected?.host.clientWidth || !selected.host.clientHeight) return;
    const size = selected.fit.proposeDimensions();
    if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return;
    const cols = Math.min(500, size.cols), rows = Math.min(200, size.rows);
    if (cols !== selected.term.cols || rows !== selected.term.rows) selected.term.resize(cols, rows);
  }
  const sizeObserver = new ResizeObserver(fit);
  sizeObserver.observe(panel);
  new MutationObserver(() => {
    for (const { term } of items.values()) term.options.theme = theme(panel);
  }).observe(document.documentElement, { attributes: true });
  function select(item: TerminalItem | undefined, focus = true) {
    selected = item;
    status.hidden = !!item;
    status.textContent = empty;
    for (const entry of items.values()) {
      entry.host.hidden = entry !== item;
      entry.tab.ariaPressed = String(entry === item);
    }
    find.hidden = true;
    if (!item) return;
    if (!item.term.options.disableStdin) {
      const connected = live.delete(item);
      live.add(item);
      if (!connected) {
        if (live.size > 2) {
          const oldest = live.values().next().value;
          oldest!.stream!.abort();
          live.delete(oldest!);
        }
        if (item.stream) item.term.reset();
        item.stream = new AbortController();
        void stream(item);
      }
    }
    item.tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    fit();
    if (focus) requestAnimationFrame(() => { if (item === selected && item.host.clientWidth) item.term.focus(); });
  }

  async function stream(item: TerminalItem) {
    const { term, url, tab } = item;
    const { signal } = item.stream!;
    try {
      const response = await request(url + "/stream", "GET", undefined, true, signal);
      let pending = "";
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        if (signal.aborted) return;
        const lines = (pending + chunk).split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          const event = JSON.parse(line) as TerminalEvent;
          if (event.type === "replay" || event.type === "output") term.write(event.data);
          else {
            const message = event.type === "exit" ? "Exited (" + event.exitCode + ")" :
              event.type === "replaced" ? "Attached in another window" :
              event.type === "closed" ? "Closed" : "Terminal unavailable";
            term.writeln("\r\n[" + message + "]");
            tab.textContent += " · " + message;
            term.options.disableStdin = true;
            return;
          }
        }
      }
    } catch (error) {
      if (!signal.aborted) notice((error as Error).message);
    } finally {
      if (!signal.aborted) live.delete(item);
    }
    if (!signal.aborted) {
      term.options.disableStdin = true;
      term.writeln("\r\n[Disconnected. Reload to reconnect.]");
    }
  }

  function attach(info: TerminalInfo, focus: boolean) {
    const host = el("div", undefined, "terminal-host");
    const term = new Terminal({ theme: theme(panel), linkHandler: { activate: openLink }, scrollback: 3000, fontSize: 13,
      fontFamily: getComputedStyle(panel).getPropertyValue("--font-mono"), cursorBlink: true });
    const fitAddon = new FitAddon(), search = new SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(search);
    term.loadAddon(new WebLinksAddon(openLink));
    const group = el("div");
    const tab = button(info.title, () => select(item), "wb-action");
    tab.title = info.cwd;
    const url = "/api/terminals/" + encodeURIComponent(info.id);
    const controller = new AbortController();
    const item: TerminalItem = { host, term, fit: fitAddon, search, tab, url, controller, dispose() {
      live.delete(item);
      item.stream?.abort();
      controller.abort();
      sizeObserver.unobserve(host);
      term.dispose();
      host.remove();
      group.remove();
    } };
    const close = button("×", async () => {
      close.disabled = true;
      try {
        await request(url, "DELETE");
        if (controller.signal.aborted) return;
        items.delete(info.id);
        item.dispose();
        if (selected === item) select([...items.values()].at(-1));
      } catch (error) { close.disabled = false; notice((error as Error).message); }
    }, "icon");
    close.title = close.ariaLabel = "Close terminal";
    group.append(tab, close);
    tabs.append(group);
    panel.append(host);
    openTerminal(term, host);
    sizeObserver.observe(host);
    const post = (action: "input" | "resize", data: object) => request(url + "/" + action, "POST", data, false, controller.signal);
    let queue = Promise.resolve();
    term.onData(data => {
      queue = queue.then(async () => {
        // Keep UTF-8 input under 64 KiB without splitting surrogate pairs.
        while (data.length) {
          let end = 16384;
          if (/[\uD800-\uDBFF]/.test(data.charAt(end - 1))) end--;
          await post("input", { data: data.slice(0, end) });
          data = data.slice(end);
        }
      }).catch((error: Error) => { if (!controller.signal.aborted) notice(error.message); });
    });
    term.onResize(size => {
      if (!term.options.disableStdin) void post("resize", size).catch((error: Error) => {
        if (!controller.signal.aborted) notice(error.message);
      });
    });
    term.attachCustomKeyEventHandler(event => {
      if (matchesKey(event, "terminal")) return false;
      if (event.type !== "keydown" || !event.ctrlKey) return true;
      const key = event.key.toLowerCase();
      if (key === "v" && event.shiftKey) return false; // Native paste reaches xterm's textarea.
      if (key === "f") {
        find.hidden = false;
        fit();
        query.select();
        query.focus();
      } else if (event.shiftKey && key === "c") {
        const text = term.getSelection();
        if (text) void (window.penguinDesktop?.copyCode ? window.penguinDesktop.copyCode(text) :
          navigator.clipboard.writeText(text)).catch(() => notice("Could not copy the selection."));
      } else return true;
      event.preventDefault();
      event.stopPropagation();
      return false;
    });
    items.set(info.id, item);
    select(item, focus);
  }

  function failure(error: ApiError) {
    const message = error.code === "terminal_unavailable" ? "Terminal is not available in this installation" : error.message;
    if (selected) notice(message);
    else status.textContent = message;
  }
  async function create(wantsFocus = () => true) {
    const current = generation;
    add.disabled = true;
    try {
      const { terminal } = await request<{ terminal: TerminalInfo }>("/api/terminals", "POST", { ...context(), cols: 80, rows: 24 });
      if (current === generation) attach(terminal, wantsFocus());
    } catch (error) { if (current === generation) failure(error as ApiError); }
    finally { if (current === generation) add.disabled = false; }
  }
  return {
    async show({ focus = true } = {}) {
      if (loaded) return select(selected, focus);
      const { projectId } = context();
      if (!projectId) return;
      if (add.disabled) {
        focusLoaded ||= focus;
        return;
      }
      const current = generation;
      add.disabled = true;
      focusLoaded = focus;
      try {
        const { terminals } = await request<{ terminals: TerminalInfo[] }>("/api/terminals?projectId=" + encodeURIComponent(projectId));
        if (current !== generation) return;
        loaded = true;
        for (const info of terminals) attach(info, focusLoaded);
        if (!terminals.length) await create(() => focusLoaded);
      } catch (error) { if (current === generation) failure(error as ApiError); }
      finally { if (current === generation) add.disabled = false; }
    },
    reset() {
      generation++;
      for (const item of items.values()) item.dispose();
      items.clear();
      loaded = add.disabled = false;
      select(undefined);
    },
  };
}
