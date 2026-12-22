import type { PluginManifest } from "../plugins/index.js";
import type { ChatCommand } from "./chat.js";
import type { IntegrationItem, IntegrationKind } from "./integrations.js";
import type { CatalogSkill } from "./skill-catalog.js";
import type { Notice } from "./workbench-file-actions.js";

/** IDs of index.html always exist. Name the element type for anything beyond `HTMLElement`. */
type DomQuery = <T extends HTMLElement = HTMLElement>(id: string) => T;
type ElementFactory = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string | null, cls?: string) => HTMLElementTagNameMap[K];
type ClickHandler = (event: PointerEvent) => void;
type PickerTab = "skills" | "plugins";

/** An installed plugin (`kind: "penguin"`) or an inventory entry, which lacks the optional fields. */
interface PluginRecord extends Partial<Pick<PluginManifest, "displayName" | "description" | "version" | "skills" | "agents">> {
  kind: string;
  id: string;
  name: string;
  enabled: boolean;
  iconUrl?: string;
  error?: string;
  mcpServers?: readonly unknown[];
}

/** What a picker row shows of a skill or a plugin. */
interface PickerItem {
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  iconUrl?: string;
  source?: { label: string; kind: string };
  tags?: string[];
}

interface TextRange { start: number; end: number }
interface MentionRange extends TextRange { query: string }

interface MentionBase {
  label: string;
  description?: string;
  iconUrl?: string;
  /** Contents of a plugin, such as "3 skills · 1 agent". */
  detail?: string;
  /** Opens the plugin's own list of skills. */
  menu?: boolean;
  /** First row of that list: the model or the primary skill decides. */
  automatic?: boolean;
  command?: ChatCommand;
}
type PluginMention = MentionBase & { kind: "plugin"; id: string };
type WorkflowMention = MentionBase & { kind: "workflow"; id: string | undefined; command: ChatCommand };
type FileMention = MentionBase & { kind: "file"; path: string };
type SessionMention = MentionBase & { kind: "session"; id: string };
type MentionRow = PluginMention | WorkflowMention | FileMention | SessionMention;

interface MentionSearch { files: string[]; unavailable?: boolean }

interface MentionState {
  generation: number;
  active: number;
  rows: MentionRow[];
  timer: ReturnType<typeof setTimeout> | undefined;
  range: MentionRange | null;
  menu: PluginRecord | undefined;
  /** Row to select again once a running search has answered. */
  preferred?: MentionRow | null;
  workspaceSearch?: boolean;
}

interface SlashState { open: boolean; active: number; items: ChatCommand[] }

interface MentionedSkill { id?: string; name: string; command?: boolean; revision?: string }

/** The server's record of a file added to the message. */
interface MentionedFile { id?: string; name: string; path: string; kind: string }

/** One exchange of another chat that can be quoted. */
interface ExcerptChoice { index: number; role: string; preview?: string; reply?: string }

interface ComposerPalettesState {
  boot: { plugins: PluginRecord[] } | null;
  session: { id?: string; projectId?: string } | null;
  sessions: Array<{ id: string; title?: string }>;
  commands: ChatCommand[];
  commandsLoading: boolean;
  view: string;
  busy: boolean;
  picking: boolean;
  steer: boolean;
  run?: string | null;
}

export interface ComposerPalettesDeps {
  $: DomQuery;
  el: ElementFactory;
  button: (label: string, action: ClickHandler, cls?: string) => HTMLButtonElement;
  icon: (name: string) => SVGSVGElement;
  state: ComposerPalettesState;
  request: <T>(path: string, method?: string, data?: object) => Promise<T>;
  notice: Notice;
  displayText: (value: unknown) => string;
  prependPluginIcon: (parent: Element, url: string | undefined, cls: string, fallback?: string) => void;
  rankedMatches: <T>(items: T[], query: string, labels: (item: T) => Array<string | undefined>) => T[];
  statePanel: (state: string, title: string, text?: string, actionLabel?: string | null, onAction?: ClickHandler | null) => HTMLElement;
  statusChip: (status: string, reason?: string) => HTMLElement;
  modal: (title: string, action: string, submit: (form: FormData) => unknown, fields?: Node[], description?: string) => void;
  activeProject: () => { id: string } | undefined;
  runtimeInfo: () => { features: { localTools: boolean; commands: boolean } } | undefined;
  integrationItemFor: (kind: IntegrationKind, id: string) => Pick<IntegrationItem, "status" | "reason"> | undefined;
  show: (view: string) => void;
  viewInstalledPlugin: (id: string) => void;
  mentions: MentionState;
  mentionRange: () => MentionRange | null;
  closeMentions: () => void;
  slash: SlashState;
  composerKey: () => string;
  replaceRange: (range: TextRange, text: string) => void;
  addMention: (range: TextRange, text: string, file?: MentionedFile, excerpt?: string, skill?: MentionedSkill) => void;
  syncControls: () => void;
  syncDraft: () => void;
  focusComposer: () => void;
  canQueueAfterRun: () => boolean;
  promptEditor: () => HTMLElement;
  codeComposer: { open: boolean };
}

export function mountComposerPalettes(deps: ComposerPalettesDeps) {
  const {
    $, el, button, icon, state, request, notice, displayText, prependPluginIcon, rankedMatches, statePanel,
    statusChip, modal, activeProject, runtimeInfo, integrationItemFor, show, viewInstalledPlugin,
    mentions, mentionRange, closeMentions, slash, composerKey, replaceRange, addMention,
    syncControls, syncDraft, focusComposer, canQueueAfterRun,
  } = deps;

  function matchingMentionPlugins(query: string) {
    const plugins = (state.boot?.plugins ?? [])
      .filter(plugin => plugin.kind === "penguin" && plugin.enabled && !plugin.error)
      .sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name));
    return rankedMatches(plugins, query, plugin => [plugin.id, plugin.name, plugin.displayName, plugin.description])
      .map((plugin): PluginMention => ({ kind: "plugin", id: plugin.id, label: plugin.displayName || plugin.name,
        description: plugin.description, iconUrl: plugin.iconUrl,
        detail: pluginContents(plugin), menu: !!pluginSkills(plugin).choices.length }));
  }

  const pluginContents = (plugin: PluginRecord) => ([[plugin.skills, "skill"], [plugin.agents, "agent"], [plugin.mcpServers, "MCP server"]] as Array<[readonly unknown[] | undefined, string]>)
    .filter(([items]) => items?.length).map(([items, noun]) => items!.length + " " + noun + (items!.length === 1 ? "" : "s")).join(" · ");

  // The server runs a plugin's primary skill for a leading `@plugin`. Every other
  // skill has its own `/plugin:skill` command. One skill leaves nothing to choose.
  function pluginSkills(plugin: PluginRecord) {
    const commands = state.commands.filter(item => item.kind === "skill" && item.pluginId === plugin.id);
    const primary = commands.find(item => item.name === `${plugin.id}:${plugin.id}`)
      ?? commands.find(item => item.name === plugin.id) ?? (commands.length === 1 ? commands[0] : undefined);
    const seen = new Set([primary?.skillId]);
    const choices = commands.filter(item => !seen.has(item.skillId) && seen.add(item.skillId));
    return { primary, choices };
  }

  function pluginSkillLabel(plugin: PluginRecord, command: ChatCommand) {
    const id = command.skillId!.split(":").at(-1)!;
    if (command.label && command.label !== id && command.label !== command.skillId) return command.label;
    return id.replace(plugin.id + "-", "").split("-").map(word => word[0]?.toUpperCase() + word.slice(1)).join(" ");
  }

  // `@plugin/` in the draft opens that plugin's skills, and text after it filters
  // them. Without a match it stays an ordinary search, so `@folder/file` still works.
  function pluginMenu(query: string) {
    const [, id, filter] = /^([a-z0-9][a-z0-9-]*)\/(.*)$/i.exec(query) ?? [];
    const plugin = id && (state.boot?.plugins ?? []).find(item =>
      item.kind === "penguin" && item.enabled && !item.error && item.id === id.toLowerCase());
    if (!plugin) return;
    const { primary, choices } = pluginSkills(plugin);
    if (!choices.length) return;
    const items = rankedMatches<PluginMention | WorkflowMention>([
      { kind: "plugin", id: plugin.id, label: "Automatic selection", automatic: true,
        description: primary ? primary.description || `Runs /${primary.name}` : "The model chooses from this plugin’s skills." },
      ...choices.map((command): WorkflowMention => ({ kind: "workflow", id: command.skillId, command, label: pluginSkillLabel(plugin, command),
        description: command.description })),
    ], filter, item => [item.label, item.command?.name]);
    return items.length ? { plugin, items } : undefined;
  }

  function mentionKey(item: MentionRow | null | undefined) {
    return item ? `${item.kind}:${item.kind === "file" ? item.path : item.id}` : null;
  }

  function renderMentionPalette(plugins: MentionRow[], files: MentionRow[], chats: MentionRow[], note: string | null, preferred?: string | null) {
    const palette = $("mention-palette");
    const prevKey = preferred ?? mentionKey(mentions.rows[mentions.active]);
    mentions.rows = [...plugins, ...files, ...chats];
    const preservedIndex = prevKey ? mentions.rows.findIndex((item) => mentionKey(item) === prevKey) : -1;
    mentions.active = preservedIndex >= 0 ? preservedIndex : 0;
    const nodes: HTMLElement[] = [];
    let index = 0;
    const { menu } = mentions;
    if (menu) {
      const back = button("", () => openPluginMenu(), "palette-back");
      back.tabIndex = -1;
      back.ariaLabel = "Back to plugins";
      if (menu.iconUrl) prependPluginIcon(back, menu.iconUrl, "slash-icon");
      back.prepend(icon("left"));
      back.append(el("strong", menu.displayName || menu.name));
      nodes.push(back);
    }
    const appendGroup = (heading: string, items: MentionRow[]) => {
      if (!items.length) return;
      if (!menu) nodes.push(el("p", heading, "palette-group"));
      for (const item of items) {
        const rowIndex = index++;
        const row = button("", () => void selectMention(item),
          "slash-item mention-item" + (menu ? " mention-workflow" : item.kind === "plugin" ? " mention-plugin" : ""));
        row.id = `mention-option-${rowIndex}`;
        row.tabIndex = -1;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(rowIndex === mentions.active));
        if (menu) {
          row.append(el("strong", item.label));
          if (item.automatic) row.append(el("small", "Default", "slash-kind"));
          if (item.description) row.append(el("span", item.description, "slash-desc"));
          row.title = item.description ?? "";
        } else if (item.kind === "plugin") {
          if (item.iconUrl) prependPluginIcon(row, item.iconUrl, "slash-icon");
          else row.prepend(icon("plugin"));
          row.append(el("span", item.label), el("code", `@${item.id}`, "slash-name"), el("small", item.detail));
          if (item.menu) {
            row.append(icon("right"));
            row.ariaLabel = `${item.label}, ${item.detail}. Choose a skill`;
          }
        } else {
          row.append(el("small", item.kind === "file" ? "File" : "Chat excerpt"), el("span", item.label));
        }
        nodes.push(row);
      }
    };
    appendGroup("Plugins", plugins);
    appendGroup("Files", files);
    appendGroup("Chats", chats);
    if (note) nodes.push(el("p", note, "slash-note"));
    if (menu) nodes.push(el("p", "Type to filter · Enter selects · ← or Esc goes back", "slash-note slash-foot"));
    palette.replaceChildren(...nodes);
    if (mentions.rows.length) deps.promptEditor().setAttribute("aria-activedescendant", `mention-option-${mentions.active}`);
    else deps.promptEditor().removeAttribute("aria-activedescendant");
    palette.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }

  function updateMentions(explicitSearch = false) {
    const range = mentionRange();
    const projectId = state.session?.projectId ?? activeProject()?.id;
    const features = runtimeInfo()?.features;
    const sameMention = Boolean(range && mentions.range?.start === range.start);
    const previous = sameMention ? mentions.preferred ?? mentions.rows[mentions.active] : null;
    const workspaceSearch = explicitSearch || (sameMention && mentions.workspaceSearch);
    const previousFiles = sameMention ? mentions.rows.filter(item => item.kind === "file") : [];
    closeMentions();
    if ((!features?.localTools && !features?.commands) || !range || slash.open || state.picking) return;
    const query = range.query.toLowerCase();
    const menu = features?.commands ? pluginMenu(query) : undefined;
    const initialPlugins = menu?.items ?? (features?.commands ? matchingMentionPlugins(query) : []);
    // A bare @ during a run opens plugins only. The context menu explicitly
    // enables workspace search for this mention, including queued follow-ups.
    const searchFiles = Boolean(!menu && projectId && features?.localTools && (!state.busy || workspaceSearch));
    if (!searchFiles && !initialPlugins.length) return;
    const palette = $("mention-palette");
    const generation = ++mentions.generation;
    const session = state.session?.id;
    mentions.workspaceSearch = workspaceSearch;
    mentions.range = range;
    mentions.menu = menu?.plugin;
    mentions.active = 0;
    if (previous) mentions.rows = [previous];
    palette.hidden = false;
    if (!searchFiles) {
      renderMentionPalette(initialPlugins, [], [], initialPlugins.length ? null : "No matching active plugins.");
      return;
    }
    const localFiles = rankedMatches(previousFiles, query, item => [item.path, item.path.split("/").at(-1)]);
    renderMentionPalette(initialPlugins, localFiles, [], "Searching files and chats…");
    mentions.preferred = previous;
    mentions.timer = setTimeout(async () => {
      const params = new URLSearchParams({ projectId, q: range.query } as Record<string, string>);
      if (session) params.set("session", session);
      const plugins = features?.commands ? matchingMentionPlugins(query) : [];
      const chats = rankedMatches(state.sessions.filter(item => item.id !== session), query, item => [item.title])
        .slice(0, 5).map((item): SessionMention => ({ kind: "session", id: item.id, label: displayText(item.title || "Untitled chat") }));
      const { files, unavailable } = await request<MentionSearch>(`/api/mentions?${params}`).catch((): MentionSearch => ({ files: [], unavailable: true }));
      if (generation !== mentions.generation) return;
      const results = files.map((file): FileMention => ({ kind: "file", path: file, label: file }));
      if (!unavailable) {
        for (const item of localFiles) if (!files.includes(item.path)) results.push(item);
      }
      const emptyNote = !plugins.length && !results.length && !chats.length
        ? (unavailable ? "Workspace search is unavailable." : "No matching plugins, files or conversations.")
        : null;
      const preferred = mentionKey(mentions.preferred);
      mentions.preferred = null;
      renderMentionPalette(plugins, results.slice(0, Math.max(12, files.length)), chats, emptyNote, preferred);
    }, 100);
  }

  // Navigation edits the mention itself, so typing, Backspace and a restored
  // draft all lead to the same menu. Without a plugin it returns to the list.
  function openPluginMenu(id?: string) {
    if (!mentions.range || state.picking) return;
    try { replaceRange(mentions.range, id ? `@${id}/` : "@"); }
    catch (error) { notice((error as Error).message, "warning"); }
  }

  // `range` is the typed mention, or the caret when a context menu adds a file.
  async function selectMention(item: MentionRow, range: TextRange | null = mentions.range) {
    if (item.menu) return openPluginMenu((item as PluginMention).id);
    const input = $<HTMLTextAreaElement>("prompt");
    const key = composerKey();
    const original = input.value;
    closeMentions();
    if (!range || state.picking) return;
    state.picking = true;
    syncControls();
    try {
      if (item.kind === "plugin") return addMention(range, `@${item.id}`);
      if (item.kind === "workflow") {
        // Commands only run at the start of a message.
        const { name, skillId, label } = item.command;
        replaceRange(range, "");
        return addMention({ start: 0, end: leadingCommand(input.value) }, "/" + name, undefined, undefined,
          { id: skillId, name: label, command: true });
      }
      const projectId = state.session?.projectId ?? activeProject()?.id;
      if (item.kind === "session") {
        const { messages } = await request<{ messages: ExcerptChoice[] }>("/api/mentions", "POST",
          { kind: "session", id: item.id, list: true, projectId, session: state.session?.id });
        if (key !== composerKey() || original !== input.value) return;
        const list = el("fieldset", undefined, "excerpt-choices");
        messages.forEach((entry, position) => {
          const label = el("label", undefined, "excerpt-choice");
          const radio = el("input");
          radio.type = "radio";
          radio.name = "message";
          radio.value = String(entry.index);
          radio.checked = position === 0;
          const copy = el("span");
          copy.append(el("strong", entry.role === "user" ? "You" : "Assistant"), el("small", entry.preview || "(no text)"));
          if (entry.reply) copy.append(el("small", entry.reply, "muted"));
          label.append(radio, copy);
          list.append(label);
        });
        modal(`Reference from ${item.label}`, "Insert excerpt", async (form) => {
          if (key !== composerKey() || original !== $<HTMLTextAreaElement>("prompt").value) {
            throw new Error("The message changed. Reopen the reference picker.");
          }
          const { excerpt } = await request<{ excerpt: string }>("/api/mentions", "POST", {
            kind: "session", id: item.id, messageIndex: Number(form.get("message")),
            projectId, session: state.session?.id,
          });
          if (key !== composerKey() || original !== input.value) throw new Error("The draft changed. Select the excerpt again.");
          addMention(range, `\n\n${excerpt}\n\n`, undefined, item.label);
          $("dialog").addEventListener("close", () => focusComposer(), { once: true });
        }, [list], "Choose the exchange to quote. Select the excerpt chip to edit its text.");
        return;
      }
      const { file } = await request<{ file: MentionedFile }>("/api/mentions", "POST", { ...item, projectId, session: state.session?.id });
      if (key !== composerKey() || original !== input.value) return;
      addMention(range, `@${item.path}`, file);
    } catch (error) { notice((error as Error).message); }
    finally {
      state.picking = false;
      syncControls();
    }
  }

  const leadingCommand = (text: string) => /^\s*(?:\/[\w:-]+|@[a-z0-9-]+(?=\s|$))\s*/i.exec(text)?.[0].length ?? 0;

  const skillGroups = new Map([
    ["penguin", "Yours"], ["builtin", "Built-in"], ["plugin", "Plugin"],
    ["project", "This project"], ["config", "Configured"], ["other", "Discovered"],
  ]);
  // Every plugin gets its own group. Discovered locations share one.
  function skillGroup({ source }: CatalogSkill) {
    if (source.kind === "plugin") return "Plugin: " + source.label.replace(/^Plugin: /, "");
    return skillGroups.get(source.kind) ?? skillGroups.get("other")!;
  }
  const groupOrder = (label: string) => {
    const index = [...skillGroups.values()].indexOf(label.replace(/^Plugin: .*/, "Plugin"));
    return index < 0 ? skillGroups.size : index;
  };
  function skillStatus(skill: CatalogSkill) {
    const integration = integrationItemFor("skills", "skill:" + skill.id);
    if (integration) return statusChip(integration.status, integration.reason);
    const status = skill.state === "active" ? "active" : skill.state === "untrusted" ? "needs-trust"
      : ({ "missing-permission": "permission-required", "opt-in": "opt-in" } as Record<string, string | undefined>)[skill.reason!] ?? (skill.enabled ? "unavailable" : "off");
    return statusChip(status, skill.reason ?? (skill.state === "conflict" ? "conflict" : undefined));
  }
  const skillScope = (project: string) => "?projectId=" + encodeURIComponent(project);
  const readSkill = (id: string, project: string) => request<{ skill: CatalogSkill & { instructions: string } }>("/api/skills/" + encodeURIComponent(id) + skillScope(project));

  function openSkillPicker(tab: PickerTab = "skills", preferred?: string) {
    const picker = $<HTMLDialogElement>("skill-picker");
    const search = $<HTMLInputElement>("skill-search");
    const list = $("skill-results");
    const project = state.session?.projectId ?? activeProject()?.id;
    const key = composerKey();
    const input = $<HTMLTextAreaElement>("prompt");
    const plugins = state.boot!.plugins.filter(plugin => plugin.kind === "penguin");
    let catalog: CatalogSkill[] | undefined, error: string | undefined, renders = 0;
    $<HTMLDetailsElement>("attachment-menu").open = false;
    closeSlash();
    closeMentions();
    if (!project || state.picking || deps.codeComposer.open) return notice("Finish choosing context and select a project first.", "warning");

    function insert(text: string, skill?: MentionedSkill, leading = false) {
      if (key !== composerKey() || state.picking) return picker.close();
      const start = leading ? 0 : input.selectionStart;
      const end = leading ? (/^\s*\/[\w:-]+\s*/.exec(input.value)?.[0].length ?? 0) : input.selectionEnd;
      try {
        addMention({ start, end }, text, undefined, undefined, skill);
        picker.close();
        focusComposer();
      } catch (error) { notice((error as Error).message, "warning"); }
    }

    // The search field stays focused. It points at the selected row of this grid.
    function select(row?: HTMLElement) {
      const previous = list.querySelector<HTMLElement>("[data-selected]");
      if (previous) {
        delete previous.dataset.selected;
        previous.setAttribute("aria-selected", "false");
      }
      if (!row) return search.removeAttribute("aria-activedescendant");
      row.dataset.selected = "";
      row.setAttribute("aria-selected", "true");
      search.setAttribute("aria-activedescendant", row.id);
      row.scrollIntoView({ block: "nearest" });
    }

    function result(group: HTMLElement, item: PickerItem, chip: HTMLElement, source: string) {
      const row = el("article", undefined, "picker-result");
      row.dataset.id = item.id;
      row.id = "picker-row-" + renders + "-" + list.querySelectorAll(".picker-result").length;
      row.setAttribute("role", "row");
      row.setAttribute("aria-selected", "false");
      const title = el("strong", item.displayName || item.name);
      prependPluginIcon(title, item.iconUrl, "slash-icon", tab === "skills" ? "skills" : "plugin");
      chip.classList.add("picker-status");
      const detail = el("div");
      detail.append(title, el("code", item.id), chip, el("small", source), el("p", item.description));
      const actions = el("div", undefined, "picker-actions");
      for (const cell of [detail, actions]) cell.setAttribute("role", "gridcell");
      row.append(detail, actions);
      group.append(row);
      return actions;
    }

    function section<T>(label: string, items: readonly T[], add: (group: HTMLElement, item: T) => void) {
      const group = el("section", undefined, "picker-group");
      group.setAttribute("role", "rowgroup");
      group.ariaLabel = label;
      const heading = el("h3", label + " · " + items.length, "palette-group");
      heading.ariaHidden = "true";
      group.append(heading);
      list.append(group);
      for (const item of items) add(group, item);
    }

    function skillRow(group: HTMLElement, skill: CatalogSkill) {
      const command = state.commands.find(item => item.kind === "skill" && item.skillId === skill.id);
      const chip = skillStatus(skill);
      const actions = result(group, skill, chip, [skill.source.label, command ? "/" + command.name : "No slash command",
        skill.invocation === "explicit" ? "Slash command only" : "", skill.state === "active" ? "" : chip.title].filter(Boolean).join(" · "));
      const inspect = button("Inspect", async () => {
        inspect.disabled = true;
        try {
          const { skill: detail } = await readSkill(skill.id, project!);
          if (!picker.open || !inspect.isConnected) return;
          modal(skill.name, "Done", () => {}, [el("p", detail.description), el("pre", detail.instructions, "skill-instructions")], skill.source.label);
          $("cancel").hidden = true;
        } catch (error) { actions.append(el("small", (error as Error).message)); }
        finally { inspect.disabled = false; }
      });
      const insertSkill = button("Insert", () => insert("/" + command!.name, { id: skill.id, name: skill.name, command: true }, true));
      const attach = button("Attach", () => insert("[Skill: " + skill.id + "]",
        { id: skill.id, name: skill.name, revision: skill.revision }));
      const unavailable = skill.state !== "active" || !runtimeInfo()?.features.commands;
      insertSkill.disabled = unavailable || !command;
      attach.disabled = unavailable || skill.invocation === "explicit";
      insertSkill.title = insertSkill.disabled ? "No active slash command for this runtime" : "Insert /" + command!.name;
      attach.title = attach.disabled ? "Requires an active, model-invocable skill" : "Include instructions in the next message";
      actions.append(inspect, insertSkill, attach);
    }

    function render() {
      picker.dataset.tab = tab;
      const isSkills = tab === "skills";
      for (const control of picker.querySelectorAll<HTMLElement>("[data-tab]")) control.setAttribute("aria-pressed", String(control.dataset.tab === tab));
      $("picker-manage").textContent = isSkills ? "Manage skills" : "Manage plugins";
      renders++;
      const kept = list.querySelector<HTMLElement>("[data-selected]")?.dataset.id ?? preferred;
      list.replaceChildren();
      select();
      const loading = isSkills && !catalog && !error;
      list.setAttribute("aria-busy", String(loading));
      $("skill-status").textContent = loading ? "Loading skills…" : "";
      if (isSkills && !catalog) {
        return list.append(error ? statePanel("error", "Could not load skills", error, "Retry", load)
          : statePanel("loading", "Loading skills…", "Fetching available skills for this project."));
      }
      const items = rankedMatches<PickerItem>(isSkills ? catalog! : plugins, search.value.trim().toLowerCase(),
        item => [item.id, item.name, item.displayName, item.description, item.source?.label, item.source?.kind, ...(item.tags ?? [])]);
      const query = search.value.trim();
      $("skill-status").textContent = items.length + " " + (items.length === 1 ? tab.slice(0, -1) : tab);
      if (!items.length) list.append(query ? statePanel("empty", "No match for “" + query + "”", "Try a name, ID, source or tag.", "Clear search", () => {
        search.value = "";
        render();
        search.focus();
      }) : statePanel("empty", "No " + tab + " yet", "Add one to use it in this chat.", $("picker-manage").textContent, $("picker-manage").onclick));
      if (isSkills) {
        const groups = new Map<string, CatalogSkill[]>();
        for (const skill of items as CatalogSkill[]) {
          const label = skillGroup(skill);
          if (!groups.has(label)) groups.set(label, []);
          groups.get(label)!.push(skill);
        }
        for (const [label, skills] of [...groups].sort(([a], [b]) => groupOrder(a) - groupOrder(b))) section(label, skills, skillRow);
      } else if (items.length) section("Installed plugins", items as PluginRecord[], (group, plugin) => {
        const active = plugin.enabled && !plugin.error;
        const actions = result(group, plugin, statusChip(plugin.error ? "unavailable" : active ? "active" : "off"),
          [plugin.version && "Version " + plugin.version, pluginContents(plugin)].filter(Boolean).join(" · "));
        const mention = button("Mention", () => insert("@" + plugin.id));
        mention.disabled = !active || !runtimeInfo()?.features.commands;
        if (!mention.disabled && pluginSkills(plugin).choices.length) actions.append(button("Choose skill", () => {
          if (key !== composerKey() || state.picking) return picker.close();
          const { selectionStart: start, selectionEnd: end, value } = input;
          picker.close();
          try { replaceRange({ start, end }, (start && !/\s/.test(value[start - 1]) ? " @" : "@") + plugin.id + "/"); }
          catch (error) { notice((error as Error).message, "warning"); }
        }));
        actions.append(mention, button("Details", () => { picker.close(); show("plugins"); viewInstalledPlugin(plugin.id); }));
      });
      const rows = [...list.querySelectorAll<HTMLElement>(".picker-result")];
      select(rows.find(row => row.dataset.id === kept) ?? rows[0]);
    }
    search.value = "";
    search.oninput = render;
    search.onkeydown = event => {
      if (event.isComposing || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
      event.preventDefault();
      const rows = [...list.querySelectorAll<HTMLElement>(".picker-result")];
      const index = rows.findIndex(row => row.hasAttribute("data-selected"));
      if (index < 0) return;
      if (event.key === "Enter") {
        const buttons = rows[index].querySelectorAll<HTMLButtonElement>(".picker-actions button");
        const primary = tab === "skills" && !event.ctrlKey && !event.metaKey && !buttons[1].disabled ? buttons[1] : buttons[0];
        return primary?.click();
      }
      const next = rows[(index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
      preferred = next.dataset.id;
      select(next);
    };
    for (const control of picker.querySelectorAll<HTMLElement>("[data-tab]")) control.onclick = () => {
      tab = control.dataset.tab as PickerTab;
      search.value = "";
      render();
      search.focus();
    };
    $("picker-close").onclick = () => picker.close();
    $("picker-manage").onclick = () => { picker.close(); show(tab); };
    function load() {
      error = undefined;
      render();
      request<{ skills: CatalogSkill[] }>("/api/skills" + skillScope(project!)).then(data => { catalog = data.skills; }, (reason: Error) => { error = reason.message; })
        .finally(() => { if (picker.open && search.oninput === render && tab === "skills") render(); });
    }
    picker.onclose = () => { if (state.view === "chat") focusComposer(); };
    picker.showModal();
    search.focus();
    load();
  }

  $("attach-skill").onclick = () => openSkillPicker();
  $("attach-plugin").onclick = () => openSkillPicker("plugins");

  function closeSlash() {
    slash.open = false;
    slash.items = [];
    $("slash-palette").hidden = true;
    deps.promptEditor().removeAttribute("aria-activedescendant");
  }

  function updateSlash() {
    const input = $<HTMLTextAreaElement>("prompt");
    const caret = input.selectionStart ?? input.value.length;
    const match = /^\s*\/([a-z0-9-]{0,63}(?::[a-z0-9-]{0,63})?)$/i.exec(input.value.slice(0, caret));
    if (!match) {
      closeSlash();
      return;
    }
    const query = match[1].toLowerCase();
    const palette = $("slash-palette");
    const previous = slash.items[slash.active]?.name;
    slash.open = true;
    const filtered = rankedMatches(state.commands.filter(({ name, pluginId }) =>
      !pluginId && !name.includes(":") && (runtimeInfo()?.features.commands || (name === "continue" && state.session))),
      query, command => [command.name, command.label]);
    const skills = filtered.filter((item) => item.kind === "skill");
    const commands = filtered.filter((item) => item.kind !== "skill");
    const commandsFirst = query && filtered.length && filtered[0].kind !== "skill";
    slash.items = commandsFirst ? [...commands, ...skills] : [...skills, ...commands];
    slash.active = Math.max(0, slash.items.findIndex(item => item.name === previous));
    palette.replaceChildren();
    deps.promptEditor().removeAttribute("aria-activedescendant");
    palette.hidden = false;
    if (!state.commands.length && state.commandsLoading) {
      palette.append(el("p", "Loading commands…", "slash-note"));
    } else if (!slash.items.length) {
      palette.append(el("p", "No matching skills or commands.", "slash-empty"));
      palette.append(el("p", "Prefix with // to send a leading slash as plain text.", "slash-note"));
    } else {
      let index = 0;
      const appendSlashGroup = (heading: string, items: ChatCommand[]) => {
        if (!items.length) return;
        palette.append(el("p", heading, "palette-group"));
        for (const command of items) {
          const rowIndex = index++;
          const row = button("", () => completeSlash(command), "slash-item");
          row.id = `slash-option-${rowIndex}`;
          row.tabIndex = -1;
          row.setAttribute("role", "option");
          row.setAttribute("aria-selected", rowIndex === slash.active ? "true" : "false");
          row.addEventListener("mousedown", (event) => event.preventDefault());
          const first = el("span", undefined, "slash-row1");
          const kind = command.pluginId ? "Plugin skill" : command.kind === "skill" ? "Skill" : "Built-in";
          prependPluginIcon(first, command.iconUrl, "slash-icon", command.pluginId ? "plugin" : "skills");
          first.append(el("code", `/${command.name}`, "slash-name"));
          if (command.argumentHint) first.append(el("span", command.argumentHint, "slash-hint"));
          first.append(
            el("span", kind, "slash-kind"),
            el("span", command.label, "slash-label"),
          );
          if (command.requiresSession && !state.session?.id) first.append(el("span", "needs a chat", "slash-req"));
          row.append(first);
          if (command.description) row.append(el("span", command.description, "slash-desc"));
          palette.append(row);
        }
      };
      if (commandsFirst) appendSlashGroup("Commands", commands);
      appendSlashGroup("Skills", skills);
      if (!commandsFirst) appendSlashGroup("Commands", commands);
      deps.promptEditor().setAttribute("aria-activedescendant", "slash-option-" + slash.active);
      palette.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
      palette.append(el("p", "Arrow keys to browse · Enter or Tab completes · Esc dismisses", "slash-note slash-foot"));
    }
  }

  function moveSlashActive(step: number) {
    if (!slash.items.length) return;
    const count = slash.items.length;
    slash.active = (slash.active + step + count) % count;
    deps.promptEditor().setAttribute("aria-activedescendant", `slash-option-${slash.active}`);
    [...$("slash-palette").querySelectorAll(".slash-item")].forEach((row, index) => {
      row.setAttribute("aria-selected", index === slash.active ? "true" : "false");
      if (index === slash.active) row.scrollIntoView({ block: "nearest" });
    });
  }

  function completeSlash(command: ChatCommand) {
    const input = $<HTMLTextAreaElement>("prompt");
    const caret = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, caret).replace(/(^|\s)\/[a-z0-9-]{0,63}(?::[a-z0-9-]{0,63})?$/i, `$1/${command.name} `);
    const after = input.value.slice(caret);
    if (before.length + after.length > input.maxLength) return notice("This command would exceed the message limit.", "warning");
    input.value = before + after;
    input.setSelectionRange(before.length, before.length);
    closeSlash();
    syncDraft();
    updateCommandHint();
    focusComposer();
  }

  function updateCommandHint() {
    const hint = $("command-hint");
    const text = $<HTMLTextAreaElement>("prompt").value;
    const match = /^\s*\/([a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?)(?=\s|$)/i.exec(text);
    const settled = !match || /\s/.test(text.trimStart().slice(1 + match[1].length));
    if (!match) {
      const pluginMatch = runtimeInfo()?.features.commands && /^\s*@([a-z0-9][a-z0-9-]{0,62})(?=\s|$)/i.exec(text);
      const pluginSettled = !pluginMatch || /\s/.test(text.trimStart().slice(1 + pluginMatch[1].length));
      const plugin = pluginMatch && (!mentions.range || pluginSettled)
        ? (state.boot?.plugins ?? []).find((item) => item.kind === "penguin" && item.enabled && !item.error && item.id === pluginMatch[1].toLowerCase())
        : undefined;
      if (!plugin) {
        hint.hidden = true;
        hint.replaceChildren();
        return;
      }
      const { primary } = pluginSkills(plugin);
      const chip = button("", () => openSkillPicker("plugins", plugin.id), "command-chip");
      prependPluginIcon(chip, plugin.iconUrl, "slash-icon");
      chip.append(el("code", `@${plugin.id}`), el("span", plugin.displayName || plugin.name, "chip-label"));
      hint.replaceChildren(chip);
      if (primary) hint.append(el("span", state.run && (state.steer || !canQueueAfterRun())
        ? `Runs /${primary.name} when a new turn starts` : `Runs /${primary.name}`, "hint-desc"));
      else if (plugin.description) hint.append(el("span", plugin.description, "hint-desc"));
      hint.hidden = false;
      return;
    }
    if ((!settled && slash.open) || (!runtimeInfo()?.features.commands && match[1] !== "continue")) {
      hint.hidden = true;
      hint.replaceChildren();
      return;
    }
    const name = match[1].toLowerCase();
    const command = state.commands.find((item) => item.name === name);
    const chip = command?.skillId ? button("", () => openSkillPicker("skills", command.skillId), "command-chip")
      : el("span", undefined, "command-chip");
    chip.append(el("code", `/${name}`));
    hint.replaceChildren(chip);
    hint.hidden = false;
    if (command) {
      const plugin = command.pluginId && (state.boot?.plugins ?? []).find(item => item.id === command.pluginId);
      prependPluginIcon(chip, command.iconUrl, "slash-icon", plugin ? "plugin" : "skills");
      chip.append(el("span", plugin ? (plugin.displayName || plugin.name) + " · " + pluginSkillLabel(plugin, command) : command.label, "chip-label"));
      if (command.description) hint.append(el("span", command.description, "hint-desc"));
      if (command.requiresSession && !state.session?.id) hint.append(el("span", "Needs an existing chat", "hint-warn"));
    } else {
      chip.classList.add("unknown");
      hint.append(el("span", "Unknown command. Prefix with // to send it as plain text.", "hint-warn"));
    }
  }

  return {
    updateMentions, openPluginMenu, selectMention, readSkill, openSkillPicker,
    closeSlash, updateSlash, moveSlashActive, completeSlash, updateCommandHint,
  };
}
