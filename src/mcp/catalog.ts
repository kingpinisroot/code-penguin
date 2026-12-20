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
  { id: "media", name: "Media and creative" },
  { id: "design", name: "Design" },
  { id: "cloud", name: "Cloud and infrastructure" },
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
    authentication: { type: "oauth", detail: "Browser sign-in with Code Penguin (optional custom client ID for your own GitHub OAuth app), or a GitHub personal access token" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "filesystem", category: "data", name: "Filesystem",
    description: "List, search, read, and edit files in explicitly configured directories.",
    provider: { name: "Model Context Protocol", logoUrl: "/provider-logos/filesystem.svg", type: "reference" },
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
    provider: { name: "Microsoft", logoUrl: "/provider-logos/playwright.svg", type: "official" },
    documentationUrl: playwrightDocs,
    installation: { kind: "npm", packageName: "@playwright/mcp", instructionsUrl: playwrightDocs },
    authentication: { type: "none", detail: "Local process" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["stdio"], minimumNodeMajor: 20 },
  },
  {
    id: "slack", category: "collaboration", name: "Slack",
    description: "Find messages, files, people, and conversations in authorized Slack workspaces.",
    provider: { name: "Slack", logoUrl: "/provider-logos/slack.svg", type: "official" },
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
    provider: { name: "Model Context Protocol", logoUrl: "/provider-logos/memory.svg", type: "reference" },
    documentationUrl: memoryDocs,
    installation: { kind: "npm", packageName: "@modelcontextprotocol/server-memory", instructionsUrl: memoryDocs },
    authentication: { type: "none", detail: "Local process with a memory file" },
    permissions: ["external-mcp", "local-files"],
    compatibility: { transports: ["stdio"], minimumNodeMajor: 20 },
  },
  {
    id: "sequential-thinking", category: "development", name: "Sequential Thinking",
    description: "Break a problem into an explicit, revisable sequence of reasoning steps.",
    provider: { name: "Model Context Protocol", logoUrl: "/provider-logos/sequential-thinking.svg", type: "reference" },
    documentationUrl: sequentialDocs,
    installation: { kind: "npm", packageName: "@modelcontextprotocol/server-sequential-thinking", instructionsUrl: sequentialDocs },
    authentication: { type: "none", detail: "Local process" },
    permissions: ["external-mcp"],
    compatibility: { transports: ["stdio"], minimumNodeMajor: 20 },
  },
  {
    id: "higgsfield", category: "media", name: "Higgsfield",
    description: "Generate, upscale and edit images and videos with Higgsfield creative workflows.",
    provider: { name: "Higgsfield", logoUrl: "/provider-logos/higgsfield.svg", type: "official" },
    documentationUrl: "https://higgsfield.ai/mcp",
    installation: { kind: "hosted", url: "https://mcp.higgsfield.ai/mcp", instructionsUrl: "https://higgsfield.ai/mcp" },
    authentication: { type: "oauth", detail: "Higgsfield account OAuth; active paid subscription and workspace credits required" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "elevenlabs", category: "media", name: "ElevenLabs",
    description: "Generate speech, voices, sound effects and transcriptions with ElevenLabs.",
    provider: { name: "ElevenLabs", logoUrl: "/provider-logos/elevenlabs.svg", type: "official" },
    documentationUrl: "https://elevenlabs.io/docs/eleven-api/resources/mcp-server",
    installation: { kind: "hosted", url: "https://api.elevenlabs.io/v1/mcp", instructionsUrl: "https://elevenlabs.io/docs/eleven-api/resources/mcp-server" },
    authentication: { type: "oauth", detail: "ElevenLabs workspace OAuth sign-in; regional residency endpoints available" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "figma", category: "design", name: "Figma",
    description: "Read Figma designs, components, variables and layout context for implementation.",
    provider: { name: "Figma", logoUrl: "/provider-logos/figma.svg", type: "official" },
    documentationUrl: "https://developers.figma.com/docs/figma-mcp-server/",
    installation: { kind: "hosted", url: "https://mcp.figma.com/mcp", instructionsUrl: "https://developers.figma.com/docs/figma-mcp-server/" },
    authentication: { type: "oauth", detail: "Figma OAuth sign-in; subject to Figma client catalog approval and plan seat permissions" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "cloudflare", category: "cloud", name: "Cloudflare",
    description: "Search Cloudflare documentation and manage Workers, storage and account resources.",
    provider: { name: "Cloudflare", logoUrl: "/provider-logos/cloudflare.svg", type: "official" },
    documentationUrl: "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/",
    installation: { kind: "hosted", url: "https://mcp.cloudflare.com/mcp", instructionsUrl: "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/" },
    authentication: { type: "oauth", detail: "OAuth sign-in or a Cloudflare API token as a bearer token" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "vercel", category: "cloud", name: "Vercel",
    description: "Search Vercel documentation and inspect projects, deployments and build logs.",
    provider: { name: "Vercel", logoUrl: "/provider-logos/vercel.svg", type: "official" },
    documentationUrl: "https://vercel.com/docs/agent-resources/vercel-mcp",
    installation: { kind: "hosted", url: "https://mcp.vercel.com", instructionsUrl: "https://vercel.com/docs/agent-resources/vercel-mcp" },
    authentication: { type: "oauth", detail: "Vercel OAuth for project and deployment tools (approved clients; docs search works without auth)" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "firecrawl", category: "search", name: "Firecrawl",
    description: "Search the web and scrape, crawl and extract structured content from pages.",
    provider: { name: "Firecrawl", logoUrl: "/provider-logos/firecrawl.svg", type: "official" },
    documentationUrl: "https://docs.firecrawl.dev/mcp-server",
    installation: { kind: "hosted", url: "https://mcp.firecrawl.dev/v2/mcp", instructionsUrl: "https://docs.firecrawl.dev/mcp-server" },
    authentication: { type: "bearer", environmentVariable: "FIRECRAWL_API_KEY", detail: "FIRECRAWL_API_KEY as a bearer token, OAuth at /v2/mcp-oauth, or limited keyless search and scrape" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http", "stdio"] },
  },
  {
    id: "exa", category: "search", name: "Exa",
    description: "Search the web and fetch page contents and code context with Exa.",
    provider: { name: "Exa", logoUrl: "/provider-logos/exa.svg", type: "official" },
    documentationUrl: "https://exa.ai/docs/get-started/exa-mcp",
    installation: { kind: "hosted", url: "https://mcp.exa.ai/mcp", instructionsUrl: "https://exa.ai/docs/get-started/exa-mcp" },
    authentication: { type: "api-key", environmentVariable: "EXA_API_KEY", detail: "x-api-key header, OAuth via ?login, or limited keyless search and fetch" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http", "stdio"] },
  },
  {
    id: "tavily", category: "search", name: "Tavily",
    description: "Search, extract, map and crawl the web with Tavily.",
    provider: { name: "Tavily", logoUrl: "/provider-logos/tavily.svg", type: "official" },
    documentationUrl: "https://docs.tavily.com/documentation/mcp",
    installation: { kind: "hosted", url: "https://mcp.tavily.com/mcp/", instructionsUrl: "https://docs.tavily.com/documentation/mcp" },
    authentication: { type: "oauth", environmentVariable: "TAVILY_API_KEY", detail: "OAuth sign-in or TAVILY_API_KEY as a bearer token (limited keyless mode via header)" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http", "stdio"] },
  },
  {
    id: "context7", category: "development", name: "Context7",
    description: "Fetch up-to-date, version-specific library documentation and code examples.",
    provider: { name: "Upstash", logoUrl: "/provider-logos/context7.svg", type: "official" },
    documentationUrl: "https://github.com/upstash/context7",
    installation: { kind: "hosted", url: "https://mcp.context7.com/mcp", instructionsUrl: "https://context7.com/docs/resources/all-clients" },
    authentication: { type: "oauth", environmentVariable: "CONTEXT7_API_KEY", detail: "OAuth at /mcp/oauth or CONTEXT7_API_KEY as a bearer token for higher rate limits" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http", "stdio"] },
  },
  {
    id: "stripe", category: "development", name: "Stripe",
    description: "Search Stripe documentation and manage customers, payments, products and invoices.",
    provider: { name: "Stripe", logoUrl: "/provider-logos/stripe.svg", type: "official" },
    documentationUrl: "https://docs.stripe.com/mcp",
    installation: { kind: "hosted", url: "https://mcp.stripe.com", instructionsUrl: "https://docs.stripe.com/mcp" },
    authentication: { type: "oauth", detail: "OAuth sign-in or a Stripe agent API key as a bearer token" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "posthog", category: "development", name: "PostHog",
    description: "Query product analytics, feature flags, experiments and error tracking in PostHog.",
    provider: { name: "PostHog", logoUrl: "/provider-logos/posthog.svg", type: "official" },
    documentationUrl: "https://posthog.com/docs/model-context-protocol",
    installation: { kind: "hosted", url: "https://mcp.posthog.com/mcp", instructionsUrl: "https://posthog.com/docs/model-context-protocol" },
    authentication: { type: "oauth", detail: "OAuth sign-in or personal API key with MCP Server preset as bearer (EU endpoint: mcp-eu.posthog.com/mcp)" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "supabase", category: "data", name: "Supabase",
    description: "Manage Supabase projects, run SQL, inspect schemas and read logs.",
    provider: { name: "Supabase", logoUrl: "/provider-logos/supabase.svg", type: "official" },
    documentationUrl: "https://supabase.com/docs/guides/ai-tools/mcp",
    installation: { kind: "hosted", url: "https://mcp.supabase.com/mcp", instructionsUrl: "https://supabase.com/docs/guides/ai-tools/mcp" },
    authentication: { type: "oauth", detail: "OAuth 2.1 sign-in or personal access token as bearer; supports ?project_ref= and ?read_only=true scoping" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "neon", category: "data", name: "Neon",
    description: "Manage Neon Postgres projects and branches, run SQL and plan migrations.",
    provider: { name: "Neon", logoUrl: "/provider-logos/neon.svg", type: "official" },
    documentationUrl: "https://neon.com/docs/ai/neon-mcp-server",
    installation: { kind: "hosted", url: "https://mcp.neon.tech/mcp", instructionsUrl: "https://neon.com/docs/ai/neon-mcp-server" },
    authentication: { type: "oauth", detail: "OAuth sign-in or a Neon API key as a bearer token; intended for development and testing" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "huggingface", category: "data", name: "Hugging Face",
    description: "Search Hugging Face models, datasets, Spaces and papers, and use community tools.",
    provider: { name: "Hugging Face", logoUrl: "/provider-logos/huggingface.svg", type: "official" },
    documentationUrl: "https://huggingface.co/docs/hub/hf-mcp-server",
    installation: { kind: "hosted", url: "https://huggingface.co/mcp", instructionsUrl: "https://huggingface.co/docs/hub/hf-mcp-server" },
    authentication: { type: "oauth", detail: "OAuth sign-in via ?login or a Hugging Face token as a bearer token" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
  {
    id: "atlassian", category: "collaboration", name: "Atlassian",
    description: "Search and update Jira issues, Confluence pages and Bitbucket work in Atlassian Cloud.",
    provider: { name: "Atlassian", logoUrl: "/provider-logos/atlassian.svg", type: "official" },
    documentationUrl: "https://developer.atlassian.com/cloud/rovo-mcp",
    installation: { kind: "hosted", url: "https://mcp.atlassian.com/v2/mcp", instructionsUrl: "https://developer.atlassian.com/cloud/rovo-mcp" },
    authentication: { type: "oauth", detail: "OAuth 2.1 for Atlassian Cloud (Jira, Confluence, Bitbucket) or API token for headless use" },
    permissions: ["external-mcp", "outbound-network"],
    compatibility: { transports: ["http"] },
  },
];

export function findMcpCatalogEntry(id: string): McpCatalogEntry | undefined {
  return entries.find((entry) => entry.id === id);
}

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
