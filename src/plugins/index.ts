import { readBoundedFile, readTextFile } from "../util/fsx.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { VERSION } from "../version.js";
import { claudeComponents, distinctServerName, pluginMetadata, type PluginAuthor, type PluginMcpServer } from "./claude.js";
import { CODEX_MANIFEST, isPortableManifest, openAiComponents, PORTABLE_MANIFEST } from "./openai.js";
import { expandClaudePluginVars, expandOpenAiPluginVars } from "./markdown.js";
import type { McpServerDef } from "../mcp/index.js";
import type { SkillConfig } from "../config/index.js";
import type { SubagentDef } from "../subagents/index.js";
import { HOOK_EVENTS, type HookDef, type HookEvent } from "../hooks/index.js";
import { isSafeHookMatcher } from "../hooks/manager.js";
import { isInside } from "../util/pathContainment.js";

export const PLUGIN_MANIFEST = "penguin-plugin.json";
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_PLUGIN_BYTES = 25 * 1024 * 1024;
const MAX_PLUGIN_ENTRIES = 2000;
const MAX_PLUGIN_DEPTH = 32;
const CONTRIBUTIONS = new Set(["tools", "commands", "hooks", "ui", "agents", "mcp"]);
const PERMISSIONS = new Set([
  "tools.register", "commands.register", "hooks.register", "ui.register",
  "filesystem.read", "filesystem.write", "network", "shell.execute",
  "agents.register", "mcp.register",
]);
type Contribution = "tools" | "commands" | "hooks" | "ui" | "agents" | "mcp";

export interface PluginManifest {
  manifestVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  compatibility?: { minPenguinVersion?: string; maxPenguinVersion?: string };
  permissions: string[];
  contributes: Contribution[];
  commands?: Array<{ name: string; skillId: string; description?: string }>;
  hooks?: HookDef[];
  format?: "claude-code" | "openai";
  skills?: SkillConfig[];
  agents?: SubagentDef[];
  /** Parts of the plugin Penguin does not load, with the reason where it is not obvious. */
  ignored?: string[];
  displayName?: string;
  author?: PluginAuthor;
  homepage?: string;
  repository?: string;
  license?: string;
  keywords?: string[];
  documentationUrl?: string;
  /** Plugin-relative PNG or SVG icon. */
  iconPath?: string;
  /** Where the definition came from. */
  source?: "penguin" | "claude-code" | "openai";
  /** Plugin MCP servers, namespaced `plugin-<id>-<server>`. */
  mcpServers?: PluginMcpServer[];
  /** Installed plugin directory; set only for installed plugins. */
  pluginRoot?: string;
  /** Persistent per-plugin data directory (`<penguinHome>/plugin-data/<id>`). */
  pluginData?: string;
}

/**
 * Where an installed plugin came from, recorded at install time.
 * - `local`: a directory on this computer.
 * - `github` / `git`: a cloned repository (optionally a marketplace entry or subdirectory).
 * - `claude-import`: a plugin Claude Code installed under `~/.claude/plugins`.
 */
export interface PluginInstallOrigin {
  kind: "local" | "github" | "git" | "claude-import";
  /** The source as the user gave it (path, `owner/repo`, URL or catalog ID). */
  source?: string;
  repo?: string;
  url?: string;
  ref?: string;
  sha?: string;
  /** Commit that was installed, when known. */
  commit?: string;
  /** Repository-relative plugin directory. */
  path?: string;
  marketplace?: string;
  pluginName?: string;
  catalogId?: string;
  /** `installed_plugins.json` key of a Claude Code import. */
  claudeKey?: string;
}

const ORIGIN_KINDS = new Set(["local", "github", "git", "claude-import"]);
const ORIGIN_FIELDS = ["source", "repo", "url", "ref", "sha", "commit", "path", "marketplace", "pluginName", "catalogId", "claudeKey"] as const;

/** A validated copy of an install origin; throws for malformed values. */
export function validateInstallOrigin(value: unknown): PluginInstallOrigin {
  if (!object(value) || typeof value.kind !== "string" || !ORIGIN_KINDS.has(value.kind)) {
    throw new PluginRegistryError(400, "Invalid plugin install origin.");
  }
  const origin: PluginInstallOrigin = { kind: value.kind as PluginInstallOrigin["kind"] };
  for (const field of ORIGIN_FIELDS) {
    const item = value[field];
    if (item === undefined) continue;
    if (typeof item !== "string" || !item || item.length > 4096 || /[\u0000-\u001f\u007f]/.test(item)) {
      throw new PluginRegistryError(400, `Invalid plugin install origin ${field}.`);
    }
    origin[field] = item;
  }
  return origin;
}

/** Desktop URL of a plugin-relative PNG/SVG icon; undefined for invalid IDs or paths. */
export function pluginIconUrl(pluginId: string, iconPath?: string): string | undefined {
  if (!iconPath || typeof pluginId !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(pluginId) ||
      iconPath.length > 512 || iconPath.includes("\\") || iconPath.includes("\0") || path.posix.isAbsolute(iconPath) ||
      iconPath.split("/").some((part) => !part || part === "." || part === "..") || !/\.(?:png|svg)$/i.test(iconPath)) {
    return undefined;
  }
  return `/api/plugins/icon?id=${encodeURIComponent(pluginId)}&path=${encodeURIComponent(iconPath)}`;
}

interface PluginRecord {
  id: string;
  installedAt: string;
  enabled: boolean;
  grantedPermissions: string[];
  installOrigin?: PluginInstallOrigin;
}

interface PluginStore { version: 1; plugins: PluginRecord[] }

export interface InstalledPlugin extends PluginManifest {
  kind: "penguin";
  installedAt: string;
  enabled: boolean;
  grantedPermissions: string[];
  compatible: boolean;
  compatibilityError?: string;
  error?: string;
  installOrigin?: PluginInstallOrigin;
}

export class PluginRegistryError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

function invalid(message: string): never { throw new PluginRegistryError(400, message); }
function conflict(message: string): never { throw new PluginRegistryError(409, message); }
function missing(message: string): never { throw new PluginRegistryError(404, message); }

function versionTuple(value: unknown): number[] | undefined {
  if (typeof value !== "string" || !/^\d+\.\d+\.\d+$/.test(value)) return undefined;
  return value.split(".").map(Number);
}

function compareVersions(left: string, right: string): number {
  const a = versionTuple(left)!;
  const b = versionTuple(right)!;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** Check a parsed plugin registry; each entry's install origin is reduced to its known fields in place. */
function assertPluginStore(parsed: unknown): asserts parsed is PluginStore {
  if (!object(parsed) || parsed.version !== 1 || !Array.isArray(parsed.plugins)) throw new Error("Invalid plugin registry.");
  const ids = new Set<string>();
  for (const plugin of parsed.plugins) {
    if (!object(plugin) || typeof plugin.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(plugin.id) ||
        ids.has(plugin.id) || typeof plugin.enabled !== "boolean" || typeof plugin.installedAt !== "string" ||
        !Array.isArray(plugin.grantedPermissions) || plugin.grantedPermissions.some((item) => typeof item !== "string")) {
      throw new Error("Invalid plugin registry entry.");
    }
    if (plugin.installOrigin !== undefined) {
      try { plugin.installOrigin = validateInstallOrigin(plugin.installOrigin); }
      catch { throw new Error("Invalid plugin registry entry."); }
    }
    ids.add(plugin.id);
  }
}

function nonempty(value: unknown, max: number): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.trim().length <= max;
}

export function validatePluginManifest(input: unknown): PluginManifest {
  if (!object(input) || input.manifestVersion !== 1 ||
      typeof input.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.id) ||
      !nonempty(input.name, 100) || !versionTuple(input.version)) {
    invalid(`Plugin manifest must include manifestVersion 1, a valid id, name and X.Y.Z version.`);
  }
  if (input.description !== undefined && (typeof input.description !== "string" || input.description.length > 1000)) {
    invalid("Plugin description must be under 1,000 characters.");
  }
  const compatibility = input.compatibility;
  if (compatibility !== undefined && !object(compatibility)) invalid("Plugin compatibility must be an object.");
  if (object(compatibility)) {
    for (const field of ["minPenguinVersion", "maxPenguinVersion"] as const) {
      if (compatibility[field] !== undefined && !versionTuple(compatibility[field])) {
        invalid(`Plugin ${field} must use X.Y.Z version format.`);
      }
    }
    if (compatibility.minPenguinVersion && compatibility.maxPenguinVersion &&
        compareVersions(compatibility.minPenguinVersion as string, compatibility.maxPenguinVersion as string) > 0) {
      invalid("Plugin minimum Penguin version cannot exceed its maximum.");
    }
  }
  const permissions = input.permissions ?? [];
  if (!Array.isArray(permissions) || permissions.some((permission) => typeof permission !== "string" || !PERMISSIONS.has(permission)) ||
      new Set(permissions).size !== permissions.length) {
    invalid(`Plugin permissions must be unique supported values: ${[...PERMISSIONS].join(", ")}.`);
  }
  const contributes = input.contributes ?? [];
  if (!Array.isArray(contributes) || contributes.some((item) => typeof item !== "string" || !CONTRIBUTIONS.has(item)) ||
      new Set(contributes).size !== contributes.length) {
    invalid(`Plugin contributions must be unique supported values: ${[...CONTRIBUTIONS].join(", ")}.`);
  }
  let commands: PluginManifest["commands"];
  if (input.commands !== undefined) {
    if (!contributes.includes("commands") || !permissions.includes("commands.register") ||
        !Array.isArray(input.commands) || input.commands.length > 32) {
      invalid("Command aliases require the commands contribution and commands.register permission (up to 32 aliases).");
    }
    const names = new Set<string>();
    commands = input.commands.map((command: unknown) => {
      if (!object(command) || typeof command.name !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(command.name) ||
          names.has(command.name) || typeof command.skillId !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(command.skillId) ||
          (command.description !== undefined && !nonempty(command.description, 500))) {
        invalid("Each command alias needs a unique slash name, a skill ID, and an optional description (up to 500 characters).");
      }
      names.add(command.name);
      return { name: command.name, skillId: command.skillId,
        ...(typeof command.description === "string" ? { description: command.description.trim() } : {}) };
    });
  }
  let hooks: PluginManifest["hooks"];
  if (input.hooks !== undefined) {
    if (!contributes.includes("hooks") || !permissions.includes("hooks.register") || !permissions.includes("shell.execute") ||
        !Array.isArray(input.hooks) || input.hooks.length > 32) invalid("Plugin hooks require hooks.register and shell.execute permissions.");
    hooks = input.hooks.map((hook: unknown) => {
      if (!object(hook) || !HOOK_EVENTS.includes(hook.event as HookEvent) || !nonempty(hook.command, 4000) ||
          (hook.matcher !== undefined && (!nonempty(hook.matcher, 200) || !isSafeHookMatcher(hook.matcher))) ||
          (hook.timeoutMs !== undefined && (!Number.isInteger(hook.timeoutMs) || Number(hook.timeoutMs) < 50 || Number(hook.timeoutMs) > 60_000))) {
        invalid("Each plugin hook needs a supported event, shell command and safe matcher regex.");
      }
      return { event: hook.event as HookEvent, command: (hook.command as string).trim(),
        matcher: hook.matcher as string | undefined, timeoutMs: hook.timeoutMs as number | undefined };
    });
  }
  return {
    manifestVersion: 1,
    id: input.id,
    name: input.name.trim(),
    version: input.version as string,
    ...(input.description ? { description: input.description as string } : {}),
    ...(object(compatibility) ? { compatibility: {
      ...(compatibility.minPenguinVersion ? { minPenguinVersion: compatibility.minPenguinVersion as string } : {}),
      ...(compatibility.maxPenguinVersion ? { maxPenguinVersion: compatibility.maxPenguinVersion as string } : {}),
    } } : {}),
    permissions: [...permissions] as string[],
    contributes: [...contributes] as Contribution[],
    ...(commands ? { commands } : {}),
    ...(hooks ? { hooks } : {}),
  };
}

function compatibilityError(manifest: PluginManifest): string | undefined {
  const current = VERSION;
  if (manifest.compatibility?.minPenguinVersion && compareVersions(current, manifest.compatibility.minPenguinVersion) < 0) {
    return `Requires Penguin ${manifest.compatibility.minPenguinVersion} or newer.`;
  }
  if (manifest.compatibility?.maxPenguinVersion && compareVersions(current, manifest.compatibility.maxPenguinVersion) > 0) {
    return `Supports Penguin up to ${manifest.compatibility.maxPenguinVersion}.`;
  }
  return undefined;
}

/** Concrete component definitions for a plugin installed at `pluginRoot`. */
function materialize(manifest: PluginManifest, pluginRoot: string, pluginData: string): PluginManifest {
  const plugin = { ...manifest, pluginRoot, pluginData,
    ...(manifest.hooks ? { hooks: manifest.hooks.map((hook) => ({ ...hook, pluginId: manifest.id })) } : {}) };
  if (!manifest.format) return plugin;
  const vars = { pluginRoot, pluginData };
  const openai = manifest.format === "openai";
  const expand = (value: string) => openai ? expandOpenAiPluginVars(value, vars) : expandClaudePluginVars(value, vars);
  const pluginEnv = { CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PLUGIN_DATA: pluginData,
    ...(openai ? { PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: pluginData } : {}) };
  const expandRecord = (value?: Record<string, string>) =>
    value && Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
  const inside = (relative: string) => {
    const absolute = path.resolve(pluginRoot, relative);
    if (!isInside(pluginRoot, absolute)) invalid("Plugin component path escapes the plugin directory.");
    return absolute;
  };
  return {
    ...plugin,
    skills: manifest.skills?.map((skill) => ({ ...skill, instructions: expand(skill.instructions),
      ...(skill.sourcePath ? { sourcePath: inside(skill.sourcePath) } : {}) })),
    agents: manifest.agents?.map((agent) => ({ ...agent, prompt: expand(agent.prompt) })),
    // Commands keep their ${CLAUDE_PLUGIN_*} references; the shell expands them from env.
    hooks: plugin.hooks?.map((hook) => ({ ...hook, env: { ...(hook.env ?? {}), ...pluginEnv } })),
    mcpServers: manifest.mcpServers?.map((server) => ({
      ...server,
      ...(server.command ? { command: expand(server.command) } : {}),
      ...(server.args ? { args: server.args.map(expand) } : {}),
      ...(server.env ? { env: { ...expandRecord(server.env), ...pluginEnv } }
        : server.transport === "stdio" ? { env: pluginEnv } : {}),
      ...(server.url ? { url: expand(server.url) } : {}),
      ...(server.headers ? { headers: expandRecord(server.headers) } : {}),
    })),
  };
}

function claudeVersion(value: unknown): string {
  if (typeof value !== "string") return "0.0.0";
  return /^(\d+\.\d+\.\d+)/.exec(value.trim())?.[1] ?? (/^\d+\.\d+$/.test(value.trim()) ? `${value.trim()}.0` : "0.0.0");
}

const NATIVE_FIELDS = new Set(["$schema", "manifestVersion", "id", "name", "version", "description", "compatibility", "permissions",
  "contributes", "commands", "hooks", "displayName", "author", "homepage", "repository", "license", "keywords", "documentation", "documentationUrl"]);
const NATIVE_CONTRIBUTIONS = new Set(["commands", "hooks"]);

/** What a valid `penguin-plugin.json` names but Penguin has no loader for. */
function nativeIgnored(manifest: Record<string, unknown>, contributes: readonly string[]): string[] {
  return [
    ...contributes.filter((item) => !NATIVE_CONTRIBUTIONS.has(item))
      .map((item) => `contributes.${item} (not loaded from ${PLUGIN_MANIFEST})`),
    ...Object.keys(manifest).filter((key) => !NATIVE_FIELDS.has(key)).slice(0, 64)
      .map((key) => `${key.slice(0, 60)} (not supported in ${PLUGIN_MANIFEST})`),
  ];
}

/** Permissions and contributions for imported components. */
function componentAccess({ skills, agents, hooks, mcpServers }:
  Pick<Awaited<ReturnType<typeof claudeComponents>>, "skills" | "agents" | "hooks" | "mcpServers">) {
  const stdio = mcpServers.some((server) => server.transport === "stdio");
  const remote = mcpServers.some((server) => server.transport === "http");
  const permissions = [
    ...(skills.length ? ["commands.register"] : []),
    ...(agents.length ? ["agents.register"] : []),
    ...(hooks.length ? ["hooks.register"] : []),
    ...(mcpServers.length ? ["mcp.register"] : []),
    ...(hooks.length || stdio ? ["shell.execute"] : []),
    ...(remote ? ["network"] : []),
  ];
  const contributes: Contribution[] = [
    ...(skills.length ? ["commands" as const] : []), ...(agents.length ? ["agents" as const] : []),
    ...(hooks.length ? ["hooks" as const] : []), ...(mcpServers.length ? ["mcp" as const] : []),
  ];
  return { permissions, contributes };
}

/**
 * Read and validate the plugin manifest in `directory`: `penguin-plugin.json`,
 * a Claude Code `.claude-plugin/plugin.json`, or an OpenAI `plugin.json` /
 * `.codex-plugin/plugin.json`, in that order, with its components.
 */
export async function readPluginManifest(directory: string): Promise<PluginManifest> {
  const dirInfo = await fs.lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
  if (!dirInfo?.isDirectory() || dirInfo.isSymbolicLink()) invalid("Plugin directory must be a regular directory.");
  const realDirectory = await fs.realpath(directory);
  const file = path.join(realDirectory, PLUGIN_MANIFEST);
  const readManifest = async (filename: string) => {
    const info = await fs.lstat(filename).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) return undefined;
    if (!info.isFile() || info.nlink > 1 || info.size > MAX_MANIFEST_BYTES) invalid("Plugin manifest must be a regular file no larger than 256 KiB.");
    try { return { value: JSON.parse(await readTextFile(filename, { strictPath: true, maxBytes: MAX_MANIFEST_BYTES })) as unknown }; }
    catch (error) {
      if (error instanceof SyntaxError) invalid("Plugin manifest must contain valid JSON.");
      throw error;
    }
  };
  const native = await readManifest(file);
  if (native) {
    const manifest = validatePluginManifest(native.value);
    const ignored = nativeIgnored(native.value as Record<string, unknown>, manifest.contributes);
    for (const other of [".claude-plugin/plugin.json", CODEX_MANIFEST]) {
      if (await fs.lstat(path.join(realDirectory, other)).catch(() => undefined)) {
        ignored.push(`${other} (${PLUGIN_MANIFEST} is used instead)`);
      }
    }
    return { ...manifest, source: "penguin", ...pluginMetadata(native.value as Record<string, unknown>), ...(ignored.length ? { ignored } : {}) };
  }
  const claudeDir = path.join(realDirectory, ".claude-plugin");
  const claudeInfo = await fs.lstat(claudeDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!claudeInfo) {
    const openai = await readOpenAiManifest(realDirectory, readManifest);
    if (openai) return openai;
    invalid(`${PLUGIN_MANIFEST}, .claude-plugin/plugin.json, ${CODEX_MANIFEST} or an Agent Plugins ${PORTABLE_MANIFEST} is required.`);
  }
  if (!claudeInfo.isDirectory() || claudeInfo.isSymbolicLink()) invalid(".claude-plugin must be a regular directory.");
  const claude = (await readManifest(path.join(claudeDir, "plugin.json")))?.value;
  if (!object(claude) || typeof claude.name !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(claude.name)) {
    invalid("Claude plugin manifest needs a lowercase plugin name.");
  }
  const { skills, agents, hooks, mcpServers, ignored, metadata } = await claudeComponents(realDirectory, claude.name, claude)
    .catch((error: unknown) => invalid(error instanceof Error ? error.message : "Invalid Claude plugin components."));
  const { permissions, contributes } = componentAccess({ skills, agents, hooks, mcpServers });
  const description = typeof claude.description === "string" ? claude.description.trim().slice(0, 1000) : undefined;
  return { ...validatePluginManifest({ manifestVersion: 1, id: claude.name, name: claude.name,
    version: claudeVersion(claude.version), ...(description ? { description } : {}), permissions, contributes }),
    format: "claude-code", source: "claude-code", ...metadata, skills, agents,
    ...(hooks.length ? { hooks } : {}), ...(mcpServers.length ? { mcpServers } : {}), ignored };
}

/** The OpenAI plugin in `directory`; undefined when it has no OpenAI manifest. */
async function readOpenAiManifest(directory: string,
  readManifest: (file: string) => Promise<{ value: unknown } | undefined>): Promise<PluginManifest | undefined> {
  const folder = await fs.lstat(path.join(directory, ".codex-plugin")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (folder && (!folder.isDirectory() || folder.isSymbolicLink())) invalid(".codex-plugin must be a regular directory.");
  const codex = folder && await readManifest(path.join(directory, CODEX_MANIFEST));
  // Other tools also use a root plugin.json; next to a Codex manifest an unrelated one is not an error.
  const root = (await readManifest(path.join(directory, PORTABLE_MANIFEST)))?.value;
  const portable = isPortableManifest(root) ? root : undefined;
  if (!portable && !codex) return undefined;
  const { id, manifest, skills, mcpServers, ignored, metadata } = await openAiComponents(directory, { portable, codex: codex?.value })
    .catch((error: unknown) => invalid(error instanceof Error ? error.message : "Invalid OpenAI plugin components."));
  const description = typeof manifest.description === "string" ? manifest.description.trim().slice(0, 1000) : undefined;
  return { ...validatePluginManifest({ manifestVersion: 1, id, name: manifest.name, version: claudeVersion(manifest.version),
    ...(description ? { description } : {}), ...componentAccess({ skills, agents: [], hooks: [], mcpServers }) }),
    format: "openai", source: "openai", ...metadata, skills, ...(mcpServers.length ? { mcpServers } : {}), ignored };
}

/**
 * Plugins "a" (server "b-c") and "a-b" (server "c") both yield
 * `plugin-a-b-c`. The plugin installed first keeps the name, enabled or not,
 * so a tool approval can never move to another plugin's server.
 */
function distinctMcpNames(plugins: InstalledPlugin[]): InstalledPlugin[] {
  const taken = new Set<string>();
  const renamed = new Map<string, PluginMcpServer[]>();
  for (const plugin of [...plugins].sort((a, b) => a.installedAt.localeCompare(b.installedAt) || a.id.localeCompare(b.id))) {
    if (!plugin.mcpServers) continue;
    renamed.set(plugin.id, plugin.mcpServers.map((server) => {
      const name = taken.has(server.name) ? distinctServerName(server.name, plugin.id, server.pluginServer) : server.name;
      taken.add(name);
      return name === server.name ? server : { ...server, name };
    }));
  }
  return plugins.map((plugin) => renamed.has(plugin.id) ? { ...plugin, mcpServers: renamed.get(plugin.id) } : plugin);
}

export class PluginRegistry {
  private readonly home: string;
  private readonly root: string;
  private readonly storeFile: string;

  constructor(penguinHome: string) {
    this.home = penguinHome;
    this.root = path.join(penguinHome, "plugins");
    this.storeFile = path.join(this.root, "registry.json");
  }

  private async ensureRoot(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await fs.lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Plugin registry directory must be a regular directory.");
  }

  private async pluginManifest(id: string): Promise<PluginManifest> {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new Error("Invalid plugin ID in registry.");
    const directory = path.join(this.root, id);
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Plugin directory is unavailable or invalid.");
    const manifest = await this.manifestAt(directory);
    if (manifest.id !== id) invalid("Plugin manifest ID changed after installation.");
    return materialize(manifest, directory, path.join(this.home, "plugin-data", id));
  }

  private async readStore(): Promise<PluginStore> {
    await this.ensureRoot();
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.storeFile, "utf8"));
      assertPluginStore(parsed);
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, plugins: [] };
      throw error;
    }
  }

  private async writeStore(store: PluginStore): Promise<void> {
    await this.ensureRoot();
    const temp = `${this.storeFile}.tmp-${crypto.randomBytes(6).toString("hex")}`;
    await fs.writeFile(temp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(temp, this.storeFile);
    await fs.chmod(this.storeFile, 0o600);
  }

  private manifestAt(directory: string): Promise<PluginManifest> {
    return readPluginManifest(directory);
  }

  private async hydrate(record: PluginRecord): Promise<InstalledPlugin> {
    try {
      const manifest = await this.pluginManifest(record.id);
      const reason = compatibilityError(manifest);
      return { ...manifest, kind: "penguin", installedAt: record.installedAt,
        enabled: Boolean(record.enabled && !reason), grantedPermissions: record.grantedPermissions ?? [],
        compatible: !reason, ...(reason ? { compatibilityError: reason } : {}),
        ...(record.installOrigin ? { installOrigin: record.installOrigin } : {}) };
    } catch (error) {
      return { manifestVersion: 1, id: record.id, name: record.id, version: "0.0.0",
        permissions: [], contributes: [], kind: "penguin", installedAt: record.installedAt,
        enabled: false, grantedPermissions: record.grantedPermissions ?? [], compatible: false,
        compatibilityError: "Plugin manifest is unavailable or invalid.",
        error: error instanceof Error ? error.message : String(error),
        ...(record.installOrigin ? { installOrigin: record.installOrigin } : {}) };
    }
  }

  async get(id: string): Promise<InstalledPlugin | undefined> {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) return undefined;
    return (await this.list()).find((item) => item.id === id);
  }

  async list(): Promise<InstalledPlugin[]> {
    const store = await this.readStore();
    const result = await Promise.all(store.plugins.map((record) => this.hydrate(record)));
    return distinctMcpNames(result).sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Copy the plugin at `sourcePath` into the registry (disabled, no grants).
   * A top-level `.git` folder is skipped; symbolic links anywhere else are refused.
   */
  async install(sourcePath: string, origin?: PluginInstallOrigin): Promise<InstalledPlugin> {
    if (!path.isAbsolute(sourcePath) || sourcePath.length > 4096) invalid("Choose an absolute plugin directory path.");
    const installOrigin = origin === undefined ? undefined : validateInstallOrigin(origin);
    let selected: Awaited<ReturnType<typeof fs.lstat>>;
    try { selected = await fs.lstat(sourcePath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") invalid("The selected plugin directory no longer exists.");
      throw error;
    }
    if (!selected.isDirectory() || selected.isSymbolicLink()) invalid("Plugin installation requires a regular directory.");
    let source: string;
    try { source = await fs.realpath(sourcePath); }
    catch { invalid("The selected plugin directory is unavailable."); }
    const manifest = await this.manifestAt(source);
    const store = await this.readStore();
    if (store.plugins.some((item) => item.id === manifest.id)) conflict(`Plugin ${manifest.id} is already installed.`);
    await this.ensureRoot();
    const target = path.join(this.root, manifest.id);
    try { await fs.lstat(target); conflict(`Plugin ${manifest.id} already exists in the registry directory.`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const temp = path.join(this.root, `.install-${crypto.randomBytes(8).toString("hex")}`);
    let totalBytes = 0;
    let entriesCount = 0;
    const copy = async (from: string, to: string, depth = 0): Promise<void> => {
      if (depth > MAX_PLUGIN_DEPTH) invalid("Plugin directory nesting exceeds 32 levels.");
      const entries = await fs.readdir(from, { withFileTypes: true });
      await fs.mkdir(to, { recursive: true, mode: 0o700 });
      for (const entry of entries) {
        // Repository metadata of a cloned plugin is not part of the plugin.
        if (depth === 0 && entry.name === ".git") continue;
        entriesCount++;
        if (entriesCount > MAX_PLUGIN_ENTRIES) invalid("Plugin exceeds the 2,000 entry installation limit.");
        const src = path.join(from, entry.name);
        const dest = path.join(to, entry.name);
        const info = await fs.lstat(src);
        if (info.isSymbolicLink()) invalid("Plugin directories cannot contain symbolic links.");
        if (info.isDirectory()) await copy(src, dest, depth + 1);
        else if (info.isFile()) {
          totalBytes += info.size;
          if (totalBytes > MAX_PLUGIN_BYTES) invalid("Plugin exceeds the 25 MiB installation limit.");
          const { data } = await readBoundedFile(src, { strictPath: true, maxBytes: info.size });
          // Keep only the owner's execute bit, so bundled launchers start; never group, other, setuid or setgid.
          await fs.writeFile(dest, data, { mode: info.mode & 0o100 ? 0o700 : 0o600, flag: "wx" });
        } else invalid("Plugin directories may contain only regular files and folders.");
      }
    };
    try {
      await copy(source, temp);
      if (JSON.stringify(await this.manifestAt(temp)) !== JSON.stringify(manifest)) {
        invalid("Plugin definitions changed during installation. Review the source and retry.");
      }
      await fs.rename(temp, target);
      store.plugins.push({ id: manifest.id, installedAt: new Date().toISOString(), enabled: false, grantedPermissions: [],
        ...(installOrigin ? { installOrigin } : {}) });
      try { await this.writeStore(store); }
      catch (error) { await fs.rm(target, { recursive: true, force: true }); throw error; }
    } catch (error) {
      await fs.rm(temp, { recursive: true, force: true });
      throw error;
    }
    return (await this.list()).find((item) => item.id === manifest.id)!;
  }

  async setPermissions(id: string, granted: unknown): Promise<InstalledPlugin> {
    if (!Array.isArray(granted) || granted.some((item) => typeof item !== "string")) invalid("Granted permissions must be an array of permission names.");
    const store = await this.readStore();
    const record = store.plugins.find((item) => item.id === id);
    if (!record) missing(`Plugin not found: ${id}`);
    const manifest = await this.pluginManifest(id);
    if (granted.some((permission) => !manifest.permissions.includes(permission)) || new Set(granted).size !== granted.length) {
      invalid("Only unique permissions declared by the plugin can be granted.");
    }
    record.grantedPermissions = [...granted] as string[];
    if (record.enabled && manifest.permissions.some((permission) => !record.grantedPermissions.includes(permission))) record.enabled = false;
    await this.writeStore(store);
    return (await this.list()).find((item) => item.id === id)!;
  }

  async setEnabled(id: string, enabled: boolean): Promise<InstalledPlugin> {
    const store = await this.readStore();
    const record = store.plugins.find((item) => item.id === id);
    if (!record) missing(`Plugin not found: ${id}`);
    const manifest = await this.pluginManifest(id);
    const reason = compatibilityError(manifest);
    if (enabled && reason) conflict(reason);
    if (enabled && manifest.permissions.some((permission) => !record.grantedPermissions.includes(permission))) {
      conflict("Grant every requested plugin permission before enabling it.");
    }
    record.enabled = enabled;
    await this.writeStore(store);
    return (await this.list()).find((item) => item.id === id)!;
  }

  async uninstall(id: string): Promise<void> {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) invalid("Invalid plugin ID.");
    const store = await this.readStore();
    const index = store.plugins.findIndex((item) => item.id === id);
    if (index < 0) missing(`Plugin not found: ${id}`);
    const target = path.join(this.root, id);
    const trash = path.join(this.root, `.remove-${id}-${crypto.randomBytes(6).toString("hex")}`);
    let moved = false;
    try { await fs.rename(target, trash); moved = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    store.plugins.splice(index, 1);
    try { await this.writeStore(store); }
    catch (error) { if (moved) await fs.rename(trash, target); throw error; }
    if (moved) await fs.rm(trash, { recursive: true, force: true });
  }
}

export function activePluginComponents(plugins: InstalledPlugin[]) {
  const enabled = plugins.filter((plugin) => plugin.enabled && !plugin.error &&
    plugin.permissions.every((permission) => plugin.grantedPermissions.includes(permission)));
  // Capability keys ("skill:<id>", "subagent:<name>", "mcp:<name>") to plugin IDs, for usage attribution.
  const origins: Record<string, string> = {};
  const mcpServers: Record<string, McpServerDef> = {};
  for (const plugin of enabled) {
    for (const skill of plugin.skills ?? []) origins[`skill:${skill.id}`] = plugin.id;
    for (const agent of plugin.agents ?? []) origins[`subagent:${agent.name}`] = plugin.id;
    for (const server of plugin.mcpServers ?? []) {
      if (Object.hasOwn(mcpServers, server.name)) continue;
      const { pluginServer: _pluginServer, ...definition } = server;
      mcpServers[server.name] = definition;
      origins[`mcp:${server.name}`] = plugin.id;
    }
  }
  return {
    skills: enabled.flatMap((plugin) => plugin.skills ?? []),
    agents: enabled.flatMap((plugin) => plugin.agents ?? []),
    hooks: enabled.flatMap((plugin) => plugin.hooks ?? []),
    mcpServers,
    /** Installed directories of active plugins; the sandbox makes these readable, never writable. */
    pluginRoots: enabled.flatMap((plugin) => plugin.pluginRoot ? [plugin.pluginRoot] : []),
    origins,
  };
}
