const reasons: Record<string, string> = {
  run_stopped: "Run stopped", max_turns: "Turn limit reached", truncated: "Response truncated",
  run_completed: "Run ended before delivery", run_failed: "Run failed",
};

type GuidancePriority = "steer" | "queue";
type GuidanceStatus = "queued" | "delivered" | "cancelled" | "not_delivered";
type RequestFailure = Error & { code?: string };

/** A context token of the composer. Only the composer reads its contents. */
type ContextToken = object;

interface PromptDraft { text: string; context?: ContextToken[] }

interface GuidanceEvent {
  id: string;
  status: GuidanceStatus;
  reason?: string;
  text?: string;
  priority?: GuidancePriority;
}

/** One main run that can take guidance. `final` holds the IDs that reached an end state. */
interface GuidanceRun {
  id: string;
  mode: string;
  session?: string;
  final: Set<string>;
  submission?: string | null;
  sendingNode?: HTMLElement | null;
  closed?: boolean;
}

/** A message in the tray: guidance of `run`, or a local follow-up (`afterRun`) with its `draft`. */
interface GuidanceCard {
  node: HTMLElement;
  id: string;
  session?: string;
  text: string;
  run?: GuidanceRun;
  priority?: GuidancePriority;
  status?: GuidanceStatus;
  draft?: PromptDraft;
  afterRun?: boolean;
  action?: HTMLButtonElement;
  retry?: HTMLButtonElement;
}

interface GuidanceDeps {
  $: (id: string) => HTMLElement;
  el: <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => HTMLElementTagNameMap[K];
  button: (label: string, action: () => void, className?: string) => HTMLButtonElement;
  state: {
    session?: { id: string } | null;
    busy: boolean;
    steer: boolean;
    drafts: Map<string | undefined, string>;
    contextDrafts: Map<string | undefined, ContextToken[]>;
  };
  request: <T = unknown>(url: string, method?: string, data?: unknown) => Promise<T>;
  notice: (message: string, kind?: string) => void;
  announce: (message: string) => void;
  syncDraft: () => void;
  cards: Map<string | undefined, GuidanceCard>;
  snapshotPrompt: () => Required<PromptDraft>;
  restorePrompt: (draft: PromptDraft, focus?: boolean) => void;
  contextFiles: (context: ContextToken[]) => Array<{ name: string }>;
  discardUnusedPastes: () => void;
}

export function guidanceQueue({ $, el, button, state, request, notice, announce, syncDraft, cards, snapshotPrompt, restorePrompt, contextFiles, discardUnusedPastes }: GuidanceDeps) {
  // Unsent text stays local to the chat. Only the server's committed user
  // message belongs in the transcript.
  const tray = $("guidance");
  let active: GuidanceRun | undefined;
  const followUps: GuidanceCard[] = [];
  function show() {
    for (const card of cards.values()) {
      card.node.hidden = card.session !== state.session?.id;
      if (card.retry) card.retry.disabled = state.busy;
    }
    for (const node of tray.querySelectorAll<HTMLElement>("[data-status=sending]")) {
      node.hidden = node.dataset.session !== (state.session?.id ?? "");
    }
    tray.hidden = !tray.querySelector(":scope > :not([hidden])");
  }
  function remove(card: GuidanceCard) {
    cards.delete(card.id);
    const index = followUps.indexOf(card);
    if (index >= 0) followUps.splice(index, 1);
    card.node.remove();
    if (card.draft) discardUnusedPastes();
    show();
  }
  function summary(card: GuidanceCard) {
    return el("p", [card.text, ...contextFiles(card.draft?.context ?? []).map(file => file.name)].filter(Boolean).join("\n"));
  }
  function restore(card: GuidanceCard) {
    if (state.busy || card.session !== state.session?.id) return;
    const current = snapshotPrompt();
    if (current.text.trim() || current.context.length) return notice("Save or send your current draft before restoring this message.");
    restorePrompt(card.draft ?? { text: card.text });
    remove(card);
  }
  async function cancel(card: GuidanceCard) {
    if (card.afterRun) {
      card.status = "cancelled";
      card.node.dataset.status = "cancelled";
      const index = followUps.indexOf(card);
      if (index >= 0) followUps.splice(index, 1);
      const line = el("div", undefined, "guidance-state");
      line.append(el("small", "Cancelled"));
      card.retry = button("Use as message", () => restore(card), "quiet-button");
      card.retry.title = "Return this message to the composer after the run ends";
      line.append(card.retry, button("Dismiss", () => remove(card), "quiet-button"));
      card.node.replaceChildren(summary(card), line);
      show();
      if (!card.node.hidden) announce("Follow-up cancelled");
      return;
    }
    card.action!.disabled = true;
    card.action!.textContent = "Cancelling…";
    try {
      await request("/api/steer/cancel", "POST", { id: card.run!.id, guidanceId: card.id });
      update(card.run, { id: card.id, status: "cancelled", reason: "user" });
    } catch (error) {
      if (card.status !== "queued") return;
      card.action!.disabled = false;
      card.action!.textContent = "Cancel";
      notice((error as RequestFailure).message);
    }
  }
  function update(run: GuidanceRun | undefined, event: GuidanceEvent) {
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
      card = { node, id, run, session: run.session, text: (event.text ?? run.submission)!, priority: event.priority };
      cards.set(id, card);
      tray.append(node);
    } else if (event.priority) {
      card.priority = event.priority;
    }
    if (status === "queued" && card.status === "queued") return;
    card.status = status;
    card.node.dataset.status = status;
    const label = status === "queued"
      ? (card.priority === "steer" ? "Steering next step" : "Queued for the next step")
      : status === "cancelled" ? "Cancelled" : "Not delivered";
    const line = el("div", undefined, "guidance-state");
    line.append(el("small", [label, reasons[reason!]].filter(Boolean).join(" · ")));
    if (status === "queued") {
      card.action = button("Cancel", () => cancel(card!), "quiet-button");
      line.append(card.action);
    } else {
      run.final.add(id);
      card.retry = button("Use as message", () => restore(card!), "quiet-button");
      card.retry.title = "Return this message to the composer after the run ends";
      line.append(card.retry, button("Dismiss", () => remove(card!), "quiet-button"));
    }
    card.node.replaceChildren(summary(card), line);
    show();
    if (!card.node.hidden) {
      tray.scrollTop = tray.scrollHeight;
      announce("Guidance · " + label);
    }
  }
  async function send(text: string, mode = "queue") {
    const run = active;
    if (!run || run.submission || !state.steer) return;
    const priority = mode === "steer" ? "steer" : "queue";
    const draft = snapshotPrompt();
    run.submission = text;
    if (run.mode === "queued") {
      // The cancellation ID arrives in either the stream or the POST reply.
      run.sendingNode = el("article", undefined, "guidance-message");
      run.sendingNode.dataset.status = "sending";
      run.sendingNode.dataset.session = run.session ?? "";
      run.sendingNode.append(el("p", text), el("small", priority === "steer" ? "Submitting steer…" : "Submitting guidance…"));
      tray.append(run.sendingNode);
      show();
      tray.scrollTop = tray.scrollHeight;
    }
    syncDraft();
    try {
      const payload = priority === "steer" ? { id: run.id, text, mode: "steer" } : { id: run.id, text };
      const result = await request<{ delivery?: string; guidanceId: string; mode?: GuidancePriority }>("/api/steer", "POST", payload);
      if (result.delivery === "queued") {
        update(run, { id: result.guidanceId, text, priority: result.mode ?? priority,
          status: run.closed ? "not_delivered" : "queued",
          reason: run.closed ? "run_completed" : undefined });
      } else notice("Sent to the running turn", "success");
      if (state.session?.id === run.session) {
        const current = snapshotPrompt();
        if (current.text === draft.text && !contextFiles(current.context).length) restorePrompt({ text: "" }, false);
      } else if (state.drafts.get(run.session) === draft.text && !contextFiles(state.contextDrafts.get(run.session) ?? []).length) {
        state.drafts.delete(run.session);
        state.contextDrafts.delete(run.session);
      }
    } catch (error) {
      notice((error as RequestFailure).code === "guidance_queue_full" ? "Guidance queue full. Wait or cancel a queued message." : (error as RequestFailure).message);
    } finally {
      run.sendingNode?.remove();
      run.sendingNode = null;
      run.submission = null;
      show();
      syncDraft();
    }
  }
  function queueAfterRun(sessionId: string | undefined, text: string) {
    const draft = snapshotPrompt();
    if (!sessionId || (!text.trim() && !contextFiles(draft.context).length)) return;
    if (followUps.filter((item) => item.session === sessionId && item.status === "queued").length >= 5) {
      notice("Follow-up queue is full (up to 5 messages).");
      return;
    }
    const id = `after-${crypto.randomUUID()}`;
    const node = el("article", undefined, "guidance-message");
    node.dataset.guidanceId = id;
    node.dataset.status = "queued";
    const card: GuidanceCard = { node, id, session: sessionId, text: text.trim(), draft, status: "queued", afterRun: true };
    const line = el("div", undefined, "guidance-state");
    line.append(el("small", "Queued for after this run"));
    card.action = button("Cancel", () => cancel(card), "quiet-button");
    line.append(card.action);
    node.replaceChildren(summary(card), line);
    cards.set(id, card);
    followUps.push(card);
    tray.append(node);
    restorePrompt({ text: "" });
    show();
    if (!card.node.hidden) {
      tray.scrollTop = tray.scrollHeight;
      announce("Queued follow-up for after this run");
    }
    syncDraft();
  }
  function peekFollowUp(sessionId: string | undefined) {
    const card = followUps.find((item) => item.session === sessionId && item.status === "queued");
    return card ? { id: card.id, text: card.text, draft: card.draft } : null;
  }
  function commitFollowUp(id: string) {
    const card = cards.get(id);
    if (card?.afterRun) remove(card);
  }
  function renderFailedFollowUp(card: GuidanceCard, stopped: boolean, customReason?: string) {
    card.status = stopped ? "cancelled" : "not_delivered";
    card.node.dataset.status = card.status;
    const idx = followUps.indexOf(card);
    if (idx >= 0) followUps.splice(idx, 1);
    const line = el("div", undefined, "guidance-state");
    const detail = customReason ?? (stopped ? reasons.run_stopped : reasons.run_failed);
    line.append(el("small", [stopped ? "Cancelled" : "Not delivered", detail].filter(Boolean).join(" · ")));
    card.retry = button("Use as message", () => restore(card), "quiet-button");
    line.append(card.retry, button("Dismiss", () => remove(card), "quiet-button"));
    card.node.replaceChildren(summary(card), line);
  }
  function restoreFollowUp(id: string, reason = "Could not start follow-up") {
    const card = cards.get(id);
    if (!card?.afterRun || card.status !== "queued") return;
    renderFailedFollowUp(card, false, reason);
    show();
  }
  function failFollowUps(sessionId: string | undefined, stopped: boolean, customReason?: string) {
    for (const card of [...followUps]) {
      if (card.session !== sessionId || card.status !== "queued") continue;
      renderFailedFollowUp(card, stopped, customReason);
    }
    show();
  }
  return {
    show, send, queueAfterRun, peekFollowUp, commitFollowUp, restoreFollowUp, failFollowUps,
    clearSession(session: string) {
      for (const card of cards.values()) if (card.session === session) remove(card);
    },
    get sending() { return Boolean(active?.submission); },
    get mode() { return active?.mode; },
    start(id: string, mode: string) { active = { id, mode, session: state.session?.id, final: new Set<string>() }; },
    bind(session: string) {
      if (!active) return;
      active.session = session;
      if (active.sendingNode) active.sendingNode.dataset.session = session;
      for (const card of cards.values()) if (card.run === active) card.session = session;
      show();
    },
    event(data: GuidanceEvent) { update(active, data); },
    delivered(id: string) { update(active, { id, status: "delivered" }); },
    reconcile(timeline?: Array<{ guidance?: { id: string } }>) {
      for (const item of timeline ?? []) {
        const card = cards.get(item.guidance?.id);
        if (card && card.session === state.session?.id) {
          card.run!.final.add(card.id);
          remove(card);
        }
      }
    },
    end(stopped?: boolean) {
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
