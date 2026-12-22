import path from "node:path";
import type { RuntimeActivityDetails } from "../core/tool-display.js";
import { redactSecretsInString } from "../sessions/index.js";
import type { RuntimeEvent } from "./agent.js";
import { array, object, string, type RpcObject } from "./rpc.js";
import type { AcpProfile } from "./acp-config.js";
import { LAZY_MCP_TOOL, lazyTarget } from "./acp-permissions.js";

export function text(value: unknown) {
  return array(value).map(object).flatMap(({ type, content }) => {
    const block = object(content);
    return type === "content" && block.type === "text" ? [string(block.text)] : [];
  }).join("\n");
}

/**
 * The MCP server and tool an activity calls: `mcp__<server>__<tool>`,
 * Antigravity's `mcp_<server>_<tool>` and lazy `call_mcp_tool`, or OpenCode's
 * `<server>_<tool>`. The longest matching server prefix wins.
 */
function mcpActivityTarget(call: { name: string; title: string; input: RpcObject }, servers: readonly string[]) {
  if (call.name === LAZY_MCP_TOOL || (!call.name && call.title === LAZY_MCP_TOOL)) {
    const target = lazyTarget(call.input);
    if (target.conflict || !target.tool || !servers.includes(target.server)) return undefined;
    const args = call.input.Arguments ?? call.input.arguments;
    return { server: target.server, tool: target.tool, arguments: args !== undefined ? object(args) : call.input };
  }
  const match = (value: string, explicitOnly: boolean) => {
    let best: { server: string; prefix: string } | undefined;
    for (const server of servers) {
      if (!server) continue;
      for (const prefix of [`mcp__${server}__`, `mcp_${server}_`, ...(explicitOnly ? [] : [`${server}_`])]) {
        if (value.length > prefix.length && value.startsWith(prefix) && (!best || prefix.length > best.prefix.length)) best = { server, prefix };
      }
    }
    return best ? { server: best.server, tool: value.slice(best.prefix.length), arguments: call.input } : undefined;
  };
  // Antigravity may only title the call; trust a title only for the explicit MCP forms.
  return call.name ? match(call.name, false) : match(call.title, true);
}

/** Tracks ACP tool calls across partial `tool_call_update`s and maps them to activities. */
export function acpActivities(profile: Pick<AcpProfile, "label">, mcpServers: readonly string[] = []) {
  const calls = new Map<string, { title: string; kind: string; name: string; locations: string[]; input: RpcObject;
    output: RpcObject; parent?: string; agent?: string }>();
  return function activity(update: RpcObject, child?: { id: string; title: string }): Extract<RuntimeEvent, { type: "activity" }> | undefined {
    const raw = string(update.toolCallId);
    if (!raw) return undefined;
    // Child-session IDs can repeat a parent's call ID: always key them by session.
    const id = child && !raw.startsWith(`${child.id}:`) ? `${child.id}:${raw}` : raw;
    const previous = calls.get(id);
    const locations = Array.isArray(update.locations)
      ? array(update.locations).map(object).map((entry) => string(entry.path)).filter(Boolean) : previous?.locations ?? [];
    const input = update.rawInput !== undefined && Object.keys(object(update.rawInput)).length ? object(update.rawInput) : previous?.input ?? {};
    const call = {
      title: string(update.title) || previous?.title || `${profile.label} tool`,
      kind: string(update.kind) || previous?.kind || "other",
      name: string(update.name) || previous?.name || "",
      locations, input,
      output: update.rawOutput !== undefined ? object(update.rawOutput) : previous?.output ?? {},
      parent: child?.id ?? previous?.parent,
      agent: child?.title ?? previous?.agent,
    };
    calls.set(id, call);
    const output = text(update.content) || undefined;
    const status = string(update.status) || "in progress";
    const command = call.kind === "execute" ? string(call.input.command) || undefined : undefined;
    const metadata = object(call.output.metadata);
    const exit = metadata.exit ?? call.output.exitCode ?? call.output.exit_code;
    const nested = call.parent ? { parentToolUseId: call.parent, ...(call.agent ? { agent: call.agent } : {}) } : {};
    let details: RuntimeActivityDetails | undefined;
    const mcp = mcpActivityTarget(call, mcpServers);
    if (call.kind === "edit" || call.kind === "delete" || call.kind === "move") {
      details = { kind: "fileChange", ...(call.locations.length ? { paths: call.locations } : {}), ...nested };
    } else if (mcp) {
      details = { kind: "mcpToolCall", server: mcp.server, tool: mcp.tool, arguments: mcp.arguments,
        ...(output && status === "completed" ? { result: { content: [{ type: "text", text: output }] } } : {}), ...nested };
    } else if (call.kind === "think" && string(call.input.agent)) {
      details = { kind: "subagent", agent: string(call.input.agent), ...nested };
    } else if (call.kind === "fetch") {
      const url = string(call.input.url);
      const query = string(call.input.query);
      details = { kind: "webSearch", ...(query ? { query } : {}), ...(url ? { url } : {}), ...nested };
    } else if (call.kind === "read" || call.kind === "search") {
      const query = string(call.input.pattern) || string(call.input.query);
      details = { kind: call.kind, ...(call.locations.length ? { paths: call.locations } : {}), ...(query ? { query } : {}), ...nested };
    } else if (call.parent) details = nested;
    return { type: "activity", id, name: call.title, status, output,
      ...(command ? { command } : {}),
      ...(command && Number.isInteger(exit) ? { exitCode: exit as number } : {}),
      ...(details ? { details } : {}) };
  };
}

/** Child-session statuses that end a subagent, mapped to lifecycle states. */
export const CHILD_TERMINAL: Readonly<Record<string, "completed" | "failed" | "stopped">> = Object.freeze({
  idle: "completed", completed: "completed", succeeded: "completed",
  failed: "failed", error: "failed",
  cancelled: "stopped", canceled: "stopped", stopped: "stopped", interrupted: "stopped",
});
/** Child sessions tracked per turn; later ones keep their activities but get no lifecycle events. */
export const MAX_CHILDREN = 64;

export interface ChildAgent {
  title: string;
  started: number;
  output: string;
  tools: Set<string>;
  finished: boolean;
  /** The child ended after the parent's prompt returned. */
  background: boolean;
  status?: "completed" | "failed" | "stopped";
  error?: string;
}

export function childError(value: unknown) {
  const detail = string(value) || string(object(value).message) || string(object(object(value).data).message);
  return redactSecretsInString(detail).replace(/[\x00-\x1f]+/g, " ").trim().slice(0, 1000) || undefined;
}
