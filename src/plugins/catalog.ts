// Curated plugin catalog for the desktop: well-known Claude Code and OpenAI
// plugins that install from their GitHub repositories, with bundled logos under
// /plugin-logos/. Installation state comes from the plugin registry.
import type { InstalledPlugin } from "./index.js";

export const PLUGIN_CATALOG_CATEGORIES = Object.freeze([
  { id: "development", name: "Development" },
  { id: "review", name: "Code review" },
  { id: "security", name: "Security" },
  { id: "design", name: "Design" },
  { id: "productivity", name: "Productivity" },
] as const);

export type PluginCatalogCategory = (typeof PLUGIN_CATALOG_CATEGORIES)[number]["id"];

export interface PluginCatalogEntry {
  id: string;
  name: string;
  description: string;
  category: PluginCatalogCategory;
  provider: { name: string; type: "official" | "community" };
  logoUrl: string;
  /** Which plugin format the entry uses; plugins of both kinds may share a name. */
  format: "claude-code" | "openai";
  featured?: boolean;
  /** A GitHub repository; `path` is the plugin folder inside it, `pluginName` its marketplace entry. */
  install: { kind: "github"; repo: string; pluginName: string; path?: string; ref?: string };
  homepage?: string;
  repository: string;
  documentationUrl?: string;
  license?: string;
  highlights?: string[];
}

export type PluginInstallationStatus = "enabled" | "installed" | "not-installed";

const OFFICIAL_REPO = "anthropics/claude-plugins-official";
const anthropic = { name: "Anthropic", type: "official" as const };

function official(id: string, name: string, category: PluginCatalogCategory, logo: string, description: string,
  highlights: string[]): PluginCatalogEntry {
  const tree = `https://github.com/${OFFICIAL_REPO}/tree/main/plugins/${id}`;
  return {
    id, name, description, category, format: "claude-code", provider: anthropic, logoUrl: `/plugin-logos/${logo}.svg`,
    install: { kind: "github", repo: OFFICIAL_REPO, pluginName: id, path: `plugins/${id}` },
    homepage: tree, repository: `https://github.com/${OFFICIAL_REPO}`, documentationUrl: `${tree}/README.md`, highlights,
  };
}

// Entries with skills only: plugin MCP servers cannot sign in with OAuth yet.
// Checked against openai/plugins at 9eb71b6f05d57134d5f7ec35875f9e6bf0338eb4.
const OPENAI_REPO = "openai/plugins";

function openai(pluginName: string, name: string, category: PluginCatalogCategory, logo: string, description: string,
  highlights: string[], provider: PluginCatalogEntry["provider"] = { name: "OpenAI", type: "official" },
  license = "MIT"): PluginCatalogEntry {
  const tree = `https://github.com/${OPENAI_REPO}/tree/main/plugins/${pluginName}`;
  return {
    id: `openai-${pluginName}`, name, description, category, format: "openai", provider, logoUrl: `/plugin-logos/${logo}.svg`,
    install: { kind: "github", repo: OPENAI_REPO, pluginName, path: `plugins/${pluginName}` },
    homepage: tree, repository: `https://github.com/${OPENAI_REPO}`, documentationUrl: tree, license, highlights,
  };
}

const entries: readonly PluginCatalogEntry[] = Object.freeze([
  {
    id: "egm", name: "Elephant-Goldfish Model", category: "development", format: "claude-code", featured: true,
    description: "Plan, build and review with a long-memory author (the elephant) and fresh-context reviewers (the goldfish) " +
      "that see only the work, never the conversation.",
    provider: { name: "Google LLC", type: "official" }, logoUrl: "/plugin-logos/egm.svg",
    install: { kind: "github", repo: "google/elephant-goldfish-model", pluginName: "egm" },
    homepage: "https://egm.dev", repository: "https://github.com/google/elephant-goldfish-model",
    documentationUrl: "https://github.com/google/elephant-goldfish-model/blob/main/docs/claude.md", license: "Apache-2.0",
    highlights: ["10 specialized reviewers", "9 EGM skills", "Fresh-eyes Goldfish isolation"],
  },
  {
    id: "superpowers", name: "Superpowers", category: "development", format: "claude-code", featured: true,
    description: "Structured engineering workflows with brainstorming, implementation planning, subagent execution and TDD discipline.",
    provider: { name: "Obra", type: "community" }, logoUrl: "/plugin-logos/superpowers.svg",
    install: { kind: "github", repo: "obra/superpowers", pluginName: "superpowers" },
    homepage: "https://github.com/obra/superpowers", repository: "https://github.com/obra/superpowers",
    documentationUrl: "https://github.com/obra/superpowers/blob/main/README.md", license: "MIT",
    highlights: ["Brainstorming & plans", "Subagent-driven development", "Strict TDD workflow"],
  },
  official("commit-commands", "Commit Commands", "productivity", "git-commit",
    "Git workflow commands to commit, push and open pull requests from a chat.",
    ["/commit", "/commit-push-pr", "Branch cleanup"]),
  official("code-review", "Code Review", "review", "code-review",
    "Automated pull request review with parallel specialized agents and confidence-scored findings.",
    ["Parallel review agents", "Confidence scoring", "Fewer false positives"]),
  official("pr-review-toolkit", "PR Review Toolkit", "review", "pr-review",
    "Focused review agents for comments, tests, error handling, type design, code quality and simplification.",
    ["Six review specialists", "Silent-failure hunting", "Test coverage analysis"]),
  official("feature-dev", "Feature Development", "development", "feature-dev",
    "A guided feature workflow: explore the codebase, design the architecture, implement and review.",
    ["Codebase explorer", "Architecture planning", "Built-in review"]),
  official("security-guidance", "Security Guidance", "security", "security",
    "Warns about risky patterns such as injection, unsafe deserialization and secrets while files are edited.",
    ["Edit-time hooks", "Common vulnerability patterns"]),
  official("claude-security", "Claude Security", "security", "claude-security",
    "Deep codebase security auditing to identify vulnerabilities and high-impact risks before shipping.",
    ["Security audit agents", "Vulnerability detection", "Remediation guidance"]),
  official("code-simplifier", "Code Simplifier", "review", "code-simplifier",
    "Reviews recently modified code for clarity, consistency and simpler abstractions without changing behavior.",
    ["Diff-focused cleanup", "Readability improvements", "Behavior preservation"]),
  official("claude-md-management", "CLAUDE.md Management", "productivity", "claude-md",
    "Audits, initializes and keeps repository CLAUDE.md project guidelines accurate as code evolves.",
    ["Project memory audit", "Actionable rule updates"]),
  official("claude-code-setup", "Claude Code Setup", "productivity", "code-setup",
    "Analyzes a repository to recommend matching hooks, MCP servers, permissions and workflow automations.",
    ["Repository setup scan", "Recommended automations"]),
  official("hookify", "Hookify", "productivity", "hookify",
    "Create lightweight lifecycle hooks from conversation feedback to prevent recurring mistakes automatically.",
    ["Conversation-driven rules", "Pre-edit & shell guards"]),
  official("mcp-server-dev", "MCP Server Dev", "development", "mcp-dev",
    "Build and validate high-quality MCP servers with typed tool schemas, auth and transport checks.",
    ["MCP server scaffolding", "Schema & protocol best practices"]),
  official("frontend-design", "Frontend Design", "design", "frontend-design",
    "Create distinctive, production-grade interfaces with deliberate typography, color and layout.",
    ["Design-first skill", "Production-ready UI"]),
  official("playground", "Playground", "design", "playground",
    "Generate interactive, self-contained HTML playgrounds for visual experiments, sandboxes and live prototypes.",
    ["Interactive HTML previews", "Rapid UI prototyping"]),
  official("ralph-loop", "Ralph Loop", "development", "ralph-loop",
    "Run iterative self-checking build and verification loops until objective exit criteria pass.",
    ["Iterative verification loop", "Autonomous milestone checks"]),
  official("code-modernization", "Code Modernization", "development", "modernize",
    "Assess legacy codebases, plan safe upgrades and migrate frameworks or APIs incrementally.",
    ["Migration planning", "Incremental refactoring"]),
  official("plugin-dev", "Plugin Development", "development", "plugin-dev",
    "A toolkit for building plugins: skills, commands, agents, hooks, MCP servers and manifests.",
    ["Plugin scaffolding", "Component guides", "Validation agents"]),
  official("skill-creator", "Skill Creator", "development", "skill-creator",
    "Create skills, refine their instructions and measure how well they work.",
    ["Skill authoring", "Test cases", "Performance benchmarks"]),
  official("math-olympiad", "Math Olympiad", "productivity", "math-olympiad",
    "Solve competition math problems and check proofs for gaps.",
    ["Competition problems", "Proof verification"]),
  openai("remotion", "Remotion", "design", "remotion",
    "Build and render videos with React, from animated scenes to captioned clips.",
    ["React compositions", "Audio and captions", "Video rendering"], { name: "Remotion", type: "official" }),
  openai("hyperframes", "HyperFrames", "design", "hyperframes",
    "Create video compositions with HTML and GSAP, or turn a website into a video.",
    ["HTML compositions", "GSAP animation", "Website capture"], { name: "HeyGen", type: "official" }, "Apache-2.0"),
  openai("build-web-apps", "Build Web Apps", "development", "web-apps",
    "OpenAI skills for building, reviewing and testing web apps.",
    ["Frontend testing & debugging", "React & shadcn/ui practices", "Stripe & Supabase guidance"]),
  openai("build-web-data-visualization", "Web Data Visualization", "design", "data-viz",
    "Design, critique, implement and test charts, maps, dashboards and diagrams for the web.",
    ["18 visualization skills", "Accessible charts", "D3, Canvas & three.js"]),
  openai("game-studio", "Game Studio", "development", "game-studio",
    "Design, prototype and playtest 2D and 3D browser games.",
    ["Phaser & three.js", "Sprite & asset pipelines", "Playtesting"]),
  openai("expo", "Expo", "development", "mobile-apps",
    "Build, deploy, upgrade and debug Expo and React Native apps.",
    ["Native UI", "Deployment & CI/CD", "SDK upgrades"], { name: "Expo", type: "official" }),
]);

export function findCatalogPlugin(id: string): PluginCatalogEntry | undefined {
  return entries.find((entry) => entry.id === id);
}

/** The installed plugin a catalog entry corresponds to: by recorded catalog ID, then by plugin ID. */
export function installedCatalogPlugin(entry: PluginCatalogEntry, installed: readonly InstalledPlugin[]): InstalledPlugin | undefined {
  return installed.find((plugin) => plugin.installOrigin?.catalogId === entry.id) ??
    installed.find((plugin) => plugin.id === entry.install.pluginName && (plugin.format === "openai") === (entry.format === "openai"));
}

export function pluginCatalog(installed: readonly InstalledPlugin[]) {
  return {
    categories: PLUGIN_CATALOG_CATEGORIES.map((category) => ({ ...category })),
    entries: entries.map((entry) => {
      const plugin = installedCatalogPlugin(entry, installed);
      const installationStatus: PluginInstallationStatus = !plugin ? "not-installed" : plugin.enabled ? "enabled" : "installed";
      return {
        ...entry, install: { ...entry.install }, ...(entry.highlights ? { highlights: [...entry.highlights] } : {}),
        installationStatus,
        ...(plugin ? { installedVersion: plugin.version, installedPluginId: plugin.id } : {}),
      };
    }),
  };
}
