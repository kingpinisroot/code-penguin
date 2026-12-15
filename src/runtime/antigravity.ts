import path from "node:path";
import { readAttachedImage } from "../llm/images.js";
import { VERSION } from "../version.js";
import { acpCapabilities } from "./capabilities.js";
import { defineRuntime, type RuntimeConfiguration, type RuntimeModel } from "./agent.js";
import { array, count, object, runtimeAbort, runtimeExecutable, RuntimeRpcError, runtimeRpc, string } from "./rpc.js";

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function configOption(options: unknown, category: string) {
  const option = array(options).map(object).find((item) => item.category === category && item.type === "select");
  const id = string(option?.id);
  const current = string(option?.currentValue);
  const choices = new Map<string, { id: string; name: string }>();
  const items = array(option?.options).map(object).flatMap((item) => item.group ? array(item.options).map(object) : [item]);
  for (const item of items.slice(0, category === "model" ? 60 : 16)) {
    const value = string(item.value);
    if (value && value.length <= 200) choices.set(value, { id: value, name: (string(item.name) || value).slice(0, 80) });
  }
  return { id, current, choices: [...choices.values()] };
}

/** Model catalog probe: bounded, cached briefly per workspace, never caching failures. */
export const ANTIGRAVITY_MODEL_PROBE = Object.freeze({ timeoutMs: 15_000, cacheMs: 60_000, maxEntries: 32 });
const SIGN_IN = "Sign in with the official Antigravity CLI using agy acp --login.";
const modelCache = new Map<string, { at: number; configuration: RuntimeConfiguration }>();
const modelProbes = new Map<string, Promise<RuntimeConfiguration>>();

/** Test hook: forget cached catalogs. */
export function resetAntigravityModelCache() {
  modelCache.clear();
  modelProbes.clear();
}

/**
 * Open a throwaway sandboxed ACP session to read the advertised model and
 * reasoning choices, then close it. No prompt is sent and no MCP server is
 * shared. Errors propagate (mapped to the sign-in hint for RPC -32000).
 */
async function probeConfiguration(cwd: string): Promise<RuntimeConfiguration> {
  const command = await runtimeExecutable("agy");
  if (!command) throw new Error("Install agy and restart Code Penguin.");
  const rpc = runtimeRpc({ command, args: ["acp", "--sandbox"], cwd, acp: true });
  rpc.requests(async (method) => method === "session/request_permission" ? { outcome: { outcome: "cancelled" } } : undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error("Antigravity did not list its models in time.")); rpc.stop(); },
      ANTIGRAVITY_MODEL_PROBE.timeoutMs);
    timer.unref();
  });
  let sessionId = "";
  let canClose = false;
  try {
    return await Promise.race([deadline, (async () => {
      const initialized = await rpc.request("initialize", {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "code-penguin", version: VERSION },
      }, ANTIGRAVITY_MODEL_PROBE.timeoutMs);
      if (initialized.protocolVersion !== 1) throw new Error("This Antigravity CLI uses an unsupported ACP version.");
      canClose = Boolean(object(object(initialized.agentCapabilities).sessionCapabilities).close);
      const opened = await rpc.request("session/new", { cwd, mcpServers: [] }, ANTIGRAVITY_MODEL_PROBE.timeoutMs);
      sessionId = string(opened.sessionId);
      const models = configOption(opened.configOptions, "model");
      const efforts = configOption(opened.configOptions, "thought_level");
      const model = models.current || string(object(opened.models).currentModelId) || undefined;
      return { model, effort: efforts.current || undefined, models: models.choices, efforts: efforts.choices };
    })()]);
  } catch (error) {
    if (error instanceof RuntimeRpcError && error.code === -32000) throw new Error(SIGN_IN);
    throw error;
  } finally {
    clearTimeout(timer);
    if (canClose && sessionId) await rpc.request("session/close", { sessionId }, 2500).catch(() => undefined);
    rpc.stop();
  }
}

async function catalogConfiguration(cwd: string): Promise<RuntimeConfiguration> {
  const cached = modelCache.get(cwd);
  if (cached && Date.now() - cached.at < ANTIGRAVITY_MODEL_PROBE.cacheMs) return cached.configuration;
  // Concurrent requests for one workspace share a single probe.
  let pending = modelProbes.get(cwd);
  if (!pending) {
    pending = probeConfiguration(cwd).then((configuration) => {
      modelCache.delete(cwd);
      modelCache.set(cwd, { at: Date.now(), configuration });
      while (modelCache.size > ANTIGRAVITY_MODEL_PROBE.maxEntries) modelCache.delete(modelCache.keys().next().value!);
      return configuration;
    }).finally(() => modelProbes.delete(cwd));
    modelProbes.set(cwd, pending);
  }
  return pending;
}

/**
 * Runtime models from the catalog and, for an open chat, its saved session
 * configuration: the session's current model is the default and keeps its
 * advertised efforts. ACP only lists efforts for the current model, so other
 * models report none (pick "default").
 */
export function antigravityModels(catalog: RuntimeConfiguration | undefined, session?: RuntimeConfiguration): RuntimeModel[] {
  const current = session?.model ?? catalog?.model;
  const models = new Map<string, { id: string; name: string }>();
  for (const model of [...(catalog?.models ?? []), ...(session?.models ?? [])]) if (!models.has(model.id)) models.set(model.id, model);
  const effortsFor = (id: string) => session?.model === id ? session
    : catalog?.model === id && !session?.model ? catalog : undefined;
  return [...models.values()].map((model) => {
    const source = effortsFor(model.id);
    const efforts = source?.efforts.map(({ id }) => id) ?? [];
    return { id: model.id, name: model.name, defaultModel: model.id === current, efforts,
      defaultEffort: source?.effort && efforts.includes(source.effort) ? source.effort : undefined };
  });
}

export const antigravityRuntime = defineRuntime({
  features: { requiresWorkspace: true, localTools: false, commands: false, regenerate: false },
  session: "vendor", modelSource: "catalog", mcp: "shared-https", steering: false, steeringMode: null, capabilities: acpCapabilities,
  id: "antigravity",
  label: "Antigravity",
  command: "agy",
  loginCommand: "agy acp --login",
  async models(cwd, context) {
    const session = context?.configuration;
    let catalog: RuntimeConfiguration | undefined;
    try { catalog = await catalogConfiguration(cwd); }
    catch (error) {
      // An open chat still has the choices its session advertised.
      if (session?.models.length) return antigravityModels(undefined, session);
      throw error;
    }
    return antigravityModels(catalog, session);
  },
  async run(turn) {
    turn.signal.throwIfAborted();
    const command = await runtimeExecutable("agy");
    if (!command) throw new Error("Install agy and restart Code Penguin.");
    const sandboxed = turn.policy !== "full-access";
    // The terminal sandbox is kept for Read Only and Workspace Write. Full
    // Access removes it and lets the vendor skip permission prompts.
    const rpc = runtimeRpc({
      command,
      args: ["acp", ...(sandboxed ? ["--sandbox"] : []),
        ...(turn.policy === "full-access" ? ["--dangerously-skip-permissions"] : [])],
      cwd: turn.cwd,
      acp: true,
    });
    let sessionId: string | undefined;
    let model: string | undefined;
    let prompting = false;
    let canClose = false;
    let advertised: unknown;
    const tools = new Map<string, string>();
    function configuration(options: unknown) {
      advertised = options;
      const offeredModel = configOption(options, "model");
      const offeredEffort = configOption(options, "thought_level");
      model = offeredModel.current || model;
      const settings: RuntimeConfiguration = { model, effort: offeredEffort.current || undefined,
        models: offeredModel.choices, efforts: offeredEffort.choices };
      turn.onEvent({ type: "configuration", configuration: settings });
    }
    // Pending ACP requests are rejected by the transport. Close the permission
    // window synchronously too, including when a decision is still outstanding.
    rpc.disconnected(() => { prompting = false; });
    const stopAbort = runtimeAbort(turn.signal, () => {
      if (sessionId && prompting) rpc.notify("session/cancel", { sessionId });
    }, () => rpc.stop());
    rpc.requests(async (method, params) => {
      if (method !== "session/request_permission") return undefined;
      const cancelled = { outcome: { outcome: "cancelled" } };
      if (!sessionId || !prompting || sessionId !== params.sessionId || turn.signal.aborted) return cancelled;
      const options = array(params.options).map(object);
      const allow = options.find(({ kind }) => kind === "allow_once")
        ?? options.find(({ kind }) => kind === "allow_always");
      const deny = options.find(({ kind }) => kind === "reject_once")
        ?? options.find(({ kind }) => kind === "reject_always");
      const tool = object(params.toolCall);
      const kind = string(tool.kind) || "other";
      const locations = array(tool.locations).map(object).map((entry) => string(entry.path)).filter(Boolean);
      const unrestricted = turn.policy === "full-access";
      const inScope = unrestricted || ((kind !== "edit" || locations.length > 0) &&
        (tool.locations == null || Array.isArray(tool.locations)) && locations.length === array(tool.locations).length &&
        (await Promise.all(locations.map((location) => inside(turn.cwd, location) && turn.canEdit(location)))).every(Boolean));
      const permitted = inScope && (turn.policy !== "read-only" || ["read", "search", "think", "fetch"].includes(kind));
      const request = { turn: 1, tool: string(tool.title) || "Antigravity tool",
        args: { kind, locations, input: tool.rawInput, content: tool.content } };
      let selected = deny;
      if (permitted && allow) {
        if (allow.kind === "allow_always") {
          // A legacy boolean decision means once. Never persist a grant in a restricted session.
          const reply = unrestricted && await turn.interact?.({ ...request, kind: "permission",
            reason: "Antigravity can only remember this permission. Always allow this operation?" });
          if (reply && reply.allow && reply.remember) selected = allow;
        } else if (unrestricted || await turn.approve({ ...request, reason: "Allow this operation once?" })) {
          selected = allow;
        }
      }
      if (turn.signal.aborted || !prompting) return cancelled;
      return { outcome: selected && typeof selected.optionId === "string"
        ? { outcome: "selected", optionId: selected.optionId } : cancelled };
    });
    rpc.notifications((method, params) => {
      if (!prompting || method !== "session/update" || params.sessionId !== sessionId) return;
      const update = object(params.update);
      const content = object(update.content);
      if (update.sessionUpdate === "config_option_update") {
        configuration(update.configOptions);
      } else if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
        if (content.type === "text") turn.onEvent({
          type: update.sessionUpdate === "agent_message_chunk" ? "text" : "reasoning", delta: string(content.text),
        });
      } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        const id = string(update.toolCallId);
        const title = string(update.title) || tools.get(id) || "Antigravity tool";
        if (!id) return;
        tools.set(id, title);
        const output = array(update.content).map(object).flatMap(({ type, content }) => {
          const block = object(content);
          return type === "content" && block.type === "text" ? [string(block.text)] : [];
        }).join("\n");
        turn.onEvent({ type: "activity", id, name: title, status: string(update.status) || "in progress", output: output || undefined });
      } else if (update.sessionUpdate === "usage_update") {
        const used = count(update.used);
        if (used !== undefined) turn.onEvent({ type: "usage", metadata: {
          providerId: "antigravity", providerName: "Antigravity", requestedModel: model, modelSource: "requested",
          contextTokens: used, contextTokensSource: "reported", contextWindow: count(update.size),
          usage: { reported: {}, estimated: {} },
        } });
      }
    });
    try {
      const initialized = await rpc.request("initialize", {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "code-penguin", version: VERSION },
      });
      if (initialized.protocolVersion !== 1) throw new Error("This Antigravity CLI uses an unsupported ACP version.");
      const capabilities = object(initialized.agentCapabilities);
      if (turn.mcpServers?.length && object(capabilities.mcpCapabilities).http !== true) {
        throw new Error("The installed Antigravity runtime did not advertise HTTP MCP support.");
      }
      const sessionOptions = { cwd: turn.cwd, mcpServers: turn.mcpServers ?? [] };
      canClose = Boolean(object(capabilities.sessionCapabilities).close);
      const canResume = object(capabilities.sessionCapabilities).resume !== undefined;
      if ((turn.threadId || turn.requireResume) && !canResume && capabilities.loadSession !== true) throw new Error("This Antigravity CLI cannot reopen sessions.");
      const opened = turn.threadId
        ? await rpc.request(canResume ? "session/resume" : "session/load", { ...sessionOptions, sessionId: turn.threadId })
        : await rpc.request("session/new", sessionOptions);
      if (turn.threadId && opened.sessionId != null && opened.sessionId !== turn.threadId) {
        throw new Error("Antigravity did not reopen the requested session.");
      }
      sessionId = turn.threadId || string(opened.sessionId);
      if (!sessionId) throw new Error("Antigravity did not return a session ID.");
      model = string(object(opened.models).currentModelId) || undefined;
      configuration(opened.configOptions);
      async function select(category: string, value: string | undefined) {
        if (!value) return;
        const option = configOption(advertised, category);
        if (!option.id || !option.choices.some(({ id }) => id === value)) {
          throw new Error(`Antigravity does not advertise that ${category === "model" ? "model" : "reasoning level"} in this session.`);
        }
        if (option.current === value) return;
        const updated = await rpc.request("session/set_config_option", { sessionId, configId: option.id, value });
        configuration(updated.configOptions);
        if (configOption(advertised, category).current !== value) {
          throw new Error("Antigravity did not confirm the requested session setting.");
        }
      }
      await select("model", turn.selection?.model);
      await select("thought_level", turn.selection?.effort === "default" ? undefined : turn.selection?.effort);
      await turn.onThread(sessionId);
      turn.signal.throwIfAborted();
      const prompt: Array<Record<string, string>> = [{ type: "text", text: turn.prompt }];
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
      if (result.stopReason === "cancelled") return { state: "cancelled", code: 0 };
      if (result.stopReason === "refusal") throw new Error("Antigravity declined this request.");
      if (result.stopReason === "max_tokens" || result.stopReason === "max_turn_requests") {
        // Vendor-side limits: Antigravity decides these, not Penguin.
        return result.stopReason === "max_tokens"
          ? { state: "failed", code: 1, stopReason: "truncated", limit: { kind: "output", source: "provider", continuable: true } }
          : { state: "failed", code: 1, stopReason: "max-turns", limit: { kind: "turns", source: "provider", continuable: true } };
      }
      if (result.stopReason !== "end_turn") {
        throw new Error("Antigravity ended this turn with an unsupported status.");
      }
    } catch (error) {
      if (prompting && sessionId && !turn.signal.aborted) rpc.notify("session/cancel", { sessionId });
      if (error instanceof RuntimeRpcError && error.code === -32000) {
        throw new Error("Sign in with the official Antigravity CLI using agy acp --login.");
      }
      throw error;
    } finally {
      prompting = false;
      if (canClose && sessionId) await rpc.request("session/close", { sessionId }, 2500).catch(() => undefined);
      stopAbort();
      rpc.stop();
    }
  },
});
