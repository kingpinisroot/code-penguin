// PENGUIN: Reads a run request and plans the run: conversation, runtime, prompt or slash command, attachments, model,
// permissions and tools. Nothing is registered or started here, so every refusal is a plain JSON error.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DEFAULT_SUBAGENTS, sessionHistory } from "../cli.js";
import type { ProviderToolCall } from "../llm/provider.js";
import { isReasoningMode } from "../llm/reasoning.js";
import { activePluginComponents } from "../plugins/index.js";
import type { AgentRuntime } from "../runtime/agent.js";
import { defaultRuntime, runtimeFor, runtimes } from "../runtime/registry.js";
import { readRuntimeSettings } from "../runtime/settings.js";
import { chatSettings, isResponseAnchor, runtimeLink, runtimeMessages, type ChatSettings } from "../sessions/index.js";
import { selectedSessionEvents } from "../sessions/variants.js";
import type { SourceReference } from "../sources.js";
import { parsePluginMention, parseSlashPrompt } from "./chat.js";
import { bodyOf } from "./http-core.js";
import { resolveEffectiveAccess } from "./permissions.js";
import { normalizeSources } from "./projects-api.js";
import { desktopReasoningDefault } from "./providers.js";
import { RequestError, record } from "./request.js";
import type { RunMessage, RunPlan, RunRouteContext } from "./runs-api-types.js";
import { activePermissionPreset, assertModelSelection, modelSelection, permissionFallback, planRuntimeTurn } from "./runtime-plan.js";
import { assertModelEnabled, desktopChatSettings } from "./sessions-api.js";

/** What is known about a run request before its prompt is read. */
type MessageRequest = Pick<RunPlan, "isChatRun" | "requestedSession" | "savedRuntime" | "runtime" | "handoffFrom" | "regenerateAt" |
  "runWorkspace" | "runPrefs"> & { input: Record<string, unknown>; continueSession: boolean };

/**
 * Reads the prompt, resolves its slash command or plugin mention and collects the attachments. A command that needs no
 * model turn is run and answered here; the result is then undefined.
 */
async function readMessage(response: ServerResponse, ctx: RunRouteContext, request: MessageRequest): Promise<RunMessage | undefined> {
  const { sessionGuard, commandsFor, nativeCommand } = ctx;
  const { input, isChatRun, requestedSession, savedRuntime, runtime, handoffFrom, regenerateAt, runWorkspace, runPrefs } = request;
  let { continueSession } = request;
  let prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  let command: { name: string; skillId?: string } | undefined;
  let commandArgs: string | undefined;
  let messageAttachments: SourceReference[] = [];
  let initialTool: ProviderToolCall | undefined;
  const resumedCommand = continueSession && requestedSession
    ? selectedSessionEvents(requestedSession.events, regenerateAt).reverse().find(({ event, eventIndex }) =>
      eventIndex >= (savedRuntime?.startEventIndex ?? 0) && event.type === "user")?.event.command?.name
    : undefined;
  let readOnlyCommand = resumedCommand === "plan" || resumedCommand === "review";
  if (isChatRun) {
    if ((input.prompt !== undefined && typeof input.prompt !== "string") ||
        (typeof input.prompt === "string" && Buffer.byteLength(input.prompt) > 48 * 1024)) {
      throw new RequestError(400, "Enter a prompt under 48 KiB.");
    }
    if (continueSession && (!requestedSession || prompt)) {
      throw new RequestError(400, "Continuing a saved message requires its session ID and an empty prompt.");
    }
    if (!continueSession) {
      const slash = parseSlashPrompt(prompt);
      if (slash && !runtime.features.commands) {
        if (slash.name !== "continue" || !requestedSession) throw new RequestError(400, "Use a regular message in this runtime.");
        prompt = slash.args || "Continue from where you left off.";
      } else if (slash) {
        const selectedCommand = (await commandsFor(runWorkspace, runPrefs)).find(({ name }) => name === slash.name);
        if (!selectedCommand) throw new RequestError(400, `Unknown or unavailable command: /${slash.name}.`);
        if (handoffFrom && (selectedCommand.kind === "continue" || (selectedCommand.kind === "native" && slash.name !== "subagent"))) {
          throw new RequestError(400, "Send a regular message to switch this chat to another runtime.", "handoff_unsupported");
        }
        command = { name: selectedCommand.name, skillId: selectedCommand.skillId };
        if (selectedCommand.kind === "continue") {
          const history = requestedSession && sessionHistory(runtimeMessages(requestedSession.events));
          if (!history || !history.some((message) => message.role === "user")) {
            throw new RequestError(400, "Choose a conversation with a user message to continue.");
          }
          const hasAttachments = Array.isArray(input.attachments) && input.attachments.length > 0;
          continueSession = !slash.args && !hasAttachments && history.at(-1)?.role !== "assistant";
          prompt = slash.args || (continueSession ? "" : "Continue from where you left off.");
          const previous = selectedSessionEvents(requestedSession!.events).reverse().find(({ event, eventIndex }) =>
            eventIndex >= (savedRuntime?.startEventIndex ?? 0) && event.type === "user")?.event.command?.name;
          readOnlyCommand = previous === "plan" || previous === "review";
          if (readOnlyCommand) command.name = previous!;
        } else if (selectedCommand.kind === "plan" || selectedCommand.kind === "review") {
          readOnlyCommand = true;
          if (!slash.args && !requestedSession?.messages.some(({ role }) => role === "user")) {
            throw new RequestError(400, `Enter a task or scope after /${slash.name}.`);
          }
          prompt = selectedCommand.kind === "plan"
            ? `Prepare an implementation plan. Ask about essential ambiguities and list verification steps.\n\n${slash.args || "Plan the current task."}`
            : `Review the requested code for defects and regressions. Report actionable findings with file references.\n\n${slash.args || "Review the code discussed in this conversation."}`;
        } else if (selectedCommand.kind === "native") {
          if (slash.name === "subagent" && slash.args && slash.args !== "list") {
            const delegation = /^(\S+)\s+([\s\S]+)$/.exec(slash.args);
            if (!delegation) throw new RequestError(400, "Use /subagent <name> <task>.");
            const [, agent, task] = delegation;
            initialTool = { id: randomUUID(), name: "task", args: { agent, prompt: task } };
            prompt = `Delegate to ${agent} and summarize the result.\n\n${task}`;
          } else {
            // Commands are conversation-scoped or read-only.
            if (requestedSession) sessionGuard(requestedSession.id);
            else if (ctx.deleting) throw new RequestError(409, "Wait for the current operation to finish.", "busy");
            ctx.deleting = true;
            try {
              const data = await nativeCommand(slash.name, slash.args, requestedSession, runWorkspace, runPrefs, record(input.options ?? {}));
              response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
              response.end([
                { type: "command_result", data: { name: slash.name, ...data }, at: Date.now() },
                { type: "finished", data: { code: 0, stopped: false }, at: Date.now() },
              ].map((event) => JSON.stringify(event)).join("\n") + "\n");
            } finally { ctx.deleting = false; }
            return undefined;
          }
        } else {
          if (slash.args) commandArgs = slash.args;
          prompt = slash.args || `Apply the ${selectedCommand.label} skill to the current conversation and workspace.`;
        }
      } else if (prompt.startsWith("//") && parseSlashPrompt(prompt.slice(1))) {
        prompt = prompt.slice(1);
      } else if (runtime.features.commands) {
        const mention = parsePluginMention(prompt);
        if (mention) {
          const available = await commandsFor(runWorkspace, runPrefs);
          const fromPlugin = available.filter((item) => item.pluginId?.toLowerCase() === mention.id);
          const pluginCommand = fromPlugin.find((item) => item.name === `${mention.id}:${mention.id}`)
            ?? fromPlugin.find((item) => item.name === mention.id)
            ?? (fromPlugin.length === 1 ? fromPlugin[0] : undefined);
          if (pluginCommand) {
            command = { name: pluginCommand.name, skillId: pluginCommand.skillId };
            if (mention.args) commandArgs = mention.args;
            prompt = mention.args || `Apply the ${pluginCommand.label} skill to the current conversation and workspace.`;
          }
        }
      }
    }
    if (!continueSession && input.attachments !== undefined) {
      messageAttachments = await normalizeSources(input.attachments, 16, 1024, true);
    }
    if (!continueSession && !prompt && !messageAttachments.length) throw new RequestError(400, "Enter a prompt or attach a file.");
    if (continueSession && !requestedSession?.messages.some((message) => message.role === "user")) {
      throw new RequestError(400, "Choose a conversation with a user message to continue.");
    }
    if (!continueSession && Buffer.byteLength(JSON.stringify({ type: "user", role: "user", content: prompt, command, attachments: messageAttachments })) > 64 * 1024 - 128) {
      throw new RequestError(400, "The prompt and attachments exceed the message size limit.");
    }
  }
  return { prompt, command, commandArgs, messageAttachments, initialTool, continueSession, readOnlyCommand };
}

/**
 * Validates a run request and settles everything the run needs to know before it is registered. The result is undefined
 * when the request was a slash command that needed no run and has been answered. Any other path is a 404.
 */
export async function planRun(request: IncomingMessage, response: ServerResponse, url: URL,
  ctx: RunRouteContext): Promise<RunPlan | undefined> {
  const { settings, penguinHome, pluginRegistry, sessionById, chatContext, chatConfig, runFlags, memoryForProject, inventoryFor, settingsTrusted, assertReviewed } = ctx;
  const { pathname } = url;
  const regenerateRoute = pathname.match(/^\/api\/sessions\/([a-z0-9][a-z0-9-]{0,127})\/regenerate$/i);
  const isChatRun = pathname === "/api/run" || Boolean(regenerateRoute);
  if (request.method !== "POST" || !(isChatRun || pathname === "/api/tool" || pathname === "/api/tools")) {
    throw new RequestError(404, "Route not found.");
  }
  const input = await bodyOf(request);
  if (ctx.deleting) throw new RequestError(409, "Another operation is active in this desktop window.", "busy");
  const continueSession = Boolean(regenerateRoute) || input.continueSession === true;
  const requestedId = regenerateRoute?.[1] ?? input.session;
  const requestedSession = isChatRun && typeof requestedId === "string" ? await sessionById(requestedId) : undefined;
  const savedRuntime = requestedSession && runtimeLink(requestedSession.events);
  const previousRuntime = savedRuntime?.runtime ?? defaultRuntime.id;
  const runtime = runtimeFor(input.runtime ?? previousRuntime);
  if (!runtime || (!isChatRun && !runtime.features.localTools)) throw new RequestError(400, "Choose a supported chat runtime.");
  // A normal prompt to another runtime hands the chat off in the same turn
  // (src/desktop/RUN_TURNS_CONTRACT.md). Regenerate and continue cannot.
  const handoffFrom = requestedSession && runtime.id !== previousRuntime ? previousRuntime : undefined;
  if (handoffFrom && (pathname !== "/api/run" || continueSession)) {
    throw new RequestError(400, "Switch the active runtime segment before sending.");
  }
  if (!runtime.features.regenerate && (regenerateRoute || continueSession)) {
    throw new RequestError(400, "Send a follow-up to continue this runtime conversation.");
  }
  let regenerateAt: number | undefined;
  if (regenerateRoute) {
    if (!Number.isInteger(input.eventIndex) || Number(input.eventIndex) < (savedRuntime?.startEventIndex ?? 0) || !requestedSession || !isResponseAnchor(requestedSession.events[Number(input.eventIndex)])) {
      throw new RequestError(400, "Choose an assistant response to regenerate.");
    }
    regenerateAt = Number(input.eventIndex);
    if (!runtimeMessages(requestedSession.events, regenerateAt).some((message) => message.role === "user")) {
      throw new RequestError(400, "The selected response has no preceding user message to regenerate.");
    }
  }
  const { project, projectId, runWorkspace, runPrefs, savedPrefs } = chatContext(input.projectId, requestedSession);
  if (handoffFrom && runWorkspace !== requestedSession!.workspace) {
    throw new RequestError(400, "Restore the original workspace before switching.");
  }
  // Also under Full Access: that is about what the agent may do, not about what the project starts by itself.
  await assertReviewed(runWorkspace);
  let mcpProbe: string | undefined;
  if (pathname === "/api/tools" && input.mcpServer !== undefined) {
    const config = await chatConfig(runWorkspace, runPrefs);
    if (typeof input.mcpServer !== "string" || !Object.hasOwn(config.mcpServers ?? {}, input.mcpServer) ||
        config.mcpServers?.[input.mcpServer].disabled) {
      throw new RequestError(400, "Choose an enabled MCP server to check.");
    }
    mcpProbe = input.mcpServer;
  }
  let savedChat = desktopChatSettings(requestedSession?.events ?? [], runPrefs);
  if (input.reasoning !== undefined && !isReasoningMode(input.reasoning)) {
    throw new RequestError(400, "Choose a supported reasoning effort.");
  }
  const message = await readMessage(response, ctx, { input, isChatRun, continueSession, requestedSession, savedRuntime, runtime,
    handoffFrom, regenerateAt, runWorkspace, runPrefs });
  if (!message) return undefined;
  const { messageAttachments, initialTool, readOnlyCommand } = message;
  const config = await chatConfig(runWorkspace, runPrefs);
  const runSettings = readRuntimeSettings(config.agent, config.projectContext);
  const plugins = await pluginRegistry.list();
  const inventory = await inventoryFor(config, plugins, runWorkspace, runPrefs);
  // Delegates and shared MCP servers start later in the run, so every runtime's
  // capabilities are captured now: a change made meanwhile applies to the next run.
  const capabilitySnapshot = new Map(await Promise.all(Object.values(runtimes)
    .map(async (item) => [item.id, await inventory.activeIds(item)] as const)));
  const capabilitiesOf = (item: AgentRuntime) => capabilitySnapshot.get(item.id) ?? new Set<string>();
  const capabilityIds = capabilitiesOf(runtime);
  // A handoff starts the new segment from its own settings, like POST /api/sessions/:id/runtime.
  let planInput = input;
  let handoffSettings: ChatSettings | undefined;
  if (handoffFrom && requestedSession) {
    const preset = input.permissionPreset ?? chatSettings(requestedSession.events).permissionPreset ?? activePermissionPreset(runPrefs, config);
    handoffSettings = {};
    if (runtime.modelSource === "provider" && input.runtimeSelection !== undefined) {
      const { provider, model, effort } = record(input.runtimeSelection);
      const owner = provider ?? modelSelection(config, runPrefs).provider;
      if (typeof owner !== "string" || typeof model !== "string" || (effort !== undefined && !isReasoningMode(effort))) {
        throw new RequestError(400, "Choose a valid provider, model and reasoning effort.");
      }
      assertModelSelection(runPrefs, owner, model);
      handoffSettings.model = { provider: owner, model };
      if (isReasoningMode(effort)) handoffSettings.reasoning = effort;
    }
    planInput = { ...input, permissionPreset: preset, reasoning: handoffSettings.reasoning ?? input.reasoning };
    savedChat = { ...handoffSettings };
  }
  // Only the new segment's history belongs to a handoff turn.
  const history = requestedSession && !handoffFrom ? runtimeMessages(requestedSession.events, regenerateAt) : [];
  const attachments = [...new Map([
    ...(requestedSession?.attachments ?? []), ...history.flatMap((item) => item.attachments ?? []), ...messageAttachments,
  ].map((source) => [source.path, source])).values()];
  const { provider: namedProvider, model: namedModel } = record(input.options ?? {});
  if (isChatRun && !runPrefs.providers?.some(({ id, models }) => id === namedProvider && models.includes(String(namedModel)))) {
    assertModelEnabled(savedPrefs, namedProvider, namedModel);
  }
  // A model's own default mode is more specific than the configured one for all models; desktopTarget applies it.
  const planned = modelSelection(config, runPrefs,
    typeof namedProvider === "string" && namedProvider && typeof namedModel === "string" && namedModel
      ? { provider: namedProvider, model: namedModel } : savedChat.model,
    typeof namedProvider === "string" && namedProvider ? namedProvider : undefined,
    typeof namedModel === "string" && namedModel ? namedModel : undefined);
  const planConfig = desktopReasoningDefault(runPrefs.providers?.find(({ id }) => id === planned.provider), planned.model)
    ? { ...config, model: { ...config.model, reasoning: undefined } } : config;
  const turn = await planRuntimeTurn({ runtime, input: planInput, config: planConfig, runPrefs, savedChat, requestedSession, runWorkspace,
    workspaceSelected: Boolean(project.workspace), penguinHome, sharedFlags: await runFlags(runWorkspace), attachments, readOnlyCommand, isChatRun,
    key: settings.preferences?.key });
  const handoffFullAccess = turn.policy === "full-access" ||
    (turn.permissionPreset !== undefined && resolveEffectiveAccess(turn.permissionPreset, permissionFallback(runPrefs, config)).isFullAccess);
  if (handoffFrom && handoffFullAccess && (input.permissionPreset !== "full-access" || input.confirmFullAccess !== true)) {
    throw new RequestError(400, "Confirm Full Access for the new runtime or select a restricted preset.", "full_access_unconfirmed");
  }
  const runMemory = memoryForProject(project, runWorkspace);
  const names = new Set([...DEFAULT_SUBAGENTS, ...activePluginComponents(plugins.filter(({ id }) => capabilityIds.has(`plugin:${id}`))).agents].map(({ name }) => name));
  const agents = input.agents;
  if (agents !== undefined && (!Array.isArray(agents) || agents.some((name) => !names.has(name)))) {
    throw new RequestError(400, "Unknown helper agent.");
  }
  if (initialTool && (!names.has(String(initialTool.args.agent)) ||
      (Array.isArray(agents) && !agents.includes(initialTool.args.agent)))) {
    throw new RequestError(400, "Choose an available helper from /subagent.");
  }
  let tool: ProviderToolCall | undefined;
  if (isChatRun) {
    if (requestedId !== undefined && requestedId !== null) {
      if (typeof requestedId !== "string") throw new RequestError(400, "Invalid session.");
      turn.argv?.push(`--session=${requestedId}`);
    }
  }
  if (pathname === "/api/tool") {
    if (typeof input.name !== "string" || !/^[a-z0-9_-]{1,160}$/i.test(input.name)) {
      throw new RequestError(400, "Choose a tool.");
    }
    tool = { name: input.name, args: record(input.args), id: randomUUID() };
  }
  return {
    pathname, isChatRun, clientRequestId: input.clientRequestId, message, attachments,
    requestedSession, savedChat, savedRuntime, runtime, handoffFrom, handoffSettings, regenerateAt,
    project, projectId, runWorkspace, trusted: await settingsTrusted(runWorkspace), runPrefs, savedPrefs, config, runSettings, plugins, runMemory,
    capabilitiesOf, capabilityIds, turn, persistReasoning: input.persistReasoning === true && input.reasoning !== undefined, agents, tool, mcpProbe,
  };
}
