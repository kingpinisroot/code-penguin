import { isAbortError, ProviderNetworkError, ProviderResponseError } from "./errors.js";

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

export async function* readProviderEvents(response: Response, onActivity?: () => void): AsyncGenerator<Record<string, any>> {
  if (!response.body) throw new ProviderResponseError("Provider returned an empty stream.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read().catch((error: unknown) => {
        if (isAbortError(error)) throw error;
        throw new ProviderNetworkError("The provider connection ended while reading the response stream.");
      });
      if (value) {
        size += value.length;
        if (size > 8 * 1024 * 1024) throw new ProviderResponseError("Provider stream exceeds 8 MiB.");
        buffer += value;
      }
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? "";
      if (done && buffer.trim()) events.push(buffer);
      for (const event of events) {
        const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        if (data === "[DONE]") return;
        let parsed;
        try { parsed = JSON.parse(data); } catch {
          throw new ProviderResponseError("Provider sent an invalid stream event.");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new ProviderResponseError("Provider sent an invalid stream event.");
        }
        if (parsed.error || parsed.type === "error") throw new ProviderResponseError("Provider reported a streaming error.");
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
