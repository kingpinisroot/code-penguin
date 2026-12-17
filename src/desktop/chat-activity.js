const phrases = {
  command: "Ran commands", read: "Read files", search: "Searched files", edit: "Edited files",
  web: "Searched the web", browser: "Used the browser", agent: "Ran helpers", memory: "Used memory",
  mcp: "Used tools", other: "Used tools",
};

export const activityIcons = {
  command: "terminal", read: "file", search: "search", edit: "edit", web: "globe", browser: "globe",
  mcp: "mcp", agent: "reason", memory: "memory", other: "plugin",
};

export function activityTitle(categories) {
  return [...new Set(categories.map(category => phrases[category] ?? phrases.other))]
    .map((phrase, index) => index ? phrase.toLowerCase() : phrase).join(", ");
}

// Group only adjacent calls in the same assistant block. Keep each row and
// its listeners intact as queued calls acquire their display and finish.
export function appendActivity(block, row, el, icon, live = false) {
  let group = block.lastElementChild;
  if (!group?.classList.contains("tool-group")) {
    group = el("details", undefined, "tool-group");
    group.open = live;
    const heading = el("summary");
    heading.append(icon("right"), el("span"), el("small"));
    group.append(heading);
    block.append(group);
  }
  group.append(row);
  refreshActivity(row, el, icon);
  return group;
}

const repeats = { command: "commands", mcp: "MCP calls", read: "file reads", search: "file searches", web: "web searches" };

export function refreshActivity(row, el, icon) {
  const group = row.closest(".tool-group");
  if (!group) return;
  const rows = [...group.querySelectorAll(".tool-status")];
  const heading = group.firstElementChild;
  heading.querySelector("span").textContent = activityTitle(rows.map(item => item.dataset.category));
  const active = rows.filter(item => ["queued", "running", "waiting for approval"].includes(item.dataset.state));
  const failed = rows.filter(item => ["failed", "timed out", "denied"].includes(item.dataset.state));
  const stopped = rows.filter(item => item.dataset.state === "stopped");
  heading.querySelector("small").textContent = [rows.length, active.length && active.length + " active",
    failed.length && failed.length + " failed", stopped.length && stopped.length + " stopped"].filter(Boolean).join(" · ");
  group.classList.toggle("running", !!active.length);
  group.classList.toggle("failed", !!failed.length);

  // Only fold completed runs. Never bury a pending approval or failure.
  if (row.dataset.state !== "completed" || row.parentElement !== group) return;
  const kind = row.dataset.repeat;
  if (!repeats[kind]) return;
  const similar = item => item?.dataset.repeat === kind && item.dataset.state === "completed";
  let first = row;
  while (similar(first.previousElementSibling)) first = first.previousElementSibling;
  const run = [];
  for (let item = first; similar(item); item = item.nextElementSibling) run.push(item);
  let batch = first.previousElementSibling;
  if (!batch?.classList.contains("tool-batch") || batch.dataset.repeat !== kind) {
    if (run.length < 5) return;
    batch = el("details", undefined, "tool-batch");
    batch.dataset.repeat = kind;
    const summary = el("summary");
    summary.append(icon("right"), el("span"));
    batch.append(summary);
    first.before(batch);
  }
  const focus = run.find(item => item.matches(":focus-within"))?.querySelector(":focus");
  if (focus || run.some(item => item.open)) batch.open = true;
  batch.append(...run);
  batch.querySelector("summary span").textContent = (batch.childElementCount - 1) + " " + repeats[kind];
  focus?.focus({ preventScroll: true });
}

// A final session fetch rebuilds the transcript. Scope keys to turns since
// runtime item IDs can repeat in later runs.
export function activityDisclosures(root) {
  const entries = function* () {
    for (const node of root.querySelectorAll(".tool-group, .tool-batch, .tool-status, .helper-collapsible[data-collapse-key]")) {
      if (node.dataset.collapseKey) {
        const turnId = node.closest(".chat-turn")?.dataset.turnId ?? "";
        const callId = node.closest("[data-call-id]")?.dataset.callId ?? "";
        yield [JSON.stringify([turnId, callId, "helper", node.dataset.collapseKey]), node];
        continue;
      }
      const id = node.dataset.callId || node.querySelector("[data-call-id]")?.dataset.callId;
      if (id) yield [JSON.stringify([node.closest(".chat-turn")?.dataset.turnId, id, node.classList[0]]), node];
    }
  };
  const saved = new Map();
  for (const [key, node] of entries()) saved.set(key, node.open);
  return () => {
    for (const [key, node] of entries()) {
      if (saved.has(key)) node.open = saved.get(key);
    }
  };
}

export function sourceLink(el, source) {
  const link = el("a", undefined, "activity-source");
  link.append(el("strong", source.title || source.host), el("span", source.url));
  if (/^https?:\/\//i.test(source.url)) {
    link.href = source.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  return link;
}

export function helperTarget(el, agent) {
  const host = agent.providerLabel || (agent.runtime === "penguin" && agent.provider) ||
    agent.runtimeLabel || agent.provider || agent.runtime;
  // Keep the model ID intact, including any provider namespace used for routing.
  const label = [host, agent.model].filter(Boolean).join(" · ");
  if (!label) return;
  const badge = el("span", label, "helper-target");
  badge.title = label;
  return badge;
}

export function helperMetadata(el, agent, formatDuration, status) {
  const metadata = [status, Number.isInteger(agent.turns) && agent.turns + (agent.turns === 1 ? " turn" : " turns"),
    formatDuration(agent.durationMs), agent.toolsUsed?.join(", ")].filter(Boolean).join(" · ");
  return [helperTarget(el, agent), metadata].filter(Boolean);
}

function collapsiblePreview(text) {
  return text.replace(/\s+/g, " ").trim().slice(0, 100);
}

export function helperDetail(el, agent, formatDuration, onOpenChat) {
  const body = el("div", undefined, "helper-detail");
  const meta = el("small", undefined, "helper-meta");
  meta.append(...helperMetadata(el, agent, formatDuration, agent.status));
  body.append(meta);
  for (const [key, label] of [["task", "Task"], ["summary", "Result"], ["error", "Error"]]) {
    const value = agent[key];
    if (!value || (key === "summary" && agent.summary === agent.error)) continue;
    const isLong = key !== "error" && (value.length > 400 || value.split("\n").length > 6);
    if (isLong) {
      const details = el("details", undefined, "helper-collapsible");
      details.dataset.collapseKey = `${agent.id || agent.name || "helper"}:${key}`;
      const summary = el("summary");
      summary.append(
        el("strong", `${label} (${value.length.toLocaleString()} chars)`),
        el("span", collapsiblePreview(value), "helper-preview"),
      );
      details.append(summary, el("p", value));
      body.append(details);
    } else {
      body.append(el("h3", label), el("p", value, key === "error" ? "danger" : undefined));
    }
    if (agent[key + "Truncated"]) body.append(el("small", label + " shortened"));
  }
  if (typeof onOpenChat === "function") {
    const open = el("button", "Open subagent chat", "quiet-button helper-open-chat");
    open.type = "button";
    open.onclick = onOpenChat;
    body.append(open);
  }
  return body;
}

export function conversationActivity(saved) {
  const sources = new Map(saved?.sources?.map(source => [source.id, source]));
  const agents = new Map(saved?.subagents?.map(agent => [agent.id, agent]));
  const truncated = { ...saved?.truncated };
  function receive(type, data) {
    if (type === "agent_delta" || type === "agent_event") {
      const agent = agents.get(data.id);
      if (agent?.status !== "running" || agent.turnId !== data.turnId) return false;
      const entries = agent.entries;
      if (type === "agent_delta") {
        if (entries.at(-1)?.kind !== "assistant") entries.push({ kind: "assistant", text: "" });
        const entry = entries.at(-1);
        entry.text += data.text;
        if (entry.text.length > 100000) {
          entry.text = entry.text.slice(-100000);
          agent.truncated = true;
        }
      } else {
        const { type: kind, data: call } = data.event;
        if (!["tool_start", "tool_end", "tool_error"].includes(kind) || !call.display) return false;
        agent.toolRevision++;
        const row = entries.find(item => item.kind === "tool" && item.toolCallId === call.id);
        if (row) row.display = call.display;
        else entries.push({ kind: "tool", toolCallId: call.id, name: call.name, display: call.display });
      }
      if (entries.length > 100) {
        entries.splice(1, 1);
        agent.truncated = true;
      }
      return true;
    }
    if (type === "agent_started" || type === "agent_finished") {
      // Merge only display fields. Finishes may omit the target and task, or include raw output.
      const { id } = data;
      const starting = type === "agent_started";
      const agent = starting ? { id, status: "running", toolRevision: 0 } : { ...agents.get(id), id };
      for (const key of ["name", "turnId", "parentToolCallId", "startedAt", "finishedAt", "runtime", "runtimeLabel",
        "model", "provider", "providerLabel", "effort", "delegated", "taskTruncated", "summary", "summaryTruncated",
        "error", "turns", "toolsUsed", "durationMs", "hasTranscript"]) {
        if (data[key] != null) agent[key] = data[key];
      }
      const task = data.task ?? agent.task ?? data.prompt;
      if (task != null) {
        agent.task = task.slice(0, 16000);
        if (task.length > 16000) agent.taskTruncated = true;
      }
      if (starting) agent.entries = [{ kind: "task", text: agent.task }];
      else agent.status = data.status ?? (agent.error || data.success === false ? "failed" : "completed");
      agents.set(id, agent);
      return true;
    }
    let changed = false;
    for (const source of data.display?.sources ?? []) {
      if (sources.has(source.id)) continue;
      if (sources.size >= (saved?.limits?.sources ?? 200)) truncated.sources = true;
      else sources.set(source.id, source);
      changed = true;
    }
    return changed;
  }
  return { sources, agents, truncated, receive };
}

// A bounded line diff. For very long answers show the changed middle as a
// replacement instead of allocating a quadratic table in the renderer.
export function responseDiff(before, after) {
  if (before === after) return [];
  const left = before.split("\n");
  const right = after.split("\n");
  const lines = [];
  let i = 0, j = 0, m = left.length, n = right.length;
  while (i < m && j < n && left[i] === right[j]) {
    lines.push([" ", left[i++]]);
    j++;
  }
  while (i < m && j < n && left[m - 1] === right[n - 1]) { m--; n--; }
  const width = n - j + 1;
  const cells = (m - i + 1) * width;
  if (cells <= 500_000) {
    const lengths = new Uint32Array(cells);
    const start = i * width + j;
    for (let a = m - 1; a >= i; a--) {
      for (let b = n - 1; b >= j; b--) {
        const pos = a * width + b - start;
        lengths[pos] = left[a] === right[b] ? 1 + lengths[pos + width + 1]
          : Math.max(lengths[pos + width], lengths[pos + 1]);
      }
    }
    while (i < m && j < n) {
      const pos = i * width + j - start;
      if (left[i] === right[j]) { lines.push([" ", left[i++]]); j++; }
      else if (lengths[pos + width] >= lengths[pos + 1]) lines.push(["-", left[i++]]);
      else lines.push(["+", right[j++]]);
    }
  }
  while (i < m) lines.push(["-", left[i++]]);
  while (j < n) lines.push(["+", right[j++]]);
  while (i < left.length) lines.push([" ", left[i++]]);
  return lines;
}
