import { createApprovalCacheSection, type ApprovalCacheUiDeps } from "./approval-cache-ui.js";
import { inboxEntries, type InboxEntry, type InboxInput } from "./approval-inbox-model.js";
import { createInboxNav } from "./approval-inbox-nav.js";
import type { DomQuery, InboxItem, SessionSummary } from "./renderer-types.js";

// The cross-chat approval inbox, drawn into the dialog and into the runs view. The cards are the approval forms of
// approvals-ui.ts; this module adds whose request it is, the order, Skip and Next, and the remembered approvals.

export interface ApprovalInboxDeps extends ApprovalCacheUiDeps {
  $: DomQuery;
  state: {
    view: string;
    run?: string | null;
    session?: { id?: string } | null;
    sessions: SessionSummary[];
    boot?: { projects: readonly { id: string; name: string }[] } | null;
  };
  items(): InboxItem[];
  runs: ReadonlyMap<string, { sessionId?: string | null; running?: boolean }>;
  outcomes: NonNullable<InboxInput["outcomes"]>;
  /** A new card for a waiting request. */
  card(item: InboxItem): HTMLFormElement;
  updateMeta(panel: HTMLElement, item: InboxItem): void;
  focusRun(target: NonNullable<InboxEntry["jump"]>): unknown;
  updateTimers(): void;
  /** Cards moved under the pointer, so Allow stays off for a moment. */
  lockAllow(): void;
}

interface Surface {
  /** Where the cards go. */
  list: HTMLElement;
  /** The dialog or panel around it, which hears the keys. */
  frame: HTMLElement;
  visible(): boolean;
  /** Where the focus goes when nothing is left to decide. */
  fallback(): HTMLElement | null;
  cache: ReturnType<typeof createApprovalCacheSection>;
}

const continuationText = {
  "turn-limit": "Stopped at its turn limit. Open the chat to continue.",
  paused: "Paused safely. Open the chat to resume.",
  "loop-guard": "Stopped for repeating itself. Open the chat to continue.",
} as const;

export function mountApprovalInbox(deps: ApprovalInboxDeps) {
  const { $, el, button, state } = deps;
  const nav = createInboxNav();
  const dialog = $<HTMLDialogElement>("approval-inbox");
  const aside = $("runs").querySelector<HTMLElement>(".runs-inbox")!;
  /** Set while draw() moves the focus itself, so that does not move the cursor. */
  let syncingFocus = false;

  function surface(list: HTMLElement, frame: HTMLElement, visible: () => boolean, fallback: () => HTMLElement | null): Surface {
    const cache = createApprovalCacheSection(deps);
    list.after(cache.node);
    return { list, frame, visible, fallback, cache };
  }
  const surfaces = [
    surface($("approval-list"), dialog, () => dialog.open, () => $("approval-inbox-close")),
    surface(aside.querySelector<HTMLElement>(".runs-inbox-list")!, aside, () => state.view === "runs",
      () => aside.querySelector<HTMLElement>(".runs-inbox-head h2")),
  ];

  function entries(): InboxEntry[] {
    return inboxEntries({
      approvals: deps.items(), chats: state.sessions, outcomes: deps.outcomes,
      runningSessionIds: [...deps.runs.values()].filter(view => view.running).map(view => view.sessionId),
      projects: state.boot?.projects, current: { sessionId: state.session?.id, runId: state.run },
    });
  }

  /** The entries in the order of the cursor's list, skipped ones last. */
  function ordered(): InboxEntry[] {
    const { index, total } = nav.position;
    const walked = Array.from({ length: total }, () => nav.next()!);
    const start = total - 1 - index;
    return [...walked.slice(start), ...walked.slice(0, start)];
  }

  const keyOf = (node: HTMLElement) => node.dataset.inboxKey ?? node.dataset.requestId!;
  const cardsOf = (list: HTMLElement) => [...list.querySelectorAll<HTMLElement>(":scope > .inbox-card")];

  function shortcutButton(label: string, key: string, run: () => void) {
    const control = button(undefined, run);
    const hint = el("kbd", key);
    hint.ariaHidden = "true";
    control.append(el("span", label), hint);
    control.setAttribute("aria-keyshortcuts", key.toLowerCase());
    return control;
  }

  /** The counter, the empty state and the remembered approvals follow the cursor. */
  function syncMeta() {
    const { index, total } = nav.position;
    aside.dataset.empty = String(!total);
    aside.querySelector(".runs-inbox-pos")!.textContent = (index + 1) + " / " + total;
    const current = nav.current;
    const runId = current?.type === "request" ? current.runId : state.run ?? null;
    for (const item of surfaces) item.cache.show(item.visible() ? runId : null);
  }

  function step(surface: Surface, move: "next" | "skip") {
    nav[move]();
    const order = ordered();
    for (const item of surfaces) if (item.visible()) draw(item, order, item === surface);
    syncMeta();
  }

  /** Adds the owner, Skip, Next and the jump to a card. */
  function decorate(surface: Surface, node: HTMLElement, entry: InboxEntry) {
    node.classList.add("inbox-card");
    node.dataset.inboxKey = entry.key;
    const head = el("header", undefined, "inbox-card-head");
    head.append(el("strong", undefined, "inbox-title"), el("span", undefined, "inbox-owner"), el("span", undefined, "inbox-project"));
    node.prepend(head);
    let actions = node.querySelector<HTMLElement>(":scope > .inbox-actions");
    if (!actions) {
      actions = el("div", undefined, "inbox-actions");
      node.append(actions);
    }
    let decide = actions.querySelector<HTMLElement>(".shortcut-pair-decide");
    if (!decide) {
      decide = el("span", undefined, "shortcut-pair shortcut-pair-decide");
      actions.append(decide);
    }
    const pair = el("span", undefined, "shortcut-pair shortcut-pair-nav");
    const skip = shortcutButton("Skip", "S", () => step(surface, "skip"));
    skip.dataset.inboxAction = "skip";
    const next = shortcutButton("Next", "N", () => step(surface, "next"));
    next.dataset.inboxAction = "next";
    pair.append(skip, next);
    actions.prepend(pair);
    if (entry.jump) {
      const jump = button("Jump to chat", () => void deps.focusRun(entry.jump!), "inbox-jump");
      decide.append(jump);
    }
  }

  function describe(node: HTMLElement, entry: InboxEntry) {
    node.dataset.owner = entry.isCurrentChat ? "current" : "other";
    node.dataset.active = String(entry.key === nav.current?.key);
    node.querySelector(".inbox-title")!.textContent = entry.title;
    node.querySelector(".inbox-owner")!.textContent = entry.ownerLabel;
    node.querySelector(".inbox-project")!.textContent = entry.projectName ?? "";
  }

  function build(surface: Surface, entry: InboxEntry): HTMLElement {
    if (entry.type === "request") {
      const panel = deps.card(entry.approval);
      decorate(surface, panel, entry);
      return panel;
    }
    const card = el("article", undefined, "inbox-card");
    card.dataset.kind = entry.kind;
    card.append(el("div", continuationText[entry.kind], "inbox-card-detail"));
    decorate(surface, card, entry);
    return card;
  }

  function focusCard(card: HTMLElement) {
    const target = card.querySelector<HTMLElement>('[data-action="deny"]:enabled') ?? card.querySelector<HTMLElement>(".inbox-jump") ??
      card.querySelector<HTMLElement>(".approval-links button, [data-inbox-action]");
    target?.focus();
    card.scrollIntoView({ block: "nearest" });
  }

  function syncFocus(move: () => void) {
    syncingFocus = true;
    try { move(); }
    finally { syncingFocus = false; }
  }

  function draw(surface: Surface, list: InboxEntry[], advance: boolean) {
    const { list: host } = surface;
    const focused = document.activeElement;
    const had = host.contains(focused);
    const known = new Set(list.map(entry => entry.key));
    let changed = advance;
    for (const node of cardsOf(host)) {
      if (known.has(keyOf(node))) continue;
      node.remove();
      changed = true;
    }
    // Retain pending forms across Escape and reopen, including unsent answers.
    if (!surface.visible()) return;
    const cards = list.map(entry => {
      let node = cardsOf(host).find(card => keyOf(card) === entry.key);
      if (!node) {
        node = build(surface, entry);
        host.append(node);
        changed = true;
      } else if (entry.type === "request") deps.updateMeta(node, entry.approval);
      describe(node, entry);
      return node;
    });
    if (cardsOf(host).some((node, index) => node !== cards[index])) {
      host.append(...cards);
      changed = true;
      // Moving a card drops the focus inside it. When advancing, focusCard() below places it instead.
      if (!advance && had && focused instanceof HTMLElement && focused.isConnected) {
        syncFocus(() => focused.focus({ preventScroll: true }));
      }
    }
    let empty = host.querySelector<HTMLElement>(":scope > p");
    if (list.some(entry => entry.type === "request")) empty?.remove();
    else {
      empty ??= el("p", "No pending approvals.", "muted");
      if (host.firstElementChild !== empty) host.prepend(empty);
    }
    // The dialog can recenter every card under the pointer when the list changes.
    if (changed) {
      deps.lockAllow();
      deps.updateTimers();
    }
    const current = cards.find(card => card.dataset.active === "true");
    const lost = had && (document.activeElement === document.body || !document.activeElement?.isConnected);
    const modal = surface.frame === dialog;
    if (current && list.some(entry => entry.type === "request")) {
      if (advance) syncFocus(() => focusCard(current));
      else if (lost || modal && !focused?.isConnected) surface.fallback()?.focus();
    } else if (advance || modal && (!focused?.isConnected || focused === document.body) || lost) surface.fallback()?.focus();
  }

  function render(advance = false) {
    const list = entries();
    nav.sync(list);
    const order = ordered();
    // The dialog is modal, so only it moves the focus while it is open.
    for (const item of surfaces) draw(item, order, advance && item.visible() && (item.frame === dialog || !dialog.open));
    syncMeta();
  }

  for (const item of surfaces) {
    // A card that gets the focus becomes the active one, without moving anything.
    item.list.addEventListener("focusin", event => {
      const card = (event.target as Element).closest<HTMLElement>(".inbox-card");
      if (syncingFocus || !card || nav.current?.key === keyOf(card)) return;
      for (let left = nav.position.total; left && nav.current?.key !== keyOf(card); left--) nav.next();
      for (const node of cardsOf(item.list)) node.dataset.active = String(node === card);
      aside.querySelector(".runs-inbox-pos")!.textContent = (nav.position.index + 1) + " / " + nav.position.total;
      const current = nav.current;
      if (current?.type === "request") item.cache.show(current.runId);
    });
    item.frame.addEventListener("keydown", event => {
      const key = event.key.toLowerCase();
      if ((key !== "s" && key !== "n") || event.defaultPrevented || event.isComposing || event.repeat ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          (event.target as Element).closest("input, textarea, select, [contenteditable]") || !nav.position.total) return;
      event.preventDefault();
      event.stopPropagation();
      step(item, key === "s" ? "skip" : "next");
    });
  }
  aside.querySelector<HTMLElement>(".runs-inbox-head h2")!.tabIndex = -1;

  return {
    render,
    /** Every drawn copy of a request's card. */
    panels: (id: string) => surfaces.flatMap(item =>
      item.list.querySelector<HTMLFormElement>(':scope > [data-request-id="' + CSS.escape(id) + '"]') ?? []),
  };
}
