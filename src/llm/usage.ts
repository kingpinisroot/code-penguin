// PENGUIN: provider-reported usage extras: prompt-cache statistics and
// account rate-limit headers. Values are only ever copied from what the
// provider returned; absent fields stay undefined and are never guessed.

import type { ProviderResponse } from "./provider.js";

export interface ProviderCacheUsage {
  /** Input tokens served from the provider prompt cache. */
  readTokens?: number;
  /** Input tokens written to the provider prompt cache (Anthropic cache creation). */
  writeTokens?: number;
  /**
   * Whether the provider's prompt token count already includes cached tokens
   * (OpenAI/DeepSeek) or excludes them (Anthropic). Needed to compute a hit rate.
   */
  promptIncludesCache: boolean;
}

export interface RateLimitBucket {
  /** requests | tokens | input-tokens | output-tokens */
  name: string;
  limit?: number;
  remaining?: number;
  /** Absolute reset time, ISO 8601, when the provider reported one. */
  resetAt?: string;
}

export interface RateLimitSnapshot {
  source: "provider-headers";
  observedAt: string;
  buckets: RateLimitBucket[];
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** OpenAI-compatible usage: cached tokens are a subset of prompt_tokens. */
export function openAiCacheUsage(usage: Record<string, unknown> | undefined): ProviderCacheUsage | undefined {
  if (!usage) return undefined;
  const details = record(usage.prompt_tokens_details);
  // DeepSeek reports hits separately; both conventions include them in prompt_tokens.
  const read = count(details?.cached_tokens) ?? count(usage.prompt_cache_hit_tokens);
  const write = count(details?.cache_write_tokens) ?? count(details?.cache_creation_tokens);
  if (read === undefined && write === undefined) return undefined;
  return { ...(read === undefined ? {} : { readTokens: read }), ...(write === undefined ? {} : { writeTokens: write }), promptIncludesCache: true };
}

export function openAiReasoningTokens(usage: Record<string, unknown> | undefined): number | undefined {
  return count(record(usage?.completion_tokens_details)?.reasoning_tokens);
}

/** Anthropic usage: input_tokens excludes cache reads and cache writes. */
export function anthropicCacheUsage(usage: Record<string, unknown> | undefined): ProviderCacheUsage | undefined {
  if (!usage) return undefined;
  const read = count(usage.cache_read_input_tokens);
  const write = count(usage.cache_creation_input_tokens);
  if (read === undefined && write === undefined) return undefined;
  return { ...(read === undefined ? {} : { readTokens: read }), ...(write === undefined ? {} : { writeTokens: write }), promptIncludesCache: false };
}

/** Cache hit rate in [0, 1], or undefined when the inputs are not all reported. */
export function cacheHitRate(promptTokens: number | undefined, cache: ProviderCacheUsage | undefined): number | undefined {
  if (!cache || cache.readTokens === undefined || promptTokens === undefined) return undefined;
  const total = cache.promptIncludesCache ? promptTokens : promptTokens + cache.readTokens + (cache.writeTokens ?? 0);
  if (total <= 0) return undefined;
  return Math.min(1, cache.readTokens / total);
}

const DURATION = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/;

function resetTime(value: string | null, now: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const time = Date.parse(trimmed);
    return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return new Date(now + Number(trimmed) * 1000).toISOString();
  const match = trimmed.match(DURATION);
  if (!match || !trimmed) return undefined;
  const [, h = "0", m = "0", s = "0", ms = "0"] = match;
  const total = Number(h) * 3_600_000 + Number(m) * 60_000 + Number(s) * 1000 + Number(ms);
  return Number.isFinite(total) ? new Date(now + total).toISOString() : undefined;
}

function integerHeader(value: string | null): number | undefined {
  if (value === null || !/^\d{1,15}$/.test(value.trim())) return undefined;
  return Number(value.trim());
}

/** Parse OpenAI-style and Anthropic-style rate-limit headers. Returns undefined when none are present. */
export function parseRateLimitHeaders(headers: Pick<Headers, "get"> | undefined, now = Date.now()): RateLimitSnapshot | undefined {
  if (!headers || typeof headers.get !== "function") return undefined;
  const buckets: RateLimitBucket[] = [];
  for (const name of ["requests", "tokens", "input-tokens", "output-tokens"]) {
    const candidates = [
      { limit: `anthropic-ratelimit-${name}-limit`, remaining: `anthropic-ratelimit-${name}-remaining`, reset: `anthropic-ratelimit-${name}-reset` },
      { limit: `x-ratelimit-limit-${name}`, remaining: `x-ratelimit-remaining-${name}`, reset: `x-ratelimit-reset-${name}` },
    ];
    for (const keys of candidates) {
      const limit = integerHeader(headers.get(keys.limit));
      const remaining = integerHeader(headers.get(keys.remaining));
      const resetAt = resetTime(headers.get(keys.reset), now);
      if (limit === undefined && remaining === undefined && resetAt === undefined) continue;
      buckets.push({ name, ...(limit === undefined ? {} : { limit }), ...(remaining === undefined ? {} : { remaining }),
        ...(resetAt === undefined ? {} : { resetAt }) });
      break;
    }
  }
  return buckets.length ? { source: "provider-headers", observedAt: new Date(now).toISOString(), buckets } : undefined;
}

/** When the rate limits that are used up reset, or undefined when the provider names none. */
export function rateLimitReset(headers: Pick<Headers, "get">): string | undefined {
  const { buckets = [] } = parseRateLimitHeaders(headers) ?? {};
  return buckets.flatMap(({ remaining, resetAt }) => remaining === 0 && resetAt ? [resetAt] : []).sort().at(-1);
}

export function withRateLimits(response: ProviderResponse, rateLimits: RateLimitSnapshot | undefined): ProviderResponse {
  return rateLimits ? { ...response, rateLimits } : response;
}
