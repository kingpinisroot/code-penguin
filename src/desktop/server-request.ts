// PENGUIN: What one API request works with: the preferences and projects as they are when it arrives, the project and folder of
// a chat, and the onboarding, trust, permission and skill views derived from them.
import { realpath } from "node:fs/promises";
import { loadConfig, readProjectSettings, readTrustedProjects, untrustedProjectSettings, type PenguinConfig } from "../config/index.js";
import { MemoryFileManager } from "../memory/filesystem.js";
import { MEMORY_DIRECTORY } from "../memory/index.js";
import { defaultRuntime } from "../runtime/registry.js";
import { createRuntimeSandbox } from "../sandbox/manager.js";
import { chatSettings, type Session } from "../sessions/index.js";
import { ORCHESTRATOR_MCP_NAME } from "./orchestrator.js";
import { isPermissionPreset, PERMISSION_PRESETS, requiresFullAccessConfirmation, resolveEffectiveAccess } from "./permissions.js";
import { legacyProjectId, type DesktopProject } from "./projects-api.js";
import { offeredPreferences } from "./providers.js";
import { RequestError } from "./request.js";
import { RUN_LIMITS } from "./run-registry.js";
import { activePermissionPreset, modelSelection, permissionFallback } from "./runtime-plan.js";
import type { DesktopIntegrations } from "./server-integrations.js";
import type { DesktopWindow } from "./server-window.js";
import { buildSkillCatalog } from "./skill-catalog.js";
import { onboardingProgress, type OnboardingSignals, type OnboardingState } from "./ui-state.js";
import { activeWorktreePath } from "./worktrees.js";

export type RequestScope = ReturnType<typeof createRequestScope>;

export function createRequestScope(desktop: DesktopWindow, { inventoryFor }: Pick<DesktopIntegrations, "inventoryFor">) {
  const { settings, workspace, penguinHome, pluginRegistry, runs, trustForced, prefsAt, trustState, trustFor, settingsTrust, isScratch, firstMessageSent,
    baseConfig, chatConfig, projectState } = desktop;
  const { prefs, projects, selectedProjectId } = projectState();
  const projectById = (id: string) => projects.find((item) => item.id === id);
  const activeProject = selectedProjectId ? projectById(selectedProjectId) : undefined;
  const activeWorkspace = activeProject?.workspace ?? workspace;
  const activePrefs = settings.preferences?.get(activeWorkspace) ?? prefs;
  /** Without disabled models: what a new chat can use. `prefs` itself keeps them for management. */
  const offeredPrefs = offeredPreferences(prefs);
  const requireProject = (id: string) => {
    const project = projectById(id);
    if (!project) throw new RequestError(404, "Project not found.");
    return project;
  };
  /**
   * Onboarding progress derived from real state (ui-state.ts
   * `onboardingProgress`). Pass values the caller already resolved.
   * Signals are booleans only: never a key, path or model list.
   */
  const onboardingProgressFor = async (stored: OnboardingState, known: { config?: PenguinConfig; trusted?: boolean } = {}) => {
    const [config, trusted, messaged] = await Promise.all([
      known.config ?? chatConfig(activeWorkspace, activePrefs),
      known.trusted ?? trustFor(activeWorkspace),
      firstMessageSent(),
    ]);
    // The scratch workspace is usable, but it is not a project the user chose.
    const projectChosen = projects.some((item) => !isScratch(item.workspace));
    const chosenActive = activeProject?.workspace && !isScratch(activeProject.workspace);
    const selected = modelSelection(config, offeredPrefs);
    const profile = offeredPrefs.providers?.find((item) => item.id === selected.provider);
    const apiKeyEnv = config.model?.apiKeyEnv;
    const signals: OnboardingSignals = {
      project: projectChosen,
      // The selected model is usable, or a saved provider offers at least one model.
      model: (profile ? profile.models.includes(selected.model)
        : Boolean(config.model?.provider === selected.provider && apiKeyEnv && process.env[apiKeyEnv])) ||
        Boolean(offeredPrefs.providers?.some((item) => item.models.length > 0)),
      trust: Boolean(chosenActive && trusted),
      permissions: isPermissionPreset(activePrefs.defaults?.permissionPreset) || Boolean(activePrefs.defaults?.permission),
      "first-message": messaged,
    };
    return onboardingProgress(stored, signals, { projectChosen });
  };
  const memoryForProject = (project: DesktopProject, fallbackWorkspace = workspace) => ({
    manager: new MemoryFileManager(project.workspace ? MEMORY_DIRECTORY : `.penguin/projects/${project.id}/memory`),
    workspace: project.workspace ?? fallbackWorkspace,
  });
  const chatContext = (requestedProject: unknown, session?: Session) => {
    if (requestedProject !== undefined && typeof requestedProject !== "string") {
      throw new RequestError(400, "Invalid project ID.");
    }
    if (session?.projectId && requestedProject !== undefined && session.projectId !== requestedProject) {
      throw new RequestError(409, "This chat belongs to another project.");
    }
    const historicalProjectId = session?.projectId ?? (session?.workspace
      ? projects.find((item) => item.workspace === session.workspace)?.id ?? legacyProjectId(session.workspace) : undefined);
    const projectId = requestedProject ?? historicalProjectId ?? selectedProjectId ?? "";
    const project = projectById(projectId) ?? (session && historicalProjectId === projectId
      ? { id: projectId, name: "Archived workspace", workspace: session.workspace, sources: [] }
      : requireProject(projectId));
    // A chat with a usable worktree runs there; a missing worktree falls back to the project folder.
    const runWorkspace = activeWorktreePath(session, projectId) ?? (project.workspace || session?.workspace || workspace);
    // `runPrefs` offers only enabled models, plus the one this chat already selected; `savedPrefs` has all of them.
    const savedPrefs = prefsAt(runWorkspace) ?? prefs;
    const runPrefs = offeredPreferences(savedPrefs, session && chatSettings(session.events).model);
    return { project, projectId, runWorkspace, runPrefs, savedPrefs };
  };
  /**
   * Trust of one workspace, the persistent trust list, and what trust would
   * change in this project (the repository settings ignored while untrusted).
   */
  const trustView = async (target: string) => {
    const [state, folders, { review }] = await Promise.all([
      trustState(target).catch(() => ({ workspace: target, trusted: trustForced(), source: trustForced() ? "environment" as const : null,
        folder: null, environment: trustForced(), canRevoke: false })),
      readTrustedProjects(penguinHome),
      settingsTrust(target),
    ]);
    let present = false;
    let requiresTrust: string[] = [];
    try {
      const raw = await readProjectSettings(target);
      present = raw !== undefined;
      if (raw !== undefined) requiresTrust = untrustedProjectSettings(JSON.parse(raw) as Partial<PenguinConfig>);
    } catch { /* an unreadable settings file grants nothing either way */ }
    const realProjects = await Promise.all(projects.filter((item) => item.workspace).map(async (item) =>
      ({ id: item.id, path: await realpath(item.workspace!).catch(() => item.workspace!) })));
    return {
      ...state,
      projectId: projects.find((item) => item.workspace === target)?.id ??
        realProjects.find((item) => item.path === state.workspace)?.id ?? null,
      trustedFolders: folders.map((folder) => ({ ...folder,
        projectIds: realProjects.filter((item) => item.path === folder.path).map((item) => item.id) })),
      projectSettings: { present, requiresTrust },
      /** Changed project settings that wait for the user's review; they do not apply until then. */
      review: review ?? null,
      /** What trust enables for a workspace (src/config/index.ts filterUntrustedProjectConfig). */
      unlocks: ["hooks", "mcpServers", "permissions", "sandbox", "model", "profiles", "telemetry", "projectSkills"],
    };
  };
  /** The effective permission policy of a conversation (or of new chats in a project). */
  const permissionView = async (session: Session | undefined, requestedProject?: string) => {
    const { projectId, runWorkspace, runPrefs } = chatContext(requestedProject, session);
    const config = await chatConfig(runWorkspace, runPrefs);
    const fallback = permissionFallback(runPrefs, config);
    const defaultPreset = activePermissionPreset(runPrefs, config);
    const saved = session ? chatSettings(session.events).permissionPreset : undefined;
    const preset = isPermissionPreset(saved) ? saved : defaultPreset;
    const access = resolveEffectiveAccess(preset, fallback);
    const approval = access.approval ?? "default";
    const sandbox = createRuntimeSandbox(config.sandbox, runWorkspace, penguinHome, approval === "plan", access.shell);
    const effectiveMode = sandbox.getMode();
    const activeRun = session ? runs.bySession(session.id) : undefined;
    const trust = await trustState(runWorkspace).catch(() => undefined);
    const { review } = await settingsTrust(runWorkspace);
    return {
      sessionId: session?.id ?? null, projectId: projectId || null, workspace: runWorkspace,
      preset, presetSource: saved ? "session" : "default", defaultPreset,
      effective: { policy: access.policy, approval, shell: access.shell, isFullAccess: access.isFullAccess },
      approvals: {
        mode: approval,
        // When the user is asked: `ask` risky tools, `ask-except-edits`, `read-only` (plan), `never` (the sandbox is the boundary).
        prompts: approval === "bypass" ? "never" : approval === "plan" ? "read-only" : approval === "accept-edits" ? "ask-except-edits" : "ask",
        rememberScope: "run", timeoutMs: RUN_LIMITS.approvalTimeoutMs,
      },
      sandbox: {
        mode: access.shell, effectiveMode, network: config.sandbox?.network ?? "blocked",
        effectiveNetwork: effectiveMode === "off" ? "host" : sandbox.network,
        allowExternalMcp: config.sandbox?.allowExternalMcp ?? false, externalMcpEnabled: sandbox.permitsExternalMcp(),
        denyPaths: config.sandbox?.denyPaths ?? [], enforcement: sandbox.enforcement(),
      },
      rules: { default: config.permissions?.default ?? null, rules: config.permissions?.rules ?? [] },
      presets: PERMISSION_PRESETS.map((id) => {
        const next = resolveEffectiveAccess(id, fallback);
        return { id, policy: next.policy, approval: next.approval ?? "default", shell: next.shell, isFullAccess: next.isFullAccess,
          requiresConfirmation: requiresFullAccessConfirmation(next, access) };
      }),
      trust: trust ? { trusted: trust.trusted, source: trust.source, ...(review ? { review: true } : {}) } : null,
      activeRunId: activeRun?.id ?? null,
      /** A conversation with an active run cannot change its preset (409 session_busy); new settings apply from its next run. */
      canChange: !activeRun,
    };
  };
  /** The global skill catalog as seen from a project. */
  const skillCatalogFor = async (projectId: string | null) => {
    const { runWorkspace, runPrefs } = chatContext(projectId ?? undefined);
    const [base, config, plugins] = await Promise.all([baseConfig(runWorkspace, runPrefs), chatConfig(runWorkspace, runPrefs), pluginRegistry.list()]);
    const inventory = await inventoryFor(config, plugins, runWorkspace, runPrefs);
    const resolved = await inventory.resolve(defaultRuntime);
    const pluginStates = new Map(resolved.filter(({ type }) => type === "plugin").map(({ id, state }) => [id.slice(7), state === "active"]));
    const user = runPrefs.skills ?? [];
    const skills = buildSkillCatalog({
      configured: base.skills ?? [], user, discovered: inventory.discovered, shadowed: inventory.shadowed,
      plugins: plugins.flatMap((plugin) => (plugin.skills ?? []).map((skill) => ({ skill, pluginId: plugin.id,
        pluginName: plugin.displayName ?? plugin.name, active: pluginStates.get(plugin.id) === true,
        ...(skill.iconPath ?? plugin.iconPath ? { iconPath: skill.iconPath ?? plugin.iconPath } : {}) }))),
      activation: inventory.activation ?? { version: 1, skills: {} },
      projectChoices: await inventory.store(defaultRuntime).read(), resolved, projectId: projectId ?? undefined,
    });
    const definitions = new Map<string, { instructions: string; path?: string }>();
    for (const skill of [...(config.skills ?? []), ...plugins.flatMap((plugin) => plugin.skills ?? [])]) {
      if (!definitions.has(skill.id)) {
        definitions.set(skill.id, { instructions: skill.instructions, ...(skill.pluginId && skill.sourcePath ? { path: skill.sourcePath } : {}) });
      }
    }
    for (const skill of inventory.discovered) {
      if (!definitions.has(skill.id)) definitions.set(skill.id, { instructions: skill.instructions, path: skill.sourcePath });
    }
    return { skills, detail: (id: string) => definitions.get(id), workspace: runWorkspace, inventory };
  };
  const configOptions = async () => {
    const { trusted: trustProject, held: heldProjectSettings } = await settingsTrust(activeWorkspace);
    return { workspace: activeWorkspace, penguinHome, profile: settings.profile, trustProject, heldProjectSettings };
  };
  /** The harness configuration, after checking that a desktop MCP server may use this name. */
  const mcpNameConfig = async (name: string) => {
    if (name.toLowerCase() === ORCHESTRATOR_MCP_NAME) {
      throw new RequestError(400, "This MCP server name is reserved by Code Penguin.");
    }
    const config = await loadConfig(await configOptions());
    if (Object.hasOwn(config.mcpServers ?? {}, name)) {
      throw new RequestError(409, "This name is already used by a harness MCP server.");
    }
    return config;
  };

  return {
    prefs, offeredPrefs, projects, selectedProjectId, projectById, requireProject, activeProject, activeWorkspace, activePrefs,
    onboardingProgressFor, memoryForProject, chatContext, trustView, permissionView, skillCatalogFor, mcpNameConfig,
  };
}
