const sources = {
  builtin: "Built-in", penguin: "Yours", config: "penguin.json", codex: "Codex",
  "codex-system": "Codex built-in", agents: "~/.agents", system: "System", project: "This project",
};
const reasons = {
  user: "Turned off", default_disabled: "Off by default", conflict: "Conflicts with another capability",
  untrusted: "Trust this project to use its skills", dependency: "Missing dependency",
};

export function mountSkills({ $, el, button, statePanel, field, modal, request, notice, show, manageTrust, activeProject, state, prependPluginIcon, viewInstalledPlugin, changed, rowFocus }) {
  const list = $("skills-list");
  const path = id => "/api/skills/" + encodeURIComponent(id);
  const scope = () => activeProject()?.id ? "?projectId=" + encodeURIComponent(activeProject().id) : "";
  let version = 0;

  async function write(url, method, data) {
    for (let attempt = 0; ; attempt++) {
      try {
        await request(url, method, data);
        await changed();
        await load();
        return;
      } catch (error) {
        if (error.code === "busy" && attempt < 2) {
          await new Promise(resolve => setTimeout(resolve, 200 * (attempt + 1)));
          continue;
        }
        if (["skill_protected", "skill_not_found", "revision_conflict", "skill_not_toggleable"].includes(error.code)) void load();
        throw error;
      }
    }
  }

  function edit(skill) {
    const id = field("Unique skill ID", "id");
    id.hidden = true;
    const inputs = [
      field("Name", "name", skill?.name, { required: true }),
      field("Description", "description", skill?.description),
      field("Instructions", "instructions", skill?.instructions, { multiline: true, rows: 9, required: true }),
      field("Tags (comma separated)", "tags", skill?.tags.join(", ")),
    ];
    [80, 500, 10000].forEach((limit, index) => { inputs[index].lastChild.maxLength = limit; });
    modal(skill ? "Edit skill" : "Add skill", "Save skill", async form => {
      const data = Object.fromEntries(form);
      data.tags = data.tags.split(",").map(tag => tag.trim()).filter(Boolean);
      if (id.hidden) delete data.id;
      if (skill) data.revision = skill.revision;
      try {
        await write(skill ? path(skill.id) : "/api/skills", skill ? "PUT" : "POST", data);
      } catch (error) {
        if (error.code === "skill_exists") {
          id.hidden = false;
          id.lastChild.required = true;
          id.lastChild.focus();
        }
        throw error;
      }
    }, [...inputs, id], "This skill applies to all projects.");
  }

  async function inspect(entry, editing, control) {
    const key = version;
    control.disabled = true;
    control.setAttribute("aria-busy", "true");
    try {
      const { skill } = await request(path(entry.id) + scope());
      if (key !== version || state.view !== "skills" || $("dialog").open) return;
      if (editing && skill.editable) return edit(skill);
      if (editing) void load();
      const fields = [el("p", skill.description), el("pre", skill.instructions, "skill-instructions")];
      if (skill.tags.length) fields.push(el("small", skill.tags.join(" · ")));
      modal(skill.name, "Done", () => {}, fields, skill.editable ? "Your global skill" : "Managed by " + skill.source.label);
      prependPluginIcon($("dialog-title"), skill.iconUrl, "skill-icon", "skills");
      $("cancel").hidden = true;
    } catch (error) {
      if (key === version) {
        notice(error.message);
        if (error.code === "skill_protected" || error.code === "skill_not_found") void load();
      }
    } finally { control.disabled = false; control.removeAttribute("aria-busy"); }
  }

  function row(skill) {
    const { source, id } = skill;
    const projectId = activeProject()?.id;
    const item = el("div", undefined, "skill-row");
    item.dataset.skill = id;
    const main = button("", () => inspect(skill, false, main), "skill-main");
    prependPluginIcon(main, skill.iconUrl, "skill-icon", "skills");
    const badge = el("span", sources[source.kind] ?? source.label, "skill-source");
    badge.title = source.path || source.label;
    main.append(el("strong", skill.name + (skill.sameName?.length ? " · " + id : "")), badge);
    const integration = state.boot?.integrations?.skills?.items?.find(entry => entry.id === "skill:" + id);
    const statusKey = integration?.status ?? (!skill.enabled ? "off"
      : skill.reason === "untrusted" || skill.state === "untrusted" ? "needs-trust"
      : skill.reason === "missing-permission" ? "permission-required"
      : skill.reason === "opt-in" ? "opt-in"
      : skill.state === "active" ? "active" : "unavailable");
    const statusLabels = state.boot?.integrations?.statusLabels ?? {};
    const reasonLabels = state.boot?.integrations?.reasonLabels ?? {};
    const chip = el("span", statusLabels[statusKey] ?? (statusKey === "active" ? "Active" : skill.state),
      "skill-status status-chip");
    chip.dataset.status = statusKey;
    chip.title = integration?.reasonLabel ?? reasonLabels[skill.reason] ?? reasons[skill.reason] ?? "";
    badge.after(chip);
    if (skill.description) main.append(el("span", skill.description, "skill-description"));
    const scopeLabel = skill.scope === "project" ? "This project only" : "Applies to all projects";
    const detail = reasons[skill.reason] || reasons[skill.state] || (skill.invocation === "explicit" ? "Slash command" : "");
    main.append(el("small", [scopeLabel, detail].filter(Boolean).join(" · ")));
    if (skill.shadows.length) main.append(el("small", "Also defined in: " + skill.shadows.map(s => s.path || s.label).join(", "), "skill-shadow"));
    const actions = el("div", undefined, "row-actions");
    if (skill.reason === "untrusted" || skill.state === "untrusted") actions.append(button("Review trust", manageTrust));
    if (skill.editable && state.boot.native) actions.append(button("Edit", event => inspect(skill, true, event.currentTarget)));
    if (skill.removable && state.boot.native) actions.append(button("Remove", () =>
      modal("Remove skill?", "Remove skill", () => write(path(id) + "?" + new URLSearchParams({ revision: skill.revision }), "DELETE"),
        [], `Remove “${skill.name}” from all projects?`), "danger"));
    if (skill.toggleable) {
      const toggle = button("", async () => {
        toggle.disabled = true;
        try {
          await write(path(id), "PATCH", { enabled: !skill.enabled, projectId });
          list.querySelector(`[data-skill="${CSS.escape(id)}"] [role=switch]`)?.focus({ preventScroll: true });
        } catch (error) { toggle.disabled = false; notice(error.message); }
      }, "capability-toggle");
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", skill.name + " · " + scopeLabel);
      toggle.setAttribute("aria-checked", String(skill.enabled));
      actions.append(toggle);
    } else if (source.kind === "plugin") {
      const plugin = state.boot.plugins.find(p => p.id === source.pluginId);
      actions.append(button("Managed by plugin " + (plugin?.name ?? source.label.replace(/^Plugin: /, "")), () => {
        show("plugins");
        viewInstalledPlugin(source.pluginId);
      }, "quiet-button"));
    }
    item.append(main, actions);
    return item;
  }

  async function load() {
    const key = ++version;
    if (state.view !== "skills" || !state.boot) return;
    $("skills-empty").hidden = true;
    const restore = rowFocus(list, "data-skill");
    if (!list.childElementCount || list.querySelector(".state-panel")) list.replaceChildren(statePanel("loading", "Loading skills…", "Fetching available skills for this project."));
    try {
      const { skills } = await request("/api/skills" + scope());
      if (version !== key) return;
      list.replaceChildren(...skills.map(row));
      if (document.activeElement === document.body) restore();
      $("skills-empty").hidden = skills.length !== 0;
      if (!skills.length) {
        $("skills-empty").replaceChildren(statePanel("empty", "No skills available",
          "No skills available. Add a skill to get started, or import an existing SKILL.md.",
          state.boot.native ? "Add skill" : "Add skill (desktop app)",
          () => { const control = $("add-skill"); if (control && !control.disabled) control.click(); },
          { disabled: !state.boot.native, disabledTitle: "Available in the desktop app." }));
      } else $("skills-empty").replaceChildren();
    } catch (error) {
      if (version !== key) return;
      $("skills-empty").hidden = true;
      list.replaceChildren(statePanel("error", "Could not load skills", error.message, "Retry", () => void load()));
    }
  }
  $("add-skill").onclick = () => edit();
  return { load };
}
