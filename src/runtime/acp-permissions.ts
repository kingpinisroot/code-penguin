import { realpath } from "node:fs/promises";
import path from "node:path";
import type { RuntimeOrchestratorMcp, RuntimeTurn } from "./agent.js";
import { isRunTool, ORCHESTRATOR_MCP_NAME } from "./orchestrator-tools.js";
import { array, object, string, type RpcObject } from "./rpc.js";
import { ACP_READ_KINDS, acpPenguinShell, inside, LOCATED_KINDS, type AcpProfile } from "./acp-config.js";

const RAW_PATH_KEYS = ["filePath", "file_path", "filepath", "path", "directory", "cwd",
  "destination", "dest", "newPath", "new_path", "oldPath", "old_path"] as const;

/** Separators vendors use between an MCP server and tool name (`mcp__s__t`, OpenCode `s_t`, ...). */
const MCP_NAME_FORMS = [(server: string, tool: string) => `mcp__${server}__${tool}`, (server: string, tool: string) => `${server}__${tool}`,
  (server: string, tool: string) => `${server}/${tool}`, (server: string, tool: string) => `${server}.${tool}`,
  (server: string, tool: string) => `${server}:${tool}`, (server: string, tool: string) => `${server}: ${tool}`];

/** Antigravity's lazy MCP bridge tool: the target server and tool are in its arguments. */
export const LAZY_MCP_TOOL = "call_mcp_tool";
const LAZY_SERVER_KEYS = ["ServerName", "serverName", "server"] as const;
const LAZY_TOOL_KEYS = ["ToolName", "toolName", "tool"] as const;

/** One value from several equivalent keys; `conflict` when present keys disagree. */
function agreed(source: RpcObject, keys: readonly string[], ignoreEmpty = false): { value: string; conflict: boolean } {
  const present = keys.filter((key) => source[key] !== undefined).map((key) => string(source[key]));
  const values = new Set(ignoreEmpty ? present.filter(Boolean) : present);
  return values.size > 1 ? { value: "", conflict: true } : { value: [...values][0] ?? "", conflict: false };
}

/** The MCP server and tool a tool call names in `_meta` (direct or nested). */
function metaTarget(value: unknown): { server: string; tool: string; conflict: boolean } {
  const meta = object(value);
  const server = agreed({ a: meta.mcpServer, b: object(meta.mcp).server }, ["a", "b"], true);
  const tool = agreed({ a: meta.mcpTool, b: object(meta.mcp).tool }, ["a", "b"], true);
  return { server: server.value, tool: tool.value, conflict: server.conflict || tool.conflict };
}

/** The MCP server and tool a lazy `call_mcp_tool` call names in its arguments. */
export function lazyTarget(value: unknown): { server: string; tool: string; conflict: boolean } {
  const input = object(value);
  const server = agreed(input, LAZY_SERVER_KEYS);
  const tool = agreed(input, LAZY_TOOL_KEYS);
  return { server: server.value, tool: tool.value, conflict: server.conflict || tool.conflict };
}

/**
 * Whether a permission request is for this turn's own delegation tools: the
 * exact orchestrator server and one of its exact tool names. Child sessions
 * and look-alike names never match. Underscore forms (OpenCode's
 * `<server>_<tool>`, Antigravity's `mcp_<server>_<tool>`) are only trusted
 * when no user MCP server name could produce the same string. Antigravity's
 * lazy `call_mcp_tool` matches only when its arguments name the exact server
 * and tool without contradiction.
 */
export function acpOrchestratorTool(tool: RpcObject, orchestrator: RuntimeOrchestratorMcp | undefined,
  userServers: readonly string[] = []): boolean {
  if (!orchestrator || orchestrator.name !== ORCHESTRATOR_MCP_NAME) return false;
  const server = orchestrator.name;
  const allowedTools = orchestrator.toolNames.filter((name) => isRunTool(name));
  if (!allowedTools.length) return false;
  const meta = object(tool._meta);
  if (meta["opencode/child-session"] !== undefined) return false;
  const kind = string(tool.kind);
  if (kind && kind !== "other") return false;
  if (array(tool.locations).length > 0) return false;
  const named = metaTarget(meta);
  if (named.conflict) return false;
  const toolName = string(tool.name);
  const toolTitle = string(tool.title);
  // Lazy call: the arguments name the target, and every present key must agree.
  let lazy: string | undefined;
  if (toolName === LAZY_MCP_TOOL || (!toolName && toolTitle === LAZY_MCP_TOOL)) {
    const target = lazyTarget(tool.rawInput);
    if (target.conflict) return false;
    if (target.server || target.tool) {
      if (target.server !== server || !isRunTool(target.tool) || !allowedTools.includes(target.tool)) return false;
      lazy = target.tool;
    }
  }
  const lowerServer = server.toLowerCase();
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "_");
  const others = new Set<string>();
  for (const name of userServers) {
    const lower = name.toLowerCase();
    const norm = normalize(name);
    if (lower) others.add(lower);
    if (norm) others.add(norm);
  }
  // A user server whose normalized/underscore-joined name could spell this form makes it ambiguous.
  const unambiguous = (form: string, prefix: string) => {
    const lowerForm = form.toLowerCase();
    for (const name of others) if (lowerForm.startsWith(`${prefix}${name}_`)) return false;
    return true;
  };
  const forms = new Map<string, string>();
  for (const name of allowedTools) {
    for (const form of MCP_NAME_FORMS) forms.set(form(server, name), name);
    if (unambiguous(`${server}_${name}`, "")) forms.set(`${server}_${name}`, name);
    if (unambiguous(`mcp_${server}_${name}`, "mcp_")) forms.set(`mcp_${server}_${name}`, name);
  }
  const resolve = (value: string) => value === LAZY_MCP_TOOL ? lazy : forms.get(value);
  // The lazy bridge counts as MCP-looking: it matches only through its own arguments.
  const mcpLooking = (value: string) => value === LAZY_MCP_TOOL || /^mcp_/i.test(value) ||
    matchesMcpServerPrefix(value, [...userServers, server]);
  if (named.server || named.tool) {
    if (named.server !== server || !isRunTool(named.tool) || !allowedTools.includes(named.tool)) return false;
    if (lazy && lazy !== named.tool) return false;
    if (toolName && resolve(toolName) !== named.tool) return false;
    // Display titles may be anything readable, never another MCP tool's name.
    if (toolTitle) {
      const resolved = resolve(toolTitle);
      if (resolved ? resolved !== named.tool : mcpLooking(toolTitle)) return false;
    }
    return true;
  }
  if (toolName) {
    const resolved = resolve(toolName);
    if (!resolved) return false;
    if (!toolTitle || toolTitle === toolName) return true;
    const titled = resolve(toolTitle);
    if (titled) return titled === resolved;
    return !mcpLooking(toolTitle);
  }
  return Boolean(toolTitle && resolve(toolTitle));
}

/** Bounded per-turn record of parent tool calls, keyed by `toolCallId`. */
const MAX_TRACKED_CALLS = 256;

interface TrackedCallMeta {
  contradicted: boolean;
  names: Set<string>;
  titles: Set<string>;
  wasMcp: boolean;
}

const trackedCallMeta = new WeakMap<RpcObject, TrackedCallMeta>();

function hasMcpIndicator(item: RpcObject): boolean {
  const meta = object(item._meta);
  return [string(item.title), string(item.name)].some((value) => /^mcp_/i.test(value) || value === LAZY_MCP_TOOL)
    || Boolean(string(meta.mcpServer) || object(meta.mcp).server);
}

/**
 * Fold one parent `tool_call` / `tool_call_update` into its tracked call.
 * Accumulates locations, preserves sticky contradiction/MCP metadata, and
 * enforces a bounded FIFO cache.
 */
export function trackAcpToolCall(calls: Map<string, RpcObject>, update: RpcObject, limit = MAX_TRACKED_CALLS) {
  const id = string(update.toolCallId);
  if (!id) return;
  const max = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : MAX_TRACKED_CALLS));
  const previous = calls.get(id);
  const prevState = previous ? trackedCallMeta.get(previous) : undefined;
  const next: RpcObject = { ...previous };
  for (const key of ["name", "title", "kind"] as const) if (string(update[key])) next[key] = update[key];
  const prevLocations = array(previous?.locations);
  const updateLocations = array(update.locations);
  if (prevLocations.length || updateLocations.length) {
    const merged = [...prevLocations];
    const seen = new Set(prevLocations.map((entry) => JSON.stringify(entry)));
    for (const entry of updateLocations) {
      const serialized = JSON.stringify(entry);
      if (!seen.has(serialized)) {
        seen.add(serialized);
        merged.push(entry);
      }
    }
    next.locations = merged;
  }
  if (Object.keys(object(update.rawInput)).length) next.rawInput = update.rawInput;
  if (Object.keys(object(update._meta)).length) next._meta = { ...object(previous?._meta), ...object(update._meta) };

  const differs = (a: string, b: string) => Boolean(a && b && a !== b);
  let contradicted = prevState?.contradicted ?? false;
  const updateMetaTarget = metaTarget(update._meta);
  const updateLazyTarget = lazyTarget(update.rawInput);
  if (updateMetaTarget.conflict || updateLazyTarget.conflict) contradicted = true;
  if (previous) {
    if (differs(string(previous.name), string(update.name)) || differs(string(previous.kind), string(update.kind))) {
      contradicted = true;
    }
    const prevMetaTarget = metaTarget(previous._meta);
    const prevLazyTarget = lazyTarget(previous.rawInput);
    if (prevMetaTarget.conflict || prevLazyTarget.conflict
      || differs(prevMetaTarget.server, updateMetaTarget.server) || differs(prevMetaTarget.tool, updateMetaTarget.tool)
      || differs(prevLazyTarget.server, updateLazyTarget.server) || differs(prevLazyTarget.tool, updateLazyTarget.tool)) {
      contradicted = true;
    }
  }
  const names = new Set(prevState?.names ?? []);
  if (string(previous?.name)) names.add(string(previous?.name));
  if (string(update.name)) names.add(string(update.name));
  const titles = new Set(prevState?.titles ?? []);
  if (string(previous?.title)) titles.add(string(previous?.title));
  if (string(update.title)) titles.add(string(update.title));
  const wasMcp = Boolean(prevState?.wasMcp) || (previous ? hasMcpIndicator(previous) : false) || hasMcpIndicator(update);
  trackedCallMeta.set(next, { contradicted, names, titles, wasMcp });

  if (!previous) while (calls.size >= max) calls.delete(calls.keys().next().value!);
  calls.set(id, next);
}

/**
 * The permission request's tool call supplemented with what earlier updates of
 * the same call said (`name`, `title`, `locations`, `rawInput`, `_meta`). Returns
 * undefined when any updates contradict, so the call is never matched as a
 * delegation tool.
 */
function correlatedTool(tool: RpcObject, prior: RpcObject | undefined): RpcObject | undefined {
  if (!prior || object(tool._meta)["opencode/child-session"] !== undefined) return tool;
  if (object(prior._meta)["opencode/child-session"] !== undefined) return undefined;
  const priorState = trackedCallMeta.get(prior);
  if (priorState?.contradicted) return undefined;
  const differs = (a: string, b: string) => Boolean(a && b && a !== b);
  if (differs(string(tool.kind), string(prior.kind)) || differs(string(tool.name), string(prior.name))) return undefined;
  if (string(tool.name) && priorState && [...priorState.names].some((name) => name !== string(tool.name))) return undefined;
  const locations = [...array(tool.locations), ...array(prior.locations)];
  const toolMeta = metaTarget(tool._meta);
  const priorMeta = metaTarget(prior._meta);
  const toolLazy = lazyTarget(tool.rawInput);
  const priorLazy = lazyTarget(prior.rawInput);
  if (toolMeta.conflict || priorMeta.conflict || toolLazy.conflict || priorLazy.conflict ||
      differs(toolMeta.server, priorMeta.server) || differs(toolMeta.tool, priorMeta.tool) ||
      differs(toolLazy.server, priorLazy.server) || differs(toolLazy.tool, priorLazy.tool)) return undefined;
  const metaServer = toolMeta.server || priorMeta.server;
  const metaTool = toolMeta.tool || priorMeta.tool;
  const rawInput = { ...object(prior.rawInput), ...object(tool.rawInput) };
  const meta = { ...object(prior._meta), ...object(tool._meta),
    ...(metaServer ? { mcpServer: metaServer } : {}), ...(metaTool ? { mcpTool: metaTool } : {}) };
  const title = string(tool.title) || string(prior.title) || undefined;
  return { ...tool, ...(title ? { title } : {}), kind: string(tool.kind) || string(prior.kind) || undefined,
    name: string(tool.name) || string(prior.name) || undefined,
    ...(locations.length ? { locations } : {}),
    ...(Object.keys(rawInput).length ? { rawInput } : {}), ...(Object.keys(meta).length ? { _meta: meta } : {}) };
}

export function matchesMcpServerPrefix(rawName: string, serverNames: readonly string[]): boolean {
  const lower = rawName.toLowerCase();
  if (!lower) return false;
  for (const server of serverNames) {
    const prefix = server.toLowerCase();
    if (!prefix) continue;
    if (lower.startsWith(`${prefix}_`) || lower.startsWith(`${prefix}__`) || lower.startsWith(`${prefix}/`)
      || lower.startsWith(`${prefix}.`) || lower.startsWith(`${prefix}:`)) {
      return true;
    }
  }
  return false;
}

/**
 * Decide an ACP `session/request_permission` request under the turn's policy.
 * Returns the ACP response. Every path that cannot decide answers
 * `cancelled` so the agent never waits forever.
 */
export async function acpPermission(profile: AcpProfile, turn: Pick<RuntimeTurn, "cwd" | "policy" | "signal" | "canEdit" |
  "approve" | "interact" | "orchestratorMcp" | "mcpServers">, params: RpcObject, active: () => boolean,
  priorTool?: RpcObject): Promise<RpcObject> {
  const cancelled = { outcome: { outcome: "cancelled" } };
  if (!active() || turn.signal.aborted) return cancelled;
  const options = array(params.options).map(object);
  const allow = options.find(({ kind }) => kind === "allow_once")
    ?? options.find(({ kind }) => kind === "allow_always");
  const deny = options.find(({ kind }) => kind === "reject_once")
    ?? options.find(({ kind }) => kind === "reject_always");
  const tool = object(params.toolCall);
  // Delegation applies this session's own policy to the delegate, so the call itself needs no prompt. Never remembered.
  const once = options.find(({ kind }) => kind === "allow_once");
  // Earlier updates of the same call may carry the name or arguments the request omits.
  const priorState = priorTool ? trackedCallMeta.get(priorTool) : undefined;
  const userServerNames = (turn.mcpServers ?? []).map(({ name }) => name);
  const effectiveTool = correlatedTool(tool, priorTool);
  const historicalTitleConflict = priorState && effectiveTool
    ? [...priorState.titles].some((title) => !acpOrchestratorTool({ ...effectiveTool, title }, turn.orchestratorMcp, userServerNames))
    : false;
  if (once && typeof once.optionId === "string" && effectiveTool && !historicalTitleConflict &&
      acpOrchestratorTool(effectiveTool, turn.orchestratorMcp, userServerNames)) {
    return { outcome: { outcome: "selected", optionId: once.optionId } };
  }
  const kind = string(tool.kind) || "other";
  const locations = array(tool.locations).map(object).map((entry) => string(entry.path)).filter(Boolean);
  const rawInput = object(tool.rawInput);
  const rawPaths: string[] = [];
  for (const key of RAW_PATH_KEYS) {
    const value = rawInput[key];
    if (typeof value === "string" && value.trim()) rawPaths.push(value.trim());
  }
  const hasTilde = [...locations, ...rawPaths].some((value) => value.startsWith("~"));
  const checkedPaths = [...locations, ...rawPaths.map((value) => path.resolve(turn.cwd, value))];
  const realCwd = await realpath(turn.cwd).catch(() => path.resolve(turn.cwd));
  const unrestricted = turn.policy === "full-access";
  const wellFormed = !hasTilde && (tool.locations == null || Array.isArray(tool.locations)) &&
    locations.length === array(tool.locations).length;
  // Reading needs a permitted place in the workspace. Everything else may write there, so Git metadata and hooks are out
  // of reach too; a command only names its working directory and is approved or refused as a command.
  const access = ACP_READ_KINDS.has(kind) || kind === "execute" ? "read" : "write";
  const inScope = unrestricted || (wellFormed && (!LOCATED_KINDS.has(kind) || checkedPaths.length > 0) &&
    (await Promise.all(checkedPaths.map(async (location) =>
      (inside(turn.cwd, location) || inside(realCwd, location)) && await turn.canEdit(location, access)))).every(Boolean));
  const permitted = inScope && (turn.policy !== "read-only" || ACP_READ_KINDS.has(kind));
  const mcpServerNames = [...userServerNames, ORCHESTRATOR_MCP_NAME];
  // What earlier updates of the same call said counts too: a call is MCP if any view of it is.
  const views = priorTool ? [tool, priorTool] : [tool];
  const isMcp = Boolean(priorState?.wasMcp) || (priorState ? [...priorState.names, ...priorState.titles].some((value) =>
    /^mcp_/i.test(value) || value === LAZY_MCP_TOOL || matchesMcpServerPrefix(value, mcpServerNames)) : false) ||
    views.some((view) => {
      const meta = object(view._meta);
      return [string(view.title), string(view.name)].some((value) => /^mcp_/i.test(value) || value === LAZY_MCP_TOOL ||
        matchesMcpServerPrefix(value, mcpServerNames)) || Boolean(string(meta.mcpServer) || object(meta.mcp).server);
    });
  // The agent's own shell is off when Penguin's sandboxed shell replaces it; refuse without asking.
  if (kind === "execute" && !isMcp && acpPenguinShell(turn)) return cancelled;
  const needsLocatedPath = kind === "read" || kind === "search" || LOCATED_KINDS.has(kind);
  const autoAllowed = !isMcp && (!needsLocatedPath || checkedPaths.length > 0)
    && Boolean(profile.autoAllow?.(turn.policy, kind));
  const request = { turn: 1, tool: string(tool.title) || `${profile.label} tool`,
    args: { kind, locations, input: tool.rawInput, content: tool.content } };
  let selected = deny;
  if (permitted && allow) {
    if (allow.kind === "allow_always") {
      // Never persist a grant in a restricted session. Full Access already
      // removed the boundary, so remembering the grant needs no prompt.
      if (unrestricted) selected = allow;
    } else if (unrestricted || autoAllowed
      || await turn.approve({ ...request, reason: "Allow this operation once?" })) {
      selected = allow;
    }
  }
  if (turn.signal.aborted || !active()) return cancelled;
  return selected && typeof selected.optionId === "string"
    ? { outcome: { outcome: "selected", optionId: selected.optionId } }
    : cancelled;
}

/** Answer an MCP `elicitation/create` request through the interaction queue. */
export async function acpElicitation(profile: AcpProfile, turn: Pick<RuntimeTurn, "signal" | "interact">, params: RpcObject,
  active: () => boolean): Promise<RpcObject> {
  const mode = string(params.mode) || "form";
  const reply = active() && !turn.signal.aborted && turn.interact ? await turn.interact({ kind: "elicitation",
    tool: `${profile.label} MCP elicitation`,
    args: { serverName: params.serverName ?? params.server, mode, requestedSchema: params.requestedSchema, url: params.url },
    reason: string(params.message), turn: 1 }).catch(() => undefined) : undefined;
  const accepted = reply && reply.allow && active() && !turn.signal.aborted && (mode === "url" || reply.content !== undefined);
  if (!accepted) return { action: turn.signal.aborted || !active() ? "cancel" : "decline" };
  return mode === "url" ? { action: "accept" } : { action: "accept", content: reply.content };
}
