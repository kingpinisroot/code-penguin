const reasons = {
  run_stopped: "Run stopped", max_turns: "Turn limit reached", truncated: "Response truncated",
  run_completed: "Run ended before delivery", run_failed: "Run failed",
};

export function guidanceQueue({ $, el, button, state, request, notice, announce, syncDraft, cards }) {
  // Unsent text stays local to the chat. Only the server's committed user
  // message belongs in the transcript.
  const tray = $("guidance");
  let active;
  function show() {
    for (const card of cards.values()) {
      card.node.hidden = card.session !== state.session?.id;
      if (card.retry) card.retry.disabled = state.busy;
    }
    for (const node of tray.querySelectorAll("[data-status=sending]")) {
      node.hidden = node.dataset.session !== (state.session?.id ?? "");
    }
    tray.hidden = !tray.querySelector(":scope > :not([hidden])");
  }
  function remove(card) {
    cards.delete(card.id);
    card.node.remove();
    show();
  }
  function restore(card) {
    if (state.busy || card.session !== state.session?.id) return;
    const input = $("prompt");
    if (input.value.trim()) return notice("Save or send your current draft before restoring this message.");
    input.value = card.text;
    input.dispatchEvent(new Event("input"));
    input.focus();
    remove(card);
  }
  async function cancel(card) {
    card.action.disabled = true;
    card.action.textContent = "Cancelling…";
    try {
      await request("/api/steer/cancel", "POST", { id: card.run.id, guidanceId: card.id });
      update(card.run, { id: card.id, status: "cancelled", reason: "user" });
    } catch (error) {
      if (card.status !== "queued") return;
      card.action.disabled = false;
      card.action.textContent = "Cancel";
      notice(error.message);
    }
  }
  function update(run, event) {
    if (!run) return;
    const { id, status, reason } = event;
    // The stream and POST responses can arrive in either order. Never let
    // a late acknowledgement resurrect a delivered or cancelled item.
    if (run.final.has(id)) return;
    if (event.text === run.submission) run.sendingNode?.remove();
    let card = cards.get(id);
    if (status === "delivered") {
      run.final.add(id);
      if (card) remove(card);
      if (run.session === state.session?.id) announce("Guidance delivered.");
      return;
    }
    if (!card) {
      const node = el("article", undefined, "guidance-message");
      node.dataset.guidanceId = id;
      card = { node, id, run, session: run.session, text: event.text ?? run.submission };
      cards.set(id, card);
      tray.append(node);
    }
    if (status === "queued" && card.status === "queued") return;
    card.status = status;
    card.node.dataset.status = status;
    const label = status === "queued" ? "Queued for the next step"
      : status === "cancelled" ? "Cancelled" : "Not delivered";
    const line = el("div", undefined, "guidance-state");
    line.append(el("small", [label, reasons[reason]].filter(Boolean).join(" · ")));
    if (status === "queued") {
      card.action = button("Cancel", () => cancel(card), "quiet-button");
      line.append(card.action);
    } else {
      run.final.add(id);
      card.retry = button("Use as message", () => restore(card), "quiet-button");
      card.retry.title = "Return this text to the composer after the run ends";
      line.append(card.retry, button("Dismiss", () => remove(card), "quiet-button"));
    }
    card.node.replaceChildren(el("p", card.text), line);
    show();
    if (!card.node.hidden) {
      tray.scrollTop = tray.scrollHeight;
      announce("Guidance · " + label);
    }
  }
  async function send(text) {
    const run = active;
    if (!run || run.submission || !state.steer) return;
    run.submission = text;
    if (run.mode === "queued") {
      // The cancellation ID arrives in either the stream or the POST reply.
      run.sendingNode = el("article", undefined, "guidance-message");
      run.sendingNode.dataset.status = "sending";
      run.sendingNode.dataset.session = run.session ?? "";
      run.sendingNode.append(el("p", text), el("small", "Submitting guidance…"));
      tray.append(run.sendingNode);
      show();
      tray.scrollTop = tray.scrollHeight;
    }
    syncDraft();
    try {
      const result = await request("/api/steer", "POST", { id: run.id, text });
      if (result.delivery === "queued") {
        update(run, { id: result.guidanceId, text, status: run.closed ? "not_delivered" : "queued",
          reason: run.closed ? "run_completed" : undefined });
      } else notice("Sent to the running turn");
      if (state.session?.id === run.session && $("prompt").value.trim() === text) $("prompt").value = "";
      else if (state.drafts.get(run.session)?.trim() === text) state.drafts.delete(run.session);
    } catch (error) {
      notice(error.code === "guidance_queue_full" ? "Guidance queue full. Wait or cancel a queued message." : error.message);
    } finally {
      run.sendingNode?.remove();
      run.sendingNode = null;
      run.submission = null;
      show();
      syncDraft();
    }
  }
  return {
    show, send,
    get sending() { return Boolean(active?.submission); },
    get mode() { return active?.mode; },
    start(id, mode) { active = { id, mode, session: state.session?.id, final: new Set() }; },
    bind(session) {
      if (!active) return;
      active.session = session;
      if (active.sendingNode) active.sendingNode.dataset.session = session;
      for (const card of cards.values()) if (card.run === active) card.session = session;
      show();
    },
    event(data) { update(active, data); },
    delivered(id) { update(active, { id, status: "delivered" }); },
    reconcile(timeline) {
      for (const item of timeline ?? []) {
        const card = cards.get(item.guidance?.id);
        if (card && card.session === state.session?.id) {
          card.run.final.add(card.id);
          remove(card);
        }
      }
    },
    end(stopped) {
      if (!active) return;
      active.closed = true;
      active.sendingNode?.remove();
      for (const card of cards.values()) {
        if (card.run === active && card.status === "queued") update(active, {
          id: card.id, status: stopped ? "cancelled" : "not_delivered", reason: stopped ? "run_stopped" : "run_failed",
        });
      }
      active = undefined;
    },
  };
}
