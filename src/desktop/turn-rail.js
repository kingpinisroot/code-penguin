// A minimap of the chat: one dash per question at the left edge, brighter for
// the ones on screen. Pointing at a dash previews the turn, a click jumps there.
// Very long chats show their latest questions, so a dash stays wide enough to hit.
const MAX_DASHES = 120;

/** The question as a title and the start of its final answer, read only when a preview opens. */
export function turnPreview(section) {
  const text = node => node?.textContent.replace(/\s+/g, " ").trim() ?? "";
  const question = section.querySelector(".message.user");
  const answers = [...section.querySelectorAll(".assistant-response > :is(.markdown, .chat-text), .pending-stage .chat-text")];
  return {
    title: (text(question?.querySelector(".chat-text, .markdown")) || text(question?.querySelector(".attachment-list")) || "Message").slice(0, 200),
    answer: text(answers.findLast(node => text(node))).slice(0, 400),
  };
}

export function mountTurnRail({ el, chat, scroll, inner }) {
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
  let sections = [];
  const visible = new Set();
  const dashOf = new WeakMap();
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
      const dash = dashOf.get(section);
      dash.classList.toggle("visible", visible.has(section));
      // One Tab stop for the whole rail; the arrow keys move inside it.
      dash.tabIndex = section === current ? 0 : -1;
    }
  }
  function preview(dash) {
    const section = sections[[...rail.children].indexOf(dash)];
    if (!section) return;
    const content = turnPreview(section);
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
    const dash = event.target.closest("button");
    if (dash) preview(dash);
  };
  rail.onpointerleave = hide;
  rail.onfocusin = event => { if (event.target.matches(":focus-visible")) preview(event.target); };
  rail.onfocusout = hide;
  rail.onkeydown = event => {
    const step = { ArrowUp: -1, ArrowDown: 1, Home: -Infinity, End: Infinity }[event.key];
    if (!step) return event.key === "Escape" && hide();
    event.preventDefault();
    const dashes = [...rail.children];
    const next = Math.max(0, Math.min(dashes.length - 1, dashes.indexOf(event.target) + step));
    dashes[next].focus();
  };

  /** There is room only while the text column leaves a margin. */
  function layout() {
    rail.hidden = sections.length < 2 || inner.getBoundingClientRect().left - chat.getBoundingClientRect().left < 40;
    if (rail.hidden) hide();
  }
  /** Follow the rendered turns. Cheap when nothing was added or removed. */
  function sync() {
    const next = [...inner.querySelectorAll(".chat-turn")].filter(section => section.querySelector(":scope > .message.user")).slice(-MAX_DASHES);
    if (next.length !== sections.length || next.some((section, index) => section !== sections[index])) {
      seen.disconnect();
      visible.clear();
      sections = next;
      hide();
      rail.replaceChildren(...sections.map(section => {
        const dash = el("button");
        dash.type = "button";
        dash.setAttribute("aria-label", "Go to: " + turnPreview(section).title.slice(0, 80));
        dash.onclick = () => {
          const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
          section.scrollIntoView({ block: "start", behavior: calm ? "instant" : "smooth" });
        };
        dashOf.set(section, dash);
        seen.observe(section);
        return dash;
      }));
      mark();
    }
    layout();
  }
  return { sync, layout };
}
