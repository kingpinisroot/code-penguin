// PENGUIN: shared provider error types and safe response-body handling.
// Error messages must stay readable while never leaking credentials that the
// remote endpoint may echo back (API keys, bearer tokens, token-ish JSON).

/** What a failed request means for the user, as far as the provider's answer tells. */
export interface ProviderFailure {
  kind: typeof FAILURE_KINDS[number];
  /** ISO time at which the rate limit resets, when the provider sent one. */
  retryAt?: string;
}

/** `key`: rejected. `access`: accepted, but not allowed to do this. `network`: no connection, or it broke off. */
export const FAILURE_KINDS = ["key", "access", "credit", "rate", "unavailable", "network"] as const;

/** A non-2xx HTTP response from a provider. The message holds the provider's own words, not the body. */
export class ProviderHttpError extends Error {
  readonly status: number;
  /** Delay requested by a Retry-After header, when the provider sent one. */
  readonly retryAfterMs: number | undefined;
  readonly failure: ProviderFailure | undefined;
  /** The conversation no longer fits the model's context window. */
  readonly contextLimit: boolean;
  /** `resetAt`: when an exhausted rate limit resets, from other headers than Retry-After. */
  constructor(status: number, body: string, retryAfterMs?: number, resetAt?: string) {
    const words = plainErrorText(body);
    super(`Provider returned HTTP ${status}${words ? `: ${words}` : ""}`);
    this.name = "ProviderHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.contextLimit = [400, 413, 422].includes(status) && CONTEXT_LIMIT_PATTERN.test(body);
    const kind = failureKind(status, body);
    const reset = kind === "rate" ? new Date(retryAfterMs === undefined ? resetAt ?? NaN : Date.now() + retryAfterMs) : undefined;
    this.failure = kind && { kind, ...(reset && !Number.isNaN(reset.getTime()) ? { retryAt: reset.toISOString() } : {}) };
  }
}

/** A transport-level failure (DNS, refused connection, socket reset, ...). */
export class ProviderNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderNetworkError";
  }
}

/** A 2xx response whose payload was missing or malformed. */
export class ProviderResponseError extends Error {
  readonly status: number | undefined;
  /** A transport-shaped failure that may succeed on a fresh request. */
  readonly retryable: boolean;
  constructor(message: string, status?: number, retryable = false) {
    super(status === undefined ? message : `${message} (HTTP ${status})`);
    this.name = "ProviderResponseError";
    this.status = status;
    this.retryable = retryable;
  }
}

const MAX_BODY_CHARS = 400;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redact likely secrets from untrusted provider output. The configured API key
 * is scrubbed verbatim first (a provider often echoes it), then common shapes.
 */
export function sanitizeSnippet(text: string, secret?: string): string {
  let out = text;
  if (secret) {
    out = out.split(secret).join("[REDACTED]");
    out = out.replace(
      new RegExp(`Bearer\\s+${escapeRegExp(secret)}`, "gi"),
      "Bearer [REDACTED]",
    );
  }
  out = out
    // Also a key that the provider echoes with stars in the middle.
    .replace(/\bsk-(?:ant-)?[A-Za-z0-9_*-]{8,}\b/g, "[REDACTED]")
    .replace(/(Bearer\s+)[^\s"',}]+/gi, "$1[REDACTED]")
    .replace(/("(?:api[_-]?key|authorization|x-api-key)"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
  const collapsed = out.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_BODY_CHARS
    ? `${collapsed.slice(0, MAX_BODY_CHARS)}...`
    : collapsed;
}

/**
 * Read a bounded response body without sanitizing or truncating valid JSON.
 * Error snippets use `readResponseText`, which is intentionally much smaller.
 */
export async function readResponseBody(
  res: Response,
  maxBytes: number = MAX_RESPONSE_BYTES,
  onActivity?: () => void,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onActivity?.();
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ProviderResponseError(
          `Provider response exceeded the ${maxBytes}-byte limit`,
          res.status,
        );
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ProviderResponseError) throw error;
    throw new ProviderNetworkError(
      `Network error while reading the response body: ${describeError(error)}`,
    );
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** Read a small response body for diagnostics, converting transport failures. */
export async function readResponseText(
  res: Response,
  secret?: string,
): Promise<string> {
  try {
    return sanitizeSnippet(await readResponseBody(res, 64 * 1024), secret);
  } catch (error) {
    throw new ProviderNetworkError(
      `Network error while reading the response body: ${describeError(error, secret)}`,
    );
  }
}

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** True for caller/transport aborts, which must not be retried. */
export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError";
}

export function describeError(error: unknown, secret?: string): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const suffix =
      cause instanceof Error && cause.message ? ` (${cause.message})` : "";
    return sanitizeSnippet(`${error.message}${suffix}`, secret);
  }
  return sanitizeSnippet(String(error), secret);
}

const CONTEXT_LIMIT_PATTERN = /context[ _-]?(?:length|window)|maximum context|prompt is too long|input is too long|too many (?:input )?tokens|request too large|exceeds? (?:the )?(?:model'?s? )?(?:maximum|max) (?:context|input|token)/i;

/**
 * True when a provider refused the request because the conversation no longer
 * fits its context window. Continuing cannot help until the history shrinks.
 */
export function isContextLimitError(error: unknown): boolean {
  if (error instanceof ProviderHttpError) return error.contextLimit;
  if (error instanceof ProviderResponseError) return CONTEXT_LIMIT_PATTERN.test(error.message);
  return false;
}

/** Status codes come first. The words decide where providers use different codes for the same thing, or none in a stream. */
function failureKind(status: number | undefined, words: string): ProviderFailure["kind"] | undefined {
  const says = (pattern: RegExp) => (status === undefined || status < 500) && pattern.test(words);
  if (status === 402 || says(/insufficient[ _](?:quota|funds|balance|credits?)|credit balance|billing_error/i)) return "credit";
  if (status === 429 || says(/rate_limit_(?:error|exceeded)/)) return "rate";
  if (status === 401 || says(/authentication_error|(?:invalid|incorrect)[ _]api[ _]key|api[ _]key[ _](?:not valid|invalid)/i)) return "key";
  if (status === 403 || says(/permission_error/)) return "access";
  if (status === 408 || (status ?? 0) >= 500 || says(/overloaded_error|\b(?:api|server)_error/)) return "unavailable";
  return undefined;
}

/** What a failed run should tell the user, or undefined when only the error's own message says it. */
export function providerFailure(error: unknown): ProviderFailure | undefined {
  if (error instanceof ProviderHttpError) return error.failure;
  if (error instanceof ProviderNetworkError || (error instanceof Error && error.name === "TimeoutError")) return { kind: "network" };
  if (!(error instanceof ProviderResponseError)) return undefined;
  const kind = failureKind(error.status, error.message) ?? (error.retryable ? "network" : undefined);
  return kind && { kind };
}

/** The end of the JSON value that starts at `start`, or the end of the text when it was cut off. */
function jsonEnd(text: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === "\\") index++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth++;
    else if ((char === "}" || char === "]") && --depth === 0) return index + 1;
  }
  return text.length;
}

/** An error message without response bodies: JSON shrinks to the message inside it, a web page disappears. */
export function plainErrorText(text: string, depth = 0): string {
  if (depth > 8) return "";
  let plain = "";
  let rest = text.slice(0, 20_000);
  const trimmed = rest.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return plainErrorText(parsed, depth + 1);
    } catch { /* Not a single JSON string literal. */ }
  }
  for (;;) {
    const start = rest.search(/\{\s*["}]|\[\s*(?:\{|"|])|<(?:!doctype|html|head|body|\?xml)\b|<!--/i);
    if (start < 0) break;
    const end = rest[start] === "<" ? rest.length : jsonEnd(rest, start);
    const body = rest.slice(start, end);
    let [, words = ""] = body.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)/s) ??
      body.match(/"(?:error|detail|error_description|title)"\s*:\s*"((?:[^"\\]|\\.)*)/s) ?? [];
    if (!words && body.startsWith("[")) words = body.match(/^\[\s*"((?:[^"\\]|\\.)*)/s)?.[1] ?? "";
    let message = words;
    try { message = JSON.parse(`"${words}"`) as string; } catch { /* Cut off inside an escape. */ }
    plain += rest.slice(0, start) + plainErrorText(message, depth + 1);
    rest = rest.slice(end);
  }
  return (plain + rest).replace(/\s+/g, " ").replace(/[\s:]+$/, "").trim();
}
