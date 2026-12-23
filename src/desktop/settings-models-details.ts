import { reasoningSources } from "./settings-models-data.js";
import type { ModelCapabilities } from "../llm/models.js";
import type { ReasoningMode } from "../llm/reasoning.js";
import type { DesktopModelPreference } from "./providers.js";
import type { ChoiceOption } from "./renderer-types.js";
import type { ModelAtelierDeps, ModelData, ModelItem, PriceKey } from "./settings-models-data.js";

// One model in detail: the facts and reasoning controls that its card, the tables, the default
// model and the open chat share, and the inspector that edits everything saved for it.

type SpecRow = [name: string, value: string, note?: string];

const capabilityInfo: Array<[name: keyof ModelCapabilities, label: string, symbol: string]> = [["reasoning", "Reasoning", "reason"], ["tools", "Tools", "hook"], ["images", "Images", "artifacts"], ["cache", "Prompt cache", "drafts"]];

export type ModelDetailsUi = ReturnType<typeof mountModelDetails>;

export function mountModelDetails(deps: ModelAtelierDeps, {
  native, locked, anchorOf, priceText, patch, setReasoning, configure, lastModel, removeHelp, removeModel,
}: ModelData) {
  const {
    $, el, button, icon, field, modelPreference, formatModelName, formatTokens, effortLabel, reasoningLevels, describeDisabled,
  } = deps;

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

  return { keyed, keepFocus, key, guard, capabilityRail, modeChips, reasoningRow, spec, specRows, inspect };
}
