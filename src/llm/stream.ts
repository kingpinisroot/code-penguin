import { isAbortError, ProviderNetworkError, ProviderResponseError } from "./errors.js";

export function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function* readProviderEvents(response: Response): AsyncGenerator<Record<string, any>> {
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
        yield parsed;
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
