import path from "node:path";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { withFileLock } from "../util/fileLock.js";
import { createHash, randomUUID } from "node:crypto";
import type { HookDef, PenguinConfig, SkillConfig } from "../config/index.js";
import type { InstalledPlugin } from "../plugins/index.js";
import type { CodexSkill } from "../skills/codex.js";
import type { RuntimeId } from "./agent.js";

export function hookId(hook: HookDef) {
  return `hook:${createHash("sha256").update(JSON.stringify([hook.event, hook.command, hook.matcher])).digest("hex").slice(0, 20)}`;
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
   */
  scope?: "global" | "project" | "config";
  /** The project must enable this entry explicitly, whatever the runtime's default. */
  projectOptIn?: boolean;
  /** Plugins only: presentation metadata from the plugin manifest. */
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
export const SHARED_MCP_RUNTIMES = ["antigravity", "opencode"] as const;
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
  mcpScopes: Readonly<Record<string, "global" | "project">> = {}): Capability[] {
  const skill = (entry: SkillConfig, source: string, configured = false): Capability => ({
    id: `skill:${entry.id}`, type: "skill", name: entry.name, description: entry.description, source,
    origin: configured ? "configured" : "discovered",
    revision: configured ? createHash("sha256").update(JSON.stringify([entry.name, entry.instructions])).digest("hex") : undefined,
    supportedRuntimes: configured ? ["penguin", "codex", "opencode", "claude"] : ["penguin"], permissions: [],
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
      status: !plugin.compatible || plugin.error ? "incompatible" : !plugin.enabled ? "disabled"
        : plugin.permissions.every((permission) => plugin.grantedPermissions.includes(permission)) ? "available" : "missing-permission",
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
    ...(config.hooks ?? []).map((hook): Capability => ({
      id: hookId(hook),
      type: "hook", name: hook.event, source: "Penguin configuration", supportedRuntimes: ["penguin"],
      permissions: ["execute-shell"], status: "available",
    })),
  ];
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
 * OpenCode can also receive configured Penguin skills as prompt text (opt-in);
 * Antigravity receives none.
 */
export function acpCapabilitiesFor(runtime: SharedMcpRuntimeId): CapabilityAdapter {
  return (entry) => {
    if (entry.type === "mcp") return entry.supportedRuntimes.includes(runtime) ? "default" : "unsupported";
    if (runtime === "opencode" && entry.type === "skill" && entry.origin === "configured") return "opt-in";
    return "unsupported";
  };
}
/** Legacy name: the Antigravity adapter. */
export const acpCapabilities: CapabilityAdapter = acpCapabilitiesFor("antigravity");
export const opencodeCapabilities: CapabilityAdapter = acpCapabilitiesFor("opencode");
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

export class CapabilityStore {
  private readonly file: string;
  constructor(home: string, workspace: string, runtime: RuntimeId) {
    const key = createHash("sha256").update(path.resolve(workspace)).digest("hex");
    this.file = path.join(home, "capabilities", `${key}.${runtime}.json`);
  }

  async read(): Promise<Choices> {
    try {
      const data = JSON.parse(await readFile(this.file, "utf8"));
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

  /** Enable entries that this project has not decided on yet; explicit choices are kept. */
  async grant(ids: readonly string[]) {
    if (!ids.length) return;
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await withFileLock(this.file + ".lock", async () => {
      const choices = await this.read();
      const missing = ids.filter((id) => choices[id] === undefined);
      if (!missing.length) return;
      for (const id of missing) choices[id] = true;
      const temp = this.file + "." + randomUUID();
      await writeFile(temp, JSON.stringify(choices), { mode: 0o600, flag: "wx" });
      try { await rename(temp, this.file); }
      finally { await rm(temp, { force: true }); }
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
      const temp = this.file + "." + randomUUID();
      await writeFile(temp, JSON.stringify(choices), { mode: 0o600, flag: "wx" });
      try { await rename(temp, this.file); }
      finally { await rm(temp, { force: true }); }
      return { saved: true, entry: result };
    });
  }
}
