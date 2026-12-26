// PENGUIN: App state routes: unified search, a project's view state, the onboarding checklist, and the bootstrap answer with
// everything the window needs at start.
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DEFAULT_SUBAGENTS } from "../cli.js";
import { modelPreference } from "../llm/model-names.js";
import { reasoningCapabilities } from "../llm/reasoning.js";
import { findMcpCatalogEntry } from "../mcp/catalog.js";
import { activePluginComponents, pluginIconUrl } from "../plugins/index.js";
import { defaultRuntime } from "../runtime/registry.js";
import { redactSecretsInString } from "../sessions/index.js";
import { searchThreadContent, searchThreads } from "../sessions/threads.js";
import { TOOL_REGISTRY } from "../tools/index.js";
import { VERSION } from "../version.js";
import { pluginInventory } from "./extensions-api.js";
import { hookItems } from "./hooks-api.js";
import { bodyOf, json } from "./http-core.js";
import { integrationsModel } from "./integrations.js";
import { resolvePermissionPreset } from "./permissions.js";
import { notificationDefaults } from "./projects-api-settings.js";
import type { ProjectRouteContext } from "./projects-api-types.js";
import { desktopModelDetails, desktopReasoningOptions, desktopReasoningSource, modelEnabled, profileAdapter } from "./providers.js";
import { RequestError } from "./request.js";
import { activePermissionPreset, modelSelection, permissionFallback } from "./runtime-plan.js";
import { mcpShareRuntimes } from "./runtime-mcp.js";
import { isEnvironmentFile, isTraversalQuery, MESSAGE_SEARCH_BUDGET_MS, MESSAGE_SEARCH_MIN_QUERY, parseSearchRequest, rankGroup, scoreFile,
  scoreMatch, searchSettings, type SearchGroup, type SearchItem } from "./search.js";
import { DEFAULT_ACCENT, normalizePalette } from "./theme.js";
import { ONBOARDING_STEPS } from "./ui-state.js";

/** Paths handleAppStateRoute may answer. */
export const APP_STATE_ROUTES = /^\/api\/(?:search|view-state|onboarding|bootstrap)$/;

/** Bounds of the first-message scan behind onboarding detection: newest session files, bytes read from each. */
export const ONBOARDING_SCAN = Object.freeze({ sessions: 64, bytes: 64 * 1024 });

/** Time budget of each unified search source; a source that runs longer reports `unavailable`. */
const SEARCH_BUDGET_MS = 4_000;

export async function handleAppStateRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ProjectRouteContext): Promise<boolean> {
  const { settings, penguinHome, prefs, offeredPrefs, projects, selectedProjectId, activeWorkspace, activePrefs, pluginRegistry, uiState, themes,
    sessionById, requireProject, chatContext, chatConfig, trustView, cachedBriefly, projectFilePaths, commandsFor, inventoryFor,
    mcpCredentialState, integrationsFor, isScratch, onboardingProgressFor } = ctx;
  const { pathname, searchParams } = url;
  if (request.method === "GET" && pathname === "/api/search") {
    const search = parseSearchRequest(searchParams);
    const projectId = search.projectId ?? selectedProjectId ?? "";
    const project = requireProject(projectId);
    // Files of a worktree chat come from its folder.
    const searchSession = searchParams.get("session");
    const { runWorkspace, runPrefs } = chatContext(projectId, searchSession ? await sessionById(searchSession) : undefined);
    const { terms, limit } = search;
    const empty = (kind: SearchGroup["kind"]): SearchGroup => ({ kind, items: [], total: 0, truncated: false });
    // A closed response (the palette moved on to the next keystroke) stops the search; each source also has a time budget.
    const closed = new AbortController();
    const onClose = () => { if (!response.writableEnded) closed.abort(); };
    response.on("close", onClose);
    const stop = new AbortController();
    const stopSearch = () => stop.abort(closed.signal.reason);
    closed.signal.addEventListener("abort", stopSearch, { once: true });
    const budget = setTimeout(() => stop.abort(new Error("Search time budget exceeded.")), SEARCH_BUDGET_MS);
    budget.unref?.();
    const { signal } = stop;
    /** Stop waiting for shared work (cached listings, inventories) once the search stops. */
    const bounded = <T>(work: Promise<T>) => new Promise<T>((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
    // Configuration and inventories are shared by consecutive searches of one workspace for a few seconds.
    const cacheKey = (kind: string) => `${kind}:${createHash("sha256").update(JSON.stringify([runWorkspace, runPrefs])).digest("hex")}`;
    const searchConfig = () => cachedBriefly(cacheKey("config"), () => chatConfig(runWorkspace, runPrefs));
    const sources: Record<SearchGroup["kind"], () => Promise<SearchGroup>> = {
      threads: async () => {
        // `allProjects=1` widens this source alone, and only for titles: nothing from inside another project's chats is returned.
        const allProjects = ["1", "true"].includes(searchParams.get("allProjects") ?? "");
        const { hits, total } = await searchThreads({ penguinHome, projects, query: search.query, limit, signal,
          ...(allProjects ? { titlesOnly: true } : { projectId }) });
        return { kind: "threads", total, truncated: total > hits.length, items: hits.map(({ summary, field, snippet }) => ({
          id: `thread:${summary.id}`,
          // Titles default to the start of the first prompt: redact before trimming so no secret fragment survives.
          label: redactSecretsInString(summary.title ?? "").trim() ||
            (allProjects ? "" : redactSecretsInString(summary.preview.firstPrompt ?? "").replace(/\s+/g, " ").trim().slice(0, 80)) || "New chat",
          ...(summary.archived ? { sublabel: "Archived" } : summary.pinned ? { sublabel: "Pinned" } : {}),
          icon: summary.archived ? "i-archive" : summary.pinned ? "i-pin" : "i-chat",
          ...(snippet ? { snippet } : {}),
          payload: { view: "chat", chatId: summary.id, projectId: allProjects ? summary.projectId : projectId,
            updatedAt: summary.updatedAt, archived: summary.archived, pinned: summary.pinned, unread: summary.unread,
            runtime: summary.runtime, matchField: field },
        })) };
      },
      messages: async () => {
        // Words inside messages, best conversation first, one item per conversation with its best excerpt.
        if (search.query.length < MESSAGE_SEARCH_MIN_QUERY || !terms.length) return empty("messages");
        const { hits, total } = await searchThreadContent({ penguinHome, projects, projectId, query: search.query, limit,
          budgetMs: MESSAGE_SEARCH_BUDGET_MS, signal });
        const items = hits.filter(({ matches }) => matches.length).map(({ summary, matches, matchCount }) => ({
          id: `message:${summary.id}:${matches[0]!.eventIndex}`,
          label: redactSecretsInString(summary.title ?? "").trim() ||
            redactSecretsInString(summary.preview.firstPrompt ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "New chat",
          sublabel: `${matches[0]!.role === "user" ? "You" : "Agent"}${matchCount > 1 ? ` · ${matchCount} messages` : ""}`,
          icon: "i-chat",
          snippet: matches[0]!.excerpt,
          payload: { view: "chat", chatId: summary.id, projectId, eventIndex: matches[0]!.eventIndex, matchCount,
            updatedAt: summary.updatedAt, archived: summary.archived, runtime: summary.runtime },
        }));
        return { kind: "messages", total, truncated: total > items.length, items };
      },
      files: async () => {
        // Names inside the project only: no listing without a query, nothing for paths that leave the project.
        if (!project.workspace || !terms.length || isTraversalQuery(search.query)) return empty("files");
        const paths = await bounded(searchConfig().then((config) => projectFilePaths(runWorkspace, runPrefs, config)));
        return rankGroup("files", paths.filter((file) => !isEnvironmentFile(file)).map((file) => ({ score: scoreFile(terms, file), item: {
          id: `file:${file}`, label: file.slice(file.lastIndexOf("/") + 1),
          ...(file.includes("/") ? { sublabel: file.slice(0, file.lastIndexOf("/")) } : {}),
          icon: "i-file", payload: { workbenchTab: "files", filePath: file, projectId },
        } })), limit);
      },
      commands: async () => rankGroup("commands", (await bounded(cachedBriefly(cacheKey("commands"),
        () => commandsFor(runWorkspace, runPrefs, projectId)))).map((command) => ({
        score: scoreMatch(terms, command.name, [command.label, command.description]),
        item: {
          id: `command:${command.name}`, label: `/${command.name}`, sublabel: command.label,
          icon: command.iconUrl ?? "i-terminal",
          payload: { command: command.name, kind: command.kind, requiresSession: command.requiresSession,
            ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
            ...(command.pluginId ? { pluginId: command.pluginId } : {}) },
        },
      })), limit),
      settings: async () => searchSettings(terms, limit),
      integrations: async () => {
        const model = await bounded(cachedBriefly(cacheKey("integrations"), async () => {
          const [config, installed] = await Promise.all([searchConfig(), pluginRegistry.list()]);
          const inventory = await inventoryFor(config, installed, runWorkspace, runPrefs);
          const { setup } = await mcpCredentialState(config, runWorkspace, runPrefs);
          return integrationsModel(defaultRuntime.id, [{ runtime: defaultRuntime.id, entries: await inventory.resolve(defaultRuntime) }], setup);
        }));
        const kinds = [["mcp", "MCP server", "i-mcp"], ["skills", "Skill", "i-skills"], ["hooks", "Hook", "i-hook"], ["plugins", "Plugin", "i-plugin"]] as const;
        return rankGroup("integrations", kinds.flatMap(([view, kindLabel, icon]) => model[view].items.map((item): { score: number; item: SearchItem } => ({
          score: scoreMatch(terms, item.name, [kindLabel, view, model.statusLabels[item.status]]),
          item: {
            id: `integration:${item.id}`, label: item.name, sublabel: `${kindLabel} · ${model.statusLabels[item.status]}`, icon,
            payload: { view, integrationId: item.id, status: item.status, ...(item.reason ? { reason: item.reason } : {}) },
          },
        }))), limit);
      },
    };
    let groups: SearchGroup[];
    try {
      groups = await Promise.all(search.kinds.map(async (kind) => {
        try { return await sources[kind](); }
        catch (error) {
          if (error instanceof RequestError) throw error;
          return { ...empty(kind), error: "unavailable" as const };
        }
      }));
    } finally {
      clearTimeout(budget);
      closed.signal.removeEventListener("abort", stopSearch);
      response.off("close", onClose);
    }
    // Nobody is waiting for this answer any more.
    if (closed.signal.aborted) return true;
    json(response, { query: search.query, projectId, groups, truncated: groups.some((group) => group.truncated) });
    return true;
  }
  if (pathname === "/api/view-state" && (request.method === "GET" || request.method === "PUT")) {
    const input = request.method === "PUT" ? await bodyOf(request) : undefined;
    const requested = searchParams.get("projectId") ?? (typeof input?.projectId === "string" ? input.projectId : undefined);
    if (input?.projectId !== undefined && requested !== input.projectId) {
      throw new RequestError(400, "The project IDs in the address and body differ.", "invalid_parameter", { parameter: "projectId" });
    }
    const projectId = requested ?? selectedProjectId ?? "";
    requireProject(projectId);
    const state = input ? await uiState.saveViewState(projectId, input) : await uiState.viewState(projectId);
    json(response, { projectId, ...state });
    return true;
  }
  if (pathname === "/api/onboarding" && (request.method === "GET" || request.method === "PATCH")) {
    const state = request.method === "PATCH" ? await uiState.patchOnboarding(await bodyOf(request)) : await uiState.onboarding();
    // `?detect=1` adds the derived progress; without it the shape stays the stored checklist.
    const detect = ["1", "true"].includes(searchParams.get("detect") ?? "");
    json(response, { ...state, steps: ONBOARDING_STEPS, ...(detect ? await onboardingProgressFor(state) : {}) });
    return true;
  }
  if (request.method === "GET" && pathname === "/api/bootstrap") {
    const config = await chatConfig(activeWorkspace, activePrefs);
    const trust = await trustView(activeWorkspace);
    const installed = await pluginRegistry.list();
    const selectedModel = modelSelection(config, offeredPrefs);
    const includeDisabled = searchParams.get("includeDisabled") === "true";
    const permissionPreset = activePermissionPreset(activePrefs, config);
    const permissionFallbackShell = permissionFallback(activePrefs, config);
    const resolvedPermission = resolvePermissionPreset(permissionPreset, permissionFallbackShell);
    const selectedProfile = prefs.providers?.find((item) => item.id === selectedModel.provider);
    const selectedPreference = modelPreference(selectedProfile, selectedModel.model);
    const inventory = await inventoryFor(config, installed, activeWorkspace, activePrefs);
    const discoveredSkills = inventory.discovered;
    const { oauthInfo, setup } = await mcpCredentialState(config, activeWorkspace, activePrefs);
    const integrations = await integrationsFor(inventory, setup);
    const activeByRuntime = integrations.activeByRuntime;
    const mcpStates = new Map((integrations.resolvedByRuntime.find(({ runtime }) => runtime === defaultRuntime.id)?.entries ?? [])
      .filter(({ type }) => type === "mcp").map(({ name, state, reason }) => [name, { state, reason }]));
    const [viewState, onboarding] = selectedProjectId
      ? await Promise.all([uiState.viewState(selectedProjectId), uiState.onboarding()])
      : [undefined, await uiState.onboarding()];
    const progress = await onboardingProgressFor(onboarding, { config, trusted: trust.trusted });
    const palette = normalizePalette(prefs.appearance?.palette);
    const theme = await themes.active();
    json(response, {
      version: VERSION, workspace: activeWorkspace, projectId: selectedProjectId, profile: settings.profile, trustProject: trust.trusted,
      trust,
      projects: projects.map((item) => ({ ...item, path: item.workspace ?? "", sourceCount: item.sources.length, active: item.id === selectedProjectId,
        ...(isScratch(item.workspace) ? { scratch: true } : {}) })),
      // No chosen project yet (scratch or none) and onboarding neither completed nor dismissed.
      firstRun: progress.firstRun,
      native: Boolean(settings.preferences),
      capabilities: { openWorkspaceFolder: Boolean(settings.openWorkspaceFolder), activeCount: activeByRuntime[defaultRuntime.id], activeByRuntime },
      preferences: {
        providers: prefs.providers?.map((profile) => {
          const { id, label, baseUrl, hasKey, modelPreferences } = profile;
          // Pickers read `models`; a provider stays listed with none of them enabled, so it can be managed.
          const disabledModels = profile.models.filter((model) => !modelEnabled(profile, model));
          const models = includeDisabled ? profile.models : profile.models.filter((model) => !disabledModels.includes(model));
          const protocol = profileAdapter(profile);
          // Per-model reasoning capabilities, so the picker can offer a thinking switch or effort levels.
          const reasoningByModel = Object.fromEntries(models.map((model) => {
            const { control, modes, reasoningSupported } = reasoningCapabilities(protocol, model, desktopReasoningOptions(profile, model));
            return [model, { control, modes, reasoningSupported, source: desktopReasoningSource(profile, model) }];
          }));
          const modelDetails = Object.fromEntries(models.map((model) => [model, desktopModelDetails(profile, model, config.cost?.prices)]));
          return { id, label, baseUrl, models, disabledModels, hasKey, modelPreferences, protocol, reasoningByModel, modelDetails };
        }),
        defaults: { ...offeredPrefs.defaults, permissionPreset },
      },
      ...(prefs.background ? { background: prefs.background } : {}),
      appearance: {
        theme: prefs.appearance?.theme ?? "system",
        accent: prefs.appearance?.accent ?? DEFAULT_ACCENT,
        systemColor: prefs.appearance?.systemColor ?? "penguin",
        ...(prefs.appearance?.density === "compact" ? { density: "compact" } : {}),
        ...(Object.keys(palette).length ? { palette } : {}),
        // The applied theme ranks below `palette` and above accent, systemColor and the light/dark mode (see themeColors).
        ...(theme ? { activeThemeId: theme.id, activeTheme: theme } : {}),
      },
      keyStorage: settings.preferences?.keyStorage(),
      defaults: {
        provider: selectedModel.provider, model: selectedModel.model,
        cliProvider: config.model?.provider, cliModel: config.model?.name,
        permission: resolvedPermission.approval,
        sandbox: resolvedPermission.shell,
        customSandbox: permissionFallbackShell.shell,
        maxTurns: prefs.defaults?.maxTurns || (config.maxTurns !== undefined ? String(config.maxTurns) : ""),
        autoContinue: prefs.defaults?.autoContinue || String(config.autoContinue ?? 0),
        enterToSend: prefs.defaults?.enterToSend ?? config.ui?.enterToSend ?? true,
        duringRunMode: (prefs.defaults?.duringRunMode ?? config.ui?.duringRunMode) === "steer" ? "steer" : "queue",
        ...notificationDefaults(prefs.defaults),
        queueAfterRun: typeof (prefs.defaults?.queueAfterRun ?? config.ui?.queueAfterRun) === "boolean"
          ? (prefs.defaults?.queueAfterRun ?? config.ui?.queueAfterRun)
          : true,
      },
      permissions: { default: config.permissions?.default, rules: config.permissions?.rules ?? [] },
      model: {
        providerId: offeredPrefs.defaults?.provider,
        provider: selectedModel.kind,
        providerName: prefs.providers?.find((item) => item.id === offeredPrefs.defaults?.provider)?.label,
        requested: selectedModel.model,
        actual: null,
        contextWindow: selectedPreference?.discovered?.contextWindow ?? selectedPreference?.contextWindow ?? null,
      },
      agents: [...DEFAULT_SUBAGENTS, ...activePluginComponents(installed).agents]
        .map(({ name, description, permissionMode, maxTurns, color, pluginId, iconPath }) => {
          // A plugin agent shows its own icon, else its plugin's.
          const icon = pluginId ? iconPath ?? installed.find(({ id }) => id === pluginId)?.iconPath : undefined;
          const iconUrl = pluginId ? pluginIconUrl(pluginId, icon) : undefined;
          return { name, description, permissionMode, maxTurns, ...(color ? { color } : {}), ...(pluginId ? { pluginId } : {}),
            ...(iconPath ? { iconPath } : {}), ...(iconUrl ? { iconUrl } : {}) };
        }),
      tools: [...TOOL_REGISTRY.values()],
      plugins: pluginInventory(config, installed),
      mcp: Object.entries(config.mcpServers ?? {}).map(([name, value]) => {
        const custom = Object.hasOwn(activePrefs.mcp ?? {}, name) ? activePrefs.mcp?.[name] : undefined;
        const logoUrl = value.catalogId ? findMcpCatalogEntry(value.catalogId)?.provider.logoUrl : undefined;
        return {
          name, transport: value.transport, disabled: Boolean(value.disabled), custom: Boolean(custom), catalogId: value.catalogId,
          ...(logoUrl ? { logoUrl } : {}),
          // `global`: user profile; `project`: legacy desktop entry bound to this workspace; `config`: penguin.json.
          scope: custom ? activePrefs.mcpScopes?.[name] ?? "project" : "config",
          enabledInProject: mcpStates.get(name)?.state === "active",
          ...(mcpStates.get(name)?.reason === "opt-in" ? { projectOptIn: true } : {}),
          // `shareWithAntigravity` stays for older clients; `shareWithRuntimes` lists every ACP runtime it is shared with.
          shareWithAntigravity: mcpShareRuntimes(custom).includes("antigravity"),
          shareWithRuntimes: mcpShareRuntimes(custom),
          ...(oauthInfo.has(name) ? {
            oauth: true, oauthStatus: oauthInfo.get(name),
            oauthClientId: value.oauth?.clientId, oauthScopes: value.oauth?.scopes ?? [],
          } : {}),
          credentialSource: custom?.authToken ? "keyring" : value.authEnv || value.authTokenEnv ? "environment"
            : value.authType ? "required" : value.headers && Object.keys(value.headers).length ? "configured" : "none",
          ...(custom?.transport === "http"
            ? { url: custom.url, authType: custom.authType, authHeaderName: custom.authHeaderName, hasAuth: Boolean(custom.authToken) }
            : { command: custom?.command, args: custom?.args, authEnv: custom?.authEnv, hasAuth: Boolean(custom?.authToken) }),
          timeoutMs: custom?.timeoutMs,
        };
      }),
      skills: [...(config.skills ?? []), ...discoveredSkills.map(({ instructions: _instructions, ...skill }) => skill)],
      hooks: hookItems(integrations.resolvedByRuntime.find(({ runtime }) => runtime === defaultRuntime.id)?.entries ?? [], inventory.hooks, installed),
      integrations: integrations.model,
      viewState: viewState ? { projectId: selectedProjectId, ...viewState } : null,
      onboarding: { ...onboarding, steps: ONBOARDING_STEPS },
      onboardingProgress: progress,
    });
    return true;
  }
  return false;
}
