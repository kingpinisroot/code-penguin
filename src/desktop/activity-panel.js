import { helperDetail, sourceLink } from "./chat-activity.js";

export function mountActivityPanel({ $, el, button, icon, request, formatDuration, reveal, closeWorkbench }) {
  const panel = $("activity-panel");
  const toggle = $("activity-toggle");
  const narrow = matchMedia("(max-width: 1024px)");
  let expanded = sessionStorage.getItem("activity-panel") !== "closed";
  let overlay = false;
  function layout() {
    toggle.hidden = !panel.querySelector(".panel-section:not([hidden])");
    panel.hidden = toggle.hidden || !$("workbench").hidden || !(narrow.matches ? overlay : expanded);
    toggle.ariaExpanded = String(!panel.hidden);
  }
  function show(open) {
    if (open && !$("workbench").hidden) closeWorkbench();
    if (narrow.matches) overlay = open;
    else {
      expanded = open;
      sessionStorage.setItem("activity-panel", open ? "open" : "closed");
    }
    layout();
    (open ? $("activity-close") : toggle).focus();
  }
  toggle.onclick = () => show(panel.hidden);
  $("activity-close").onclick = () => show(false);
  panel.onkeydown = event => {
    if (event.key === "Escape") show(false);
  };
  narrow.onchange = () => { overlay = false; layout(); };

  function section(symbol, title, tab) {
    const node = el(tab ? "div" : "details", undefined, "panel-section");
    node.hidden = true;
    const heading = tab ? button("", () => {
      overlay = false;
      reveal(tab);
    }, "quiet-button") : el("summary");
    const count = el("small");
    heading.append(icon(symbol), el("strong", title), count, icon("right"));
    node.append(heading);
    panel.append(node);
    return { node, heading, count };
  }
  const changes = section("diff", "Changes", "diffs");
  changes.heading.querySelector("strong").append(el("small", "Project-wide Git changes"));
  const sidechat = section("chat", "Sidechat", "sidechat");
  const subagents = section("reason", "Subagents");
  const sources = section("globe", "Sources");
  const helpers = el("div", undefined, "panel-helpers");
  const links = el("div", undefined, "panel-links");
  subagents.node.append(helpers);
  sources.node.append(links);

  let generation = 0;
  let projectId;
  async function git(id) {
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
        changes.count.textContent = status.files.length + (status.truncated ? "+" : "");
        changes.heading.title = Object.entries(status.counts).map(([name, count]) => count + " " + name).join(" · ");
      }
    } catch {
      if (check === generation) changes.node.hidden = true;
    }
    layout();
  }

  let owner, current;
  function sync(id, activity, force = false) {
    if (owner === id && current === activity && !force) return;
    const switched = owner !== id;
    if (switched) {
      sources.node.open = subagents.node.open = false;
      overlay = false;
      panel.scrollTop = 0;
    }
    owner = id;
    current = activity;
    const { agents, sources: records, truncated } = activity;
    sources.node.hidden = !records.size;
    sources.count.textContent = records.size + (truncated.sources ? "+" : "");
    if (switched || !force) links.replaceChildren();
    for (const item of [...records.values()].slice(links.childElementCount)) links.append(sourceLink(el, item));
    subagents.node.hidden = !agents.size;
    const sorted = [...agents.values()].sort((a, b) => Number(b.status === "running") - Number(a.status === "running"));
    const active = sorted.filter(item => item.status === "running").length;
    subagents.count.textContent = active ? active + " active" : agents.size + (truncated.subagents ? "+" : "");
    const focus = helpers.contains(document.activeElement) && document.activeElement;
    const previous = new Map(Array.from(helpers.children, node => [node.dataset.id, node]));
    const rows = sorted.map(agent => {
      const row = (switched ? undefined : previous.get(agent.id)) ?? el("details");
      row.dataset.id = agent.id;
      const summary = row.firstElementChild ?? el("summary");
      summary.replaceChildren(icon("right"), el("strong", agent.name), el("small", agent.status));
      row.replaceChildren(summary, helperDetail(el, agent, formatDuration));
      return row;
    });
    helpers.replaceChildren(...rows);
    if (focus?.isConnected) focus.focus({ preventScroll: true });
    layout();
  }

  return {
    sync, git,
    sidechat(exists, running) {
      sidechat.node.hidden = !exists;
      sidechat.count.textContent = running ? "Replying" : "";
      layout();
    },
    dismissOverlay() { overlay = false; layout(); },
  };
}
