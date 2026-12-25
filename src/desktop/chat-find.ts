export interface ChatFind {
  close(): void;
  /** Show the bar. `query` replaces the search text and `target` is the message to select a match in. */
  open(query?: string, target?: Node): void;
}

/** `drawAll` draws the turns that are still missing, because only drawn text can be found and marked. */
export function mountChatFind(bar: HTMLElement, viewport: HTMLElement, drawAll: () => void): ChatFind {
  const input = bar.querySelector("input")!;
  const count = bar.querySelector("output")!;
  const [previous, next, dismiss] = bar.querySelectorAll("button");
  // The CSS Custom Highlight API marks ranges. Without it, matches are wrapped in <mark> elements.
  let native: typeof Highlight | undefined;
  let results: (Range | HTMLElement)[] = [], index = 0, timer: ReturnType<typeof setTimeout> | undefined, restore: HTMLElement | null | undefined;
  const observer = new MutationObserver(() => {
    if (!timer && input.value) schedule(false);
  });

  function clear() {
    observer.disconnect();
    clearTimeout(timer);
    timer = undefined;
    if (native) {
      CSS.highlights.delete("chat-results");
      CSS.highlights.delete("chat-current");
    } else {
      const parents = new Set<ParentNode>();
      for (const mark of results as HTMLElement[]) {
        if (!mark.parentNode) continue;
        parents.add(mark.parentNode);
        mark.replaceWith(...mark.childNodes);
      }
      for (const parent of parents) parent.normalize();
    }
    results = [];
  }

  function select(step: number, scroll = true) {
    if (!native) (results[index] as HTMLElement | undefined)?.classList.remove("current");
    index = results.length ? (index + step + results.length) % results.length : 0;
    previous.disabled = next.disabled = !results.length;
    count.textContent = input.value ? (results.length ? index + 1 : 0) + " of " + results.length : "";
    const current = results[index];
    if (!current) return;
    if (native) CSS.highlights.set("chat-current", new Highlight(current as Range));
    else (current as HTMLElement).classList.add("current");
    if (!scroll) return;
    const rect = current.getBoundingClientRect();
    const bounds = viewport.getBoundingClientRect();
    if (rect.top < bar.getBoundingClientRect().bottom || rect.bottom > bounds.bottom) {
      viewport.scrollTop += rect.top - bounds.top - bounds.height / 2;
    }
  }

  function search(reset: boolean, target?: Node) {
    const messages = viewport.querySelector("#messages")!;
    clear();
    if (reset) index = 0;
    if (input.value) {
      const pattern = new RegExp(input.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      const walker = document.createTreeWalker(messages, NodeFilter.SHOW_TEXT);
      const highlights = native && new Highlight();
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        if (!node.parentElement!.closest(".chat-text, .markdown, .code-block pre, .markdown-source") ||
            node.parentElement!.closest("button, [hidden], .sr-only, [aria-hidden=true]")) continue;
        for (const match of node.data.matchAll(pattern)) {
          const range = new Range();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          results.push(range);
          if (native) highlights!.add(range);
        }
      }
      if (native) CSS.highlights.set("chat-results", highlights!);
      else {
        for (let i = results.length - 1; i >= 0; i--) {
          const mark = document.createElement("mark");
          mark.className = "chat-result";
          (results[i] as Range).surroundContents(mark);
          results[i] = mark;
        }
      }
    }
    const targetIndex = target ? results.findIndex(match => target.contains(native ? (match as Range).startContainer : match as HTMLElement)) : -1;
    if (targetIndex >= 0) index = targetIndex;
    select(0, reset && (!target || targetIndex >= 0));
    observer.observe(messages, { childList: true, characterData: true, subtree: true });
  }

  function schedule(reset: boolean) {
    clearTimeout(timer);
    timer = setTimeout(() => search(reset), 140);
  }
  function move(step: number) {
    if (timer) search(true);
    select(step);
  }
  function close() {
    if (bar.hidden) return;
    clear();
    bar.hidden = true;
    input.value = count.textContent = "";
    restore?.focus({ preventScroll: true });
  }
  input.oninput = () => schedule(true);
  input.onkeydown = event => {
    if (event.isComposing || !["Enter", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    move(event.shiftKey || event.key === "ArrowUp" ? -1 : 1);
  };
  previous.onclick = () => move(-1);
  next.onclick = () => move(1);
  dismiss.onclick = close;
  return {
    close,
    open(query, target) {
      const opening = bar.hidden;
      if (opening) {
        native = CSS.highlights && window.Highlight;
        restore = document.activeElement as HTMLElement | null;
        bar.hidden = false;
        drawAll();
      }
      if (query !== undefined) input.value = query;
      if (opening || query !== undefined) search(true, target);
      input.focus();
      input.select();
    },
  };
}
