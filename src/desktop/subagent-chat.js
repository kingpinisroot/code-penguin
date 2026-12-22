import { activityDisclosures, appendActivity, helperActivity, helperMetadata, helperState } from "./chat-activity.js";

/** The dialog with one subagent's transcript. */
export function mountSubagentChat({ $, el, button, icon, request, notice, formatDuration, markdown, toolActivity, reasoningBlock, helperLogo, serverNow, stopHelper }) {
  const dialog = $("subagent-chat");
  const body = $("subagent-entries");
  const main = document.querySelector("main");
  let selected, frame;

  // Center over the chat column. A column too narrow for the dialog leaves it to the window.
  function place() {
    const rect = main.getBoundingClientRect();
    const fits = rect.width >= 480;
    dialog.style.setProperty("--chat-top", rect.top + "px");
    dialog.style.setProperty("--chat-left", (fits ? rect.left : 0) + "px");
    dialog.style.setProperty("--chat-right", (fits ? innerWidth - rect.right : 0) + "px");
  }
  new ResizeObserver(place).observe(main);
  window.addEventListener("resize", place);

  function close() {
    selected = null;
    cancelAnimationFrame(frame);
    dialog.close();
    body.replaceChildren();
    if (document.activeElement === document.body) {
      const selected = $("workbench").querySelector('.wb-top [aria-selected="true"]');
      const fallback = [selected?.id === "tab-details" && selected, $("activity-toggle"), $("workbench-toggle"), selected,
        $("composer-markdown"), $("pending-attachments"), $("prompt")]
        .find(node => node && !node.closest("[inert]") && node.checkVisibility({ visibilityProperty: true }));
      fallback?.focus();
    }
  }
  $("subagent-back").onclick = close;
  $("subagent-stop").onclick = () => { if (selected) stopHelper(selected.id); };
  dialog.oncancel = event => { event.preventDefault(); close(); };
  // The backdrop reports the dialog itself. So does a text selection that starts
  // inside and ends outside, which must not close anything.
  let pressedInside = false;
  dialog.addEventListener("pointerdown", event => { pressedInside = event.target !== dialog; });
  dialog.addEventListener("click", event => {
    if (event.target === dialog && !pressedInside) close();
    pressedInside = false;
  });

  // Also runs once a second, so the last activity never goes stale.
  function renderStatus(agent) {
    const status = $("subagent-status");
    const label = [helperState(agent), helperActivity(agent, serverNow())].filter(Boolean).join(" · ");
    if (status.textContent !== label) status.textContent = label;
    status.dataset.status = agent.status;
    status.dataset.state = agent.status === "running" ? agent.state ?? "running" : agent.status;
    const stop = $("subagent-stop");
    const focused = document.activeElement === stop;
    stop.hidden = agent.status !== "running" || !agent.canStop;
    stop.disabled = agent.state === "stopping";
    if (focused && (stop.hidden || stop.disabled)) $("subagent-back").focus();
  }

  function copyControl(text) {
    const control = button(undefined, async () => {
      try {
        if (window.penguinDesktop?.copyCode) await window.penguinDesktop.copyCode(text);
        else await navigator.clipboard.writeText(text);
      } catch { return notice("Select the text to copy it manually."); }
      show("Copied", "check");
      setTimeout(show, 1200, "Copy response", "copy");
    }, "msg-action helper-copy");
    function show(label, symbol) {
      control.title = control.ariaLabel = label;
      control.classList.toggle("done", symbol === "check");
      control.replaceChildren(icon(symbol));
    }
    show("Copy response", "copy");
    return control;
  }

  function collapsible(label, text, content, key, className) {
    const details = el("details", undefined, `helper-collapsible ${className}`);
    details.open = true;
    details.dataset.collapseKey = key;
    const summary = el("summary");
    summary.append(
      el("strong", `${label} · ${text.length.toLocaleString()} chars`),
      el("span", text.replace(/\s+/g, " ").trim().slice(0, 90), "helper-preview"),
    );
    details.append(summary, content);
    return details;
  }

  function prompt(label, text, key) {
    const content = el("p", text, "helper-prompt");
    if (text.length > 500 || text.split("\n").length > 8) return collapsible(label, text, content, key, "helper-note");
    const note = el("section", undefined, "helper-note");
    note.append(el("h3", label), content);
    return note;
  }

  function reply(label, text, key) {
    const node = el("div", undefined, "helper-reply");
    const isLong = text.length > 1200 || text.split("\n").length > 18;
    const content = markdown(text);
    node.append(isLong ? collapsible(label, text, content, key, "helper-reply-block") : content, copyControl(text));
    return node;
  }

  function render(agent) {
    const running = agent.status === "running";
    renderStatus(agent);
    const follow = body.scrollHeight - body.scrollTop - body.clientHeight < 36;
    // Only reparse the streaming reply while the surrounding entries stay unchanged.
    const last = agent.entries?.at(-1);
    if (running && last?.kind === "assistant" && selected.reply === last && selected.tools === agent.toolRevision) {
      selected.bubble.replaceChildren(last.text);
      if (follow) body.scrollTop = body.scrollHeight;
      return;
    }
    const restore = activityDisclosures(body);
    const copies = () => [...body.querySelectorAll(".helper-copy")];
    const copyFocus = copies().indexOf(document.activeElement);
    $("subagent-name").textContent = agent.name;
    $("subagent-logo").replaceChildren(helperLogo(agent));
    $("subagent-meta").replaceChildren(...helperMetadata(el, agent, formatDuration));
    body.replaceChildren();
    if (agent.error) {
      const error = el("p", agent.error, "danger");
      error.prepend(icon("warning"));
      body.append(error);
    }
    // Everything the subagent does between two prompts belongs to one turn.
    let turn;
    function agentTurn() {
      if (turn) return turn;
      turn = el("article", undefined, "helper-turn");
      const heading = el("header");
      heading.append(helperLogo(agent), el("strong", agent.name));
      turn.append(heading);
      body.append(turn);
      return turn;
    }
    const entries = agent.entries?.length ? agent.entries : [{ kind: "task", text: agent.task }];
    entries.forEach((entry, index) => {
      if (entry.kind === "tool") {
        const tool = toolActivity({ id: entry.toolCallId, name: entry.name, display: entry.display });
        appendActivity(agentTurn(), tool.row, el, icon, running);
        tool.update(entry.display);
      } else if (entry.kind === "assistant") {
        if (entry.reasoning) agentTurn().append(reasoningBlock(entry.reasoning));
        if (running && entry === last) {
          selected.reply = entry;
          selected.tools = agent.toolRevision;
          selected.bubble = el("div", entry.text, "helper-stream");
          agentTurn().append(selected.bubble);
        } else if (entry.text) agentTurn().append(reply("Response", entry.text, `reply-${index}`));
      } else if (entry.text) {
        turn = undefined;
        body.append(prompt(entry.kind === "task" ? "Task" : "User note", entry.text, `prompt-${index}`));
      }
    });
    if (agent.summary && agent.summary !== agent.error && !entries.some(entry => entry.kind === "assistant" && entry.text))
      agentTurn().append(reply("Result", agent.summary, "summary"));
    if (agent.truncated || agent.taskTruncated && running || (!agent.entries?.length && (agent.taskTruncated || agent.summaryTruncated)))
      body.append(el("small", "Transcript shortened"));
    restore();
    copies()[copyFocus]?.focus({ preventScroll: true });
    if (agent.error) body.scrollTop = 0;
    if (running && follow) body.scrollTop = body.scrollHeight;
  }

  async function update(agents) {
    if (!selected || selected.requested) return;
    const agent = agents.get(selected.id);
    if (!agent) return close();
    cancelAnimationFrame(frame);
    if (agent.status === "running") {
      frame = requestAnimationFrame(() => render(agent));
      return;
    }
    const target = selected;
    target.requested = true;
    render(agent);
    if (agent.hasTranscript === false) return;
    try {
      const { subagent } = await request("/api/sessions/" + encodeURIComponent(target.session) +
        "/subagents/" + encodeURIComponent(target.id));
      if (target === selected) render({ ...agent, ...subagent, error: subagent.error || agent.error });
    } catch (error) {
      if (target === selected) body.append(el("small", error.message));
    }
  }
  return {
    update,
    tick(agents) {
      const agent = selected && agents.get(selected.id);
      if (agent?.status === "running") renderStatus(agent);
    },
    open(session, id, agents) {
      selected = { session, id };
      place();
      dialog.showModal();
      void update(agents);
    },
    dismiss() { if (dialog.open) close(); },
  };
}
