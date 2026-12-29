// Model providers, MCP servers, hooks, the skill import and delegated tasks of the desktop window.
import { mountAgentViews } from "./mcp-providers-agents.js";
import { mountModelProviders } from "./mcp-providers-models.js";
import { mountMcpServers } from "./mcp-providers-servers.js";
import type { McpProvidersDeps } from "./mcp-providers-types.js";

/** Each part stands alone, except that hooks use the project switch of the MCP servers. */
export function mountMcpProviders(deps: McpProvidersDeps) {
  const { atelier, renderProviders, testProviderConnection, providerDialog } = mountModelProviders(deps);
  const servers = mountMcpServers(deps);
  const {
    mcpConnections, mcpToolCounts, showMcpCatalog, loadMcpCatalog, catalogLink, renderMcpCatalog, renderServers, oauthPolls, stopOAuth, mcpDialog,
  } = servers;
  const { importSkill, renderHooks, hookDialog, renderAgents, loadAgents, refreshAgents } = mountAgentViews(deps, servers);

  return {
    atelier, renderProviders, testProviderConnection, providerDialog, catalogLink, showMcpCatalog,
    loadMcpCatalog, renderMcpCatalog, mcpConnections, mcpToolCounts, renderServers, oauthPolls, stopOAuth, mcpDialog,
    importSkill, renderHooks, hookDialog, renderAgents, loadAgents, refreshAgents,
  };
}
