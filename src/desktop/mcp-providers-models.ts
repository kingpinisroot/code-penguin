import type { ModelReasoningOptions } from "../llm/models.js";
import type { ReasoningLevel } from "../llm/reasoning.js";
import type { McpProvidersDeps } from "./mcp-providers-types.js";
import type { ChoiceOption, ProviderProfile, RequestFailure } from "./renderer-types.js";

// Model providers: the connection test, the dialogs that add or edit a provider, pick from the
// models it offers and change the settings of one model, and the Models & Providers page
// (settings-models-ui.ts) that opens them.

interface ProviderTestResult {
  ok?: boolean;
  id?: string;
  error?: string;
  durationMs?: number;
  models?: string[];
}

interface DiscoveredModels {
  models: string[];
  /** Display names by model ID. */
  names?: Record<string, string>;
}

type DiscoverModelsResult = DiscoveredModels & { ok: boolean; error?: string };

/** What the provider reports about reasoning. The detected context window is one level up, on `discovered`. */
type AdvertisedReasoning = ModelReasoningOptions;

interface ConnectionTestOutcome {
  state: "active" | "error" | "unavailable";
  text: string;
  models?: string[];
}

interface ProviderDialogOptions {
  testOnSave?: boolean;
  suggestion?: { label: string; baseUrl: string; model: string };
  /** Replaces the connection test after saving. */
  onSaved?: (profile: ProviderProfile) => void;
}

const providerPresets: ReadonlyArray<readonly [label: string, url: string]> = [
  ["OpenAI", "https://api.openai.com/v1"], ["Anthropic", "https://api.anthropic.com/v1"], ["DeepSeek", "https://api.deepseek.com"],
  ["OpenRouter", "https://openrouter.ai/api/v1"], ["Ollama", "http://localhost:11434/v1"], ["LM Studio", "http://localhost:1234/v1"],
];

function validProviderUrl(value: string) {
  if (value.length > 2000 || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || /[?#]/.test(url.href)) return false;
  return url.protocol === "https:" || (url.protocol === "http:" &&
    /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\])$/.test(url.hostname));
}

export function mountModelProviders(deps: McpProvidersDeps) {
  const {
    $, el, button, icon, state, request, notice, savedNotice, statePanel, modal, field, editorButton, mountModelAtelier, settingsUi,
    selectSettings, selectedSection, settingsBusy, describeDisabled, catalogUi, save, saveRunDefaults, reloadBoot, syncControls, profiles,
    modelPreference, desktopModelName, formatModelName, modelFamilyLogo, formatTokens, effortLabel, reasoningLevels, providerRuntime,
    displayText, effort, choices, modelOptions, show, statusChip,
  } = deps;

  // ---- Connection test ----------------------------------------------------
  async function testProviderConnection(profile: ProviderProfile, signal?: AbortSignal): Promise<ConnectionTestOutcome> {
    try {
      const result = await request<ProviderTestResult | null>(`/api/providers/${encodeURIComponent(profile.id)}/test`, "POST", {}, false, signal);
      const ok = result?.ok === true && result.id === profile.id;
      const parts = [ok ? "Connection successful." : result?.error || "Connection failed."];
      if (Number.isFinite(result?.durationMs)) parts.push(`${Math.round(result!.durationMs!)} ms`);
      const models = ok && Array.isArray(result.models) ? result.models : undefined;
      if (models) parts.push(`${models.length} model${models.length === 1 ? "" : "s"}`);
      return { state: ok ? "active" : "error", text: parts.join(" · "), ...(models ? { models } : {}) };
    } catch (error) {
      return { state: (error as RequestFailure).status === 501 ? "unavailable" : "error", text: (error as RequestFailure).message || "Connection test failed." };
    }
  }

  // ---- Models & Providers page --------------------------------------------
  const atelier = mountModelAtelier({ $, el, button, icon, state, ui: settingsUi, request, save, saveDefaults: saveRunDefaults, notice, savedNotice, modal, field, editorButton,
    profiles, modelPreference, desktopModelName, formatModelName, formatTokens, effortLabel, reasoningLevels, providerDialog, modelSettingsDialog,
    testProviderConnection, statusChip, statePanel, reloadBoot, syncControls, settingsBusy: () => settingsBusy(), describeDisabled, modelFamilyLogo,
    navigate: selectSettings,
    // The current chat keeps its own model and reasoning; the strip drives the composer's controls.
    chat() {
      if (!state.session?.id || !providerRuntime()) return null;
      const apply = (id: string, value: string) => {
        $<HTMLSelectElement>(id).value = value;
        $(id).dispatchEvent(new Event("change"));
      };
      return {
        title: displayText(state.session.title), provider: $<HTMLSelectElement>("provider").value, model: $<HTMLSelectElement>("model").value, data: effort.data, mode: $<HTMLSelectElement>("reasoning-mode").value,
        busy: Boolean(state.busy || state.operation || effort.saving),
        setReasoning: mode => apply("reasoning-mode", mode),
        setModel(provider, model) {
          $<HTMLSelectElement>("provider").value = provider;
          choices($<HTMLSelectElement>("model"), modelOptions(provider), model);
          $("model").dispatchEvent(new Event("change"));
        },
        open() {
          show("chat");
          $<HTMLDetailsElement>("model-picker").open = true;
          ($("model-picker").firstElementChild as HTMLElement).focus();
        },
      };
    } });
  let suggestedFor: string | undefined;
  const renderProviders = () => {
    atelier.render();
    // Quick setup lists only models that no provider has yet.
    const models = JSON.stringify(profiles().map(profile => [profile.baseUrl, profile.models]));
    if (models === suggestedFor || selectedSection()?.dataset.settings !== "models") return;
    suggestedFor = models;
    catalogUi.open();
  };

  // ---- Provider dialog ----------------------------------------------------
  function providerModelPicker({ models, names }: DiscoveredModels, input: HTMLTextAreaElement, apply: () => void) {
    const panel = el("div", undefined, "provider-picker");
    const search = el("input");
    search.type = "search";
    search.placeholder = "Search models";
    search.setAttribute("aria-label", search.placeholder);
    search.onkeydown = event => { if (event.key === "Enter") event.preventDefault(); };
    const existing = new Set(input.value.split(/[\n,]+/).map(id => id.trim()).filter(Boolean));
    const selected = new Set(existing);
    const results = el("div", undefined, "provider-results");
    const actions = el("div", undefined, "provider-presets");
    const use = button("", () => {
      input.value = [...existing].filter(id => selected.has(id)).concat(models.filter(id => !existing.has(id) && selected.has(id))).join("\n");
      apply();
    }, "primary");
    function count() {
      use.textContent = `Use ${selected.size} model${selected.size === 1 ? "" : "s"}`;
    }
    const rows = models.map(id => {
      const row = el("label");
      const text = el("span", id);
      const name = names && Object.hasOwn(names, id) && names[id];
      if (name && name !== id) text.append(el("small", name, "muted"));
      const check = el("input");
      check.type = "checkbox";
      check.checked = existing.has(id);
      check.onchange = () => {
        if (check.checked) selected.add(id);
        else selected.delete(id);
        count();
      };
      row.append(text, check);
      results.append(row);
      return { row, check, id, match: text.textContent!.toLowerCase() };
    });
    const empty = el("small", "No matching models.", "muted");
    empty.hidden = true;
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      for (const { row, match } of rows) row.hidden = !match.includes(query);
      empty.hidden = rows.some(({ row }) => !row.hidden);
      results.scrollTop = 0;
    };
    function select(checked: boolean) {
      for (const { row, check } of rows) {
        if (checked && row.hidden) continue;
        check.checked = checked;
        (check.onchange as () => void)();
      }
    }
    actions.append(button("Select all shown", () => select(true)), button("Clear", () => select(false)), use);
    count();
    panel.append(search, results, empty, actions);
    return panel;
  }

  function providerDialog(item?: ProviderProfile, options: ProviderDialogOptions = {}) {
    const id = item?.id ?? "profile-" + crypto.randomUUID();
    // A catalog suggestion only fills in the form. Nothing is saved before the user does.
    const { suggestion } = options;
    const name = field("Provider name", "label", item?.label ?? suggestion?.label, { required: true });
    const baseUrl = field("Base URL", "baseUrl", item?.baseUrl ?? suggestion?.baseUrl, { type: "url", required: true, placeholder: "https://example.com/v1" });
    const apiKey = field("API key", "key", "", { type: "password", placeholder: item?.hasKey ? "Saved in keyring" : "Optional for endpoints without authentication" });
    const models = field("Model IDs", "models", [...new Set([...(item?.models ?? []), ...(item?.disabledModels ?? []), ...(suggestion ? [suggestion.model] : [])])].join("\n"), { multiline: true, required: true, placeholder: "One model ID per line" });
    const inputs = [name, baseUrl, apiKey, models].map(wrap => wrap.lastElementChild);
    const [nameInput, urlInput, keyInput, modelsInput] =
      inputs as [HTMLInputElement, HTMLInputElement, HTMLInputElement, HTMLTextAreaElement];
    const test = field("Test the connection after saving", "testOnSave", options.testOnSave || !item, { type: "checkbox" });
    test.prepend(test.lastElementChild);
    if (options.onSaved) test.hidden = true;
    const review = el("p", undefined, "muted");
    const endpoint: HTMLElement[] = [name, baseUrl];
    if (!item) {
      const presets = el("div", undefined, "provider-presets");
      presets.setAttribute("role", "group");
      presets.setAttribute("aria-label", "Fill in a known endpoint");
      presets.append(...providerPresets.map(([label, url]) => button(label, () => {
        // Replace values from another preset, never a name the user typed.
        if (!nameInput.value.trim() || providerPresets.some(([preset]) => preset === nameInput.value)) nameInput.value = label;
        urlInput.value = url;
        resetPicker();
        $("dialog-body").querySelector<HTMLInputElement>('[name="key"]')!.focus();
      }, "filter-chip")));
      endpoint.unshift(presets);
    }
    const credentials = [apiKey];
    if (item?.hasKey) {
      apiKey.append(el("small", "Enter a key for the new endpoint if you change the base URL.", "muted"));
      const clear = field("Clear saved API key", "clearKey", false, { type: "checkbox" });
      clear.prepend(clear.lastElementChild);
      credentials.push(clear);
    }
    const status = el("small", undefined, "muted");
    status.setAttribute("role", "status");
    const picker = el("div");
    let pending: AbortController | undefined;
    function resetPicker() {
      pending?.abort();
      pending = undefined;
      picker.replaceChildren();
      status.textContent = "";
      sync();
    }
    const fetchModels = button("Fetch models", async () => {
      resetPicker();
      pending = new AbortController();
      const { signal } = pending;
      fetchModels.disabled = true;
      status.textContent = "Fetching models…";
      try {
        const clear = list.querySelector<HTMLInputElement>('[name="clearKey"]')?.checked;
        const result = await request<DiscoverModelsResult>("/api/providers/models/discover", "POST", {
          baseUrl: urlInput.value, id: item?.id, key: keyInput.value.trim() || (clear ? "" : undefined),
        }, false, signal);
        if (signal.aborted || !list.isConnected || !$<HTMLDialogElement>("dialog").open) return;
        if (!result.ok) throw new Error(result.error);
        status.textContent = "";
        picker.append(providerModelPicker(result, modelsInput, () => {
          resetPicker();
          modelsInput.focus();
        }));
        picker.querySelector("input")!.focus();
      } catch (error) {
        if (!signal.aborted) status.textContent = (error as RequestFailure).message;
      } finally {
        if (!signal.aborted) {
          pending = undefined;
          sync();
        }
      }
    }, "provider-fetch");
    const tools = el("div", undefined, "provider-presets");
    tools.append(fetchModels, status);
    for (const input of [urlInput, keyInput, modelsInput, ...credentials.slice(1)]) input.addEventListener("input", resetPicker);
    const steps: ReadonlyArray<readonly [title: string, nodes: HTMLElement[], ready: () => unknown]> = [["Endpoint", endpoint, () => nameInput.value.trim() && urlInput.validity.valid],
      ["Credentials", credentials, () => urlInput.validity.valid && urlInput.value], ["Models", [tools, picker, models], () => modelsInput.value.trim()],
      ["Test and review", [review, test], () => nameInput.value.trim() && urlInput.validity.valid && modelsInput.value.trim()]];
    const list = el("ol", undefined, "provider-steps");
    list.append(...steps.map(([title, nodes], index) => {
      const step = el("li");
      const heading = el("div", undefined, "provider-step-title");
      heading.append(el("span", String(index + 1).padStart(2, "0"), "row-index"), el("strong", title));
      step.append(heading, ...nodes);
      return step;
    }));
    function sync() {
      fetchModels.disabled = Boolean(pending) || !validProviderUrl(urlInput.value);
      steps.forEach(([, , ready], index) => { (list.children[index] as HTMLLIElement).dataset.state = ready() ? "done" : "open"; });
      const count = modelsInput.value.split("\n").filter(line => line.trim()).length;
      const host = URL.canParse(urlInput.value) ? new URL(urlInput.value).host : "";
      review.textContent = host && count ? `${nameInput.value.trim() || "This provider"} will use ${host} with ${count} model${count === 1 ? "" : "s"}.${!test.hidden && (test.firstElementChild as HTMLInputElement).checked ? " The connection is tested after saving, because the key is read from the keyring." : ""}`
        : "Enter an endpoint and at least one model ID.";
    }
    list.oninput = event => { if (!picker.contains(event.target as Node | null)) sync(); };
    $("dialog").addEventListener("close", () => pending?.abort(), { once: true });
    sync();
    modal(item ? "Edit provider" : "Add provider", "Save provider", async (form) => {
      const { testOnSave, ...values } = Object.fromEntries(form);
      // The list shows disabled models too, so leaving one out removes it.
      await save({ ...values, kind: "provider", id, clearKey: form.has("clearKey"), includeDisabled: true });
      const savedProfile = profiles().find((profile) => profile.id === id);
      if (!savedProfile) return;
      if (options.onSaved) options.onSaved(savedProfile);
      else if (testOnSave) {
        void testProviderConnection(savedProfile).then(result => {
          if (!profiles().includes(savedProfile)) return;
          notice(`${savedProfile.label} saved. ${result.text}`, result.state === "active" ? "success" : "warning");
        });
      }
    }, [list], state.boot!.keyStorage ? undefined : "Unlock a system keyring to save an API key.");
  }

  // ---- Model settings -----------------------------------------------------
  function modelSettingsDialog(profile: ProviderProfile) {
    const model = field("Model", "model", profile.models[0], { choices: modelOptions(profile.id) });
    const id = el("code");
    const name = field("Display name", "name", "", { title: "Optional. The model ID is used for API requests." });
    name.lastElementChild.maxLength = 160;
    const contextWindow = field("Context window (tokens)", "contextWindow", "", {
      type: "number", min: 1, placeholder: "Not detected",
    });
    const maxTokens = field("Max output tokens", "maxTokens", "", {
      type: "number", min: 1, max: 1_000_000,
      placeholder: profile.protocol === "anthropic" ? "Default (16,384)" : "Provider default",
    });
    const mapping = profile.protocol === "anthropic" ? "output_config.effort" : "reasoning_effort";
    const modes: ChoiceOption[] = [["automatic", "Automatic"], ["manual", "Manual"]];
    if (profile.protocol !== "anthropic") modes.push(["thinking", "Thinking on/off"]);
    const control = field("Reasoning support", "mode", "automatic", { choices: modes });
    const thinkingNote = el("p", "On sends thinking.type = enabled. Off sends thinking.type = disabled.", "muted");
    const detected = el("p", undefined, "muted");
    const levels = el("fieldset", undefined, "model-effort-levels");
    const modelInput = model.lastElementChild;
    const controlInput = control.lastElementChild;
    const nameInput = name.lastElementChild;
    const contextInput = contextWindow.lastElementChild;
    function showLevels(selected: readonly ReasoningLevel[] = []) {
      const manual = controlInput.value === "manual";
      thinkingNote.hidden = controlInput.value !== "thinking";
      levels.hidden = !manual;
      levels.replaceChildren(el("legend", "Effort levels supported by this model"));
      if (!manual) return;
      for (const level of reasoningLevels(mapping)) {
        const item = field(effortLabel(level), "level", selected.includes(level), { type: "checkbox" });
        item.lastElementChild.value = level;
        item.prepend(item.lastElementChild);
        levels.append(item);
      }
      levels.append(el("small", "Select the levels documented for this model. Leave all unchecked to use model-controlled effort.", "muted"));
    }
    function showModel() {
      id.textContent = modelInput.value;
      const saved = modelPreference(profile, modelInput.value);
      const advertised: AdvertisedReasoning | undefined = saved?.discovered?.reasoning;
      const detectedContextWindow = saved?.discovered?.contextWindow;
      nameInput.value = saved?.name ?? "";
      nameInput.placeholder = saved?.discovered?.name || formatModelName(modelInput.value);
      // The DOM turns numbers into text.
      contextInput.value = (saved?.contextWindow ?? "") as string;
      maxTokens.lastElementChild.value = (saved?.maxTokens ?? "") as string;
      contextInput.placeholder = detectedContextWindow
        ? `Detected: ${formatTokens.format(detectedContextWindow)}`
        : "Not detected; enter a limit";
      controlInput.value = saved?.reasoning?.control === "thinking.type" && profile.protocol !== "anthropic"
        ? "thinking" : saved?.reasoning ? "manual" : "automatic";
      detected.textContent = advertised?.levels.length
        ? `Provider advertises ${advertised.levels.map(effortLabel).join(", ")}.`
        : advertised && !advertised.levelsUnknown ? "The provider advertises no configurable effort levels."
        : "Refresh the model list to check for published capabilities.";
      controlInput.disabled = Boolean(advertised && !advertised.levelsUnknown);
      if (controlInput.disabled) controlInput.value = "automatic";
      showLevels(saved?.reasoning?.levels);
    }
    modelInput.onchange = showModel;
    controlInput.onchange = () => showLevels(modelPreference(profile, modelInput.value)?.discovered?.reasoning?.levels);
    showModel();
    modal(`Models for ${profile.label}`, "Save model settings", (form) =>
      save({ ...Object.fromEntries(form), mode: controlInput.value, kind: "providerModelSettings", id: profile.id, levels: form.getAll("level") }),
      [model, id, name, contextWindow, maxTokens, control, detected, thinkingNote, levels]);
  }

  return { atelier, renderProviders, testProviderConnection, providerDialog };
}
