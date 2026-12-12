import { mcpCredentialHeader } from "../mcp/index.js";
import type { PenguinConfig } from "../config/index.js";
import type { RuntimeDescriptor, RuntimeMcpHttpServer } from "../runtime/agent.js";

export function sharedMcpNames(servers: PenguinConfig["mcpServers"]) {
  return new Set(Object.entries(servers ?? {}).filter(([, server]) => {
    if (!server.shareWithAntigravity || !server.url || server.transport !== "http") return false;
    const url = new URL(server.url);
    return url.protocol === "https:" && !url.username && !url.password;
  }).map(([name]) => name));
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
    if (remote && (server.transport !== "http" || !server.url || !server.shareWithAntigravity)) continue;
    const url = remote && server.url && new URL(server.url);
    if (remote && (!url || url.protocol !== "https:" || url.username || url.password)) continue;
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
    if (remote && url) {
      const headers: RuntimeMcpHttpServer["headers"] = [];
      if (authType && token) {
        const [header, value] = mcpCredentialHeader(authType, token, server.authHeaderName);
        headers.push({ name: header, value });
        secrets.push(token, value);
        if (authType === "basic") secrets.push(Buffer.from(token).toString("base64"));
      }
      shared.push({ type: "http", name, url: url.href, headers });
    } else {
      local[name] = !token ? server : server.transport === "http" ? { ...server, authToken: token, authType }
        : { ...server, authToken: undefined, env: { ...server.env, [server.authEnv!]: token } };
    }
  }
  return { local, shared, secrets };
}
