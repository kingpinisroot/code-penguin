/// <reference lib="es2024.collection" />
import type { CatalogSkill, SkillSourceKind } from "./skill-catalog.js";

const sources: Record<string, string> = {
  builtin: "Built-in", penguin: "Yours", config: "penguin.json", codex: "Codex",
  "codex-system": "Codex built-in", agents: "~/.agents", system: "System", project: "This project",
};
const reasons: Record<string, string> = {
  user: "Turned off", default_disabled: "Off by default", conflict: "Conflicts with another capability",
  untrusted: "Trust this project to use its skills", dependency: "Missing dependency",
};

// Skills the user can change come first, the ones that ship with a runtime last.
const groupOrder = ["project", "penguin", "config", "agents", "codex", "plugin", "builtin", "codex-system", "system"];

type SkillDetail = CatalogSkill & { instructions: string; path?: string };

/** Values of the edit dialog. Tags are typed as one string and saved as a list. */
interface SkillFormData {
  name: string;
  description: string;
  instructions: string;
  tags: string | string[];
  id?: string;
  revision?: string;
}

type RequestFailure = Error & { code?: string };

interface FieldOptions { required?: boolean; multiline?: boolean; rows?: number }

interface SkillsBoot {
  native?: boolean;
  plugins: Array<{ id: string; name: string }>;
  integrations?: { skills?: { items?: Array<{ id: string; status: string; reason?: string }> } };
}

interface SkillsDeps {
  $: <T extends HTMLElement = HTMLElement>(id: string) => T;
  el: <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => HTMLElementTagNameMap[K];
  button: (label: string, action: (event: MouseEvent) => unknown, className?: string) => HTMLButtonElement;
  icon: (name: string) => SVGElement;
  statePanel: (state: string, title: string, text: string, actionLabel?: string, onAction?: () => void,
    options?: { disabled?: boolean; disabledTitle?: string }) => HTMLElement;
  field: (label: string, name: string, value?: string, options?: FieldOptions) => HTMLLabelElement;
  modal: (title: string, action: string, submit: (form: FormData) => unknown, fields?: HTMLElement[], description?: string) => void;
  request: <T = unknown>(url: string, method?: string, data?: unknown) => Promise<T>;
  notice: (message: string) => void;
  show: (view: string) => void;
  manageTrust: () => unknown;
  activeProject: () => { id: string } | undefined;
  state: { view: string; boot: SkillsBoot | null };
  prependPluginIcon: (parent: HTMLElement, url: string | undefined, className: string, fallback?: string) => void;
  viewInstalledPlugin: (id: string | undefined) => void;
  changed: () => Promise<void>;
  rowFocus: (list: HTMLElement, attribute: string) => () => void;
  statusChip: (status: string, reason?: string) => HTMLElement;
  rendered: () => void;
}

export function mountSkills({ $, el, button, icon, statePanel, field, modal, request, notice, show, manageTrust, activeProject, state, prependPluginIcon, viewInstalledPlugin, changed, rowFocus, statusChip, rendered }: SkillsDeps) {
  const list = $("skills-list");
  const search = $<HTMLInputElement>("skills-search");
  const scopeLabel = (skill: CatalogSkill) => skill.scope === "project" ? "This project only" : "All projects";
  const initials = (name: string) => {
    const words = name.match(/[a-z0-9]+/gi) ?? ["?"];
    return (words[1] ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toUpperCase();
  };
  const shadowPaths = (skill: CatalogSkill) => skill.shadows.map(shadow => shadow.path || shadow.label);
  const path = (id: string) => "/api/skills/" + encodeURIComponent(id);
  const scope = () => activeProject()?.id ? "?projectId=" + encodeURIComponent(activeProject()!.id) : "";
  let version = 0;

  async function write(url: string, method: string, data?: unknown) {
    for (let attempt = 0; ; attempt++) {
      try {
        await request(url, method, data);
        await changed();
        await load();
        return;
      } catch (error) {
        if ((error as RequestFailure).code === "busy" && attempt < 2) {
          await new Promise(resolve => setTimeout(resolve, 200 * (attempt + 1)));
          continue;
        }
        if ((["skill_protected", "skill_not_found", "revision_conflict", "skill_not_toggleable"] as Array<string | undefined>).includes((error as RequestFailure).code)) void load();
        throw error;
      }
    }
  }

  function edit(skill?: SkillDetail) {
    const id = field("Unique skill ID", "id");
    id.hidden = true;
    const inputs = [
      field("Name", "name", skill?.name, { required: true }),
      field("Description", "description", skill?.description),
      field("Instructions", "instructions", skill?.instructions, { multiline: true, rows: 9, required: true }),
      field("Tags (comma separated)", "tags", skill?.tags.join(", ")),
    ];
    [80, 500, 10000].forEach((limit, index) => { (inputs[index].lastChild as HTMLInputElement | HTMLTextAreaElement).maxLength = limit; });
    modal(skill ? "Edit skill" : "Add skill", "Save skill", async form => {
      const data = Object.fromEntries(form) as unknown as SkillFormData;
      data.tags = (data.tags as string).split(",").map(tag => tag.trim()).filter(Boolean);
      if (id.hidden) delete data.id;
      if (skill) data.revision = skill.revision;
      try {
        await write(skill ? path(skill.id) : "/api/skills", skill ? "PUT" : "POST", data);
      } catch (error) {
        if ((error as RequestFailure).code === "skill_exists") {
          id.hidden = false;
          (id.lastChild as HTMLInputElement).required = true;
          (id.lastChild as HTMLInputElement).focus();
        }
        throw error;
      }
    }, [...inputs, id], "This skill applies to all projects.");
  }

  async function inspect(entry: CatalogSkill, editing: boolean, control: HTMLButtonElement) {
    const key = version;
    control.disabled = true;
    control.setAttribute("aria-busy", "true");
    try {
      const { skill } = await request<{ skill: SkillDetail }>(path(entry.id) + scope());
      if (key !== version || state.view !== "skills" || $<HTMLDialogElement>("dialog").open) return;
      if (editing && skill.editable) return edit(skill);
      if (editing) void load();
      const fields: HTMLElement[] = [el("p", skill.description),
        el("p", [scopeLabel(skill), skill.path ?? skill.source.path].filter(Boolean).join(" · "), "skill-origin"),
        ...(skill.shadows.length ? [el("p", "Also defined in: " + shadowPaths(skill).join(", "), "skill-origin skill-shadow")] : []),
        el("pre", skill.instructions, "skill-instructions")];
      if (skill.tags.length) fields.push(el("small", skill.tags.join(" · ")));
      modal(skill.name, "Done", () => {}, fields, skill.editable ? "Your global skill" : "Managed by " + skill.source.label);
      prependPluginIcon($("dialog-title"), skill.iconUrl, "skill-icon", "skills");
      $("cancel").hidden = true;
    } catch (error) {
      if (key === version) {
        notice((error as RequestFailure).message);
        if ((error as RequestFailure).code === "skill_protected" || (error as RequestFailure).code === "skill_not_found") void load();
      }
    } finally { control.disabled = false; control.removeAttribute("aria-busy"); }
  }

  function row(skill: CatalogSkill) {
    const { source, id } = skill;
    const projectId = activeProject()?.id;
    const item = el("article", undefined, "skill-row");
    item.dataset.skill = id;
    const main: HTMLButtonElement = button("", () => inspect(skill, false, main), "skill-main");
    main.setAttribute("aria-label", "Inspect " + skill.name);
    const tile = el("span", skill.iconUrl ? undefined : initials(skill.name), "catalog-monogram");
    tile.setAttribute("aria-hidden", "true");
    prependPluginIcon(tile, skill.iconUrl, "skill-icon", "skills");
    const integration = state.boot?.integrations?.skills?.items?.find(entry => entry.id === "skill:" + id);
    const statusKey = integration?.status ?? (!skill.enabled ? "off"
      : skill.reason === "untrusted" || skill.state === "untrusted" ? "needs-trust"
      : skill.reason === "missing-permission" ? "permission-required"
      : skill.reason === "opt-in" ? "opt-in"
      : skill.state === "active" ? "active" : "unavailable");
    item.dataset.integrationStatus = statusKey;
    item.dataset.search = [skill.name, id, skill.description, sources[source.kind] ?? source.label].join(" ").toLowerCase();
    const meta = el("span", undefined, "skill-meta");
    // The switch already shows an active skill. Every other state is named.
    if (statusKey !== "active") meta.append(statusChip(statusKey, integration?.reason ?? skill.reason));
    const detail = reasons[skill.reason!] || reasons[skill.state];
    const facts = [detail, skill.sameName?.length && id, skill.invocation === "explicit" && "Slash command only"].filter(Boolean).join(" · ");
    if (facts) meta.append(el("small", facts));
    if (skill.shadows.length) {
      const copies = el("small", skill.shadows.length + 1 + " copies", "skill-shadow");
      copies.title = "Also defined in: " + shadowPaths(skill).join(", ");
      meta.append(copies);
    }
    const title = el("span", undefined, "skill-title");
    title.append(el("strong", skill.name));
    if (meta.hasChildNodes()) title.append(meta);
    main.append(tile, title, el("span", skill.description || "No description.", "skill-description"));
    const actions = el("div", undefined, "row-actions");
    const action = (symbol: string, label: string, run: (event: MouseEvent) => unknown, cls = "") => {
      const control = button("", run, ("icon " + cls).trim());
      control.title = label;
      control.setAttribute("aria-label", label + " " + skill.name);
      control.append(icon(symbol));
      return control;
    };
    if (skill.reason === "untrusted" || skill.state === "untrusted") actions.append(button("Review trust", manageTrust));
    if (skill.editable && state.boot!.native) actions.append(action("edit", "Edit", event => inspect(skill, true, event.currentTarget as HTMLButtonElement)));
    if (skill.removable && state.boot!.native) actions.append(action("trash", "Remove", () =>
      modal("Remove skill?", "Remove skill", () => write(path(id) + "?" + new URLSearchParams({ revision: skill.revision }), "DELETE"),
        [], `Remove “${skill.name}” from all projects?`), "danger"));
    if (skill.toggleable) {
      const toggle: HTMLButtonElement = button("", async () => {
        toggle.disabled = true;
        try {
          await write(path(id), "PATCH", { enabled: !skill.enabled, projectId });
          list.querySelector<HTMLElement>(`[data-skill="${CSS.escape(id)}"] [role=switch]`)?.focus({ preventScroll: true });
        } catch (error) { toggle.disabled = false; notice((error as RequestFailure).message); }
      }, "capability-toggle");
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", skill.name + " · " + scopeLabel(skill));
      toggle.setAttribute("aria-checked", String(skill.enabled));
      actions.append(toggle);
    } else if (source.kind === "plugin") {
      const plugin = state.boot!.plugins.find(p => p.id === source.pluginId);
      const manage = action("plugin", "Managed by plugin " + (plugin?.name ?? source.label.replace(/^Plugin: /, "")) + ". Open", () => {
        show("plugins");
        viewInstalledPlugin(source.pluginId);
      });
      actions.append(manage);
    }
    item.append(main, actions);
    return item;
  }

  function group(kind: SkillSourceKind, skills: CatalogSkill[]) {
    const section = el("section", undefined, "skill-group");
    section.dataset.source = kind;
    const heading = el("h2", kind === "plugin" ? "Plugins" : sources[kind] ?? skills[0].source.label);
    heading.append(el("small", undefined, "skill-count"));
    const header = el("header");
    header.append(heading, el("small", scopeLabel(skills[0])));
    const grid = el("div", undefined, "skill-grid");
    grid.append(...skills.map(row));
    section.append(header, grid);
    return section;
  }

  function filter() {
    const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    for (const item of list.querySelectorAll<HTMLElement>(".skill-row")) {
      item.dataset.searchMiss = String(!words.every(word => item.dataset.search!.includes(word)));
    }
    rendered();
    for (const section of list.querySelectorAll<HTMLElement>(".skill-group")) {
      const rows = [...section.querySelectorAll<HTMLElement>(".skill-row")];
      const visible = rows.filter(item => !item.hidden).length;
      section.hidden = !visible;
      section.querySelector(".skill-count")!.textContent = (visible === rows.length ? rows.length : `${visible} of ${rows.length}`) as string;
    }
  }

  async function load() {
    const key = ++version;
    if (state.view !== "skills" || !state.boot) return;
    $("skills-empty").hidden = true;
    const restore = rowFocus(list, "data-skill");
    if (!list.childElementCount || list.querySelector(".state-panel")) list.replaceChildren(statePanel("loading", "Loading skills…", "Fetching available skills for this project."));
    try {
      const { skills } = await request<{ skills: CatalogSkill[] }>("/api/skills" + scope());
      if (version !== key) return;
      const groups = Map.groupBy(skills, skill => skill.source.kind);
      const rank = (kind: string) => groupOrder.includes(kind) ? groupOrder.indexOf(kind) : groupOrder.length;
      list.replaceChildren(...[...groups].sort(([a], [b]) => rank(a) - rank(b)).map(([kind, entries]) => group(kind, entries)));
      search.parentElement!.hidden = skills.length < 2;
      filter();
      if (document.activeElement === document.body) restore();
      $("skills-empty").hidden = skills.length !== 0;
      if (!skills.length) {
        $("skills-empty").replaceChildren(statePanel("empty", "No skills available",
          "No skills available. Add a skill to get started, or import an existing SKILL.md.",
          state.boot.native ? "Add skill" : "Add skill (desktop app)",
          () => { const control = $<HTMLButtonElement>("add-skill"); if (control && !control.disabled) control.click(); },
          { disabled: !state.boot.native, disabledTitle: "Available in the desktop app." }));
      } else $("skills-empty").replaceChildren();
    } catch (error) {
      if (version !== key) return;
      $("skills-empty").hidden = true;
      list.replaceChildren(statePanel("error", "Could not load skills", (error as RequestFailure).message, "Retry", () => void load()));
    }
  }
  $("add-skill").onclick = () => edit();
  search.oninput = filter;
  return { load, filter };
}
