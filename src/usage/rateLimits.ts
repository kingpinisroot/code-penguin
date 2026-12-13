// PENGUIN: last observed account rate limits per provider route (in memory).
// Only header values a provider actually sent are kept; nothing is inferred.

import type { RateLimitSnapshot } from "../llm/usage.js";

export interface RateLimitRecord extends RateLimitSnapshot {
  providerId: string;
  providerProfileId?: string;
  model?: string;
}

export class RateLimitRegistry {
  private readonly records = new Map<string, RateLimitRecord>();

  record(route: { providerId: string; providerProfileId?: string; model?: string }, snapshot: RateLimitSnapshot | undefined): void {
    if (!snapshot?.buckets?.length) return;
    const key = `${route.providerId}\0${route.providerProfileId ?? ""}`;
    this.records.set(key, { ...snapshot, providerId: route.providerId,
      ...(route.providerProfileId ? { providerProfileId: route.providerProfileId } : {}), ...(route.model ? { model: route.model } : {}) });
  }

  list(): RateLimitRecord[] {
    return [...this.records.values()].sort((a, b) => b.observedAt.localeCompare(a.observedAt));
  }

  clear(): void { this.records.clear(); }
}

export const rateLimitRegistry = new RateLimitRegistry();
