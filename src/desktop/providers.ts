import { defaultModelFor, MAX_OUTPUT_TOKENS_LIMIT, type EnvLike } from "../llm/provider.js";
import { ConfigError, PROVIDER_ALIASES, createConfiguredProvider, endpointAdapter, endpointProvider, legacyProviderBaseUrl, normalizeProviderEndpoint } from "../llm/registry.js";
import { modelPreference, type ModelCatalog } from "../llm/model-names.js";
import type { ProviderTarget } from "../llm/routing.js";
import { reasoningLevels, type ReasoningOptions } from "../llm/reasoning.js";

export interface ProviderProfile extends ModelCatalog {
  id: string;
  label: string;
  baseUrl: string;
  models: string[];
  hasKey?: boolean;
  /** Optional idle timeout for this endpoint's streams. */
  timeoutMs?: number;
  /** Retains the protocol of a legacy custom endpoint. */
  adapter?: ReturnType<typeof endpointAdapter>;
  /** Only old profiles with an implicit URL inherited environment credentials. */
  legacyProvider?: typeof PROVIDER_ALIASES[number];
}

interface StoredProvider extends Omit<ProviderProfile, "hasKey"> {
  encrypted?: string;
}

interface LegacyProvider extends StoredProvider {
  kind?: string;
  manualModels?: string[];
}

type Selection = { provider?: string; model?: string; fallbacks?: Array<{ provider: string; model: string }> };
type StoredPreferences = { providers?: LegacyProvider[]; defaults?: Selection };

export function cleanProviderSelections(defaults: Selection | undefined, profiles: ProviderProfile[]) {
  if (!defaults) return;
  if (defaults.provider) {
    const selected = profiles.find(({ id }) => id === defaults.provider);
    if (!selected) {
      delete defaults.provider;
      delete defaults.model;
    } else if (!defaults.model || !selected.models.includes(defaults.model)) {
      defaults.model = selected.models[0];
    }
  }
  if (defaults.fallbacks) defaults.fallbacks = defaults.fallbacks.filter(
    ({ provider, model }) => profiles.some(({ id, models }) => id === provider && models.includes(model)));
}

export function migrateProviderPreferences(prefs: StoredPreferences, env: EnvLike = process.env): boolean {
  const before = JSON.stringify([prefs.providers, prefs.defaults]);
  if (prefs.providers) prefs.providers = prefs.providers.flatMap((profile) => {
    const { id, label, baseUrl, models, kind, manualModels, encrypted } = profile;
    if (kind === "mock") return [];
    if (!kind) {
      for (const preference of Object.values(profile.modelPreferences ?? {})) {
        if (preference.reasoning?.control !== "reasoning.effort") continue;
        delete preference.reasoning;
        // A manually declared gateway setting does not establish a reliable replacement mapping.
        if (!preference.discovered?.reasoning) preference.reasoning = { control: "reasoning_effort", levels: [] };
      }
      return [profile];
    }
    const alias = PROVIDER_ALIASES.find((entry) => entry === kind);
    const protocol = alias ?? "openai-compatible";
    let url = "";
    try { url = normalizeProviderEndpoint(baseUrl || (alias && legacyProviderBaseUrl(alias, env)) || ""); }
    catch { /* Leave an invalid legacy endpoint blank so it can be corrected in Settings. */ }
    const adapter = url && endpointAdapter(url) === protocol ? undefined : protocol;
    const savedModels = [...new Set([...(models ?? []), ...(manualModels ?? [])])];
    return [{
      id, label, baseUrl: url, models: savedModels.length ? savedModels : [defaultModelFor(kind)],
      ...(profile.timeoutMs ? { timeoutMs: profile.timeoutMs } : {}),
      ...(encrypted ? { encrypted } : {}),
      ...(adapter ? { adapter } : {}),
      ...(url && !baseUrl && alias ? { legacyProvider: alias } : {}),
    }];
  });
  cleanProviderSelections(prefs.defaults, prefs.providers ?? []);
  return before !== JSON.stringify([prefs.providers, prefs.defaults]);
}

function providerField(value: unknown, limit: number, label: string): string {
  if (typeof value !== "string" || value.length > limit) throw new Error(`${label} is missing or too long.`);
  return value.trim();
}

function modelNames(preferences: ModelCatalog["modelPreferences"] = {}) {
  return Object.values(preferences).flatMap(({ name, discovered }) =>
    [name, discovered?.name].filter((value): value is string => Boolean(value)));
}

export function updateProviderProfile(
  update: Record<string, unknown>, previous: StoredProvider | undefined,
  credentials: { encrypt(key: string): string; decrypt(encrypted: string): string },
): StoredProvider {
  const id = providerField(update.id, 63, "Provider ID");
  if (!/^profile-[a-z0-9-]+$/.test(id)) throw new Error("Invalid provider ID.");
  const label = providerField(update.label, 80, "Provider name");
  if (!label) throw new Error("Enter a provider name.");
  const enteredUrl = providerField(update.baseUrl, 2000, "Base URL");
  const baseUrl = normalizeProviderEndpoint(enteredUrl);
  const models = [...new Set(providerField(update.models, 250_000, "Model IDs")
    .split(/[\n,]+/).map((name) => providerField(name, 200, "Model ID")).filter(Boolean))];
  if (!models.length || models.some((name) => /[\x00-\x1f\x7f]/.test(name))) {
    throw new Error("Enter one or more valid model IDs.");
  }
  const apiKey = providerField(update.key ?? "", 4000, "API key");
  if (/[^\x20-\x7e]/.test(apiKey)) throw new Error("Enter a valid API key.");
  const sameEndpoint = previous?.baseUrl === baseUrl;
  let encrypted = sameEndpoint && update.clearKey !== true ? previous?.encrypted : undefined;
  const modelPreferences = Object.fromEntries(models.flatMap((model) => {
    const saved = modelPreference(previous, model);
    if (!saved) return [];
    return sameEndpoint ? [[model, saved]] : saved.name ? [[model, { name: saved.name }]] : [];
  }));
  const publicFields = [label, baseUrl, ...models, ...modelNames(modelPreferences)];
  const previousFields = new Set(previous ? [previous.label, previous.baseUrl, ...previous.models,
    ...modelNames(previous.modelPreferences)] : []);
  const fieldsToCheck = apiKey ? publicFields : publicFields.filter((field) => !previousFields.has(field));
  const secret = apiKey || (encrypted && fieldsToCheck.length ? credentials.decrypt(encrypted) : undefined);
  if (secret && (enteredUrl.includes(secret) || fieldsToCheck.some((field) => field.includes(secret)))) {
    throw new Error("Keep the API key out of the provider name, base URL, and model IDs.");
  }
  if (apiKey) encrypted = credentials.encrypt(apiKey);
  return {
    id, label, baseUrl, models,
    ...(Object.keys(modelPreferences).length ? { modelPreferences } : {}),
    ...(encrypted ? { encrypted } : {}),
    ...(sameEndpoint && previous.timeoutMs ? { timeoutMs: previous.timeoutMs } : {}),
    ...(sameEndpoint && previous.adapter ? { adapter: previous.adapter } : {}),
    ...(sameEndpoint && previous.legacyProvider && update.clearKey !== true && !apiKey
      ? { legacyProvider: previous.legacyProvider } : {}),
  };
}

export function profileAdapter(profile: ProviderProfile) {
  if (profile.adapter) return profile.adapter;
  try { return endpointAdapter(profile.baseUrl); }
  catch { return "openai-compatible"; }
}

export function desktopReasoningOptions(profile: ProviderProfile | undefined, model: string) {
  const choice = modelPreference(profile, model);
  const advertised = choice?.discovered?.reasoning;
  return advertised && !advertised.levelsUnknown ? advertised : choice?.reasoning ?? advertised;
}

/**
 * Where the effort levels shown in the picker came from. Manual levels are a
 * user declaration, not a provider capability, and the UI must say so.
 */
export function desktopReasoningSource(profile: ProviderProfile | undefined, model: string): "advertised" | "manual" | "heuristic" {
  const choice = modelPreference(profile, model);
  const advertised = choice?.discovered?.reasoning;
  if (advertised && !advertised.levelsUnknown) return "advertised";
  if (choice?.reasoning) return "manual";
  return advertised ? "advertised" : "heuristic";
}

export function updateModelPreferences(profile: ProviderProfile, update: Record<string, unknown>, secret?: string) {
  const model = providerField(update.model, 200, "Model ID");
  if (!profile.models.includes(model)) throw new Error("Choose a saved model.");
  const name = providerField(update.name ?? "", 160, "Display name");
  if (/[\x00-\x1f\x7f]/.test(name) || (secret && name.includes(secret))) throw new Error("Enter a display name without credentials.");
  const preference = modelPreference(profile, model);
  const anthropic = profileAdapter(profile) === "anthropic";
  const mode = update.mode ?? (update.control === "thinking.type" ? "thinking" : update.control ? "manual" : "automatic");
  if (mode !== "automatic" && mode !== "manual" && mode !== "thinking") {
    throw new Error("Choose automatic, manual or thinking toggle configuration.");
  }
  let reasoning: ReasoningOptions | undefined;
  if (mode === "thinking") {
    // A thinking switch (on/off) without graded effort, as DeepSeek-style endpoints expose it.
    if (anthropic || (update.control !== undefined && update.control !== "thinking.type")) {
      throw new Error("Thinking toggle configuration is not available for this provider.");
    }
    reasoning = { control: "thinking.type", levels: reasoningLevels("thinking.type") };
  } else if (mode === "manual") {
    const control = anthropic ? "output_config.effort" : "reasoning_effort";
    if (update.control && update.control !== control) throw new Error("Choose automatic or manual effort configuration.");
    const selected = update.levels;
    const valid = reasoningLevels(control);
    if (!Array.isArray(selected) || selected.some((level) => !valid.includes(level))) throw new Error("Choose supported effort levels.");
    reasoning = { control, levels: valid.filter((level) => selected.includes(level)) };
  }
  let contextWindow = preference?.contextWindow;
  if (update.contextWindow !== undefined) {
    const text = String(update.contextWindow).trim();
    if (text === "") contextWindow = undefined;
    else {
      const value = Number(text);
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Context window must be a positive whole number of tokens.");
      contextWindow = value;
    }
  }
  let maxTokens = preference?.maxTokens;
  if (update.maxTokens !== undefined && update.maxTokens !== null) {
    if (typeof update.maxTokens !== "string" && typeof update.maxTokens !== "number") {
      throw new Error(`Max output tokens must be a whole number between 1 and ${MAX_OUTPUT_TOKENS_LIMIT.toLocaleString("en-US")}.`);
    }
    const text = String(update.maxTokens).trim();
    if (text === "") maxTokens = undefined;
    else {
      const value = /^\d+$/.test(text) ? Number(text) : NaN;
      if (!Number.isSafeInteger(value) || value < 1 || value > MAX_OUTPUT_TOKENS_LIMIT) {
        throw new Error(`Max output tokens must be a whole number between 1 and ${MAX_OUTPUT_TOKENS_LIMIT.toLocaleString("en-US")}.`);
      }
      maxTokens = value;
    }
  }
  const modelPreferences = new Map(Object.entries(profile.modelPreferences ?? {}));
  if (name || reasoning || contextWindow || maxTokens || preference?.discovered) {
    modelPreferences.set(model, {
      ...(name ? { name } : {}), ...(reasoning ? { reasoning } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(preference?.discovered ? { discovered: preference.discovered } : {}),
    });
  } else modelPreferences.delete(model);
  return Object.fromEntries(modelPreferences);
}

export function desktopTarget(profile: ProviderProfile, model = profile.models[0], key?: (id: string) => Promise<string | undefined>): ProviderTarget {
  const adapter = profileAdapter(profile);
  return {
    id: adapter, name: profile.label, profileId: profile.id, model,
    async resolve() {
      const baseUrl = normalizeProviderEndpoint(profile.baseUrl);
      let apiKey: string | undefined;
      try { apiKey = await key?.(profile.id); }
      catch { throw new ConfigError("Unlock the desktop keyring to use the saved API key."); }
      if (!apiKey && profile.hasKey) throw new ConfigError("Could not read the saved API key.");
      const provider = !apiKey && profile.legacyProvider
        ? (await createConfiguredProvider({ provider: profile.legacyProvider, baseUrl, model, timeoutMs: profile.timeoutMs })).provider
        : endpointProvider(baseUrl, model, apiKey, adapter, profile.timeoutMs);
      const chat = provider.chat.bind(provider);
      provider.chat = (request) => {
        const maxTokens = request.maxTokens ?? modelPreference(profile, request.model ?? model)?.maxTokens;
        return chat({
          ...request, reasoningOptions: desktopReasoningOptions(profile, request.model ?? model),
          ...(maxTokens === undefined ? {} : { maxTokens }),
        });
      };
      return { provider, model };
    },
  };
}

export async function refreshProviderModelList(profile: ProviderProfile, key?: (id: string) => Promise<string | undefined>) {
  const { provider } = await desktopTarget(profile, undefined, key).resolve();
  const discovered = await provider.listModelMetadata?.();
  if (!discovered?.length) throw new ConfigError("The provider did not return any model IDs.");
  const models = [...new Set([...profile.models, ...discovered.map(({ id }) => id)])];
  const catalog = new Map(discovered.map(({ id, ...metadata }) => [id, metadata]));
  const modelPreferences = Object.fromEntries(models.flatMap((id) => {
    const saved = modelPreference(profile, id);
    const metadata = catalog.get(id);
    if (!saved?.name && !saved?.reasoning && !saved?.contextWindow && !saved?.maxTokens &&
      !metadata?.name && !metadata?.reasoning && !metadata?.contextWindow) return [];
    return [[id, { name: saved?.name, reasoning: saved?.reasoning,
      ...(saved?.contextWindow ? { contextWindow: saved.contextWindow } : {}),
      ...(saved?.maxTokens ? { maxTokens: saved.maxTokens } : {}),
      ...(metadata?.name || metadata?.reasoning || metadata?.contextWindow ? { discovered: metadata } : {}) }]];
  }));
  return { models, modelPreferences };
}
