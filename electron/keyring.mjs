// Desktop preferences for the Electron main process (see electron.mjs): the
// profile file with its migrations, the shared project list, and the settings
// API given to the desktop server. API keys, MCP auth tokens and OAuth tokens
// are encrypted with the system keyring (safeStorage).
import { app, safeStorage } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  cleanProviderSelections, desktopMcpServers, grantMcpServers, isReservedOrchestratorName, mcpServerScope, migrateMcpPreferences,
  migrateProviderPreferences, migrateSkillActivation, migrateSkillPreferences, normalizePalette, RequestError, storedMcpOAuth, updateGlobalHooks,
  updateModelPreferences, updateProviderProfile,
} from "../dist/desktop/server.mjs";
import { importDesktopProjects, projectNameForWorkspace, updateProjectRegistry } from "../dist/penguin.mjs";

/**
 * Load and migrate the saved preferences. `getPrefs` always returns the current
 * object: every save replaces it, so callers must not keep a reference.
 */
export async function createPreferencesStore({ penguinHome, autostartFile, startAtLoginAvailable, setStartAtLogin, isTrayVisible }) {
  const store = join(app.getPath("userData"), "preferences.json");
  let prefs;
  try { prefs = JSON.parse(await readFile(store, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    prefs = {};
  }
  let projectsConfigured = Array.isArray(prefs.projects);
  const projectIdForWorkspace = (workspace) => `workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 20)}`;
  prefs.projects = (prefs.projects ?? []).map((project) => {
    const workspace = project.workspace ?? project.path ?? null;
    return {
      id: project.id ?? (workspace ? projectIdForWorkspace(workspace) : randomUUID()),
      name: project.name ?? projectNameForWorkspace(workspace ?? ""),
      workspace,
      sources: project.sources ?? [],
    };
  });
  const sharedProjects = await importDesktopProjects(penguinHome, prefs.projects, prefs.activeProjectId);
  prefs.projects = sharedProjects.projects;
  prefs.activeProjectId = sharedProjects.activeProjectId;
  projectsConfigured ||= sharedProjects.projects.length > 0;

  function refreshProjectPrefs() {
    let shared;
    try {
      shared = JSON.parse(readFileSync(join(penguinHome, "projects.json"), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return;
      if (!(error instanceof SyntaxError)) throw error;
    }
    // Every request reads this file, so a damaged one keeps the last valid list.
    // The parser's message quotes the file and must not be logged.
    if (!shared || typeof shared !== "object" || Array.isArray(shared)) {
      console.warn("Ignoring projects.json: it is not a valid JSON object. Keeping the last project list.");
      return;
    }
    if (Array.isArray(shared.projects)) prefs.projects = shared.projects;
    prefs.activeProjectId = shared.activeProjectId;
  }

  async function persist(value) {
    await mkdir(app.getPath("userData"), { recursive: true, mode: 0o700 });
    const temp = store + ".tmp";
    await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await rename(temp, store);
    prefs = value;
  }
  if (migrateProviderPreferences(prefs)) await persist(prefs);
  {
    // MCP servers are user-level: move workspace-bound entries to the profile.
    // Grants first, so a failed write only repeats an idempotent migration.
    const migrated = structuredClone(prefs);
    const result = migrateMcpPreferences(migrated);
    if (result.changed) {
      await grantMcpServers(penguinHome, result.grants);
      await persist(migrated);
    }
  }
  {
    // Desktop skills no longer replace the configured list, and activation
    // is global. Record disabled and removed skills first, so a failed write
    // only repeats an idempotent migration.
    const migrated = structuredClone(prefs);
    const result = migrateSkillPreferences(migrated);
    if (result.changed) {
      await migrateSkillActivation(penguinHome, result.disabled);
      await persist(migrated);
    }
  }
  const keyStorage = () => safeStorage.isEncryptionAvailable() &&
    !["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend());
  const bad = (message, status = 400) => new RequestError(status, message);
  const identifier = /^[a-z0-9][a-z0-9_-]{0,62}$/i;
  const field = (value, limit = 1000) => {
    if (typeof value !== "string" || value.length > limit) throw bad("A setting is missing or too long.");
    return value.trim();
  };
  function endpoint(value, required = false) {
    const text = field(value);
    if (!text && !required) return "";
    let parsed;
    try { parsed = new URL(text); }
    catch { throw bad("Enter an HTTP or HTTPS address without credentials, a query or a fragment."); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw bad("Enter an HTTP or HTTPS address without credentials, a query or a fragment.");
    }
    return text;
  }
  async function normalizeSources(value) {
    if (!Array.isArray(value) || value.length > 64) throw bad("Choose up to 64 sources.");
    const sources = [];
    const paths = new Set();
    for (const raw of value) {
      if (!raw || typeof raw !== "object" || typeof raw.path !== "string" || !raw.path.startsWith("/")) {
        throw bad("Each source needs an absolute file or folder path.");
      }
      let sourcePath;
      let info;
      try {
        sourcePath = await realpath(raw.path);
        info = await stat(sourcePath);
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw bad("Source path does not exist.");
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

  const preferences = {
    get(workspace = prefs.workspace) {
      refreshProjectPrefs();
      return {
        providers: (prefs.providers ?? []).map(({ encrypted, ...item }) => ({ ...item, hasKey: Boolean(encrypted) })),
        defaults: prefs.defaults,
        appearance: {
          theme: prefs.appearance?.theme ?? "system",
          accent: prefs.appearance?.accent ?? "green",
          systemColor: prefs.appearance?.systemColor ?? "penguin",
          density: prefs.appearance?.density === "compact" ? "compact" : "normal",
          palette: normalizePalette(prefs.appearance?.palette),
        },
        background: { keepRunning: prefs.background?.keepRunning === true, startAtLogin: prefs.background?.startAtLogin === true && existsSync(autostartFile),
          startAtLoginAvailable: startAtLoginAvailable(), trayAvailable: isTrayVisible() },
        ...(() => {
          const { servers, scopes } = desktopMcpServers(prefs, workspace);
          return Object.keys(servers).length ? { mcp: servers, mcpScopes: scopes } : {};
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
      const server = scope === "project" ? prefs.mcp[workspace][serverName] : scope ? prefs.mcpServers[serverName] : undefined;
      if (!server?.authToken) return undefined;
      if (!keyStorage()) throw bad("Unlock the desktop keyring to use the saved MCP auth token.", 409);
      return safeStorage.decryptString(Buffer.from(server.authToken, "base64"));
    },
    async mcpOAuth(serverName, workspace = prefs.workspace) {
      // Credentials follow the server's definition: the user profile for global servers.
      const saved = storedMcpOAuth(prefs, serverName, workspace);
      if (!saved?.encrypted) return undefined;
      if (!keyStorage()) throw bad("Unlock the desktop keyring to use the saved OAuth token.", 409);
      let secrets;
      try { secrets = JSON.parse(safeStorage.decryptString(Buffer.from(saved.encrypted, "base64"))); }
      catch { throw new Error("Could not read the saved OAuth token."); }
      return { ...saved, ...secrets };
    },
    async saveMcpOAuth(serverName, tokens, workspace = prefs.workspace) {
      const name = field(serverName, 63);
      const next = structuredClone(prefs);
      // Legacy workspace-bound servers keep their credential there; all others are user-level.
      const projectScoped = mcpServerScope(next, name, workspace) === "project";
      const servers = projectScoped ? next.mcpOAuth?.[workspace] ?? {} : next.mcpServerOAuth ?? {};
      const store = () => {
        if (projectScoped) {
          next.mcpOAuth ??= {};
          if (Object.keys(servers).length) next.mcpOAuth[workspace] = servers;
          else delete next.mcpOAuth[workspace];
          if (!Object.keys(next.mcpOAuth).length) delete next.mcpOAuth;
        } else if (Object.keys(servers).length) next.mcpServerOAuth = servers;
        else delete next.mcpServerOAuth;
      };
      if (tokens === null) {
        delete servers[name];
        store();
        await persist(next);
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
      await persist(next);
    },
    async save(update, workspace) {
      refreshProjectPrefs();
      const next = structuredClone(prefs);
      if (update.kind === "background") {
        for (const key of ["keepRunning", "startAtLogin"]) {
          if (update[key] !== undefined && typeof update[key] !== "boolean") throw bad("Background settings must be on or off.");
        }
        const keepRunning = update.keepRunning ?? next.background?.keepRunning ?? false;
        // An entry deleted elsewhere counts as switched off.
        const startAtLogin = update.startAtLogin ?? (next.background?.startAtLogin === true && existsSync(autostartFile));
        if (update.startAtLogin && !startAtLoginAvailable()) throw bad("Start at login needs the installed Code Penguin package.", 409);
        next.background = { keepRunning, startAtLogin };
        if (update.startAtLogin !== undefined) {
          const before = existsSync(autostartFile);
          await setStartAtLogin(startAtLogin);
          try { await persist(next); }
          catch (error) { await setStartAtLogin(before).catch(() => undefined); throw error; }
          return;
        }
      } else if (update.kind === "appearance") {
        const previous = next.appearance ?? { theme: "system", accent: "green", systemColor: "penguin" };
        const theme = update.theme === undefined ? previous.theme : field(update.theme);
        const accent = update.accent === undefined ? previous.accent : field(update.accent);
        const systemColor = update.systemColor === undefined ? previous.systemColor ?? "penguin" : field(update.systemColor);
        if (!["system", "light", "dark"].includes(theme) || !["green", "blue", "purple", "orange", "rose", "lime", "coral"].includes(accent) ||
            !["penguin", "slate", "ocean", "sand", "grove", "clay"].includes(systemColor)) throw bad("Choose supported appearance settings.");
        const density = update.density ?? previous.density ?? "normal";
        if (!["normal", "compact"].includes(density)) throw bad("Choose a supported density.");
        const palette = normalizePalette(update.palette ?? previous.palette);
        if (update.palette !== undefined && (!update.palette || typeof update.palette !== "object" ||
            Array.isArray(update.palette) || Object.keys(update.palette).length !== Object.keys(palette).length)) {
          throw bad("Use six-digit HEX colors for the custom palette.");
        }
        next.appearance = { theme, accent, systemColor, density, palette };
      } else if (["projectCreate", "projectUpdate", "projectDelete", "projectSources", "projectActivate"].includes(update.kind)) {
        next.projects ??= [];
        if (update.kind === "projectCreate" || update.kind === "projectUpdate") {
          const project = update.project;
          if (!project || typeof project !== "object" || typeof project.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(project.id)) {
            throw bad("Invalid project.");
          }
          const name = field(project.name, 80);
          if (!name) throw bad("Enter a project name.");
          const index = next.projects.findIndex((item) => item.id === project.id);
          if (update.kind === "projectCreate" && index >= 0) throw bad("This project already exists.", 409);
          if (update.kind === "projectUpdate" && index < 0) throw bad("This project no longer exists.", 404);
          let projectWorkspace = project.workspace ?? null;
          if (projectWorkspace !== null && next.projects[index]?.workspace !== projectWorkspace) {
            try { projectWorkspace = await realpath(field(projectWorkspace, 4096)); }
            catch (error) {
              if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw bad("Project workspace does not exist.");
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
        if (![notifyApprovals, notifyFinishedRuns, approvalSound].every((value) => typeof value === "boolean")) {
          throw bad("Choose on or off for each desktop notification.");
        }
        next.defaults = { ...next.defaults, notifyApprovals, notifyFinishedRuns, approvalSound };
      } else if (update.kind === "composer") {
        if (!["true", "false"].includes(update.enterToSend)) throw bad("Choose a send shortcut.");
        const patch = { enterToSend: update.enterToSend === "true" };
        if (update.duringRunMode !== undefined) {
          if (!["queue", "steer"].includes(update.duringRunMode)) throw bad("Choose queue or steer mode.");
          patch.duringRunMode = update.duringRunMode;
        }
        if (update.queueAfterRun !== undefined) {
          if (!["true", "false", true, false].includes(update.queueAfterRun)) {
            throw bad("Invalid after-run queue setting.");
          }
          patch.queueAfterRun = update.queueAfterRun === true || update.queueAfterRun === "true";
        }
        next.defaults = { ...next.defaults, ...patch };
      } else if (update.kind === "providerFallbacks") {
        if (!Array.isArray(update.fallbacks) || update.fallbacks.length > 10) throw bad("Choose up to 10 fallback models.");
        const seen = new Set();
        const fallbacks = update.fallbacks.map((target) => {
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
      } else if (["provider", "removeProvider", "providerModelList", "providerModelSettings"].includes(update.kind)) {
        const id = field(update.id, 63);
        if (!/^profile-[a-z0-9-]+$/.test(id)) throw bad("Invalid provider ID.");
        const list = next.providers ?? [];
        const index = list.findIndex((item) => item.id === id);
        if (update.kind === "removeProvider") {
          if (index >= 0) list.splice(index, 1);
        } else if (update.kind === "providerModelList") {
          if (index < 0 || !Array.isArray(update.models) || update.models.some((name) => !field(name, 200))) {
            throw bad("Choose a saved provider and valid model list.");
          }
          list[index] = { ...list[index], models: update.models, modelPreferences: update.modelPreferences };
        } else if (update.kind === "providerModelSettings") {
          if (index < 0) throw bad("Choose a saved provider.");
          const secret = update.name ? await this.key(id) : undefined;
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
      } else if (["mcp", "removeMcp", "toggleMcp"].includes(update.kind)) {
        const name = field(update.name, 63);
        if (!identifier.test(name) || ["constructor", "prototype"].includes(name)) throw bad("Use letters, numbers, underscores or hyphens for the server name.");
        // New servers are user-level; a legacy workspace-bound entry is edited in place.
        const projectScoped = mcpServerScope(next, name, workspace) === "project";
        const servers = projectScoped ? next.mcp[workspace] : (next.mcpServers ??= {});
        if (update.kind === "removeMcp") {
          delete servers[name];
          if (projectScoped && !Object.keys(servers).length) delete next.mcp[workspace];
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
          const serverConfig = transport === "http"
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
          if (catalogId && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(catalogId)) throw bad("Choose a valid MCP catalog ID.");
          if (catalogId) serverConfig.catalogId = catalogId;
          // Shared ACP runtimes: an explicit `shareWithRuntimes` list wins; otherwise the
          // per-runtime checkboxes, keeping an earlier OpenCode choice the form did not show.
          const shareable = ["antigravity", "opencode"];
          const requested = update.shareWithRuntimes !== undefined
            ? (Array.isArray(update.shareWithRuntimes) ? update.shareWithRuntimes : String(update.shareWithRuntimes).split(","))
              .map((item) => String(item).trim()).filter(Boolean)
            : [
              ...(update.shareWithAntigravity === "on" ? ["antigravity"] : []),
              ...(update.shareWithOpenCode === "on" || (update.shareWithOpenCode === undefined &&
                servers[name]?.shareWithRuntimes?.includes?.("opencode") && (transport === "stdio"
                  ? servers[name]?.transport === "stdio" && servers[name]?.command === command
                  : servers[name]?.url === url)) ? ["opencode"] : []),
            ];
          if (requested.some((item) => !shareable.includes(item))) throw bad("Choose Antigravity or OpenCode to share this server with.");
          const shareWith = shareable.filter((item) => requested.includes(item));
          if (shareWith.length) {
            if (isReservedOrchestratorName(name)) {
              throw bad("This server name is reserved and cannot be shared with another runtime.");
            }
            // Remote servers must use HTTPS; local (stdio) servers are reached
            // through the desktop's per-run loopback proxy (src/desktop/stdio-mcp-proxy.ts).
            const shareableLocal = transport === "stdio" && Boolean(command?.trim());
            if (!shareableLocal && (transport !== "http" || new URL(url).protocol !== "https:")) {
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
      } else if (["skill", "removeSkill", "toggleSkill"].includes(update.kind)) {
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
          const tags = Array.isArray(update.tags) ? update.tags.map((t) => field(t, 50)).filter(Boolean) :
            field(update.tags, 500).split(",").map((t) => t.trim()).filter(Boolean);
          const enabled = update.enabled === "on" || update.enabled === "true";
          const entry = { id, name, description, instructions, tags, enabled };
          if (index >= 0) skills[index] = entry;
          else skills.push(entry);
        }
      } else if (["hook", "removeHook"].includes(update.kind)) {
        next.hooks = updateGlobalHooks(next.hooks, update);
        if (!next.hooks.length) delete next.hooks;
      } else throw bad("Unknown settings change.");
      if (["projectCreate", "projectUpdate", "projectDelete", "projectSources", "projectActivate"].includes(update.kind)) {
        const shared = await updateProjectRegistry(penguinHome, (current) => {
          if (update.kind === "projectCreate") {
            const entry = next.projects.find((item) => item.id === update.project.id);
            if (!entry || current.projects.some((item) => item.id === entry.id)) throw bad("This project already exists.", 409);
            current.projects.push(entry);
            current.activeProjectId = entry.id;
          } else if (update.kind === "projectUpdate") {
            const index = current.projects.findIndex((item) => item.id === update.project.id);
            if (index < 0) throw bad("This project no longer exists.", 404);
            current.projects[index] = next.projects.find((item) => item.id === update.project.id);
          } else if (update.kind === "projectSources") {
            const project = current.projects.find((item) => item.id === update.id);
            if (!project) throw bad("This project no longer exists.", 404);
            project.sources = next.projects.find((item) => item.id === update.id).sources;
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
      await persist(next);
    },
  };
  return { getPrefs: () => prefs, persist, refreshProjectPrefs, projectIdForWorkspace, projectsConfigured, preferences };
}
