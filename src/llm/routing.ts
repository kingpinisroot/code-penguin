import { setTimeout as delay } from "node:timers/promises";
import { ProviderHttpError, ProviderNetworkError, ProviderResponseError } from "./errors.js";
import { ConfigError, type LlmProvider, type ProviderRoute, type ProviderStatus } from "./provider.js";

export interface ProviderTarget {
  id: string;
  name?: string;
  profileId?: string;
  model?: string;
  resolve(): Promise<{ provider: LlmProvider; model: string }>;
}

function canSwitch(error: unknown): boolean {
  return error instanceof ConfigError || error instanceof ProviderNetworkError ||
    error instanceof ProviderResponseError ||
    (error instanceof Error && error.name === "TimeoutError") ||
    (error instanceof ProviderHttpError &&
      ([401, 403, 404, 408, 429].includes(error.status) || error.status >= 500));
}

export function routeProviders(primary: ProviderTarget, fallbacks: ProviderTarget[]): LlmProvider {
  const targets = [primary, ...fallbacks];
  const resolved = new Map<ProviderTarget, Awaited<ReturnType<ProviderTarget["resolve"]>>>();
  let active = primary;
  return {
    id: primary.id,
    async chat(request) {
      const candidates = [active, ...targets.filter((target) => target !== active)];
      for (const [index, target] of candidates.entries()) {
        request.signal?.throwIfAborted();
        let visible = false;
        try {
          let setup = resolved.get(target);
          if (!setup) {
            setup = await target.resolve();
            resolved.set(target, setup);
          }
          request.signal?.throwIfAborted();
          const model = (target === primary ? request.model : target.model) || setup.model;
          const response = await setup.provider.chat({
            ...request, model,
            onDelta: request.onDelta && ((text) => { if (text) visible = true; request.onDelta!(text); }),
            onReasoning: request.onReasoning && ((text) => { if (text) visible = true; request.onReasoning!(text); }),
            onReasoningDelta: request.onReasoningDelta && ((delta) => { if (delta) visible = true; request.onReasoningDelta!(delta); }),
          });
          request.signal?.throwIfAborted();
          active = target;
          const route: ProviderRoute = { id: setup.provider.id, name: target.name, profileId: target.profileId, model };
          return { ...response, route };
        } catch (error) {
          if (request.signal?.aborted || visible || index === candidates.length - 1 || !canSwitch(error)) throw error;
        }
      }
      throw new Error("No provider route is configured.");
    },
  };
}

const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 529]);
const MAX_BACKOFF_MS = 8_000;

function isRetryable(error: unknown): boolean {
  if (error instanceof ProviderNetworkError) return true;
  if (error instanceof ProviderHttpError) return RETRYABLE_HTTP_STATUS.has(error.status);
  if (error instanceof ProviderResponseError) return error.retryable;
  // A timeout is only safe to retry before any output was shown; the caller
  // enforces that with the visibility flag.
  return error instanceof Error && error.name === "TimeoutError";
}

function retryDelay(attempt: number, backoffMs: number, error: unknown): number {
  const requested = error instanceof ProviderHttpError ? error.retryAfterMs : undefined;
  if (requested !== undefined) return Math.max(0, Math.min(requested, 60_000));
  const base = Math.min(MAX_BACKOFF_MS, backoffMs * 2 ** attempt);
  // Jitter avoids synchronized retries across concurrent runs.
  return base + (base > 0 ? Math.floor(Math.random() * Math.min(250, base / 2 + 1)) : 0);
}

/**
 * Retry a provider request only before any text or reasoning reached the user.
 * Tool calls run after a complete response, so retrying the HTTP request itself
 * cannot duplicate tool effects.
 */
export async function retryProviderRequest<T>(run: (markVisible: () => void, attempt: number, maxAttempts: number) => Promise<T>,
  retries: number, backoffMs: number, signal?: AbortSignal,
  sleep: (ms: number) => Promise<void> = (ms) => delay(ms, undefined, { signal }).then(() => undefined),
  onStatus?: (status: ProviderStatus) => void,
): Promise<T> {
  let visible = false;
  const maxAttempts = retries + 1;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    onStatus?.({ phase: "request", attempt: attempt + 1, maxAttempts });
    try { return await run(() => { visible = true; }, attempt + 1, maxAttempts); }
    catch (error) {
      if (visible || signal?.aborted || !isRetryable(error)) throw error;
      if (attempt >= retries) {
        if (attempt && error instanceof Error && error.name === "TimeoutError") {
          // DOMException messages are read-only; report the retry budget in a
          // regular error so the user can see it.
          throw new ProviderNetworkError(`${error.message}; gave up after ${attempt + 1} attempts`);
        }
        if (attempt && error instanceof Error) {
          try { error.message = `${error.message}; gave up after ${attempt + 1} attempts`; }
          catch { /* Some host errors expose a read-only message. */ }
        }
        throw error;
      }
      const wait = retryDelay(attempt, backoffMs, error);
      onStatus?.({ phase: "retry", attempt: attempt + 1, maxAttempts, delayMs: wait,
        message: error instanceof Error ? error.message : String(error) });
      if (wait > 0) await sleep(wait);
    }
  }
}
