// PENGUIN: cost estimates from user-configured prices and provider-reported tokens.
// A cost is computed only when (a) the user configured a price for the model
// and (b) the provider reported the token counts that price applies to.
// Estimated token counts are never priced, and cached tokens are never priced
// at the regular input rate: without a cache price the result is "unknown".

import type { ModelPrice } from "../config/index.js";
import type { ProviderCacheUsage } from "../llm/usage.js";

export type CostStatus = "priced" | "partial" | "unknown";
export type CostUnknownReason = "no-price" | "no-reported-usage" | "unpriced-cache-tokens" | "mixed-currency";

export interface CostEstimate {
  status: CostStatus;
  currency?: string;
  /** Sum of priced responses. For "partial", responses listed in `unpriced` are excluded. */
  amount?: number;
  pricedResponses: number;
  unpricedResponses: number;
  reasons: CostUnknownReason[];
  /** Always "user-config": prices never come from a built-in table. */
  priceSource: "user-config";
}

export interface ResponseTokens {
  promptTokens?: number;
  completionTokens?: number;
  cache?: ProviderCacheUsage;
}

export function priceFor(prices: Record<string, ModelPrice> | undefined, providerId: string | undefined, model: string | undefined): ModelPrice | undefined {
  if (!prices || !model) return undefined;
  const scoped = providerId ? prices[`${providerId}/${model}`] : undefined;
  return scoped ?? (Object.hasOwn(prices, model) ? prices[model] : undefined);
}

export function responseCost(tokens: ResponseTokens, price: ModelPrice | undefined):
  { amount: number; currency: string } | { reason: CostUnknownReason } {
  if (!price) return { reason: "no-price" };
  if (tokens.promptTokens === undefined || tokens.completionTokens === undefined) return { reason: "no-reported-usage" };
  const read = tokens.cache?.readTokens ?? 0;
  const write = tokens.cache?.writeTokens ?? 0;
  if ((read > 0 && price.cachedInputPerMillion === undefined) || (write > 0 && price.cacheWritePerMillion === undefined)) {
    return { reason: "unpriced-cache-tokens" };
  }
  // OpenAI-style prompt counts include cache traffic; Anthropic-style counts exclude it.
  const uncached = tokens.cache?.promptIncludesCache ? Math.max(0, tokens.promptTokens - read - write) : tokens.promptTokens;
  const amount = (uncached * price.inputPerMillion + tokens.completionTokens * price.outputPerMillion +
    read * (price.cachedInputPerMillion ?? 0) + write * (price.cacheWritePerMillion ?? 0)) / 1_000_000;
  return { amount, currency: price.currency };
}

export class CostAccumulator {
  private amount = 0;
  private currency: string | undefined;
  private priced = 0;
  private unpriced = 0;
  private readonly reasons = new Set<CostUnknownReason>();

  add(tokens: ResponseTokens, price: ModelPrice | undefined): void {
    const result = responseCost(tokens, price);
    if ("reason" in result) { this.unpriced++; this.reasons.add(result.reason); return; }
    if (this.currency && this.currency !== result.currency) { this.unpriced++; this.reasons.add("mixed-currency"); return; }
    this.currency = result.currency;
    this.amount += result.amount;
    this.priced++;
  }

  snapshot(): CostEstimate {
    const status: CostStatus = this.priced && !this.unpriced ? "priced" : this.priced ? "partial" : "unknown";
    return {
      status, pricedResponses: this.priced, unpricedResponses: this.unpriced, reasons: [...this.reasons].sort(), priceSource: "user-config",
      ...(this.priced ? { currency: this.currency, amount: Math.round(this.amount * 1e8) / 1e8 } : {}),
    };
  }
}
