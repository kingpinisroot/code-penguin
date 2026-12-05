import { describeError, isAbortError, ProviderHttpError, ProviderNetworkError, ProviderResponseError, readResponseBody } from "./errors.js";
import { requestSignal } from "./stream.js";

export async function listModels(fetcher: typeof fetch, endpoint: string, headers: HeadersInit,
  secret?: string, signal?: AbortSignal, paginated = false): Promise<string[]> {
  const url = new URL(endpoint);
  const models = new Set<string>();
  const deadline = requestSignal(15_000, signal);
  for (let page = 0; page < 10; page++) {
    let response: Response;
    try { response = await fetcher(url, { headers, signal: deadline, redirect: "error" }); }
    catch (error) {
      if (isAbortError(error)) throw error;
      throw new ProviderNetworkError(describeError(error, secret));
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderHttpError(response.status, "Model discovery failed.");
    }
    const body = await readResponseBody(response, 2 * 1024 * 1024);
    let data: { data?: Array<{ id?: unknown }>; has_more?: boolean; last_id?: string };
    try { data = JSON.parse(body); }
    catch { throw new ProviderResponseError("The provider returned an invalid model list."); }
    if (!Array.isArray(data?.data)) throw new ProviderResponseError("The provider returned an invalid model list.");
    for (const { id } of data.data.filter((item) => item && typeof item === "object")) {
      if (typeof id === "string" && id.length <= 200 && id.trim() &&
          !/[\x00-\x1f\x7f]/.test(id) && (!secret || !id.includes(secret))) models.add(id.trim());
      if (models.size >= 1000) return [...models];
    }
    if (!paginated || !data.has_more || typeof data.last_id !== "string" || url.searchParams.get("after_id") === data.last_id) break;
    url.searchParams.set("after_id", data.last_id);
  }
  return [...models];
}
