import path from "node:path";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { withFileLock } from "../util/fileLock.js";
import { createHash, randomUUID } from "node:crypto";
import type { HookDef, PenguinConfig, SkillConfig } from "../config/index.js";
import type { InstalledPlugin } from "../plugins/index.js";
import type { CodexSkill } from "../skills/codex.js";
import type { RuntimeId } from "./agent.js";
import { HOOK_EVENTS, type HookEvent } from "../hooks/index.js";

/** Identity of a hook. A plugin's hook includes the plugin, so its switch never moves to another source's hook. */
export function hookId(hook: HookDef & { pluginId?: string }) {
  return `hook:${createHash("sha256").update(JSON.stringify([hook.event, hook.command, hook.matcher,
    ...(hook.pluginId ? [hook.pluginId] : [])])).digest("hex").slice(0, 20)}`;
}

export type HookScope = "global" | "project" | "config" | "plugin";
export interface HookSource {
  hook: HookDef & { pluginId?: string; claudeEvent?: string };
  scope: HookScope;
  /** False holds a project hook back until its folder is trusted. */
  trusted?: boolean;
}
const HOOK_SOURCE_LABELS = { global: "All projects", project: "This project", config: "penguin.json" };

/**
 * Hooks of every user-controlled source, in run order. They add up; no source
 * replaces another. The same hook in two sources is kept once, as the user's
 * own, so an untrusted project cannot hold back the user's copy. Project hooks
 * run first: the user's hooks then check the final tool arguments.
 */
export function hookSources(layers: { user: readonly HookDef[]; project: readonly HookDef[] }, global: readonly HookDef[] = [],
  trusted = false): HookSource[] {
  const seen = new Set<string>();
  const take = (hooks: readonly HookDef[], scope: HookScope, allowed = true) => hooks.flatMap((hook): HookSource[] => {
    const id = hookId(hook);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ hook, scope, trusted: allowed }];
  });
  const desktop = take(global, "global");
  const user = take(layers.user, "config");
  return [...take(layers.project, "project", trusted), ...user, ...desktop];
}

/** The user's hooks plus each installed plugin's, active or not. */
export function withPluginHooks(sources: readonly HookSource[], installed: readonly InstalledPlugin[]): HookSource[] {
  return [...sources, ...installed.flatMap((plugin) => (plugin.hooks ?? [])
    .map((hook): HookSource => ({ hook: { ...hook, pluginId: plugin.id }, scope: "plugin" })))];
}

export interface Capability {
  requires?: string[];
  conflicts?: string[];
  origin?: "configured" | "discovered";
  revision?: string;
  id: string;
  type: "skill" | "plugin" | "mcp" | "hook";
  name: string;
  description?: string;
  source: string;
  version?: string;
  supportedRuntimes: RuntimeId[];
  permissions: string[];
  authentication?: string;
  status: "available" | "disabled" | "untrusted" | "incompatible" | "missing-permission" | "conflict";
  /**
   * MCP only: where the definition lives. `global` desktop servers belong to
   * the user profile and are opt-in per project; `project` are legacy desktop
   * entries bound to this workspace; `config` comes from penguin.json.
   * Hooks use the same names, plus `plugin`.
   */
  scope?: HookScope;
  /** The project must enable this entry explicitly, whatever the runtime's default. */
  projectOptIn?: boolean;
  /** Plugins (and the hooks they contribute). The fields below are plugin presentation metadata. */
  pluginId?: string;
  displayName?: string;
  iconPath?: string;
  author?: InstalledPlugin["author"];
  homepage?: string;
  repository?: string;
  license?: string;
  keywords?: string[];
  /** Plugins only: contributed MCP servers (names and transports, never credentials). */
  mcpServers?: Array<{ name: string; transport: "stdio" | "http" }>;
  /** Plugins only: contributed helper agents. */
  agents?: Array<{ name: string; color?: string; pluginId?: string }>;
}

/** Runtimes that can receive a desktop HTTPS MCP server over their own protocol. */
export const SHARED_MCP_RUNTIMES = ["antigravity", "opencode", "muse"] as const;
export type SharedMcpRuntimeId = typeof SHARED_MCP_RUNTIMES[number];

function isShareableHttpsUrl(url: unknown): boolean {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch { return false; }
}

/**
 * Build an inventory over existing configuration owners without loading instructions or credentials.
 * `sharedMcp` maps a server name to the runtimes it is shared with; a plain set of names
 * means the legacy Antigravity-only sharing.
 */
export function capabilityInventory(config: PenguinConfig, discovered: readonly CodexSkill[], installed: readonly InstalledPlugin[],
  sharedMcp: ReadonlySet<string> | ReadonlyMap<string, readonly SharedMcpRuntimeId[]> = new Set(),
  mcpScopes: Readonly<Record<string, "global" | "project">> = {},
  hooks: readonly HookSource[] = hookSources({ user: config.hooks ?? [], project: [] })): Capability[] {
  const pluginStatus = (plugin: InstalledPlugin): Capability["status"] => !plugin.compatible || plugin.error ? "incompatible"
    : !plugin.enabled ? "disabled"
      : plugin.permissions.every((permission) => plugin.grantedPermissions.includes(permission)) ? "available" : "missing-permission";
  const skill = (entry: SkillConfig, source: string, configured = false): Capability => ({
    id: `skill:${entry.id}`, type: "skill", name: entry.name, description: entry.description, source,
    origin: configured ? "configured" : "discovered",
    revision: configured ? createHash("sha256").update(JSON.stringify([entry.name, entry.instructions])).digest("hex") : undefined,
    supportedRuntimes: configured ? ["penguin", "codex", "opencode", "claude", "muse"] : ["penguin"], permissions: [],
    status: entry.enabled === false ? "disabled" : "available",
  });
  const result: Capability[] = [
    ...(config.skills ?? []).map((entry) => skill(entry, "Penguin configuration", true)),
    ...discovered.map((entry) => {
      const capability = skill(entry, entry.sourcePath);
      if (!entry.trusted) capability.status = "untrusted";
      return capability;
    }),
    ...installed.map((plugin): Capability => ({
      id: `plugin:${plugin.id}`, type: "plugin", name: plugin.name, description: plugin.description,
      source: plugin.format === "openai" ? "Imported OpenAI plugin"
        : plugin.format === "claude-code" ? "Imported Claude Code plugin" : "Installed Penguin plugin",
      requires: plugin.commands?.filter((command) => !plugin.skills?.some(({ id }) => id === command.skillId))
        .map((command) => `skill:${command.skillId}`),
      version: plugin.version, supportedRuntimes: plugin.compatible ? ["penguin"] : [], permissions: plugin.permissions,
      status: pluginStatus(plugin),
      pluginId: plugin.id,
      ...(plugin.displayName ? { displayName: plugin.displayName } : {}),
      ...(plugin.iconPath ? { iconPath: plugin.iconPath } : {}),
      ...(plugin.author ? { author: plugin.author } : {}),
      ...(plugin.homepage ? { homepage: plugin.homepage } : {}),
      ...(plugin.repository ? { repository: plugin.repository } : {}),
      ...(plugin.license ? { license: plugin.license } : {}),
      ...(plugin.keywords?.length ? { keywords: plugin.keywords } : {}),
      ...(plugin.mcpServers?.length ? { mcpServers: plugin.mcpServers.map(({ name, transport }) => ({ name, transport })) } : {}),
      ...(plugin.agents?.length ? { agents: plugin.agents.map(({ name, color, pluginId }) => ({ name,
        ...(color ? { color } : {}), ...(pluginId ? { pluginId } : {}) })) } : {}),
    })),
    ...Object.entries(config.mcpServers ?? {}).map(([name, server]): Capability => ({
      id: `mcp:${name}`, type: "mcp", name, description: server.transport === "http" ? "Remote MCP server" : "Local MCP process",
      source: server.catalogId ?? "Penguin configuration",
      // Shared runtimes reach HTTPS servers directly and local servers through the desktop's loopback proxy.
      supportedRuntimes: (server.transport === "http" && isShareableHttpsUrl(server.url)) ||
        (server.transport === "stdio" && Boolean(server.command?.trim()))
        ? ["penguin", ...sharedWith(sharedMcp, name)] : ["penguin"],
      permissions: ["external-mcp"],
      authentication: server.authType ?? (server.authEnv ? "environment" : "none"),
      status: server.disabled ? "disabled" : "available",
      scope: Object.hasOwn(mcpScopes, name) ? mcpScopes[name] : "config",
      ...(Object.hasOwn(mcpScopes, name) && mcpScopes[name] === "global" ? { projectOptIn: true, source: server.catalogId ?? "Desktop (all projects)" } : {}),
    })),
  ];
  const hookIds = new Set<string>();
  for (const { hook, scope, trusted } of withPluginHooks(hooks, installed)) {
    const id = hookId(hook);
    // One switch covers repeated entries of the same hook.
    if (hookIds.has(id)) continue;
    hookIds.add(id);
    const plugin = scope === "plugin" ? installed.find((item) => item.id === hook.pluginId)! : undefined;
    result.push({
      id, type: "hook", name: hook.event, scope, supportedRuntimes: ["penguin"], permissions: ["execute-shell"],
      source: scope === "plugin" ? plugin!.displayName ?? plugin!.name : HOOK_SOURCE_LABELS[scope],
      ...(plugin ? { pluginId: plugin.id, requires: [`plugin:${plugin.id}`] } : {}),
      status: plugin ? pluginStatus(plugin) : trusted === false ? "untrusted"
        : HOOK_EVENTS.includes(hook.event as HookEvent) ? "available" : "incompatible",
    });
  }
  const entries = new Map<string, Capability>();
  for (const entry of result) {
    entries.set(entry.id, entries.has(entry.id) ? { ...entry, status: "conflict" } : entry);
  }
  return [...entries.values()];
}

function sharedWith(shared: ReadonlySet<string> | ReadonlyMap<string, readonly SharedMcpRuntimeId[]>, name: string): SharedMcpRuntimeId[] {
  if (shared instanceof Map) return SHARED_MCP_RUNTIMES.filter((runtime) => shared.get(name)?.includes(runtime));
  return (shared as ReadonlySet<string>).has(name) ? ["antigravity"] : [];
}

export type CapabilityAdapter = (entry: Capability) => "default" | "opt-in" | "unsupported" | "vendor-managed";

export const nativeCapabilities: CapabilityAdapter = () => "default";
export const codexCapabilities: CapabilityAdapter = (entry) =>
  entry.type === "skill" && entry.origin === "configured" ? "opt-in" : "vendor-managed";

/**
 * ACP runtimes receive only MCP servers shared with that runtime: HTTPS
 * servers directly and local (stdio) servers through the desktop's loopback proxy.
 * OpenCode and Muse Code can also receive configured Penguin skills as prompt text (opt-in);
 * Antigravity receives none.
 */
export function acpCapabilitiesFor(runtime: SharedMcpRuntimeId): CapabilityAdapter {
  return (entry) => {
    if (entry.type === "mcp") return entry.supportedRuntimes.includes(runtime) ? "default" : "unsupported";
    if ((runtime === "opencode" || runtime === "muse") && entry.type === "skill" && entry.origin === "configured") return "opt-in";
    return "unsupported";
  };
}
/** Legacy name: the Antigravity adapter. */
export const acpCapabilities: CapabilityAdapter = acpCapabilitiesFor("antigravity");
export const opencodeCapabilities: CapabilityAdapter = acpCapabilitiesFor("opencode");
export const museCapabilities: CapabilityAdapter = acpCapabilitiesFor("muse");
/**
 * Claude Code keeps its own MCP servers, plugins, hooks and skills. Configured
 * Penguin skills can be opted in; they are sent as additional prompt text.
 */
export const claudeCapabilities: CapabilityAdapter = (entry) =>
  entry.type === "skill" && entry.origin === "configured" ? "opt-in" : "vendor-managed";

type Choices = Record<string, boolean | string>;
export interface ResolvedCapability extends Capability {
  state: "active" | "disabled" | "unsupported" | "vendor-managed";
  reason?: Exclude<Capability["status"], "available"> | "runtime" | "vendor" | "opt-in" | "dependency" | "user";
  toggleable: boolean;
}

export function resolveCapabilities(entries: readonly Capability[], adapter: CapabilityAdapter, choices: Choices = {}) {
  const resolved = new Map<string, ResolvedCapability>();
  const visiting = new Set<string>();
  const inventory = new Map(entries.map((entry) => [entry.id, entry]));
  function visit(entry: Capability): ResolvedCapability {
    const saved = resolved.get(entry.id);
    if (saved) return saved;
    const mode = adapter(entry);
    const result: ResolvedCapability = { ...entry, state: "disabled", toggleable: false };
    if (mode === "vendor-managed" || mode === "unsupported") {
      result.state = mode;
      result.reason = mode === "vendor-managed" ? "vendor" : "runtime";
    } else if (entry.status !== "available") result.reason = entry.status;
    else if (visiting.has(entry.id)) return { ...result, reason: "dependency" };
    else {
      visiting.add(entry.id);
      const dependencyMissing = entry.requires?.some((id) => !inventory.has(id) || visit(inventory.get(id)!).state !== "active");
      visiting.delete(entry.id);
      result.toggleable = true;
      if (choices[entry.id] === false) result.reason = "user";
      else if (dependencyMissing) result.reason = "dependency";
      else if ((mode === "opt-in" || entry.projectOptIn) && choices[entry.id] !== (entry.revision ?? true)) result.reason = "opt-in";
      else result.state = "active";
    }
    resolved.set(entry.id, result);
    return result;
  }
  const results = entries.map(visit);
  const conflicts = new Set<string>();
  for (const entry of results) if (entry.state === "active") {
    for (const id of entry.conflicts ?? []) if (resolved.get(id)?.state === "active") {
      conflicts.add(id);
      conflicts.add(entry.id);
    }
  }
  for (const id of conflicts) Object.assign(resolved.get(id)!, { state: "disabled", reason: "conflict" });
  // Dependencies were visited first, so propagate conflicts in insertion order.
  for (const entry of resolved.values()) if (entry.state === "active" &&
      entry.requires?.some((id) => resolved.get(id)?.state !== "active")) {
    entry.state = "disabled";
    entry.reason = "dependency";
  }
  return results;
}

/**
 * Carry every project's on/off choice from a hook's old ID to its new one after
 * an edit, so editing never switches a hook back on. The old choice is kept.
 */
export async function carryHookChoices(home: string, from: string, to: string): Promise<void> {
  if (from === to) return;
  const folder = path.join(home, "capabilities");
  const files = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of files.filter((item) => /^[0-9a-f]{64}\.[a-z-]+\.json$/.test(item))) {
    const file = path.join(folder, name);
    await withFileLock(file + ".lock", async () => {
      const choices = await readChoices(file);
      if (choices[from] === choices[to]) return;
      if (choices[from] === undefined) delete choices[to];
      else choices[to] = choices[from];
      await writeChoices(file, choices);
    });
  }
}

async function readChoices(file: string): Promise<Choices> {
  try {
    const data = JSON.parse(await readFile(file, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.values(data).some((value) => typeof value !== "boolean" && typeof value !== "string")) {
      throw new Error("Invalid runtime capability settings.");
    }
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

async function writeChoices(file: string, choices: Choices): Promise<void> {
  const temp = file + "." + randomUUID();
  await writeFile(temp, JSON.stringify(choices), { mode: 0o600, flag: "wx" });
  try { await rename(temp, file); }
  finally { await rm(temp, { force: true }); }
}

export class CapabilityStore {
  private readonly file: string;
  constructor(home: string, workspace: string, runtime: RuntimeId) {
    const key = createHash("sha256").update(path.resolve(workspace)).digest("hex");
    this.file = path.join(home, "capabilities", `${key}.${runtime}.json`);
  }

  read(): Promise<Choices> { return readChoices(this.file); }

  /** Enable entries that this project has not decided on yet; explicit choices are kept. */
  async grant(ids: readonly string[]) {
    if (!ids.length) return;
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await withFileLock(this.file + ".lock", async () => {
      const choices = await this.read();
      const missing = ids.filter((id) => choices[id] === undefined);
      if (!missing.length) return;
      for (const id of missing) choices[id] = true;
      await writeChoices(this.file, choices);
    });
  }

  async toggle(entries: Capability[], adapter: CapabilityAdapter, id: string, enabled: boolean) {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    return withFileLock(this.file + ".lock", async () => {
      const choices = await this.read();
      const entry = entries.find((item) => item.id === id);
      if (!entry) throw new Error("Unknown capability.");
      choices[id] = enabled ? entry.revision ?? true : false;
      const result = resolveCapabilities(entries, adapter, choices).find((item) => item.id === id)!;
      if (!result.toggleable || (enabled && result.state !== "active")) return { saved: false, entry: result };
      await writeChoices(this.file, choices);
      return { saved: true, entry: result };
    });
  }
}
