import path from "node:path";
import { readAttachedImage } from "../llm/images.js";
import { VERSION } from "../version.js";
import type { AgentRuntime, RuntimeConfiguration } from "./agent.js";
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

export const antigravityRuntime: AgentRuntime = {
  id: "antigravity",
  label: "Antigravity",
  command: "agy",
  loginCommand: "agy acp --login",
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
      // The preset decides the policy; the vendor sandbox is the second layer.
      const allowed = turn.policy === "full-access" ? true
        : turn.policy === "read-only" ? ["read", "search", "think", "fetch"].includes(kind)
        : locations.every((location) => inside(turn.cwd, location));
      const selected = allowed ? allow : deny;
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
      const canResume = object(capabilities.sessionCapabilities).resume !== undefined;
      if (turn.threadId && !canResume && capabilities.loadSession !== true) throw new Error("This Antigravity CLI cannot reopen sessions.");
      const opened = turn.threadId
        ? await rpc.request(canResume ? "session/resume" : "session/load", { ...sessionOptions, sessionId: turn.threadId })
        : await rpc.request("session/new", sessionOptions);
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
      prompting = true;
      const result = await rpc.request("session/prompt", { sessionId, prompt }, 30 * 60_000);
      if (result.stopReason === "cancelled") throw new Error("Antigravity turn interrupted.");
      if (result.stopReason === "refusal") throw new Error("Antigravity declined this request.");
      if (!["end_turn", "max_tokens", "max_turn_requests"].includes(string(result.stopReason))) {
        throw new Error("Antigravity ended this turn with an unsupported status.");
      }
    } catch (error) {
      if (error instanceof RuntimeRpcError && error.code === -32000) {
        throw new Error("Sign in with the official Antigravity CLI using agy acp --login.");
      }
      throw error;
    } finally { stopAbort(); rpc.stop(); }
  },
};
