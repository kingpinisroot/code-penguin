// PENGUIN: Integrations of a window: OAuth sign-ins to MCP servers and their tokens, the capabilities a folder resolves to for
// each runtime, the slash commands they add, and the MCP servers handed to a run.
// See MCP_GLOBAL_CONTRACT.md and SKILLS_CONTRACT.md.
import type { ServerResponse } from "node:http";
import type { PenguinConfig } from "../config/index.js";
import { exchangeOAuthCode, OAuthError, pollDeviceAuthorization, refreshOAuthTokens, validAccessToken, type OAuthTokens } from "../mcp/oauth.js";
import { activePluginComponents, type InstalledPlugin } from "../plugins/index.js";
import type { AgentRuntime } from "../runtime/agent.js";
import { capabilityInventory, CapabilityStore, resolveCapabilities } from "../runtime/capabilities.js";
import { defaultRuntime, runtimes } from "../runtime/registry.js";
import { discoverCodexSkills, type ShadowedSkill } from "../skills/codex.js";
import { commandCatalog } from "./chat.js";
import type { PendingDevice, PendingOAuth } from "./extensions-api.js";
import { oauthPage } from "./http-core.js";
import { integrationsModel, type IntegrationReason } from "./integrations.js";
import { RequestError } from "./request.js";
import { prepareRuntimeMcp, sharedMcpRuntimes } from "./runtime-mcp.js";
import type { DesktopPreferences } from "./server-types.js";
import type { DesktopWindow } from "./server-window.js";

export type DesktopIntegrations = ReturnType<typeof createIntegrations>;

export function createIntegrations(desktop: DesktopWindow) {
  const { settings, penguinHome, pluginRegistry, settingsTrusted, hooksFor, skillActivation, chatConfig } = desktop;
  const oauthPending = new Map<string, PendingOAuth>();
  const devicePending = new Map<string, PendingDevice>();
  const oauthFailures = new Map<string, { kind: "storage" | "refresh"; message: string }>();
  const oauthKey = (serverName: string, targetWorkspace: string) => `${targetWorkspace}\0${serverName}`;
  /** Drop expired sign-ins and any earlier one for this server. */
  const dropOAuthFlows = (name: string, targetWorkspace: string) => {
    oauthFailures.delete(oauthKey(name, targetWorkspace));
    for (const flows of [oauthPending, devicePending]) for (const [key, flow] of flows) {
      if (flow.expires < Date.now() || (flow.name === name && flow.workspace === targetWorkspace)) flows.delete(key);
    }
  };
  /**
   * Advance a device sign-in while the app asks for its status, no faster than
   * the server's interval. Nothing polls once the app stops asking.
   */
  const pollDevice = async (name: string, targetWorkspace: string): Promise<void> => {
    const entry = [...devicePending].find(([, flow]) => flow.name === name && flow.workspace === targetWorkspace);
    if (!entry) return;
    const [key, flow] = entry;
    if (flow.expires < Date.now()) {
      devicePending.delete(key);
      throw new RequestError(409, "The sign-in code expired. Start again.", "oauth_sign_in_failed");
    }
    if (Date.now() < flow.nextPoll) return;
    flow.nextPoll = Infinity; // One request at a time.
    let result: Awaited<ReturnType<typeof pollDeviceAuthorization>>;
    try { result = await pollDeviceAuthorization(fetch, flow); }
    catch (error) {
      if (error instanceof OAuthError) {
        devicePending.delete(key);
        throw new RequestError(409, error.message, "oauth_sign_in_failed");
      }
      result = "slow_down"; // A network problem: back off and keep trying until the code expires.
    }
    if (typeof result === "string") {
      if (result === "slow_down") flow.intervalMs += 5000;
      flow.nextPoll = Date.now() + flow.intervalMs;
      return;
    }
    // Disconnecting or restarting meanwhile cancels this sign-in.
    if (!devicePending.delete(key)) return;
    await settings.preferences!.saveMcpOAuth!(name, result, targetWorkspace);
    oauthFailures.delete(oauthKey(name, targetWorkspace));
  };
  // Refresh tokens can be single-use (GitHub), so concurrent runs share one refresh.
  const oauthRefreshes = new Map<string, Promise<string | undefined>>();
  // Server names can be reused after editing or removing an endpoint.
  const matchesResource = (tokens: OAuthTokens, url?: string) =>
    Boolean(url && URL.canParse(url) && tokens.resource === new URL(url).href);
  /** A usable OAuth access token for a server, refreshing and persisting it if needed. */
  const oauthCredential = async (serverName: string, targetWorkspace: string, url?: string): Promise<string | undefined> => {
    const preferences = settings.preferences;
    if (!preferences?.mcpOAuth) return undefined;
    const key = oauthKey(serverName, targetWorkspace);
    let stored: OAuthTokens | undefined;
    try { stored = await preferences.mcpOAuth(serverName, targetWorkspace); }
    catch {
      oauthFailures.set(key, { kind: "storage", message: "Could not read the saved OAuth credential. Unlock the credential store or reconnect." });
      return undefined;
    }
    if (!stored || !matchesResource(stored, url)) {
      oauthFailures.delete(key);
      return undefined;
    }
    const valid = validAccessToken(stored);
    if (valid) {
      oauthFailures.delete(key);
      return valid;
    }
    if (!stored.refreshToken || !preferences.saveMcpOAuth) {
      oauthFailures.set(key, { kind: "refresh", message: "OAuth sign-in expired and could not be refreshed. Reconnect this server." });
      return undefined;
    }
    const { refreshToken } = stored;
    const running = oauthRefreshes.get(refreshToken);
    if (running) return running;
    const refresh = (async () => {
      let refreshed: OAuthTokens | undefined;
      try {
        refreshed = await refreshOAuthTokens(fetch, stored);
      } catch {
        oauthFailures.set(key, { kind: "refresh", message: "OAuth sign-in expired and could not be refreshed. Reconnect this server." });
        return undefined;
      }
      if (!refreshed) {
        oauthFailures.set(key, { kind: "refresh", message: "OAuth sign-in expired and could not be refreshed. Reconnect this server." });
        return undefined;
      }
      try {
        await preferences.saveMcpOAuth!(serverName, refreshed, targetWorkspace);
      } catch {
        oauthFailures.set(key, { kind: "storage", message: "Refreshed OAuth token could not be saved to the credential store. Check your keyring or reconnect." });
        return undefined;
      }
      oauthFailures.delete(key);
      return refreshed.accessToken;
    })();
    oauthRefreshes.set(refreshToken, refresh);
    try { return await refresh; } finally { oauthRefreshes.delete(refreshToken); }
  };

  /** Finishes a browser sign-in. The caller has no Penguin token: the single-use state is what lets it in. */
  const finishSignIn = async (response: ServerResponse, searchParams: URLSearchParams): Promise<void> => {
    const state = searchParams.get("state") ?? "";
    const pending = oauthPending.get(state);
    oauthPending.delete(state);
    if (!pending || pending.expires < Date.now()) {
      oauthPage(response, 400, "This authorization link expired or was already used. Start again from Code Penguin.");
      return;
    }
    const failure = searchParams.get("error_description") ?? searchParams.get("error");
    const code = searchParams.get("code");
    if (failure || !code) {
      oauthPage(response, 400, "Authorization was not completed. Return to Code Penguin to try again.");
      return;
    }
    try {
      const tokens = await exchangeOAuthCode(fetch, {
        metadata: pending.metadata, code, verifier: pending.verifier, client: pending.client,
        redirectUri: pending.redirectUri, resource: pending.resource, scope: pending.scope,
      });
      if (!settings.preferences?.saveMcpOAuth) throw new Error("The desktop credential store is unavailable.");
      await settings.preferences.saveMcpOAuth(pending.name, tokens, pending.workspace);
      oauthFailures.delete(oauthKey(pending.name, pending.workspace));
      oauthPage(response, 200, `Code Penguin is connected to ${pending.name}. You can close this window.`);
    } catch (error) {
      oauthPage(response, 400, `Could not finish authorization: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  };
  /** The page with a device sign-in's code and where to enter it. */
  const showDeviceCode = (response: ServerResponse, searchParams: URLSearchParams): void => {
    const flow = devicePending.get(searchParams.get("state") ?? "");
    if (!flow || flow.expires < Date.now()) oauthPage(response, 400, "This sign-in expired or was already completed. Return to Code Penguin.");
    else oauthPage(response, 200, `To connect ${flow.name}, copy the code below, continue, and enter it there. Then return to Code Penguin.`, flow);
  };

  const projectSkills = async (config: PenguinConfig, plugins: InstalledPlugin[], runWorkspace: string, shadowed?: ShadowedSkill[]) => {
    // Skill discovery is an application read with its own file-safety checks;
    // it must not inherit the shell sandbox deny list (which includes .codex).
    return discoverCodexSkills({
      workspace: runWorkspace, trustProject: await settingsTrusted(runWorkspace), shadowed,
    }, [...(config.skills ?? []).map(({ id }) => id), ...activePluginComponents(plugins).skills.map(({ id }) => id)]);
  };
  const inventoryFor = async (config: PenguinConfig, plugins: InstalledPlugin[], cwd: string, preferences: DesktopPreferences) => {
    const shadowed: ShadowedSkill[] = [];
    const [discovered, activation, hooks] = await Promise.all([projectSkills(config, plugins, cwd, shadowed), skillActivation(), hooksFor(cwd, preferences)]);
    const assigned = sharedMcpRuntimes(preferences.mcp);
    const entries = capabilityInventory(config, discovered, plugins, assigned, preferences.mcpScopes ?? {}, hooks);
    const store = (runtime: AgentRuntime) => new CapabilityStore(penguinHome, cwd, runtime.id);
    // Skills follow one global choice; repository skills keep the workspace's choice.
    const projectScoped = new Set(discovered.filter(({ location }) => location === "project").map(({ id }) => `skill:${id}`));
    const isGlobalSkill = (id: string) => id.startsWith("skill:") && !projectScoped.has(id);
    // A saved choice is the user's, not the definition's default: report it as such (reason "user").
    for (const entry of entries) {
      if (isGlobalSkill(entry.id) && entry.status === "disabled" && activation?.skills[entry.id]) entry.status = "available";
    }
    const choices = async (runtime: AgentRuntime) => {
      const saved = Object.fromEntries(Object.entries(await store(runtime).read()).filter(([id]) => !isGlobalSkill(id)));
      for (const [id, entry] of Object.entries(activation?.skills ?? {})) {
        if (!isGlobalSkill(id)) continue;
        if (!entry.enabled) saved[id] = false;
        else if (entry.revision) saved[id] = entry.revision;
      }
      return saved;
    };
    const resolve = async (runtime: AgentRuntime) => resolveCapabilities(entries, runtime.capabilities, await choices(runtime));
    const activeIds = async (runtime: AgentRuntime) => new Set((await resolve(runtime))
      .filter((entry) => entry.state === "active").map(({ id }) => id));
    return { entries, discovered, shadowed, activation, hooks, resolve, store, activeIds, isGlobalSkill };
  };
  /**
   * OAuth status of each HTTP MCP server (as reported by the bootstrap) and
   * the credential setup an otherwise active server still needs: an
   * explicitly OAuth-configured server without a usable sign-in, or a server
   * with an authentication type but no credential source.
   */
  const mcpCredentialState = async (config: PenguinConfig, runWorkspace: string, runPrefs: DesktopPreferences) => {
    const oauthInfo = new Map<string, string>();
    const setup = new Map<string, IntegrationReason>();
    for (const [name, server] of Object.entries(config.mcpServers ?? {})) {
      const custom = Object.hasOwn(runPrefs.mcp ?? {}, name) ? runPrefs.mcp?.[name] : undefined;
      if (server.authType && !custom?.authToken && !server.authEnv && !server.authTokenEnv) setup.set(name, "credentials-missing");
      if (server.transport !== "http") continue;
      let status = "disconnected";
      let refreshable = false;
      try {
        const stored = await settings.preferences?.mcpOAuth?.(name, runWorkspace);
        if (stored && matchesResource(stored, server.url)) {
          status = validAccessToken(stored) ? "connected" : "expired";
          refreshable = Boolean(stored.refreshToken);
        }
      } catch { status = "unavailable"; }
      const failure = oauthFailures.get(oauthKey(name, runWorkspace));
      if (failure?.kind === "storage") { status = "unavailable"; refreshable = false; }
      else if (failure?.kind === "refresh") { status = "expired"; refreshable = false; }
      oauthInfo.set(name, status);
      // Only servers configured for OAuth need a sign-in; an expired token with a refresh token renews on use.
      if (server.oauth !== undefined && !server.authType && !setup.has(name)) {
        if (status === "disconnected") setup.set(name, "oauth-disconnected");
        else if (status === "expired" && !refreshable) setup.set(name, "oauth-expired");
        else if (status === "unavailable") setup.set(name, "credential-store-unavailable");
      }
    }
    return { oauthInfo, setup };
  };
  /** The shared integration status model, resolved once per runtime. */
  const integrationsFor = async (inventory: Awaited<ReturnType<typeof inventoryFor>>, setup: ReadonlyMap<string, IntegrationReason>) => {
    const resolvedByRuntime = await Promise.all(Object.values(runtimes).map(async (runtime) =>
      ({ runtime: runtime.id, entries: await inventory.resolve(runtime) })));
    const activeByRuntime = Object.fromEntries(resolvedByRuntime.map(({ runtime, entries }) =>
      [runtime, entries.filter((entry) => entry.state === "active").length]));
    return { model: integrationsModel(defaultRuntime.id, resolvedByRuntime, setup), resolvedByRuntime, activeByRuntime };
  };
  const runtimeMcp = (runtime: AgentRuntime, ids: Set<string>, cwd: string, servers: PenguinConfig["mcpServers"],
    unavailable: (name: string, reason?: string) => void) => prepareRuntimeMcp(runtime, ids, servers, {
      token: settings.preferences && ((name) => settings.preferences!.mcpAuthToken(name, cwd)),
      oauth: (name) => oauthCredential(name, cwd, servers?.[name]?.url),
      oauthError: (name) => oauthFailures.get(oauthKey(name, cwd))?.message,
      unavailable,
    });
  const commandsFor = async (runWorkspace: string, runPrefs: DesktopPreferences, projectId?: string) => {
    const [config, plugins] = await Promise.all([chatConfig(runWorkspace, runPrefs), pluginRegistry.list()]);
    const inventory = await inventoryFor(config, plugins, runWorkspace, runPrefs);
    const ids = await inventory.activeIds(defaultRuntime);
    return commandCatalog([...(config.skills ?? []), ...inventory.discovered].filter(({ id }) => ids.has(`skill:${id}`)),
      plugins.filter(({ id }) => ids.has(`plugin:${id}`)), projectId);
  };

  return {
    oauthPending, devicePending, dropOAuthFlows, pollDevice, matchesResource, oauthCredential, finishSignIn, showDeviceCode,
    inventoryFor, mcpCredentialState, integrationsFor, runtimeMcp, commandsFor,
  };
}
