import { mcpCredentialHeader } from "../mcp/index.js";
import type { PenguinConfig } from "../config/index.js";
import type { RuntimeDescriptor, RuntimeMcpHttpServer } from "../runtime/agent.js";
import { SHARED_MCP_RUNTIMES, type SharedMcpRuntimeId } from "../runtime/capabilities.js";
import { isReservedOrchestratorName } from "../runtime/orchestrator-tools.js";

type McpServer = NonNullable<PenguinConfig["mcpServers"]>[string];

/**
 * The runtimes a stored server is shared with. The legacy `shareWithAntigravity`
 * flag still means Antigravity; `shareWithRuntimes` lists any shared runtime.
 */
export function mcpShareRuntimes(server: Partial<McpServer> | undefined): SharedMcpRuntimeId[] {
  if (!server) return [];
  const listed = Array.isArray(server.shareWithRuntimes) ? server.shareWithRuntimes : [];
  return SHARED_MCP_RUNTIMES.filter((runtime) => listed.includes(runtime) || (runtime === "antigravity" && server.shareWithAntigravity === true));
}

function shareableUrl(server: McpServer) {
  if (!server.url || server.transport !== "http") return undefined;
  try {
    const url = new URL(server.url);
    return url.protocol === "https:" && !url.username && !url.password ? url : undefined;
  } catch { return undefined; }
}

/** Shareable HTTPS servers and the runtimes each is shared with. */
export function sharedMcpRuntimes(servers: PenguinConfig["mcpServers"]): Map<string, SharedMcpRuntimeId[]> {
  const shared = new Map<string, SharedMcpRuntimeId[]>();
  for (const [name, server] of Object.entries(servers ?? {})) {
    if (isReservedOrchestratorName(name)) continue;
    const runtimes = mcpShareRuntimes(server);
    if (runtimes.length && shareableUrl(server)) shared.set(name, runtimes);
  }
  return shared;
}

/** Names of servers shared with at least one runtime. */
export function sharedMcpNames(servers: PenguinConfig["mcpServers"]) {
  return new Set(sharedMcpRuntimes(servers).keys());
}

/** Only unlock credentials after resolution, for the destination chosen by the adapter. */
export async function prepareRuntimeMcp(runtime: RuntimeDescriptor, active: ReadonlySet<string>,
  servers: PenguinConfig["mcpServers"], credentials: {
    token?(name: string): Promise<string | undefined>;
    oauth(name: string): Promise<string | undefined>;
    unavailable(name: string): void;
  }) {
  const local: PenguinConfig["mcpServers"] = {};
  const shared: RuntimeMcpHttpServer[] = [];
  const secrets: string[] = [];
  for (const [name, server] of Object.entries(servers ?? {})) {
    if (runtime.mcp === "vendor" || !active.has(`mcp:${name}`) || server.disabled) continue;
    const remote = runtime.mcp === "shared-https";
    // The delegation server owns this name in external runtimes; a user server
    // with the same name would shadow it or inherit its automatic approval.
    if (remote && isReservedOrchestratorName(name)) continue;
    if (remote && !(mcpShareRuntimes(server) as string[]).includes(runtime.id)) continue;
    const url = remote && shareableUrl(server);
    if (remote && !url) continue;
    const oauth = server.transport === "http" && await credentials.oauth(name);
    const needsToken = server.transport === "http" ? server.authType : server.authEnv;
    const token = oauth || (needsToken && (remote || server.authToken)
      ? await credentials.token?.(name).catch(() => undefined) : undefined);
    if (needsToken && (remote || server.authToken) && !token) {
      if (remote) throw new Error(`Unlock the saved credential for MCP server ${name}.`);
      local[name] = { ...server, authToken: undefined, disabled: true };
      credentials.unavailable(name);
      continue;
    }
    const authType = oauth ? "bearer" : server.authType;
    // Every unlocked credential is redacted from output, local servers included
    // (a stdio `authEnv` value or an HTTP token and the header built from it).
    if (token) {
      secrets.push(token);
      if (server.transport === "http" && authType) {
        // A malformed credential fails where it is used, not while collecting secrets.
        try { secrets.push(mcpCredentialHeader(authType, token, server.authHeaderName)[1]); } catch { /* reported on connect */ }
        if (authType === "basic") secrets.push(Buffer.from(token).toString("base64"));
      }
    }
    if (remote && url) {
      const headers: RuntimeMcpHttpServer["headers"] = [];
      if (authType && token) {
        const [header, value] = mcpCredentialHeader(authType, token, server.authHeaderName);
        headers.push({ name: header, value });
      }
      shared.push({ type: "http", name, url: url.href, headers });
    } else {
      local[name] = !token ? server : server.transport === "http" ? { ...server, authToken: token, authType }
        : { ...server, authToken: undefined, env: { ...server.env, [server.authEnv!]: token } };
    }
  }
  return { local, shared, secrets };
}
