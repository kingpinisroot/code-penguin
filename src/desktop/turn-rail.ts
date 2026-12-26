// A minimap of the chat: one dash per question at the left edge, brighter for
// the ones on screen. Pointing at a dash previews the turn, a click jumps there.
// Very long chats show their latest questions, so a dash stays wide enough to hit.
// Questions above the drawn turns have a dash too. A click draws the chat back to them.
import type { ElFn } from "./renderer-types.js";

const MAX_DASHES = 120;

/** A question above the drawn turns. */
export interface EarlierQuestion {
  eventIndex: number;
  /** Draws the question, on request with its answer, only to read the text. */
  draft(answered: boolean): Element;
}

interface TurnRailOptions {
  el: ElFn;
  /** The chat pane that hosts the rail and its preview. */
  chat: HTMLElement;
  /** The scroll container of the messages. */
  scroll: HTMLElement;
  /** The text column with the rendered turns. */
  inner: HTMLElement;
  /** The questions above the drawn turns, oldest first. */
  earlier(): EarlierQuestion[];
  /** Draws the chat back to a message, with some turns above it. */
  draw(eventIndex: number): void;
}

export interface TurnRail {
  sync(): void;
  layout(): void;
}

/** lib.dom.d.ts leaves out the focus event handler properties. */
type FocusHandlers = { onfocusin: (event: FocusEvent) => void; onfocusout: () => void };

/** The question as a title and the start of its final answer, read only when a preview opens. */
export function turnPreview(section: Element): { title: string; answer: string } {
  const text = (node: Element | null | undefined) => node?.textContent!.replace(/\s+/g, " ").trim() ?? "";
  const question = section.querySelector(".message.user");
  const answers = [...section.querySelectorAll(".assistant-response > :is(.markdown, .chat-text), .pending-stage .chat-text")];
  return {
    title: (text(question?.querySelector(".chat-text, .markdown")) || text(question?.querySelector(".attachment-list")) || "Message").slice(0, 200),
    answer: text(answers.findLast(node => text(node))).slice(0, 400),
  };
}

export function mountTurnRail({ el, chat, scroll, inner, earlier, draw }: TurnRailOptions): TurnRail {
  const rail = el("nav", undefined, "turn-rail");
  rail.setAttribute("aria-label", "Questions in this chat");
  rail.hidden = true;
  const card = el("div", undefined, "turn-preview");
  card.setAttribute("aria-hidden", "true");
  card.hidden = true;
  const title = el("strong");
  const answer = el("p");
  card.append(title, answer);
  chat.append(rail, card);
  let questions: EarlierQuestion[] = [];
  let sections: Element[] = [];
  const visible = new Set<Element>();
  const dashOf = new WeakMap<Element, HTMLButtonElement>();
  const seen = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) visible.add(target);
      else visible.delete(target);
    }
    mark();
  }, { root: scroll });

  function mark() {
    const current = sections.findLast(section => visible.has(section)) ?? sections.at(-1);
    for (const section of sections) {
      const dash = dashOf.get(section)!;
      dash.classList.toggle("visible", visible.has(section));
      // One Tab stop for the whole rail; the arrow keys move inside it.
      dash.tabIndex = section === current ? 0 : -1;
    }
  }
  function preview(dash: Element) {
    const index = [...rail.children].indexOf(dash);
    if (index < 0) return;
    const content = turnPreview(index < questions.length ? questions[index].draft(true) : sections[index - questions.length]);
    title.textContent = content.title;
    answer.textContent = content.answer;
    answer.hidden = !content.answer;
    card.hidden = false;
    const box = chat.getBoundingClientRect();
    const { top, height } = dash.getBoundingClientRect();
    const middle = top + height / 2 - box.top - card.offsetHeight / 2;
    card.style.top = Math.max(8, Math.min(middle, box.height - card.offsetHeight - 8)) + "px";
  }
  const hide = () => { card.hidden = true; };
  rail.onpointerover = event => {
    const dash = (event.target as Element).closest("button");
    if (dash) preview(dash);
  };
  rail.onpointerleave = hide;
  (rail as HTMLElement & FocusHandlers).onfocusin = event => { if ((event.target as Element).matches(":focus-visible")) preview(event.target as Element); };
  (rail as HTMLElement & FocusHandlers).onfocusout = hide;
  rail.onkeydown = event => {
    const step = ({ ArrowUp: -1, ArrowDown: 1, Home: -Infinity, End: Infinity } as Partial<Record<string, number>>)[event.key];
    if (!step) return event.key === "Escape" && hide();
    event.preventDefault();
    const dashes = [...rail.children] as HTMLButtonElement[];
    const next = Math.max(0, Math.min(dashes.length - 1, dashes.indexOf(event.target as HTMLButtonElement) + step));
    dashes[next].focus();
  };

  /** There is room only while the text column leaves a margin. */
  function layout() {
    rail.hidden = !rail.childElementCount || chat.clientWidth < 480;
    chat.classList.toggle("has-rail", !rail.hidden);
    if (rail.hidden) hide();
  }
  const eventIndexOf = (section: Element) => section.querySelector<HTMLElement>(":scope > .message.user")!.dataset.eventIndex;
  function dashFor(title: string, eventIndex: string | undefined, section?: Element) {
    const dash = el("button");
    dash.type = "button";
    dash.setAttribute("aria-label", "Go to: " + title.slice(0, 80));
    if (eventIndex) dash.dataset.question = eventIndex;
    dash.tabIndex = -1;
    dash.onclick = () => {
      // Also for a drawn turn near the top: turns added during a smooth scroll would move its goal.
      if (eventIndex) draw(Number(eventIndex));
      const target = section ?? inner.querySelector(`[data-event-index="${eventIndex}"]`)?.closest(".chat-turn");
      const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
      target?.scrollIntoView({ block: "start", behavior: calm ? "instant" : "smooth" });
    };
    return dash;
  }
  /** Follow the turns of the chat. Cheap when nothing was added or removed. */
  function sync() {
    const next = [...inner.querySelectorAll(".chat-turn")].filter(section => section.querySelector(":scope > .message.user")).slice(-MAX_DASHES);
    const above = next.length < MAX_DASHES ? earlier().slice(next.length - MAX_DASHES) : [];
    if (next.length !== sections.length || above.length !== questions.length || next.some((section, index) => section !== sections[index]) ||
        above.some(({ eventIndex }, index) => eventIndex !== questions[index].eventIndex)) {
      const focused = rail.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.question : undefined;
      seen.disconnect();
      visible.clear();
      questions = above;
      sections = next;
      hide();
      rail.replaceChildren(...questions.map(({ draft, eventIndex }) => dashFor(turnPreview(draft(false)).title, String(eventIndex))), ...sections.map(section => {
        const dash = dashFor(turnPreview(section).title, eventIndexOf(section), section);
        dashOf.set(section, dash);
        seen.observe(section);
        return dash;
      }));
      mark();
      if (focused) rail.querySelector<HTMLElement>(`[data-question="${focused}"]`)?.focus({ preventScroll: true });
    }
    layout();
  }
  return { sync, layout };
}
