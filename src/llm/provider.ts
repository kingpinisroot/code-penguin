// PENGUIN: normalized LLM provider contract, provider resolution, and registry.
// The contract is provider-agnostic: every concrete provider (OpenAI-compatible,
// Anthropic) returns the same normalized shape so the agent loop never
// needs to know which backend it is talking to.

import type { SourceReference } from "../sources.js";
import type { ProviderModel } from "./models.js";
import type { ReasoningMode, ReasoningOptions } from "./reasoning.js";

export type ChatRole = "system" | "user" | "assistant" | "tool";

/** A single message in a chat conversation. */
export interface ChatMessage {
  role: ChatRole;
  content: string;
  attachments?: readonly SourceReference[];
  /** Present on assistant messages that requested tool calls. */
  toolCalls?: ProviderToolCall[];
  /** Present on tool messages; links back to the assistant's toolCalls entry. */
  toolCallId?: string;
  /** Reasoning the provider returned with an assistant turn; replayed where the API requires it. */
  reasoning?: string;
}

/** A tool call the model requested. */
export interface ProviderToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Opaque token some APIs (Gemini) require back with the call during the same task. In memory only, never saved. */
  signature?: string;
}

/**
 * Append readable reasoning without truncating the live stream. The provider
 * stream itself is byte-bounded (see readProviderEvents); transcripts bound
 * what they persist separately and mark any truncation explicitly.
 */
export function appendReasoning(previous: string, delta: string, notify?: (text: string) => void): string {
  if (!delta) return previous;
  const next = previous + delta;
  notify?.(next);
  return next;
}

/** A normalized completion result. */
export interface ProviderResponse {
  content: string;
  /** Display text explicitly returned by the provider in a reasoning field. */
  reasoning?: string;
  toolCalls: ProviderToolCall[];
  finishReason?: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    /** Provider-reported prompt-cache reads. Undefined when not reported. */
    cachedInputTokens?: number;
    /** Provider-reported prompt-cache writes. Undefined when not reported. */
    cacheCreationInputTokens?: number;
    reasoningOutputTokens?: number;
  };
  /** Prompt-cache details exactly as reported; absent when the provider reported none. */
  cache?: import("./usage.js").ProviderCacheUsage;
  /** Account rate-limit headers observed on this response. */
  rateLimits?: import("./usage.js").RateLimitSnapshot;
  /** Model and context limit reported by the provider for this response, when available. */
  model?: string;
  contextWindow?: number;
  /**
   * Size of the request context in tokens when it differs from billed prompt
   * tokens (for example Anthropic prompt caching). Falls back to usage.promptTokens.
   */
  contextTokens?: number;
  route?: ProviderRoute;
}

export interface ProviderRoute {
  id: string;
  name?: string;
  profileId?: string;
  model?: string;
}

/** Minimal shape of a tool the provider can advertise (see src/tools/types.ts ToolSpec). */
export interface ProviderToolSpec {
  name: string;
  description: string;
  inputSchema: object;
}

/** A tool the provider may call; maps 1:1 to ProviderToolSpec. */
export interface LlmProviderTool {
  name: string;
  description: string;
  inputSchema: object;
}

/** Coarse progress for the renderer while a provider request is in flight. */
export interface ProviderStatus {
  phase: "request" | "retry" | "tool_args";
  attempt: number;
  maxAttempts: number;
  /** Backoff before the next attempt (retry phase only). */
  delayMs?: number;
  /** When the next attempt starts, in epoch milliseconds (retry phase only). */
  nextRetryAt?: number;
  /** Redacted failure reason (retry phase only). */
  message?: string;
  /** Sanitized name of the tool whose arguments are streaming (tool_args phase only). */
  toolName?: string;
  /** Redacted path preview for file tools (tool_args phase only). */
  target?: string;
  /** Argument bytes received so far for this call (tool_args phase only). */
  bytes?: number;
  /** Time since this call's arguments started streaming (tool_args phase only). */
  elapsedMs?: number;
}

/** Largest completion budget accepted from configuration or a request. */
export const MAX_OUTPUT_TOKENS_LIMIT = 1_000_000;

export function isValidMaxTokens(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_OUTPUT_TOKENS_LIMIT;
}

/** Throw unless `value` is undefined or a whole number of tokens in 1..MAX_OUTPUT_TOKENS_LIMIT. */
export function validateMaxTokens(value: unknown, label = "maxTokens"): number | undefined {
  if (value === undefined) return undefined;
  if (!isValidMaxTokens(value)) {
    throw new ConfigError(`${label} must be a whole number between 1 and ${MAX_OUTPUT_TOKENS_LIMIT}`);
  }
  return value;
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: LlmProviderTool[];
  model?: string;
  temperature?: number;
  reasoning?: ReasoningMode;
  reasoningOptions?: ReasoningOptions;
  requireReasoningEffort?: boolean;
  signal?: AbortSignal;
  /** Completion budget for this request; overrides the provider's configured value. */
  maxTokens?: number;
  onDelta?: (content: string) => void;
  /** Bounded cumulative readable reasoning for the current response. */
  onReasoning?: (text: string) => void;
  /** Readable reasoning as appended deltas; O(1) per chunk, unlike onReasoning snapshots. */
  onReasoningDelta?: (delta: string) => void;
  /** Attempt/retry progress, so a slow or recovering request is not silent. */
  onStatus?: (status: ProviderStatus) => void;
}

/** A normalized LLM provider. Streaming is optional in v1. */
export interface LlmProvider {
  id: string;
  /** Every endpoint a request may reach, fallbacks included, can be assumed to answer several at once. Unset: send one at a time. */
  readonly concurrentRequests?: boolean;
  chat(req: ChatRequest): Promise<ProviderResponse>;
  listModels?(signal?: AbortSignal): Promise<string[]>;
  listModelMetadata?(signal?: AbortSignal): Promise<ProviderModel[]>;
  /** Optional streaming interface; not required by the contract. */
  stream?: (req: ChatRequest) => AsyncIterable<ProviderResponse>;
}

/** A configured provider instance plus the effective model/base URL. */
export interface ProviderSetup {
  provider: LlmProvider;
  model: string;
  baseUrl?: string;
}

/** A registry factory; it reads the injected environment when invoked. */
export type ProviderFactory = (
  spec?: ProviderSpec,
  env?: EnvLike,
) => Promise<ProviderSetup>;

/** Registry of provider factories, keyed by alias. Factories read env at call time. */
export const PROVIDER_REGISTRY: Record<string, ProviderFactory> = {};

/** A resolved, ready-to-use provider plus the model/baseUrl it was configured with. */
export interface ResolvedProvider {
  provider: LlmProvider;
  model: string;
  baseUrl: string | undefined;
}

export interface ProviderSpec {
  provider?: string;
  baseUrl?: string;
  /** Preferred model name. */
  model?: string;
  /** Backwards-compatible alias for `model` (used by config.model.name). */
  name?: string;
  /** Name of the environment variable holding the API key. */
  apiKeyEnv?: string;
  apiKey?: string;
  /** Idle timeout for a provider stream, in milliseconds. */
  timeoutMs?: number;
  /** Completion budget; providers omit it (or use their own default) when unset. */
  maxTokens?: number;
}

export type EnvLike = Record<string, string | undefined>;

/** Configuration error with a machine-inspectable name and optional dotted path. */
export class ConfigError extends Error {
  readonly path: string | undefined;
  constructor(message: string, path?: string) {
    super(message);
    this.name = "ConfigError";
    this.path = path;
  }
}

/**
 * Resolve a provider spec into a concrete provider. Reads environment at call
 * time (not module import) so tests and config changes can inject fake env.
 * The whole spec (provider, baseUrl, model/name, apiKeyEnv) is forwarded to the
 * provider factory, so no field is silently ignored.
 */
export async function resolveProvider(
  spec: ProviderSpec | undefined,
  env: EnvLike = process.env as EnvLike,
): Promise<ResolvedProvider> {
  const s = spec ?? {};
  const alias = (s.provider ?? "openai-compatible").trim().toLowerCase();
  if (!alias) {
    throw new ConfigError("Provider name must be a non-empty string", "model.provider");
  }

  const factory = Object.hasOwn(PROVIDER_REGISTRY, alias) ? PROVIDER_REGISTRY[alias] : undefined;
  if (!factory) {
    const available = Object.keys(PROVIDER_REGISTRY).sort().join(", ") || "(none registered)";
    throw new ConfigError(
      `Unknown provider "${alias}". Available providers: ${available}`,
      "model.provider",
    );
  }

  const setup = await factory({ ...s, provider: alias }, env);
  if (!setup || !setup.provider || typeof setup.provider.chat !== "function") {
    throw new ConfigError(
      `Provider factory for "${alias}" returned an invalid provider`,
      "model.provider",
    );
  }

  return {
    provider: setup.provider,
    model: setup.model,
    baseUrl: setup.baseUrl ?? s.baseUrl,
  };
}

/** Model name reported for a provider alias when no factory is registered. */
export function defaultModelFor(alias: string): string {
  switch (alias.toLowerCase()) {
    case "deepseek":
      return "deepseek-chat";
    case "ollama":
      return "llama3";
    case "anthropic":
      return "claude-sonnet-4-5";
    default:
      return "gpt-4o-mini";
  }
}
