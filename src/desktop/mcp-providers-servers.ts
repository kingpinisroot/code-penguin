import type { McpServerConfig } from "../config/types.js";
import { DEFAULT_MCP_CALL_LIMIT_MS, MAX_MCP_CALL_LIMIT_MS, MIN_MCP_CALL_LIMIT_MS } from "../mcp/limits.js";
import type { CatalogEntry, McpCatalogData, McpProvidersDeps, McpServer } from "./mcp-providers-types.js";
import type { ChoiceOption, FieldLabel, NextRunResult, NoticeSeverity, RequestFailure } from "./renderer-types.js";

// MCP servers: the catalog, the configured servers with their access for this project, browser
// sign-in, and the dialog that adds or edits a server.

type ConnectionState = "connected" | "unavailable" | "blocked" | "credential-unavailable";

interface OAuthStartResult {
  connected?: boolean;
  supported?: boolean;
  opened?: boolean;
  /** Always set once a sign-in has started. */
  authorizationUrl: string;
}

/** One browser sign-in. It is current while `oauthPolls` still holds it. */
interface OAuthFlow {
  timer?: ReturnType<typeof setTimeout>;
  /** Shown in a dialog when the browser did not open by itself. */
  address?: HTMLElement;
}

const httpAuthOptions: ChoiceOption[] = [["", "Browser OAuth or no credential"], ["bearer", "Bearer token"], ["basic", "Basic authentication"], ["api-key", "API key (X-API-Key)"], ["header", "Custom header"]];
const connectionLabel: Readonly<Record<string, string | undefined>> = {
  connected: "Connected at last check", unavailable: "Connection failed", blocked: "Blocked by sandbox policy",
  "credential-unavailable": "Saved credential could not be unlocked",
};
const credentialLabel: Readonly<Record<string, string | undefined>> = { keyring: "Credential saved in keyring", environment: "Credential configured via environment",
  required: "Credential required", configured: "Authentication configured", none: "No credential configured" };

export type McpServersUi = ReturnType<typeof mountMcpServers>;

export function mountMcpServers(deps: McpProvidersDeps) {
  const {
    $, el, button, state, request, notice, savedNotice, statePanel, modal, field, editorButton, settingsBusy, save, reloadBoot,
    syncControls, choices, activeProject, usageTable, isReservedOrchestratorName, rowFocus, discover, record, integrationItemFor,
    mcpStepper, runtimeMatrix, applyHubFilter, copyButton,
  } = deps;
  const mcpConnections = new Map<string, ConnectionState>();

  // ---- Catalog ------------------------------------------------------------
  function showMcpCatalog(open: boolean, data?: McpCatalogData) {
    $("mcp-catalog").hidden = !open;
    $("mcp-configured").hidden = open;
    $("mcp-catalog-tab").setAttribute("aria-pressed", String(open));
    $("mcp-configured-tab").setAttribute("aria-pressed", String(!open));
    $("add-mcp").hidden = open;
    if (open && data) setMcpCatalog(data);
    else if (open) void loadMcpCatalog();
  }

  function setMcpCatalog(data: McpCatalogData) {
    deps.catalogData = data;
    const category = $<HTMLSelectElement>("mcp-category");
    choices(category, [["", "All categories"], ...data.categories.map(({ id, name }): ChoiceOption => [id, name])], category.value);
    category.disabled = false;
    renderMcpCatalog();
    syncControls();
  }

  async function loadMcpCatalog() {
    const project = activeProject()?.id;
    const current = ++deps.catalogRequest;
    deps.catalogData = undefined;
    $<HTMLSelectElement>("mcp-category").disabled = true;
    $("mcp-catalog-status").dataset.state = "loading";
    $("mcp-catalog-list").replaceChildren(statePanel("loading", "Loading MCP catalog…", ""));
    $("mcp-catalog-status").textContent = "Loading catalog…";
    try {
      const data = await request<McpCatalogData>(`/api/mcp/catalog${project ? `?projectId=${encodeURIComponent(project)}` : ""}`);
      if (current !== deps.catalogRequest || project !== activeProject()?.id) return;
      $("mcp-catalog-status").dataset.state = "";
      setMcpCatalog(data);
    } catch (error) {
      if (current !== deps.catalogRequest) return;
      $("mcp-catalog-status").dataset.state = "error";
      $("mcp-catalog-status").textContent = (error as RequestFailure).message;
      $("mcp-catalog-list").replaceChildren(statePanel("error", "Could not load the MCP catalog",
        (error as RequestFailure).message, "Retry", () => void loadMcpCatalog()));
    }
  }

  function catalogLink(label: string, url: string) {
    const link = el("a", label);
    if (URL.canParse(url) && new URL(url).protocol === "https:") link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function renderMcpCatalog() {
    if (!deps.catalogData) return;
    const category = $<HTMLSelectElement>("mcp-category").value;
    const query = $<HTMLInputElement>("mcp-search").value.trim().toLowerCase();
    const entries = deps.catalogData.entries.filter((entry) => (!category || entry.category === category) &&
      `${entry.name} ${entry.description} ${entry.provider.name}`.toLowerCase().includes(query));
    $("mcp-catalog-status").textContent = entries.length
      ? entries.length + (entries.length === 1 ? " server" : " servers") : "No matching MCP servers.";
    $("mcp-catalog-status").dataset.state = entries.length ? "" : "empty";
    if (!entries.length) {
      $("mcp-catalog-list").replaceChildren(statePanel("empty", "No matching MCP servers",
        "Try a different search or category.", "Clear filters", () => {
          $<HTMLInputElement>("mcp-search").value = "";
          $<HTMLSelectElement>("mcp-category").value = "";
          renderMcpCatalog();
        }));
      return;
    }
    $("mcp-catalog-list").replaceChildren(...entries.map((entry) => {
      const card = el("article", undefined, "catalog-entry");
      const header = el("header");
      const logo = el("span", entry.provider.name.slice(0, 1), "catalog-logo");
      logo.setAttribute("aria-hidden", "true");
      if (/^\/provider-logos\/[a-z0-9-]+\.svg$/.test(entry.provider.logoUrl!)) {
        const image = el("img");
        image.alt = "";
        image.onload = () => logo.replaceChildren(image);
        image.src = entry.provider.logoUrl!;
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
        const server = state.boot!.mcp.find((item) => item.name === name);
        const connection = !transportSupported ? "Unsupported transport" : disabled ? "Disabled"
          : connectionLabel[mcpConnections.get(name)!] ?? "Connection not checked";
        details.append(el("dt", name), el("dd", `${connection} · ${credentialLabel[server?.credentialSource!] ?? "Credential status unknown"}`));
      }
      const actions = el("div", undefined, "row-actions");
      actions.append(catalogLink("Documentation", entry.documentationUrl), catalogLink("Installation guide", entry.installation.instructionsUrl));
      if (entry.configurations.length) actions.append(button("View configured servers", () => showMcpCatalog(false)));
      if (entry.authentication.type === "oauth") {
        actions.append(el("small", "Use the server authentication settings to connect.", "muted"));
      }
      if (state.boot!.native && activeProject()) {
        actions.append(editorButton("Configure server…", () => mcpDialog(undefined, entry)));
      }
      const location = entry.installation.packageName ?? entry.installation.command ?? entry.installation.url;
      card.append(header, el("p", entry.description), el("code", location), details, actions);
      return card;
    }));
  }

  // ---- Configured servers -------------------------------------------------
  function projectMcpSwitch(server: McpServer) {
    return projectSwitch("mcp:" + server.name, server.name, Boolean(server.enabledInProject));
  }

  function projectSwitch(id: string, name: string, enabled: boolean) {
    const line = el("div", undefined, "mcp-access");
    const label = "Enabled in this project";
    const toggle = button("", async () => {
      toggle.disabled = true;
      try {
        await request("/api/capabilities", "PATCH", { runtime: "penguin", id,
          projectId: activeProject()!.id, enabled: !enabled });
        await reloadBoot();
      } catch (error) {
        toggle.disabled = settingsBusy();
        notice((error as RequestFailure).message);
      }
    }, "capability-toggle");
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", label + " · " + name + " · Penguin");
    toggle.setAttribute("aria-checked", String(enabled));
    toggle.disabled = settingsBusy();
    line.append(toggle, el("span", label + " · Penguin"));
    return line;
  }

  function sharedMcpRuntimes(server: McpServer | undefined) {
    if (!server || isReservedOrchestratorName(server.name ?? "")) return [];
    if (server.transport === "http") {
      const url = URL.canParse(server.url!) ? new URL(server.url!) : null;
      if (url?.protocol !== "https:" || url.username || url.password) return [];
    } else if (server.transport !== "stdio" || typeof server.command !== "string" || !server.command.trim()) return [];
    return state.runtimes.filter(({ id, mcp }) => mcp === "shared-https" &&
      (server.shareWithRuntimes?.includes(id) || (id === "antigravity" && server.shareWithAntigravity)));
  }

  function renderServers() {
    const restore = rowFocus($("servers"), "data-server");
    const container = $("servers");
    container.replaceChildren(...state.boot!.mcp.map((server) => {
      const remote = server.transport === "http";
      const endpoint = remote && URL.canParse(server.url!) ? new URL(server.url!) : null;
      const transport = endpoint ? endpoint.protocol.slice(0, -1).toUpperCase() : remote ? "HTTP(S)" : "Local process";
      const scope = server.scope ?? (server.custom ? "project" : "config");
      const global = scope === "global";
      const actions = scope !== "config" ? [
        editorButton("Edit", () => mcpDialog(server)),
        ...(!global || server.disabled ? [editorButton(server.disabled ? "Enable server" : "Disable server",
          () => save({ kind: "toggleMcp", name: server.name }).catch((error) => notice((error as RequestFailure).message)))] : []),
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
      if (remote && ["connected", "expired"].includes(server.oauthStatus!)) {
        actions.push(editorButton("Disconnect OAuth", () => void oauthDisconnect(server)));
      }
      const row = record(server.name, endpoint ? `${transport} / ${endpoint.host}` : transport, actions,
        server.disabled ? "Disabled" : server.projectOptIn ? "Opt-in required" : server.enabledInProject === false ? "Off here" : connectionLabel[mcpConnections.get(server.name)!] ?? "Connection not checked");
      row.dataset.scope = scope;
      row.dataset.server = server.name;
      row.classList.add("mcp-server-row");
      const copy = row.firstElementChild;
      const heading = copy.querySelector("h3")!;
      if (/^\/provider-logos\/[a-z0-9-]+\.svg$/.test(server.logoUrl ?? "")) {
        const logo = el("span", undefined, "catalog-logo mcp-server-logo");
        logo.setAttribute("aria-hidden", "true");
        const image = el("img");
        image.alt = "";
        image.src = server.logoUrl!;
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
    if (!state.boot!.mcp.length) {
      const native = Boolean(state.boot!.native);
      container.append(statePanel("empty", "No MCP servers configured",
        "No MCP servers are configured for this workspace. Add a server or browse the catalog for supported integrations.",
        native ? "Add server" : "Browse MCP catalog",
        () => native ? mcpDialog() : showMcpCatalog(true), { id: "mcp-empty" }));
    }
  }

  // ---- Browser sign-in ----------------------------------------------------
  const oauthPolls = new Map<string, OAuthFlow>();

  function stopOAuth(name: string) {
    const flow = oauthPolls.get(name);
    if (!flow) return;
    clearTimeout(flow.timer);
    oauthPolls.delete(name);
    if (flow.address?.isConnected && $<HTMLDialogElement>("dialog").open) $<HTMLDialogElement>("dialog").close();
  }

  async function oauthConnect({ name }: Pick<McpServer, "name">) {
    if (oauthPolls.has(name)) return;
    const flow: OAuthFlow = {};
    oauthPolls.set(name, flow);
    const current = () => oauthPolls.get(name) === flow;
    const finish = async (message: string, severity: NoticeSeverity = "warning") => {
      if (!current()) return;
      stopOAuth(name);
      notice(message, severity);
      await reloadBoot().catch((error) => notice((error as RequestFailure).message));
    };
    renderServers();
    syncControls();
    try {
      const result = await request<OAuthStartResult>("/api/mcp/oauth/start", "POST", { name });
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
          const status = await request<{ connected: boolean }>(`/api/mcp/oauth/status?name=${encodeURIComponent(name)}`);
          if (status.connected) return finish(`${name} is connected.`, "success");
        } catch (error) {
          return finish((error as RequestFailure).message || `Could not check sign-in for ${name}. Try again.`);
        }
        if (current()) flow.timer = setTimeout(poll, 2000);
      }
      flow.timer = setTimeout(poll, 1500);
    } catch (error) {
      const message = /protected resource metadata.*HTTP (404|405)|did not advertise/i.test((error as RequestFailure).message)
        ? `${name} did not advertise usable OAuth metadata. Check the URL or configure an API key or bearer token.`
        : (error as RequestFailure).message;
      const needsClient = current() && (error as RequestFailure).code === "oauth_client_required";
      await finish(message);
      if (needsClient && !$<HTMLDialogElement>("dialog").open && !$("mcp").hidden) {
        const server = state.boot!.mcp.find(item => item.name === name);
        if (server && (server.custom || ["global", "project"].includes(server.scope!))) {
          mcpDialog(server);
          $("dialog").querySelector<HTMLInputElement>("[name=oauthClientId]")?.focus();
        }
      }
    }
  }

  async function oauthDisconnect({ name }: Pick<McpServer, "name">) {
    stopOAuth(name);
    try {
      const result = await request<NextRunResult>(`/api/mcp/oauth?name=${encodeURIComponent(name)}`, "DELETE");
      savedNotice(`${name} was disconnected.`, result);
      await reloadBoot();
    } catch (error) { notice((error as RequestFailure).message); }
  }

  // ---- Server dialog ------------------------------------------------------
  function mcpDialog(item?: McpServer, entry?: CatalogEntry) {
    const name = field("Server name", "name", item?.name ?? entry?.id, { required: true, placeholder: "workspace-tools" });
    name.lastElementChild.readOnly = Boolean(item);
    const transports: Array<readonly [McpServerConfig["transport"], string]> = [["stdio", "Local process (stdio)"], ["http", "Remote server (HTTP or HTTPS)"]];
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
    const methods = github ? httpAuthOptions.map(([id, label]): ChoiceOption => [id, id === "bearer" ? "GitHub personal access token" : label]) : httpAuthOptions;
    const hostedAuth = !item && install?.kind === "hosted" ? entry!.authentication : undefined;
    const defaultMethod = hostedAuth?.type === "api-key" ? "header" : hostedAuth?.type === "bearer" ? "bearer" : "";
    const header = defaultMethod === "header" && /\bx-api-key\b/i.test(hostedAuth!.detail ?? "") ? "x-api-key" : "";
    const authType = field("Authentication", "authType", item?.transport === "http" ? item.authType : defaultMethod, { choices: methods });
    const authHeaderName = field("Header name", "authHeaderName", item?.authHeaderName ?? header, { placeholder: "X-Service-Key" });
    const authEnv = field("Credential environment variable (optional)", "authEnv", item?.authEnv ?? entry?.authentication.environmentVariable, {
      placeholder: "SERVICE_API_KEY", pattern: "[A-Za-z_][A-Za-z0-9_]*",
    });
    const authToken = field("Credential", "authToken", "", { type: "password" });
    const callLimit = field("Tool call limit in seconds (optional)", "callLimit", item?.timeoutMs ? item.timeoutMs / 1000 : "", {
      type: "number", min: MIN_MCP_CALL_LIMIT_MS / 1000, max: MAX_MCP_CALL_LIMIT_MS / 1000, placeholder: String(DEFAULT_MCP_CALL_LIMIT_MS / 1000),
      title: "Progress reported by the server restarts this limit, up to one hour in total.",
    });
    callLimit.lastElementChild.step = "any";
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
    const scopeBoxes: Array<{ scope: string; choice: FieldLabel; input: HTMLInputElement }> = [];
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
    if (["https://api.githubcopilot.com/mcp/", "https://api.githubcopilot.com/mcp"].includes((item?.url ?? install?.url)!)) {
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
        share.firstElementChild!.textContent = "Share with " + runtime.label + (http ? " (HTTPS only)" : " (local proxy)");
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
        help.textContent = state.boot!.keyStorage ? "Penguin encrypts this credential using the system keyring." : "Unlock your system keyring to save a new credential.";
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
    modal(item ? "Edit MCP server" : entry ? `Configure ${entry.name}` : "Add MCP server", entry ? "Save disabled server" : "Save server", (form) => {
      const { callLimit: seconds, ...values } = Object.fromEntries(form);
      return save({ ...values, kind: "mcp", disabled: item?.disabled ?? Boolean(entry),
        shareWithRuntimes: form.getAll("shareWithRuntimes"),
        timeoutMs: seconds ? Math.round(Number(seconds) * 1000) : "",
        ...(entry ? { catalogId: entry.id } : {}) });
    },
    [name, transport, command, args, url, authType, authHeaderName, authEnv, authToken,
      oauthClientId, oauthScopes, ...(scopeGroup ? [scopeGroup] : []), oauthHelp, callLimit, ...shares.map(({ share }) => share), help],
    entry ? "Available in all projects. Enable this server and grant access per project when ready."
      : !item ? "Available in all projects, enabled here. Enable it in other projects from their settings."
      : item.scope === "global" ? "Changing this definition affects every project that uses it." : undefined);
    (item ? transport : name).lastElementChild.focus();
  }

  return {
    mcpConnections, showMcpCatalog, loadMcpCatalog, catalogLink, renderMcpCatalog, projectSwitch, renderServers, oauthPolls, stopOAuth,
    mcpDialog,
  };
}
