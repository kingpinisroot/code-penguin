import type { SkillConfig } from "../config/index.js";
import { pluginIconUrl, type InstalledPlugin } from "../plugins/index.js";
import { selectedSessionEvents } from "../sessions/variants.js";
import { skillIconUrl } from "../skills/icon.js";
import type { RuntimeId } from "../runtime/agent.js";
import type { SessionEvent } from "../sessions/index.js";
import { isChangeArtifact } from "../core/changes.js";
import { historyToolDisplay, storedActivities } from "../core/tool-display.js";

const COMMAND_NAME = /^[a-z][a-z0-9-]{0,62}(?::[a-z][a-z0-9-]{0,62})?$/;

export interface ChatCommand {
  name: string;
  kind: "continue" | "skill" | "plan" | "review" | "native";
  label: string;
  description: string;
  requiresSession: boolean;
  skillId?: string;
  pluginId?: string;
  /** Plugin-relative icon of the skill or, failing that, of its plugin. */
  iconPath?: string;
  /** Desktop URL of the icon: `iconPath`, or the own icon of a discovered skill. */
  iconUrl?: string;
  argumentHint?: string;
}

/** The icon shown for a plugin skill: its own icon, else the plugin's. */
export function skillIconPath(skill: Pick<SkillConfig, "iconPath">, plugin?: Pick<InstalledPlugin, "iconPath">): string | undefined {
  return skill.iconPath ?? plugin?.iconPath;
}

export function commandCatalog(skills: Array<SkillConfig & { location?: string }>, plugins: InstalledPlugin[], projectId?: string): ChatCommand[] {
  const commands = new Map<string, ChatCommand>();
  commands.set("continue", {
    name: "continue", kind: "continue", label: "Continue conversation",
    description: "Resume the current chat, optionally with a follow-up.", requiresSession: true,
  });
  commands.set("plan", { name: "plan", kind: "plan", label: "Plan a task",
    description: "Inspect the project and propose a plan with read-only tools.", requiresSession: false });
  commands.set("review", { name: "review", kind: "review", label: "Review code",
    description: "Review the requested code and report findings with read-only tools.", requiresSession: false });
  const native = [
    ["compact", "Compact context", "Use a shorter model context for this chat.", true],
    ["fork", "Fork conversation", "Create a separate chat with a handoff.", true],
    ["model", "Choose model", "Show the selection or set /model [provider] <model>.", false],
    ["subagent", "Delegate to a helper", "List helpers or run /subagent <name> <task>.", false],
    ["mcp", "MCP integrations", "List configured servers or use /mcp catalog.", false],
    ["plugins", "Installed plugins", "List installed plugins and their status.", false],
    ["save", "Save conversation", "Export this conversation as Markdown.", true],
    ["goal", "Conversation goal", "Show, set, or clear this chat’s goal.", true],
    ["reasoning", "Reasoning effort", "Show available modes or choose an effort for this chat.", false],
  ] as const;
  for (const [name, label, description, requiresSession] of native) {
    commands.set(name, { name, kind: "native", label, description, requiresSession });
  }
  const enabled = new Map(skills.filter((skill) => skill.enabled !== false).map((skill) => [skill.id, skill]));
  for (const [id, skill] of enabled) {
    if (COMMAND_NAME.test(id) && !commands.has(id)) {
      // Only discovered skills have a location; their icons come from the skill folder.
      const iconUrl = skill.location ? skillIconUrl(skill, skill.location === "project" ? projectId : undefined) : undefined;
      commands.set(id, { name: id, kind: "skill", label: skill.name, description: skill.description, requiresSession: false, skillId: id,
        ...(iconUrl ? { iconUrl } : {}) });
    }
  }
  for (const plugin of [...plugins].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!plugin.enabled || !plugin.grantedPermissions.includes("commands.register") ||
        !plugin.permissions.every((permission) => plugin.grantedPermissions.includes(permission))) continue;
    const pluginCommand = (name: string, skill: SkillConfig): ChatCommand => {
      const iconPath = skillIconPath(skill, plugin);
      const iconUrl = pluginIconUrl(plugin.id, iconPath);
      return { name, kind: "skill", label: skill.name, description: skill.description, requiresSession: false,
        skillId: skill.id, pluginId: plugin.id, ...(iconPath ? { iconPath } : {}), ...(iconUrl ? { iconUrl } : {}),
        ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}) };
    };
    for (const skill of plugin.skills ?? []) {
      if (!COMMAND_NAME.test(skill.id) || commands.has(skill.id)) continue;
      commands.set(skill.id, pluginCommand(skill.id, skill));
    }
    // A plugin's primary skill (`<id>:<id>`) is also reachable as `/<id>`.
    const primary = plugin.skills?.find((skill) => skill.id === `${plugin.id}:${plugin.id}`);
    if (primary && COMMAND_NAME.test(plugin.id) && !commands.has(plugin.id) && !enabled.has(plugin.id)) {
      commands.set(plugin.id, pluginCommand(plugin.id, primary));
    }
    for (const alias of plugin.commands ?? []) {
      const skill = enabled.get(alias.skillId);
      if (!skill || commands.has(alias.name)) continue;
      // The skill's own icon belongs to the plugin only when the plugin supplies the skill.
      const iconPath = skill.pluginId === plugin.id ? skillIconPath(skill, plugin) : plugin.iconPath;
      const iconUrl = pluginIconUrl(plugin.id, iconPath);
      commands.set(alias.name, {
        name: alias.name, kind: "skill", label: skill.name, description: alias.description ?? skill.description,
        requiresSession: false, skillId: skill.id, pluginId: plugin.id,
        ...(iconPath ? { iconPath } : {}), ...(iconUrl ? { iconUrl } : {}),
      });
    }
  }
  return [...commands.values()];
}

export function parseSlashPrompt(prompt: string) {
  const text = prompt.trimStart();
  const match = /^\/([a-z][a-z0-9-]{0,62}(?::[a-z][a-z0-9-]{0,62})?)(?=\s|$)/i.exec(text);
  return match && { name: match[1].toLowerCase(), args: text.slice(match[0].length).trim() };
}

export function parsePluginMention(prompt: string) {
  const text = prompt.trimStart();
  const match = /^@([a-z0-9][a-z0-9-]{0,62})(?=\s|$)/i.exec(text);
  return match && { id: match[1].toLowerCase(), args: text.slice(match[0].length).trim() };
}

export function chatMessage(sessionId: string, event: SessionEvent, eventIndex: number, hasPreviousUser: boolean) {
  if (event.type === "system" && event.runtimeHandoff) {
    return { id: `${sessionId}:${eventIndex}`, sessionId, eventIndex, role: "system" as const,
      runtimeHandoff: true, content: event.content ?? "", timestamp: event.timestamp, actions: [] };
  }
  if (event.role !== event.type || (event.type !== "user" && event.type !== "assistant" && event.type !== "tool")) return;
  const actions: Array<"copy" | "edit" | "fork" | "regenerate"> = [];
  // Background results are Code Penguin's message: they can be copied, not edited or forked from as the user's.
  const background = event.type === "user" && isBackgroundMarker(event.background);
  if (event.type !== "tool") {
    if (event.content) actions.push("copy");
    if (event.type === "user" && !background) actions.push("edit");
    if (!background) actions.push("fork");
    if (event.type === "assistant" && hasPreviousUser) actions.push("regenerate");
  }
  return {
    id: `${sessionId}:${eventIndex}`,
    sessionId, eventIndex, role: event.type, content: event.content ?? "", timestamp: event.timestamp, actions,
    ...(event.type === "assistant" ? {
      reasoning: typeof event.reasoning === "string" ? event.reasoning : undefined,
      responseModel: event.responseModel,
      toolCalls: event.tool_calls?.map((call, index) => ({ ...call, id: call.id || `history-${eventIndex}-${index}` })),
    } : {}),
    ...(event.type === "tool" ? { toolCallId: event.tool_call_id,
      ...(typeof event.completedAt === "string" && Number.isFinite(Date.parse(event.completedAt)) ? { completedAt: event.completedAt } : {}),
      ...(isChangeArtifact(event.changes) ? { changes: event.changes } : {}),
      // External-runtime activity rows (Codex), saved since activity contract revision 2.
      ...(Array.isArray(event.activities) ? { activities: storedActivities(event.activities) } : {}) } : {}),
    ...(event.type === "user" && event.command ? { command: event.command } : {}),
    ...(event.type === "user" && event.attachments?.length ? { attachments: event.attachments } : {}),
    ...(event.type === "user" && isGuidanceMarker(event.guidance) ? { guidance: { id: event.guidance.id } } : {}),
    ...(event.type === "user" && isBackgroundMarker(event.background) ? { background: event.background } : {}),
  };
}

function isBackgroundMarker(value: unknown): value is { taskIds: string[]; outcomes?: unknown[] } {
  const marker = value as { taskIds?: unknown; outcomes?: unknown } | null;
  return Boolean(marker && typeof marker === "object" && Array.isArray(marker.taskIds) &&
    marker.taskIds.every((id) => typeof id === "string") && (marker.outcomes === undefined || Array.isArray(marker.outcomes)));
}

function isGuidanceMarker(value: unknown): value is { id: string } {
  return Boolean(value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string");
}

/**
 * Stable conversation-turn ID: the message ID of the user event that began
 * the turn (`${sessionId}:${userEventIndex}`). Guidance messages begin turns too.
 */
export function turnIdFor(sessionId: string, userEventIndex: number): string {
  return `${sessionId}:${userEventIndex}`;
}

/** Use identical ownership and actions for committed live messages and transcript replay. */
export function segmentMessage(item: NonNullable<ReturnType<typeof chatMessage>>, event: SessionEvent,
  runtime: RuntimeId, segmented: boolean, historical = false) {
  const actions = item.actions.filter((action) => {
    if (action === "copy") return true;
    if (runtime !== "penguin" || historical) return false;
    return !segmented || action === "regenerate";
  });
  return { ...item, actions, runtime, runtimeInterrupted: event.runtimeInterrupted === true,
    ...(historical ? { variants: undefined } : {}) };
}

export function chatTimeline(sessionId: string, events: SessionEvent[]) {
  let hasUser = false;
  let assistantEventIndex: number | undefined;
  let pending: NonNullable<SessionEvent["tool_calls"]> = [];
  let legacy = false;
  let turnId: string | undefined;
  return selectedSessionEvents(events).flatMap(({ event, eventIndex, variantStage, variants }) => {
    const message = chatMessage(sessionId, event, eventIndex, hasUser);
    if (!message) return [];
    if (variantStage) message.actions = [];
    if (message.role === "system") {
      pending = [];
      assistantEventIndex = undefined;
      hasUser = false;
      turnId = undefined;
    }
    if (message.role === "user") {
      hasUser = true;
      assistantEventIndex = undefined;
      pending = [];
      turnId = turnIdFor(sessionId, eventIndex);
    }
    const item = { ...message, ...(variants ? { variants } : {}), ...(turnId ? { turnId } : {}) };
    if (message.role === "assistant") {
      assistantEventIndex = eventIndex;
      pending = [...(message.toolCalls ?? [])];
      legacy = Boolean(event.tool_calls?.every((call) => !call.id));
    }
    if (message.role === "tool" && assistantEventIndex !== undefined && pending.length) {
      // Older events lack assistant tool-call IDs, so pair their results in order.
      const index = legacy ? 0 : pending.findIndex((call) => call.id === message.toolCallId);
      if (index >= 0) {
        const [call] = pending.splice(index, 1);
        // Derived on load, so transcripts saved before tool displays existed get one too.
        const display = historyToolDisplay(call.name, call.args, message.content);
        return [{ ...item, toolCallId: call.id, assistantEventIndex, ...(display ? { display } : {}) }];
      }
    }
    return [item];
  });
}
