import type { IntegrationItem } from "./integrations.js";
import {
  buildIntegrationRows, filterIntegrationRows, toolsLabel,
  type IntegrationFilter, type IntegrationRow,
} from "./integrations-table-model.js";
import type { McpServer } from "./mcp-providers-types.js";
import type { ElFn } from "./renderer-types.js";

// Renders the MCP configured-servers table inside `#servers`: 6 scannable columns (Server, Scope,
// OAuth, Tools, Status, Actions) plus a full-width `td.integration-col-extra` cell per row for
// notes, `.mcp-stepper`, and `details.runtime-matrix`.

const HEADERS = ["Server", "Scope", "OAuth", "Tools", "Status", "Actions"] as const;

export interface IntegrationsTableDeps {
  el: ElFn;
  statusChip(status: string, reason?: string, label?: string): HTMLElement;
  integrationItemFor(kind: "mcp", id: string): IntegrationItem | undefined;
  mcpStepper(server: McpServer): HTMLElement;
  runtimeMatrix(server: McpServer): HTMLElement | null;
  projectSwitch(server: McpServer): HTMLElement;
  serverActions(server: McpServer): HTMLElement[];
  sharedRuntimes(server: McpServer): string[];
  connectionText(server: McpServer): string;
  credentialText(server: McpServer): string | null;
  isOAuthPending(name: string): boolean;
}

export interface IntegrationsTableInput {
  servers: readonly McpServer[];
  items?: readonly Pick<IntegrationItem, "id" | "status">[];
  toolCounts?: ReadonlyMap<string, number>;
  filter?: IntegrationFilter;
}

function scopeText(scope: IntegrationRow["scope"]): string {
  return scope === "global" ? "All projects" : scope === "project" ? "This project only" : "penguin.json";
}

export function renderIntegrationsTable(
  deps: IntegrationsTableDeps,
  { servers, items, toolCounts, filter }: IntegrationsTableInput,
): HTMLTableElement {
  const { el } = deps;
  const byName = new Map(servers.map(server => [server.name, server]));
  const built = buildIntegrationRows({ servers, items, toolCounts });
  const rows = filter ? filterIntegrationRows(built, filter) : built;

  const table = el("table", undefined, "integration-table");
  const thead = el("thead", undefined, "integration-table-head");
  const headRow = el("tr");
  for (const title of HEADERS) {
    const th = el("th", title);
    th.scope = "col";
    headRow.append(th);
  }
  thead.append(headRow);

  const tbody = el("tbody");
  for (const row of rows) {
    const server = byName.get(row.name);
    if (!server) continue;
    const remote = server.transport === "http";
    const endpoint = remote && URL.canParse(server.url!) ? new URL(server.url!) : null;
    const transport = endpoint ? endpoint.protocol.slice(0, -1).toUpperCase() : remote ? "HTTP(S)" : "Local process";
    const subtitle = endpoint ? `${transport} / ${endpoint.host}` : transport;
    const item = deps.integrationItemFor("mcp", row.id);

    const tr = el("tr", undefined, "mcp-server-row record");
    tr.dataset.server = server.name;
    tr.dataset.scope = row.scope;
    tr.dataset.integrationStatus = row.status;

    // 1. Server name + logo + subtitle
    const nameCell = el("td", undefined, "integration-col-name");
    const heading = el("h3", server.name);
    if (/^\/provider-logos\/[a-z0-9-]+\.svg$/.test(server.logoUrl ?? "")) {
      const logo = el("span", undefined, "catalog-logo mcp-server-logo");
      logo.setAttribute("aria-hidden", "true");
      const image = el("img");
      image.alt = "";
      image.src = server.logoUrl!;
      logo.append(image);
      heading.prepend(logo);
    }
    nameCell.append(heading, el("small", subtitle));

    // 2. Scope
    const scopeCell = el("td", undefined, "integration-col-scope");
    scopeCell.append(el("span", scopeText(row.scope), "mcp-scope"));

    // 3. OAuth
    const oauthCell = el("td", undefined, "integration-col-oauth");
    if (remote) {
      const oauthState = row.oauth ?? "disconnected";
      const badge = el("small", `OAuth · ${oauthState}`, "oauth-state");
      badge.dataset.status = oauthState;
      oauthCell.append(badge);
      if (deps.isOAuthPending(server.name)) oauthCell.append(el("small", "Waiting for browser authorization…"));
      if (server.disabled) oauthCell.append(el("small", "Enable the server to try browser sign-in."));
    } else {
      oauthCell.append(el("span", "—", "muted"));
    }

    // 4. Tools
    const toolsCell = el("td", toolsLabel(row.tools), "integration-col-tools");

    // 5. Status
    const statusCell = el("td", undefined, "integration-col-status");
    statusCell.append(deps.statusChip(row.status, item?.reason));

    // 6. Actions (global-only opt-in switch + row action buttons)
    const actionsCell = el("td", undefined, "integration-col-actions");
    if (row.projectSwitch !== null) {
      actionsCell.append(deps.projectSwitch(server));
    }
    const actionNodes = deps.serverActions(server);
    if (actionNodes.length) {
      const group = el("div", undefined, "row-actions");
      group.append(...actionNodes);
      actionsCell.append(group);
    }

    // 7. Full-width extra row content (status details, stepper, runtime matrix)
    const extraCell = el("td", undefined, "integration-col-extra");
    const statusSummary = deps.connectionText(server);
    if (statusSummary) extraCell.append(el("small", statusSummary));
    if (row.scope === "global") {
      extraCell.append(el("small", "Access is granted per project. " +
        (remote ? "Browser sign-in is shared by enabled projects." : "Runs in the calling project’s sandbox.")));
    } else if (row.scope === "project") {
      extraCell.append(el("small", "Legacy workspace entry. A local definition takes precedence over a global one with the same name."));
    }
    const cred = deps.credentialText(server);
    if (cred) extraCell.append(el("small", cred));
    const shared = deps.sharedRuntimes(server);
    if (shared.length) {
      extraCell.append(el("small", "Shared with " + shared.join(", ") + " · Manage project access in Runtime access above"));
    }
    extraCell.append(deps.mcpStepper(server));
    const matrix = deps.runtimeMatrix(server);
    if (matrix) extraCell.append(matrix);

    tr.append(nameCell, scopeCell, oauthCell, toolsCell, statusCell, actionsCell, extraCell);
    tbody.append(tr);
  }

  table.append(thead, tbody);
  return table;
}
