// PENGUIN: shared provider error types and safe response-body handling.
// Error messages must stay readable while never leaking credentials that the
// remote endpoint may echo back (API keys, bearer tokens, token-ish JSON).

/** A non-2xx HTTP response from a provider. */
export class ProviderHttpError extends Error {
  readonly status: number;
  /** Delay requested by a Retry-After header, when the provider sent one. */
  readonly retryAfterMs: number | undefined;
  constructor(status: number, body: string, retryAfterMs?: number) {
    super(`Provider returned HTTP ${status}${body ? `: ${body}` : ""}`);
    this.name = "ProviderHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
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
    .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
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
  if (error instanceof ProviderHttpError) {
    return (error.status === 400 || error.status === 413 || error.status === 422) && CONTEXT_LIMIT_PATTERN.test(error.message);
  }
  if (error instanceof ProviderResponseError) return CONTEXT_LIMIT_PATTERN.test(error.message);
  return false;
}
