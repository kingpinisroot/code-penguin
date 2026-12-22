export function mountRuntimePicker(deps) {
  const {
    $, el, button, icon, state, request, notice, shortcut, ariaShortcut, desktopModelName, previewLinks,
    syncNextRunNote, syncDefaultPermission, activeProject, runtimeNames, pendingHandoff, activeRuntime,
    runtimeInfo, vendorDrafts, vendorKey, catalogKey, catalog, providerRuntime, sessionRuntime,
    worktreeBadge, focusComposer, syncPromptContext, modelOptions, choices, syncReasoningControls,
    renderModel, projectContext, fitComposerMenus, scheduleDraftSave,
  } = deps;

  let providerModelOps = 0;

  function runtimeLogo(id) {
    const logo = icon(id);
    logo.classList.add("runtime-logo");
    logo.dataset.runtimeId = id;
    return logo;
  }

  const modelFamilies = [
    ["claude", /^(claude|fable|opus|sonnet|haiku)(?=\d|$)/],
    ["brand-moonshot", /^(kimi|moonshot)(?=\d|$)/],
    ["brand-openai", /^(gpt|o[134]|chatgpt|codex|astra|luna|sol|terra)(?=\d|$)/],
    ["brand-gemini", /^(gemini|gemma)(?=\d|$)/],
    ["brand-deepseek", /^deepseek(?=\d|$)/],
    ["brand-qwen", /^(qwen|qwq)(?=\d|$)/],
    ["brand-meta", /^llama(?=\d|$)/],
    ["brand-mistral", /^(mistral|mixtral|codestral|devstral)(?=\d|$)/],
    ["brand-xai", /^grok(?=\d|$)/],
    ["brand-glm", /^(glm|chatglm)(?=\d|$)/],
    ["brand-subq", /^(subq|savant)(?=\d|$)/],
    ["brand-tencent", /^(tencent|tencentcloud|hunyuan)(?=\d|$)/],
    ["brand-nvidia", /^(nvidia|nemotron)(?=\d|$)/],
    ["brand-kilo", /^(kilo|kilocode)(?=\d|$)/],
    ["brand-amazon", /^(amazon|aws|bedrock|nova)(?=\d|$)/],
    ["brand-sensenova", /^(sensenova|sensetime)(?=\d|$)/],
    ["brand-baidu", /^(baidu|ernie)(?=\d|$)/],
    ["brand-huawei", /^(huawei|huaweicloud|pangu)(?=\d|$)/],
  ];

  function modelFamilyLogo(modelId, modelName, fallback = activeRuntime()) {
    // Prefer the model over the hosting namespace (e.g. opencode/deepseek-v3).
    const parts = (modelId || "").split("/");
    for (const source of [parts.pop(), modelName, ...parts.reverse()]) {
      const tokens = (source || "").toLowerCase().split(/[^a-z0-9]+/);
      const family = modelFamilies.find(([, pattern]) => tokens.some(token => pattern.test(token)));
      if (family) return family[0];
    }
    return fallback;
  }

  const vendorSelection = () => vendorDrafts.get(vendorKey()) ?? (pendingHandoff() ? undefined : state.session?.settings?.runtimeSelection);

  function vendorModels() {
    const config = !pendingHandoff() && state.session?.settings?.runtimeConfiguration;
    return catalog()?.models ?? config?.models?.map((model) => ({
      ...model, defaultModel: model.id === config.model,
      efforts: model.id === config.model ? config.efforts.map(({ id }) => id) : [],
      defaultEffort: config.effort,
    })) ?? [];
  }

  // A restored chat may have a selection before its vendor catalog has loaded.
  function vendorModes(model, selection = vendorSelection()) {
    const models = catalog()?.models;
    const row = models?.find(item => item.id === model);
    const saved = !models && selection?.model === model;
    const runtime = activeRuntime();
    return {
      ...(selection?.fast && (runtime === "claude" || runtime === "codex") &&
        (saved || (row?.fast && !row.fast.unavailable)) ? { fast: true } : {}),
      ...(selection?.ultracode && runtime === "claude" && (saved || row?.ultracode) ? { ultracode: true } : {}),
    };
  }

  function renderVendorModes() {
    const runtime = activeRuntime();
    const model = ["claude", "codex"].includes(runtime) ? $(runtime + "-model").value : "";
    const row = catalog()?.models?.find(item => item.id === model);
    const modes = vendorModes(model);
    for (const mode of ["fast", "ultracode"]) {
      const control = $("picker-" + mode);
      const unavailable = mode === "fast" && row?.fast?.unavailable;
      control.parentElement.hidden = !row?.[mode] || (mode === "ultracode" && runtime !== "claude");
      control.disabled = Boolean(state.busy || state.operation || unavailable);
      control.setAttribute("aria-checked", String(Boolean(modes[mode])));
    }
    $("fast-note").textContent = [row?.fast?.note, row?.fast?.unavailable].filter(Boolean).join(" ");
  }

  function renderVendorSelection() {
    const { id, label } = runtimeInfo();
    const selection = vendorSelection();
    const models = vendorModels();
    const selected = models.find((item) => selection?.model ? item.id === selection.model : item.defaultModel);
    const model = $(id + "-model");
    const effort = $(id + "-effort");
    choices(model, [["", sessionRuntime() ? "Use session setting" : label + " default"],
      ...models.map(({ id, name }) => [id, name])], selection?.model || selected?.id);
    const levels = selected?.efforts ?? [];
    const labels = pendingHandoff() ? undefined : state.session?.settings?.runtimeConfiguration?.efforts;
    choices(effort, [["default", sessionRuntime() ? "Use session setting" : "Auto"],
      ...levels.filter((key) => key !== "default").map((key) =>
        [key, labels?.find(({ id }) => id === key)?.name ?? deps.effortLabel(key)])], selection?.effort);
    model.disabled = state.busy || !models.length;
    effort.disabled = state.busy || !selected;
    $(id + "-model-note").textContent = selection?.model && models.length && !selected
      ? "Saved model unavailable. Choose a model before sending."
      : sessionRuntime() && selected && !selected.defaultModel
        ? "Reasoning choices update after the model changes on the next turn."
        : selection?.effort && selection.effort !== effort.value && models.length ? "Saved effort unavailable. Using the default." : "";
    return { selected, effort };
  }

  function runtimeError(runtime, message) {
    const login = state.runtimes.find(({ id }) => id === runtime)?.loginCommand;
    return login && /auth|sign[ -]?in|log ?in|credentials|api key|401|403/i.test(message)
      && !message.includes(login) ? message + " Run " + login + ", then retry." : message;
  }

  async function loadRuntimeModels() {
    const runtime = activeRuntime();
    const projectId = activeProject()?.id;
    if (!projectId || !runtimeInfo()?.installed) return;
    if (catalog()?.loading) return catalog().ready;
    const params = new URLSearchParams({ projectId });
    if (state.session?.id && !pendingHandoff()) params.set("session", state.session.id);
    const pending = { key: catalogKey(), loading: true, models: catalog()?.models };
    state.catalog = pending;
    if (pendingHandoff()) pendingHandoff().catalog = pending;
    renderModelPicker();
    pending.ready = request(`/api/runtimes/${runtime}/models?${params}`).then(
      ({ models }) => { pending.models = models; },
      error => { pending.error = runtimeError(runtime, error.message); },
    ).finally(() => {
      pending.loading = false;
      if (catalog() === pending) renderModel();
    });
    return pending.ready;
  }

  function renderRuntime() {
    const id = activeRuntime();
    const info = runtimeInfo();
    $("handoff-hint").hidden = !pendingHandoff() || state.busy;
    $("handoff-hint").textContent = pendingHandoff() ? "Next message hands off to " + info.label : "";
    $("prompt").placeholder = info.features.commands ? "Ask Code Penguin · / skills & commands · @ plugins, files & sessions" : "Message " + info.label;
    const select = $("runtime");
    choices(select, state.runtimes.map(({ id, label }) => [id, label]), id);
    select.disabled = Boolean(state.busy || state.operation || !state.boot);
    for (const runtime of state.runtimes) $(runtime.id + "-selection").hidden = id !== runtime.id;
    const count = state.boot.capabilities?.activeByRuntime?.[id] ?? 0;
    $("runtime-note").hidden = false;
    $("runtime-note").textContent = !info.installed ? `Install ${info.label} and sign in with ${info.loginCommand}.`
      : info.features.requiresWorkspace && !activeProject()?.workspace ? "Choose a workspace folder first."
      : `${count} active capabilities · ${info.steering ? "Supports mid-turn guidance" : "Send between turns"}` +
        (state.session ? " · Switching shares a summary with the selected runtime" : "");
    deps.renderPermission();
  }

  function pickerModelRows() {
    if (providerRuntime()) {
      const models = catalog()?.models ?? deps.profiles().flatMap((profile) => profile.models.map((id) =>
        ({ provider: profile.id, id, name: desktopModelName(profile, id) })));
      const groups = Map.groupBy(models, model => model.provider);
      return deps.profiles().flatMap(({ id: provider, label: owner, reasoningByModel }) => (groups.get(provider) ?? []).map(({ id, name }) => {
        return {
          key: `${provider}:${id}`, id, name, provider, owner, reasoning: reasoningByModel?.[id],
          selected: $("provider").value === provider && $("model").value === id,
          apply: () => {
            $("provider").value = provider;
            choices($("model"), modelOptions(provider), id);
            $("model").dispatchEvent(new Event("change"));
          },
        };
      }));
    }
    const model = $(activeRuntime() + "-model");
    return vendorModels().map(({ id, name }) => ({
      key: id, id, name, owner: runtimeInfo().label, selected: model.value === id,
      apply: () => {
        model.value = id;
        $(activeRuntime() + "-effort").value = "default";
        model.dispatchEvent(new Event("change"));
      },
    }));
  }

  function pickerEffortRows() {
    const control = $(providerRuntime() ? "reasoning-mode" : activeRuntime() + "-effort");
    // "Auto" alone is no choice.
    if (control.options.length < 2 && (!providerRuntime() || deps.effort.data)) return [];
    return Array.from(control.options, ({ value, textContent }) => ({
      key: value, name: textContent, selected: control.value === value,
      apply: () => {
        control.value = value;
        control.dispatchEvent(new Event("change"));
      },
    }));
  }

  /** Two-pane model/effort picker. The native selects remain the state owners. */
  function renderModelPicker() {
    if (!state.boot) return;
    const runtime = activeRuntime();
    $("runtime-tabs").replaceChildren(...state.runtimes.map(({ id, label }) => {
      const control = button(label, () => {
        if (id === runtime || state.busy) return;
        $("runtime").value = id;
        $("runtime").dispatchEvent(new Event("change"));
      }, "runtime-tab");
      control.prepend(runtimeLogo(id));
      control.dataset.runtime = id;
      control.setAttribute("aria-pressed", String(id === runtime));
      control.disabled = Boolean(state.busy);
      return control;
    }));

    const search = $("model-search").value.trim().toLowerCase();
    const rows = pickerModelRows();
    const visible = rows.filter((row) => !search || `${row.name} ${row.id} ${row.owner}`.toLowerCase().includes(search));
    if (!visible.length) {
      const message = search ? "No matching models." : catalog()?.error ??
        (catalog()?.loading ? "Loading models…" : sessionRuntime() ? "Start a turn to discover session models."
          : providerRuntime() ? "Add a provider in Settings to choose a model." : "No models available.");
      const empty = [el("p", message, "picker-empty")];
      if (!search && providerRuntime() && !deps.profiles().length) {
        const setup = button("Set up provider…", () => {
          $("model-picker").open = false;
          deps.providerDialog(undefined, { testOnSave: true });
        }, "quiet-button model-picker-setup");
        setup.id = "picker-setup-provider";
        setup.disabled = !state.boot.native || deps.navigationLocked();
        describeDisabled(setup, state.boot.native ? "Wait for the current operation to finish." : "Available in the desktop app.");
        empty.push(setup);
      }
      $("model-choices").replaceChildren(...empty);
    } else {
      const items = [];
      let provider;
      for (const row of visible) {
        if (row.provider !== provider) {
          provider = row.provider;
          const heading = el("div", row.owner, "picker-group-label");
          heading.setAttribute("role", "presentation");
          items.push(heading);
        }
        const control = button("", row.apply, "picker-row");
        control.disabled = state.busy || state.operation;
        control.setAttribute("role", "option");
        control.dataset.model = row.key;
        control.setAttribute("aria-selected", String(Boolean(row.selected)));
        const copy = el("span", undefined, "picker-copy");
        copy.append(el("strong", row.name));
        if (row.provider) control.setAttribute("aria-label", row.name + " · " + row.owner);
        else copy.append(el("small", row.owner));
        const logo = icon(modelFamilyLogo(row.id, row.name));
        logo.classList.add("runtime-logo");
        control.append(logo, copy);
        if (row.reasoning?.modes.length > 1) {
          const { modes, control: mapping } = row.reasoning;
          const levels = modes.filter(mode => mode !== "default");
          const compact = mode => mode === "xhigh" ? "XHigh" : deps.effortLabel(mode);
          const label = mapping === "thinking.type" || levels.length <= 2 ? levels.map(deps.effortLabel).join(" · ")
            : compact(levels[0]) + "–" + compact(levels.at(-1));
          const badge = el("span", label, "picker-model-reasoning");
          badge.title = modes.map(deps.effortLabel).join(", ");
          control.setAttribute("aria-description", "Reasoning: " + badge.title);
          control.append(badge);
        }
        if (row.selected) control.append(icon("check"));
        items.push(control);
      }
      $("model-choices").replaceChildren(...items);
    }

    const efforts = pickerEffortRows();
    $("effort-title").textContent = `${providerRuntime() ? "" : `${runtimeNames[runtime]} `}Reasoning`;
    $("effort-choices").replaceChildren(...(efforts.length ? efforts.map((row) => {
      const control = button(row.name, row.apply, "picker-row effort-row");
      control.disabled = state.busy || state.operation;
      control.setAttribute("role", "option");
      control.dataset.effort = row.key;
      control.setAttribute("aria-selected", String(Boolean(row.selected)));
      if (row.selected) control.append(icon("check"));
      return control;
    }) : [el("p", "No reasoning options.", "picker-empty")]));

    renderVendorModes();
    const locked = state.busy || state.operation ? "Wait for the current operation to finish to change models or reasoning." : "";
    for (const control of $("model-picker").querySelectorAll("button:disabled")) describeDisabled(control, locked);
    const note = [locked, rows.length ? catalog()?.error : "", $(providerRuntime() ? "reasoning-status" : runtime + "-model-note").textContent,
      $("runtime-note").textContent].filter(Boolean).join(" ");
    $("picker-note").textContent = note;
    $("picker-note").hidden = !note;
  }

  function describeDisabled(control, reason) {
    if (control.disabled) {
      if (!reason) return;
      if (control.title !== control.getAttribute("aria-description")) control.dataset.enabledTitle = control.title;
      control.title = reason;
      control.setAttribute("aria-description", reason);
    } else if (control.dataset.enabledTitle !== undefined) {
      if (control.title === control.getAttribute("aria-description")) control.title = control.dataset.enabledTitle ?? "";
      control.removeAttribute("aria-description");
      delete control.dataset.enabledTitle;
    }
  }

  function syncWorktreeButton() {
    const project = activeProject();
    const reason = !project ? "Choose a project first." : !state.boot?.trust?.trusted
      ? "Trust this project to create a worktree." : deps.nonGitProject === project.id
        ? "This project is not a Git repository." : "";
    $("new-worktree").disabled = $("new").disabled || Boolean(reason);
    $("new-worktree").title = reason || "New chat in worktree";
  }

  function syncControls() {
    const booted = Boolean(state.boot);
    const operating = Boolean(state.operation);
    const runActive = Boolean(state.run);
    // Branch and composer controls belong to the selected conversation.
    const runLocked = state.busy || operating || !booted;
    const tree = state.session?.worktree;
    deps.workbench.syncChat(state.session?.id, runLocked, deps.currentView.activity, tree?.missing ? undefined : tree?.path);
    worktreeBadge($("chat-worktree"), state.view === "chat" && tree);
    deps.guidance.show();
    // Shared configuration only waits for exclusive operations. Runs keep the
    // configuration they started with.
    syncNextRunNote();
    const settingsLocked = deps.settingsBusy() || !booted;
    for (const control of document.querySelectorAll("#onboarding-checklist-open, #setup-card button")) {
      control.disabled = !deps.routeReady || !booted || deps.navigationLocked() || Boolean(deps.permissionSave);
      describeDisabled(control, "Setup is available when the current operation finishes.");
    }
    for (const control of document.querySelectorAll("#empty-setup-model, #composer-setup-model, #picker-setup-provider, #providers .state-action")) {
      control.disabled = !state.boot?.native || deps.navigationLocked();
      describeDisabled(control, !state.boot?.native ? "Available in the desktop app." : "Wait for the current operation to finish.");
    }
    syncDefaultPermission();
    $("reset-prompt").disabled = settingsLocked;
    // Rename, details, export and Stop and delete stay usable during a run.
    const runSafeLocked = operating || (state.busy && !runActive) || !booted;
    const chatActionsLocked = runSafeLocked || !state.session?.id;
    $("plugin-controls").disabled = settingsLocked;
    for (const control of document.querySelectorAll("[data-integration-action], #mcp-empty button, #hooks-empty button")) {
      if (!state.boot?.native || control.dataset.integrationAction === "skills") continue;
      control.disabled = settingsLocked;
      describeDisabled(control, "Wait for the current operation to finish.");
    }
    for (const id of ["prompt-settings", "project-behavior"]) {
      $(id).querySelector("button[type=submit]").disabled = settingsLocked;
    }
    for (const toggle of document.querySelectorAll(".capability-toggle:not(#skills *, .picker-mode *)")) toggle.disabled = settingsLocked;
    $("run-auto").disabled = runLocked || !providerRuntime();
    $("run-auto").parentElement.hidden = !providerRuntime();
    for (const id of ["rename", "delete", "export"]) $(id).disabled = chatActionsLocked;
    $("delete").lastChild.textContent = runActive ? "Stop and delete chat…" : "Delete chat";
    $("delete").title = runActive ? "Stop the running turn, wait for its tools to finish, then delete this chat" : "";
    $("provider").disabled = $("model").disabled = runLocked || !deps.profiles().length;
    $("runtime").disabled = runLocked;
    for (const control of $("permission-mode").querySelectorAll("[data-permission]")) {
      control.disabled = runLocked || Boolean(deps.permissionSave);
      describeDisabled(control, deps.permissionSave ? "Saving permissions…" : "Wait for the current operation to finish.");
    }
    for (const control of document.querySelectorAll("[data-branch-action], #branch-origin button")) control.disabled = runLocked;
    for (const control of document.querySelectorAll("[data-variant-step]")) {
      const boundary = control.hasAttribute("data-variant-boundary");
      control.disabled = runLocked || boundary;
      describeDisabled(control, boundary ? "No more responses in this direction." : "Wait for the current operation to finish.");
    }
    if ($("resume-branch")) $("resume-branch").hidden = runLocked;
    syncDraft();
    $("stop").hidden = !state.run;
    $("stop").disabled = Boolean(deps.currentView.stopping);
    $("stop-label").hidden = !deps.currentView.stopping;
    $("stop").ariaLabel = $("stop").title = deps.currentView.stopping ? "Stopping…" : "Stop run";
    const project = activeProject();
    for (const option of $("projects").children) {
      option.disabled = deps.navigationLocked() || !state.boot?.native;
      const count = [...deps.runs.values()].filter(view => view.projectId === option.dataset.project).length;
      option.querySelector(".project-running").textContent = count ? count + " running" : "";
    }
    for (const id of ["rename-project", "delete-project", "edit-project-sources", "add-note", "import-note"]) {
      $(id).disabled = settingsLocked || !state.boot?.native || !project;
    }
    // Both change the project list. Removing a project also waits for its own runs.
    const projectRunning = Boolean(project) && [...deps.runs.values()].some(view => view.projectId === project.id);
    if (deps.navigationLocked()) $("rename-project").disabled = $("delete-project").disabled = true;
    if (projectRunning) $("delete-project").disabled = true;
    describeDisabled($("delete-project"), !state.boot?.native ? "Available in the desktop app." : !project ? "Select a project first."
      : projectRunning ? "Stop this project’s runs first." : "Wait for the current operation to finish.");
    $("new").disabled = deps.navigationLocked() || !project;
    syncWorktreeButton();
    $("edit-attachments").disabled = runLocked || !state.session?.id;
    const picker = window.penguinDesktop?.chooseSources;
    $("attach").disabled = $("attach-folder").disabled = !project || !picker || state.picking;
    $("attach-image").disabled = !project || state.picking || !window.penguinDesktop?.readClipboardImage;
    $("attach-image").title = window.penguinDesktop?.readClipboardImage ? "Attach clipboard image" : "Paste directly into the message";
    $("attach-mention").disabled = !project || state.picking || !(runtimeInfo()?.features.localTools || runtimeInfo()?.features.commands);
    $("attach").title = picker ? "Attach files" : "File selection is available in the desktop app";
    $("insert-code").disabled = !project || state.picking;
    $("dictation").hidden = !project;
    describeDisabled($("insert-code"), state.picking ? "Finish choosing attachments." : "Select a project first.");
    for (const control of $("pending-attachments").querySelectorAll(".attachment-remove")) control.disabled = state.picking;
    $("files-open").disabled = $("memory-open").disabled = !project;
    $("discover").disabled = runLocked || !project || !state.boot?.mcp.some(item => !item.disabled && item.enabledInProject !== false);
    for (const node of document.querySelectorAll("#add-mcp,#add-provider,#add-hook,#defaults [type=submit],#fallback-form [type=submit],[data-edit]")) {
      const local = node.matches("#add-project,#empty-add-project,#add-provider,#providers [data-edit]");
      node.disabled = (local ? deps.navigationLocked() : settingsLocked) || !state.boot?.native ||
        (node.matches("#add-note,#import-note") && !project) ||
        (node.id === "edit-fallbacks" && !deps.profiles().length);
    }
    describeDisabled($("discover"), state.busy ? "Wait for this chat’s response to finish." : operating ? "Wait for the current operation to finish."
      : !project ? "Select a project first." : "Enable an MCP server in this project first.");
    $("add-skill").disabled = $("import-skill").disabled = !state.boot?.native;
    for (const control of document.querySelectorAll("[data-catalog-native]")) {
      control.disabled = !state.boot?.native;
      describeDisabled(control, "Available in the desktop app.");
    }
    syncSessionControls(runLocked, runSafeLocked);
    for (const link of document.querySelectorAll('[data-open-view="memory"], [data-open-view="files"]')) {
      link.disabled = !project;
      describeDisabled(link, "Select a project first.");
    }
    const locked = !booted ? "Loading settings." : "Wait for the current operation to finish.";
    $("attachment-reason").textContent = !project ? "Select a project first." : !picker ? "Attach files in the desktop app."
      : state.picking ? "Finish choosing attachments." : "";
    $("attachment-reason").hidden = !$("attachment-reason").textContent;
    const desktop = "Available in the desktop app.";
    for (const node of document.querySelectorAll("#settings button, [data-edit], #add-mcp, #add-hook, #add-skill, #import-skill")) {
      if (node.dataset.openView) continue;
      const nativeOnly = node.matches("[data-edit], #defaults button, #composer-settings button, #add-provider, #add-mcp, #add-hook, #add-skill, #import-skill");
      describeDisabled(node, nativeOnly && !state.boot?.native ? desktop :
        node.id === "edit-fallbacks" && !deps.profiles().length ? "Add a provider first." :
        locked);
    }
    for (const id of ["new", "files-open", "memory-open", "thread-picker-open", "attach", "attach-folder", "discover"]) {
      describeDisabled($(id), !project ? "Select a project first." : id.startsWith("attach") && !picker ? desktop :
        id === "discover" && !runLocked ? "Enable an MCP server for this project first." : locked);
    }
    for (const node of document.querySelectorAll("[data-branch-action], #branch-origin button, #run-auto, .attachment-remove")) {
      describeDisabled(node, locked);
    }
    syncReasoningControls();
  }

  function syncSessionControls(runLocked, runSafeLocked) {
    const project = activeProject();
    for (const node of document.querySelectorAll("[data-session-control]")) {
      const owner = node.closest(".session-row")?.dataset.sessionId;
      node.disabled = node.hasAttribute("data-run-safe") ? runSafeLocked : owner ? deps.navigationLocked() || Boolean(deps.runFor(owner)) : runLocked;
      if (!node.hasAttribute("data-delete-chat")) describeDisabled(node, "Wait for the current operation to finish.");
    }
    for (const node of document.querySelectorAll("[data-delete-chat]")) {
      const running = deps.runFor(node.dataset.deleteChat);
      node.disabled = deps.navigationLocked();
      node.lastChild.textContent = running ? "Stop and delete chat…" : "Delete chat";
      node.title = running ? "Stop the running turn, wait for its tools to finish, then delete this chat" : "";
    }
    $("thread-picker-open").disabled = deps.navigationLocked() || !project;
    // The running chat stays clickable while its stream is active.
    for (const row of document.querySelectorAll(".session-row")) {
      const open = row.querySelector(".session");
      if (!open) continue;
      const run = deps.runFor(row.dataset.sessionId);
      row.classList.toggle("running", Boolean(run));
      open.disabled = deps.navigationLocked();
    }
  }

  const canQueueAfterRun = () => Boolean(state.run && state.boot?.defaults?.queueAfterRun !== false && state.session?.id);

  function sendAction(override) {
    if (!state.run) return "Send";
    if (override === "after" || !state.steer || deps.pendingAttachments().length || deps.attachedSkills(deps.pendingContext()).length) return "Queue after run";
    if (deps.guidance.mode !== "queued") return "Steer";
    const steer = state.boot.defaults.duringRunMode === "steer";
    return steer !== (override === "alternate") ? "Steer" : "Queue";
  }

  function syncDraft() {
    syncPromptContext();
    previewLinks($("prompt").value);
    const length = $("prompt").value.length;
    const limit = $("prompt").maxLength;
    $("prompt-count").hidden = length < limit * 0.8;
    $("prompt-count").textContent = length + " / " + limit;
    $("prompt-count").classList.toggle("near-limit", length >= limit * 0.9);
    const countStatus = $("prompt-count-status");
    const warning = length > limit ? `Message exceeds the ${limit} character limit.`
      : length === limit ? `Message limit reached. ${limit} characters.`
      : length >= limit * 0.9 ? `Message is at least 90% of the ${limit} character limit.` : "";
    if (countStatus.textContent !== warning) countStatus.textContent = warning;
    const project = activeProject();
    const info = runtimeInfo();
    const missingModel = !providerRuntime() && vendorSelection()?.model && vendorModels().length && !$(activeRuntime() + "-model").value;
    const action = sendAction();
    const canAlternate = action !== "Queue after run" && state.run && state.steer && deps.guidance.mode === "queued";
    const enter = state.boot?.defaults.enterToSend;
    const key = enter ? "send" : "alternate";
    const verb = action === "Send" ? "send" + (info?.features.commands ? " · / for commands" : info?.steering ? " · Guidance available during turns" : "")
      : action === "Queue" ? "queue guidance for the next step"
      : action === "Steer" ? (canAlternate ? "steer this turn" : "guide this turn") : "queue follow-up after run";
    const hint = $("send-hint");
    hint.replaceChildren();
    hint.append(el("kbd", shortcut(key)), " to " + verb);
    if (enter && canAlternate) hint.append(" · ", el("kbd", shortcut("alternate")), " " + sendAction("alternate"));
    if (state.steer && action !== "Queue after run" && canQueueAfterRun()) hint.append(" · ", el("kbd", shortcut("after")), " Queue after run");
    const blocked = !state.boot ? "Loading settings." : !project ? "Select a project first."
      : deps.currentView.stopping ? "Stopping… Wait for the run to finish."
      : state.picking ? "Finish choosing attachments."
      : $("editing-message") ? "Finish editing your message first."
      : state.operation || (state.busy && !state.run) ? "Wait for the current operation to finish."
      : deps.guidance.sending ? "Sending guidance…"
      : state.run ? (action === "Queue after run" && !canQueueAfterRun() ? "Wait for the run to finish or enable follow-ups in Settings." : "")
      : missingModel ? "Configure a model first." : !info?.installed ? "Runtime unavailable."
      : info.features.requiresWorkspace && !project.workspace ? "Select a workspace first."
      : providerRuntime() && (deps.effort.saving || !(deps.effort.data || deps.effort.error)) ? "Waiting for model settings." : "";
    if ($("resume-run")) $("resume-run").disabled = Boolean(blocked);
    const drafted = $("prompt").value.trim() || deps.pendingAttachments().length;
    const reason = blocked || (length > limit ? "Shorten your message to 48000 characters." : "")
      || (drafted ? "" : state.run ? "Enter a message." : "Enter a message or attach a file.");
    const send = $("send");
    $("send-label").textContent = action;
    send.disabled = Boolean(reason);
    send.title = action + (hint.textContent ? " · " + hint.textContent : "");
    send.ariaLabel = action;
    const keys = [key];
    if (canAlternate && enter) keys.push("alternate");
    if (canQueueAfterRun()) keys.push("after");
    send.setAttribute("aria-keyshortcuts", keys.map(ariaShortcut).join(" "));
    describeDisabled(send, reason);
    const explanation = action === "Queue after run" && (deps.pendingAttachments().length || deps.attachedSkills(deps.pendingContext()).length)
      ? "Attachments and skills require a new turn." : "";
    $("send-reason").textContent = reason || explanation;
    // An empty composer needs no visible instruction. Screen readers still get it.
    $("send-reason").hidden = reason ? !blocked && !drafted && length <= limit : !explanation;
    if (state.boot) {
      projectContext();
      scheduleDraftSave();
      deps.refreshQueueRail();
    }
  }

  $("model-search").oninput = renderModelPicker;
  $("model-picker").addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const list = event.target === $("model-search") ? $("model-choices") : event.target.closest(".picker-list");
    if (!list) return;
    const options = [...list.querySelectorAll('[role="option"]:enabled')];
    if (!options.length) return;
    event.preventDefault();
    const index = options.indexOf(event.target);
    const next = event.key === "ArrowDown" ? index + 1 : (index <= 0 ? options.length : index) - 1;
    options[next % options.length].focus();
  });
  $("run-auto").onkeydown = event => {
    if (event.key === "Enter") {
      event.preventDefault();
      if ($("run-auto").reportValidity()) {
        $("model-picker").open = false;
        focusComposer();
      }
    }
  };

  $("model-picker").addEventListener("toggle", () => {
    if ($("model-picker").open) {
      fitComposerMenus();
      void loadRuntimeModels();
    }
  });

  // Each write takes a session lease. Keep rapid model and effort changes in order.
  function saveModelSelection(session, selection, draftKey) {
    deps.modelSave = deps.modelSave.then(async () => {
      const saved = await request(`/api/sessions/${session.id}/model-selection`, "PATCH", selection);
      session.settings = { ...session.settings, ...saved };
      if (session.runtimeSegments?.length > 1) {
        const segment = session.runtimeSegments.at(-1);
        segment.settings = { ...segment.settings, ...saved };
      }
      if (draftKey && vendorDrafts.get(draftKey) === selection.runtimeSelection) vendorDrafts.delete(draftKey);
    }).catch(error => {
      if (draftKey && vendorDrafts.get(draftKey) === selection.runtimeSelection) {
        vendorDrafts.delete(draftKey);
        if (state.session === session) renderModel();
      }
      notice(error.message);
    });
    return deps.modelSave;
  }

  function changeVendorSelection(resetEffort, mode) {
    if (state.busy || state.operation || providerRuntime() || (sessionRuntime() && !state.session)) return;
    const runtime = activeRuntime();
    const key = vendorKey();
    const session = state.session;
    const model = $(runtime + "-model").value;
    const next = { model, effort: resetEffort ? "default" : $(runtime + "-effort").value, ...vendorModes(model) };
    if (mode) {
      if (next[mode]) delete next[mode];
      else next[mode] = true;
    }
    vendorDrafts.set(key, next);
    renderModel();
    if (session?.id && !pendingHandoff()) void saveModelSelection(session, { runtimeSelection: next }, key);
  }

  for (const select of document.querySelectorAll('.picker-state select[id$="-model"], .picker-state select[id$="-effort"]')) {
    select.onchange = () => changeVendorSelection(select.id.endsWith("-model"));
  }
  for (const mode of ["fast", "ultracode"]) {
    $("picker-" + mode).onclick = () => changeVendorSelection(false, mode);
  }

  async function selectChatModel() {
    const session = state.session;
    const selected = { provider: $("provider").value, model: $("model").value };
    if (pendingHandoff()) {
      pendingHandoff().model = selected;
      renderModel();
      return;
    }
    if (!session?.id) {
      state.draftModel = selected;
    } else if (selected.provider && selected.model) {
      providerModelOps++;
      state.operation = true;
      syncControls();
      try {
        await saveModelSelection(session, selected);
      } finally {
        providerModelOps--;
        if (providerModelOps === 0) {
          state.operation = false;
          syncControls();
        }
      }
    }
    if (state.session === session && providerModelOps === 0) renderModel();
  }

  $("provider").onchange = () => {
    choices($("model"), modelOptions($("provider").value));
    void selectChatModel();
  };
  $("model").onchange = () => void selectChatModel();

  return {
    runtimeLogo, modelFamilyLogo, vendorSelection, vendorModels, vendorModes, renderVendorSelection,
    runtimeError, loadRuntimeModels, renderRuntime, renderModelPicker, describeDisabled,
    syncWorktreeButton, syncControls, syncSessionControls, canQueueAfterRun, sendAction, syncDraft,
  };
}
