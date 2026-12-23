import { reasoningSources } from "./settings-models-data.js";
import type { ReasoningMode } from "../llm/reasoning.js";
import type { ProviderProfile } from "./renderer-types.js";
import type { ConnectionTest, ModelAtelierDeps, ModelData, ModelItem, ProviderStatus } from "./settings-models-data.js";
import type { ModelDetailsUi } from "./settings-models-details.js";

// The model lists: a section for each provider with its actions and the cards of its models, and
// the reasoning and price tables across all providers.

/** Result of the last connection test, kept in local storage and therefore unchecked. */
interface SavedTest { state?: string; at?: number }
/** Changes in a model list: a refresh reports `added` and `updated` models, a connection test `unlisted` and `available` ones. */
interface ModelDiff { added?: string[]; updated?: string[]; unlisted?: string[]; available?: string[] }

const testKey = "penguin.providerTests";
// Cards a provider shows before "Show all models".
const cardLimit = 24;

export type ModelListsUi = ReturnType<typeof mountModelLists>;

export function mountModelLists(deps: ModelAtelierDeps, {
  modelsOf, isDefault, locked, anchorOf, price, explainSelection, patch, quietly, setReasoning, makeDefault, lastModel, removeHelp, removeModel,
}: ModelData, { keyed, key, guard, capabilityRail, reasoningRow, spec, specRows, inspect }: ModelDetailsUi, render: () => void) {
  const {
    $, el, button, icon, state, ui, request, save, notice, modal, editorButton, profiles, desktopModelName, effortLabel, providerDialog,
    modelSettingsDialog, testProviderConnection, statusChip, reloadBoot, syncControls, modelFamilyLogo,
  } = deps;
  // By provider ID: sections that show all their cards, changes in the model list, and status lines.
  const expanded = new Set<string>(), diffs = new Map<string, ModelDiff>(), statuses = new Map<string, ProviderStatus>();

  // ---- Cards ------------------------------------------------------------------
  function enableSwitch(item: ModelItem) {
    const toggle = keyed(button("", () => quietly(patch(item, { enabled: !item.enabled }, item.name + (item.enabled ? " disabled" : " enabled"))), "capability-toggle"), key(item, "enable"));
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-checked", String(item.enabled));
    toggle.setAttribute("aria-label", "Offer " + item.name + " in pickers and fallbacks");
    return guard(toggle);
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

  return { expanded, providerSection, matrix, prices };
}
