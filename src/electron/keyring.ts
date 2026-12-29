// Desktop preferences for the Electron main process (see main.ts): the
// profile file with its migrations, the shared project list, and the settings
// API given to the desktop server. API keys, MCP auth tokens and OAuth tokens
// are encrypted with the system keyring (safeStorage).
import { app, safeStorage } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Untrusted } from "../desktop/ipc-types.js";
import type { McpPreferenceStore, StoredMcpServer } from "../desktop/mcp-preferences.js";
import {
  cleanProviderSelections, DEFAULT_ACCENT, desktopMcpServers, grantMcpServers, isMcpCallLimit, isReservedOrchestratorName, mcpServerScope, migrateMcpPreferences,
  migrateProviderPreferences, migrateSkillActivation, migrateSkillPreferences, normalizePalette, RequestError, storedMcpOAuth, updateGlobalHooks,
  updateModelPreferences, updateProviderProfile, type DesktopOptions, type DesktopPreferences,
} from "../desktop/server.js";
import { importDesktopProjects, projectNameForWorkspace, updateProjectRegistry } from "../cli.js";
import type { OAuthTokens } from "../mcp/oauth.js";
import type { Project, ProjectRegistry } from "../projects/index.js";
import { readPreferences, writePreferences } from "./preferences-file.js";

/** The profile file. The secrets in it are encrypted with the system keyring. */
export interface StoredPreferences extends McpPreferenceStore,
  Pick<DesktopPreferences, "defaults" | "appearance" | "skills" | "hooks" | "activeProjectId"> {
  workspace?: string;
  projects: Project[];
  providers?: Array<ReturnType<typeof updateProviderProfile>>;
  background?: { keepRunning: boolean; startAtLogin: boolean };
  skillsMigration?: { version: number };
}

/** The file as read, before its projects are brought to their current shape. */
type SavedPreferences = Omit<StoredPreferences, "projects"> & { projects?: Array<Partial<Project> & { path?: string }> };

export interface PreferencesStoreOptions {
  penguinHome: string;
  /** Start at login (see createAutostartController in background.ts). */
  autostartFile: string;
  startAtLoginAvailable(): boolean;
  setStartAtLogin(enabled: boolean): Promise<void>;
  isTrayVisible(): boolean;
}

type PreferencesChange = void | (() => Promise<void>);

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const PROJECT_CHANGES = ["projectCreate", "projectUpdate", "projectDelete", "projectSources", "projectActivate"] as const;
const isOneOf = <T extends string | boolean>(values: readonly T[], value: unknown): value is T => values.some((item) => item === value);

/**
 * Load and migrate the saved preferences. `getPrefs` always returns the current
 * object: every save replaces it, so callers must not keep a reference.
 */
export async function createPreferencesStore({
  penguinHome, autostartFile, startAtLoginAvailable, setStartAtLogin, isTrayVisible,
}: PreferencesStoreOptions) {
  const store = join(app.getPath("userData"), "preferences.json");
  const { stored, damaged } = await readPreferences(store);
  const loaded: SavedPreferences = stored;
  let projectsConfigured = Array.isArray(loaded.projects);
  const projectIdForWorkspace = (workspace: string) => `workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 20)}`;
  loaded.projects = (loaded.projects ?? []).map((project): Project => {
    const workspace = project.workspace ?? project.path ?? null;
    return {
      id: project.id ?? (workspace ? projectIdForWorkspace(workspace) : randomUUID()),
      name: project.name ?? projectNameForWorkspace(workspace ?? ""),
      workspace,
      sources: project.sources ?? [],
    };
  });
  let prefs = loaded as StoredPreferences;
  const sharedProjects = await importDesktopProjects(penguinHome, prefs.projects, prefs.activeProjectId);
  prefs.projects = sharedProjects.projects;
  prefs.activeProjectId = sharedProjects.activeProjectId;
  projectsConfigured ||= sharedProjects.projects.length > 0;

  function refreshProjectPrefs(target = prefs) {
    let shared: Partial<ProjectRegistry> | undefined;
    try {
      shared = JSON.parse(readFileSync(join(penguinHome, "projects.json"), "utf8")) as Partial<ProjectRegistry>;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      if (!(error instanceof SyntaxError)) throw error;
    }
    // Every request reads this file, so a damaged one keeps the last valid list.
    // The parser's message quotes the file and must not be logged.
    if (!shared || typeof shared !== "object" || Array.isArray(shared)) {
      console.warn("Ignoring projects.json: it is not a valid JSON object. Keeping the last project list.");
      return;
    }
    if (Array.isArray(shared.projects)) target.projects = shared.projects;
    target.activeProjectId = shared.activeProjectId;
  }

  let writes: Promise<unknown> = Promise.resolve();
  /**
   * The only way to save. `change` edits a copy of the latest preferences; changes run one after another, so none can
   * start from a state another is about to replace, and none may call `persist` itself. It may return how to take back
   * a side effect when the file cannot be written.
   */
  function persist(change: (next: StoredPreferences) => PreferencesChange | Promise<PreferencesChange>): Promise<void> {
    const write = writes.then(async () => {
      const next = structuredClone(prefs);
      const undo = await change(next);
      try { await writePreferences(store, next); }
      catch (error) {
        if (undo) await undo().catch(() => undefined);
        throw error;
      }
      prefs = next;
    });
    writes = write.catch(() => undefined);
    return write;
  }
  if (migrateProviderPreferences(prefs)) await persist(() => {});
  {
    // MCP servers are user-level: move workspace-bound entries to the profile.
    // Grants first, so a failed write only repeats an idempotent migration.
    const result = migrateMcpPreferences(structuredClone(prefs));
    if (result.changed) {
      await grantMcpServers(penguinHome, result.grants);
      await persist((next) => { migrateMcpPreferences(next); });
    }
  }
  {
    // Desktop skills no longer replace the configured list, and activation
    // is global. Record disabled and removed skills first, so a failed write
    // only repeats an idempotent migration.
    const result = migrateSkillPreferences(structuredClone(prefs));
    if (result.changed) {
      await migrateSkillActivation(penguinHome, result.disabled);
      await persist((next) => { migrateSkillPreferences(next); });
    }
  }
  const keyStorage = () => safeStorage.isEncryptionAvailable() &&
    !["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend());
  const bad = (message: string, status = 400) => new RequestError(status, message);
  const identifier = /^[a-z0-9][a-z0-9_-]{0,62}$/i;
  const field = (value: unknown, limit = 1000) => {
    if (typeof value !== "string" || value.length > limit) throw bad("A setting is missing or too long.");
    return value.trim();
  };
  function endpoint(value: unknown, required = false) {
    const text = field(value);
    if (!text && !required) return "";
    let parsed: URL;
    try { parsed = new URL(text); }
    catch { throw bad("Enter an HTTP or HTTPS address without credentials, a query or a fragment."); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw bad("Enter an HTTP or HTTPS address without credentials, a query or a fragment.");
    }
    return text;
  }
  async function normalizeSources(value: unknown): Promise<Project["sources"]> {
    if (!Array.isArray(value) || value.length > 64) throw bad("Choose up to 64 sources.");
    const sources: Project["sources"] = [];
    const paths = new Set<string>();
    for (const raw of value as Array<Untrusted<Project["sources"][number]>>) {
      if (!raw || typeof raw !== "object" || typeof raw.path !== "string" || !raw.path.startsWith("/")) {
        throw bad("Each source needs an absolute file or folder path.");
      }
      let sourcePath;
      let info;
      try {
        sourcePath = await realpath(raw.path);
        info = await stat(sourcePath);
      } catch (error) {
        if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") throw bad("Source path does not exist.");
        throw error;
      }
      const kind = info.isDirectory() ? "folder" : info.isFile() ? "file" : undefined;
      if (!kind || kind !== raw.kind || typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(raw.id) || typeof raw.name !== "string") {
        throw bad("Sources must be named regular files or folders.");
      }
      if (paths.has(sourcePath)) throw bad("A source was selected more than once.");
      paths.add(sourcePath);
      sources.push({ id: field(raw.id, 63), name: field(raw.name, 100), path: sourcePath, kind });
    }
    return sources;
  }

  const preferences: NonNullable<DesktopOptions["preferences"]> = {
    get(workspace = prefs.workspace) {
      refreshProjectPrefs();
      return {
        providers: (prefs.providers ?? []).map(({ encrypted, ...item }) => ({ ...item, hasKey: Boolean(encrypted) })),
        defaults: prefs.defaults,
        appearance: {
          theme: prefs.appearance?.theme ?? "system",
          accent: prefs.appearance?.accent ?? DEFAULT_ACCENT,
          systemColor: prefs.appearance?.systemColor ?? "penguin",
          density: prefs.appearance?.density === "compact" ? "compact" : "normal",
          palette: normalizePalette(prefs.appearance?.palette),
        },
        background: { keepRunning: prefs.background?.keepRunning === true, startAtLogin: prefs.background?.startAtLogin === true && existsSync(autostartFile),
          startAtLoginAvailable: startAtLoginAvailable(), trayAvailable: isTrayVisible() },
        ...(() => {
          const { servers, scopes } = desktopMcpServers(prefs, workspace);
          return Object.keys(servers).length ? { mcp: servers as DesktopPreferences["mcp"], mcpScopes: scopes } : {};
        })(),
        skills: prefs.skills,
        hooks: prefs.hooks,
        activeProjectId: prefs.activeProjectId,
        projects: structuredClone(prefs.projects ?? []),
      };
    },
    keyStorage,
    async key(id) {
      const encrypted = prefs.providers?.find((item) => item.id === id)?.encrypted;
      if (!encrypted) return undefined;
      if (!keyStorage()) throw bad("Unlock the desktop keyring to use the saved API key.", 409);
      return safeStorage.decryptString(Buffer.from(encrypted, "base64"));
    },
    async mcpAuthToken(serverName, workspace = prefs.workspace) {
      const scope = mcpServerScope(prefs, serverName, workspace);
      const server = scope === "project" && workspace ? prefs.mcp?.[workspace]?.[serverName]
        : scope ? prefs.mcpServers?.[serverName] : undefined;
      if (!server?.authToken) return undefined;
      if (!keyStorage()) throw bad("Unlock the desktop keyring to use the saved MCP auth token.", 409);
      return safeStorage.decryptString(Buffer.from(String(server.authToken), "base64"));
    },
    async mcpOAuth(serverName, workspace = prefs.workspace) {
      // Credentials follow the server's definition: the user profile for global servers.
      const saved = storedMcpOAuth(prefs, serverName, workspace);
      if (!saved?.encrypted) return undefined;
      if (!keyStorage()) throw bad("Unlock the desktop keyring to use the saved OAuth token.", 409);
      let secrets: OAuthTokens;
      try { secrets = JSON.parse(safeStorage.decryptString(Buffer.from(String(saved.encrypted), "base64"))) as OAuthTokens; }
      catch { throw new Error("Could not read the saved OAuth token."); }
      return { ...saved, ...secrets };
    },
    saveMcpOAuth: (serverName, tokens, workspace = prefs.workspace) => persist((next) => {
      const name = field(serverName, 63);
      // Legacy workspace-bound servers keep their credential there; all others are user-level.
      const boundTo = mcpServerScope(next, name, workspace) === "project" ? workspace : undefined;
      const servers = boundTo ? next.mcpOAuth?.[boundTo] ?? {} : next.mcpServerOAuth ?? {};
      const store = () => {
        if (boundTo) {
          next.mcpOAuth ??= {};
          if (Object.keys(servers).length) next.mcpOAuth[boundTo] = servers;
          else delete next.mcpOAuth[boundTo];
          if (!Object.keys(next.mcpOAuth).length) delete next.mcpOAuth;
        } else if (Object.keys(servers).length) next.mcpServerOAuth = servers;
        else delete next.mcpServerOAuth;
      };
      if (tokens === null) {
        delete servers[name];
        store();
        return;
      }
      if (!keyStorage()) throw bad("Unlock the desktop keyring to save the OAuth token.", 409);
      const tokenEndpoint = endpoint(tokens.tokenEndpoint, true);
      const clientId = field(tokens.clientId, 200);
      const expiresAt = tokens.expiresAt === undefined ? undefined : Number(tokens.expiresAt);
      if (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt < 0)) throw bad("Invalid OAuth expiry.");
      const secrets = JSON.stringify({
        accessToken: field(tokens.accessToken, 20_000),
        ...(tokens.refreshToken ? { refreshToken: field(tokens.refreshToken, 20_000) } : {}),
        ...(tokens.clientSecret ? { clientSecret: field(tokens.clientSecret, 2_000) } : {}),
      });
      servers[name] = {
        encrypted: safeStorage.encryptString(secrets).toString("base64"),
        ...(expiresAt !== undefined ? { expiresAt } : {}), tokenEndpoint, clientId,
        ...(tokens.scope ? { scope: field(tokens.scope, 2_000) } : {}),
        ...(tokens.resource ? { resource: field(tokens.resource, 2_000) } : {}),
        ...(tokens.authorizationServer ? { authorizationServer: field(tokens.authorizationServer, 2_000) } : {}),
      };
      store();
    }),
    save: (update, workspace) => persist(async (next) => {
      refreshProjectPrefs(next);
      if (update.kind === "background") {
        const { keepRunning: keep, startAtLogin: start } = update;
        if ((keep !== undefined && typeof keep !== "boolean") || (start !== undefined && typeof start !== "boolean")) {
          throw bad("Background settings must be on or off.");
        }
        const keepRunning = keep ?? next.background?.keepRunning ?? false;
        // An entry deleted elsewhere counts as switched off.
        const startAtLogin = start ?? (next.background?.startAtLogin === true && existsSync(autostartFile));
        if (start && !startAtLoginAvailable()) throw bad("Start at login needs the installed Code Penguin package.", 409);
        next.background = { keepRunning, startAtLogin };
        if (start !== undefined) {
          const before = existsSync(autostartFile);
          await setStartAtLogin(startAtLogin);
          return () => setStartAtLogin(before);
        }
      } else if (update.kind === "appearance") {
        const previous = next.appearance ?? { theme: "system", accent: DEFAULT_ACCENT, systemColor: "penguin" };
        const theme = update.theme === undefined ? previous.theme : field(update.theme);
        const accent = update.accent === undefined ? previous.accent : field(update.accent);
        const systemColor = update.systemColor === undefined ? previous.systemColor ?? "penguin" : field(update.systemColor);
        if (!isOneOf(["system", "light", "dark"], theme) || !isOneOf(["green", "blue", "purple", "orange", "rose", "lime", "coral"], accent) ||
            !isOneOf(["penguin", "slate", "ocean", "sand", "grove", "clay"], systemColor)) throw bad("Choose supported appearance settings.");
        const density = update.density ?? previous.density ?? "normal";
        if (!isOneOf(["normal", "compact"], density)) throw bad("Choose a supported density.");
        const palette = normalizePalette(update.palette ?? previous.palette);
        if (update.palette !== undefined && (!update.palette || typeof update.palette !== "object" ||
            Array.isArray(update.palette) || Object.keys(update.palette).length !== Object.keys(palette).length)) {
          throw bad("Use six-digit HEX colors for the custom palette.");
        }
        next.appearance = { theme, accent, systemColor, density, palette };
      } else if (isOneOf(PROJECT_CHANGES, update.kind)) {
        next.projects ??= [];
        if (update.kind === "projectCreate" || update.kind === "projectUpdate") {
          const project = update.project as Untrusted<Project>;
          if (!project || typeof project !== "object" || typeof project.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(project.id)) {
            throw bad("Invalid project.");
          }
          const name = field(project.name, 80);
          if (!name) throw bad("Enter a project name.");
          const index = next.projects.findIndex((item) => item.id === project.id);
          if (update.kind === "projectCreate" && index >= 0) throw bad("This project already exists.", 409);
          if (update.kind === "projectUpdate" && index < 0) throw bad("This project no longer exists.", 404);
          const requested = project.workspace ?? null;
          let projectWorkspace = next.projects[index]?.workspace ?? null;
          if (requested === null) projectWorkspace = null;
          else if (requested !== projectWorkspace) {
            try { projectWorkspace = await realpath(field(requested, 4096)); }
            catch (error) {
              if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") throw bad("Project workspace does not exist.");
              throw error;
            }
            if (!(await stat(projectWorkspace)).isDirectory()) throw bad("Project workspace must be a directory.");
          }
          const sources = update.kind === "projectCreate" ? await normalizeSources(project.sources ?? []) : next.projects[index].sources;
          const entry = { id: project.id, name, workspace: projectWorkspace, sources };
          if (index >= 0) next.projects[index] = entry;
          else next.projects.push(entry);
          if (update.kind === "projectCreate") next.activeProjectId = entry.id;
        } else if (update.kind === "projectSources") {
          const id = field(update.id, 63);
          const project = next.projects.find((item) => item.id === id);
          if (!project) throw bad("This project no longer exists.", 404);
          project.sources = await normalizeSources(update.sources);
        } else if (update.kind === "projectActivate") {
          const id = field(update.id, 63);
          if (!next.projects.some((item) => item.id === id)) throw bad("This project no longer exists.", 404);
          next.activeProjectId = id;
        } else {
          const id = field(update.id, 63);
          if (!next.projects.some((item) => item.id === id)) throw bad("This project no longer exists.", 404);
          next.projects = next.projects.filter((item) => item.id !== id);
          if (next.activeProjectId === id) next.activeProjectId = next.projects[0]?.id;
        }
      } else if (update.kind === "defaults") {
        // The approval mode is now owned by the composer preset; keep a
        // legacy value untouched when the form does not send one.
        const permission = update.permission === undefined ? next.defaults?.permission ?? "" : field(update.permission);
        const maxTurns = field(update.maxTurns);
        // Automatic continuations at the turn limit; absent keeps the saved value.
        const autoContinue = update.autoContinue === undefined ? next.defaults?.autoContinue ?? "" : field(update.autoContinue);
        const provider = field(update.provider);
        const model = field(update.model);
        if (!["", "default", "plan", "accept-edits", "bypass"].includes(permission) ||
            (maxTurns && (!/^\d+$/.test(maxTurns) || +maxTurns < 1 || +maxTurns > 500)) ||
            (autoContinue && (!/^\d+$/.test(autoContinue) || +autoContinue > 10))) {
          throw bad("Choose a supported permission mode and turn limit.");
        }
        if (provider && !prefs.providers?.some((item) => item.id === provider && item.models.includes(model))) {
          throw bad("Choose a saved provider and model.");
        }
        next.defaults = { ...next.defaults, provider, model: provider ? model : "", maxTurns, autoContinue,
          ...(update.permission === undefined ? {} : { permission }) };
      } else if (update.kind === "permissionPreset") {
        const preset = field(update.preset);
        if (!["read-only", "workspace-write", "full-access", "custom"].includes(preset)) {
          throw bad("Choose a supported permission preset.");
        }
        next.defaults = { ...next.defaults, permissionPreset: preset };
      } else if (update.kind === "desktopSandbox") {
        const sandbox = field(update.sandbox);
        if (!["", "off", "read-only", "workspace-write"].includes(sandbox)) throw bad("Choose a supported shell isolation mode.");
        next.defaults = { ...next.defaults, sandbox };
      } else if (update.kind === "notifications") {
        const { notifyApprovals, notifyFinishedRuns, approvalSound } = update;
        if (typeof notifyApprovals !== "boolean" || typeof notifyFinishedRuns !== "boolean" || typeof approvalSound !== "boolean") {
          throw bad("Choose on or off for each desktop notification.");
        }
        next.defaults = { ...next.defaults, notifyApprovals, notifyFinishedRuns, approvalSound };
      } else if (update.kind === "composer") {
        if (!isOneOf(["true", "false"], update.enterToSend)) throw bad("Choose a send shortcut.");
        const patch: StoredPreferences["defaults"] = { enterToSend: update.enterToSend === "true" };
        if (update.duringRunMode !== undefined) {
          if (!isOneOf(["queue", "steer"], update.duringRunMode)) throw bad("Choose queue or steer mode.");
          patch.duringRunMode = update.duringRunMode;
        }
        if (update.queueAfterRun !== undefined) {
          if (!isOneOf(["true", "false", true, false], update.queueAfterRun)) {
            throw bad("Invalid after-run queue setting.");
          }
          patch.queueAfterRun = update.queueAfterRun === true || update.queueAfterRun === "true";
        }
        next.defaults = { ...next.defaults, ...patch };
      } else if (update.kind === "providerFallbacks") {
        if (!Array.isArray(update.fallbacks) || update.fallbacks.length > 10) throw bad("Choose up to 10 fallback models.");
        const seen = new Set<string>();
        const fallbacks = update.fallbacks.map((target: Untrusted<{ provider: string; model: string }>) => {
          const provider = field(target?.provider, 63);
          const model = field(target?.model, 200);
          const key = JSON.stringify([provider, model]);
          if (seen.has(key) || !prefs.providers?.some((item) => item.id === provider && item.models.includes(model))) {
            throw bad("Choose a different saved model for each fallback.");
          }
          seen.add(key);
          return { provider, model };
        });
        next.defaults = { ...next.defaults, fallbacks };
      } else if (update.kind === "utilityModel") {
        const provider = field(update.provider ?? "", 63);
        const model = field(update.model ?? "", 200);
        if (!provider) {
          if (next.defaults) {
            const { utilityModel: _removed, ...rest } = next.defaults;
            next.defaults = rest;
          }
        } else {
          if (!prefs.providers?.some((item) => item.id === provider && item.models.includes(model))) {
            throw bad("Choose a saved provider and model.");
          }
          if (update.autoTitle !== undefined && typeof update.autoTitle !== "boolean") {
            throw bad("Choose on or off for automatic chat titles.");
          }
          if (update.handoffSummary !== undefined && typeof update.handoffSummary !== "boolean") {
            throw bad("Choose on or off for runtime handoff summaries.");
          }
          next.defaults = { ...next.defaults, utilityModel: {
            provider, model, autoTitle: update.autoTitle !== false, handoffSummary: update.handoffSummary !== false,
          } };
        }
      } else if (isOneOf(["provider", "removeProvider", "providerModelList", "providerModelSettings"], update.kind)) {
        const id = field(update.id, 63);
        if (!/^profile-[a-z0-9-]+$/.test(id)) throw bad("Invalid provider ID.");
        const list = next.providers ?? [];
        const index = list.findIndex((item) => item.id === id);
        if (update.kind === "removeProvider") {
          if (index >= 0) list.splice(index, 1);
        } else if (update.kind === "providerModelList") {
          if (index < 0 || !Array.isArray(update.models) || update.models.some((name: unknown) => !field(name, 200))) {
            throw bad("Choose a saved provider and valid model list.");
          }
          // The server read both from the provider (refreshProviderModelList in providers.ts).
          list[index] = { ...list[index], models: update.models,
            modelPreferences: update.modelPreferences as (typeof list)[number]["modelPreferences"] };
        } else if (update.kind === "providerModelSettings") {
          if (index < 0) throw bad("Choose a saved provider.");
          const secret = update.name ? await preferences.key(id) : undefined;
          list[index] = { ...list[index], modelPreferences: updateModelPreferences(list[index], update, secret) };
        } else {
          const entry = updateProviderProfile(update, list[index], {
            encrypt(apiKey) {
              if (!keyStorage()) throw bad("Unlock a system keyring to save an API key.", 409);
              return safeStorage.encryptString(apiKey).toString("base64");
            },
            decrypt(encrypted) {
              if (!keyStorage()) throw bad("Unlock the desktop keyring to edit this provider.", 409);
              try { return safeStorage.decryptString(Buffer.from(encrypted, "base64")); }
              catch { throw new Error("Could not read the saved API key."); }
            },
          });
          if (index >= 0) list[index] = entry;
          else list.push(entry);
        }
        next.providers = list;
        cleanProviderSelections(next.defaults, list);
      } else if (isOneOf(["mcp", "removeMcp", "toggleMcp"], update.kind)) {
        const name = field(update.name, 63);
        if (!identifier.test(name) || ["constructor", "prototype"].includes(name)) throw bad("Use letters, numbers, underscores or hyphens for the server name.");
        // New servers are user-level; a legacy workspace-bound entry is edited in place.
        const projectScoped = mcpServerScope(next, name, workspace) === "project";
        const servers = (projectScoped ? next.mcp?.[workspace] : undefined) ?? (next.mcpServers ??= {});
        if (update.kind === "removeMcp") {
          delete servers[name];
          if (projectScoped && !Object.keys(servers).length) delete next.mcp?.[workspace];
          if (next.mcp && !Object.keys(next.mcp).length) delete next.mcp;
        }
        else if (update.kind === "toggleMcp") {
          if (!Object.hasOwn(servers, name)) throw bad("This server is managed by the harness configuration.", 409);
          servers[name].disabled = !servers[name].disabled;
        } else {
          const transport = field(update.transport);
          if (!["http", "stdio"].includes(transport)) throw bad("Choose a transport.");
          const command = transport === "stdio" ? field(update.command) : undefined;
          if (transport === "stdio" && !command) throw bad("Enter the server executable.");
          const args = transport === "stdio" ? field(update.args, 8000).split("\n").filter(Boolean) : undefined;
          const url = transport === "http" ? endpoint(update.url, true) : undefined;
          const serverConfig: StoredMcpServer = transport === "http"
            ? { transport, url, disabled: update.disabled === true }
            // A global stdio server starts in the workspace of the run that uses it.
            : { transport, command, args, ...(projectScoped ? { cwd: workspace } : servers[name]?.cwd ? { cwd: servers[name].cwd } : {}),
              disabled: update.disabled === true };
          if (transport === "http") {
            const oauthProvided = Object.hasOwn(update, "oauthClientId") || Object.hasOwn(update, "oauthScopes");
            const clientId = field(update.oauthClientId ?? "", 200);
            const scopeInput = field(update.oauthScopes ?? "", 4000);
            const scopes = [...new Set(scopeInput.split(/\s+/).filter(Boolean))];
            if (scopes.length > 32 || scopes.some((scope) => scope.length > 200)) {
              throw bad("Use up to 32 OAuth scopes, each no longer than 200 characters.");
            }
            const oauth = oauthProvided
              ? { ...(clientId ? { clientId } : {}), ...(scopes.length ? { scopes } : {}) }
              : servers[name]?.oauth;
            if (oauth && Object.keys(oauth).length) serverConfig.oauth = oauth;
          }
          const catalogId = update.catalogId === undefined ? servers[name]?.catalogId : field(update.catalogId, 63);
          if (catalogId && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(String(catalogId))) throw bad("Choose a valid MCP catalog ID.");
          if (catalogId) serverConfig.catalogId = catalogId;
          // An update without the field keeps the limit; an empty one goes back to the default.
          if (update.timeoutMs === undefined) {
            if (isMcpCallLimit(servers[name]?.timeoutMs)) serverConfig.timeoutMs = servers[name].timeoutMs;
          } else if (update.timeoutMs !== "") {
            if (!isMcpCallLimit(update.timeoutMs)) throw bad("Set the tool call limit between 1 second and 1 hour.");
            serverConfig.timeoutMs = update.timeoutMs;
          }
          // Shared ACP runtimes: an explicit `shareWithRuntimes` list wins; otherwise the
          // per-runtime checkboxes, keeping earlier choices the legacy form did not show.
          const shareable = ["antigravity", "opencode", "muse"];
          const sharedBefore = servers[name]?.shareWithRuntimes;
          const sameEndpoint = transport === "stdio"
            ? servers[name]?.transport === "stdio" && servers[name]?.command === command
            : servers[name]?.url === url;
          const keepShare = (id: string) => sameEndpoint && (Array.isArray(sharedBefore)
            ? sharedBefore.includes(id) : typeof sharedBefore === "string" && sharedBefore.split(",").some((item) => item.trim() === id));
          const requested = update.shareWithRuntimes !== undefined
            ? (Array.isArray(update.shareWithRuntimes) ? update.shareWithRuntimes : String(update.shareWithRuntimes).split(","))
              .map((item) => String(item).trim()).filter(Boolean)
            : [
              ...(update.shareWithAntigravity === "on" ? ["antigravity"] : []),
              ...(update.shareWithOpenCode === "on" || (update.shareWithOpenCode === undefined && keepShare("opencode")) ? ["opencode"] : []),
              ...(keepShare("muse") ? ["muse"] : []),
            ];
          if (requested.some((item) => !shareable.includes(item))) throw bad("Choose Antigravity, OpenCode or Muse Code to share this server with.");
          const shareWith = shareable.filter((item) => requested.includes(item));
          if (shareWith.length) {
            if (isReservedOrchestratorName(name)) {
              throw bad("This server name is reserved and cannot be shared with another runtime.");
            }
            // Remote servers must use HTTPS; local (stdio) servers are reached
            // through the desktop's per-run loopback proxy (src/desktop/stdio-mcp-proxy.ts).
            const shareableLocal = transport === "stdio" && Boolean(command?.trim());
            if (!shareableLocal && (url === undefined || new URL(url).protocol !== "https:")) {
              throw bad(shareWith.length === 1 && shareWith[0] === "antigravity"
                ? "Sharing with Antigravity requires an HTTPS MCP endpoint or a local MCP server."
                : "Sharing with another runtime requires an HTTPS MCP endpoint or a local MCP server.");
            }
            if (shareWith.includes("antigravity")) serverConfig.shareWithAntigravity = true;
            serverConfig.shareWithRuntimes = shareWith;
          }
          const authType = transport === "http" ? field(update.authType) : "";
          const authHeaderName = authType === "header" ? field(update.authHeaderName, 100) : "";
          const authEnv = transport === "stdio" ? field(update.authEnv, 100) : "";
          const authToken = field(update.authToken ?? "", 4000);
          if (authType && !["bearer", "basic", "api-key", "header"].includes(authType)) throw bad("Choose Bearer, Basic, API key or custom header authentication.");
          if (authType === "header" && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(authHeaderName)) throw bad("Enter a valid authentication header name.");
          if (authEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(authEnv)) throw bad("Enter a valid environment variable name.");
          if (authType === "basic" && authToken && !/^[^:\r\n]+:[^\r\n]+$/.test(authToken)) {
            throw bad("Enter the Basic credential in username:password format.");
          }
          if ((authType || authEnv) && authToken) {
            if (!keyStorage()) throw bad("Unlock a system keyring to save an MCP credential.", 409);
            serverConfig.authToken = safeStorage.encryptString(authToken).toString("base64");
          } else if (authType || authEnv) {
            const previous = servers[name];
            const sameEndpoint = transport === "http"
              ? previous?.url === url && previous?.authType === authType && previous?.authHeaderName === (authHeaderName || undefined)
              : previous?.command === command && JSON.stringify(previous?.args ?? []) === JSON.stringify(args ?? []) && previous?.authEnv === authEnv;
            if (!previous?.authToken || previous.transport !== transport || !sameEndpoint) {
              throw bad("Enter a credential for this server and authentication method.");
            }
            serverConfig.authToken = previous.authToken;
          } else if (authToken) throw bad("Choose an authentication method for this credential.");
          if (authType) {
            serverConfig.authType = authType;
            if (authType === "header") serverConfig.authHeaderName = authHeaderName;
          }
          if (authEnv) serverConfig.authEnv = authEnv;
          servers[name] = serverConfig;
        }
      } else if (isOneOf(["skill", "removeSkill", "toggleSkill"], update.kind)) {
        const id = field(update.id, 63);
        if (!/^[a-z0-9-]+$/.test(id)) throw bad("Skill ID must be lowercase letters, numbers, and hyphens only.");
        // The profile holds only the user's own skills; configured and built-in ones stay where they are.
        next.skills ??= [];
        const skills = next.skills;
        const index = skills.findIndex((item) => item.id === id);
        if (update.kind === "removeSkill") {
          if (index >= 0) skills.splice(index, 1);
          if (!skills.length) delete next.skills;
        } else if (update.kind === "toggleSkill") {
          if (index >= 0) skills[index].enabled = skills[index].enabled === false;
        } else {
          const name = field(update.name, 80);
          const description = field(update.description, 500);
          const instructions = field(update.instructions, 10000);
          if (!name || !instructions) throw bad("Enter a skill name and instructions.");
          const tags = Array.isArray(update.tags) ? update.tags.map((t: unknown) => field(t, 50)).filter(Boolean) :
            field(update.tags, 500).split(",").map((t) => t.trim()).filter(Boolean);
          const enabled = update.enabled === "on" || update.enabled === "true";
          const entry = { id, name, description, instructions, tags, enabled };
          if (index >= 0) skills[index] = entry;
          else skills.push(entry);
        }
      } else if (isOneOf(["hook", "removeHook"], update.kind)) {
        next.hooks = updateGlobalHooks(next.hooks, update);
        if (!next.hooks.length) delete next.hooks;
      } else throw bad("Unknown settings change.");
      if (isOneOf(PROJECT_CHANGES, update.kind)) {
        // The project as saved above; a deleted one is gone from `next`.
        const entryId = update.kind === "projectCreate" || update.kind === "projectUpdate"
          ? (update.project as Untrusted<Project>)?.id : update.id;
        const entry = next.projects.find((item) => item.id === entryId);
        const shared = await updateProjectRegistry(penguinHome, (current) => {
          if (update.kind === "projectCreate") {
            if (!entry || current.projects.some((item) => item.id === entry.id)) throw bad("This project already exists.", 409);
            current.projects.push(entry);
            current.activeProjectId = entry.id;
          } else if (update.kind === "projectUpdate") {
            const index = current.projects.findIndex((item) => item.id === entryId);
            if (index < 0 || !entry) throw bad("This project no longer exists.", 404);
            current.projects[index] = entry;
          } else if (update.kind === "projectSources") {
            const project = current.projects.find((item) => item.id === entryId);
            if (!project || !entry) throw bad("This project no longer exists.", 404);
            project.sources = entry.sources;
          } else if (update.kind === "projectActivate") {
            const id = field(update.id, 63);
            if (!current.projects.some((item) => item.id === id)) throw bad("This project no longer exists.", 404);
            current.activeProjectId = id;
          } else {
            const id = field(update.id, 63);
            if (!current.projects.some((item) => item.id === id)) throw bad("This project no longer exists.", 404);
            current.projects = current.projects.filter((item) => item.id !== id);
            if (current.activeProjectId === id) current.activeProjectId = current.projects[0]?.id;
          }
        });
        next.projects = shared.registry.projects;
        next.activeProjectId = shared.registry.activeProjectId;
      }
    }),
  };
  return { getPrefs: () => prefs, damaged, persist, refreshProjectPrefs, projectIdForWorkspace, projectsConfigured, preferences };
}
