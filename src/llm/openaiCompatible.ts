// PENGUIN: OpenAI-compatible chat provider.
// Works for OpenAI, DeepSeek, Ollama, vLLM, OpenRouter and any other service
// exposing the POST /chat/completions shape. Runtime dependency-free: uses
// global fetch and AbortSignal.timeout only.

import { randomUUID } from "node:crypto";
import { openAiCacheUsage, openAiReasoningTokens, parseRateLimitHeaders, rateLimitReset, withRateLimits } from "./usage.js";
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
import { PROVIDER_RETRY, retryProviderRequest } from "./routing.js";
import { isGeminiEndpoint, listModelMetadata, providerModelId } from "./models.js";
import { assertProviderEndpoint, takesConcurrentRequests } from "./endpoint.js";
import { reasoningSetting } from "./reasoning.js";

export { ProviderHttpError, ProviderNetworkError, ProviderResponseError };

export interface OpenAICompatibleOptions {
  id?: string;
  baseUrl: string;
  apiKey?: string | undefined;
  defaultModel?: string;
  /** Idle budget for the stream; reset on every received chunk. */
  timeoutMs?: number;
  /** Budget for the response headers. Default 30s. */
  connectTimeoutMs?: number;
  /** Maximum retries after the first attempt. */
  maxRetries?: number;
  /** Base backoff, doubled on every retry (see PROVIDER_RETRY). Set 0 in tests. */
  retryDelayMs?: number;
  /** Injectable fetch for tests. Defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Completion budget. When unset, no limit is sent and the endpoint's default applies. */
  maxTokens?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
/** Bound on the decoded answer, reasoning and tool arguments of one streamed response. */
export const MAX_DECODED_RESPONSE_BYTES = 32 * 1024 * 1024;

export class OpenAICompatibleProvider implements LlmProvider {
  id: string;
  readonly concurrentRequests: boolean;
  private baseUrl: string;
  private apiKey?: string;
  private defaultModel: string;
  private timeoutMs: number;
  private connectTimeoutMs: number;
  private maxRetries: number;
  private retryDelayMs: number;
  private fetchImpl: typeof fetch;
  private maxTokens: number | undefined;

  constructor(opts: OpenAICompatibleOptions) {
    if (!opts.baseUrl) throw new Error("OpenAICompatibleProvider: baseUrl is required");
    // Checked before the key is stored: requests send it to this endpoint.
    assertProviderEndpoint(opts.baseUrl);
    this.id = opts.id ?? "openai-compatible";
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
    this.concurrentRequests = takesConcurrentRequests(this.id, this.baseUrl);
    this.apiKey = opts.apiKey;
    this.defaultModel = opts.defaultModel ?? "gpt-4o-mini";
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, opts.maxRetries ?? PROVIDER_RETRY.retries);
    this.retryDelayMs = Math.max(0, opts.retryDelayMs ?? PROVIDER_RETRY.baseMs);
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as typeof fetch);
    this.maxTokens = validateMaxTokens(opts.maxTokens);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    return (await this.listModelMetadata(signal)).map(({ id }) => id);
  }

  listModelMetadata(signal?: AbortSignal) {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return listModelMetadata(this.fetchImpl, `${this.baseUrl}/models`, headers, this.apiKey, signal);
  }

  async chat(req: ChatRequest): Promise<ProviderResponse> {
    const url = `${this.baseUrl}/chat/completions`;
    // A Gemini model saved with the list's `models/` prefix still works.
    const model = providerModelId(url, req.model ?? this.defaultModel);

    const images = await attachedImages(req.messages);
    const reasoning = reasoningSetting(this.id, model, req.reasoning, req.reasoningOptions, req.requireReasoningEffort);
    const body: Record<string, unknown> = {
      model,
      messages: toWireMessages(req.messages, images, inlineImages(req.messages), {
        // Official OpenAI rejects unknown message fields: a run that falls back
        // from DeepSeek to api.openai.com must never send reasoning_content.
        replayReasoning: !isOfficialOpenAiEndpoint(this.id, this.baseUrl),
        // DeepSeek thinking mode rejects a tool-call turn of the current task without reasoning_content.
        includeEmptyReasoningAfterLastUser: (this.id === "deepseek" || /(?:^|\/)deepseek/i.test(model)) &&
          reasoning?.effort !== "none",
        // Gemini 3 and later reject the current task's tool calls without their thought signature.
        ...(isGeminiEndpoint(url) ? { signatures: /^gemini-(?![12][.-])/i.test(model) ? "required" : "replay" } : {}),
      }),
    };
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map(toWireTool);
      body.tool_choice = "auto";
    }
    if (reasoning?.control === "thinking.type") body.thinking = { type: reasoning.effort === "none" ? "disabled" : "enabled" };
    else if (reasoning?.control === "reasoning.effort") body.reasoning = { effort: reasoning.effort };
    else if (reasoning) body.reasoning_effort = reasoning.effort;
    if (req.temperature !== undefined && (!reasoning || reasoning.effort === "none")) {
      body.temperature = req.temperature;
    }
    const maxTokens = validateMaxTokens(req.maxTokens) ?? this.maxTokens;
    if (maxTokens !== undefined) {
      // OpenAI reasoning models reject max_tokens; other endpoints only know max_tokens.
      if (this.id === "openai" && (Boolean(reasoning) || /^(?:o1|o3|o4|gpt-5|gpt-6)/i.test(model))) body.max_completion_tokens = maxTokens;
      else body.max_tokens = maxTokens;
    }
    if (req.onDelta || req.onReasoning || req.onReasoningDelta) {
      body.stream = true;
      if (this.id === "openai" || this.id === "deepseek") body.stream_options = { include_usage: true };
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    // Ollama and local gateways do not need auth; omit the header entirely.
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    return retryProviderRequest((markVisible, attempt, maxAttempts) => this.postOnce(url, headers, body, {
      ...req,
      onDelta: req.onDelta && ((text) => { if (text) markVisible(); req.onDelta!(text); }),
      onReasoning: req.onReasoning && ((text) => { if (text) markVisible(); req.onReasoning!(text); }),
      onReasoningDelta: req.onReasoningDelta && ((delta) => { if (delta) markVisible(); req.onReasoningDelta!(delta); }),
    }, attempt, maxAttempts), this.maxRetries, this.retryDelayMs, req.signal, undefined, req.onStatus);
  }

  private async postOnce(
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
    req: ChatRequest,
    attempt = 1,
    maxAttempts = 1,
  ): Promise<ProviderResponse> {
    const deadline = requestDeadline({
      connectTimeoutMs: this.connectTimeoutMs,
      idleTimeoutMs: this.timeoutMs,
      signal: req.signal,
    });
    try {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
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
          `Network error contacting the provider: ${describeError(error, this.apiKey)}`,
        );
      }

      if (!res.ok) {
        const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
        const safeBody = await readResponseText(res, this.apiKey);
        throw new ProviderHttpError(res.status, safeBody, retryAfterMs, rateLimitReset(res.headers));
      }

      const rateLimits = parseRateLimitHeaders(res.headers);
      if ((req.onDelta || req.onReasoning || req.onReasoningDelta) && res.headers.get("content-type")?.includes("text/event-stream")) {
        // Chunks are joined once at the end: no repeated copies of large answers or arguments.
        const contentChunks: string[] = [];
        const reasoningChunks: string[] = [];
        // Cumulative snapshots are built only for the legacy onReasoning listener.
        let snapshot = "";
        let usage: unknown;
        let finish: unknown;
        let actualModel: string | undefined;
        let contextWindow: number | undefined;
        const MAX_STREAM_TOOL_CALLS = 1024;
        const calls = new Map<number, StreamedToolCall>();
        const slots = new Map<number, number>();
        let signature: string | undefined;
        const progress = new ToolCallProgressTracker({ onStatus: req.onStatus, attempt, maxAttempts });
        let sawDone = false;
        let decodedBytes = 0;
        const countDecoded = (text: string) => {
          decodedBytes += Buffer.byteLength(text, "utf8");
          if (decodedBytes > MAX_DECODED_RESPONSE_BYTES) throw new ProviderResponseError("Provider response exceeds the decoded size limit.");
        };
        for await (const event of readProviderEvents(res, () => deadline.touch(), { secret: this.apiKey, onDone: () => { sawDone = true; } })) {
          if (typeof event.model === "string") actualModel = event.model;
          contextWindow = numOrUndef(event.context_window) ?? contextWindow;
          usage = event.usage ?? usage;
          const choice = Array.isArray(event.choices) ? asRecord(event.choices[0]) : undefined;
          const delta = asRecord(choice?.delta);
          finish = choice?.finish_reason ?? finish;
          const thought = reasoningText(delta);
          if (thought) {
            countDecoded(thought);
            reasoningChunks.push(thought);
            if (req.onReasoning) snapshot = appendReasoning(snapshot, thought, req.onReasoning);
            req.onReasoningDelta?.(thought);
          }
          const text = normalizeContent(delta?.content);
          if (text) {
            countDecoded(text);
            contentChunks.push(text);
            req.onDelta?.(text);
          }
          signature ??= thoughtSignature(delta);
          for (const part of toolCallParts(delta?.tool_calls)) {
            const slot = toolCallSlot(part, calls, slots);
            if (slot === undefined) continue;
            if (!calls.has(slot) && calls.size >= MAX_STREAM_TOOL_CALLS) {
              throw new ProviderResponseError("Provider returned too many tool calls.");
            }
            const call = calls.get(slot) ?? { id: "", name: "", args: [] };
            const signed = thoughtSignature(part);
            if (signed && signed !== call.signature) {
              countDecoded(signed);
              call.signature = signed;
            }
            if (typeof part.id === "string" && part.id && part.id !== call.id) {
              countDecoded(part.id);
              call.id = part.id;
            }
            const fn = asRecord(part.function);
            if (typeof fn?.name === "string" && fn.name) {
              countDecoded(fn.name);
              call.name += fn.name;
            }
            const chunk = typeof fn?.arguments === "string" ? fn.arguments : "";
            if (chunk) {
              countDecoded(chunk);
              call.args.push(chunk);
            }
            calls.set(slot, call);
            progress.track(slot, call.name, chunk);
          }
        }
        if (!finish) {
          // Some gateways end a complete stream with [DONE] but never send finish_reason.
          // Only synthesize completion when the response contains an actual non-whitespace answer
          // or at least one complete, JSON-object-valid tool call (never from reasoning alone).
          if (sawDone && calls.size > 0 && hasCompleteToolCalls(calls)) {
            finish = "tool_calls";
          } else if (sawDone && calls.size === 0 && contentChunks.some((chunk) => chunk.trim().length > 0)) {
            finish = "stop";
          } else {
            throw new ProviderResponseError("Provider stream ended before the turn finished.", undefined, true);
          }
        }
        const tool_calls = [...calls].sort(([a], [b]) => a - b)
          .map(([, call], position) => ({ id: call.id, function: { name: call.name, arguments: call.args.join("") },
            // A signature sent beside the calls belongs to the first one.
            ...signatureField(call.signature ?? (position === 0 ? signature : undefined)) }));
        const content = contentChunks.join("");
        const reasoning = reasoningChunks.join("");
        return withRateLimits(normalizeResponse({ choices: [{ message: { content, reasoning_content: reasoning, tool_calls }, finish_reason: finish }], usage, model: actualModel, context_window: contextWindow }, this.id, res.status), rateLimits);
      }
      const text = await readResponseBody(res, undefined, () => deadline.touch());
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new ProviderResponseError(
          `Provider returned invalid JSON: ${sanitizeSnippet(text, this.apiKey)}`,
          res.status,
        );
      }
      return withRateLimits(normalizeResponse(data, this.id, res.status), rateLimits);
    } finally {
      deadline.clear();
    }
  }
}

/**
 * Chat Completions tool messages carry text only. Images returned by tools
 * (browser screenshots) follow the block of tool results as one user message
 * that names the calls they belong to, so tool results stay contiguous.
 */
function toWireMessages(messages: ChatMessage[], images: Map<ChatMessage, Array<{ mimeType: string; base64: string }>>,
  toolImages: Map<ChatMessage, Array<{ mimeType: string; base64: string }>>,
  options: { replayReasoning?: boolean; includeEmptyReasoningAfterLastUser?: boolean; signatures?: "required" | "replay" } = {}): Array<Record<string, unknown>> {
  // Reasoning is replayed only within the current task (after the last user message);
  // earlier turns never send reasoning_content back.
  let lastUserIndex = -1;
  for (const [index, message] of messages.entries()) if (message.role === "user") lastUserIndex = index;
  const wire: Array<Record<string, unknown>> = [];
  let pending: Array<{ callId: string; images: Array<{ mimeType: string; base64: string }> }> = [];
  const flush = () => {
    if (!pending.length) return;
    wire.push({ role: "user", content: pending.flatMap(({ callId, images: list }) => [
      { type: "text", text: `Image returned by tool call ${callId}:` },
      ...list.map(({ mimeType, base64 }) => ({ type: "image_url", image_url: { url: `data:${mimeType};base64,${base64}` } })),
    ]) });
    pending = [];
  };
  for (const [index, message] of messages.entries()) {
    if (message.role !== "tool") flush();
    const out = toWireMessage(message, message.role === "tool" ? undefined : images.get(message));
    if (message.role === "assistant" && index > lastUserIndex && options.replayReasoning !== false) {
      if (message.reasoning) out.reasoning_content = message.reasoning;
      else if (options.includeEmptyReasoningAfterLastUser && message.toolCalls?.length) out.reasoning_content = "";
    }
    if (options.signatures && index > lastUserIndex && message.toolCalls?.length) {
      for (const [position, call] of message.toolCalls.entries()) {
        // Calls from another model have none: Google documents this value for them.
        Object.assign((out.tool_calls as object[])[position], signatureField(call.signature ??
          (position === 0 && options.signatures === "required" ? "skip_thought_signature_validator" : undefined)));
      }
    }
    wire.push(out);
    const attached = message.role === "tool" ? toolImages.get(message) : undefined;
    if (attached?.length) pending.push({ callId: message.toolCallId ?? "", images: attached });
  }
  flush();
  return wire;
}

function toWireMessage(m: ChatMessage, images?: Array<{ mimeType: string; base64: string }>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    role: m.role, content: m.content || (m.attachments?.length ? "Review the attached files." : ""),
  };
  if (images?.length) {
    out.content = [
      ...(m.content ? [{ type: "text", text: m.content }] : []),
      ...images.map(({ mimeType, base64 }) => ({ type: "image_url", image_url: { url: `data:${mimeType};base64,${base64}` } })),
    ];
  }
  if (m.toolCalls && m.toolCalls.length > 0) {
    out.tool_calls = m.toolCalls.map((tc) => ({
      id: tc.id,
      type: "function",
      function: { name: tc.name, arguments: JSON.stringify(tc.args) },
    }));
  }
  if (m.toolCallId !== undefined) {
    out.tool_call_id = m.toolCallId;
  }
  return out;
}

function toWireTool(t: ProviderToolSpec): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  };
}

function normalizeResponse(
  data: unknown,
  providerId: string,
  status: number,
): ProviderResponse {
  const root = asRecord(data);
  if (!root) {
    throw new ProviderResponseError("Provider response must be a JSON object", status);
  }
  if (!Array.isArray(root.choices) || root.choices.length === 0) {
    throw new ProviderResponseError(
      'Provider response is missing a non-empty "choices" array',
      status,
    );
  }

  const choice = asRecord(root.choices[0]);
  if (!choice) {
    throw new ProviderResponseError("Provider response has an invalid first choice", status);
  }
  const message = asRecord(choice.message);
  const content = normalizeContent(message?.content);

  const toolCalls: ProviderToolCall[] = [];
  if (Array.isArray(message?.tool_calls)) {
    for (const raw of message.tool_calls) {
      const tc = asRecord(raw);
      const fn = asRecord(tc?.function);
      const name = typeof fn?.name === "string" ? fn.name.trim() : "";
      if (!name) {
        throw new ProviderResponseError(
          "Provider returned a tool call without a function name",
          status,
        );
      }
      const args = parseToolArgs(fn?.arguments, name);
      const signature = thoughtSignature(tc) ?? (toolCalls.length ? undefined : thoughtSignature(message));
      toolCalls.push({
        // A missing ID, or a bare counter that restarts with every response, would collide with earlier calls.
        id: typeof tc?.id === "string" && tc.id && !/^\d{1,3}$/.test(tc.id) ? tc.id : `${providerId}-${randomUUID()}`,
        name,
        args,
        ...(signature ? { signature } : {}),
      });
    }
  }

  const usage = asRecord(root.usage);
  const reasoning = reasoningText(message);
  const promptTokens = numOrUndef(usage?.prompt_tokens);
  const cache = openAiCacheUsage(usage);
  const reasoningTokens = openAiReasoningTokens(usage);
  return {
    content,
    ...(reasoning.trim() ? { reasoning } : {}),
    toolCalls,
    model: typeof root.model === "string" ? root.model.slice(0, 200) : undefined,
    contextWindow: numOrUndef(root.context_window) ?? numOrUndef(usage?.context_window),
    // OpenAI prompt_tokens already includes cached input, so it is the context size.
    ...(promptTokens === undefined ? {} : { contextTokens: promptTokens }),
    finishReason:
      typeof choice.finish_reason === "string" ? choice.finish_reason : "stop",
    usage: usage
      ? {
          promptTokens: numOrUndef(usage.prompt_tokens),
          completionTokens: numOrUndef(usage.completion_tokens),
          totalTokens: numOrUndef(usage.total_tokens),
          ...(cache?.readTokens === undefined ? {} : { cachedInputTokens: cache.readTokens }),
          ...(cache?.writeTokens === undefined ? {} : { cacheCreationInputTokens: cache.writeTokens }),
          ...(reasoningTokens === undefined ? {} : { reasoningOutputTokens: reasoningTokens }),
        }
      : undefined,
    ...(cache ? { cache } : {}),
  };
}

/**
 * Readable reasoning across the field names used by compatible providers.
 * Encrypted/opaque blocks are ignored; only displayable text is returned.
 */
function reasoningText(message: Record<string, unknown> | undefined): string {
  if (!message) return "";
  for (const value of [message.reasoning_content, message.reasoning, message.thinking]) {
    const text = textOf(value);
    if (text) return text;
  }
  const details = message.reasoning_details;
  if (Array.isArray(details)) {
    return details.map((part) => {
      const entry = asRecord(part);
      if (!entry) return "";
      const type = typeof entry.type === "string" ? entry.type : "";
      if (type && !/reason|think|summary/i.test(type)) return "";
      for (const key of ["text", "summary", "content"]) {
        const text = textOf(entry[key]);
        if (text) return text;
      }
      return "";
    }).join("");
  }
  return "";
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part) => {
    if (typeof part === "string") return part;
    const entry = asRecord(part);
    return typeof entry?.text === "string" ? entry.text : "";
  }).join("");
}

function normalizeContent(content: unknown): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  // Some providers return an array of content parts (text / tool_use).
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = asRecord(part);
        if (typeof p?.text === "string") return p.text;
        return "";
      })
      .join("");
  }
  return String(content);
}

function isOfficialOpenAiEndpoint(id: string, baseUrl: string): boolean {
  if (id === "openai") return true;
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

interface StreamedToolCall { id: string; name: string; args: string[]; signature?: string }

/**
 * Tool-call parts of a streamed delta. A missing list, a string and entries that are not objects carry no call and
 * are skipped. Anything else fails the turn: dropping it could hide a call the model asked for.
 */
function toolCallParts(value: unknown): Array<Record<string, unknown>> {
  if (value === undefined || value === null || typeof value === "string") return [];
  if (!Array.isArray(value)) throw new ProviderResponseError("Provider sent an invalid stream event.");
  return value.filter(isRecord);
}

/**
 * Which call a streamed part belongs to. OpenAI numbers them with `index`.
 * Gemini leaves `index` out, and some gateways send 0 for every call: there a
 * named part with a new ID starts the next call and other parts continue the last.
 */
function toolCallSlot(part: Record<string, unknown>, calls: Map<number, StreamedToolCall>,
  slots: Map<number, number>): number | undefined {
  const last = calls.size ? Math.max(...calls.keys()) : -1;
  const name = asRecord(part.function)?.name;
  const named = typeof name === "string" && name !== "";
  if (part.index === undefined || part.index === null) {
    const same = typeof part.id === "string" && part.id ? [...calls].filter(([, call]) => call.id === part.id).at(-1)?.[0] : undefined;
    // A repeated ID on a new name after complete arguments is another call, not a continuation.
    const complete = same !== undefined && named && hasCompleteToolCalls(new Map([[same, calls.get(same)!]]));
    return (complete ? undefined : same) ?? (named ? last + 1 : last >= 0 ? last : undefined);
  }
  if (!Number.isInteger(part.index) || (part.index as number) < 0) return undefined;
  const index = part.index as number;
  const slot = slots.get(index) ?? index;
  const current = calls.get(slot);
  if (current?.id && named && typeof part.id === "string" && part.id && part.id !== current.id) {
    slots.set(index, last + 1);
    return last + 1;
  }
  return slot;
}

/** Gemini's `extra_content.google.thought_signature` of a call or message. */
function thoughtSignature(value: unknown): string | undefined {
  const signature = asRecord(asRecord(asRecord(value)?.extra_content)?.google)?.thought_signature;
  return typeof signature === "string" && signature ? signature : undefined;
}

function signatureField(signature: string | undefined) {
  return signature ? { extra_content: { google: { thought_signature: signature } } } : {};
}

function hasCompleteToolCalls(calls: Map<number, StreamedToolCall>): boolean {
  for (const call of calls.values()) {
    if (!call.name.trim()) return false;
    const raw = call.args.join("").trim();
    if (!raw) return false;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function parseToolArgs(raw: unknown, name: string): Record<string, unknown> {
  if (typeof raw !== "string" || raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ProviderResponseError(
      `Failed to parse tool_call arguments for "${name}": ${(error as Error).message}. ` +
        `Raw: ${sanitizeSnippet(raw.slice(0, 200))}`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProviderResponseError(
      `Failed to parse tool_call arguments for "${name}": expected a JSON object. ` +
        `Raw: ${sanitizeSnippet(raw.slice(0, 200))}`,
    );
  }
  return parsed as Record<string, unknown>;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
