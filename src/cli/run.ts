import { limitToChat } from "../application/chatAccess.js";
import { SubagentTranscriptStore, type SubagentTranscript } from "../subagents/transcript.js";
import fs from "node:fs";
import path from "node:path";
import { discoverCodexSkills } from "../skills/codex.js";
import { readSkillActivation } from "../skills/activation.js";
import { VERSION } from "../version.js";
import type { PenguinConfig, SkillConfig } from "../config/index.js";
import { runAgentLoop, type CompactionInfo, type LoopResult, type ResponseMetadata } from "../core/loop.js";
import { compactionBoundary, COMPACTION_SUMMARY_LIMIT, type CompactionBoundary } from "../sessions/threads.js";
import { resolveTelemetry, telemetryRequested } from "../telemetry/otel.js";
import { DEFAULT_REPO_MAP_TOKENS, MAX_REPO_MAP_TOKENS } from "../context/repomap.js";
import { isContextLimitError, providerFailure } from "../llm/errors.js";
import type { ChatMessage } from "../llm/provider.js";
import { readRuntimeSettings } from "../runtime/settings.js";
import { appendResponseVariant, appendSessionEvent, chatSettings, redactSecretsInString, type Session, type SessionEvent } from "../sessions/index.js";
import { nativeRunEnd, runEndFields, runStartFields, terminalRunEnd, type RunEnd } from "../sessions/run-end.js";
import { createCheckpointStore, type CheckpointMeta } from "../checkpoints/index.js";
import { McpManager } from "../mcp/client.js";
import { SubagentManager } from "../subagents/manager.js";
import { DEFAULT_SUBAGENTS } from "../subagents/index.js";
import { expandSkillArguments } from "../plugins/markdown.js";
import type { ChangeArtifact } from "../core/changes.js";
import { boolFlag, expandHome, jsonLine, line, maxTokensFlag, parseIntegerFlag, stringFlag, type Ctx } from "./args.js";
import { askLine, buildSecurity, connectConfiguredMcp, makeApprover, makeUi, prepareProvider, providerSpec, readConfig, runtimePlugins, sandboxMode, trustsProject } from "./runtime.js";
import { boundedChanges, resolveSession, sessionEventFor } from "./sessions.js";
import { desktopToolCommand } from "./desktop-tool.js";

/**
 * Repository map for a run: `--repo-map[=tokens]` enables it, `--no-repo-map`
 * disables it, otherwise `context.repoMap.enabled` decides (default off).
 */
function repoMapOption(ctx: Ctx, config: PenguinConfig): { tokenBudget: number; exclude?: string[] } | undefined {
  if (boolFlag(ctx.flags, "no-repo-map")) return undefined;
  const flag = ctx.flags["repo-map"];
  const configured = config.context?.repoMap;
  if (flag === undefined && configured?.enabled !== true) return undefined;
  let tokenBudget = configured?.tokenBudget ?? DEFAULT_REPO_MAP_TOKENS;
  if (typeof flag === "string") {
    tokenBudget = Number(flag);
    if (!Number.isInteger(tokenBudget) || tokenBudget < 64 || tokenBudget > MAX_REPO_MAP_TOKENS) {
      throw new Error(`--repo-map must be a token budget between 64 and ${MAX_REPO_MAP_TOKENS}`);
    }
  }
  return { tokenBudget, ...(configured?.exclude ? { exclude: configured.exclude } : {}) };
}

/* -------------------------------------------------------------------------- */
/* Run                                                                         */
/* -------------------------------------------------------------------------- */

interface RunOptions {
  planOnly?: boolean;
}

function collectPrompt(ctx: Ctx): string {
  const file = stringFlag(ctx.flags, "file") ?? stringFlag(ctx.flags, "prompt-file");
  if (file) {
    const resolved = path.resolve(ctx.workspace, expandHome(file));
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
      throw new Error(`Prompt file must be a regular file smaller than 2 MiB: ${file}`);
    }
    return fs.readFileSync(resolved, "utf8");
  }
  const message = stringFlag(ctx.flags, "message");
  const positional = ctx.args.join(" ").trim();
  if (message && positional) return `${message}\n\n${positional}`;
  return (message ?? positional).trim();
}

async function readStdinPrompt(ctx: Ctx): Promise<string> {
  let data = "";
  for await (const chunk of ctx.stdin) {
    data += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    if (data.length > 4 * 1024 * 1024) throw new Error("stdin prompt is larger than 4 MiB");
  }
  return data.trim();
}

function resultExitCode(result: LoopResult): number {
  if (result.stopReason === "aborted") return 130;
  if (result.stopReason === "max-turns" || result.stopReason === "truncated" || result.stopReason === "loop-guard") return 1;
  // A safe pause is a clean stop that /continue resumes.
  return 0;
}

function printRunResult(
  ctx: Ctx,
  result: LoopResult,
  model: string,
  session: Session | undefined,
): void {
  if (boolFlag(ctx.flags, "json")) {
    jsonLine(ctx.stdout, {
      type: "result",
      success: result.stopReason === "complete",
      content: result.finalContent,
      model: result.requestedModel ?? model,
      provider: result.providerId,
      providerName: result.providerName ?? ctx.desktop?.providerName ?? result.providerId,
      actualModel: result.actualModel,
      modelSource: result.modelSource,
      sessionId: session?.id,
      turns: result.turns,
      usage: result.usage,
      usageDetails: result.usageDetails,
      contextWindow: result.contextWindow,
      contextUsage: {
        promptTokens: result.contextTokens,
        promptTokensSource: result.contextTokensSource,
        windowTokens: result.contextWindow,
      },
      finishReason: result.finishReason,
      truncated: result.truncated,
      durationMs: result.durationMs,
      firstTokenMs: result.firstTokenMs,
      runTiming: result.timing,
      stopReason: result.stopReason,
      ...(result.stopReason === "paused" ? { paused: true } : {}),
      turnLimit: result.turnLimit,
      recovery: result.recovery,
    });
    return;
  }
  if (result.finalContent) line(ctx.stdout, result.finalContent);
  if (session) line(ctx.stderr, `session: ${session.id}`);
  if (result.stopReason === "max-turns") {
    line(ctx.stderr, `stopped after the ${result.turns}-turn limit`);
  } else if (result.stopReason === "truncated") {
    line(ctx.stderr, `response truncated by the model output limit (${result.finishReason ?? "unknown"})`);
  } else if (result.stopReason === "aborted") {
    line(ctx.stderr, "aborted");
  } else if (result.stopReason === "paused") {
    line(ctx.stderr, "paused at a safe boundary; continue the session to resume");
  } else if (result.stopReason === "loop-guard") {
    line(ctx.stderr, "stopped after repeated identical failing tool calls");
  }
}


export async function runCommand(ctx: Ctx, options: RunOptions = {}): Promise<number> {
  // What the run must give back however it ends, also when it fails before its first turn.
  const cleanup: Array<() => unknown> = [];
  try {
    return await runAgent(ctx, options, cleanup);
  } finally {
    // A lease that cannot be removed here is free as soon as this process ends.
    for (const step of cleanup.reverse()) await Promise.resolve(step()).catch(() => undefined);
  }
}

async function runAgent(ctx: Ctx, options: RunOptions, cleanup: Array<() => unknown>): Promise<number> {
  const config = await readConfig(ctx);
  if (ctx.desktop?.tool || ctx.desktop?.listTools) {
    return desktopToolCommand(ctx, config);
  }
  const runtime = readRuntimeSettings(config.agent, config.projectContext);
  const plugins = await runtimePlugins(ctx);
  let prompt = collectPrompt(ctx);
  const messageAttachments = ctx.desktop?.messageAttachments;
  const hasInput = () => Boolean(prompt || messageAttachments?.length || ctx.desktop?.continueSession);
  if (!hasInput() && !ctx.stdin.isTTY) prompt = await readStdinPrompt(ctx);
  if (boolFlag(ctx.flags, "json") && !hasInput()) {
    throw new Error("--json requires a prompt (interactive mode cannot emit one JSON result)");
  }
  if (!hasInput() && !ctx.stdin.isTTY) {
    throw new Error("no prompt supplied (pass a prompt or pipe one on stdin)");
  }

  // Before the chat is held, so that Ctrl-C always ends in the cleanup.
  const controller = new AbortController();
  const signal = ctx.desktop?.signal ?? controller.signal;
  const onSigint = (): void => controller.abort();
  if (!ctx.desktop) {
    process.on("SIGINT", onSigint);
    cleanup.push(() => process.off("SIGINT", onSigint));
  }
  // Validate a new run before creating its chat. For resume, wait for the
  // lease and the saved settings before selecting a provider or sandbox.
  const prepareRun = async () => ({
    prepared: await prepareProvider(ctx, config),
    security: await buildSecurity(ctx, config, options.planOnly ? "plan" : undefined, plugins.hooks, plugins.pluginRoots),
  });
  let setup: ReturnType<typeof prepareRun> | undefined;
  const sessionCtx = await resolveSession(ctx, async () => {
    setup = prepareRun();
    return (await setup).prepared.model;
  }, prompt, cleanup);
  const savedChat = chatSettings(sessionCtx.session?.events ?? []);
  // A saved preset can narrow terminal access, never grant new permissions.
  // The desktop has already resolved its own live selection for this turn.
  if (!ctx.desktop || ctx.desktop.terminalSession) {
    const limit = limitToChat(sandboxMode(ctx, config), savedChat.permissionPreset);
    if (limit.notice) {
      ctx = { ...ctx, flags: { ...ctx.flags, sandbox: limit.mode } };
      if (ctx.desktop) ctx.desktop.onNotice?.(limit.notice);
      else line(ctx.stderr, limit.notice);
    }
    const saved = savedChat.model;
    if (!ctx.desktop && saved && !["provider", "base-url", "profile"].some(name => stringFlag(ctx.flags, name))) {
      // A connection ID belongs to the desktop credential store. Never send its chat to another endpoint silently.
      if (saved.connection || saved.provider !== providerSpec(ctx, config).provider) {
        throw new Error("This chat uses another provider connection. Resume it in the desktop app or explicitly select a terminal provider with --provider.");
      }
      if (!stringFlag(ctx.flags, "model")) ctx = { ...ctx, flags: { ...ctx.flags, model: saved.model } };
    }
  }
  const { prepared, security } = await (setup ?? prepareRun());
  if (sessionCtx.session) {
    await ctx.desktop?.onSession?.(sessionCtx.session.id);
    const reasoning = ctx.desktop?.reasoning;
    const preset = ctx.desktop?.permissionPreset;
    const persistModel = ctx.desktop?.persistModel;
    const chatSettingsUpdate = {
      ...(persistModel && (persistModel.provider !== savedChat.model?.provider || persistModel.model !== savedChat.model?.model)
        ? { model: { provider: persistModel.provider, model: persistModel.model } } : {}),
      ...(ctx.desktop?.persistReasoning && reasoning && reasoning !== savedChat.reasoning ? { reasoning } : {}),
      ...(preset && preset !== savedChat.permissionPreset ? { permissionPreset: preset } : {}),
    };
    if (Object.keys(chatSettingsUpdate).length) {
      await appendSessionEvent(sessionCtx.session, { type: "meta", chatSettings: chatSettingsUpdate });
    }
  }
  // No turn limit unless --max-turns or penguin.json "maxTurns" sets one.
  let maxTurns: number | undefined = config.maxTurns;
  if (ctx.flags["max-turns"] !== undefined) {
    if (typeof ctx.flags["max-turns"] !== "string") {
      throw new Error("--max-turns must be an integer between 1 and 500");
    }
    maxTurns = parseIntegerFlag(ctx.flags, "max-turns", 0, 1, 500);
  }
  const autoContinue = parseIntegerFlag(ctx.flags, "auto-continue", config.autoContinue ?? 0, 0, 10);
  // An explicit flag applies to every route; configured budgets travel with their provider targets.
  const maxTokens = maxTokensFlag(ctx.flags);
  const temperature = stringFlag(ctx.flags, "temperature")
    ? Number(stringFlag(ctx.flags, "temperature"))
    : config.model?.temperature;
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new Error("--temperature must be between 0 and 2");
  }
  const allowedTools = stringFlag(ctx.flags, "allowed-tools")
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const ui = ctx.desktop?.ui ?? makeUi(ctx);
  const approver = ctx.desktop?.approveTool ?? makeApprover(ctx, security);
  const subagents = options.planOnly ? undefined : new SubagentManager();
  const defs = [...DEFAULT_SUBAGENTS, ...plugins.agents].filter((def) => ctx.desktop?.agents?.includes(def.name) ?? true);

  let { history, activePaths } = sessionCtx;
  let checkpoint: CheckpointMeta | undefined;
  let mcp: McpManager | undefined;
  try {
    mcp = await connectConfiguredMcp(ctx, config, security.sandbox, signal, plugins.mcpServers);
    if (boolFlag(ctx.flags, "checkpoint")) {
      const store = await createCheckpointStore({
        workspace: ctx.workspace,
        penguinHome: ctx.penguinHome,
        denyPaths: config.sandbox?.denyPaths,
      });
      checkpoint = await store.capture(`before ${options.planOnly ? "plan" : "run"}: ${prompt.slice(0, 80)}`);
      if (!boolFlag(ctx.flags, "json")) line(ctx.stderr, `checkpoint: ${checkpoint.id}${checkpoint.truncated ? " (partial, restore only)" : ""}`);
    }

    const skills = new Map(plugins.skills.map((skill) => [skill.id, skill]));
    for (const skill of config.skills ?? []) skills.set(skill.id, skill);
    const discovered = await discoverCodexSkills({
      workspace: ctx.workspace, trustProject: trustsProject(ctx), env: ctx.env,
    }, [...skills.keys()]);
    // The desktop resolves activation (global skill choices included) into
    // capabilityIds. The CLI applies the same global choices itself; plugin
    // skills follow their plugin, and repository skills stay per project.
    const configured = new Set((config.skills ?? []).map(({ id }) => id));
    const activation = ctx.desktop?.capabilityIds ? undefined : await readSkillActivation(ctx.penguinHome).catch(() => undefined);
    const choice = (skill: SkillConfig & { location?: string }) =>
      skill.location === "project" || (!configured.has(skill.id) && !("location" in skill)) ? undefined : activation?.skills[`skill:${skill.id}`];
    const allowed = (id: string) => !ctx.desktop?.capabilityIds || ctx.desktop.capabilityIds.has(`skill:${id}`) ||
      (!configured.has(id) && !discovered.some((skill) => skill.id === id));
    const catalog: Array<SkillConfig & { trusted?: boolean }> = [...skills.values(), ...discovered].filter(({ id }) => allowed(id))
      .map((skill) => {
        const saved = choice(skill);
        return saved ? { ...skill, enabled: saved.enabled } : skill;
      });
    const enabledSkills = catalog.filter((skill) => skill.enabled !== false && skill.trusted !== false);
    const variantMessages: SessionEvent[] = [];
    const { telemetry } = await resolveTelemetry({ enabled: telemetryRequested(ctx.env, config.telemetry?.otel?.enabled), version: VERSION });
    const runOnce = async (task: string): Promise<LoopResult> => {
      const desktop = ctx.desktop;
      let responseModel: Pick<ResponseMetadata, "providerId" | "providerName" | "providerProfileId" | "requestedModel" | "actualModel" | "modelSource"> | undefined;
      const explicitSkill = desktop?.command?.skillId ?? (desktop?.continueSession
        ? sessionCtx.session?.events.slice(0, desktop.regenerateAt).reverse().find((event) => event.type === "user" && !event.reverted)?.command?.skillId
        : undefined);
      const selectedSkill = enabledSkills.find((skill) => skill.id === explicitSkill)?.id;
      const readOnlyCommand = desktop?.command?.name === "review" || desktop?.command?.name === "plan";
      const recoverable = !options.planOnly && !readOnlyCommand;
      if (desktop?.command?.skillId && !selectedSkill) throw new Error("The selected skill is no longer enabled.");
      // A run that changes the chat marks its start, so that a chat left without an end shows that the run was cut off.
      let marksStart = Boolean(sessionCtx.session) && desktop?.regenerateAt === undefined;
      if (marksStart && !task && !messageAttachments?.length) {
        marksStart = false;
        await appendSessionEvent(sessionCtx.session!, { type: "meta", ...runStartFields(sessionCtx.session!.id) });
      }
      // Event index of each message saved by this run, to place an in-run compaction boundary.
      const savedIndexes = new WeakMap<ChatMessage, number>();
      const onCompaction = async (info: CompactionInfo) => {
        const session = sessionCtx.session;
        if (!session || desktop?.regenerateAt !== undefined || !info.firstKept) return;
        const boundaryEventIndex = savedIndexes.get(info.firstKept);
        // Only a boundary inside this run's saved messages can be placed exactly.
        if (boundaryEventIndex === undefined) return;
        const previous = compactionBoundary(session.events);
        if (previous && previous.boundaryEventIndex >= boundaryEventIndex) return;
        const boundary: CompactionBoundary = { version: 1, mode: "auto", boundaryEventIndex, droppedMessages: info.dropped,
          ...(info.focus?.trim() ? { focus: info.focus.trim().slice(0, 2000) } : {}),
          ...(info.summary?.trim() ? { summary: redactSecretsInString(info.summary.trim()).slice(0, COMPACTION_SUMMARY_LIMIT) } : {}) };
        await appendSessionEvent(session, { type: "meta", compaction: boundary }).catch(() => undefined);
      };
      const onMessage = async (message: ChatMessage,
        response?: { turn: number; reasoning?: string; changes?: ChangeArtifact; guidance?: { id: string };
          background?: import("../core/guidance.js").BackgroundMarker; interrupted?: true; completedAt?: string }) => {
        if (!sessionCtx.session) return;
        const event = sessionEventFor(message);
        if (message.role === "tool" && response?.changes) {
          event.changes = await boundedChanges(sessionCtx.session.filePath, event, response.changes);
        }
        // `timestamp` is when the event is saved, and events stay in that order.
        if (message.role === "tool" && response?.completedAt) event.completedAt = response.completedAt;
        if (message.role === "assistant") {
          if (responseModel) event.responseModel = responseModel;
          if (response?.reasoning) event.reasoning = response.reasoning;
          // A stopped or failed answer keeps what was streamed, marked as partial.
          if (response?.interrupted) event.runtimeInterrupted = true;
        }
        if (message.role === "user" && response?.guidance) event.guidance = { id: response.guidance.id };
        else if (message.role === "user" && response?.background) event.background = response.background;
        else if (message.role === "user") {
          if (desktop?.command) event.command = desktop.command;
          if (marksStart) Object.assign(event, runStartFields(sessionCtx.session.id));
          marksStart = false;
        }
        if (desktop?.regenerateAt !== undefined) {
          const preview = { ...event, timestamp: new Date().toISOString() } as SessionEvent;
          variantMessages.push(preview);
          if (response) desktop.onPreviewMessage?.(preview, response.turn);
          return;
        }
        const saved = await appendSessionEvent(sessionCtx.session, event);
        savedIndexes.set(message, saved.eventIndex);
        // Only storage is bounded: a truncated assistant answer or reasoning stays complete live, as in runtime-chat.
        const restoreLive = event.type === "assistant";
        const liveContent = restoreLive && typeof event.content === "string" ? redactSecretsInString(event.content) : undefined;
        const liveReasoning = restoreLive && typeof event.reasoning === "string" ? redactSecretsInString(event.reasoning) : undefined;
        const truncated = (liveContent !== undefined && saved.event.content !== liveContent) ||
          (liveReasoning !== undefined && saved.event.reasoning !== liveReasoning);
        const live = truncated ? { ...saved, event: { ...saved.event,
          ...(liveContent !== undefined ? { content: liveContent } : {}),
          ...(liveReasoning !== undefined ? { reasoning: liveReasoning } : {}) } } : saved;
        desktop?.onMessage?.({
          ...live, turn: response?.guidance || response?.background ? undefined : response?.turn,
          hasPreviousUser: sessionCtx.session.messages.some((item) => item.role === "user"),
        });
        return { eventIndex: saved.eventIndex };
      };
      return runAgentLoop({
        prompt: task,
        captureChanges: Boolean(sessionCtx.session),
        attachments: messageAttachments,
        workspace: ctx.workspace,
        agentSettings: runtime.agent,
        projectContext: runtime.project,
        penguinHome: ctx.penguinHome,
        conversations: { penguinHome: ctx.penguinHome, projectId: ctx.desktop?.projectId ?? sessionCtx.session?.projectId, sessionId: sessionCtx.session?.id },
        history,
        activePaths,
        provider: prepared.provider,
        model: prepared.model,
        sources: ctx.desktop?.sources,
        maxTurns,
        autoContinue,
        temperature,
        maxTokens,
        reasoning: desktop?.reasoning ?? savedChat.reasoning ?? config.model?.reasoning,
        requireReasoningEffort: desktop?.requireReasoningEffort,
        goal: savedChat.goal ?? undefined,
        compactionThreshold: savedChat.compact ? 30 : config.compaction?.thresholdMessages,
        compactionKeep: config.compaction?.keepMessages,
        compactionTokenThreshold: config.compaction?.thresholdTokens,
        contextWindow: desktop?.contextWindow,
        compactionFocus: savedChat.compactFocus ?? config.compaction?.focus,
        priorCompaction: sessionCtx.priorCompaction,
        onCompaction,
        // Self-healing for normal runs; plan and review runs keep single-shot semantics.
        // Each request already retries with backoff (PROVIDER_RETRY); one more round covers a longer outage.
        recovery: recoverable ? { maxTruncationRecoveries: 2, maxProviderRecoveries: 1, providerBackoffMs: 15_000 } : undefined,
        pauseRequested: desktop?.pauseRequested,
        repoMap: repoMapOption(ctx, config),
        rules: config.context?.rules?.enabled !== false,
        telemetry,
        prices: config.cost?.prices,
        attributionOrigins: plugins.origins,
        initialTool: desktop?.initialTool,
        permissionMode: security.mode,
        permissionEngine: security.permissions,
        sandboxManager: security.sandbox,
        hookManager: security.hooks,
        memoryManager: security.memory,
        memoryDirectory: ctx.desktop?.memoryDirectory,
        approveTool: approver,
        ui,
        mcpManager: mcp,
        browser: ctx.desktop?.browser,
        hostTools: ctx.desktop?.hostTools,
        // Regenerated responses are previews until committed; they take no guidance.
        guidance: ctx.desktop?.regenerateAt === undefined ? ctx.desktop?.guidance : undefined,
        background: ctx.desktop?.regenerateAt === undefined ? ctx.desktop?.background : undefined,
        subagentManager: subagents,
        subagents: subagents ? defs : undefined,
        allowedTools,
        env: ctx.env as NodeJS.ProcessEnv,
        signal,
        onMessage,
        onAssistantStart: desktop?.onAssistantStart,
        onToolPrepare: desktop?.onToolPrepare,
        onDelta: desktop?.onDelta,
        onReasoning: desktop?.onReasoning,
        onReasoningDelta: desktop?.onReasoningDelta,
        onStatus: desktop?.onStatus,
        onResponse: (metadata) => {
          const { providerId, providerProfileId, requestedModel, actualModel, modelSource } = metadata;
          responseModel = { providerId, providerName: metadata.providerName || desktop?.providerName || providerId, providerProfileId, requestedModel, actualModel, modelSource };
          return desktop?.onResponse?.({ ...metadata, providerName: responseModel.providerName });
        },
        trackAgents: Boolean(desktop),
        subagentControls: desktop?.subagentControls,
        // Helper transcripts belong to the desktop conversation and are deleted with it.
        onSubagentTranscript: desktop && sessionCtx.session ? (() => {
          const store = new SubagentTranscriptStore(ctx.penguinHome);
          const sessionId = sessionCtx.session.id;
          return (transcript: SubagentTranscript) => store.save(sessionId, transcript);
        })() : undefined,
        selectedSkill,
        // Slash-command arguments fill $ARGUMENTS / $1..$9 in the invoked skill only.
        skills: selectedSkill && desktop?.commandArgs
          ? enabledSkills.map((skill) => skill.id === selectedSkill
            ? { ...skill, instructions: expandSkillArguments(skill.instructions, desktop.commandArgs!) } : skill)
          : enabledSkills,
      });
    };

    /** Every run leaves its end in the chat, so a reload shows how the turn ended. A regenerated answer counts once it is complete. */
    const saveEnd = async (end: RunEnd, details: Record<string, unknown>): Promise<void> => {
      const { session } = sessionCtx;
      const regenerateAt = ctx.desktop?.regenerateAt;
      const event: SessionEvent = { type: "meta", timestamp: new Date().toISOString(), ...details, ...runEndFields(end), runtime: "penguin" };
      if (session && regenerateAt === undefined) await appendSessionEvent(session, event);
      else if (session && regenerateAt !== undefined && end.state === "completed") {
        await appendResponseVariant(session, regenerateAt, variantMessages, event);
        ctx.desktop?.onVariant?.(regenerateAt);
      }
      ctx.desktop?.onRunEnd?.(end);
    };
    const usageDetails = (result: LoopResult) => ({
      runUsage: result.usage,
      runUsageDetails: result.usageDetails,
      model: result.requestedModel ?? prepared.model,
      provider: result.providerId,
      providerName: result.providerName ?? ctx.desktop?.providerName ?? result.providerId,
      providerProfileId: result.providerProfileId,
      actualModel: result.actualModel,
      modelSource: result.modelSource,
      contextWindow: result.contextWindow,
      contextTokens: result.contextTokens,
      contextTokensSource: result.contextTokensSource,
      finishReason: result.finishReason,
      truncated: result.truncated,
      runDurationMs: result.durationMs,
      firstTokenMs: result.firstTokenMs,
      runTiming: result.timing,
      turns: result.turns,
      stopReason: result.stopReason,
      ...(result.turnLimit.autoContinued || result.turnLimit.reached ? { turnLimit: result.turnLimit } : {}),
      runCache: result.cache,
      runCost: result.cost,
      runAttribution: result.attribution,
      ...(result.turnUsage.length ? { turnUsage: result.turnUsage.slice(-100) } : {}),
      ...(result.compaction.passes ? { runCompaction: result.compaction } : {}),
      ...(Object.values(result.recovery).some(Boolean) ? { runRecovery: result.recovery } : {}),
      ...(result.activeRules.length ? { activeRules: result.activeRules } : {}),
      ...(result.rateLimits ? { rateLimits: result.rateLimits } : {}),
    });
    const runTask = async (task: string): Promise<LoopResult> => {
      let result: LoopResult;
      try {
        result = await runOnce(task);
      } catch (error) {
        const { aborted } = signal;
        const limit = isContextLimitError(error) ? { kind: "context", source: "provider", continuable: false } as const : undefined;
        await saveEnd(terminalRunEnd({ state: aborted ? "cancelled" : "failed", limit, error: error instanceof Error ? error.message : String(error) },
          providerFailure(error)),
          { stopReason: aborted ? "aborted" : "error" }).catch(() => undefined);
        throw error;
      }
      // Usage is counted for runs of the app only.
      await saveEnd(signal.aborted ? { state: "cancelled" } : nativeRunEnd(result), ctx.desktop ? usageDetails(result)
        : { stopReason: result.stopReason, ...(result.turnLimit.reached ? { turnLimit: result.turnLimit } : {}) });
      return result;
    };

    let result: LoopResult;
    if (hasInput()) {
      result = await runTask(prompt);
      history = result.messages.filter((message) => message.role !== "system");
      printRunResult(ctx, result, prepared.model, sessionCtx.session);
      if (result.stopReason === "aborted") return 130;
      return resultExitCode(result);
    }

    if (boolFlag(ctx.flags, "json")) throw new Error("--json cannot be combined with interactive mode");
    line(ctx.stdout, `Code Penguin ${VERSION} - ${prepared.model}`);
    line(ctx.stdout, `workspace: ${ctx.workspace}`);
    if (sessionCtx.session) line(ctx.stdout, `session: ${sessionCtx.session.id}`);
    line(ctx.stdout, "Type /exit to quit. Ctrl-C aborts the current turn.");
    line(ctx.stdout, "");
    while (!controller.signal.aborted) {
      let task: string;
      try {
        task = (await askLine(ctx, "penguin> ")).trim();
      } catch {
        break;
      }
      if (!task) continue;
      if (task === "/exit" || task === "/quit") break;
      result = await runTask(task);
      history = result.messages.filter((message) => message.role !== "system");
      activePaths = result.activePaths;
      printRunResult(ctx, result, prepared.model, sessionCtx.session);
      if (result.stopReason === "aborted") return 130;
    }
    return 0;
  } finally {
    process.off("SIGINT", onSigint);
    await mcp?.closeAll().catch(() => undefined);
    if (checkpoint && !boolFlag(ctx.flags, "json")) {
      line(ctx.stderr, `rewind with: penguin checkpoint rewind ${checkpoint.id} --yes`);
    }
  }
}

