// PENGUIN: The provider side of a turn: fit the conversation into the context window, send it, recover from a failed request and
// account for the response.
//
// The accounts (tokens, prompt cache, cost, rate limits, answering model, context size) belong here because the next request
// depends on them: the reported context size decides whether the conversation is compacted first.
import { isContextLimitError } from "../llm/errors.js";
import type { ChatMessage, ProviderResponse, ProviderRoute } from "../llm/provider.js";
import { isRetryableProviderError, providerRetryDelay } from "../llm/routing.js";
import { cacheHitRate, type RateLimitSnapshot } from "../llm/usage.js";
import { redactSecretsInString } from "../sessions/index.js";
import type { SafeAttributes, TelemetrySpan } from "../telemetry/otel.js";
import { toolCapability } from "../usage/attribution.js";
import { CostAccumulator, priceFor } from "../usage/cost.js";
import { rateLimitRegistry } from "../usage/rateLimits.js";
import {
  COMPACTION_TASK_OVERFLOW_LIMIT,
  buildCompactionDigest,
  compactionMarker,
  estimateMessageTokens,
  estimateTokens,
  jsonLength,
  mergeCompactionSummaries,
  planCompaction,
  taskLimitFor,
  type CompactionOptions,
  type CompactionPlan,
  type CompactionStats,
} from "./compaction.js";
import type { LoopContext } from "./loop-context.js";
import type { LoopRun, ResponseMetadata, TokenUsage, TurnUsage } from "./loop-types.js";
import { abortableDelay, isTruncatedFinish } from "./recovery.js";
import { emit } from "./tool-runner.js";

const SCHEMA_KEYS = ["name", "description", "inputSchema"];

export function createRequests(context: LoopContext, run: LoopRun) {
  const { opts, workspace, sandbox, telemetry, attributor, provider, messages } = context;
  const { timing, recovery, recoveryPolicy } = run;
  const costs = new CostAccumulator();
  const limits = opts.rateLimitRegistry ?? rateLimitRegistry;
  const usage = { promptTokens: 0, completionTokens: 0 };
  const usageDetails: { reported: TokenUsage; estimated: TokenUsage } = { reported: {}, estimated: {} };
  let actualModel: string | undefined;
  let route: ProviderRoute | undefined;
  let modelSource: ResponseMetadata["modelSource"] = "requested";
  let contextWindow: number | undefined;
  let contextTokens: number | undefined;
  let contextTokensSource: ResponseMetadata["contextTokensSource"] | undefined;
  let finishReason: string | undefined;
  let truncated = false;
  let firstTokenAt: number | undefined;
  const noteToken = () => { firstTokenAt ??= Date.now(); };
  const turnUsage: TurnUsage[] = [];
  const cacheTotals = { read: 0, write: 0, input: 0, reported: 0, unreported: 0, rated: false };
  const compaction: CompactionStats = { passes: 0, droppedMessages: 0, reloads: 0 };
  const initialContextWindow = positiveInteger(opts.contextWindow);
  let knownContextWindow = initialContextWindow;
  /** Set after a compaction so a stale reported context size cannot force another pass before the next response. */
  let compactedSinceResponse = false;
  let lastRateLimits: RateLimitSnapshot | undefined;
  const compactionOptions: CompactionOptions = {
    prompt: opts.prompt, compactionThreshold: opts.compactionThreshold, compactionKeep: opts.compactionKeep,
    compactionTokenThreshold: opts.compactionTokenThreshold, compactionFocus: opts.compactionFocus, priorCompaction: opts.priorCompaction,
  };

  /** Explicit threshold, else 80% of the known context window. */
  const effectiveTokenThreshold = () => opts.compactionTokenThreshold ??
    (knownContextWindow ? Math.floor(knownContextWindow * 0.8) : undefined);
  /**
   * Apply a compaction pass: reload invariants, drop the oldest messages from
   * `messages` in place, carry a bounded digest of the dropped work in the
   * marker, and report it. Returns the plan the next request uses.
   */
  const applyCompaction = async (planOptions: CompactionOptions, reason: "threshold" | "context_overflow"): Promise<CompactionPlan> => {
    // Compaction is lossy; invariant instructions are re-read from their
    // current sources instead of trusting whatever survived the window.
    const compactionSpan = telemetry.startSpan("penguin.compaction", { "penguin.turn": run.turns }, run.span);
    const planned = planCompaction(messages, planOptions);
    if (planned.compactedNow === 0) {
      compactionSpan.end();
      return planned;
    }
    compaction.passes++;
    const reloaded = await context.reloadInvariants().catch(() => [] as string[]);
    compaction.reloads++;
    compaction.droppedMessages += planned.compactedNow;
    const system = messages.filter((message) => message.role === "system");
    const keptNonSystem = planned.messages.filter((message) => message.role !== "system");
    const keptSet = new Set(keptNonSystem);
    const droppedMessages = messages.filter((message) => message.role !== "system" && !keptSet.has(message));
    const focus = compactionOptions.compactionFocus ?? compactionOptions.priorCompaction?.focus;
    const digest = await buildCompactionDigest(droppedMessages, {
      workspace, summarizeCompaction: opts.summarizeCompaction, provider, model: opts.model, signal: opts.signal,
    });
    const summary = mergeCompactionSummaries(compactionOptions.priorCompaction?.summary, digest);
    // Shrink messages in place so long unlimited runs neither re-compact every
    // turn nor retain dropped tool outputs and inline images in memory.
    messages.splice(0, messages.length, ...system, ...keptNonSystem);
    compactionOptions.priorCompaction = {
      droppedMessages: planned.dropped,
      ...(focus ? { focus } : {}),
      ...(summary ? { summary } : {}),
    };
    compactedSinceResponse = true;
    compactionSpan.setAttributes({ "penguin.compaction.dropped": planned.dropped, "penguin.compaction.kept": planned.kept,
      "penguin.compaction.reloaded": reloaded.length });
    compactionSpan.end();
    await emit(opts.ui, { type: "context", data: {
      kind: "compaction", dropped: planned.dropped, kept: planned.kept, reloaded, focus: Boolean(opts.compactionFocus),
      ...(summary ? { summary } : {}), ...(reason === "context_overflow" ? { reason } : {}),
      message: `Compacted ${planned.dropped} earlier messages; reloaded ${reloaded.length} instruction sources.`,
    } });
    await opts.onCompaction?.({ dropped: planned.dropped, kept: planned.kept, ...(summary ? { summary } : {}), ...(focus ? { focus } : {}),
      ...(keptNonSystem[0] ? { firstKept: keptNonSystem[0] } : {}) });
    return { ...planned, messages: [...system, compactionMarker(planned.dropped, opts.prompt, focus, summary, taskLimitFor(keptNonSystem, planOptions)), ...keptNonSystem] };
  };
  /** The messages of the next request, compacted first when they outgrew the context window. */
  const nextMessages = async (): Promise<ChatMessage[]> => {
    // Proactive compaction: message count, estimated size, or the size the
    // provider reported for the previous request against the known window.
    const tokenThreshold = effectiveTokenThreshold();
    compactionOptions.compactionTokenThreshold = tokenThreshold;
    const overReported = !compactedSinceResponse && tokenThreshold !== undefined && contextTokens !== undefined && contextTokens > tokenThreshold;
    const planOptions: CompactionOptions = overReported ? { ...compactionOptions, force: true } : compactionOptions;
    let planned = planCompaction(messages, planOptions);
    if (planned.compactedNow > 0) planned = await applyCompaction(planOptions, "threshold");
    return planned.messages.map((message) => message.attachments?.length
      ? { ...message, attachments: message.attachments.filter((source) => !sandbox.isToolPathDenied(source.path)) }
      : message);
  };
  /** Self-healing after a failed provider request. Returns true when the turn should be retried. */
  const recoverFromProviderError = async (error: unknown, visible: boolean): Promise<boolean> => {
    if (visible || opts.signal?.aborted) return false;
    if (isContextLimitError(error)) {
      if (recovery.contextCompactions >= recoveryPolicy.maxContextRecoveries) return false;
      const nonSystem = messages.filter((message) => message.role !== "system");
      if (nonSystem.length <= 2) return false;
      const keep = Math.max(2, Math.floor(nonSystem.length / 2));
      compactionOptions.taskLimit = COMPACTION_TASK_OVERFLOW_LIMIT;
      const planned = await applyCompaction({ ...compactionOptions, compactionKeep: keep, compactionTokenThreshold: undefined, force: true },
        "context_overflow");
      if (planned.compactedNow === 0) return false;
      recovery.contextCompactions++;
      await emit(opts.ui, { type: "recovery", data: { kind: "context_overflow", attempt: recovery.contextCompactions, dropped: planned.compactedNow } });
      return true;
    }
    if (!isRetryableProviderError(error) || recovery.providerRetries >= recoveryPolicy.maxProviderRecoveries) return false;
    recovery.providerRetries++;
    const delayMs = providerRetryDelay(recovery.providerRetries - 1, recoveryPolicy.providerBackoffMs, error);
    await emit(opts.ui, { type: "recovery", data: { kind: "provider_backoff", attempt: recovery.providerRetries,
      maxAttempts: recoveryPolicy.maxProviderRecoveries, delayMs, nextRetryAt: Date.now() + delayMs,
      message: redactSecretsInString(error instanceof Error ? error.message : String(error)).slice(0, 500) } });
    await abortableDelay(delayMs, opts.signal);
    return true;
  };

  /** Account for a response and report it, before the run acts on it. Ends the request's span. */
  const recordResponse = async (response: ProviderResponse, requestMessages: ChatMessage[], requestSpan: TelemetrySpan) => {
    const reportedPrompt = response.usage?.promptTokens;
    const reportedCompletion = response.usage?.completionTokens;
    const turnReported: TokenUsage = {};
    const turnEstimated: TokenUsage = {};
    addUsage(turnReported, "promptTokens", reportedPrompt);
    addUsage(turnReported, "completionTokens", reportedCompletion);
    addUsage(turnReported, "totalTokens", response.usage?.totalTokens);
    addUsage(turnReported, "cachedInputTokens", response.usage?.cachedInputTokens);
    addUsage(turnReported, "cacheCreationInputTokens", response.usage?.cacheCreationInputTokens);
    addUsage(turnReported, "reasoningOutputTokens", response.usage?.reasoningOutputTokens);
    if (reportedPrompt === undefined) {
      addUsage(turnEstimated, "promptTokens", estimateMessageTokens(requestMessages));
    }
    if (reportedCompletion === undefined) {
      addUsage(turnEstimated, "completionTokens", estimateTokens(response.content + JSON.stringify(response.toolCalls.map(({ name, args }) => ({ name, args })))));
    }
    for (const [key, value] of Object.entries(turnReported)) addUsage(usageDetails.reported, key as keyof TokenUsage, value);
    for (const [key, value] of Object.entries(turnEstimated)) addUsage(usageDetails.estimated, key as keyof TokenUsage, value);
    const turnHitRate = cacheHitRate(reportedPrompt, response.cache);
    if (response.cache) {
      cacheTotals.reported++;
      cacheTotals.read += response.cache.readTokens ?? 0;
      cacheTotals.write += response.cache.writeTokens ?? 0;
      if (reportedPrompt !== undefined && response.cache.readTokens !== undefined) {
        cacheTotals.rated = true;
        cacheTotals.input += response.cache.promptIncludesCache ? reportedPrompt
          : reportedPrompt + response.cache.readTokens + (response.cache.writeTokens ?? 0);
      }
    } else cacheTotals.unreported++;
    const pricedModel = response.model ?? response.route?.model ?? opts.model;
    costs.add({ promptTokens: reportedPrompt, completionTokens: reportedCompletion, cache: response.cache },
      priceFor(opts.prices, response.route?.id ?? provider.id, pricedModel));
    if (response.rateLimits) {
      lastRateLimits = response.rateLimits;
      limits.record({ providerId: response.route?.id ?? provider.id, providerProfileId: response.route?.profileId, model: pricedModel }, response.rateLimits);
    }
    if (turnUsage.length >= 500) turnUsage.shift();
    turnUsage.push({ turn: run.turns, ...(response.model ? { model: response.model } : {}), reported: turnReported, estimated: turnEstimated,
      ...(response.finishReason ? { finishReason: response.finishReason } : {}), ...(turnHitRate === undefined ? {} : { cacheHitRate: turnHitRate }) });
    requestSpan.setAttributes({
      "gen_ai.response.model": response.model, "gen_ai.response.finish_reasons": response.finishReason,
      "gen_ai.usage.input_tokens": reportedPrompt, "gen_ai.usage.output_tokens": reportedCompletion,
      "gen_ai.usage.cache_read_input_tokens": response.cache?.readTokens, "gen_ai.usage.cache_creation_input_tokens": response.cache?.writeTokens,
      "penguin.provider": response.route?.id ?? provider.id, "penguin.usage.source": reportedPrompt === undefined ? "estimated" : "reported",
    });
    requestSpan.end();
    usage.promptTokens += reportedPrompt ?? 0;
    usage.completionTokens += reportedCompletion ?? 0;
    if (route && (route.id !== response.route?.id || route.profileId !== response.route?.profileId ||
        route.model !== response.route?.model)) contextWindow = undefined;
    route = response.route;
    actualModel = response.model;
    modelSource = actualModel ? "reported" : "requested";
    contextWindow = response.contextWindow ?? contextWindow;
    knownContextWindow = positiveInteger(contextWindow) ?? initialContextWindow;
    compactedSinceResponse = false;
    const requestContextTokens = response.contextTokens ?? reportedPrompt;
    contextTokens = requestContextTokens ?? estimateMessageTokens(requestMessages);
    contextTokensSource = requestContextTokens === undefined ? "estimated" : "reported";
    finishReason = response.finishReason;
    truncated = isTruncatedFinish(finishReason);
    await opts.onResponse?.({
      providerId: route?.id ?? provider.id,
      providerName: route?.name,
      providerProfileId: route?.profileId,
      requestedModel: route?.model ?? opts.model,
      actualModel,
      modelSource,
      contextWindow,
      contextTokens,
      contextTokensSource,
      finishReason,
      truncated,
      usage: structuredClone(usageDetails),
      ...(response.cache ? { cache: response.cache } : {}),
      ...(response.rateLimits ? { rateLimits: response.rateLimits } : {}),
    });
  };

  /**
   * One model request of the current turn. "retry": it failed, the run healed itself and may send it again.
   * "stopped": the user stopped the run; text streamed before that is kept as an interrupted message.
   */
  const send = async (): Promise<ProviderResponse | "retry" | "stopped"> => {
    const requestMessages = await nextMessages();
    attributor.recordRequest(context.tools.map(({ spec, source, server }) => ({
      ...toolCapability(spec.name, source === "browser" || source === "host" ? "builtin" : source, {}, server), schemaChars: jsonLength(spec, SCHEMA_KEYS),
    })), context.injectedInstructions());
    opts.onAssistantStart?.(run.turns);
    const requestSpan: TelemetrySpan = telemetry.startSpan("penguin.llm.request", {
      "gen_ai.operation.name": "chat", "gen_ai.system": provider.id, "gen_ai.request.model": opts.model, "penguin.turn": run.turns,
    }, run.span);
    // Visible output on this turn makes a transparent provider retry unsafe.
    let streamed = false;
    // The answer streamed so far: kept as an interrupted message when the request stops or fails midway.
    let partial = "";
    const keepPartial = async () => {
      const content = partial.trim() ? partial : "";
      partial = "";
      if (!content) return;
      const message: ChatMessage = { role: "assistant", content };
      messages.push(message);
      await opts.onMessage?.(message, { turn: run.turns, interrupted: true });
    };
    let response: ProviderResponse | undefined;
    const requestStart = performance.now();
    try {
      response = await provider.chat({
        messages: requestMessages,
        tools: context.toolSpecs.length > 0 ? context.toolSpecs : undefined,
        model: opts.model,
        temperature: opts.temperature,
        ...(opts.maxTokens === undefined ? {} : { maxTokens: opts.maxTokens }),
        reasoning: opts.reasoning,
        requireReasoningEffort: opts.requireReasoningEffort,
        signal: opts.signal,
        onDelta: opts.onDelta ? (text) => { streamed = true; partial += text; noteToken(); opts.onDelta?.(text, run.turns); } : undefined,
        onReasoning: opts.onReasoning ? (text) => { streamed = true; noteToken(); opts.onReasoning?.(run.turns, text); } : undefined,
        onReasoningDelta: opts.onReasoningDelta ? (delta) => { streamed = true; noteToken(); opts.onReasoningDelta?.(run.turns, delta); } : undefined,
        onStatus: opts.onStatus,
      });
      timing.providerMs += Math.round(performance.now() - requestStart);
    } catch (error) {
      timing.providerMs += Math.round(performance.now() - requestStart);
      if (!opts.signal?.aborted) {
        requestSpan.fail(error);
        requestSpan.end();
        if (await recoverFromProviderError(error, streamed)) return "retry";
        await keepPartial().catch(() => undefined);
        throw error;
      }
      response = undefined;
    }
    if (!response || opts.signal?.aborted) {
      requestSpan.end();
      // Storage trouble must not turn a stop into a failure.
      await keepPartial().catch(() => undefined);
      return "stopped";
    }
    await recordResponse(response, requestMessages, requestSpan);
    return response;
  };

  /** Result fields the responses decide, in the order of LoopResult: usage, who answered, context size and how the last one ended. */
  const summary = () => ({
    usage, usageDetails,
    providerId: route?.id ?? provider.id, providerName: route?.name, providerProfileId: route?.profileId,
    requestedModel: route?.model ?? opts.model, actualModel, modelSource, contextWindow, contextTokens, contextTokensSource,
    finishReason, truncated,
  });
  /** Result fields of the accounts, in the order of LoopResult. */
  const accounts = () => ({
    turnUsage,
    cache: {
      ...(cacheTotals.reported ? { readTokens: cacheTotals.read, writeTokens: cacheTotals.write } : {}),
      reportedResponses: cacheTotals.reported, unreportedResponses: cacheTotals.unreported,
      ...(cacheTotals.rated && cacheTotals.input > 0 ? { hitRate: Math.min(1, cacheTotals.read / cacheTotals.input) } : {}),
    },
    cost: costs.snapshot(),
    attribution: attributor.snapshot(),
    compaction,
    ...(lastRateLimits ? { rateLimits: lastRateLimits } : {}),
  });
  /** What the responses add to the run's span. */
  const spanAttributes = (): SafeAttributes => ({
    "penguin.truncated": truncated,
    "penguin.provider": route?.id ?? provider.id, "gen_ai.response.model": actualModel,
    "gen_ai.usage.input_tokens": usageDetails.reported.promptTokens, "gen_ai.usage.output_tokens": usageDetails.reported.completionTokens,
    "gen_ai.usage.cache_read_input_tokens": usageDetails.reported.cachedInputTokens, "penguin.cost.status": costs.snapshot().status,
  });
  return {
    send, summary, accounts, spanAttributes,
    get finishReason() { return finishReason; },
    get truncated() { return truncated; },
    /** When the first streamed token or reasoning chunk arrived. */
    get firstTokenAt() { return firstTokenAt; },
  };
}

function addUsage(target: TokenUsage, key: keyof TokenUsage, value: number | undefined): void {
  if (value !== undefined && Number.isFinite(value) && value >= 0) {
    target[key] = (target[key] ?? 0) + value;
  }
}

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}
