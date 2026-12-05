import { setTimeout as delay } from "node:timers/promises";
import { ProviderHttpError, ProviderNetworkError, ProviderResponseError } from "./errors.js";
import { ConfigError, type LlmProvider, type ProviderRoute } from "./provider.js";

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

export async function retryProviderRequest<T>(run: (markVisible: () => void) => Promise<T>,
  retries: number, backoffMs: number, signal?: AbortSignal): Promise<T> {
  let visible = false;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await run(() => { visible = true; }); }
    catch (error) {
      const retryable = error instanceof ProviderNetworkError ||
        (error instanceof ProviderHttpError && [408, 429, 500, 502, 503, 504, 529].includes(error.status));
      if (visible || signal?.aborted || !retryable) throw error;
      if (attempt >= retries) {
        if (error instanceof ProviderNetworkError && attempt) {
          throw new ProviderNetworkError(`${error.message}; gave up after ${attempt + 1} attempts`);
        }
        throw error;
      }
      if (backoffMs > 0) await delay(backoffMs * (attempt + 1), undefined, { signal });
    }
  }
}
