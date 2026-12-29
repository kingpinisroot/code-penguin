import type { IntegrationItem } from "./integrations.js";
import type { McpServer } from "./mcp-providers-types.js";

// The rows of the MCP server table. It shows what is known: a server that was never asked has no tool count.
// No DOM and no network. Contract: src/desktop/MCP_GLOBAL_CONTRACT.md.

export type IntegrationScope = "global" | "project" | "config";

export interface IntegrationRow {
  /** Capability ID, `mcp:<name>`. */
  id: string;
  name: string;
  scope: IntegrationScope;
  /** State of the browser sign-in. Null when the server reports none. */
  oauth: string | null;
  /** Tools the server listed at its last check. Null until it was checked, which is not the same as 0. */
  tools: number | null;
  /** A status of integrations.ts, such as `active` or `needs-setup`. */
  status: string;
  /** Position of the "Enabled in this project" switch, or null when the row has none. Only global servers are opt-in. */
  projectSwitch: boolean | null;
  /** The server itself is on, whatever this project chose. */
  enabled: boolean;
}

export interface IntegrationRowsInput {
  /** `mcp` of the bootstrap. */
  servers: readonly Pick<McpServer, "name" | "disabled" | "custom" | "scope" | "oauthStatus" | "enabledInProject">[];
  /** `integrations.mcp.items` of the bootstrap. */
  items?: readonly Pick<IntegrationItem, "id" | "status">[];
  /** Tool counts by server name. Only servers whose last check succeeded belong in here. */
  toolCounts?: ReadonlyMap<string, number>;
}

export function buildIntegrationRows({ servers, items = [], toolCounts }: IntegrationRowsInput): IntegrationRow[] {
  const statuses = new Map(items.map(({ id, status }) => [id, status]));
  return servers.map(({ name, disabled, custom, scope = custom ? "project" : "config", oauthStatus, enabledInProject }) => {
    const id = "mcp:" + name;
    return {
      id, name, scope, oauth: oauthStatus ?? null, tools: toolCounts?.get(name) ?? null,
      status: statuses.get(id) ?? (disabled || enabledInProject === false ? "off" : "active"),
      projectSwitch: scope === "global" && !disabled ? Boolean(enabledInProject) : null, enabled: !disabled,
    };
  });
}

export interface IntegrationFilter {
  /** Every word must be in the server's name. */
  query?: string;
  scope?: IntegrationScope | null;
  status?: string | null;
}

export function filterIntegrationRows(rows: readonly IntegrationRow[], { query = "", scope, status }: IntegrationFilter = {}): IntegrationRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter(row => (!scope || row.scope === scope) && (!status || row.status === status) &&
    words.every(word => row.name.toLowerCase().includes(word)));
}

/** Text of the tools column. */
export function toolsLabel(tools: number | null): string {
  return tools === null ? "Not checked" : tools + (tools === 1 ? " tool" : " tools");
}
