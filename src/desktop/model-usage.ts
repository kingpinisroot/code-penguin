/// <reference lib="es2023.array" />
import type { RunTiming } from "../core/run-timing.js";

const tokenFields = ["promptTokens", "completionTokens", "totalTokens"] as const;

export type TokenCounts = Partial<Record<typeof tokenFields[number], number>>;

export interface UsageDetails {
  reported?: TokenCounts;
  estimated?: TokenCounts;
}

export interface ChatTokenUsage {
  reported: TokenCounts;
  estimated: TokenCounts;
  /** Counts of older runs, saved without their provenance. */
  legacy: TokenCounts;
  availability: "available" | "unavailable";
}

export interface ResponseIdentity {
  providerId?: string;
  providerName?: string;
  requestedModel?: string;
  actualModel?: string;
}

/** Older sessions saved the source as "[redacted]". */
export type ContextTokensSource = "reported" | "estimated" | "[redacted]";

export interface ContextMetadata {
  contextWindow?: number | null;
  contextTokens?: number | null;
  contextTokensSource?: ContextTokensSource;
}

/** Metadata of one response, live or restored from a saved run. */
export interface ResponseModel extends ResponseIdentity, ContextMetadata {
  providerProfileId?: string;
  modelSource?: "reported" | "requested";
  durationMs?: number;
  runTiming?: RunTiming;
  firstTokenMs?: number;
}

/** The fields of a saved session event that describe its model and usage. */
export interface ModelUsageEvent extends ContextMetadata {
  role?: string;
  responseModel?: ResponseModel;
  runUsage?: TokenCounts;
  runUsageDetails?: UsageDetails;
  provider?: string;
  providerName?: string;
  providerProfileId?: string;
  model?: string;
  actualModel?: string;
  modelSource?: "reported" | "requested";
  runDurationMs?: number;
  runTiming?: RunTiming;
  firstTokenMs?: number;
}

export interface ContextUsage {
  window: number;
  tokens: number;
  source: "reported" | "estimated";
  utilization: number;
}

function isTokenCount(value: unknown): value is number {
  return Number.isFinite(value) && (value as number) >= 0;
}

export function chatTokenUsage(
  events: ModelUsageEvent[] = [],
  live?: { usage?: UsageDetails } | null,
  saved?: ChatTokenUsage | null,
): ChatTokenUsage {
  if (saved && !live?.usage) return saved;
  const totals: Omit<ChatTokenUsage, "availability"> & Partial<ChatTokenUsage> = { reported: { ...saved?.reported }, estimated: { ...saved?.estimated }, legacy: { ...saved?.legacy } };
  function add(group: TokenCounts, usage: TokenCounts | undefined) {
    for (const field of tokenFields) {
      if (isTokenCount(usage?.[field])) group[field] = (group[field] ?? 0) + usage[field];
    }
  }
  for (const event of saved ? [] : events) {
    if (event.runUsageDetails) {
      add(totals.reported, event.runUsageDetails.reported);
      add(totals.estimated, event.runUsageDetails.estimated);
    } else if (event.runUsage) {
      add(totals.legacy, event.runUsage);
    }
  }
  add(totals.reported, live?.usage?.reported);
  add(totals.estimated, live?.usage?.estimated);
  totals.availability = Object.values(totals).some((group) =>
    group && typeof group === "object" && Object.keys(group).length > 0,
  ) ? "available" : "unavailable";
  return totals as ChatTokenUsage;
}

export function latestModel(events: ModelUsageEvent[] = [], live?: ResponseModel | null): ResponseModel | null {
  if (live) return live;
  const last = events.findLast((event) => event.runUsageDetails || event.runUsage);
  if (!last) return null;
  let contextTokensSource = last.contextTokensSource;
  if (contextTokensSource === "[redacted]") {
    // Earlier desktop sessions can recover the source when every turn used the same method.
    const reported = isTokenCount(last.runUsageDetails?.reported?.promptTokens);
    const estimated = isTokenCount(last.runUsageDetails?.estimated?.promptTokens);
    if (reported !== estimated) contextTokensSource = reported ? "reported" : "estimated";
  }
  return {
    providerId: last.provider,
    providerName: last.providerName ?? last.provider,
    ...(last.providerProfileId ? { providerProfileId: last.providerProfileId } : {}),
    requestedModel: last.model,
    actualModel: last.actualModel,
    modelSource: last.modelSource ?? (last.actualModel ? "reported" : "requested"),
    contextWindow: last.contextWindow,
    contextTokens: last.contextTokens,
    contextTokensSource,
    ...(Number.isFinite(last.runDurationMs) ? { durationMs: last.runDurationMs } : {}),
    ...(last.runTiming ? { runTiming: last.runTiming } : {}),
    ...(Number.isFinite(last.firstTokenMs) ? { firstTokenMs: last.firstTokenMs } : {}),
  };
}

export function responseIdentity({ providerName, providerId, actualModel, requestedModel }: ResponseIdentity): string {
  const model = actualModel || (requestedModel && `${requestedModel} (requested)`);
  return [providerName || providerId, model].filter(Boolean).join(" / ");
}

export function savedResponseModels(events: ModelUsageEvent[] = []): Map<ModelUsageEvent, ResponseModel> {
  const models = new Map<ModelUsageEvent, ResponseModel>();
  let last: ModelUsageEvent | undefined;
  for (const event of events) {
    if (event.role === "user") last = undefined;
    if (event.role === "assistant") {
      last = event;
      if (event.responseModel) models.set(event, event.responseModel);
    }
    if (event.runUsageDetails || event.runUsage) {
      // Older runs only stored the last response's identity.
      if (last && !models.has(last)) {
        const model = latestModel([event])!;
        if (responseIdentity(model)) models.set(last, model);
      }
      last = undefined;
    }
  }
  return models;
}

export function contextUsage(metadata?: ContextMetadata | null): ContextUsage | null {
  const { contextWindow: window, contextTokens: tokens, contextTokensSource: source } = metadata ?? {};
  if (!isTokenCount(window) || window === 0 || !isTokenCount(tokens)) return null;
  if (source !== "reported" && source !== "estimated") return null;
  return { window, tokens, source, utilization: tokens / window };
}
