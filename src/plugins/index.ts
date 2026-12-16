import { readBoundedFile, readTextFile } from "../util/fsx.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { VERSION } from "../version.js";
import { claudeComponents } from "./claude.js";
import type { SkillConfig } from "../config/index.js";
import type { SubagentDef } from "../subagents/index.js";
import { HOOK_EVENTS, type HookDef, type HookEvent } from "../hooks/index.js";

export const PLUGIN_MANIFEST = "penguin-plugin.json";
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_PLUGIN_BYTES = 25 * 1024 * 1024;
const MAX_PLUGIN_ENTRIES = 2000;
const MAX_PLUGIN_DEPTH = 32;
const CONTRIBUTIONS = new Set(["tools", "commands", "hooks", "ui"]);
const PERMISSIONS = new Set([
  "tools.register", "commands.register", "hooks.register", "ui.register",
  "filesystem.read", "filesystem.write", "network", "shell.execute",
  "agents.register",
]);

export interface PluginManifest {
  manifestVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  compatibility?: { minPenguinVersion?: string; maxPenguinVersion?: string };
  permissions: string[];
  contributes: Array<"tools" | "commands" | "hooks" | "ui">;
  commands?: Array<{ name: string; skillId: string; description?: string }>;
  hooks?: HookDef[];
  format?: "claude-code";
  skills?: SkillConfig[];
  agents?: SubagentDef[];
  ignored?: string[];
}

interface PluginRecord {
  id: string;
  installedAt: string;
  enabled: boolean;
  grantedPermissions: string[];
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
          (hook.matcher !== undefined && !nonempty(hook.matcher, 200)) ||
          (hook.timeoutMs !== undefined && (!Number.isInteger(hook.timeoutMs) || Number(hook.timeoutMs) < 50 || Number(hook.timeoutMs) > 60_000))) {
        invalid("Each plugin hook needs a supported event and shell command.");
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
    contributes: [...contributes] as PluginManifest["contributes"],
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

export class PluginRegistry {
  private readonly root: string;
  private readonly storeFile: string;

  constructor(penguinHome: string) {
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
    return manifest;
  }

  private async readStore(): Promise<PluginStore> {
    await this.ensureRoot();
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.storeFile, "utf8"));
      if (!object(parsed) || parsed.version !== 1 || !Array.isArray(parsed.plugins)) throw new Error("Invalid plugin registry.");
      const ids = new Set<string>();
      for (const plugin of parsed.plugins) {
        if (!object(plugin) || typeof plugin.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(plugin.id) ||
            ids.has(plugin.id) || typeof plugin.enabled !== "boolean" || typeof plugin.installedAt !== "string" ||
            !Array.isArray(plugin.grantedPermissions) || plugin.grantedPermissions.some((item) => typeof item !== "string")) {
          throw new Error("Invalid plugin registry entry.");
        }
        ids.add(plugin.id);
      }
      return parsed as unknown as PluginStore;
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

  private async manifestAt(directory: string): Promise<PluginManifest> {
    const file = path.join(directory, PLUGIN_MANIFEST);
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
    if (native) return validatePluginManifest(native.value);
    const claudeDir = path.join(directory, ".claude-plugin");
    const claudeInfo = await fs.lstat(claudeDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!claudeInfo?.isDirectory()) invalid(`${PLUGIN_MANIFEST} or .claude-plugin/plugin.json is required.`);
    const claude = (await readManifest(path.join(claudeDir, "plugin.json")))?.value;
    if (!object(claude) || typeof claude.name !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(claude.name)) {
      invalid("Claude plugin manifest needs a lowercase plugin name.");
    }
    const { skills, agents, ignored } = await claudeComponents(directory, claude.name, claude).catch((error: unknown) =>
      invalid(error instanceof Error ? error.message : "Invalid Claude plugin components."));
    const permissions = [...(skills.length ? ["commands.register"] : []), ...(agents.length ? ["agents.register"] : [])];
    return { ...validatePluginManifest({ manifestVersion: 1, id: claude.name, name: claude.name,
      version: claude.version ?? "0.0.0", description: claude.description, permissions,
      contributes: skills.length ? ["commands"] : [] }), format: "claude-code", skills, agents, ignored };
  }

  async list(): Promise<InstalledPlugin[]> {
    const store = await this.readStore();
    const result: InstalledPlugin[] = [];
    for (const record of store.plugins) {
      try {
        const manifest = await this.pluginManifest(record.id);
        const reason = compatibilityError(manifest);
        result.push({ ...manifest, kind: "penguin", installedAt: record.installedAt,
          enabled: Boolean(record.enabled && !reason), grantedPermissions: record.grantedPermissions ?? [],
          compatible: !reason, ...(reason ? { compatibilityError: reason } : {}) });
      } catch (error) {
        result.push({ manifestVersion: 1, id: record.id, name: record.id, version: "0.0.0",
          permissions: [], contributes: [], kind: "penguin", installedAt: record.installedAt,
          enabled: false, grantedPermissions: record.grantedPermissions ?? [], compatible: false,
          compatibilityError: "Plugin manifest is unavailable or invalid.",
          error: error instanceof Error ? error.message : String(error) });
      }
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
  }

  async install(sourcePath: string): Promise<InstalledPlugin> {
    if (!path.isAbsolute(sourcePath) || sourcePath.length > 4096) invalid("Choose an absolute plugin directory path.");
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
          await fs.writeFile(dest, data, { mode: 0o600, flag: "wx" });
        } else invalid("Plugin directories may contain only regular files and folders.");
      }
    };
    try {
      await copy(source, temp);
      if (JSON.stringify(await this.manifestAt(temp)) !== JSON.stringify(manifest)) {
        invalid("Plugin definitions changed during installation. Review the source and retry.");
      }
      await fs.rename(temp, target);
      store.plugins.push({ id: manifest.id, installedAt: new Date().toISOString(), enabled: false, grantedPermissions: [] });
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
  const enabled = plugins.filter((plugin) => plugin.enabled &&
    plugin.permissions.every((permission) => plugin.grantedPermissions.includes(permission)));
  // Capability keys ("skill:<id>", "subagent:<name>") to plugin IDs, for usage attribution.
  const origins: Record<string, string> = {};
  for (const plugin of enabled) {
    for (const skill of plugin.skills ?? []) origins[`skill:${skill.id}`] = plugin.id;
    for (const agent of plugin.agents ?? []) origins[`subagent:${agent.name}`] = plugin.id;
  }
  return {
    skills: enabled.flatMap((plugin) => plugin.skills ?? []),
    agents: enabled.flatMap((plugin) => plugin.agents ?? []),
    hooks: enabled.flatMap((plugin) => plugin.hooks ?? []),
    origins,
  };
}
