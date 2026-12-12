import { createHash } from "node:crypto";
import type { PenguinConfig, SkillConfig } from "../config/index.js";
import type { InstalledPlugin } from "../plugins/index.js";
import type { CodexSkill } from "../skills/codex.js";
import type { RuntimeId } from "./agent.js";

interface Capability {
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
}

/** Build an inventory over existing configuration owners without loading instructions or credentials. */
export function capabilityInventory(config: PenguinConfig, discovered: readonly CodexSkill[], installed: readonly InstalledPlugin[], sharedMcp: ReadonlySet<string> = new Set()): Capability[] {
  const skill = (entry: SkillConfig, source: string): Capability => ({
    id: `skill:${entry.id}`, type: "skill", name: entry.name, description: entry.description, source,
    supportedRuntimes: ["penguin"], permissions: [], status: entry.enabled === false ? "disabled" : "available",
  });
  const result: Capability[] = [
    ...(config.skills ?? []).map((entry) => skill(entry, "Penguin configuration")),
    ...discovered.map((entry) => {
      const capability = skill(entry, entry.sourcePath);
      if (!entry.trusted) capability.status = "untrusted";
      return capability;
    }),
    ...installed.map((plugin): Capability => ({
      id: `plugin:${plugin.id}`, type: "plugin", name: plugin.name, description: plugin.description,
      source: plugin.format === "claude-code" ? "Imported Claude Code plugin" : "Installed Penguin plugin",
      version: plugin.version, supportedRuntimes: plugin.compatible ? ["penguin"] : [], permissions: plugin.permissions,
      status: !plugin.compatible || plugin.error ? "incompatible" : !plugin.enabled ? "disabled"
        : plugin.permissions.every((permission) => plugin.grantedPermissions.includes(permission)) ? "available" : "missing-permission",
    })),
    ...Object.entries(config.mcpServers ?? {}).map(([name, server]): Capability => ({
      id: `mcp:${name}`, type: "mcp", name, description: server.transport === "http" ? "Remote MCP server" : "Local MCP process",
      source: server.catalogId ?? "Penguin configuration",
      supportedRuntimes: sharedMcp.has(name) && server.transport === "http" && server.url?.startsWith("https:")
        ? ["penguin", "antigravity"] : ["penguin"],
      permissions: ["external-mcp"],
      authentication: server.authType ?? (server.authEnv ? "environment" : "none"),
      status: server.disabled ? "disabled" : "available",
    })),
    ...(config.hooks ?? []).map((hook): Capability => ({
      id: `hook:${createHash("sha256").update(JSON.stringify([hook.event, hook.command, hook.matcher])).digest("hex").slice(0, 20)}`,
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

export function matchCapabilities(entries: readonly Capability[], runtime: RuntimeId) {
  return entries.filter((entry) => entry.status === "available" && entry.supportedRuntimes.includes(runtime));
}
