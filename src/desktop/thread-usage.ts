import type { RateLimitSnapshot } from "../llm/usage.js";
import type { RunUsageRecord, ThreadUsageBreakdown } from "../sessions/threads-query.js";
import type { RateLimitRecord } from "../usage/rateLimits.js";

type CreateElement = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string) => HTMLElementTagNameMap[K];
type UsageRow = [label: string, value: string];
type TokenRecord = Pick<RunUsageRecord, "reported" | "estimated" | "legacy" | "cache">;

/** Cost and cache figures of the whole chat or of one run. */
interface UsageExtras {
  cost?: { status: string; currency?: string; amount?: number; unpricedRuns?: number };
  cache?: { readTokens?: number; writeTokens?: number; hitRate?: number; reportedRuns?: number; unreportedRuns?: number };
}

interface UsageUi {
  el: CreateElement;
  usageTable(rows: UsageRow[]): HTMLElement;
  tokenUsageTable(totals: ThreadUsageBreakdown["totals"]): HTMLElement;
  formatDuration(ms: number): string;
}

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 8 });
const count = (value: number | undefined) => Number.isFinite(value) ? number.format(value!) : "Unknown";
const reasons: Partial<Record<string, string>> = {
  "no-price": "No configured price", "no-reported-usage": "Provider usage missing",
  "unpriced-cache-tokens": "Incomplete cache pricing", "mixed-currency": "Mixed currencies",
};

export function renderUsage({ el, usageTable, tokenUsageTable, formatDuration }: UsageUi, data: ThreadUsageBreakdown,
  providers: RateLimitRecord[] | undefined, safe: (value: unknown) => string): DocumentFragment {
  const root = document.createDocumentFragment();
  function section(label: string) {
    const details = el("details");
    details.append(el("summary", label));
    return details;
  }
  function metrics(record: TokenRecord): UsageRow[] {
    const rows: UsageRow[] = [];
    for (const [source, label] of [["reported", "Reported"], ["estimated", "Estimated"], ["legacy", "Legacy"]] as const) {
      const tokens = record[source];
      if (!tokens || !Object.keys(tokens).length) continue;
      for (const [key, name] of [["promptTokens", "input"], ["completionTokens", "output"], ["totalTokens", "total"],
        ["reasoningOutputTokens", "reasoning"], ["cachedInputTokens", "cache read"], ["cacheCreationInputTokens", "cache write"]]) {
        if (key.startsWith("cache")) {
          const field = key === "cachedInputTokens" ? "readTokens" : "writeTokens";
          if (!Number.isFinite(tokens[key]) || Number.isFinite(record.cache?.[field])) continue;
        }
        rows.push([`${label} ${name}`, count(tokens[key])]);
      }
    }
    return rows.length ? rows : [["Tokens", "Unknown"]];
  }
  function extras({ cost, cache }: UsageExtras): UsageRow[] {
    const rows: UsageRow[] = [];
    if (Number.isFinite(cost?.amount) && cost?.currency && ["priced", "partial"].includes(cost.status)) {
      rows.push(["Estimated cost", (cost.status === "partial" ? "At least " : "") + count(cost.amount) + " " + safe(cost.currency)]);
      if (cost.status === "partial" && cost.unpricedRuns) rows.push(["Unpriced runs", count(cost.unpricedRuns)]);
    }
    const beforeCache = rows.length;
    for (const [key, label] of [["readTokens", "Cache read"], ["writeTokens", "Cache write"]] as const) {
      // The aggregate may zero-fill the missing side of a provider report.
      if (Number.isFinite(cache?.[key]) && (cache !== data.cache || data.runs.some(run => Number.isFinite(run.cache?.[key])))) {
        rows.push([label, count(cache![key])]);
      }
    }
    if (cache === data.cache && rows.length > beforeCache && cache?.unreportedRuns) {
      rows.push(["Runs reporting cache", count(cache.reportedRuns) + " / " + count(data.runs.length)]);
    }
    if (Number.isFinite(cache?.hitRate)) rows.push(["Cache hit rate", number.format(cache!.hitRate! * 100) + "%"]);
    return rows;
  }
  function limits(snapshot: RateLimitSnapshot) {
    const rows: UsageRow[] = [["Observed", new Date(snapshot.observedAt).toLocaleString()]];
    for (const bucket of snapshot.buckets) {
      rows.push([safe(bucket.name), `${count(bucket.remaining)} remaining / ${count(bucket.limit)}`]);
      if (bucket.resetAt) rows.push(["Resets", new Date(bucket.resetAt).toLocaleString()]);
    }
    return usageTable(rows);
  }
  root.append(tokenUsageTable(data.totals));
  const totals = extras(data);
  for (const [source, label] of [["reported", "Reported"], ["estimated", "Estimated"], ["legacy", "Legacy"]] as const) {
    const reasoning = data.totals[source]?.reasoningOutputTokens;
    if (Number.isFinite(reasoning)) totals.push([label + " reasoning tokens", count(reasoning)]);
  }
  if (totals.length) root.append(usageTable(totals));
  if (!data.runs.length) root.append(el("p", "No recorded runs yet.", "muted"));
  else {
    const priced = data.runs.some(run => Number.isFinite(run.cost?.amount));
    root.append(el("p", "Includes discarded regenerations." + (priced ? " Cost estimates use configured prices." : ""), "muted"));
    const models = section(`By model · ${data.byModel.length}`);
    for (const model of data.byModel) {
      models.append(el("h3", [model.provider, model.model || "Unknown model", `${model.runs} runs`].filter(Boolean).map(safe).join(" · ")),
        usageTable(metrics(model)));
    }
    root.append(models);
    const runs = section(`Recorded runs · ${data.runs.length}`);
    for (const run of [...data.runs].reverse()) {
      const group = section([new Date(run.timestamp).toLocaleString(), run.runtime, run.actualModel ?? run.model].filter(Boolean).map(safe).join(" · "));
      // Build the detailed breakdown only for runs the reader opens.
      group.addEventListener("toggle", () => {
        const rows = [...metrics(run), ...extras(run)];
        if (run.providerName || run.provider) rows.unshift(["Provider", safe(run.providerName || run.provider)]);
        if (Number.isFinite(run.durationMs)) rows.push(["Duration", formatDuration(run.durationMs!)]);
        if (Number.isFinite(run.turns)) rows.push(["Turns", count(run.turns)]);
        if (run.stopReason) rows.push(["Stop reason", safe(run.stopReason)]);
        if (run.cost?.reasons?.length && priced) {
          rows.push([run.cost.status === "unknown" ? "Cost unknown" : "Pricing gaps", run.cost.reasons.map(key => reasons[key] ?? "Unknown").join(", ")]);
        }
        group.append(usageTable(rows));
        if (run.rateLimits?.buckets?.length) group.append(el("h3", "Rate limits"), limits(run.rateLimits));
      }, { once: true });
      runs.append(group);
    }
    root.append(runs);
  }
  if (data.attribution.length) {
    const attribution = section("Estimated context");
    attribution.append(el("p", "Separate from provider totals. Plugin rows include their members.", "muted"));
    for (const item of data.attribution) {
      attribution.append(el("h3", safe(item.kind) + " · " + safe(item.id)), usageTable([
        ["Calls", count(item.calls)], ["Errors", count(item.errors)], ["Duration", formatDuration(item.durationMs) || "Unknown"],
        ["Schema tokens", count(item.schemaTokens)], ["Instruction tokens", count(item.instructionTokens)], ["Result tokens", count(item.resultTokens)],
      ]));
    }
    root.append(attribution);
  }
  const rates = section("Provider rate limits");
  if (!providers?.length) rates.append(el("p", providers ? "Not reported" : "Unavailable", "muted"));
  for (const provider of providers ?? []) {
    rates.append(el("h3", [provider.providerId, provider.model].filter(Boolean).map(safe).join(" · ")), limits(provider));
  }
  root.append(rates);
  return root;
}
