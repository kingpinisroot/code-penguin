// PENGUIN: shared provider error types and safe response-body handling.
// Error messages must stay readable while never leaking credentials that the
// remote endpoint may echo back (API keys, bearer tokens, token-ish JSON).

/** A non-2xx HTTP response from a provider. */
export class ProviderHttpError extends Error {
  readonly status: number;
  constructor(status: number, body: string) {
    super(`Provider returned HTTP ${status}${body ? `: ${body}` : ""}`);
    this.name = "ProviderHttpError";
    this.status = status;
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
  constructor(message: string, status?: number) {
    super(status === undefined ? message : `${message} (HTTP ${status})`);
    this.name = "ProviderResponseError";
    this.status = status;
  }
}

const MAX_BODY_CHARS = 400;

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

/** Read a response body, converting transport failures into ProviderNetworkError. */
export async function readResponseText(
  res: Response,
  secret?: string,
): Promise<string> {
  try {
    return sanitizeSnippet(await res.text(), secret);
  } catch (error) {
    throw new ProviderNetworkError(
      `Network error while reading the response body: ${describeError(error, secret)}`,
    );
  }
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
