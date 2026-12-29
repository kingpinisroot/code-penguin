// PENGUIN: Anthropic Messages API provider.
// Implements the normalized LlmProvider contract against POST /v1/messages.
// Anthropic differs from OpenAI-compatible backends: system prompts are a
// top-level field, messages strictly alternate, and tool results are content
// blocks inside a user message. This provider translates the normalized
// conversation into that shape.

import { anthropicCacheUsage, parseRateLimitHeaders, rateLimitReset, withRateLimits } from "./usage.js";
import { attachedImages, inlineImages } from "./images.js";
import { appendReasoning, validateMaxTokens } from "./provider.js";
import type {
  ChatMessage,
  ChatRequest,
  LlmProvider,
  ProviderResponse,
  ProviderToolCall,
  ProviderToolSpec,
} from "./provider.js";
import {
  describeError,
  isAbortError,
  parseRetryAfter,
  ProviderHttpError,
  ProviderNetworkError,
  ProviderResponseError,
  readResponseText,
  readResponseBody,
  sanitizeSnippet,
} from "./errors.js";
import { isRecord, readProviderEvents, requestDeadline, ToolCallProgressTracker } from "./stream.js";
import { listModelMetadata } from "./models.js";
import { assertProviderEndpoint, takesConcurrentRequests, vendorKeyName } from "./endpoint.js";
import { documentedReasoning, reasoningSetting } from "./reasoning.js";
import { PROVIDER_RETRY, retryProviderRequest } from "./routing.js";

export interface AnthropicOptions {
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string;
  /** Anthropic requires an explicit completion budget. */
  maxTokens?: number;
  /** Idle budget for the stream; reset on every received chunk. */
  timeoutMs?: number;
  /** Budget for the response headers. */
  connectTimeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";
// Thinking blocks count toward this budget, so a small value truncates both
// reasoning and the final answer. The stop reason is surfaced to the caller.
const DEFAULT_MAX_TOKENS = 16_384;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const ANTHROPIC_VERSION = "2023-06-01";
/** Bound on the decoded answer, reasoning and tool arguments of one streamed response. */
export const MAX_DECODED_RESPONSE_BYTES = 32 * 1024 * 1024;

interface WireMessage {
  role: "user" | "assistant";
  content: Array<Record<string, unknown>>;
}

export class AnthropicProvider implements LlmProvider {
  id = "anthropic";
  readonly concurrentRequests: boolean;
  private baseUrl: string;
  private apiKey?: string;
  private defaultModel: string;
  private maxTokens: number;
  private timeoutMs: number;
  private connectTimeoutMs: number;
  private maxRetries: number;
  private retryDelayMs: number;
  private fetchImpl: typeof fetch;

  constructor(opts: AnthropicOptions) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    // Checked before the key is stored: requests send it to this endpoint.
    assertProviderEndpoint(this.baseUrl);
    this.concurrentRequests = takesConcurrentRequests(this.id, this.baseUrl);
    this.apiKey = opts.apiKey;
    this.defaultModel = opts.defaultModel ?? "claude-sonnet-4-5";
    this.maxTokens = validateMaxTokens(opts.maxTokens) ?? DEFAULT_MAX_TOKENS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, opts.maxRetries ?? PROVIDER_RETRY.retries);
    this.retryDelayMs = Math.max(0, opts.retryDelayMs ?? PROVIDER_RETRY.baseMs);
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as typeof fetch);
  }

  private get messagesUrl(): string {
    if (this.baseUrl.endsWith("/messages")) return this.baseUrl;
    return this.baseUrl.endsWith("/v1")
      ? `${this.baseUrl}/messages`
      : `${this.baseUrl}/v1/messages`;
  }

  /** DeepSeek serves the Messages API at https://api.deepseek.com/anthropic with a few documented differences. */
  private get deepseek(): boolean {
    return vendorKeyName(this.baseUrl) === "DEEPSEEK_API_KEY";
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    return (await this.listModelMetadata(signal)).map(({ id }) => id);
  }

  listModelMetadata(signal?: AbortSignal) {
    const headers: Record<string, string> = { "anthropic-version": ANTHROPIC_VERSION, Accept: "application/json" };
    if (this.deepseek) {
      // DeepSeek documents one model list, outside its /anthropic base path and with Bearer authentication.
      if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
      return listModelMetadata(this.fetchImpl, new URL("/models", this.baseUrl).href, headers, this.apiKey, signal, true);
    }
    if (this.apiKey) headers["x-api-key"] = this.apiKey;
    return listModelMetadata(this.fetchImpl, this.messagesUrl.replace(/messages$/, "models"), headers, this.apiKey, signal, true);
  }

  async chat(req: ChatRequest): Promise<ProviderResponse> {
    const model = req.model ?? this.defaultModel;
    const { system, messages } = buildWireConversation(req.messages, await attachedImages(req.messages), inlineImages(req.messages), this.deepseek);
    if (messages.length === 0) {
      throw new ProviderResponseError(
        "Anthropic: at least one non-system message is required",
      );
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
    };
    if (this.apiKey) {
      headers["x-api-key"] = this.apiKey;
    }

    const body: Record<string, unknown> = {
      model,
      max_tokens: validateMaxTokens(req.maxTokens) ?? this.maxTokens,
      messages,
    };
    // Compatible gateways may reject automatic caching. Only opt in on Anthropic's own endpoint.
    if (new URL(this.messagesUrl).origin === "https://api.anthropic.com") body.cache_control = { type: "ephemeral" };
    if (system) body.system = system;
    const reasoning = reasoningSetting(this.id, model, req.reasoning,
      req.reasoningOptions ?? documentedReasoning(this.baseUrl, model), req.requireReasoningEffort);
    if (reasoning) body.output_config = { effort: reasoning.effort };
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map(toWireTool);
    }
    if (req.temperature !== undefined) {
      body.temperature = req.temperature;
    }
    if (req.onDelta || req.onReasoning || req.onReasoningDelta) body.stream = true;

    return retryProviderRequest((markVisible, attempt, maxAttempts) => this.postOnce(headers, body, {
      ...req,
      onDelta: req.onDelta && ((text) => { if (text) markVisible(); req.onDelta!(text); }),
      onReasoning: req.onReasoning && ((text) => { if (text) markVisible(); req.onReasoning!(text); }),
      onReasoningDelta: req.onReasoningDelta && ((delta) => { if (delta) markVisible(); req.onReasoningDelta!(delta); }),
    }, attempt, maxAttempts), this.maxRetries, this.retryDelayMs, req.signal, undefined, req.onStatus);
  }

  private async postOnce(headers: Record<string, string>, body: Record<string, unknown>, req: ChatRequest,
    attempt = 1, maxAttempts = 1): Promise<ProviderResponse> {
    const deadline = requestDeadline({
      connectTimeoutMs: this.connectTimeoutMs,
      idleTimeoutMs: this.timeoutMs,
      signal: req.signal,
      label: "Anthropic",
    });
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(this.messagesUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          redirect: "error",
          signal: deadline.signal,
        });
        deadline.connected();
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw new ProviderNetworkError(
          `Network error contacting Anthropic: ${describeError(error, this.apiKey)}`,
        );
      }

      if (!res.ok) {
        const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
        const safeBody = await readResponseText(res, this.apiKey);
        throw new ProviderHttpError(res.status, safeBody, retryAfterMs, rateLimitReset(res.headers));
      }

      const rateLimits = parseRateLimitHeaders(res.headers);
      if ((req.onDelta || req.onReasoning || req.onReasoningDelta) && res.headers.get("content-type")?.includes("text/event-stream")) {
      const MAX_STREAM_BLOCKS = 1024;
      const contentMap = new Map<number, Record<string, unknown>>();
      // Chunks are joined once at the end: no repeated copies of large answers or arguments.
      const args = new Map<number, string[]>();
      const texts = new Map<number, string[]>();
      const usage: Record<string, unknown> = {};
      let finish: unknown;
      let stopped = false;
      const reasoningChunks: string[] = [];
      // Cumulative snapshots are built only for the legacy onReasoning listener.
      let snapshot = "";
      let decodedBytes = 0;
      const countDecoded = (text: string) => {
        decodedBytes += Buffer.byteLength(text, "utf8");
        if (decodedBytes > MAX_DECODED_RESPONSE_BYTES) throw new ProviderResponseError("Anthropic response exceeds the decoded size limit.");
      };
      const thought = (text: string) => {
        if (!text) return;
        countDecoded(text);
        reasoningChunks.push(text);
        if (req.onReasoning) snapshot = appendReasoning(snapshot, text, req.onReasoning);
        req.onReasoningDelta?.(text);
      };
      const progress = new ToolCallProgressTracker({ onStatus: req.onStatus, attempt, maxAttempts });
      let actualModel: string | undefined;
      let contextWindow: number | undefined;
      for await (const event of readProviderEvents(res, () => deadline.touch(), { secret: this.apiKey })) {
        const index = blockIndex(event.index);
        if (event.type === "message_start") {
          const message = isRecord(event.message) ? event.message : undefined;
          Object.assign(usage, message?.usage);
          if (typeof message?.model === "string") actualModel = message.model;
          contextWindow = numOrUndef(message?.context_window) ?? contextWindow;
        }
        if (event.type === "content_block_start" && index !== undefined) {
          const block = event.content_block;
          if (isRecord(block)) {
            if (!contentMap.has(index) && contentMap.size >= MAX_STREAM_BLOCKS) {
              throw new ProviderResponseError("Anthropic returned too many content blocks.");
            }
            contentMap.set(index, block);
            if (block.type === "thinking" && typeof block.thinking === "string") {
              thought(block.thinking);
              delete block.thinking;
            }
            if (block.type === "text") {
              const initial = typeof block.text === "string" ? block.text : "";
              countDecoded(initial);
              texts.set(index, [initial]);
              if (initial) req.onDelta?.(initial);
            }
            if (block.type === "tool_use") {
              if (typeof block.name === "string" && block.name) countDecoded(block.name);
              if (block.input !== undefined) {
                const serializedInput = JSON.stringify(block.input);
                if (serializedInput) countDecoded(serializedInput);
              }
            }
          }
        }
        if (event.type === "content_block_delta" && index !== undefined && contentMap.has(index)) {
          const block = contentMap.get(index)!;
          const delta = isRecord(event.delta) ? event.delta : undefined;
          if (typeof delta?.text === "string") {
            countDecoded(delta.text);
            const parts = texts.get(index);
            if (parts) parts.push(delta.text);
            else block.text = (typeof block.text === "string" ? block.text : "") + delta.text;
            req.onDelta?.(delta.text);
          }
          if (block.type === "thinking" && typeof delta?.thinking === "string") {
            thought(delta.thinking);
          }
          if (typeof delta?.partial_json === "string") {
            countDecoded(delta.partial_json);
            const parts = args.get(index);
            if (parts) parts.push(delta.partial_json);
            else args.set(index, [delta.partial_json]);
            const name = block.name;
            progress.track(index, typeof name === "string" ? name : undefined, delta.partial_json);
          }
        }
        if (event.type === "message_delta") {
          finish = isRecord(event.delta) ? event.delta.stop_reason : undefined;
          Object.assign(usage, event.usage);
        }
        if (event.type === "message_stop") stopped = true;
      }
      if (!stopped) throw new ProviderResponseError("Anthropic stream ended before the turn finished.", undefined, true);
      for (const [index, parts] of texts) {
        const block = contentMap.get(index);
        if (block) block.text = parts.join("");
      }
      for (const [index, parts] of args) {
        const block = contentMap.get(index);
        if (!block) continue;
        try { block.input = JSON.parse(parts.join("")); } catch {
          throw new ProviderResponseError("Anthropic returned invalid tool arguments.");
        }
      }
      const content = [...contentMap.entries()].sort(([a], [b]) => a - b).map(([, block]) => block);
      const reasoning = reasoningChunks.join("");
      if (reasoning) content.push({ type: "thinking", thinking: reasoning });
      return withRateLimits(normalizeAnthropicResponse({ content, usage, stop_reason: finish, model: actualModel, context_window: contextWindow }, res.status), rateLimits);
    }
      const text = await readResponseBody(res, undefined, () => deadline.touch());
      let data: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("expected a JSON object");
        }
        data = parsed as Record<string, unknown>;
      } catch (error) {
        throw new ProviderResponseError(
          `Anthropic returned invalid JSON: ${sanitizeSnippet(
            text || (error as Error).message,
            this.apiKey,
          )}`,
          res.status,
        );
      }

      return withRateLimits(normalizeAnthropicResponse(data, res.status), rateLimits);
    } finally {
      deadline.clear();
    }
  }
}

/**
 * Convert normalized messages into Anthropic's shape:
 * - all system messages concatenated into the top-level `system` field,
 * - consecutive same-role messages merged (Anthropic requires alternating
 *   turns; the common case is several tool results in a row),
 * - assistant tool calls become `tool_use` blocks,
 * - tool messages become `tool_result` blocks inside a user turn,
 * - `replayThinking` sends saved reasoning back as `thinking` blocks. DeepSeek
 *   requires it to continue tool calls and does not validate signatures;
 *   Anthropic does, and signatures are not kept, so it never gets them.
 */
function buildWireConversation(messages: ChatMessage[], images: Awaited<ReturnType<typeof attachedImages>>,
  toolImages: ReturnType<typeof inlineImages> = new Map(), replayThinking = false): {
  system: string | undefined;
  messages: WireMessage[];
} {
  const systemParts: string[] = [];
  const wire: WireMessage[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      if (message.content) systemParts.push(message.content);
      continue;
    }

    const role: "user" | "assistant" = message.role === "assistant" ? "assistant" : "user";
    const blocks = toContentBlocks(message, images.get(message) ?? toolImages.get(message));
    if (replayThinking && message.role === "assistant" && message.reasoning && blocks.length) {
      blocks.unshift({ type: "thinking", thinking: message.reasoning });
    }
    if (blocks.length === 0) continue;

    const last = wire[wire.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      wire.push({ role, content: blocks });
    }
  }

  const system = systemParts.length > 0 ? systemParts.join("\n\n") : undefined;
  return { system, messages: wire };
}

function toContentBlocks(message: ChatMessage, images: Array<{ mimeType: string; base64: string }> = []): Array<Record<string, unknown>> {
  if (message.role === "assistant") {
    const blocks: Array<Record<string, unknown>> = [];
    if (message.content) blocks.push({ type: "text", text: message.content });
    for (const call of message.toolCalls ?? []) {
      blocks.push({
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: call.args,
      });
    }
    return blocks;
  }

  if (message.role === "tool") {
    // Tool results may carry images (browser screenshots) as content blocks.
    return [
      {
        type: "tool_result",
        tool_use_id: message.toolCallId ?? "",
        content: images.length ? [
          { type: "text", text: message.content },
          ...images.map(({ mimeType, base64 }) => ({ type: "image", source: { type: "base64", media_type: mimeType, data: base64 } })),
        ] : message.content,
      },
    ];
  }

  const text = message.content || (message.attachments?.length && !images.length ? "Review the attached files." : "");
  return [
    ...(text ? [{ type: "text", text }] : []),
    ...images.map(({ mimeType, base64 }) => ({ type: "image", source: { type: "base64", media_type: mimeType, data: base64 } })),
  ];
}

function toWireTool(tool: ProviderToolSpec): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  };
}

function normalizeAnthropicResponse(
  data: Record<string, unknown>,
  status: number,
): ProviderResponse {
  if (!Array.isArray(data.content)) {
    throw new ProviderResponseError(
      'Anthropic response is missing a non-empty "content" array',
      status,
    );
  }

  let content = "";
  let reasoning = "";
  const toolCalls: ProviderToolCall[] = [];
  for (const block of data.content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      content += b.text;
    } else if (b.type === "thinking" && typeof b.thinking === "string") {
      reasoning += b.thinking;
    } else if (b.type === "tool_use") {
      const name = typeof b.name === "string" ? b.name : "";
      if (!name) {
        throw new ProviderResponseError(
          "Anthropic returned a tool_use block without a name",
          status,
        );
      }
      toolCalls.push({
        id: typeof b.id === "string" && b.id ? b.id : `anthropic-${toolCalls.length + 1}`,
        name,
        args: isRecord(b.input) ? b.input : {},
      });
    }
  }

  const usage = isRecord(data.usage) ? data.usage : undefined;
  const promptTokens = numOrUndef(usage?.input_tokens);
  const completionTokens = numOrUndef(usage?.output_tokens);
  const cache = anthropicCacheUsage(usage);
  // input_tokens excludes cached prompt tokens; the context consumed by the
  // request is the sum of fresh, cache-creation and cache-read input.
  const contextTokens = [usage?.input_tokens, usage?.cache_creation_input_tokens, usage?.cache_read_input_tokens]
    .map(numOrUndef).filter((value): value is number => value !== undefined)
    .reduce((total, value) => total + value, 0) || undefined;

  return {
    content,
    ...(reasoning.trim() ? { reasoning } : {}),
    toolCalls,
    model: typeof data.model === "string" ? data.model.slice(0, 200) : undefined,
    contextWindow: numOrUndef(data.context_window) ?? numOrUndef(usage?.context_window),
    ...(contextTokens === undefined ? {} : { contextTokens }),
    finishReason: typeof data.stop_reason === "string" ? data.stop_reason : "stop",
    usage: usage
      ? {
          promptTokens,
          completionTokens,
          ...(numOrUndef(usage.total_tokens) !== undefined
            ? { totalTokens: numOrUndef(usage.total_tokens) }
            : {}),
          ...(cache?.readTokens === undefined ? {} : { cachedInputTokens: cache.readTokens }),
          ...(cache?.writeTokens === undefined ? {} : { cacheCreationInputTokens: cache.writeTokens }),
        }
      : undefined,
    ...(cache ? { cache } : {}),
  };
}

/** Position of a streamed content block, or undefined when the event names no usable one. */
function blockIndex(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
