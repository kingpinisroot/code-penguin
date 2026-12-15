// Shared Agent Client Protocol (ACP v1) client for external runtimes that
// speak ACP over standard input and output (Antigravity, OpenCode).
//
// Penguin never advertises the `fs` or `terminal` client capabilities: the
// agent keeps its own file and process access, and Penguin's boundary is the
// `session/request_permission` callback below.
import { realpath } from "node:fs/promises";
import path from "node:path";
import { readAttachedImage } from "../llm/images.js";
import { VERSION } from "../version.js";
import type { RuntimeActivityDetails } from "../core/tool-display.js";
import type { RuntimeConfiguration, RuntimeEvent, RuntimeModel, RuntimePolicy, RuntimeTerminal, RuntimeTurn } from "./agent.js";
import { array, count, object, runtimeAbort, runtimeExecutable, RuntimeRpcError, runtimeRpc, string,
  type RpcObject, type RuntimeEnvironment } from "./rpc.js";

export function inside(root: string, file: string) {
  if (!path.isAbsolute(file)) return false;
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

/** The select option of one category in an ACP `configOptions` list. */
export function configOption(options: unknown, category: string) {
  const option = array(options).map(object).find((item) => item.category === category && item.type === "select");
  const id = string(option?.id);
  const current = string(option?.currentValue);
  const choices = new Map<string, { id: string; name: string }>();
  const items = array(option?.options).map(object).flatMap((item) => item.group ? array(item.options).map(object) : [item]);
  for (const item of items.slice(0, category === "model" ? 200 : 16)) {
    const value = string(item.value);
    if (value && value.length <= 200) choices.set(value, { id: value, name: (string(item.name) || value).slice(0, 80) });
  }
  return { id, current, choices: [...choices.values()] };
}

/**
 * Session settings from `configOptions`. A "default" reasoning choice is the
 * picker's own Automatic entry, so it is not listed as an effort.
 */
export function acpConfiguration(options: unknown, model?: string): RuntimeConfiguration {
  const models = configOption(options, "model");
  const efforts = configOption(options, "thought_level");
  const effort = efforts.current && efforts.current !== "default" ? efforts.current : undefined;
  return { model: models.current || model, effort, models: models.choices,
    efforts: efforts.choices.filter(({ id }) => id !== "default") };
}

/**
 * Runtime models from the catalog and, for an open chat, its saved session
 * configuration: the session's current model is the default and keeps its
 * advertised efforts. ACP only lists efforts for the current model, so other
 * models report none (pick "default").
 */
export function acpModels(catalog: RuntimeConfiguration | undefined, session?: RuntimeConfiguration): RuntimeModel[] {
  const current = session?.model ?? catalog?.model;
  const models = new Map<string, { id: string; name: string }>();
  for (const model of [...(catalog?.models ?? []), ...(session?.models ?? [])]) if (!models.has(model.id)) models.set(model.id, model);
  const effortsFor = (id: string) => session?.model === id ? session
    : catalog?.model === id && !session?.model ? catalog : undefined;
  return [...models.values()].map((model) => {
    const source = effortsFor(model.id);
    const efforts = source?.efforts.map(({ id }) => id).filter((id) => id !== "default") ?? [];
    return { id: model.id, name: model.name, defaultModel: model.id === current, efforts,
      defaultEffort: source?.effort && efforts.includes(source.effort) ? source.effort : undefined };
  });
}

/** Tool kinds a Read Only session may run (ACP `ToolKind`). */
export const ACP_READ_KINDS: ReadonlySet<string> = new Set(["read", "search", "think", "fetch"]);
/** Kinds that change files and therefore must name every location they touch. */
const LOCATED_KINDS = new Set(["edit", "delete", "move"]);

export interface AcpProfile {
  id: "antigravity" | "opencode";
  label: string;
  command: string;
  /** Install directories searched after PATH and ~/.local/bin. */
  searchDirectories?: readonly string[];
  environment: RuntimeEnvironment;
  /** Shown when the CLI is not installed. */
  missing: string;
  /** Shown when the runtime reports missing authentication. */
  signIn: string;
  args(policy: RuntimePolicy): string[];
  probeArgs: string[];
  /** Explicit variables for the spawned process (undefined removes an inherited key). */
  env?(policy: RuntimePolicy): Record<string, string | undefined> | undefined;
  /** Vendor `_meta` sent in `clientCapabilities` (never `fs` or `terminal`). */
  clientMeta?: Record<string, unknown>;
  /** The session mode to select for a policy, when the session advertises it. */
  mode?(policy: RuntimePolicy): string | undefined;
  /**
   * Restricted policies: whether a permitted, in-scope operation of this kind
   * is allowed without asking. Anything else needs an explicit `turn.approve`.
   */
  autoAllow?(policy: RuntimePolicy, kind: string): boolean;
  /** Whether an RPC failure means the user must sign in. */
  authError(error: unknown): boolean;
  /** Vendor notification carrying a child (subagent) session's updates. */
  childUpdates?: string;
  /** Delete the throwaway catalog session after closing it, when the agent advertises `session/delete`. */
  deleteProbeSession?: boolean;
  probe: { timeoutMs: number; cacheMs: number; maxEntries: number };
}

type Rpc = ReturnType<typeof runtimeRpc>;

async function connect(profile: AcpProfile, cwd: string, policy: RuntimePolicy, args: string[]) {
  const command = await runtimeExecutable(profile.command, profile.searchDirectories);
  if (!command) throw new Error(profile.missing);
  return runtimeRpc({ command, args, cwd, acp: true, environment: profile.environment, env: profile.env?.(policy) });
}

async function initialize(profile: AcpProfile, rpc: Rpc, timeout?: number) {
  const initialized = await rpc.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: profile.clientMeta ? { _meta: profile.clientMeta } : {},
    clientInfo: { name: "code-penguin", version: VERSION },
  }, timeout);
  if (initialized.protocolVersion !== 1) throw new Error(`This ${profile.label} CLI uses an unsupported ACP version.`);
  return object(initialized.agentCapabilities);
}

/**
 * Model catalog: a disposable ACP session (initialize, `session/new` with no
 * MCP servers, read `configOptions`, `session/close`) that never sends a
 * prompt. Cached briefly per workspace; concurrent requests share one probe;
 * failures are never cached.
 */
export function acpCatalog(profile: AcpProfile) {
  const cache = new Map<string, { at: number; configuration: RuntimeConfiguration }>();
  const probes = new Map<string, Promise<RuntimeConfiguration>>();
  async function probe(cwd: string): Promise<RuntimeConfiguration> {
    // The probe never prompts, but keeps the most restrictive process settings anyway.
    const rpc = await connect(profile, cwd, "read-only", profile.probeArgs);
    rpc.requests(async (method) => method === "session/request_permission" ? { outcome: { outcome: "cancelled" } } : undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new Error(`${profile.label} did not list its models in time.`)); rpc.stop(); },
        profile.probe.timeoutMs);
      timer.unref();
    });
    let sessionId = "";
    let canClose = false;
    let canDelete = false;
    try {
      return await Promise.race([deadline, (async () => {
        const capabilities = await initialize(profile, rpc, profile.probe.timeoutMs);
        canClose = Boolean(object(capabilities.sessionCapabilities).close);
        canDelete = profile.deleteProbeSession === true && Boolean(object(capabilities.sessionCapabilities).delete);
        const opened = await rpc.request("session/new", { cwd, mcpServers: [] }, profile.probe.timeoutMs);
        sessionId = string(opened.sessionId);
        return acpConfiguration(opened.configOptions, string(object(opened.models).currentModelId) || undefined);
      })()]);
    } catch (error) {
      if (profile.authError(error)) throw new Error(profile.signIn);
      throw error;
    } finally {
      clearTimeout(timer);
      if (canClose && sessionId) await rpc.request("session/close", { sessionId }, 2500).catch(() => undefined);
      // The probe session never held a conversation; keep it out of the user's session list.
      if (canDelete && sessionId) await rpc.request("session/delete", { sessionId }, 2500).catch(() => undefined);
      rpc.stop();
    }
  }
  async function configuration(cwd: string): Promise<RuntimeConfiguration> {
    const cached = cache.get(cwd);
    if (cached && Date.now() - cached.at < profile.probe.cacheMs) return cached.configuration;
    let pending = probes.get(cwd);
    if (!pending) {
      pending = probe(cwd).then((result) => {
        cache.delete(cwd);
        cache.set(cwd, { at: Date.now(), configuration: result });
        while (cache.size > profile.probe.maxEntries) cache.delete(cache.keys().next().value!);
        return result;
      }).finally(() => probes.delete(cwd));
      probes.set(cwd, pending);
    }
    return pending;
  }
  return {
    configuration,
    /** Catalog models merged with an open chat's session configuration. */
    async models(cwd: string, session?: RuntimeConfiguration): Promise<RuntimeModel[]> {
      let catalog: RuntimeConfiguration | undefined;
      try { catalog = await configuration(cwd); }
      catch (error) {
        // An open chat still has the choices its session advertised.
        if (session?.models.length) return acpModels(undefined, session);
        throw error;
      }
      return acpModels(catalog, session);
    },
    reset() { cache.clear(); probes.clear(); },
  };
}

const RAW_PATH_KEYS = ["filePath", "file_path", "filepath", "path", "directory", "cwd",
  "destination", "dest", "newPath", "new_path", "oldPath", "old_path"] as const;

/**
 * Decide an ACP `session/request_permission` request under the turn's policy.
 * Returns the ACP response. Every path that cannot decide answers
 * `cancelled` so the agent never waits forever.
 */
export async function acpPermission(profile: AcpProfile, turn: Pick<RuntimeTurn, "cwd" | "policy" | "signal" | "canEdit" |
  "approve" | "interact">, params: RpcObject, active: () => boolean): Promise<RpcObject> {
  const cancelled = { outcome: { outcome: "cancelled" } };
  if (!active() || turn.signal.aborted) return cancelled;
  const options = array(params.options).map(object);
  const allow = options.find(({ kind }) => kind === "allow_once")
    ?? options.find(({ kind }) => kind === "allow_always");
  const deny = options.find(({ kind }) => kind === "reject_once")
    ?? options.find(({ kind }) => kind === "reject_always");
  const tool = object(params.toolCall);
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
  const inScope = unrestricted || (wellFormed && (!LOCATED_KINDS.has(kind) || checkedPaths.length > 0) &&
    (await Promise.all(checkedPaths.map(async (location) =>
      (inside(turn.cwd, location) || inside(realCwd, location)) && await turn.canEdit(location)))).every(Boolean));
  const permitted = inScope && (turn.policy !== "read-only" || ACP_READ_KINDS.has(kind));
  const meta = object(tool._meta);
  const isMcp = /^mcp__/i.test(string(tool.title)) || /^mcp__/i.test(string(tool.name))
    || Boolean(string(meta.mcpServer) || object(meta.mcp).server);
  const needsLocatedPath = kind === "read" || kind === "search" || LOCATED_KINDS.has(kind);
  const autoAllowed = !isMcp && (!needsLocatedPath || checkedPaths.length > 0)
    && Boolean(profile.autoAllow?.(turn.policy, kind));
  const request = { turn: 1, tool: string(tool.title) || `${profile.label} tool`,
    args: { kind, locations, input: tool.rawInput, content: tool.content } };
  let selected = deny;
  if (permitted && allow) {
    if (allow.kind === "allow_always") {
      // A legacy boolean decision means once. Never persist a grant in a restricted session.
      const reply = unrestricted && await turn.interact?.({ ...request, kind: "permission",
        reason: `${profile.label} can only remember this permission. Always allow this operation?` });
      if (reply && reply.allow && reply.remember) selected = allow;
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

function text(value: unknown) {
  return array(value).map(object).flatMap(({ type, content }) => {
    const block = object(content);
    return type === "content" && block.type === "text" ? [string(block.text)] : [];
  }).join("\n");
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
    const server = mcpServers.find((name) => call.name.startsWith(`${name}_`));
    if (call.kind === "edit" || call.kind === "delete" || call.kind === "move") {
      details = { kind: "fileChange", ...(call.locations.length ? { paths: call.locations } : {}), ...nested };
    } else if (server) {
      details = { kind: "mcpToolCall", server, tool: call.name.slice(server.length + 1), arguments: call.input,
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

/** Run one ACP turn: open or reopen the session, apply settings, prompt, and stream updates. */
export async function runAcpTurn(profile: AcpProfile, turn: RuntimeTurn): Promise<RuntimeTerminal | void> {
  turn.signal.throwIfAborted();
  const rpc = await connect(profile, turn.cwd, turn.policy, profile.args(turn.policy));
  let sessionId: string | undefined;
  let model: string | undefined;
  let prompting = false;
  let canClose = false;
  let advertised: unknown;
  let denied = 0;
  let lastUsage: { used: number; size?: number } | undefined;
  const activity = acpActivities(profile, (turn.mcpServers ?? []).map(({ name }) => name));
  const children = new Map<string, string>();
  function configuration(options: unknown) {
    advertised = options;
    const settings = acpConfiguration(options, model);
    model = settings.model;
    turn.onEvent({ type: "configuration", configuration: settings });
  }
  const active = () => prompting && !turn.signal.aborted;
  // Pending ACP requests are rejected by the transport. Close the permission
  // window synchronously too, including when a decision is still outstanding.
  rpc.disconnected(() => { prompting = false; });
  const stopAbort = runtimeAbort(turn.signal, () => {
    if (sessionId && prompting) rpc.notify("session/cancel", { sessionId });
  }, () => rpc.stop());
  rpc.requests(async (method, params) => {
    const current = () => active() && Boolean(sessionId) && params.sessionId === sessionId;
    if (method === "session/request_permission") {
      const reply = await acpPermission(profile, turn, params, current);
      const outcome = object(reply.outcome);
      const option = array(params.options).map(object).find(({ optionId }) => optionId === outcome.optionId);
      if (outcome.outcome !== "selected" || !string(option?.kind).startsWith("allow")) denied++;
      return reply;
    }
    if (method === "elicitation/create") {
      return acpElicitation(profile, turn, params, () => active() && (params.sessionId === undefined || params.sessionId === sessionId));
    }
    return undefined;
  });
  function sessionUpdate(update: RpcObject, child?: { id: string; title: string }) {
    const content = object(update.content);
    const kind = update.sessionUpdate;
    if (kind === "config_option_update") {
      if (!child) configuration(update.configOptions);
    } else if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      // A subagent's text is its own transcript, never part of the parent's answer.
      if (content.type !== "text") return;
      if (!child) {
        turn.onEvent({ type: kind === "agent_message_chunk" ? "text" : "reasoning", delta: string(content.text) });
      } else if (kind === "agent_message_chunk") {
        const output = ((children.get(child.id) ?? "") + string(content.text)).slice(-16_384);
        children.set(child.id, output);
        turn.onEvent({ type: "activity", id: `${child.id}:agent`, name: child.title || "Subagent", status: "in progress", output,
          details: { kind: "subagent", agent: child.title || "subagent", parentToolUseId: child.id } });
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const event = activity(update, child);
      if (event) turn.onEvent(event);
    } else if (kind === "usage_update" && !child) {
      const used = count(update.used);
      if (used === undefined) return;
      lastUsage = { used, size: count(update.size) };
      turn.onEvent({ type: "usage", metadata: {
        providerId: profile.id, providerName: profile.label, requestedModel: model, modelSource: "requested",
        contextTokens: used, contextTokensSource: "reported", contextWindow: count(update.size),
        usage: { reported: {}, estimated: {} },
      } });
    }
  }
  rpc.notifications((method, params) => {
    if (!prompting) return;
    if (method === "session/update" && params.sessionId === sessionId) {
      const update = object(params.update);
      const meta = object(object(update._meta)["opencode/child-session"]);
      sessionUpdate(update, string(meta.id) && string(meta.id) !== sessionId ? { id: string(meta.id), title: string(meta.title) } : undefined);
    } else if (profile.childUpdates && method === profile.childUpdates && sessionId &&
        (params.rootSessionId === sessionId || params.parentSessionId === sessionId)) {
      const id = string(params.childSessionId);
      if (!id || id === sessionId) return;
      const title = string(params.title);
      if (params.type === "update") sessionUpdate(object(params.update), { id, title });
      else if (params.type === "status") {
        const status = string(params.status);
        turn.onEvent({ type: "activity", id: `${id}:agent`, name: title || "Subagent",
          status: status === "created" ? "in progress" : status === "idle" ? "completed" : status || "in progress",
          output: children.get(id), details: { kind: "subagent", agent: title || "subagent", parentToolUseId: id } });
      }
    }
  });
  try {
    const capabilities = await initialize(profile, rpc);
    if (turn.mcpServers?.length && object(capabilities.mcpCapabilities).http !== true) {
      throw new Error(`The installed ${profile.label} runtime did not advertise HTTP MCP support.`);
    }
    const sessionOptions = { cwd: turn.cwd, mcpServers: turn.mcpServers ?? [] };
    canClose = Boolean(object(capabilities.sessionCapabilities).close);
    const canResume = object(capabilities.sessionCapabilities).resume !== undefined;
    if ((turn.threadId || turn.requireResume) && !canResume && capabilities.loadSession !== true) {
      throw new Error(`This ${profile.label} CLI cannot reopen sessions.`);
    }
    // `session/load` replays history as updates; `prompting` is still false, so the replay is ignored.
    const opened = turn.threadId
      ? await rpc.request(canResume ? "session/resume" : "session/load", { ...sessionOptions, sessionId: turn.threadId })
      : await rpc.request("session/new", sessionOptions);
    if (turn.threadId && opened.sessionId != null && opened.sessionId !== turn.threadId) {
      throw new Error(`${profile.label} did not reopen the requested session.`);
    }
    sessionId = turn.threadId || string(opened.sessionId);
    if (!sessionId) throw new Error(`${profile.label} did not return a session ID.`);
    model = string(object(opened.models).currentModelId) || undefined;
    configuration(opened.configOptions);
    async function select(category: string, value: string | undefined, required = true) {
      if (!value) return;
      const option = configOption(advertised, category);
      if (!option.id || !option.choices.some(({ id }) => id === value)) {
        if (!required) return;
        throw new Error(`${profile.label} does not advertise that ${category === "model" ? "model" : "reasoning level"} in this session.`);
      }
      if (option.current === value) return;
      const updated = await rpc.request("session/set_config_option", { sessionId, configId: option.id, value });
      configuration(updated.configOptions);
      if (configOption(advertised, category).current !== value) {
        throw new Error(`${profile.label} did not confirm the requested session setting.`);
      }
    }
    const mode = profile.mode?.(turn.policy);
    if (mode) {
      // Modes are advertised either as a config option or through the legacy `modes` field.
      const modes = object(opened.modes);
      if (configOption(advertised, "mode").choices.some(({ id }) => id === mode)) await select("mode", mode, false);
      else if (array(modes.availableModes).map(object).some(({ id }) => id === mode) && modes.currentModeId !== mode) {
        await rpc.request("session/set_mode", { sessionId, modeId: mode });
      }
    }
    await select("model", turn.selection?.model);
    await select("thought_level", turn.selection?.effort === "default" ? undefined : turn.selection?.effort);
    await turn.onThread(sessionId);
    turn.signal.throwIfAborted();
    const prompt: Array<Record<string, string>> = [{ type: "text", text: turn.prompt }];
    for (const skill of turn.skills ?? []) prompt.push({ type: "text", text: `Selected skill: ${skill.name}\n${skill.instructions}` });
    if (object(capabilities.promptCapabilities).image === true) {
      let bytesLeft = 20 * 1024 * 1024;
      for (const attachment of turn.attachments) {
        const image = await readAttachedImage(attachment, bytesLeft);
        if (!image) continue;
        bytesLeft -= image.bytes.length;
        prompt.push({ type: "image", data: image.bytes.toString("base64"), mimeType: image.mimeType });
      }
    }
    turn.signal.throwIfAborted();
    prompting = true;
    const result = await rpc.request("session/prompt", { sessionId, prompt }, 30 * 60_000);
    prompting = false;
    const usage = object(result.usage);
    const input = count(usage.inputTokens);
    if (input !== undefined || lastUsage) {
      turn.onEvent({ type: "usage", metadata: {
        providerId: profile.id, providerName: profile.label, requestedModel: model, modelSource: "requested",
        contextTokens: lastUsage?.used ?? input ?? 0, contextTokensSource: "reported", contextWindow: lastUsage?.size,
        usage: { reported: { promptTokens: input, completionTokens: count(usage.outputTokens), totalTokens: count(usage.totalTokens),
          cachedInputTokens: count(usage.cachedReadTokens), cacheCreationInputTokens: count(usage.cachedWriteTokens),
          reasoningOutputTokens: count(usage.thoughtTokens) }, estimated: {} },
      } });
    }
    if (result.stopReason === "cancelled") {
      // Some agents end the turn when a permission is rejected; that is not a user stop.
      if (denied && !turn.signal.aborted) {
        turn.onEvent({ type: "notice", name: "log", data: `${profile.label} ended the turn after a permission was declined.` });
        return { state: "completed", code: 0 };
      }
      return { state: "cancelled", code: 0 };
    }
    if (result.stopReason === "refusal") throw new Error(`${profile.label} declined this request.`);
    if (result.stopReason === "max_tokens" || result.stopReason === "max_turn_requests") {
      // Vendor-side limits: the runtime decides these, not Penguin.
      return result.stopReason === "max_tokens"
        ? { state: "failed", code: 1, stopReason: "truncated", limit: { kind: "output", source: "provider", continuable: true } }
        : { state: "failed", code: 1, stopReason: "max-turns", limit: { kind: "turns", source: "provider", continuable: true } };
    }
    if (result.stopReason !== "end_turn") {
      throw new Error(`${profile.label} ended this turn with an unsupported status.`);
    }
  } catch (error) {
    if (prompting && sessionId && !turn.signal.aborted) rpc.notify("session/cancel", { sessionId });
    if (profile.authError(error)) throw new Error(profile.signIn);
    throw error;
  } finally {
    prompting = false;
    if (canClose && sessionId) await rpc.request("session/close", { sessionId }, 2500).catch(() => undefined);
    stopAbort();
    rpc.stop();
  }
}

/** ACP's conventional authentication failure (`-32000 Authentication required`). */
export function acpAuthError(error: unknown) {
  return error instanceof RuntimeRpcError && error.code === -32000;
}
