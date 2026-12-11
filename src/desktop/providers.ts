import { defaultModelFor, type EnvLike } from "../llm/provider.js";
import { ConfigError, PROVIDER_ALIASES, createConfiguredProvider, endpointAdapter, endpointProvider, legacyProviderBaseUrl, normalizeProviderEndpoint } from "../llm/registry.js";
import type { ProviderTarget } from "../llm/routing.js";

export interface ProviderProfile {
  id: string;
  label: string;
  baseUrl: string;
  models: string[];
  hasKey?: boolean;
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
    if (!kind) return [profile];
    const alias = PROVIDER_ALIASES.find((entry) => entry === kind);
    const protocol = alias ?? "openai-compatible";
    let url = "";
    try { url = normalizeProviderEndpoint(baseUrl || (alias && legacyProviderBaseUrl(alias, env)) || ""); }
    catch { /* Leave an invalid legacy endpoint blank so it can be corrected in Settings. */ }
    const adapter = url && endpointAdapter(url) === protocol ? undefined : protocol;
    const savedModels = [...new Set([...(models ?? []), ...(manualModels ?? [])])];
    return [{
      id, label, baseUrl: url, models: savedModels.length ? savedModels : [defaultModelFor(kind)],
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
  const publicFields = [label, baseUrl, ...models];
  const previousFields = new Set(previous ? [previous.label, previous.baseUrl, ...previous.models] : []);
  const fieldsToCheck = apiKey ? publicFields : publicFields.filter((field) => !previousFields.has(field));
  const secret = apiKey || (encrypted && fieldsToCheck.length ? credentials.decrypt(encrypted) : undefined);
  if (secret && (enteredUrl.includes(secret) || fieldsToCheck.some((field) => field.includes(secret)))) {
    throw new Error("Keep the API key out of the provider name, base URL, and model IDs.");
  }
  if (apiKey) encrypted = credentials.encrypt(apiKey);
  return {
    id, label, baseUrl, models,
    ...(encrypted ? { encrypted } : {}),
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
      if (!apiKey && profile.legacyProvider) {
        return createConfiguredProvider({ provider: profile.legacyProvider, baseUrl, model });
      }
      return { provider: endpointProvider(baseUrl, model, apiKey, adapter), model };
    },
  };
}

export async function refreshProviderModelList(profile: ProviderProfile, key?: (id: string) => Promise<string | undefined>) {
  const { provider } = await desktopTarget(profile, undefined, key).resolve();
  const discovered = await provider.listModels?.();
  if (!discovered?.length) throw new ConfigError("The provider did not return any model IDs.");
  return [...new Set([...profile.models, ...discovered])];
}
