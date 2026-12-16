import { activityDisclosures, appendActivity, helperMetadata, helperTarget, sourceLink } from "./chat-activity.js";

function subagentChat({ $, el, icon, request, formatDuration, markdown, toolActivity, reasoningBlock }) {
  const dialog = $("subagent-chat");
  const body = $("subagent-entries");
  let selected, frame;
  const main = document.querySelector("main");
  function center() {
    const rect = main.getBoundingClientRect();
    dialog.style.left = rect.left + "px";
    dialog.style.width = Math.min(780, rect.width - 32) + "px";
  }
  new ResizeObserver(center).observe(main);
  function close() {
    selected = null;
    cancelAnimationFrame(frame);
    dialog.close();
    body.replaceChildren();
    $("activity-toggle").focus();
  }
  dialog.querySelector("button").onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };

  function renderCollapsible(label, text, contentNode, key, extraClass) {
    const details = el("details", undefined, `helper-collapsible ${extraClass}`);
    details.open = true;
    details.dataset.collapseKey = key;
    const summary = el("summary");
    summary.append(
      el("strong", `${label} · ${text.length.toLocaleString()} chars`),
      el("span", text.replace(/\s+/g, " ").trim().slice(0, 90), "helper-preview"),
    );
    details.append(summary, contentNode);
    return details;
  }

  function render(agent) {
    const running = agent.status === "running";
    const follow = body.scrollHeight - body.scrollTop - body.clientHeight < 36;
    // Only reparse the streaming reply while the surrounding entries stay unchanged.
    const last = agent.entries?.at(-1);
    if (running && last?.kind === "assistant" && selected.reply === last && selected.tools === agent.toolRevision) {
      selected.bubble.replaceChildren(last.text);
      if (follow) body.scrollTop = body.scrollHeight;
      return;
    }
    const restore = activityDisclosures(body);
    $("subagent-name").textContent = agent.name;
    $("subagent-status").textContent = agent.status;
    $("subagent-status").dataset.status = agent.status;
    $("subagent-meta").replaceChildren(...helperMetadata(el, agent, formatDuration));
    body.replaceChildren();
    if (agent.error) body.append(el("p", agent.error, "danger"));
    const entries = agent.entries?.length ? agent.entries : [{ kind: "task", text: agent.task }];
    entries.forEach((entry, index) => {
      if (entry.kind === "tool") {
        const tool = toolActivity({ id: entry.toolCallId, name: entry.name, display: entry.display });
        appendActivity(body, tool.row, el, icon, running);
        tool.update(entry.display);
      } else if (entry.kind === "assistant") {
        if (entry.reasoning) body.append(reasoningBlock(entry.reasoning));
        if (running && entry === last) {
          selected.reply = entry;
          selected.tools = agent.toolRevision;
          selected.bubble = el("div", entry.text, "helper-stream");
          body.append(selected.bubble);
        } else if (entry.text) {
          const isLong = entry.text.length > 1200 || entry.text.split("\n").length > 18;
          const rendered = markdown(entry.text);
          body.append(isLong ? renderCollapsible("Response", entry.text, rendered, `reply-${index}`, "helper-reply-block") : rendered);
        }
      } else if (entry.text) {
        const isLong = entry.text.length > 500 || entry.text.split("\n").length > 8;
        const promptNode = el("p", entry.text, "helper-prompt");
        body.append(isLong ? renderCollapsible(entry.kind === "task" ? "Task" : "User note", entry.text, promptNode, `prompt-${index}`, "helper-prompt-block") : promptNode);
      }
    });
    if (agent.summary && agent.summary !== agent.error && !entries.some(entry => entry.kind === "assistant" && entry.text)) {
      const isLong = agent.summary.length > 1200 || agent.summary.split("\n").length > 18;
      const rendered = markdown(agent.summary);
      body.append(isLong ? renderCollapsible("Result", agent.summary, rendered, "summary", "helper-reply-block") : rendered);
    }
    if (agent.truncated || agent.taskTruncated && running || (!agent.entries?.length && (agent.taskTruncated || agent.summaryTruncated)))
      body.append(el("small", "Transcript shortened"));
    restore();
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
    open(session, id, agents) {
      selected = { session, id };
      center();
      dialog.showModal();
      void update(agents);
    },
    dismiss() { if (dialog.open) close(); },
  };
}

export function mountActivityPanel(options) {
  const { $, el, button, icon, request, reveal, closeWorkbench } = options;
  const chat = subagentChat(options);
  const panel = $("activity-panel");
  const toggle = $("activity-toggle");
  function position() {
    if (panel.hidden) return;
    const { bottom, right } = toggle.getBoundingClientRect();
    panel.style.top = bottom + 6 + "px";
    panel.style.right = Math.max(8, Math.min(innerWidth - right, innerWidth - panel.offsetWidth - 8)) + "px";
    panel.style.maxHeight = Math.max(0, innerHeight - bottom - 16) + "px";
  }
  function show(open) {
    if (open && !$("workbench").hidden) closeWorkbench();
    panel.hidden = !open;
    toggle.ariaExpanded = String(open);
    position();
    (open ? $("activity-close") : toggle).focus({ preventScroll: true });
  }
  function dismissOverlay() {
    if (!panel.hidden) show(false);
    chat.dismiss();
  }
  function layout() {
    toggle.hidden = !panel.querySelector(".panel-section:not([hidden])");
    if (toggle.hidden && !panel.hidden) show(false);
  }
  toggle.onclick = () => show(panel.hidden);
  $("activity-close").onclick = () => show(false);
  window.addEventListener("resize", position);
  document.addEventListener("click", event => {
    if (!panel.hidden && !panel.contains(event.target) && !toggle.contains(event.target)) show(false);
  }, true);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !panel.hidden) {
      event.stopPropagation();
      show(false);
    }
  }, true);

  function section(symbol, title, tab) {
    const node = el(tab ? "div" : "details", undefined, "panel-section");
    node.hidden = true;
    const heading = tab ? button("", () => reveal(tab), "quiet-button") : el("summary");
    const count = el("small");
    heading.append(icon(symbol), el("strong", title), count, icon("right"));
    node.append(heading);
    panel.append(node);
    return { node, heading, count };
  }
  const changes = section("fork", "Changes", "diffs");
  const repo = el("small");
  changes.heading.querySelector("strong").append(repo);
  const sidechat = section("chat", "Sidechat", "sidechat");
  const subagents = section("reason", "Subagents");
  const helpers = el("div", undefined, "panel-helpers");
  subagents.node.append(helpers);
  const context = el("div", undefined, "panel-section panel-context");
  context.hidden = true;
  const bar = el("div");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", "Context window");
  bar.ariaValueMin = "0";
  bar.ariaValueMax = "100";
  const usageLabel = el("small");
  context.append(el("strong", "Context window"), usageLabel, bar);
  panel.append(context);
  const sources = el("div", undefined, "panel-section panel-sources");
  sources.hidden = true;
  const links = el("div", undefined, "panel-links");
  const more = button("", () => {
    more.ariaExpanded = String(more.ariaExpanded !== "true");
    renderLinks();
  }, "quiet-button");
  sources.append(el("strong", "Sources"), links, more);
  panel.append(sources);

  let generation = 0;
  let projectId;
  async function git(project) {
    const id = project?.id;
    const check = ++generation;
    if (projectId !== id) {
      projectId = id;
      changes.node.hidden = true;
      layout();
    }
    if (!id) return;
    try {
      const status = await request("/api/git/status?" + new URLSearchParams({ projectId: id }));
      if (check !== generation) return;
      changes.node.hidden = !status.repository || !status.files.length;
      if (!changes.node.hidden) {
        repo.textContent = status.repoName || project.name || project.workspace;
        const { stats, files } = status;
        const suffix = stats?.truncated ? "+" : "";
        changes.count.replaceChildren(...(stats ? [
          el("span", "+" + stats.additions + suffix, "wb-plus"), " ",
          el("span", "−" + stats.deletions + suffix, "wb-minus"),
        ] : [files.length + (status.truncated ? "+" : "") + (files.length === 1 ? " file" : " files")]));
        changes.heading.title = "Project-wide Git changes";
      }
    } catch {
      if (check === generation) changes.node.hidden = true;
    }
    layout();
  }

  let owner, current;
  function renderLinks() {
    const all = more.ariaExpanded === "true";
    const records = [...current.sources.values()];
    sources.hidden = !records.length;
    more.hidden = records.length <= 3;
    more.textContent = all ? "Show fewer" : "Show all (" + records.length + ")";
    links.replaceChildren(...records.slice(0, all ? records.length : 3).map(item => {
      const link = sourceLink(el, item);
      link.title = item.url;
      link.lastElementChild.textContent = item.host;
      return link;
    }));
  }
  function sync(id, activity, force = false) {
    if (owner === id && current === activity && !force) return;
    if (owner !== id) {
      dismissOverlay();
      more.ariaExpanded = "false";
      subagents.node.open = false;
      panel.scrollTop = 0;
    }
    owner = id;
    current = activity;
    renderLinks();
    const { agents } = activity;
    subagents.node.hidden = !agents.size;
    const sorted = [...agents.values()].sort((a, b) => Number(b.status === "running") - Number(a.status === "running"));
    const active = sorted.filter(item => item.status === "running").length;
    const finished = agents.size - active;
    subagents.count.textContent = [active && active + " active", finished && finished + " finished"].filter(Boolean).join(" · ");
    subagents.count.classList.toggle("running", !!active);
    subagents.count.classList.toggle("danger", !active && sorted.some(agent => ["failed", "stopped"].includes(agent.status)));
    const focus = helpers.contains(document.activeElement) && document.activeElement.dataset.id;
    helpers.replaceChildren(...sorted.map(agent => {
      const row = button("", () => {
        show(false);
        chat.open(id, agent.id, agents);
      }, "quiet-button");
      row.dataset.id = agent.id;
      const status = el("small", agent.status, "helper-status");
      status.dataset.status = agent.status;
      row.append(el("strong", agent.name), status);
      const target = helperTarget(el, agent);
      if (target) row.append(target);
      if (agent.task) row.append(el("span", agent.task));
      if (agent.status !== "running" && agent.error) {
        const reason = el("span", agent.error, "danger");
        reason.title = agent.error;
        row.append(reason);
      }
      return row;
    }));
    if (focus) helpers.querySelector('[data-id="' + CSS.escape(focus) + '"]')?.focus({ preventScroll: true });
    void chat.update(agents);
    layout();
  }

  return {
    sync, git, dismissOverlay,
    openAgent(id) {
      if (!owner || !current?.agents?.size) return false;
      const targetId = current.agents.has(id)
        ? id
        : [...current.agents.values()].find(agent => agent.parentToolCallId === id)?.id;
      if (!targetId) return false;
      if (!panel.hidden) show(false);
      chat.open(owner, targetId, current.agents);
      return true;
    },
    progress: chat.update,
    context(usage) {
      context.hidden = !usage;
      if (usage) {
        const percent = Math.min(100, usage.utilization * 100);
        const label = (usage.source === "estimated" ? "~" : "") + Math.round(usage.utilization * 100) +
          "% · " + usage.tokens.toLocaleString() + " / " + usage.window.toLocaleString();
        usageLabel.textContent = label;
        bar.ariaValueNow = String(Math.round(percent));
        bar.ariaValueText = label;
        bar.style.setProperty("--used", percent + "%");
        bar.dataset.level = percent >= 95 ? "critical" : percent >= 80 ? "high" : "normal";
      }
      layout();
    },
    sidechat(exists, running) {
      sidechat.node.hidden = !exists;
      sidechat.count.textContent = running ? "Replying" : "";
      layout();
    },
  };
}
