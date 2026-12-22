import type { ModelCapabilities } from "../llm/models.js";
import type { ReasoningControl, ReasoningLevel, ReasoningMode } from "../llm/reasoning.js";
import type { DesktopModelPreference, desktopModelDetails, ModelPricing, ModelReasoningMetadata } from "./providers.js";
import type { Notice } from "./workbench-file-actions.js";

/** IDs of index.html always exist. Name `null` for a node that is created on demand. */
type DomQuery = <T extends HTMLElement | null = HTMLElement>(id: string) => T;
type ElementFactory = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string | null, cls?: string) => HTMLElementTagNameMap[K];
type ButtonFactory = (label: string, action: () => void, cls?: string) => HTMLButtonElement;
type ChoiceOption = [value: string, label: string];

/**
 * A label around one control. The control is the last child only until a note is
 * appended; from then on `lastElementChild` is that note.
 */
type Field<C extends HTMLInputElement | HTMLSelectElement> = HTMLLabelElement & { readonly lastElementChild: C };
interface FieldOptions {
  type?: string;
  min?: number;
  max?: number;
  placeholder?: string;
  pattern?: string;
  title?: string;
}
interface FieldFactory {
  (label: string, name: string, value: string, options: { choices: ChoiceOption[] }): Field<HTMLSelectElement>;
  (label: string, name: string, value: string | number | boolean, options: FieldOptions): Field<HTMLInputElement>;
}

type ModelDetails = ReturnType<typeof desktopModelDetails>;
type ValueSource = ModelReasoningMetadata["source"];
type PriceKey = "input" | "output" | "read" | "write";
type AtelierView = "cards" | "matrix" | "pricing";
type ModelFilter = "all" | "enabled" | "disabled" | "reasoning" | "tools" | "images" | "unpriced";

interface ProviderProfile {
  id: string;
  label: string;
  baseUrl: string;
  hasKey?: boolean;
  protocol?: string;
  /** Enabled models. */
  models: string[];
  disabledModels?: string[];
  modelPreferences?: Record<string, DesktopModelPreference>;
  modelDetails?: Record<string, ModelDetails | undefined>;
  reasoningByModel?: Record<string, { modes: ReasoningMode[] } | undefined>;
}

/** One model with everything a card, table row or the inspector shows. */
interface ModelItem extends Pick<ModelDetails, "id" | "name" | "enabled" | "contextWindow" | "contextWindowSource" | "maxTokens" |
  "pricing" | "pricingSource" | "capabilities" | "capabilitySources" | "reasoning"> {
  profile: ProviderProfile;
}

interface ModelTarget { provider: string; model: string }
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

interface ProviderStatus { state: string; text: string }
interface ConnectionTest extends ProviderStatus { models?: Array<string | { id?: unknown } | null> }
/** Result of the last connection test, kept in local storage and therefore unchecked. */
interface SavedTest { state?: string; at?: number }
interface ModelDiff { added?: string[]; updated?: string[]; unlisted?: string[]; available?: string[] }
type SpecRow = [name: string, value: string, note?: string];

/** The open chat and the composer controls that change it. */
interface CurrentChat {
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

interface SettingsUi {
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
  el: ElementFactory;
  button: ButtonFactory;
  icon: (name: string) => SVGSVGElement;
  state: { boot: BootPayload | null; operation: boolean };
  ui: SettingsUi;
  request: <T>(path: string, method?: string, data?: object) => Promise<T>;
  save: (update: { kind: string } & Record<string, unknown>) => Promise<SaveResult | undefined>;
  saveDefaults: (values: ModelTarget & { maxTurns: string | number; autoContinue: string }) => Promise<void>;
  notice: Notice;
  savedNotice: (message: string, result: SaveResult | undefined) => void;
  modal: (title: string, action: string, submit: () => unknown, fields?: Node[], description?: string) => void;
  field: FieldFactory;
  editorButton: ButtonFactory;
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
  statePanel: (state: string, title: string, text: string, actionLabel: string, onAction: () => void,
    options?: { disabled?: boolean; disabledTitle?: string }) => HTMLElement;
  reloadBoot: () => Promise<void>;
  syncControls: () => void;
  settingsBusy: () => boolean;
  describeDisabled: (control: HTMLButtonElement, reason: string) => void;
  modelFamilyLogo: (modelId: string, modelName?: string) => string;
  navigate: (section: string, anchor: string) => void;
  /** `null` while no saved chat with a provider model is open. */
  chat: () => CurrentChat | null;
  show: (view: string) => void;
  focusComposer: () => void;
}

// Values a fresh profile starts with. Resetting writes them through the live
// controls, so the same validation and save path applies.
export const defaults = {
  "interface.light-theme": "", "interface.dark-theme": "", "interface.theme": "system", "interface.accent": "green", "interface.system-color": "penguin", "interface.density": "normal",
  "chat-input.enter-to-send": "true", "chat-input.during-run": "queue", "chat-input.queue-after-run": true,
  "chat-input.escape-interrupt": false,
  "voice.language": "", "voice.device": "auto", "voice.unload-after": "5", "voice.trim-silence": true, "voice.remove-fillers": true,
  "voice.cleanup": false, "voice.dictionary": "", "voice.project-dictionary": "",
  "background.tray": false, "background.login": false,
  "notifications.message-duration": "normal",
  "notifications.approvals": true, "notifications.finished-runs": true, "notifications.approval-sound": true,
  "models.max-turns": "", "models.auto-continue": "0",
  "agent.autonomy": "50", "agent.max-concurrent-delegates": "4", "agent.communication": "adaptive", "agent.always-plan": false, "agent.plan-complex": true,
  "agent.clarify-early": true, "agent.implement-after-confirmation": true, "agent.confirm-approach": true,
  "prompt.system-prompt": "standard", "prompt.custom-instructions": "", "prompt.workflow-instructions": "",
  "workspace.project-instructions": "", "workspace.load-instruction-files": true,
};

const reasoningSources: Record<ValueSource, [label: string, help: string]> = {
  discovered: ["Reported", "The provider reports these reasoning options."],
  documented: ["Documented", "From the provider's API documentation."],
  configured: ["Set by you", "Configured by you. The provider does not confirm it."],
  unknown: ["Unverified", "Neither reported by the provider nor configured. Options may be inferred from the model name."],
};
const capabilityInfo: Array<[name: keyof ModelCapabilities, label: string, symbol: string]> = [["reasoning", "Reasoning", "reason"], ["tools", "Tools", "hook"], ["images", "Images", "artifacts"], ["cache", "Prompt cache", "drafts"]];
const modelFilters: Array<[id: ModelFilter, label: string]> = [["all", "All"], ["enabled", "Enabled"], ["disabled", "Disabled"], ["reasoning", "Reasoning"],
  ["tools", "Tools"], ["images", "Images"], ["unpriced", "No price"]];
const testKey = "penguin.providerTests";
const cardLimit = 24;
const shortHash = (value: string) => {
  let hash = 2166136261;
  for (const character of value) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619);
  return (hash >>> 0).toString(36);
};
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "model";

/**
 * Models & Providers: default, spec cards, reasoning, prices and fallback order.
 * The server resolves every value in `modelDetails`; this view never guesses one.
 */
export function mountModelAtelier({ $, el, button, icon, state, ui, request, save, saveDefaults, notice, savedNotice, modal, field, editorButton,
  profiles, modelPreference, desktopModelName, formatModelName, formatTokens, effortLabel, reasoningLevels, providerDialog, modelSettingsDialog,
  testProviderConnection, statusChip, statePanel, reloadBoot, syncControls, settingsBusy, describeDisabled, modelFamilyLogo, navigate, chat, show, focusComposer }: ModelAtelierDeps) {
  let view: AtelierView = "cards", filter: ModelFilter = "all";
  const expanded = new Set<string>(), diffs = new Map<string, ModelDiff>(), statuses = new Map<string, ProviderStatus>();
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

  // ---- Shared pieces --------------------------------------------------------
  // Re-rendering must not lose the keyboard position, so controls carry a stable key.
  const keyed = <T extends HTMLElement>(node: T, key: string) => { node.dataset.focusKey = key; return node; };
  function keepFocus(update: () => void) {
    const active = document.activeElement as HTMLElement | null;
    const key = active?.dataset?.focusKey;
    update();
    if (key && !active!.isConnected) document.querySelector<HTMLElement>('[data-focus-key="' + CSS.escape(key) + '"]')?.focus({ preventScroll: true });
  }
  const key = (item: ModelItem, name: string) => name + ":" + item.profile.id + ":" + item.id;
  const lockNote = () => native() ? "Wait for the current operation to finish." : "Available in the desktop app.";
  function guard(control: HTMLButtonElement) {
    control.dataset.edit = "";
    control.disabled = locked();
    describeDisabled(control, lockNote());
    return control;
  }

  function capabilityRail(item: ModelItem) {
    const list = el("ul", undefined, "capability-rail");
    list.setAttribute("aria-label", "Capabilities");
    for (const [name, label, symbol] of capabilityInfo) {
      const value = item.capabilities[name];
      const entry = el("li", undefined, "capability");
      entry.dataset.value = value === undefined ? "unknown" : String(value);
      const source = item.capabilitySources[name];
      const status = value === undefined ? "unknown" : value ? "supported" : "not supported";
      entry.title = label + " · " + status + (source ? " · " + reasoningSources[source][0] : "");
      entry.append(icon(symbol), el("span", label), el("span", " " + status, "sr-only"));
      list.append(entry);
    }
    return list;
  }

  /** The four states a user can see: on, off, an effort level, or unknown. */
  function reasoningState({ reasoning }: ModelItem): [state: string, label: string] {
    const { supported, modes, toggle } = reasoning;
    const mode = reasoning.default;
    if (supported === false) return ["unsupported", "Not supported"];
    if (modes.length <= 1) return supported ? ["auto", "Managed by model"] : ["unknown", "Unknown"];
    if (mode === "none") return ["off", "Off"];
    if (mode === "on") return ["on", "On"];
    if (mode === "default") return ["auto", toggle && !modes.some(level => !["default", "none", "on"].includes(level)) ? "Auto · On or off" : "Auto"];
    return ["effort", effortLabel(mode)];
  }

  function modeChips(item: ModelItem, modes: ReasoningMode[], active: string, choose: (mode: ReasoningMode) => void, name: string) {
    const group = el("div", undefined, "mode-chips");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", name);
    group.append(...modes.map(mode => {
      const chip = keyed(button(effortLabel(mode), () => { if (mode !== active) choose(mode); }, "mode-chip"), key(item, "mode-" + mode));
      chip.dataset.mode = mode;
      chip.setAttribute("aria-pressed", String(mode === active));
      if (mode === "default") chip.title = "Let the provider decide";
      return guard(chip);
    }));
    return group;
  }

  function reasoningRow(item: ModelItem) {
    const { reasoning } = item;
    const [stateName, label] = reasoningState(item);
    const row = el("div", undefined, "reasoning-row");
    row.dataset.settingId = "models." + anchorOf(item);
    row.dataset.reasoningState = stateName;
    const heading = el("div", undefined, "reasoning-head");
    const [sourceLabel, sourceHelp] = reasoningSources[reasoning.source] ?? reasoningSources.unknown;
    const badge = el("span", sourceLabel, "source-badge");
    badge.dataset.source = reasoning.source;
    badge.title = sourceHelp;
    heading.append(icon("reason"), el("span", "Reasoning"), el("strong", label, "reasoning-value"), badge);
    row.append(heading);
    if (reasoning.modes.length > 1 && reasoning.supported !== false) {
      row.append(modeChips(item, reasoning.modes, reasoning.default, mode => setReasoning(item, mode), "Reasoning for " + item.name));
      return row;
    }
    if (["discovered", "documented"].includes(reasoning.source)) return row;
    const group = el("div", undefined, "mode-chips");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Configure reasoning for " + item.name);
    const option = (text: string, name: string, value: object | null, message: string) =>
      guard(keyed(button(text, () => configure(item, value, message), "mode-chip"), key(item, name)));
    if (stateName === "unknown") {
      // Two actions at most. "Not supported" is also available under Details and pricing.
      const levels = option("Has effort levels", "set-levels", { supported: true, modes: ["low", "medium", "high"] }, "Reasoning effort enabled");
      group.append(...(item.profile.protocol === "anthropic"
        ? [levels, option("Not supported", "set-none", { supported: false }, "Reasoning marked as not supported")]
        : [option("Has on/off switch", "set-toggle", { toggle: { off: "none", on: "on" } }, "Reasoning can be switched"), levels]));
    } else group.append(option("Clear configuration", "set-auto", null, "Reasoning set to automatic"));
    row.append(group);
    return row;
  }

  function spec(rows: SpecRow[]) {
    const list = el("dl", undefined, "spec");
    for (const [name, value, note] of rows) {
      const entry = el("div");
      const definition = el("dd", value);
      if (note) definition.title = note;
      entry.append(el("dt", name), definition);
      list.append(entry);
    }
    return list;
  }
  const specRows = (item: ModelItem): SpecRow[] => [
    ["Context", item.contextWindow ? formatTokens.format(item.contextWindow) : "Unknown",
      item.contextWindowSource ? reasoningSources[item.contextWindowSource][0] : "Set it in the model details."],
    ["Max output", item.maxTokens ? formatTokens.format(item.maxTokens) : "Provider default"],
    ["Price / 1M tokens", priceText(item), item.pricingSource === "config" ? "From cost.prices in your configuration file." : "Prices are entered by you and never downloaded."],
  ];

  function enableSwitch(item: ModelItem) {
    const toggle = keyed(button("", () => quietly(patch(item, { enabled: !item.enabled }, item.name + (item.enabled ? " disabled" : " enabled"))), "capability-toggle"), key(item, "enable"));
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-checked", String(item.enabled));
    toggle.setAttribute("aria-label", "Offer " + item.name + " in pickers and fallbacks");
    return guard(toggle);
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

  function modelMenu(item: ModelItem, owner: HTMLElement) {
    const id = "models." + anchorOf(item);
    const standard = ui.action("Set as default", "check", () => void makeDefault(item));
    standard.disabled = locked() || isDefault(item) || !item.enabled;
    standard.title = isDefault(item) ? "Already the default." : !item.enabled ? "Enable the model first." : "";
    const remove = ui.action("Remove model…", "trash", () => removeModel(item));
    remove.classList.add("danger");
    remove.disabled = locked() || lastModel(item);
    remove.title = removeHelp(item);
    ui.openPopover(owner, "Options for " + item.name, [el("strong", item.name), el("code", item.id),
      ui.action("Details and pricing…", "adjustments", () => inspect(item)), standard, ...ui.linkActions(id), remove]);
  }

  // ---- Cards ------------------------------------------------------------------
  function card(item: ModelItem) {
    const node = el("article", undefined, "model-card");
    node.dataset.model = item.id;
    node.dataset.enabled = String(item.enabled);
    if (isDefault(item)) node.dataset.default = "";
    node.setAttribute("aria-label", item.name);
    const head = el("header");
    const logo = icon(modelFamilyLogo(item.id, item.name));
    logo.classList.add("runtime-logo");
    const title = el("div", undefined, "model-title");
    const name = keyed(button(item.name, () => inspect(item), "model-name"), key(item, "name"));
    name.title = "Open details for " + item.name;
    title.append(name, el("code", item.id));
    const more: HTMLButtonElement = keyed(button("", () => modelMenu(item, more), "icon"), key(item, "menu"));
    more.append(icon("kebab"));
    more.ariaLabel = more.title = "Options for " + item.name;
    more.setAttribute("aria-haspopup", "dialog");
    head.append(logo, title, ...(isDefault(item) ? [el("span", "Default", "default-mark")] : []), enableSwitch(item), more);
    node.append(head, spec(specRows(item)), capabilityRail(item), reasoningRow(item));
    return node;
  }

  function matches(item: ModelItem) {
    const words = $<HTMLInputElement>("model-filter-search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const terms = (item.name + " " + item.id + " " + item.profile.label).toLowerCase();
    if (!words.every(word => terms.includes(word))) return false;
    switch (filter) {
      case "enabled": return item.enabled;
      case "disabled": return !item.enabled;
      case "reasoning": return item.reasoning.supported === true || item.reasoning.modes.length > 1;
      case "tools": case "images": return item.capabilities[filter] === true;
      case "unpriced": return !item.pricing;
      default: return true;
    }
  }

  // ---- Providers ----------------------------------------------------------------
  function savedTests(): Record<string, SavedTest | undefined> {
    try { return JSON.parse(localStorage.getItem(testKey) ?? "{}") ?? {}; } catch { return {}; }
  }
  function recordTest(profile: ProviderProfile, result: ConnectionTest) {
    const tests = savedTests();
    tests[profile.id] = { state: result.state, at: Date.now() };
    try { localStorage.setItem(testKey, JSON.stringify(tests)); } catch { /* Private window. */ }
  }
  function health(profile: ProviderProfile) {
    const test = savedTests()[profile.id];
    const at = Number.isFinite(test?.at) ? new Date(test!.at!) : null;
    const chip = !at ? statusChip("off", undefined, "Not tested")
      : test!.state === "active" ? statusChip("active", undefined, "Reachable") : statusChip("unavailable", undefined, "Unreachable");
    chip.title = at ? "Last checked on this device · " + at.toLocaleString() : "Run Test connection to check this provider.";
    return chip;
  }

  function differences(before: { models: string[]; details: ProviderProfile["modelDetails"] }, profile: ProviderProfile): ModelDiff {
    const now = modelsOf(profile);
    const signature = (details: ProviderProfile["modelDetails"], model: string) => JSON.stringify(details?.[model] ?? null);
    return { added: now.filter(model => !before.models.includes(model)),
      updated: before.models.filter(model => now.includes(model) && signature(before.details, model) !== signature(profile.modelDetails, model)) };
  }
  function diffPanel(profile: ProviderProfile) {
    const diff = diffs.get(profile.id);
    if (!diff) return [];
    const panel = el("div", undefined, "refresh-diff");
    panel.setAttribute("role", "status");
    const names = (models: string[]) => models.slice(0, 6).map(model => desktopModelName(profile, model)).join(", ") + (models.length > 6 ? " and " + (models.length - 6) + " more" : "");
    const line = (stateName: string, title: string, models: string[]) => {
      const row = el("p");
      row.dataset.change = stateName;
      row.append(el("strong", title), " " + names(models));
      return row;
    };
    const rows = [...(diff.added?.length ? [line("added", "New", diff.added)] : []), ...(diff.updated?.length ? [line("updated", "Updated details", diff.updated)] : []),
      ...(diff.unlisted?.length ? [line("removed", "Saved, but not listed by the provider", diff.unlisted)] : []),
      ...(diff.available?.length ? [line("added", "Available at the provider", diff.available)] : [])];
    panel.append(...(rows.length ? rows : [el("p", "The model list is up to date.")]));
    if (diff.unlisted?.length) panel.append(el("small", "Saved models stay until you remove them in Edit.", "muted"));
    if (diff.available?.length) panel.append(el("small", "Refresh the model list to add them.", "muted"));
    panel.append(button("Dismiss", () => { diffs.delete(profile.id); render(); }, "quiet-button"));
    return [panel];
  }

  async function refreshModels(profile: ProviderProfile) {
    if (state.operation) return;
    const before = { models: modelsOf(profile), details: profile.modelDetails };
    const status = (stateName: ProviderStatus) => { statuses.set(profile.id, stateName); render(); };
    state.operation = true;
    status({ state: "loading", text: "Refreshing model list…" });
    syncControls();
    let updated = false;
    try {
      const { models } = await request<{ models: unknown[] }>(`/api/providers/${encodeURIComponent(profile.id)}/models/refresh`, "POST");
      await reloadBoot();
      updated = true;
      const next = profiles().find(({ id }) => id === profile.id);
      if (next) diffs.set(profile.id, differences(before, next));
      statuses.delete(profile.id);
      notice(`Refreshed ${profile.label}. ${models.length} model${models.length === 1 ? "" : "s"} available.`, "success");
    } catch (error) { statuses.set(profile.id, { state: "error", text: (error as Error).message }); }
    finally {
      state.operation = false;
      render();
      syncControls();
      if (updated) $("providers").querySelector<HTMLElement>(`[data-provider-id="${CSS.escape(profile.id)}"] button`)?.focus();
    }
  }

  async function testModels(profile: ProviderProfile) {
    if (state.operation || statuses.get(profile.id)?.state === "loading") return;
    statuses.set(profile.id, { state: "loading", text: "Testing connection…" });
    render();
    const result = await testProviderConnection(profile);
    recordTest(profile, result);
    statuses.set(profile.id, { state: result.state, text: result.text });
    if (result.models) {
      const listed = result.models.map(model => typeof model === "string" ? model : model?.id).filter(model => typeof model === "string");
      const saved = modelsOf(profile);
      const diff = { unlisted: saved.filter(model => !listed.includes(model)), available: listed.filter(model => !saved.includes(model)) };
      if (listed.length && (diff.unlisted.length || diff.available.length)) diffs.set(profile.id, diff);
      else diffs.delete(profile.id);
    }
    render();
  }

  function providerSection(profile: ProviderProfile, items: ModelItem[], searching: boolean) {
    const section = el("section", undefined, "provider-section");
    section.dataset.providerId = profile.id;
    const head = el("header", undefined, "provider-head");
    const copy = el("div");
    const title = el("h3", profile.label);
    const status = statuses.get(profile.id);
    const line = el("p", status?.text, "provider-refresh-status");
    line.setAttribute("role", "status");
    if (status) line.dataset.state = status.state;
    const address = el("p", profile.baseUrl || "Update the base URL to use this provider.", "provider-address");
    const facts = el("div", undefined, "provider-facts");
    facts.append(health(profile), el("span", profile.hasKey ? "Key saved" : "No key saved"), el("span", profile.protocol === "anthropic" ? "Anthropic API" : "OpenAI-compatible API"));
    copy.append(title, address, facts, line);
    const actions = el("div", undefined, "row-actions");
    const provider = (name: string, run: () => void, cls?: string) => guard(keyed(editorButton(name, run, cls), "provider-" + name + ":" + profile.id));
    actions.append(provider("Refresh model list", () => void refreshModels(profile)), provider("Test connection", () => void testModels(profile)),
      provider("Model settings", () => modelSettingsDialog(profile)), provider("Edit", () => providerDialog(profile)),
      provider("Remove", () => modal("Remove provider?", "Remove provider", async () => explainSelection(await save({ kind: "removeProvider", id: profile.id })), [],
        profile.label + " and its model settings are removed. Chats keep their history."), "danger"));
    head.append(copy, actions);
    const grid = el("div", undefined, "model-grid");
    const all = expanded.has(profile.id) || searching;
    grid.append(...items.slice(0, all ? undefined : cardLimit).map(card));
    section.append(head, ...diffPanel(profile), grid);
    if (!items.length) section.append(el("p", "No models match this filter.", "muted"));
    if (!all && items.length > cardLimit) {
      section.append(button("Show all models", () => { expanded.add(profile.id); render(); }, "quiet-button"));
    }
    return section;
  }

  // ---- Tables ---------------------------------------------------------------------
  function table(caption: string, headings: string[], rows: HTMLElement[]) {
    const host = el("table", undefined, "atelier-table");
    const head = el("tr");
    head.append(...headings.map(text => { const cell = el("th", text); cell.scope = "col"; return cell; }));
    const top = el("thead"), body = el("tbody");
    top.append(head);
    body.append(...rows);
    host.append(el("caption", caption, "sr-only"), top, body);
    const scroll = el("div", undefined, "table-scroll");
    scroll.append(host);
    return scroll;
  }
  function modelCell(item: ModelItem) {
    const cell = el("th");
    cell.scope = "row";
    cell.append(keyed(button(item.name, () => inspect(item), "model-name"), key(item, "table")), el("small", item.profile.label));
    return cell;
  }
  function matrix(items: ModelItem[]) {
    const order: ReasoningMode[] = ["default", "none", "on", "minimal", "low", "medium", "high", "xhigh", "max"];
    const modes = order.filter(mode => mode === "default" || items.some(item => item.reasoning.modes.includes(mode)));
    return table("Default reasoning per model", ["Model", ...modes.map(effortLabel), "Source"], items.map(item => {
      const row = el("tr");
      const { reasoning } = item;
      row.append(modelCell(item), ...modes.map(mode => {
        const cell = el("td");
        if (reasoning.supported === false || !reasoning.modes.includes(mode)) {
          cell.append(el("span", "–", "muted"), el("span", "Not available", "sr-only"));
          return cell;
        }
        const active = reasoning.default === mode;
        const pick = keyed(button("", () => { if (!active) setReasoning(item, mode); }, "matrix-cell"), key(item, "cell-" + mode));
        pick.ariaLabel = item.name + " · " + effortLabel(mode);
        pick.title = effortLabel(mode);
        pick.setAttribute("aria-pressed", String(active));
        if (active) pick.append(icon("check"));
        cell.append(guard(pick));
        return cell;
      }));
      const source = el("td");
      const [label, help] = reasoningSources[reasoning.source] ?? reasoningSources.unknown;
      const badge = el("span", reasoning.supported === false ? "Not supported" : label, "source-badge");
      badge.dataset.source = reasoning.source;
      badge.title = help;
      source.append(badge);
      row.append(source);
      return row;
    }));
  }
  function prices(items: ModelItem[]) {
    return table("Prices per million tokens", ["Model", "Input", "Output", "Cache read", "Cache write", "Source", ""], items.map(item => {
      const row = el("tr");
      const edit = keyed(button(item.pricing ? "Edit" : "Add price", () => inspect(item, "input"), "quiet-button"), key(item, "price"));
      const last = el("td");
      last.append(guard(edit));
      edit.ariaLabel = edit.textContent + " for " + item.name;
      row.append(modelCell(item), ...(["input", "output", "read", "write"] as const).map(name => el("td", price(item.pricing, name) ?? "–")),
        el("td", { model: "Set by you", config: "Configuration file" }[item.pricingSource!] ?? "Not set"), last);
      return row;
    }));
  }

  // ---- Default and current chat -------------------------------------------------------
  function renderHero() {
    const host = $("model-hero");
    const item = find(selected().provider, selected().model);
    const chip = el("button", "Global", "scope");
    chip.type = "button";
    chip.dataset.scopeChip = "global";
    chip.title = "Applies to new chats in every project.";
    const eyebrow = el("p", undefined, "hero-eyebrow");
    eyebrow.append("Default model ", chip);
    if (!item) {
      host.replaceChildren(eyebrow, el("h2", "No default model"), el("p", profiles().length ? "Choose a provider and model below."
        : "Add a provider to choose the model new chats start with.", "muted"));
      return;
    }
    const details = keyed(button("Details and pricing…", () => inspect(item)), "hero-details");
    const actions = el("div", undefined, "row-actions");
    actions.append(details);
    const title = el("h2", item.name);
    const row = reasoningRow(item);
    // The card below owns the link target.
    delete row.dataset.settingId;
    for (const control of row.querySelectorAll<HTMLElement>("[data-focus-key]")) control.dataset.focusKey = "hero-" + control.dataset.focusKey;
    host.replaceChildren(eyebrow, title, el("p", item.profile.label + " · " + item.id, "muted"), spec(specRows(item)), capabilityRail(item), row, actions);
  }

  function renderChat() {
    const host = $("model-chat-strip");
    const current = state.boot && chat();
    host.hidden = !current;
    if (!current) return;
    const { title, model, provider, data, busy, mode } = current;
    const item = find(provider, model);
    const copy = el("div");
    const scope = el("span", "This chat", "scope");
    const name = el("strong", item?.name ?? (model ? formatModelName(model) : "No model"));
    const overridden = data && data.effective !== "default";
    const other = item && !isDefault(item);
    copy.append(el("p", title, "hero-eyebrow"), name, scope,
      el("small", [other ? "Uses another model than the global default" : "Uses the global default model",
        !data ? "" : overridden ? "reasoning is set for this chat" : "reasoning follows the model default"].filter(Boolean).join(" · "), "muted"));
    const parts: HTMLElement[] = [copy];
    if (data?.modes.length! > 1 && item) {
      const chips = modeChips(item, data!.modes, mode, current.setReasoning, "Reasoning for this chat");
      for (const control of chips.children as HTMLCollectionOf<HTMLButtonElement>) {
        control.dataset.focusKey = "chat-" + control.dataset.mode;
        delete control.dataset.edit;
        control.disabled = busy;
        describeDisabled(control, "Wait for this chat’s response to finish.");
        if (control.dataset.mode === "default") {
          const inherited = data!.modelDefault && data!.modelDefault !== "default" ? effortLabel(data!.modelDefault) : "Auto";
          control.textContent = "Model default · " + inherited;
          control.title = "Use the global setting of this model";
        }
      }
      parts.push(chips);
    } else parts.push(el("p", data?.reasoningSupported === false ? "This model has no reasoning options." : "No reasoning options are known for this model.", "muted"));
    const actions = el("div", undefined, "row-actions");
    const standard = find(selected().provider, selected().model);
    if (other && standard) {
      const reset = keyed(button("Use default model", () => current.setModel(standard.profile.id, standard.id)), "chat-reset");
      reset.disabled = busy;
      describeDisabled(reset, "Wait for this chat’s response to finish.");
      actions.append(reset);
    }
    actions.append(keyed(button("Open in composer", current.open), "chat-open"));
    host.replaceChildren(...parts, actions);
  }

  // ---- Fallback order ------------------------------------------------------------------
  let order: ModelTarget[] = [];
  const savedOrder = () => (selected().fallbacks ?? []).map(({ provider, model }) => ({ provider, model }));
  const fallbackForm = ui.manual("fallback-form", {
    read: () => JSON.stringify(order),
    restore: () => { order = savedOrder(); $("fallback-picker").hidden = true; renderFallbacks(); },
    save: async () => {
      const result = await save({ kind: "providerFallbacks", fallbacks: order });
      savedNotice("Fallback order saved.", result);
    },
  });
  function move(from: number, to: number) {
    if (to < 0 || to >= order.length || from === to) return;
    order.splice(to, 0, ...order.splice(from, 1));
    changedOrder("fallback-" + (to > from ? "down" : "up") + ":" + JSON.stringify(order[to]));
  }
  function changedOrder(focus?: string) {
    renderFallbacks();
    fallbackForm.sync();
    const target = (focus && document.querySelector('[data-focus-key="' + CSS.escape(focus) + '"]')) as HTMLButtonElement | null | undefined;
    (target?.disabled ? target.parentElement!.querySelector<HTMLButtonElement>("button:enabled") : target)?.focus();
  }
  let dragged: number | null = null;
  function renderFallbacks() {
    const list = $("fallback-list");
    list.replaceChildren(...order.map((target, index) => {
      const item = find(target.provider, target.model);
      const id = JSON.stringify(target);
      const row = el("li", undefined, "fallback-row");
      row.draggable = !locked();
      row.ondragstart = event => { dragged = index; event.dataTransfer!.effectAllowed = "move"; row.classList.add("dragging"); };
      row.ondragend = () => { dragged = null; row.classList.remove("dragging"); };
      row.ondragover = event => { if (dragged !== null) event.preventDefault(); };
      row.ondrop = event => { event.preventDefault(); if (dragged !== null) move(dragged, index); };
      const copy = el("div");
      copy.append(el("strong", item?.name ?? formatModelName(target.model)), el("small", item ? item.profile.label : "No longer available"));
      const control = (name: "up" | "down" | "remove", symbol: string, run: () => void, disabled?: boolean) => {
        const node = keyed(button("", run, "icon"), "fallback-" + name + ":" + id);
        node.append(icon(symbol));
        node.ariaLabel = node.title = { up: "Move up", down: "Move down", remove: "Remove" }[name] + " · " + copy.firstElementChild!.textContent;
        node.disabled = disabled || locked();
        return node;
      };
      row.append(el("span", String(index + 1).padStart(2, "0"), "row-index"), copy,
        control("up", "up", () => move(index, index - 1), index === 0), control("down", "down", () => move(index, index + 1), index === order.length - 1),
        control("remove", "close", () => { order.splice(index, 1); changedOrder(); $("edit-fallbacks").focus(); }));
      return row;
    }));
    if (!order.length) list.append(el("li", "No fallbacks. A failed request is reported instead.", "muted"));
    if (!$("fallback-picker").hidden) renderPicker();
  }
  function renderPicker(query = $<HTMLInputElement | null>("fallback-search")?.value ?? "") {
    const host = $("fallback-picker");
    if (!$<HTMLElement | null>("fallback-search")) {
      const label = el("label", "Add a fallback model");
      const input = el("input");
      input.id = "fallback-search";
      input.type = "search";
      input.placeholder = "Search enabled models";
      input.autocomplete = "off";
      input.oninput = () => renderPicker();
      input.onkeydown = event => {
        if (event.key === "Escape") { event.stopPropagation(); host.hidden = true; $("edit-fallbacks").focus(); }
        if (event.key === "Enter") { event.preventDefault(); host.querySelector<HTMLElement>(".fallback-choice")?.click(); }
      };
      label.append(input);
      host.replaceChildren(label, el("div", undefined, "fallback-choices"));
    }
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const used = new Set(order.map(target => JSON.stringify(target)));
    const open = allModels().filter(item => item.enabled && !isDefault(item) && !used.has(JSON.stringify({ provider: item.profile.id, model: item.id })) &&
      words.every(word => (item.name + " " + item.id + " " + item.profile.label).toLowerCase().includes(word)));
    const choices = host.lastElementChild!;
    choices.replaceChildren(...open.slice(0, 30).map(item => {
      const choice = button("", () => {
        order.push({ provider: item.profile.id, model: item.id });
        changedOrder();
        if (order.length >= 10) { host.hidden = true; $("edit-fallbacks").focus(); } else $("fallback-search").focus();
      }, "fallback-choice");
      choice.append(el("strong", item.name), el("small", item.profile.label));
      return choice;
    }));
    if (!open.length) choices.append(el("p", "No other enabled models match.", "muted"));
  }
  $("edit-fallbacks").onclick = () => {
    const host = $("fallback-picker");
    if (order.length >= 10) return notice("The fallback order holds up to 10 models.", "warning");
    host.hidden = !host.hidden;
    if (host.hidden) return;
    renderPicker("");
    $<HTMLInputElement>("fallback-search").value = "";
    $("fallback-search").focus();
  };

  // ---- Inspector ------------------------------------------------------------------------
  const inspector = $<HTMLDialogElement>("model-inspector");
  const inspectorForm = $<HTMLFormElement>("model-inspector-form");
  let inspected: ModelItem | null = null, inspectorBaseline = "", discardArmed = false;
  const inspectorValues = () => JSON.stringify([...new FormData(inspectorForm)]);
  function inspect(item: ModelItem, focus?: string) {
    inspected = item;
    discardArmed = false;
    const saved: DesktopModelPreference = modelPreference(item.profile, item.id) ?? {};
    const advertised = saved.discovered?.reasoning;
    const reported = Boolean(advertised && !advertised.levelsUnknown) || item.reasoning.source === "documented";
    $("model-inspector-title").textContent = item.name;
    $("model-inspector-id").textContent = item.profile.label + " · " + item.id;
    $("model-inspector-error").textContent = "";
    $("model-inspector-discard").textContent = "Cancel";
    const group = (title: string, ...nodes: Node[]) => {
      const block = el("fieldset", undefined, "inspector-group");
      block.append(el("legend", title), ...nodes);
      return block;
    };
    const name = field("Display name", "name", saved.name ?? "", { placeholder: saved.discovered?.name || formatModelName(item.id) });
    name.lastElementChild.maxLength = 160;
    const enabled = field("Offer in pickers, defaults and fallbacks", "enabled", item.enabled, { type: "checkbox" });
    enabled.prepend(enabled.lastElementChild);
    enabled.className = "runtime-check";
    const detected = saved.discovered?.contextWindow;
    const context = field("Context window (tokens)", "contextWindow", saved.contextWindow ?? "", { type: "number", min: 1, placeholder: detected ? "Reported · " + formatTokens.format(detected) : "Unknown" });
    if (detected) context.append(el("small", "The value reported by the provider is used.", "muted"));
    const output = field("Max output tokens", "maxTokens", saved.maxTokens ?? "", { type: "number", min: 1, max: 1_000_000, placeholder: item.profile.protocol === "anthropic" ? "Default (16,384)" : "Provider default" });

    const anthropic = item.profile.protocol === "anthropic";
    const configured = saved.reasoning;
    const graded = configured?.levels?.some(level => !["none", "on"].includes(level));
    const initial = reported || !configured ? "automatic" : configured.reasoningSupported === false ? "unsupported"
      : configured.control === "thinking.type" ? "toggle" : "levels";
    const support = field("Support", "support", initial, { choices: [["automatic", "Automatic"], ...(anthropic ? [] : [["toggle", "On/off switch"]] as ChoiceOption[]), ["levels", "Effort levels"], ["unsupported", "Not supported"]] });
    support.lastElementChild.disabled = reported;
    if (reported) support.append(el("small", "Stated by the provider, so it cannot be changed here.", "muted"));
    const levels = el("div", undefined, "inspector-levels");
    levels.append(...reasoningLevels(anthropic ? "output_config.effort" : "reasoning_effort").map(level => {
      const choice = field(effortLabel(level), "level", graded ? configured!.levels.includes(level) : ["low", "medium", "high"].includes(level), { type: "checkbox" });
      choice.lastElementChild.value = level;
      choice.prepend(choice.lastElementChild);
      return choice;
    }));
    const standard = field("Default reasoning", "default", "default", { choices: [["default", "Auto"]] });
    const syncReasoning = () => {
      const kind = support.lastElementChild.value;
      levels.hidden = kind !== "levels";
      const modes = kind === "toggle" ? ["none", "on"] : kind === "levels" ? [...levels.querySelectorAll<HTMLInputElement>("input:checked")].map(input => input.value)
        : kind === "unsupported" ? [] : initial === "automatic" ? item.reasoning.modes.filter(mode => mode !== "default") : [];
      const chosen = standard.lastElementChild.value === "default" && !standard.dataset.ready ? item.reasoning.default : standard.lastElementChild.value;
      standard.lastElementChild.replaceChildren(...["default", ...modes].map(mode => new Option(effortLabel(mode), mode)));
      standard.lastElementChild.value = modes.includes(chosen) ? chosen : "default";
      standard.lastElementChild.disabled = !modes.length;
      standard.dataset.ready = "true";
    };
    support.lastElementChild.onchange = syncReasoning;
    levels.onchange = syncReasoning;
    syncReasoning();

    const rates = saved.pricing;
    const rate = (label: string, key: PriceKey, value: number | undefined) => field(label, key, value ?? "", { type: "number", min: 0, placeholder: "Not set" });
    const priceFields = el("div", undefined, "fields");
    priceFields.append(rate("Input", "input", rates?.input), rate("Output", "output", rates?.output),
      rate("Cache read", "read", rates?.cache?.read), rate("Cache write", "write", rates?.cache?.write),
      field("Currency", "currency", rates?.currency ?? item.pricing?.currency ?? "USD", { pattern: "[A-Za-z]{3}", title: "Three-letter currency code" }));
    for (const input of priceFields.querySelectorAll<HTMLInputElement>('input[type="number"]')) input.step = "any";
    const shared = item.pricingSource === "config" ? "Currently " + priceText(item) + " from cost.prices in your configuration file. A price here overrides it." : "";

    const capabilities = el("div", undefined, "fields");
    for (const [key, label] of capabilityInfo.slice(1)) {
      const found = item.capabilitySources[key] === "discovered";
      const own = saved.capabilities?.[key];
      const choice = field(label, "capability-" + key, found ? String(item.capabilities[key]) : own === undefined ? "" : String(own),
        { choices: [["", "Unknown"], ["true", "Supported"], ["false", "Not supported"]] });
      choice.lastElementChild.disabled = found;
      if (found) choice.append(el("small", "Reported by the provider", "muted"));
      capabilities.append(choice);
    }
    $("model-inspector-body").replaceChildren(
      group("Identity", name, enabled), group("Limits", context, output), group("Reasoning", support, levels, standard),
      group("Price per 1M tokens", priceFields, el("small", shared || "Used for cost estimates. Penguin never downloads prices.", "muted")), group("Capabilities", capabilities));
    if (locked()) for (const control of $("model-inspector-body").querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")) control.disabled = true;
    const remove = $<HTMLButtonElement>("model-inspector-remove");
    remove.disabled = locked() || lastModel(item);
    remove.title = removeHelp(item);
    const submit = inspectorForm.querySelector<HTMLButtonElement>("[type=submit]")!;
    submit.disabled = locked();
    describeDisabled(submit, lockNote());
    inspectorBaseline = inspectorValues();
    if (!inspector.open) inspector.showModal();
    (focus ? inspectorForm.elements.namedItem(focus) as HTMLElement : $("model-inspector-title")).focus();
  }
  /** Close, or ask once more while there are unsaved edits. */
  function closeInspector() {
    if (inspectorValues() !== inspectorBaseline && !discardArmed) {
      discardArmed = true;
      $("model-inspector-discard").textContent = "Discard changes";
      $("model-inspector-error").textContent = "Unsaved changes. Save them, or choose Discard changes.";
      $("model-inspector-discard").focus();
      return;
    }
    inspector.close();
  }
  inspector.oncancel = event => { event.preventDefault(); closeInspector(); };
  $("model-inspector-close").onclick = $("model-inspector-discard").onclick = closeInspector;
  $("model-inspector-remove").onclick = () => {
    inspector.close();
    removeModel(inspected!);
  };
  inspectorForm.oninput = () => {
    if (!discardArmed) return;
    discardArmed = false;
    $("model-inspector-discard").textContent = "Cancel";
    $("model-inspector-error").textContent = "";
  };
  inspectorForm.onsubmit = async event => {
    event.preventDefault();
    const item = inspected, submit = (event.submitter ?? inspectorForm.querySelector("[type=submit]")) as HTMLButtonElement;
    const error = $("model-inspector-error");
    if (!item || submit.disabled) return;
    const invalid = inspectorForm.querySelector<HTMLInputElement>(":invalid:not(fieldset)");
    if (invalid) {
      error.textContent = (invalid.closest("label")?.firstChild!.textContent ?? "Field") + ": " + invalid.validationMessage;
      return invalid.focus();
    }
    const fields = inspectorForm.elements;
    const value = (name: string) => (fields.namedItem(name) as HTMLInputElement).value.trim();
    const empty = ["input", "output", "read", "write"].every(name => !value(name));
    const support = fields.namedItem("support") as HTMLSelectElement;
    const chosen = value("default") === "default" ? null : value("default");
    const reasoning = support.disabled || support.value === "automatic" ? { default: chosen }
      : support.value === "unsupported" ? { supported: false }
      : support.value === "toggle" ? { toggle: { off: "none", on: "on" }, default: chosen }
      : { supported: true, modes: [...inspectorForm.querySelectorAll<HTMLInputElement>('[name="level"]:checked')].map(input => input.value), default: chosen,
        // Keep a separate off switch that was configured beside the effort levels.
        ...(modelPreference(item.profile, item.id)?.reasoning?.toggle ? { toggle: { off: "none", on: "on" } } : {}) };
    // "Automatic" drops an earlier configuration before the default is applied.
    const clears = !support.disabled && support.value === "automatic" && modelPreference(item.profile, item.id)?.reasoning;
    const capabilities = Object.fromEntries(capabilityInfo.slice(1).filter(([key]) => !(fields.namedItem("capability-" + key) as HTMLSelectElement).disabled)
      .map(([key]) => [key, ({ true: true, false: false } as Record<string, boolean | undefined>)[value("capability-" + key)] ?? null]));
    submit.disabled = true;
    error.textContent = "";
    try {
      await patch(item, { name: value("name"), contextWindow: value("contextWindow"), maxTokens: value("maxTokens"), enabled: (fields.namedItem("enabled") as HTMLInputElement).checked,
        pricing: empty ? null : { input: value("input"), output: value("output"), cache: { read: value("read"), write: value("write") }, currency: value("currency") },
        capabilities, reasoning: clears ? null : reasoning }, item.name + " saved");
      inspector.close();
    } catch (failure) { error.textContent = (failure as Error).message; }
    finally { submit.disabled = locked(); }
  };

  // ---- Page ------------------------------------------------------------------------------
  function renderTools(items: ModelItem[]) {
    $("atelier-toolbar").hidden = !items.length;
    $("model-filters").replaceChildren(...modelFilters.map(([id, label]) => {
      const chip = keyed(button(label, () => { filter = id; render(); }, "filter-chip"), "filter-" + id);
      chip.setAttribute("aria-pressed", String(filter === id));
      return chip;
    }));
    $("atelier-views").replaceChildren(...([["cards", "Cards"], ["matrix", "Reasoning"], ["pricing", "Pricing"]] as Array<[AtelierView, string]>).map(([id, label]) => {
      const tab = keyed(button(label, () => { view = id; render(); }, "filter-chip"), "view-" + id);
      tab.dataset.atelierView = id;
      tab.setAttribute("aria-pressed", String(view === id));
      return tab;
    }));
  }
  function renderDanger() {
    const rows = [
      ...profiles().map(profile => ui.danger("Remove " + profile.label, "Deletes this provider, its saved key and its model settings.", "Confirm removal",
        async () => { explainSelection(await save({ kind: "removeProvider", id: profile.id })); return "Removed."; })),
      ui.danger("Clear fallback order", "Failed requests are reported instead of trying another model.", "Confirm clearing",
        async () => { await save({ kind: "providerFallbacks", fallbacks: [] }); return "Fallback order cleared."; }),
    ];
    for (const { start } of rows) guard(start);
    $("models-danger").replaceChildren(...rows.map(({ row }) => row));
  }
  function render() {
    if (!state.boot) return;
    keepFocus(() => {
      const items = allModels();
      const visible = items.filter(matches);
      const searching = Boolean($<HTMLInputElement>("model-filter-search").value.trim());
      renderTools(items);
      renderHero();
      renderChat();
      const container = $("providers");
      container.hidden = view !== "cards" && items.length > 0;
      $("reasoning-matrix").hidden = view !== "matrix" || !items.length;
      $("pricing-table").hidden = view !== "pricing" || !items.length;
      container.replaceChildren(...profiles().filter(profile => !(searching || filter !== "all") || visible.some(item => item.profile === profile))
        .map(profile => providerSection(profile, visible.filter(item => item.profile === profile), searching)));
      $("reasoning-matrix").replaceChildren(...(view === "matrix" ? [matrix(visible)] : []));
      $("pricing-table").replaceChildren(...(view === "pricing" ? [prices(visible)] : []));
      if (!profiles().length) {
        container.append(statePanel("empty", "No providers configured",
          "Add the providers and models you want available in chat.",
          "Add provider…", () => providerDialog(undefined, { testOnSave: true }),
          { disabled: !native(), disabledTitle: "Available in the desktop app." }));
      } else if (!visible.length) {
        // Without any models the tables are hidden, so the message belongs to the list.
        (view === "cards" || !items.length ? container : view === "matrix" ? $("reasoning-matrix") : $("pricing-table")).replaceChildren(
          statePanel("empty", "No matching models", "Try another search or filter.", "Clear filters", () => {
            filter = "all";
            $<HTMLInputElement>("model-filter-search").value = "";
            render();
          }));
      }
      if (!fallbackForm.dirty()) order = savedOrder();
      renderFallbacks();
      if (!ui.locked("fallback-form")) fallbackForm.rebase();
      // Keep an armed confirmation in place while other parts refresh.
      if (!$("models-danger").querySelector(".armed")) renderDanger();
    });
  }
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  $<HTMLInputElement>("model-filter-search").oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(render, 120);
  };

  return {
    render, inspect,
    renderChat: () => keepFocus(renderChat),
    /** Draw the row a link points to: tables on demand, cards beyond the first page, models behind a filter. */
    reveal(anchor: string) {
      if (!state.boot) return;
      const wanted: AtelierView | null = anchor === "reasoning" ? "matrix" : anchor === "pricing" ? "pricing" : anchor.startsWith("reasoning.") ? "cards" : null;
      if (!wanted) return;
      const item = wanted === "cards" && allModels().find(entry => anchorOf(entry) === anchor);
      if (wanted === "cards" && !item) return;
      if (view === wanted && (!item || document.querySelector('[data-setting-id="models.' + CSS.escape(anchor) + '"]'))) return;
      view = wanted;
      filter = "all";
      $<HTMLInputElement>("model-filter-search").value = "";
      if (item) expanded.add(item.profile.id);
      render();
    },
    entities: () => allModels().map(item => ({ title: item.name, section: "Models · " + item.profile.label, terms: item.id + " reasoning model",
      tags: ["model", "global", ...(item.enabled ? [] : ["disabled"])], run: () => navigate("models", anchorOf(item)) })),
  };
}
