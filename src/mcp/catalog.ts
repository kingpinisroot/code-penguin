import type { McpServerConfig } from "../config/index.js";

export interface McpCatalogEntry {
  id: string;
  category: string;
  name: string;
  description: string;
  provider: { name: string; logoUrl: string };
  documentationUrl: string;
  installation: { kind: "npm"; packageName: string; instructionsUrl: string };
  authentication: { type: "api-key"; environmentVariable: string };
  permissions: Array<"external-mcp" | "outbound-network">;
  compatibility: { transports: Array<McpServerConfig["transport"]>; minimumNodeMajor: number };
}

const documentationUrl = "https://github.com/brave/brave-search-mcp-server";
const categories = [{ id: "search", name: "Search and research" }];
const entries: McpCatalogEntry[] = [{
  id: "brave-search",
  category: "search",
  name: "Brave Search",
  description: "Search the web, news, images, videos, and local businesses with Brave Search.",
  provider: { name: "Brave", logoUrl: "/provider-logos/brave.svg" },
  documentationUrl,
  installation: { kind: "npm", packageName: "@brave/brave-search-mcp-server", instructionsUrl: `${documentationUrl}#installation` },
  authentication: { type: "api-key", environmentVariable: "BRAVE_API_KEY" },
  permissions: ["external-mcp", "outbound-network"],
  compatibility: { transports: ["stdio", "http"], minimumNodeMajor: 22 },
}];

export function mcpCatalog(servers: Record<string, McpServerConfig>) {
  return {
    categories,
    entries: entries.map((entry) => {
      const configurations = Object.entries(servers)
        .filter(([, server]) => server.catalogId === entry.id)
        .map(([name, { disabled, transport }]) => ({
          name, disabled: disabled === true, transport, transportSupported: entry.compatibility.transports.includes(transport),
        }));
      return {
        ...entry,
        compatibility: { ...entry.compatibility, runtimeStatus: "unchecked" },
        installationStatus: !configurations.length ? "not-configured"
          : configurations.some(({ disabled }) => !disabled) ? "configured" : "disabled",
        configurations,
      };
    }),
  };
}
