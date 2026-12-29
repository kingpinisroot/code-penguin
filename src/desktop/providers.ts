import { defaultModelFor, MAX_OUTPUT_TOKENS_LIMIT, type EnvLike } from "../llm/provider.js";
import { takesConcurrentRequests } from "../llm/endpoint.js";
import { ConfigError, PROVIDER_ALIASES, createConfiguredProvider, endpointAdapter, endpointProvider, legacyProviderBaseUrl, normalizeProviderEndpoint } from "../llm/registry.js";
import { desktopModelName, modelPreference as catalogPreference, type ModelCatalog } from "../llm/model-names.js";
import { MODEL_CAPABILITIES, type ModelCapabilities, type ModelReasoningOptions } from "../llm/models.js";
import type { ProviderTarget } from "../llm/routing.js";
import { documentedReasoning, isReasoningMode, reasoningCapabilities, reasoningLevels, type ReasoningMode } from "../llm/reasoning.js";
import type { ModelPrice } from "../config/index.js";
import { priceFor } from "../usage/cost.js";
import type { IntegrationReason, IntegrationStatus } from "./integrations.js";
import { RequestError } from "./request.js";

/** User-entered rates per million tokens. Nothing here ever comes from a provider or a built-in table. */
export interface ModelPricing {
  /** Three-letter currency code of every rate in this entry. */
  currency: string;
  input: number;
  output: number;
  /** Without a cache rate, responses that report such cache traffic stay unpriced. */
  cache?: { read?: number; write?: number };
}

type BasePreference = NonNullable<ModelCatalog["modelPreferences"]>[string];

/** Everything saved for one model of a provider profile. */
export interface DesktopModelPreference extends BasePreference {
  /** Owner-configured control, used while the provider reports none. */
  reasoning?: ModelReasoningOptions;
  /** Only `false` is stored; an absent value means enabled. */
  enabled?: boolean;
  pricing?: ModelPricing;
  /** Owner-declared capabilities, used where the provider states none. */
  capabilities?: ModelCapabilities;
  /** Mode used by every chat that has not chosen its own. */
  reasoningDefault?: ReasoningMode;
}

/** Resolved reasoning support of one model, as shown to the user. */
export interface ModelReasoningMetadata {
  /** `null`: not reported and not configured. */
  supported: boolean | null;
  /** The model's saved default; `default` leaves the choice to the provider. */
  default: ReasoningMode;
  modes: ReasoningMode[];
  /** Modes to send for the two positions of an on/off switch. */
  toggle?: { off: ReasoningMode; on: ReasoningMode };
  /** `documented`: from the provider's API documentation. `unknown` includes modes inferred from the model name. */
  source: "discovered" | "documented" | "configured" | "unknown";
}

export interface ProviderProfile extends Omit<ModelCatalog, "modelPreferences"> {
  modelPreferences?: Record<string, DesktopModelPreference>;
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

export interface UtilityModelSelection {
  provider: string;
  model: string;
  autoTitle?: boolean;
  handoffSummary?: boolean;
}

export type Selection = { provider?: string; model?: string; fallbacks?: Array<{ provider: string; model: string }>; utilityModel?: UtilityModelSelection | null };
type StoredPreferences = { providers?: LegacyProvider[]; defaults?: Selection };

const modelPreference = (profile: ProviderProfile | StoredProvider | undefined, model: string): DesktopModelPreference | undefined =>
  catalogPreference(profile, model);

export function modelEnabled(profile: ProviderProfile, model: string): boolean {
  return modelPreference(profile, model)?.enabled !== false;
}

/** A model the user may choose now: saved in a profile and not disabled. */
function offersModel(profiles: readonly ProviderProfile[], provider: string, model: string): boolean {
  return profiles.some((profile) => profile.id === provider && profile.models.includes(model) && modelEnabled(profile, model));
}

/**
 * Preferences as new choices see them: disabled models are left out of every
 * list, default and fallback. `keep` is the model a chat selected earlier; it
 * stays usable in that chat and is listed last, so it never becomes a default.
 */
export function offeredPreferences<T extends { providers?: ProviderProfile[]; defaults?: Selection }>(
  prefs: T, keep?: { provider: string; model: string } | null): T {
  if (!prefs.providers?.some((profile) => profile.models.some((model) => !modelEnabled(profile, model)))) return prefs;
  const providers = prefs.providers.flatMap((profile) => {
    const models = profile.models.filter((model) => modelEnabled(profile, model));
    if (keep?.provider === profile.id && profile.models.includes(keep.model) && !models.includes(keep.model)) models.push(keep.model);
    return models.length ? [{ ...profile, models }] : [];
  });
  const defaults = structuredClone(prefs.defaults);
  cleanProviderSelections(defaults, providers);
  return { ...prefs, providers, defaults };
}

/**
 * State of a selected model that has been disabled since: it keeps working
 * where it is selected, and `fallback` names the model to switch to (the
 * default for new chats, else the provider's first enabled model).
 */
export function disabledModelState(prefs: { providers?: ProviderProfile[]; defaults?: Selection },
  selected: { provider: string; model: string } | null | undefined) {
  const profile = prefs.providers?.find(({ id }) => id === selected?.provider);
  if (!selected || !profile?.models.includes(selected.model) || modelEnabled(profile, selected.model)) return undefined;
  const { providers = [], defaults } = offeredPreferences(prefs);
  const preferred = defaults?.provider && defaults.model ? defaults : undefined;
  const owner = providers.find(({ id }) => id === (preferred?.provider ?? profile.id));
  const model = preferred?.model ?? owner?.models[0];
  return {
    ...MODEL_STATES.disabled, provider: selected.provider, model: selected.model,
    fallback: owner && model ? { provider: owner.id, model, displayName: desktopModelName(owner, model) } : null,
  };
}

/** Model states in the shared integration status vocabulary (integrations.ts). */
const MODEL_STATES = {
  enabled: { enabled: true, status: "active" },
  disabled: { enabled: false, status: "off", reason: "disabled" },
} as const satisfies Record<string, { enabled: boolean; status: IntegrationStatus; reason?: IntegrationReason }>;

/** Point saved defaults and fallbacks only at models that exist and are enabled. */
export function cleanProviderSelections(defaults: Selection | undefined, profiles: ProviderProfile[]) {
  if (!defaults) return;
  if (defaults.provider) {
    const selected = profiles.find(({ id }) => id === defaults.provider);
    const enabled = selected?.models.filter((model) => modelEnabled(selected, model));
    if (!enabled?.length) {
      delete defaults.provider;
      delete defaults.model;
    } else if (!defaults.model || !enabled.includes(defaults.model)) {
      defaults.model = enabled[0];
    }
  }
  if (defaults.fallbacks) defaults.fallbacks = defaults.fallbacks.filter(
    ({ provider, model }) => offersModel(profiles, provider, model));
  if (defaults.utilityModel && !offersModel(profiles, defaults.utilityModel.provider, defaults.utilityModel.model)) {
    delete defaults.utilityModel;
  }
}

export function migrateProviderPreferences(prefs: StoredPreferences, env: EnvLike = process.env): boolean {
  const before = JSON.stringify([prefs.providers, prefs.defaults]);
  if (prefs.providers) prefs.providers = prefs.providers.flatMap((profile) => {
    const { id, label, baseUrl, models, kind, manualModels, encrypted } = profile;
    if (kind === "mock") return [];
    if (!kind) {
      for (const preference of Object.values(profile.modelPreferences ?? {})) {
        dropInvalidFields(preference);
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

/** Rejected model settings input. `field` is the dotted path of the offending input field; the message is safe to show. */
export class ModelSettingsError extends Error {
  constructor(readonly field: string, message: string) { super(message); }
}

/** `field` marks input of a model settings update, see `ModelSettingsError`. */
function providerField(value: unknown, limit: number, label: string, field?: string): string {
  if (typeof value !== "string" || value.length > limit) {
    const message = `${label} is missing or too long.`;
    throw field ? new ModelSettingsError(field, message) : new RequestError(400, message);
  }
  return value.trim();
}

/** Highest accepted rate per million tokens; beyond it an entry is a typing error. */
const MAX_RATE = 1_000_000;

const blank = (value: unknown) => value === undefined || value === null || (typeof value === "string" && !value.trim());

function fieldsOf(value: unknown, field: string, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ModelSettingsError(field, message);
  return value as Record<string, unknown>;
}

/** Validate user-entered prices; blank rates mean "no price", and unknown fields are dropped. */
function parsePricing(value: unknown, currencyDefault = "USD"): ModelPricing | undefined {
  if (blank(value)) return undefined;
  const fields = fieldsOf(value, "pricing", "Enter prices as rates per million tokens.");
  const rate = (entry: unknown, field: string, label: string) => {
    if (blank(entry)) return undefined;
    const number = typeof entry === "number" ? entry
      : typeof entry === "string" && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(entry.trim()) ? Number(entry) : NaN;
    if (!Number.isFinite(number) || number < 0 || number > MAX_RATE) {
      throw new ModelSettingsError(`pricing.${field}`, `The ${label} price must be a number between 0 and ${MAX_RATE.toLocaleString("en-US")} per million tokens.`);
    }
    return number;
  };
  const cache = blank(fields.cache) ? {} : fieldsOf(fields.cache, "pricing.cache", "Enter cache prices as read and write rates.");
  const input = rate(fields.input, "input", "input");
  const output = rate(fields.output, "output", "output");
  const read = rate(cache.read, "cache.read", "cache read");
  const write = rate(cache.write, "cache.write", "cache write");
  if (input === undefined && output === undefined && read === undefined && write === undefined) return undefined;
  if (input === undefined || output === undefined) {
    throw new ModelSettingsError(input === undefined ? "pricing.input" : "pricing.output", "Enter both an input and an output price.");
  }
  const currency = blank(fields.currency) ? currencyDefault : fields.currency;
  if (typeof currency !== "string" || !/^[A-Za-z]{3}$/.test(currency.trim())) {
    throw new ModelSettingsError("pricing.currency", "Enter a three-letter currency code.");
  }
  return {
    currency: currency.trim().toUpperCase(), input, output,
    ...(read === undefined && write === undefined ? {} : {
      cache: { ...(read === undefined ? {} : { read }), ...(write === undefined ? {} : { write }) },
    }),
  };
}

/** Merge declared capabilities; a blank value returns a capability to unknown. */
function parseCapabilities(value: unknown, previous: ModelCapabilities = {}): ModelCapabilities | undefined {
  if (blank(value)) return undefined;
  const fields = fieldsOf(value, "capabilities", "Choose capabilities as yes, no or unknown.");
  const result: ModelCapabilities = {};
  for (const name of MODEL_CAPABILITIES) {
    const next = Object.hasOwn(fields, name) ? fields[name] : previous[name];
    if (blank(next)) continue;
    if (typeof next !== "boolean") throw new ModelSettingsError(`capabilities.${name}`, `The ${name} capability must be true, false or empty.`);
    result[name] = next;
  }
  return Object.keys(result).length ? result : undefined;
}

/** A damaged or hand-edited store must not turn into a wrong price or a hidden model. */
function dropInvalidFields(preference: DesktopModelPreference) {
  const keep = <K extends keyof DesktopModelPreference>(key: K, parse: (value: unknown) => DesktopModelPreference[K] | undefined) => {
    if (!Object.hasOwn(preference, key)) return;
    let value: DesktopModelPreference[K] | undefined;
    try { value = parse(preference[key]); } catch { /* dropped below */ }
    if (value === undefined) delete preference[key];
    else preference[key] = value;
  };
  keep("enabled", (value) => value === false ? false : undefined);
  keep("pricing", (value) => parsePricing(value));
  keep("capabilities", (value) => parseCapabilities(value));
  keep("reasoningDefault", (value) => isReasoningMode(value) && value !== "default" ? value : undefined);
}

function modelNames(preferences: ModelCatalog["modelPreferences"] = {}) {
  return Object.values(preferences).flatMap(({ name, discovered }) =>
    [name, discovered?.name].filter((value): value is string => Boolean(value)));
}

export function providerConnection(update: Record<string, unknown>) {
  const enteredUrl = providerField(update.baseUrl, 2000, "Base URL");
  let baseUrl: string;
  try { baseUrl = normalizeProviderEndpoint(enteredUrl); }
  catch (error) { throw error instanceof Error ? new RequestError(400, error.message) : error; }
  const apiKey = providerField(update.key ?? "", 4000, "API key");
  if (/[^\x20-\x7e]/.test(apiKey)) throw new RequestError(400, "Enter a valid API key.");
  return { enteredUrl, baseUrl, apiKey };
}

export function updateProviderProfile(
  update: Record<string, unknown>, previous: StoredProvider | undefined,
  credentials: { encrypt(key: string): string; decrypt(encrypted: string): string },
): StoredProvider {
  const id = providerField(update.id, 63, "Provider ID");
  if (!/^profile-[a-z0-9-]+$/.test(id)) throw new RequestError(400, "Invalid provider ID.");
  const label = providerField(update.label, 80, "Provider name");
  if (!label) throw new RequestError(400, "Enter a provider name.");
  const { enteredUrl, baseUrl, apiKey } = providerConnection(update);
  const models = [...new Set(providerField(update.models, 250_000, "Model IDs")
    .split(/[\n,]+/).map((name) => providerField(name, 200, "Model ID")).filter(Boolean))];
  // A client that lists only enabled models cannot mean to remove the hidden ones.
  if (previous && update.includeDisabled !== true) {
    models.push(...previous.models.filter((model) => !modelEnabled(previous, model) && !models.includes(model)));
  }
  if (!models.length || models.some((name) => /[\x00-\x1f\x7f]/.test(name))) {
    throw new RequestError(400, "Enter one or more valid model IDs.");
  }
  const sameEndpoint = previous?.baseUrl === baseUrl;
  let encrypted = sameEndpoint && update.clearKey !== true ? previous?.encrypted : undefined;
  const modelPreferences = Object.fromEntries(models.flatMap((model) => {
    const saved = modelPreference(previous, model);
    if (!saved) return [];
    if (sameEndpoint) return [[model, saved]];
    // Another endpoint keeps the user's naming and choice, not limits, prices or capabilities.
    const { name, enabled } = saved;
    return name || enabled === false ? [[model, { ...(name ? { name } : {}), ...(enabled === false ? { enabled } : {}) }]] : [];
  }));
  const publicFields = [label, baseUrl, ...models, ...modelNames(modelPreferences)];
  const previousFields = new Set(previous ? [previous.label, previous.baseUrl, ...previous.models,
    ...modelNames(previous.modelPreferences)] : []);
  const fieldsToCheck = apiKey ? publicFields : publicFields.filter((field) => !previousFields.has(field));
  const secret = apiKey || (encrypted && fieldsToCheck.length ? credentials.decrypt(encrypted) : undefined);
  if (secret && (enteredUrl.includes(secret) || fieldsToCheck.some((field) => field.includes(secret)))) {
    throw new RequestError(400, "Keep the API key out of the provider name, base URL, and model IDs.");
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

/** Reasoning options the provider itself states, in its model list or its API documentation. They win over manual ones. */
function statedReasoning(profile: ProviderProfile | undefined, model: string):
  { options: ModelReasoningOptions; source: "advertised" | "documented" } | undefined {
  const advertised = modelPreference(profile, model)?.discovered?.reasoning;
  const documented = profile && documentedReasoning(profile.baseUrl, model);
  if (!advertised || advertised.levelsUnknown) return documented && { options: documented, source: "documented" };
  // DeepSeek's model list names the effort levels but not that thinking can be switched off.
  const off = advertised.levels.length && documented?.levels.includes("none") && !advertised.levels.includes("none");
  return { options: off ? { ...advertised, levels: ["none", ...advertised.levels] } : advertised, source: "advertised" };
}

export function desktopReasoningOptions(profile: ProviderProfile | undefined, model: string): ModelReasoningOptions | undefined {
  const choice = modelPreference(profile, model);
  return statedReasoning(profile, model)?.options ?? choice?.reasoning ?? choice?.discovered?.reasoning;
}

/**
 * Where the effort levels shown in the picker came from. Manual levels are a
 * user declaration, not a provider capability, and the UI must say so.
 */
export function desktopReasoningSource(profile: ProviderProfile | undefined, model: string): "advertised" | "documented" | "manual" | "heuristic" {
  const choice = modelPreference(profile, model);
  return statedReasoning(profile, model)?.source
    ?? (choice?.reasoning ? "manual" : choice?.discovered?.reasoning ? "advertised" : "heuristic");
}

/** The saved default mode of a model, while the model still supports it. */
export function desktopReasoningDefault(profile: ProviderProfile | undefined, model: string): ReasoningMode | undefined {
  const saved = modelPreference(profile, model)?.reasoningDefault;
  if (!profile || !saved || saved === "default") return undefined;
  return reasoningCapabilities(profileAdapter(profile), model, desktopReasoningOptions(profile, model)).modes.includes(saved) ? saved : undefined;
}

export function desktopReasoningMetadata(profile: ProviderProfile, model: string): ModelReasoningMetadata {
  const options = desktopReasoningOptions(profile, model);
  const { modes, reasoningSupported } = reasoningCapabilities(profileAdapter(profile), model, options);
  const preferred = desktopReasoningDefault(profile, model);
  // With graded effort, "on" is the model's default unless that default is off.
  const on = modes.includes("on") ? "on" : !options?.toggle ? undefined
    : preferred === "none" ? modes.find((mode) => mode !== "default" && mode !== "none") : preferred ?? "default";
  const source = desktopReasoningSource(profile, model);
  return {
    supported: reasoningSupported ?? null, default: preferred ?? "default", modes,
    ...(on && modes.includes("none") ? { toggle: { off: "none" as const, on } } : {}),
    source: source === "advertised" ? "discovered" : source === "documented" ? source : source === "manual" ? "configured" : "unknown",
  };
}

/** Everything a model card or picker shows about one model, with the origin of each value. */
export function desktopModelDetails(profile: ProviderProfile, model: string, configPrices?: Record<string, ModelPrice>) {
  const choice = modelPreference(profile, model);
  const reasoning = desktopReasoningMetadata(profile, model);
  const discovered: ModelCapabilities = { ...choice?.discovered?.capabilities,
    ...(reasoning.supported !== null && (reasoning.source === "discovered" || reasoning.source === "documented")
      ? { reasoning: reasoning.supported } : {}) };
  const declared: ModelCapabilities = { ...choice?.capabilities,
    ...(reasoning.supported !== null && reasoning.source === "configured" ? { reasoning: reasoning.supported } : {}) };
  const capabilities: ModelCapabilities = {};
  const capabilitySources: Partial<Record<keyof ModelCapabilities, "discovered" | "documented" | "configured">> = {};
  for (const name of MODEL_CAPABILITIES) {
    const value = discovered[name] ?? declared[name];
    if (value === undefined) continue;
    capabilities[name] = value;
    capabilitySources[name] = discovered[name] === undefined ? "configured"
      : name === "reasoning" && reasoning.source === "documented" ? "documented" : "discovered";
  }
  const shared = choice?.pricing ? undefined : priceFor(configPrices, profileAdapter(profile), model);
  return {
    id: model, name: desktopModelName(profile, model),
    ...(modelEnabled(profile, model) ? MODEL_STATES.enabled : MODEL_STATES.disabled),
    contextWindow: choice?.discovered?.contextWindow ?? choice?.contextWindow ?? null,
    contextWindowSource: choice?.discovered?.contextWindow ? "discovered" as const : choice?.contextWindow ? "configured" as const : null,
    maxTokens: choice?.maxTokens ?? null,
    pricing: choice?.pricing ?? (shared ? pricingOf(shared) : null),
    /** `model`: saved on this model; `config`: `cost.prices` in the user configuration. Both are entered by the user. */
    pricingSource: choice?.pricing ? "model" as const : shared ? "config" as const : null,
    capabilities, capabilitySources, reasoning,
  };
}

function pricingOf(price: ModelPrice): ModelPricing {
  const { cachedInputPerMillion: read, cacheWritePerMillion: write } = price;
  return { currency: price.currency, input: price.inputPerMillion, output: price.outputPerMillion,
    ...(read === undefined && write === undefined ? {} : {
      cache: { ...(read === undefined ? {} : { read }), ...(write === undefined ? {} : { write }) },
    }) };
}

/** The price saved on one model of a profile, in the form cost estimates use. */
export function desktopModelPrice(profile: ProviderProfile | undefined, model: string | undefined): ModelPrice | undefined {
  const pricing = model === undefined ? undefined : modelPreference(profile, model)?.pricing;
  return pricing && { currency: pricing.currency, inputPerMillion: pricing.input, outputPerMillion: pricing.output,
    // Explicit `undefined` also replaces a cache rate of the same entry in `cost.prices`.
    cachedInputPerMillion: pricing.cache?.read, cacheWritePerMillion: pricing.cache?.write };
}

/**
 * Model prices as `cost.prices` entries for a run that may use `profiles`.
 * The agent loop knows a provider only by its adapter, so a model that two of
 * the profiles list at different prices is left out rather than mispriced.
 */
export function desktopPrices(profiles: readonly ProviderProfile[]): Record<string, ModelPrice> {
  const prices = new Map<string, ModelPrice | undefined>();
  for (const profile of new Set(profiles)) for (const model of profile.models) {
    const key = `${profileAdapter(profile)}/${model}`;
    const price = desktopModelPrice(profile, model);
    const same = !prices.has(key) || JSON.stringify(prices.get(key)) === JSON.stringify(price);
    prices.set(key, same ? price : undefined);
  }
  return Object.fromEntries([...prices].filter((entry): entry is [string, ModelPrice] => entry[1] !== undefined));
}

/**
 * Translate a `reasoning` object (the shape of `ModelReasoningMetadata`) to the
 * mode/levels fields. Where the provider reports the modes (`reported`) those
 * win over any configuration, so only the default is taken.
 */
function reasoningFields(value: unknown, reported: boolean): Record<string, unknown> {
  if (value === null) return { mode: "automatic", default: null };
  const { supported, modes, toggle, ...rest } = fieldsOf(value, "reasoning", "Choose a reasoning configuration.");
  const fields = Object.hasOwn(rest, "default") ? { default: rest.default } : {};
  if (reported || (supported === undefined && modes === undefined && toggle === undefined)) return fields;
  if (blank(supported) && blank(modes) && blank(toggle)) return { ...fields, mode: "automatic" };
  if (!blank(supported) && typeof supported !== "boolean") {
    throw new ModelSettingsError("reasoning.supported", "Reasoning support must be true, false or empty.");
  }
  if (supported === false) return { ...fields, mode: "unsupported" };
  if (!blank(modes) && (!Array.isArray(modes) || !modes.every(isReasoningMode))) {
    throw new ModelSettingsError("reasoning.modes", "Choose supported effort levels.");
  }
  const levels = ((blank(modes) ? [] : modes) as ReasoningMode[]).filter((mode) => mode !== "default" && mode !== "on");
  const graded = levels.some((level) => level !== "none");
  const switched = Boolean(toggle) || (Array.isArray(modes) && modes.includes("on"));
  return switched && !graded ? { ...fields, mode: "thinking" } : { ...fields, mode: "manual", levels, toggle: switched, supported };
}

/** Update fields that mark a partial update: everything the client leaves out stays as saved. */
const PARTIAL_FIELDS = ["enabled", "pricing", "capabilities", "reasoning"] as const;

/**
 * Apply one model settings update. The settings form sends name and reasoning
 * mode together, so without them they are cleared; an update with `partial:
 * true` or one of the fields above changes only what it names.
 */
export function updateModelPreferences(profile: ProviderProfile, input: Record<string, unknown>, secret?: string) {
  const model = providerField(input.model, 200, "Model ID", "model");
  if (!profile.models.includes(model)) throw new ModelSettingsError("model", "Choose a saved model.");
  const preference = modelPreference(profile, model);
  const partial = input.partial === true || PARTIAL_FIELDS.some((field) => Object.hasOwn(input, field));
  const configured = input.reasoning === undefined ? undefined
    : reasoningFields(input.reasoning, Boolean(statedReasoning(profile, model)));
  const update: Record<string, unknown> = { ...input, ...(configured?.mode ? { control: undefined } : {}), ...configured };
  const name = providerField(update.name ?? (partial ? preference?.name : undefined) ?? "", 160, "Display name", "name");
  if (/[\x00-\x1f\x7f]/.test(name) || (secret && name.includes(secret))) {
    throw new ModelSettingsError("name", "Enter a display name without credentials.");
  }
  const anthropic = profileAdapter(profile) === "anthropic";
  // Errors name the field the client sent: one of the `reasoning` object, or its flat form counterpart.
  const sent = (flat: string, nested: string) => configured?.mode ? `reasoning.${nested}` : flat;
  const mode = update.mode ?? (update.control === "thinking.type" ? "thinking" : update.control ? "manual" : "automatic");
  if (mode !== "automatic" && mode !== "manual" && mode !== "thinking" && mode !== "unsupported") {
    throw new ModelSettingsError("mode", "Choose automatic, manual or thinking toggle configuration.");
  }
  let reasoning: ModelReasoningOptions | undefined;
  if (partial && update.mode === undefined && update.control === undefined) {
    reasoning = preference?.reasoning;
  } else if (mode === "unsupported") {
    reasoning = { control: anthropic ? "output_config.effort" : "reasoning_effort", levels: [], reasoningSupported: false };
  } else if (mode === "thinking") {
    // A thinking switch (on/off) without graded effort, as DeepSeek-style endpoints expose it.
    if (anthropic || (update.control !== undefined && update.control !== "thinking.type")) {
      throw new ModelSettingsError(sent(update.mode === undefined || !anthropic ? "control" : "mode", "toggle"),
        "Thinking toggle configuration is not available for this provider.");
    }
    reasoning = { control: "thinking.type", levels: reasoningLevels("thinking.type") };
  } else if (mode === "manual") {
    const control = anthropic ? "output_config.effort" : "reasoning_effort";
    if (update.control && update.control !== control) {
      throw new ModelSettingsError("control", "Choose automatic or manual effort configuration.");
    }
    const selected = update.levels;
    const valid = reasoningLevels(control);
    if (!Array.isArray(selected) || selected.some((level) => !valid.includes(level))) {
      throw new ModelSettingsError(sent("levels", "modes"), "Choose supported effort levels.");
    }
    const levels = valid.filter((level) => selected.includes(level));
    if (update.toggle === true && levels.some((level) => level !== "none")) {
      if (anthropic) {
        throw new ModelSettingsError(sent("toggle", "toggle"), "Thinking toggle configuration is not available for this provider.");
      }
      reasoning = { control, levels: valid.filter((level) => level === "none" || levels.includes(level)), toggle: true };
    } else reasoning = { control, levels, ...(update.supported === true && !levels.length ? { reasoningSupported: true } : {}) };
  }
  let contextWindow = preference?.contextWindow;
  if (update.contextWindow !== undefined) {
    const text = String(update.contextWindow).trim();
    if (text === "") contextWindow = undefined;
    else {
      const value = Number(text);
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new ModelSettingsError("contextWindow", "Context window must be a positive whole number of tokens.");
      }
      contextWindow = value;
    }
  }
  let maxTokens = preference?.maxTokens;
  if (update.maxTokens !== undefined && update.maxTokens !== null) {
    if (typeof update.maxTokens !== "string" && typeof update.maxTokens !== "number") {
      throw new ModelSettingsError("maxTokens", `Max output tokens must be a whole number between 1 and ${MAX_OUTPUT_TOKENS_LIMIT.toLocaleString("en-US")}.`);
    }
    const text = String(update.maxTokens).trim();
    if (text === "") maxTokens = undefined;
    else {
      const value = /^\d+$/.test(text) ? Number(text) : NaN;
      if (!Number.isSafeInteger(value) || value < 1 || value > MAX_OUTPUT_TOKENS_LIMIT) {
        throw new ModelSettingsError("maxTokens", `Max output tokens must be a whole number between 1 and ${MAX_OUTPUT_TOKENS_LIMIT.toLocaleString("en-US")}.`);
      }
      maxTokens = value;
    }
  }
  if (update.enabled !== undefined && typeof update.enabled !== "boolean") {
    throw new ModelSettingsError("enabled", "Choose whether the model is enabled.");
  }
  const enabled = update.enabled ?? preference?.enabled;
  const pricing = update.pricing === undefined ? preference?.pricing : parsePricing(update.pricing, preference?.pricing?.currency);
  const capabilities = update.capabilities === undefined ? preference?.capabilities
    : parseCapabilities(update.capabilities, preference?.capabilities);
  const next: DesktopModelPreference = {
    ...(name ? { name } : {}), ...(reasoning ? { reasoning } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(enabled === false ? { enabled } : {}),
    ...(pricing ? { pricing } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(preference?.discovered ? { discovered: preference.discovered } : {}),
  };
  const modelPreferences = new Map(Object.entries(profile.modelPreferences ?? {}));
  // The default is checked against the modes this update leaves the model with.
  const updated = { ...profile, modelPreferences: Object.fromEntries(modelPreferences.set(model, next)) };
  const requestedDefault = configured && Object.hasOwn(configured, "default") ? configured.default : undefined;
  if (requestedDefault === undefined) {
    next.reasoningDefault = preference?.reasoningDefault;
  } else if (!blank(requestedDefault) && requestedDefault !== "default") {
    if (!isReasoningMode(requestedDefault)) throw new ModelSettingsError("reasoning.default", "Choose a supported default reasoning mode.");
    next.reasoningDefault = requestedDefault;
    if (!desktopReasoningDefault(updated, model)) {
      throw new ModelSettingsError("reasoning.default", "Choose a default reasoning mode this model supports.");
    }
  }
  if (next.reasoningDefault === undefined || !desktopReasoningDefault(updated, model)) delete next.reasoningDefault;
  if (!Object.keys(next).length) modelPreferences.delete(model);
  return Object.fromEntries(modelPreferences);
}

export function desktopTarget(profile: ProviderProfile, model = profile.models[0], key?: (id: string) => Promise<string | undefined>): ProviderTarget {
  const adapter = profileAdapter(profile);
  return {
    id: adapter, name: profile.label, profileId: profile.id, model,
    concurrentRequests: takesConcurrentRequests(profile.legacyProvider ?? adapter, profile.baseUrl),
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
        const requested = request.model ?? model;
        const maxTokens = request.maxTokens ?? modelPreference(profile, requested)?.maxTokens;
        // `default` means the model's own default; an explicit choice of the chat always wins.
        const reasoning = request.reasoning && request.reasoning !== "default" ? request.reasoning
          : desktopReasoningDefault(profile, requested) ?? request.reasoning;
        const options = desktopReasoningOptions(profile, requested);
        return chat({
          ...request, ...(reasoning ? { reasoning } : {}),
          // Beside graded effort, "off" is the separate thinking switch.
          reasoningOptions: options?.toggle && reasoning === "none" ? { control: "thinking.type", levels: ["none", "on"] } : options,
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
    // Everything the owner set survives; only what the provider reports is replaced.
    const { discovered: _previous, ...owned } = saved ?? {};
    const reported = metadata && Object.values(metadata).some(Boolean);
    if (!reported && !Object.values(owned).some((value) => value !== undefined)) return [];
    return [[id, { name: undefined, reasoning: undefined, ...owned, ...(reported ? { discovered: metadata } : {}) }]];
  }));
  return { models, modelPreferences };
}
