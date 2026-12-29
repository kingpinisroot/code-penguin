// PENGUIN: user-level (global) MCP server preferences for the desktop app.
// Server definitions and their credentials belong to the user profile, not to
// a workspace. Per-project access stays opt-in through the capability store,
// so a global definition never silently grants a project new access. See
// src/desktop/MCP_GLOBAL_CONTRACT.md.
import { CapabilityStore } from "../runtime/capabilities.js";

export const MCP_PREFERENCES_VERSION = 1;

/** `global`: user profile, opt-in per project. `project`: legacy workspace-bound desktop entry. */
export type McpScope = "global" | "project";

/** A stored server definition. Credentials inside are encrypted blobs and are never decrypted here. */
export type StoredMcpServer = Record<string, unknown> & { transport?: unknown; disabled?: unknown };
export type StoredMcpOAuth = Record<string, unknown>;

/** The MCP-related fields of the desktop preference file (Electron userData, never a project file). */
export interface McpPreferenceStore {
  /** Global servers by name. */
  mcpServers?: Record<string, StoredMcpServer>;
  /** Global OAuth credentials by server name (encrypted secrets plus public metadata). */
  mcpServerOAuth?: Record<string, StoredMcpOAuth>;
  /** Legacy workspace-bound servers: workspace -> name -> server. Only migration conflicts remain. */
  mcp?: Record<string, Record<string, StoredMcpServer>>;
  /** Legacy workspace-bound OAuth credentials: workspace -> name -> credential. */
  mcpOAuth?: Record<string, Record<string, StoredMcpOAuth>>;
  mcpMigration?: { version: number };
}

export interface McpGrant { workspace: string; name: string }

export interface McpMigrationResult {
  changed: boolean;
  /** Workspaces that used a migrated server, enabled for it so nothing they had is lost. */
  grants: McpGrant[];
  /** Same-named servers with a different definition, kept bound to their workspace. */
  kept: McpGrant[];
}

const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined =>
  record && Object.hasOwn(record, key) ? record[key] : undefined;

/** The definition without per-workspace or secret details, for comparing two entries. */
function definition(server: StoredMcpServer): string {
  const { disabled: _disabled, authToken: _token, cwd: _cwd, ...rest } = server;
  return JSON.stringify(Object.keys(rest).sort().map((key) => [key, rest[key]]));
}

/** Drop the working directory the desktop filled in automatically; a global stdio server starts in the run's workspace. */
function portable(server: StoredMcpServer, workspace: string): StoredMcpServer {
  const copy = structuredClone(server);
  if (copy.cwd === workspace) delete copy.cwd;
  return copy;
}

/**
 * Move workspace-bound desktop MCP servers to the user profile. Idempotent:
 * a store already at MCP_PREFERENCES_VERSION is left alone.
 *
 * - A server becomes global under its name. The encrypted credential moves with
 *   it unchanged (it is never decrypted, logged or written elsewhere).
 * - Identical definitions from several workspaces merge into one.
 * - A same-named server with a different definition stays bound to its
 *   workspace (scope `project`), so no tool name or permission rule changes.
 * - Every workspace that had a migrated server enabled is returned as a grant;
 *   other projects must opt in.
 */
export function migrateMcpPreferences(prefs: McpPreferenceStore): McpMigrationResult {
  if ((prefs.mcpMigration?.version ?? 0) >= MCP_PREFERENCES_VERSION) return { changed: false, grants: [], kept: [] };
  const global: Record<string, StoredMcpServer> = prefs.mcpServers ?? {};
  const oauth: Record<string, StoredMcpOAuth> = prefs.mcpServerOAuth ?? {};
  const grants: McpGrant[] = [];
  const kept: McpGrant[] = [];
  const enabledSomewhere = new Set<string>();
  const migrated = new Set<string>();
  for (const workspace of Object.keys(prefs.mcp ?? {}).sort()) {
    const servers = prefs.mcp![workspace] ?? {};
    const tokens = own(prefs.mcpOAuth, workspace) ?? {};
    for (const name of Object.keys(servers).sort()) {
      const candidate = portable(servers[name], workspace);
      const existing = own(global, name);
      if (existing && definition(existing) !== definition(candidate)) {
        kept.push({ workspace, name });
        continue;
      }
      if (!existing) {
        global[name] = { ...candidate, disabled: true };
        migrated.add(name);
      } else if (!existing.authToken && candidate.authToken) existing.authToken = candidate.authToken;
      if (candidate.disabled !== true) {
        enabledSomewhere.add(name);
        grants.push({ workspace, name });
      }
      const token = own(tokens, name);
      if (token && !own(oauth, name)) oauth[name] = token;
      delete servers[name];
      delete tokens[name];
    }
    if (!Object.keys(servers).length) delete prefs.mcp![workspace];
    if (prefs.mcpOAuth && !Object.keys(tokens).length) delete prefs.mcpOAuth[workspace];
  }
  // A migrated server is globally enabled when any workspace used it; projects still opt in.
  for (const name of migrated) global[name].disabled = !enabledSomewhere.has(name);
  for (const name of migrated) if (global[name].disabled === false) delete global[name].disabled;
  if (prefs.mcp && !Object.keys(prefs.mcp).length) delete prefs.mcp;
  if (prefs.mcpOAuth && !Object.keys(prefs.mcpOAuth).length) delete prefs.mcpOAuth;
  if (Object.keys(global).length) prefs.mcpServers = global;
  if (Object.keys(oauth).length) prefs.mcpServerOAuth = oauth;
  prefs.mcpMigration = { version: MCP_PREFERENCES_VERSION };
  return { changed: true, grants, kept };
}

/**
 * The desktop servers a workspace sees: global servers plus any legacy entries
 * bound to that workspace (which win on a name clash, as before migration).
 */
export function desktopMcpServers(prefs: McpPreferenceStore, workspace: string | undefined): {
  servers: Record<string, StoredMcpServer>; scopes: Record<string, McpScope>;
} {
  const servers: Record<string, StoredMcpServer> = {};
  const scopes: Record<string, McpScope> = {};
  for (const [name, server] of Object.entries(prefs.mcpServers ?? {})) { servers[name] = server; scopes[name] = "global"; }
  for (const [name, server] of Object.entries((workspace && own(prefs.mcp, workspace)) || {})) { servers[name] = server; scopes[name] = "project"; }
  return { servers, scopes };
}

/** Where a server's definition and credentials live for a workspace. */
export function mcpServerScope(prefs: McpPreferenceStore, name: string, workspace: string | undefined): McpScope | undefined {
  if (workspace && own(own(prefs.mcp, workspace), name)) return "project";
  if (own(prefs.mcpServers, name)) return "global";
  return undefined;
}

/** The stored OAuth credential of a server, from the same scope as its definition. */
export function storedMcpOAuth(prefs: McpPreferenceStore, name: string, workspace: string | undefined): StoredMcpOAuth | undefined {
  return mcpServerScope(prefs, name, workspace) === "project"
    ? own(own(prefs.mcpOAuth, workspace!), name)
    : own(prefs.mcpServerOAuth, name);
}

/** Runtimes whose per-project choices an MCP grant enables. */
export const MCP_GRANT_RUNTIMES = ["penguin", "antigravity", "opencode", "muse"] as const;

/**
 * Enable servers for projects (capability choice `true`) unless the project
 * already made a choice. Used for migration grants and for a server the user
 * added while that project was open.
 */
export async function grantMcpServers(penguinHome: string, grants: readonly McpGrant[]): Promise<void> {
  const byWorkspace = new Map<string, string[]>();
  for (const { workspace, name } of grants) byWorkspace.set(workspace, [...(byWorkspace.get(workspace) ?? []), `mcp:${name}`]);
  for (const [workspace, ids] of byWorkspace) {
    for (const runtime of MCP_GRANT_RUNTIMES) await new CapabilityStore(penguinHome, workspace, runtime).grant(ids);
  }
}
