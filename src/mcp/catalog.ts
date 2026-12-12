import type { McpServerConfig } from "../config/index.js";

export interface McpCatalogEntry {
  id: string;
  category: string;
  name: string;
  description: string;
  provider: { name: string; logoUrl?: string; type: "official" | "community" | "reference" };
  documentationUrl: string;
  installation:
    | { kind: "npm"; packageName: string; instructionsUrl: string }
    | { kind: "binary"; command: string; instructionsUrl: string }
    | { kind: "hosted"; url: string; instructionsUrl: string };
  authentication: {
    type: "api-key" | "bearer" | "oauth" | "none" | "server-config";
    environmentVariable?: string;
    detail?: string;
  };
  permissions: Array<"external-mcp" | "outbound-network" | "local-files">;
  compatibility: { transports: Array<McpServerConfig["transport"]>; minimumNodeMajor?: number };
}

const braveDocs = "https://github.com/brave/brave-search-mcp-server";
const githubDocs = "https://github.com/github/github-mcp-server";
const filesystemDocs = "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem";
const postgresDocs = "https://docs.pgedge.com/pgedge-postgres-mcp-server/";
const playwrightDocs = "https://github.com/microsoft/playwright-mcp";
const slackDocs = "https://docs.slack.dev/ai/slack-mcp-server/";
const driveDocs = "https://developers.google.com/workspace/drive/api/guides/configure-mcp-server";
const chromeDevtoolsDocs = "https://github.com/ChromeDevTools/chrome-devtools-mcp";
const linearDocs = "https://linear.app/docs/mcp";
const notionDocs = "https://developers.notion.com/guides/mcp/get-started-with-mcp";
const sentryDocs = "https://mcp.sentry.dev/";
const memoryDocs = "https://github.com/modelcontextprotocol/servers/tree/main/src/memory";
const sequentialDocs = "https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking";

const categories = [
  { id: "search", name: "Search and research" },
  { id: "development", name: "Development" },
  { id: "data", name: "Files and databases" },
  { id: "collaboration", name: "Collaboration" },
];

const entries: McpCatalogEntry[] = [
  {
    id: "brave-search", category: "search", name: "Brave Search",
    description: "Search the web, news, images, videos, and local businesses with Brave Search.",
    provider: { name: "Brave", logoUrl: "/provider-logos/brave.svg", type: "official" },
    documentationUrl: braveDocs,
    installation: { kind: "npm", packageName: "@brave/brave-search-mcp-server", instructionsUrl: `${braveDocs}#installation` },
    authentication: { type: "api-key", environmentVariable: "BRAVE_API_KEY" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["stdio", "http"], minimumNodeMajor: 22 },
  },
  {
    id: "github", category: "development", name: "GitHub",
    description: "Work with repositories, issues, pull requests, and GitHub Actions.",
    provider: { name: "GitHub", logoUrl: "/provider-logos/github.svg", type: "official" },
    documentationUrl: githubDocs,
    installation: { kind: "hosted", url: "https://api.githubcopilot.com/mcp/", instructionsUrl: githubDocs },
    authentication: { type: "oauth", detail: "Browser OAuth when supported, or a GitHub personal access token" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "filesystem", category: "data", name: "Filesystem",
    description: "List, search, read, and edit files in explicitly configured directories.",
    provider: { name: "Model Context Protocol", type: "reference" },
    documentationUrl: filesystemDocs,
    installation: { kind: "npm", packageName: "@modelcontextprotocol/server-filesystem", instructionsUrl: filesystemDocs },
    authentication: { type: "none", detail: "Local process with explicit directory arguments" },
    permissions: ["external-mcp", "local-files"],
    compatibility: { transports: ["stdio"], minimumNodeMajor: 20 },
  },
  {
    id: "postgresql", category: "data", name: "PostgreSQL",
    description: "Inspect PostgreSQL schemas and query databases you configure in pgEdge.",
    provider: { name: "pgEdge", logoUrl: "/provider-logos/postgresql.svg", type: "community" },
    documentationUrl: postgresDocs,
    installation: { kind: "binary", command: "pgedge-postgres-mcp", instructionsUrl: postgresDocs },
    authentication: { type: "server-config", detail: "Database credentials configured on the server" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["stdio", "http"] },
  },
  {
    id: "playwright", category: "development", name: "Playwright",
    description: "Drive a browser and inspect pages using Playwright.",
    provider: { name: "Microsoft", type: "official" },
    documentationUrl: playwrightDocs,
    installation: { kind: "npm", packageName: "@playwright/mcp", instructionsUrl: playwrightDocs },
    authentication: { type: "none", detail: "Local process" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["stdio"], minimumNodeMajor: 20 },
  },
  {
    id: "slack", category: "collaboration", name: "Slack",
    description: "Find messages, files, people, and conversations in authorized Slack workspaces.",
    provider: { name: "Slack", type: "official" },
    documentationUrl: slackDocs,
    installation: { kind: "hosted", url: "https://mcp.slack.com/mcp", instructionsUrl: slackDocs },
    authentication: { type: "oauth", detail: "OAuth 2.0 with a registered Slack app" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "google-drive", category: "collaboration", name: "Google Drive",
    description: "Search Drive, read authorized files, and inspect file metadata and permissions.",
    provider: { name: "Google", logoUrl: "/provider-logos/googledrive.svg", type: "official" },
    documentationUrl: driveDocs,
    installation: { kind: "hosted", url: "https://drivemcp.googleapis.com/mcp/v1", instructionsUrl: driveDocs },
    authentication: { type: "oauth", detail: "OAuth 2.0 with an AI-agent OAuth client" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "chrome-devtools", category: "development", name: "Chrome DevTools",
    description: "Drive and inspect a live Chrome browser: pages, console, network and performance traces.",
    provider: { name: "Google", logoUrl: "/provider-logos/googlechrome.svg", type: "official" },
    documentationUrl: chromeDevtoolsDocs,
    installation: { kind: "npm", packageName: "chrome-devtools-mcp", instructionsUrl: chromeDevtoolsDocs },
    authentication: { type: "none", detail: "Local process; needs Chrome installed" },
    permissions: ["external-mcp", "outbound-network", "local-files"],
    compatibility: { transports: ["stdio"], minimumNodeMajor: 20 },
  },
  {
    id: "linear", category: "collaboration", name: "Linear",
    description: "Find, create and update Linear issues, projects and comments.",
    provider: { name: "Linear", logoUrl: "/provider-logos/linear.svg", type: "official" },
    documentationUrl: linearDocs,
    installation: { kind: "hosted", url: "https://mcp.linear.app/mcp", instructionsUrl: linearDocs },
    authentication: { type: "oauth", detail: "OAuth 2.1 with dynamic client registration, or a Linear API key as a bearer token" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "notion", category: "collaboration", name: "Notion",
    description: "Search, read and update Notion pages, databases and comments.",
    provider: { name: "Notion", logoUrl: "/provider-logos/notion.svg", type: "official" },
    documentationUrl: notionDocs,
    installation: { kind: "hosted", url: "https://mcp.notion.com/mcp", instructionsUrl: notionDocs },
    authentication: { type: "oauth", detail: "OAuth 2.0 authorization code with PKCE and token refresh" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "sentry", category: "development", name: "Sentry",
    description: "Search errors, analyze performance, triage issues and manage Sentry projects.",
    provider: { name: "Sentry", logoUrl: "/provider-logos/sentry.svg", type: "official" },
    documentationUrl: sentryDocs,
    installation: { kind: "hosted", url: "https://mcp.sentry.dev/mcp", instructionsUrl: sentryDocs },
    authentication: { type: "oauth", detail: "OAuth; scope the URL to an organization or project to narrow access" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "memory", category: "data", name: "Memory",
    description: "A persistent knowledge-graph memory for facts and relationships across sessions.",
    provider: { name: "Model Context Protocol", type: "reference" },
    documentationUrl: memoryDocs,
    installation: { kind: "npm", packageName: "@modelcontextprotocol/server-memory", instructionsUrl: memoryDocs },
    authentication: { type: "none", detail: "Local process with a memory file" },
    permissions: ["external-mcp", "local-files"],
    compatibility: { transports: ["stdio"], minimumNodeMajor: 20 },
  },
  {
    id: "sequential-thinking", category: "development", name: "Sequential Thinking",
    description: "Break a problem into an explicit, revisable sequence of reasoning steps.",
    provider: { name: "Model Context Protocol", type: "reference" },
    documentationUrl: sequentialDocs,
    installation: { kind: "npm", packageName: "@modelcontextprotocol/server-sequential-thinking", instructionsUrl: sequentialDocs },
    authentication: { type: "none", detail: "Local process" },
    permissions: ["external-mcp"],
    compatibility: { transports: ["stdio"], minimumNodeMajor: 20 },
  },
];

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
