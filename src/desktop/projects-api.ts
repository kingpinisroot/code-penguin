// PENGUIN: Project and settings routes: memory notes, projects, preferences, trust, search, app state and appearance.
//
//   GET    /api/memory                      list or read a project's notes; PUT saves one
//   POST   /api/memory/import               copy a Markdown file into the notes
//   GET    /api/projects                    list; POST creates
//   PUT    /api/projects/active             switch the active project
//   GET    /api/projects/:id                also PATCH and DELETE; GET and PUT /sources, GET /sessions
//   GET    /api/sources/project             sources of the launch workspace's project; PUT saves them
//   PUT    /api/preferences                 save one kind of desktop setting
//   GET    /api/trust                       trust of a folder; PATCH grants or revokes it
//   GET    /api/permissions                 effective permission policy of a chat or project
//   GET    /api/search                      unified search
//   GET    /api/view-state                  view state of a project; PUT saves it
//   GET    /api/onboarding                  onboarding checklist; PATCH updates it
//   GET    /api/bootstrap                   everything the window needs at start
//   GET    /api/shortcuts                   keyboard shortcuts; PUT saves them
//   GET    /api/wallpaper                   also PUT, PATCH and DELETE; GET /api/wallpaper/image
//
// The server calls each handler at its own place in the route order. Memory drafts (/api/memory/drafts) live in
// memory-drafts-api.ts.
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { DEFAULT_SUBAGENTS } from "../cli.js";
import { ConfigError, normalizeTrustFolder, readTrustedProjects, setProjectTrust, type PenguinConfig } from "../config/index.js";
import { modelPreference } from "../llm/model-names.js";
import { reasoningCapabilities } from "../llm/reasoning.js";
import { findMcpCatalogEntry } from "../mcp/catalog.js";
import type { MemoryFileManager } from "../memory/filesystem.js";
import { activePluginComponents, pluginIconUrl, type InstalledPlugin, type PluginRegistry } from "../plugins/index.js";
import type { AgentRuntime } from "../runtime/agent.js";
import type { HookSource, ResolvedCapability } from "../runtime/capabilities.js";
import { defaultRuntime } from "../runtime/registry.js";
import { listSessions, redactSecretsInString, type Session } from "../sessions/index.js";
import { searchThreadContent, searchThreads } from "../sessions/threads.js";
import { clearSkillActivation, setSkillActivation } from "../skills/activation.js";
import type { CodexSkill } from "../skills/codex.js";
import type { SourceReference } from "../sources.js";
import { TOOL_REGISTRY } from "../tools/index.js";
import { VERSION } from "../version.js";
import type { ThemeStore } from "./catalog.js";
import type { ChatCommand } from "./chat.js";
import { pluginInventory, slug } from "./extensions-api.js";
import { hookItems } from "./hooks-api.js";
import { bodyOf, json } from "./http-core.js";
import { integrationsModel, type IntegrationReason } from "./integrations.js";
import { grantMcpServers } from "./mcp-preferences.js";
import type { MemoryDraftStore } from "./memory-drafts.js";
import { checkPastedImagePath, PastedImageError } from "./pasted-images.js";
import { isPermissionPreset, isShellMode, requiresFullAccessConfirmation, resolveEffectiveAccess, resolvePermissionPreset } from "./permissions.js";
import { desktopModelDetails, desktopReasoningOptions, desktopReasoningSource, modelEnabled, offeredPreferences, profileAdapter,
  type Selection } from "./providers.js";
import { modelSettingsError } from "./providers-api.js";
import { RequestError, record } from "./request.js";
import { activePermissionPreset, modelSelection, permissionFallback } from "./runtime-plan.js";
import { mcpShareRuntimes } from "./runtime-mcp.js";
import { isEnvironmentFile, isTraversalQuery, MESSAGE_SEARCH_BUDGET_MS, MESSAGE_SEARCH_MIN_QUERY, parseSearchRequest, rankGroup, scoreFile,
  scoreMatch, searchSettings, type SearchGroup, type SearchItem } from "./search.js";
import type { DesktopPreferences } from "./server.js";
import type { ShortcutStore } from "./shortcuts.js";
import { skillRevision, type CatalogSkill } from "./skill-catalog.js";
import { normalizePalette } from "./theme.js";
import { ONBOARDING_STEPS, type onboardingProgress, type OnboardingState, type UiStateStore } from "./ui-state.js";
import { WALLPAPER_LIMITS, type WallpaperStore } from "./wallpaper.js";

/** What the routes read of a project's resolved capabilities. */
interface ProjectInventory {
  discovered: CodexSkill[];
  hooks: HookSource[];
  resolve(runtime: AgentRuntime): Promise<ResolvedCapability[]>;
}

export interface ProjectRouteContext {
  settings: {
    profile?: string;
    openWorkspaceFolder?: (directory: string) => Promise<void>;
    preferences?: {
      get(workspace?: string): DesktopPreferences;
      save(update: Record<string, unknown>, workspace: string, config?: PenguinConfig): Promise<void>;
      keyStorage(): boolean;
    };
  };
  /** The launch workspace. */
  workspace: string;
  penguinHome: string;
  prefs: DesktopPreferences;
  /** `prefs` without disabled models: what a new chat can use. */
  offeredPrefs: DesktopPreferences;
  projects: DesktopProject[];
  selectedProjectId?: string;
  activeProject?: DesktopProject;
  activeWorkspace: string;
  activePrefs: DesktopPreferences;
  pluginRegistry: PluginRegistry;
  memoryDrafts: MemoryDraftStore;
  uiState: UiStateStore;
  themes: ThemeStore;
  /** The window's flag for short exclusive operations. Reads and writes reach the server's own flag. */
  deleting: boolean;
  /** Throws 409 `busy` while an exclusive operation runs. */
  operationGuard(): void;
  /** Throws 409 `busy` with `message` while the project has active runs. */
  projectGuard(projectId: string, message: string): void;
  nextRun(): { appliesFrom: "next_run"; activeRuns: number };
  sessionById(id: string): Promise<Session>;
  requireProject(id: string): DesktopProject;
  memoryForProject(project: DesktopProject): { manager: MemoryFileManager; workspace: string };
  chatContext(requestedProject: unknown, session?: Session): { runWorkspace: string; runPrefs: DesktopPreferences };
  chatConfig(runWorkspace: string, runPrefs: DesktopPreferences): Promise<PenguinConfig>;
  /** The harness configuration, after checking that a desktop MCP server may use this name. */
  mcpNameConfig(name: string): Promise<PenguinConfig>;
  skillCatalogFor(projectId: string | null): Promise<{ skills: CatalogSkill[] }>;
  trustView(target: string): Promise<{ trusted: boolean }>;
  permissionView(session: Session | undefined, requestedProject?: string): Promise<object>;
  /** Results shared by consecutive search requests for a few seconds. */
  cachedBriefly<T>(key: string, load: () => Promise<T>, ttlMs?: number): Promise<T>;
  /** Cached workspace-relative file paths, without sandbox-denied ones. */
  projectFilePaths(runWorkspace: string, runPrefs: DesktopPreferences, loadedConfig?: PenguinConfig): Promise<string[]>;
  commandsFor(runWorkspace: string, runPrefs: DesktopPreferences, projectId?: string): Promise<ChatCommand[]>;
  inventoryFor(config: PenguinConfig, plugins: InstalledPlugin[], cwd: string, preferences: DesktopPreferences): Promise<ProjectInventory>;
  mcpCredentialState(config: PenguinConfig, runWorkspace: string, runPrefs: DesktopPreferences): Promise<{
    oauthInfo: Map<string, string>; setup: Map<string, IntegrationReason>;
  }>;
  integrationsFor(inventory: ProjectInventory, setup: ReadonlyMap<string, IntegrationReason>): Promise<{
    model: ReturnType<typeof integrationsModel>;
    resolvedByRuntime: Array<{ runtime: AgentRuntime["id"]; entries: ResolvedCapability[] }>;
    activeByRuntime: Record<string, number>;
  }>;
  /** Whether a project folder is the launcher's scratch workspace. */
  isScratch(target: string | null | undefined): boolean;
  onboardingProgressFor(stored: OnboardingState, known?: { config?: PenguinConfig; trusted?: boolean }): Promise<ReturnType<typeof onboardingProgress>>;
  /** Refuses a new choice of a disabled model. */
  assertModelEnabled(prefs: DesktopPreferences, provider: unknown, model: unknown): void;
}

export interface AppearanceRouteContext {
  wallpaper: WallpaperStore;
  shortcuts: ShortcutStore;
  /** Short exclusive writes; they do not wait for runs. */
  exclusive<T>(action: () => Promise<T>): Promise<T>;
}

/** Paths handleProjectRoute may answer. Like the project ID pattern behind it, this ignores case. */
export const PROJECT_ROUTES = /^\/api\/(?:projects(?:\/|$)|sources\/project$|preferences$)/i;
/** Paths handleAppStateRoute may answer. */
export const APP_STATE_ROUTES = /^\/api\/(?:search|view-state|onboarding|bootstrap)$/;

export const noteRevision = (content: string) => createHash("sha256").update(content).digest("hex");

export async function normalizeSources(value: unknown, limit = 64, pathLimit = 4096, deduplicate = false): Promise<SourceReference[]> {
  if (!Array.isArray(value) || value.length > limit) throw new RequestError(400, `Choose up to ${limit} sources.`);
  const sources: SourceReference[] = [];
  const paths = new Set<string>();
  for (const raw of value) {
    const item = record(raw);
    if (typeof item.path !== "string" || !path.isAbsolute(item.path) || item.path.length > pathLimit) {
      throw new RequestError(400, "Each source needs an absolute file or folder path.");
    }
    let resolved: string;
    try { resolved = await realpath(item.path); }
    catch { throw new RequestError(400, "A selected source no longer exists."); }
    const info = await stat(resolved);
    const kind = info.isDirectory() ? "folder" : info.isFile() ? "file" : undefined;
    if (!kind || (item.kind !== undefined && item.kind !== kind)) throw new RequestError(400, "Sources must be regular files or folders.");
    // Pasted images (src/desktop/pasted-images.ts) must be stored image files of the allowed size and type.
    try { await checkPastedImagePath(resolved); }
    catch (error) {
      throw new RequestError(400, error instanceof PastedImageError ? error.message : "This pasted image is no longer available.", "invalid_pasted_image");
    }
    if (paths.has(resolved)) {
      if (deduplicate) continue;
      throw new RequestError(400, "A source was selected more than once.");
    }
    paths.add(resolved);
    const name = (typeof item.name === "string" ? item.name : path.basename(resolved))
      .replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 100);
    const id = item.id === undefined ? randomUUID() : item.id;
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(id)) throw new RequestError(400, "Invalid source ID.");
    if (sources.some((source) => source.id === id)) throw new RequestError(400, "Source IDs must be unique.");
    sources.push({ id, name: name || path.basename(resolved), path: resolved, kind });
  }
  return sources;
}

export function legacyProjectId(workspace: string): string {
  return `workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 20)}`;
}

export function projectList(prefs: DesktopPreferences, workspace: string): DesktopProject[] {
  const projects = (prefs.projects ?? []).map((item) => {
    const root = item.workspace ?? item.path ?? null;
    return {
      id: item.id ?? (root ? legacyProjectId(root) : `project-${createHash("sha256").update(item.name).digest("hex").slice(0, 20)}`),
      name: item.name,
      workspace: root,
      sources: item.sources ?? [],
    };
  });
  if (!Array.isArray(prefs.projects)) {
    projects.push({ id: legacyProjectId(workspace), workspace, name: path.basename(workspace) || workspace, sources: [] });
  }
  return projects;
}

export function notificationDefaults(values?: DesktopPreferences["defaults"]) {
  return {
    notifyApprovals: values?.notifyApprovals !== false,
    notifyFinishedRuns: values?.notifyFinishedRuns !== false,
    approvalSound: values?.approvalSound !== false,
  };
}

/** Saved default and fallbacks an update had to change because their model was removed or disabled. */
function selectionChanges(before: Selection | undefined, after: Selection | undefined) {
  const pair = (selection: Selection | undefined) => selection?.provider && selection.model
    ? { provider: selection.provider, model: selection.model } : null;
  const from = pair(before);
  const to = pair(after);
  const removed = (before?.fallbacks ?? []).filter((item) =>
    !(after?.fallbacks ?? []).some(({ provider, model }) => provider === item.provider && model === item.model));
  const changed = from && (from.provider !== to?.provider || from.model !== to?.model);
  return changed || removed.length
    ? { ...(changed ? { default: { from, to } } : {}), ...(removed.length ? { removedFallbacks: removed } : {}) } : undefined;
}

export interface DesktopProject { id: string; name: string; workspace: string | null; sources: SourceReference[] }

/** A trust folder from a request: absolute, no `..`, and (when granting) an existing folder. */
async function normalizeTrustTarget(value: unknown, mustExist = true): Promise<string> {
  if (mustExist) return normalizeTrustFolder(value, true);
  return normalizeTrustFolder(value, true).catch(() => normalizeTrustFolder(value, false));
}

function trustError(error: unknown): unknown {
  return error instanceof ConfigError ? new RequestError(400, error.message, "invalid_path") : error;
}

/** Bounds of the first-message scan behind onboarding detection: newest session files, bytes read from each. */
export const ONBOARDING_SCAN = Object.freeze({ sessions: 64, bytes: 64 * 1024 });

/** Time budget of each unified search source; a source that runs longer reports `unavailable`. */
const SEARCH_BUDGET_MS = 4_000;

export async function handleMemoryRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ProjectRouteContext): Promise<boolean> {
  const { settings, selectedProjectId, operationGuard, requireProject, memoryForProject } = ctx;
  const { pathname, searchParams } = url;
  if (pathname === "/api/memory" && request.method === "GET") {
    const project = requireProject(searchParams.get("projectId") ?? selectedProjectId ?? "");
    const brain = memoryForProject(project);
    const name = searchParams.get("name");
    if (name === null) {
      json(response, { projectId: project.id, directory: brain.manager.getBrainPath(), files: await brain.manager.listBrainFiles(brain.workspace) });
    } else {
      const content = await brain.manager.readBrainFile(brain.workspace, name);
      json(response, { content, revision: noteRevision(content) });
    }
    return true;
  }
  if (pathname === "/api/memory" && request.method === "PUT") {
    if (!settings.preferences) throw new RequestError(409, "Open Code Penguin desktop to save project notes.");
    const { name, content, revision, projectId = selectedProjectId } = await bodyOf(request);
    if (typeof name !== "string" || typeof content !== "string" ||
        (revision !== null && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) || typeof projectId !== "string") {
      throw new RequestError(400, "Provide a filename, Markdown content and note revision.");
    }
    const brain = memoryForProject(requireProject(projectId));
    operationGuard();
    ctx.deleting = true;
    try {
      const exists = (await brain.manager.listBrainFiles(brain.workspace)).includes(name);
      if (revision === null && exists) throw new RequestError(409, "A note with that filename already exists.");
      if (revision !== null && (!exists || noteRevision(await brain.manager.readBrainFile(brain.workspace, name)) !== revision)) {
        throw new RequestError(409, "This note changed on disk. Copy your edits, then reopen the note to see the latest version.");
      }
      await brain.manager.writeBrainFile(brain.workspace, content, name);
    } finally { ctx.deleting = false; }
    json(response, { saved: true });
    return true;
  }

  if (pathname === "/api/memory/import" && request.method === "POST") {
    if (!settings.preferences) throw new RequestError(409, "Open Code Penguin desktop to import project notes.");
    const input = await bodyOf(request);
    const project = requireProject(typeof input.projectId === "string" ? input.projectId : selectedProjectId ?? "");
    if (typeof input.path !== "string" || !path.isAbsolute(input.path) || !/\.md$/i.test(input.path)) {
      throw new RequestError(400, "Choose an absolute Markdown file path ending in .md.");
    }
    const sourceInfo = await lstat(input.path).catch(() => undefined);
    if (!sourceInfo?.isFile() || sourceInfo.isSymbolicLink() || sourceInfo.size > 128 * 1024) {
      throw new RequestError(400, "Imported notes must be regular Markdown files no larger than 128 KiB.");
    }
    const source = await realpath(input.path);
    const name = `${slug(path.basename(source, path.extname(source)), "note")}.md`;
    const brain = memoryForProject(project);
    operationGuard();
    ctx.deleting = true;
    try {
      if ((await brain.manager.listBrainFiles(brain.workspace)).includes(name)) {
        throw new RequestError(409, `A memory note named ${name} already exists.`);
      }
      const content = await readFile(source, "utf8");
      await brain.manager.writeBrainFile(brain.workspace, content, name);
    } finally { ctx.deleting = false; }
    json(response, { projectId: project.id, name, directory: brain.manager.getBrainPath() }, 201);
    return true;
  }
  return false;
}

export async function handleProjectRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ProjectRouteContext): Promise<boolean> {
  const { settings, workspace, penguinHome, prefs, projects, selectedProjectId, activeProject, activeWorkspace, activePrefs, memoryDrafts,
    operationGuard, projectGuard, nextRun, requireProject, chatConfig, mcpNameConfig, skillCatalogFor, assertModelEnabled } = ctx;
  const { pathname } = url;
  if (request.method === "GET" && pathname === "/api/projects") {
    json(response, projects.map((item) => ({
      ...item, path: item.workspace ?? "", sourceCount: item.sources.length, active: item.id === selectedProjectId,
    })));
    return true;
  }
  if (pathname === "/api/projects" && request.method === "POST") {
    if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to manage projects.");
    const input = await bodyOf(request);
    if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 80) {
      throw new RequestError(400, "Enter a project name under 80 characters.");
    }
    let projectWorkspace: string | null = null;
    if (input.workspace !== undefined && input.workspace !== null && input.workspace !== "") {
      if (typeof input.workspace !== "string" || !path.isAbsolute(input.workspace)) throw new RequestError(400, "Project workspace must be an absolute directory path.");
      try { projectWorkspace = await realpath(input.workspace); }
      catch { throw new RequestError(400, "Project workspace does not exist."); }
      if (!(await stat(projectWorkspace)).isDirectory()) throw new RequestError(400, "Project workspace must be a directory.");
    }
    const sources = input.sources === undefined ? [] : await normalizeSources(input.sources);
    const project: DesktopProject = { id: randomUUID(), name: input.name.trim(), workspace: projectWorkspace, sources };
    // Runs keep the project they started with, so a new project may open during them.
    if (ctx.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
    ctx.deleting = true;
    try { await settings.preferences.save({ kind: "projectCreate", project }, workspace); }
    finally { ctx.deleting = false; }
    json(response, { ...project, sourceCount: sources.length, active: true }, 201);
    return true;
  }
  if (pathname === "/api/projects/active" && request.method === "PUT") {
    if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to switch projects.");
    const { id } = await bodyOf(request);
    if (typeof id !== "string") throw new RequestError(400, "Choose a project ID.");
    const project = requireProject(id);
    // Switching projects never stops a run: each run keeps its own project.
    // Runs of another project lose the workbench browser (see the contract).
    if (ctx.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
    ctx.deleting = true;
    try { await settings.preferences.save({ kind: "projectActivate", id }, workspace); }
    finally { ctx.deleting = false; }
    json(response, { projectId: project.id });
    return true;
  }
  const projectRoute = pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})(?:\/(sources|sessions))?$/i);
  if (projectRoute) {
    const [, id, section] = projectRoute;
    const project = requireProject(id);
    if (request.method === "GET" && !section) {
      json(response, { ...project, path: project.workspace ?? "", sourceCount: project.sources.length, active: project.id === selectedProjectId });
      return true;
    }
    if (request.method === "PATCH" && !section) {
      if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to manage projects.");
      const input = await bodyOf(request);
      if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 80) throw new RequestError(400, "Enter a project name under 80 characters.");
      let projectWorkspace = project.workspace;
      if (Object.hasOwn(input, "workspace")) {
        if (input.workspace === null || input.workspace === "") projectWorkspace = null;
        else {
          if (typeof input.workspace !== "string" || !path.isAbsolute(input.workspace)) throw new RequestError(400, "Project workspace must be an absolute directory path.");
          try { projectWorkspace = await realpath(input.workspace); } catch { throw new RequestError(400, "Project workspace does not exist."); }
          if (!(await stat(projectWorkspace)).isDirectory()) throw new RequestError(400, "Project workspace must be a directory.");
        }
      }
      const updated = { ...project, name: input.name.trim(), workspace: projectWorkspace };
      operationGuard();
      // Renaming is always safe; moving the folder would strand the project's running chats.
      if (projectWorkspace !== project.workspace) projectGuard(id, "Stop this project's active runs before changing its folder.");
      ctx.deleting = true;
      try { await settings.preferences.save({ kind: "projectUpdate", project: updated }, workspace); }
      finally { ctx.deleting = false; }
      json(response, { ...updated, sourceCount: updated.sources.length, active: updated.id === selectedProjectId });
      return true;
    }
    if (request.method === "DELETE" && !section) {
      if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to manage projects.");
      operationGuard();
      projectGuard(id, "Stop this project's active runs before removing it.");
      ctx.deleting = true;
      try { await settings.preferences.save({ kind: "projectDelete", id }, workspace); }
      finally { ctx.deleting = false; }
      // The project's memory drafts go with it; its memory notes stay in its folder.
      await memoryDrafts.removeProject(id).catch(() => undefined);
      json(response, { id, deleted: true, sourcesDeleted: false, conversationsDeleted: false });
      return true;
    }
    if (section === "sources" && request.method === "GET") {
      json(response, { projectId: id, sources: project.sources });
      return true;
    }
    if (section === "sources" && request.method === "PUT") {
      if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to save project sources.");
      const sources = await normalizeSources((await bodyOf(request)).sources);
      operationGuard();
      ctx.deleting = true;
      try { await settings.preferences.save({ kind: "projectSources", id, sources }, workspace); }
      finally { ctx.deleting = false; }
      json(response, { projectId: id, sources, ...nextRun() });
      return true;
    }
    if (section === "sessions" && request.method === "GET") {
      json(response, await listSessions({ penguinHome, projectId: id, projects }));
      return true;
    }
  }
  if (pathname === "/api/sources/project" && request.method === "GET") {
    json(response, { sources: projects.find((item) => item.workspace === workspace)?.sources ?? [] });
    return true;
  }
  if (pathname === "/api/sources/project" && request.method === "PUT") {
    if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to save project sources.");
    const update = await bodyOf(request);
    const sources = await normalizeSources(update.sources);
    operationGuard();
    ctx.deleting = true;
    const currentProject = projects.find((item) => item.workspace === workspace) ?? requireProject(selectedProjectId ?? "");
    try { await settings.preferences.save({ kind: "projectSources", id: currentProject.id, sources }, workspace); }
    finally { ctx.deleting = false; }
    json(response, { sources, ...nextRun() });
    return true;
  }
  if (request.method === "PUT" && pathname === "/api/preferences") {
    if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to save settings.");
    const update = await bodyOf(request);
    if (update.kind === "notifications") {
      for (const key of Object.keys(notificationDefaults())) {
        if (update[key] !== undefined && typeof update[key] !== "boolean") {
          throw new RequestError(400, "Expected a boolean notification setting.", "invalid_parameter", { parameter: key });
        }
      }
      Object.assign(update, notificationDefaults(update));
    }
    if (update.kind === "providerModelList") throw new RequestError(400, "Use the model list refresh endpoint.");
    // Configuration changes apply to the next run; the active run captured
    // its configuration when it started.
    if (ctx.deleting) throw new RequestError(409, "Wait for the current operation to finish.");
    ctx.deleting = true;
    let changedSelections: ReturnType<typeof selectionChanges>;
    try {
      let config: PenguinConfig | undefined;
      if (update.kind === "mcp" && typeof update.name === "string") config = await mcpNameConfig(update.name.trim());
      // Saved defaults that remove the shell sandbox apply to every later
      // chat, so turning them on takes the same confirmation as a chat.
      const savedDefaults = structuredClone(settings.preferences.get(activeWorkspace).defaults);
      if (update.kind === "permissionPreset" || update.kind === "desktopSandbox" ||
          (update.kind === "defaults" && update.permission !== undefined)) {
        // Compare effective access: a `custom` preset over a sandbox-off
        // fallback, or relaxing legacy permission from `plan` under `sandbox: off`,
        // is Full Access too.
        const accessConfig = config ?? await chatConfig(activeWorkspace, activePrefs);
        const prevFallback = permissionFallback(activePrefs, accessConfig);
        const prevPreset = activePermissionPreset(activePrefs, accessConfig);
        const prevAccess = resolveEffectiveAccess(prevPreset, prevFallback);
        let nextAccess = prevAccess;
        if (update.kind === "permissionPreset") {
          if (isPermissionPreset(update.preset)) nextAccess = resolveEffectiveAccess(update.preset, prevFallback);
        } else if (update.kind === "desktopSandbox") {
          if (isShellMode(update.sandbox)) nextAccess = resolveEffectiveAccess(prevPreset, { ...prevFallback, shell: update.sandbox });
        } else if (update.kind === "defaults" && typeof update.permission === "string") {
          const nextPrefs: DesktopPreferences = {
            ...activePrefs,
            defaults: { ...activePrefs.defaults, permission: update.permission },
          };
          nextAccess = resolveEffectiveAccess(
            activePermissionPreset(nextPrefs, accessConfig),
            permissionFallback(nextPrefs, accessConfig),
          );
        }
        const enablesFullAccess = requiresFullAccessConfirmation(nextAccess, prevAccess) ||
          (update.kind === "desktopSandbox" && update.sandbox === "off" && savedDefaults?.sandbox !== "off");
        if (enablesFullAccess && update.confirmFullAccess !== true) {
          throw new RequestError(400, "Confirm Full Access before saving it as the default.", "full_access_unconfirmed");
        }
      }
      // New defaults and fallbacks must be enabled models.
      if (update.kind === "defaults") assertModelEnabled(prefs, update.provider, update.model);
      if (update.kind === "providerFallbacks" && Array.isArray(update.fallbacks)) {
        for (const target of update.fallbacks) assertModelEnabled(prefs, record(target).provider, record(target).model);
      }
      if (update.kind === "providerModelSettings" &&
          !settings.preferences.get(activeWorkspace).providers?.some(({ id }) => id === update.id)) {
        throw new RequestError(400, "Choose a saved provider.", "invalid_parameter", { parameter: "id" });
      }
      let skillChoice: { id: string; enabled: boolean; revision?: string } | undefined;
      if (["skill", "toggleSkill", "removeSkill"].includes(String(update.kind))) {
        // Same rules as /api/skills: one global activation, and only the
        // user's own skills can be changed or removed.
        const id = typeof update.id === "string" ? update.id.trim() : "";
        const skill = (await skillCatalogFor(selectedProjectId ?? null)).skills.find((entry) => entry.id === id);
        if (update.kind === "toggleSkill") {
          if (!skill?.toggleable) throw new RequestError(409, "This skill cannot be switched here.", "skill_not_toggleable");
          await setSkillActivation(penguinHome, id, !skill.enabled, !skill.enabled ? skill.revision : undefined);
          json(response, { saved: true, ...nextRun() });
          return true;
        }
        if (skill && !skill.editable) {
          throw new RequestError(403, "Only your own skills can be changed or removed.", "skill_protected", { source: skill.source.kind });
        }
        if (update.kind === "skill" && typeof update.name === "string" && typeof update.instructions === "string") {
          const enabled = update.enabled === "on" || update.enabled === "true" || update.enabled === true;
          skillChoice = { id, enabled, revision: skillRevision({ name: update.name.trim(), instructions: update.instructions.trim() }) };
        }
      }
      try { await settings.preferences.save(update, activeWorkspace, config); }
      catch (error) { throw modelSettingsError(error); }
      if (["provider", "removeProvider", "providerModelSettings"].includes(String(update.kind))) {
        changedSelections = selectionChanges(savedDefaults, offeredPreferences(settings.preferences.get(activeWorkspace)).defaults);
      }
      if (skillChoice) await setSkillActivation(penguinHome, skillChoice.id, skillChoice.enabled, skillChoice.revision);
      if (update.kind === "removeSkill" && typeof update.id === "string") await clearSkillActivation(penguinHome, update.id.trim()).catch(() => undefined);
      // Adding a global server while a project is open enables it for that
      // project only; other projects opt in from their capability settings.
      const savedName = typeof update.name === "string" ? update.name.trim() : "";
      if (update.kind === "mcp" && savedName && activeProject?.workspace &&
          settings.preferences.get(activeWorkspace).mcpScopes?.[savedName] === "global") {
        await grantMcpServers(penguinHome, [{ workspace: activeWorkspace, name: savedName }]);
      }
    } finally { ctx.deleting = false; }
    // Window and notification preferences take effect immediately.
    json(response, { saved: true, ...(changedSelections ? { selectionChanges: changedSelections } : {}),
      ...(["appearance", "composer", "notifications"].includes(String(update.kind)) ? {} : nextRun()) });
    return true;
  }
  return false;
}

export async function handleTrustRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ProjectRouteContext): Promise<boolean> {
  const { penguinHome, activeWorkspace, nextRun, sessionById, requireProject, trustView, permissionView } = ctx;
  const { pathname, searchParams } = url;
  if (pathname === "/api/trust" && (request.method === "GET" || request.method === "PATCH")) {
    if (request.method === "GET") {
      const requestedProject = searchParams.get("projectId");
      const requestedPath = searchParams.get("path");
      let target = activeWorkspace;
      if (requestedProject !== null) {
        const project = requireProject(requestedProject);
        if (!project.workspace) throw new RequestError(400, "This project has no folder.", "no_workspace");
        target = project.workspace;
      } else if (requestedPath !== null) {
        try { target = await normalizeTrustTarget(requestedPath); }
        catch (error) { throw trustError(error); }
      }
      json(response, await trustView(target));
      return true;
    }
    const input = await bodyOf(request);
    if (typeof input.trusted !== "boolean") throw new RequestError(400, "Set trusted to true or false.", "invalid_trust");
    if ((input.projectId === undefined) === (input.path === undefined)) {
      throw new RequestError(400, "Choose a project or a folder path.", "invalid_trust");
    }
    let folder: string;
    if (input.projectId !== undefined) {
      if (typeof input.projectId !== "string") throw new RequestError(400, "Invalid project ID.");
      const project = requireProject(input.projectId);
      if (!project.workspace) throw new RequestError(400, "This project has no folder.", "no_workspace");
      folder = project.workspace;
    } else folder = input.path as string;
    // Trust runs repository hooks, MCP servers and provider routing: granting it is an explicit decision.
    if (input.trusted && input.confirm !== true) {
      throw new RequestError(400, "Confirm that you trust this folder before enabling project settings.", "trust_unconfirmed");
    }
    let target: string;
    let changed: boolean;
    try {
      target = await normalizeTrustTarget(folder, input.trusted);
      const before = (await readTrustedProjects(penguinHome)).map((item) => item.path);
      const after = (await setProjectTrust(penguinHome, target, input.trusted)).map((item) => item.path);
      changed = input.trusted ? !before.includes(target) : before.length !== after.length;
    } catch (error) { throw trustError(error); }
    // Runs read configuration when they start: the change applies from each conversation's next run.
    // Revoking a folder that is trusted through a parent (`source: "parent"`) leaves it trusted.
    json(response, { ...await trustView(target), changed, ...nextRun() });
    return true;
  }
  if (pathname === "/api/permissions" && request.method === "GET") {
    const sessionId = searchParams.get("session") ?? searchParams.get("sessionId");
    const session = sessionId ? await sessionById(sessionId) : undefined;
    json(response, await permissionView(session, searchParams.get("projectId") ?? undefined));
    return true;
  }
  return false;
}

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
        const { hits, total } = await searchThreads({ penguinHome, projects, projectId, query: search.query, limit, signal });
        return { kind: "threads", total, truncated: total > hits.length, items: hits.map(({ summary, field, snippet }) => ({
          id: `thread:${summary.id}`,
          // Titles default to the start of the first prompt: redact before trimming so no secret fragment survives.
          label: redactSecretsInString(summary.title ?? "").trim() ||
            redactSecretsInString(summary.preview.firstPrompt ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "New chat",
          ...(summary.archived ? { sublabel: "Archived" } : summary.pinned ? { sublabel: "Pinned" } : {}),
          icon: summary.archived ? "i-archive" : summary.pinned ? "i-pin" : "i-chat",
          ...(snippet ? { snippet } : {}),
          payload: { view: "chat", chatId: summary.id, projectId, updatedAt: summary.updatedAt, archived: summary.archived,
            pinned: summary.pinned, unread: summary.unread, runtime: summary.runtime, matchField: field },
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
        accent: prefs.appearance?.accent ?? "green",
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

export async function handleAppearanceRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: AppearanceRouteContext): Promise<boolean> {
  const { wallpaper, shortcuts, exclusive } = ctx;
  const { pathname } = url;
  if (pathname === "/api/wallpaper/image" && request.method === "GET") {
    const stored = await wallpaper.image();
    if (!stored) throw new RequestError(404, "No wallpaper is set.", "not_found");
    // Only a checked image type, never sniffed, inert if navigated to.
    response.writeHead(200, { "Content-Type": stored.type, "Content-Length": stored.image.length, "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox", "Cross-Origin-Resource-Policy": "same-origin", "Cache-Control": "no-cache" });
    response.end(stored.image);
    return true;
  }
  if (pathname === "/api/shortcuts") {
    if (request.method === "GET") { json(response, { bindings: await shortcuts.get() }); return true; }
    if (request.method === "PUT") {
      const input = await bodyOf(request, 64);
      json(response, { bindings: await exclusive(() => shortcuts.set(input.bindings)) });
      return true;
    }
  }
  if (pathname === "/api/wallpaper") {
    if (request.method === "GET") { json(response, { wallpaper: await wallpaper.get() }); return true; }
    if (request.method === "PUT") {
      const input = await bodyOf(request, WALLPAPER_LIMITS.inputBytes / 1024);
      json(response, { wallpaper: await exclusive(() => wallpaper.set(input.input)) });
      return true;
    }
    if (request.method === "PATCH") {
      const input = await bodyOf(request);
      json(response, { wallpaper: await exclusive(() => wallpaper.update(input)) });
      return true;
    }
    if (request.method === "DELETE") {
      await exclusive(() => wallpaper.remove());
      json(response, { wallpaper: null });
      return true;
    }
  }
  return false;
}
