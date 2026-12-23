import type { ReasoningControl, ReasoningLevel, ReasoningMode } from "../llm/reasoning.js";
import type { DesktopModelPreference, desktopModelDetails, ModelPricing, ModelReasoningMetadata } from "./providers.js";
import type { ButtonFn, DomQuery, ElFn, FieldFn, IconFn, ModalFn, ProviderProfile, RequestFn, StatePanelFn } from "./renderer-types.js";
import type { Notice } from "./workbench-file-actions.js";

// The data behind the model settings: the contracts of the page, the resolved values, price and
// link of each model, and every change to one with its save status.

type ModelDetails = ReturnType<typeof desktopModelDetails>;
type ValueSource = ModelReasoningMetadata["source"];
/** One rate of a price. `read` and `write` are the cache rates. */
export type PriceKey = "input" | "output" | "read" | "write";

/** One model with everything a card, table row or the inspector shows. */
export interface ModelItem extends Pick<ModelDetails, "id" | "name" | "enabled" | "contextWindow" | "contextWindowSource" | "maxTokens" |
  "pricing" | "pricingSource" | "capabilities" | "capabilitySources" | "reasoning"> {
  profile: ProviderProfile;
}

/** How the preferences name a model: by provider ID and model ID. */
export interface ModelTarget { provider: string; model: string }
interface SavedDefaults extends Partial<ModelTarget> {
  maxTurns?: string | number;
  autoContinue?: string | number;
  fallbacks?: ModelTarget[];
}
interface BootPayload {
  native: boolean;
  preferences: { providers?: ProviderProfile[]; defaults?: SavedDefaults };
  defaults: { autoContinue?: string | number };
}

/** Answer to a saved preference. Removing or disabling a model can change the default and the fallbacks. */
interface SaveResult {
  activeRuns?: number;
  selectionChanges?: { default?: { to: ModelTarget | null }; removedFallbacks?: ModelTarget[] };
}

/** The status line of a provider: what its last refresh or connection test reported. */
export interface ProviderStatus { state: string; text: string }
export interface ConnectionTest extends ProviderStatus { models?: Array<string | { id?: unknown } | null> }

/** The open chat and the composer controls that change it. */
export interface CurrentChat {
  title: string;
  provider: string;
  model: string;
  data: { modes: ReasoningMode[]; effective?: string; modelDefault?: string; reasoningSupported?: boolean } | null;
  mode: string;
  busy: boolean;
  setReasoning: (mode: string) => void;
  setModel: (provider: string, model: string) => void;
  open: () => void;
}

export interface SettingsUi {
  setState: (id: string, value: string, retry?: () => void) => void;
  action: (text: string, symbol: string, run: () => void) => HTMLButtonElement;
  openPopover: (owner: HTMLElement, title: string, children: Node[]) => void;
  linkActions: (id: string) => HTMLButtonElement[];
  manual: (id: string, form: { read: () => string; restore: () => void; save: () => Promise<void> }) =>
    { sync: () => void; rebase: () => void; dirty: () => boolean };
  danger: (title: string, description: string, confirm: string, run: () => Promise<string>) => { row: HTMLElement; start: HTMLButtonElement };
  locked: (id: string) => boolean;
}

export interface ModelAtelierDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  icon: IconFn;
  state: { boot: BootPayload | null; operation: boolean };
  ui: SettingsUi;
  request: RequestFn;
  save: (update: { kind: string } & Record<string, unknown>) => Promise<SaveResult | undefined>;
  saveDefaults: (values: ModelTarget & { maxTurns: string | number; autoContinue: string }) => Promise<void>;
  notice: Notice;
  savedNotice: (message: string, result: SaveResult | undefined) => void;
  modal: ModalFn;
  field: FieldFn;
  editorButton: ButtonFn;
  profiles: () => ProviderProfile[];
  modelPreference: (profile: ProviderProfile, model: string) => DesktopModelPreference | undefined;
  desktopModelName: (profile: ProviderProfile, model: string) => string;
  formatModelName: (id: string) => string;
  formatTokens: Intl.NumberFormat;
  effortLabel: (mode: string) => string;
  reasoningLevels: (control: ReasoningControl) => ReasoningLevel[];
  providerDialog: (profile: ProviderProfile | undefined, options?: { testOnSave?: boolean }) => void;
  modelSettingsDialog: (profile: ProviderProfile) => void;
  testProviderConnection: (profile: ProviderProfile) => Promise<ConnectionTest>;
  statusChip: (status: string, reason?: string, label?: string) => HTMLElement;
  statePanel: StatePanelFn;
  reloadBoot: () => Promise<void>;
  syncControls: () => void;
  settingsBusy: () => boolean;
  describeDisabled: (control: HTMLButtonElement, reason: string) => void;
  modelFamilyLogo: (modelId: string, modelName?: string) => string;
  navigate: (section: string, anchor: string) => void;
  /** `null` while no saved chat with a provider model is open. */
  chat: () => CurrentChat | null;
}

/** Where a value comes from: its badge and what that means. */
export const reasoningSources: Record<ValueSource, [label: string, help: string]> = {
  discovered: ["Reported", "The provider reports these reasoning options."],
  documented: ["Documented", "From the provider's API documentation."],
  configured: ["Set by you", "Configured by you. The provider does not confirm it."],
  unknown: ["Unverified", "Neither reported by the provider nor configured. Options may be inferred from the model name."],
};

const shortHash = (value: string) => {
  let hash = 2166136261;
  for (const character of value) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619);
  return (hash >>> 0).toString(36);
};
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "model";

export type ModelData = ReturnType<typeof mountModelData>;

/** `render` redraws the page: once the details of disabled models have arrived, and after a failed save. */
export function mountModelData(deps: ModelAtelierDeps, render: () => void) {
  const {
    $, state, ui, request, save, saveDefaults, notice, modal, profiles, modelPreference, desktopModelName, formatModelName, effortLabel,
    settingsBusy,
  } = deps;
  const native = () => Boolean(state.boot?.native);

  // ---- Data ---------------------------------------------------------------
  const modelsOf = (profile: ProviderProfile) => [...new Set([...profile.models, ...(profile.disabledModels ?? [])])];
  // Bootstrap describes enabled models. Details of disabled ones load once, when there are any.
  const managed = new WeakMap<BootPayload, { details?: Map<string, NonNullable<ProviderProfile["modelDetails"]>> }>();
  function managedDetails(profile: ProviderProfile, model: string) {
    const boot = state.boot!;
    const entry = managed.get(boot);
    if (entry) return entry.details?.get(profile.id)?.[model];
    managed.set(boot, {});
    void request<BootPayload>("/api/bootstrap?includeDisabled=true").then(data => {
      managed.set(boot, { details: new Map((data.preferences.providers ?? []).map(item => [item.id, item.modelDetails ?? {}])) });
      if (boot === state.boot) render();
    }).catch(() => { /* Cards keep showing what the preferences contain. */ });
    return undefined;
  }
  function describe(profile: ProviderProfile, model: string): ModelItem {
    const saved: DesktopModelPreference = modelPreference(profile, model) ?? {};
    const disabled = Boolean(profile.disabledModels?.includes(model));
    const details = profile.modelDetails?.[model] ?? (disabled ? managedDetails(profile, model) : undefined);
    return {
      profile, id: model, name: desktopModelName(profile, model), enabled: !disabled && saved.enabled !== false,
      contextWindow: details?.contextWindow ?? saved.discovered?.contextWindow ?? saved.contextWindow ?? null,
      contextWindowSource: details?.contextWindowSource ?? null,
      maxTokens: details?.maxTokens ?? saved.maxTokens ?? null,
      pricing: details?.pricing ?? saved.pricing ?? null, pricingSource: details?.pricingSource ?? (saved.pricing ? "model" : null),
      capabilities: details?.capabilities ?? {}, capabilitySources: details?.capabilitySources ?? {},
      reasoning: details?.reasoning ?? { supported: null, default: "default", modes: profile.reasoningByModel?.[model]?.modes ?? ["default"], source: "unknown" },
    };
  }
  const allModels = () => profiles().flatMap(profile => modelsOf(profile).map(model => describe(profile, model)));
  const find = (provider?: string, model?: string) => {
    const profile = profiles().find(({ id }) => id === provider);
    return profile && modelsOf(profile).includes(model!) ? describe(profile, model!) : null;
  };
  const selected = (): SavedDefaults => state.boot?.preferences.defaults ?? {};
  const isDefault = (item: ModelItem) => selected().provider === item.profile.id && selected().model === item.id;
  const locked = () => !native() || settingsBusy();
  // Different models can share a slug ("gpt-4.1" and "gpt-4-1"). The first keeps the plain
  // anchor, so saved links stay valid; the others add a hash of their exact ids.
  const anchorMaps = new WeakMap<BootPayload, Map<string, string>>();
  const modelKey = (profile: ProviderProfile, model: string) => JSON.stringify([profile.id, model]);
  function anchorOf(item: ModelItem) {
    let anchors = anchorMaps.get(state.boot!);
    if (!anchors) {
      const all = profiles(), used = new Set<string>();
      anchors = new Map<string, string>();
      for (const profile of all) {
        for (const model of modelsOf(profile)) {
          const id = modelKey(profile, model);
          const shared = all.some(other => other !== profile && modelsOf(other).includes(model));
          let anchor = "reasoning." + slug(model) + (shared ? "-" + slug(profile.label) : "");
          if (used.has(anchor)) anchor += "-" + shortHash(id);
          used.add(anchor);
          anchors.set(id, anchor);
        }
      }
      anchorMaps.set(state.boot!, anchors);
    }
    return anchors.get(modelKey(item.profile, item.id)) ?? "reasoning." + slug(item.id);
  }

  function price(pricing: ModelPricing | null, key: PriceKey = "input") {
    const value = key === "read" || key === "write" ? pricing?.cache?.[key] : pricing?.[key];
    if (value === undefined || value === null) return null;
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: pricing!.currency, maximumFractionDigits: 4 }).format(value);
    } catch { return value + " " + pricing!.currency; }
  }
  const priceText = (item: ModelItem) => item.pricing
    ? price(item.pricing) + " in · " + price(item.pricing, "output") + " out" : "Not set";

  // ---- Writes ---------------------------------------------------------------
  // One model update at a time; each answer carries the state the next one needs.
  let writes: Promise<unknown> = Promise.resolve();
  function report(message: string, stateName = "") {
    $("atelier-status").textContent = message;
    $("atelier-status").dataset.state = stateName;
  }
  function explainSelection(result: SaveResult | undefined) {
    const changes = result?.selectionChanges;
    if (!changes) return;
    const parts: string[] = [];
    if (changes.default) {
      const to = changes.default.to && find(changes.default.to.provider, changes.default.to.model);
      parts.push(to ? to.name + " is now the default model" : "No default model is set");
    }
    if (changes.removedFallbacks) parts.push("removed from the fallback order: " + changes.removedFallbacks.map(({ provider, model }) => find(provider, model)?.name ?? formatModelName(model)).join(", "));
    notice(parts.join("; ").replace(/^[a-z]/, letter => letter.toUpperCase()) + ".", "warning");
  }
  function patch(item: ModelItem, update: Record<string, unknown>, message: string) {
    const write = async () => {
      ui.setState("providers", "saving");
      report("Saving " + item.name + "…", "saving");
      try {
        const result = await save({ kind: "providerModelSettings", id: item.profile.id, model: item.id, partial: true, ...update });
        ui.setState("providers", "saved");
        report(message + (result?.activeRuns ? " · Applies to the next run" : ""), "saved");
        explainSelection(result);
        return true;
      } catch (error) {
        ui.setState("providers", "failed", () => void patch(item, update, message));
        report("Not saved. " + (error as Error).message, "failed");
        render();
        throw error;
      }
    };
    const result = writes.then(write);
    writes = result.catch(() => {});
    return result;
  }
  const quietly = (promise: Promise<unknown>) => void promise.catch((error: Error) => notice(error.message));
  const setReasoning = (item: ModelItem, mode: ReasoningMode) => quietly(patch(item, { reasoning: { default: mode === "default" ? null : mode } },
    item.name + " · Reasoning " + effortLabel(mode)));
  const configure = (item: ModelItem, reasoning: object | null, message: string) => quietly(patch(item, { reasoning }, item.name + " · " + message));
  async function makeDefault(item: ModelItem) {
    const { maxTurns, autoContinue } = selected();
    try {
      await saveDefaults({ provider: item.profile.id, model: item.id, maxTurns: maxTurns ?? "", autoContinue: String(autoContinue ?? state.boot!.defaults.autoContinue ?? "0") });
    } catch (error) { notice((error as Error).message); }
  }

  // A provider keeps at least one model, so its last one goes with the provider.
  const lastModel = (item: ModelItem) => modelsOf(item.profile).length < 2;
  const removeHelp = (item: ModelItem) => lastModel(item) ? "The provider’s only model. Remove the provider instead." : "";
  function removeModel(item: ModelItem) {
    modal("Remove " + item.name + "?", "Remove model", async () => {
      // Read the list again: it can have changed while the dialog was open.
      const profile = profiles().find(({ id }) => id === item.profile.id);
      if (!profile) return;
      const models = modelsOf(profile).filter(model => model !== item.id);
      if (!models.length) throw new Error(removeHelp(item));
      explainSelection(await save({ kind: "provider", id: profile.id, label: profile.label, baseUrl: profile.baseUrl,
        models: models.join("\n"), includeDisabled: true }));
      report(item.name + " removed", "saved");
    }, [], item.id + " and its settings are removed from " + item.profile.label +
      ". Chats keep their history. Add the model again at any time with Edit or Refresh model list.");
  }

  return {
    native, modelsOf, allModels, find, selected, isDefault, locked, anchorOf, price, priceText,
    explainSelection, patch, quietly, setReasoning, configure, makeDefault, lastModel, removeHelp, removeModel,
  };
}
