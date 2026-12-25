import type {
  ChatRendererDeps, ChatSession, GuidanceCard, QueueControls, TimelineAction, TimelineItem, VariantItem, WritableDataset,
} from "./chat-renderer-types.js";
import { describeRunEnd, type RunEnd } from "../sessions/run-end.js";
import type { ChoiceOption } from "./renderer-types.js";

// What the user can do with a message: copy or quote it, branch from it, switch between its
// responses, recover a failed turn, and reorder, edit or send a follow-up that waits in the queue.

type MessageAction = TimelineAction | "quote" | "revert";
interface VariantUndo { sessionId: string | undefined; eventIndex: number; variant: number; original: number }

export type MessageActions = ReturnType<typeof mountMessageActions>;

/** Selecting another response replays the chat, and the replay renders these actions. So the timeline functions are passed in. */
export function mountMessageActions(deps: ChatRendererDeps, renderMessages: (anchorIndex: number) => void,
  drawThrough: (eventIndex: number) => void) {
  const {
    $, el, button, icon, state, request, notice, modal, field, responseVariants, responseDiff, describeDisabled, syncControls,
    focusComposer, activeRuntime, runtimeInfo, renderModel, renderBranchOrigin, revertMessage, editMessage, runChat, runCommand,
  } = deps;

  // ---- Copy, quote and branch -----------------------------------------------
  function copyButton(text: string | (() => string), label = "Copy") {
    const copy: HTMLButtonElement = button(label, async () => {
      const value = typeof text === "function" ? text() : text;
      try {
        if (window.penguinDesktop) await window.penguinDesktop.copyCode(value);
        else await navigator.clipboard.writeText(value);
        copy.textContent = "Copied";
        setTimeout(() => { copy.textContent = label; }, 1200);
      } catch { notice("Select the text to copy it manually."); }
    });
    return copy;
  }

  function copyIcon(source: () => string, label: string) {
    const control: HTMLButtonElement = button(undefined, async () => {
      try {
        if (window.penguinDesktop) await window.penguinDesktop.copyCode(source());
        else await navigator.clipboard.writeText(source());
        control.replaceChildren(icon("check"));
        control.classList.add("done");
        setTimeout(() => {
          control.replaceChildren(icon("copy"));
          control.classList.remove("done");
        }, 1200);
      } catch { notice("Select the text to copy it manually."); }
    }, "msg-action");
    control.title = label;
    control.setAttribute("aria-label", label);
    control.append(icon("copy"));
    return control;
  }

  const actionDefs = {
    edit: { icon: "edit", title: "Edit this message" },
    quote: { icon: "quote", title: "Quote in reply" },
    revert: { icon: "revert", title: "Revert from this message" },
    fork: { icon: "fork", title: "Start new session with this message" },
    regenerate: { icon: "regenerate", title: "Regenerate this response" },
  };

  function actionButton(action: MessageAction, sessionId: string | undefined, item: TimelineItem): HTMLElement {
    if (action === "copy") return copyIcon(() => item.content!, "Copy message");
    const def = actionDefs[action];
    if (!def) return el("span");
    const control = el("button", undefined, "msg-action");
    control.type = "button";
    control.title = action === "fork" ? "Fork chat from this message" : def.title;
    control.setAttribute("aria-label", def.title);
    control.dataset.messageAction = action;
    if (action !== "quote") {
      control.dataset.branchAction = "";
      control.disabled = state.busy;
      describeDisabled(control, "Wait for the current operation to finish.");
    }
    control.append(icon(def.icon));
    if (action === "quote") {
      control.onclick = () => {
        const input = $("prompt");
        const quote = item.content!.replace(/^/gm, "> ") + "\n\n";
        if (quote.length + input.value.length > input.maxLength) return notice("This quote would exceed the message limit.", "warning");
        input.setRangeText(quote, 0, 0, "end");
        input.dispatchEvent(new Event("input"));
        focusComposer();
      };
    } else if (action === "revert") {
      control.onclick = () => revertMessage(sessionId, item.eventIndex);
    } else if (action === "edit") {
      control.onclick = () => editMessage(sessionId, item.eventIndex, item.content);
    } else if (action === "regenerate") {
      control.onclick = () => runChat("", true, item.eventIndex);
    } else if (action === "fork") {
      control.onclick = () => deps.threads.manage(sessionId, "fork", item.eventIndex);
    }
    return control;
  }

  // ---- Response variants ----------------------------------------------------
  /** The node of a message. Draws the chat back to it if it is above the drawn turns. */
  function responseNode(eventIndex?: number | string) {
    drawThrough(Number(eventIndex));
    return $("messages").querySelector<HTMLElement>(`[data-event-index="${eventIndex}"]`);
  }

  let variantUndo: VariantUndo | null | undefined;
  function compareVariants(sessionId: string | undefined, item: VariantItem) {
    if (state.busy || state.operation || sessionId !== state.session?.id) return;
    const { eventIndex, variants: { selected, count } } = item;
    const events = state.session!.events;
    const alternatives = responseVariants(events).get(eventIndex)?.alternatives;
    if (!alternatives || alternatives.size + 1 !== count) return notice("Reopen the chat to refresh the response list.", "warning");
    const texts = [events[eventIndex].content ?? "", ...[...alternatives.values()].map(group => group.at(-1)!.event.content ?? "")];
    const choices = texts.map((_, i): ChoiceOption => [String(i + 1), "A" + (i + 1) + (i + 1 === selected ? " · current" : "")]);
    const from = field("Compare from", "from", String(selected), { choices });
    const to = field("Compare to", "to", String(selected === 1 ? 2 : selected - 1), { choices });
    const controls = el("div", undefined, "fields");
    controls.append(from, to);
    const diff = el("pre", undefined, "variant-diff");
    diff.id = "variant-diff";
    diff.tabIndex = 0;
    diff.ariaLabel = "Response text differences";
    const summary = el("small", "", "muted");
    summary.setAttribute("role", "status");
    function refresh() {
      const a = Number(from.querySelector("select")!.value);
      const b = Number(to.querySelector("select")!.value);
      const lines = responseDiff(texts[a - 1], texts[b - 1]);
      const added = lines.filter(([sign]) => sign === "+").length;
      const removed = lines.filter(([sign]) => sign === "-").length;
      summary.textContent = lines.length ? `A${a} → A${b} · ${added} lines added · ${removed} removed` : "Identical response text";
      diff.replaceChildren();
      // Batch consecutive lines so a large pasted response stays cheap to display.
      for (let i = 0; i < lines.length;) {
        const sign = lines[i][0];
        const group: string[] = [];
        while (i < lines.length && lines[i][0] === sign) group.push(sign + " " + lines[i++][1]);
        diff.append(el("span", group.join("\n"), sign === "+" ? "added" : sign === "-" ? "removed" : ""));
      }
      $("confirm").textContent = "Keep A" + b;
    }
    controls.onchange = refresh;
    modal("Compare responses", "Keep", async form => {
      const variant = Number(form.get("to"));
      if (variant === selected) return;
      if (state.session?.events !== events || state.operation || state.busy) throw new Error("Chat changed. Reopen the comparison.");
      await showVariant(sessionId, eventIndex, variant, Math.sign(variant - selected), selected);
    }, [controls, summary, diff], "Keep selects the second response for this chat. Workspace files stay unchanged.");
    refresh();
  }

  function responseNavigation(sessionId: string | undefined, item: VariantItem) {
    const { selected, count } = item.variants;
    const nav = el("div", undefined, "response-variants");
    nav.setAttribute("role", "group");
    nav.setAttribute("aria-label", "Response variants");
    const arrow = (step: number, glyph: string, label: string) => {
      const target = selected + step;
      const control = button("", () => showVariant(sessionId, item.eventIndex, target, step), "msg-action");
      control.setAttribute("aria-label", label);
      control.title = label;
      control.append(icon(glyph));
      (control.dataset as WritableDataset).variantStep = step;
      control.toggleAttribute("data-variant-boundary", target < 1 || target > count);
      control.disabled = state.busy || target < 1 || target > count;
      return control;
    };
    const indicator = el("span", `A${selected} / ${count}`);
    indicator.setAttribute("role", "img");
    indicator.setAttribute("aria-label", `Response ${selected} of ${count}`);
    nav.append(arrow(-1, "left", "Previous response"), indicator, arrow(1, "right", "Next response"));
    const compare = button("Compare", () => compareVariants(sessionId, item), "msg-action variant-action");
    compare.ariaLabel = `Compare response A${selected} with other variants`;
    compare.dataset.variantCompare = "";
    compare.dataset.branchAction = "";
    compare.disabled = state.busy;
    nav.append(compare);
    if (variantUndo?.sessionId === sessionId && variantUndo!.eventIndex === item.eventIndex && variantUndo!.variant === selected) {
      const original = variantUndo!.original;
      const undo = button("Undo", () => showVariant(sessionId, item.eventIndex, original, Math.sign(original - selected)), "msg-action variant-action");
      undo.title = "Return to A" + original;
      undo.ariaLabel = `Undo selection of A${selected} and return to A${original}`;
      undo.dataset.variantUndo = "";
      undo.dataset.branchAction = "";
      undo.disabled = state.busy;
      nav.append(undo);
    }
    return nav;
  }

  async function showVariant(sessionId: string | undefined, eventIndex: number, variant: number, step: number, original?: number) {
    if (state.busy || state.session?.id !== sessionId) return;
    state.busy = true;
    state.tracking++;
    syncControls();
    try {
      const session = await request<ChatSession>(`/api/sessions/${sessionId}/variants`, "PATCH", { eventIndex, variant });
      variantUndo = original ? { sessionId, eventIndex, variant, original } : null;
      state.session = session;
      renderMessages(eventIndex);
      const selected = responseNode(eventIndex)?.querySelector(".response-variants span");
      if (selected && state.view === "chat") $("action-announcement").textContent = selected.ariaLabel;
      renderModel();
      renderBranchOrigin();
      if (original) $("dialog").addEventListener("close", () => responseNode(eventIndex)?.querySelector<HTMLElement>("[data-variant-undo]")?.focus({ preventScroll: true }), { once: true });
    } catch (error) {
      if (original) throw error;
      notice((error as Error).message);
    } finally {
      state.busy = false;
      syncControls();
      const node = responseNode(eventIndex);
      const control = node?.querySelector<HTMLElement>(`[data-variant-step="${step}"]:enabled`) ??
        node?.querySelector<HTMLElement>("[data-variant-step]:enabled") ?? node;
      control?.focus({ preventScroll: true });
    }
  }

  // ---- Notices --------------------------------------------------------------
  function turnNotice(state: string, message: string) {
    const node = el("p", undefined, "turn-notice");
    node.dataset.state = state;
    node.append(icon("warning"), message);
    return node;
  }

  /** What a run left the user with that did not complete, and what to do about it. */
  function recoveryNotice(end: RunEnd, runtime: string) {
    // A runtime with its own sign-in says how to renew it.
    const error = end.error && deps.runtimeError(runtime, end.error);
    const { text } = describeRunEnd({ ...end, error }, { external: runtime !== "penguin", label: deps.runtimeNames[runtime] });
    const node = turnNotice(end.state, text);
    const sessionId = state.session?.id;
    function action(label: string, callback: () => void) {
      const control = button(label, () => {
        if (!state.busy && state.session?.id === sessionId) callback();
      }, "quiet-button");
      control.dataset.branchAction = "";
      control.disabled = state.busy;
      node.append(control);
    }
    if (end.failure?.kind === "key" || end.failure?.kind === "access") {
      node.append(button("Models & Providers", () => deps.openSettings("models"), "quiet-button"));
    }
    if (end.state === "failed" && runtimeInfo()?.features.regenerate) {
      action("Retry", () => void runChat("", true));
    } else {
      action("Continue", () => runCommand("/continue"));
    }
    if (runtimeInfo()?.features.commands) action("Compact", () => runCommand("/compact"));
    if (activeRuntime() === "penguin") action("Fork", () => deps.threads.manage(sessionId, "fork"));
    if (end.state !== "cancelled") node.append(copyButton(error || text, "Copy error"));
    return node;
  }

  return { copyButton, copyIcon, actionButton, responseNode, responseNavigation, turnNotice, recoveryNotice };
}

/** Follow-ups wait in the tray above the composer until the run ends (chat-guidance.ts). */
export function mountFollowUpQueue(deps: ChatRendererDeps) {
  const { $, el, button, state, notice, guidanceCards, snapshotPrompt, stashPrompt, restorePrompt, runFollowUp } = deps;

  function queuedFor(session?: string | null) {
    return [...guidanceCards.values()].filter(card => card.afterRun && card.session === session && card.status === "queued")
      .sort((left, right) => (left.order ?? Infinity) - (right.order ?? Infinity));
  }

  let draggedCard: GuidanceCard | undefined;
  function reorderQueue(card: GuidanceCard, other: GuidanceCard, after: boolean) {
    const queue = queuedFor(card.session).filter(item => item !== card);
    queue.splice(queue.indexOf(other) + (after ? 1 : 0), 0, card);
    queue.forEach((item, index) => { item.order = index; });
    if (after) other.node.after(card.node);
    else other.node.before(card.node);
    refreshQueueRail();
  }

  function queueControls(card: GuidanceCard): QueueControls {
    const controls = el("span", undefined, "queue-controls");
    function move(delta: number, control: HTMLButtonElement, opposite: HTMLButtonElement) {
      const queue = queuedFor(card.session);
      const other = queue[queue.indexOf(card) + delta];
      if (!other) return;
      reorderQueue(card, other, delta > 0);
      // Moving the card drops focus, and the end of the queue disables a button.
      (control.disabled ? opposite : control).focus();
      $("action-announcement").textContent = "Moved to " + (queue.indexOf(card) + delta + 1) + " of " + queue.length;
    }
    const grip = el("span", "⠿", "queue-grip");
    grip.ariaHidden = "true";
    grip.title = "Drag to reorder";
    grip.draggable = true;
    grip.ondragstart = event => {
      draggedCard = card;
      event.dataTransfer!.effectAllowed = "move";
      event.dataTransfer!.setData("text/plain", card.text);
      event.dataTransfer!.setDragImage(card.node, 0, 0);
    };
    grip.ondragend = () => { draggedCard = undefined; };
    card.node.ondragover = event => {
      if (!draggedCard || draggedCard.session !== card.session || draggedCard.status !== "queued") return;
      event.preventDefault();
      if (draggedCard === card) return;
      const { top, height } = card.node.getBoundingClientRect();
      const queue = queuedFor(card.session);
      const after = event.clientY > top + height / 2;
      if (queue.indexOf(draggedCard) - queue.indexOf(card) !== (after ? 1 : -1)) reorderQueue(draggedCard, card, after);
    };
    card.node.ondrop = event => { if (draggedCard) event.preventDefault(); };
    const edit = button("Edit", () => {
      if (state.picking || deps.codeComposer.open) return notice("Finish inserting code or context first.", "warning");
      const draft = snapshotPrompt();
      if (draft.text || draft.context.length) {
        stashPrompt(draft);
        notice("Draft stashed · Open History to restore it.", "info");
      }
      deps.followUps.commitFollowUp(card.id);
      restorePrompt(card.draft!);
    });
    const up = button("↑", () => move(-1, up, down));
    up.ariaLabel = "Move up";
    const down = button("↓", () => move(1, down, up));
    down.ariaLabel = "Move down";
    const send = button("Send now", () => runFollowUp(deps.currentView, card));
    controls.append(grip, edit, up, down, send);
    card.action.before(controls);
    return card.queue = { controls, up, down, send };
  }

  function refreshQueueRail() {
    const rail = $("queue-rail");
    const items = queuedFor(state.session?.id);
    rail.hidden = !items.length;
    rail.textContent = items.length + "/5 queued" + (state.run ? " after run" : " · Send when ready");
    for (const [index, card] of items.entries()) {
      card.order = index;
      const { up, down, send } = card.queue?.controls.isConnected ? card.queue : queueControls(card);
      up.disabled = index === 0;
      down.disabled = index === items.length - 1;
      send.disabled = Boolean(state.busy || state.operation || state.picking || card.starting);
      send.title = state.busy ? "Wait for the running turn to finish" : "Send this follow-up";
    }
  }
  $("queue-rail").onclick = () => {
    const collapsed = $("guidance").classList.toggle("queue-collapsed");
    $("queue-rail").setAttribute("aria-expanded", String(!collapsed));
  };
  new MutationObserver(refreshQueueRail).observe($("guidance"), { childList: true, subtree: true, attributes: true, attributeFilter: ["data-status"] });

  return { queuedFor, refreshQueueRail };
}
