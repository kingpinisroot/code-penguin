import type { OnboardingDeps, OnboardingUi } from "./onboarding-ui.js";
import type { ProviderProfile } from "./renderer-types.js";

// The model step of the setup wizard: saved providers, their connection tests and the default model.

type ModelStepDeps = Pick<OnboardingDeps,
  "$" | "el" | "button" | "field" | "statePanel" | "statusChip" | "state" | "profiles" | "providerDialog" |
  "testProviderConnection" | "modelOptions" | "choices" | "save"> & {
  onboardingUi: OnboardingUi;
  onboardingDetectedSet(): Set<string>;
  renderOnboardingWizard(): void;
  onboardingStatusLine(): void;
};

export function mountOnboardingModelStep(deps: ModelStepDeps) {
  const { $, el, button, field, statePanel, statusChip, state, profiles, providerDialog, testProviderConnection, modelOptions, choices,
    save, onboardingUi, onboardingDetectedSet, renderOnboardingWizard, onboardingStatusLine } = deps;

  async function runOnboardingProviderTest(profile: ProviderProfile) {
    const controller = new AbortController();
    onboardingUi.testController?.abort();
    onboardingUi.testController = controller;
    for (const [id, result] of onboardingUi.testResults) {
      if (result.state === "loading") onboardingUi.testResults.delete(id);
    }
    onboardingUi.testResults.set(profile.id, { state: "loading", text: "Testing connection…" });
    onboardingUi.status = "Testing connection…";
    onboardingUi.error = "";
    renderOnboardingWizard();
    const result = await testProviderConnection(profile, controller.signal);
    if (controller.signal.aborted || !onboardingUi.wizardOpen) return;
    onboardingUi.testResults.set(profile.id, result);
    if (onboardingUi.step !== 1) return;
    onboardingUi.status = result.state === "active" ? result.text : "";
    onboardingUi.error = result.state === "active" ? "" : result.text;
    renderOnboardingWizard();
    if (document.activeElement === $("onboarding").querySelector(".onboarding-dialog")) {
      $<HTMLElement | null>("onboarding-test-" + profile.id)?.focus({ preventScroll: true });
    }
  }

  function openOnboardingProviderDialog(profile?: ProviderProfile) {
    if (!state.boot?.native || onboardingUi.pending) return;
    if (!onboardingUi.wizardOpen) return providerDialog(profile, { testOnSave: true });
    providerDialog(profile, {
      onSaved(savedProfile) {
        if (!onboardingUi.wizardOpen) return;
        onboardingUi.modelDraft = { provider: savedProfile.id, model: savedProfile.models?.[0] };
        void runOnboardingProviderTest(savedProfile);
        $("dialog").addEventListener("close", () => $<HTMLElement | null>("onboarding-default-provider")?.focus(), { once: true });
      },
    });
  }

  async function saveOnboardingDefault() {
    if (onboardingUi.pending) return false;
    const provider = $<HTMLSelectElement | null>("onboarding-default-provider")?.value;
    const model = $<HTMLSelectElement | null>("onboarding-default-model")?.value;
    if (!provider || !model) {
      onboardingUi.error = "Choose a provider and model.";
      onboardingStatusLine();
      return false;
    }
    onboardingUi.modelDraft = { provider, model };
    const defaults = state.boot!.preferences.defaults ?? {};
    if (provider === defaults.provider && model === defaults.model) return true;
    onboardingUi.pending = true;
    onboardingUi.status = "Saving default model…";
    onboardingUi.error = "";
    renderOnboardingWizard();
    try {
      await save({ kind: "defaults", provider, model, maxTurns: defaults.maxTurns ?? "" });
      onboardingUi.status = `Default model saved: ${model}.`;
      return true;
    } catch (error) {
      onboardingUi.error = (error as Error).message;
      onboardingUi.status = "";
      return false;
    } finally {
      onboardingUi.pending = false;
      renderOnboardingWizard();
    }
  }

  function renderOnboardingModelStep(body: HTMLElement) {
    body.append(el("h2", "Connect a provider and model"),
      el("p", "Choose from configured providers, test their connection, and save a default model. You can add more providers later in Settings."));
    const list = profiles();
    if (!list.length) {
      const detected = onboardingDetectedSet().has("model");
      body.append(statePanel("empty", detected ? "Configured model detected" : "No provider configured",
        detected ? `Continue with ${state.boot!.defaults.model} or add a provider.`
          : "Add a provider and model IDs. A connection test runs after saving.",
        "Add provider…", () => openOnboardingProviderDialog(),
        { id: "onboarding-no-provider", disabled: !state.boot!.native, disabledTitle: "Available in the desktop app." }));
    } else {
      const defaults = onboardingUi.modelDraft ?? state.boot!.preferences.defaults ?? {};
      const providerValue = defaults.provider && list.some((item) => item.id === defaults.provider) ? defaults.provider : list[0].id;
      const providerField = field("Default provider", "onboardingProvider", providerValue, {
        choices: list.map((profile) => [profile.id, profile.label]),
      });
      const providerSelect = providerField.lastElementChild;
      providerSelect.id = "onboarding-default-provider";
      providerSelect.disabled = onboardingUi.pending;
      const modelField = field("Default model", "onboardingModel", defaults.model ?? "", {
        choices: modelOptions(providerValue),
      });
      const modelSelect = modelField.lastElementChild;
      modelSelect.id = "onboarding-default-model";
      modelSelect.disabled = onboardingUi.pending;
      choices(modelSelect, modelOptions(providerSelect.value), defaults.model ?? modelOptions(providerSelect.value)[0]?.[0] ?? "");
      modelSelect.onchange = () => {
        onboardingUi.modelDraft = { provider: providerSelect.value, model: modelSelect.value };
      };
      providerSelect.onchange = () => {
        choices(modelSelect, modelOptions(providerSelect.value));
        (modelSelect.onchange as () => void)();
      };
      const defaultsRow = el("div", undefined, "onboarding-defaults");
      defaultsRow.append(providerField, modelField);
      body.append(defaultsRow);
      const actions = el("div", undefined, "onboarding-inline-actions");
      const saveDefault = button("Save default model", () => void saveOnboardingDefault(), "primary");
      saveDefault.id = "onboarding-save-default";
      saveDefault.disabled = onboardingUi.pending;
      const addProvider = button("Add provider…", () => openOnboardingProviderDialog());
      addProvider.id = "onboarding-add-provider";
      addProvider.disabled = onboardingUi.pending || !state.boot!.native;
      if (!state.boot!.native) {
        addProvider.title = "Available in the desktop app.";
        addProvider.setAttribute("aria-description", addProvider.title);
      }
      actions.append(saveDefault, addProvider);
      body.append(actions);

      for (const profile of list) {
        const card = el("div", undefined, "onboarding-provider");
        card.dataset.onboardingProvider = profile.id;
        const result = onboardingUi.testResults.get(profile.id);
        const header = el("header");
        header.append(el("strong", profile.label));
        if (result) header.append(statusChip(result.state === "loading" ? "needs-setup" : result.state, undefined,
          result.state === "loading" ? "Testing…" : result.state === "active" ? "Connected" : result.state === "unavailable" ? "Unavailable" : "Failed"));
        card.append(header);
        card.append(el("small", profile.baseUrl || "No base URL configured."));
        card.append(el("small", profile.models?.length ? profile.models.join(", ") : "No models listed."));
        const row = el("div", undefined, "onboarding-inline-actions");
        const test = button("Test connection", () => void runOnboardingProviderTest(profile));
        test.id = "onboarding-test-" + profile.id;
        test.dataset.onboardingTest = profile.id;
        test.disabled = onboardingUi.pending || result?.state === "loading";
        const edit = button("Edit", () => openOnboardingProviderDialog(profile));
        edit.disabled = onboardingUi.pending || !state.boot!.native || result?.state === "loading";
        if (!state.boot!.native) edit.title = "Available in the desktop app.";
        row.append(test, edit);
        card.append(row);
        const status = el("p", undefined, "provider-refresh-status");
        status.setAttribute("role", "status");
        if (result) {
          status.textContent = result.text;
          status.dataset.state = result.state;
        }
        card.append(status);
        body.append(card);
      }
    }
    body.append(el("p", state.boot!.keyStorage
      ? "API keys are stored in your system keyring."
      : "The system keyring is unavailable. API keys cannot be stored securely until it is unlocked.", "onboarding-note"));
  }

  return { openOnboardingProviderDialog, saveOnboardingDefault, renderOnboardingModelStep };
}
