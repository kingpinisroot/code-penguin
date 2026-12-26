import { isAbortError, ProviderNetworkError, ProviderResponseError, sanitizeSnippet } from "./errors.js";
import type { ProviderStatus } from "./provider.js";
import { redactSecretsInString } from "../sessions/index.js";

export function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export interface RequestDeadline {
  /** Signal for fetch and body reads. */
  signal: AbortSignal;
  /** Headers arrived: switch from the connect budget to the idle budget. */
  connected(): void;
  /** Reset the idle budget after stream activity. */
  touch(): void;
  /** Release timers and listeners once the request settles. */
  clear(): void;
}

const timeoutReason = (message: string): DOMException => new DOMException(message, "TimeoutError");

/**
 * Bound a provider request without limiting its total generation time: a
 * connect budget for the response headers and an idle budget that resets on
 * every received chunk. A long but healthy stream is never aborted.
 */
export function requestDeadline(options: {
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  label?: string;
}): RequestDeadline {
  const { connectTimeoutMs = 30_000, idleTimeoutMs = 120_000, signal, label = "The provider" } = options;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const arm = (ms: number, reason: string) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!(ms > 0) || !Number.isFinite(ms)) return;
    timer = setTimeout(() => controller.abort(timeoutReason(reason)), ms);
    timer.unref?.();
  };
  const forwardAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) forwardAbort();
  else signal?.addEventListener("abort", forwardAbort, { once: true });
  arm(connectTimeoutMs, `${label} did not respond within ${Math.round(connectTimeoutMs / 1000)}s.`);
  return {
    signal: controller.signal,
    connected() {
      if (settled) return;
      arm(idleTimeoutMs, `${label} stream was idle for ${Math.round(idleTimeoutMs / 1000)}s.`);
    },
    touch() {
      if (settled) return;
      arm(idleTimeoutMs, `${label} stream was idle for ${Math.round(idleTimeoutMs / 1000)}s.`);
    },
    clear() {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      signal?.removeEventListener("abort", forwardAbort);
    },
  };
}

/** Upper bound on the raw SSE bytes of one provider response. */
export const MAX_PROVIDER_STREAM_BYTES = 128 * 1024 * 1024;
/** Upper bound on one undelimited SSE event; protects against a stream that never frames. */
export const MAX_SSE_EVENT_BYTES = 16 * 1024 * 1024;

export interface ProviderEventOptions {
  /** Remove a key echoed in an error before exposing the message. */
  secret?: string;
  maxStreamBytes?: number;
  maxEventBytes?: number;
  /** Called when the stream ends with the `[DONE]` sentinel. */
  onDone?: () => void;
}

/** A JSON object, as opposed to an array, null or a primitive. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function streamError(event: Record<string, unknown>, secret?: string): ProviderResponseError {
  const error = isRecord(event.error) ? event.error : event;
  const code = error.code ?? event.code;
  const kind = error.type === "error" || !error.type ? code : error.type;
  const message = error.message ?? event.message ?? event.error;
  const rawStatus = error.status ?? error.status_code ?? event.status ?? event.status_code ?? code;
  const status = (typeof rawStatus === "number" || typeof rawStatus === "string") && /^[45]\d{2}$/.test(String(rawStatus)) ? Number(rawStatus) : undefined;
  const retryable = status !== undefined ? status === 408 || status === 429 || status >= 500
    : [kind, code].some(value => typeof value === "string" &&
      ["overloaded_error", "rate_limit_error", "rate_limit_exceeded", "server_error", "api_error"].includes(value));
  const detail = [kind, message].filter(value => typeof value === "string").join(": ");
  const safe = sanitizeSnippet(redactSecretsInString(detail), secret);
  return new ProviderResponseError(safe ? `Provider stream error: ${safe}` : "Provider reported a streaming error.", status, retryable);
}

/** Yields each event as an untrusted JSON object: callers must check every field they read. */
export async function* readProviderEvents(response: Response, onActivity?: () => void,
  options?: ProviderEventOptions): AsyncGenerator<Record<string, unknown>> {
  const maxStreamBytes = options?.maxStreamBytes ?? MAX_PROVIDER_STREAM_BYTES;
  const maxEventBytes = options?.maxEventBytes ?? MAX_SSE_EVENT_BYTES;
  if (!response.body) throw new ProviderResponseError("Provider returned an empty stream.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const pendingChunks: string[] = [];
  let pendingBodyBytes = 0;
  let tail = "";
  let size = 0;

  const consumeText = (text: string): string[] => {
    const events: string[] = [];
    if (!text) return events;
    // Only scan the 3-char boundary overlap plus newly decoded text so undelimited streams remain O(N).
    const window = tail + text;
    const delimiter = /\r?\n\r?\n/g;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = delimiter.exec(window)) !== null) {
      const slice = window.slice(cursor, match.index);
      const sliceBytes = Buffer.byteLength(slice, "utf8");
      if (pendingBodyBytes + sliceBytes > maxEventBytes) {
        throw new ProviderResponseError("Provider stream event exceeds limit.");
      }
      if (pendingChunks.length) {
        pendingChunks.push(slice);
        events.push(pendingChunks.join(""));
        pendingChunks.length = 0;
        pendingBodyBytes = 0;
      } else {
        events.push(slice);
      }
      cursor = match.index + match[0].length;
    }
    const rest = window.slice(cursor);
    let bodyEnd = Math.max(0, rest.length - 3);
    if (bodyEnd > 0 && bodyEnd < rest.length) {
      const code = rest.charCodeAt(bodyEnd - 1);
      if (code >= 0xd800 && code <= 0xdbff) bodyEnd--;
    }
    if (bodyEnd > 0) {
      const bodyPart = rest.slice(0, bodyEnd);
      pendingChunks.push(bodyPart);
      pendingBodyBytes += Buffer.byteLength(bodyPart, "utf8");
    }
    tail = rest.slice(bodyEnd);
    if (pendingBodyBytes + Buffer.byteLength(tail, "utf8") > maxEventBytes) {
      throw new ProviderResponseError("Provider stream event exceeds limit.");
    }
    return events;
  };

  try {
    for (;;) {
      const { value, done } = await reader.read().catch((error: unknown) => {
        if (isAbortError(error)) throw error;
        throw new ProviderNetworkError("The provider connection ended while reading the response stream.");
      });
      let events: string[] = [];
      if (value && value.byteLength > 0) {
        size += value.byteLength;
        if (size > maxStreamBytes) throw new ProviderResponseError("Provider stream exceeds limit.");
        events = consumeText(decoder.decode(value, { stream: true }));
      }
      let unterminated: string | undefined;
      if (done) {
        const flushed = decoder.decode();
        if (flushed) events.push(...consumeText(flushed));
        if (pendingChunks.length || tail.length) {
          if (pendingBodyBytes + Buffer.byteLength(tail, "utf8") > maxEventBytes) {
            throw new ProviderResponseError("Provider stream event exceeds limit.");
          }
          const finalEvent = pendingChunks.length ? pendingChunks.join("") + tail : tail;
          pendingChunks.length = 0;
          pendingBodyBytes = 0;
          tail = "";
          if (finalEvent.trim()) { unterminated = finalEvent; events.push(finalEvent); }
        }
      }
      for (const event of events) {
        const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        if (data === "[DONE]") {
          options?.onDone?.();
          return;
        }
        let parsed: unknown;
        try { parsed = JSON.parse(data); } catch {
          throw new ProviderResponseError("Provider sent an invalid stream event.", undefined, event === unterminated);
        }
        if (!isRecord(parsed)) throw new ProviderResponseError("Provider sent an invalid stream event.");
        if (parsed.error || parsed.type === "error") throw streamError(parsed, options?.secret);
        // Only real events count as activity. SSE comments/keepalives must not
        // keep a silent stream alive forever.
        onActivity?.();
        yield parsed;
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const TOOL_ARGS_STATUS_INTERVAL_MS = 250;
const TOOL_ARGS_STATUS_BURST_BYTES = 8192;
const TOOL_ARGS_STATUS_BURST_MS = 100;
const TOOL_ARGS_PREFIX_CHARS = 512;
const TOOL_NAME_LIMIT = 80;
const TOOL_TARGET_LIMIT = 120;
const MAX_TRACKED_TOOL_CALLS = 64;
const MAX_SWITCH_BURST = 4;
/** Only file tools expose a target; commands, bodies, headers and MCP arguments never do. */
const TARGET_TOOLS = new Set(["writeFile", "editFile", "readFile", "listFiles"]);
const PATH_FIELD = /"path"\s*:\s*"((?:[^"\\]|\\.)*)"/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

interface ToolCallProgress {
  name: string;
  startedAt: number;
  bytes: number;
  argPrefix: string;
  /** undefined: not looked up yet; "": none available. */
  target?: string;
  lastEmitAt: number;
  lastEmitBytes: number;
  emitted: boolean;
}

function boundChars(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const code = value.charCodeAt(limit - 1);
  return value.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit);
}

export function sanitizeToolName(name: string): string {
  return boundChars(redactSecretsInString(name.replace(CONTROL_CHARS, "").trim()), TOOL_NAME_LIMIT);
}

/** A redacted, bounded path preview from the start of a file tool's streamed JSON arguments. */
export function toolTargetPreview(toolName: string, argPrefix: string): string | undefined {
  if (!TARGET_TOOLS.has(toolName)) return undefined;
  const match = PATH_FIELD.exec(argPrefix.slice(0, TOOL_ARGS_PREFIX_CHARS));
  if (!match) return undefined;
  let value = match[1];
  try {
    const parsed: unknown = JSON.parse(`"${value}"`);
    if (typeof parsed === "string") value = parsed;
  } catch {
    // A partial or invalid escape keeps the raw text; it is still sanitized below.
  }
  const target = boundChars(redactSecretsInString(value.replace(CONTROL_CHARS, "")).trim(), TOOL_TARGET_LIMIT);
  return target || undefined;
}

/**
 * Throttled `tool_args` progress while a tool call's arguments stream, so a
 * large writeFile is not silent. Bytes are counted per chunk; accumulated
 * arguments are never re-measured. Progress never marks output visible, so a
 * stream that drops mid-arguments can still be retried.
 */
export class ToolCallProgressTracker {
  private readonly calls = new Map<number, ToolCallProgress>();
  private lastKey: number | undefined;
  private emittedAny = false;
  private lastAnyEmitAt = 0;
  private switchWindowStart = 0;
  private switchCount = 0;

  constructor(private readonly options: {
    onStatus?: (status: ProviderStatus) => void;
    attempt: number;
    maxAttempts: number;
    now?: () => number;
  }) {}

  /** Record the call's name as known so far and a streamed argument chunk. */
  track(key: number, name: string | undefined, chunk: string | undefined): void {
    const onStatus = this.options.onStatus;
    if (!onStatus) return;
    const now = this.options.now?.() ?? Date.now();
    let entry = this.calls.get(key);
    if (!entry) {
      if (this.calls.size >= MAX_TRACKED_TOOL_CALLS) return;
      entry = { name: "", startedAt: now, bytes: 0, argPrefix: "", lastEmitAt: 0, lastEmitBytes: 0, emitted: false };
      this.calls.set(key, entry);
    }
    if (name && name !== entry.name) {
      entry.name = name;
      entry.target = undefined;
    }
    if (chunk) {
      entry.bytes += Buffer.byteLength(chunk, "utf8");
      if (entry.argPrefix.length < TOOL_ARGS_PREFIX_CHARS) {
        entry.argPrefix += chunk.slice(0, TOOL_ARGS_PREFIX_CHARS - entry.argPrefix.length);
      }
    }
    if (!entry.name || entry.bytes === 0) return;
    if (now - this.switchWindowStart >= TOOL_ARGS_STATUS_INTERVAL_MS) {
      this.switchWindowStart = now;
      this.switchCount = 0;
    }
    const since = now - entry.lastEmitAt;
    const switching = !entry.emitted || this.lastKey !== key;
    const switchDue = !this.emittedAny ||
      (switching && (this.switchCount < MAX_SWITCH_BURST || now - this.lastAnyEmitAt >= TOOL_ARGS_STATUS_INTERVAL_MS));
    const due = switchDue || (entry.emitted && (since >= TOOL_ARGS_STATUS_INTERVAL_MS ||
      (entry.bytes - entry.lastEmitBytes >= TOOL_ARGS_STATUS_BURST_BYTES && since >= TOOL_ARGS_STATUS_BURST_MS)));
    if (!due) return;
    const toolName = sanitizeToolName(entry.name);
    if (!toolName) return;
    if (entry.target === undefined) {
      const target = toolTargetPreview(entry.name, entry.argPrefix);
      if (target) entry.target = target;
      else if (entry.argPrefix.length >= TOOL_ARGS_PREFIX_CHARS || !TARGET_TOOLS.has(entry.name)) entry.target = "";
    }
    if (this.emittedAny && switching && this.switchCount < MAX_SWITCH_BURST) this.switchCount++;
    this.emittedAny = true;
    this.lastAnyEmitAt = now;
    entry.emitted = true;
    entry.lastEmitAt = now;
    entry.lastEmitBytes = entry.bytes;
    this.lastKey = key;
    onStatus({
      phase: "tool_args", attempt: this.options.attempt, maxAttempts: this.options.maxAttempts, toolName,
      ...(entry.target ? { target: entry.target } : {}), bytes: entry.bytes, elapsedMs: now - entry.startedAt,
    });
  }
}
