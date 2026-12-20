const tokenFields = ["promptTokens", "completionTokens", "totalTokens"];

function isTokenCount(value) {
  return Number.isFinite(value) && value >= 0;
}

export function chatTokenUsage(events = [], live, saved) {
  if (saved && !live?.usage) return saved;
  const totals = { reported: { ...saved?.reported }, estimated: { ...saved?.estimated }, legacy: { ...saved?.legacy } };
  function add(group, usage) {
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
  return totals;
}

export function latestModel(events = [], live) {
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

export function responseIdentity({ providerName, providerId, actualModel, requestedModel }) {
  const model = actualModel || (requestedModel && `${requestedModel} (requested)`);
  return [providerName || providerId, model].filter(Boolean).join(" / ");
}

export function savedResponseModels(events = []) {
  const models = new Map();
  let last;
  for (const event of events) {
    if (event.role === "user") last = undefined;
    if (event.role === "assistant") {
      last = event;
      if (event.responseModel) models.set(event, event.responseModel);
    }
    if (event.runUsageDetails || event.runUsage) {
      // Older runs only stored the last response's identity.
      if (last && !models.has(last)) {
        const model = latestModel([event]);
        if (responseIdentity(model)) models.set(last, model);
      }
      last = undefined;
    }
  }
  return models;
}

export function contextUsage(metadata) {
  const { contextWindow: window, contextTokens: tokens, contextTokensSource: source } = metadata ?? {};
  if (!isTokenCount(window) || window === 0 || !isTokenCount(tokens)) return null;
  if (source !== "reported" && source !== "estimated") return null;
  return { window, tokens, source, utilization: tokens / window };
}
