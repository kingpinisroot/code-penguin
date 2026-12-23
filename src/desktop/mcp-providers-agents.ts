import type { HookItem } from "./hooks-api.js";
import type { McpServersUi } from "./mcp-providers-servers.js";
import type { AgentRecord, McpProvidersDeps } from "./mcp-providers-types.js";
import type { ChoiceOption, NextRunResult, RequestFailure } from "./renderer-types.js";

// What guides and accompanies the agent: the skill import, hooks on its events and the tasks it
// delegates to helpers.

interface SkillImportPreview {
  skill: { name: string; description?: string; tags: string[]; instructions: string };
  revision: string;
}

/** A single hook with its command, which lists never carry. */
interface HookDetail extends Pick<HookItem, "id" | "event" | "matcher" | "name" | "timeoutMs" | "scope"> {
  command: string;
}

const hookEvents: ChoiceOption[] = [
  ["session_start", "Session starts"], ["agent_start", "Agent starts"], ["agent_end", "Agent ends"],
  ["tool_start", "Tool starts"], ["pre_tool", "Before tool execution"], ["post_tool", "After tool execution"],
  ["tool_end", "Tool ends"], ["approval_request", "Approval requested"], ["stop", "Run ends"],
  ["compact", "Context is compacted"],
];

export function mountAgentViews(deps: McpProvidersDeps, { projectSwitch }: McpServersUi) {
  const {
    $, el, button, state, request, notice, savedNotice, statePanel, modal, field, editorButton, reloadBoot, show, activeProject, record,
    statusChip, applyHubFilter, markdown, browsePath, manageTrust, focusComposer, openSession,
  } = deps;

  // ---- Skill import -------------------------------------------------------
  function importSkill() {
    const path = field("SKILL.md or skill folder", "path", "", { required: true });
    modal("Import skill", "Preview skill", async (form) => {
      const selected = (form.get("path") as string).trim();
      const { skill, revision } = await request<SkillImportPreview>("/api/skills/import", "POST", { path: selected, preview: true });
      const fields: Node[] = [el("h3", skill.name)];
      if (skill.description) fields.push(el("p", skill.description, "muted"));
      if (skill.tags.length) fields.push(el("p", skill.tags.join(", "), "muted"));
      fields.push(markdown(skill.instructions));
      modal("Review skill", "Import and enable", async () => {
        const result = await request<NextRunResult>("/api/skills/import", "POST", { path: selected, revision });
        await reloadBoot();
        savedNotice(`Imported ${skill.name}.`, result);
      }, fields, "Enabled skills guide the agent on each run.");
      return false;
    }, [path, ...browsePath(path.lastElementChild, [["file", "Choose SKILL.md…"], ["folder", "Choose folder…"]])],
    "Penguin imports the instructions from SKILL.md. Folder resources stay on disk.");
  }

  // ---- Hooks --------------------------------------------------------------
  function renderHooks() {
    const container = $("hooks-list");
    const empty = $("hooks-empty");
    const hooks = state.boot!.hooks ?? [];
    const labels = new Map(hookEvents);
    const projectId = activeProject()?.id;
    const rows = hooks.map(hook => {
      const when = labels.get(hook.event) ?? hook.event;
      // A named hook shows its name; the event moves into the description, so several hooks of one event stay apart.
      const title = hook.name || when;
      const source = hook.scope === "plugin" ? "Plugin · " + hook.source : hook.source;
      const description = [hook.name && when, hook.claudeEvent, hook.matcher && "Matches " + hook.matcher,
        (hook.timeoutMs ?? 5000) + " ms timeout"].filter(Boolean).join(" · ");
      const actions: HTMLButtonElement[] = [];
      if (hook.editable) {
        const path = "/api/hooks/" + encodeURIComponent(hook.id) + "?projectId=" + encodeURIComponent(projectId ?? "");
        const open = async (remove: boolean) => {
          try {
            const { hook: detail } = await request<{ hook: HookDetail }>(path);
            if (projectId !== activeProject()?.id || $<HTMLDialogElement>("dialog").open) return;
            if (!remove) return hookDialog(detail);
            modal("Remove hook?", "Remove hook", async () => {
              await request(path, "DELETE");
              await reloadBoot();
            }, [el("pre", detail.command)], title + " · " + source);
          } catch (error) { notice((error as RequestFailure).message); }
        };
        actions.push(editorButton("Edit", () => open(false)), editorButton("Remove", () => open(true), "danger"));
      }
      if (hook.status === "needs-trust") actions.push(editorButton("Review trust", manageTrust));
      const row = record(title, description, actions);
      row.dataset.integrationStatus = hook.status;
      row.dataset.integration = hook.id;
      row.dataset.hookScope = hook.scope;
      const copy = row.firstElementChild;
      copy.querySelector("h3")!.append(el("span", source, "mcp-scope"), statusChip(hook.status, hook.reason));
      if (hook.reasonLabel && !hook.enabled) copy.append(el("small", hook.reasonLabel));
      if (hook.editable) {
        // Lists never carry commands (they can hold secrets): load it only when asked.
        const details = el("details", undefined, "hook-command");
        const command = el("pre", "Loading…");
        details.append(el("summary", "Show command"), command);
        details.ontoggle = async () => {
          if (!details.open || details.dataset.loaded) return;
          try {
            const { hook: detail } = await request<{ hook: HookDetail }>("/api/hooks/" + encodeURIComponent(hook.id) + "?projectId=" + encodeURIComponent(projectId ?? ""));
            command.textContent = detail.command;
            details.dataset.loaded = "true";
          } catch (error) { command.textContent = (error as RequestFailure).message; }
        };
        copy.append(details);
      }
      if (hook.toggleable && projectId) copy.append(projectSwitch(hook.id, title + " · " + source, hook.enabled));
      return row;
    });
    container.replaceChildren(...rows);
    applyHubFilter("hooks");
    empty.hidden = hooks.length > 0;
    if (!hooks.length) {
      empty.replaceChildren(statePanel("empty", "No hooks configured",
        "Add a hook and choose when it runs, such as when a tool starts or asks for approval.",
        "Add hook", () => hookDialog(), { disabled: !state.boot?.native, disabledTitle: "Available in the desktop app." }));
    } else empty.replaceChildren();
  }

  function hookDialog(item?: HookDetail) {
    const event = field("Run when", "event", item?.event ?? "pre_tool", { choices: hookEvents });
    const command = field("Shell command", "command", item?.command, { required: true, multiline: true });
    const name = field("Name (optional)", "name", item?.name, { placeholder: "Block shell commands in tests" });
    name.lastElementChild.maxLength = 80;
    const matcher = field("Matcher (optional regex)", "matcher", item?.matcher);
    const timeout = field("Timeout (ms)", "timeoutMs", item?.timeoutMs ?? 5000, { type: "number", required: true, min: 50, max: 60000 });
    const projectId = activeProject()?.id;
    const scope = el("fieldset", undefined, "hook-scope");
    scope.append(el("legend", "Run in"));
    const hint = el("p", undefined, "muted");
    const hasFolder = Boolean(activeProject()?.workspace);
    const selected = item?.scope ?? (hasFolder ? "project" : "global");
    for (const [value, label] of [["project", "This project"], ["global", "All projects"]]) {
      const option = el("label");
      const input = el("input");
      input.type = "radio";
      input.name = "scope";
      input.value = value;
      input.checked = value === selected;
      input.disabled = value === "project" ? !hasFolder : item?.scope === "project" && !state.boot!.trust?.trusted;
      input.onchange = () => {
        hint.textContent = value === "global" ? "Runs in all projects, including untrusted folders."
          : state.boot!.trust?.trusted ? "Saved in this project’s .penguin/settings.json."
          : "This hook stays inactive until you trust this folder.";
      };
      if (input.checked) (input.onchange as () => void)();
      option.append(input, label);
      scope.append(option);
    }
    modal(item ? "Edit hook" : "Add hook", "Save hook", async form => {
      if (projectId !== activeProject()?.id) throw new Error("Project changed. Open the hook again.");
      await request(item ? "/api/hooks/" + encodeURIComponent(item.id) : "/api/hooks",
        item ? "PATCH" : "POST", { ...Object.fromEntries(form), projectId });
      await reloadBoot();
    }, [scope, hint, name, event, command, matcher, timeout], "Hooks receive event data as JSON on standard input.");
  }

  // ---- Delegated tasks ----------------------------------------------------
  function renderAgents() {
    const running = [...state.agents.values()];
    const live = $("agent-live");
    live.replaceChildren(...running.map((agent) => agentRow(agent, true)));
    $("agent-history").replaceChildren(...state.agentHistory.map((agent) => agentRow(agent)));
    if (!running.length && !state.agentHistory.length) {
      $("agent-history").append(statePanel("empty", "No delegated tasks yet",
        "Delegated tasks appear here as your chats run.",
        "Start a chat", () => { show("chat"); focusComposer(); }, { id: "agents-empty" }));
    }
  }

  function agentRow(agent: AgentRecord, live = false) {
    const row = el("div", undefined, "record");
    const detail = el("details");
    const name = agent.name ?? agent.agent;
    const ended = agent.success ? "Completed" : agent.status === "stopped" ? "Stopped" : "Unsuccessful";
    detail.append(el("summary", `${name} / ${!live || agent.done ? ended : agent.status === "queued" ? "Queued" : "Running"}`));
    if (agent.prompt) detail.append(el("p", agent.prompt));
    if (agent.output || agent.error || live) {
      const output = el("pre", agent.output || agent.error || agent.partial || "");
      if (live) output.dataset.agentOutput = agent.id;
      output.hidden = !output.textContent;
      detail.append(output);
    }
    if (agent.toolsUsed?.length) detail.append(el("p", agent.toolsUsed.join(", ")));
    for (const event of agent.events ?? []) detail.append(el("pre", event));
    row.append(detail);
    if (agent.session) row.append(button("Open chat", () => openSession(agent.session!)));
    return row;
  }

  async function loadAgents() {
    const projectId = activeProject()?.id;
    if (!state.agentHistory.length && !state.agents.size) {
      $("agent-history").replaceChildren(statePanel("loading", "Loading delegated tasks…", ""));
    }
    try {
      await refreshAgents();
    } catch (error) {
      if (state.view !== "agents" || projectId !== activeProject()?.id) return;
      $("agent-history").replaceChildren(statePanel("error", "Could not load delegated tasks",
        (error as RequestFailure).message, "Retry", () => void loadAgents()));
    }
  }

  async function refreshAgents() {
    const projectId = activeProject()?.id;
    const history = projectId ? await request<AgentRecord[]>(`/api/agents?projectId=${encodeURIComponent(projectId)}`) : [];
    if (projectId !== activeProject()?.id) return;
    state.agentHistory = history;
    for (const [id, agent] of state.agents) {
      if (agent.done && state.agentHistory.some((item) => item.session === agent.session &&
          item.agent === agent.name && item.output === agent.output)) state.agents.delete(id);
    }
    renderAgents();
  }

  return { importSkill, renderHooks, hookDialog, renderAgents, loadAgents, refreshAgents };
}
