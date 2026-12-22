export function mountMcpProviders(deps) {
  const {
    $, el, button, icon, state, request, notice, savedNotice, statePanel, modal, field, editorButton,
    mountModelAtelier, settingsUi, selectSettings, selectedSection, settingsBusy, describeDisabled, catalogUi,
    save, saveRunDefaults, reloadBoot, syncControls, profiles, modelPreference, desktopModelName, formatModelName,
    modelFamilyLogo, formatTokens, effortLabel, reasoningLevels, providerRuntime, displayText, effort, choices,
    modelOptions, show, activeProject, usageTable, isReservedOrchestratorName, rowFocus, discover, record,
    statusChip, integrationItemFor, mcpStepper, runtimeMatrix, applyHubFilter, copyButton, markdown,
    browsePath, manageTrust, focusComposer, openSession,
  } = deps;

  async function testProviderConnection(profile, signal) {
    try {
      const result = await request(`/api/providers/${encodeURIComponent(profile.id)}/test`, "POST", {}, false, signal);
      const ok = result?.ok === true && result.id === profile.id;
      const parts = [ok ? "Connection successful." : result?.error || "Connection failed."];
      if (Number.isFinite(result?.durationMs)) parts.push(`${Math.round(result.durationMs)} ms`);
      const models = ok && Array.isArray(result.models) ? result.models : undefined;
      if (models) parts.push(`${models.length} model${models.length === 1 ? "" : "s"}`);
      return { state: ok ? "active" : "error", text: parts.join(" · "), ...(models ? { models } : {}) };
    } catch (error) {
      return { state: error.status === 501 ? "unavailable" : "error", text: error.message || "Connection test failed." };
    }
  }

  const atelier = mountModelAtelier({ $, el, button, icon, state, ui: settingsUi, request, save, saveDefaults: saveRunDefaults, notice, savedNotice, modal, field, editorButton,
    profiles, modelPreference, desktopModelName, formatModelName, formatTokens, effortLabel, reasoningLevels, providerDialog, modelSettingsDialog,
    testProviderConnection, statusChip, statePanel, reloadBoot, syncControls, settingsBusy: () => settingsBusy(), describeDisabled, modelFamilyLogo,
    navigate: selectSettings,
    // The current chat keeps its own model and reasoning; the strip drives the composer's controls.
    chat() {
      if (!state.session?.id || !providerRuntime()) return null;
      const apply = (id, value) => {
        $(id).value = value;
        $(id).dispatchEvent(new Event("change"));
      };
      return {
        title: displayText(state.session.title), provider: $("provider").value, model: $("model").value, data: effort.data, mode: $("reasoning-mode").value,
        busy: Boolean(state.busy || state.operation || effort.saving),
        setReasoning: mode => apply("reasoning-mode", mode),
        setModel(provider, model) {
          $("provider").value = provider;
          choices($("model"), modelOptions(provider), model);
          $("model").dispatchEvent(new Event("change"));
        },
        open() {
          show("chat");
          $("model-picker").open = true;
          $("model-picker").firstElementChild.focus();
        },
      };
    } });
  let suggestedFor;
  const renderProviders = () => {
    atelier.render();
    // Quick setup lists only models that no provider has yet.
    const models = JSON.stringify(profiles().map(profile => [profile.baseUrl, profile.models]));
    if (models === suggestedFor || selectedSection()?.dataset.settings !== "models") return;
    suggestedFor = models;
    catalogUi.open();
  };

  const providerPresets = [
    ["OpenAI", "https://api.openai.com/v1"], ["Anthropic", "https://api.anthropic.com/v1"], ["DeepSeek", "https://api.deepseek.com"],
    ["OpenRouter", "https://openrouter.ai/api/v1"], ["Ollama", "http://localhost:11434/v1"], ["LM Studio", "http://localhost:1234/v1"],
  ];
  function validProviderUrl(value) {
    if (value.length > 2000 || !URL.canParse(value)) return false;
    const url = new URL(value);
    if (url.username || url.password || /[?#]/.test(url.href)) return false;
    return url.protocol === "https:" || (url.protocol === "http:" &&
      /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\])$/.test(url.hostname));
  }

  function providerModelPicker({ models, names }, input, apply) {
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
      return { row, check, id, match: text.textContent.toLowerCase() };
    });
    const empty = el("small", "No matching models.", "muted");
    empty.hidden = true;
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      for (const { row, match } of rows) row.hidden = !match.includes(query);
      empty.hidden = rows.some(({ row }) => !row.hidden);
      results.scrollTop = 0;
    };
    function select(checked) {
      for (const { row, check } of rows) {
        if (checked && row.hidden) continue;
        check.checked = checked;
        check.onchange();
      }
    }
    actions.append(button("Select all shown", () => select(true)), button("Clear", () => select(false)), use);
    count();
    panel.append(search, results, empty, actions);
    return panel;
  }

  function providerDialog(item, options = {}) {
    const id = item?.id ?? "profile-" + crypto.randomUUID();
    // A catalog suggestion only fills in the form. Nothing is saved before the user does.
    const { suggestion } = options;
    const name = field("Provider name", "label", item?.label ?? suggestion?.label, { required: true });
    const baseUrl = field("Base URL", "baseUrl", item?.baseUrl ?? suggestion?.baseUrl, { type: "url", required: true, placeholder: "https://example.com/v1" });
    const apiKey = field("API key", "key", "", { type: "password", placeholder: item?.hasKey ? "Saved in keyring" : "Optional for endpoints without authentication" });
    const models = field("Model IDs", "models", [...new Set([...(item?.models ?? []), ...(item?.disabledModels ?? []), ...(suggestion ? [suggestion.model] : [])])].join("\n"), { multiline: true, required: true, placeholder: "One model ID per line" });
    const inputs = [name, baseUrl, apiKey, models].map(wrap => wrap.lastElementChild);
    const [nameInput, urlInput, keyInput, modelsInput] = inputs;
    const test = field("Test the connection after saving", "testOnSave", options.testOnSave || !item, { type: "checkbox" });
    test.prepend(test.lastElementChild);
    if (options.onSaved) test.hidden = true;
    const review = el("p", undefined, "muted");
    const endpoint = [name, baseUrl];
    if (!item) {
      const presets = el("div", undefined, "provider-presets");
      presets.setAttribute("role", "group");
      presets.setAttribute("aria-label", "Fill in a known endpoint");
      presets.append(...providerPresets.map(([label, url]) => button(label, () => {
        // Replace values from another preset, never a name the user typed.
        if (!nameInput.value.trim() || providerPresets.some(([preset]) => preset === nameInput.value)) nameInput.value = label;
        urlInput.value = url;
        resetPicker();
        $("dialog-body").querySelector('[name="key"]').focus();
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
    let pending;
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
        const clear = list.querySelector('[name="clearKey"]')?.checked;
        const result = await request("/api/providers/models/discover", "POST", {
          baseUrl: urlInput.value, id: item?.id, key: keyInput.value.trim() || (clear ? "" : undefined),
        }, false, signal);
        if (signal.aborted || !list.isConnected || !$("dialog").open) return;
        if (!result.ok) throw new Error(result.error);
        status.textContent = "";
        picker.append(providerModelPicker(result, modelsInput, () => {
          resetPicker();
          modelsInput.focus();
        }));
        picker.querySelector("input").focus();
      } catch (error) {
        if (!signal.aborted) status.textContent = error.message;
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
    const steps = [["Endpoint", endpoint, () => nameInput.value.trim() && urlInput.validity.valid],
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
      steps.forEach(([, , ready], index) => { list.children[index].dataset.state = ready() ? "done" : "open"; });
      const count = modelsInput.value.split("\n").filter(line => line.trim()).length;
      const host = URL.canParse(urlInput.value) ? new URL(urlInput.value).host : "";
      review.textContent = host && count ? `${nameInput.value.trim() || "This provider"} will use ${host} with ${count} model${count === 1 ? "" : "s"}.${!test.hidden && test.firstElementChild.checked ? " The connection is tested after saving, because the key is read from the keyring." : ""}`
        : "Enter an endpoint and at least one model ID.";
    }
    list.oninput = event => { if (!picker.contains(event.target)) sync(); };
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
    }, [list], state.boot.keyStorage ? undefined : "Unlock a system keyring to save an API key.");
  }

  function modelSettingsDialog(profile) {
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
    const modes = [["automatic", "Automatic"], ["manual", "Manual"]];
    if (profile.protocol !== "anthropic") modes.push(["thinking", "Thinking on/off"]);
    const control = field("Reasoning support", "mode", "automatic", { choices: modes });
    const thinkingNote = el("p", "On sends thinking.type = enabled. Off sends thinking.type = disabled.", "muted");
    const detected = el("p", undefined, "muted");
    const levels = el("fieldset", undefined, "model-effort-levels");
    const modelInput = model.lastElementChild;
    const controlInput = control.lastElementChild;
    const nameInput = name.lastElementChild;
    const contextInput = contextWindow.lastElementChild;
    function showLevels(selected = []) {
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
      const advertised = saved?.discovered?.reasoning;
      nameInput.value = saved?.name ?? "";
      nameInput.placeholder = saved?.discovered?.name || formatModelName(modelInput.value);
      contextInput.value = saved?.contextWindow ?? "";
      maxTokens.lastElementChild.value = saved?.maxTokens ?? "";
      contextInput.placeholder = advertised?.contextWindow
        ? `Detected: ${formatTokens.format(advertised.contextWindow)}`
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

  const httpAuthOptions = [["", "Browser OAuth or no credential"], ["bearer", "Bearer token"], ["basic", "Basic authentication"], ["api-key", "API key (X-API-Key)"], ["header", "Custom header"]];
  const mcpConnections = new Map();
  const connectionLabel = {
    connected: "Connected at last check", unavailable: "Connection failed", blocked: "Blocked by sandbox policy",
    "credential-unavailable": "Saved credential could not be unlocked",
  };
  const credentialLabel = { keyring: "Credential saved in keyring", environment: "Credential configured via environment",
    required: "Credential required", configured: "Authentication configured", none: "No credential configured" };

  function showMcpCatalog(open, data) {
    $("mcp-catalog").hidden = !open;
    $("mcp-configured").hidden = open;
    $("mcp-catalog-tab").setAttribute("aria-pressed", String(open));
    $("mcp-configured-tab").setAttribute("aria-pressed", String(!open));
    $("add-mcp").hidden = open;
    if (open && data) setMcpCatalog(data);
    else if (open) void loadMcpCatalog();
  }

  function setMcpCatalog(data) {
    deps.catalogData = data;
    const category = $("mcp-category");
    choices(category, [["", "All categories"], ...data.categories.map(({ id, name }) => [id, name])], category.value);
    category.disabled = false;
    renderMcpCatalog();
    syncControls();
  }

  async function loadMcpCatalog() {
    const project = activeProject()?.id;
    const current = ++deps.catalogRequest;
    deps.catalogData = undefined;
    $("mcp-category").disabled = true;
    $("mcp-catalog-status").dataset.state = "loading";
    $("mcp-catalog-list").replaceChildren(statePanel("loading", "Loading MCP catalog…", ""));
    $("mcp-catalog-status").textContent = "Loading catalog…";
    try {
      const data = await request(`/api/mcp/catalog${project ? `?projectId=${encodeURIComponent(project)}` : ""}`);
      if (current !== deps.catalogRequest || project !== activeProject()?.id) return;
      $("mcp-catalog-status").dataset.state = "";
      setMcpCatalog(data);
    } catch (error) {
      if (current !== deps.catalogRequest) return;
      $("mcp-catalog-status").dataset.state = "error";
      $("mcp-catalog-status").textContent = error.message;
      $("mcp-catalog-list").replaceChildren(statePanel("error", "Could not load the MCP catalog",
        error.message, "Retry", () => void loadMcpCatalog()));
    }
  }

  function catalogLink(label, url) {
    const link = el("a", label);
    if (URL.canParse(url) && new URL(url).protocol === "https:") link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function renderMcpCatalog() {
    if (!deps.catalogData) return;
    const category = $("mcp-category").value;
    const query = $("mcp-search").value.trim().toLowerCase();
    const entries = deps.catalogData.entries.filter((entry) => (!category || entry.category === category) &&
      `${entry.name} ${entry.description} ${entry.provider.name}`.toLowerCase().includes(query));
    $("mcp-catalog-status").textContent = entries.length
      ? entries.length + (entries.length === 1 ? " server" : " servers") : "No matching MCP servers.";
    $("mcp-catalog-status").dataset.state = entries.length ? "" : "empty";
    if (!entries.length) {
      $("mcp-catalog-list").replaceChildren(statePanel("empty", "No matching MCP servers",
        "Try a different search or category.", "Clear filters", () => {
          $("mcp-search").value = "";
          $("mcp-category").value = "";
          renderMcpCatalog();
        }));
      return;
    }
    $("mcp-catalog-list").replaceChildren(...entries.map((entry) => {
      const card = el("article", undefined, "catalog-entry");
      const header = el("header");
      const logo = el("span", entry.provider.name.slice(0, 1), "catalog-logo");
      logo.setAttribute("aria-hidden", "true");
      if (/^\/provider-logos\/[a-z0-9-]+\.svg$/.test(entry.provider.logoUrl)) {
        const image = el("img");
        image.alt = "";
        image.onload = () => logo.replaceChildren(image);
        image.src = entry.provider.logoUrl;
      }
      const title = el("div");
      title.append(el("h3", entry.name), el("p", `${entry.provider.name} · ${entry.provider.type}`, "muted"));
      header.append(logo, title);
      const details = usageTable([
        ["Configuration", { "not-configured": "Not configured", disabled: "Configured and disabled", configured: "Configured" }[entry.installationStatus]],
        ["Installation", entry.installation.kind === "hosted" ? "Hosted endpoint" : "Manual setup · package presence not checked"],
        ["Authentication", entry.authentication.detail ?? `API key · ${entry.authentication.environmentVariable}`],
        ["Transport", entry.compatibility.transports.join(", ").toUpperCase() +
          (entry.compatibility.minimumNodeMajor ? ` · Node.js ${entry.compatibility.minimumNodeMajor}+` : "")],
        ["Permissions", entry.permissions.map((permission) => ({
          "external-mcp": "External MCP approval", "outbound-network": "Outbound network access", "local-files": "Local file access",
        })[permission] ?? permission).join(", ")],
      ]);
      for (const { name, disabled, transportSupported } of entry.configurations) {
        const server = state.boot.mcp.find((item) => item.name === name);
        const connection = !transportSupported ? "Unsupported transport" : disabled ? "Disabled"
          : connectionLabel[mcpConnections.get(name)] ?? "Connection not checked";
        details.append(el("dt", name), el("dd", `${connection} · ${credentialLabel[server?.credentialSource] ?? "Credential status unknown"}`));
      }
      const actions = el("div", undefined, "row-actions");
      actions.append(catalogLink("Documentation", entry.documentationUrl), catalogLink("Installation guide", entry.installation.instructionsUrl));
      if (entry.configurations.length) actions.append(button("View configured servers", () => showMcpCatalog(false)));
      if (entry.authentication.type === "oauth") {
        actions.append(el("small", "Use the server authentication settings to connect.", "muted"));
      }
      if (state.boot.native && activeProject()) {
        actions.append(editorButton("Configure server…", () => mcpDialog(undefined, entry)));
      }
      const location = entry.installation.packageName ?? entry.installation.command ?? entry.installation.url;
      card.append(header, el("p", entry.description), el("code", location), details, actions);
      return card;
    }));
  }

  function projectMcpSwitch(server) {
    return projectSwitch("mcp:" + server.name, server.name, Boolean(server.enabledInProject));
  }

  function projectSwitch(id, name, enabled) {
    const line = el("div", undefined, "mcp-access");
    const label = "Enabled in this project";
    const toggle = button("", async () => {
      toggle.disabled = true;
      try {
        await request("/api/capabilities", "PATCH", { runtime: "penguin", id,
          projectId: activeProject().id, enabled: !enabled });
        await reloadBoot();
      } catch (error) {
        toggle.disabled = settingsBusy();
        notice(error.message);
      }
    }, "capability-toggle");
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", label + " · " + name + " · Penguin");
    toggle.setAttribute("aria-checked", String(enabled));
    toggle.disabled = settingsBusy();
    line.append(toggle, el("span", label + " · Penguin"));
    return line;
  }

  function sharedMcpRuntimes(server) {
    if (!server || isReservedOrchestratorName(server.name ?? "")) return [];
    if (server.transport === "http") {
      const url = URL.canParse(server.url) ? new URL(server.url) : null;
      if (url?.protocol !== "https:" || url.username || url.password) return [];
    } else if (server.transport !== "stdio" || typeof server.command !== "string" || !server.command.trim()) return [];
    return state.runtimes.filter(({ id, mcp }) => mcp === "shared-https" &&
      (server.shareWithRuntimes?.includes(id) || (id === "antigravity" && server.shareWithAntigravity)));
  }

  function renderServers() {
    const restore = rowFocus($("servers"), "data-server");
    const container = $("servers");
    container.replaceChildren(...state.boot.mcp.map((server) => {
      const remote = server.transport === "http";
      const endpoint = remote && URL.canParse(server.url) ? new URL(server.url) : null;
      const transport = endpoint ? endpoint.protocol.slice(0, -1).toUpperCase() : remote ? "HTTP(S)" : "Local process";
      const scope = server.scope ?? (server.custom ? "project" : "config");
      const global = scope === "global";
      const actions = scope !== "config" ? [
        editorButton("Edit", () => mcpDialog(server)),
        ...(!global || server.disabled ? [editorButton(server.disabled ? "Enable server" : "Disable server",
          () => save({ kind: "toggleMcp", name: server.name }).catch((error) => notice(error.message)))] : []),
        editorButton("Remove", () => modal("Remove MCP server?", "Remove server", () => save({ kind: "removeMcp", name: server.name }), [], global ? "Remove " + server.name + " from all projects?" : server.name), "danger"),
      ] : [];
      if (!server.disabled && server.enabledInProject !== false) actions.unshift(editorButton("Check connection", () => void discover(server.name)));
      if (remote && !server.disabled && server.oauthStatus !== "connected") {
        const waiting = oauthPolls.has(server.name);
        actions.unshift(editorButton(waiting ? "Restart browser sign-in…" : "Sign in with browser…", () => {
          if (waiting) stopOAuth(server.name);
          void oauthConnect(server);
        }));
      }
      if (remote && ["connected", "expired"].includes(server.oauthStatus)) {
        actions.push(editorButton("Disconnect OAuth", () => void oauthDisconnect(server)));
      }
      const row = record(server.name, endpoint ? `${transport} / ${endpoint.host}` : transport, actions,
        server.disabled ? "Disabled" : server.projectOptIn ? "Opt-in required" : server.enabledInProject === false ? "Off here" : connectionLabel[mcpConnections.get(server.name)] ?? "Connection not checked");
      row.dataset.scope = scope;
      row.dataset.server = server.name;
      row.classList.add("mcp-server-row");
      const copy = row.firstElementChild;
      const heading = copy.querySelector("h3");
      if (/^\/provider-logos\/[a-z0-9-]+\.svg$/.test(server.logoUrl ?? "")) {
        const logo = el("span", undefined, "catalog-logo mcp-server-logo");
        logo.setAttribute("aria-hidden", "true");
        const image = el("img");
        image.alt = "";
        image.src = server.logoUrl;
        logo.append(image);
        heading.prepend(logo);
      }
      heading.append(el("span", global ? "All projects" : scope === "project" ? "This project only" : "penguin.json", "mcp-scope"));
      copy.append(mcpStepper(server));
      row.dataset.integrationStatus = integrationItemFor("mcp", "mcp:" + server.name)?.status ??
        (server.disabled || server.enabledInProject === false ? "off" : "active");
      if (global) {
        if (!server.disabled) copy.append(projectMcpSwitch(server));
        copy.append(el("small", "Access is granted per project. " + (remote ? "Browser sign-in is shared by enabled projects." : "Runs in the calling project’s sandbox.")));
      } else if (scope === "project") copy.append(el("small", "Legacy workspace entry. A local definition takes precedence over a global one with the same name."));
      if (!(remote && server.oauthStatus === "connected" && server.credentialSource === "none")) copy.append(el("small", credentialLabel[server.credentialSource] ?? "Credential status unknown"));
      if (remote) {
        const status = server.oauthStatus ?? "disconnected";
        const badge = el("small", `OAuth · ${status}`, "oauth-state");
        badge.dataset.status = status;
        row.firstElementChild.append(badge);
        if (oauthPolls.has(server.name)) row.firstElementChild.append(el("small", "Waiting for browser authorization…"));
        if (server.disabled) row.firstElementChild.append(el("small", "Enable the server to try browser sign-in."));
      }
      const shared = sharedMcpRuntimes(server).map(({ label }) => label);
      if (shared.length) copy.append(el("small", "Shared with " + shared.join(", ") + " · Manage project access in Runtime access above"));
      const matrix = runtimeMatrix(server);
      if (matrix) copy.append(matrix);
      return row;
    }));
    applyHubFilter("mcp");
    restore();
    if (!state.boot.mcp.length) {
      const native = Boolean(state.boot.native);
      container.append(statePanel("empty", "No MCP servers configured",
        "No MCP servers are configured for this workspace. Add a server or browse the catalog for supported integrations.",
        native ? "Add server" : "Browse MCP catalog",
        () => native ? mcpDialog() : showMcpCatalog(true), { id: "mcp-empty" }));
    }
  }

  const oauthPolls = new Map();

  function stopOAuth(name) {
    const flow = oauthPolls.get(name);
    if (!flow) return;
    clearTimeout(flow.timer);
    oauthPolls.delete(name);
    if (flow.address?.isConnected && $("dialog").open) $("dialog").close();
  }

  async function oauthConnect({ name }) {
    if (oauthPolls.has(name)) return;
    const flow = {};
    oauthPolls.set(name, flow);
    const current = () => oauthPolls.get(name) === flow;
    const finish = async (message, severity = "warning") => {
      if (!current()) return;
      stopOAuth(name);
      notice(message, severity);
      await reloadBoot().catch((error) => notice(error.message));
    };
    renderServers();
    syncControls();
    try {
      const result = await request("/api/mcp/oauth/start", "POST", { name });
      if (!current()) return;
      if (result.supported === false) {
        return finish(`${name} did not advertise OAuth. It may allow anonymous access or require an API key or bearer token.`, "info");
      }
      if (result.connected) return finish(`${name} is connected.`, "success");
      if (!result.opened) {
        flow.address = el("code", result.authorizationUrl);
        modal(`Connect ${name}`, "Done", () => {}, [
          el("p", "Open this address in your browser to authorize Code Penguin."),
          flow.address, copyButton(result.authorizationUrl),
        ]);
        $("cancel").hidden = true;
      } else notice("Complete sign-in in your browser. This list will update automatically.", "info");
      const expires = Date.now() + 10 * 60_000;
      async function poll() {
        if (!current()) return;
        if (Date.now() >= expires) return finish(`Sign-in for ${name} timed out. Start again to retry.`);
        try {
          const status = await request(`/api/mcp/oauth/status?name=${encodeURIComponent(name)}`);
          if (status.connected) return finish(`${name} is connected.`, "success");
        } catch (error) {
          return finish(error.message || `Could not check sign-in for ${name}. Try again.`);
        }
        if (current()) flow.timer = setTimeout(poll, 2000);
      }
      flow.timer = setTimeout(poll, 1500);
    } catch (error) {
      const message = /protected resource metadata.*HTTP (404|405)|did not advertise/i.test(error.message)
        ? `${name} did not advertise usable OAuth metadata. Check the URL or configure an API key or bearer token.`
        : error.message;
      const needsClient = current() && error.code === "oauth_client_required";
      await finish(message);
      if (needsClient && !$("dialog").open && !$("mcp").hidden) {
        const server = state.boot.mcp.find(item => item.name === name);
        if (server && (server.custom || ["global", "project"].includes(server.scope))) {
          mcpDialog(server);
          $("dialog").querySelector("[name=oauthClientId]")?.focus();
        }
      }
    }
  }

  async function oauthDisconnect({ name }) {
    stopOAuth(name);
    try {
      const result = await request(`/api/mcp/oauth?name=${encodeURIComponent(name)}`, "DELETE");
      savedNotice(`${name} was disconnected.`, result);
      await reloadBoot();
    } catch (error) { notice(error.message); }
  }

  function importSkill() {
    const path = field("SKILL.md or skill folder", "path", "", { required: true });
    modal("Import skill", "Preview skill", async (form) => {
      const selected = form.get("path").trim();
      const { skill, revision } = await request("/api/skills/import", "POST", { path: selected, preview: true });
      const fields = [el("h3", skill.name)];
      if (skill.description) fields.push(el("p", skill.description, "muted"));
      if (skill.tags.length) fields.push(el("p", skill.tags.join(", "), "muted"));
      fields.push(markdown(skill.instructions));
      modal("Review skill", "Import and enable", async () => {
        const result = await request("/api/skills/import", "POST", { path: selected, revision });
        await reloadBoot();
        savedNotice(`Imported ${skill.name}.`, result);
      }, fields, "Enabled skills guide the agent on each run.");
      return false;
    }, [path, ...browsePath(path.lastElementChild, [["file", "Choose SKILL.md…"], ["folder", "Choose folder…"]])],
    "Penguin imports the instructions from SKILL.md. Folder resources stay on disk.");
  }

  const hookEvents = [
    ["session_start", "Session starts"], ["agent_start", "Agent starts"], ["agent_end", "Agent ends"],
    ["tool_start", "Tool starts"], ["pre_tool", "Before tool execution"], ["post_tool", "After tool execution"],
    ["tool_end", "Tool ends"], ["approval_request", "Approval requested"], ["stop", "Run ends"],
    ["compact", "Context is compacted"],
  ];

  function renderHooks() {
    const container = $("hooks-list");
    const empty = $("hooks-empty");
    const hooks = state.boot.hooks ?? [];
    const labels = new Map(hookEvents);
    const projectId = activeProject()?.id;
    const rows = hooks.map(hook => {
      const when = labels.get(hook.event) ?? hook.event;
      // A named hook shows its name; the event moves into the description, so several hooks of one event stay apart.
      const title = hook.name || when;
      const source = hook.scope === "plugin" ? "Plugin · " + hook.source : hook.source;
      const description = [hook.name && when, hook.claudeEvent, hook.matcher && "Matches " + hook.matcher,
        (hook.timeoutMs ?? 5000) + " ms timeout"].filter(Boolean).join(" · ");
      const actions = [];
      if (hook.editable) {
        const path = "/api/hooks/" + encodeURIComponent(hook.id) + "?projectId=" + encodeURIComponent(projectId ?? "");
        const open = async remove => {
          try {
            const { hook: detail } = await request(path);
            if (projectId !== activeProject()?.id || $("dialog").open) return;
            if (!remove) return hookDialog(detail);
            modal("Remove hook?", "Remove hook", async () => {
              await request(path, "DELETE");
              await reloadBoot();
            }, [el("pre", detail.command)], title + " · " + source);
          } catch (error) { notice(error.message); }
        };
        actions.push(editorButton("Edit", () => open(false)), editorButton("Remove", () => open(true), "danger"));
      }
      if (hook.status === "needs-trust") actions.push(editorButton("Review trust", manageTrust));
      const row = record(title, description, actions);
      row.dataset.integrationStatus = hook.status;
      row.dataset.integration = hook.id;
      row.dataset.hookScope = hook.scope;
      const copy = row.firstElementChild;
      copy.querySelector("h3").append(el("span", source, "mcp-scope"), statusChip(hook.status, hook.reason));
      if (hook.reasonLabel && !hook.enabled) copy.append(el("small", hook.reasonLabel));
      if (hook.editable) {
        // Lists never carry commands (they can hold secrets): load it only when asked.
        const details = el("details", undefined, "hook-command");
        const command = el("pre", "Loading…");
        details.append(el("summary", "Show command"), command);
        details.ontoggle = async () => {
          if (!details.open || details.dataset.loaded) return;
          try {
            const { hook: detail } = await request("/api/hooks/" + encodeURIComponent(hook.id) + "?projectId=" + encodeURIComponent(projectId ?? ""));
            command.textContent = detail.command;
            details.dataset.loaded = "true";
          } catch (error) { command.textContent = error.message; }
        };
        copy.append(details);
      }
      if (hook.toggleable && projectId) copy.append(projectSwitch(hook.id, title + " · " + source, hook.enabled));
      return row;
    });
    container.replaceChildren(...rows);
    applyHubFilter("hooks");
    empty.hidden = hooks.length > 0;
    if (!hooks.length) {
      empty.replaceChildren(statePanel("empty", "No hooks configured",
        "Add a hook and choose when it runs, such as when a tool starts or asks for approval.",
        "Add hook", () => hookDialog(), { disabled: !state.boot?.native, disabledTitle: "Available in the desktop app." }));
    } else empty.replaceChildren();
  }

  function hookDialog(item) {
    const event = field("Run when", "event", item?.event ?? "pre_tool", { choices: hookEvents });
    const command = field("Shell command", "command", item?.command, { required: true, multiline: true });
    const name = field("Name (optional)", "name", item?.name, { placeholder: "Block shell commands in tests" });
    name.lastElementChild.maxLength = 80;
    const matcher = field("Matcher (optional regex)", "matcher", item?.matcher);
    const timeout = field("Timeout (ms)", "timeoutMs", item?.timeoutMs ?? 5000, { type: "number", required: true, min: 50, max: 60000 });
    const projectId = activeProject()?.id;
    const scope = el("fieldset", undefined, "hook-scope");
    scope.append(el("legend", "Run in"));
    const hint = el("p", undefined, "muted");
    const hasFolder = Boolean(activeProject()?.workspace);
    const selected = item?.scope ?? (hasFolder ? "project" : "global");
    for (const [value, label] of [["project", "This project"], ["global", "All projects"]]) {
      const option = el("label");
      const input = el("input");
      input.type = "radio";
      input.name = "scope";
      input.value = value;
      input.checked = value === selected;
      input.disabled = value === "project" ? !hasFolder : item?.scope === "project" && !state.boot.trust?.trusted;
      input.onchange = () => {
        hint.textContent = value === "global" ? "Runs in all projects, including untrusted folders."
          : state.boot.trust?.trusted ? "Saved in this project’s .penguin/settings.json."
          : "This hook stays inactive until you trust this folder.";
      };
      if (input.checked) input.onchange();
      option.append(input, label);
      scope.append(option);
    }
    modal(item ? "Edit hook" : "Add hook", "Save hook", async form => {
      if (projectId !== activeProject()?.id) throw new Error("Project changed. Open the hook again.");
      await request(item ? "/api/hooks/" + encodeURIComponent(item.id) : "/api/hooks",
        item ? "PATCH" : "POST", { ...Object.fromEntries(form), projectId });
      await reloadBoot();
    }, [scope, hint, name, event, command, matcher, timeout], "Hooks receive event data as JSON on standard input.");
  }

  function mcpDialog(item, entry) {
    const name = field("Server name", "name", item?.name ?? entry?.id, { required: true, placeholder: "workspace-tools" });
    name.lastElementChild.readOnly = Boolean(item);
    const transports = [["stdio", "Local process (stdio)"], ["http", "Remote server (HTTP or HTTPS)"]];
    const allowed = entry?.compatibility.transports;
    const install = entry?.installation;
    const transport = field("Connection", "transport", item?.transport ?? allowed?.[0] ?? "stdio",
      { choices: allowed ? transports.filter(([id]) => allowed.includes(id)) : transports });
    const command = field("Executable", "command",
      item?.command ?? install?.command ?? (install?.kind === "npm" ? "npx" : undefined), { placeholder: "/path/to/server" });
    const args = field("Arguments", "args",
      item?.args?.join("\n") ?? (install?.kind === "npm" ? ["-y", install.packageName].join("\n") : undefined),
      { multiline: true, placeholder: "One argument per line" });
    const url = field("Server URL", "url", item?.url ?? install?.url, { type: "url", placeholder: "https://server.example/mcp" });
    const github = (entry?.id ?? item?.catalogId) === "github";
    const methods = github ? httpAuthOptions.map(([id, label]) => [id, id === "bearer" ? "GitHub personal access token" : label]) : httpAuthOptions;
    const hostedAuth = !item && install?.kind === "hosted" ? entry.authentication : undefined;
    const defaultMethod = hostedAuth?.type === "api-key" ? "header" : hostedAuth?.type === "bearer" ? "bearer" : "";
    const header = defaultMethod === "header" && /\bx-api-key\b/i.test(hostedAuth.detail ?? "") ? "x-api-key" : "";
    const authType = field("Authentication", "authType", item?.transport === "http" ? item.authType : defaultMethod, { choices: methods });
    const authHeaderName = field("Header name", "authHeaderName", item?.authHeaderName ?? header, { placeholder: "X-Service-Key" });
    const authEnv = field("Credential environment variable (optional)", "authEnv", item?.authEnv ?? entry?.authentication.environmentVariable, {
      placeholder: "SERVICE_API_KEY", pattern: "[A-Za-z_][A-Za-z0-9_]*",
    });
    const authToken = field("Credential", "authToken", "", { type: "password" });
    const oauthClientId = field("OAuth client ID (optional)", "oauthClientId", item?.oauthClientId ?? "", {
      placeholder: "For servers without dynamic client registration",
    });
    const oauthScopes = field("OAuth scopes (optional)", "oauthScopes", (item?.oauthScopes ?? []).join(" "), {
      placeholder: "Space-separated scopes",
    });
    const githubScopeOptions = [
      ["repo", "repo — grants read and write access to repositories"],
      ["read:org", "read:org — read-only access to organizations and teams"],
      ["read:user", "read:user — read-only access to your user profile"],
      ["user:email", "user:email — read-only access to your email addresses"],
      ["workflow", "workflow — read and write access to GitHub Actions workflows"],
      ["gist", "gist — read and write access to gists"],
    ];
    const scopeBoxes = [];
    const syncScopeBoxes = () => {
      const selected = new Set(oauthScopes.lastElementChild.value.split(/\s+/).filter(Boolean));
      for (const { scope, input } of scopeBoxes) input.checked = selected.has(scope);
    };
    if (github) {
      for (const [scope, label] of githubScopeOptions) {
        const choice = field(label, "", false, { type: "checkbox" });
        const input = choice.lastElementChild;
        input.removeAttribute("name");
        input.value = scope;
        input.dataset.oauthScope = scope;
        input.onchange = () => {
          const tokens = oauthScopes.lastElementChild.value.split(/\s+/).filter(Boolean);
          const next = input.checked
            ? tokens.includes(scope) ? tokens : [...tokens, scope]
            : tokens.filter(token => token !== scope);
          oauthScopes.lastElementChild.value = next.join(" ");
          syncScopeBoxes();
        };
        scopeBoxes.push({ scope, choice, input });
      }
    }
    const scopeGroup = scopeBoxes.length ? el("div") : undefined;
    if (scopeGroup) {
      scopeGroup.append(el("p", "Optional GitHub scopes (unchecked by default)", "muted"),
        ...scopeBoxes.map(({ choice }) => choice));
    }
    const oauthHelp = el("p", "After saving an HTTP server, use “Sign in with browser” if it advertises OAuth. Servers without dynamic client registration may require a public client ID and scopes.", "muted");
    if (["https://api.githubcopilot.com/mcp/", "https://api.githubcopilot.com/mcp"].includes(item?.url ?? install?.url)) {
      oauthHelp.textContent = "Leave the client ID blank to sign in with Code Penguin. To use your own GitHub OAuth app, enable Device Flow and enter its public client ID. Never enter a client secret.";
    }
    const shared = sharedMcpRuntimes(item);
    const shares = state.runtimes.filter(runtime => runtime.mcp === "shared-https").map(runtime => {
      const share = field("", "shareWithRuntimes", shared.includes(runtime), { type: "checkbox" });
      share.prepend(el("span"));
      share.lastElementChild.value = runtime.id;
      return { share, runtime };
    });
    const credential = authToken.lastElementChild;
    const help = el("p", undefined, "mcp-auth-help muted");
    help.id = "mcp-auth-help";
    credential.setAttribute("aria-describedby", help.id);
    credential.autocomplete = "new-password";
    const update = () => {
      const http = transport.lastElementChild.value === "http";
      const method = authType.lastElementChild.value;
      const envName = authEnv.lastElementChild.value.trim();
      syncScopeBoxes();
      const saved = item?.hasAuth && item.transport === transport.lastElementChild.value && (http
        ? method === item.authType && url.lastElementChild.value.trim() === item.url &&
          (method !== "header" || authHeaderName.lastElementChild.value.trim() === item.authHeaderName)
        : envName === item.authEnv && command.lastElementChild.value.trim() === item.command &&
          JSON.stringify(args.lastElementChild.value.trim().split("\n").filter(Boolean)) === JSON.stringify(item.args ?? []));
      command.hidden = args.hidden = http;
      url.hidden = !http;
      const serverName = name.lastElementChild.value.trim();
      const canShare = !isReservedOrchestratorName(serverName) &&
        (http ? /^https:\/\//i.test(url.lastElementChild.value.trim()) : command.lastElementChild.value.trim().length > 0);
      for (const { share, runtime } of shares) {
        share.hidden = false;
        share.firstElementChild.textContent = "Share with " + runtime.label + (http ? " (HTTPS only)" : " (local proxy)");
        share.lastElementChild.disabled = !canShare;
      }
      authType.hidden = !http;
      authHeaderName.hidden = !http || method !== "header";
      oauthClientId.hidden = oauthScopes.hidden = !http;
      if (scopeGroup) scopeGroup.hidden = !http;
      oauthHelp.hidden = !http;
      authEnv.hidden = http;
      authToken.hidden = http ? !method : !envName;
      command.lastElementChild.required = !http;
      url.lastElementChild.required = http;
      authEnv.lastElementChild.disabled = http;
      command.lastElementChild.disabled = args.lastElementChild.disabled = http;
      url.lastElementChild.disabled = authType.lastElementChild.disabled = !http;
      authHeaderName.lastElementChild.disabled = authHeaderName.hidden;
      oauthClientId.lastElementChild.disabled = !http;
      oauthScopes.lastElementChild.disabled = !http;
      for (const { input } of scopeBoxes) input.disabled = !http;
      authHeaderName.lastElementChild.required = !authHeaderName.hidden;
      credential.disabled = authToken.hidden;
      credential.required = !credential.disabled && !saved;
      credential.placeholder = saved ? "••••••••" : method === "basic" ? "username:password" : "";
      if (authToken.hidden) {
        help.textContent = item?.hasAuth ? "Saving will remove the stored credential." : http ? "" : "Penguin passes the credential only to this server’s process.";
      } else if (saved) {
        help.textContent = "Leave this blank to keep the saved credential.";
      } else {
        help.textContent = state.boot.keyStorage ? "Penguin encrypts this credential using the system keyring." : "Unlock your system keyring to save a new credential.";
      }
      help.hidden = !help.textContent;
    };
    transport.lastElementChild.onchange = authType.lastElementChild.onchange = () => {
      credential.value = "";
      update();
    };
    for (const input of [name, authEnv, authHeaderName, command, args, url]) input.lastElementChild.oninput = update;
    oauthScopes.lastElementChild.oninput = syncScopeBoxes;
    update();
    modal(item ? "Edit MCP server" : entry ? `Configure ${entry.name}` : "Add MCP server", entry ? "Save disabled server" : "Save server", (form) =>
      save({ ...Object.fromEntries(form), kind: "mcp", disabled: item?.disabled ?? Boolean(entry),
        shareWithRuntimes: form.getAll("shareWithRuntimes"),
        ...(entry ? { catalogId: entry.id } : {}) }),
    [name, transport, command, args, url, authType, authHeaderName, authEnv, authToken,
      oauthClientId, oauthScopes, ...(scopeGroup ? [scopeGroup] : []), oauthHelp, ...shares.map(({ share }) => share), help],
    entry ? "Available in all projects. Enable this server and grant access per project when ready."
      : !item ? "Available in all projects, enabled here. Enable it in other projects from their settings."
      : item.scope === "global" ? "Changing this definition affects every project that uses it." : undefined);
    (item ? transport : name).lastElementChild.focus();
  }

  function renderAgents() {
    const running = [...state.agents.values()];
    const live = $("agent-live");
    live.replaceChildren(...running.map((agent) => agentRow(agent, true)));
    $("agent-history").replaceChildren(...state.agentHistory.map((agent) => agentRow(agent)));
    if (!running.length && !state.agentHistory.length) {
      $("agent-history").append(statePanel("empty", "No delegated tasks yet",
        "Delegated tasks appear here as your chats run.",
        "Start a chat", () => { show("chat"); focusComposer(); }, { id: "agents-empty" }));
    }
  }

  function agentRow(agent, live = false) {
    const row = el("div", undefined, "record");
    const detail = el("details");
    const name = agent.name ?? agent.agent;
    const ended = agent.success ? "Completed" : agent.status === "stopped" ? "Stopped" : "Unsuccessful";
    detail.append(el("summary", `${name} / ${!live || agent.done ? ended : agent.status === "queued" ? "Queued" : "Running"}`));
    if (agent.prompt) detail.append(el("p", agent.prompt));
    if (agent.output || agent.error || live) {
      const output = el("pre", agent.output || agent.error || agent.partial || "");
      if (live) output.dataset.agentOutput = agent.id;
      output.hidden = !output.textContent;
      detail.append(output);
    }
    if (agent.toolsUsed?.length) detail.append(el("p", agent.toolsUsed.join(", ")));
    for (const event of agent.events ?? []) detail.append(el("pre", event));
    row.append(detail);
    if (agent.session) row.append(button("Open chat", () => openSession(agent.session)));
    return row;
  }

  async function loadAgents() {
    const projectId = activeProject()?.id;
    if (!state.agentHistory.length && !state.agents.size) {
      $("agent-history").replaceChildren(statePanel("loading", "Loading delegated tasks…", ""));
    }
    try {
      await refreshAgents();
    } catch (error) {
      if (state.view !== "agents" || projectId !== activeProject()?.id) return;
      $("agent-history").replaceChildren(statePanel("error", "Could not load delegated tasks",
        error.message, "Retry", () => void loadAgents()));
    }
  }

  async function refreshAgents() {
    const projectId = activeProject()?.id;
    const history = projectId ? await request(`/api/agents?projectId=${encodeURIComponent(projectId)}`) : [];
    if (projectId !== activeProject()?.id) return;
    state.agentHistory = history;
    for (const [id, agent] of state.agents) {
      if (agent.done && state.agentHistory.some((item) => item.session === agent.session &&
          item.agent === agent.name && item.output === agent.output)) state.agents.delete(id);
    }
    renderAgents();
  }

  return {
    atelier, renderProviders, testProviderConnection, providerDialog, catalogLink, showMcpCatalog,
    loadMcpCatalog, renderMcpCatalog, mcpConnections, renderServers, oauthPolls, stopOAuth, mcpDialog,
    importSkill, renderHooks, hookDialog, renderAgents, loadAgents, refreshAgents,
  };
}
