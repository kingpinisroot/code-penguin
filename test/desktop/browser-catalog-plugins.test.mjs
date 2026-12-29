import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ArtifactStore, MemoryDraftStore, startDesktop } from "../../dist/desktop/server.mjs";
import { appendSessionEvent, createSession, loadSession, runtimeLink, runtimeSegments } from "../../src/sessions/index.ts";

import { browserPage, desktopApi, executable, threadBrowser, threadPage, waitFor } from "./workbench-test-helpers.mjs";

test("HTTP MCP browser sign-in uses a public client without a PAT and reports unsupported servers",
  { skip: (!executable || typeof WebSocket !== "function") && "Requires Chromium", timeout: 30_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-browser-oauth-"));
    const workspace = join(root, "project");
    const previous = process.env.PENGUIN_HOME;
    process.env.PENGUIN_HOME = join(root, "home");
    await Promise.all([mkdir(workspace), mkdir(process.env.PENGUIN_HOME)]);
    t.after(async () => {
      if (previous === undefined) delete process.env.PENGUIN_HOME;
      else process.env.PENGUIN_HOME = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const peer = createServer((req, res) => {
      if (req.url === "/mcp") {
        res.writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${origin}/resource"` });
        return res.end();
      }
      const routes = {
        "/resource": { resource: origin + "/mcp", authorization_servers: [origin] },
        "/.well-known/oauth-authorization-server": { issuer: origin, authorization_endpoint: origin + "/authorize", token_endpoint: origin + "/token" },
        "/token": { access_token: "fixture-private-access", refresh_token: "fixture-private-refresh" },
      };
      res.end(JSON.stringify(routes[req.url] ?? {}));
    });
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const origin = `http://127.0.0.1:${peer.address().port}`;
    t.after(() => { peer.close(); peer.closeAllConnections(); });
    const mcp = {
      github: { catalogId: "github", transport: "http", url: origin + "/mcp" },
      other: { transport: "http", url: origin + "/public" },
    };
    let saved;
    const tokens = new Map();
    const { url, server } = await startDesktop({ cwd: workspace, preferences: {
      get: () => ({ mcp }), keyStorage: () => true, key: async () => undefined,
      mcpOAuth: async name => tokens.get(name),
      saveMcpOAuth: async (name, value) => value ? tokens.set(name, value) : tokens.delete(name),
      save: async update => {
        saved = update;
        mcp.github.oauth = { clientId: update.oauthClientId, scopes: update.oauthScopes.split(" ") };
      },
    }, openExternal: async () => { throw Error("No default browser"); } });
    t.after(() => { server.close(); server.closeAllConnections(); });
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    await send("Page.navigate", { url });
    const until = (expr) => waitFor(() => evaluate(expr), expr);
    await until(`document.querySelector("#new")?.disabled === false`);
    await evaluate(`
      window.q = selector => document.querySelector(selector);
      window.act = (name, label) => {
        const row = [...document.querySelectorAll("#servers .record")].find(r => r.textContent.startsWith(name));
        [...row.querySelectorAll("button")].find(b => b.textContent.startsWith(label)).click();
      };
      q('#sidebar [data-view=integrations]').click();
      q('#integration-hub [data-view=mcp]').click();
      act("other", "Sign in");
    `);
    await until(`q("#alert").textContent.includes("did not advertise OAuth")`);
    await evaluate('act("github", "Edit")');
    assert.ok(await evaluate(`q("[name=authType]").textContent.includes("personal access token") && q("[name=authToken]").disabled`));
    assert.equal(await evaluate('q("[name=oauthScopes]").value'), "");
    const scopeChoices = await evaluate(`[...document.querySelectorAll("#dialog input[data-oauth-scope]")].map(box => ({
      scope: box.dataset.oauthScope, checked: box.checked, label: box.closest("label").textContent,
    }))`);
    assert.match(scopeChoices.find(item => item.scope === "repo").label, /repo.*write/);
    assert.ok(scopeChoices.find(item => item.scope === "read:org") && scopeChoices.find(item => item.scope === "read:user"));
    assert.ok(scopeChoices.every(item => !item.checked));
    assert.equal(await evaluate(`(() => {
      const scopes = q("[name=oauthScopes]");
      scopes.value = "custom:scope";
      scopes.dispatchEvent(new Event("input", { bubbles: true }));
      const box = scope => [...document.querySelectorAll("#dialog input[data-oauth-scope]")]
        .find(item => item.dataset.oauthScope === scope);
      box("repo").click();
      box("read:user").click();
      q("[name=oauthClientId]").value = "public-id";
      return scopes.value;
    })()`), "custom:scope repo read:user");
    assert.ok(await evaluate(`[...document.querySelectorAll("#dialog input[data-oauth-scope]")]
      .filter(box => box.checked).map(box => box.dataset.oauthScope).join(" ") === "repo read:user"`));
    await evaluate('q("#confirm").click()');
    await until('!q("#dialog").open');
    assert.equal(saved.authToken, undefined);
    assert.equal(saved.oauthScopes, "custom:scope repo read:user");
    await evaluate('act("github", "Sign in")');
    await until('q("#dialog[open] code")?.textContent.includes("/authorize")');
    const authorization = new URL(await evaluate('q("#dialog code").textContent'));
    assert.equal(authorization.searchParams.get("client_id"), "public-id");
    assert.equal(authorization.searchParams.get("scope"), "custom:scope repo read:user");
    const callback = new URL(authorization.searchParams.get("redirect_uri"));
    callback.searchParams.set("state", authorization.searchParams.get("state"));
    callback.searchParams.set("code", "test-code");
    assert.equal((await fetch(callback)).status, 200);
    await until(`!q("#dialog").open && q('.oauth-state[data-status=connected]')`);
    assert.doesNotMatch(await evaluate("document.body.innerText"), /fixture-private/);
    await evaluate('act("github", "Disconnect")');
    await until(`!q('.oauth-state[data-status=connected]')`);
    assert.equal(tokens.size, 0);
  });

async function pluginPage(t, extraSkills = [], files = {}) {
  const pluginInstaller = {
    async cloneImpl({ url, destination }) {
      assert.equal(url, "https://github.com/google/elephant-goldfish-model.git");
      await writePlugin(destination);
      return { commit: "a".repeat(40) };
    },
  };
  async function writePlugin(root) {
    for (const dir of [".claude-plugin", "skills/egm", "agents", "hooks"]) await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, ".claude-plugin/plugin.json"), JSON.stringify({
      name: "egm", displayName: "Elephant-Goldfish Model", version: "1.2.3", icon: "./icon.svg", author: { name: "Example" },
    }));
    await writeFile(join(root, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg>');
    await writeFile(join(root, "skills/egm/SKILL.md"), "---\nname: egm\ndescription: Check work\nargument-hint: <brief>\n---\nCheck $ARGUMENTS.");
    for (const skill of extraSkills) {
      await mkdir(join(root, "skills", skill.slug), { recursive: true });
      await writeFile(join(root, "skills", skill.slug, "SKILL.md"),
        `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n${skill.instructions ?? "Follow the skill."}`);
    }
    await writeFile(join(root, "agents/goldfish.md"), "---\ndescription: Fresh eyes\ncolor: orange\n---\nReview the work.");
    await writeFile(join(root, "hooks/hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } }));
    await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { type: "http", url: "https://example.com/mcp" } } }));
  }
  let folder, market, session;
  const page = await threadPage(t, async (create, { workspace }) => {
    session = await create("Plugins");
    for (const [name, content] of Object.entries(files)) await writeFile(join(workspace, name), content);
    pluginInstaller.claudeHome = join(workspace, ".claude");
    market = join(pluginInstaller.claudeHome, "plugins/cache/official");
    folder = join(market, "egm");
    await writePlugin(folder);
    await mkdir(join(market, ".claude-plugin"));
    await mkdir(join(market, "other/.claude-plugin"), { recursive: true });
    await writeFile(join(market, "other/.claude-plugin/plugin.json"), JSON.stringify({ name: "other", version: "1.0.0" }));
    await writeFile(join(market, ".claude-plugin/marketplace.json"), JSON.stringify({
      name: "official", plugins: [{ name: "other", source: "./other" }, { name: "egm", source: "./egm", description: "Review work" }],
    }));
    await writeFile(join(pluginInstaller.claudeHome, "plugins/installed_plugins.json"), JSON.stringify({
      version: 2, plugins: { "egm@official": [{ scope: "user", installPath: folder }] },
    }));
  }, undefined, undefined, pluginInstaller);
  await page.evaluate(`window.installs = [];
    const originalFetch = window.fetch;
    window.fetch = (path, options) => {
      if (path === "/api/plugins/install" && options.method === "POST") installs.push(JSON.parse(options.body));
      return originalFetch(path, options);
    };
    window.loaded = selector => q(selector)?.naturalWidth > 0 && q(selector).alt === "";
    window.pluginAction = label => [...document.querySelectorAll("#plugin-list button")].find(b => b.textContent === label);
    q("[data-view=plugins]").click()`);
  return { ...page, folder, market, session };
}

async function enableFixturePlugin(page, folder) {
  const { evaluate, until } = page;
  await evaluate(`q("#install-plugin").click(); q("#dialog [name=path]").value = ${JSON.stringify(folder)}; q("#confirm").click()`);
  await until('!q("#dialog").open && loaded("#plugin-list img.plugin-icon")');
  await evaluate('pluginAction("Permissions…").click()');
  await until('q("#dialog").open');
  await evaluate('document.querySelectorAll("#dialog [name=granted]").forEach(box => box.click()); q("#confirm").click()');
  await until('!q("#dialog").open && !pluginAction("Enable").disabled');
  await evaluate('pluginAction("Enable").click()');
  await until('q("#plugin-list .status")?.textContent === "Enabled"');
  await evaluate('q("[data-view=chat]").click(); q(".session").click()');
  await until('q("#breadcrumb").textContent === "Plugins" && !q("#runtime").disabled');
}

test("Plugins catalog filters by category and search and installs EGM by catalog ID", threadBrowser, async t => {
  const { evaluate, until, send } = await pluginPage(t);
  await evaluate('q("#plugins-catalog-tab").click()');
  await until(`loaded('#plugins-catalog img[src="/plugin-logos/egm.svg"]')`);
  await evaluate('window.filterFormat = format => { const field = q("#plugin-catalog-format"); field.value = format; field.dispatchEvent(new Event("change")); }; filterFormat("openai")');
  assert.ok(await evaluate('q("#plugin-catalog-list").textContent.includes("Build Web Apps")'));
  await until(`loaded('#plugins-catalog img[src="/plugin-logos/remotion.svg"]') && loaded('#plugins-catalog img[src="/plugin-logos/hyperframes.svg"]')`);
  assert.ok(await evaluate('[...q("#plugin-catalog-list").children].every(card => card.textContent.includes("OpenAI / Codex"))'));
  await evaluate('filterFormat("claude-code")');
  assert.ok(await evaluate('!q("#plugin-catalog-list").textContent.includes("Build Web Apps")'));
  await until(`loaded('#plugins-catalog img[src="/plugin-logos/skill-creator.svg"]') && loaded('#plugins-catalog img[src="/plugin-logos/math-olympiad.svg"]')`);
  await evaluate('filterFormat("")');
  assert.equal(await evaluate('q("#plugins-catalog h3").textContent'), "Elephant-Goldfish Model");
  await evaluate(`window.category = id => {
    q("#plugin-catalog-category").value = id;
    q("#plugin-catalog-category").dispatchEvent(new Event("change"));
  }; category("design")`);
  assert.equal(await evaluate('q("#plugins-catalog h3").textContent'), "Frontend Design");
  await evaluate('q("#plugin-catalog-search").value = "GOOGLE"; q("#plugin-catalog-search").dispatchEvent(new Event("input"))');
  assert.equal(await evaluate('q("#plugins-catalog h3")'), null);
  await evaluate('category("development")');
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#plugins-catalog h3"), h => h.textContent)'), ["Elephant-Goldfish Model"]);
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 720, deviceScaleFactor: 1, mobile: false });
  assert.ok(await evaluate('q("#plugins-catalog").scrollWidth <= q("#plugins-catalog").clientWidth'));
  await evaluate('q("#plugin-catalog-list button").click()');
  await until('q("#plugin-catalog-list button")?.textContent === "View installed" && !q("#plugin-controls").disabled');
  assert.deepEqual(await evaluate("installs"), [{ catalogId: "egm" }]);
  await evaluate('q("#plugin-catalog-list button").click()');
  assert.equal(await evaluate('document.activeElement.dataset.plugin'), "egm");
  assert.match(await evaluate('q("#plugin-list").innerText'), /catalog: egm/);
});

test("Plugins import discovers local Claude Code icons and imports a disabled copy", threadBrowser, async t => {
  const { evaluate, until } = await pluginPage(t);
  await evaluate('q("#plugins-claude-tab").click()');
  await until('loaded("#plugins-claude img.plugin-icon")');
  for (const text of ["Elephant-Goldfish Model", "v1.2.3", "user", "official", "1 skill", "1 agent", "1 hook", "1 MCP server"]) {
    assert.ok(await evaluate(`q("#plugins-claude").textContent.includes(${JSON.stringify(text)})`), text);
  }
  await evaluate('q("#plugin-claude-list button").click()');
  await until('q("#plugin-claude-list .status")?.textContent === "Installed" && !q("#plugin-controls").disabled');
  assert.deepEqual(await evaluate("installs"), [{ claudeLocalKey: "egm@official" }]);
  await evaluate('q("#refresh-claude-plugins").click()');
  await until('loaded("#plugins-claude img.plugin-icon") && !q("#plugin-claude-list button")');
  await evaluate('q("#plugins-installed-tab").click()');
  assert.match(await evaluate('q("#plugin-list").innerText'), /Claude Code import[\s\S]*Disabled/);
});

test("Plugins enable refreshes helper, skill and slash icons and permissions without reloading", threadBrowser, async t => {
  const { evaluate, until, folder } = await pluginPage(t);
  await evaluate(`q("#install-plugin").click(); q("#dialog [name=path]").value = ${JSON.stringify(folder)}; q("#confirm").click()`);
  await until('!q("#dialog").open && loaded("#plugin-list img.plugin-icon")');
  assert.deepEqual(await evaluate("installs"), [{ path: folder }]);
  assert.ok(await evaluate('pluginAction("Enable").disabled'));
  await evaluate('pluginAction("Permissions…").click()');
  assert.match(await evaluate('q("#dialog-body").innerText'), /Register helper agents[\s\S]*Register MCP servers/);
  await evaluate('document.querySelectorAll("#dialog [name=granted]").forEach(box => box.click()); q("#confirm").click()');
  await until('!q("#dialog").open && !pluginAction("Enable").disabled');
  await evaluate('pluginAction("Enable").click()');
  await until('!q("#plugin-controls").disabled && q("#plugin-list .status").textContent === "Enabled"');
  await evaluate('q("#integration-hub [data-view=hooks]").click()');
  await until('q("#hooks-list [data-hook-scope=plugin] [role=switch]")?.ariaChecked === "true"');
  assert.match(await evaluate('q("#hooks-list [data-hook-scope=plugin]").innerText'), /Plugin · .*Goldfish/i);
  assert.ok(await evaluate('!q("#hooks-list [data-hook-scope=plugin] [data-edit]")'));
  await evaluate('q("#hooks-list [data-hook-scope=plugin] [role=switch]").click()');
  await until('q("#hooks-list [data-hook-scope=plugin] [role=switch]")?.ariaChecked === "false"');
  await evaluate('location.hash = "agents"');
  await until('!q("#agents").hidden && loaded("#agent-roster img.agent-icon")');
  assert.match(await evaluate('q("#agent-roster [data-agent-color=orange]").parentElement.textContent'), /egm:goldfish/);
  await evaluate('q("[data-view=skills]").click()');
  await until('loaded("#skills-list img.skill-icon")');
  await evaluate('q("#skills-list img.skill-icon").closest("button").click()');
  await until('q("#dialog").open && loaded("#dialog-title img.skill-icon")');
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open');
  await evaluate(`q("[data-view=chat]").click(); q("#prompt").value = "@egm"; q("#prompt").dispatchEvent(new Event("input"))`);
  await until('loaded("#mention-palette img.slash-icon")');
  assert.ok(await evaluate(`[...document.querySelectorAll("#mention-palette .mention-plugin")].some(row =>
    row.querySelector("code").textContent === "@egm" && row.querySelector("img.slash-icon")?.naturalWidth > 0)`));
  await evaluate('q("[data-view=plugins]").click(); pluginAction("Disable").click()');
  await until('!q("#plugin-controls").disabled && q("#plugin-list .status").textContent === "Disabled"');
  assert.equal(await evaluate('q("#agent-roster img.agent-icon")'), null);
});

test("Plugins source dialog installs a single GitHub plugin and restores focus after uninstall", threadBrowser, async t => {
  const { evaluate, until } = await pluginPage(t);
  await evaluate(`q("#install-plugin").click(); q("#dialog [name=path]").value = "google/elephant-goldfish-model";
    q("#confirm").click()`);
  await until('!q("#dialog").open && loaded("#plugin-list img.plugin-icon")');
  assert.deepEqual(await evaluate("installs"), [{ source: "google/elephant-goldfish-model" }]);
  assert.match(await evaluate('q("#plugin-list").innerText'), /github: google\/elephant-goldfish-model/);
  await evaluate('pluginAction("Uninstall").click(); q("#confirm").click()');
  await until('!q("#dialog").open && document.activeElement === q("#install-plugin")');
  assert.equal(await evaluate('q("#plugin-list [data-plugin]")'), null);
});

test("Plugins catalog rejects foreign icons and unsafe links and falls back on decode failure", threadBrowser, async t => {
  const { evaluate, until } = await pluginPage(t);
  await evaluate(`const fetchCatalog = window.fetch;
    window.fetch = async (path, options) => {
      const response = await fetchCatalog(path, options);
      if (path !== "/api/plugins/catalog") return response;
      const data = await response.json();
      data.entries = data.entries.slice(0, 3);
      data.entries[0].logoUrl = "https://example.com/image.svg";
      data.entries[0].repository = "javascript:alert(1)";
      data.entries[1].logoUrl = "/api/plugins/icon?id=egm#fragment";
      data.entries[2].logoUrl = "/plugin-logos/missing.svg";
      return Response.json(data);
    };
    q("#plugins-catalog-tab").click()`);
  await until(`document.querySelectorAll('#plugins-catalog svg.icon-svg use[href="#i-plugin"]').length === 3`);
  assert.equal(await evaluate('q("#plugins-catalog img")'), null);
  assert.equal(await evaluate('q("#plugins-catalog a").textContent'), "Documentation");
});

test("OpenAI plugin inspection explains skipped components and installs disabled", threadBrowser, async t => {
  const { workspace, evaluate, until } = await pluginPage(t);
  const folder = join(workspace, "codex-fixture");
  await mkdir(join(folder, ".codex-plugin"), { recursive: true });
  await mkdir(join(folder, "skills/check"), { recursive: true });
  await writeFile(join(folder, ".codex-plugin/plugin.json"), JSON.stringify({
    name: "codex-fixture", version: "1.0.0", skills: "./skills/", apps: "./.app.json",
  }));
  await writeFile(join(folder, "skills/check/SKILL.md"), "---\nname: check\ndescription: Check work\n---\nCheck the changes.");
  await evaluate(`q("#install-plugin").click(); q("#dialog [name=path]").value = ${JSON.stringify(folder)};
    q("#dialog [name=marketplace]").click(); q("#confirm").click()`);
  await until('q("#dialog .plugin-import-summary") && !q("#confirm").disabled');
  assert.match(await evaluate('q("#dialog-body").innerText'), /OpenAI \/ Codex[\s\S]*Register commands[\s\S]*ChatGPT apps/);
  assert.deepEqual(await evaluate('installs'), []);
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open && q("#plugin-list [data-plugin=codex-fixture]")');
  assert.ok(await evaluate('pluginAction("Enable").disabled'));
  assert.match(await evaluate('q("#plugin-list").innerText'), /OpenAI \/ Codex/);
});

test("Plugins local marketplace picker installs the selected plugin", threadBrowser, async t => {
  const { evaluate, until, market } = await pluginPage(t);
  await evaluate(`q("#install-plugin").click(); q("#dialog [name=path]").value = ${JSON.stringify(market)}; q("#confirm").click()`);
  await until('q("#dialog select[name=pluginName]") && !q("#confirm").disabled');
  await evaluate('q("#dialog select").value = "egm"; q("#dialog select").dispatchEvent(new Event("change"))');
  assert.equal(await evaluate('q("#plugin-choice-description").textContent'), "Review work");
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open && loaded("#plugin-list img.plugin-icon")');
  assert.deepEqual(await evaluate("installs.at(-1)"), { source: market, pluginName: "egm" });
});

test("MCP catalog filters all categories and defaults to the hosted server's authentication", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, async create => { await create("Catalog"); }, {
    get: () => ({}), keyStorage: () => false, key: async () => undefined, save: async () => {},
  });
  await evaluate('q("[data-view=mcp]").click(); q("#mcp-catalog-tab").click()');
  await until('q(".catalog-entry button")');
  assert.deepEqual(await evaluate('Array.from(q("#mcp-category").options, option => option.text)'),
    ["All categories", "Search and research", "Development", "Files and databases", "Collaboration",
      "Media and creative", "Design", "Cloud and infrastructure"]);
  await evaluate(`window.catalogNames = () => Array.from(document.querySelectorAll(".catalog-entry h3"), node => node.textContent);
    window.category = id => { q("#mcp-category").value = id; q("#mcp-category").dispatchEvent(new Event("change")); }; void 0`);
  const all = await evaluate("catalogNames()");
  assert.equal(all.length, 28);
  assert.ok(await evaluate(`(() => {
    const list = q("#mcp-catalog-list");
    const cards = [...list.querySelectorAll(".catalog-entry")];
    const first = cards[0].getBoundingClientRect(), second = cards[1].getBoundingClientRect();
    return getComputedStyle(list).display === "grid" &&
      getComputedStyle(list).gridTemplateColumns.split(" ").length === 2 &&
      Math.abs(first.top - second.top) < 2 && second.left > first.left;
  })()`), "MCP catalog should be a two-column grid");
  const filtered = await evaluate('Array.from(q("#mcp-category").options).slice(1).flatMap(option => { category(option.value); return catalogNames(); })');
  assert.deepEqual(filtered.sort(), all.sort());
  assert.deepEqual(await evaluate('category("media"); catalogNames()'), ["Higgsfield", "ElevenLabs"]);
  assert.deepEqual(await evaluate('q("#mcp-search").value="ELEVEN"; q("#mcp-search").dispatchEvent(new Event("input")); catalogNames()'), ["ElevenLabs"]);
  await evaluate(`q("#mcp-search").value=""; category("");
    window.configure = name => {
      const card = [...document.querySelectorAll(".catalog-entry")].find(node => node.querySelector("h3").textContent === name);
      card.querySelector("button").click();
      const input = key => q("#dialog [name=" + key + "]");
      const defaults = [input("transport").value, input("authType").value, input("authHeaderName").value,
        input("authHeaderName").required, input("authToken").required, input("authEnv").disabled ? "" : input("authEnv").value];
      q("#dialog").close();
      return defaults;
    }; void 0`);
  assert.deepEqual(await evaluate('configure("Exa")'), ["http", "header", "x-api-key", true, true, ""]);
  assert.deepEqual(await evaluate('configure("Firecrawl")'), ["http", "bearer", "", false, true, ""]);
  for (const name of ["GitHub", "Linear", "Notion", "Higgsfield", "ElevenLabs"]) {
    assert.deepEqual(await evaluate(`configure("${name}")`), ["http", "", "", false, false, ""], name);
  }
  assert.deepEqual(await evaluate('configure("Brave Search")'), ["stdio", "", "", false, true, "BRAVE_API_KEY"]);
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 720, deviceScaleFactor: 1, mobile: false });
  assert.ok(await evaluate(`document.documentElement.dataset.density = "compact";
    q("#mcp-catalog").clientWidth > 0 && q("#mcp-catalog").scrollWidth <= q("#mcp-catalog").clientWidth &&
    [...document.querySelectorAll(".catalog-entry")].every(card => card.scrollWidth <= card.clientWidth)`));
});

test("MCP sharing saves local proxy choices and disables them for cleartext HTTP", threadBrowser, async t => {
  const updates = [];
  const mcp = {};
  const { evaluate, until, submit } = await threadPage(t, create => create("Local MCP"), {
    get: () => ({ mcp }),
    keyStorage: () => false, key: async () => undefined, save: async update => {
      if (update.kind !== "mcp") return;
      updates.push(update);
      const { name, transport, command, url, shareWithRuntimes, timeoutMs } = update;
      mcp[name] = { transport, command, url, shareWithRuntimes, ...(timeoutMs ? { timeoutMs } : {}) };
    },
  });
  await evaluate(`q("[data-view=mcp]").click(); q("#add-mcp").click();
    window.setField = (name, value) => {
      const input = q("#dialog [name=" + name + "]");
      input.value = value;
      input.dispatchEvent(new Event(input.type === "select-one" ? "change" : "input"));
    };
    window.shares = () => [...document.querySelectorAll("#dialog [name=shareWithRuntimes]")];
    setField("name", "local-tool"); setField("command", "   ")`);
  assert.deepEqual(await evaluate('shares().map(input => [input.parentElement.innerText, input.disabled])'),
    [["Share with Antigravity (local proxy)", true], ["Share with OpenCode (local proxy)", true], ["Share with Muse Code (local proxy)", true]]);
  await evaluate('setField("command", "local-tool")');
  assert.ok(await evaluate('shares().every(input => input.checkVisibility() && !input.disabled)'));
  await evaluate('shares().forEach(input => input.click())');
  await evaluate('setField("callLimit", "90")');
  await submit("Add MCP server");
  assert.equal(updates.at(-1).transport, "stdio");
  assert.equal(updates.at(-1).timeoutMs, 90_000);
  assert.deepEqual(updates.at(-1).shareWithRuntimes, ["antigravity", "opencode", "muse"]);
  await until('q("#servers").textContent.includes("Shared with Antigravity, OpenCode, Muse Code")');
  await evaluate(`[...q("#servers").querySelectorAll("button")].find(b => b.textContent === "Edit").click()`);
  assert.ok(await evaluate('shares().length === 3 && shares().every(input => input.checked && !input.disabled)'));
  await evaluate('setField("transport", "http"); setField("url", "https://example.test/mcp")');
  assert.deepEqual(await evaluate('shares().map(input => [input.parentElement.innerText, input.disabled])'),
    [["Share with Antigravity (HTTPS only)", false], ["Share with OpenCode (HTTPS only)", false], ["Share with Muse Code (HTTPS only)", false]]);
  await evaluate('setField("url", "http://127.0.0.1/mcp")');
  assert.ok(await evaluate('shares().every(input => input.checkVisibility() && input.disabled)'));
  assert.equal(await evaluate('const limit = q("#dialog [name=callLimit]"); const shown = limit.value; limit.value = ""; shown'), "90");
  await submit("Edit MCP server");
  assert.deepEqual(updates.at(-1).shareWithRuntimes, []);
  assert.equal(updates.at(-1).timeoutMs, "");
  assert.ok(await evaluate('!q("#servers").textContent.includes("Shared with")'));
});

test("global MCP access is project-specific and automatic continuations are saved as strings", threadBrowser, async t => {
  const updates = [];
  const docs = { transport: "http", url: "https://docs.example/mcp", shareWithAntigravity: true };
  const { evaluate, until } = await threadPage(t, async create => { await create("Opt in"); }, {
    get: () => ({ mcp: { docs,
      local: { transport: "stdio", command: "local-tool" } }, mcpScopes: { docs: "global", local: "project" } }),
    keyStorage: () => false, key: async () => undefined, save: async update => {
      updates.push(update);
      if (update.kind === "mcp") {
        delete docs.shareWithAntigravity;
        docs.shareWithRuntimes = update.shareWithRuntimes;
      }
    },
  });
  await evaluate('q("[data-view=mcp]").click()');
  await until('q("#servers [data-scope=global] [role=switch]")');
  assert.match(await evaluate('q("#servers [data-scope=project]").innerText'), /This project only/);
  assert.match(await evaluate('q("#servers [data-scope=global]").innerText'), /All projects[\s\S]*Opt-in required/);
  await until('q("#mcp .capability-panel [role=switch]")');
  const [configured, access] = await evaluate(`["#servers", "#mcp .capability-panel"].map(selector => {
    const { width, height } = q(selector + " [role=switch]").getBoundingClientRect();
    return { width, height };
  })`);
  assert.ok(configured.height > 0 && configured.height <= 22 && configured.width > configured.height);
  assert.deepEqual(configured, access);
  for (const runtime of ["antigravity", "opencode", "claude", "muse"]) {
    assert.ok(await evaluate(`(() => {
      const tab = q("#mcp .capability-tabs [data-runtime=${runtime}]");
      const dot = tab.querySelector(".runtime-dot");
      return Boolean(dot) && ["active", "off"].includes(dot.dataset.state) &&
        tab.title === (dot.dataset.state === "active" ? "Has active integrations" : "No active integrations");
    })()`), runtime);
  }
  let previous = ["antigravity"];
  for (const next of [["antigravity", "opencode", "muse"], ["opencode"], [], ["antigravity"]]) {
    await evaluate(`[...q("#servers [data-scope=global]").querySelectorAll("button")].find(b => b.textContent === "Edit").click()`);
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#dialog [name=shareWithRuntimes]:checked"), n => n.value)'), previous);
    await evaluate(`for (const input of document.querySelectorAll("#dialog [name=shareWithRuntimes]")) {
      if (input.checked !== ${JSON.stringify(next)}.includes(input.value)) input.click();
    }
    q("#confirm").click()`);
    await until('!q("#dialog").open');
    assert.deepEqual(updates.at(-1).shareWithRuntimes, next);
    previous = next;
  }
  for (const enabled of [true, false]) {
    await evaluate('q("#servers [role=switch]").click()');
    await until(`q("#servers [role=switch]").getAttribute("aria-checked")==="${enabled}"`);
  }
  // The first blocked step offers the same choice as the switch.
  await evaluate('q("#servers [data-scope=global] .step-action").click()');
  await until('q("#servers [role=switch]").getAttribute("aria-checked") === "true"');
  await evaluate('q("#add-mcp").click()');
  assert.match(await evaluate('q("#dialog-body").innerText'), /Enable it in other projects/);
  await evaluate('q("#dialog").close();q("#defaults").elements.autoContinue.value="3";q("#defaults").requestSubmit()');
  await waitFor(() => updates.some(update => update.kind === "defaults" && update.autoContinue === "3"), "saved continuation setting");
});

test("Artifacts save assistant Markdown safely, retain edits on conflict and follow streamed revisions", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const session = await create("Artifact notes");
    await appendSessionEvent(session, { type: "user", role: "user", content: "Plan?" });
    await appendSessionEvent(session, { type: "assistant", role: "assistant",
      content: "```markdown\n# Roadmap\n\n**First**\n\n<img src=x onerror=alert(1)>\n\n![photo](https://example.invalid/a)\n\n[x](javascript:alert)\n```" });
  });
  await evaluate('q(".session").click()');
  await until('q(".message-actions .save-artifact") && q(".markdown-card")');
  await evaluate(`window.action=(scope,label)=>[...q(scope).querySelectorAll("button")].find(b=>b.textContent===label).click();
    q(".save-artifact").click()`);
  await until('q("#artifact-body .markdown strong")');
  assert.equal(await evaluate('q("#artifact-body h2").textContent'), "Roadmap");
  assert.ok(await evaluate('!q("#artifact-body :is(img,iframe,script,a[href])") && q("#artifact-body").innerText.includes("<img")'));
  await evaluate('action("#artifact-body","Raw Markdown")');
  assert.match(await evaluate('q("#artifact-body pre").textContent'), /\*\*First\*\*/);
  await evaluate('action("#artifact-body","All artifacts")');
  await until('q(".document-row")');
  await evaluate('q(".document-row").click()');
  await until('q("#artifact-body .markdown")');
  await evaluate(`const original=window.fetch;
    window.fetch=(path,opts)=>{
      if(opts.method==="PATCH" && path.includes("/artifacts/")){
        window.patch=JSON.parse(opts.body);
        return Response.json({code:"revision_conflict",details:{revision:2}},{status:409});
      }
      if(path!=="/api/run")return original(path,opts);
      return new Response(new ReadableStream({start(c){
        const sessionId=JSON.parse(opts.body).session;
        const emit=(type,data)=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data})+"\\n"));
        emit("started",{id:"live",sessionId});
        emit("turn_start",{turnId:"t",cause:"prompt"});
        emit("tool_start",{id:"write",name:"artifactWrite",turnId:"t"});
        window.change=(revision,owner=sessionId)=>emit("artifact",{sessionId:owner,runId:"live",toolCallId:"write",
          action:revision===1?"created":"updated",artifact:{id:"live-art",sessionId:owner,title:"Sample",revision,format:"code",language:"typescript"},
          content:"<script>unsafe</script> "+revision});
        change(1);
        window.finish=()=>{emit("finished",{code:0});c.close()};
      }}));
    };
    action("#artifact-body","Edit");q("#dialog textarea").value="My changes";q("#confirm").click()`);
  await until('!q("#dialog-error").hidden');
  assert.equal(await evaluate('patch.baseRevision'), 1);
  assert.equal(await evaluate('q("#dialog textarea").value'), "My changes");
  assert.match(await evaluate('q("#dialog-body").innerText'), /Copy my edits[\s\S]*Reload latest/);
  await evaluate('q("#cancel").click();action("#artifact-body","All artifacts")');
  await until('q(".document-row")');
  await evaluate('q("#prompt").value="Make code";q("#composer").requestSubmit()');
  await until('q(".artifact-code") && q(".document-card button")');
  await evaluate('change(2);change(3,"other")');
  await until('q("#artifact-body").innerText.includes("Revision 2")');
  assert.equal(await evaluate('q(".artifact-code").textContent'), "<script>unsafe</script> 2");
  assert.equal(await evaluate('q("#artifact-body .code-language").textContent'), "TypeScript");
  // The document stays reachable below the collapsed activity, once per turn.
  assert.ok(await evaluate('!q(".tool-group").open && q(".document-card").checkVisibility() && document.querySelectorAll(".document-card").length===1'));
  assert.match(await evaluate('q(".document-card").innerText'), /Sample[\s\S]*Artifact updated[\s\S]*Open/);
  assert.match(await evaluate('q(".tool-label").textContent'), /^Updated artifact Sample$/);
  await evaluate('action("#artifact-body","All artifacts")');
  await until('q(".document-row")');
  await evaluate('q(".document-card button").click()');
  assert.equal(await evaluate('q("#tab-artifacts").ariaSelected'), "true");
  await evaluate('finish()');
});

test("saved document cards stay visible, keep their titles and open the right proposal", threadBrowser, async t => {
  const titles = ["Run tests before release", "Use conventional commits", "Keep UI text English"];
  const projects = [];
  const { evaluate, until } = await threadPage(t, async (create, { home, workspace }) => {
    projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] });
    const chat = await create("Documents");
    const artifact = await new ArtifactStore(home).create(chat.id, { title: "Release plan", content: "# Release plan", format: "markdown" },
      { kind: "agent", runId: "r", toolCallId: "a" });
    const store = new MemoryDraftStore(home);
    const drafts = [];
    for (const title of titles) drafts.push((await store.propose("alpha", workspace, { title, reason: "Useful", content: title }, { sessionId: chat.id })).draft);
    const save = (role, content, extra) => appendSessionEvent(chat, { type: role, role, content, ...extra });
    await save("user", "Plan it");
    await save("assistant", "", { tool_calls: [{ id: "a", name: "artifactWrite", args: { title: "Release plan" } },
      { id: "b", name: "artifactWrite", args: { title: "Release plan" } },
      { id: "m", name: "proposeMemory", args: { title: titles[2] } }] });
    const result = { artifactId: artifact.id, title: artifact.title };
    await save("tool", JSON.stringify({ ...result, action: "created" }), { tool_call_id: "a" });
    await save("tool", JSON.stringify({ ...result, action: "unchanged" }), { tool_call_id: "b" });
    await save("tool", JSON.stringify({ draftId: drafts[2].id, status: "pending" }), { tool_call_id: "m" });
    await save("assistant", "Done.");
  }, { get: () => ({ projects, activeProjectId: "alpha" }), save: async () => {}, key: async () => undefined, keyStorage: () => false });
  await evaluate('q(".session").click()');
  await until('document.querySelectorAll(".document-card").length === 2');
  assert.ok(await evaluate('!q(".tool-group").open && [...document.querySelectorAll(".document-card")].every(card => card.checkVisibility())'));
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".document-card")].map(card => [card.querySelector("strong").textContent, card.querySelector("small").textContent, card.querySelector("button").ariaLabel])'),
    [["Release plan", "Artifact unchanged", "Open Release plan"], [titles[2], "Suggested memory note", "Review " + titles[2]]]);
  assert.ok(await evaluate('q(".turn-summary").hidden && !q(".turn-summary").checkVisibility()'), "one activity line needs no second receipt");
  await evaluate('document.querySelectorAll(".document-card button")[0].click()');
  await until('q("#tab-artifacts").ariaSelected === "true" && q("#artifact-body h2")?.textContent === "Release plan"');
  await evaluate('window.review = () => document.querySelectorAll(".document-card button")[1].click(); review()');
  await until('q("#tab-drafts").ariaSelected === "true" && q("#draft-body").scrollTop > 0');
  assert.ok(await evaluate(`(() => {
    const card = [...document.querySelectorAll("[data-draft]")].at(-1), view = q("#draft-body").getBoundingClientRect(), rect = card.getBoundingClientRect();
    return card.querySelector("h3").textContent === ${JSON.stringify(titles[2])} && rect.top >= view.top - 1 && rect.top < view.bottom;
  })()`));
  await evaluate('[...document.querySelectorAll("[data-draft]")].at(-1).querySelector(".document-actions button:last-child").click()');
  await until('q("#draft-count").textContent === "2"');
  await evaluate("review()");
  await until('q("#draft-status").textContent === "This proposal is no longer pending."');
});

test("Memory Drafts preserve conflicts, create only confirmed notes and separate dismissed and stale proposals", threadBrowser, async t => {
  const projects = [];
  let folder;
  const { evaluate, until } = await threadPage(t, async (create, { home, workspace }) => {
    projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] });
    const chat = await create("Memory");
    const store = new MemoryDraftStore(home);
    for (const title of ["Tests", "Standards", "Old"]) {
      await store.propose("alpha", title === "Old" ? join(home, "previous") : workspace,
        { title, reason: "Useful convention", content: "**Remember** this" }, { sessionId: chat.id });
    }
    folder = join(workspace, ".penguin", "memory");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "tests.md"), "untouched");
  }, { get: () => ({ projects, activeProjectId: "alpha" }), save: async () => {}, key: async () => undefined, keyStorage: () => false });
  await evaluate(`q("#activity-toggle").click();q("[data-section=Context]").click();q("#tab-drafts").click();
    window.card=title=>[...document.querySelectorAll("#draft-body > article")].find(a=>a.querySelector("h3").textContent===title)`);
  await until('q("#draft-count").textContent==="3" && card("Old")');
  assert.ok(await evaluate('!q("#draft-body details")'), "Accepted and Dismissed stay hidden until they hold a draft");
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#workbench [role=tab]")].map(tab=>tab.id)'),
    ["tab-files", "tab-terminal", "tab-diffs", "tab-review", "tab-details", "tab-drafts", "tab-artifacts", "tab-browser", "tab-sidechat"]);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#workbench [role=tab]:not([hidden])")].map(tab=>tab.id)'),
    ["tab-details", "tab-drafts", "tab-artifacts"]);
  assert.ok(await evaluate('card("Old").querySelector(".primary").disabled && card("Old").innerText.includes("previous folder")'));
  assert.equal(await evaluate('card("Tests").querySelector("strong").textContent'), "Remember");
  await evaluate('card("Tests").querySelector(".primary").click();q("#dialog textarea").value="Edited";q("#confirm").click()');
  await until('q("#dialog-error").innerText.includes("already exists")');
  const suggestion = await evaluate('q("#dialog input").value');
  assert.notEqual(suggestion, "tests.md");
  assert.equal(await evaluate('q("#dialog textarea").value'), "Edited");
  await evaluate('q("#confirm").click()');
  await until('q("#draft-count").textContent==="2" && !card("Tests") && !q("#dialog").open');
  assert.equal(await evaluate('q("#action-announcement").textContent'), "Pending memory drafts: 2");
  assert.equal(await readFile(join(folder, "tests.md"), "utf8"), "untouched");
  assert.equal((await readFile(join(folder, suggestion), "utf8")).trim(), "Edited");
  assert.ok(await evaluate(`q("#draft-status").textContent.includes(${JSON.stringify(suggestion)})`));
  await evaluate('card("Standards").querySelector(".document-actions button:last-child").click()');
  await until('q("#draft-count").textContent==="1" && !card("Standards")');
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#draft-body summary")].map(s=>s.textContent)'), ["Accepted (1)", "Dismissed (1)"]);
  await evaluate('q("#draft-body [data-status=dismissed] summary").click();q("#draft-body [data-status=accepted] summary").click()');
  await until('q("#draft-body [data-status=dismissed] h3")?.textContent==="Standards" && q("#draft-body [data-status=accepted] h3")?.textContent==="Tests"');
});

test("Skills catalog distinguishes project activation, shadowed sources and protected rows", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Skills"); });
  await evaluate(`const original=window.fetch;
    window.updates=[];
    const skills=["project","builtin","plugin"].map(kind=>({id:kind,name:"Guide",sameName:["other"],description:"Details",
      tags:[],scope:kind==="project"?"project":"global",enabled:true,state:"active",source:{kind,label:kind},
      toggleable:kind!=="plugin",shadows:kind==="project"?[{label:"Other source"}]:[]}));
    skills.push({...skills[1],id:"long",description:"Long details. ".repeat(40)});
    window.fetch=(path,opts)=>{
      if(path.startsWith("/api/skills?"))return Response.json({skills});
      if(path.startsWith("/api/skills/")&&opts.method==="PATCH"){
        const body=JSON.parse(opts.body); updates.push([path,body]); skills[0].enabled=body.enabled;
        return Response.json({skill:skills[0]});
      }
      return original(path,opts);
    };q("[data-view=skills]").click()`);
  await until('q("[data-skill=project]")');
  assert.ok(await evaluate(`(() => {
    const cards = [...document.querySelectorAll("#skills-list [data-source=builtin] .skill-row")];
    const [first, second] = cards.map(card => card.getBoundingClientRect());
    const style = getComputedStyle(cards[0]);
    return Math.abs(first.top - second.top) < 2 && second.left > first.left && Math.abs(first.height - second.height) < 1 &&
      style.borderTopWidth !== "0px" && style.borderRadius !== "0px";
  })()`), "Skills should be two-column cards of the same height, whatever their description");
  const groups = () => evaluate(`[...document.querySelectorAll(".skill-group")].filter(group => !group.hidden).map(group =>
    [...group.querySelector("header").children].map(node => node.textContent).join(" · "))`);
  assert.deepEqual(await groups(), ["This project1 · This project only", "Plugins1 · All projects", "Built-in2 · All projects"]);
  const find = text => evaluate(`q("#skills-search").value=${JSON.stringify(text)};q("#skills-search").dispatchEvent(new Event("input"))`);
  await find("LONG details");
  assert.deepEqual(await groups(), ["Built-in1 of 2 · All projects"]);
  await find("nothing like this");
  assert.deepEqual(await groups(), []);
  assert.match(await evaluate('q("[data-hub-filters=skills]").textContent'), /No entries match this filter/);
  await find("");
  assert.equal((await groups()).length, 3);
  assert.equal(await evaluate('document.querySelectorAll("#skills [role=switch]").length'), 3);
  assert.equal(await evaluate('q("[data-skill=project] .skill-shadow").title'), "Also defined in: Other source");
  assert.equal(await evaluate('document.querySelectorAll("#skills-list :is([aria-label^=Edit], [aria-label^=Remove])").length'), 0);
  await evaluate('q("[data-skill=project] [role=switch]").click()');
  await until('q("[data-skill=project] [aria-checked=false]")');
  assert.ok(await evaluate('updates.length===1 && updates[0][0]==="/api/skills/project" && updates[0][1].projectId && updates[0][1].enabled===false'));
});

test("Artifacts refresh and close on workbench events and clear on chat switch", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, async create => {
    await create("First document");
    await create("Other document");
  });
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]")');
  await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 760, deviceScaleFactor: 1, mobile: false });
  await evaluate(`const original=window.fetch;
    window.fetch=(path,opts)=>{
      if(path.includes("/artifacts"))window.auth=opts.headers;
      return original(path,opts);
    };
    q("#activity-toggle").click();q("[data-section=Context]").click();q("#tab-artifacts").click()`);
  await until('q("#artifact-body").textContent.includes("No artifacts")');
  assert.ok(await evaluate('q("#workbench").scrollWidth<=q("#workbench").clientWidth'));
  await evaluate(`q("#artifact-new").click();q("#dialog input").value="Notes";q("#dialog textarea").value="Before";
    q("#confirm").click()`);
  await until('q("#artifact-body .markdown")?.innerText.includes("Before")');
  await evaluate(`window.externalChange=async method=>{
    const url="/api/sessions/"+q(".session-row[aria-current]").dataset.sessionId+"/artifacts";
    const {artifacts}=await (await original(url,{headers:auth})).json();
    await original(url+"/"+artifacts[0].id,{method,headers:{...auth,"Content-Type":"application/json"},
      body:method==="PATCH"?JSON.stringify({content:"After",baseRevision:1}):undefined});
  };void externalChange("PATCH")`);
  await until('q("#artifact-body .markdown")?.innerText.includes("After")');
  await evaluate('void externalChange("DELETE")');
  await until('!q("#artifact-body article") && q("#artifact-status").textContent.includes("removed")');
  await evaluate(`q("#artifact-new").click();q("#dialog input").value="Private";q("#dialog textarea").value="Local";q("#confirm").click()`);
  await until('q("#artifact-body .markdown")');
  await evaluate('q("#workbench-close").click();q(".session-row:not([aria-current]) .session").click()');
  await until('q("#artifact-body").textContent.includes("No artifacts")');
});

test("Skills edit and remove use the global user definition and current revision", threadBrowser, async t => {
  let skills = [];
  const { evaluate, until, submit } = await threadPage(t, async create => { await create("My skill"); }, {
    get: () => ({ skills }), key: async () => undefined, keyStorage: () => false,
    save: async ({ kind, enabled, ...entry }) => {
      if (kind === "skill") skills = [{ ...entry, enabled: enabled === "true" }];
      if (kind === "removeSkill") skills = [];
    },
  });
  await evaluate('q("[data-view=skills]").click();q("#add-skill").click()');
  await evaluate(`q("#dialog [name=name]").value="My workflow";q("#dialog textarea").value="Step one";
    q("#dialog [name=tags]").value="a, b"`);
  await submit("Add skill");
  await until('q("[data-skill=my-workflow]")');
  assert.deepEqual(skills[0].tags, ["a", "b"]);
  await evaluate('q("[data-skill=my-workflow] .row-actions button").click()');
  await until('q("#dialog textarea")?.value==="Step one" && q("#dialog").open');
  await evaluate('q("#dialog textarea").value="Step two"');
  await submit("Edit skill");
  assert.equal(skills[0].instructions, "Step two");
  await evaluate('q("[data-skill=my-workflow] .danger").click()');
  await submit("Remove skill?");
  assert.deepEqual(skills, []);
  assert.ok(await evaluate('!q("[data-skill=my-workflow]")'));
});

test("plugin loaded UI, / skills vs @ plugins separation, and backtick code composer", threadBrowser, async t => {
  const { evaluate, until, session } = await pluginPage(t);
  await evaluate('q("#plugins-catalog-tab").click()');
  await until('q("#plugin-catalog-list button")');
  await evaluate('q("#plugin-catalog-list button").click()');
  await until('q("#plugin-catalog-list button")?.textContent === "View installed" && !q("#plugin-controls").disabled');
  await evaluate('q("#plugin-catalog-list button").click()');
  await evaluate('pluginAction("Permissions…").click()');
  await until('q("#dialog").open');
  await evaluate('document.querySelectorAll("#dialog [name=granted]").forEach(box => box.click()); q("#confirm").click()');
  await until('!q("#dialog").open && !pluginAction("Enable").disabled');
  await evaluate('pluginAction("Enable").click()');
  await until('q("#plugin-list .status")?.textContent === "Enabled"');
  assert.match(await evaluate('q("#alert span")?.textContent ?? ""'), /^Plugin loaded: Elephant-Goldfish Model/);
  assert.match(await evaluate('q("#plugin-list .plugin-meta-pills")?.textContent ?? ""'), /Plugin loaded/);

  // A stored user event whose command belongs to an enabled plugin renders the plugin chip.
  await appendSessionEvent(session, { type: "user", role: "user", content: "Review the release",
    command: { name: "egm:egm", skillId: "egm:egm" } });
  await evaluate('q("[data-view=chat]").click(); q(".session").click()');
  await until('loaded("#messages .message.user .plugin-inclusion img.slash-icon")');
  assert.equal(await evaluate('q("#loaded-plugins")'), null, "persistent #loaded-plugins strip must be absent");
  assert.match(await evaluate('q("#messages .message.user .plugin-inclusion")?.textContent ?? ""'), /Plugin loaded: Elephant-Goldfish Model/);
  assert.deepEqual(await evaluate(`(() => {
    const node = q("#messages .message.user .command-chip");
    return {
      code: node.querySelector("code")?.textContent,
      label: node.querySelector(".chip-label")?.textContent,
      icon: node.querySelector("img.slash-icon")?.naturalWidth > 0,
      pluginInclusion: node.classList.contains("plugin-inclusion"),
      hasCount: !!node.querySelector(".inclusion-count"),
      count: node.querySelector(".inclusion-count")?.textContent,
    };
  })()`), { code: "@egm", label: "Plugin loaded: Elephant-Goldfish Model", icon: true,
    pluginInclusion: true, hasCount: true, count: "" });

  // "/" no longer lists plugin commands; plugins are loaded from "@" only.
  await evaluate('q("#prompt").value = "/"; q("#prompt").setSelectionRange(1, 1); q("#prompt").dispatchEvent(new Event("input"))');
  await until('!q("#slash-palette").hidden');
  assert.ok(await evaluate(`![...document.querySelectorAll("#slash-palette .slash-item")].some(row =>
    row.querySelector(".slash-name")?.textContent.startsWith("/egm") ||
    row.querySelector(".slash-kind")?.textContent === "Plugin skill")`));
  assert.ok(await evaluate(`[...document.querySelectorAll("#slash-palette .slash-name")].some(node => node.textContent === "/plan")`));

  // "@" shows Plugins above Files / Conversations and @egm inserts plugin mention with command hint.
  await evaluate('q("#prompt").value = "@egm"; q("#prompt").setSelectionRange(4, 4); q("#prompt").dispatchEvent(new Event("input"))');
  await until('!q("#mention-palette").hidden && q("#mention-palette .mention-plugin")');
  const firstGroup = await evaluate('q("#mention-palette .palette-group")?.textContent');
  assert.equal(firstGroup, "Plugins");
  assert.equal(await evaluate(`q("#mention-palette .mention-plugin use[href='#i-right']")`), null, "single-skill plugin has no submenu chevron");
  await evaluate('q("#mention-palette .mention-plugin").click()');
  assert.equal(await evaluate('q("#prompt").value'), "@egm ");
  assert.equal(await evaluate('q("#mention-palette").hidden'), true);
  assert.equal(await evaluate('q("#mention-palette .palette-back")'), null);
  assert.match(await evaluate('q("#command-hint")?.textContent ?? ""'), /@egm.*Runs \/egm/);
  await evaluate(`q('#pending-attachments button[aria-label="Remove @egm"]').click()`);
  await until('q("#pending-attachments").hidden');

  // During a running turn, "@" stays available for enabled plugins only (no file/session search), while "/" stays plugin-free.
  await evaluate(`(() => {
    const original = window.fetch;
    window.mentionRequests = 0;
    window.fetch = (path, opts) => {
      if (path.startsWith("/api/mentions")) mentionRequests++;
      if (path !== "/api/run") return original(path, opts);
      const body = JSON.parse(opts.body);
      return new Response(new ReadableStream({ start(c) {
        window.runEmit = (type, data) => c.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
        window.runFinish = () => c.close();
        runEmit("started", { id: "run-busy", sessionId: body.session, projectId: body.projectId });
        runEmit("message", { role: "user", turnId: body.session + ":1", content: body.prompt });
      } }));
    };
    q("#prompt").value = "Let me type while busy"; q("#prompt").dispatchEvent(new Event("input"));
  })()`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('!q("#stop").hidden');
  await evaluate('q("#prompt").value = "/"; q("#prompt").setSelectionRange(1, 1); q("#prompt").dispatchEvent(new Event("input"))');
  await until('!q("#slash-palette").hidden');
  assert.ok(await evaluate(`![...document.querySelectorAll("#slash-palette .slash-item")].some(row =>
    row.querySelector(".slash-name")?.textContent.startsWith("/egm") ||
    row.querySelector(".slash-kind")?.textContent === "Plugin skill")`));
  await evaluate('q("#prompt").value = "@"; q("#prompt").setSelectionRange(1, 1); q("#prompt").dispatchEvent(new Event("input"))');
  await until('!q("#mention-palette").hidden && q("#mention-palette .mention-plugin")');
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#mention-palette .palette-group")].map(node => node.textContent)'), ["Plugins"]);
  assert.ok(await evaluate(`document.querySelectorAll("#mention-palette .mention-plugin").length === 1 &&
    !q("#mention-palette .mention-item:not(.mention-plugin)") &&
    !q("#mention-palette").textContent.includes("Searching files")`));
  assert.equal(await evaluate("mentionRequests"), 0);
  await evaluate('q("#mention-palette .mention-plugin").click()');
  assert.equal(await evaluate('q("#prompt").value'), "@egm ");
  await evaluate('q("#prompt").value = "@zzz"; q("#prompt").setSelectionRange(4, 4); q("#prompt").dispatchEvent(new Event("input"))');
  assert.equal(await evaluate('q("#mention-palette").hidden'), true);
  await evaluate('runEmit("finished", { code: 0 }); runFinish()');
  await until('!q(".session-row.running") && q("#stop").hidden');

  // Backticks open #code-composer; Escape leaves raw ``` without re-triggering; #insert-code indents and inserts fenced block.
  await evaluate('q("#prompt").value = "```"; q("#prompt").setSelectionRange(3, 3); q("#prompt").dispatchEvent(new Event("input"))');
  await until('!q("#code-composer").hidden');
  await evaluate('q("#code-composer-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  assert.equal(await evaluate('q("#code-composer").hidden'), true);
  assert.equal(await evaluate('q("#prompt").value'), "```");
  await evaluate('q("#prompt").dispatchEvent(new Event("input"))');
  assert.equal(await evaluate('q("#code-composer").hidden'), true, "dismissed raw ``` must not immediately reopen");

  await evaluate('q("#prompt").value = ""; q("#prompt").setSelectionRange(0, 0); q("#insert-code").click()');
  await until('!q("#code-composer").hidden');
  await evaluate(`(() => {
    q("#code-composer-lang").value = "ts";
    const area = q("#code-composer-input");
    area.value = "const n = 1;";
    area.setSelectionRange(0, 0);
    area.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  })()`);
  assert.equal(await evaluate('q("#code-composer-input").value'), "  const n = 1;");
  await evaluate('q("#code-composer-insert").click()');
  assert.equal(await evaluate('q("#code-composer").hidden'), true);
  assert.equal(await evaluate('q("#prompt").value'), "```ts\n  const n = 1;\n```\n");
});

test("multi-skill plugin mentions show contents, navigate skills, and insert automatic or specific workflows", threadBrowser, async t => {
  const { evaluate, until, folder } = await pluginPage(t, [
    { slug: "draft", name: "Draft", description: "Write a draft" },
    { slug: "review-loop", name: "Review Loop", description: "Review changes twice" },
  ], { "notes.txt": "Attachment note" });
  await enableFixturePlugin({ evaluate, until }, folder);
  await evaluate(`window.typePrompt = value => {
      const input = q("#prompt");
      input.value = value;
      input.setSelectionRange(value.length, value.length);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    window.resetPrompt = () => typePrompt("");
    window.pressKey = key => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      q("#prompt").dispatchEvent(event);
      return event.defaultPrevented;
    };
    window.chips = () => [...document.querySelectorAll("#pending-attachments .attachment-name")].map(node => node.textContent);
    window.workflows = () => [...document.querySelectorAll("#mention-palette .mention-workflow")].map(row => ({
      label: row.querySelector("strong")?.textContent,
      badge: row.querySelector(".slash-kind")?.textContent ?? null,
      description: row.querySelector(".slash-desc")?.textContent ?? null,
      selected: row.getAttribute("aria-selected") === "true",
      title: row.title,
    }));
    void 0`);

  // Wait for the new command catalog, including its plugin skill hint.
  await evaluate('typePrompt("/egm:draft ")');
  await until('q("#command-hint .chip-label")?.textContent === "Elephant-Goldfish Model · Draft"');
  assert.equal(await evaluate('q("#command-hint code").textContent'), "/egm:draft");
  assert.equal(await evaluate('getComputedStyle(q("#command-hint code")).display'), "none");
  await until('q("#command-hint img.slash-icon")?.naturalWidth > 0');
  await evaluate('resetPrompt()');

  // The @ menu labels a multi-skill plugin with its contents and a submenu chevron.
  await evaluate('typePrompt("@")');
  await until('!q("#mention-palette").hidden && q("#mention-palette .mention-plugin") && loaded("#mention-palette img.slash-icon")');
  assert.deepEqual(await evaluate(`(() => {
    const palette = q("#mention-palette");
    const row = palette.querySelector(".mention-plugin");
    return {
      firstGroup: palette.querySelector(".palette-group")?.textContent,
      label: row.querySelector(":scope > span")?.textContent,
      code: row.querySelector("code")?.textContent,
      detail: row.querySelector("small")?.textContent,
      chevron: row.querySelector("use[href='#i-right']")?.getAttribute("href"),
      ariaLabel: row.ariaLabel,
      icon: row.querySelector("img.slash-icon")?.naturalWidth > 0,
    };
  })()`), { firstGroup: "Plugins", label: "Elephant-Goldfish Model", code: "@egm",
    detail: "3 skills · 1 agent · 1 MCP server", chevron: "#i-right",
    ariaLabel: "Elephant-Goldfish Model, 3 skills · 1 agent · 1 MCP server. Choose a skill", icon: true });

  // Enter opens the submenu; arrows cycle the workflow rows and Enter accepts the default.
  await evaluate('typePrompt("@egm")');
  await until('!q("#mention-palette").hidden && q("#mention-palette .mention-plugin") && !q("#mention-palette .palette-back")');
  await evaluate('pressKey("Enter")');
  await until('q("#prompt").value === "@egm/" && q("#mention-palette .palette-back") && loaded("#mention-palette .palette-back img.slash-icon")');
  assert.deepEqual(await evaluate(`(() => {
    const palette = q("#mention-palette");
    const back = palette.querySelector(".palette-back");
    return {
      backLabel: back.querySelector("strong")?.textContent,
      backAria: back.ariaLabel,
      backIcon: back.querySelector("use")?.getAttribute("href"),
      backImage: back.querySelector("img.slash-icon")?.naturalWidth > 0,
      foot: palette.querySelector(".slash-foot")?.textContent,
      groupHeadings: palette.querySelectorAll(".palette-group").length,
      rows: workflows(),
    };
  })()`), {
    backLabel: "Elephant-Goldfish Model", backAria: "Back to plugins", backIcon: "#i-left", backImage: true,
    foot: "Type to filter · Enter selects · ← or Esc goes back", groupHeadings: 0,
    rows: [
      { label: "Automatic selection", badge: "Default", description: "Check work", selected: true, title: "Check work" },
      { label: "Draft", badge: null, description: "Write a draft", selected: false, title: "Write a draft" },
      { label: "Review Loop", badge: null, description: "Review changes twice", selected: false, title: "Review changes twice" },
    ],
  });
  await evaluate('pressKey("ArrowDown")');
  assert.equal(await evaluate('q("#mention-palette .mention-workflow[aria-selected=true] strong")?.textContent'), "Draft");
  assert.equal(await evaluate('q("#prompt").getAttribute("aria-activedescendant")'), "mention-option-1");
  await evaluate('pressKey("ArrowUp"); pressKey("ArrowUp")');
  assert.equal(await evaluate('q("#mention-palette .mention-workflow[aria-selected=true] strong")?.textContent'), "Review Loop");
  assert.equal(await evaluate('q("#prompt").getAttribute("aria-activedescendant")'), "mention-option-2");
  await evaluate('pressKey("ArrowDown")');
  assert.equal(await evaluate('q("#mention-palette .mention-workflow[aria-selected=true] strong")?.textContent'), "Automatic selection");
  await evaluate('pressKey("Enter")');
  await until('q("#mention-palette").hidden && q("#prompt").value === "@egm "');
  assert.deepEqual(await evaluate('chips()'), ["@egm"]);
  assert.equal(await evaluate('q("#pending-attachments .attachment-chip")?.dataset.kind'), "plugin");
  assert.equal(await evaluate('q("#prompt").hidden'), true);
  assert.equal(await evaluate('q("#command-hint .chip-label")?.textContent'), "Elephant-Goldfish Model");
  assert.match(await evaluate('q("#command-hint").innerText'), /Runs \/egm:egm/);

  // Tab or ArrowRight opens the submenu; Escape and ArrowLeft with an empty filter return to @.
  await evaluate('resetPrompt(); typePrompt("@egm")');
  await until('!q("#mention-palette").hidden && q("#mention-palette .mention-plugin")');
  await evaluate('pressKey("Tab")');
  await until('q("#prompt").value === "@egm/" && q("#mention-palette .palette-back")');
  await evaluate('pressKey("Escape")');
  await until('q("#prompt").value === "@" && q("#mention-palette .mention-plugin") && !q("#mention-palette .palette-back")');
  await evaluate('pressKey("ArrowRight")');
  await until('q("#prompt").value === "@egm/" && q("#mention-palette .palette-back")');
  await evaluate('pressKey("ArrowLeft")');
  await until('q("#prompt").value === "@" && q("#mention-palette .mention-plugin") && !q("#mention-palette .palette-back")');

  // Filters match either the workflow label or the command name.
  await evaluate('typePrompt("@egm/selection")');
  await until('q("#mention-palette .palette-back") && workflows().length === 1');
  assert.deepEqual(await evaluate('workflows()'), [
    { label: "Automatic selection", badge: "Default", description: "Check work", selected: true, title: "Check work" },
  ]);
  await evaluate('typePrompt("@egm/egm:review-loop")');
  await until('q("#mention-palette .palette-back") && workflows().length === 1');
  assert.deepEqual(await evaluate('workflows()'), [
    { label: "Review Loop", badge: null, description: "Review changes twice", selected: true, title: "Review changes twice" },
  ]);
  await evaluate('pressKey("ArrowLeft")');
  assert.equal(await evaluate('q("#prompt").value'), "@egm/egm:review-loop");
  assert.ok(await evaluate('q("#mention-palette .palette-back") && q("#mention-palette .mention-workflow")'));
  await evaluate('pressKey("Escape")');
  await until('q("#prompt").value === "@" && q("#mention-palette .mention-plugin") && !q("#mention-palette .palette-back")');

  // A filter with no matches falls back to ordinary mention search.
  await evaluate('typePrompt("@egm/zzz")');
  await until('q("#mention-palette .slash-note")?.textContent === "No matching plugins, files or conversations."');
  assert.ok(await evaluate('!q("#mention-palette").hidden && !q("#mention-palette .palette-back") &&\n    !q("#mention-palette .mention-workflow") && !q("#mention-palette .mention-plugin")'));

  // Clicking a workflow inserts its command chip and exposes the plugin command hint.
  await evaluate('resetPrompt(); typePrompt("@egm/")');
  await until('!q("#mention-palette").hidden && q("#mention-palette .palette-back") && workflows().length === 3');
  await evaluate(`[...document.querySelectorAll("#mention-palette .mention-workflow")]
    .find(row => row.querySelector("strong")?.textContent === "Draft").click()`);
  await until('q("#prompt").value === "/egm:draft " && !q("#pending-attachments").hidden');
  assert.deepEqual(await evaluate('chips()'), ["/egm:draft"]);
  assert.equal(await evaluate('q("#prompt").hidden'), true);
  assert.equal(await evaluate('q("#command-hint .chip-label")?.textContent'), "Elephant-Goldfish Model · Draft");

  // Tab selects a specific workflow and replaces a leading @plugin mention.
  await evaluate('resetPrompt(); typePrompt("@egm")');
  await until('q("#mention-palette .mention-plugin")');
  await evaluate('pressKey("Enter")');
  await until('q("#prompt").value === "@egm/" && q("#mention-palette .palette-back")');
  await evaluate('pressKey("Enter")');
  await until('q("#prompt").value === "@egm " && q("#mention-palette").hidden && chips().join() === "@egm"');
  await evaluate('typePrompt("@egm @egm/")');
  await until('q("#prompt").value === "@egm @egm/" && q("#mention-palette .palette-back") && chips().join() === "@egm"');
  await evaluate('pressKey("ArrowDown"); pressKey("ArrowDown"); pressKey("Tab")');
  await until('q("#prompt").value === "/egm:review-loop " && !q("#pending-attachments").hidden');
  assert.deepEqual(await evaluate('chips()'), ["/egm:review-loop"]);
  assert.equal(await evaluate('q("#command-hint .chip-label")?.textContent'), "Elephant-Goldfish Model · Review Loop");

  // Choosing a workflow replaces a leading /command while preserving trailing text and file chips.
  await evaluate('resetPrompt(); typePrompt("/plan @note")');
  await until('[...document.querySelectorAll("#mention-palette .mention-item span")].some(node => node.textContent === "notes.txt")');
  await evaluate('pressKey("Enter")');
  await until('q("#prompt").value === "/plan @notes.txt " && chips().join() === "notes.txt"');
  await evaluate('typePrompt("/plan @notes.txt keep @egm/draft")');
  await until('q("#mention-palette .palette-back") && workflows().length === 1 && workflows()[0].label === "Draft"');
  await evaluate('q("#mention-palette .mention-workflow").click()');
  await until('q("#prompt").value === "/egm:draft @notes.txt keep " && !q("#pending-attachments").hidden');
  assert.deepEqual(await evaluate('chips()'), ["/egm:draft", "notes.txt"]);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll("#pending-attachments .attachment-chip")].map(chip => chip.dataset.kind)`),
    ["skill", "file"]);
  assert.ok(await evaluate('q("#pending-attachments").textContent.includes(" keep ")'));
  assert.equal(await evaluate('q("#command-hint .chip-label")?.textContent'), "Elephant-Goldfish Model · Draft");
});

test("clicking a plugin mention and the palette back button keeps the skill menu open", threadBrowser, async t => {
  const { evaluate, until, folder } = await pluginPage(t, [
    { slug: "draft", name: "Draft", description: "Write a draft" },
    { slug: "review-loop", name: "Review Loop", description: "Review changes twice" },
  ]);
  await enableFixturePlugin({ evaluate, until }, folder);
  await evaluate(`window.typePrompt = value => {
      const input = q("#prompt");
      input.value = value;
      input.setSelectionRange(value.length, value.length);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    window.resetPrompt = () => typePrompt("");
    window.pressKey = key => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      q("#prompt").dispatchEvent(event);
      return event.defaultPrevented;
    };
    void 0`);

  // Clicking a multi-skill plugin row opens its workflow menu without dismissing it.
  await evaluate('resetPrompt(); typePrompt("@egm")');
  await until('!q("#mention-palette").hidden && q("#mention-palette .mention-plugin")');
  await evaluate('q("#mention-palette .mention-plugin").click()');
  await until('q("#prompt").value === "@egm/" && q("#mention-palette .palette-back")');
  const opened = await evaluate(`({
    hidden: q("#mention-palette").hidden,
    back: Boolean(q("#mention-palette .palette-back")),
    workflowCount: document.querySelectorAll("#mention-palette .mention-workflow").length,
  })`);

  // The back button returns to the plugin list without dismissing it.
  await evaluate('resetPrompt(); typePrompt("@egm")');
  await until('!q("#mention-palette").hidden && q("#mention-palette .mention-plugin")');
  await evaluate('pressKey("Enter")');
  await until('!q("#mention-palette").hidden && q("#prompt").value === "@egm/" && q("#mention-palette .palette-back")');
  await evaluate('q("#mention-palette .palette-back").click()');
  await until('q("#prompt").value === "@" && q("#mention-palette .mention-plugin")');
  const backed = await evaluate(`({
    hidden: q("#mention-palette").hidden,
    back: Boolean(q("#mention-palette .palette-back")),
    plugin: Boolean(q("#mention-palette .mention-plugin")),
  })`);

  assert.deepEqual({ opened, backed }, {
    opened: { hidden: false, back: true, workflowCount: 3 },
    backed: { hidden: false, back: false, plugin: true },
  });
});

test("skill picker exposes Choose skill for a multi-skill plugin and opens its mention menu", threadBrowser, async t => {
  const { evaluate, until, folder } = await pluginPage(t, [
    { slug: "draft", name: "Draft", description: "Write a draft" },
    { slug: "review-loop", name: "Review Loop", description: "Review changes twice" },
  ]);
  await enableFixturePlugin({ evaluate, until }, folder);
  await evaluate(`q("#prompt").value = "/egm:draft "; q("#prompt").dispatchEvent(new Event("input"))`);
  await until('q("#command-hint .chip-label")?.textContent === "Elephant-Goldfish Model · Draft"');
  await evaluate(`q("#prompt").value = ""; q("#prompt").dispatchEvent(new Event("input"))`);

  await evaluate('q("#picker-open").click(); q("#attach-plugin").click()');
  await until('q("#skill-picker").open && q("#skill-results .picker-result")?.textContent.includes("Elephant-Goldfish Model")');
  assert.deepEqual(await evaluate(`(() => {
    const row = q("#skill-results .picker-result");
    return {
      actions: [...row.querySelectorAll(".picker-actions button")].map(button => button.textContent),
      source: row.querySelector("small")?.textContent,
      code: row.querySelector("code")?.textContent,
      status: row.querySelector(".status-chip")?.dataset.status,
    };
  })()`), {
    actions: ["Choose skill", "Mention", "Details"],
    source: "Version 1.2.3 · 3 skills · 1 agent · 1 MCP server",
    code: "egm", status: "active",
  });
  await evaluate(`[...document.querySelectorAll("#skill-results .picker-actions button")]
    .find(button => button.textContent === "Choose skill").click()`);
  await until('!q("#skill-picker").open && q("#prompt").value === "@egm/" && q("#mention-palette .palette-back")');
  const opened = await evaluate(`({
    hidden: q("#mention-palette").hidden,
    back: q("#mention-palette .palette-back strong")?.textContent,
    workflows: [...document.querySelectorAll("#mention-palette .mention-workflow strong")].map(node => node.textContent),
  })`);

  // Choosing a skill inserts at the saved caret after existing draft text.
  await evaluate(`q("#prompt").value = "Check ";
    q("#prompt").setSelectionRange(6, 6);
    q("#prompt").dispatchEvent(new Event("input"))`);
  await until('q("#mention-palette").hidden');
  await evaluate('q("#picker-open").click(); q("#attach-plugin").click()');
  await until('q("#skill-picker").open && [...document.querySelectorAll("#skill-results .picker-actions button")].some(button => button.textContent === "Choose skill")');
  await evaluate(`[...document.querySelectorAll("#skill-results .picker-actions button")]
    .find(button => button.textContent === "Choose skill").click()`);
  await until('!q("#skill-picker").open && q("#prompt").value === "Check @egm/" && q("#mention-palette .palette-back")');
  const caret = await evaluate(`({
    hidden: q("#mention-palette").hidden,
    back: Boolean(q("#mention-palette .palette-back")),
    value: q("#prompt").value,
  })`);

  assert.deepEqual({ opened, caret }, {
    opened: { hidden: false, back: "Elephant-Goldfish Model",
      workflows: ["Automatic selection", "Draft", "Review Loop"] },
    caret: { hidden: false, back: true, value: "Check @egm/" },
  });
});

test("Integrations dockyard overview cards, status dot, MCP stepper and runtime matrix, settings summary and links use bootstrap integration status", threadBrowser, async t => {
  const { evaluate, until, url } = await threadPage(t, async (create, { workspace, home }) => {
    await writeFile(join(home, "penguin.json"), JSON.stringify({
      version: 1,
      skills: [{ id: "fixture-guide", name: "Fixture guide", description: "Test skill", instructions: "Review changes." }],
      hooks: [{ event: "pre_tool", command: "true" }],
      mcpServers: {
        docs: { transport: "http", url: "https://docs.example/mcp" },
        unused: { transport: "stdio", command: "true", disabled: true },
      },
    }));
    await create("Integrations");
  });
  const api = desktopApi(url);
  let boot = await api("/api/bootstrap");
  assert.equal(boot.integrations.mcp.total, 2);
  assert.equal(boot.integrations.mcp.counts.active, 1);
  assert.equal(boot.integrations.mcp.counts.off, 1);
  assert.equal(boot.integrations.hooks.counts.active, 1);
  const fixtureSkill = boot.integrations.skills.items.find(item => item.id === "skill:fixture-guide");
  assert.equal(fixtureSkill?.status, "active");
  const skillsTotal = boot.integrations.skills.total;
  const skillsActive = boot.integrations.skills.counts.active;
  assert.ok(skillsTotal >= 1 && skillsActive >= 1);
  // The same attention rule the dockyard uses, kept in the test so expectations follow bootstrap data.
  const attentionStatuses = ["needs-trust", "permission-required", "needs-setup", "unavailable"];
  const kinds = ["mcp", "skills", "hooks", "plugins"];
  const attentionOf = source => kinds.flatMap(kind => (source[kind].items ?? []).filter(item => attentionStatuses.includes(item.status)));
  const overviewContexts = await evaluate(`[...document.querySelectorAll(".integrations-overview")].map(host => {
    const cards = [...host.querySelectorAll(".integration-card")].map(card => ({
      kind: card.dataset.integrationKind,
      title: card.querySelector(".integration-card-title")?.textContent,
      action: card.querySelector("[data-integration-action]")?.dataset.integrationAction,
      ring: Boolean(card.querySelector(".status-ring")?.style.getPropertyValue("--ring")),
      chips: [...card.querySelectorAll(".status-chip")].map(chip => ({ status: chip.dataset.status, label: chip.textContent })),
    }));
    return { context: host.dataset.integrationContext, cards };
  })`);
  assert.deepEqual(overviewContexts.map(host => host.context), ["overview"]);
  for (const host of overviewContexts) {
    assert.deepEqual(host.cards.map(card => card.kind), kinds);
    for (const card of host.cards) {
      const group = boot.integrations[card.kind];
      assert.equal(card.title, { mcp: "MCP servers", skills: "Skills", hooks: "Hooks", plugins: "Plugins" }[card.kind], `${host.context}/${card.kind}`);
      assert.equal(card.action, card.kind);
      assert.equal(card.ring, group.total > 0, `${host.context}/${card.kind} ring`);
      const shown = boot.integrations.statuses.filter(status => (group.counts[status] ?? 0) > 0);
      assert.deepEqual(card.chips.map(chip => chip.status), shown.length ? shown : ["off"], `${host.context}/${card.kind}`);
      if (shown.length) {
        assert.deepEqual(card.chips.map(chip => chip.label),
          shown.map(status => `${boot.integrations.statusLabels[status]} · ${group.counts[status]}`), `${host.context}/${card.kind}`);
      } else {
        assert.deepEqual(card.chips.map(chip => chip.label), ["Not configured"], `${host.context}/${card.kind}`);
      }
    }
  }
  // One dockyard entry with a status dot and no counts in the navigation.
  const dockyard = () => evaluate(`(() => {
    const dot = q("#integration-status");
    const entry = q('#sidebar [data-view=integrations]');
    return { state: dot.dataset.state, text: dot.textContent, title: dot.title,
      entry: entry.textContent, hubCounts: document.querySelectorAll("[data-integration-count]").length };
  })()`);
  let dock = await dockyard();
  const expectedDot = attentionOf(boot.integrations).length ? "attention"
    : kinds.some(kind => boot.integrations[kind].counts.active) ? "active" : "off";
  assert.equal(dock.state, expectedDot);
  assert.equal(dock.text, "");
  assert.equal(dock.hubCounts, 0);
  assert.ok(!/\d/.test(dock.entry), "the dockyard entry carries no counts");

  await evaluate('q("[data-view=skills]").click()');
  await until('q("[data-skill=fixture-guide] [role=switch]")?.getAttribute("aria-checked") === "true"');
  await evaluate('q("[data-skill=fixture-guide] [role=switch]").click()');
  await until('q("[data-skill=fixture-guide] .status-chip")?.dataset.status === "off"');
  await waitFor(async () => {
    const fresh = await api("/api/bootstrap");
    return fresh.integrations.skills.counts.active === skillsActive - 1 && fresh.integrations.skills.counts.off === 1;
  }, "skill integration count update");
  boot = await api("/api/bootstrap");
  await until(`[...document.querySelectorAll('.integration-card[data-integration-kind="skills"] .status-chip')].some(chip => chip.dataset.status === "off")`);
  dock = await dockyard();
  assert.equal(dock.state, expectedDot);
  const skillCard = await evaluate(`(() => {
    const card = document.querySelector('.integrations-overview[data-integration-context="overview"] .integration-card[data-integration-kind="skills"]');
    return { chips: [...card.querySelectorAll(".status-chip")].map(chip => ({ status: chip.dataset.status, label: chip.textContent })) };
  })()`);
  assert.ok(skillCard.chips.some(chip => chip.status === "off" && chip.label === "Off · 1"));

  await evaluate('q("[data-view=mcp]").click()');
  await until('q(\'#servers [data-server="docs"] .mcp-stepper\') && q(\'#servers [data-server="unused"] .mcp-stepper\')');
  const steppers = await evaluate(`Object.fromEntries([...document.querySelectorAll("#servers .mcp-server-row")].map(row => [row.dataset.server, {
    label: row.querySelector(".mcp-stepper").getAttribute("aria-label"),
    steps: [...row.querySelectorAll(".mcp-stepper .mcp-step")].map(step => ({
      step: step.dataset.step, status: step.dataset.status, label: step.querySelector(".mcp-step-label").textContent,
      chip: step.querySelector(".status-chip").dataset.status,
    })),
  }]))`);
  assert.deepEqual(Object.keys(steppers).sort(), ["docs", "unused"]);
  for (const server of ["docs", "unused"]) {
    assert.equal(steppers[server].label, server + " availability");
    assert.deepEqual(steppers[server].steps.map(step => step.step), ["server", "project", "runtime"]);
    assert.ok(steppers[server].steps.every(step => step.chip === step.status));
  }
  assert.deepEqual(steppers.docs.steps.map(step => step.status), ["active", "active", "active"]);
  assert.equal(steppers.docs.steps[0].label, "Server (penguin.json)");
  assert.equal(steppers.docs.steps[1].label, "Active in this project");
  assert.match(steppers.docs.steps[2].label, /^Available in runtime /);
  assert.deepEqual(steppers.unused.steps.map(step => step.status), ["off", "off", "off"]);
  // Every runtime the server knows gets a row, with the reason when it is not available.
  const matrix = await evaluate(`(() => {
    const node = q('#servers [data-server="docs"] .runtime-matrix');
    if (!node) return null;
    return { summary: node.querySelector("summary").textContent,
      caption: node.querySelector("caption").textContent,
      rows: [...node.querySelectorAll("tbody tr")].map(row => ({
        runtime: row.dataset.runtime, name: row.querySelector("th").textContent.trim(),
        status: row.querySelector(".status-chip")?.dataset.status,
        detail: row.lastElementChild.textContent,
      })) };
  })()`);
  assert.ok(matrix, "runtime matrix is shown for the MCP server");
  assert.equal(matrix.summary, "Runtime availability");
  assert.equal(matrix.caption, "docs in each runtime");
  const widths = await evaluate(`(() => {
    const node = q('#servers [data-server="docs"] .runtime-matrix');
    node.open = true;
    return [...node.querySelectorAll("td:last-child")].map(cell => cell.getBoundingClientRect().width);
  })()`);
  assert.ok(widths.every(width => width >= 150), JSON.stringify(widths));
  const runtimes = (await api("/api/runtimes")).descriptors.map(({ id }) => id);
  assert.ok(matrix.rows.length >= 1);
  const positions = matrix.rows.map(row => runtimes.indexOf(row.runtime));
  assert.ok(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1])),
    "runtime matrix follows the runtime order");
  for (const row of matrix.rows) {
    assert.ok(row.name.length > 0, row.runtime);
    assert.ok(row.status.length > 0, row.runtime);
    assert.ok(row.detail.length > 0, row.runtime + " reason");
  }

  await evaluate('q("[data-view=settings]").click(); q("[data-settings=integrations]").click()');
  await until('!q("#settings").hidden && !q(\'[data-settings-panel="integrations"]\').hidden');
  const attention = attentionOf(boot.integrations);
  assert.equal(await evaluate('q("#settings-integrations-summary").textContent'),
    attention.length ? "Some integrations need an action before they can be used." : "Configured integrations are ready.");
  const meta = await evaluate(`Object.fromEntries([...document.querySelectorAll("[data-settings-integration]")].map(host => [
    host.dataset.settingsIntegration, [...host.querySelectorAll(".status-chip")].map(chip => ({ status: chip.dataset.status, label: chip.textContent })),
  ]))`);
  assert.deepEqual(meta.mcp, [{ status: "active", label: "Active" }]);
  // This test switched off its only skill above.
  assert.deepEqual(meta.skills, [{ status: "off", label: "Off" }]);
  assert.deepEqual(meta.hooks, [{ status: "active", label: "Active" }]);
  assert.deepEqual(meta.plugins, [{ status: "off", label: "Not configured" }]);
  for (const view of ["mcp", "skills", "hooks", "plugins"]) {
    await evaluate('q("[data-view=settings]").click(); q("[data-settings=integrations]").click()');
    await until('!q("#settings").hidden && !q(\'[data-settings-panel="integrations"]\').hidden');
    await evaluate(`q('#settings-integrations [data-open-view="${view}"]').click()`);
    await until(`!q("#${view}").hidden && location.hash === "#${view}"`);
    assert.equal(await evaluate(`q('#integration-hub [data-view="${view}"]').getAttribute("aria-current")`), "page");
  }
});

test("shared state panels cover chat, workbench files, plugins, MCP and skills empty loading and error states", threadBrowser, async t => {
  const initScript = `
    window.__uxRoutes = {};
    window.__uxPending = {};
    const __uxFetch = window.fetch.bind(window);
    window.fetch = (path, options) => {
      const url = typeof path === "string" ? path : path?.url ?? "";
      const pathname = url.split("?")[0];
      if (sessionStorage.getItem("uxFailBoot") === "1" && pathname === "/api/bootstrap") {
        sessionStorage.removeItem("uxFailBoot");
        return Promise.reject(new TypeError("Fixture boot failure"));
      }
      if (sessionStorage.getItem("uxFailBoot") === "settings" && pathname === "/api/bootstrap") {
        sessionStorage.removeItem("uxFailBoot");
        return Promise.resolve(new Response(JSON.stringify({ error: "Cannot read the settings file /fixture/penguin.json.",
          code: "config_invalid" }), { status: 409, headers: { "Content-Type": "application/json" } }));
      }
      const queue = window.__uxRoutes[pathname];
      if (Array.isArray(queue) && queue.length) {
        const entry = queue.shift();
        if (entry === "pending") return new Promise((resolve, reject) => { window.__uxPending[pathname] = { resolve, reject }; });
        if (entry && typeof entry.status === "number") {
          return Promise.resolve(new Response(JSON.stringify(entry.body ?? { error: "Fixture failure" }),
            { status: entry.status, headers: { "Content-Type": "application/json" } }));
        }
        return Promise.resolve(Response.json(entry));
      }
      return __uxFetch(path, options);
    };`;
  const { evaluate, until, send, url } = await threadPage(t, async create => { await create("Panels"); }, {
    get: () => ({}), key: async () => undefined, keyStorage: () => false, mcpAuthToken: async () => undefined, save: async () => {},
  }, initScript + `
    window.q = selector => document.querySelector(selector);
    window.__statePanel = selector => {
      const panel = q(selector);
      return panel ? { state: panel.dataset.state, role: panel.getAttribute("role"), busy: panel.getAttribute("aria-busy"),
        title: panel.querySelector(".state-title")?.textContent, text: panel.querySelector(".state-text")?.textContent,
        action: panel.querySelector(".state-action")?.textContent } : null;
    };`);
  const api = desktopApi(url);
  const boot = await api("/api/bootstrap");
  const projectId = boot.projectId;

  // Chat: empty conversation, shared model setup state panel and provider/model setup CTAs.
  assert.ok(await evaluate('!q("#empty").hidden && q("#empty").dataset.state === "empty"'));
  const banner = await evaluate('({ hidden: q("#model-setup-banner").hidden, panel: q("#model-setup-banner").classList.contains("state-panel"), ...__statePanel("#model-setup-banner") })');
  assert.equal(banner.hidden, false);
  assert.equal(banner.panel, true);
  assert.equal(banner.state, "empty");
  assert.equal(banner.title, "No model is configured yet.");
  assert.equal(await evaluate('q("#empty-setup-model").hidden'), false);
  assert.equal(await evaluate('q("#empty-start-chat").hidden'), true);
  for (const selector of ["#empty-setup-model", "#composer-setup-model", "#picker-setup-provider"]) {
    assert.equal(await evaluate(`q(${JSON.stringify(selector)})?.disabled`), false, selector);
    await evaluate(`q(${JSON.stringify(selector)}).click()`);
    await until('q("#dialog").open && q("#dialog-title").textContent === "Add provider"');
    await evaluate('q("#cancel").click()');
    await until('!q("#dialog").open');
  }

  // Workbench files: loading -> error -> retry -> empty folder.
  await evaluate('window.__uxRoutes["/api/workspace/tree"] = ["pending"]');
  await evaluate('q("#activity-toggle").click()');
  await until('__statePanel("#panel-files .wb-list .state-panel")?.state === "loading"');
  assert.deepEqual(await evaluate('__statePanel("#panel-files .wb-list .state-panel")'),
    { state: "loading", role: "status", busy: "true", title: "Loading…" });
  await evaluate(`window.__uxPending["/api/workspace/tree"].resolve(new Response(JSON.stringify({ error: "Fixture failure" }),
    { status: 500, headers: { "Content-Type": "application/json" } }))`);
  await until('__statePanel("#panel-files .wb-list .state-panel")?.state === "error"');
  assert.deepEqual(await evaluate('__statePanel("#panel-files .wb-list .state-panel")'),
    { state: "error", role: "alert", busy: null, title: "Could not load", text: "Fixture failure", action: "Retry" });
  await evaluate(`window.__uxRoutes["/api/workspace/tree"] = [{ projectId: ${JSON.stringify(projectId)}, path: "", depth: 1,
    entries: [], truncated: false, limits: { maxDepth: 4, maxEntries: 2000 } }]`);
  await evaluate('q("#panel-files .wb-list .state-panel .state-action").click()');
  await until('__statePanel("#panel-files .wb-list .state-panel")?.state === "empty"');
  assert.deepEqual(await evaluate('__statePanel("#panel-files .wb-list .state-panel")'),
    { state: "empty", role: null, busy: null, title: "Empty folder", text: "This folder has no files or subfolders.", action: "Refresh" });

  // Plugins: installed empty, catalog loading -> error -> empty.
  await evaluate('q("[data-view=plugins]").click()');
  await until('__statePanel("#plugins-empty")?.state === "empty"');
  assert.equal(await evaluate('__statePanel("#plugins-empty").title'), "No plugins installed");
  await evaluate('window.__uxRoutes["/api/plugins/catalog"] = ["pending"]');
  await evaluate('q("#plugins-catalog-tab").click()');
  await until('__statePanel("#plugin-catalog-list .state-panel")?.state === "loading"');
  assert.equal(await evaluate('__statePanel("#plugin-catalog-list .state-panel").role'), "status");
  await evaluate(`window.__uxPending["/api/plugins/catalog"].resolve(new Response(JSON.stringify({ error: "Fixture failure" }),
    { status: 500, headers: { "Content-Type": "application/json" } }))`);
  await until('__statePanel("#plugin-catalog-list .state-panel")?.state === "error"');
  assert.deepEqual(await evaluate('__statePanel("#plugin-catalog-list .state-panel")'),
    { state: "error", role: "alert", busy: null, title: "Could not load plugins", text: "Fixture failure", action: "Retry" });
  await evaluate('window.__uxRoutes["/api/plugins/catalog"] = [{ version: 1, categories: [], entries: [] }]');
  await evaluate('q("#plugin-catalog-list .state-panel .state-action").click()');
  await until('__statePanel("#plugin-catalog-list .state-panel")?.state === "empty"');
  assert.equal(await evaluate('__statePanel("#plugin-catalog-list .state-panel").title'), "No matching plugins");

  // MCP: configured empty, catalog loading -> error -> empty.
  await evaluate('q("[data-view=mcp]").click()');
  await until('__statePanel("#mcp-empty")?.state === "empty"');
  assert.equal(await evaluate('__statePanel("#mcp-empty").title'), "No MCP servers configured");
  await evaluate('window.__uxRoutes["/api/mcp/catalog"] = ["pending"]');
  await evaluate('q("#mcp-catalog-tab").click()');
  await until('__statePanel("#mcp-catalog-list .state-panel")?.state === "loading"');
  assert.equal(await evaluate('__statePanel("#mcp-catalog-list .state-panel").role'), "status");
  await evaluate(`window.__uxPending["/api/mcp/catalog"].resolve(new Response(JSON.stringify({ error: "Fixture failure" }),
    { status: 500, headers: { "Content-Type": "application/json" } }))`);
  await until('__statePanel("#mcp-catalog-list .state-panel")?.state === "error"');
  assert.deepEqual(await evaluate('__statePanel("#mcp-catalog-list .state-panel")'),
    { state: "error", role: "alert", busy: null, title: "Could not load the MCP catalog", text: "Fixture failure", action: "Retry" });
  await evaluate('window.__uxRoutes["/api/mcp/catalog"] = [{ categories: [], entries: [] }]');
  await evaluate('q("#mcp-catalog-list .state-panel .state-action").click()');
  await until('__statePanel("#mcp-catalog-list .state-panel")?.state === "empty"');
  assert.equal(await evaluate('__statePanel("#mcp-catalog-list .state-panel").title'), "No matching MCP servers");

  // Skills: loading -> error -> empty.
  await evaluate('window.__uxRoutes["/api/skills"] = ["pending"]');
  await evaluate('q("[data-view=skills]").click()');
  await until('__statePanel("#skills-list .state-panel")?.state === "loading"');
  assert.equal(await evaluate('__statePanel("#skills-list .state-panel").role'), "status");
  await evaluate(`window.__uxPending["/api/skills"].resolve(new Response(JSON.stringify({ error: "Fixture failure" }),
    { status: 500, headers: { "Content-Type": "application/json" } }))`);
  await until('__statePanel("#skills-list .state-panel")?.state === "error"');
  assert.deepEqual(await evaluate('__statePanel("#skills-list .state-panel")'),
    { state: "error", role: "alert", busy: null, title: "Could not load skills", text: "Fixture failure", action: "Retry" });
  await evaluate('window.__uxRoutes["/api/skills"] = [{ version: 1, skills: [], limits: {} }]');
  await evaluate('q("#skills-list .state-panel .state-action").click()');
  await until('q("#skills-empty").hidden === false && __statePanel("#skills-empty .state-panel")?.state === "empty"');
  assert.equal(await evaluate('__statePanel("#skills-empty .state-panel").title'), "No skills available");

  // Chat boot failure renders the shared error state panel in the chat view.
  await evaluate('sessionStorage.setItem("uxFailBoot", "1")');
  await send("Page.reload");
  await until('q("#boot-state") && !q("#boot-state").hidden && __statePanel("#boot-state .state-panel")?.state === "error"');
  assert.deepEqual(await evaluate('__statePanel("#boot-state .state-panel")'),
    { state: "error", role: "alert", busy: null, title: "Could not connect to the local server",
      text: "Fixture boot failure", action: "Retry" });
  assert.equal(await evaluate('q("#empty").hidden'), true);

  // A settings file the server cannot read is named instead of blaming the connection.
  await evaluate('sessionStorage.setItem("uxFailBoot", "settings")');
  await send("Page.reload");
  await until('q("#boot-state") && !q("#boot-state").hidden && __statePanel("#boot-state .state-panel")?.title === "Could not load your settings"');
  assert.deepEqual(await evaluate('__statePanel("#boot-state .state-panel")'),
    { state: "error", role: "alert", busy: null, title: "Could not load your settings",
      text: "Cannot read the settings file /fixture/penguin.json.", action: "Retry" });
  assert.equal(await evaluate('q("#workspace-name").textContent'), "Settings error");
});

test("Catalog tabs, search, installed state, theme install, model setup and MCP and skill feedback", threadBrowser, async t => {
  const profile = { id: "profile-catalog", label: "Catalog provider", adapter: "openai",
    baseUrl: "https://api.anthropic.com/v1", models: ["claude-opus-5-6"] };
  let skills = [], mcp = {};
  let appearance = { theme: "dark", accent: "green", systemColor: "penguin", palette: {} };
  const saves = [];
  const { evaluate, until, url } = await threadPage(t, async create => { await create("Catalog"); }, {
    get: () => ({ providers: [profile], skills, mcp, appearance }),
    keyStorage: () => false, key: async () => undefined,
    async save(update) {
      saves.push(update);
      if (update.kind === "appearance") appearance = { theme: update.theme, accent: update.accent, systemColor: update.systemColor, palette: update.palette };
      if (update.kind === "skill") skills = [{ id: update.id, name: update.name, enabled: update.enabled === "true" }];
      if (update.kind === "mcp") mcp = { ...mcp, [update.name]: { transport: update.transport, url: update.url, catalogId: update.catalogId } };
    },
  });
  const api = desktopApi(url);
  await evaluate(`q("[data-view=settings]").click(); q("[data-settings=catalog]").click();
    window.cat = selector => q("[data-settings-panel=catalog] " + selector);
    window.catCard = key => cat('[data-catalog-entry="' + key + '"]');
    window.catAction = key => cat('[data-catalog-action="' + key + '"]');
    window.catTab = name => [...document.querySelectorAll("[data-settings-panel=catalog] .catalog-tabs [role=tab]")].find(tab => tab.textContent === name);
    void 0`);
  await until('catCard("theme.arctic-obsidian")');

  // Every API entry except the models is listed once, with the sections as tabs.
  const catalog = await api("/api/catalog");
  assert.equal(await evaluate('document.querySelectorAll("[data-settings-panel=catalog] .catalog-item").length'), catalog.entries.filter(({ kind }) => kind !== "model").length);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("[data-settings-panel=catalog] .catalog-tabs [role=tab]")].map(tab => tab.textContent)'),
    ["All", "Themes", "MCP servers", "Plugins", "Skills"]);

  // Installed state comes from the profile: bundled themes are installed.
  assert.equal(await evaluate('catCard("theme.arctic-obsidian").querySelector(".catalog-installed").textContent'), "Installed");
  assert.equal(await evaluate('Boolean(catCard("mcp.linear").querySelector(".catalog-installed"))'), false);

  // A tab narrows the list and search narrows it further.
  await evaluate('catTab("MCP servers").click(); cat(".catalog-search").value = "linear"; cat(".catalog-search").dispatchEvent(new Event("input"))');
  await until('document.querySelectorAll("[data-settings-panel=catalog] .catalog-item").length === 1 && catCard("mcp.linear")');

  // Models wait beside their providers, between the provider list and the fallbacks, until they are set up.
  await evaluate('q("[data-settings=models]").click()');
  await until('q("[data-catalog-host=model] .catalog-item")');
  assert.deepEqual(await evaluate('[...document.querySelectorAll("[data-catalog-host=model] .catalog-item")].map(node => node.dataset.catalogEntry)'),
    ["model.claude-sonnet-5-6", "model.claude-haiku-5-5", "model.deepseek-chat"]);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("[data-settings-panel=models] > [data-subsection]")].map(node => node.dataset.subsection)'),
    ["default", "usage", "providers", "quick-setup", "fallbacks", "utility", "runtimes", "models-danger"]);

  assert.equal(await evaluate(`q('[data-catalog-entry="model.deepseek-chat"] .catalog-monogram use').getAttribute("href")`), "#i-brand-deepseek");
  await evaluate('q("#settings-usage").click()');
  await until('q("#dialog").open && q(".usage-switch button").ariaPressed === "true"');
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open');

  await evaluate(`window.beforeLimits = window.fetch;
    window.fetch = (url, opts) => url === "/api/usage/subscriptions"
      ? Response.json({version:1, providers:[]}) : beforeLimits(url, opts);
    q("#settings-limits").click()`);
  await until('q("#dialog").open && q(".usage-switch button:last-child").ariaPressed === "true" && q("#dialog-body").textContent.includes("No subscription limits")');
  await evaluate('window.fetch = beforeLimits; q("#confirm").click()');
  await until('!q("#dialog").open');

  // A model entry exposes configuration, not an install: it opens the provider form with the suggestion filled in.
  assert.equal(await evaluate(`q('[data-catalog-action="model.deepseek-chat"]').textContent`), "Set up…");
  await evaluate(`q('[data-catalog-action="model.deepseek-chat"]').click()`);
  await until('q("#dialog").open');
  assert.equal(await evaluate('q("#dialog-title").textContent'), "Add provider");
  assert.deepEqual(await evaluate('["label", "baseUrl", "models"].map(name => q("#dialog [name=" + name + "]").value)'),
    ["DeepSeek", "https://api.deepseek.com", "deepseek-chat"]);
  await evaluate('q("#cancel").click()');
  await until('!q("#dialog").open');

  // Installing a catalog theme stores and applies it, and the action switches to managing it.
  await evaluate('q("[data-settings=catalog]").click(); cat(".catalog-search").value = ""; cat(".catalog-search").dispatchEvent(new Event("input")); catTab("Themes").click()');
  await until('catCard("theme.polar-contrast")');
  assert.equal(await evaluate('catAction("theme.polar-contrast").textContent'), "Install and use");
  await evaluate('catAction("theme.polar-contrast").click()');
  await until('catCard("theme.polar-contrast")?.querySelector(".catalog-result")?.textContent === "Installed and in use."');
  assert.equal(await evaluate('catCard("theme.polar-contrast").querySelector(".catalog-installed").textContent'), "Installed");
  assert.equal(await evaluate('catAction("theme.polar-contrast").textContent'), "Use theme");
  assert.equal((await api("/api/themes")).activeThemeId, "polar-contrast");

  // An MCP server install saves its setup and reports the next step.
  await evaluate('catTab("MCP servers").click()');
  await until('catCard("mcp.linear")');
  assert.equal(await evaluate('catAction("mcp.linear").textContent'), "Add server");
  await evaluate('catAction("mcp.linear").click()');
  await until('catCard("mcp.linear")?.querySelector(".catalog-result")?.textContent.includes("Added. No project uses it yet.")');
  assert.deepEqual(saves.filter(update => update.kind === "mcp").map(({ name, transport, url, catalogId }) => [name, transport, url, catalogId]),
    [["linear", "http", "https://mcp.linear.app/mcp", "linear"]]);
  assert.equal(await evaluate('catCard("mcp.linear").querySelector(".catalog-installed").textContent'), "Installed");
  assert.equal(await evaluate('catAction("mcp.linear").textContent'), "Manage");

  // A skill install saves the skill and reports it enabled.
  await evaluate('catTab("Skills").click()');
  await until('catCard("skill.write-tests")');
  assert.equal(await evaluate('catAction("skill.write-tests").textContent'), "Install skill");
  await evaluate('catAction("skill.write-tests").click()');
  await until('catCard("skill.write-tests")?.querySelector(".catalog-result")?.textContent === "Installed and enabled."');
  const skillSave = saves.filter(update => update.kind === "skill").at(-1);
  assert.equal(skillSave.id, "write-tests");
  assert.equal(skillSave.enabled, "true");
  assert.equal(await evaluate('catCard("skill.write-tests").querySelector(".catalog-installed").textContent'), "Installed");

  // The same catalog is mounted in the Integrations hub.
  await evaluate('q("[data-view=integrations]").click(); q("#hub-catalog-tab").click()');
  await until('!q("#hub-catalog").hidden && q("#hub-catalog .catalog-item")');
  assert.ok(await evaluate('q("#hub-overview").hidden && q("#hub-catalog-tab").getAttribute("aria-current") === "page" && q("#hub-catalog .catalog-tabs")'));
});
