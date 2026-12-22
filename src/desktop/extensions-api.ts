// PENGUIN: Extension routes: MCP sign-in and catalog, skill import, capabilities and plugins.
//
//   GET    /api/mcp/oauth/status            sign-in state of an HTTP MCP server
//   POST   /api/mcp/oauth/start             start a browser or device sign-in
//   DELETE /api/mcp/oauth                   forget a server's tokens
//   GET    /api/mcp/catalog                 the built-in MCP catalog
//   POST   /api/skills/import               preview or import a SKILL.md
//   GET    /api/capabilities                capabilities of a runtime; PATCH switches one
//   GET    /api/plugins                     built-in tools, MCP servers, skills, helpers and plugins
//   GET    /api/plugins/(icon|catalog|claude-local|claude-local/icon)
//   POST   /api/plugins/marketplace/inspect
//   POST   /api/plugins/install
//   GET    /api/plugins/:id                 also PATCH and DELETE; PUT /api/plugins/:id/permissions
//
// The server calls each handler at its own place in the route order. The OAuth redirect pages
// (/oauth/callback, /oauth/device) stay in server.ts: they run before the token check.
import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { DEFAULT_SUBAGENTS } from "../cli.js";
import type { PenguinConfig } from "../config/index.js";
import { mcpCatalog } from "../mcp/catalog.js";
import { authorizationUrl, clientRequiredMessage, createPkce, createState, discoverOAuth, probeMcpAuthorization, registerOAuthClient,
  startDeviceAuthorization, usesDeviceFlow, validAccessToken, type OAuthClient, type OAuthMetadata, type OAuthTokens } from "../mcp/oauth.js";
import { pluginCatalog } from "../plugins/catalog.js";
import { ICON_RESPONSE_HEADERS, readPluginIcon } from "../plugins/icon.js";
import { pluginIconUrl, PluginRegistryError, type InstalledPlugin, type PluginRegistry } from "../plugins/index.js";
import { discoverClaudeInstalledPlugins, findClaudeInstalledPlugin, inspectPluginSource, installClaudeInstalledPlugin,
  installPluginFromSource, type CloneImpl } from "../plugins/installer.js";
import { parseSkillMarkdown } from "../plugins/markdown.js";
import type { AgentRuntime } from "../runtime/agent.js";
import type { Capability, CapabilityStore, ResolvedCapability } from "../runtime/capabilities.js";
import { runtimeFor } from "../runtime/registry.js";
import type { Session } from "../sessions/index.js";
import { setSkillActivation } from "../skills/activation.js";
import { TOOL_REGISTRY } from "../tools/index.js";
import { hookSummary } from "./hooks-api.js";
import { bodyOf, HOST_CALL_LIMITS, json, withDeadline } from "./http-core.js";
import { RequestError } from "./request.js";
import type { DesktopPreferences } from "./server.js";

const MAX_MARKETPLACE_INSPECTS = 2;

/** A browser sign-in to an MCP server, waiting for /oauth/callback. */
export interface PendingOAuth {
  name: string;
  workspace: string;
  verifier: string;
  client: OAuthClient;
  metadata: OAuthMetadata;
  redirectUri: string;
  resource: string;
  scope?: string;
  expires: number;
}

/** A device sign-in to an MCP server, polled while the app asks for its status. */
export interface PendingDevice {
  name: string;
  workspace: string;
  clientId: string;
  metadata: OAuthMetadata;
  resource: string;
  scope?: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  intervalMs: number;
  nextPoll: number;
  expires: number;
}

export interface ExtensionRouteContext {
  settings: {
    openExternal?: (url: string) => Promise<void>;
    pluginInstaller?: { cloneImpl?: CloneImpl; claudeHome?: string };
    preferences?: {
      save(update: Record<string, unknown>, workspace: string, config?: PenguinConfig): Promise<void>;
      mcpOAuth?(serverName: string, workspace?: string): Promise<OAuthTokens | undefined>;
      saveMcpOAuth?(serverName: string, tokens: OAuthTokens | null, workspace?: string): Promise<void>;
    };
  };
  host: string;
  penguinHome: string;
  activeWorkspace: string;
  activePrefs: DesktopPreferences;
  selectedProjectId?: string;
  pluginRegistry: PluginRegistry;
  /** Plugins loaded by each active run. Their files must stay on disk until it ends. */
  runPlugins: ReadonlyMap<string, ReadonlySet<string>>;
  oauthPending: Map<string, PendingOAuth>;
  devicePending: Map<string, PendingDevice>;
  /** The window's flag for short exclusive operations. Reads and writes reach the server's own flag. */
  deleting: boolean;
  /** Plugin inspections running in this window. */
  activeMarketplaceInspects: number;
  /** Throws 409 `busy` while an exclusive operation runs. */
  operationGuard(): void;
  nextRun(): { appliesFrom: "next_run"; activeRuns: number };
  dropOAuthFlows(name: string, targetWorkspace: string): void;
  pollDevice(name: string, targetWorkspace: string): Promise<void>;
  matchesResource(tokens: OAuthTokens, url?: string): boolean;
  oauthCredential(serverName: string, targetWorkspace: string, url?: string): Promise<string | undefined>;
  sessionById(id: string): Promise<Session>;
  chatContext(requestedProject: unknown, session?: Session): { runWorkspace: string; runPrefs: DesktopPreferences };
  chatConfig(runWorkspace: string, runPrefs: DesktopPreferences): Promise<PenguinConfig>;
  inventoryFor(config: PenguinConfig, plugins: InstalledPlugin[], cwd: string, preferences: DesktopPreferences): Promise<{
    entries: Capability[];
    resolve(runtime: AgentRuntime): Promise<ResolvedCapability[]>;
    store(runtime: AgentRuntime): CapabilityStore;
    isGlobalSkill(id: string): boolean;
  }>;
  skillCatalogFor(projectId: string | null): Promise<{ skills: readonly { id: string }[] }>;
  noteRevision(content: string): string;
}

export function slug(value: string, fallback = "imported-skill"): string {
  const result = value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 63).replace(/-+$/g, "");
  return result || fallback;
}

async function importedSkill(input: unknown) {
  if (typeof input !== "string" || !path.isAbsolute(input) || input.length > 4096) {
    throw new RequestError(400, "Choose an absolute SKILL.md path or skill directory.");
  }
  let resolved: string;
  try { resolved = await realpath(input); } catch { throw new RequestError(400, "The selected skill no longer exists."); }
  const selected = await lstat(input);
  if (selected.isSymbolicLink()) throw new RequestError(400, "Skill imports cannot be symbolic links.");
  const info = await stat(resolved);
  const file = info.isDirectory() ? path.join(resolved, "SKILL.md") : resolved;
  if (!info.isDirectory() && (!info.isFile() || path.basename(file).toLowerCase() !== "skill.md")) {
    throw new RequestError(400, "Choose a SKILL.md file or a directory containing SKILL.md.");
  }
  const fileInfo = await lstat(file).catch(() => undefined);
  if (!fileInfo?.isFile() || fileInfo.isSymbolicLink() || fileInfo.size > 256 * 1024) {
    throw new RequestError(400, "SKILL.md must be a regular file no larger than 256 KiB.");
  }
  const content = await readFile(file, "utf8");
  try { return parseSkillMarkdown(content, path.basename(path.dirname(file))); }
  catch (error) { throw new RequestError(400, (error as Error).message); }
}

export function pluginInventory(config: PenguinConfig, installed: InstalledPlugin[] = []) {
  return [
    { id: "penguin-tools", name: "Built-in tools", kind: "builtin", enabled: true, capabilities: [...TOOL_REGISTRY.keys()] },
    ...Object.entries(config.mcpServers ?? {}).map(([name, server]) => ({
      id: `mcp-${name}`, name, kind: "mcp", enabled: !server.disabled,
      transport: server.transport, capabilities: ["tools"],
    })),
    ...(config.skills ?? []).map((skill) => ({
      id: `skill-${skill.id}`, name: skill.name, kind: "skill", enabled: skill.enabled !== false,
      capabilities: ["instructions"],
    })),
    ...DEFAULT_SUBAGENTS.map((agent) => ({
      id: `agent-${agent.name}`, name: agent.name, kind: "agent", enabled: true,
      capabilities: agent.allowedTools ?? [...TOOL_REGISTRY.keys()],
    })),
    ...installed.map((plugin) => pluginSummary(plugin)),
  ];
}

/**
 * An installed plugin for the desktop APIs. MCP servers and hooks are summarized:
 * environment and header values and hook commands are never sent to the renderer.
 */
function pluginSummary(plugin: InstalledPlugin) {
  const { mcpServers, hooks, ...rest } = plugin;
  const iconUrl = pluginIconUrl(plugin.id, plugin.iconPath);
  return {
    ...rest,
    capabilities: plugin.contributes,
    ...(hooks ? { hooks: hooks.map((hook) => hookSummary({ ...hook, pluginId: plugin.id })) } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    ...(mcpServers ? { mcpServers: mcpServers.map((server) => ({ name: server.name, pluginServer: server.pluginServer,
      transport: server.transport, ...(server.transport === "http" ? { url: server.url } : { command: server.command }) })) } : {}),
  };
}

/** Plugin-relative icon paths the plugin declares (its own, its skills' and its agents'). */
function pluginIconPaths(plugin: InstalledPlugin): Set<string> {
  return new Set([plugin.iconPath, ...(plugin.skills ?? []).map(({ iconPath }) => iconPath),
    ...(plugin.agents ?? []).map(({ iconPath }) => iconPath)].filter((item): item is string => Boolean(item)));
}

/** Aborts when the client closes the connection before the reply is complete. */
export function requestAbort(response: ServerResponse) {
  const controller = new AbortController();
  const onClose = () => { if (!response.writableEnded) controller.abort(); };
  response.on("close", onClose);
  return { signal: controller.signal, cleanup: () => response.off("close", onClose) };
}

export function pluginError(error: unknown): never {
  if (error instanceof PluginRegistryError) throw new RequestError(error.status, error.message);
  throw error;
}

export async function handleMcpRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ExtensionRouteContext): Promise<boolean> {
  const { settings, host, activeWorkspace, activePrefs, oauthPending, devicePending, nextRun, dropOAuthFlows, pollDevice,
    matchesResource, oauthCredential, sessionById, chatContext, chatConfig } = ctx;
  const { pathname, searchParams } = url;
  if (pathname === "/api/mcp/oauth/status" && request.method === "GET") {
    const name = searchParams.get("name") ?? "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name)) throw new RequestError(400, "Choose an MCP server.");
    await pollDevice(name, activeWorkspace);
    let stored: OAuthTokens | undefined;
    try { stored = await settings.preferences?.mcpOAuth?.(name, activeWorkspace); } catch { stored = undefined; }
    if (stored) {
      const config = await chatConfig(activeWorkspace, activePrefs);
      if (!matchesResource(stored, config.mcpServers?.[name]?.url)) stored = undefined;
    }
    json(response, { connected: Boolean(validAccessToken(stored)), expiresAt: stored?.expiresAt,
      refreshable: Boolean(stored?.refreshToken) });
    return true;
  }
  if (pathname === "/api/mcp/oauth" && request.method === "DELETE") {
    if (!settings.preferences?.saveMcpOAuth) throw new RequestError(409, "Open the installed desktop app to manage OAuth.");
    const name = searchParams.get("name") ?? "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name)) throw new RequestError(400, "Choose an MCP server.");
    dropOAuthFlows(name, activeWorkspace);
    await settings.preferences.saveMcpOAuth(name, null, activeWorkspace);
    json(response, { disconnected: true, ...nextRun() });
    return true;
  }
  if (pathname === "/api/mcp/oauth/start" && request.method === "POST") {
    if (!settings.preferences?.saveMcpOAuth) throw new RequestError(409, "Open the installed desktop app to use OAuth.");
    const { name } = await bodyOf(request);
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name)) throw new RequestError(400, "Choose an MCP server.");
    const config = await chatConfig(activeWorkspace, activePrefs);
    const server = config.mcpServers?.[name];
    if (!server || server.disabled) throw new RequestError(400, "Choose an enabled MCP server.");
    if (server.transport !== "http" || !server.url) throw new RequestError(400, "OAuth is only available for HTTP MCP servers.");
    // A stored token may only need a refresh.
    if (await oauthCredential(name, activeWorkspace, server.url)) { json(response, { connected: true }); return true; }
    let probe;
    try { probe = await probeMcpAuthorization(fetch, server.url); }
    catch (error) { throw new RequestError(502, error instanceof Error ? error.message : "Could not reach the MCP server."); }
    if (!probe) { json(response, { connected: false, supported: false, authorizationRequired: false }); return true; }
    let metadata;
    try { metadata = await discoverOAuth(fetch, probe.metadataUrl); }
    catch (error) { throw new RequestError(502, error instanceof Error ? error.message : "OAuth discovery failed."); }
    const redirectUri = `http://127.0.0.1:${new URL(`http://${host}`).port}/oauth/callback`;
    const scope = server.oauth?.scopes?.length ? server.oauth.scopes.join(" ") : undefined;
    // Public OAuth app identifier. Never use our registration for third-party MCP servers.
    const hostedGitHub = /^https:\/\/api\.githubcopilot\.com\/mcp\/?$/.test(server.url) &&
      metadata.authorizationServer === "https://github.com/login/oauth" &&
      metadata.deviceAuthorizationEndpoint === "https://github.com/login/device/code" &&
      metadata.tokenEndpoint === "https://github.com/login/oauth/access_token";
    const clientId = server.oauth?.clientId || (hostedGitHub ? "Ov23liBMp3fpf3qnoLwU" : undefined);
    if (!clientId && !metadata.registrationEndpoint) {
      throw new RequestError(409, clientRequiredMessage(metadata), "oauth_client_required");
    }
    const state = createState();
    let target: string;
    if (clientId && usesDeviceFlow(metadata)) {
      let device;
      try { device = await startDeviceAuthorization(fetch, metadata, { clientId, scope, resource: probe.resource }); }
      catch (error) { throw new RequestError(502, error instanceof Error ? error.message : "Device authorization failed."); }
      dropOAuthFlows(name, activeWorkspace);
      devicePending.set(state, { name, workspace: activeWorkspace, clientId, metadata, resource: probe.resource, scope,
        deviceCode: device.deviceCode, userCode: device.userCode, verificationUri: device.verificationUri,
        intervalMs: device.intervalMs, nextPoll: Date.now() + device.intervalMs,
        expires: Date.now() + Math.min(device.expiresInMs, 10 * 60_000) });
      target = `http://${host}/oauth/device?state=${state}`;
    } else {
      let client: OAuthClient;
      try {
        client = clientId ? { clientId }
          : await registerOAuthClient(fetch, metadata, { redirectUri, scope });
      } catch (error) { throw new RequestError(502, error instanceof Error ? error.message : "Client registration failed."); }
      const { verifier, challenge } = createPkce();
      dropOAuthFlows(name, activeWorkspace);
      oauthPending.set(state, { name, workspace: activeWorkspace, verifier, client, metadata, redirectUri,
        resource: probe.resource, scope, expires: Date.now() + 10 * 60_000 });
      target = authorizationUrl(metadata, { clientId: client.clientId, redirectUri, state, challenge, scope, resource: probe.resource });
    }
    let opened = false;
    if (settings.openExternal) {
      try {
        await withDeadline(settings.openExternal(target), HOST_CALL_LIMITS.openExternalMs, "The browser did not open in time.");
        opened = true;
      } catch { opened = false; }
    }
    json(response, { authorizationUrl: target, opened });
    return true;
  }
  if (request.method === "GET" && pathname === "/api/mcp/catalog") {
    const sessionId = searchParams.get("session");
    const session = sessionId === null ? undefined : await sessionById(sessionId);
    const { runWorkspace, runPrefs } = chatContext(searchParams.get("projectId") ?? undefined, session);
    const config = await chatConfig(runWorkspace, runPrefs);
    json(response, mcpCatalog(config.mcpServers ?? {}));
    return true;
  }
  return false;
}

export async function handleSkillImportRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ExtensionRouteContext): Promise<boolean> {
  const { settings, activeWorkspace, activePrefs, selectedProjectId, operationGuard, nextRun, chatConfig, skillCatalogFor, noteRevision } = ctx;
  const { pathname } = url;
  if (pathname === "/api/skills/import" && request.method === "POST") {
    if (!settings.preferences) throw new RequestError(409, "Open the installed desktop application to import skills.");
    const input = await bodyOf(request);
    const imported = await importedSkill(input.path);
    const revision = noteRevision(JSON.stringify(imported));
    if (input.preview === true) {
      json(response, { skill: imported, revision });
      return true;
    }
    if (input.revision !== undefined && input.revision !== revision) {
      throw new RequestError(409, "The skill changed on disk. Cancel and preview it again.");
    }
    operationGuard();
    ctx.deleting = true;
    try {
      const config = await chatConfig(activeWorkspace, activePrefs);
      // Every catalog ID is taken, discovered ones included: an import never hides another skill.
      const used = new Set((await skillCatalogFor(selectedProjectId ?? null)).skills.map(({ id }) => id));
      const base = slug(imported.name);
      const id = used.has(base) ? `${base}-${randomUUID().slice(0, 8)}` : base;
      const skill = { id, ...imported, enabled: true };
      await settings.preferences.save({ kind: "skill", ...skill, enabled: "true" }, activeWorkspace, config);
      json(response, { skill, ...nextRun() }, 201);
    } finally { ctx.deleting = false; }
    return true;
  }
  return false;
}

export async function handleCapabilityRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ExtensionRouteContext): Promise<boolean> {
  const { penguinHome, pluginRegistry, operationGuard, nextRun, chatContext, chatConfig, inventoryFor } = ctx;
  const { pathname, searchParams } = url;
  if (pathname === "/api/capabilities" && (request.method === "GET" || request.method === "PATCH")) {
    const patch = request.method === "PATCH" ? await bodyOf(request) : undefined;
    const name = patch?.runtime ?? searchParams.get("runtime") ?? "all";
    const runtime = runtimeFor(name);
    if (!runtime && (patch || name !== "all")) throw new RequestError(400, "Choose a supported runtime.");
    const { runWorkspace, runPrefs } = chatContext(patch?.projectId ?? searchParams.get("projectId") ?? undefined);
    const inventory = await inventoryFor(await chatConfig(runWorkspace, runPrefs), await pluginRegistry.list(), runWorkspace, runPrefs);
    if (patch && runtime) {
      operationGuard();
      const { id, enabled } = patch;
      if (typeof id !== "string" || typeof enabled !== "boolean" || !inventory.entries.some((entry) => entry.id === id)) {
        throw new RequestError(400, "Choose an existing capability and a boolean enabled value.");
      }
      const entry = inventory.entries.find((item) => item.id === id)!;
      if (inventory.isGlobalSkill(id) && entry.status !== "untrusted") {
        // One global choice per skill: the same control as PATCH /api/skills/:id.
        await setSkillActivation(penguinHome, id.slice(6), enabled, enabled ? entry.revision : undefined);
        const updated = await inventoryFor(await chatConfig(runWorkspace, runPrefs), await pluginRegistry.list(), runWorkspace, runPrefs);
        json(response, { runtime: runtime.id, saved: true, scope: "global", ...nextRun(),
          entry: (await updated.resolve(runtime)).find((item) => item.id === id) });
        return true;
      }
      const result = await inventory.store(runtime).toggle(inventory.entries, runtime.capabilities, id, enabled);
      json(response, { runtime: runtime.id, ...result, ...(result.saved ? nextRun() : {}) }, result.saved ? 200 : 409);
    } else if (runtime) {
      const resolved = await inventory.resolve(runtime);
      json(response, { entries: searchParams.get("includeInactive") === "true" ? resolved :
        resolved.filter((entry) => entry.state === "active") });
    } else json(response, { entries: inventory.entries });
    return true;
  }
  return false;
}

export async function handlePluginRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: ExtensionRouteContext): Promise<boolean> {
  const { settings, activeWorkspace, activePrefs, pluginRegistry, runPlugins, operationGuard, nextRun, chatConfig } = ctx;
  const { pathname, searchParams } = url;
  if (request.method === "GET" && pathname === "/api/plugins") {
    const config = await chatConfig(activeWorkspace, activePrefs);
    json(response, pluginInventory(config, await pluginRegistry.list()));
    return true;
  }
  if (request.method === "GET" && pathname === "/api/plugins/icon") {
    // Only icons a plugin declares are served, re-verified as regular, singly linked, small PNG/SVG files with valid content.
    const id = searchParams.get("id");
    const plugin = id ? await pluginRegistry.get(id) : undefined;
    const relative = searchParams.get("path") ?? "";
    if (!plugin?.pluginRoot || !pluginIconPaths(plugin).has(relative)) throw new RequestError(404, "Icon not found.");
    const icon = await readPluginIcon(plugin.pluginRoot, relative);
    if (!icon) throw new RequestError(404, "Icon not found.");
    response.writeHead(200, { "Content-Type": icon.contentType, ...ICON_RESPONSE_HEADERS });
    response.end(icon.data);
    return true;
  }
  const claudeOptions = async () => ({ claudeHome: settings.pluginInstaller?.claudeHome, installed: await pluginRegistry.list() });
  if (request.method === "GET" && pathname === "/api/plugins/catalog") {
    json(response, { version: 1, ...pluginCatalog(await pluginRegistry.list()) });
    return true;
  }
  if (request.method === "GET" && pathname === "/api/plugins/claude-local") {
    const plugins = await discoverClaudeInstalledPlugins(await claudeOptions());
    json(response, { version: 1, plugins: plugins.map((plugin) => ({ ...plugin,
      ...(plugin.hasIcon ? { iconUrl: `/api/plugins/claude-local/icon?key=${encodeURIComponent(plugin.key)}` } : {}) })) });
    return true;
  }
  if (request.method === "GET" && pathname === "/api/plugins/claude-local/icon") {
    // The icon of a verified Claude Code installation, with the same checks as installed plugin icons.
    let entry: Awaited<ReturnType<typeof findClaudeInstalledPlugin>> | undefined;
    try { entry = await findClaudeInstalledPlugin(searchParams.get("key"), await claudeOptions()); } catch { entry = undefined; }
    const icon = entry?.iconPath ? await readPluginIcon(entry.installPath, entry.iconPath) : undefined;
    if (!icon) throw new RequestError(404, "Icon not found.");
    response.writeHead(200, { "Content-Type": icon.contentType, ...ICON_RESPONSE_HEADERS });
    response.end(icon.data);
    return true;
  }
  if (request.method === "POST" && pathname === "/api/plugins/marketplace/inspect") {
    const input = await bodyOf(request);
    if (typeof input.source !== "string") throw new RequestError(400, "Enter a plugin source.");
    if (ctx.activeMarketplaceInspects >= MAX_MARKETPLACE_INSPECTS) {
      throw new RequestError(429, "Too many plugin inspections are running. Try again shortly.", "busy");
    }
    ctx.activeMarketplaceInspects++;
    const { signal, cleanup } = requestAbort(response);
    try {
      const inspection = await inspectPluginSource(input.source, { cloneImpl: settings.pluginInstaller?.cloneImpl,
        installed: await pluginRegistry.list(), signal });
      json(response, { kind: inspection.kind, source: inspection.source,
        ...(inspection.marketplace ? { marketplace: inspection.marketplace } : {}), plugins: inspection.plugins });
    } catch (error) { pluginError(error); }
    finally {
      cleanup();
      ctx.activeMarketplaceInspects--;
    }
    return true;
  }
  if (pathname === "/api/plugins/install" && request.method === "POST") {
    const input = await bodyOf(request);
    // One of: { path } (a local folder), { catalogId, ref? }, { source, pluginName?, ref? } or { claudeLocalKey }.
    const optional = (key: string) => {
      const value = input[key];
      if (value !== undefined && value !== null && typeof value !== "string") throw new RequestError(400, `${key} must be a string.`);
      return typeof value === "string" && value ? value : undefined;
    };
    const forms = ["path", "catalogId", "source", "claudeLocalKey"].filter((key) => input[key] !== undefined && input[key] !== null);
    if (forms.length !== 1 || typeof input[forms[0]] !== "string") {
      throw new RequestError(400, "Choose a local plugin directory, catalog plugin, source or Claude Code plugin.");
    }
    operationGuard();
    ctx.deleting = true;
    const { signal, cleanup } = requestAbort(response);
    try {
      let plugin: InstalledPlugin;
      if (typeof input.path === "string") {
        plugin = await pluginRegistry.install(input.path, { kind: "local", source: input.path.slice(0, 4096) });
      } else if (typeof input.claudeLocalKey === "string") {
        plugin = await installClaudeInstalledPlugin(pluginRegistry, input.claudeLocalKey, { claudeHome: settings.pluginInstaller?.claudeHome });
      } else {
        plugin = await installPluginFromSource(pluginRegistry, {
          ...(typeof input.catalogId === "string" ? { catalogId: input.catalogId } : { source: input.source as string }),
          pluginName: optional("pluginName"), ref: optional("ref"), sha: optional("sha"),
        }, { cloneImpl: settings.pluginInstaller?.cloneImpl, signal });
      }
      json(response, { plugin: pluginSummary(plugin), ...nextRun() }, 201);
    } catch (error) {
      if (error instanceof Error && "status" in error && typeof error.status === "number") {
        throw new RequestError(error.status, error.message);
      }
      throw error;
    } finally {
      cleanup();
      ctx.deleting = false;
    }
    return true;
  }
  const pluginRoute = pathname.match(/^\/api\/plugins\/([a-z0-9][a-z0-9-]{0,62})(?:\/(permissions))?$/i);
  if (pluginRoute) {
    const [, id, section] = pluginRoute;
    if (request.method === "GET" && !section) {
      const plugin = await pluginRegistry.get(id);
      if (!plugin) throw new RequestError(404, "Plugin not found.");
      json(response, { plugin: pluginSummary(plugin) });
      return true;
    }
    const runExclusive = async (action: () => Promise<void>) => {
      ctx.deleting = true;
      try {
        await action();
      } catch (error) {
        if (error instanceof Error && "status" in error && typeof error.status === "number") {
          throw new RequestError(error.status, error.message);
        }
        throw error;
      } finally { ctx.deleting = false; }
    };
    if (request.method === "PATCH" && !section) {
      const input = await bodyOf(request);
      const enabled = input.enabled;
      if (typeof enabled !== "boolean") throw new RequestError(400, "Set enabled to true or false.");
      operationGuard();
      await runExclusive(async () => {
        json(response, { plugin: pluginSummary(await pluginRegistry.setEnabled(id, enabled)), ...nextRun() });
      });
      return true;
    }
    if (request.method === "PUT" && section === "permissions") {
      const input = await bodyOf(request);
      operationGuard();
      await runExclusive(async () => {
        json(response, { plugin: pluginSummary(await pluginRegistry.setPermissions(id, input.granted)), ...nextRun() });
      });
      return true;
    }
    if (request.method === "DELETE" && !section) {
      operationGuard();
      if ([...runPlugins.values()].some((ids) => ids.has(id))) {
        throw new RequestError(409, "An active run uses this plugin. Disable it now, or uninstall it after the run ends.", "plugin_in_use",
          { runs: [...runPlugins].filter(([, ids]) => ids.has(id)).map(([runId]) => runId) });
      }
      await runExclusive(async () => {
        await pluginRegistry.uninstall(id);
        json(response, { id, uninstalled: true, ...nextRun() });
      });
      return true;
    }
  }
  return false;
}
