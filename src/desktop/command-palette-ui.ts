import type { ApiRequest } from "./api-client.js";
import { isTitleHit, keepSelection, orderGroups, type PaletteGroupKind } from "./command-ranking.js";
import type { ButtonFn, DomQuery, ElFn, IconFn, NoticeFn } from "./renderer-types.js";
import type { PendingApproval, RunSummary } from "./run-registry.js";
import type { SearchGroup, SearchItem, SearchKind } from "./search.js";

interface PaletteProject { id: string; name: string; workspace?: string; active?: boolean }
interface PaletteSession { id: string; title?: string; archived?: boolean; tags?: string[] }

/** One row. `kind` decides which of the optional target fields are set. */
interface PaletteItem {
  id: string;
  label: string;
  kind?: string;
  sublabel?: string;
  symbol?: string | null;
  snippet?: string;
  /** Mode rows switch the query prefix instead of running. */
  prefix?: string;
  chatId?: string;
  projectId?: string;
  projectName?: string;
  crossProject?: boolean;
  eventIndex?: number;
  filePath?: string;
  command?: string;
  settingsSection?: string;
  anchor?: string | null;
  view?: string;
  integrationId?: string;
  status?: string;
  statusLabel?: string;
  reason?: string | null;
  reasonLabel?: string;
  run?: () => unknown;
}
type PaletteGroup = [heading: string, rows: PaletteItem[]];
interface PaletteOption { node: HTMLElement; item: PaletteItem }

type RecentTarget = "filePath" | "settingsSection" | "anchor" | "view" | "integrationId" |
  "status" | "statusLabel" | "reason" | "reasonLabel" | "command";
/** What a chosen row leaves in local storage. */
interface RecentRecord extends Partial<Record<RecentTarget | "sublabel" | "symbol" | "kind", string>> { id: string; label: string }
/** A stored recent as read back. Local storage is not trusted, so every field is checked before use. */
type RecentEntry = { [Key in keyof RecentRecord | "chatId"]?: unknown };

interface LayoutAction { id: string; label: string; symbol: string; available: () => boolean; run: () => void }
interface SearchResponse { groups: SearchGroup[]; truncated?: boolean }
type RunTarget = Partial<Pick<PendingApproval, "id" | "runId" | "sessionId" | "projectId">> & { approvalId?: string };

interface CommandPaletteDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  state: {
    boot?: { projects: PaletteProject[]; native?: boolean } | null;
    sessions: PaletteSession[];
    view: string;
  };
  request: ApiRequest;
  notice: NoticeFn;
  displayText: (value: unknown) => string;
  matchesKey: (event: KeyboardEvent, key: string) => boolean;
  ariaShortcut: (key: string) => string;
  activeProject: () => PaletteProject | undefined;
  changeProject: (path: string, method: string, data: unknown) => Promise<unknown>;
  navigationLocked: () => boolean;
  manageTrust: () => Promise<void>;
  sessionInProject: (project: PaletteProject | undefined) => PaletteSession | null;
  sessionStatus: (session: PaletteSession) => string;
  cleanPaletteRecents: (key: string, sessions: PaletteSession[]) => (RecentEntry | null)[];
  recentItems: (key: string) => (RecentEntry | null)[];
  saveRecent: (key: string, items: (RecentEntry | null)[]) => void;
  routeChatId: RegExp;
  routeSection: RegExp;
  routeAnchor: RegExp;
  safeRouteFilePath: (value: unknown) => string | null;
  insertComposerCommand: (name: string) => void;
  show: (view: string, options?: { push?: boolean; cancelRestore?: boolean }) => void;
  selectSettings: (section: string, anchor?: string | null) => void;
  integrationStatusLabel: (status: string) => string;
  integrationReasonLabel: (reason: string) => string;
  openIntegration: (view: string, integrationId: string) => void;
  newChat: (create?: boolean) => Promise<unknown>;
  openSession: (id: string, eventIndex?: number, options?: { findQuery?: string }) => Promise<unknown>;
  hideSessionPreview: () => void;
  layoutActions: LayoutAction[];
  runTitle: (run: PendingApproval | RunSummary) => string;
  runPhase: (run: RunSummary) => string;
  focusRun: (target: RunTarget) => Promise<unknown>;
  highlightMatch: (value: string, query: string) => HTMLElement;
  rankedMatches: (items: PaletteItem[], query: string, labels: (item: PaletteItem) => (string | undefined)[]) => PaletteItem[];
  showShortcuts: () => void;
  paletteCommands: () => PaletteItem[];
  paletteHit: (kind: SearchKind, item: SearchItem, commands: PaletteItem[]) => PaletteItem | null;
  readonly sessionsLoaded: boolean;
  readonly inboxItems: PendingApproval[];
  readonly runSummaries: RunSummary[];
  readonly threads: { picker: () => unknown; manage: (id: string) => unknown };
  readonly workbench: {
    reveal: (name: string) => void;
    openFile: (path: string, secondary?: boolean) => unknown;
    dismissOverlay: () => void;
    exitBrowserFullscreen: () => void;
    route: { filePath?: string | null };
    activity: { dismissOverlay: () => void };
  };
  refreshCommandPalette: () => void;
}

export function mountCommandPalette(deps: CommandPaletteDeps): (prefix?: string) => void {
  const {
    $, el, button, icon, state, request, notice, displayText, matchesKey, ariaShortcut,
    activeProject, changeProject, navigationLocked, manageTrust, sessionInProject, sessionStatus,
    cleanPaletteRecents, recentItems, saveRecent, routeChatId, routeSection, routeAnchor, safeRouteFilePath,
    insertComposerCommand, show, selectSettings, integrationStatusLabel, integrationReasonLabel, openIntegration,
    newChat, openSession, hideSessionPreview, layoutActions, runTitle, runPhase, focusRun,
    highlightMatch, rankedMatches, showShortcuts, paletteCommands, paletteHit,
  } = deps;
  const dialog = $<HTMLDialogElement>("command-palette");
  const input = $<HTMLInputElement>("command-query");
  const results = $("command-results");
  const empty = $("command-empty");
  const status = $("command-status");
  const modes = [...$("command-modes").children] as HTMLButtonElement[];
  const storageKey = () => "penguin-palette:" + activeProject()?.id;
  let timer: ReturnType<typeof setTimeout> | undefined, controller: AbortController | undefined, selected = -1, moved = false, options: PaletteOption[] = [];
  function cancel() {
    clearTimeout(timer);
    controller?.abort();
  }
  function recentRecord(item: PaletteItem): RecentRecord {
    if (item.kind === "chat" || (typeof item.id === "string" && item.id.startsWith("chat:"))) {
      return { id: item.id, label: item.label };
    }
    const record: RecentRecord = { id: item.id, label: item.label, sublabel: item.sublabel ?? "", symbol: item.symbol ?? "", kind: item.kind ?? "" };
    for (const key of ["filePath", "settingsSection", "anchor", "view", "integrationId",
      "status", "statusLabel", "reason", "reasonLabel", "command"] as const) {
      if (typeof item[key] === "string" && item[key]) record[key] = item[key];
    }
    return record;
  }
  function storedRecents(): (RecentEntry | null)[] {
    return deps.sessionsLoaded ? cleanPaletteRecents(storageKey(), state.sessions) : recentItems(storageKey());
  }
  function recentPaletteItem(entry: RecentEntry | null): PaletteItem | null {
    if (!entry || typeof entry.id !== "string" || typeof entry.label !== "string" || !entry.label) return null;
    const id = entry.id;
    const label = displayText(entry.label);
    const sublabel = typeof entry.sublabel === "string" ? displayText(entry.sublabel) : "";
    const symbol = typeof entry.symbol === "string" && /^[a-z0-9-]+$/.test(entry.symbol) ? entry.symbol : null;
    if (id.startsWith("chat:") || entry.kind === "chat") {
      const chatId = id.startsWith("chat:") ? id.slice(5) : (typeof entry.chatId === "string" ? entry.chatId : "");
      if (!routeChatId.test(chatId)) return null;
      return { id: "chat:" + chatId, kind: "chat", chatId, label, sublabel: "", symbol: symbol ?? "chat" };
    }
    if (id.startsWith("file:") || entry.kind === "file") {
      const filePath = safeRouteFilePath(typeof entry.filePath === "string" ? entry.filePath : id.slice(5));
      if (!filePath) return null;
      return { id: "file:" + filePath, kind: "file", filePath, label, sublabel, symbol: symbol ?? "file" };
    }
    if (entry.kind === "command" || id.startsWith("action:/")) {
      const command = typeof entry.command === "string" ? entry.command : id.slice("action:/".length);
      if (!command || command.length > 128 || /[\s\x00-\x1f]/.test(command)) return null;
      return { id: "action:/" + command, kind: "command", command, label: label || "/" + command,
        sublabel, symbol: symbol ?? "chat", run: () => insertComposerCommand(command) };
    }
    if (entry.kind === "settings" || id.startsWith("action:settings:")) {
      const parsed = typeof entry.settingsSection === "string" ? [entry.settingsSection, entry.anchor ?? ""]
        : id.slice("action:settings:".length).split(":");
      const [section, anchor] = parsed as [string, unknown];
      if (!routeSection.test(section ?? "")) return null;
      const safeAnchor = typeof anchor === "string" && routeAnchor.test(anchor) ? anchor : null;
      return { id: "action:settings:" + section + (safeAnchor ? ":" + safeAnchor : ""), kind: "settings",
        settingsSection: section, anchor: safeAnchor, label, sublabel, symbol: symbol ?? "gear",
        run() {
          show("settings", { push: false });
          selectSettings(section, safeAnchor);
        } };
    }
    if (id.startsWith("integration:") && ["mcp", "skills", "hooks", "plugins"].includes(entry.view as string)
        && typeof entry.integrationId === "string" && entry.integrationId) {
      const statusKey = typeof entry.status === "string" ? entry.status : "";
      const reasonKey = typeof entry.reason === "string" ? entry.reason : "";
      return { id, kind: "integration", view: entry.view as string, integrationId: entry.integrationId,
        status: statusKey, statusLabel: integrationStatusLabel(statusKey), reason: reasonKey || null,
        reasonLabel: integrationReasonLabel(reasonKey), label, sublabel,
        symbol: symbol ?? (entry.view === "plugins" ? "plugin" : entry.view === "hooks" ? "hook" : entry.view as string),
        run: () => openIntegration(entry.view as string, entry.integrationId as string) };
    }
    if (id.startsWith("action:")) {
      const action = id.slice("action:".length);
      if (action === "new") {
        return { id, kind: "view", label, sublabel, symbol: symbol ?? "new-chat",
          run: () => { if (!$<HTMLButtonElement>("new").disabled) void newChat(true); } };
      }
      if (action === "browse") {
        return { id, kind: "view", label, sublabel, symbol: symbol ?? "archive", run: deps.threads.picker };
      }
      const layout = layoutActions.find(item => item.id === action);
      if (layout) return layout.available() ? { ...layout, id, kind: "view", sublabel } : null;
      if (/^tab-[a-z0-9-]+$/.test(action)) {
        const name = action.slice(4);
        if (!$("tab-" + name)) return null;
        return { id, kind: "workbench", label, sublabel, symbol: symbol ?? "workbench",
          run: () => deps.workbench.reveal(name) };
      }
      if (routeSection.test(action) && $(action)?.matches("main > .view")) {
        if (document.querySelector<HTMLButtonElement>('[data-view="' + action + '"]')?.disabled) return null;
        return { id, kind: "view", view: action, label, sublabel, symbol: symbol ?? "right",
          run: () => show(action) };
      }
    }
    return null;
  }
  function projects() {
    const rows: PaletteItem[] = (state.boot?.projects ?? []).filter(project => project.active || (state.boot!.native && !navigationLocked())).map(project => ({
      id: "project:" + project.id, kind: "project", label: displayText(project.name), symbol: "folder",
      sublabel: project.active ? "Current project" : displayText(project.workspace),
      run: () => {
        if (project.active) return show("chat");
        void changeProject("/api/projects/active", "PUT", { id: project.id }).catch((error: Error) => notice(error.message));
      },
    }));
    if (!$<HTMLButtonElement>("add-project").disabled) rows.push({ id: "action:add-project", label: "New project…", symbol: "folder", run: () => $("add-project").click() });
    if (activeProject()) rows.push({ id: "action:trust", label: "Review project trust", symbol: "shield", run: manageTrust });
    return rows;
  }
  function liveActions(): PaletteItem[] {
    return [
      ...deps.inboxItems.map(item => ({ id: "approval:" + item.id, label: "Approval · " + displayText(item.tool),
        sublabel: runTitle(item), symbol: "shield", run: () => focusRun({ ...item, approvalId: item.id }) })),
      ...deps.runSummaries.map(run => ({ id: "run:" + run.id, label: runTitle(run),
        sublabel: runPhase(run), symbol: "usage", run: () => focusRun(run) })),
      { id: "action:inbox", label: "Approval inbox", symbol: "shield", run: () => $("approval-inbox-open").click() },
      { id: "action:cockpit", label: "Running conversations", symbol: "usage", run: () => {
        deps.workbench.dismissOverlay();
        $("run-cockpit-open").click();
      } },
    ];
  }
  function context() {
    const scope = $("command-scope");
    scope.replaceChildren();
    function segment(label: string | null, prefix: string) {
      if (!label) return;
      if (scope.childElementCount) scope.append("›");
      scope.append(button(label, () => setQuery(prefix), "quiet-button"));
    }
    const project = activeProject();
    segment(displayText(project?.name) || "Projects", "~");
    segment(state.view === "chat" ? displayText(sessionInProject(project)?.title) || "Chats" : $("breadcrumb-area").textContent,
      state.view === "settings" ? ":" : state.view === "chat" ? "#" : ">");
    segment($("breadcrumb-stage").textContent, ">Workbench");
    segment(displayText(deps.workbench.route.filePath), "@");
  }
  async function copyLink(item: PaletteItem) {
    const id = item.id;
    const params = new URLSearchParams();
    const noLink = () => { status.textContent = "No link for this item."; };
    if (typeof id !== "string") return noLink();
    const project = activeProject();
    const projectId = id.startsWith("project:") ? id.slice(8) : item.crossProject ? item.projectId : project?.id;
    if (projectId !== undefined) {
      if (typeof projectId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(projectId)) return noLink();
      params.set("projectId", projectId);
    }
    let view = "chat";
    if (id.startsWith("chat:")) {
      const chatId = id.slice(5);
      if (!routeChatId.test(chatId)) return noLink();
      params.set("chatId", chatId);
    } else if (id.startsWith("file:") || id.startsWith("action:tab-")) {
      const chatId = sessionInProject(project)?.id;
      if (chatId !== undefined) {
        if (typeof chatId !== "string" || !routeChatId.test(chatId)) return noLink();
        params.set("chatId", chatId);
      }
      const tab = id.startsWith("file:") ? "files" : id.slice(11);
      if (!$("tab-" + tab)?.matches('.wb-top [role="tab"]')) return noLink();
      params.set("workbenchTab", tab);
      if (tab === "details") params.set("details", "open");
      if (id.startsWith("file:")) {
        const path = safeRouteFilePath(id.slice(5));
        if (!path) return noLink();
        params.set("filePath", path);
      }
    } else if (id.startsWith("action:settings:")) {
      view = "settings";
      const [, , section, anchor, extra] = id.split(":");
      if (!routeSection.test(section) || (anchor !== undefined && !routeAnchor.test(anchor)) || extra !== undefined) return noLink();
      params.set("settingsSection", section);
      if (anchor) params.set("anchor", anchor);
    } else if (id.startsWith("action:") && $(id.slice(7))?.matches("main > .view")) view = id.slice(7);
    else if (!id.startsWith("project:")) return noLink();
    const link = "#" + view + (params.size ? "?" + params : "");
    try {
      if (window.penguinDesktop?.copyCode) await window.penguinDesktop.copyCode(link);
      else await navigator.clipboard.writeText(link);
      status.textContent = "Link copied.";
    } catch { status.textContent = "Could not copy the link."; }
  }
  function choose(item: PaletteItem | undefined, secondary = false) {
    if (!item) return;
    if (item.prefix) return setQuery(item.prefix);
    const id = item.kind === "message" ? "chat:" + item.chatId : item.id;
    // Never save cross-project hits or ephemeral run/approval actions into this project's recents.
    if (!item.crossProject && !/^(run|approval):/.test(id)) {
      const record = item.kind === "project" || item.kind === "message" ? { id, label: item.label } : recentRecord(item);
      saveRecent(storageKey(), [record, ...recentItems(storageKey()).filter(entry => entry?.id !== id)]);
    }
    dialog.close();
    if (item.crossProject && item.chatId && item.projectId) {
      void focusRun({ sessionId: item.chatId, projectId: item.projectId });
      return;
    }
    if (secondary && id.startsWith("chat:")) return deps.threads.manage(id.slice(5));
    if (secondary && id.startsWith("file:")) return deps.workbench.openFile(id.slice(5), true);
    if (item.kind === "message") void openSession(item.chatId!, item.eventIndex, { findQuery: input.value.trim() });
    else if (item.run) item.run();
    else if (id.startsWith("file:")) deps.workbench.openFile(id.slice(5));
    else if (id.startsWith("chat:")) void openSession(id.slice(5));
  }
  function select(index: number) {
    if (!options.length) return;
    if (options[selected]) options[selected].node.ariaSelected = "false";
    selected = (index + options.length) % options.length;
    const { node } = options[selected];
    node.ariaSelected = "true";
    input.setAttribute("aria-activedescendant", node.id);
    node.scrollIntoView({ block: "nearest" });
  }
  function render(groups: PaletteGroup[], query: string, message?: string, preserve = false) {
    const previousId = preserve ? (options[selected]?.item.id ?? null) : null;
    input.removeAttribute("aria-activedescendant");
    results.replaceChildren();
    options = [];
    selected = -1;
    const seen = new Set<string>();
    for (const [heading, rows] of groups) {
      const group = el("div");
      group.role = "group";
      group.ariaLabel = heading;
      const labelNode = el("p", heading, "palette-group");
      labelNode.setAttribute("role", "presentation");
      group.append(labelNode);
      for (const item of rows) {
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        const node = el("div", undefined, "command-option");
        node.id = "command-option-" + options.length;
        node.role = "option";
        node.ariaSelected = "false";
        node.dataset.id = item.id;
        if (item.kind) node.dataset.kind = item.kind;
        node.title = item.label;
        node.append(icon(item.symbol || "search"), highlightMatch(item.label, query));
        if (item.sublabel) node.append(highlightMatch(item.sublabel, query));
        if (item.snippet) node.append(highlightMatch(item.snippet, query));
        if (item.projectName) {
          node.append(el("span", item.projectName, "command-project-tag"));
        }
        if (item.statusLabel) {
          const chip = el("small", item.statusLabel, "status-chip");
          chip.dataset.status = item.status ?? "";
          if (item.reasonLabel) chip.title = chip.ariaDescription = item.reasonLabel;
          node.append(chip);
        }
        node.onmousedown = event => event.preventDefault();
        node.onclick = () => choose(item);
        options.push({ node, item });
        group.append(node);
      }
      if (group.childElementCount > 1) results.append(group);
    }
    const nextIndex = keepSelection(previousId, preserve && moved, options.map(option => option.item.id));
    if (nextIndex >= 0) select(nextIndex);
    input.setAttribute("aria-expanded", String(options.length > 0));
    status.textContent = message || (options.length ? options.length + (options.length === 1 ? " result" : " results") : "No results found.");
    if (!options.length) {
      empty.textContent = message === "Searching…" ? "Loading results…" : "Try another search or mode.";
      empty.hidden = false;
    } else {
      empty.textContent = "";
      empty.hidden = true;
    }
  }
  function crossProjectHit(item: SearchItem, currentProjectId: string): PaletteItem | null {
    const payload = item.payload as { chatId?: unknown; projectId?: unknown } | undefined;
    const chatId = typeof payload?.chatId === "string" ? payload.chatId : "";
    const hitProjectId = typeof payload?.projectId === "string" ? payload.projectId : "";
    if (!chatId || !routeChatId.test(chatId) || !hitProjectId || hitProjectId === currentProjectId) return null;
    const project = state.boot?.projects.find(entry => entry.id === hitProjectId);
    return {
      id: "chat:" + chatId,
      kind: "chat",
      chatId,
      projectId: hitProjectId,
      projectName: displayText(project?.name ?? hitProjectId),
      crossProject: true,
      label: displayText(item.label),
      sublabel: displayText(item.sublabel),
      symbol: "chat",
      run: () => focusRun({ sessionId: chatId, projectId: hitProjectId }),
    };
  }
  function update() {
    cancel();
    moved = false;
    const prefix = modes.find(mode => input.value.startsWith(mode.dataset.prefix!))?.dataset.prefix ?? "";
    const query = input.value.slice(prefix.length).trim().toLowerCase();
    for (const mode of modes) mode.ariaPressed = String(prefix === mode.dataset.prefix);
    const rank = (rows: PaletteItem[]) => rankedMatches(rows, query, item => [item.label, item.sublabel]);
    if (prefix === "~" || prefix === "!") {
      results.ariaBusy = "false";
      return render([[prefix === "~" ? "Projects" : "Runs and approvals", rank(prefix === "~" ? projects() : liveActions())]], query);
    }
    if (prefix === "?") {
      const help: PaletteItem[] = modes.filter(mode => mode.dataset.prefix !== "?").map(mode => ({
        id: mode.dataset.prefix!, prefix: mode.dataset.prefix, label: mode.textContent.trim(), symbol: "search" }));
      help.push({ id: "action:keys", label: "Keyboard shortcuts", symbol: "right", run: showShortcuts });
      results.ariaBusy = "false";
      return render([["Choose a mode or type its prefix", rank(help)]], query);
    }
    const commands = paletteCommands();
    const chats: PaletteItem[] = state.sessions.filter(item => !item.archived).map(item => {
      const status = sessionStatus(item);
      return { id: "chat:" + item.id, kind: "chat", chatId: item.id, label: displayText(item.title || "New chat"),
        symbol: "chat", sublabel: displayText(item.tags?.join(" · ")), status,
        statusLabel: ({ running: "Running", approval: "Approval", unread: "Unread", error: "Failed", done: "Completed" } as Record<string, string | undefined>)[status] };
    });
    const actions = rank(commands);
    const groups: PaletteGroup[] = [];
    const unprefixed = new Map<PaletteGroupKind, PaletteItem[]>();
    const addToKind = (kind: PaletteGroupKind, rows: readonly PaletteItem[]) => {
      if (!rows.length) return;
      const list = unprefixed.get(kind);
      if (list) list.push(...rows);
      else unprefixed.set(kind, [...rows]);
    };
    const buildUnprefixed = (recent: PaletteItem[]): PaletteGroup[] => [
      ...(recent.length ? [["Recent", recent] as PaletteGroup] : []),
      ...orderGroups(unprefixed, { emptyQuery: !query }).map(group => [group.heading, group.items] as PaletteGroup),
    ];

    let recent: PaletteItem[] = [];
    if (!prefix) {
      if (!query) {
        const available = new Map<unknown, PaletteItem>([...commands, ...chats, ...projects(), ...liveActions()].map((item): [string, PaletteItem] => [item.id, item]));
        recent = storedRecents().map(entry => available.get(entry?.id) ?? recentPaletteItem(entry)).filter(Boolean) as PaletteItem[];
        addToKind("commands", actions.slice(0, 6));
        addToKind("chats", rank(chats).slice(0, 6));
      } else {
        const titleHits = rank(chats.filter(item => isTitleHit(item.label, query))).slice(0, 6);
        const otherChats = rank(chats.filter(item => !isTitleHit(item.label, query))).slice(0, 6);
        addToKind("chat-titles", titleHits);
        addToKind("live", rank(liveActions()));
        addToKind("commands", actions.slice(0, 6));
        addToKind("chats", otherChats);
        addToKind("projects", rank(projects()));
      }
    } else {
      if (prefix === "/") groups.push(["Skills and commands", actions.filter(item => item.id.startsWith("action:/"))]);
      if (prefix === ":") groups.push(["Settings", actions.filter(item => item.id.startsWith("action:settings:"))]);
      if (prefix === ">") groups.push(["Commands", actions]);
      if (prefix === "#") groups.push(["Chats", rank(chats).slice(0, 40)]);
    }

    const projectId = activeProject()?.id;
    const kinds: Record<string, string> = { "@": "files", "#": "threads", ">": "commands", "/": "commands,integrations", ":": "settings" };
    const load = projectId && (query || (prefix && prefix !== "@"));
    render(prefix ? groups : buildUnprefixed(recent), query, load ? "Searching…" : prefix === "@" ? "Type a file name or path." : "");
    results.ariaBusy = String(Boolean(load));
    if (!load) return;
    controller = new AbortController();
    const { signal } = controller;
    timer = setTimeout(async () => {
      const params = new URLSearchParams({ q: query, projectId, limit: prefix ? "40" : "10" });
      if (prefix) params.set("kinds", kinds[prefix]);
      const search = () => request<SearchResponse>("/api/search?" + params, "GET", undefined, false, signal);
      const crossParams = new URLSearchParams({ q: query, projectId, kinds: "threads", allProjects: "1", limit: "10" });
      const crossSearch = !prefix && query
        ? request<SearchResponse>("/api/search?" + crossParams, "GET", undefined, false, signal).catch(() => null)
        : Promise.resolve(null);
      try {
        const [data, crossData] = await Promise.all([search(), crossSearch]);
        if (signal.aborted || projectId !== activeProject()?.id) return;
        const headings = { files: "Files", threads: "Chats", messages: "Messages", commands: "Commands", settings: "Settings", integrations: "Integrations" };
        for (const group of data.groups) {
          const heading = prefix === "/" ? "Skills and commands" : headings[group.kind];
          if (!heading || group.error || (group.kind === "messages" && query.length < 3)) continue;
          let items = group.items.map(item => paletteHit(group.kind, item, commands)).filter(Boolean) as PaletteItem[];
          if (prefix === "/" && group.kind === "integrations") items = items.filter(item => item.view === "skills");
          // The file index matches whole terms. For abbreviations, ask for a
          // bounded set of candidates, then require the letters in order.
          if (prefix === "@" && !items.length && query.length > 1 && !/[\s/\\]/.test(query)) {
            params.set("q", [...new Set(query)].slice(0, 8).join(" "));
            const broad = await search();
            if (signal.aborted || projectId !== activeProject()?.id) return;
            const files = broad.groups.find(entry => entry.kind === "files")?.items ?? [];
            items = rankedMatches(files.map(item => paletteHit("files", item, commands)).filter(Boolean) as PaletteItem[],
              query, item => [item.label, item.id.slice(5)]);
          }
          if (!prefix) {
            if (group.kind === "threads") {
              addToKind("chat-titles", items.filter(item => isTitleHit(item.label, query)));
              addToKind("chats", items.filter(item => !isTitleHit(item.label, query)));
            } else {
              addToKind(group.kind, items);
            }
          } else {
            const existing = groups.find(([name]) => name === heading);
            if (existing) existing[1].push(...items);
            else groups.push([heading, items]);
          }
        }
        if (!prefix && crossData) {
          const crossGroup = crossData.groups.find(group => group.kind === "threads" && !group.error);
          const crossItems = (crossGroup?.items ?? [])
            .map(item => crossProjectHit(item, projectId))
            .filter((item): item is PaletteItem => Boolean(item));
          addToKind("chat-titles", crossItems);
        }
        const partial = data.groups.some(group => group.error);
        results.ariaBusy = "false";
        render(prefix ? groups : buildUnprefixed(recent), query, partial ? "Some sources unavailable" : data.truncated ? "More results available · Refine your search" : "", true);
      } catch {
        if (signal.aborted) return;
        if (prefix === "@") groups.push(["Files", [{ id: "action:quick", label: "Find a file with Quick Open",
          symbol: "file", run: () => $("quick-open").click() }]]);
        results.ariaBusy = "false";
        render(prefix ? groups : buildUnprefixed(recent), query, "Project search unavailable · Showing local matches", true);
      }
    }, 120);
  }
  function setQuery(value: string) {
    input.value = value;
    input.focus();
    update();
  }
  input.oninput = update;
  input.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    const next = ({ ArrowDown: selected + 1, ArrowUp: selected - 1 } as Record<string, number | undefined>)[event.key];
    if (next !== undefined) { event.preventDefault(); moved = true; select(next); }
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) choose(options[selected]?.item, event.ctrlKey || event.metaKey);
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" &&
        input.selectionStart === input.selectionEnd && options[selected]) {
      event.preventDefault();
      void copyLink(options[selected].item);
    }
  };
  dialog.onkeydown = event => {
    // Focus stays here until the next frame after closing; those keys belong to the page.
    if (!dialog.open || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (event.repeat) return;
      if (input.value) setQuery("");
      else dialog.close();
    }
    if (matchesKey(event, "quickOpen")) {
      event.preventDefault();
      event.stopPropagation();
      const quickOpenAction = layoutActions.find(item => item.id === "quick-open");
      if (quickOpenAction?.available()) {
        dialog.close();
        quickOpenAction.run();
      } else {
        setQuery("@");
      }
      return;
    }
    if (matchesKey(event, "search")) {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
    }
  };
  dialog.oncancel = event => {
    if (input.value) { event.preventDefault(); setQuery(""); }
  };
  dialog.onclose = () => { if (!dialog.open) { cancel(); results.ariaBusy = "false"; } };
  for (const mode of modes) mode.onclick = () => {
    const value = input.value.slice(modes.some(item => input.value.startsWith(item.dataset.prefix!)) ? 1 : 0);
    setQuery((mode.ariaPressed === "true" ? "" : mode.dataset.prefix!) + value);
  };
  $("command-close").onclick = () => dialog.close();
  deps.refreshCommandPalette = () => { if (dialog.open && input.value === "") update(); };
  function open(prefix?: string) {
    deps.workbench.exitBrowserFullscreen();
    hideSessionPreview();
    const fromSidebar = document.activeElement === $("search") || document.activeElement === $("command-open");
    deps.workbench.activity.dismissOverlay();
    dialog.showModal();
    context();
    setQuery(prefix ?? (fromSidebar && $<HTMLInputElement>("search").value ? "#" + $<HTMLInputElement>("search").value : ""));
  }
  $("command-open").onclick = () => open();
  $("command-open").setAttribute("aria-keyshortcuts", ariaShortcut("search"));
  return open;
}
