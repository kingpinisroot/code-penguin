import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ArtifactStore, MemoryDraftStore, startDesktop } from "../../dist/desktop/server.mjs";
import { contrastRatio } from "../../src/desktop/theme.ts";
import { updateModelPreferences } from "../../src/desktop/providers.ts";
import { ORCHESTRATOR_HINT } from "../../src/runtime/orchestrator-tools.ts";
import { appendSessionEvent, createSession, loadSession, runtimeLink, runtimeSegments } from "../../src/sessions/index.ts";
import { updateThreadMetadata } from "../../src/sessions/threads.ts";

const executable = process.env.PENGUIN_TEST_BROWSER;

async function waitFor(check, description) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

const BROWSER_FLAGS = [
  "--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
  "--disable-background-networking", "--disable-component-update", "--disable-extensions",
  "--disable-sync", "--disable-crash-reporter", "--disable-breakpad", "--no-pings",
  "--no-first-run", "--no-default-browser-check", "--renderer-process-limit=2",
  "--remote-debugging-port=0",
];

async function connectCdp(wsUrl) {
  const socket = new WebSocket(wsUrl);
  await once(socket, "open");
  let next = 0;
  const calls = new Map();
  const rejectAll = (message) => {
    for (const { reject } of calls.values()) reject(new Error(message));
    calls.clear();
  };
  socket.addEventListener("close", () => rejectAll("Browser CDP connection closed"));
  socket.addEventListener("error", () => rejectAll("Browser CDP connection failed"));
  socket.addEventListener("message", ({ data }) => {
    const event = JSON.parse(data);
    if (!calls.has(event.id)) return;
    const { resolve, reject } = calls.get(event.id);
    calls.delete(event.id);
    if (event.error) reject(new Error(event.error.message));
    else resolve(event.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error("Browser CDP socket is not open"));
      return;
    }
    const id = ++next;
    calls.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(result.description ?? exceptionDetails.text);
    return result.value;
  };
  const close = () => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
  };
  return { send, evaluate, close };
}

async function launchBrowser(profile, switches = []) {
  const detached = process.platform !== "win32";
  const child = spawn(executable, [
    ...BROWSER_FLAGS, `--user-data-dir=${profile}`, "--window-size=1200,760", ...switches, "about:blank",
  ], { stdio: "ignore", detached });
  let exitedFlag = false;
  const exited = once(child, "exit").then(() => { exitedFlag = true; });
  const killGroup = (signal) => {
    if (!child.pid) return;
    // Kill the whole process group so wrapper scripts like /usr/bin/brave-browser
    // cannot orphan their browser/renderer/crashpad children after child.kill().
    if (detached) {
      try { process.kill(-child.pid, signal); } catch { /* ESRCH */ }
    }
    try { child.kill(signal); } catch { /* already gone */ }
  };
  const onProcessExit = () => killGroup("SIGKILL");
  process.once("exit", onProcessExit);
  let browserCdp = null;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    process.off("exit", onProcessExit);
    if (browserCdp) {
      await Promise.race([browserCdp.send("Browser.close").catch(() => {}), delay(1500)]);
      browserCdp.close();
    }
    if (!exitedFlag) await Promise.race([exited, delay(2000)]);
    if (!exitedFlag) {
      killGroup("SIGTERM");
      await Promise.race([exited, delay(1500)]);
    }
    killGroup("SIGKILL");
    await Promise.race([exited, delay(500)]);
  };
  try {
    const port = await waitFor(async () => (await readFile(join(profile, "DevToolsActivePort"), "utf8")
      .catch(() => "")).split("\n")[0], "browser debugger");
    const version = await waitFor(async () => {
      const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json().catch(() => null);
      return info?.webSocketDebuggerUrl ? info : null;
    }, "browser WebSocket endpoint");
    browserCdp = await connectCdp(version.webSocketDebuggerUrl);
    return { port, send: browserCdp.send, close, child, get alive() { return !closed && !exitedFlag; } };
  } catch (error) {
    await close();
    throw error;
  }
}

let sharedBrowserState = null;

async function getSharedBrowser() {
  if (sharedBrowserState) {
    const current = await sharedBrowserState.catch(() => null);
    if (current?.browser.alive) return current;
    sharedBrowserState = null;
  }
  const promise = (async () => {
    const profile = await mkdtemp(join(tmpdir(), "penguin-shared-browser-"));
    try {
      const browser = await launchBrowser(profile);
      once(browser.child, "exit").then(() => {
        if (sharedBrowserState === promise) sharedBrowserState = null;
      });
      return { browser, profile };
    } catch (error) {
      await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
      throw error;
    }
  })();
  sharedBrowserState = promise;
  return promise;
}

after(async () => {
  const pending = sharedBrowserState;
  sharedBrowserState = null;
  if (!pending) return;
  const state = await pending.catch(() => null);
  if (!state) return;
  await state.browser.close();
  await rm(state.profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

async function browserPage(t, profile, switches = []) {
  if (switches.length > 0) {
    const browser = await launchBrowser(profile, switches);
    t.after(() => browser.close());
    const page = await waitFor(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${browser.port}/json/list`)).json();
      return targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
    }, "Chromium page target");
    const cdp = await connectCdp(page.webSocketDebuggerUrl);
    t.after(() => cdp.close());
    return { send: cdp.send, evaluate: cdp.evaluate };
  }
  const { browser } = await getSharedBrowser();
  const { browserContextId } = await browser.send("Target.createBrowserContext");
  let targetId;
  let cdp;
  t.after(async () => {
    cdp?.close();
    if (targetId) await browser.send("Target.closeTarget", { targetId }).catch(() => {});
    await browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  });
  ({ targetId } = await browser.send("Target.createTarget", {
    url: "about:blank", browserContextId, width: 1200, height: 760,
  }));
  const page = await waitFor(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${browser.port}/json/list`)).json();
    return targets.find((target) => target.id === targetId && target.webSocketDebuggerUrl);
  }, "Chromium incognito page target");
  cdp = await connectCdp(page.webSocketDebuggerUrl);
  return { send: cdp.send, evaluate: cdp.evaluate };
}

test("Settings keeps behavior and read-only sandbox diagnostics without duplicated policy controls",
  { skip: (!executable || typeof WebSocket !== "function") && "Use Node 22+ and set PENGUIN_TEST_BROWSER to a Chromium executable", timeout: 35_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-sandbox-settings-"));
    const workspace = join(root, "project");
    const home = join(root, "state");
    await Promise.all([mkdir(workspace), mkdir(home)]);
    const userFile = join(home, "penguin.json");
    await writeFile(userFile, JSON.stringify({ sandbox: { network: "blocked", allowExternalMcp: false,
      denyPaths: ["private.txt"], runtimeExecutables: ["/usr/bin/true"] } }));
    const previous = process.env.PENGUIN_HOME;
    process.env.PENGUIN_HOME = home;
    t.after(async () => {
      if (previous === undefined) delete process.env.PENGUIN_HOME;
      else process.env.PENGUIN_HOME = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const { url, server } = await startDesktop({ cwd: workspace });
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    await send("Page.navigate", { url });
    await waitFor(() => evaluate(`document.querySelector("#new")?.disabled === false`), "desktop bootstrap");
    await evaluate(`document.querySelector("#activity-toggle").click(); document.querySelector("#tab-browser").click()`);
    assert.ok(await evaluate(`document.querySelector("#browser-toolbar").hidden && document.querySelector("#browser-slots").hidden &&
      document.querySelector("#browser-status").textContent.includes("Electron")`));
    await evaluate(`document.querySelector("#workbench-close").click()`);
    await waitFor(() => evaluate(`[...document.querySelectorAll(".brand img, #empty img")].length === 2 &&
      [...document.querySelectorAll(".brand img, #empty img")].every((img) => img.naturalWidth === 256 && img.naturalHeight === 256)`), "sidebar and welcome branding");
    assert.ok(await evaluate(`document.querySelector(".brand #new").offsetWidth <= 34 &&
      document.querySelector("#workspace-directory").textContent === ${JSON.stringify(workspace)} &&
      !document.querySelector(".starters, #sidebar [data-view=agents], #sidebar [data-view=builtin]")`));
    // One dockyard entry replaces the four separate integration views; a
    // disclosure beside it links straight to each hub target.
    assert.deepEqual(await evaluate(`[...document.querySelectorAll(".workspace-integrations button[data-view]")].map((item) => item.dataset.view)`),
      ["integrations"]);
    // The toggle sits in the sidebar, which starts as a rail in this window.
    await evaluate(`if (!document.querySelector("#sidebar").classList.contains("open")) document.querySelector("#menu").click()`);
    await waitFor(() => evaluate(`document.querySelector("#sidebar").classList.contains("open")`), "sidebar open for integration links");
    const integrationLinks = () => evaluate(`(() => {
      const toggle = document.querySelector("#integrations-toggle");
      const links = document.querySelector("#integration-links");
      const items = [...(links?.querySelectorAll("[data-hub-target]") ?? [])];
      return {
        expanded: toggle?.getAttribute("aria-expanded"),
        controls: toggle?.getAttribute("aria-controls"),
        hidden: links?.hidden,
        visible: items.filter((item) => item.getClientRects().length > 0).length,
        targets: items.map((item) => item.dataset.hubTarget),
      };
    })()`);
    const collapsedLinks = await integrationLinks();
    assert.deepEqual({ expanded: collapsedLinks.expanded, controls: collapsedLinks.controls,
      hidden: collapsedLinks.hidden, visible: collapsedLinks.visible },
    { expanded: "false", controls: "integration-links", hidden: true, visible: 0 });
    await evaluate(`document.querySelector("#integrations-toggle").click()`);
    const expandedLinks = await integrationLinks();
    assert.equal(expandedLinks.expanded, "true");
    assert.equal(expandedLinks.hidden, false);
    assert.equal(expandedLinks.visible, expandedLinks.targets.length);
    assert.deepEqual([...expandedLinks.targets].sort(), [...await evaluate(
      `[...document.querySelectorAll("#integration-hub nav [data-view]")].map((item) => item.dataset.view)`), "catalog"].sort());
    await evaluate(`document.querySelector("#integrations-toggle").click()`);
    assert.deepEqual(await integrationLinks(), collapsedLinks);

    // A link opens its hub view directly, and the Catalog keeps its toolbar above the results.
    await evaluate(`document.querySelector("#integrations-toggle").click();
      document.querySelector('#integration-links [data-hub-target="catalog"]').click()`);
    await waitFor(() => evaluate(`!document.querySelector("#hub-catalog").hidden &&
      document.querySelector("#hub-overview").hidden &&
      document.querySelector("#hub-catalog-tab").getAttribute("aria-current") === "page" &&
      document.querySelector('#integration-links [data-hub-target="catalog"]').getAttribute("aria-current") === "page"`),
    "catalog from the sidebar link");
    await waitFor(() => evaluate(`document.querySelector("#hub-catalog .catalog-item")`), "hub catalog entries");
    assert.ok(await evaluate(`(() => {
      const tools = document.querySelector("#hub-catalog .catalog-tools");
      const list = document.querySelector("#hub-catalog .catalog-list");
      if (!tools || !list) return false;
      const toolbar = tools.getBoundingClientRect();
      const results = list.getBoundingClientRect();
      return Boolean(tools.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        toolbar.bottom <= results.top + 1 &&
        Boolean(tools.querySelector(".catalog-search")) && Boolean(tools.querySelector(".catalog-tabs"));
    })()`), "hub catalog toolbar above its results");
    const hubEntries = () => evaluate(`document.querySelectorAll("#hub-catalog .catalog-item").length`);
    const hubTotal = await hubEntries();
    assert.ok(hubTotal > 1);
    await evaluate(`(() => {
      const search = document.querySelector("#hub-catalog .catalog-search");
      search.value = "linear";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(async () => (await hubEntries()) === 1, "hub catalog search");
    assert.equal(await evaluate(`document.querySelector("#hub-catalog .catalog-item").dataset.catalogEntry`), "mcp.linear");
    assert.equal(await evaluate(`document.querySelector("#hub-catalog .catalog-count").textContent`), "1 entry");
    await evaluate(`(() => {
      const search = document.querySelector("#hub-catalog .catalog-search");
      search.value = "";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(async () => (await hubEntries()) === hubTotal, "hub catalog search cleared");

    // The toolbar and the sidebar links wrap instead of overflowing a narrow window.
    const wideWidth = await evaluate("innerWidth");
    await send("Emulation.setDeviceMetricsOverride", { width: 480, height: 700, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => evaluate("innerWidth === 480"), "narrow hub");
    assert.ok(await evaluate(`(() => {
      const tools = document.querySelector("#hub-catalog .catalog-tools");
      const list = document.querySelector("#hub-catalog .catalog-list");
      return tools.scrollWidth <= tools.clientWidth + 1 && list.scrollWidth <= list.clientWidth + 1 &&
        tools.getBoundingClientRect().bottom <= list.getBoundingClientRect().top + 1;
    })()`), "hub catalog fits 480px");
    await evaluate(`if (!document.querySelector("#sidebar").classList.contains("open")) document.querySelector("#menu").click();
      if (document.querySelector("#integration-links").hidden) document.querySelector("#integrations-toggle").click();`);
    await waitFor(() => evaluate(`document.querySelector("#sidebar").classList.contains("open") &&
      document.querySelector("#integration-links").getClientRects().length > 0`), "narrow sidebar links");
    assert.ok(await evaluate(`(() => {
      const links = document.querySelector("#integration-links");
      return links.scrollWidth <= links.clientWidth + 1;
    })()`), "integration links fit the narrow sidebar");
    await evaluate(`document.querySelector("#sidebar-scrim").click()`);
    await send("Emulation.clearDeviceMetricsOverride");
    await waitFor(() => evaluate(`innerWidth === ${wideWidth}`), "restored window");
    for (const view of ["mcp", "skills", "hooks", "plugins"]) {
      await evaluate(`document.querySelector('#sidebar [data-view="integrations"]').click();
        document.querySelector('#integration-hub [data-view="${view}"]').click()`);
      assert.ok(await evaluate(`!document.getElementById("${view}").hidden`), view);
      assert.equal(await evaluate(`location.hash`), `#${view}`);
      // Chat stays reachable from the content area, not only from the sidebar.
      assert.equal(await evaluate(`document.querySelector("#back-to-chat").hidden`), false);
      await evaluate(`document.querySelector("#back-to-chat").click()`);
      assert.ok(await evaluate(`!document.querySelector("#chat").hidden`));
    }
    await evaluate(`document.querySelector(".brand #new").click()`);
    assert.ok(await evaluate(`!document.querySelector("#chat").hidden && !document.querySelector("#empty").hidden`));
    // View changes are addressable: Back walks the dockyard entry and tab.
    await evaluate(`document.querySelector('#sidebar [data-view="integrations"]').click();
      document.querySelector('#integration-hub [data-view="mcp"]').click()`);
    await waitFor(() => evaluate(`!document.querySelector("#mcp").hidden`), "mcp view before history back");
    await evaluate(`history.back()`);
    await waitFor(() => evaluate(`!document.querySelector("#integrations").hidden`), "history back to the dockyard");
    await evaluate(`history.back()`);
    await waitFor(() => evaluate(`!document.querySelector("#chat").hidden`), "history back to chat");
    await evaluate(`document.querySelector('[data-view="settings"]').click(); document.querySelector('[data-settings="security"]').click(); document.querySelector("#runtime-diagnostics").open = true;`);
    const status = (id) => evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll("[data-settings]")].map(item => item.dataset.settings)`),
      ["overview", "interface", "chat-input", "voice", "notifications", "shortcuts", "models", "agent", "prompt",
        "integrations", "catalog", "workspace", "memory", "security", "advanced", "about"]);
    assert.equal(await evaluate(`document.querySelector("#sandbox-settings, #policy") === null`), true);
    await waitFor(async () => (await status("runtime-sandbox-summary")).includes("Host shell network"), "host networking");
    assert.ok(await evaluate('document.querySelector("#default-permission-preset").disabled'));
    assert.match(await status("sandbox-mcp-status"), /Configured MCP integrations are allowed/);
    await evaluate('document.querySelector("#probe-sandbox").click()');
    await waitFor(async () => (await status("sandbox-diagnostic")).includes("Full enforcement verified"), "successful probe");
    const saved = JSON.parse(await readFile(userFile, "utf8"));
    assert.deepEqual(saved.sandbox, { network: "blocked", allowExternalMcp: false,
      denyPaths: ["private.txt"], runtimeExecutables: ["/usr/bin/true"] });

    await evaluate(`document.querySelector('[data-settings="agent"]').click()`);
    assert.ok(await evaluate(`document.querySelector("#agent-settings").offsetHeight > 0 &&
      document.querySelector("#prompt-settings").offsetHeight === 0`));
    await evaluate(`document.querySelector('[data-settings="prompt"]').click()`);
    assert.ok(await evaluate(`document.querySelector("#prompt-settings").offsetHeight > 0`));
    await evaluate(`document.querySelector('[data-settings="workspace"]').click()`);
    const checkboxAlignment = () => evaluate(`(() => {
      const field = document.querySelector('#project-behavior input[type="checkbox"]');
      const instructions = document.querySelector("#project-behavior textarea").getBoundingClientRect();
      const bounds = field.getBoundingClientRect();
      const label = field.parentElement.getBoundingClientRect();
      return bounds.width === 15 && bounds.height === 15 && bounds.left === instructions.left &&
        Math.abs(bounds.top - label.top - 2.5) <= 1;
    })()`);
    assert.ok(await checkboxAlignment());
    await send("Emulation.setDeviceMetricsOverride", { width: 520, height: 600, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => evaluate("innerWidth === 520"), "narrow Settings");
    assert.ok(await checkboxAlignment());
    await evaluate(`(() => {
      const project = document.querySelector("#project-behavior");
      project.elements.instructions.value = "Keep the fixture focused.";
      project.elements.loadInstructionFiles.checked = false;
      project.requestSubmit();
    })()`);
    await waitFor(async () => (await status("alert")).includes("Settings saved."), "saved project behavior");
    await evaluate("window.previousPage = true");
    await send("Page.reload");
    await waitFor(() => evaluate(`!window.previousPage && document.querySelector("#new")?.disabled === false`), "desktop reload");
    await evaluate(`document.querySelector('[data-view="settings"]').click(); document.querySelector('[data-settings="agent"]').click()`);
    await waitFor(() => evaluate(`document.querySelector("#project-behavior")?.elements.instructions.value === "Keep the fixture focused."`), "reloaded project behavior");
    assert.equal(await evaluate(`document.querySelector("#project-behavior").elements.loadInstructionFiles.checked`), false);
  });

test("workbench uses thin scrollbars and keeps live reasoning on navigable response variants",
  { skip: (!executable || typeof WebSocket !== "function") && "Use Node 22+ and set PENGUIN_TEST_BROWSER to a Chromium executable", timeout: 35_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-workbench-"));
    const home = join(root, "home");
    const workspace = join(root, "project");
    const previous = process.env.PENGUIN_HOME;
    process.env.PENGUIN_HOME = home;
    await mkdir(workspace);
    t.after(() => {
      if (previous === undefined) delete process.env.PENGUIN_HOME;
      else process.env.PENGUIN_HOME = previous;
      return rm(root, { recursive: true, force: true, maxRetries: 5 });
    });

    const continueReasoning = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const refreshModels = Promise.withResolvers();
    const chatRequests = [];
    let mcpRequests = 0;
    let modelRequests = 0;
    const provider = createServer(async (request, response) => {
      if (request.url === "/v1/models") {
        modelRequests++;
        if (modelRequests === 1) {
          await refreshModels.promise;
          response.writeHead(401);
          response.end("Unauthorized");
          return;
        }
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ data: [{ id: "discovered-model", name: "Published Display Name", supported_reasoning_efforts: ["low", "xhigh"] }] }));
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      if (request.url === "/mcp") {
        mcpRequests++;
        if (input.id === undefined) { response.writeHead(202).end(); return; }
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ jsonrpc: "2.0", id: input.id, result: input.method === "initialize"
          ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
          : { tools: [] } }));
        return;
      }
      chatRequests.push(input);
      if (!input.stream) {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ choices: [{ message: { content: "A handoff for this fork." } }] }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ model: "fixture-alternative", choices: [{ delta, finish_reason }] })}\n\n`;
      response.write(chunk({ reasoning_content: "**First thought**" }));
      await continueReasoning.promise;
      response.write(chunk({ reasoning_content: " with a second thought" }));
      await finish.promise;
      response.end(chunk({ content: "Alternative answer." }, "stop"));
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => {
      continueReasoning.resolve();
      finish.resolve();
      refreshModels.resolve();
      return new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); });
    });
    await mkdir(home);
    const endpoint = `http://127.0.0.1:${provider.address().port}`;
    await writeFile(join(home, "penguin.json"), JSON.stringify({
      model: { provider: "openai", name: "o3-mini", baseUrl: endpoint + "/v1" },
      mcpServers: {
        "local-fixture": { transport: "http", url: endpoint + "/mcp" },
        "brave-fixture": { catalogId: "brave-search", transport: "stdio", command: "unused-server", authEnv: "BRAVE_API_KEY", disabled: true },
      },
    }));
    const projectId = "workbench";
    const projects = Array.from({ length: 14 }, (_, index) => ({
      id: index ? `project-${index}` : projectId, name: `Project ${index}`, workspace, sources: [],
    }));
    for (let index = 0; index < 24; index++) {
      await createSession({ workspace, penguinHome: home, projectId, model: "fixture", title: `Saved conversation ${index}` });
    }
    const session = await createSession({ workspace, penguinHome: home, projectId, model: "fixture", title: "Workbench fixture",
      attachments: [{ id: "fixture-note", name: "note.txt", path: join(workspace, "note.txt"), kind: "file" }] });
    await appendSessionEvent(session, { type: "user", role: "user", content: "Short user message." });
    await appendSessionEvent(session, {
      type: "assistant", role: "assistant",
      content: "Original answer.\n\n" + "A long paragraph in the conversation.\n\n".repeat(55) +
        "\n```js\nconst wide = \"" + "x".repeat(400) + "\";\n```",
      reasoning: "Original reasoning.",
      responseModel: { actualModel: "fixture-original", modelSource: "reported" },
    });
    await updateThreadMetadata(session, { tags: ["release"] });

    let appearance;
    const profile = { id: "profile-fixture", label: "Fixture provider", adapter: "openai", baseUrl: endpoint + "/v1",
      models: ["o3-mini", "manual-model", "fallback-model"] };
    const maxProfile = { id: "profile-second", label: "Second provider", baseUrl: endpoint + "/v1",
      models: ["max-only"], modelPreferences: { "max-only": { discovered: {
        reasoning: { control: "reasoning_effort", levels: ["max"] },
      } } } };
    const defaults = { provider: profile.id, model: "o3-mini", fallbacks: [{ provider: profile.id, model: "fallback-model" }] };
    const { url, server } = await startDesktop({ cwd: workspace,
      preferences: { get: () => ({ projects, activeProjectId: projectId, appearance, providers: [profile, maxProfile], defaults }),
        key: async () => "fixture-provider-key", keyStorage: () => false,
        async save(update) {
          if (update.kind === "providerModelList") {
            Object.assign(profile, { models: update.models, modelPreferences: update.modelPreferences });
            return;
          }
          if (update.kind === "providerModelSettings") {
            profile.modelPreferences = updateModelPreferences(profile, update);
            return;
          }
          assert.equal(update.kind, "appearance");
          appearance = { theme: update.theme, accent: update.accent, systemColor: update.systemColor, palette: update.palette };
        } },
    });
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    await send("Page.navigate", { url });
    const openChat = async () => {
      await waitFor(() => evaluate(`Array.from(document.querySelectorAll(".session")).some(node => node.textContent.includes("Workbench fixture"))`), "chat list");
      await evaluate(`Array.from(document.querySelectorAll(".session")).find(node => node.textContent.includes("Workbench fixture")).click()`);
      await waitFor(() => evaluate(`!!document.querySelector(".message.assistant")`), "saved chat");
      assert.match(await evaluate(`document.querySelector(".message.assistant .response-duration")?.textContent ?? ""`), /\d/);
    };
    await openChat();
    await evaluate(`(() => {
      const search = document.querySelector("#search");
      search.value = "Workbench";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll(".session-row .session span")].map((node) => node.textContent)`), ["Workbench fixture"]);
    await evaluate(`document.querySelector(".session-row .session").dispatchEvent(new MouseEvent("mouseenter"))`);
    await waitFor(() => evaluate(`document.querySelector(".session-preview")?.textContent.includes("Original answer.")`), "session hover preview");
    const preview = await evaluate(`(() => {
      const card = document.querySelector(".session-preview");
      return {
        role: card.getAttribute("role"),
        title: card.querySelector("strong")?.textContent,
        byline: card.querySelector(".session-preview-role")?.textContent,
        body: card.querySelector("p")?.textContent,
        meta: [...card.querySelectorAll(".session-preview-meta span")].map(node => node.textContent),
      };
    })()`);
    assert.deepEqual({ ...preview, body: undefined }, {
      role: "tooltip",
      title: "Workbench fixture",
      byline: "Assistant",
      body: undefined,
      meta: ["release", "1 attachment"],
    });
    assert.match(preview.body, /^Original answer\./);
    await evaluate(`document.querySelector(".session-row .session").dispatchEvent(new MouseEvent("mouseleave"))`);
    assert.equal(await evaluate(`document.querySelector(".session-preview")`), null);
    await evaluate(`if (!document.querySelector("#sidebar").classList.contains("open")) document.querySelector("#menu").click();
      document.querySelector(".session-row .session").focus()`);
    await waitFor(() => evaluate(`!!document.querySelector(".session-preview")`), "session focus preview");
    await evaluate(`document.querySelector(".session-row .session").blur()`);
    assert.equal(await evaluate(`document.querySelector(".session-preview")`), null);
    await evaluate(`document.querySelector(".session-row .session").focus();
      document.querySelector("#scroll").dispatchEvent(new Event("scroll"))`);
    assert.equal(await evaluate(`document.querySelector(".session-preview")`), null);
    assert.ok(await evaluate(`(() => {
      const prompt = document.querySelector("#prompt");
      return !prompt.placeholder.includes(String.fromCharCode(96).repeat(3)) &&
        prompt.placeholder.includes("@ plugins, files & sessions") && Boolean(document.querySelector("#insert-code"));
    })()`));
    await evaluate(`document.querySelector("#search").value = "";
      document.querySelector("#search").dispatchEvent(new Event("input", { bubbles: true }));
      const prompt = document.querySelector("#prompt");
      prompt.value = "/";
      prompt.setSelectionRange(1, 1);
      prompt.dispatchEvent(new Event("input", { bubbles: true }));`);
    await waitFor(() => evaluate(`document.querySelector("#slash-palette").textContent.includes("/continue")`), "slash autocomplete");
    const visibleCommands = await evaluate(`[...document.querySelectorAll(".slash-name")].map((node) => node.textContent)`);
    for (const command of ["compact", "fork", "subagent", "mcp", "plugins", "save", "goal", "continue", "plan", "review"]) {
      assert.ok(visibleCommands.includes("/" + command), command);
    }
    assert.ok(!visibleCommands.includes("/model") && !visibleCommands.includes("/reasoning"));
    await evaluate(`document.querySelector("#slash-palette button:has(code)").click(); document.querySelector("#prompt").value = "";`);
    await waitFor(() => evaluate(`Array.from(document.querySelector("#reasoning-mode").options).some(({ value }) => value === "high")`), "supported reasoning modes");
    await evaluate(`(() => { const mode = document.querySelector("#reasoning-mode");
      mode.value = "high";
      mode.dispatchEvent(new Event("change")); })()`);
    await waitFor(() => evaluate(`document.querySelector("#reasoning-mode").value === "high" && !document.querySelector("#reasoning-mode").disabled`), "saved chat effort");
    await evaluate(`if (!document.querySelector("#sidebar").classList.contains("open")) document.querySelector("#menu").click();
      document.querySelector("#project-picker").open = true`);
    for (const selector of ["#scroll", "#sessions", "#project-menu"]) {
      const scroll = await evaluate(`(() => {
        const node = document.querySelector("${selector}");
        node.scrollTop = 90;
        return [getComputedStyle(node).scrollbarWidth, node.scrollHeight > node.clientHeight, node.scrollTop];
      })()`);
      assert.equal(scroll[0], "thin", selector);
      assert.equal(scroll[1], true, selector);
      assert.ok(scroll[2] > 0, selector);
    }
    await evaluate(`document.querySelector("#project-picker").open = false; document.querySelector("#scroll").scrollTop = 0;
      if (document.querySelector("#sidebar").classList.contains("open")) document.querySelector("#menu").click()`);
    const bounds = () => evaluate(`[".titlebar", "#scroll", ".composer-wrap"].map(selector => {
      const {x,y,width,height} = document.querySelector(selector).getBoundingClientRect();
      return [x,y,width,height];
    })`);
    const atTop = await bounds();
    const [x, y] = atTop[1];
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: x + 120, y: y + 100, deltaX: 0, deltaY: 240 });
    await waitFor(() => evaluate(`document.querySelector("#scroll").scrollTop > 0`), "mouse wheel scroll");
    await evaluate(`const scroller = document.querySelector("#scroll"); scroller.scrollTop = 0; scroller.focus()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 });
    await waitFor(() => evaluate(`document.querySelector("#scroll").scrollTop > 0`), "keyboard scroll");
    await evaluate(`document.querySelector("#scroll").scrollTop = 99999`);
    assert.deepEqual(await bounds(), atTop);
    const layout = await evaluate(`({
      rootHeight: document.documentElement.scrollHeight, viewportHeight: innerHeight,
      assistantWidth: document.querySelector(".message.assistant").offsetWidth,
      userWidth: document.querySelector(".message.user").offsetWidth,
      author: document.querySelector(".message.assistant .author").textContent,
      language: document.querySelector(".code-head span").textContent,
      copy: document.querySelector(".code-head button use").getAttribute("href"),
    })`);
    assert.equal(layout.rootHeight, layout.viewportHeight, "the app fills a single viewport");
    assert.ok(layout.assistantWidth > layout.userWidth, "assistant content is wider than the user bubble");
    assert.equal(layout.author, "Code Penguin");
    assert.equal(layout.language, "JavaScript");
    assert.equal(await evaluate('document.querySelector(".code-language").dataset.mark'), "JS");
    assert.ok(await evaluate('!!document.querySelector(".code-block code [class^=hljs-]")'));
    // Prose with a JavaScript fence is an ordinary message: no document surface.
    assert.ok(await evaluate(`!document.querySelector(".markdown-card, .markdown-modes, .markdown-source") &&
      document.querySelector(".assistant-response > .markdown .code-block .code-language").dataset.language === "javascript"`));
    assert.equal(layout.copy, "#i-copy");
    assert.deepEqual(await evaluate(`(() => {
      const code = document.querySelector(".code-block pre");
      code.scrollLeft = 100;
      return [getComputedStyle(code).scrollbarWidth, code.scrollLeft > 0];
    })()`), ["thin", true]);

    await evaluate(`document.querySelector('[aria-label="Regenerate this response"]').click()`);
    try {
      await waitFor(() => evaluate(`document.querySelector(".pending .reasoning-body strong")?.textContent === "First thought"`), "early reasoning Markdown");
    } catch (error) {
      const observed = await evaluate(`({ status: document.querySelector("#run-status").textContent,
        alert: document.querySelector("#alert span").textContent,
        reasoning: document.querySelector(".pending .reasoning-body")?.innerHTML })`);
      throw new Error(`${error.message}: ${JSON.stringify(observed)}, ${chatRequests.length} provider requests`);
    }
    assert.equal(await evaluate('document.querySelectorAll(".chat-turn .message.assistant > header").length'), 1);
    await evaluate(`document.querySelector(".pending .reasoning summary").click()`);
    continueReasoning.resolve();
    await waitFor(() => evaluate(`document.querySelector(".pending .reasoning").open &&
      document.querySelector(".pending .reasoning-body").textContent.trim() === "First thought with a second thought"`), "updated expanded reasoning");
    finish.resolve();
    await waitFor(() => evaluate(`!!document.querySelector('[aria-label="Previous response"]:enabled')`), "committed alternative");
    assert.equal(chatRequests.at(-1).reasoning_effort, "high");
    assert.ok(await evaluate(`document.querySelector(".response-variants").textContent.includes("A2") &&
      document.querySelector(".message.assistant .reasoning").open &&
      document.querySelectorAll(".message.assistant").length === 1`));
    await evaluate(`document.querySelector('[aria-label="Previous response"]').click()`);
    await waitFor(() => evaluate(`document.querySelector(".response-variants")?.textContent.includes("A1")`), "previous alternative");
    assert.equal(await evaluate(`document.querySelector(".reasoning-body").textContent.trim()`), "Original reasoning.");
    assert.equal(await evaluate(`document.querySelector("#action-announcement").textContent`), "Response 1 of 2");
    assert.match(await evaluate(`document.querySelector(".response-model").textContent`), /Fixture Original/);
    await evaluate(`document.querySelector('[aria-label="Next response"]').click()`);
    await waitFor(() => evaluate(`document.querySelector('[aria-label="Previous response"]:enabled')`), "next alternative");
    await evaluate(`window.previousPage = true`);
    await send("Page.reload");
    await waitFor(() => evaluate(`!window.previousPage`), "page reload");
    await openChat();
    assert.ok(await evaluate(`document.querySelector(".response-variants").textContent.includes("A2") &&
      document.querySelector(".message.assistant .assistant-response > .chat-text").textContent.includes("Alternative answer.")`));
    await evaluate(`document.querySelector('[data-view="mcp"]').click(); document.querySelector("#mcp-catalog-tab").click();`);
    await waitFor(() => evaluate(`document.querySelector("#mcp-catalog-list").textContent.includes("Brave Search")`), "catalog loaded");
    await waitFor(() => evaluate(`document.querySelector(".catalog-logo img")?.naturalWidth > 0`), "bundled provider logo");
    assert.match(await evaluate(`document.querySelector("#mcp-catalog-list").textContent`), /Configured and disabled.*BRAVE_API_KEY/);
    const callsBeforeProbe = mcpRequests;
    await evaluate(`document.querySelector("#mcp-configured-tab").click(); document.querySelector("#discover").click();`);
    await waitFor(() => evaluate(`document.querySelector("#servers").textContent.includes("Connected at last check")`), "real MCP check");
    assert.ok(mcpRequests > callsBeforeProbe);
    assert.equal(await evaluate(`document.querySelector("#mcp-catalog-list a").protocol`), "https:");
    await evaluate(`document.querySelector('[data-view="settings"]').click()`);
    await evaluate(`document.querySelector('[data-settings="agent"]').click()`);
    await waitFor(() => evaluate(`!document.querySelector("#agent-settings fieldset").disabled`), "agent settings");
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#agent-settings input[type="checkbox"]'), input => input.checked)`),
      [false, true, true, true, true]);
    assert.ok(await evaluate(`document.querySelector('[data-settings-panel="interface"]').hidden &&
      document.querySelector('[data-settings-panel="security"]').hidden`));
    await evaluate(`(() => {
      const field = document.querySelector("#autonomy");
      field.value = 85;
      field.dispatchEvent(new Event("input"));
    })()`);
    assert.match(await evaluate(`document.querySelector("#autonomy-value").textContent`), /85 · Autonomous/);
    await evaluate(`document.querySelector("#agent-settings").requestSubmit()`);
    await waitFor(() => evaluate(`document.querySelector("#alert span").textContent === "Settings saved."`), "saved behavior");
    await evaluate(`document.querySelector('[data-settings="prompt"]').click()`);
    assert.ok(await evaluate(`document.querySelector("#prompt-settings").offsetHeight > 0`));
    assert.match(await evaluate(`document.querySelector("#core-prompt").textContent`), /Permissions and isolation are enforced by the runtime/);
    await evaluate(`document.querySelector('[data-settings="security"]').click(); document.querySelector("#runtime-diagnostics").open = true; document.querySelector("#probe-sandbox").click()`);
    await waitFor(() => evaluate(`document.querySelector("#sandbox-diagnostic").textContent.includes("Full enforcement verified")`), "sandbox diagnostic");
    assert.match(await evaluate(`document.querySelector("#sandbox-mcp-status").textContent`), /partial/);
    await evaluate(`document.querySelector('[data-view="settings"]').click();`);
    await evaluate(`document.querySelector('[data-settings="interface"]').click();
      const picker = document.querySelector("#palette-color");
      picker.value = "#456789";
      picker.dispatchEvent(new Event("input", { bubbles: true }));`);
    assert.equal(await evaluate(`document.querySelector("#palette-hex").value`), "#456789");
    assert.equal(await evaluate(`getComputedStyle(document.querySelector("#appearance-preview")).backgroundColor`), "rgb(69, 103, 137)");
    await evaluate(`
      const field = document.querySelector("#palette-hex");
      field.value = "#123456";
      field.dispatchEvent(new Event("input", { bubbles: true }));`);
    assert.equal(await evaluate(`getComputedStyle(document.querySelector("#appearance-preview")).backgroundColor`), "rgb(18, 52, 86)");
    assert.notEqual(await evaluate(`getComputedStyle(document.documentElement).backgroundColor`), "rgb(18, 52, 86)");
    await evaluate(`(() => {
      const role = document.querySelector("#palette-role");
      role.value = "accent";
      role.dispatchEvent(new Event("input", { bubbles: true }));
      const fields = ["hue", "saturation", "brightness"].map(part => document.querySelector("#palette-" + part));
      [120, 100, 100].forEach((value, index) => { fields[index].value = value; });
      fields[2].dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    assert.equal(await evaluate(`document.querySelector("#palette-hex").value`), "#00ff00");
    await waitFor(() => evaluate(`document.querySelector("#appearance-status").textContent === "Saved"`), "appearance autosave");
    await waitFor(() => evaluate(`getComputedStyle(document.documentElement).backgroundColor === "rgb(18, 52, 86)"`), "saved theme");
    assert.deepEqual(appearance.palette, { background: "#123456", accent: "#00ff00" });
    await evaluate("window.previousPage = true");
    await send("Page.reload");
    await waitFor(() => evaluate("!window.previousPage"), "theme reload");
    await openChat();
    assert.equal(await evaluate(`getComputedStyle(document.documentElement).backgroundColor`), "rgb(18, 52, 86)");
    await evaluate(`(() => {
      const row = Array.from(document.querySelectorAll(".session-row")).find(node => node.textContent.includes("Saved conversation 3"));
      row.querySelector("summary").click();
      Array.from(row.querySelectorAll("button")).find(node => node.textContent === "Delete chat").click();
    })()`);
    await waitFor(() => evaluate(`document.querySelector("#dialog-title").textContent === "Delete chat?"`), "branch count before delete");
    await evaluate(`document.querySelector("#dialog-form").requestSubmit()`);
    await waitFor(() => evaluate(`!Array.from(document.querySelectorAll(".session")).some(node => node.textContent.includes("Saved conversation 3"))`), "deleted sidebar chat");
    assert.ok(await evaluate(`document.querySelector(".message.assistant .assistant-response > .chat-text").textContent.includes("Alternative answer.")`));
    await evaluate(`document.querySelector('[data-view="settings"]').click(); document.querySelector('[data-settings="models"]').click();
      document.querySelector("#providers [data-provider-id] button").click();`);
    await waitFor(() => evaluate(`document.querySelector(".provider-refresh-status").textContent.includes("Refreshing")`), "model refresh progress");
    refreshModels.resolve();
    await waitFor(() => evaluate(`document.querySelector(".provider-refresh-status").textContent.includes("Model discovery failed")`), "model refresh error");
    await evaluate(`document.querySelector("#providers [data-provider-id] button").click();`);
    await waitFor(() => evaluate(`document.querySelector("#providers").textContent.includes("discovered-model")`), "model refresh success");
    assert.deepEqual(profile.models, ["o3-mini", "manual-model", "fallback-model", "discovered-model"]);
    assert.deepEqual(await evaluate(`[...document.querySelector("#default-provider").options].map(({ value, disabled }) => [value, disabled])`),
      [["", true], [profile.id, false], [maxProfile.id, false]]);
    assert.equal(await evaluate(`document.querySelector('#default-model option[value="discovered-model"]').textContent`), "Published Display Name");
    await evaluate(`[...document.querySelectorAll("#providers button")].find((item) => item.textContent === "Model settings").click();
      const modelField = document.querySelector('#dialog-form select[name="model"]');
      modelField.value = "discovered-model"; modelField.dispatchEvent(new Event("change"));
      document.querySelector('#dialog-form input[name="name"]').value = "My Gateway Model";
      document.querySelector("#dialog-form").requestSubmit();`);
    await waitFor(() => evaluate(`!document.querySelector("#dialog").open &&
      document.querySelector('#default-model option[value="discovered-model"]').textContent === "My Gateway Model"`), "custom display name save");
    await evaluate(`document.querySelector('[data-view="chat"]').click();
      document.querySelector("#model").value = "discovered-model"; document.querySelector("#model").dispatchEvent(new Event("change"));`);
    await waitFor(() => evaluate(`[...document.querySelector("#reasoning-mode").options].map(({value}) => value).join(",") === "default,low,xhigh"`), "discovered reasoning levels");
    assert.equal(await evaluate(`document.querySelector("#model-label").textContent`), "My Gateway Model");
    const effortOptions = () => evaluate(`[...document.querySelector("#reasoning-mode").options].map(({ value }) => value)`);
    const selectedEffort = () => evaluate(`document.querySelector("#reasoning-mode").value`);
    const selectEffort = (mode) => evaluate(`(() => {
      const field = document.querySelector("#reasoning-mode");
      field.value = ${JSON.stringify(mode)};
      field.dispatchEvent(new Event("change"));
    })()`);
    const pickProvider = (id) => evaluate(`(() => {
      const provider = document.querySelector("#provider");
      provider.value = ${JSON.stringify(id)};
      provider.dispatchEvent(new Event("change"));
    })()`);
    await selectEffort("xhigh");
    await waitFor(() => evaluate(`document.querySelector("#reasoning-mode").value === "xhigh" && !document.querySelector("#reasoning-mode").disabled`), "saved extra high");
    await pickProvider(maxProfile.id);
    await waitFor(async () => (await effortOptions()).join(",") === "default,max", "max-only provider");
    assert.equal(await selectedEffort(), "default");
    assert.match(await evaluate(`document.querySelector("#reasoning-status").textContent`), /Extra High.*Switched to Auto/);
    await pickProvider(profile.id);
    await evaluate(`document.querySelector("#model").value = "manual-model"; document.querySelector("#model").dispatchEvent(new Event("change"));`);
    await waitFor(() => evaluate(`!document.querySelector("#model").disabled && document.querySelector("#effort-choices").ariaBusy === "false" &&
      [...document.querySelector("#reasoning-mode").options].map(({value}) => value).join(",") === "default"`), "unsupported model effort");
    await evaluate(`document.querySelector("#model").value = "o3-mini"; document.querySelector("#model").dispatchEvent(new Event("change"));`);
    await send("Emulation.setDeviceMetricsOverride", { width: 420, height: 460, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => evaluate(`innerWidth === 420 && !document.querySelector("#model").disabled &&
      document.querySelector("#effort-choices").ariaBusy === "false"`), "narrow viewport and saved model");
    assert.ok(await evaluate(`document.documentElement.scrollHeight === innerHeight &&
      document.querySelector(".composer-wrap").getBoundingClientRect().bottom <= innerHeight`));

    await evaluate(`const goalPrompt = document.querySelector("#prompt");
      goalPrompt.value = "/go"; goalPrompt.setSelectionRange(3, 3);
      goalPrompt.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector("#slash-palette button").click();
      goalPrompt.value += "Keep the workbench fixture";
      document.querySelector("#composer").requestSubmit();`);
    await waitFor(() => evaluate(`document.querySelector("#alert span").textContent === "Conversation goal saved." &&
      !document.querySelector("#runtime").disabled`), "native command result");
    const chatsBeforeEdit = await evaluate(`document.querySelectorAll(".session-row").length`);
    await waitFor(() => evaluate(`Array.from(document.querySelector("#reasoning-mode").options).some(({ value }) => value === "low")`), "per-run reasoning mode");
    await evaluate(`(() => { const mode = document.querySelector("#reasoning-mode");
      mode.value = "low"; mode.dispatchEvent(new Event("change")); })()`);
    await waitFor(() => evaluate(`document.querySelector("#reasoning-mode").value === "low" && !document.querySelector("#reasoning-mode").disabled`), "saved low effort");
    await evaluate(`document.querySelector('[aria-label="Edit this message"]').click()`);
    await waitFor(() => evaluate(`Boolean(document.querySelector("#editing-message textarea[name=content]")) &&
      document.querySelector("#editing-message").closest(".message.user") ===
        document.querySelector('[aria-label="Edit this message"]').closest(".message.user") &&
      document.activeElement === document.querySelector("#editing-message textarea")`), "inline message editor");
    await evaluate(`(() => {
      const form = document.querySelector("#editing-message");
      form.querySelector('textarea[name="content"]').value = "Edited in this chat.";
      form.requestSubmit();
    })()`);
    await waitFor(() => evaluate(`!document.querySelector("#runtime").disabled &&
      !document.querySelector("#editing-message") &&
      document.querySelector(".message.user").textContent.includes("Edited in this chat.") &&
      document.querySelector(".message.assistant .assistant-response > .chat-text")?.textContent.includes("Alternative answer.")`), "edited chat response");
    assert.equal(await evaluate(`document.querySelectorAll(".session-row").length`), chatsBeforeEdit);
    assert.equal(chatRequests.at(-1).reasoning_effort, "low");
    assert.equal(await evaluate(`document.querySelector("#reasoning-mode").value`), "low");
    assert.match(await evaluate(`document.querySelector('.session-row[aria-current="true"]').textContent`), /Workbench fixture/);
    await evaluate(`document.querySelector("#prompt").value = "/fork Workbench handoff"; document.querySelector("#composer").requestSubmit();`);
    await waitFor(() => evaluate(`!document.querySelector("#runtime").disabled &&
      document.querySelector(".message.handoff")?.textContent.includes("A handoff for this fork.")`), "forked chat with handoff");
    assert.equal(await evaluate(`document.querySelectorAll(".session-row").length`), chatsBeforeEdit + 1);
    assert.match(await evaluate(`document.querySelector('.session-row[aria-current="true"]').textContent`), /Workbench handoff/);
    await openChat();
    await waitFor(async () => (await selectedEffort()) === "low", "effort restored when returning to the conversation");
    const submit = (text) => evaluate(`(() => {
      document.querySelector("#prompt").value = ${JSON.stringify(text)};
      document.querySelector("#composer").requestSubmit();
    })()`);
    for (const prompt of ["Reasoning follow-up one", "Reasoning follow-up two"]) {
      await submit(prompt);
      await waitFor(() => evaluate(`!document.querySelector("#runtime").disabled && document.querySelector("#messages").textContent.includes(${JSON.stringify(prompt)})`), prompt);
      assert.equal(chatRequests.at(-1).reasoning_effort, "low");
      assert.equal(await selectedEffort(), "low");
    }
    await selectEffort("default");
    await waitFor(() => evaluate(`document.querySelector("#reasoning-mode").value === "default" && !document.querySelector("#reasoning-mode").disabled`), "explicit Auto");
    await submit("Send with explicit Auto");
    await waitFor(() => evaluate(`!document.querySelector("#runtime").disabled && document.querySelector("#messages").textContent.includes("Send with explicit Auto")`), "Auto follow-up");
    assert.ok(!Object.hasOwn(chatRequests.at(-1), "reasoning_effort"));
    assert.equal(await selectedEffort(), "default");
  });

test("composer keeps attachments with their draft and sends a persisted image, file, and folder",
  { skip: (!executable || typeof WebSocket !== "function") && "Use Node 22+ and set PENGUIN_TEST_BROWSER to a Chromium executable", timeout: 40_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-composer-"));
    const home = join(root, "home");
    const workspace = join(root, "project");
    const folder = join(root, "sources");
    const picture = join(root, "photo.png");
    const file = join(workspace, "note.txt");
    const extra = join(root, "remove.zip");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO5sAAAAASUVORK5CYII=";
    await Promise.all([mkdir(home), mkdir(workspace).then(() => writeFile(file, "A document.")), mkdir(folder),
      writeFile(picture, Buffer.from(png, "base64")), writeFile(extra, "Archive fixture.")]);
    const oldHome = process.env.PENGUIN_HOME;
    process.env.PENGUIN_HOME = home;
    t.after(async () => {
      if (oldHome === undefined) delete process.env.PENGUIN_HOME;
      else process.env.PENGUIN_HOME = oldHome;
      await rm(root, { force: true, recursive: true, maxRetries: 5 });
    });

    const finish = Promise.withResolvers();
    const chatRequests = [];
    const provider = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      chatRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
      await finish.promise;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ model: "vision-fixture", context_window: 8192, usage: { prompt_tokens: 1024 },
        choices: [{ message: { content: "Got the attachments." } }] }));
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => {
      finish.resolve();
      return new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); });
    });
    const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
    await writeFile(join(home, "penguin.json"), JSON.stringify({
      model: { provider: "openai-compatible", name: "vision-fixture", baseUrl },
      permissions: { mode: "plan" },
    }));
    const first = await createSession({ workspace, penguinHome: home, model: "vision-fixture", title: "First chat" });
    const other = await createSession({ workspace, penguinHome: home, model: "vision-fixture", title: "Other chat" });
    await appendSessionEvent(other, { type: "user", role: "user", content: "Remember the deployment checklist." });
    const presetWrites = [];
    const { url, server } = await startDesktop({ cwd: workspace, preferences: {
      get: () => ({ defaults: { permissionPreset: presetWrites.at(-1)?.preset } }),
      save: async update => { if (update.kind === "permissionPreset") presetWrites.push(update); },
      key: async () => undefined,
      keyStorage: () => false, mcpAuthToken: async () => undefined,
    } });
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.pickerCalls = [];
      window.penguinDesktop = { chooseSources(kind, multiple, defaultPath) {
        window.pickerCalls.push([kind, multiple, defaultPath]);
        return Promise.resolve(kind === "folder" ? ${JSON.stringify([folder])} : ${JSON.stringify([picture, file, extra, picture])});
      } };
    ` });
    const get = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
    const click = (selector) => evaluate(`${get(selector)}.click()`);
    const open = async (title) => {
      const item = `[...document.querySelectorAll("button.session")].find((item) => item.querySelector("span").textContent === ${JSON.stringify(title)})`;
      await waitFor(() => evaluate(`${item}?.disabled === false`), `sidebar row for ${title}`);
      await evaluate(`${item}.click()`);
      await waitFor(() => evaluate(`document.querySelector("#breadcrumb").textContent === ${JSON.stringify(title)}`), title);
    };
    const pending = () => evaluate(`[...document.querySelectorAll("#pending-attachments .attachment-name")].map((item) => item.textContent)`);
    const idle = () => evaluate(`${get("#runtime")}?.disabled === false`);
    const ready = () => evaluate(`${get("#attach")}?.disabled === false`);

    await send("Page.navigate", { url });
    await waitFor(ready, "desktop file picker");
    assert.equal(await evaluate(`${get("#pending-attachments")}.hidden`), true);
    assert.deepEqual(await pending(), []);
    assert.deepEqual(await evaluate(`[...${get("#model-picker")}.querySelectorAll("select")].map((item) => item.id)`),
      ["runtime", "codex-model", "codex-effort", "antigravity-model", "antigravity-effort",
        "opencode-model", "opencode-effort", "claude-model", "claude-effort", "provider", "model", "reasoning-mode"]);
    // No configured profile means no pseudo-provider entry (the old DeepSeek leak).
    assert.deepEqual(await evaluate(`[...${get("#provider")}.options].map(({ textContent, disabled }) => [textContent, disabled])`),
      [["No provider configured", true]]);
    assert.doesNotMatch(await evaluate(`${get("#model-picker")}.textContent`), /usage|context tokens/i);
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Read Only");
    assert.equal(await evaluate(`${get("#reasoning-mode")}.disabled`), true);
    assert.equal(await evaluate(`${get("#send-hint")}.textContent`), "Enter to send · / for commands");

    await open("First chat");
    // Runtime selection remains available on an idle saved chat.
    assert.equal(await evaluate(`${get("#runtime")}.disabled`), false);
    await click("#model-picker summary");
    assert.deepEqual(await evaluate(`[...document.querySelectorAll("#runtime-tabs [data-runtime]")].map((item) => item.dataset.runtime)`),
      ["penguin", "codex", "antigravity", "opencode", "claude"]);
    await click("#model-picker summary");
    const mention = async (value, label) => {
      await evaluate(`(() => {
        const input = ${get("#prompt")};
        input.value = ${JSON.stringify(value)};
        input.setSelectionRange(input.value.length, input.value.length);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await waitFor(() => evaluate(`${get("#mention-palette [aria-selected=true]")}?.textContent.includes(${JSON.stringify(label)})`), label);
      await evaluate(`${get("#prompt")}.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`);
    };
    await mention("@note", "Filenote.txt");
    await waitFor(async () => (await pending()).includes("note.txt"), "file mention attached");
    await click('#pending-attachments button[aria-label="Remove note.txt"]');
    await mention("@Other", "Chat excerptOther chat");
    await waitFor(() => evaluate(`document.querySelector("#dialog-title").textContent.includes("Reference from Other chat")`), "reference picker");
    assert.ok(await evaluate(`document.querySelector(".excerpt-choice input:checked") !== null`));
    await click("#confirm");
    await waitFor(() => evaluate(`${get("#prompt")}.value.includes("Remember the deployment checklist.")`), "editable conversation excerpt");
    await evaluate(`${get("#prompt")}.value = ""; ${get("#prompt")}.dispatchEvent(new Event("input", { bubbles: true }));`);
    await click("#attach");
    await waitFor(() => evaluate(`${get("#pending-attachments img")}?.naturalWidth === 1`), "a decoded PNG thumbnail");
    assert.deepEqual(await pending(), ["photo.png", "note.txt", "remove.zip"]);
    await click("#attachment-menu summary");
    await click("#attach-folder");
    await waitFor(async () => (await pending()).includes("sources"), "folder attachment");
    assert.deepEqual(await evaluate("window.pickerCalls"),
      [["file", true, workspace], ["folder", true, workspace]]);
    await click('#pending-attachments button[aria-label="Remove remove.zip"]');
    assert.deepEqual(await pending(), ["photo.png", "note.txt", "sources"]);
    await open("Other chat");
    assert.deepEqual(await pending(), []);
    await open("First chat");
    assert.deepEqual(await pending(), ["photo.png", "note.txt", "sources"]);

    await send("Emulation.setDeviceMetricsOverride", { width: 420, height: 650, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => evaluate("innerWidth === 420"), "narrow composer");
    assert.equal(await evaluate(`document.querySelector("#composer").scrollWidth <= document.querySelector("#composer").clientWidth`), true);
    await rename(file, file + ".missing");
    await click("#send");
    await waitFor(() => evaluate(`document.querySelector("#alert span").textContent.includes("no longer exists")`), "failed submission");
    await waitFor(idle, "composer ready after failure");
    // Errors live in the alert/status area; the composer hint is not repurposed.
    assert.equal(await evaluate(`${get("#send-hint")}.textContent`), "Enter to send · / for commands");
    assert.deepEqual(await pending(), ["photo.png", "note.txt", "sources"]);
    assert.equal(chatRequests.length, 0);
    await rename(file + ".missing", file);
    await click("#send");
    await waitFor(() => chatRequests.length === 1, "provider request");
    assert.deepEqual(await pending(), []);
    assert.equal(await evaluate(`${get("#pending-attachments")}.hidden`), true);
    assert.equal(await evaluate(`!!${get(".message.user .attachment-chip")}`), true);
    const input = chatRequests[0];
    assert.deepEqual(input.messages.at(-1), { role: "user", content: [
      { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
    ] });
    assert.ok(input.tools.some(({ function: tool }) => tool.name === "sourceRead"));
    assert.ok(input.tools.every(({ function: tool }) => tool.name !== "writeFile"));
    assert.match(input.messages[0].content, /note\.txt/);
    assert.match(input.messages[0].content, /sources/);
    // A run no longer locks the rest of the app: settings stay usable and the
    // running chat stays reachable from another view.
    assert.equal(await evaluate(`${get("#add-provider")}.disabled`), false);
    assert.equal(await evaluate(`${get("#runtime")}.disabled`), true);
    // Configuration writes apply to the next run and are accepted mid-run.
    await evaluate(`window.__preferenceStatus = "pending";
      fetch("/api/preferences", { method: "PUT",
        headers: { "X-Penguin-Token": sessionStorage.getItem("penguin-token"), "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "appearance", theme: "light", accent: "green", systemColor: "penguin", palette: {} }) })
        .then((response) => { window.__preferenceStatus = response.status; });`);
    await waitFor(() => evaluate(`window.__preferenceStatus !== "pending"`), "mid-run preference write");
    assert.equal(await evaluate(`window.__preferenceStatus`), 200);
    await evaluate(`document.querySelector('#sidebar [data-view="integrations"]').click();
      document.querySelector('#integration-hub [data-view="mcp"]').click()`);
    assert.ok(await evaluate(`!document.querySelector("#mcp").hidden`));
        await evaluate(`document.querySelector(".session-row.running .session").click()`);
    await waitFor(() => evaluate(`!document.querySelector("#chat").hidden`), "return to the running chat");

    finish.resolve();
    await waitFor(idle, "finished attachment send");
    const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
    const full = new Intl.NumberFormat();
    await waitFor(() => evaluate(`${get("#context-label")}.textContent.startsWith("13%")`), "reported context usage");
    assert.equal(await evaluate(`${get("#context-label")}.textContent`),
      `13% · ${compact.format(1024)} / ${compact.format(8192)}`);
    assert.equal(await evaluate(`${get("#context-label")}.title`),
      `13% · ${full.format(1024)} / ${full.format(8192)}`);
    assert.ok((await evaluate(`${get("#context-indicator")}.title`)).includes(`${full.format(1024)} / ${full.format(8192)}`));
    assert.ok(await evaluate(`Boolean(${get(".compose-meta #context-indicator")}) &&
      !${get(".composer-controls #context-indicator")}`), "context indicator sits in the compose meta row");
    assert.equal(await evaluate(`${get("#context-projection")}.textContent`), "");
    await evaluate(`(() => {
      const input = ${get("#prompt")};
      input.value = "abc";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    assert.equal(await evaluate(`${get("#context-projection")}.textContent`), "");
    await evaluate(`(() => {
      const input = ${get("#prompt")};
      input.value = "a".repeat(400);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(() => evaluate(`${get("#context-projection")}.textContent === " → ~14%"`), "projected context percentage");
    await evaluate(`(() => {
      const input = ${get("#prompt")};
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    assert.match(await evaluate(`${get("#run-timing")}.textContent`), /\d/);
    await click("#context-indicator");
    assert.equal(await evaluate(`document.querySelector("#dialog-title").textContent`), "Context usage");
    assert.match(await evaluate(`document.querySelector("#dialog-body").textContent`), /8[.,]192/);
    await evaluate(`[...document.querySelectorAll("#dialog-body button")].find((item) => item.textContent === "View chat usage").click()`);
    assert.equal(await evaluate(`document.querySelector("#dialog-title").textContent`), "Chat usage");
    await evaluate(`document.querySelector("#confirm").click()`);
    const session = await (await fetch(new URL(`/api/sessions/${first.id}`, url), {
      headers: { "X-Penguin-Token": new URL(url).hash.slice(1) },
    })).json();
    assert.deepEqual(session.attachments, []);
    assert.deepEqual(session.timeline.find(({ role }) => role === "user").attachments.map(({ name }) => name), ["photo.png", "note.txt", "sources"]);
    await send("Page.reload");
    await waitFor(ready, "reloaded composer");
    await open("First chat");
    await waitFor(() => evaluate(`${get(".message.user img")}?.naturalWidth === 1`), "reloaded message thumbnail");
    assert.deepEqual(await pending(), []);
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Read Only");
    assert.deepEqual(await evaluate(`[...document.querySelectorAll("#permission-mode button[data-permission]")].map((item) => item.textContent)`),
      ["Read Only", "Workspace Write", "Full Access", "Custom"]);
    // Full Access is a sandbox removal and needs a second, explicit decision.
    await click('[data-permission="full-access"]');
    assert.equal(await evaluate(`document.querySelector("#dialog-title").textContent`), "Enable Full Access?");
    assert.match(await evaluate(`${get("#dialog-body")}.textContent`), /core safety guards remain active/);
    await evaluate(`document.querySelector("#cancel").click()`);
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Read Only");
    await click("#permission-picker summary");
    await click('[data-permission="workspace-write"]');
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Workspace Write");
    await evaluate(`${get("#prompt")}.value = "Continue with the existing attachments.";
      ${get("#composer")}.requestSubmit();`);
    await waitFor(() => chatRequests.length === 2, "chat permission override");
    assert.ok(chatRequests[1].tools.some(({ function: tool }) => tool.name === "writeFile"));
    assert.deepEqual(chatRequests[1].messages.find(({ role }) => role === "user").content, input.messages.at(-1).content);
    await waitFor(idle, "finished follow-up");
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Workspace Write");
    await send("Page.reload");
    await waitFor(ready, "reloaded permissions");
    await open("First chat");
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Workspace Write");
    await click(".brand #new");
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Read Only");
    await click("#permission-picker summary");
    await click(".permission-configure");
    const preset = get("#default-permission-preset");
    await waitFor(() => evaluate(`${preset}.offsetHeight && !${preset}.disabled`), "Security default");
    assert.equal(await evaluate(`${preset}.value`), "read-only");
    const chooseFull = async () => {
      await evaluate(`${preset}.value = "full-access"; ${preset}.dispatchEvent(new Event("change"))`);
      assert.equal(await evaluate(`${get("#dialog[open] #dialog-title")}.textContent`), "Enable Full Access by default?");
    };
    const dismissed = () => waitFor(() => evaluate(`!${get("#dialog")}.open && ${preset}.value === "read-only"`), "restored default");
    await chooseFull();
    await click("#cancel");
    await dismissed();
    await chooseFull();
    for (const type of ["keyDown", "keyUp"])
      await send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await dismissed();
    await chooseFull();
    for (const type of ["mousePressed", "mouseReleased"])
      await send("Input.dispatchMouseEvent", { type, x: 2, y: 2, button: "left", clickCount: 1 });
    await dismissed();
    assert.deepEqual(presetWrites, []);
    await chooseFull();
    await click("#confirm");
    await waitFor(() => evaluate(`!${get("#dialog")}.open && ${preset}.value === "full-access"`), "saved default");
    assert.deepEqual(presetWrites, [{ kind: "permissionPreset", preset: "full-access", confirmFullAccess: true }]);
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Full Access");
    await click(".brand #new");
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Full Access");
    assert.equal(await evaluate(`${get(".permission-note")}.textContent`),
      "No OS sandbox or routine approval prompts. Sensitive path denials, env scrubbing, dangerous-command blocks, and browser confirmations for sensitive actions stay active.");
    await open("First chat");
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Workspace Write");
    await click("#chat-actions summary");
    await click("#usage-open");
    assert.equal(await evaluate(`document.querySelector("#dialog-title").textContent`), "Chat usage");
  });

test("runtime descriptors drive the picker, capability switches and interactive turn cards",
  { skip: (!executable || typeof WebSocket !== "function") && "Set PENGUIN_TEST_BROWSER to Chromium", timeout: 35_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-integration-"));
    const workspace = join(root, "project");
    const home = join(root, "state");
    await Promise.all([mkdir(workspace), mkdir(home)]);
    await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, skills: [
      { id: "fixture-guide", name: "Fixture guide", description: "Test skill", instructions: "Review changes." },
    ] }));
    const previous = process.env.PENGUIN_HOME;
    process.env.PENGUIN_HOME = home;
    t.after(async () => {
      if (previous === undefined) delete process.env.PENGUIN_HOME;
      else process.env.PENGUIN_HOME = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const { url, server } = await startDesktop({ cwd: workspace });
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    // Keep the real descriptors and activation store. Substitute only vendor availability and turn traffic.
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `
      const original = window.fetch;
      window.decisions = [];
      window.fetch = async (path, options) => {
        if (path === "/api/runtimes") {
          const data = await (await original(path, options)).json();
          Object.assign(data.descriptors.find(d => d.id === "codex"), { installed: true, label: "Fixture CLI" });
          for (const descriptor of data.descriptors) descriptor.installed = true;
          return Response.json(data);
        }
        if (path.startsWith("/api/runtimes/antigravity/models?")) {
          window.catalogPath = path;
          if (window.signedOut) return Response.json({ error: "Authentication required" }, { status: 401 });
          return Response.json({ models: [
            { id: "first", name: "First model", defaultModel: true, efforts: ["high"] },
            { id: "second", name: "Second model", efforts: [] },
          ] });
        }
        if (path.startsWith("/api/runtimes/opencode/models?") || path.startsWith("/api/runtimes/claude/models?")) {
          if (window.signedOut) return Response.json({ error: "Authentication required" }, { status: 401 });
          return Response.json({ models: [
            { id: "default", name: "Default", defaultModel: true, efforts: [] },
            { id: path.includes("opencode") ? "opencode/deepseek-v3" : "sonnet", name: "Second", efforts: ["low", "high"] },
          ] });
        }
        if (path.startsWith("/api/runtimes/codex/models?")) {
          return Response.json({ models: [{ id: "fixture", name: "Fixture model", defaultModel: true, efforts: ["high"] }] });
        }
        if (path === "/api/run") {
          window.submission = JSON.parse(options.body);
          return new Response(new ReadableStream({ start(controller) {
            window.emit = (type, data) => controller.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
            window.finish = () => controller.close();
            emit("started", { id: "test" });
            emit("steer_ready", {});
          } }));
        }
        if (path === "/api/steer") return Response.json({ steered: true, delivery: "immediate" });
        if (path === "/api/approval") {
          const decision = JSON.parse(options.body);
          decisions.push(decision);
          emit("approval_closed", { id: decision.id, allow: decision.allow });
          return Response.json({ decided: true });
        }
        return original(path, options);
      };
    ` });
    const get = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
    const click = (selector) => evaluate(`${get(selector)}.click()`);
    const visible = (selector) => waitFor(() => evaluate(`Boolean(${get(selector)}?.offsetHeight)`), selector);
    await send("Page.navigate", { url });
    await waitFor(() => evaluate('document.querySelector("#new")?.disabled === false'), "bootstrap");
    await click('[data-view="skills"]');
    const skill = '#skills [data-skill="fixture-guide"]';
    await visible(skill + ' [aria-checked="true"]');
    assert.equal(await evaluate('document.querySelectorAll("#skills .capability-panel, #skills [data-skill=fixture-guide]").length'), 1);
    assert.match(await evaluate('document.querySelector("#skills [data-source=config]").innerText'), /penguin.json[\s\S]*All projects/);
    await click(skill + ' .skill-main');
    await visible(".skill-instructions");
    assert.equal(await evaluate('document.querySelector(".skill-instructions").textContent'), "Review changes.");
    await click("#confirm");
    for (const enabled of [false, true]) {
      await click(skill + ' [role="switch"]');
      await visible(skill + ` [aria-checked="${enabled}"]`);
    }
    for (const view of ["mcp", "hooks", "plugins"]) {
      await click(`[data-view="${view}"]`);
      await visible(`#${view} .capability-panel [data-runtime="penguin"]`);
    }
    await click("#back-to-chat");
    await click("#model-picker > summary");
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll("#runtime-tabs use"), n => n.getAttribute("href"))`),
      ["#i-penguin", "#i-codex", "#i-antigravity", "#i-opencode", "#i-claude"]);
    for (const [runtime, model, logo, gate] of [
      ["opencode", "opencode/deepseek-v3", "#i-brand-deepseek", /OpenCode asks Penguin before each tool/],
      ["claude", "sonnet", "#i-claude", /can_use_tool/],
    ]) {
      await click(`#runtime-tabs [data-runtime=${runtime}]`);
      const row = `#model-choices [data-model="${model}"]`;
      await visible(row);
      assert.equal(await evaluate(`${get(row + " use")}.getAttribute("href")`), logo);
      await click(row);
      assert.equal(await evaluate(`${get("#runtime-logo")}.getAttribute("href")`), logo);
      assert.match(await evaluate(`${get(".permission-note")}.textContent`), gate);
      assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#effort-choices button"), b => b.textContent)'), ["Auto", "Low", "High"]);
      await click('#effort-choices [data-effort="high"]');
      assert.equal(await evaluate(`${get("#" + runtime + "-effort")}.value`), "high");
      assert.ok(await evaluate("!window.submission"));
    }
    await click("#runtime-tabs [data-runtime=antigravity]");
    assert.equal(await evaluate('document.querySelector("#runtime-logo").getAttribute("href")'), "#i-antigravity");
    assert.doesNotMatch(await evaluate('document.querySelector("#send-hint").textContent'), /commands|guide/);
    await visible('#model-choices [data-model="second"]');
    assert.ok(await evaluate('!window.submission && !catalogPath.includes("session=")'));
    await visible('#effort-choices [data-effort="high"]');
    await click('#model-choices [data-model="second"]');
    assert.equal(await evaluate('document.querySelector("#effort-choices").innerText.trim()'), "No reasoning options.");
    assert.ok(await evaluate('!document.querySelector("#antigravity-effort").disabled'));
    await evaluate("window.signedOut = true");
    await click("#runtime-tabs [data-runtime=penguin]");
    await click("#runtime-tabs [data-runtime=antigravity]");
    await waitFor(() => evaluate('document.querySelector("#model-choices").innerText.includes("agy acp --login")'), "login guidance");
    for (const runtime of ["opencode", "claude"]) {
      await click(`#runtime-tabs [data-runtime=${runtime}]`);
      await waitFor(() => evaluate(`${get("#model-choices")}.innerText.includes("${runtime} auth login")`), runtime + " login");
    }
    await click("#runtime-tabs [data-runtime=codex]");
    await waitFor(() => evaluate('document.querySelector("#model-label").textContent === "Fixture model"'), "vendor model");
    assert.equal(await evaluate('document.querySelector("#runtime-logo").getAttribute("href")'), "#i-codex");
    assert.equal(await evaluate('document.querySelector("#provider-label").textContent'), "Fixture CLI");
    assert.equal(await evaluate('document.querySelector("#model-picker").open'), true);
    await click('#effort-choices [data-effort="high"]');
    await evaluate('document.querySelector("#prompt").value = "Work"; document.querySelector("#composer").requestSubmit()');
    await waitFor(() => evaluate('document.querySelector("#send-hint").textContent.includes("guide this turn")'), "steering");
    assert.equal(await evaluate("submission.runtimeSelection.effort"), "high");
    await evaluate('document.querySelector("#prompt").value = "Adjust"; document.querySelector("#composer").requestSubmit()');
    await waitFor(() => evaluate('document.querySelector("#alert").textContent.includes("Sent to the running turn")'), "Codex guidance");
    assert.ok(await evaluate('document.querySelector("#guidance").hidden'));
    await evaluate(`emit("runtime_activity", { name: "commandExecution", status: "completed", output: "fixture output" })`);
    await visible(".tool-status");
    await click(".tool-status summary");
    await visible(".tool-result");
    const ask = async (kind, args, canRemember) => {
      await evaluate(`emit("approval", ${JSON.stringify({ id: kind, kind, tool: "Fixture question", args, canRemember })})`);
      await visible(`#approval [data-kind="${kind}"]`);
    };
    const decide = async (number, selector = "#approval .primary") => {
      await click(selector);
      await waitFor(() => evaluate(`decisions.length === ${number} && !document.querySelector("#approval form")`), "approval response");
    };
    await ask("input", { questions: [
      { id: "target", question: "Target?", options: [{ label: "Local", description: "This computer" }] },
      { id: "private", question: "Private?", isSecret: true },
    ] });
    await click("#approval .primary");
    assert.equal(await evaluate("decisions.length"), 0);
    await evaluate(`document.querySelector("#approval input[type=radio]").click();
      document.querySelector("#approval input[type=password]").value = "private fixture"`);
    await decide(1);
    assert.deepEqual(await evaluate("decisions[0].answers"), { target: ["Local"], private: ["private fixture"] });
    assert.equal(await evaluate('document.body.textContent.includes("private fixture")'), false);
    await ask("elicitation", { mode: "form", requestedSchema: { type: "object", required: ["count"], properties: {
      count: { type: "integer", minimum: 1 }, publish: { type: "boolean" }, color: { type: "string", enum: ["ice"] },
    } } });
    await evaluate(`document.querySelector("#approval input").value = "3";
      document.querySelectorAll("#approval select")[0].selectedIndex = 2;
      document.querySelectorAll("#approval select")[1].selectedIndex = 1`);
    await decide(2);
    assert.deepEqual(await evaluate("decisions[1].content"), { count: 3, publish: false, color: "ice" });
    await ask("elicitation", { mode: "url", url: "https://example.org/confirm" });
    assert.equal(await evaluate('document.querySelector("#approval code").textContent'), "https://example.org/confirm");
    await decide(3);
    await ask("permission", { kind: "edit" });
    await decide(4);
    assert.equal(await evaluate("decisions[3].remember"), true);
    await ask("elicitation", { mode: "url", url: "javascript:alert(1)" });
    assert.equal(await evaluate('document.querySelector("#approval .primary")'), null);
    await click("#approval button");
    await waitFor(() => evaluate("decisions[4]?.allow === false"), "unsafe URL declined");
    const allowRun = '#approval [data-action="allow-run"]';
    await ask("approval", {});
    assert.equal(await evaluate(get(allowRun)), null);
    await decide(6);
    assert.equal(await evaluate("decisions[5].remember"), false);
    await ask("approval", {}, true);
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll("#approval .row-actions button"),
      b => [b.textContent, b.classList.contains("primary")])`), [
      ["Deny", false], ["Allow for this run", false], ["Allow once", true],
    ]);
    assert.equal(await evaluate(`${get(allowRun)}.textContent`), "Allow for this run");
    await decide(7, allowRun);
    assert.deepEqual(await evaluate("decisions[6]"), { id: "approval", runId: "test", allow: true, remember: true });
    await ask("approval", {}, true);
    await decide(8);
    assert.deepEqual(await evaluate("decisions[7]"), { id: "approval", runId: "test", allow: true, remember: false });
    await evaluate(`emit("message", { role: "assistant", content: "Partial…[response truncated to fit the session event limit]", runtimeInterrupted: true });
      emit("finished", { stopped: true, code: 1 }); finish()`);
    await visible('.turn-notice[data-state="truncated"]');
    await visible('.turn-notice[data-state="interrupted"]');
    assert.equal(await evaluate('document.querySelector(".message.assistant use").getAttribute("href")'), "#i-codex");
    assert.equal(await evaluate('document.querySelector("#run-status").textContent'), "Cancelled");
  });

test("one saved chat hands off from legacy Codex to Penguin to Antigravity and rolls back a failed switch",
  { skip: (!executable || typeof WebSocket !== "function") && "Set PENGUIN_TEST_BROWSER to Chromium", timeout: 35_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-switch-"));
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    const previous = { PATH: process.env.PATH, PENGUIN_HOME: process.env.PENGUIN_HOME };
    t.after(async () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { force: true, recursive: true, maxRetries: 5 });
    });
    await Promise.all([mkdir(home), mkdir(workspace)]);
    const peer = fileURLToPath(new URL("../runtime/peer.mjs", import.meta.url));
    for (const command of ["codex", "agy"]) {
      await writeFile(join(root, command), `#!/bin/sh\nexec "${process.execPath}" "${peer}" "$@"\n`, { mode: 0o700 });
    }
    process.env.PATH = root + ":" + previous.PATH;
    process.env.PENGUIN_HOME = home;
    const calls = [];
    const provider = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      calls.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Decision: keep the original title." } }] }));
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => { provider.closeAllConnections(); provider.close(); });
    await writeFile(join(home, "penguin.json"), JSON.stringify({ model: { name: "fixture",
      provider: "openai-compatible", baseUrl: `http://127.0.0.1:${provider.address().port}/v1` } }));
    const saved = await createSession({ workspace, penguinHome: home, model: "codex", title: "Shared window" });
    await appendSessionEvent(saved, { type: "meta", runtimeLink: { runtime: "codex", threadId: "legacy" },
      chatSettings: { permissionPreset: "read-only", runtimeSelection: { model: "old", effort: "high" } } });
    await appendSessionEvent(saved, { type: "user", role: "user", content: "Review the release." });
    await appendSessionEvent(saved, { type: "assistant", role: "assistant", content: "TODO: run checks.", reasoning: "hidden thinking" });
    await appendSessionEvent(saved, { type: "tool", role: "tool", content: "Build successful." });
    assert.equal(runtimeLink(saved.events).startEventIndex, 0);
    const { url, server } = await startDesktop({ cwd: workspace });
    t.after(() => { server.closeAllConnections(); server.close(); });
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    const click = (selector) => evaluate(`document.querySelector('${selector}').click()`);
    const ready = () => evaluate('document.querySelector("#runtime")?.disabled === false');
    const switchTo = async (id) => {
      await waitFor(ready, "idle");
      if (!await evaluate('document.querySelector("#model-picker").open')) await click("#model-picker > summary");
      await click(`#runtime-tabs [data-runtime="${id}"]`);
      await waitFor(() => evaluate('!document.querySelector("#send").disabled || !document.querySelector("#prompt").value'), "model readiness");
      assert.equal(await evaluate('document.querySelector("#dialog").open'), false);
    };
    const run = async (prompt) => {
      await evaluate(`document.querySelector("#prompt").value = ${JSON.stringify(prompt)};
        document.querySelector("#composer").requestSubmit()`);
      await waitFor(ready, "turn completion");
    };
    await send("Page.navigate", { url });
    await waitFor(() => evaluate('!!document.querySelector(".session")'), "saved chat");
    await click(".session");
    await waitFor(() => evaluate('document.querySelector("#runtime").value === "codex"'), "legacy link");
    await evaluate(`window.q = s => document.querySelector(s);
      q("#prompt").value = "Draft";
      window.requests = []; window.submissions = []; window.liveDividers = [];
      const original = window.fetch;
      window.fetch = (path, opts) => {
        requests.push(path);
        if (path === "/api/run") submissions.push(JSON.parse(opts.body));
        if (path === "/api/sessions/${saved.id}" && submissions.length)
          liveDividers.push(document.querySelectorAll(".runtime-divider + .chat-turn").length);
        if (window.stale && path.startsWith("/api/runtimes/codex/models?"))
          return Response.json({ models: [{ id: "gone", name: "Gone", defaultModel: true, efforts: [] }] });
        return original(path, opts);
      }; void 0`);
    await switchTo("penguin");
    assert.equal(await evaluate('document.querySelector("#runtime").value'), "penguin");
    assert.equal(await evaluate('document.querySelector("#prompt").value'), "Draft");
    assert.equal(await evaluate('document.querySelector("#permission-label").textContent'), "Read Only");
    assert.match(await evaluate('q("#handoff-hint").innerText'), /Penguin/);
    assert.ok(await evaluate('!requests.some(p=>p.endsWith("/runtime")) && !submissions.length'));
    assert.equal(await evaluate('const n=requests.length; q("#runtime-tabs [data-runtime=codex]").click(); requests.length-n'), 0);
    assert.ok(await evaluate('q("#handoff-hint").hidden'));
    await switchTo("penguin");
    await run("Native follow-up");
    assert.equal(await evaluate("liveDividers.at(-1)"), 1);
    assert.equal(calls.length, 1);
    assert.match(JSON.stringify(calls[0].messages), /Build successful/);
    assert.doesNotMatch(JSON.stringify(calls[0].messages), /hidden thinking|tool_call_id|"role":"tool"/);
    await switchTo("antigravity");
    assert.equal(await evaluate('document.querySelector("#runtime").value'), "antigravity");
    await run("Answer in the same turn");
    assert.equal(await evaluate("liveDividers.at(-1)"), 2);
    const handoff = JSON.parse((await readFile(join(workspace, "handoffs.jsonl"), "utf8")).trim());
    assert.equal(handoff.acp, true);
    assert.equal(handoff.input.length, 3);
    assert.match(handoff.input[1].text, /^User preferences from Code Penguin settings\.[\s\S]*Autonomy 50\/100/);
    // The hints for Penguin's shell and secrets follow where the sandbox is available.
    assert.equal(handoff.input[2].type, "text");
    assert.ok(handoff.input[2].text.startsWith(ORCHESTRATOR_HINT));
    assert.match(handoff.input[0].text, /keep the original title/);
    assert.match(handoff.input[0].text, /--- User message ---[\s\S]*Answer in the same turn/);
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".message.assistant header use"), node => node.getAttribute("href"))'),
      ["#i-codex", "#i-penguin", "#i-antigravity"]);
    assert.equal(await evaluate('document.querySelectorAll(".runtime-divider").length'), 2);
    assert.equal(await evaluate('document.querySelectorAll(".session").length'), 1);
    assert.equal(await evaluate('document.querySelector("#breadcrumb").textContent'), "Shared window");
    await evaluate('window.stale=true');
    await switchTo("codex");
    await waitFor(() => evaluate('!!q("[data-model=gone]")'), "stale catalog");
    const before = await loadSession({ penguinHome: home, id: saved.id });
    await evaluate('q("[data-permission=full-access]").click()');
    await evaluate('q("#prompt").value="Keep this draft";q("#composer").requestSubmit()');
    await waitFor(() => evaluate('q("#dialog").open'), "handoff confirmation");
    assert.equal(await evaluate("submissions.length"), 2);
    await click("#confirm");
    await waitFor(() => evaluate('submissions.length===3 && !q("#runtime").disabled'), "rollback");
    assert.ok(await evaluate('submissions[2].confirmFullAccess && submissions[2].permissionPreset==="full-access" && submissions[2].runtimeSelection.model==="gone"'));
    assert.equal(await evaluate('q("#runtime").value'), "antigravity");
    assert.equal(await evaluate('q("#prompt").value'), "Keep this draft");
    assert.match(await evaluate('q("#alert").textContent'), /advertises/);
    assert.ok(await evaluate('!requests.some(p=>p.endsWith("/runtime"))'));
    assert.equal(await evaluate('q("#permission-picker").dataset.mode'), "read-only");
    const reloaded = await loadSession({ penguinHome: home, id: saved.id });
    assert.deepEqual(reloaded.events, before.events);
    assert.deepEqual(runtimeSegments(reloaded.events).map(({ runtime }) => runtime), ["codex", "penguin", "antigravity"]);
    assert.equal(runtimeLink(reloaded.events).runtime, "antigravity");
  });

test("right workbench previews files and both Git columns and keeps native browser bounds below overlays",
  { skip: (!executable || typeof WebSocket !== "function") && "Use Node 22+ and set PENGUIN_TEST_BROWSER to a Chromium executable", timeout: 35_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-right-panel-"));
    const workspace = join(root, "project");
    const previous = process.env.PENGUIN_HOME;
    process.env.PENGUIN_HOME = join(root, "home");
    t.after(async () => {
      if (previous === undefined) delete process.env.PENGUIN_HOME;
      else process.env.PENGUIN_HOME = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    await mkdir(process.env.PENGUIN_HOME);
    await mkdir(join(workspace, "src"), { recursive: true });
    const file = join(workspace, "src", "hello & world.ts");
    const git = (...args) => execFileSync("git", args, { cwd: workspace,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "-q");
    await writeFile(file, "const staged = true;\n");
    git("add", ".");
    await writeFile(file, 'const changed = "<img>";\n');
    await writeFile(join(workspace, "binary"), Buffer.from([0]));
    const { url, server } = await startDesktop({ cwd: workspace });
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.q = selector => document.querySelector(selector);
      window.calls = [];
      window.snapshot = { visible: false, url: "", title: "", loading: false, canGoBack: false, canGoForward: false, error: null };
      window.penguinDesktop = { browser: {
        onState(callback) { window.emitState = callback; return () => {}; },
        async show(box) { calls.push(["show", box, Object.getPrototypeOf(box) === Object.prototype]); snapshot.visible = true; return snapshot; },
        async hide() { calls.push(["hide"]); snapshot.visible = false; return snapshot; },
        async setBounds(box) { calls.push(["bounds", box, Object.getPrototypeOf(box) === Object.prototype]); },
        async getState() { calls.push(["getState"]); return snapshot; },
        async navigate(url) {
          calls.push(["navigate", url]);
          if (url.startsWith("file:")) throw Error("Error invoking remote method: Error: Blocked address");
          snapshot.url = "http://" + url + "/";
          return snapshot;
        },
        async back() { calls.push(["back"]); },
        async forward() { calls.push(["forward"]); },
        async reload() { calls.push(["reload"]); }
      }};
    ` });
    await send("Page.navigate", { url });
    const until = (expression) => waitFor(() => evaluate(expression), expression);
    const click = (selector) => evaluate(`q('${selector}').click()`);
    await until(`window.q && q('#new')?.disabled === false`);
    await click("#activity-toggle");
    await click("#tab-files");
    await until(`q('#panel-files [title="src"]')`);
    assert.ok(await evaluate(`q('main').getBoundingClientRect().right === q('#workbench').getBoundingClientRect().left`));
    await click('#panel-files [title="src"]');
    await until(`q('.wb-children button')`);
    await click(".wb-children button");
    await until(`q('.wb-code .hljs-keyword')`);
    assert.equal(await evaluate(`q('.wb-code code').textContent`), await readFile(file, "utf8"));
    assert.ok(await evaluate(`!q('.wb-code img') && !q('.wb-code').isContentEditable`));
    await evaluate(`
      const originalFetch = window.fetch;
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        if (String(args[0]).includes("/api/workspace/file")) {
          window.fetch = originalFetch;
          await new Promise(resolve => window.resumePreview = resolve);
        }
        return response;
      };
    `);
    await click(".wb-children button");
    await until("!!window.resumePreview");
    await click('#panel-files [title="binary"]');
    await until(`q('#panel-files .wb-error')?.textContent.includes('Binary')`);
    await evaluate("resumePreview()");
    await click("#workbench-toggle");
    await until(`document.querySelectorAll('#panel-diffs .wb-row').length === 3`);
    await click('[data-status="A"]');
    await until(`q('.wb-patch .wb-plus')?.textContent.includes("const staged")`);
    await click('[data-status="M"]');
    await until(`q('.wb-patch .wb-plus')?.textContent.includes("const changed")`);
    assert.ok(await evaluate(`q('.wb-patch .wb-minus').textContent.includes('const staged')`));
    await click('[data-status="?"]');
    await until(`q('#panel-diffs .wb-meta')?.textContent.includes('Binary')`);
    await evaluate(`[...q("#panel-diffs").querySelectorAll("button")].find(button => button.textContent === "File").click()`);
    await until(`q("#workbench").ariaLabel === "Tools"`);
    await evaluate(`[...q("#panel-files").querySelectorAll("button")].find(button => button.textContent === "Back to Git").click()`);
    assert.equal(await evaluate('q("#workbench").ariaLabel'), "Git");
    await click("#activity-toggle");
    await click("#tab-browser");
    await until(`calls.some(([name]) => name === "getState")`);
    const exactBounds = (method) => `(() => {
      const [, box, plain] = calls.findLast(([name]) => name === "${method}") || [];
      const rect = q('#browser-viewport').getBoundingClientRect();
      return plain && box.height > 100 && Object.keys(box).length === 4 &&
        ["x", "y", "width", "height"].every(key => box[key] === rect[key]);
    })()`;
    await until(exactBounds("show"));
    await click("#workbench-toggle");
    assert.ok(await evaluate('!snapshot.visible && q("#workbench").ariaLabel === "Git"'));
    await click("#activity-toggle");
    await until("snapshot.visible");
    await click('[data-view="settings"]');
    await until('!snapshot.visible && q("#workbench").hidden && !q("#settings").hidden');
    await click("#back-to-chat");
    await until("snapshot.visible");
    await until(exactBounds("show"));
    assert.deepEqual(await evaluate(`[getComputedStyle(q("#browser-go svg")).transform !== "none",
      getComputedStyle(q("#browser-fullscreen svg")).transform]`), [true, "none"]);
    await click("#browser-fullscreen");
    await until(exactBounds("bounds"));
    assert.ok(await evaluate(`q("#workbench").offsetWidth === innerWidth && !q("#workbench-splitter").offsetWidth &&
      q("#browser-fullscreen").ariaPressed === "true" && q("#browser-fullscreen").ariaLabel === "Exit full screen" &&
      q("#browser-fullscreen use").getAttribute("href") === "#i-minimize" &&
      getComputedStyle(q("#browser-fullscreen svg")).transform === "none" &&
      getComputedStyle(q("#browser-go svg")).transform !== "none"`));
    await evaluate(`window.escapeKey = () => document.activeElement.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      q("#browser-url").focus(); escapeKey(); q("#model-picker").open = true; escapeKey()`);
    assert.ok(await evaluate('!q("#model-picker").open && q("#workbench").classList.contains("browser-fullscreen")'));
    await evaluate("escapeKey()");
    await until(exactBounds("bounds"));
    assert.ok(await evaluate(`document.activeElement === q("#browser-fullscreen") && q("#browser-fullscreen").ariaPressed === "false" &&
      q("#workbench").offsetWidth < innerWidth && q("#browser-fullscreen use").getAttribute("href") === "#i-maximize"`));
    await evaluate(`q("#prompt").focus(); q("#prompt").value="/"; q("#prompt").dispatchEvent(new Event("input"))`);
    await until('!q("#slash-palette").hidden');
    assert.equal(await evaluate("snapshot.visible"), true);
    await evaluate(`q("#prompt").value=""; q("#prompt").dispatchEvent(new Event("input"))`);
    await until('q("#slash-palette").hidden');
    assert.equal(await evaluate("snapshot.visible"), true);
    await evaluate(`q('#workbench-splitter').dispatchEvent(new KeyboardEvent('keydown', {key:"ArrowLeft"}))`);
    await until(exactBounds("bounds"));
    const left = await evaluate(`q("#workbench").getBoundingClientRect().left`);
    for (const [type, x] of [["mousePressed", left], ["mouseMoved", left + 45], ["mouseReleased", left + 45]]) {
      await send("Input.dispatchMouseEvent", { type, x, y: 120, button: "left", clickCount: 1 });
    }
    await until(`snapshot.visible && q("#workbench").getBoundingClientRect().left === ${left + 45}`);
    await until(exactBounds("show"));
    await send("Emulation.setDeviceMetricsOverride", { width: 680, height: 600, deviceScaleFactor: 1, mobile: false });
    await until(exactBounds("bounds"));
    await click("#menu");
    await until("!snapshot.visible");
    await click("#menu");
    await until("q('#workbench').hidden && !snapshot.visible");
    assert.ok(await evaluate("q('#workbench').hidden && !snapshot.visible"), "closing the sidebar leaves the workbench dismissed");
    await click("#activity-toggle");
    await until("snapshot.visible");
    await until(exactBounds("show"));
    await evaluate(`q('#browser-url').value = 'localhost:5173'; q('#browser-toolbar').requestSubmit()`);
    await until(`q('#browser-url').value === 'http://localhost:5173/'`);
    await evaluate(`emitState({...snapshot, canGoBack:true, canGoForward:true, title:'Example'})`);
    for (const action of ["back", "forward", "reload"]) await click("#browser-" + action);
    assert.deepEqual(await evaluate(`calls.filter(([name]) => ['back','forward','reload'].includes(name))`), [["back"], ["forward"], ["reload"]]);
    await evaluate(`q('#browser-url').value = 'file:///'; q('#browser-toolbar').requestSubmit()`);
    await until(`q('#browser-status').textContent === 'Blocked address'`);
    await evaluate(`q('#model-picker').open = true`);
    await until("!snapshot.visible");
    await evaluate(`q('#dialog').showModal(); q('#model-picker').open = false`);
    assert.equal(await evaluate("snapshot.visible"), false);
    await evaluate(`q('#dialog').close()`);
    await until("snapshot.visible");
    await click("#browser-fullscreen");
    await click("#tab-files");
    await until("!snapshot.visible");
    assert.equal(await evaluate('q("#browser-fullscreen").ariaPressed'), "false");
    await until(`q('#panel-files .wb-error')?.textContent.includes('Binary')`);
    await click("#tab-browser");
    await until("snapshot.visible");
    await click("#browser-fullscreen");
    await until('q("#workbench").classList.contains("browser-fullscreen")');
    await evaluate(`const form = document.createElement("form"); form.className = "approval"; q("#approval").append(form)`);
    await until('!q("#workbench").classList.contains("browser-fullscreen")');
    assert.equal(await evaluate('q("#browser-fullscreen").ariaPressed'), "false");
    await evaluate('q("#approval").replaceChildren()');
    await until("snapshot.visible");
    await evaluate('q("#subagent-chat").showModal()');
    await until("!snapshot.visible");
    await evaluate('q("#subagent-chat").close()');
    await until("snapshot.visible");
    await click("#browser-fullscreen");
    await click("#workbench-close");
    await until("!snapshot.visible && q('#workbench').hidden");
    await evaluate('snapshot.agent = { runId:"pending", status:"acting", activity:[] }; emitState(snapshot)');
    assert.ok(await evaluate('q("#workbench").hidden && q("#activity-toggle").classList.contains("browser-running") && !q("#workbench-toggle").classList.contains("browser-running")'));
    await click("#activity-toggle");
    await until('snapshot.visible && !q("#activity-toggle").classList.contains("browser-running")');
    assert.equal(await evaluate('q("#browser-fullscreen").ariaPressed'), "false");
  });

test("Quick Open, read-only previews, live refresh, changeset review, history, blame and saved tool diffs",
  { skip: (!executable || typeof WebSocket !== "function") && "Requires Chromium", timeout: 45_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-review-ui-"));
    const workspace = join(root, "project");
    const previous = process.env.PENGUIN_HOME;
    const home = process.env.PENGUIN_HOME = join(root, "home");
    t.after(async () => {
      if (previous === undefined) delete process.env.PENGUIN_HOME;
      else process.env.PENGUIN_HOME = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    await mkdir(home);
    await mkdir(join(workspace, "src"), { recursive: true });
    const git = (...args) => execFileSync("git", args, { cwd: workspace,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "-q");
    const path = "src/LongName.ts";
    const source = Array.from({ length: 502 }, (_, i) => `const row${i} = 1;\n`).join("");
    await writeFile(join(workspace, path), source);
    git("add", ".");
    git("-c", "user.name=Tester", "-c", "user.email=t@example.org", "commit", "-qm", "Initial <img> revision");
    await writeFile(join(workspace, "intro.md"), "# Safe\n\n<script>alert(1)</script>\n\n[x](javascript:alert) [y](https://example.org)");
    await writeFile(join(workspace, "paper.pdf"), "%PDF-1.6");
    await writeFile(join(workspace, "icon.png"), await readFile(new URL("../../src/desktop/icons/256.png", import.meta.url)));
    for (let i = 0; i < 20; i++) await writeFile(join(workspace, `file-${i}`), "new");
    const session = await createSession({ workspace, penguinHome: home, model: "fixture", title: "Changes" });
    await appendSessionEvent(session, { type: "user", role: "user", content: "Update" });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "",
      tool_calls: [{ id: "edit", name: "editFile", args: { path } }, { id: "shell", name: "bash", args: {} }] });
    await appendSessionEvent(session, { type: "tool", role: "tool", content: "Done", tool_call_id: "edit",
      changes: { version: 1, tool: "editFile", toolCallId: "edit", omittedFiles: 0,
        files: [{ path, status: "modified", patch: "--- a/source\n+++ b/source\n@@ -1 +1 @@\n-old\n+new\n", additions: 1, deletions: 1 }] } });
    await appendSessionEvent(session, { type: "tool", role: "tool", content: "Done", tool_call_id: "shell" });
    const { url, server } = await startDesktop({ cwd: workspace });
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    await send("Page.navigate", { url });
    const until = (expression) => waitFor(() => evaluate(expression), expression);
    await until(`document.querySelector(".session")`);
    await evaluate(`
      window.q = selector => document.querySelector(selector);
      window.actions = [];
      window.penguinDesktop = { workbench: {
        openFile: async data => { actions.push(data); return {ok:true}; },
        revealFile: async data => { actions.push(data); return {ok:true}; }
      }, copyCode: async path => actions.push(path) };
      window.press = (selector, label) => [...document.querySelectorAll(selector + " button")].find(b => b.textContent === label).click();
      window.revoked = [];
      const revoke = URL.revokeObjectURL;
      URL.revokeObjectURL = url => { revoked.push(url); revoke(url); };
      q(".session").click();
    `);
    await until(`q(".wb-artifact .wb-patch .wb-plus")?.textContent.includes("+new")`);
    assert.equal(await evaluate('document.querySelectorAll(".wb-artifact").length'), 1);
    await evaluate('press(".wb-artifact", "Open in Files")');
    await until('q(".wb-code")?.textContent.includes("row501")');
    await evaluate('press("#panel-files", "History")');
    await until('q(".wb-review summary")?.textContent.includes("Initial <img>")');
    assert.equal(await evaluate('!!q(".wb-review img")'), false);
    await evaluate('press("#panel-diffs", "Blame")');
    await until('q(".wb-blame")?.textContent.includes("row499")');
    await evaluate('press("#panel-diffs", "Next")');
    await until('q(".wb-blame")?.textContent.includes("row501")');
    assert.equal(await evaluate('q(".wb-blame").children.length'), 2);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "p", modifiers: 2 });
    await until('q("#quick-dialog").open');
    await send("Input.insertText", { text: "lngnm" });
    await until('q("#quick-results [aria-selected=true]")?.textContent === "src/LongName.ts"');
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" });
    await until('!q("#quick-dialog").open && q(".wb-code")');
    await writeFile(join(workspace, path), "const liveUpdate = true;\n");
    await until('q(".wb-code")?.textContent.includes("liveUpdate")');
    await evaluate('press("#panel-files", "Reveal"); press("#panel-files", "Copy path")');
    assert.equal(await evaluate("actions[0].path"), path);
    assert.ok(await evaluate("actions[0].projectId && actions[1] === actions[0].path"));
    const select = (name) => evaluate(`q('#panel-files [title="${name}"]').click()`);
    await select("intro.md");
    await until('q(".wb-content .markdown h1")?.textContent === "Safe"');
    assert.deepEqual(await evaluate('[...document.querySelectorAll(".wb-content a[href]")].map(a=>a.href)'), ["https://example.org/"]);
    assert.equal(await evaluate('!!q(".wb-content script")'), false);
    await select("icon.png");
    await until('q(".wb-image")?.naturalWidth === 256');
    const blob = await evaluate('q(".wb-image").src');
    await select("paper.pdf");
    assert.deepEqual(await evaluate('revoked'), [blob]);
    assert.ok(await evaluate('!q("iframe, object, embed") && q(".wb-content").textContent.includes("system viewer")'));
    await evaluate('press("#panel-files", "Open externally"); q("#tab-diffs").click(); q("#review-all").click()');
    assert.equal(await evaluate("actions[2].path"), "paper.pdf");
    await until('q("#panel-diffs .wb-review input")');
    await evaluate('q(".wb-review input").click(); press("#panel-diffs", "Next")');
    await until('q("#panel-diffs .wb-content").textContent.includes("21–24")');
    await evaluate('press("#panel-diffs", "Previous")');
    await until('q("#panel-diffs .wb-review input")?.checked');
    await evaluate(`
      const original = window.fetch;
      window.fetch = (url, opts) => {
        if (url.startsWith("/api/git/changes?") && url.includes("cursor=")) {
          window.stalePage = url;
          window.fetch = original;
          return Promise.resolve(Response.json({code:"changeset_changed",error:"stale"},{status:409}));
        }
        return original(url, opts);
      };
      press("#panel-diffs", "Next");
    `);
    await until('q("#panel-diffs .wb-content").textContent.includes("Reloaded the first page")');
    assert.match(await evaluate("stalePage"), /fingerprint=[0-9a-f]{64}/);
    await evaluate('q("#workbench-close").click()');
  });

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

test("Quick Open bounds parallel tree requests, preserves selection, cancels and reports partial scans",
  { skip: (!executable || typeof WebSocket !== "function") && "Requires Chromium", timeout: 30_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-quick-open-"));
    const previous = process.env.PENGUIN_HOME;
    process.env.PENGUIN_HOME = join(root, "home");
    const projects = ["first", "second"].map(id => ({ id, name: id, workspace: join(root, id), sources: [] }));
    await Promise.all([mkdir(process.env.PENGUIN_HOME), ...projects.map(p => mkdir(p.workspace))]);
    t.after(async () => {
      if (previous === undefined) delete process.env.PENGUIN_HOME;
      else process.env.PENGUIN_HOME = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    let activeProjectId = "first";
    const { url, server } = await startDesktop({ cwd: projects[0].workspace, preferences: {
      get: () => ({ projects, activeProjectId }), keyStorage: () => false, key: async () => undefined,
      save: async update => { activeProjectId = update.id; },
    } });
    t.after(() => { server.close(); server.closeAllConnections(); });
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    await send("Page.navigate", { url });
    const until = expression => waitFor(() => evaluate(expression), expression);
    const key = (key, modifiers = 0) => send("Input.dispatchKeyEvent", { type: "keyDown", key, modifiers });
    await until('document.querySelector("#new")?.disabled === false');
    await evaluate(`
      window.q = selector => document.querySelector(selector);
      window.pending = new Map();
      window.calls = 0;
      window.aborted = 0;
      window.mode = "delayed";
      const original = window.fetch;
      window.fetch = async (target, options) => {
        if (!target.startsWith("/api/workspace/tree?")) return original(target, options);
        const params = new URL(target, location.href).searchParams;
        const projectId = params.get("projectId");
        const path = params.get("path");
        const result = entries => Response.json({ projectId, entries, truncated: false });
        calls++;
        if (!path) return result(Array.from({ length: 150 }, (_, i) => ({ type: "directory", path: "d" + i })));
        if (mode === "sparse") return result([]);
        if (mode === "dense") return result(Array.from({length: 2000}, (_, i) => ({type:"file", path:path+"/"+i})));
        return new Promise((resolve, reject) => {
          pending.set(path, files => {
            pending.delete(path);
            resolve(result(files.map(name => ({ type: "file", path: path + "/" + name }))));
          });
          options.signal.addEventListener("abort", () => {
            if (pending.delete(path)) aborted++;
            reject(options.signal.reason);
          }, { once: true });
        });
      };
    `);
    await key("p", 2);
    await until("pending.size === 4");
    assert.equal(await evaluate("calls"), 5);
    await send("Input.insertText", { text: "ab" });
    await evaluate('pending.get("d2")(["alphabet.ts", "another-b.ts", "misc.ts"])');
    await until('q("#quick-results").children.length === 2 && pending.size === 4');
    await key("ArrowDown");
    const selected = 'q("#quick-results [aria-selected=true]").textContent';
    const path = await evaluate(selected);
    await evaluate('pending.get("d1")(["ab.ts"])');
    await until('q("#quick-results").firstChild.textContent === "d1/ab.ts"');
    assert.equal(await evaluate(selected), path);
    await key("Escape");
    await until('!q("#quick-dialog").open && aborted === 4');
    await key("p", 2);
    await until("pending.size === 4");
    await evaluate('q("#projects button:not([aria-current])").click()');
    await until('!q("#quick-dialog").open && aborted === 8 && q("#workspace-name").textContent === "second"');
    await evaluate('mode = "sparse"; calls = 0');
    await key("p", 2);
    await until('q("#quick-count").textContent.includes("Partial results (request limit reached)")');
    assert.equal(await evaluate("calls"), 128);
    await evaluate('q("#quick-dialog").close(); mode = "dense"; q("#quick-open").click()');
    await until('q("#quick-count").textContent.includes("Partial results (entry limit reached)")');
    assert.match(await evaluate('q("#quick-count").textContent'), /^19850 files/);
    await until('q("#quick-results").children.length === 80');
    await key("Escape");
  });

const threadBrowser = { skip: (!executable || typeof WebSocket !== "function") && "Requires Chromium", timeout: 35_000 };

async function threadPage(t, seed, preferences, initScript, pluginInstaller, { dictation, switches } = {}) {
  const root = await mkdtemp(join(tmpdir(), "penguin-threads-ui-"));
  const workspace = join(root, "project");
  const previous = process.env.PENGUIN_HOME;
  const previousHome = process.env.HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  const home = process.env.PENGUIN_HOME = join(root, "home");
  // Skill discovery reads HOME/CODEX_HOME directly, not PENGUIN_HOME.
  process.env.HOME = home;
  process.env.CODEX_HOME = join(home, ".codex");
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await Promise.all([mkdir(home), mkdir(workspace)]);
  await seed(title => createSession({ workspace, penguinHome: home, model: "fixture", title }), { workspace, home });
  const { url, server } = await startDesktop({ cwd: workspace, preferences, pluginInstaller, dictation });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const { send, evaluate } = await browserPage(t, join(root, "browser"), switches);
  // A navigation drops the query in flight. The next one reads the new page.
  const until = expression => waitFor(() => evaluate(expression).catch(error => {
    if (error.message !== "Inspected target navigated or closed") throw error;
  }), expression);
  if (initScript) {
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: initScript });
  }
  await send("Page.navigate", { url });
  await until('document.querySelector(".session") && !document.querySelector("#thread-picker-open").disabled');
  await evaluate(`window.q = s => document.querySelector(s);
    window.press = label => [...document.querySelectorAll("#dialog-body button")].find(b => b.textContent === label).click();
    window.findChat = value => {
      q("#thread-search").value = value;
      q("#thread-search").dispatchEvent(new Event("input"));
    }; void 0`);
  async function browse(title) {
    await evaluate(`q("#thread-picker-open").click(); findChat(${JSON.stringify(title)})`);
    await until(`q(".thread-heading h3")?.textContent === ${JSON.stringify(title)}`);
  }
  async function submit(name) {
    await until(`q("#dialog-title").textContent === ${JSON.stringify(name)} && q("#dialog").open`);
    await evaluate('q("#confirm").click()');
    await until('!q("#dialog").open');
  }
  // Page.reload resolves before the old document is gone. A marker on the old
  // window tells the two apart, then the condition waits for the app itself.
  async function reload(ready = 'q("#new")?.disabled === false') {
    await evaluate("window.__penguinReloading = true");
    await send("Page.reload");
    await until(`window.__penguinReloading === undefined && document.readyState === "complete"`);
    await evaluate("window.q = s => document.querySelector(s); void 0");
    await until(ready);
  }
  return { root, workspace, home, url, send, evaluate, until, reload, browse, submit };
}

function desktopApi(url) {
  const parsed = new URL(url);
  const token = parsed.hash.slice(1);
  return async (path, method = "GET", data) => {
    const response = await fetch(new URL(path, url), {
      method,
      headers: { "X-Penguin-Token": token, Origin: parsed.origin, ...(data === undefined ? {} : { "Content-Type": "application/json" }) },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return response.json();
  };
}

test("browser sessions follow chat selection, keep background agents hidden and close only idle run tabs", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    await create("First chat");
    await create("Second chat");
  }, undefined, `
    window.calls = [];
    window.snapshot = { visible: false, url: "", title: "", loading: false, canGoBack: false, canGoForward: false,
      activeSlotId: "primary", slots: [{ id: "primary", kind: "primary", sessionId: null, runId: null }] };
    window.penguinDesktop = { browser: {
      onState(callback) { window.emitState = callback; return () => {}; },
      async show() { snapshot.visible = true; return snapshot; },
      async hide() { snapshot.visible = false; return snapshot; },
      async setBounds() {},
      async getState() { return snapshot; },
      async select(id) {
        calls.push(["select", id]);
        snapshot.activeSlotId = id;
        snapshot.agent = id === "primary" ? null : { runId: "b", status: "running", activity: [] };
        return snapshot;
      },
      async closeSlot(id) {
        calls.push(["closeSlot", id]);
        snapshot.slots = snapshot.slots.filter(slot => slot.id !== id);
        snapshot.activeSlotId = "primary";
        return snapshot;
      }
    } };
  `);
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]") && !q("#new").disabled');
  await evaluate('emitState(snapshot)');
  assert.ok(await evaluate('q("#browser-slots").hidden && !q("#browser-slots").childElementCount'));
  const label = '<img src=x onerror="window.__xss=1">';
  await evaluate(`snapshot.slots.push({ id: "run:b", kind: "run", label: ${JSON.stringify(label)},
      sessionId: q(".session-row:not([aria-current])").dataset.sessionId, runId: "b" });
    snapshot.activeSlotId = "run:b";
    snapshot.title = snapshot.slots[1].label;
    snapshot.agent = { runId: "b", status: "running", activity: [] };
    emitState(snapshot)`);
  assert.ok(await evaluate('q("#workbench").hidden && !q("#browser-slots").hidden'));
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll("#browser-slots [role=tab]"), tab =>
    [tab.textContent, tab.ariaSelected, tab.classList.contains("active"), !!tab.querySelector(".browser-slot-dot")])`),
    [["Browser", "false", false, false], [label, "true", true, true]]);
  assert.equal(await evaluate('q("#browser-status").textContent'), label);
  assert.ok(await evaluate('!window.__xss && !q("#panel-browser img") && !q(".browser-slot-close")'));
  await evaluate('q("#activity-toggle").click(); q("#tab-browser").click()');
  await until('snapshot.visible');
  await evaluate(`q(".browser-slot.active").focus();
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    emitState(snapshot)`);
  assert.ok(await evaluate('document.activeElement === q(".browser-slot") && !calls.length'));
  await evaluate('document.activeElement.click()');
  await until('q(".browser-slot.active").textContent === "Browser"');
  assert.deepEqual(await evaluate('calls'), [["select", "primary"]]);
  await evaluate('q("#workbench-close").click(); q(".session-row:not([aria-current]) .session").click()');
  await until('snapshot.activeSlotId === "run:b" && snapshot.visible && !q("#panel-browser").hidden');
  assert.deepEqual(await evaluate('calls.at(-1)'), ["select", "run:b"]);
  await evaluate('snapshot.agent = null; snapshot.slots[1].runId = null; emitState(snapshot)');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".browser-slot-close"), close =>
    [close.textContent, close.ariaLabel, close.previousElementSibling.textContent])`), [["×", "Close browser session", label]]);
  assert.ok(await evaluate('!q(".browser-slot-dot") && !q(".browser-slot button")'));
  await evaluate('q(".browser-slot-close").focus(); document.activeElement.click()');
  await until('q("#browser-slots").hidden && !q("#browser-slots").childElementCount');
  assert.deepEqual(await evaluate('calls.at(-1)'), ["closeSlot", "run:b"]);
  assert.ok(await evaluate('document.activeElement === q("#tab-browser")'));

  // Regression: typing on the current chat must not override a manual slot choice
  // or close its inspected idle tab; New chat must not auto-reveal a background slot.
  await evaluate(`const secondId = q(".session-row[aria-current]").dataset.sessionId;
    window.firstId = q(".session-row:not([aria-current])").dataset.sessionId;
    calls.length = 0;
    snapshot.slots = [
      { id: "primary", kind: "primary", label: "First", sessionId: firstId, runId: null },
      { id: "run:c", kind: "run", label: "Second", sessionId: secondId, runId: "c" },
    ];
    snapshot.activeSlotId = "run:c";
    snapshot.agent = { runId: "c", status: "running", activity: [] };
    emitState(snapshot)`);
  await evaluate('q(".session-row:not([aria-current]) .session").click()');
  await until('snapshot.activeSlotId === "primary"');
  await evaluate('document.querySelectorAll("#browser-slots [role=tab]")[1].click()');
  await until('snapshot.activeSlotId === "run:c"');
  await evaluate('q("#prompt").value = "keep slot"; q("#prompt").dispatchEvent(new Event("input"))');
  assert.equal(await evaluate('snapshot.activeSlotId'), "run:c");
  assert.deepEqual(await evaluate('calls.at(-1)'), ["select", "run:c"]);
  await evaluate('snapshot.slots[0].title = "Renamed"; emitState(snapshot)');
  assert.equal(await evaluate("snapshot.activeSlotId"), "run:c");
  await evaluate('Object.assign(snapshot.slots[0], { used: false, runId: "new" }); emitState(snapshot)');
  assert.equal(await evaluate("snapshot.activeSlotId"), "run:c");
  await evaluate('snapshot.slots[0].agentActive = true; emitState(snapshot)');
  await until('snapshot.activeSlotId === "primary"');
  await evaluate('snapshot.slots[1].runId = null; snapshot.agent = null; emitState(snapshot)');
  assert.ok(await evaluate('Boolean(q(".browser-slot-close"))'));
  await evaluate(`q("#workbench-close").click();
    snapshot.slots = [{ id: "primary", kind: "primary", label: "First", sessionId: firstId, runId: "a" }];
    snapshot.activeSlotId = "primary";
    snapshot.agent = null;
    emitState(snapshot);
    q("#new").click()`);
  await until('!q(".session-row[aria-current]") && !q("#breadcrumb").textContent');
  await evaluate('snapshot.agent = { runId: "a", status: "acting", activity: [] }; emitState(snapshot)');
  assert.ok(await evaluate('q("#workbench").hidden'));
});

test("Full Access confirmation belongs to the draft or saved chat that requested it", threadBrowser, async t => {
  const { evaluate, until, submit } = await threadPage(t, create => create("Saved chat"), {
    get: () => ({ defaults: { permissionPreset: "read-only", sandbox: "off" } }),
    keyStorage: () => false, key: async () => undefined, save: async () => {},
  });
  await evaluate(`const original = window.fetch;
    window.submissions = [];
    window.patches = [];
    window.fetch = async (path, options) => {
      if (path === "/api/run") {
        submissions.push(JSON.parse(options.body));
        return Response.json({ error: "Run captured" }, { status: 400 });
      }
      if (path.endsWith("/permission")) {
        patches.push(JSON.parse(options.body));
        if (window.rejectPatch) return Response.json({ error: "Preset rejected" }, { status: 409 });
      }
      if (path === "/api/preferences") return Response.json({ error: "Default rejected" }, { status: 409 });
      if (path.startsWith("/api/runtimes/codex/models")) {
        return Response.json({ models: [{ id: "m1", name: "M1", defaultModel: true, efforts: [] }] });
      }
      return original(path, options);
    }; void 0`);
  const run = async count => {
    await evaluate('q("#prompt").value = "Check permissions"; q("#composer").requestSubmit()');
    await until(`submissions.length === ${count} && !q("#runtime").disabled`);
  };
  await evaluate('q("[data-permission=custom]").click()');
  await submit("Enable Full Access?");
  assert.equal(await evaluate('q("#permission-picker").dataset.fullAccess'), "true");
  assert.match(await evaluate('q(".permission-note").textContent'), /Sensitive path denials/);
  // Switching a Full Access draft from Native Penguin to an external runtime resets
  // confirmation and prompts with external-runtime wording before sending.
  await evaluate('q("#runtime").value = "codex"; q("#runtime").dispatchEvent(new Event("change"))');
  await until('!q("#codex-model").disabled && q("#codex-model").value === "m1"');
  await evaluate('q("#prompt").value = "Check external re-confirm"; q("#composer").requestSubmit()');
  await submit("Enable Full Access?");
  await until('submissions.length === 1 && !q("#runtime").disabled');
  assert.ok(await evaluate('submissions[0].runtime === "codex" && submissions[0].permissionPreset === "custom" && submissions[0].confirmFullAccess === true'));
  await evaluate('q("#runtime").value = "penguin"; q("#runtime").dispatchEvent(new Event("change"))');
  await until('q("#runtime").value === "penguin" && !q("#runtime").disabled');
  await evaluate('q("#prompt").value = "Check permissions"; q("#composer").requestSubmit()');
  await submit("Enable Full Access?");
  await until('submissions.length === 2 && !q("#runtime").disabled');
  assert.ok(await evaluate('submissions[1].permissionPreset === "custom" && submissions[1].confirmFullAccess === true'));
  assert.deepEqual(await evaluate("patches"), []);
  await evaluate('q(".session").click()');
  await until('q("#breadcrumb").textContent === "Saved chat" && q("#effort-choices").ariaBusy === "false"');
  await run(3);
  assert.ok(await evaluate('submissions[2].permissionPreset === "read-only" && !("confirmFullAccess" in submissions[2])'));
  await evaluate('q("[data-permission=full-access]").click()');
  await submit("Enable Full Access?");
  await run(4);
  assert.deepEqual(await evaluate("patches"), [{ preset: "full-access", confirmFullAccess: true }]);
  assert.ok(await evaluate('submissions[3].permissionPreset === "full-access" && !("confirmFullAccess" in submissions[3])'));
  await evaluate(`window.rejectPatch = true; q("[data-permission=workspace-write]").click();
    q("#prompt").value = "Only with workspace access"; q("#composer").requestSubmit()`);
  await until('q("#alert span").textContent === "Preset rejected"');
  assert.equal(await evaluate("submissions.length"), 4);
  assert.equal(await evaluate('q("#permission-label").textContent'), "Full Access");
  await evaluate('q(".permission-configure").click()');
  await until('!q("#default-permission-preset").disabled');
  await evaluate(`q("#default-permission-preset").value = "workspace-write";
    q("#default-permission-preset").dispatchEvent(new Event("change"))`);
  await until('q("#alert span").textContent === "Default rejected"');
  assert.equal(await evaluate('q("#default-permission-preset").value'), "read-only");
});

test("Slice A picker pages, filters, keyboard selection, metadata, read receipts and archive", threadBrowser, async t => {
  const { send, evaluate, until, browse, submit } = await threadPage(t, async create => {
    for (let i = 0; i < 20; i++) await create("Chat " + i);
    const external = await create("External");
    await appendSessionEvent(external, { type: "meta", runtimeLink: { runtime: "codex", threadId: "private-id" } });
    const chat = await create("Research");
    await appendSessionEvent(chat, { type: "user", role: "user", content: "password=secret-example" });
    await appendSessionEvent(chat, { type: "tool", role: "tool", content: "hidden-result", tool_call_id: "one" });
  });
  await send("Emulation.setDeviceMetricsOverride", { width: 510, height: 680, deviceScaleFactor: 1, mobile: false });
  await evaluate('q("#thread-picker-open").click()');
  await until('q(".thread-pages small")?.textContent === "1–20 of 22"');
  assert.ok(await evaluate('document.activeElement === q("#thread-search") && q("#dialog").scrollWidth <= q("#dialog").clientWidth + 1'));
  for (let i = 0; i < 2; i++) await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown" });
  assert.ok(await evaluate('document.activeElement === q(".thread-row:nth-child(2)[aria-current]")'));
  await evaluate('press("Next")');
  await until('q(".thread-pages small").textContent === "21–22 of 22"');
  await evaluate('findChat("missing chat")');
  await until('q(".thread-list").textContent.includes("No chats")');
  await evaluate('findChat("External")');
  await until('q(".thread-heading h3")?.textContent === "External"');
  assert.doesNotMatch(await evaluate('q(".thread-preview").textContent'), /private-id|Inject message|Fork…/);
  await evaluate('findChat("Research")');
  await until('q(".thread-heading h3")?.textContent === "Research"');
  assert.doesNotMatch(await evaluate('q(".thread-preview").textContent'), /secret-example|hidden-result/);
  await evaluate('press("Pin")');
  await until('q(".thread-actions")?.textContent.includes("Unpin")');
  if (await evaluate('Boolean(q(".thread-unread"))')) {
    await evaluate('press("Mark read")');
    await until('q(".thread-actions")?.textContent.includes("Mark unread")');
  }
  await evaluate('press("Mark unread")');
  await until('q(".thread-unread") && q(".session-row.unread") && q(".thread-heading")');
  await evaluate('press("Edit tags"); q("#dialog [name=tags]").value = "Ice, glacier"');
  await submit("Edit tags");
  await browse("Research");
  await evaluate('findChat("glacier"); q("#dialog [name=unread]").click()');
  await until('q(".thread-tags")?.textContent.includes("glacier")');
  await evaluate('press("Resume")');
  await until('q(".session-row[aria-current]:not(.unread)") && q(".message.user")');
  await browse("Research");
  await evaluate('press("Archive…")');
  await submit("Archive chat?");
  await evaluate('q("#thread-picker-open").click(); q("#dialog [name=archived]").value="only"; q("#dialog [name=archived]").dispatchEvent(new Event("change",{bubbles:true}))');
  await until('q(".thread-heading h3")?.textContent === "Research"');
  await evaluate('press("Restore…")');
  await submit("Restore chat?");
  await browse("Research");
});

test("Slice A verbatim forks, injection, revert and recursive delete confirmation", threadBrowser, async t => {
  const { evaluate, until, browse, submit } = await threadPage(t, async create => {
    const chat = await create("Root");
    for (const content of ["First", "Second"]) {
      await appendSessionEvent(chat, { type: "user", role: "user", content });
      await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "Reply" });
    }
  });
  for (const [source, title] of [["Root", "Branch"], ["Branch", "Leaf"]]) {
    await browse(source);
    await evaluate(`press("Fork…"); q("#dialog [name=eventIndex]").value="1"; q("#dialog [name=title]").value="${title}"`);
    await submit("Fork chat");
    assert.equal(await evaluate('document.querySelectorAll(".message.user").length'), 1);
  }
  await browse("Leaf");
  await evaluate('press("Inject message…"); q("#dialog [name=content]").value="Draft text"');
  await submit("Inject message");
  assert.match(await evaluate('q("#messages").textContent'), /Manually added/);
  await browse("Leaf");
  await evaluate('press("Revert…")');
  await submit("Revert conversation?");
  assert.equal(await evaluate('q("#prompt").value'), "Draft text");
  await browse("Root");
  await evaluate('press("Delete…")');
  await until('q("#dialog-title").textContent === "Delete chat?"');
  assert.match(await evaluate('q("#dialog-body").textContent'), /2 descendant branches/);
  assert.equal(await evaluate('q("#dialog [name=descendants]").value'), "detach");
  await submit("Delete chat?");
  await browse("Branch");
  assert.match(await evaluate('q(".thread-heading").textContent'), /Original deleted/);
  await evaluate('press("Delete…")');
  await until('q("#dialog [name=descendants]")');
  await evaluate('q("#dialog [name=descendants]").value = "delete"');
  await submit("Delete chat?");
  assert.equal(await evaluate('document.querySelectorAll(".session").length'), 0);
});

test("Slice A usage distinguishes missing metrics, reported cache, partial prices and estimates", threadBrowser, async t => {
  const { evaluate, until, browse } = await threadPage(t, async create => {
    await create("Empty");
    const chat = await create("Measured");
    await appendSessionEvent(chat, { type: "meta", model: "alpha",
      runUsageDetails: { reported: { promptTokens: 100, completionTokens: 0, cachedInputTokens: 80, reasoningOutputTokens: 0 }, estimated: {} },
      runCache: { readTokens: 80, hitRate: 0.8, reportedResponses: 1, unreportedResponses: 0 },
      runCost: { status: "priced", currency: "USD", amount: 0.5, pricedResponses: 1, unpricedResponses: 0, reasons: [], priceSource: "user-config" },
      runAttribution: { version: 1, basis: "estimated-context", runtime: "penguin", requests: 1,
        entries: [{ key: "mcp:github", kind: "mcp", id: "github", calls: 1, errors: 0, durationMs: 5, schemaTokens: 10, instructionTokens: 0, resultTokens: 50 }] } });
    await appendSessionEvent(chat, { type: "meta", model: "beta", runUsageDetails: { reported: {}, estimated: { promptTokens: 25 } } });
  });
  await browse("Empty");
  await evaluate('press("Usage")');
  await until('q(".thread-usage")?.textContent.includes("No recorded runs")');
  assert.doesNotMatch(await evaluate('q(".thread-usage").textContent'), /cost|cache/i);
  await evaluate('q("#confirm").click()');
  await browse("Measured");
  await evaluate('press("Usage")');
  await until('q(".thread-usage")?.textContent.includes("Recorded runs")');
  await evaluate('const run=[...document.querySelectorAll(".thread-usage details details")].find(d=>d.textContent.includes("alpha"));run.parentElement.open=true;run.open=true');
  await until('q(".thread-usage details details dl")');
  const usage = await evaluate('q(".thread-usage").textContent');
  assert.match(usage, /Reported reasoning tokens0/);
  for (const match of [/By model · 2/, /At least 0[.,]5 USD/, /Cache hit rate80%/, /Reported output0/, /Estimated outputUnknown/,
    /Estimated context/, /mcp · github/, /Not reported/]) assert.match(usage, match);
  assert.doesNotMatch(usage, /cache write/i);
  await evaluate(`const original = window.fetch;
    window.fetch = (url, opts) => url === "/api/usage/subscriptions"
      ? Response.json({version:1, providers:[
        {id:"codex", name:"Codex", windows:[{label:"Weekly", usedPercent:42, resetAt:"2026-12-27T00:00:00Z"}]},
        {id:"claude", name:"Claude Code", windows:[], unavailable:"Not reported"}]})
      : original(url, opts);
    press("Limits")`);
  await until('q(".limit-provider progress")');
  assert.equal(await evaluate('q(".limit-provider progress").value'), 42);
  assert.equal(await evaluate('q(".limit-provider use").getAttribute("href")'), "#i-codex");
  assert.match(await evaluate('q(".limit-provider").textContent'), /Weekly42% usedResets/);
  assert.equal(await evaluate('document.querySelectorAll(".limit-provider progress").length'), 1);
  await evaluate('press("Token usage")');
  assert.ok(await evaluate('q(".thread-usage").getClientRects().length && !q(".limit-provider").getClientRects().length'));
});

test("Slice A retry, safe error messages, pending tools and workspace context", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const chat = await create("Pending");
    await appendSessionEvent(chat, { type: "user", role: "user", content: "Inspect" });
    await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "",
      tool_calls: [{ id: "one", name: "readFile", args: { path: "hidden-argument" } }] });
  });
  await evaluate(`const originalFetch = window.fetch;
    window.fetch = (url, opts) => {
      if (!url.startsWith("/api/threads?")) return originalFetch(url, opts);
      window.fetch = originalFetch;
      return Promise.resolve(Response.json({code:"busy", error:"hidden-error"}, {status:409}));
    };
    q("#thread-picker-open").click()`);
  await until('q(".thread-error")?.textContent.includes("Another operation")');
  assert.doesNotMatch(await evaluate('q("#dialog").textContent'), /hidden-error/);
  await evaluate('press("Try again")');
  await until('q(".thread-heading h3")?.textContent === "Pending"');
  assert.doesNotMatch(await evaluate('q("#dialog").textContent'), /hidden-argument/);
  await evaluate('press("Inject message…"); q("#dialog [name=content]").value = "Keep this"; q("#confirm").click()');
  await until('!q("#dialog-error").hidden && q("#dialog-error").textContent.includes("pending tool calls")');
  assert.equal(await evaluate('q("#dialog [name=content]").value'), "Keep this");
  await evaluate('q("#cancel").click(); q("#context-indicator").click(); press("Preview workspace context")');
  await until('q(".thread-context")?.textContent.includes("Repository map")');
  await evaluate('q("#dialog [name=paths]").value = "../outside"; press("Preview")');
  assert.match(await evaluate('q(".thread-context").textContent'), /inside the workspace/);
});

test("AI Review streams real findings, restores history, drafts fixes and stops without losing results", threadBrowser, async t => {
  const calls = [];
  const issue = { path: "app.js", diff: "unstaged", side: "new", startLine: 1, endLine: 2,
    severity: "high", cwe: "CWE-20", title: "<img src=x> check input", scenario: "Unexpected input", suggestedFix: "Validate it." };
  const line = "FINDING " + JSON.stringify(issue);
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks).toString()));
    if (calls.length === 2) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: line + "\nStill checking" } }] }) + "\n\n");
      return;
    }
    const content = [line, "FINDING {bad", 'REVIEW_COMPLETE {"summary":"Check the input."}'].join("\n");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  let file;
  const { send, evaluate, until } = await threadPage(t, async (create, { workspace, home }) => {
    await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1,
      model: { provider: "openai-compatible", name: "test", baseUrl: `http://127.0.0.1:${provider.address().port}/v1` } }));
    await mkdir(join(home, "reviewers"));
    await writeFile(join(home, "reviewers", "invalid.md"), "---\ntools: [bash]\n---\nBad tool.");
    await writeFile(join(home, "reviewers", "audit.md"), "---\nname: Audit\nmaxTurns: 4\n---\nCheck inputs.");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    file = join(workspace, "app.js");
    await writeFile(file, "const staged = 1;\n");
    execFileSync("git", ["add", "app.js"], { cwd: workspace });
    await writeFile(file, "const changed = 2;\ncheck(changed);\n");
    await writeFile(join(workspace, "binary.bin"), Buffer.from([0, 1, 2]));
    await create("Review this");
  });
  await evaluate('q("#workbench-toggle").click(); q("#tab-review").click()');
  await until('q("#review-status").textContent.includes("saved chat")');
  assert.ok(await evaluate('q("#review-run").disabled && q("#review-info").textContent.includes("invalid.md")'));
  await evaluate('q(".session").click()');
  await until('!q("#review-run").disabled');
  await evaluate(`q("#reviewer").value="user:audit"; q("#reviewer").dispatchEvent(new Event("change"));
    q("#review-focus").value="Focus on edge cases"; q("#review-run").click()`);
  await until('q(".review-outcome")?.dataset.status === "completed"');
  assert.match(JSON.stringify(calls[0]), /Focus on edge cases/);
  assert.match(await evaluate('q("#review-saved").value && q("#review-saved").textContent'), /Audit/);
  assert.match(await evaluate('q("#review-results").textContent'), /1 rejected/);
  assert.match(await evaluate('q("#review-results").textContent'), /1 of 2 files reviewed · 1 skipped[\s\S]*Reviewed1app\.js[\s\S]*Binary files1binary\.bin/);
  assert.ok(await evaluate('!q(".review-finding img") && q(".review-finding h3").textContent.includes("<img")'));
  assert.match(await evaluate('q(".review-patch mark").textContent'), /changed = 2;[\s\S]*check\(changed\)/);
  await evaluate('q(".review-fix").click()');
  assert.match(await evaluate('q("#prompt").value'), /CWE-20[\s\S]*Validate it/);
  assert.equal(calls.length, 1);
  await evaluate('q("#review-run").click()');
  await until('!q("#review-stop").disabled && q(".review-finding")');
  assert.ok(await evaluate('q("#new").disabled && q("#send").disabled && !q(".review-fix")'));
  await evaluate('q("#review-stop").click()');
  await until('q(".review-outcome")?.dataset.status === "cancelled" && !q("#new").disabled');
  assert.ok(await evaluate('q(".review-finding") && q("#review-saved").options.length === 2'));
  await evaluate("window.beforeReload = true");
  await send("Page.reload");
  await until('!window.beforeReload && document.querySelector(".session") && !document.querySelector("#new").disabled');
  await evaluate('window.q = s => document.querySelector(s); q(".session").click(); if (q("#workbench").hidden) q("#workbench-toggle").click(); q("#tab-review").click()');
  await until('q("#review-saved").options.length === 2 && q(".review-patch mark")');
  await evaluate(`const originalFetch = window.fetch;
    window.fetch = (url, opts) => {
      if (url === "/api/run") window.submittedFix = JSON.parse(opts.body);
      return originalFetch(url, opts);
    };
    q(".review-fix").click(); q("#prompt").value += " Only update app.js";`);
  await until('!q("#send").disabled');
  assert.equal(await evaluate('Boolean(window.submittedFix)'), false);
  await evaluate('q("#send").click()');
  await until('window.submittedFix && !q("#new").disabled && q(".review-finding")');
  assert.ok(await evaluate('submittedFix.session === q(".session-row[aria-current]").dataset.sessionId && submittedFix.projectId && submittedFix.prompt.endsWith("Only update app.js")'));
  await writeFile(file, "const changed = 123456;\n");
  await until('q("#review-results").textContent.includes("Stale")');
  assert.ok(await evaluate('!q(".review-patch") && !q(".review-fix") && q(".review-finding")'));
  await evaluate('q("#new").click()');
  await until('!q(".review-finding") && q("#review-run").disabled && !q("#review-focus").value');
});

test("AI Review handles stale pages, busy and skipped runs, partial output and storage errors", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, async create => { await create("Review errors"); });
  await send("Emulation.setDeviceMetricsOverride", { width: 335, height: 680, deviceScaleFactor: 1, mobile: false });
  await evaluate(`q(".session").click();
    const original = window.fetch;
    window.runs = [];
    window.pages = [];
    const file = {path:"old.js",review:"skipped",reason:"binary"};
    const finding = {path:file.path, severity:"low", title:"Deleted check", scenario:"Failure", side:"old", diff:"staged", startLine:5, endLine:5};
    window.fetch = async (path, opts) => {
      if (path.startsWith("/api/git/changes?")) {
        const query = new URL(path, location.href).searchParams;
        pages.push(query.get("cursor"));
        if (pages.length === 2) return Response.json({code:"changeset_changed"}, {status:409});
        const later = query.has("cursor");
        return Response.json({projectId:query.get("projectId"), repository:true, fingerprint:"c".repeat(64), totalFiles:2,
          offset:later ? 1 : 0, nextCursor:later ? null : "opaque", files:[later ?
          { entry:{path:file.path,kind:"deleted"}, staged:{patch:"@@ -5 +4,0 @@\\n-removed"} } : {entry:{path:"first",kind:"added"}}]});
      }
      if (path === "/api/review/run") {
        const input = JSON.parse(opts.body);
        runs.push(input);
        if (runs.length === 1) return Response.json({code:"session_busy"}, {status:409});
        if (runs.length === 2) return Response.json({code:"nothing_to_review",details:{files:[file]}}, {status:422});
        const failed = runs.length === 4;
        const record = {id:"record"+runs.length, reviewer:{name:"Audit"}, status:failed?"failed":"partial",
          reason:failed?"provider_error":"max_turns",completedAt:new Date().toISOString(), fingerprint:input.fingerprint,
          files:[{...file,review:"reviewed",reason:null}], findings:[], findingsRemoved:"session_limit", rejected:{total:0}};
        const events = [
          {type:"started",data:{...record,id:"run"}},
          {type:"activity",data:{tool:"readFile",path:"old.js"}},
          {type:"finding",data:{finding}},
          ...(failed ? [{type:"error",data:"Provider failed"}] : []),
          {type:"review",data:{review:record,stale:false,persisted:false,persistError:"write_failed"}},
          {type:"finished",data:{code:failed?1:0,stopped:false}},
        ];
        return new Response(events.map(e=>JSON.stringify(e)).join("\\n"));
      }
      return original(path, opts);
    };`);
  await until('q(".session-row[aria-current]")');
  await evaluate('q("#workbench-toggle").click(); q("#tab-review").click()');
  await until('!q("#review-run").disabled');
  assert.deepEqual(await evaluate("pages"), [null, "opaque", null, "opaque"]);
  assert.ok(await evaluate('q(".wb-top").scrollWidth <= q(".wb-top").clientWidth && q(".review-scroll").scrollWidth <= q(".review-scroll").clientWidth'));
  for (const message of ["Another window", "Binary files", "Not saved", "Provider failed"]) {
    await evaluate('q("#review-run").click()');
    await until(`!q("#review-run").disabled && q("#panel-review").textContent.includes("${message}")`);
    if (message === "Not saved") {
      assert.match(await evaluate('q("#review-results").textContent'), /partial · max turns/);
      assert.match(await evaluate('q(".review-patch mark").textContent'), /-removed/);
    }
  }
  assert.equal(await evaluate('q(".review-outcome").dataset.status'), "failed");
  assert.ok(await evaluate('runs.every(r => r.session && r.projectId && r.fingerprint === "c".repeat(64))'));
});

async function streamingPage(t) {
  const page = await threadPage(t, create => create("Streaming"));
  await page.evaluate(`const originalFetch = window.fetch;
    window.fetch = (path, opts) => {
      if (path !== "/api/run") return originalFetch(path, opts);
      return new Response(new ReadableStream({ start(c) {
        window.emit = (type, data) => c.enqueue(new TextEncoder().encode(JSON.stringify({type, data, at:Date.now()})+"\\n"));
        window.finish = () => { emit("finished", {code:0}); c.close(); };
        emit("started", {id:"run"});
        emit("turn_start", {turnId:"s:0",cause:"prompt"});
        emit("message", {turnId:"s:0",role:"user",content:"Stream"});
        emit("message_start", {turnId:"s:0",responseId:"r1"});
      }}));
    };
    q("#prompt").value = "Stream";
    q("#composer").requestSubmit()`);
  await page.until('q(".pending-stage .thinking-label")');
  return page;
}

test("tool argument progress is literal text in the run status and pending response", threadBrowser, async t => {
  const { evaluate, until } = await streamingPage(t);
  const target = "<img src=x onerror=window.injected=true>";
  for (const [data, expected] of [
    [{ toolName: "writeFile", target, bytes: 34 * 1024, elapsedMs: 12500 }, `Writing ${target}… 34 KB`],
    [{ toolName: "applyPatch", bytes: 1536 }, "Editing file… 1.5 KB"],
    [{ toolName: "bash", bytes: 42 }, "Preparing command… 42 B"],
    [{ toolName: "delegate_task", bytes: 1572864 }, "Preparing subagent… 1.5 MB"],
    [{ toolName: target, bytes: 0 }, `Preparing ${target}`],
  ]) {
    await evaluate(`emit("run_status", {phase:"tool_args",attempt:1,maxAttempts:2,...${JSON.stringify(data)}})`);
    await until(`q("#run-status[data-state=active]")?.textContent === ${JSON.stringify(expected)}`);
    assert.equal(await evaluate('q(".pending-stage .thinking-label").textContent'), expected + (data.elapsedMs ? " · 12s" : ""));
    assert.equal(await evaluate('document.querySelectorAll("#run-status img, .pending-stage img").length'), 0);
  }
  await evaluate('emit("message_reasoning", {responseId:"r1",delta:"Considering"})');
  await until('q(".thinking-label")?.textContent === "Thinking…"');
  await evaluate(`emit("run_status", {phase:"tool_args",toolName:"readFile",bytes:100});
    emit("message_delta", {responseId:"r1",delta:"Answer"})`);
  await until('q(".pending-stage")?.textContent === "Answer"');
  await evaluate('emit("run_status", {phase:"tool_args",toolName:"editFile",target:"app.js"})');
  await until('q("#run-status").textContent === "Editing app.js"');
  assert.equal(await evaluate('q(".pending-stage").textContent'), "Answer");
  await evaluate(`emit("message", {role:"assistant",responseId:"r1",content:"Answer"});
    emit("message_start", {turnId:"s:0",responseId:"r2"});
    emit("run_status", {phase:"tool_args",toolName:"readFile"});
    emit("tool_start", {turnId:"s:0",id:"read",name:"readFile",args:{path:"app.js"}})`);
  await until('q("[data-call-id=read]") && !q(".thinking-label")');
  await evaluate('emit("message", {role:"tool",toolCallId:"read",content:"…[tool output truncated to fit the session event limit]"})');
  await until('q(".turn-notice[data-state=truncated]")');
  await evaluate('emit("message", {role:"assistant",responseId:"r2",content:"…[tool arguments truncated to fit the session event limit]"})');
  await until('!q(".pending-stage")');
  assert.equal(await evaluate('document.querySelectorAll(".turn-notice[data-state=truncated]").length'), 1);
  await evaluate("finish()");
});

test("long streamed reasoning and answers reuse text nodes until a replacement or commit", threadBrowser, async t => {
  const { evaluate, until } = await streamingPage(t);
  await evaluate(`const sendBoth = (key, reasoning, answer) => {
      emit("message_reasoning", {responseId:"r1",[key]:reasoning});
      emit("message_delta", {responseId:"r1",[key]:answer});
    };
    const reason = "**Why** " + "r".repeat(12000);
    const answer = "**How** " + "a".repeat(40000);
    sendBoth("delta", reason.slice(0, 100), answer.slice(0, 100))`);
  await until('q(".pending .reasoning-body strong") && q(".pending-stage strong")');
  await evaluate('sendBoth("delta", reason.slice(100), answer.slice(100))');
  await until('q(".reasoning-body").textContent === reason && q(".pending-stage").textContent === answer');
  assert.ok(await evaluate(`const r = q(".reasoning-body").firstChild, a = q(".pending-stage").firstChild;
    [r,a].every(n => n.nodeType === Node.TEXT_NODE && !n.nextSibling)`));
  await evaluate('sendBoth("delta", " plus", " more")');
  await until('q(".reasoning-body").textContent === reason + " plus" && q(".pending-stage").textContent === answer + " more"');
  assert.ok(await evaluate('r === q(".reasoning-body").firstChild && a === q(".pending-stage").firstChild'));
  // Tail-trim patches update the persistent Text node in place via replaceData.
  await evaluate('emit("message_reasoning", {responseId:"r1",trim:4,delta:"more"})');
  await until('q(".reasoning-body").textContent === reason + " more"');
  assert.ok(await evaluate('r === q(".reasoning-body").firstChild'));
  // A snapshot followed by a delta within one paint still invalidates the old prefix.
  await evaluate(`sendBoth("text", "new " + reason, "new " + answer);
    sendBoth("delta", "!", "!")`);
  await until('q(".reasoning-body").textContent === "new " + reason + "!" && q(".pending-stage").textContent === "new " + answer + "!"');
  assert.ok(await evaluate('!r.isConnected && !a.isConnected'));
  await evaluate('sendBoth("text", "**Short**", "**Again**")');
  await until('q(".reasoning-body strong")?.textContent === "Short" && q(".pending-stage strong")?.textContent === "Again"');
  await evaluate('sendBoth("text", "", "")');
  await until('!q(".reasoning") && q(".pending-stage .thinking-label")?.textContent === "Thinking…"');
  await evaluate('sendBoth("delta", reason, answer)');
  await until('q(".reasoning-body")?.textContent === reason && q(".pending-stage").textContent === answer');
  await evaluate('emit("message", {role:"assistant",responseId:"r1",reasoning:reason,content:answer})');
  await until('!q(".pending") && q(".reasoning-body strong")?.textContent === "Why" && q(".assistant-response > .markdown strong")?.textContent === "How"');
  await evaluate("finish()");
});

test("turn renderer keeps Bash, approvals, browser failures and streamed responses under one header", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Turns"); });
  await evaluate(`const originalFetch = window.fetch;
    window.fetch = (path, opts) => {
      if (path === "/api/run") return new Response(new ReadableStream({ start(c) {
        window.emit = (type, data) => c.enqueue(new TextEncoder().encode(JSON.stringify({type, data, at:Date.now()})+"\\n"));
        window.finish = () => c.close();
        emit("started", {id:"run", guidance:{mode:"queued"}});
        emit("steer_ready", {mode:"queued"});
        emit("turn_start", {turnId:"s:0",cause:"prompt"});
        emit("message", {turnId:"s:0",role:"user",content:"Run it"});
        emit("message_start", {turnId:"s:0",responseId:"r1"});
        emit("message_reasoning", {responseId:"r1",delta:"Considering"});
      }}));
      if (path === "/api/steer") return new Promise(resolve => {
        window.ack = () => resolve(Response.json({steered:true,delivery:"queued",guidanceId:"missed",position:1}));
      });
      return originalFetch(path,opts);
    };
    window.submit = text => { q("#prompt").value=text; q("#composer").requestSubmit() };
    window.tool = id => q('[data-call-id="'+id+'"]');
    submit("Run it")`);
  await until('q(".pending .reasoning-body")?.textContent.includes("Considering")');
  await evaluate(`window.firstHeader=q(".assistant > header");
    const bash={id:"shell",name:"bash",args:{command:"npm test && echo <ok>"}};
    emit("message",{turnId:"s:0",role:"assistant",responseId:"r1",content:"Checking",reasoning:"Considering",toolCalls:[bash]});
    emit("tool_start",{...bash,turnId:"s:0"});
    emit("tool_start",{turnId:"s:0",id:"browser",name:"browserNavigate",args:{url:"http://localhost:9000"}})`);
  await until('tool("shell")?.dataset.state === "running" && tool("browser")');
  // One closed line names the current work. Its calls and reasoning stay one click away.
  await evaluate('window.activity=tool("shell").closest(".tool-group"); window.heading=()=>activity.querySelector("summary").textContent');
  assert.ok(await evaluate('!activity.open && activity.classList.contains("running") && tool("browser").closest(".tool-group") === activity'));
  assert.match(await evaluate('heading()'), /and 1 more.* · 2 tool calls$/);
  await evaluate('activity.querySelector("summary").click()');
  assert.match(await evaluate('tool("shell").innerText'), /npm test && echo <ok>/);
  assert.ok(await evaluate('tool("shell").querySelector(".hljs-built_in") && !tool("shell").querySelector("ok")'));
  await evaluate('emit("approval",{id:"ask",callId:"shell",tool:"bash",args:{command:"npm test"}})');
  await until('q(".assistant #approval form") && tool("shell").innerText.includes("Waiting for approval")');
  assert.equal(await evaluate('tool("browser").dataset.state'), "running");
  assert.ok(await evaluate('activity.classList.contains("waiting") && heading().startsWith("Waiting for approval")'));
  await evaluate('emit("approval_closed",{id:"ask",allow:true})');
  await until('tool("shell").dataset.state==="running" && !q("#approval form") && !activity.classList.contains("waiting")');
  await evaluate('activity.querySelector("summary").click()');
  await evaluate(`const result={exitCode:0, stdout:"verbose text",stderr:""};
    emit("tool_end",{turnId:"s:0",id:"shell",tool:"bash",result});
    emit("message",{turnId:"s:0",role:"tool",toolCallId:"shell",content:JSON.stringify(result)});
    emit("tool_error",{id:"browser",turnId:"s:0",tool:"browserNavigate",error:"Failed",details:{outcome:"connection_refused"}});
    for (const exitCode of [1,124,130]) {
      const id = "call"+exitCode;
      emit("tool_start",{turnId:"s:0",id,name:"bash",args:{command:"exit "+exitCode}});
      emit("tool_end",{turnId:"s:0",id,tool:"bash",result:{exitCode}});
    }
    emit("turn_start",{turnId:"s:0",cause:"continue"});
    emit("message_start",{responseId:"r2",turnId:"s:0"});
    emit("model_usage",{providerName:"Fixture",actualModel:"second"});
    emit("message_delta",{responseId:"r2",delta:"All done"})`);
  await until('q(".pending-stage")?.textContent.includes("All done")');
  assert.ok(await evaluate('firstHeader === q(".assistant header") && firstHeader.textContent.includes("Fixture / Second")'));
  assert.equal(await evaluate('document.querySelectorAll(".message.assistant header").length'), 1);
  assert.equal(await evaluate('document.querySelectorAll(".assistant .tool-status").length'), 5);
  assert.deepEqual(await evaluate('["shell","browser","call1","call124","call130"].map(id=>tool(id).querySelector(".tool-state").textContent)'),
    ["Completed · exit 0", "Failed · connection_refused", "Failed · exit 1", "Timed out · exit 124", "Stopped · exit 130"]);
  // Failures are counted apart from stopped calls and never reopen what the reader closed.
  assert.ok(await evaluate('!activity.open && !activity.matches(".running, .waiting") && activity.dataset.startedAt === undefined'));
  assert.match(await evaluate('heading()'), /^Worked for .+ · 5 tool calls · \d failed · 1 stopped$/);
  assert.ok(await evaluate('!tool("shell").open && !tool("shell").innerText.includes("verbose text") && tool("shell").textContent.includes("verbose text")'));
  await evaluate('submit("Keep this guidance")');
  await until('q("#guidance [data-status=sending]")?.textContent.includes("Keep this guidance")');
  await evaluate('emit("guidance",{id:"missed",status:"queued",text:"Keep this guidance",position:1})');
  await until('q("#guidance [data-status=queued]")');
  await evaluate(`emit("guidance",{id:"missed",status:"not_delivered",reason:"max_turns"});
    ack();
    emit("message",{turnId:"s:0",responseId:"r2",role:"assistant",content:"All done"});
    emit("tool_start",{turnId:"s:0",id:"unfinished",name:"bash",args:{command:"sleep 1"}});
    emit("finished",{code:0,stopped:true}); finish()`);
  await until('!q("#runtime").disabled && q("#guidance [data-status=not_delivered]")');
  assert.match(await evaluate('q("#guidance").innerText'), /Keep this guidance[\s\S]*Not delivered · Turn limit reached/);
  assert.equal(await evaluate('tool("unfinished").dataset.state'), "stopped");
  await evaluate('q("#guidance button").click()');
  assert.equal(await evaluate('q("#prompt").value'), "Keep this guidance");
});

test("chat detects Markdown, preserves plain prose and labels copyable fenced code", threadBrowser, async t => {
  const prose = "Hello, user_name! 2 * 3 = 6.\n\nSee https://example.com or <b>literal</b>.";
  const languages = ["js", "ts", "py", "bash", "json", "md", "custom-lang"];
  const source = ["## Samples", ...languages.map(lang => "```" + lang + "\nconst value = '<tag>';\n```")].join("\n\n");
  const { evaluate, until } = await threadPage(t, async create => {
    const session = await create("Message formats");
    const save = (role, content) => appendSessionEvent(session, { type: role, role, content });
    await save("user", "Check my message");
    await save("assistant", prose);
    await save("user", "Show **samples**");
    await save("assistant", source);
    await save("user", "One more");
    await save("assistant", "```py\nprint(123)\n```");
    await save("user", "Incomplete");
    await save("assistant", "Partial response");
    await appendSessionEvent(session, { type: "meta", runtimeState: "failed" });
  });
  await evaluate('q(".session").click()');
  await until('q(".chat-turn .code-head")');
  assert.equal(await evaluate(`(() => {
    const body = q(".assistant-response .chat-text").cloneNode(true);
    for (const chip of body.querySelectorAll(".chat-link")) chip.replaceWith(chip.title);
    return body.textContent;
  })()`), prose);
  assert.ok(await evaluate('!q(".chat-turn:first-child :is(.markdown-card, .markdown, .markdown-modes, .markdown-source, b)")'));
  assert.ok(await evaluate('q(".user .markdown strong").textContent === "samples"'));
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".code-language"), n => n.textContent)'),
    ["JavaScript", "TypeScript", "Python", "Bash", "JSON", "custom-lang", "Python"]);
  assert.equal(await evaluate('document.querySelectorAll(".code-language svg use").length'), 6);
  assert.ok(await evaluate('q(".assistant-response h2").textContent === "Samples" && !q(".code-block tag")'));
  await evaluate(`window.penguinDesktop = {copyCode: text => window.copied = text};
    q(".code-language[data-language=custom-lang]").closest(".code-head").querySelector("[data-code-action=copy]").click()`);
  assert.equal(await evaluate("window.copied.trim()"), "const value = '<tag>';");
  assert.ok(await evaluate('document.querySelectorAll(".markdown-card").length === 1 && !q(".message-actions .markdown-modes")'));
  assert.ok(await evaluate(`[...document.querySelectorAll(".standalone-code")].at(-1).querySelector(".code-language").textContent === "Python" &&
    ![...document.querySelectorAll(".standalone-code")].some(node => node.closest(".markdown-card"))`));
  const fence = "const value = '<tag>';";
  await evaluate(`window.card = q(".markdown-card");
    card.querySelector('[aria-label="Copy Markdown"]').click();
    card.querySelector(".markdown-header .markdown-modes button:last-child").click()`);
  assert.equal(await evaluate("window.copied"), fence);
  assert.ok(await evaluate('card === q(".markdown-card") && !card.querySelector(":scope > .markdown-source").hidden'));
  assert.equal(await evaluate('card.querySelector(":scope > .markdown-source").textContent'), fence);
  assert.ok(await evaluate('card.querySelector(":scope > .markdown").hidden && !card.querySelector("h2")'));
  await evaluate('card.querySelector(".markdown-modes button:first-child").click()');
  assert.ok(await evaluate('!card.querySelector(":scope > .markdown").hidden && card.querySelector(":scope > .markdown-source").hidden'));
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".chat-turn"), n => n.querySelectorAll("[data-run-action]").length)'),
    [2, 2, 2, 0]);
});

test("fenced code without a language is colored when it clearly is code, command output stays plain", threadBrowser, async t => {
  const code = "```\nfunction hello(name) {\n  return \"Hallo \" + name;\n}\n```";
  const output = "```\n[main c663ce8] Remove notes.md\n 1 file changed, 6 deletions(-)\n```";
  const { evaluate, until } = await threadPage(t, async create => {
    const session = await create("Unlabeled code");
    await appendSessionEvent(session, { type: "user", role: "user", content: "Show code" });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: code + "\n\nAnd the commit:\n\n" + output });
  });
  await evaluate('q(".session").click()');
  await until('document.querySelectorAll(".code-block").length === 2');
  assert.ok(await evaluate('!!document.querySelectorAll(".code-block")[0].querySelector("code [class^=hljs-]")'));
  assert.ok(await evaluate('!document.querySelectorAll(".code-block")[1].querySelector("code [class^=hljs-]")'));
  assert.equal(await evaluate('document.querySelectorAll(".code-block")[0].querySelector(".code-language").textContent'), "Code");
});

test("structured Markdown without a Markdown fence stays an ordinary message after reopening", threadBrowser, async t => {
  const rust = "```rust\nfn main() {}\n```";
  const documents = ["# Heading", "- One\n- Two", "| A | B |\n|---|---|\n| 1 | 2 |", "> Quote",
    "[Reference](https://example.com)", "First\n\n---\n\nLast", "Example:\n\n" + rust];
  const { evaluate, until, send } = await threadPage(t, async create => {
    const session = await create("Document detection");
    const save = (role, content, extra) => appendSessionEvent(session, { type: role, role, content, ...extra });
    for (const text of documents) {
      await save("user", "Show document");
      await save("assistant", text);
    }
    await save("user", "```bash\necho hello\n```");
    await save("assistant", "Checking **now**.", { tool_calls: [{ id: "rust", name: "bash", args: { command: "example" } }] });
    await save("tool", JSON.stringify({ exitCode: 0, stdout: rust }), { tool_call_id: "rust" });
    await save("assistant", "Done.");
  });
  for (const width of [1100, 360]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 700, deviceScaleFactor: 1, mobile: false });
    await evaluate('document.querySelector(".session").click()');
    await until('document.querySelector(".tool-status")');
    assert.ok(await evaluate('!document.querySelector(".markdown-card, .markdown-modes, .markdown-source, .document-prose")'));
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".chat-turn"), turn =>
      turn.querySelector(".assistant-response > .markdown")?.firstElementChild.tagName).slice(0, ${documents.length})`),
      ["H1", "UL", "TABLE", "BLOCKQUOTE", "P", "P", "P"]);
    assert.ok(await evaluate(`[...document.querySelectorAll(".chat-turn")].slice(0, ${documents.length}).every(turn =>
      !turn.querySelector(".message-actions .save-artifact") && turn.querySelector('.message-actions [aria-label="Copy message"]'))`));
    assert.ok(await evaluate(`document.querySelector(".assistant-response > .markdown hr") &&
      document.querySelector(".assistant-response > .markdown a[href]")`));
    const layout = await evaluate(`(() => {
      const block = document.querySelector(".message.user .standalone-code .code-block");
      const turn = block.closest(".chat-turn");
      return { width: block.clientWidth, available: turn.clientWidth,
        overflow: block.scrollWidth - block.clientWidth, header: block.querySelector(".code-head").offsetHeight };
    })()`);
    assert.ok(layout.width >= Math.min(650, layout.available * 0.91) - 4, JSON.stringify(layout));
    assert.ok(layout.width <= layout.available && layout.overflow <= 1, JSON.stringify(layout));
    if (width === 1100) assert.ok(layout.header < 60, JSON.stringify(layout));
    for (const container of [".assistant-response > .markdown", ".tool-output .standalone-code"]) {
      assert.ok(await evaluate(`(() => {
        const block = document.querySelector("${container} .code-block");
        return block?.querySelector(".code-language")?.textContent === "Rust" &&
          block.querySelector("use").getAttribute("href") === "#i-rust" &&
          block.querySelector("code").textContent.trim() === "fn main() {}" && !!block.querySelector("button");
      })()`));
    }
    if (width === 1100) {
      await send("Page.reload");
      await until('!window.q && document.querySelector(".session")');
    }
  }
});

test("one Markdown surface owns both views, keyboard focus and icon-only code actions", threadBrowser, async t => {
  const source = "# Example\n\nRead this.\n\n```rust\nfn main() {}\n```";
  const { evaluate, until, send } = await threadPage(t, async create => {
    const session = await create("Document frame");
    for (const content of ["Just prose.", "Klar, hier ein kleines Markdown-Beispiel:\n\n````markdown\n" + source + "\n````", "```js\nlet i = 0;\n```"]) {
      await appendSessionEvent(session, { type: "user", role: "user", content: "Show me" });
      await appendSessionEvent(session, { type: "assistant", role: "assistant", content });
    }
  });
  await evaluate('q(".session").click()');
  await until('q(".markdown-card h1") && q(".standalone-code") && q(".save-artifact")');
  await evaluate(`window.frameCard=q(".markdown-card"); window.toolbar=frameCard.querySelector(":scope > header");
    window.penguinDesktop={copyCode:text=>window.copied=text}; void 0`);
  assert.ok(await evaluate(`!q(".chat-turn:first-child :is(.markdown-card,.markdown-modes)") &&
    !q(".standalone-code .markdown-card") &&
    q(".chat-turn:last-child .assistant .message-actions [aria-label='Copy message']") &&
    document.querySelectorAll(".chat-turn:last-child .assistant [aria-label='Copy message']").length === 1`));
  assert.deepEqual(await evaluate(`[".markdown-card",".markdown-modes",".code-block",".markdown-header",
    '[aria-label="Copy Markdown"]','[aria-label="Copy code"]',".save-artifact"].map(s=>frameCard.parentElement.querySelectorAll(s).length)`),
    [1, 1, 1, 1, 1, 1, 1]);
  assert.ok(await evaluate(`frameCard.parentElement.matches(".assistant-response") &&
    frameCard.previousElementSibling.textContent.includes("Klar, hier ein kleines Markdown-Beispiel:") &&
    !frameCard.textContent.includes("Klar,") && !frameCard.querySelector(".code-language[data-language=markdown]") &&
    toolbar.querySelector(".markdown-modes + [aria-label='Copy Markdown']") && !toolbar.querySelector(".save-artifact") &&
    frameCard.querySelector(".code-language[data-language=rust]") && frameCard.querySelector("code .hljs-keyword") &&
    getComputedStyle(frameCard).boxShadow === "none" &&
    getComputedStyle(frameCard).backgroundColor === getComputedStyle(q(".code-block")).backgroundColor`));
  const codeActions = await evaluate(`(() => {
    const head = frameCard.querySelector(".code-block .code-head");
    const group = head.querySelector(".code-actions");
    const meta = head.querySelector(".code-meta").getBoundingClientRect();
    const box = group.getBoundingClientRect(), headBox = head.getBoundingClientRect();
    return { justify: getComputedStyle(group).justifyContent, rightGap: headBox.right - box.right,
      leftGap: box.left - meta.right, controls: [...group.querySelectorAll("button")].map(control => {
        const rect = control.getBoundingClientRect();
        const glyph = control.querySelector("svg.icon-svg use")?.getAttribute("href");
        return { name: control.dataset.codeAction, classes: [...control.classList],
          label: control.getAttribute("aria-label"), title: control.title, text: control.textContent.trim(),
          glyph, symbol: !!document.querySelector(glyph ?? "#missing"),
          inside: rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5 && rect.width > 0 && rect.height > 0 };
      }) };
  })()`);
  assert.deepEqual(codeActions.controls.map(control => control.name), ["copy", "wrap", "insert"]);
  for (const control of codeActions.controls) {
    assert.ok(control.label, JSON.stringify(control));
    assert.equal(control.title, control.label, "the title repeats the accessible label");
    assert.equal(control.text, "", "code actions are icon-only");
    assert.deepEqual(control.classes, [control.name === "copy" ? "msg-action" : "quiet-button"]);
    assert.match(control.glyph, /^#i-/);
    assert.ok(control.symbol, "the icon is drawn: " + JSON.stringify(control));
    assert.ok(control.inside, JSON.stringify(control));
  }
  assert.equal(codeActions.justify, "flex-end");
  assert.ok(codeActions.rightGap >= 0 && codeActions.rightGap <= 10, JSON.stringify(codeActions));
  assert.ok(codeActions.leftGap >= 0, "the actions sit after the code meta: " + JSON.stringify(codeActions));
  for (const width of [1100, 360]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 700, deviceScaleFactor: 1, mobile: false });
    assert.ok(await evaluate(`toolbar.scrollWidth <= toolbar.clientWidth && [...toolbar.querySelectorAll("button")].every(b =>
      b.getBoundingClientRect().right <= toolbar.getBoundingClientRect().right)`));
    await evaluate('toolbar.querySelector(".markdown-modes button").focus()');
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    assert.ok(await evaluate(`(() => {
      const focused=document.activeElement, style=getComputedStyle(focused);
      return focused.matches(".markdown-modes button:last-child:focus-visible") && style.outlineWidth==="2px" &&
        style.outlineColor==="rgb(255, 255, 255)" && style.boxShadow.includes("rgb(16, 17, 20)");
    })()`));
    await evaluate('document.activeElement.click()');
    assert.equal(await evaluate('frameCard.querySelector(":scope > .markdown-source").innerText'), source);
    assert.ok(await evaluate('frameCard === q(".markdown-card") && frameCard.querySelector(":scope > .markdown").hidden'));
    await evaluate('toolbar.querySelector(".markdown-modes button").click()');
    assert.ok(await evaluate('frameCard.querySelector(":scope > .markdown-source").hidden && !frameCard.querySelector(":scope > .markdown").hidden'));
  }
  for (const [label, expected] of [["Copy Markdown", source], ["Copy code", "fn main() {}"]]) {
    assert.ok(await evaluate(`(() => {
      const control = frameCard.querySelector('[aria-label="${label}"]');
      if (control.textContent || control.querySelector("use").getAttribute("href") !== "#i-copy") return false;
      control.click();
      return true;
    })()`));
    assert.equal(await evaluate("window.copied.trim()"), expected);
  }
  await until('q(".artifact-menu summary")');
  await evaluate('q(".artifact-menu summary").click()');
  assert.ok(await evaluate('q(".artifact-menu[open] .save-artifact").getBoundingClientRect().width > 0'));
  await evaluate('q(".artifact-menu .save-artifact").click()');
  await until('q("#artifact-body .markdown h1")?.textContent === "Example"');
  assert.ok(await evaluate('!q("#artifact-body").textContent.includes("Klar,") && !q(".save-artifact")'));
  await evaluate("window.beforeReload = true");
  await send("Page.reload");
  await until('!window.beforeReload && document.querySelector(".session")');
  await evaluate('document.querySelector(".session").click()');
  await until('document.querySelector(".markdown-card") && document.querySelector(".document-row")');
  assert.ok(await evaluate('!document.querySelector(".save-artifact, .artifact-menu:not([hidden])")'));
});

test("only explicit Markdown fences become document surfaces; surrounding prose stays in the chat", threadBrowser, async t => {
  const skill = "---\nname: example-skill\ndescription: Use when asked for an example.\n---\n\n# Example Skill\n\n## When to use\n- The user asks for X\n- Code in area Y changes";
  const short = "# Short note\n\n1. First step\n2. Second step";
  const responses = [
    "Sure. Here is a `SKILL.md` template:\n\n```markdown\n" + skill + "\n```\n\nA few rules that matter:\n\n- `description` is what the agent sees first.\n- Keep it short.",
    "As a smaller file:\n\n```md\n" + short + "\n```",
    "Run `npm test` before you commit, then check the **summary**.",
    "Example:\n\n```js\nconst answer = 42;\n```\n\nThat prints nothing.",
  ];
  const { evaluate, until, send } = await threadPage(t, async create => {
    const session = await create("Fenced documents");
    for (const content of responses) {
      await appendSessionEvent(session, { type: "user", role: "user", content: "Show me" });
      await appendSessionEvent(session, { type: "assistant", role: "assistant", content });
    }
  });
  const turn = index => `document.querySelectorAll(".chat-turn")[${index}]`;
  for (const pass of ["opened", "reopened"]) {
    await evaluate('document.querySelector(".session").click()');
    await until('document.querySelectorAll(".chat-turn").length === 4 && document.querySelector(".markdown-card h2")');
    await evaluate("window.penguinDesktop = {copyCode: text => window.copied = text}; void 0");
    // Only the two explicit Markdown fences are framed, one per response.
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".chat-turn"), turn => turn.querySelectorAll(".markdown-card").length)`),
      [1, 1, 0, 0], pass);
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".markdown-card > .markdown-source"), n => n.textContent)'), [skill, short]);
    // Introductory and explanatory prose are ordinary chat siblings of the surface.
    assert.ok(await evaluate(`(() => {
      const card = ${turn(0)}.querySelector(".markdown-card");
      const before = card.previousElementSibling, after = card.nextElementSibling;
      return card.parentElement.matches(".assistant-response") &&
        before.matches(".document-prose.markdown") && before.textContent.trim() === "Sure. Here is a SKILL.md template:" &&
        before.querySelector("code").textContent === "SKILL.md" &&
        after.matches(".document-prose.markdown") && after.querySelector("ul li code").textContent === "description" &&
        !card.textContent.includes("Sure. Here is") && !card.textContent.includes("A few rules") &&
        card.querySelector(":scope > .markdown h1").textContent === "Example Skill" &&
        card.querySelector(":scope > .markdown h2").textContent === "When to use" &&
        card.querySelectorAll(":scope > .markdown ul li").length === 2 && card.querySelectorAll(":scope > .markdown h2").length === 1 &&
        card.querySelector(":scope > .markdown > .code-block:first-child code").textContent.trim() ===
          "name: example-skill\\ndescription: Use when asked for an example.";
    })()`), pass);
    // Icon-only views stay in the header. Saving belongs to response actions.
    await until('document.querySelectorAll(".artifact-menu:not([hidden])").length === 2');
    assert.ok(await evaluate(`[...document.querySelectorAll(".markdown-card")].every(card => {
      const header = card.querySelector(":scope > .markdown-header");
      const copy = header.querySelector('[aria-label="Copy Markdown"]');
      return header === card.firstElementChild && header.querySelector(".markdown-title svg") &&
        Array.from(header.querySelectorAll(".markdown-modes button"), b =>
          !b.textContent && b.querySelector("svg") && b.title === b.ariaLabel && b.title).join("/") === "Formatted/Raw" &&
        copy && !copy.textContent && copy.querySelector("use").getAttribute("href") === "#i-copy" &&
        !header.querySelector(".save-artifact") &&
        card.parentElement.querySelector(":scope > .message-actions .artifact-menu .save-artifact")?.textContent === "Save as artifact" &&
        header.scrollWidth <= header.clientWidth;
    })`), pass);
    // The md fence keeps its own prose outside; it is the only content after it.
    assert.ok(await evaluate(`(() => {
      const card = ${turn(1)}.querySelector(".markdown-card");
      return card.previousElementSibling.textContent.trim() === "As a smaller file:" && !card.nextElementSibling?.matches(".document-prose") &&
        card.querySelector(":scope > .markdown h1").textContent === "Short note" && card.querySelectorAll(":scope > .markdown ol li").length === 2;
    })()`), pass);
    // Prose with inline code and a JavaScript fence stay ordinary messages.
    assert.ok(await evaluate(`(() => {
      const prose = ${turn(2)}.querySelector(".assistant-response");
      const code = ${turn(3)}.querySelector(".assistant-response");
      return !prose.querySelector(".markdown-card, .markdown-modes, .document-prose") &&
        prose.querySelector(":scope > .markdown code").textContent === "npm test" &&
        !prose.querySelector(".message-actions .save-artifact") && prose.querySelector('.message-actions [aria-label="Copy message"]') &&
        !code.querySelector(".markdown-card, .markdown-modes, .document-prose") &&
        code.querySelector(":scope > .markdown .code-block .code-language").dataset.language === "javascript" &&
        code.querySelector(":scope > .markdown").textContent.includes("That prints nothing.");
    })()`), pass);
    // Raw shows exactly the fence source inside the same surface; prose is untouched.
    await evaluate(`window.skillCard = ${turn(0)}.querySelector(".markdown-card");
      skillCard.querySelector(".markdown-modes button:last-child").click()`);
    assert.ok(await evaluate(`skillCard.querySelector(":scope > .markdown").hidden &&
      !skillCard.querySelector(":scope > .markdown-source").hidden &&
      skillCard.querySelector(":scope > .markdown-source").textContent === ${JSON.stringify(skill)} &&
      skillCard.querySelector(".markdown-modes button:last-child").getAttribute("aria-pressed") === "true" &&
      !skillCard.previousElementSibling.hidden && !skillCard.nextElementSibling.hidden &&
      !${turn(1)}.querySelector(".markdown-card > .markdown").hidden`));
    await evaluate('skillCard.querySelector(".markdown-modes button").click(); skillCard.querySelector("[aria-label=\'Copy Markdown\']").click()');
    assert.equal(await evaluate("window.copied"), skill);
    assert.ok(await evaluate('!skillCard.querySelector(":scope > .markdown").hidden && skillCard.querySelector(":scope > .markdown-source").hidden'));
    if (pass === "opened") {
      await send("Page.reload");
      await until('!window.q && document.querySelector(".session")');
    }
  }
  await evaluate('skillCard.parentElement.querySelector(".save-artifact").click()');
  await until('document.querySelector("#artifact-body .markdown")?.textContent.includes("Example Skill")');
  assert.ok(await evaluate(`!document.querySelector("#artifact-body").textContent.includes("Sure. Here is") &&
    !document.querySelector("#artifact-body").textContent.includes("A few rules")`));
});

test("queued guidance cancels, delivers and restores the same turns after reload", threadBrowser, async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let requests = 0;
  const provider = createServer(async (req, res) => {
    for await (const chunk of req) { /* drain */ }
    const index = requests++;
    await gates[index]?.promise;
    const message = index === 0 ? { content: "Checking files", tool_calls: [{ id: "list", type: "function",
      function: { name: "listFiles", arguments: '{"path":"."}' } }] } : { content: "# Finished with guidance" };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [
      { message, finish_reason: index === 0 ? "tool_calls" : "stop" },
    ] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { for (const gate of gates) gate.resolve(); provider.closeAllConnections(); provider.close(); });
  const { send, evaluate, until } = await threadPage(t, async (create, { home }) => {
    await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, model: { name: "fixture",
      provider: "openai-compatible", baseUrl: `http://127.0.0.1:${provider.address().port}/v1` } }));
    await create("Guided");
  });
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]") && !q("#runtime").disabled');
  // The runtime picker is available before the session's model settings finish loading.
  await evaluate('q("#prompt").value="Look around"; q("#prompt").dispatchEvent(new Event("input", { bubbles: true }))');
  await until('!q("#send").disabled');
  await evaluate('window.submit = text => {q("#prompt").value=text; q("#composer").requestSubmit()}; submit("Look around")');
  await waitFor(() => requests > 0, "first provider request");
  await until('q("#response-announcement[role=status]").textContent === "Response started"');
  assert.ok(await evaluate(`!q("#messages").closest('[aria-live], [role="log"], [role="status"]') &&
    !q("#run-timing[role=status], #run-status[role=status]")`));
  await until('q("#send-hint").textContent.includes("queue guidance")');
  await evaluate('submit("Cancel this")');
  await until('q("#guidance [data-guidance-id] button") && !q("#prompt").value');
  assert.match(await evaluate('q("#guidance").innerText'), /Queued for the next step/);
  assert.equal(await evaluate('q("#action-announcement").textContent'), "Guidance · Queued for the next step");
  await evaluate('q("#guidance button").click()');
  await until('q("#guidance [data-status=cancelled]")');
  for (const text of ["First note", "Second note"]) {
    await evaluate(`submit("${text}")`);
    await until(`q("#guidance").textContent.includes("${text}") && !q("#prompt").value`);
  }
  assert.equal(await evaluate('q("#guidance").childElementCount'), 3);
  gates[0].resolve();
  await until('q(".chat-turn:last-child .pending") && document.querySelectorAll(".guidance-delivered").length === 2');
  const structure = `[...document.querySelectorAll(".chat-turn")].map(turn => [turn.dataset.turnId,
    turn.querySelector(".user .chat-text").textContent, turn.querySelectorAll(".assistant > header").length,
    turn.querySelectorAll(".assistant .tool-status").length])`;
  const footer = `Array.from(document.querySelectorAll("#messages [data-run-action]"), button =>
    [button.getAttribute("aria-label"), !!button.closest(".chat-turn:last-child .assistant-response:last-child .run-actions")])`;
  assert.deepEqual(await evaluate(footer), []);
  const live = await evaluate(structure);
  assert.deepEqual(live.map(turn => turn.slice(1)), [["Look around", 1, 1], ["First note", 0, 0], ["Second note", 1, 0]]);
  assert.equal(await evaluate('q("#guidance").childElementCount'), 1);
  await evaluate('q(".tool-group").open=true; q(".tool-status").open=true');
  gates[1].resolve();
  await until('!q("#runtime").disabled && q("#messages").textContent.includes("Finished with guidance")');
  assert.ok(await evaluate('q(".tool-group[open] .tool-status[open]")'));
  assert.deepEqual(await evaluate(structure), live);
  assert.equal(await evaluate('document.querySelector(".chat-turn:last-child .assistant-response > .markdown h1").textContent'), "Finished with guidance");
  assert.deepEqual(await evaluate(footer), [["Regenerate this response", true], ["Start new session with this message", true]]);
  await until('q("#response-announcement").textContent === "Response complete"');
  assert.match(await evaluate('q("#guidance").textContent'), /Cancel this/);
  await send("Page.reload");
  await until('!window.q && document.querySelector(".session")');
  await evaluate('document.querySelector(".session").click()');
  await until('document.querySelector(".chat-turn:last-child .assistant-response")');
  assert.deepEqual(await evaluate(structure), live);
  assert.equal(await evaluate('document.querySelector(".chat-turn:last-child .assistant-response > .markdown h1").textContent'), "Finished with guidance");
  assert.deepEqual(await evaluate(footer), [["Regenerate this response", true], ["Start new session with this message", true]]);
  assert.doesNotMatch(await evaluate('document.querySelector("#messages").textContent'), /Cancel this/);
});

test("turn renderer replays saved Bash and browser outcomes with or without turn IDs", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const session = await create("Stored turns");
    const save = (role, content, extra) => appendSessionEvent(session, { type: role, role, content, ...extra });
    await save("user", "Check build");
    await save("assistant", "Testing", { responseModel: "First", tool_calls: [
      { id: "cmd", name: "bash", args: { command: "npm test" } },
      { id: "page", name: "browserPreview", args: { path: "index.html" } },
    ] });
    await save("tool", JSON.stringify({ exitCode: 124, stderr: "long output" }), { tool_call_id: "cmd" });
    await save("tool", JSON.stringify({ error: "Unavailable", details: { outcome: "preview_unavailable" } }), { tool_call_id: "page" });
    await save("assistant", "", { reasoning: "Trying again", tool_calls: [{ id: "retry", name: "bash", args: { command: "npm run check" } }] });
    await save("tool", JSON.stringify({ exitCode: 130 }), { tool_call_id: "retry" });
    await save("assistant", "Stopped testing", { responseModel: "Last" });
    await save("user", "Summarize");
    await save("assistant", "Summary");
  });
  for (const legacy of [false, true]) {
    if (legacy) {
      await evaluate(`q("#new").click();
        const original = window.fetch;
        window.fetch = async (path, opts) => {
          const response = await original(path, opts);
          if (!path.startsWith("/api/sessions/")) return response;
          const session = await response.json();
          for (const item of session.timeline) { delete item.turnId; delete item.display; }
          return Response.json(session);
        }; void 0`);
    }
    await evaluate('q(".session").click()');
    await until('q(".chat-turn:last-child .assistant-response")?.textContent.includes("Summary")');
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".chat-turn"), t =>
      [t.querySelectorAll(".assistant header").length, t.querySelectorAll(".tool-status").length])`), [[1, 3], [1, 0]]);
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll(".chat-turn"), turn =>
      [turn.querySelectorAll("[data-run-action]").length,
        turn.querySelectorAll(".assistant-response:last-child .run-actions [data-run-action]").length])`), [[2, 2], [2, 2]]);
    assert.equal(await evaluate('q(".response-model").textContent'), "Last");
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".tool-state"), s => s.textContent)'),
      ["Timed out · exit 124", "Failed · preview_unavailable", "Stopped · exit 130"]);
    assert.ok(await evaluate('!q(".tool-status[open]") && q(".tool-label").textContent.includes("npm test")'));
  }
});

test("Sidechat streams, stops and clears independently of a running chat across panel sizes", threadBrowser, async t => {
  const main = Promise.withResolvers();
  const provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const prompt = JSON.parse(body).messages.at(-1).content;
    if (prompt === "Main task") await main.promise;
    if (prompt === "Explain") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const content of ["First part. ", "Second part. "]) {
        res.write("data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n");
      }
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: prompt === "Main task" ? "Main answer" : "Separate answer" }, finish_reason: "stop" }],
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { main.resolve(); provider.closeAllConnections(); provider.close(); });
  const { send, evaluate, until } = await threadPage(t, async (create, { home }) => {
    await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, model: { name: "fixture",
      provider: "openai-compatible", baseUrl: `http://127.0.0.1:${provider.address().port}/v1` } }));
    await create("Parallel chat");
  });
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]") && q("#effort-choices").ariaBusy === "false"');
  await evaluate(`window.paths=[]; const original = window.fetch;
    window.fetch=(url,init)=>{paths.push(url);return original(url,init)};
    q("#prompt").value="Main task"; q("#composer").requestSubmit();
    window.ask = text => {
      q("#sidechat-input").value=text; q("#sidechat-input").dispatchEvent(new Event("input"));
      q("#sidechat-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));
    }`);
  await until('q(".pending") && q("#send-hint").innerText.includes("queue guidance")');
  await evaluate('q("#activity-toggle").click();q("#tab-sidechat").click()');
  await until('!q("#sidechat-input").disabled && q(".sc-empty")');
  assert.match(await evaluate('q("#sidechat-model").innerText'), /fixture/i);
  await evaluate('q("#prompt").value="Main draft"; ask("Explain")');
  await until('q(".sc-stream")?.innerText.includes("Second part") || !q("#sidechat-error").hidden');
  assert.equal(await evaluate('q("#sidechat-error").innerText'), "");
  assert.equal(await evaluate('q(".sc-stream").textContent.trim()'), "First part. Second part.");
  assert.match(await evaluate('q(".sc-user small").innerText'), /Saved through event .*run in progress/);
  assert.ok(await evaluate('q("#sidechat-clear").disabled && q("#prompt").value==="Main draft"'));
  await evaluate('q("#workbench-close").click(); q("#activity-toggle").click()');
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 560, deviceScaleFactor: 1, mobile: false });
  await until('q("#sidechat-stop").getBoundingClientRect().right <= innerWidth && !q("#sidechat-stop").disabled');
  assert.ok(await evaluate('q("#sidechat-history").clientHeight>80 && q("#panel-sidechat").scrollWidth<=q("#workbench").clientWidth'));
  await evaluate('q("#sidechat-stop").click()');
  await until('q(".sc-assistant")?.innerText.includes("Reply stopped") && !q("#sidechat-input").disabled && !q("#sidechat-clear").disabled');
  await evaluate('ask("Separate question")');
  await until('q("#sidechat-history").innerText.includes("Separate answer") && !q("#sidechat-clear").disabled');
  assert.ok(await evaluate('q(".pending") && !q("#messages").textContent.includes("Separate") && paths.some(p=>p.endsWith("/sidechat/stop")) && !paths.includes("/api/stop") && !paths.includes("/api/steer")'));
  main.resolve();
  await until('q("#messages").textContent.includes("Main answer") && !q("#runtime").disabled');
  await evaluate('q("#new").click()');
  await until('q("#workbench").hidden');
  await evaluate('q("#activity-toggle").click()');
  await until('!q(".sc-user") && q("#sidechat-input").disabled');
  await evaluate('q("#workbench-back").click()');
  await until('q("#workbench").hidden');
  await evaluate('q(".session").click()');
  await until('q("#breadcrumb").textContent === "Parallel chat"');
  await evaluate('q("#activity-toggle").click()');
  await until('q("#sidechat-history").textContent.includes("Separate answer") && !q("#sidechat-clear").disabled');
  await evaluate('q("#sidechat-clear").click();q("#sidechat-delete").click()');
  await until('q(".sc-empty") && !q(".sc-user")');
  assert.match(await evaluate('q("#messages").textContent'), /Main answer/);
});

test("global Enter submits one ready draft and respects menus, IME, editors and Shift", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, async create => { await create("Keyboard"); });
  await evaluate(`window.runs=0;
    const originalFetch = window.fetch;
    window.fetch = (path, options) => {
      if (path !== "/api/run") return originalFetch(path, options);
      runs++;
      return new Response(new ReadableStream({ start(controller) {
        const emit = (type, data) => controller.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
        emit("started", { id: "keyboard-run" });
        emit("message", { role: "user", content: "Valid draft" });
        emit("finished", { code: 0, stopped: false });
        controller.close();
      } }));
    };
    window.enter=(node, options={})=>node.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true,...options}));
    enter(document.body);
    q("#prompt").value="Valid draft"; q("#prompt").dispatchEvent(new Event("input"))`);
  await until('!q("#send").disabled');
  await evaluate(`enter(q("#search")); enter(q("#new")); enter(q("#sidechat-input"));
    const edit = document.createElement("div");edit.contentEditable="true";document.body.append(edit);enter(edit);edit.remove();
    enter(document.body,{isComposing:true}); enter(document.body,{repeat:true});
    document.body.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true}));enter(document.body);
    document.body.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true}));
    q("#model-picker").open=true; enter(document.body); q("#model-picker").open=false;
    q("#dialog").showModal(); enter(document.body); q("#dialog").close(); q("#prompt").focus();`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", text: "\r", code: "Enter", modifiers: 8, windowsVirtualKeyCode: 13 });
  assert.equal(await evaluate('runs'), 0);
  assert.match(await evaluate('q("#prompt").value'), /\n/);
  assert.equal(await evaluate('q("#prompt").blur();enter(document.body)'), false);
  await until('runs === 1 && !q("#runtime").disabled');
  await delay(100);
  assert.equal(await evaluate('runs'), 1);
});

test("send action verbs and modifier keys choose Send, Queue, Steer and after-run", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Steering verbs"); });
  await evaluate(`q(".session").click();
    window.steerCalls = [];
    const originalFetch = window.fetch;
    window.fetch = (path, options) => {
      if (path === "/api/steer") {
        const body = JSON.parse(options.body);
        steerCalls.push(body);
        return Response.json({ delivery: "queued", guidanceId: "g-" + steerCalls.length,
          mode: body.mode ?? "queue", text: body.text });
      }
      if (path !== "/api/run") return originalFetch(path, options);
      return new Response(new ReadableStream({ start(controller) {
        window.emitRun = (type, data) => controller.enqueue(new TextEncoder().encode(
          JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
        window.closeRun = () => controller.close();
        emitRun("started", { id: "verb-run", guidance: { mode: "queued" } });
        emitRun("steer_ready", {});
        emitRun("message", { role: "user", content: "Hold the run" });
      } }));
    };`);
  await until('q("#breadcrumb").textContent === "Steering verbs" && !q("#runtime").disabled && q("#effort-choices").ariaBusy === "false"');
  assert.equal(await evaluate('q("#send-label").textContent'), "Send");
  assert.equal(await evaluate('q("#send").getAttribute("aria-keyshortcuts")'), "Enter");
  assert.equal(await evaluate('q("#send-hint").innerText'), "Enter to send · / for commands");

  await evaluate('q("#prompt").value = "Hold the run"; q("#prompt").dispatchEvent(new Event("input")); q("#composer").requestSubmit()');
  await until('q("#send-label").textContent === "Queue" && q("#send-hint").innerText.includes("Steer")');
  assert.equal(await evaluate('q("#send").getAttribute("aria-keyshortcuts")'), "Enter Control+Enter Meta+Enter Alt+Enter");
  assert.ok(await evaluate(`(() => {
    const hint = q("#send-hint");
    return [...hint.querySelectorAll("kbd")].map(node => node.textContent).join("|") === "Enter|Ctrl+Enter|Alt+Enter" &&
      hint.innerText.includes("queue guidance for the next step") &&
      hint.innerText.includes("Ctrl+Enter Steer") && hint.innerText.includes("Alt+Enter Queue after run");
  })()`));

  await evaluate(`q("#prompt").value = "Queue this"; q("#prompt").dispatchEvent(new Event("input"));
    q("#prompt").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`);
  await until('steerCalls.length === 1 && !q("#prompt").value');
  assert.deepEqual(await evaluate("steerCalls[0]"), { id: "verb-run", text: "Queue this" });

  await evaluate(`q("#prompt").value = "Steer this"; q("#prompt").dispatchEvent(new Event("input"));
    q("#prompt").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }))`);
  await until('steerCalls.length === 2 && !q("#prompt").value');
  assert.deepEqual(await evaluate("steerCalls[1]"), { id: "verb-run", text: "Steer this", mode: "steer" });

  await evaluate(`q("#prompt").value = "After this"; q("#prompt").dispatchEvent(new Event("input"));
    q("#prompt").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true }))`);
  await until('q("#guidance").textContent.includes("After this") && q("#guidance").textContent.includes("Queued for after this run")');
  assert.equal(await evaluate("steerCalls.length"), 2);
  assert.equal(await evaluate('q("#prompt").value'), "");

  await evaluate('emitRun("finished", { code: 0, stopped: true }); closeRun()');
  await until('!q("#runtime").disabled && q("#send-label").textContent === "Send"');
  assert.equal(await evaluate('q("#send-hint").innerText'), "Enter to send · / for commands");
});

test("optimistic sends become failure cards that retry, edit, discard and protect drafts", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Delivery"); });
  await evaluate(`q(".session").click();
    window.runRequests = 0;
    const originalFetch = window.fetch;
    window.fetch = (path, options) => {
      if (path !== "/api/run") return originalFetch(path, options);
      runRequests++;
      return new Response(new ReadableStream({ start(controller) {
        window.emitRun = (type, data) => controller.enqueue(new TextEncoder().encode(
          JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
        window.closeRun = () => controller.close();
      } }));
    };`);
  await until('q("#breadcrumb").textContent === "Delivery" && !q("#runtime").disabled && q("#effort-choices").ariaBusy === "false"');
  const send = text => evaluate(`q("#prompt").value = ${JSON.stringify(text)};
    q("#prompt").dispatchEvent(new Event("input")); q("#composer").requestSubmit()`);

  await send("Unsent note");
  await until('runRequests === 1 && typeof window.emitRun === "function"');
  assert.ok(await evaluate(`q(".message.user.optimistic")?.textContent.includes("Unsent note") &&
    q(".message.user.optimistic small")?.textContent === "Sending…"`));
  await evaluate(`emitRun("started", { id: "failed-run" }); emitRun("error", "Provider rejected the request");
    emitRun("finished", { code: 1, stopped: false }); closeRun()`);
  await until(`q(".message.user.send-failure")?.textContent.includes("Message not sent") && !q("#runtime").disabled`);
  const failure = await evaluate(`(() => {
    const node = q(".message.user.send-failure");
    return {
      title: node.querySelector("strong").textContent,
      body: node.querySelector("p").textContent,
      error: node.querySelector("small").textContent,
      actions: [...node.querySelectorAll(".row-actions button")].map(button => button.textContent),
      optimistic: Boolean(q(".message.user.optimistic")),
      prompt: q("#prompt").value,
      alertHidden: q("#alert").hidden,
      alertRole: q("#alert").getAttribute("role"),
      alertText: q("#alert span").textContent,
      errorToast: Boolean(q("#toasts .toast[data-severity=error]")),
    };
  })()`);
  assert.match(failure.error, /Provider rejected the request/);
  assert.deepEqual({ ...failure, error: undefined }, {
    title: "Message not sent", body: "Unsent note", error: undefined,
    actions: ["Retry", "Edit", "Discard"], optimistic: false, prompt: "Unsent note",
    alertHidden: false, alertRole: "alert", alertText: "Provider rejected the request", errorToast: false,
  });

  await evaluate(`[...document.querySelectorAll(".message.user.send-failure .row-actions button")].find(button => button.textContent === "Edit").click()`);
  await until('!q(".message.user.send-failure") && q("#prompt").value === "Unsent note" && document.activeElement === q("#prompt")');
  assert.equal(await evaluate("runRequests"), 1);
  assert.equal(await evaluate('q("#alert").hidden'), true);

  await evaluate('q("#prompt").value = ""; q("#prompt").dispatchEvent(new Event("input"))');
  await send("Unsent note");
  await until('runRequests === 2');
  await evaluate(`emitRun("started", { id: "failed-run-2" }); emitRun("error", "Still offline");
    emitRun("finished", { code: 1, stopped: false }); closeRun()`);
  await until(`q(".message.user.send-failure")?.textContent.includes("Still offline") && !q("#runtime").disabled`);
  await evaluate(`q("#prompt").value = "Keep my new draft"; q("#prompt").dispatchEvent(new Event("input"));
    [...document.querySelectorAll(".message.user.send-failure .row-actions button")].find(button => button.textContent === "Retry").click()`);
  await until(`q("#toasts .toast[data-severity=warning]")?.textContent.includes("Save or send your current draft before restoring this message.")`);
  assert.ok(await evaluate(`q("#toasts .toast[data-severity=warning] use")?.getAttribute("href") === "#i-warning" &&
    Boolean(q(".message.user.send-failure")) && q("#prompt").value === "Keep my new draft" && runRequests === 2`));

  await evaluate(`q("#prompt").value = "Unsent note"; q("#prompt").dispatchEvent(new Event("input"));
    [...document.querySelectorAll(".message.user.send-failure .row-actions button")].find(button => button.textContent === "Retry").click()`);
  await until(`runRequests === 3 && q(".message.user.optimistic")?.textContent.includes("Unsent note") && !q(".message.user.send-failure")`);
  await evaluate(`emitRun("started", { id: "retry-run" }); emitRun("message", { role: "user", content: "Unsent note" });
    emitRun("finished", { code: 0, stopped: false }); closeRun()`);
  await until('!q("#runtime").disabled');
  assert.equal(await evaluate('q(".message.user.send-failure") === null && q("#prompt").value === ""'), true);

  await send("Discard me");
  await until('runRequests === 4');
  await evaluate(`emitRun("started", { id: "discard-run" }); emitRun("error", "Nope");
    emitRun("finished", { code: 1, stopped: false }); closeRun()`);
  await until(`q(".message.user.send-failure")?.textContent.includes("Discard me") && !q("#runtime").disabled`);
  await evaluate(`[...document.querySelectorAll(".message.user.send-failure .row-actions button")].find(button => button.textContent === "Discard").click()`);
  await until('!q(".message.user.send-failure") && q("#prompt").value === ""');
  assert.equal(await evaluate("runRequests"), 4);
});

test("mention and slash palettes preserve selection and match loose subsequences", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async (create, { workspace }) => {
    await writeFile(join(workspace, "alpha.ts"), "alpha");
    await writeFile(join(workspace, "alpine.ts"), "alpine");
    await create("Zed");
  });
  await evaluate('q(".session").click()');
  await until('q("#breadcrumb").textContent === "Zed" && !q("#runtime").disabled');
  const prompt = value => evaluate(`(() => {
    const input = q("#prompt");
    input.value = ${JSON.stringify(value)};
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const mentionSelected = () => evaluate(`q("#mention-palette .mention-item[aria-selected=true] span")?.textContent`);

  await prompt("@a");
  await until(`q("#mention-palette")?.textContent.includes("alpha.ts") && q("#mention-palette")?.textContent.includes("alpine.ts")`);
  const files = await evaluate(`[...document.querySelectorAll("#mention-palette .mention-item span")].map(node => node.textContent)`);
  assert.equal(await mentionSelected(), files[0]);
  await evaluate(`window.mentionFetches = 0; window.mentionOrder = ${JSON.stringify(files)};
    const originalFetch = window.fetch;
    window.fetch = (path, options) => {
      if (String(path).startsWith("/api/mentions?")) {
        mentionFetches++;
        const query = new URL(String(path), location.origin).searchParams.get("q") ?? "";
        const matched = query === "apha" ? ["alpha.ts"] : [...mentionOrder].reverse();
        return Promise.resolve(Response.json({ files: matched }));
      }
      return originalFetch(path, options);
    };`);
  await prompt("@al");
  await until(`window.mentionFetches > 0 && q("#mention-palette .mention-item span")?.textContent === "alpine.ts"`);
  assert.equal(await mentionSelected(), files[0]);
  await prompt("@apha");
  await until(`window.mentionFetches > 1 && q("#mention-palette").textContent.includes("alpha.ts")`);
  assert.equal(await mentionSelected(), "alpha.ts");
  await evaluate('q("#prompt").value = ""; q("#prompt").dispatchEvent(new Event("input"))');

  await prompt("/");
  await until('!q("#slash-palette").hidden && q("#slash-palette .slash-item")');
  await evaluate(`(() => {
    const input = q("#prompt");
    const selected = () => q("#slash-palette .slash-item[aria-selected=true] .slash-name")?.textContent;
    for (let index = 0; index < 20 && selected() !== "/compact"; index++) {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    }
  })()`);
  assert.equal(await evaluate(`q("#slash-palette .slash-item[aria-selected=true] .slash-name").textContent`), "/compact");
  await prompt("/c");
  assert.equal(await evaluate(`q("#slash-palette .slash-item[aria-selected=true] .slash-name").textContent`), "/compact");
  await prompt("/cmpt");
  assert.deepEqual(await evaluate(`[...document.querySelectorAll("#slash-palette .slash-item .slash-name")].map(node => node.textContent)`),
    ["/compact"]);
  assert.equal(await evaluate(`q("#slash-palette .slash-item[aria-selected=true] .slash-name").textContent`), "/compact");
});

test("shortcut sheet documents the central keymap and restores focus", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Shortcuts"); });
  await evaluate(`q("#shortcuts-open").focus();
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));`);
  await until('q("#dialog").open && q("#dialog-title").textContent === "Keyboard shortcuts"');
  const sheet = await evaluate(`(() => {
    const nodes = [...q("#dialog-body .shortcut-list").children];
    const rows = [];
    for (let index = 0; index < nodes.length; index += 2) rows.push([nodes[index].textContent, nodes[index + 1].textContent]);
    return {
      rows,
      description: q("#dialog-body p.muted")?.textContent,
      confirm: q("#confirm").textContent,
      cancelHidden: q("#cancel").hidden,
    };
  })()`);
  assert.deepEqual(sheet.rows, [
    ["Ctrl+B", "Toggle main sidebar"],
    ["Ctrl+Enter", "Commit staged changes"],
    ["Ctrl+N", "New chat"],
    ["Ctrl+K", "Search chats"],
    ["Ctrl+P", "Quick Open"],
    ["Ctrl+,", "Open settings"],
    ["?", "Keyboard shortcuts"],
    ["Enter", "Send or use the selected run action"],
    ["Ctrl+Enter", "Switch between Queue and Steer for this message"],
    ["Alt+Enter", "Queue after run"],
    ["Shift+Enter", "Insert a line break"],
    ["Escape", "Close the active menu, dialog or workbench"],
  ]);
  assert.ok(await evaluate(`[...document.querySelectorAll("#dialog-body .shortcut-list kbd")].some(key =>
    key.textContent === "Ctrl+F" && key.nextElementSibling.textContent === "Find in chat")`));
  assert.equal(sheet.description, "Run shortcuts depend on the active runtime and chat settings.");
  assert.equal(sheet.confirm, "Done");
  assert.equal(sheet.cancelHidden, true);
  assert.ok(await evaluate(`q("#new").getAttribute("aria-keyshortcuts") === "Control+n Meta+n" &&
    q("#new").title === "New chat (Ctrl+N)" &&
    q("#search").getAttribute("aria-keyshortcuts") === null &&
    q("#command-open").getAttribute("aria-keyshortcuts") === "Control+k Meta+k" &&
    q("#command-open").title === "Command palette (Ctrl+K)" &&
    q(".chat-search kbd").textContent === "Ctrl+K" &&
    q("#quick-open").getAttribute("aria-keyshortcuts") === "Control+p Meta+p" &&
    q('#sidebar [data-view=settings]').getAttribute("aria-keyshortcuts") === "Control+, Meta+," &&
    q("#shortcuts-open").getAttribute("aria-keyshortcuts") === "?" &&
    q("#shortcuts-open").title === "Keyboard shortcuts (?)"`));
  await evaluate('q("#confirm").focus(); q("#confirm").click()');
  await until('!q("#dialog").open');
  assert.equal(await evaluate('document.activeElement === q("#shortcuts-open")'), true);

  await evaluate(`q("#prompt").focus();
    q("#prompt").dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));`);
  assert.equal(await evaluate('q("#dialog").open'), false);

  await evaluate(`q("#workbench-toggle").click(); q("#prompt").blur();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));`);
  await until('q("#workbench").hidden');
  assert.equal(await evaluate('document.activeElement === q("#workbench-toggle")'), true);
});

test("message actions persist with quote, revert and inline editing", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, async create => {
    const chat = await create("Actions");
    await appendSessionEvent(chat, { type: "user", role: "user", content: "Original question" });
    await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "Original answer." });
  });
  const open = async () => {
    await until(`document.querySelector(".session")`);
    await evaluate('q(".session").click()');
    await until(`q("#breadcrumb").textContent === "Actions" && q(".message.user") && q(".message.assistant .assistant-response")`);
  };
  await open();
  const actions = () => evaluate(`({
    user: [...document.querySelectorAll(".message.user [data-message-action]")].map(button =>
      [button.dataset.messageAction, button.getAttribute("aria-label"), button.title]),
    assistant: [...document.querySelectorAll(".message.assistant [data-message-action]")].map(button =>
      [button.dataset.messageAction, button.getAttribute("aria-label"), button.title]),
    runActions: [...document.querySelectorAll(".message.assistant [data-run-action]")].map(button => button.dataset.runAction),
  })`);
  const original = await actions();
  assert.deepEqual(original.user, [
    ["edit", "Edit this message", "Edit this message"],
    ["quote", "Quote in reply", "Quote in reply"],
    ["revert", "Revert from this message", "Revert from this message"],
    ["fork", "Start new session with this message", "Fork chat from this message"],
  ]);
  assert.deepEqual(original.assistant, [
    ["quote", "Quote in reply", "Quote in reply"],
    ["regenerate", "Regenerate this response", "Regenerate this response"],
    ["fork", "Start new session with this message", "Fork chat from this message"],
  ]);
  assert.deepEqual(original.runActions, ["regenerate", "fork"]);

  await evaluate(`q('.message.assistant [data-message-action="quote"]').click()`);
  assert.equal(await evaluate('q("#prompt").value'), "> Original answer.\n\n");
  assert.equal(await evaluate('document.activeElement === q("#prompt")'), true);
  await evaluate(`q("#prompt").value = "x".repeat(47990); q("#prompt").dispatchEvent(new Event("input"));
    q('.message.assistant [data-message-action="quote"]').click()`);
  await until(`q("#toasts .toast[data-severity=warning]")?.textContent.includes("This quote would exceed the message limit.")`);
  assert.ok(await evaluate(`q("#toasts .toast[data-severity=warning] use")?.getAttribute("href") === "#i-warning" &&
    q("#prompt").value.length === 47990`));
  await evaluate('q("#prompt").value = ""; q("#prompt").dispatchEvent(new Event("input"))');

  await evaluate(`q('.message.user [data-message-action="edit"]').click()`);
  await until(`Boolean(q("#editing-message")) && document.activeElement === q("#editing-message textarea")`);
  const editor = await evaluate(`(() => {
    const form = q("#editing-message");
    return {
      insideUser: form.closest(".message.user") === q('.message.user [data-message-action="edit"]').closest(".message.user"),
      value: form.querySelector("textarea").value,
      text: form.textContent,
      buttons: [...form.querySelectorAll(".row-actions button")].map(button => [button.textContent, button.className]),
    };
  })()`);
  assert.equal(editor.insideUser, true);
  assert.equal(editor.value, "Original question");
  assert.match(editor.text, /1 later message will be replaced\. Fork as a branch to keep them\. Sending starts a new model run\./);
  assert.deepEqual(editor.buttons, [["Cancel", ""], ["Fork and send", ""], ["Send edited message", "primary"]]);
  await evaluate('q("#prompt").value = "Another draft"; q("#prompt").dispatchEvent(new Event("input"))');
  assert.ok(await evaluate(`q("#send").disabled && q("#send-reason").textContent === "Finish editing your message first."`));
  await evaluate(`q("#editing-message textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
  await until(`!q("#editing-message") && document.activeElement === q('.message.user [data-message-action="edit"]')`);
  await evaluate('q("#prompt").value = ""; q("#prompt").dispatchEvent(new Event("input"))');
  await evaluate(`q('.message.user [data-message-action="edit"]').click()`);
  await until(`Boolean(q("#editing-message"))`);
  await evaluate(`[...document.querySelectorAll("#editing-message .row-actions button")].find(button => button.textContent === "Cancel").click()`);
  await until(`!q("#editing-message") && document.activeElement === q('.message.user [data-message-action="edit"]')`);

  await evaluate(`q('.message.user [data-message-action="revert"]').click()`);
  await until('q("#dialog").open && q("#dialog-title").textContent === "Revert chat?"');
  assert.ok(await evaluate(`q("#dialog-body").textContent.includes("Hide this message and all later messages. Workspace files stay unchanged.") &&
    [...document.querySelectorAll("#dialog-body select[name=eventIndex] option")].some(option => option.textContent === "You · Original question") &&
    q("#confirm").textContent === "Revert messages"`));
  await evaluate('q("#cancel").click()');
  await until('!q("#dialog").open');

  await send("Page.reload");
  await until('!window.q && document.querySelector(".session")');
  await evaluate(`window.q = s => document.querySelector(s); void 0`);
  await open();
  assert.deepEqual(await actions(), original);
});

test("assistant Copy message sits between Quote and Regenerate and copies the original Markdown", threadBrowser, async t => {
  const markdown = "# Report\n\n| Item | Count |\n| --- | --- |\n| apples | 2 |\n\n```js\nconst total = 2;\n```";
  const { evaluate, until } = await threadPage(t, async create => {
    const chat = await create("Copy message");
    await appendSessionEvent(chat, { type: "user", role: "user", content: "Show the report" });
    await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: markdown,
      reasoning: "Private reasoning that must not be copied." });
    await appendSessionEvent(chat, { type: "user", role: "user", content: "Check the workspace" });
    await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "Checked the workspace.",
      reasoning: "Tool reasoning must not be copied.",
      tool_calls: [{ id: "cmd", name: "bash", args: { command: "echo tool output" } }] });
    await appendSessionEvent(chat, { type: "tool", role: "tool", tool_call_id: "cmd",
      content: JSON.stringify({ exitCode: 0, stdout: "secret tool output" }) });
  });
  await evaluate('q(".session").click()');
  await until(`document.querySelectorAll(".message.assistant").length === 2 && q(".tool-status") &&
    q('.message.assistant .message-actions [aria-label="Copy message"]')`);
  // The toolbar reads Quote, Copy, Regenerate, Fork. Text followed by tool calls is not the finished answer.
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".message.assistant .message-actions")].map(actions =>
    [...actions.querySelectorAll("button")].map(button => button.getAttribute("aria-label")))`), [
    ["Quote in reply", "Copy message", "Regenerate this response", "Start new session with this message"],
  ]);
  // Exactly one icon-only Copy message per response, even though saved actions also list copy.
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".message.assistant")].map(message =>
    [message.querySelectorAll('.message-actions [aria-label="Copy message"]').length,
      message.querySelectorAll('[data-message-action="copy"]').length,
      message.querySelector('.message-actions [aria-label="Copy message"]')?.textContent])`),
  [[1, 0, ""], [0, 0, null]]);
  // The visible Markdown keeps its table and highlighted code.
  assert.ok(await evaluate(`q(".message.assistant .assistant-response > .markdown table") &&
    q(".message.assistant .assistant-response > .markdown .code-block code")`));
  await evaluate(`window.penguinDesktop = { copyCode: text => window.copied = text };
    window.copyButton = q('.message.assistant .message-actions [aria-label="Copy message"]');
    copyButton.click()`);
  await until("window.copied !== undefined");
  assert.equal(await evaluate("window.copied"), markdown);
  assert.ok(await evaluate(`window.copied.includes("| Item | Count |") && window.copied.includes("const total = 2;") &&
    !window.copied.includes("Private reasoning")`));
  // The control acknowledges the copy, then returns to its copy icon.
  await until(`copyButton.querySelector("use").getAttribute("href") === "#i-check" && copyButton.classList.contains("done")`);
  assert.equal(await evaluate("copyButton.getAttribute('aria-label')"), "Copy message");
  await until(`copyButton.querySelector("use").getAttribute("href") === "#i-copy" && !copyButton.classList.contains("done")`);
});

test("chat menu entries are unified between the titlebar and session rows", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    await create("First chat");
    await create("Second chat");
  });
  await evaluate(`[...document.querySelectorAll("button.session")].find(button => button.textContent.includes("First chat")).click()`);
  await until('q("#breadcrumb").textContent === "First chat" && !q("#chat-actions").hidden');
  await evaluate('if (!q("#sidebar").classList.contains("open")) q("#menu").click()');
  const entries = selector => evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)} + " .action-menu [data-chat-action]")].map(button => ({
    id: button.dataset.chatAction,
    label: button.textContent.trim(),
    icon: button.querySelector("use")?.getAttribute("href"),
    runSafe: button.hasAttribute("data-run-safe"),
    danger: button.classList.contains("danger"),
    disabled: button.disabled,
  }))`);
  const header = await entries("#chat-actions");
  await evaluate(`q('.session-row[aria-current="true"] .session-menu').open = true`);
  const row = await entries('.session-row[aria-current="true"] .session-menu');
  assert.deepEqual(row, header);
  const ids = header.map(entry => entry.id);
  for (const id of ["rename", "thread-manage", "usage-open", "pin-chat", "read-chat", "fork-chat", "export", "archive-chat", "delete"]) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(header.find(entry => entry.id === "delete").danger, true);
  assert.equal(header.find(entry => entry.id === "pin-chat").label, "Pin chat");

  await evaluate(`q('.session-row[aria-current="true"] .session-menu [data-chat-action="pin-chat"]').click()`);
  await until(`[...document.querySelectorAll("#chat-actions .action-menu [data-chat-action=pin-chat]")].some(button => button.textContent.includes("Unpin chat"))`);
  const headerPinned = await entries("#chat-actions");
  const rowPinned = await entries('.session-row[aria-current="true"] .session-menu');
  assert.deepEqual(rowPinned, headerPinned);
  assert.equal(headerPinned.find(entry => entry.id === "pin-chat").label, "Unpin chat");
  assert.ok(await evaluate(`q(".session-row").dataset.sessionId === q('.session-row[aria-current="true"]').dataset.sessionId &&
    q(".session-row .session").textContent.includes("First chat") &&
    document.activeElement === q('.session-row[aria-current="true"] .session-menu summary')`));
});

test("notices keep errors in the alert and route status messages to severity toasts", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Notices"); }, {
    get: () => ({ defaults: { enterToSend: true, duringRunMode: "queue", queueAfterRun: true } }),
    keyStorage: () => false, key: async () => undefined, save: async () => {},
  });
  await evaluate(`q("[data-view=settings]").click(); q('[data-settings="interface"]').click();
    q("#composer-settings").requestSubmit()`);
  await until(`q("#toasts .toast[data-severity=success]")?.textContent.includes("Chat input settings saved.")`);
  assert.ok(await evaluate(`q("#alert").hidden && q("#alert span").textContent === "Chat input settings saved." &&
    q("#toasts").getAttribute("role") === "status" && q("#toasts").getAttribute("aria-live") === "polite" &&
    q("#toasts .toast[data-severity=success] use")?.getAttribute("href") === "#i-check"`));

  await evaluate(`q("[data-view=chat]").click(); q(".session").click();`);
  await until('q("#breadcrumb").textContent === "Notices" && !q("#runtime").disabled');
  await evaluate(`const originalFetch = window.fetch;
    window.fetch = (path, options) => {
      if (path !== "/api/run") return originalFetch(path, options);
      return new Response(new ReadableStream({ start(controller) {
        const emit = (type, data) => controller.enqueue(new TextEncoder().encode(
          JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
        emit("started", { id: "notice-run" });
        emit("command_result", { message: "Command result ready.", name: "goal" });
        emit("finished", { code: 0, stopped: false });
        controller.close();
      } }));
    };
    q("#prompt").value = "/goal"; q("#prompt").dispatchEvent(new Event("input"));`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until(`q("#toasts .toast[data-severity=info]")?.textContent.includes("Command result ready.")`);
  assert.ok(await evaluate(`q("#toasts .toast[data-severity=info] use")?.getAttribute("href") === "#i-chat"`));
  await until('!q("#runtime").disabled');

  await evaluate(`q("#prompt").value = "After run draft"; q("#prompt").dispatchEvent(new Event("input"));
    q("#prompt").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true }));`);
  await until(`q("#toasts .toast[data-severity=warning]")?.textContent.includes("Queue after run requires an active chat and follow-ups enabled in Settings.")`);
  assert.ok(await evaluate(`q("#toasts .toast[data-severity=warning] use")?.getAttribute("href") === "#i-warning" &&
    q("#prompt").value === "After run draft" && q("#alert").hidden`));
});

test("compact display rows pair Codex commands by ID and explain browser screenshots", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Compact"); });
  await evaluate(`const original=window.fetch;
    window.fetch=(path,opts)=>path!=="/api/run"?original(path,opts):new Response(new ReadableStream({start(c){
      window.emit=(type,data)=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data,at:Date.now()})+"\\n"));
      window.finish=()=>c.close();
      emit("started",{id:"run"});emit("turn_start",{turnId:"s:1",cause:"prompt"});
      emit("message",{turnId:"s:1",role:"user",content:"Check"});
      const display={version:1,kind:"command",title:"Bash",command:"echo <safe>",status:"running"};
      const start={turnId:"s:1",id:"cmd",name:"bash",args:{command:"RAW",timeoutMs:100},display};
      emit("tool_start",start);
      emit("tool_end",{...start,tool:"bash",result:{enforcement:"RAW"},display:{...display,status:"completed",exitCode:0,
        stdout:{text:"line one",truncated:true,bytes:99999},stderr:{text:"warning",truncated:false,bytes:7}}});
      for (const id of ["a","b"]) emit("runtime_activity",{turnId:"s:1",id,name:"commandExecution",status:"started",
        display:{...display,title:"Command",command:"test "+id}});
      for (const id of ["b","a"]) emit("runtime_activity",{turnId:"s:1",id,name:"commandExecution",status:"completed",output:"RAW",
        display:{...display,title:"Command",command:"test "+id,status:"completed",exitCode:0,output:{text:"result "+id}}});
      for (const outcome of ["hidden","capture_failed","page_changed","capture_unavailable","loading","no_page","cancelled","ok"]) {
        const tool={turnId:"s:1",id:outcome,tool:"browserScreenshot"};
        const shot={version:1,kind:"tool",status:"running",title:tool.tool};
        emit("tool_start",{...tool,name:tool.tool,display:shot});
        if(outcome==="ok") emit("tool_end",{...tool,display:{...shot,status:"completed"},result:{screenshot:{width:800,height:640,bytes:2048}}});
        else emit("tool_error",{...tool,error:"RAW",details:{outcome},display:{...shot,status:"failed",outcome,error:"RAW"}});
      }
    }}));
    window.row=id=>q('[data-call-id="'+id+'"]');
    q("#prompt").value="Check";q("#composer").requestSubmit()`);
  await until('row("ok")?.textContent.includes("800×640")');
  await evaluate('row("ok").closest(".tool-group").open=true');
  assert.equal(await evaluate('document.querySelectorAll(".assistant header").length'), 1);
  assert.equal(await evaluate('document.querySelectorAll(".tool-status").length'), 11);
  assert.doesNotMatch(await evaluate('q("#messages").textContent'), /RAW|enforcement|timeoutMs|Arguments/);
  assert.ok(await evaluate('row("cmd").querySelector(".ansi-3")?.textContent === "warning"'));
  assert.equal(await evaluate('row("cmd").textContent.split("echo <safe>").length'), 2);
  assert.ok(await evaluate('!row("cmd").open && !row("cmd").innerText.includes("line one")'));
  await evaluate('row("cmd").open=true');
  assert.match(await evaluate('row("cmd").innerText'), /stdout[\s\S]*line one[\s\S]*shortened[\s\S]*stderr[\s\S]*warning/);
  for (const id of ["a", "b"]) assert.equal(await evaluate(`row("${id}").querySelector(".tool-result").textContent`), "result " + id);
  for (const [id, label] of Object.entries({ hidden: "Open the Browser tab", loading: "finish loading", page_changed: "page changed",
    capture_failed: "Keep the window visible", capture_unavailable: "unavailable", cancelled: "stopped", no_page: "Open a page", ok: "2 KiB · For model only" })) {
    assert.ok(await evaluate(`row("${id}").innerText.includes("${label}")`), id);
  }
  await evaluate('emit("finished",{code:0});finish()');
});

test("Sidechat keeps rejected drafts and isolates late replies after changing chats", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    await create("First");
    await create("Second");
  });
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]")');
  await evaluate(`const original=window.fetch;
    window.nextCode="sidechat_limit";
    window.fetch=(path,opts)=>{
      if (!path.endsWith("/sidechat/messages")) return original(path,opts);
      if (nextCode) return Response.json({code:nextCode,error:"Rejected"},{status:nextCode==="sidechat_limit"?429:409});
      return new Response(new ReadableStream({start(c){
        const emit=(type,data)=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data:{runId:"sc",...data}})+"\\n"));
        emit("sidechat_started",{model:{displayName:"Selected"},userMessage:{role:"user",content:"Local draft"}});
        window.finish=()=>{
          emit("sidechat_completed",{message:{role:"assistant",content:"Old answer"},persisted:false});
          emit("sidechat_finished",{status:"completed"});c.close();
        };
      }}));
    };
    q("#activity-toggle").click();q("#tab-sidechat").click()`);
  await until('q(".sc-empty")');
  await evaluate(`q("#sidechat-input").value="Local draft";q("#sidechat-input").dispatchEvent(new Event("input"));q("#sidechat-send").click()`);
  await until('q("#sidechat-error").innerText.includes("Three sidechats")');
  assert.equal(await evaluate('q("#sidechat-input").value'), "Local draft");
  await evaluate('nextCode="conversation_closing";q("#sidechat-send").click()');
  await until('q("#sidechat-error").innerText.includes("being deleted")');
  await evaluate('nextCode=null;q("#sidechat-send").click()');
  await until('q(".sc-stream") && q("#sidechat-model").textContent==="Selected"');
  await evaluate('q(".session-row:not([aria-current]) .session").click()');
  await until('q(".sc-empty") && !q("#sidechat-input").disabled');
  await evaluate('finish()');
  await until('q("#sidechat-stop").hidden && !q("#sidechat-input").value');
  assert.doesNotMatch(await evaluate('q("#panel-sidechat").innerText'), /Local draft|Old answer|could not be saved/);
});

test("concurrent normal chats keep approvals, guidance, streaming and Stop with their owners", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, async create => { await create("First"); }, {
    get: () => ({ defaults: { enterToSend: true, duringRunMode: "queue", queueAfterRun: true } }),
    key: async () => undefined, keyStorage: () => false, save: async () => {},
  });
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]")');
  await evaluate(`const original=window.fetch;
    window.runs=[];window.requests=[];window.emit=(i,type,data)=>runs[i].emit(type,data);
    window.switchTo=i=>q('[data-session-id="'+runs[i].session+'"] .session').click();
    window.submit=text=>{q("#prompt").value=text;q("#composer").requestSubmit()};
    window.fetch=(path,opts)=>{
      if(path==="/api/run"){
        const body=JSON.parse(opts.body);
        const id="run"+runs.length;
        return new Response(new ReadableStream({start(c){
          const write=(type,data)=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data,at:Date.now()})+"\\n"));
          runs.push({...body,id,emit:write,close:()=>c.close()});
          write("started",{id,kind:"chat",sessionId:body.session,projectId:body.projectId,guidance:{mode:"queued"},
            browser:{available:false,reason:"Another conversation is using the workbench browser."}});
          write("session",body.session);
          write("steer_ready",{id});
          write("message",{role:"user",turnId:body.session+":1",content:body.prompt});
          write("message_start",{responseId:id+":1",turnId:body.session+":1"});
        }}));
      }
      if(["/api/approval","/api/steer","/api/stop"].includes(path)){
        const body=JSON.parse(opts.body); requests.push([path,body]);
        if(path==="/api/approval")emit(0,"approval_closed",body);
        return Response.json({steered:true,delivery:"queued",guidanceId:"g"+body.id});
      }
      return original(path,opts);
    };
    q("#prompt").value="First question"; q("#prompt").dispatchEvent(new Event("input"))`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q(".session-row.running") && q(".pending")');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "n", modifiers: 2 });
  await until('q("#breadcrumb").textContent==="New chat" && !q("#runtime").disabled && q(".session-row.running")');
  assert.equal(await evaluate('requests.length'), 0);
  assert.ok(await evaluate('q("#stop").hidden && !q("#messages").textContent && !q("#add-hook").disabled'));
  await evaluate('q("#prompt").value="Second question"; q("#prompt").dispatchEvent(new Event("input"))');
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('document.querySelectorAll(".session-row.running").length===2 && q(".pending")');
  assert.match(await evaluate('q("#run-note").textContent'), /Another conversation/);
  assert.equal(await evaluate('new Set(runs.map(r=>r.clientRequestId)).size'), 2);
  await until('q("#response-announcement").textContent === "Response started"');
  await evaluate(`window.announcements=[];
    new MutationObserver(()=>announcements.push(q("#response-announcement").textContent))
      .observe(q("#response-announcement"),{childList:true,subtree:true,characterData:true});
    emit(0,"message_delta",{responseId:"run0:1",delta:"Work on first"});
    emit(1,"message_delta",{responseId:"run1:1",delta:"Work on second"});
    emit(0,"approval",{id:"permission",runId:"run0",tool:"Read file",args:{}});submit("Guide second")`);
  await until('q(".session-row.awaiting") && q("#guidance [data-status=queued]") && q("#messages").textContent.includes("Work on second")');
  assert.equal(await evaluate('q("#approval form") || q("#messages").textContent.includes("Work on first")'), false);
  assert.ok(await evaluate('q(".pending-stage .chat-text") && !q(".run-actions")'));
  await evaluate('emit(1,"message_delta",{responseId:"run1:1",delta:" **now**"})');
  await until('q(".pending-stage .markdown strong")?.textContent === "now"');
  assert.ok(await evaluate('!q(".pending-stage .markdown-card")'));
  await evaluate('emit(1,"message_delta",{responseId:"run1:1",delta:"\\n\\n```markdown\\n## Plan"})');
  await until('q(".pending-stage .markdown-card h2")');
  assert.ok(await evaluate('q(".pending-stage .document-prose").textContent.includes("Work on second") && !q(".pending-stage .code-block")'));
  await evaluate(`window.streamingCard=q(".pending-stage .markdown-card");
    streamingCard.querySelector(".markdown-header .markdown-modes button:last-child").click();
    emit(1,"message_delta",{responseId:"run1:1",delta:" in progress"})`);
  await until('q(".pending-stage .markdown-source")?.textContent.endsWith("in progress")');
  assert.ok(await evaluate('streamingCard === q(".markdown-card") && q(".markdown-card .markdown").hidden && !q(".markdown-source").hidden'));
  // Prose after the closing fence streams outside the surface, which keeps its identity and mode.
  await evaluate('emit(1,"message_delta",{responseId:"run1:1",delta:"\\n```\\n\\nThat is the `plan`."})');
  await until('q(".pending-stage > .document-prose:last-child")?.textContent.trim() === "That is the plan."');
  assert.ok(await evaluate(`streamingCard === q(".pending-stage > .markdown-card") && q(".pending-stage > .document-prose:first-child strong") &&
    streamingCard.querySelector(":scope > .markdown-source").textContent === "## Plan in progress" &&
    !streamingCard.textContent.includes("That is the") && streamingCard.querySelector(":scope > .markdown").hidden &&
    document.querySelectorAll(".pending-stage > .markdown-card").length === 1`));
  await evaluate(`emit(1,"message",{responseId:"run1:1",role:"assistant",turnId:runs[1].session+":1",
    content:"Work on second **now**\\n\\n\\u0060\\u0060\\u0060markdown\\n## Plan in progress\\n\\u0060\\u0060\\u0060\\n\\nThat is the \\u0060plan\\u0060."})`);
  await until('!q(".pending-stage") && q(".markdown-card h2")');
  assert.ok(await evaluate('q(".markdown-card .markdown").hidden && !q(".markdown-source").hidden && !q(".run-actions")'));
  assert.ok(await evaluate(`q(".markdown-card").nextElementSibling.matches(".document-prose") &&
    q(".markdown-card").nextElementSibling.querySelector("code").textContent === "plan"`));
  assert.deepEqual(await evaluate("announcements"), []);
  await evaluate('switchTo(0)');
  await until('q("#response-announcement").textContent === "Waiting for approval"');
  await until('q("#approval form") && q("#messages").textContent.includes("Work on first")');
  assert.ok(await evaluate('q("#guidance").hidden && !q("#messages").innerText.includes("second")'));
  assert.ok(await evaluate('q(".pending-stage .chat-text") && !q(".run-actions")'));
  await evaluate('q("#approval .primary").click()');
  await until('!q("#approval form")');
  await evaluate('switchTo(1)');
  await until('!q("#guidance").hidden && q("#messages").textContent.includes("Work on second")');
  await evaluate('q("#stop").click()');
  await until('requests.length===3');
  assert.deepEqual(await evaluate('requests.map(([path,b])=>[path,b.runId??b.id])'),
    [["/api/steer","run1"],["/api/approval","run0"],["/api/stop","run1"]]);
  await evaluate('emit(1,"finished",{code:1,stopped:true});runs[1].close()');
  await until('q("#run-status").innerText==="Cancelled" && document.querySelectorAll(".session-row.running").length===1');
  await evaluate('switchTo(0)');
  await until('!q("#stop").hidden && q("#messages").textContent.includes("Work on first")');
  await evaluate('emit(0,"finished",{code:0});runs[0].close()');
  await until('!q(".session-row.running") && !q("#runtime").disabled');
});

test("provider rows show only known reasoning options and thinking switches save in chat and Model settings", threadBrowser, async t => {
  const profile = { id: "profile-test", label: "Fixture", adapter: "openai-compatible", baseUrl: "https://example.com/v1",
    models: ["switched", "graded", "custom", "deepseek-chat"], modelPreferences: {
      switched: { reasoning: { control: "thinking.type", levels: ["none", "on"] } },
      graded: { name: "Very long model name ".repeat(6), discovered: {
        reasoning: { control: "reasoning_effort", levels: ["none", "low", "medium", "high", "xhigh"] },
      } },
    } };
  const updates = [];
  const { evaluate, until } = await threadPage(t, create => create("Thinking"), {
    get: () => ({ providers: [profile] }), keyStorage: () => false, key: async () => undefined,
    async save(update) {
      updates.push(update);
      profile.modelPreferences = updateModelPreferences(profile, update);
    },
  });
  await evaluate('q(".session").click()');
  await until('q("#breadcrumb").textContent === "Thinking" && !q("#reasoning-mode").disabled');
  await evaluate('q("#model-picker summary").click()');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll("#model-choices .picker-model-reasoning"),
    badge => [badge.textContent, badge.title])`), [
    ["Off · On", "Auto, Off, On"], ["Off–XHigh", "Auto, Off, Low, Medium, High, Extra High"],
  ]);
  assert.ok(await evaluate(`q("#model-choices").scrollWidth <= q("#model-choices").clientWidth`));
  assert.match(await evaluate('q("#reasoning-status").textContent'), /Thinking can be switched On or Off for this model\. Manually configured/);
  for (const [mode, label] of [["none", "Off"], ["on", "On"]]) {
    await evaluate(`q('#effort-choices [data-effort="${mode}"]').click()`);
    await until(`!q("#reasoning-mode").disabled && q("#reasoning-mode").value === "${mode}"`);
    assert.equal(await evaluate('q("#model-picker summary").dataset.effort'), label);
  }
  // A familiar name behind a gateway is no reason to offer options.
  await evaluate(`q('#model-choices [data-model$=":deepseek-chat"]').click()`);
  await until('q("#effort-choices").textContent === "No reasoning options."');
  assert.match(await evaluate('q("#picker-note").textContent'), /^On is unavailable for this model\. Switched to Auto\./);
  assert.equal(await evaluate('q("#model-picker summary").dataset.effort'), "");
  await evaluate(`q('[data-view="settings"]').click(); q('[data-settings="models"]').click();
    const openModels = () => [...document.querySelectorAll("#providers button")].find(b => b.textContent === "Model settings").click();
    const mode = () => q('#dialog-form select[name="mode"]');
    const selectModel = value => {
      const field = q('#dialog-form select[name="model"]');
      field.value = value;
      field.dispatchEvent(new Event("change"));
    };
    openModels(); selectModel("graded")`);
  assert.ok(await evaluate('mode().disabled && mode().value === "automatic"'));
  await evaluate('selectModel("custom"); mode().value = "thinking"; mode().dispatchEvent(new Event("change"))');
  assert.equal(await evaluate('mode().selectedOptions[0].textContent'), "Thinking on/off");
  assert.match(await evaluate('q("#dialog-body").innerText'), /thinking.type = enabled/);
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open');
  assert.equal(updates.at(-1).mode, "thinking");
  assert.deepEqual(profile.modelPreferences.custom.reasoning, { control: "thinking.type", levels: ["none", "on"] });
  await evaluate('openModels(); selectModel("custom")');
  assert.ok(await evaluate('mode().value === "thinking" && q(".model-effort-levels").hidden && !q("#dialog-form [name=level]")'));
});

test("per-model output token limits can be saved, switched and cleared", threadBrowser, async t => {
  const profile = { id: "profile-test", label: "Fixture", adapter: "anthropic",
    baseUrl: "https://example.com/v1", models: ["first", "second"] };
  const updates = [];
  const { evaluate, until } = await threadPage(t, create => create("Models"), {
    get: () => ({ providers: [profile] }), keyStorage: () => false, key: async () => undefined,
    async save(update) {
      updates.push(update);
      profile.modelPreferences = updateModelPreferences(profile, update);
    },
  });
  await evaluate(`q('[data-view="settings"]').click();
    q('[data-settings="models"]').click();
    const openModels = () => [...document.querySelectorAll("#providers button")].find(b => b.textContent === "Model settings").click();
    const limit = () => q('#dialog-form input[name="maxTokens"]');
    const selectModel = value => {
      const field = q('#dialog-form select[name="model"]');
      field.value = value;
      field.dispatchEvent(new Event("change"));
    };
    openModels()`);
  assert.equal(await evaluate("Boolean(q('#dialog-form option[value=thinking]'))"), false);
  assert.deepEqual(await evaluate(`[limit().type, limit().min, limit().max, limit().required, limit().value, limit().placeholder]`),
    ["number", "1", "1000000", false, "", "Default (16,384)"]);
  await evaluate('limit().value = "8192"; q("#confirm").click()');
  await until('!q("#dialog").open');
  assert.equal(updates[0].kind, "providerModelSettings");
  assert.equal(updates[0].maxTokens, "8192");
  assert.equal(profile.modelPreferences.first.maxTokens, 8192);
  assert.equal(await evaluate('openModels(); selectModel("second"); limit().value'), "");
  assert.equal(await evaluate('selectModel("first"); limit().value'), "8192");
  await evaluate('limit().value = ""; q("#confirm").click()');
  await until('!q("#dialog").open');
  assert.equal(updates[1].maxTokens, "");
  assert.equal(profile.modelPreferences.first?.maxTokens, undefined);
});

test("saved chats restore their own model, legacy usage and explicit model reset", threadBrowser, async t => {
  const providers = [
    { id: "profile-one", label: "North", models: ["alpha", "beta"] },
    { id: "profile-two", label: "South", models: ["gamma", "delta"] },
  ].map(profile => ({ ...profile, adapter: "openai", baseUrl: "https://example.com/v1" }));
  const { evaluate, until } = await threadPage(t, async create => {
    await create("Unpinned");
    const legacy = await create("Legacy");
    await appendSessionEvent(legacy, { type: "meta", providerProfileId: "profile-two", model: "gamma",
      runUsageDetails: { reported: { promptTokens: 10 }, estimated: {} } });
  }, {
    get: () => ({ providers, defaults: { provider: "profile-one", model: "beta" } }),
    keyStorage: () => false, key: async () => undefined,
  });
  const open = async title => {
    await evaluate(`[...document.querySelectorAll(".session")].find(row => row.querySelector("span").textContent === "${title}").click()`);
    await until(`q("#breadcrumb").textContent === "${title}"`);
  };
  const selection = () => evaluate('[q("#provider").value, q("#model").value, q("#model-label").textContent]');
  await open("Legacy");
  assert.deepEqual(await selection(), ["profile-two", "gamma", "Gamma"]);
  await evaluate(`q("#model-picker summary").click(); q('[data-model="profile-two:delta"]').click()`);
  await until('!q("#new").disabled && q("#model-label").textContent === "Delta"');
  await open("Unpinned");
  assert.deepEqual(await selection(), ["profile-one", "beta", "Beta"]);
  await open("Legacy");
  assert.deepEqual(await selection(), ["profile-two", "delta", "Delta"]);
  await until('q("#effort-choices").ariaBusy === "false"');
  await evaluate('q("#prompt").value = "/model default"; q("#composer").requestSubmit()');
  await until('!q("#runtime").disabled && q("#model").value === "beta"');
  await open("Unpinned");
  await open("Legacy");
  assert.deepEqual(await selection(), ["profile-one", "beta", "Beta"]);
});

test("vendor model and effort changes persist together and long lists stay above the picker footer", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, async create => {
    const chat = await create("Vendor");
    const options = Array.from({ length: 30 }, (_, i) => ({ id: "option-" + i, name: "Option " + i }));
    await appendSessionEvent(chat, { type: "meta", runtimeLink: { runtime: "codex", threadId: "fixture" },
      chatSettings: { runtimeConfiguration: { model: "option-1", models: options, efforts: options },
        runtimeSelection: { model: "option-0", effort: "default" } } });
  }, undefined, `
    const original = window.fetch;
    window.saves = [];
    window.fetch = async (path, options) => {
      if (path.startsWith("/api/runtimes/codex/models?")) return Response.json({});
      const response = await original(path, options);
      if (path.endsWith("/model-selection")) saves.push(await response.clone().json());
      return response;
    };
  `);
  await evaluate('q(".session").click()');
  await until('q("#codex-model").value === "option-0"');
  await evaluate(`q("#model-picker").open = true;
    q('#model-choices [data-model="option-1"]').click();
    q('#effort-choices [data-effort="option-20"]').click()`);
  await until("saves.length === 2");
  assert.deepEqual(await evaluate("saves.at(-1)"), { runtimeSelection: { model: "option-1", effort: "option-20" } });
  assert.ok(await evaluate(`["#model-choices", ".picker-effort"].every(selector => {
    const list = q(selector);
    return list.scrollHeight > list.clientHeight && list.getBoundingClientRect().bottom <= q(".picker-foot").getBoundingClientRect().top;
  }) && q(".picker-foot").getBoundingClientRect().bottom <= q(".runtime-picker").getBoundingClientRect().bottom`));
  await evaluate(`q("#codex-model-note").textContent =
      "Reasoning choices update after the model changes on the next turn. ".repeat(12);
    q("#model-search").dispatchEvent(new Event("input"))`);
  assert.ok(await evaluate(`(() => {
    const effort = q(".picker-effort");
    effort.scrollTop = effort.scrollHeight;
    const columns = q(".picker-columns").getBoundingClientRect();
    const foot = q(".picker-foot").getBoundingClientRect();
    const button = q("#picker-permission").getBoundingClientRect();
    const note = q("#picker-note");
    return !note.hidden && note.textContent.length > 300 && note.getBoundingClientRect().height > 20 &&
      columns.bottom <= foot.top && button.top >= columns.bottom &&
      note.getBoundingClientRect().bottom <= foot.top &&
      foot.bottom <= q(".runtime-picker").getBoundingClientRect().bottom;
  })()`));
  await evaluate(`q("#codex-model-note").textContent = "";
    q("#model-search").dispatchEvent(new Event("input"))`);
  await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 240, deviceScaleFactor: 1, mobile: false });
  await until('q(".runtime-picker").getBoundingClientRect().height <= 240');
  assert.ok(await evaluate(`(() => {
    const picker = q(".runtime-picker").getBoundingClientRect();
    const columns = q(".picker-columns").getBoundingClientRect();
    const foot = q(".picker-foot").getBoundingClientRect();
    return foot.top >= columns.bottom && foot.bottom <= picker.bottom + 1;
  })()`));
  await send("Emulation.setDeviceMetricsOverride", { width: 480, height: 640, deviceScaleFactor: 1, mobile: false });
  await until('q(".picker-effort").getBoundingClientRect().top >= q(".picker-models").getBoundingClientRect().bottom');
  assert.equal(await evaluate('getComputedStyle(q("#effort-choices")).overflowY'), "auto");
  await evaluate('q("#new").click(); q(".session").click()');
  await until('q("#runtime").value === "codex"');
  assert.deepEqual(await evaluate('[q("#codex-model").value, q("#codex-effort").value]'), ["option-1", "option-20"]);
});

test("Penguin renders provider and model family logos across hosts", threadBrowser, async t => {
  const models = ["hunyuan-2", "nemotron-3", "kilo/auto", "amazon.nova-pro", "sensenova-v6", "ernie-4", "pangu-5", "kilo/claude-4"];
  const providers = [{ id: "host", label: "Host", models, adapter: "openai", baseUrl: "https://example.com/v1" }];
  const { evaluate, until } = await threadPage(t, create => create("Logos"), {
    get: () => ({ providers }), keyStorage: () => false, key: async () => undefined,
  });
  await evaluate('q("#model-picker summary").click()');
  await until('q("#model-choices button use")');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll("#model-choices button"), button => {
    const use = button.querySelector("use");
    return use.getBBox().width > 0 && use.getAttribute("href");
  })`), ["#i-brand-tencent", "#i-brand-nvidia", "#i-brand-kilo", "#i-brand-amazon",
    "#i-brand-sensenova", "#i-brand-baidu", "#i-brand-huawei", "#i-claude"]);
});

test("Penguin groups models by provider and identifies families across hosts", threadBrowser, async t => {
  const providers = [
    { id: "profile-one", label: "North", models: ["kimi-k3-pro", "claude-fable"], modelPreferences: { "kimi-k3-pro": { name: "Custom name" } } },
    { id: "profile-two", label: "South", models: ["google/gemini-3", "subq/savant"] },
  ].map(profile => ({ ...profile, adapter: "openai", baseUrl: "https://example.com/v1" }));
  const { evaluate, until } = await threadPage(t, create => create("Models"), {
    get: () => ({ providers }), keyStorage: () => false, key: async () => undefined,
  });
  await evaluate(`q("#model-picker summary").click();
    window.filterModels = value => {
      q("#model-search").value = value;
      q("#model-search").dispatchEvent(new Event("input"));
      return [...q("#model-choices").children].map(n => n.dataset.model || n.textContent);
    }; void 0`);
  await until('q("#model-choices .picker-group-label")');
  assert.deepEqual(await evaluate('filterModels("")'), ["North", "profile-one:kimi-k3-pro", "profile-one:claude-fable",
    "South", "profile-two:google/gemini-3", "profile-two:subq/savant"]);
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#model-choices button use:first-child"), n => n.getAttribute("href")).filter(h => h !== "#i-check")'),
    ["#i-brand-moonshot", "#i-claude", "#i-brand-gemini", "#i-brand-subq"]);
  assert.deepEqual(await evaluate('filterModels("SOUTH")'), ["South", "profile-two:google/gemini-3", "profile-two:subq/savant"]);
  assert.deepEqual(await evaluate('filterModels("custom name")'), ["North", "profile-one:kimi-k3-pro"]);
  assert.deepEqual(await evaluate('filterModels("kimi-k3")'), ["North", "profile-one:kimi-k3-pro"]);
  await evaluate(`filterModels("");
    q("#model-search").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    document.activeElement.click()`);
  await until('q("#model-choices [aria-selected=true]")?.dataset.model === "profile-one:kimi-k3-pro"');
  assert.equal(await evaluate('q("#runtime-logo").getAttribute("href")'), "#i-brand-moonshot");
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
      const { name, transport, command, url, shareWithRuntimes } = update;
      mcp[name] = { transport, command, url, shareWithRuntimes };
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
    [["Share with Antigravity (local proxy)", true], ["Share with OpenCode (local proxy)", true]]);
  await evaluate('setField("command", "local-tool")');
  assert.ok(await evaluate('shares().every(input => input.checkVisibility() && !input.disabled)'));
  await evaluate('shares().forEach(input => input.click())');
  await submit("Add MCP server");
  assert.equal(updates.at(-1).transport, "stdio");
  assert.deepEqual(updates.at(-1).shareWithRuntimes, ["antigravity", "opencode"]);
  await until('q("#servers").textContent.includes("Shared with Antigravity, OpenCode")');
  await evaluate(`[...q("#servers").querySelectorAll("button")].find(b => b.textContent === "Edit").click()`);
  assert.ok(await evaluate('shares().length === 2 && shares().every(input => input.checked && !input.disabled)'));
  await evaluate('setField("transport", "http"); setField("url", "https://example.test/mcp")');
  assert.deepEqual(await evaluate('shares().map(input => [input.parentElement.innerText, input.disabled])'),
    [["Share with Antigravity (HTTPS only)", false], ["Share with OpenCode (HTTPS only)", false]]);
  await evaluate('setField("url", "http://127.0.0.1/mcp")');
  assert.ok(await evaluate('shares().every(input => input.checkVisibility() && input.disabled)'));
  await submit("Edit MCP server");
  assert.deepEqual(updates.at(-1).shareWithRuntimes, []);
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
  for (const runtime of ["antigravity", "opencode", "claude"]) {
    assert.ok(await evaluate(`(() => {
      const tab = q("#mcp .capability-tabs [data-runtime=${runtime}]");
      const dot = tab.querySelector(".runtime-dot");
      return Boolean(dot) && ["active", "off"].includes(dot.dataset.state) &&
        tab.title === (dot.dataset.state === "active" ? "Has active integrations" : "No active integrations");
    })()`), runtime);
  }
  let previous = ["antigravity"];
  for (const next of [["antigravity", "opencode"], ["opencode"], [], ["antigravity"]]) {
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

test("typed limits, automatic continuation, failure recovery and capacity errors stay truthful", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const session = await create("Failure");
    await appendSessionEvent(session, { type: "user", role: "user", content: "Original question" });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "Partial work" });
    await appendSessionEvent(session, { type: "meta", runtimeState: "failed" });
  });
  await evaluate('q(".session").click()');
  await until('q("#messages").textContent.includes("Turn failed.")');
  await evaluate(`const original=window.fetch;window.bodies=[];
    window.fetch=(path,opts)=>{
      if(path!=="/api/run")return original(path,opts);
      const body=JSON.parse(opts.body);
      bodies.push(body);
      if(body.prompt==="Too many")return Response.json({code:"run_limit",details:{limit:3,active:3}},{status:429});
      return new Response(new ReadableStream({start(c){
        window.emit=(type,data)=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data,at:Date.now()})+"\\n"));
        window.endLimit=limit=>{
          emit("result",{limit,stopReason:limit.kind==="context"?"failed":limit.kind==="output"?"truncated":"max-turns"});
          if(limit.kind==="context")emit("error","context error");
          emit("finished",{code:1});c.close();
        };
        emit("started",{id:"r"+bodies.length,sessionId:body.session});
      }}));
    };
    window.submit=text=>{q("#prompt").value=text;q("#composer").requestSubmit()};
    q("#run-auto").value="2";q("#prompt").value="/continue";q("#prompt").dispatchEvent(new Event("input"))`);
  // The transcript can arrive before provider settings enable the composer.
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('!q("#stop").hidden');
  assert.equal(await evaluate('bodies[0].options["auto-continue"]'), "2");
  assert.doesNotMatch(await evaluate('q("#chat").innerText + q("#run-status").innerText'), /Turn failed\.|Completed/);
  assert.match(await evaluate('q("#messages").innerText'), /Partial work/);
  await evaluate('emit("turn_limit",{action:"continued",autoContinued:1,autoContinueLimit:2})');
  await until('q("#run-note").innerText.includes("1/2")');
  await evaluate('endLimit({kind:"turns",source:"application",maxTurns:100,skippedToolCalls:2,continuable:true})');
  await until('q("#run-note button") && !q("#runtime").disabled');
  assert.match(await evaluate('q("#run-note").innerText'), /100 turns[\s\S]*2 proposed actions were not run/);
  for (const [kind, label] of [["turns","Antigravity"],["output","truncated"],["context","context window"]]) {
    await evaluate('q("#run-note button").click()');
    await until('!q("#stop").hidden');
    assert.equal(await evaluate('bodies.at(-1).prompt'), "/continue");
    assert.ok(await evaluate('!Object.hasOwn(bodies.at(-1).options,"auto-continue")'));
    await evaluate(`endLimit({kind:"${kind}",source:"provider",continuable:${kind!=="context"}})`);
    await until(`!q("#runtime").disabled && q("#run-note").innerText.includes("${label}")`);
    assert.notEqual(await evaluate('q("#run-status").innerText'), "Completed");
  }
  assert.deepEqual(await evaluate('Array.from(q("#run-note").querySelectorAll("button"),b=>b.textContent)'), ["Compact","Fork","New chat"]);
  await evaluate('submit("Too many")');
  await until('q("#run-note").textContent.includes("Up to 3 conversations") && !q("#runtime").disabled');
  assert.equal(await evaluate('q("#prompt").value'), "Too many");
});

test("native progress, safe pause and controlled resume stay with their chat", threadBrowser, async t => {
  const profile = { id: "profile-test", label: "Fixture", adapter: "openai-compatible", baseUrl: "https://example.com/v1",
    models: ["deepseek-chat"], modelPreferences: { "deepseek-chat": { name: "DeepSeek",
      reasoning: { control: "thinking.type", levels: ["none", "on"] } } } };
  const { evaluate, until, send } = await threadPage(t, async create => {
    await create("First");
    await create("Other");
  }, { get: () => ({ providers: [profile] }), keyStorage: () => false, key: async () => undefined });
  await evaluate(`const openChat = title => [...document.querySelectorAll(".session")]
      .find(row => row.querySelector("span").textContent === title).click();
    const original = window.fetch, prompts = [], pauses = [], changes = [];
    window.fetch = (path, opts) => {
      if (path === "/api/pause") {
        pauses.push([opts.method, JSON.parse(opts.body)]);
        return Response.json({ pausing: true });
      }
      if (path.startsWith("/api/reasoning?") && opts.method === "PATCH") changes.push(JSON.parse(opts.body));
      if (path !== "/api/run") return original(path, opts);
      const body = JSON.parse(opts.body);
      prompts.push(body.prompt);
      return new Response(new ReadableStream({ start(c) {
        window.emit = (type, data) => c.enqueue(new TextEncoder().encode(JSON.stringify({type, data, at: Date.now()}) + "\\n"));
        window.finish = reason => {
          emit("result", {stopReason: reason});
          emit("finished", {code: reason === "loop-guard" ? 1 : 0, paused: reason === "paused"});
          c.close();
        };
        emit("started", {id: "native-" + prompts.length, sessionId: body.session, canPause: true,
          model: {provider: "profile-test", model: "deepseek-chat"}, reasoning: prompts.length === 1 ? "on" : "none"});
        emit("message", {role: "user", content: body.prompt});
        emit("turn_progress", {turn: 3});
      }}));
    };
    openChat("First")`);
  await until('q("#breadcrumb").textContent === "First" && !q("#reasoning-mode").disabled');
  await evaluate('q("#prompt").value = "Start"; q("#composer").requestSubmit()');
  await until('q("#safe-pause") && q("#run-note").innerText.includes("Turn 3")');
  assert.match(await evaluate('q(".autonomy-strip").innerText'), /DeepSeek · On/);
  assert.doesNotMatch(await evaluate('q(".autonomy-strip").innerText'), /Turn 3\/|Auto-continue/);
  await evaluate(`emit("turn_limit", {action:"continued",maxTurns:6,autoContinued:1,autoContinueLimit:2});
    emit("recovery", {kind:"provider_backoff"})`);
  await until('q(".autonomy-strip .recovery")?.textContent === "Retrying provider"');
  assert.match(await evaluate('q(".autonomy-strip").innerText'), /Turn 3\/6[\s\S]*Auto-continue 1\/2/);
  await evaluate('q("#safe-pause").click()');
  await until('q("#safe-pause").disabled && q("#safe-pause").textContent === "Pausing…"');
  assert.deepEqual(await evaluate("pauses"), [["POST", { id: "native-1" }]]);
  assert.ok(await evaluate('!q("#stop").disabled && !q("#stop").hidden'));
  await evaluate('openChat("Other")');
  await until('q("#breadcrumb").textContent === "Other" && !q(".autonomy-strip")');
  await evaluate('emit("run_paused", {turns:3,skippedToolCalls:2}); finish("paused")');
  await until('!q(".session-row.running")');
  assert.equal(await evaluate('q("#run-note").hidden'), true);
  await evaluate('openChat("First")');
  await until('q(".autonomy-strip.paused") && !q("#resume-run").disabled && !q("#resume-reasoning").hidden');
  assert.match(await evaluate('q(".autonomy-strip").innerText'), /Paused safely[\s\S]*3 turns · 2 actions skipped/);
  assert.deepEqual(await evaluate('Array.from(q("#resume-reasoning").options, option => option.textContent)'), ["Auto", "Off", "On"]);
  await evaluate('q("#resume-reasoning").value="none"; q("#resume-reasoning").dispatchEvent(new Event("change"))');
  await until('!q("#resume-run").disabled && q("#reasoning-mode").value === "none"');
  assert.deepEqual(await evaluate("changes"), [{ reasoning: "none" }]);
  await evaluate('q("#prompt").value="A draft"; q("#resume-run").click()');
  await until('q("#alert").innerText.includes("current draft")');
  assert.deepEqual(await evaluate('prompts'), ["Start"]);
  await evaluate('q("#prompt").value=""; q("#resume-run").click()');
  await until('q("#safe-pause") && !q("#safe-pause").disabled');
  assert.deepEqual(await evaluate('prompts'), ["Start", "/continue"]);
  assert.doesNotMatch(await evaluate('q(".autonomy-strip").innerText'), /Retrying|Auto-continue|Pausing/);
  await evaluate('finish("paused")');
  await until('q("#resume-run") && !q("#resume-run").disabled');
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: false });
  assert.ok(await evaluate('q("#run-note").scrollWidth <= q("#run-note").clientWidth'));
  await evaluate('q(".paused input").value="  Review the changes  "; q("#resume-run").click()');
  await until('q("#safe-pause") && prompts.length === 3');
  assert.equal(await evaluate('prompts.at(-1)'), "Review the changes");
  await evaluate('finish("loop-guard")');
  await until('q("#run-note").innerText.includes("repeated identical tool errors")');
  await evaluate('q("#run-note button").click()');
  await until('prompts.length === 4 && q("#safe-pause")');
  assert.equal(await evaluate('prompts.at(-1)'), "/continue");
  await evaluate('finish("complete")');
  await until('q("#run-note").hidden && q("#stop").hidden');
});

test("renderer reload recovers run identity, approval count and refreshed transcript", threadBrowser, async t => {
  let saved;
  const { send, evaluate, until } = await threadPage(t, async create => { saved = await create("Restored"); });
  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.q = selector => document.querySelector(selector);
    window.active=true;window.controls=[];
    const original=window.fetch;
    window.fetch=(path,opts)=>{
      if(path==="/api/runs") return Response.json({limit:3,runs:active?[{
        id:"restored",kind:"chat",sessionId:${JSON.stringify(saved.id)},steering:"queued",pendingApprovals:1,
        canPause:true,pauseRequested:true,startedAt:Date.now()-4000
      }]:[]});
      if(path==="/api/steer"||path==="/api/stop"){
        controls.push(JSON.parse(opts.body));
        if(path==="/api/stop")window.active=false;
        return Response.json({steered:true,delivery:"queued",guidanceId:"recovered-guidance"});
      }
      return original(path,opts);
    };` });
  await send("Page.reload");
  await until('window.active && q(".session-row.running.awaiting")');
  await evaluate('q(".session").click()');
  await until('!q("#stop").hidden && q("#run-note").innerText.includes("Approval details")');
  assert.ok(await evaluate('q("#safe-pause").disabled && q("#safe-pause").textContent === "Pausing…"'));
  await evaluate('q("#prompt").value="New instruction";q("#composer").requestSubmit()');
  await until('q("#guidance [data-status=queued]")');
  await appendSessionEvent(saved, { type: "user", role: "user", content: "Saved while running" });
  await appendSessionEvent(saved, { type: "meta", runtimeState: "cancelled" });
  await evaluate('q("#stop").click()');
  await until('q("#stop").hidden && q("#messages").innerText.includes("Saved while running") && !q(".session-row.running")');
  assert.deepEqual(await evaluate("controls"), [{ id: "restored", text: "New instruction" }, { id: "restored" }]);
  assert.equal(await evaluate('q("#run-status").textContent'), "Cancelled");
});

test("project switches leave the original run live and show its project indicator", threadBrowser, async t => {
  const projects = [];
  let activeProjectId = "alpha";
  const { evaluate, until } = await threadPage(t, async (create, { workspace, home }) => {
    const other = join(home, "other");
    await mkdir(other);
    projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] },
      { id: "beta", name: "Beta", workspace: other, sources: [] });
    await create("Alpha chat");
  }, {
    get: () => ({ projects, activeProjectId }), keyStorage: () => false, key: async () => undefined,
    save: async update => { if (update.kind === "projectActivate") activeProjectId = update.id; },
  });
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]")');
  await evaluate(`const original=window.fetch;
    window.fetch=(path,opts)=>{
      if(path!=="/api/run")return original(path,opts);
      const body=JSON.parse(opts.body);
      return new Response(new ReadableStream({start(c){
        window.emit=(type,data)=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data,at:Date.now()})+"\\n"));
        window.finish=()=>c.close();
        emit("started",{id:"alpha-run",sessionId:body.session,projectId:body.projectId});
        emit("message",{role:"user",turnId:body.session+":1",content:body.prompt});
      }}));
    };
    q("#prompt").value="In alpha";q("#prompt").dispatchEvent(new Event("input"))`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q(".session-row.running") && q("[data-project=alpha] .project-running")?.textContent==="1 running"');
  await evaluate('q("#projects [data-project=beta]").click()');
  await until('q("#workspace-name").textContent==="Beta" && !q("#runtime").disabled');
  await evaluate('emit("message",{role:"assistant",content:"Background text"})');
  assert.ok(await evaluate('q("#stop").hidden && !q("#messages").textContent && !q("#add-hook").disabled'));
  await evaluate('q("#add-hook").click()');
  await until('q("#dialog").open && q("#dialog-title").textContent === "Add hook"');
  assert.ok(await evaluate('q("#dialog [name=event]").value === "pre_tool" && q("#dialog [name=command]")'));
  await evaluate('q("#cancel").click()');
  await until('!q("#dialog").open');
  await evaluate('q("#projects [data-project=alpha]").click()');
  await until('q(".session-row.running .session")?.disabled===false');
  await evaluate('q(".session-row.running .session").click()');
  await until('q("#messages").innerText.includes("Background text") && !q("#stop").hidden');
  await evaluate('emit("finished",{code:0});finish()');
  await until('!q(".session-row.running") && q("#stop").hidden');
});

test("lost submission retries with the same ID and attaches to the accepted run", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Lost response"); });
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]")');
  await evaluate(`const original=window.fetch;window.attempts=[];
    window.fetch=(path,opts)=>{
      if(path==="/api/run"){
        attempts.push(JSON.parse(opts.body));
        if(attempts.length===1)return Promise.reject(new TypeError("Failed to fetch"));
        return Response.json({code:"duplicate_request",details:{runId:"accepted",active:true}},{status:409});
      }
      if(path==="/api/runs") return Response.json({limit:3,runs:[{kind:"chat",sessionId:attempts[0].session,
        id:"accepted",steering:null,pendingApprovals:0}]});
      if(path==="/api/stop"){window.stopped=JSON.parse(opts.body);return Response.json({stopping:true});}
      return original(path,opts);
    };
    q("#prompt").value="Once";q("#prompt").dispatchEvent(new Event("input"))`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('!q("#stop").hidden && q(".session-row.running")');
  const ids = await evaluate("attempts.map(item=>item.clientRequestId)");
  assert.equal(ids.length, 2);
  assert.match(ids[0], /^[a-f0-9-]{36}$/);
  assert.equal(ids[0], ids[1]);
  await evaluate('q("#stop").click()');
  await until('window.stopped?.id==="accepted"');
  assert.equal(await evaluate('q("#prompt").value'), "");
});

test("approval inbox shows countdown, batch, risk and shortcuts with deny instructions", threadBrowser, async t => {
  let first;
  let second;
  const initScript = `
    window.inboxItems = [];
    window.activeRuns = [];
    window.decisions = [];
    window.penguinDesktop = { onFocusRun(callback) { window.focusRunCallback = callback; return () => {}; } };
    const originalFetch = window.fetch;
    window.fetch = async (path, options = {}) => {
      if (path === "/api/approvals") return Response.json({ approvals: window.inboxItems, timeoutMs: 300000, now: Date.now() });
      if (path === "/api/approval") {
        const decision = JSON.parse(options.body);
        window.decisions.push(decision);
        window.inboxItems = window.inboxItems.filter(item => item.id !== decision.id);
        const instruction = window.nextInstruction;
        delete window.nextInstruction;
        return Response.json({ decided: true, id: decision.id, runId: decision.runId, allow: decision.allow,
          ...(instruction ? { instruction } : {}) });
      }
      if (path === "/api/runs") {
        const active = (window.activeRuns || []).map(run => ({ ...run,
          pendingApprovals: window.inboxItems.filter(item => item.runId === run.id).length }));
        return Response.json({ limit: 3, runs: active, pendingApprovals: window.inboxItems.length, now: Date.now() });
      }
      return originalFetch(path, options);
    };`;
  const { evaluate, until } = await threadPage(t, async create => {
    first = await create("First chat");
    second = await create("Second chat");
  }, undefined, initScript);
  const expiry = await evaluate("Date.now()") + 125000;
  const approvals = [
    { id: "approval-a", runId: "run-7", sessionId: first.id, kind: "approval", tool: "bash",
      args: { command: "rm -rf build" }, summary: "Run rm -rf build", canRemember: true, redacted: true,
      risk: { level: "high", action: "execute", summary: "Delete build directory", command: "rm -rf build",
        cwd: "/workspace", signals: ["destructive-command"] },
      createdAt: Date.now(), expiresAt: expiry, batchIndex: 1, batchCount: 3 },
    { id: "approval-b", runId: "run-7", sessionId: first.id, kind: "approval", tool: "editFile",
      args: { path: "src/a.ts" }, summary: "Edit two files", canRemember: true, redacted: true,
      risk: { level: "medium", action: "edit", summary: "Edit 2 files", paths: ["src/a.ts", "src/b.ts"],
        pathsTruncated: true, diffStat: { files: 2, additions: 5, deletions: 3 }, signals: ["outside-workspace"] },
      createdAt: Date.now(), expiresAt: expiry, batchIndex: 2, batchCount: 3 },
    { id: "approval-c", runId: "run-7", sessionId: first.id, kind: "approval", tool: "readFile",
      args: { path: "note.txt" }, summary: "Read note.txt", canRemember: true, redacted: true, truncated: true,
      createdAt: Date.now(), expiresAt: expiry, batchIndex: 3, batchCount: 3 },
  ];
  await evaluate(`window.activeRuns = [{ id: "run-7", kind: "chat", sessionId: ${JSON.stringify(first.id)},
      steering: "queued", pendingApprovals: 3, canPause: true, pauseRequested: false, startedAt: Date.now() - 5000,
      stopRequested: false, runtime: "penguin", model: { provider: "fixture", model: "deepseek-chat" },
      permissionPreset: "workspace-write", phase: "approval", guidance: { mode: "queued", pending: 0, items: [] } }];
    window.inboxItems = ${JSON.stringify(approvals)};
    window.dispatchEvent(new Event("focus"));`);
  await until('!q("#approval-inbox-open").hidden && q("#approval-count").textContent === "3"');
  assert.equal(await evaluate('q("#approval-inbox-open").getAttribute("aria-label")'), "Approval inbox · 3 pending");
  await evaluate('q("#approval-inbox-open").click()');
  await until('q("#approval-inbox").open && q("#approval-list").querySelectorAll(".approval").length === 3');
  assert.ok(await evaluate(`document.activeElement === document.querySelector('[data-request-id="approval-a"] [data-action="deny"]')`));
  const firstPanel = await evaluate(`(() => {
    const panel = document.querySelector('[data-request-id="approval-a"]');
    return {
      title: panel.querySelector("strong").textContent,
      batch: panel.querySelector(".approval-batch").textContent,
      countdown: panel.querySelector(".approval-countdown").textContent,
      risk: panel.querySelector(".approval-risk").textContent,
      level: panel.querySelector(".approval-risk").dataset.level,
      command: panel.querySelector("pre").textContent,
      small: [...panel.querySelectorAll(":scope > small.muted")].map(node => node.textContent),
      instruction: panel.querySelector(".approval-instruction")?.placeholder,
      shortcuts: [...panel.querySelectorAll("[aria-keyshortcuts]")].map(node => [node.textContent, node.getAttribute("aria-keyshortcuts")]),
      links: [...panel.querySelectorAll(".approval-links button")].map(node => node.textContent),
    };
  })()`);
  assert.equal(firstPanel.title, "First chat");
  assert.equal(firstPanel.batch.trim(), "1 of 3");
  assert.match(firstPanel.countdown, /^Auto-deny in \d+:\d{2}$/);
  assert.equal(firstPanel.risk, "High risk · Delete build directory");
  assert.equal(firstPanel.level, "high");
  assert.equal(firstPanel.command, "/workspace\n$ rm -rf build");
  assert.ok(firstPanel.small.includes("Sensitive values are redacted."));
  assert.ok(firstPanel.small.some(text => text.includes("D · Deny") && text.includes("A · Allow once") && text.includes("Shift+A · Allow for this run")));
  assert.equal(firstPanel.instruction, "Deny with instruction (optional)");
  assert.deepEqual(firstPanel.shortcuts, [["Deny", "D"], ["Allow for this run", "Shift+A"], ["Allow once", "A"]]);
  assert.deepEqual(firstPanel.links, ["Open chat", "Change permissions for this chat"]);
  await waitFor(() => evaluate(`document.querySelector('[data-request-id="approval-a"] .approval-countdown').textContent !== ${JSON.stringify(firstPanel.countdown)}`),
    "approval countdown to tick");
  const richRisk = await evaluate(`document.querySelector('[data-request-id="approval-b"]').textContent`);
  assert.match(richRisk, /Medium risk · Edit 2 files/);
  assert.match(richRisk, /src\/a\.ts, src\/b\.ts …/);
  assert.match(richRisk, /2 files · \+5 \/ −3/);
  assert.match(await evaluate(`document.querySelector('[data-request-id="approval-c"]').textContent`), /Redacted · Some details were truncated\./);
  assert.equal(await evaluate(`document.querySelector('[data-request-id="approval-c"] .approval-batch').textContent`), "3 of 3");
  // Letters typed into the instruction field are not decisions.
  await evaluate(`const input = document.querySelector('[data-request-id="approval-a"] .approval-instruction');
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true, cancelable: true }))`);
  assert.equal(await evaluate("decisions.length"), 0);
  // D denies with the instruction and warns when the run could not take it.
  await evaluate(`document.querySelector('[data-request-id="approval-a"] .approval-instruction').value = "Use a temp directory instead";
    window.nextInstruction = { status: "not_delivered", reason: "run_closed" };
    const deny = document.querySelector('[data-request-id="approval-a"] [data-action="deny"]');
    deny.focus();
    deny.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true, cancelable: true }))`);
  await until(`decisions.length === 1 && !document.querySelector('[data-request-id="approval-a"]')`);
  assert.deepEqual(await evaluate("decisions[0]"), {
    id: "approval-a", runId: "run-7", allow: false, remember: false, instruction: "Use a temp directory instead",
  });
  await until(`[...document.querySelectorAll("#toasts .toast")].some(node => node.dataset.severity === "warning" &&
    node.textContent.includes("could not accept your instruction"))`);
  assert.equal(await evaluate('q("#approval-count").textContent'), "2");
  assert.ok(await evaluate(`document.activeElement === document.querySelector('[data-request-id="approval-b"] [data-action="deny"]')`));
  // A allows once; Shift+A allows for this run (remember scoped to the run).
  await evaluate(`const accept = document.querySelector('[data-request-id="approval-b"] [data-action="allow"]');
    accept.focus();
    accept.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }))`);
  await until(`decisions.length === 2 && !document.querySelector('[data-request-id="approval-b"]')`);
  assert.deepEqual(await evaluate("decisions[1]"), { id: "approval-b", runId: "run-7", allow: true, remember: false });
  await evaluate(`const always = document.querySelector('[data-request-id="approval-c"] [data-action="allow-run"]');
    always.focus();
    always.dispatchEvent(new KeyboardEvent("keydown", { key: "A", shiftKey: true, bubbles: true, cancelable: true }))`);
  await until(`decisions.length === 3 && !document.querySelector('[data-request-id="approval-c"]')`);
  assert.deepEqual(await evaluate("decisions[2]"), { id: "approval-c", runId: "run-7", allow: true, remember: true });
  await until(`q("#approval-list").textContent.includes("No pending approvals.") && q("#approval-inbox-open").hidden &&
    q("#approval-count").textContent === "0"`);
  assert.ok(await evaluate('document.activeElement === q("#approval-inbox-close")'));
  // An expired approval disables its decision buttons, but its chat links still work.
  await evaluate(`window.activeRuns = [...window.activeRuns, { id: "run-8", kind: "chat", sessionId: ${JSON.stringify(second.id)},
      steering: null, pendingApprovals: 0, canPause: false, pauseRequested: false, startedAt: Date.now() - 1000,
      stopRequested: false, runtime: "penguin", model: { provider: "fixture", model: "deepseek-chat" },
      permissionPreset: "read-only", phase: "responding", guidance: { mode: null, pending: 0, items: [] } }];
    window.inboxItems = [{ id: "approval-d", runId: "run-8", sessionId: ${JSON.stringify(second.id)},
      kind: "approval", tool: "readFile", args: { path: "note.txt" }, summary: "Read note.txt", createdAt: Date.now(),
      expiresAt: Date.now() + 500, batchIndex: 1, batchCount: 1 }];
    window.dispatchEvent(new Event("focus"));`);
  await until(`document.querySelector('[data-request-id="approval-d"] .approval-countdown')?.textContent === "Expired"`);
  assert.ok(await evaluate(`[...document.querySelectorAll('[data-request-id="approval-d"] .row-actions button')].every(node => node.disabled)`));
  assert.equal(await evaluate('q("#approval-count").textContent'), "1");
  await evaluate(`[...document.querySelectorAll('[data-request-id="approval-d"] .approval-links button')]
    .find(node => node.textContent.includes("Change permissions")).click()`);
  await until(`!q("#approval-inbox").open && q("#permission-picker").open && q("#breadcrumb").textContent === "Second chat"`);
  await until(`q("#effective-policy")?.textContent.startsWith("Effective policy · ") && /\\d+ rules/.test(q("#effective-policy").textContent)`);
  assert.match(await evaluate('q("#effective-policy").textContent'), /Default approvals[\s\S]*Untrusted workspace/);
  await evaluate('q("#permission-picker").open = false');
  await evaluate(`[...document.querySelectorAll(".session-row .session")].find(node => node.textContent.includes("First chat")).click()`);
  await until('q("#breadcrumb").textContent === "First chat"');
  await evaluate('q("#approval-inbox-open").click()');
  await until(`q("#approval-inbox").open && document.querySelector('[data-request-id="approval-d"]')`);
  await evaluate(`[...document.querySelectorAll('[data-request-id="approval-d"] .approval-links button')]
    .find(node => node.textContent === "Open chat").click()`);
  await until(`!q("#approval-inbox").open && q("#breadcrumb").textContent === "Second chat"`);
});

test("run cockpit lists telemetry and jumps, steers and stops runs", threadBrowser, async t => {
  let first;
  let second;
  const initScript = `
    window.activeRuns = [];
    window.steerBodies = [];
    window.stopBodies = [];
    window.penguinDesktop = { onFocusRun(callback) { window.focusRunCallback = callback; return () => {}; } };
    const originalFetch = window.fetch;
    window.fetch = async (path, options = {}) => {
      if (path === "/api/runs") return Response.json({ limit: 3, runs: window.activeRuns, pendingApprovals: 0, now: Date.now() });
      if (path === "/api/approvals") return Response.json({ approvals: [], timeoutMs: 300000, now: Date.now() });
      if (path === "/api/steer") {
        window.steerBodies.push(JSON.parse(options.body));
        return Response.json({ steered: true, delivery: "queued", guidanceId: "g", position: 1 });
      }
      if (path === "/api/stop") {
        const body = JSON.parse(options.body);
        window.stopBodies.push(body);
        window.activeRuns = window.activeRuns.map(run => run.id === body.id ? { ...run, stopRequested: true } : run);
        return Response.json({ stopping: true, id: body.id });
      }
      return originalFetch(path, options);
    };`;
  const { evaluate, until } = await threadPage(t, async create => {
    first = await create("Alpha task");
    second = await create("Beta task");
  }, undefined, initScript);
  await evaluate(`window.activeRuns = [
    { id: "run-a", kind: "chat", sessionId: ${JSON.stringify(second.id)}, steering: "queued", pendingApprovals: 1,
      canPause: true, pauseRequested: false, startedAt: Date.now() - 65000, stopRequested: false, runtime: "penguin",
      model: { provider: "fixture", model: "deepseek-chat" }, permissionPreset: "workspace-write", phase: "approval",
      guidance: { mode: "queued", pending: 2, items: [] },
      telemetry: { responses: 1, tokens: { reported: { promptTokens: 100, completionTokens: 20 }, estimated: {} },
        context: null, model: { provider: "fixture", model: "deepseek-chat" },
        cost: { status: "partial", currency: "USD", amount: 0.42, pricedResponses: 1, unpricedResponses: 1,
          reasons: ["no-price"], priceSource: "user-config" }, updatedAt: Date.now() } },
    { id: "run-b", kind: "chat", sessionId: ${JSON.stringify(first.id)}, steering: null, pendingApprovals: 0,
      canPause: false, pauseRequested: false, startedAt: Date.now() - 12000, stopRequested: true, runtime: "claude",
      model: { model: "sonnet" }, permissionPreset: "read-only", phase: "responding",
      guidance: { mode: null, pending: 0, items: [] } },
    { id: "run-c", kind: "chat", sessionId: null, steering: "immediate", pendingApprovals: 0, canPause: false,
      pauseRequested: false, startedAt: Date.now() - 1000, stopRequested: false, runtime: "codex",
      model: { model: "gpt" }, permissionPreset: "full-access", phase: "starting",
      guidance: { mode: "immediate", pending: 0, items: [] } },
  ];
  window.dispatchEvent(new Event("focus"));`);
  await until('q("#run-count").textContent === "3" && q("#run-cockpit-open").getAttribute("aria-label") === "Running conversations · 3"');
  await evaluate('q("#run-cockpit-open").click()');
  await until('q("#run-cockpit").matches(":popover-open") && document.querySelectorAll("#run-list .run-card").length === 3');
  const cards = await evaluate(`[...document.querySelectorAll("#run-list .run-card")].map(card => ({
    id: card.dataset.runId,
    title: card.querySelector("strong").textContent,
    model: card.children[1].textContent,
    phase: card.children[2].textContent,
    duration: card.children[3].textContent,
    actions: [...card.querySelectorAll(".row-actions button")].map(node => ({ label: node.textContent, disabled: node.disabled })),
  }))`);
  const byId = Object.fromEntries(cards.map(card => [card.id, card]));
  assert.equal(byId["run-a"].title, "Beta task");
  assert.equal(byId["run-a"].model, "Penguin · deepseek-chat · workspace-write · Partial cost 0.42 USD");
  assert.equal(byId["run-a"].phase, "Approval · 1 approval · 2 queued");
  assert.match(byId["run-a"].duration, /^1m \d+s$/);
  assert.deepEqual(byId["run-a"].actions, [
    { label: "Open chat", disabled: false }, { label: "Steer", disabled: false }, { label: "Stop", disabled: false },
  ]);
  assert.equal(byId["run-b"].title, "Alpha task");
  assert.equal(byId["run-b"].model, "Claude Code · sonnet · read-only");
  assert.equal(byId["run-b"].phase, "Stopping… · 0 approvals · 0 queued");
  assert.deepEqual(byId["run-b"].actions, [
    { label: "Open chat", disabled: false }, { label: "Steer", disabled: true }, { label: "Stop", disabled: true },
  ]);
  assert.equal(byId["run-c"].title, "Conversation");
  assert.equal(byId["run-c"].model, "Codex · gpt · full-access");
  assert.equal(byId["run-c"].phase, "Starting · 0 approvals · 0 queued");
  assert.deepEqual(byId["run-c"].actions, [
    { label: "Open chat", disabled: true }, { label: "Steer", disabled: false }, { label: "Stop", disabled: false },
  ]);
  // Steer opens a dialog, hides the popover and posts the instruction to the selected run.
  await evaluate(`document.querySelector('[data-run-id="run-a"] .row-actions button:nth-child(2)').click()`);
  await until('q("#dialog").open && q("#dialog-title").textContent === "Steer run" && !q("#run-cockpit").matches(":popover-open")');
  assert.match(await evaluate('q("#dialog-body").textContent'), /Beta task/);
  await evaluate('q("#dialog-body textarea").value = "Keep tests focused"; q("#confirm").click()');
  await until('steerBodies.length === 1 && !q("#dialog").open');
  assert.deepEqual(await evaluate("steerBodies[0]"), { id: "run-a", text: "Keep tests focused", mode: "steer" });
  // Stop posts the run ID and reflects the stopping state in the card.
  await evaluate('q("#run-cockpit-open").click()');
  await until('q("#run-cockpit").matches(":popover-open") && document.querySelectorAll("#run-list .run-card").length === 3');
  await evaluate(`document.querySelector('[data-run-id="run-a"] .row-actions button:last-child').click()`);
  await until('stopBodies.length === 1');
  assert.deepEqual(await evaluate("stopBodies[0]"), { id: "run-a" });
  await until(`document.querySelector('[data-run-id="run-a"] .run-phase').textContent.startsWith("Stopping…")`);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('[data-run-id="run-a"] .row-actions button')].map(node => node.disabled)`),
    [false, true, true]);
  // Jump opens the run's chat; notification focus uses the same run switch.
  await evaluate(`document.querySelector('[data-run-id="run-a"] .row-actions button').click()`);
  await until('!q("#run-cockpit").matches(":popover-open") && q("#breadcrumb").textContent === "Beta task"');
  await until('typeof focusRunCallback === "function"');
  await evaluate(`focusRunCallback({ kind: "approval", runId: "run-b", sessionId: ${JSON.stringify(first.id)}, projectId: null })`);
  await until('q("#breadcrumb").textContent === "Alpha task" && !q("#run-cockpit").matches(":popover-open")');
});

test("reloaded run reconnects, streams uncommitted text and resumes after its last event", threadBrowser, async t => {
  let saved;
  const { send, evaluate, until } = await threadPage(t, async create => { saved = await create("Recovering"); });
  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.q = selector => document.querySelector(selector);
    window.active = true;
    window.eventPaths = [];
    window.reattachStreams = 0;
    const originalFetch = window.fetch;
    window.fetch = (path, options = {}) => {
      if (path === "/api/runs") return Response.json({ limit: 3, now: Date.now(), pendingApprovals: 0, runs: window.active ? [{
        id: "recovered-run", kind: "chat", sessionId: ${JSON.stringify(saved.id)}, steering: "queued", pendingApprovals: 0,
        canPause: true, pauseRequested: false, startedAt: Date.now() - 5000, stopRequested: false, runtime: "penguin",
        model: { provider: "fixture", model: "deepseek-chat" }, permissionPreset: "workspace-write", phase: "responding",
        guidance: { mode: "queued", pending: 0, items: [] }, lastSeq: 4,
      }] : [] });
      if (path === "/api/runs/recovered-run") return Response.json({ active: true, run: {
        id: "recovered-run", sessionId: ${JSON.stringify(saved.id)}, steering: "queued", pendingApprovals: 0,
      } });
      if (path.startsWith("/api/runs/recovered-run/events")) {
        window.eventPaths.push(path);
        window.reattachStreams++;
        return new Response(new ReadableStream({ start(controller) {
          window.emitRecovered = (type, data, seq) => controller.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, seq }) + "\\n"));
          window.closeRecovered = () => controller.close();
        } }));
      }
      if (path === "/api/run") {
        window.reloadedRunPost = true;
        return Response.json({ error: "Should not resubmit" }, { status: 409 });
      }
      if (path === "/api/stop") return Response.json({ stopping: true });
      return originalFetch(path, options);
    };` });
  await send("Page.reload");
  await until('q(".session-row.running")');
  await evaluate('q(".session").click()');
  await until('!q("#stop").hidden && q("#run-status").textContent === "Reconnecting…"');
  assert.equal(await evaluate("eventPaths[0]"), "/api/runs/recovered-run/events?after=4");
  await evaluate(`emitRecovered("attached", { run: { id: "recovered-run", steering: "queued", pendingApprovals: 0,
    phase: "responding", stopRequested: false, pauseRequested: false }, replay: { from: 5, to: 4, gap: false } })`);
  await until('q("#run-status").textContent === "Responding" && q("#run-status").dataset.state === "active"');
  await evaluate('emitRecovered("message_delta", { delta: "Working" }, 5)');
  await until('q(".restored-response")?.textContent === "Working"');
  await evaluate('emitRecovered("message_delta", { delta: " on it" }, 6)');
  await until('q(".restored-response")?.textContent === "Working on it"');
  await appendSessionEvent(saved, { type: "assistant", role: "assistant", content: "Committed while reloaded" });
  await evaluate('emitRecovered("message", { role: "assistant", content: "Committed while reloaded" }, 7)');
  await until('!q(".restored-response") && q("#messages").innerText.includes("Committed while reloaded") && !q("#stop").hidden');
  // A lost stream reconnects from the last cursor instead of submitting the prompt again.
  await evaluate("closeRecovered()");
  await until('eventPaths.length === 2 && q("#run-status").textContent === "Reconnecting…"');
  assert.equal(await evaluate("eventPaths[1]"), "/api/runs/recovered-run/events?after=7");
  assert.equal(await evaluate("Boolean(window.reloadedRunPost)"), false);
  await evaluate(`emitRecovered("attached", { run: { id: "recovered-run", steering: "queued", pendingApprovals: 0,
    phase: "responding", stopRequested: false, pauseRequested: false }, replay: { from: 8, to: 7, gap: false } })`);
  await until('q("#run-status").textContent === "Responding"');
  await evaluate(`window.active = false;
    emitRecovered("finished", { code: 0, stopped: false }, 8);
    closeRecovered();`);
  await until('!q(".session-row.running") && q("#stop").hidden');
  assert.equal(await evaluate("Boolean(window.reloadedRunPost)"), false);
});

test("trust banner and dialog grant, list and revoke folders while effective policy stays visible", threadBrowser, async t => {
  let workspace;
  let home;
  const { evaluate, until } = await threadPage(t, async (create, context) => {
    workspace = context.workspace;
    home = context.home;
    await create("Trusted chat");
  });
  const realWorkspace = await realpath(workspace);
  assert.ok(await evaluate('!q("#trust-banner").hidden && q("#trust-banner").textContent.includes("Untrusted workspace")'));
  assert.match(await evaluate('q("#settings-trust").textContent'), /^Untrusted workspace\. Project hooks/);
  await evaluate('q("#review-trust").click()');
  await until('q("#dialog").open && q("#dialog-title").textContent === "Workspace trust"');
  assert.equal(await evaluate('q("#trust-workspace").textContent'), realWorkspace);
  assert.match(await evaluate('q("#trusted-folders").textContent'), /No saved folders\./);
  assert.equal(await evaluate('q("#dialog-body input[name=trust]")?.type'), "checkbox");
  assert.equal(await evaluate('q("#confirm").textContent'), "Trust folder");
  // Confirming without checking the required trust box does not send a request.
  await evaluate('q("#confirm").click()');
  await delay(150);
  assert.ok(await evaluate('q("#dialog").open'));
  assert.equal(existsSync(join(home, "trusted-projects.json")), false);
  await evaluate('q("#dialog-body input[name=trust]").click(); q("#confirm").click()');
  await until('!q("#dialog").open && q("#trust-banner").hidden');
  assert.match(await evaluate('q("#settings-trust").textContent'), /^This folder is trusted\./);
  const granted = JSON.parse(await readFile(join(home, "trusted-projects.json"), "utf8"));
  assert.deepEqual(granted.folders.map(folder => folder.path), [realWorkspace]);
  await evaluate(`q('[data-view="settings"]').click(); q('[data-settings="security"]').click()`);
  await until('!q("#settings").hidden && !q("#change-permission").disabled');
  await evaluate('q("#manage-trust").click()');
  await until('q("#dialog").open && q("#dialog-title").textContent === "Workspace trust" && q("#confirm").textContent === "Done"');
  assert.equal(await evaluate('q("#cancel").hidden'), true);
  assert.equal(await evaluate('q("#dialog-body input[name=trust]")'), null);
  assert.ok((await evaluate('q("#trusted-folders").textContent')).includes(realWorkspace));
  assert.equal(await evaluate('q("#trusted-folders .trusted-folder button").textContent'), "Revoke");
  assert.equal(await evaluate('q("#trusted-folders .trusted-folder button").getAttribute("aria-label")'), "Revoke trust for " + realWorkspace);
  await evaluate('q("#trusted-folders .trusted-folder button").click()');
  await until('q("#dialog").open && q("#confirm").textContent === "Trust folder" && !q("#trust-banner").hidden');
  assert.equal(await evaluate('q("#cancel").hidden'), false);
  assert.match(await evaluate('q("#trusted-folders").textContent'), /No saved folders\./);
  assert.ok(await evaluate('q("#dialog-body input[name=trust]")'));
  assert.deepEqual(JSON.parse(await readFile(join(home, "trusted-projects.json"), "utf8")).folders, []);
  await evaluate('q("#cancel").click()');
  await until('!q("#dialog").open');
  // The effective policy summary combines preset, approval mode, sandbox, rules and trust.
  await evaluate('q("#change-permission").click()');
  await until('!q("#chat").hidden && q("#permission-picker").open');
  await until(`q("#effective-policy")?.textContent.startsWith("Effective policy · ") && /\\d+ rules/.test(q("#effective-policy").textContent)`);
  const summary = await evaluate('q("#effective-policy").textContent');
  assert.match(summary, /Default approvals/);
  assert.match(summary, /Shell /);
  assert.match(summary, /Untrusted workspace/);
  assert.match(await evaluate('q("#settings-permissions").textContent'), /^This chat · /);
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
    ["tab-files", "tab-diffs", "tab-review", "tab-details", "tab-drafts", "tab-artifacts", "tab-browser", "tab-sidechat"]);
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

test("Chromium routes local redirects, subresources and WebSockets through browser policy", threadBrowser, async t => {
  const { browserProxy } = await import("../../src/desktop/browser-network.ts");
  const root = await mkdtemp(join(tmpdir(), "penguin-browser-network-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const proxy = await browserProxy({ blockedOrigins: () => [], previewOrigin: () => undefined, resolve: async () => ["127.0.0.1"] });
  t.after(() => proxy.close());
  let contacts = 0;
  const target = createServer((_req, res) => { contacts++; res.end("private"); });
  target.on("upgrade", (_req, socket) => { contacts++; socket.destroy(); });
  const listen = async server => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    return "http://127.0.0.1:" + server.address().port;
  };
  const secret = await listen(target);
  const local = await listen(createServer((req, res) => {
    if (req.url === "/redirect") { res.writeHead(302, { Location: secret }); res.end(); return; }
    res.setHeader("Content-Type", "text/html");
    res.end(`<title>Allowed</title><script>
      window.failures=0;
      fetch("${secret}").catch(()=>failures++);
      new WebSocket("${secret.replace("http:", "ws:")}").onerror=()=>failures++;
      </script>`);
  }));
  await proxy.network.userNavigation(new URL(local), async () => true);
  const { send, evaluate } = await browserPage(t, join(root, "profile"),
    ["--proxy-server=socks5://127.0.0.1:" + proxy.port, "--proxy-bypass-list=<-loopback>"]);
  await send("Page.navigate", { url: local });
  await waitFor(() => evaluate('document.title==="Allowed" && window.failures===2'), "blocked subrequests");
  const redirect = await send("Page.navigate", { url: local + "/redirect" });
  assert.match(redirect.errorText, /SOCKS|PROXY/);
  assert.equal(contacts, 0);
});

test("Ice Line themes, keyboard focus, Settings search and serialized appearance autosave", threadBrowser, async t => {
  let appearance = { theme: "dark", accent: "green", systemColor: "penguin", palette: { text: "#zzz", unknown: "x" } };
  const writes = [];
  let rejectNext = false;
  const { evaluate, until, send } = await threadPage(t, async create => {
    const session = await create("Ice Line");
    await appendSessionEvent(session, { type: "user", role: "user", content: "Show me" });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "An example.\n\n```js\nlet count = 0;\n```" });
  }, {
    get: () => ({ appearance }), keyStorage: () => false, key: async () => undefined,
    async save(update) {
      assert.equal(update.kind, "appearance");
      writes.push(update);
      if (rejectNext) throw new Error("Cannot write preferences");
      if (writes.length === 1) await delay(500);
      appearance = update;
    },
  });
  await evaluate(`q(".session").click();
    window.input = (selector, value) => {
      const field = q(selector);
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    window.ring = (selector, surface = selector) => {
      q(selector).focus();
      const style = getComputedStyle(q(surface));
      return q(selector).matches(":focus-visible") && style.outlineWidth === "2px" &&
        style.outlineColor === "rgb(255, 255, 255)" && style.boxShadow.includes("rgb(16, 17, 20)");
    };
    window.composerRing = (selector = "#prompt") => {
      const probe = document.createElement("span");
      probe.style.color = "var(--accent)";
      document.body.append(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      q(selector).focus();
      const style = getComputedStyle(q("#composer"));
      return q(selector).matches(":focus-visible") && style.outlineWidth === "2px" &&
        style.outlineColor === accent && style.outlineOffset === "-1px" &&
        !style.boxShadow.includes("rgb(16, 17, 20)");
    }; void 0`);
  await until('q(".code-head button") && !q("#runtime").disabled');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  assert.ok(await evaluate(`composerRing("#prompt") && ring(".code-head button") && ring("#workbench-toggle")`), "composer, code and toolbar focus");
  assert.ok(await evaluate(`q("#send:disabled").getAttribute("aria-description") && !q("#guidance[aria-live], #draft-count[aria-live]")`));
  assert.ok(await evaluate('q("#chat-actions").open=true; ring("#usage-open")'));
  await evaluate('q("[data-view=settings]").click(); q("[data-settings=interface]").click()');
  await until('!q("#agent-settings fieldset").disabled');
  assert.equal(await evaluate('getComputedStyle(document.documentElement).backgroundColor'), "rgb(18, 19, 21)");
  assert.ok(await evaluate(`ring("#settings-search") && ring("[name=theme]:checked", "[name=theme]:checked + span")`), "settings keyboard focus");
  for (const [query, selector] of [
    ["autonomy", "#autonomy"], ["project instructions", "#project-behavior textarea"],
    ["default provider", "#default-provider"], ["MCP servers", "[data-open-view=mcp]"],
    ["test shell", "#probe-sandbox"], ["hue", "#palette-hue"], ["density", "[name=density]"],
  ]) {
    await evaluate(`input("#settings-search", "${query}"); q("#settings-results button").click()`);
    assert.ok(await evaluate(`document.activeElement === q("${selector}") && q("${selector}").getClientRects().length > 0`), query);
  }
  await evaluate('input("#settings-search", ""); input("#palette-hex", "#oops")');
  assert.ok(await evaluate('!q("#palette-hex").checkValidity() && q("#palette-error").textContent.includes("HEX")'));
  assert.equal(writes.length, 0);
  await evaluate('input("#palette-role", "text"); input("#palette-role", "background"); q("[value=light]").click()');
  await waitFor(() => writes.length === 1, "first appearance write");
  await evaluate('input("[name=density]", "compact")');
  await until('q("#appearance-status").textContent === "Saved" && document.documentElement.dataset.density === "compact"');
  assert.equal(appearance.theme, "light");
  assert.deepEqual(appearance.palette, {});
  assert.equal(await evaluate('q("#palette-hex").value'), "#oops");
  assert.equal(await evaluate('getComputedStyle(document.documentElement).backgroundColor'), "rgb(250, 251, 252)");
  assert.ok(await evaluate('ring("#palette-role")'));
  await evaluate('input("#palette-hex", "#121315")');
  await until('q("#appearance-status").textContent === "Saved"');
  assert.ok(await evaluate(`!q("#theme-override").hidden && q("[name=theme]").getAttribute("aria-describedby") === "theme-override" &&
    [document.documentElement, q("#appearance-preview")].every(node => getComputedStyle(node).colorScheme === "dark")`),
    "native controls follow custom contrast, with the theme override explained");
  await evaluate('input("#palette-hex", "#777777"); input("#palette-role", "text"); input("#palette-hex", "#777777")');
  await until('q("#appearance-status").textContent === "Saved"');
  assert.ok(await evaluate('q("#palette-contrast").textContent.includes("adjusted") && ring("#palette-hex")'), "custom focus");
  const foreground = await evaluate('getComputedStyle(document.documentElement).getPropertyValue("--text")');
  assert.ok(contrastRatio(foreground, "#777777") >= 4.5);
  rejectNext = true;
  await evaluate('q("[value=dark]").click()');
  await until('q("#appearance-status").textContent.startsWith("Not saved")');
  assert.equal(await evaluate('q("[name=theme]:checked").value'), "light");
  assert.equal(appearance.density, "compact");
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 640, deviceScaleFactor: 1, mobile: false });
  for (const category of ["overview", "interface", "chat-input", "voice", "notifications", "shortcuts", "models", "agent", "prompt",
    "integrations", "catalog", "workspace", "memory", "security", "advanced", "about"]) {
    assert.ok(await evaluate(`q("[data-settings=${category}]").click();
      q(".settings-detail").scrollWidth <= q(".settings-detail").clientWidth + 1`), category);
  }
  await evaluate('q("[data-settings=integrations]").click(); q("[data-open-view=skills]").click()');
  assert.ok(await evaluate('!q("#skills").hidden && document.activeElement === q("#skills-title")'));
});

test("Settings starts on Overview and deep links, modified scope, copy actions and reset stay addressable", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, create => create("Settings shell"), {
    get: () => ({}), keyStorage: () => false, key: async () => undefined, save: async () => {},
  }, `
    window.copied = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true,
      value: { writeText: async text => { window.copied.push(text); } } });
  `);
  // The whole Settings row is the button, version included.
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('q("#version").checkVisibility()');
  await until('q("#version").textContent.length > 0');
  assert.deepEqual(await evaluate(`(() => {
    const control = q('button[data-view=settings]');
    return { parent: q("#version").parentElement === control, stray: !!q(".workspace-footer > #version") };
  })()`), { parent: true, stray: false });
  const settingsRow = await evaluate(`(() => {
    const control = q('button[data-view=settings]'), nav = control.closest("nav"), version = q("#version");
    const c = control.getBoundingClientRect(), n = nav.getBoundingClientRect(), v = version.getBoundingClientRect();
    return { control: c.width, nav: n.width, left: v.left - c.left, right: c.right - v.right,
      text: version.textContent, visible: version.checkVisibility() };
  })()`);
  assert.ok(settingsRow.visible && settingsRow.text.length > 0, JSON.stringify(settingsRow));
  assert.ok(Math.abs(settingsRow.control - settingsRow.nav) <= 1, "the Settings button fills its row: " + JSON.stringify(settingsRow));
  assert.ok(settingsRow.left > settingsRow.control / 2 && settingsRow.right >= -0.5 && settingsRow.right <= 12,
    "the version sits at the row's trailing edge: " + JSON.stringify(settingsRow));
  await evaluate('q("#version").click()');
  await until('!q("#settings").hidden && q("[data-settings=overview]").getAttribute("aria-current") === "true" && !q("[data-settings-panel=overview]").hidden');
  assert.equal(await evaluate('q("#settings-page-title").textContent'), "Overview");
  await evaluate('q("[data-settings=overview]").click()');
  await until('q("#settings-index").textContent === "Start"');
  assert.ok(await evaluate(`q("#settings-overview .overview-board") &&
    [...q("#settings-overview").querySelectorAll(".overview-card")].length >= 3`), "overview cards");

  // Attention is a block above the cards, and a status carries an icon and words, not only colour.
  const attention = await evaluate(`(() => {
    const block = q("#settings-overview .overview-attention"), board = q("#settings-overview .overview-board");
    if (!block || !board) return null;
    return { before: (block.compareDocumentPosition(board) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      above: block.getBoundingClientRect().bottom <= board.getBoundingClientRect().top,
      heading: block.querySelector("h2")?.textContent, rows: [...block.querySelectorAll("button")].map(node => node.textContent.trim()) };
  })()`);
  assert.ok(attention?.before && attention.above, "the attention block sits before the cards: " + JSON.stringify(attention));
  assert.match(attention.heading, /Needs attention/);
  assert.ok(attention.rows.length >= 1, "attention names the problem: " + JSON.stringify(attention.rows));
  const status = await evaluate(`(() => {
    const card = q('#settings-overview .overview-card[data-status="attention"]');
    const strong = card?.querySelector("strong");
    return { status: card?.dataset.status, icon: strong?.querySelector("svg use")?.getAttribute("href"),
      hidden: strong?.querySelector("svg")?.getAttribute("aria-hidden"), text: card?.textContent ?? "" };
  })()`);
  assert.equal(status.status, "attention");
  assert.equal(status.icon, "#i-warning");
  assert.equal(status.hidden, "true");
  assert.match(status.text, /Not set/);

  // A redraw keeps the keyboard on the same card instead of dropping it on the body.
  await evaluate('q("#settings-overview .overview-card").focus()');
  const focusedKey = await evaluate('document.activeElement.dataset.focusKey');
  assert.ok(focusedKey, "the card is focusable and keyed");
  await evaluate('q("[data-settings=overview]").click()');
  await until(`document.activeElement?.dataset?.focusKey === ${JSON.stringify(focusedKey)} && document.activeElement.closest("#settings-overview")`);

  assert.deepEqual(await evaluate(`[...document.querySelectorAll("#settings-categories [role=group] .settings-group")].map(node => node.textContent)`),
    ["General", "Intelligence", "Extensions", "Workspace", "System"]);

  // Jumping between subsections should not flash an entire section as a search result.
  await evaluate('q("[data-settings=workspace]").click()');
  await until('q("[data-anchor=project-trust]")');
  await evaluate('q("[data-anchor=project-trust]").click()');
  await until('document.activeElement === q("[data-subsection=project-trust] h2")');
  assert.equal(await evaluate('q("[data-subsection=project-trust]").classList.contains("setting-target")'), false);
  await until('q("[data-anchor=project-trust]").getAttribute("aria-current") === "location"');

  // Deep links address a page, an anchor and an old section name.
  await evaluate('location.hash = "#settings/agent/autonomy"');
  await until('q("[data-settings=agent]").getAttribute("aria-current") === "true" && !q("[data-settings-panel=agent]").hidden');
  assert.equal(await evaluate('q("#settings-page-title").textContent'), "Agent");
  assert.equal(await evaluate('document.activeElement?.id'), "autonomy");
  await until('location.hash.includes("settingsSection=agent") && location.hash.includes("anchor=autonomy")');
  await evaluate('location.hash = "#settings/behavior/autonomy"');
  await until('!q("[data-settings-panel=agent]").hidden && document.activeElement?.id === "autonomy"');

  // A changed value is marked, filterable by scope and collects on Overview.
  await evaluate(`(() => { const field = q("#autonomy"); field.value = "85"; field.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await until('q("[data-setting-id=\\"agent.autonomy\\"]").hasAttribute("data-modified")');
  await until('q("#settings-scope-filter [data-scope-filter=modified]")');
  await evaluate('q("#settings-scope-filter [data-scope-filter=modified]").click()');
  assert.ok(await evaluate(`q("[data-setting-id=\\"agent.autonomy\\"]").closest(".section-block").classList.contains("scope-dimmed") === false`));
  await evaluate('q("#settings-scope-filter [data-scope-filter=all]").click()');
  await evaluate('q("[data-settings=overview]").click()');
  await until('!q("[data-settings-panel=overview]").hidden && q("#settings-overview").textContent.includes("Changed from default")');
  assert.ok(await evaluate(`[...q("#settings-overview").querySelectorAll(".overview-section button")].some(node => node.textContent.includes("Autonomy") && node.textContent.includes("Agent"))`));
  await evaluate(`[...q("#settings-overview").querySelectorAll(".overview-section button")].find(node => node.textContent.includes("Autonomy")).click()`);
  await until('!q("[data-settings-panel=agent]").hidden && document.activeElement?.id === "autonomy"');
  await evaluate('q("#settings-search").value = "@modified"; q("#settings-search").dispatchEvent(new Event("input"))');
  await until(`[...document.querySelectorAll("#settings-results button")].some(node => node.textContent.includes("Autonomy") && node.textContent.includes("Agent"))`);
  assert.ok(await evaluate(`![...document.querySelectorAll("#settings-results button")].some(node => node.textContent.includes("Theme"))`));
  await evaluate('q("#settings-search").value = ""; q("#settings-search").dispatchEvent(new Event("input"))');

  // Copy link and setting ID from the per-setting menu.
  await evaluate('q("[data-setting-id=\\"agent.autonomy\\"] .setting-menu").click()');
  await until('q("#setting-popover").matches(":popover-open")');
  await evaluate(`[...q("#setting-popover").querySelectorAll(".popover-action")].find(node => node.textContent === "Copy link").click()`);
  await until('window.copied.length === 1');
  assert.deepEqual(await evaluate("window.copied"), ["#settings/agent/autonomy"]);
  assert.match(await evaluate('q("#toasts").textContent'), /Link copied\./);
  await evaluate('q("[data-setting-id=\\"agent.autonomy\\"] .setting-menu").click()');
  await until('q("#setting-popover").matches(":popover-open")');
  await evaluate(`[...q("#setting-popover").querySelectorAll(".popover-action")].find(node => node.textContent === "Copy setting ID").click()`);
  await until('window.copied.length === 2');
  assert.deepEqual(await evaluate("window.copied"), ["#settings/agent/autonomy", "agent.autonomy"]);

  // Per-setting reset restores the default and clears the modified mark.
  await evaluate('q("[data-setting-id=\\"agent.autonomy\\"] .setting-menu").click()');
  await until('q("#setting-popover").matches(":popover-open")');
  assert.deepEqual(await evaluate(`[...q("#setting-popover").querySelectorAll(".popover-action")].map(node => [node.textContent, node.disabled])`),
    [["Reset to default", false], ["Copy link", false], ["Copy setting ID", false]]);
  await evaluate(`[...q("#setting-popover").querySelectorAll(".popover-action")].find(node => node.textContent === "Reset to default").click()`);
  await until('q("#autonomy").value === "50" && !q("[data-setting-id=\\"agent.autonomy\\"]").hasAttribute("data-modified")');
  await until('q("#settings-save-state").dataset.state === "saved"');

  // The scope chip explains where a value comes from.
  await evaluate('q("#agent-settings [data-scope-chip=global]").click()');
  await until('q("#setting-popover").matches(":popover-open")');
  assert.match(await evaluate('q("#setting-popover").textContent'), /Global scope/);
  assert.deepEqual(await evaluate(`[...q("#setting-popover").querySelectorAll(".provenance-chain li")].map(node => node.textContent)`),
    ["Built-in default", "Configuration file", "Your profile"]);

  // Overview fits a narrow window without sideways scrolling.
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 640, deviceScaleFactor: 1, mobile: false });
  await evaluate('q("[data-settings=overview]").click()');
  await until('q("#settings-overview .overview-board") && q(".settings-detail").checkVisibility()');
  assert.deepEqual(await evaluate(`[q(".settings-detail"), q("#settings-overview"), q("#settings-overview .overview-board"),
    q("#settings-overview .overview-attention")].filter(node => node.scrollWidth > node.clientWidth + 1)
      .map(node => [node.id || node.className, node.scrollWidth, node.clientWidth])`), []);
  assert.equal(await evaluate('getComputedStyle(q("#settings-overview .overview-board")).gridTemplateColumns.split(" ").length'), 1,
    "the cards stack into one column");
});

test("Settings regressions: search icons stay apart, theme previews are styled, project instructions fill their row and autonomy saves", threadBrowser, async t => {
  const { evaluate, until, send, url, reload } = await threadPage(t, create => create("Settings regressions"), {
    get: () => ({}), keyStorage: () => false, key: async () => undefined, save: async () => {},
  });
  const api = desktopApi(url);
  await evaluate('q("[data-view=settings]").click()');
  await until('!q("#settings").hidden');
  await until('q(".settings-search label svg").getBoundingClientRect().width > 0');

  // The search and filter icons each stay inside their own control instead of stacking.
  const icons = await evaluate(`(() => {
    const box = selector => q(selector).getBoundingClientRect();
    const overlap = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    const input = box("#settings-search"), search = box(".settings-search label svg");
    const filter = box("#settings-filter"), filterIcon = box("#settings-filter svg");
    return { overlap: overlap(search, filterIcon),
      searchInField: search.left >= input.left && search.right <= input.left + parseFloat(getComputedStyle(q("#settings-search")).paddingLeft),
      filterInButton: filterIcon.left >= filter.left - 0.5 && filterIcon.right <= filter.right + 0.5 &&
        filterIcon.top >= filter.top - 0.5 && filterIcon.bottom <= filter.bottom + 0.5 };
  })()`);
  assert.equal(icons.overlap, false, "search and filter icons overlap");
  assert.ok(icons.searchInField, "the search icon sits in the field's leading padding");
  assert.ok(icons.filterInButton, "the filter icon sits inside its button");

  // Theme cards draw the sample scene with each theme's own colors.
  await evaluate('q("[data-settings=interface]").click()');
  await until('q("#theme-grid").querySelectorAll(".theme-card").length > 0');
  const previews = await evaluate(`[...document.querySelectorAll("#theme-grid .theme-card")].map(card => {
    const use = card.querySelector(".theme-card-use");
    const scene = use.querySelector(".theme-scene");
    const rail = scene.querySelector(".scene-rail").getBoundingClientRect();
    const main = scene.querySelector(".scene-main").getBoundingClientRect();
    const code = scene.querySelector(".scene-code");
    const codeRect = code.getBoundingClientRect();
    const bounds = scene.getBoundingClientRect();
    const outer = use.getBoundingClientRect();
    return { id: card.dataset.themeId, display: getComputedStyle(scene).display,
      background: getComputedStyle(scene).backgroundColor,
      railBackground: getComputedStyle(scene.querySelector(".scene-rail")).backgroundColor,
      codeBackground: getComputedStyle(code).backgroundColor,
      width: bounds.width, height: bounds.height,
      fits: bounds.right <= outer.right + 1 && bounds.bottom <= outer.bottom + 1,
      split: rail.width > 0 && main.width > 0 && rail.right <= main.left + 1,
      codeInside: codeRect.width > 0 && codeRect.height > 0 && codeRect.right <= bounds.right + 1,
      overflow: scene.scrollWidth - scene.clientWidth };
  })`);
  assert.ok(previews.length >= 2);
  for (const preview of previews) {
    assert.equal(preview.display, "grid", preview.id);
    assert.ok(preview.width > 0 && preview.height > 0 && preview.fits, preview.id);
    assert.ok(preview.split, preview.id);
    assert.ok(preview.codeInside && preview.overflow <= 1, preview.id);
    assert.notEqual(preview.codeBackground, "rgba(0, 0, 0, 0)", preview.id);
    assert.notEqual(preview.railBackground, "rgba(0, 0, 0, 0)", preview.id);
  }
  assert.ok(new Set(previews.map(preview => preview.background)).size > 1, "themes paint different previews");

  // Project instructions fill their row, wide or narrow.
  await evaluate('q("[data-settings=workspace]").click()');
  await until('!q("[data-settings-panel=workspace]").hidden && q("#project-behavior textarea").getClientRects().length > 0');
  const instructionWidth = () => evaluate(`(() => {
    const textarea = q("#project-behavior textarea").getBoundingClientRect();
    const label = q('[data-setting-id="workspace.project-instructions"] > label').getBoundingClientRect();
    const setting = q('[data-setting-id="workspace.project-instructions"]').getBoundingClientRect();
    const fieldset = q("#project-behavior fieldset").getBoundingClientRect();
    const form = q("#project-behavior").getBoundingClientRect();
    return { textarea: textarea.width, label: label.width, setting: setting.width, fieldset: fieldset.width,
      left: textarea.left - form.left, right: form.right - textarea.right };
  })()`);
  const wide = await instructionWidth();
  assert.ok(wide.textarea > 0 && wide.label > 0 && wide.fieldset > 0);
  assert.ok(Math.abs(wide.setting - wide.fieldset) <= 2, `wide setting fills its fieldset ${JSON.stringify(wide)}`);
  assert.ok(Math.abs(wide.textarea - wide.label) <= 2, `wide instructions ${JSON.stringify(wide)}`);
  assert.ok(wide.left >= -1 && wide.right >= -1, `wide instructions fit ${JSON.stringify(wide)}`);
  await send("Emulation.setDeviceMetricsOverride", { width: 480, height: 700, deviceScaleFactor: 1, mobile: false });
  await waitFor(() => evaluate("innerWidth === 480"), "narrow settings");
  const narrow = await instructionWidth();
  assert.ok(Math.abs(narrow.setting - narrow.fieldset) <= 2, `narrow setting fills its fieldset ${JSON.stringify(narrow)}`);
  assert.ok(Math.abs(narrow.textarea - narrow.label) <= 2, `narrow instructions ${JSON.stringify(narrow)}`);
  assert.ok(narrow.left >= -1 && narrow.right >= -1, `narrow instructions fit ${JSON.stringify(narrow)}`);
  await send("Emulation.clearDeviceMetricsOverride");
  await waitFor(() => evaluate("innerWidth > 480"), "restored settings");

  // Moving the autonomy slider saves the value, and a reload reads it back.
  await evaluate('q("[data-settings=agent]").click()');
  await until('!q("[data-settings-panel=agent]").hidden && !q("#agent-settings fieldset").disabled');
  await evaluate(`(() => { const field = q("#autonomy"); field.value = "85"; field.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await until('q("#autonomy-value").textContent.startsWith("85")');
  await waitFor(async () => (await api("/api/runtime/settings")).agent?.autonomy === 85, "saved autonomy");
  await until('q("#settings-save-state").dataset.state === "saved"');
  assert.ok(await evaluate('q("[data-setting-id=\\"agent.autonomy\\"]").hasAttribute("data-modified")'));
  assert.ok(await evaluate('q("#autonomy-description").textContent.length > 0'));
  await reload();
  await evaluate('q("[data-view=settings]").click(); q("[data-settings=agent]").click()');
  await until('!q("[data-settings-panel=agent]").hidden && !q("#agent-settings fieldset").disabled');
  assert.equal(await evaluate('q("#autonomy").value'), "85");
  await evaluate(`(() => { const field = q("#autonomy"); field.value = "50"; field.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await waitFor(async () => (await api("/api/runtime/settings")).agent?.autonomy === 50, "restored autonomy");
});

test("Model Atelier keeps reasoning rows, filters disabled models, persists prices and routes fallbacks", threadBrowser, async t => {
  const profile = { id: "profile-test", label: "Fixture", adapter: "openai", baseUrl: "https://example.com/v1",
    models: ["graded", "switch", "plain", "retired"], modelPreferences: {
      graded: { name: "Graded", discovered: { reasoning: { control: "reasoning_effort", levels: ["low", "medium", "high"] } } },
      switch: { name: "Switch", reasoning: { control: "thinking.type", levels: ["none", "on"] } },
      retired: { name: "Retired", enabled: false },
    } };
  const mysteryProfile = { id: "profile-mystery", label: "Mystery", adapter: "anthropic", baseUrl: "https://example.com/anthropic", models: ["mystery"] };
  const prefs = { providers: [profile, mysteryProfile], defaults: { provider: "profile-test", model: "graded",
    fallbacks: [{ provider: "profile-test", model: "switch" }] } };
  const updates = [];
  const { evaluate, until, url } = await threadPage(t, create => create("Atelier"), {
    get: () => prefs, keyStorage: () => false, key: async () => undefined,
    save: async update => {
      updates.push(update);
      const owner = update.id === "profile-mystery" ? mysteryProfile : profile;
      if (update.kind === "providerModelSettings") owner.modelPreferences = updateModelPreferences(owner, update);
      if (update.kind === "providerFallbacks") prefs.defaults.fallbacks = update.fallbacks;
    },
  });
  const api = desktopApi(url);
  await evaluate('q("[data-view=settings]").click(); q("[data-settings=models]").click()');
  await until('!q("[data-settings-panel=models]").hidden && q("[data-model=graded]") && q("[data-model=retired]")');
  assert.equal(await evaluate('q("#model-hero h2").textContent'), "Graded");
  assert.ok(await evaluate('["#default-provider", "#default-model", "[name=maxTurns]", "[name=autoContinue]"].every(item => q("#default-model-card #defaults " + item))'));
  assert.match(await evaluate('q("#model-hero").textContent'), /Default model/);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll("#providers .model-card")].map(card => [card.dataset.model, card.dataset.enabled])`),
    [["graded", "true"], ["switch", "true"], ["plain", "true"], ["retired", "false"], ["mystery", "true"]]);

  // Disabled models stay manageable here but are filtered out of choices.
  const boot = await api("/api/bootstrap");
  const listed = boot.preferences.providers.find(({ id }) => id === "profile-test");
  assert.deepEqual(listed.models, ["graded", "switch", "plain"]);
  assert.deepEqual(listed.disabledModels, ["retired"]);
  await evaluate('q("[data-view=chat]").click()');
  await until('q("#model") && [...q("#model").options].length');
  assert.ok(await evaluate(`![...q("#model").options].some(option => option.value === "retired")`));
  await evaluate('q("[data-settings=models]").click()');
  await until('!q("[data-settings-panel=models]").hidden');
  await evaluate('[...document.querySelectorAll("#model-filters .filter-chip")].find(chip => chip.textContent === "Disabled").click()');
  await until('document.querySelectorAll("#providers .model-card").length === 1 && q("#providers .model-card").dataset.model === "retired"');
  await evaluate('[...document.querySelectorAll("#model-filters .filter-chip")].find(chip => chip.textContent === "All").click()');
  await until('document.querySelectorAll("#providers .model-card").length === 5');

  // Every card carries a reasoning row with a state, a source and a short action list.
  const reasoning = await evaluate(`Object.fromEntries(["graded", "switch", "plain", "mystery"].map(model => {
    const row = q("[data-model=" + model + "] .reasoning-row");
    return [model, { state: row.dataset.reasoningState, value: row.querySelector(".reasoning-value").textContent,
      source: row.querySelector(".source-badge").dataset.source, badge: row.querySelector(".source-badge").textContent,
      chips: [...row.querySelectorAll(".mode-chip")].map(chip => [chip.dataset.mode ?? "", chip.textContent, chip.getAttribute("aria-pressed")]) }];
  }))`);
  assert.equal(reasoning.graded.state, "auto");
  assert.equal(reasoning.graded.source, "discovered");
  assert.equal(reasoning.graded.badge, "Reported");
  assert.deepEqual(reasoning.graded.chips.map(([mode]) => mode), ["default", "low", "medium", "high"]);
  assert.equal(reasoning.switch.state, "auto");
  assert.equal(reasoning.switch.value, "Auto · On or off");
  assert.equal(reasoning.switch.source, "configured");
  assert.equal(reasoning.switch.badge, "Set by you");
  assert.equal(reasoning.plain.state, "unknown");
  assert.equal(reasoning.plain.source, "unknown");
  assert.equal(reasoning.plain.badge, "Unverified");
  assert.equal(reasoning.mystery.state, "unknown");
  // An unknown model offers a short list of configuration actions, never a full matrix.
  assert.ok(reasoning.mystery.chips.length <= 2, "at most two actions on an unknown reasoning row");

  // Choosing an effort saves the model default.
  await evaluate('q("[data-model=switch] .reasoning-row [data-mode=on]").click()');
  await until('q("[data-model=switch] .reasoning-row [data-mode=on]").getAttribute("aria-pressed") === "true"');
  assert.ok(updates.some(update => update.kind === "providerModelSettings" && update.model === "switch" && update.reasoning?.default === "on"));

  // Prices are entered once and come back in the inspector and the pricing table.
  await evaluate('q("[data-model=graded] .model-name").click()');
  await until('q("#model-inspector").open && q("#model-inspector-title").textContent === "Graded"');
  await evaluate(`(() => {
    const form = q("#model-inspector-form");
    const set = (name, value) => { const field = form.elements.namedItem(name); field.value = value; field.dispatchEvent(new Event("input", { bubbles: true })); };
    set("input", "3"); set("output", "15"); set("read", "0.3"); set("write", "3.75"); set("currency", "USD");
    form.requestSubmit();
  })()`);
  await until('!q("#model-inspector").open');
  const priceUpdate = updates.findLast(update => update.kind === "providerModelSettings" && update.model === "graded" && update.pricing);
  assert.deepEqual(priceUpdate.pricing, { input: "3", output: "15", cache: { read: "0.3", write: "3.75" }, currency: "USD" });
  await evaluate('q("[data-model=graded] .model-name").click()');
  await until('q("#model-inspector").open');
  assert.deepEqual(await evaluate(`["input", "output", "read", "write", "currency"].map(name => q('#model-inspector-form [name="' + name + '"]').value)`),
    ["3", "15", "0.3", "3.75", "USD"]);
  await evaluate('q("#model-inspector-discard").click()');
  await until('!q("#model-inspector").open');
  await evaluate('q("[data-atelier-view=pricing]").click()');
  await until('!q("#pricing-table").hidden && q("#pricing-table tbody tr")');
  const priceRow = await evaluate(`(() => {
    const row = [...q("#pricing-table").querySelectorAll("tbody tr")].find(node => node.textContent.includes("Graded"));
    return [...row.querySelectorAll("td")].map(node => node.textContent);
  })()`);
  const expectedPrices = await evaluate(`[3, 15, 0.3, 3.75].map(value =>
    new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 }).format(value))`);
  assert.deepEqual(priceRow.slice(0, 4), expectedPrices);
  assert.equal(priceRow[4], "Set by you");
  await evaluate('q("[data-atelier-view=cards]").click()');

  // Fallback routing reorders and saves the whole list.
  assert.deepEqual(await evaluate(`[...document.querySelectorAll("#fallback-list .fallback-row")].map(row => row.querySelector("strong").textContent)`), ["Switch"]);
  await evaluate('q("#edit-fallbacks").click()');
  await until('!q("#fallback-picker").hidden && q("#fallback-search")');
  await evaluate('q("#fallback-search").value = "plain"; q("#fallback-search").dispatchEvent(new Event("input"))');
  await until('[...document.querySelectorAll("#fallback-picker .fallback-choice")].length === 1');
  await evaluate('q("#fallback-picker .fallback-choice").click()');
  await until('document.querySelectorAll("#fallback-list .fallback-row").length === 2');
  await evaluate(`[...document.querySelectorAll("#fallback-list .fallback-row")][1].querySelector('[aria-label^="Move up"]').click()`);
  await until('[...document.querySelectorAll("#fallback-list .fallback-row")].map(row => row.querySelector("strong").textContent).join() === "Plain,Switch"');
  await evaluate('q("#fallback-form [type=submit]").click()');
  await waitFor(() => updates.some(update => update.kind === "providerFallbacks"), "fallback save");
  assert.deepEqual(updates.find(update => update.kind === "providerFallbacks"),
    { kind: "providerFallbacks", fallbacks: [{ provider: "profile-test", model: "plain" }, { provider: "profile-test", model: "switch" }] });
  await until('[...document.querySelectorAll("#fallback-list .fallback-row")].map(row => row.querySelector("strong").textContent).join() === "Plain,Switch"');

  // Re-enabling a model returns it to the picker.
  await evaluate('q("[data-model=retired] .capability-toggle").click()');
  await waitFor(() => updates.some(update => update.kind === "providerModelSettings" && update.model === "retired" && update.enabled === true), "enable saved model");
  await until('q("[data-model=retired]").dataset.enabled === "true"');
  const after = await api("/api/bootstrap");
  assert.ok(after.preferences.providers.find(({ id }) => id === "profile-test").models.includes("retired"));

  // A row-level deep link opens the owning card and focuses its reasoning control.
  await evaluate('location.hash = "#settings/models/reasoning/graded"');
  await until('!q("[data-settings-panel=models]").hidden && q("[data-model=graded] .reasoning-row") && document.activeElement?.dataset.mode === "default"');
});

test("panel migration, Settings suspension and main sidebar visibility survive navigation", threadBrowser, async t => {
  const { evaluate, until, send, reload, url } = await threadPage(t, async (create, { workspace }) => {
    await create("Review workspace changes");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    await writeFile(join(workspace, "README.md"), "# Workspace\n");
  });
  const project = (await desktopApi(url)("/api/bootstrap")).projectId;
  const size = width => send("Emulation.setDeviceMetricsOverride", { width, height: 820, deviceScaleFactor: 1, mobile: false });
  await size(1360);
  await evaluate(`localStorage.setItem("penguin-tabs:${project}", JSON.stringify({
    active:"diffs", pinned:["review","files","unknown"], recent:["diffs","files","sidechat"]
  }));
  localStorage.setItem("penguin-details-split:${project}", "true");
  localStorage.setItem("penguin-workbench-width:${project}", "468")`);
  await reload();
  await evaluate('q("#workbench-toggle").click()');
  await until('q("#panel-diffs .wb-row") && q("#workbench").offsetWidth === 468');
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem("penguin-tabs:${project}")).panels`), {
    Git: { active: "diffs", pinned: ["review"], recent: ["diffs"] },
    Tools: { active: "details", pinned: ["files"], recent: ["details", "files", "sidechat"] },
  });
  await evaluate('q("#workbench-splitter").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft"})); q("#activity-toggle").click()');
  assert.ok(await evaluate('!q("#activity-panel").hidden && q("#workbench").offsetWidth === 468 && q("#workbench-toggle").ariaExpanded === "false"'));
  await evaluate('q("#workbench-toggle").click()');
  assert.equal(await evaluate('q("#workbench").offsetWidth'), 492);
  await evaluate('q("#menu").focus(); q("#menu").dispatchEvent(new KeyboardEvent("keydown", {key:"b",ctrlKey:true,bubbles:true,cancelable:true}))');
  assert.ok(await evaluate('!q("#sidebar").offsetWidth && q("main").offsetLeft === 0 && q("#menu").ariaExpanded === "false"'));
  await reload();
  await until('!q("#sidebar").offsetWidth && q("#workbench").offsetWidth === 492');
  await evaluate('q("#menu").click()');
  await until('q("#sidebar").offsetWidth > 200');
  for (const width of [1360, 1024, 520]) {
    await size(width);
    await evaluate('q("[data-view=settings]").click(); q("[data-settings=security]").click()');
    await until('!q("#settings").hidden && q("#workbench").hidden && q("#workbench-scrim").hidden && !q("main").inert');
    await evaluate('q("#back-to-chat").click()');
    await until('!q("#workbench").hidden && q("#workbench").dataset.selected === "diffs"');
    assert.equal(await evaluate('q("main").inert'), width <= 1024);
    if (width <= 1024) assert.ok(await evaluate('document.activeElement === q("#tab-diffs")'));
  }
});

test("empty Tools, keyboard ownership and panel widths work with blocked preference storage", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, create => create("Empty chat"));
  await send("Emulation.setDeviceMetricsOverride", { width: 1360, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate(`Object.defineProperty(window, "localStorage", { get() { throw new Error("blocked"); } });
    q("#activity-toggle").click(); q("[data-section=Context]").click()`);
  await until('q("#activity-panel").innerText.includes("Changes, helpers and sources")');
  await evaluate('q("#workbench-splitter").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft"})); q("#workbench-toggle").click()');
  assert.equal(await evaluate('q("#workbench").offsetWidth'), 480);
  await evaluate('q("#activity-toggle").click()');
  assert.equal(await evaluate('q("#workbench").offsetWidth'), 464);
  await evaluate('q("#prompt").dispatchEvent(new KeyboardEvent("keydown", {key:"b",ctrlKey:true,bubbles:true,cancelable:true}))');
  assert.ok(await evaluate('q("#sidebar").offsetWidth > 200 && q("#tab-details").ariaSelected === "true"'));
  await evaluate('q("#menu").click()');
  assert.equal(await evaluate('q("#sidebar").offsetWidth'), 0);
});

test("Git and Tools keep independent tabs, keyboard resizing and reduced motion", threadBrowser, async t => {
  const { evaluate, until, send, url } = await threadPage(t, async create => { await create("Workbench layout"); });
  const api = desktopApi(url);
  const projectId = (await api("/api/bootstrap")).projectId;
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await evaluate('if (q("#workbench").hidden) q("#workbench-toggle").click(); q("#workbench-splitter").focus()');
  const key = async key => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key });
  };
  await key("ArrowLeft");
  assert.equal(await evaluate('q("#workbench").offsetWidth'), 504);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
  await until('innerWidth === 1280');
  await evaluate('q("#workbench-splitter").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); q("#workbench-splitter").focus()');
  await key("ArrowLeft");
  assert.equal(await evaluate('q("#workbench").offsetWidth'), 504);
  assert.equal(await evaluate(`localStorage.getItem(${JSON.stringify("penguin-panel-v2:" + projectId + ":Git")})`), "504");
  await send("Page.reload");
  await until('!window.q && document.querySelector(".session")');
  await evaluate('window.q = s => document.querySelector(s); if (q("#workbench").hidden) q("#workbench-toggle").click()');
  assert.equal(await evaluate('q("#workbench").offsetWidth'), 504);
  await evaluate('q("#tab-diffs").focus()');
  await key("End");
  assert.ok(await evaluate(`document.activeElement === q("#tab-review[aria-selected=true]") &&
    getComputedStyle(q("#tab-review")).boxShadow.includes("inset") &&
    getComputedStyle(q("#tab-review")).transitionDuration === "0s" &&
    getComputedStyle(q(".browser-agent-dot")).animationName === "none"`));
  await evaluate('q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-artifacts").click(); q("#workbench-toggle").click()');
  assert.equal(await evaluate('q("#workbench").dataset.selected'), "review");
  await evaluate('q("#activity-toggle").click()');
  assert.equal(await evaluate('q("#workbench").dataset.selected'), "artifacts");
  for (const width of [320, 390, 720, 1550]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 650, deviceScaleFactor: 1, mobile: false });
    if (width === 1550) { await evaluate('q("#workbench-splitter").focus()'); await key("End"); }
    assert.ok(await evaluate(`(() => {
      const tabs = [...document.querySelectorAll("#workbench [role=tab]")];
      const list = q("#workbench [role=tablist]");
      const visible = tabs.filter(tab => !tab.hidden);
      return tabs.length === 8 && visible.length === 3 &&
        new Set(tabs.map(tab => tab.querySelector("use").getAttribute("href"))).size === 8 &&
        tabs.every(tab => tab.ariaLabel === tab.title) &&
        visible.every(tab => tab.offsetWidth >= 24 && tab.scrollWidth <= tab.clientWidth + 1) &&
        list.scrollWidth <= list.clientWidth + 1 &&
        q(".wb-top").scrollWidth <= q(".wb-top").clientWidth;
    })()`), "all tabs at " + width);
  }
});

test("chat details opens project diffs and existing Sidechat, with grouped tools and real sources in history", threadBrowser, async t => {
  let project;
  const { evaluate, until, send } = await threadPage(t, async (create, { workspace }) => {
    project = workspace;
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    const session = await create("Activity");
    const save = (role, content, extra) => appendSessionEvent(session, { type: role, role, content, ...extra });
    const calls = Array.from({ length: 6 }, (_, index) => ({ id: "c" + index, name: "bash", args: { command: "echo " + index } }));
    await save("user", "Check");
    await save("assistant", "See https://made-up.example.com", { tool_calls: [
      ...calls, { name: "grep", id: "g", args: { pattern: "findMe", path: "src" } },
      { name: "mcp__brave-search__web_search", id: "s", args: { query: "Penguins", token: "hidden-input" } },
      { name: "task", id: "h", args: { agent: "explore", prompt: "Map the code" } },
    ] });
    for (const call of calls) await save("tool", JSON.stringify({ exitCode: 0, stdout: call.id }), { tool_call_id: call.id });
    await save("tool", "src/index.js:2", { tool_call_id: "g" });
    await save("tool", JSON.stringify({ content: [{ type: "resource_link", name: "<img src=x>", uri: "https://example.org/page" }] }), { tool_call_id: "s" });
    await save("tool", JSON.stringify({ agent: "explore", success: true, output: "Found the entry point.", toolsUsed: ["grep"], turns: 2, durationMs: 1200 }), { tool_call_id: "h" });
    await save("user", "More");
    await save("tool", "commandExecution (completed)\nSaved text", { name: "Codex", activities: [
      { id: "c0", display: { version: 1, title: "Command", kind: "command", status: "completed", category: "command", summary: "Ran pwd", command: "pwd" } },
    ] });
  });
  await evaluate('q(".session").click()');
  await until('q(".panel-links a") && q(".tool-batch")');
  const headings = await evaluate('Array.from(document.querySelectorAll(".tool-group > summary"), n=>n.textContent)');
  assert.equal(headings.length, 2);
  assert.match(headings[0], /^Worked for .+ · 8 tool calls$/);
  assert.match(headings[1], /^Worked for .+ · 1 tool call$/);
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".tool-status"), n=>n.dataset.callId)'),
    ["c0", "c1", "c2", "c3", "c4", "c5", "g", "s", "c0"]);
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".helper-worker"), row => [row.dataset.callId, row.querySelector(".worker-preview").textContent])'),
    [["h", "Found the entry point."]]);
  assert.equal(await evaluate('q(".tool-batch summary").textContent'), "6 commands");
  assert.ok(await evaluate('!q(".tool-batch").open && q(".chat-turn:last-child .tool-output").textContent.includes("Saved text")'));
  await evaluate('q(".tool-group summary").click(); q(\'[data-call-id="g"] summary\').click()');
  assert.match(await evaluate('q(\'[data-call-id="g"]\').innerText'), /findMe.*src[\s\S]*findMe[\s\S]*src\/index.js:2/);
  assert.match(await evaluate('q(\'[data-call-id="s"]\').textContent'), /Penguins[\s\S]*1 more argument hidden/);
  assert.doesNotMatch(await evaluate('q("#messages").textContent'), /hidden-input/);
  await evaluate(`window.sections=()=>Array.from(document.querySelectorAll(".panel-section:not([hidden])"), n=>n.querySelector("strong").firstChild.textContent);
    window.chatWidth=q("main").offsetWidth; q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-details").click()`);
  assert.deepEqual(await evaluate("sections()"), ["Subagents", "Sources"]);
  assert.ok(await evaluate(`(() => {
    const workbench=q("#workbench").getBoundingClientRect(), rect=q("#activity-panel").getBoundingClientRect();
    const top=q(".wb-top").getBoundingClientRect();
    return !q("#workbench").hidden && q("#tab-details").ariaSelected === "true" && q("#workbench-scrim").hidden &&
      q("main").offsetWidth < chatWidth &&
      Math.abs(workbench.right-innerWidth)<2 && rect.left>=workbench.left && rect.right<=workbench.right+1 &&
      rect.top>=top.bottom-1 && rect.bottom<=innerHeight+1 && rect.height>innerHeight*0.5;
  })()`), "Details docks inside the workbench column");
  await evaluate('q("#messages").click()');
  assert.ok(await evaluate('!q("#activity-panel").hidden && !q("#workbench").hidden && q("#tab-details").ariaSelected === "true" && q("#activity-toggle").ariaExpanded === "true"'),
    "docked Details persists on outside clicks");
  await evaluate('q(".panel-section > summary").click(); q(".panel-helpers button").click()');
  await until('q("#subagent-chat").open && q("#subagent-chat").innerText.includes("Found the entry point")');
  assert.match(await evaluate('q("#subagent-chat").innerText'), /2 turns.*1 s.*grep[\s\S]*Map the code[\s\S]*Found the entry point/);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until('!q("#subagent-chat").open && document.activeElement === q("#tab-details")');
  assert.ok(await evaluate('!q("#activity-panel").hidden && q("#tab-details").ariaSelected === "true"'));
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".panel-links a"), a=>[a.href,a.target,a.firstChild.textContent,!!a.querySelector("img")])'),
    [["https://example.org/page", "_blank", "<img src=x>", false]]);
  await writeFile(join(project, "unrelated.txt"), "Project edit");
  await until('sections().includes("Changes")');
  assert.deepEqual(await evaluate(`[".panel-section strong small",".panel-section .wb-plus",".panel-section .wb-minus"].map(s=>q(s).textContent)`),
    ["project", "+1", "−0"]);
  assert.ok(await evaluate('getComputedStyle(q(".panel-section .wb-plus")).color!==getComputedStyle(q(".panel-section .wb-minus")).color'));
  await evaluate('q("#activity-panel button.quiet-button").click()');
  await until('!q("#panel-diffs").hidden && q("#panel-diffs .wb-row")?.title === "unrelated.txt"');
  await evaluate('q("#tab-sidechat").click()');
  await until('sections().includes("Sidechat")');
  await evaluate('q("#workbench-close").click(); q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-details").click(); q(".panel-section:nth-of-type(2) button").click()');
  await until('!q("#workbench").hidden && !q("#panel-sidechat").hidden');
  await evaluate('q("#workbench-close").click()');
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 700, deviceScaleFactor: 1, mobile: false });
  await until('q("#activity-panel").hidden');
  await evaluate('q("#workbench-toggle").click(); q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-details").click()');
  assert.ok(await evaluate('!q("#activity-panel").hidden && q("#activity-panel").scrollWidth <= q("#activity-panel").clientWidth'));
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until('q("#activity-panel").hidden && document.activeElement===q("#activity-toggle")');
  await evaluate('q("#activity-toggle").click();q("#activity-close").click()');
  assert.ok(await evaluate('q("#activity-panel").hidden && document.activeElement === q("#activity-toggle")'));
});

test("an external runtime's final answer keeps its actions when its tool summary follows", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const session = await create("OpenCode answer");
    const save = (role, content, extra) => appendSessionEvent(session, { type: role, role, content, ...extra });
    await save("user", "Run the steps");
    await save("assistant", "All steps ran.", { runtimeInterrupted: false });
    await save("tool", "OpenCode activity", { name: "OpenCode", activities: [
      { id: "cmd", display: { version: 1, title: "git log -1", category: "command", status: "completed" } },
    ] });
    await appendSessionEvent(session, { type: "meta", runtimeState: "completed", runtime: "opencode" });
  });
  await evaluate('q(".session").click()');
  await until('[...document.querySelectorAll("#messages .assistant-response")].some((node) => node.textContent.includes("All steps ran."))');
  assert.deepEqual(await evaluate(`(() => {
    const answer = [...document.querySelectorAll("#messages .assistant-response")].find((node) => node.textContent.includes("All steps ran."));
    const footer = answer.querySelector(":scope > .message-actions");
    return footer ? ["quote", "fork"].map((action) => !!footer.querySelector("[data-message-action=" + action + "]")) : "no actions";
  })()`), [true, true]);
});

test("thread details, transcripts and chat rows explain failed delegates and stopped runtime helpers", threadBrowser, async t => {
  const error = "Access denied <img src=x> " + "more detail ".repeat(30).trim();
  const { evaluate, until, reload } = await threadPage(t, async create => {
    const session = await create("Helpers");
    const save = (role, content, extra) => appendSessionEvent(session, { type: role, role, content, ...extra });
    await save("user", "Check");
    await save("assistant", "", { tool_calls: [{ id: "call", name: "delegate_task", args: { task: "Review changes" } }] });
    await save("tool", JSON.stringify({ subagentId: "delegate", name: "Reviewer", runtime: "penguin", runtimeLabel: "Penguin",
      provider: "faik", model: "gpt-6.2-sol", status: "failed", error, turns: 2, toolsUsed: ["grep"], durationMs: 1200 }),
      { tool_call_id: "call" });
    await save("tool", "OpenCode activity", { name: "OpenCode", activities: [
      { id: "child", display: { version: 1, title: "Explore", category: "agent", status: "running",
        subagent: { id: "child", name: "Explore", task: "Search files", runtime: "opencode", runtimeLabel: "OpenCode",
          model: "subq/subq-savant-1.4", status: "stopped", error: "Runtime closed" } } },
    ] });
  });
  await evaluate('q(".session").click()');
  await until('document.querySelectorAll(".panel-helpers button").length === 2');
  await evaluate('q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-details").click(); q(".panel-section summary").click()');
  assert.equal(await evaluate('document.querySelectorAll("#messages .helper-worker").length'), 2);
  assert.ok(await evaluate('q(".helper-worker .worker-state").textContent === "Failed" && q(".worker-preview").getBoundingClientRect().width > 0'));
  const cases = [
    ["delegate", "call", "faik · gpt-6.2-sol", "failed", error],
    ["child", "child", "OpenCode · subq/subq-savant-1.4", "stopped", "Runtime closed"],
  ];
  for (const [id, call, label, status, reason] of cases) {
    assert.deepEqual(await evaluate(`(() => {
      const row = q(".panel-helpers [data-id=${id}]"), tool = q("#messages [data-call-id=${call}]");
      if (q("#activity-panel").hidden) { q("#activity-toggle").click(); q("[data-section=Context]").click(); }
      const result = [row.querySelector(".helper-target").textContent, row.querySelector(".helper-status").textContent,
        row.querySelector(".danger").title, tool.dataset.state, tool.querySelector(".helper-detail .danger").textContent];
      row.click();
      return result;
    })()`), [label, status, reason, status, reason]);
    await until('q("#subagent-chat").open && q("#subagent-entries .danger")');
    assert.deepEqual(await evaluate(`[q("#subagent-meta .helper-target").textContent, q("#subagent-status").textContent,
      q("#subagent-entries .danger").textContent, !!q(".panel-helpers img, #subagent-chat img, .helper-detail img")]`),
      [label, status, reason, false]);
    if (id === "delegate") assert.match(await evaluate('q("#subagent-meta").textContent'), /2 turns · 1 s · grep/);
    await evaluate('q("#subagent-back").click()');
  }
  await reload('q(".session") && !q("#new").disabled');
  if (!await evaluate('q(".helper-worker") !== null')) await evaluate('q(".session").click()');
  await until('document.querySelectorAll("#messages .helper-worker").length === 2');
  assert.equal(await evaluate('q(".helper-worker .tool-elapsed").textContent'), "1 s");
});

test("live activity preserves disclosures, safe inputs, source identity and running helper order", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Live activity"); });
  await evaluate('q(".session").click()');
  await until('q("#breadcrumb").textContent==="Live activity"');
  assert.ok(await evaluate('q(".panel-sources").hidden'));
  await evaluate(`const original=window.fetch;
    window.fetch=(path,opts)=>path.includes("/subagents/") ? (window.transcriptPath=path, Response.json({subagent:{
      id:"2/x",name:"second",status:"completed",hasTranscript:true,truncated:true,entries:[
        {kind:"task",text:"Check"},{kind:"user",text:"Next step"},
        {kind:"tool",toolCallId:"nested",name:"grep",display:finalDisplay},
        {kind:"assistant",text:"**All good**",reasoning:"Safe reasoning"}
      ]}})) : path!=="/api/run"?original(path,opts):new Response(new ReadableStream({start(c){
      window.emit=(type,data)=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data,at:Date.now()})+"\\n"));
      window.finish=()=>c.close();
      emit("started",{id:"live"});emit("turn_start",{turnId:"t",cause:"prompt"});
      emit("message",{turnId:"t",role:"user",content:"Check"});
      window.call={turnId:"t",id:"a",name:"grep",args:{pattern:"RAW"},
        display:{category:"search",title:"grep",status:"running",summary:"Searched for needle",input:[{label:"Pattern",value:"needle"}]}};
      emit("tool_start",call);
      emit("agent_started",{id:"1",name:"first",task:"Read",prompt:"RAW"});
      emit("agent_finished",{id:"1",name:"first",status:"completed",summary:"Done",output:"RAW"});
      emit("agent_started",{id:"2/x",turnId:"t",name:"second",task:"Check",prompt:"RAW"});
      emit("model_usage",{contextWindow:1000,contextTokens:950,contextTokensSource:"reported"});
    }}));
    q("#prompt").value="Check";q("#prompt").dispatchEvent(new Event("input"))`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q(".tool-group .tool-status") && q(".panel-helpers strong")?.textContent==="second"');
  assert.ok(await evaluate(`!q(".tool-group").open && q(".activity-title").textContent==="Searching for needle" &&
    q(".tool-label").textContent==="Searching for needle"`));
  await evaluate('q(".tool-group > summary").click()');
  assert.ok(await evaluate(`!q(".panel-context").hidden && q(".panel-context [role=progressbar]").ariaValueNow==="95" &&
    q(".panel-context [role=progressbar]").dataset.level==="critical" && q(".panel-context").textContent.includes("950 /")`));
  await evaluate('q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-details").click();q(".panel-section summary").click();q(".panel-helpers button").click()');
  await evaluate(`emit("agent_delta",{id:"2/x",turnId:"t",text:"Checking now"});
    window.nested = (type,display)=>emit("agent_event",{id:"2/x",turnId:"t",event:{type,data:{id:"nested",name:"grep",display,args:"RAW"}}});
    nested("tool_start",call.display)`);
  await until('q("#subagent-entries").innerText.includes("Checking now") && q("#subagent-entries .tool-status")?.dataset.state==="running"');
  await evaluate('nested("tool_end",{...call.display,status:"completed"})');
  await until('q("#subagent-entries .tool-status")?.dataset.state==="completed"');
  assert.equal(await evaluate('document.querySelectorAll("#subagent-entries .tool-status").length'), 1);
  assert.doesNotMatch(await evaluate('q("#subagent-chat").textContent'), /RAW/);
  await evaluate(`q(".tool-status summary").click(); q(".tool-group > summary").click();
    window.finalDisplay={...call.display,status:"completed",output:{text:"line 12"},
      sources:[{id:"s",host:"example.org",url:"https://example.org/"}]};
    emit("tool_end",{...call,display:finalDisplay});
    emit("message",{turnId:"t",role:"tool",toolCallId:"a",display:finalDisplay,content:"RAW"});
    emit("agent_finished",{id:"2/x",name:"second",status:"completed",hasTranscript:true,summary:"All good"})`);
  await until('q("#subagent-entries .markdown strong")?.textContent==="All good"');
  assert.ok(await evaluate(`transcriptPath.endsWith("/subagents/2%2Fx") && q("#subagent-entries .reasoning") && q("#subagent-entries .tool-group") &&
    q("#subagent-entries").textContent.includes("Transcript shortened") && !q(".panel-sources").hidden`));
  await evaluate('q("#subagent-back").click()');
  assert.ok(await evaluate('!q(".tool-group").open && q(".tool-status").open && q(".tool-result").textContent==="line 12" && q(".tool-label").textContent==="Searched for needle"'));
  assert.equal(await evaluate('document.querySelectorAll(".panel-links a").length'), 1);
  assert.equal(await evaluate('document.querySelectorAll(".tool-status").length'), 1);
  assert.doesNotMatch(await evaluate('q("#messages").textContent+q("#activity-panel").textContent'), /RAW/);
  await evaluate(`emit("runtime_activity",{id:"more",display:{...finalDisplay,sources:
    [1,2,3,4].map(id=>({id,host:"example.org",url:"https://example.org/"+id}))}})`);
  await until('q(".panel-sources button").textContent==="Show all (5)"');
  assert.equal(await evaluate('document.querySelectorAll(".panel-links a").length'), 3);
  await evaluate('if (q("#workbench").hidden) q("#activity-toggle").click(); q(".panel-sources button").click()');
  assert.equal(await evaluate('document.querySelectorAll(".panel-links a").length'), 5);
  await evaluate(`emit("agent_started",{id:"child",turnId:"t",name:"Explore",task:"Read",runtimeLabel:"OpenCode",model:"subq/savant"});
    emit("runtime_activity",{id:"child:agent",turnId:"t",name:"Explore",status:"in progress",
      display:{category:"agent",title:"Explore",status:"running",subagent:{name:"Explore",status:"running"}}});
    emit("agent_finished",{id:"child",turnId:"t",status:"failed",error:"Child disconnected",hasTranscript:false})`);
  await until(`q('[data-call-id="child:agent"]')?.dataset.state === "failed"`);
  assert.match(await evaluate(`q('[data-call-id="child:agent"] .helper-detail').textContent`), /OpenCode · subq\/savant.*Child disconnected/);
  await evaluate('emit("finished",{code:0});finish()');
});

test("the response menu skips agent artifacts and saves only the chosen Markdown block", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async (create, { home }) => {
    const session = await create("Two documents");
    await appendSessionEvent(session, { type: "user", role: "user", content: "Show both" });
    await appendSessionEvent(session, { type: "assistant", role: "assistant",
      content: "First\n\n```md\n# One\n```\n\nSecond\n\n```markdown\n# Two\n```" });
    await new ArtifactStore(home).create(session.id, { format: "markdown", title: "Plan", content: "# One" },
      { kind: "agent", runId: "run", toolCallId: "art" });
  });
  await evaluate('q(".session").click()');
  await until('q(".artifact-menu .save-artifact")');
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".save-artifact"), b => b.textContent)'), ["Save as artifact · 2. Two"]);
  await evaluate('q(".artifact-menu summary").click(); q(".save-artifact").click()');
  await until('q("#artifact-body .markdown h1")?.textContent === "Two"');
  assert.ok(await evaluate('!q(".save-artifact") && !q("#artifact-body").textContent.includes("First")'));
  await evaluate('q("#artifact-body .document-actions button").click()');
  await until('document.querySelectorAll(".document-row").length === 2');
});

test("New Chat sends the chosen draft model and keeps it pinned on the created session", threadBrowser, async t => {
  const providerRequests = [];
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.url === "/v1/chat/completions") {
      providerRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Draft reply." }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2 } })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ data: [{ id: "alpha" }, { id: "beta" }, { id: "gamma" }, { id: "delta" }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise(resolve => { provider.close(resolve); provider.closeAllConnections(); }));
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
  const profiles = [
    { id: "profile-one", label: "North", models: ["alpha", "beta"] },
    { id: "profile-two", label: "South", models: ["gamma", "delta"] },
  ].map(profile => ({ ...profile, adapter: "openai", baseUrl }));
  const { evaluate, until } = await threadPage(t, create => create("Existing chat"), {
    get: () => ({ providers: profiles, defaults: { provider: "profile-one", model: "alpha" } }),
    keyStorage: () => false, key: async () => "fixture-key", save: async () => {},
  }, `
    const original = window.fetch;
    window.runRequests = [];
    window.fetch = (path, options) => {
      if (path === "/api/run") runRequests.push(JSON.parse(options.body));
      return original(path, options);
    };
  `);
  await until('!q("#provider").disabled && q("#provider").value === "profile-one" && q("#model").value === "alpha"');
  await evaluate('q("#new").click()');
  await until('!q("#new").disabled && q("#provider").value === "profile-one" && q("#model").value === "alpha"');
  await evaluate(`const provider = q("#provider"); provider.value = "profile-two"; provider.dispatchEvent(new Event("change"));
    const model = q("#model"); model.value = "delta"; model.dispatchEvent(new Event("change"));`);
  await until('q("#provider").value === "profile-two" && q("#model").value === "delta" && q("#model-label").textContent === "Delta"');
  await evaluate('q("#prompt").value = "Use the draft model"; q("#prompt").dispatchEvent(new Event("input"))');
  await until('q("#send").disabled === false');
  await evaluate('q("#composer").requestSubmit()');
  await until('runRequests.length === 1 && q("#messages").textContent.includes("Draft reply.") && !q("#runtime").disabled');
  assert.deepEqual(await evaluate('runRequests[0].options'), { provider: "profile-two", model: "delta" });
  assert.equal(providerRequests.length, 1);
  assert.equal(providerRequests[0].model, "delta");
  await until('q(".session-row[aria-current]") && q(".session-row[aria-current]").dataset.sessionId');
  const createdId = await evaluate('q(".session-row[aria-current]").dataset.sessionId');
  await evaluate('q("#new").click()');
  await until('q("#provider").value === "profile-one" && q("#model").value === "alpha"');
  await evaluate(`[...document.querySelectorAll(".session")].find(row => row.querySelector("span").textContent === "Existing chat").click()`);
  await until(`q("#breadcrumb").textContent === "Existing chat" && !q("#provider").disabled &&
    q("#provider").value === "profile-one" && q("#model").value === "alpha"`);
  await evaluate(`document.querySelector('.session-row[data-session-id="${createdId}"] .session').click()`);
  await until(`q("#breadcrumb").textContent !== "" && !q("#provider").disabled &&
    q("#provider").value === "profile-two" && q("#model").value === "delta" && q("#model-label").textContent === "Delta"`);
  assert.deepEqual(await evaluate('runRequests[0].options'), { provider: "profile-two", model: "delta" });
});

test("a newly used or attached slot switches automatically, then a manual tab choice stays sticky", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    await create("First chat");
    await create("Second chat");
  }, undefined, `
    window.calls = [];
    window.snapshot = { visible: false, url: "", title: "", loading: false, canGoBack: false, canGoForward: false,
      activeSlotId: "run:manual", slots: [] };
    window.penguinDesktop = { browser: {
      onState(callback) { window.emitState = callback; return () => {}; },
      async show() { snapshot.visible = true; return snapshot; },
      async hide() { snapshot.visible = false; return snapshot; },
      async setBounds() {},
      async getState() { return snapshot; },
      async select(id) { calls.push(["select", id]); snapshot.activeSlotId = id; return snapshot; },
      async closeSlot(id) { calls.push(["closeSlot", id]); return snapshot; }
    } };
  `);
  await evaluate(`[...document.querySelectorAll(".session")].find(row => row.querySelector("span").textContent === "Second chat").click()`);
  await until('q(".session-row[aria-current]") && q("#breadcrumb").textContent === "Second chat"');
  const ids = await evaluate(`(() => {
    const current = q(".session-row[aria-current]");
    const other = [...document.querySelectorAll(".session-row")].find(row => row !== current);
    return { active: current.dataset.sessionId, other: other.dataset.sessionId };
  })()`);
  await evaluate(`snapshot.slots = [
      { id: "primary", kind: "primary", label: "Current", sessionId: ${JSON.stringify(ids.active)}, runId: null,
        used: false, agentActive: false, url: "", loading: false },
      { id: "run:manual", kind: "run", label: "Manual", sessionId: ${JSON.stringify(ids.other)}, runId: null,
        used: true, agentActive: false, url: "https://manual.example/", loading: false },
    ];
    snapshot.activeSlotId = "run:manual";
    snapshot.agent = null;
    calls.length = 0;
    emitState(snapshot)`);
  assert.equal(await evaluate('snapshot.activeSlotId'), "run:manual");
  assert.deepEqual(await evaluate('calls'), []);

  // Part A: the active chat's slot becoming used auto-switches to it.
  await evaluate('snapshot.slots[0].used = true; emitState(snapshot)');
  await until('snapshot.activeSlotId === "primary"');
  assert.deepEqual(await evaluate('calls'), [["select", "primary"]]);

  // Part A: an already-used slot attaching to the active chat auto-switches too.
  await evaluate(`snapshot.slots[0] = { ...snapshot.slots[0], used: true, sessionId: null };
    snapshot.activeSlotId = "run:manual";
    snapshot.agent = null;
    calls.length = 0;
    emitState(snapshot)`);
  assert.equal(await evaluate('snapshot.activeSlotId'), "run:manual");
  assert.deepEqual(await evaluate('calls'), []);
  await evaluate(`snapshot.slots[0].sessionId = ${JSON.stringify(ids.active)}; emitState(snapshot)`);
  await until('snapshot.activeSlotId === "primary"');
  assert.deepEqual(await evaluate('calls'), [["select", "primary"]]);

  // Part B: once the active chat already owns that slot (same id and runId),
  // manually selecting another tab stays sticky across state updates and typing.
  await evaluate(`snapshot.slots[0] = { ...snapshot.slots[0], used: true, sessionId: ${JSON.stringify(ids.active)},
      runId: "run-1", url: "https://primary.example/", loading: false };
    Object.assign(snapshot, { activeSlotId: "primary", url: "https://primary.example/", title: "Primary", loading: false });
    snapshot.agent = null;
    calls.length = 0;
    emitState(snapshot)`);
  await until('document.querySelectorAll("#browser-slots [role=tab]").length === 2');
  await evaluate(`[...document.querySelectorAll("#browser-slots [role=tab]")]
    .find(tab => tab.closest("[data-slot-id]").dataset.slotId === "run:manual").click()`);
  await until('snapshot.activeSlotId === "run:manual"');
  assert.deepEqual(await evaluate('calls'), [["select", "run:manual"]]);

  await evaluate(`Object.assign(snapshot, { url: "https://primary.example/next", title: "Updated", loading: true });
    snapshot.slots[0].url = snapshot.url;
    snapshot.slots[0].title = snapshot.title;
    snapshot.slots[0].loading = true;
    emitState(snapshot)`);
  await evaluate('new Promise(resolve => setTimeout(resolve, 100))');
  assert.equal(await evaluate('snapshot.activeSlotId'), "run:manual", "state updates on the chat slot must not hijack a manual tab");
  assert.deepEqual(await evaluate('calls'), [["select", "run:manual"]]);

  await evaluate('q("#prompt").value = "keep manual tab"; q("#prompt").dispatchEvent(new Event("input"))');
  await evaluate('new Promise(resolve => setTimeout(resolve, 100))');
  assert.equal(await evaluate('snapshot.activeSlotId'), "run:manual", "typing must not hijack a manual tab");
  assert.deepEqual(await evaluate('calls'), [["select", "run:manual"]]);

  await evaluate('snapshot.slots[0].runId = null; emitState(snapshot)');
  await evaluate('new Promise(resolve => setTimeout(resolve, 100))');
  assert.equal(await evaluate('snapshot.activeSlotId'), "run:manual", "finishing a run must not hijack a manual tab");
  assert.deepEqual(await evaluate('calls'), [["select", "run:manual"]]);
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

test("steer mode settings, configured MCP icons, and full collapsible subagent chat", threadBrowser, async t => {
  const saved = [];
  let steerPayload = null;
  let workspaceDir;
  let defaults = { provider: "p1", model: "m1", enterToSend: true, duringRunMode: "queue", queueAfterRun: true };
  const mcp = { supabase: { transport: "http", url: "https://mcp.supabase.com/mcp", catalogId: "supabase" } };
  const providers = [{ id: "p1", label: "Fixture", adapter: "openai", baseUrl: "http://127.0.0.1:1/v1", models: ["m1"] }];
  const { evaluate, until } = await threadPage(t, async (create, { workspace }) => {
    workspaceDir = workspace;
    await create("Autonomy & Subagents");
  }, {
    get: () => ({
      projects: [{ id: "p", name: "Proj", workspace: workspaceDir, sources: [] }],
      activeProjectId: "p",
      providers,
      defaults,
      mcp,
    }),
    key: async () => undefined,
    keyStorage: () => false,
    save: async (patch) => {
      saved.push(patch);
      if (patch.kind === "composer") {
        defaults = {
          ...defaults,
          enterToSend: patch.enterToSend === true || patch.enterToSend === "true",
          duringRunMode: patch.duringRunMode,
          queueAfterRun: patch.queueAfterRun === true || patch.queueAfterRun === "true",
        };
      }
    },
  });

  // Check MCP configured server icon loaded cleanly.
  await evaluate('q("[data-view=mcp]").click()');
  await until('q("#servers .mcp-server-logo img")?.naturalWidth > 0');

  // Check Steer & Queue settings persist via #composer-settings.
  await evaluate('q("[data-view=settings]").click()');
  await until('!q("#composer-settings").hidden');
  await evaluate(`(() => {
    const form = q("#composer-settings");
    form.elements.duringRunMode.value = "steer";
    form.elements.queueAfterRun.checked = true;
    form.requestSubmit();
  })()`);
  await until('q("#alert span")?.textContent === "Chat input settings saved."');
  assert.ok(await evaluate(`q("#toasts .toast[data-severity=success]")?.textContent.includes("Chat input settings saved.") &&
    q("#toasts .toast[data-severity=success] use")?.getAttribute("href") === "#i-check"`));
  assert.equal(saved.some((p) => p.kind === "composer" && p.duringRunMode === "steer" &&
    (p.queueAfterRun === true || p.queueAfterRun === "true")), true);

  // Switch back to chat, start a mocked run with steer + long full subagent prompt/reply.
  const longTask = "TASK_START " + "T".repeat(650) + " TASK_TAIL";
  const longReply = "REPLY_START " + "R".repeat(2200) + " REPLY_TAIL";
  await evaluate(`const origFetch = window.fetch;
    window.__steerCalls = [];
    const subagentDisplay = {
      category: "agent",
      title: "explore",
      status: "completed",
      subagent: { name: "explore", status: "completed", task: ${JSON.stringify(longTask)}, summary: ${JSON.stringify(longReply)}, durationMs: 400 },
    };
    window.fetch = (path, opts) => {
      if (path === "/api/steer") {
        const body = JSON.parse(opts.body);
        window.__steerCalls.push(body);
        return Promise.resolve(Response.json({ id: "g-steer", status: "queued", text: body.text, position: 1 }));
      }
      if (path === "/api/run") {
        return Promise.resolve(new Response(new ReadableStream({ start(c) {
          window.__emit = (type, data) => c.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
          window.__finish = () => c.close();
          __emit("started", { id: "run-steer", guidance: { mode: "queued" } });
          __emit("steer_ready", {});
          __emit("turn_start", { turnId: "t1", cause: "prompt" });
          __emit("message", { turnId: "t1", role: "user", content: "Go" });
          __emit("tool_start", { turnId: "t1", id: "sub-1", name: "task", args: { agent: "explore" }, display: subagentDisplay });
          __emit("agent_started", { id: "sub-1", turnId: "t1", name: "explore", task: ${JSON.stringify(longTask)} });
          __emit("agent_finished", { id: "sub-1", turnId: "t1", name: "explore", status: "completed", summary: ${JSON.stringify(longReply)}, durationMs: 400 });
          __emit("tool_end", { turnId: "t1", id: "sub-1", name: "task", result: { durationMs: 400 }, display: subagentDisplay });
        } })));
      }
      if (path.includes("/subagents/sub-1")) {
        return Promise.resolve(Response.json({ subagent: {
          id: "sub-1", name: "explore", status: "completed", hasTranscript: false,
          task: ${JSON.stringify(longTask)}, summary: ${JSON.stringify(longReply)}, entries: [],
        } }));
      }
      return origFetch(path, opts);
    };
    q(".session").click();`);
  await until('q("#breadcrumb").textContent === "Autonomy & Subagents"');
  await evaluate('q("#prompt").value = "Go"; q("#prompt").dispatchEvent(new Event("input"))');
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q(".helper-worker .helper-open-chat") && q("#send-hint").textContent.includes("steer this turn")');

  // Steer guidance submits with mode: "steer".
  await evaluate('q("#prompt").value = "Pivot now"; q("#prompt").dispatchEvent(new Event("input"))');
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('window.__steerCalls.length === 1');
  steerPayload = await evaluate('window.__steerCalls[0]');
  assert.deepEqual(steerPayload, { id: "run-steer", text: "Pivot now", mode: "steer" });

  // Subagent inline detail shows collapsible + opens full #subagent-chat without truncation.
  assert.ok(await evaluate('q(".helper-detail details.helper-collapsible") !== null'));
  await evaluate('q(".helper-worker .helper-open-chat").click()');
  await until('q("#subagent-chat").open && q("#subagent-entries details.helper-collapsible")');
  const fullText = await evaluate('q("#subagent-entries").textContent');
  assert.ok(fullText.includes("TASK_START") && fullText.includes("TASK_TAIL"), "full task must render without truncation");
  assert.ok(fullText.includes("REPLY_START") && fullText.includes("REPLY_TAIL"), "full reply must render without truncation");
  await evaluate('q("#subagent-back").click()');
  await evaluate('__emit("finished", { code: 0, stopped: false }); __finish()');
});

test("message palette opens archived hits at the matched event and handles missing events", threadBrowser, async t => {
  let chatId;
  const { evaluate, until, send } = await threadPage(t, async create => {
    await create("Current work");
    const session = await create("Release checklist");
    chatId = session.id;
    await appendSessionEvent(session, { type: "user", role: "user", content: "Check staging first." });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "Staging is ready for deployment." });
    await appendSessionEvent(session, { type: "user", role: "user", content: "More notes\n".repeat(120) });
    await updateThreadMetadata(session, { archived: true });
  });
  await evaluate(`(() => {
    const fetch = window.fetch;
    window.fetch = (url, ...args) => {
      if (!String(url).includes("/api/search?")) return fetch(url, ...args);
      const query = new URL(url, location.href).searchParams.get("q");
      const eventIndex = query === "missing" ? 999 : 1;
      return Promise.resolve(Response.json({ groups: [{ kind: "messages", items: [{
        id: "message:${chatId}:" + eventIndex, label: "Release checklist", sublabel: "Agent · 2 messages",
        snippet: "Staging is ready for <deployment>.", icon: "i-chat",
        payload: { chatId: "${chatId}", eventIndex, archived: true }
      }] }] }));
    };
    window.searchPalette = value => {
      q("#command-query").value = value;
      q("#command-query").dispatchEvent(new Event("input"));
    };
    q("#command-open").click();
    searchPalette("St");
  })()`);
  await until('q("#command-results").ariaBusy === "false"');
  assert.equal(await evaluate('q("#command-results").textContent.includes("Messages")'), false);
  await evaluate('searchPalette("Staging")');
  await until('q(\'[aria-label="Messages"] [data-kind="message"] mark\')');
  const hit = 'q(\'#command-results [data-kind="message"]\')';
  assert.deepEqual(await evaluate(`[...${hit}.querySelectorAll("span")].map(node => node.textContent)`),
    ["Release checklist", "Agent · 2 messages", "Staging is ready for <deployment>."]);
  assert.equal(await evaluate(`${hit}.querySelector("mark").textContent`), "Staging");
  assert.ok(await evaluate(`!${hit}.querySelector("deployment")`));
  await evaluate(`${hit}.click()`);
  await until('q("#chat-find output").textContent === "2 of 2"');
  assert.ok(await evaluate(`q("#breadcrumb").textContent === "Release checklist" &&
    document.activeElement === q("#chat-find input") && q("#chat-find input").value === "Staging" &&
    q('#messages [data-event-index="1"]').getBoundingClientRect().top >= q("#scroll").getBoundingClientRect().top &&
    q('#messages [data-event-index="1"]').getBoundingClientRect().bottom <= q("#scroll").getBoundingClientRect().bottom`));
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until('q("#chat-find").hidden && !CSS.highlights.has("chat-results")');
  await evaluate('q("#command-open").click(); searchPalette("missing")');
  await until(hit);
  await evaluate(`${hit}.click()`);
  await until('q("#chat-find input").value === "missing" && q("#chat-find output").textContent === "0 of 0"');
});

test("command palette groups fuzzy results, modes, keyboard navigation, recents and integration status", threadBrowser, async t => {
  const ids = {};
  const { send, evaluate, until, url } = await threadPage(t, async (create, { workspace, home }) => {
    await mkdir(join(workspace, "src"), { recursive: true });
    await mkdir(join(workspace, "docs"), { recursive: true });
    await writeFile(join(workspace, "src", "hello-world.ts"), "export const hello = 'world';\n");
    await writeFile(join(workspace, "docs", "deploy-guide.md"), "# Deploy guide\n");
    await writeFile(join(home, "penguin.json"), JSON.stringify({
      version: 1,
      skills: [{ id: "fixture-guide", name: "Fixture guide", description: "Test skill", instructions: "Review changes." }],
      mcpServers: { "unused-mcp": { transport: "stdio", command: "true", disabled: true } },
    }));
    const hello = await create("Hello chat");
    ids.hello = hello.id;
    await appendSessionEvent(hello, { type: "user", role: "user", content: "Say hello" });
    await appendSessionEvent(hello, { type: "assistant", role: "assistant", content: "Hello there." });
    await create("Deployment notes");
  }, undefined, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  const boot = await api("/api/bootstrap");
  assert.equal(boot.integrations.statusLabels.off, "Off");
  const projectId = boot.projectId;
  const press = async (key, code = key, windowsVirtualKeyCode) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode } : {}) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode } : {}) });
  };
  const ctrlK = async () => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
  };
  const query = value => evaluate(`(() => {
    const input = q("#command-query");
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const palette = () => evaluate(`(() => ({
    options: [...document.querySelectorAll("#command-results .command-option")].map(node => ({
      id: node.dataset.id, kind: node.dataset.kind ?? "", label: node.querySelector("span")?.textContent ?? node.textContent,
      text: node.textContent, selected: node.getAttribute("aria-selected") === "true",
      chip: node.querySelector(".status-chip") ? {
        status: node.querySelector(".status-chip").dataset.status,
        label: node.querySelector(".status-chip").textContent,
        title: node.querySelector(".status-chip").title,
      } : null,
    })),
    groups: [...document.querySelectorAll("#command-results > div")].map(group => ({
      heading: group.querySelector(".palette-group")?.textContent,
      ids: [...group.querySelectorAll(".command-option")].map(node => node.dataset.id),
    })),
    status: q("#command-status").textContent,
    empty: q("#command-empty")?.textContent ?? null,
    emptyHidden: q("#command-empty")?.hidden ?? null,
    emptyOutsideList: q("#command-empty") ? !q("#command-results").contains(q("#command-empty")) : null,
    activeDescendant: q("#command-query").getAttribute("aria-activedescendant"),
    pressed: [...q("#command-modes").children].map(node => node.getAttribute("aria-pressed")),
  }))()`);
  const recentIds = () => evaluate(`(() => {
    const group = [...document.querySelectorAll("#command-results > div")]
      .find(node => node.querySelector(".palette-group")?.textContent === "Recent");
    return group ? [...group.querySelectorAll(".command-option")].map(node => node.dataset.id) : [];
  })()`);

  await ctrlK();
  await until('q("#command-palette").open && document.activeElement === q("#command-query")');
  let state = await palette();
  assert.deepEqual(state.groups.map(group => group.heading), ["Commands", "Chats"]);
  assert.ok(state.options.length > 5);
  await evaluate('q("#command-close").click()');
  await until('!q("#command-palette").open');
  await evaluate('q("#command-open").click()');
  await until('q("#command-palette").open && document.activeElement === q("#command-query")');

  await query("theme");
  await until('q(\'#command-results [data-kind="settings"]\')?.textContent.includes("Theme")');
  state = await palette();
  assert.ok(state.groups.some(group => group.heading === "Settings" && group.ids.includes("action:settings:interface:theme")));
  await press("Escape", "Escape", 27);
  await until('q("#command-palette").open && q("#command-query").value === ""');
  await press("Escape", "Escape", 27);
  await until('!q("#command-palette").open');

  await ctrlK();
  await evaluate('q(\'#command-modes [data-prefix="?"]\').click()');
  await until('q("#command-query").value === "?" && q("#command-modes [data-prefix=\\"?\\"]").ariaPressed === "true"');
  state = await palette();
  assert.deepEqual(state.pressed, ["false", "false", "false", "false", "false", "false", "false", "true"]);
  assert.deepEqual(state.groups.map(group => group.heading), ["Choose a mode or type its prefix"]);
  assert.deepEqual(state.options.map(option => option.label),
    ["> Commands", "@ Files", "# Chats", "/ Skills", ": Settings", "! Runs", "~ Projects", "Keyboard shortcuts"]);

  await evaluate('q(\'#command-modes [data-prefix="#"]\').click()');
  await query("#hello");
  await until(`q('#command-results .command-option[data-id="chat:${ids.hello}"]')`);
  state = await palette();
  assert.deepEqual(state.groups.map(group => group.heading), ["Chats"]);
  assert.ok(state.options.some(option => option.id === "chat:" + ids.hello && option.label === "Hello chat"));

  await evaluate('q(\'#command-modes [data-prefix="@"]\').click()');
  await query("@hello");
  await until('q(\'#command-results .command-option[data-id="file:src/hello-world.ts"]\')');
  state = await palette();
  assert.deepEqual(state.groups.map(group => group.heading), ["Files"]);
  assert.ok(state.options.some(option => option.id === "file:src/hello-world.ts" && option.label === "hello-world.ts"));
  await query("@hw");
  await until('q(\'#command-results .command-option[data-id="file:src/hello-world.ts"]\')');

  await evaluate('q(\'#command-modes [data-prefix="@"]\').click()');
  await query("hello");
  await until(`q('#command-results .command-option[data-id="file:src/hello-world.ts"]') && q('#command-results .command-option[data-id="chat:${ids.hello}"]')`);
  state = await palette();
  assert.deepEqual(state.groups.map(group => group.heading), ["Chats", "Messages", "Files"]);
  assert.equal(state.options.find(option => option.selected)?.id, "chat:" + ids.hello);
  assert.equal(state.activeDescendant, "command-option-0");
  await press("ArrowDown", "ArrowDown", 40);
  state = await palette();
  assert.equal(state.options.findIndex(option => option.selected), 1);
  assert.ok(state.options[1].id.startsWith("message:" + ids.hello + ":"));
  assert.equal(state.options[2].id, "file:src/hello-world.ts");
  assert.equal(state.activeDescendant, "command-option-1");
  await press("ArrowUp", "ArrowUp", 38);
  assert.equal((await palette()).options.findIndex(option => option.selected), 0);
  await evaluate('q("#command-query").setSelectionRange(1, 1)');
  await press("End", "End", 35);
  let caret = await evaluate('({ start: q("#command-query").selectionStart, end: q("#command-query").selectionEnd, length: q("#command-query").value.length })');
  assert.equal(caret.start, caret.length);
  assert.equal(caret.end, caret.length);
  assert.equal((await palette()).options.findIndex(option => option.selected), 0);
  await press("Home", "Home", 36);
  caret = await evaluate('({ start: q("#command-query").selectionStart, end: q("#command-query").selectionEnd })');
  assert.equal(caret.start, 0);
  assert.equal(caret.end, 0);
  assert.equal((await palette()).options.findIndex(option => option.selected), 0);
  await press("ArrowDown", "ArrowDown", 40);
  await press("ArrowDown", "ArrowDown", 40);
  await press("Enter", "Enter", 13);
  await until('!q("#command-palette").open && !q("#workbench").hidden && q("#tab-files").ariaSelected === "true"');
  await until('q(".wb-code")?.textContent.includes("export const hello")');
  const fileHash = await evaluate(`(() => {
    const params = new URLSearchParams(location.hash.slice(location.hash.indexOf("?") + 1));
    return { tab: params.get("workbenchTab"), path: params.get("filePath") };
  })()`);
  assert.deepEqual(fileHash, { tab: "files", path: "src/hello-world.ts" });

  await ctrlK();
  await until('q("#command-palette").open && q("#command-query").value === ""');
  await waitFor(async () => (await recentIds()).includes("file:src/hello-world.ts"), "recent file entry");
  assert.deepEqual(await recentIds(), ["file:src/hello-world.ts"]);

  await query("#hello");
  await until(`q('#command-results .command-option[data-id="chat:${ids.hello}"][aria-selected="true"]')`);
  await press("Enter", "Enter", 13);
  await until('!q("#command-palette").open && !q("#chat").hidden && q("#breadcrumb").textContent === "Hello chat"');
  await until('q(".message.assistant")?.textContent.includes("Hello there.")');
  const paletteKey = "penguin-palette:" + projectId;
  const storedAfterChat = await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(paletteKey)}))`);
  assert.deepEqual(storedAfterChat.filter(entry => typeof entry?.id === "string" && entry.id.startsWith("chat:")),
    [{ id: "chat:" + ids.hello, label: "Hello chat" }]);
  assert.ok(storedAfterChat.every(entry => !("snippet" in entry)));

  await ctrlK();
  await until('q("#command-palette").open && q("#command-query").value === ""');
  await waitFor(async () => (await recentIds()).length === 2, "both recent entries");
  assert.deepEqual(await recentIds(), ["chat:" + ids.hello, "file:src/hello-world.ts"]);

  await query("sttngs");
  await until('[...document.querySelectorAll("#command-results .command-option")].some(node => node.textContent.includes("Interface"))');
  state = await palette();
  assert.ok(state.groups.some(group => group.heading === "Commands" && group.ids.includes("action:settings:interface")));

  await query("unused");
  await until('q(\'#command-results .command-option[data-id^="integration:"] .status-chip\')');
  state = await palette();
  const integration = state.options.find(option => option.id.startsWith("integration:"));
  assert.ok(integration);
  assert.deepEqual(integration.chip, { status: "off", label: "Off", title: "Disabled in its configuration" });
  await evaluate('q(\'#command-results .command-option[data-id^="integration:"]\').click()');
  await until('!q("#command-palette").open && !q("#mcp").hidden && q("#mcp").classList.contains("view")');
  await until('q(\'#servers .integration-target[data-server="unused-mcp"]\')');
  assert.equal(await evaluate('q(\'[data-view="mcp"]\').getAttribute("aria-current")'), "page");

  await ctrlK();
  await until('q("#command-palette").open');
  await query("zzznomatch");
  await until('q("#command-empty")?.textContent.trim().length > 0 && q("#command-empty").hidden === false && q("#command-status").textContent === "No results found." && q("#command-results").ariaBusy === "false"');
  state = await palette();
  assert.equal(state.status, "No results found.");
  assert.ok(typeof state.empty === "string" && state.empty.trim().length > 0, "empty state guidance is present");
  assert.notEqual(state.empty, state.status);
  assert.equal(state.emptyHidden, false);
  assert.equal(state.emptyOutsideList, true);
  assert.equal(await evaluate('q("#command-results .command-empty")'), null);
  await evaluate('q("#command-close").click()');
  await until('!q("#command-palette").open');

  await evaluate(`(() => {
    const key = ${JSON.stringify(paletteKey)};
    const items = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify([
      ...items.map(entry => entry?.id === ${JSON.stringify("chat:" + ids.hello)} ? { ...entry, snippet: "secret snippet" } : entry),
      { id: "chat:deleted-chat-id", label: "Deleted chat" },
    ]));
  })()`);
  await evaluate("window.beforeReload = true");
  await send("Page.reload");
  await until('!window.beforeReload && q("#new")?.disabled === false');
  await ctrlK();
  await until('q("#command-palette").open && q("#command-query").value === ""');
  await waitFor(async () => (await recentIds()).length === 3, "recents restored after reload");
  assert.deepEqual(await recentIds(), [
    integration.id, "chat:" + ids.hello, "file:src/hello-world.ts",
  ]);
  const cleanedRecents = await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(paletteKey)}))`);
  assert.deepEqual(cleanedRecents.find(entry => entry?.id === "chat:" + ids.hello), { id: "chat:" + ids.hello, label: "Hello chat" });
  assert.ok(!cleanedRecents.some(entry => entry?.id === "chat:deleted-chat-id"));
  assert.ok(!JSON.stringify(cleanedRecents).includes("secret snippet"));
});

test("view state restores after reload and deep links cover chat, settings, workbench files and breadcrumbs", threadBrowser, async t => {
  const ids = {};
  const { evaluate, until, reload, url } = await threadPage(t, async (create, { workspace }) => {
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(join(workspace, "src", "hello-world.ts"), "export const hello = 'world';\n");
    const alpha = await create("Alpha chat");
    ids.alpha = alpha.id;
    await appendSessionEvent(alpha, { type: "user", role: "user", content: "Alpha prompt" });
    await appendSessionEvent(alpha, { type: "assistant", role: "assistant", content: "Alpha answer." });
    ids.beta = (await create("Beta chat")).id;
  }, undefined, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  const boot = await api("/api/bootstrap");
  const projectId = boot.projectId;

  assert.equal(await evaluate('q("#breadcrumb-project").textContent'), "project");
  assert.equal(await evaluate('q("#breadcrumb-area").textContent'), "Chat");
  assert.equal(await evaluate('q("#breadcrumb").hidden'), true);
  await evaluate('q("#breadcrumb-project").click()');
  await until('q("#project-picker").open');
  await evaluate('q("#project-picker").open = false');

  await evaluate(`location.hash = "#chat?chatId=${ids.alpha}"`);
  await until(`!q("#chat").hidden && q("#breadcrumb").textContent === "Alpha chat" &&
    q('.session-row[aria-current="true"]')?.dataset.sessionId === ${JSON.stringify(ids.alpha)}`);
  await until('q(".message.assistant")?.textContent.includes("Alpha answer.")');
  await waitFor(async () => {
    const saved = await api("/api/view-state?projectId=" + projectId);
    return saved.view === "chat" && saved.chatId === ids.alpha;
  }, "saved chat view state");

  await evaluate('q("#breadcrumb").click()');
  await until('q("#dialog").open && q("#dialog-title").textContent === "Chat details"');
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open');
  await evaluate('q("#breadcrumb-area").click()');
  await until('q("#dialog").open && q("#dialog-title").textContent === "Resume chat"');
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open');

  await evaluate(`location.hash = "#settings?settingsSection=security&projectId=${projectId}"`);
  await until('!q("#settings").hidden && q(\'[data-settings="security"]\').getAttribute("aria-current") === "true" && !q(\'[data-settings-panel="security"]\').hidden');
  assert.equal(await evaluate('q("#breadcrumb-area").textContent'), "Settings");
  await until('q("#breadcrumb").textContent === "Security"');
  await evaluate('q("#breadcrumb-area").click()');
  await until('!q(\'[data-settings-panel="overview"]\').hidden && document.activeElement === q("#settings-search")');
  await until('q("#breadcrumb").textContent === "Overview"');
  await evaluate('q("#breadcrumb").click()');
  assert.ok(await evaluate('document.activeElement === q(\'[data-settings="overview"]\')'));

  await evaluate(`location.hash = "#workbench/files/src/hello-world.ts?projectId=${projectId}&chatId=${ids.alpha}"`);
  await until(`!q("#workbench").hidden && q("#tab-files").ariaSelected === "true" &&
    q(".wb-code")?.textContent.includes("export const hello") && q("#breadcrumb").textContent === "Alpha chat"`);
  assert.equal(await evaluate('q("#breadcrumb-tab").hidden'), false);
  assert.equal(await evaluate('q("#breadcrumb-tab").textContent'), "Files › src/hello-world.ts");
  await evaluate('q("#breadcrumb-tab").click()');
  assert.ok(await evaluate('document.activeElement === q("#tab-files")'));
  await evaluate('q("#breadcrumb-project").click()');
  await until('q("#project-picker").open');
  await evaluate('q("#project-picker").open = false');
  await waitFor(async () => {
    const saved = await api("/api/view-state?projectId=" + projectId);
    return saved.view === "chat" && saved.chatId === ids.alpha &&
      saved.workbenchTab === "files" && saved.filePath === "src/hello-world.ts";
  }, "saved workbench view state");

  await evaluate('history.replaceState(null, "", location.pathname)');
  await reload();
  await until(`!q("#workbench").hidden && q("#tab-files").ariaSelected === "true" &&
    q(".wb-code")?.textContent.includes("export const hello") && q("#breadcrumb").textContent === "Alpha chat"`);
  await until('location.hash.includes("workbenchTab=files") && location.hash.includes("filePath=src%2Fhello-world.ts")');
  assert.deepEqual(await evaluate(`(() => {
    const params = new URLSearchParams(location.hash.slice(location.hash.indexOf("?") + 1));
    return [params.get("chatId"), params.get("workbenchTab"), params.get("filePath"), params.get("projectId")];
  })()`), [ids.alpha, "files", "src/hello-world.ts", projectId]);
  assert.equal(await evaluate('q("#breadcrumb-tab").textContent'), "Files › src/hello-world.ts");

  await evaluate(`location.hash = "#settings?settingsSection=security&projectId=${projectId}"`);
  await until('!q("#settings").hidden && q(\'[data-settings="security"]\').getAttribute("aria-current") === "true" && !q(\'[data-settings-panel="security"]\').hidden');
  await reload();
  await until('!q("#settings").hidden && q(\'[data-settings="security"]\').getAttribute("aria-current") === "true" && !q(\'[data-settings-panel="security"]\').hidden && q("#breadcrumb").textContent === "Security"');
  assert.equal(await evaluate('q("#breadcrumb-area").textContent'), "Settings");

  await evaluate(`location.hash = "#chat?projectId=${projectId}"`);
  await until('!q("#chat").hidden && q("#breadcrumb-area").textContent === "Chat"');
  await evaluate(`location.hash = "#settings?settingsSection=interface&anchor=constructor&projectId=${projectId}"`);
  await until('!q("#settings").hidden && q(\'[data-settings="interface"]\').getAttribute("aria-current") === "true" && !q(\'[data-settings-panel="interface"]\').hidden');
  assert.equal(await evaluate('q("#breadcrumb").textContent'), "Interface");
  assert.equal(await evaluate('q("#alert").hidden'), true);
});

test("sidebar filters and recent searches persist while workbench tab pins, recents and overflow survive reload", threadBrowser, async t => {
  const { send, evaluate, until, reload, url } = await threadPage(t, async (create) => {
    const pinned = await create("Pinned chat");
    await updateThreadMetadata(pinned, { pinned: true });
    const unread = await create("Unread chat");
    await updateThreadMetadata(unread, { read: false });
    const archived = await create("Archived chat");
    await updateThreadMetadata(archived, { archived: true });
    const deploy = await create("Deploy notes");
    await appendSessionEvent(deploy, { type: "user", role: "user", content: "Rollout checklist" });
    await updateThreadMetadata(deploy, { read: true });
  }, undefined, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  const projectId = (await api("/api/bootstrap")).projectId;
  const rowTitles = () => evaluate(`[...document.querySelectorAll("#sessions .session-row .session > span")].map(node => node.textContent)`);
  const recentSearches = () => evaluate(`[...q("#recent-searches").options].map(option => option.value)`);

  await until('document.querySelectorAll("#sessions .session-row").length === 3');
  assert.deepEqual((await rowTitles()).sort(), ["Deploy notes", "Pinned chat", "Unread chat"]);
  await evaluate('q(\'#chat-filters [data-filter="pinned"]\').click()');
  await until('q(\'#chat-filters [data-filter="pinned"]\').getAttribute("aria-pressed") === "true" && q("#sessions").textContent.includes("Pinned chat")');
  await waitFor(async () => (await rowTitles()).join("|") === "Pinned chat", "pinned filter");
  await evaluate('q(\'#chat-filters [data-filter="pinned"]\').click()');
  await evaluate('q(\'#chat-filters [data-filter="unread"]\').click()');
  await waitFor(async () => (await rowTitles()).join("|") === "Unread chat", "unread filter");
  await evaluate('q(\'#chat-filters [data-filter="unread"]\').click()');
  await evaluate('q(\'#chat-filters [data-filter="archived"]\').click()');
  await waitFor(async () => (await rowTitles()).join("|") === "Archived chat", "archived filter");
  await evaluate('q(\'#chat-filters [data-filter="archived"]\').click()');
  await waitFor(async () => (await rowTitles()).length === 3, "filters cleared");

  const search = async value => evaluate(`(() => {
    const input = q("#search");
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  })()`);
  await evaluate('if (!q("#sidebar").classList.contains("open")) q("#menu").click()');
  await search("Deploy");
  await until('q("#sessions").textContent.includes("Deploy notes") && !q("#sessions").textContent.includes("Pinned chat")');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor(async () => (await recentSearches()).join("|") === "Deploy", "first recent search");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until('q("#search").value === ""');
  await waitFor(async () => (await rowTitles()).length === 3, "search cleared");
  assert.deepEqual(await recentSearches(), ["Deploy"]);

  await search("Rollout");
  await until('q("#sessions").textContent.includes("Deploy notes")');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor(async () => (await recentSearches()).join("|") === "Rollout|Deploy", "ordered recent searches");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until('q("#search").value === ""');

  await reload();
  await waitFor(async () => (await recentSearches()).join("|") === "Rollout|Deploy", "recent searches restored after reload");

  await evaluate('if (q("#workbench").hidden) q("#workbench-toggle").click()');
  await until('!q("#workbench").hidden');
  await send("Emulation.setDeviceMetricsOverride", { width: 280, height: 650, deviceScaleFactor: 1, mobile: false });
  await until('innerWidth === 280');
  await evaluate('q("#activity-toggle").click()');
  for (const name of ["sidechat", "files"]) {
    await evaluate(`q("#tab-${name}").click()`);
    await until(`q("#tab-${name}").ariaSelected === "true"`);
  }
  await until(`(() => {
    const button = q("#workbench-overflow"), tabList = q("#workbench [role=tablist]");
    if (!q("#workbench").checkVisibility({ visibilityProperty: true }) ||
        !button.checkVisibility({ visibilityProperty: true })) return false;
    const overflowing = tabList.scrollWidth > tabList.clientWidth + 1;
    return !overflowing && button.dataset.overflow === "false" && !button.classList.contains("overflowing");
  })()`);
  assert.equal(await evaluate('q("#workbench-tabs").matches(":popover-open")'), false);
  await evaluate('q("#workbench-overflow").click()');
  await until('q("#workbench-tabs").matches(":popover-open") && q("#workbench-tabs [data-pin=files]")');
  await waitFor(() => evaluate('document.activeElement === q("#workbench-tabs button")'), "tab menu initial focus");
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#workbench-tabs [data-recent-tab]")].map(node => node.dataset.recentTab)'), ["sidechat"]);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#workbench-tabs [data-tab]")].map(node => node.dataset.tab)'),
    ["files", "details", "drafts", "artifacts", "browser", "sidechat"]);
  await evaluate('q("#workbench-tabs [data-pin=files]").click()');
  await until('q("#tab-files").classList.contains("pinned") && q("#workbench [role=tablist]").children[0].id === "tab-files"');
  await waitFor(() => evaluate('document.activeElement?.dataset.pin === "files" && q("#workbench-tabs [data-pin=files]").getAttribute("aria-pressed") === "true" && q("#workbench-tabs [data-pin=files]").ariaLabel === "Pin Files" && q("#workbench-tabs [data-pin=files]").title === "Pin Files"'), "pin control keeps focus and pressed state");
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem("penguin-tabs:${projectId}")).panels.Tools`),
    { active: "files", pinned: ["files"], recent: ["files", "sidechat"] });
  await evaluate('q("#workbench-tabs [data-recent-tab=sidechat]").click()');
  await until('q("#tab-sidechat").ariaSelected === "true" && !q("#panel-sidechat").hidden && !q("#workbench-tabs").matches(":popover-open") && document.activeElement === q("#tab-sidechat")');
  await evaluate('q("#tab-files").click()');
  await until('q("#tab-files").ariaSelected === "true"');

  await evaluate('window.beforeReload = true');
  await send("Page.reload");
  await until('!window.beforeReload && q("#new")?.disabled === false');
  await until(`!q("#workbench").hidden && q("#workbench").checkVisibility({ visibilityProperty: true }) &&
    q("#tab-files").ariaSelected === "true" && q("#tab-files").classList.contains("pinned") &&
    q("#workbench [role=tablist]").children[0].id === "tab-files"`);
  await until(`(() => {
    const button = q("#workbench-overflow"), tabList = q("#workbench [role=tablist]");
    if (!q("#workbench").checkVisibility({ visibilityProperty: true }) ||
        !button || !button.checkVisibility({ visibilityProperty: true })) return false;
    const overflowing = tabList.scrollWidth > tabList.clientWidth + 1;
    return !overflowing && button.dataset.overflow === "false" && !button.classList.contains("overflowing");
  })()`);
  assert.equal(await evaluate('q("#workbench-tabs").matches(":popover-open")'), false);
  await evaluate('q("#workbench-overflow").click()');
  await until('q("#workbench-tabs").matches(":popover-open") && q("#workbench-tabs [data-pin=files]")');
  assert.deepEqual(await evaluate('(() => { const pin = q("#workbench-tabs [data-pin=files]"); return [pin.getAttribute("aria-pressed"), pin.ariaLabel, pin.title]; })()'), ["true", "Pin Files", "Pin Files"]);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#workbench-tabs [data-recent-tab]")].map(node => node.dataset.recentTab)'), ["sidechat"]);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#workbench-tabs [data-tab]")].map(node => node.dataset.tab)'),
    ["files", "details", "drafts", "artifacts", "browser", "sidechat"]);
  assert.equal(await evaluate('q("#workbench-overflow").dataset.overflow'), "false");
});

test("foreign chat deep links are rejected without writing view state or hash", threadBrowser, async t => {
  const projects = [];
  const ids = {};
  let activeProjectId = "alpha";
  const { evaluate, until, url } = await threadPage(t, async (_create, { workspace, home }) => {
    const betaWorkspace = join(home, "beta-workspace");
    await mkdir(betaWorkspace, { recursive: true });
    projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] },
      { id: "beta", name: "Beta", workspace: betaWorkspace, sources: [] });
    const alpha = await createSession({ workspace, penguinHome: home, model: "fixture", title: "Alpha chat", projectId: "alpha" });
    ids.alpha = alpha.id;
    await appendSessionEvent(alpha, { type: "user", role: "user", content: "Alpha content" });
    const beta = await createSession({ workspace: betaWorkspace, penguinHome: home, model: "fixture", title: "Beta secret", projectId: "beta" });
    ids.beta = beta.id;
    await appendSessionEvent(beta, { type: "user", role: "user", content: "SECRET beta content" });
  }, {
    get: () => ({ projects, activeProjectId }), keyStorage: () => false, key: async () => undefined,
    save: async update => { if (update.kind === "projectActivate") activeProjectId = update.id; },
  }, `(() => {
    window.__routeWrites = { hashes: [], viewStates: [] };
    const push = history.pushState.bind(history);
    const replace = history.replaceState.bind(history);
    history.pushState = (state, title, url) => { window.__routeWrites.hashes.push(String(url)); return push(state, title, url); };
    history.replaceState = (state, title, url) => { window.__routeWrites.hashes.push(String(url)); return replace(state, title, url); };
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (init?.method === "PUT" && String(input).includes("/api/view-state")) {
        let body = null;
        try { body = JSON.parse(init.body); } catch { body = null; }
        window.__routeWrites.viewStates.push({ path: String(input), body });
      }
      return originalFetch(input, init);
    };
  })();`);
  const api = desktopApi(url);
  const boot = await api("/api/bootstrap");
  assert.equal(boot.projectId, "alpha");
  await until('q("#breadcrumb-project").textContent === "Alpha"');
  await evaluate('location.hash = "#settings?settingsSection=interface&anchor=constructor&projectId=alpha"');
  await until('!q("#settings").hidden && q(\'[data-settings="interface"]\').getAttribute("aria-current") === "true" && !q(\'[data-settings-panel="interface"]\').hidden');
  assert.equal(await evaluate('q("#breadcrumb").textContent'), "Interface");
  assert.equal(await evaluate('q("#alert").hidden'), true);
  await evaluate('window.__routeWrites.hashes.length = 0; window.__routeWrites.viewStates.length = 0');
  await evaluate(`location.hash = "#chat?chatId=${ids.beta}&projectId=alpha"`);
  await until('q("#alert")?.textContent.includes("That chat belongs to another project.") && q("#alert").hidden === false');
  await delay(350);
  assert.equal(await evaluate('q("#breadcrumb").textContent === "Beta secret"'), false);
  assert.ok(await evaluate('!q("#messages").textContent.includes("SECRET beta content")'));
  assert.equal(await evaluate('q("#breadcrumb-project").textContent'), "Alpha");
  const observed = await evaluate(`({
    hash: location.hash,
    hashes: window.__routeWrites.hashes,
    viewStates: window.__routeWrites.viewStates,
  })`);
  assert.ok(!observed.hash.includes(ids.beta), observed.hash);
  assert.ok(observed.hashes.every(value => !String(value).includes(ids.beta)), "foreign chat id never written to history or hash");
  assert.ok(observed.viewStates.every(entry => entry.body?.chatId !== ids.beta), "foreign chat id never written to view state");
  assert.notEqual((await api("/api/view-state?projectId=alpha")).chatId, ids.beta);
  assert.notEqual((await api("/api/view-state?projectId=beta")).chatId, ids.beta);
});

test("user navigation during route restore wins over the stale restore", threadBrowser, async t => {
  const ids = {};
  const projects = [];
  const { evaluate, until, url } = await threadPage(t, async (_create, { workspace, home }) => {
    projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] });
    const route = await createSession({ workspace, penguinHome: home, model: "fixture", title: "Restore target", projectId: "alpha" });
    ids.route = route.id;
    await appendSessionEvent(route, { type: "user", role: "user", content: "Restore message" });
    const user = await createSession({ workspace, penguinHome: home, model: "fixture", title: "User choice", projectId: "alpha" });
    ids.user = user.id;
    await appendSessionEvent(user, { type: "user", role: "user", content: "User message" });
  }, {
    get: () => ({ projects, activeProjectId: "alpha" }), keyStorage: () => false, key: async () => undefined,
    save: async () => {},
  }, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  const projectId = (await api("/api/bootstrap")).projectId;
  assert.equal(projectId, "alpha");
  await until(`q('.session-row[data-session-id="${ids.route}"]')`);
  await evaluate(`(() => {
    const original = window.fetch.bind(window);
    window.__pendingRoute = null;
    window.fetch = (input, init) => {
      if (String(input) === ${JSON.stringify(`/api/sessions/${ids.route}`)} && (init?.method ?? "GET") === "GET") {
        return new Promise((resolve, reject) => {
          window.__pendingRoute = () => original(input, init).then(resolve, reject);
        });
      }
      return original(input, init);
    };
  })()`);
  await evaluate(`location.hash = "#chat?chatId=${ids.route}&projectId=${projectId}"`);
  await until('typeof window.__pendingRoute === "function"');
  await evaluate(`q('.session-row[data-session-id="${ids.user}"] .session').click()`);
  await until(`!q("#chat").hidden && q("#breadcrumb").textContent === "User choice" &&
    q('.session-row[aria-current="true"]')?.dataset.sessionId === ${JSON.stringify(ids.user)}`);
  await until('q(".message.user")?.textContent.includes("User message")');
  await evaluate('window.__pendingRoute()');
  await delay(350);
  assert.equal(await evaluate('q("#breadcrumb").textContent'), "User choice");
  assert.ok(await evaluate('q(".message.user")?.textContent.includes("User message") && !q("#messages").textContent.includes("Restore message")'));
  const hash = await evaluate('location.hash');
  assert.ok(hash.includes(ids.user), hash);
  assert.ok(!hash.includes(ids.route), hash);
  await waitFor(async () => {
    const saved = await api("/api/view-state?projectId=" + projectId);
    return saved.view === "chat" && saved.chatId === ids.user;
  }, "saved user choice view state");
});

test("project switches restore saved views without persisting a blank view", threadBrowser, async t => {
  const projects = [];
  const ids = {};
  let activeProjectId = "alpha";
  const { evaluate, until, url } = await threadPage(t, async (_create, { workspace, home }) => {
    const betaWorkspace = join(home, "beta-workspace");
    await mkdir(betaWorkspace, { recursive: true });
    projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] },
      { id: "beta", name: "Beta", workspace: betaWorkspace, sources: [] });
    const alpha = await createSession({ workspace, penguinHome: home, model: "fixture", title: "Alpha chat", projectId: "alpha" });
    ids.alpha = alpha.id;
    await appendSessionEvent(alpha, { type: "user", role: "user", content: "Alpha prompt" });
    const beta = await createSession({ workspace: betaWorkspace, penguinHome: home, model: "fixture", title: "Beta chat", projectId: "beta" });
    ids.beta = beta.id;
    await appendSessionEvent(beta, { type: "user", role: "user", content: "Beta prompt" });
  }, {
    get: () => ({ projects, activeProjectId }), keyStorage: () => false, key: async () => undefined,
    save: async update => { if (update.kind === "projectActivate") activeProjectId = update.id; },
  }, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  const savedBeta = await api("/api/view-state?projectId=beta", "PUT", { view: "chat", chatId: ids.beta });
  assert.equal(savedBeta.chatId, ids.beta);
  await until(`q('.session-row[data-session-id="${ids.alpha}"]')`);
  await evaluate(`q('.session-row[data-session-id="${ids.alpha}"] .session').click()`);
  await until('q("#breadcrumb").textContent === "Alpha chat"');
  await evaluate(`(() => {
    const original = window.fetch.bind(window);
    window.__pendingBeta = null;
    window.__viewPuts = [];
    window.fetch = (input, init) => {
      const method = init?.method ?? "GET";
      if (method === "PUT" && String(input).includes("/api/view-state")) {
        let body = null;
        try { body = JSON.parse(init.body); } catch { body = null; }
        window.__viewPuts.push({ path: String(input), body });
      }
      if (String(input) === ${JSON.stringify(`/api/sessions/${ids.beta}`)} && method === "GET") {
        return new Promise((resolve, reject) => {
          window.__pendingBeta = () => original(input, init).then(resolve, reject);
        });
      }
      return original(input, init);
    };
  })()`);
  await evaluate('q("#projects [data-project=beta]").click()');
  await until('q("#workspace-name").textContent === "Beta" && typeof window.__pendingBeta === "function"');
  await delay(400);
  const during = await evaluate('window.__viewPuts.filter(entry => entry.path.includes("projectId=beta"))');
  assert.deepEqual(during, [], "no blank beta view is persisted while the saved view restores");
  await evaluate('window.__pendingBeta()');
  await until('q("#breadcrumb").textContent === "Beta chat" && q("#breadcrumb-project").textContent === "Beta" && q(".message.user")?.textContent.includes("Beta prompt")');
  await waitFor(async () => (await evaluate('window.__viewPuts')).some(entry => entry.path.includes("projectId=beta")),
    "restored beta view saved");
  await waitFor(async () => {
    const saved = await api("/api/view-state?projectId=beta");
    return saved.view === "chat" && saved.chatId === ids.beta;
  }, "saved beta chat restored");
  const puts = await evaluate('window.__viewPuts');
  const betaPuts = puts.filter(entry => entry.path.includes("projectId=beta"));
  assert.ok(betaPuts.length >= 1, "restored beta view was saved");
  assert.ok(betaPuts.every(entry => entry.body?.view === "chat" && entry.body?.chatId === ids.beta),
    "beta view was never saved blank");
});

test("palette chat recents store only id and label and prune deleted chats", threadBrowser, async t => {
  const ids = {};
  const projects = [];
  const { evaluate, send, until, url } = await threadPage(t, async (_create, { workspace, home }) => {
    projects.push({ id: "p", name: "Palette project", workspace, sources: [] });
    ids.one = (await createSession({ workspace, penguinHome: home, model: "fixture", title: "Recent one", projectId: "p" })).id;
    ids.two = (await createSession({ workspace, penguinHome: home, model: "fixture", title: "Recent two", projectId: "p" })).id;
  }, {
    get: () => ({ projects, activeProjectId: "p" }), keyStorage: () => false, key: async () => undefined,
    save: async () => {},
  }, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  assert.equal((await api("/api/bootstrap")).projectId, "p");
  const key = "penguin-palette:p";
  await until(`q('.session-row[data-session-id="${ids.one}"]')`);
  await evaluate('q("#command-open").click()');
  await until('q("#command-palette").open && document.activeElement === q("#command-query")');
  await evaluate(`(() => {
    const input = q("#command-query");
    input.value = "#Recent one";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await until(`q('#command-results .command-option[data-id="chat:${ids.one}"][aria-selected="true"]')`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await until('!q("#command-palette").open && q("#breadcrumb").textContent === "Recent one"');
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`),
    [{ id: "chat:" + ids.one, label: "Recent one" }]);

  await evaluate(`(() => {
    localStorage.setItem(${JSON.stringify(key)}, JSON.stringify([
      { id: "chat:${ids.one}", label: "Recent one", snippet: "stale snippet" },
      { id: "chat:deleted-chat-id", label: "Deleted chat" },
    ]));
  })()`);
  await send("Page.reload");
  await until('q("#new")?.disabled === false');
  await waitFor(async () => {
    const stored = await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`);
    return Array.isArray(stored) && stored.length === 1 && !("snippet" in stored[0]);
  }, "palette chat recents cleaned after reload");
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`),
    [{ id: "chat:" + ids.one, label: "Recent one" }]);
  await evaluate('q("#command-open").click()');
  await until('q("#command-palette").open && q("#command-query").value === ""');
  await waitFor(async () => (await evaluate(`(() => {
    const group = [...document.querySelectorAll("#command-results > div")]
      .find(node => node.querySelector(".palette-group")?.textContent === "Recent");
    return group ? [...group.querySelectorAll(".command-option")].map(node => node.dataset.id) : [];
  })()`)).join("|") === "chat:" + ids.one, "palette recent chat restored");
  void ids.two;
});

async function uxOnboardingPage(t, configure) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-onboarding-ui-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const scratch = join(root, "scratch");
  const chosen = join(root, "chosen");
  await Promise.all([mkdir(home), mkdir(workspace), mkdir(scratch), mkdir(chosen)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const setup = await configure({ root, home, workspace, scratch, chosen });
  const { url, server } = await startDesktop({
    cwd: scratch, scratchWorkspace: scratch,
    ...(setup.preferences ? { preferences: setup.preferences } : {}),
    ...(setup.desktop ?? {}),
  });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const { send, evaluate } = await browserPage(t, join(root, "browser"));
  if (setup.initScript) {
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: setup.initScript });
  }
  await send("Page.navigate", { url });
  const until = expression => waitFor(() => evaluate(expression), expression);
  const api = desktopApi(url);
  return { root, home, workspace, scratch, chosen, url, send, evaluate, until, api, ...setup };
}

async function uxKey(send, key, code = key, windowsVirtualKeyCode, modifiers = 0) {
  const extra = { key, code, modifiers, ...(key === "Enter" ? { text: "\r" } : {}),
    ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode } : {}) };
  await send("Input.dispatchKeyEvent", { type: "keyDown", ...extra });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...extra });
}

async function uxTabTo(send, evaluate, selector, modifiers = 0) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`)) return;
    await uxKey(send, "Tab", "Tab", 9, modifiers);
  }
  throw new Error("Could not focus " + selector + " with Tab");
}

test("first-run onboarding guides project, model, trust and Full Access and handles nested Escape", threadBrowser, async t => {
  const updates = [];
  const { evaluate, until, send, scratch, chosen, home, api, state } = await uxOnboardingPage(t, ({ scratch }) => {
    const state = {
      projects: [{ id: "scratch", name: "Scratch", workspace: scratch, sources: [] }],
      activeProjectId: "scratch",
      providers: [{ id: "profile-fixture", label: "Fixture provider", adapter: "openai",
        baseUrl: "http://127.0.0.1:9/v1", models: ["model-a", "model-b"] }],
      defaults: { provider: "profile-fixture", model: "model-a" },
    };
    const preferences = {
      get: () => structuredClone(state),
      key: async () => "fixture-key",
      keyStorage: () => false,
      mcpAuthToken: async () => undefined,
      async save(update) {
        updates.push(structuredClone(update));
        if (update.kind === "defaults") {
          state.defaults = { ...state.defaults, provider: update.provider, model: update.model,
            maxTurns: update.maxTurns ?? state.defaults.maxTurns, autoContinue: update.autoContinue ?? state.defaults.autoContinue };
        } else if (update.kind === "permissionPreset") {
          state.defaults = { ...state.defaults, permissionPreset: update.preset };
        } else if (update.kind === "projectCreate") {
          state.projects.push(structuredClone(update.project));
          state.activeProjectId = update.project.id;
        } else if (update.kind === "projectActivate") {
          state.activeProjectId = update.id;
        }
      },
    };
    return { state, preferences };
  });
  await until('document.querySelector("#onboarding")?.open === true');
  assert.equal(await evaluate('document.querySelector("#onboarding-body h2").textContent'), "Choose a project");
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#onboarding-progress li")].map(li => li.textContent)'),
    ["1 · Project", "2 · Model", "3 · Trust & permissions"]);
  assert.equal(await evaluate('document.querySelector("#onboarding-progress li[aria-current=step]").dataset.step'), "project");
  assert.equal(await evaluate('document.querySelector("#onboarding-back").hidden'), true);
  assert.equal(await evaluate('document.querySelector("#onboarding-next").textContent'), "Next: Model");
  assert.match(await evaluate('document.querySelector("#onboarding-body .onboarding-note").textContent'),
    /Current project: Scratchpad \(temporary\)/);
  assert.equal(await evaluate('document.querySelector("#onboarding-scratch").textContent'), "Scratchpad selected");
  assert.equal(await evaluate('document.querySelector("#onboarding-scratch").disabled'), true);
  assert.deepEqual(await evaluate(`(() => {
    const row = document.querySelector('[data-onboarding-project="scratch"]');
    return { label: row.querySelector("strong").textContent, detail: row.querySelector("small").textContent,
      current: row.getAttribute("aria-current") };
  })()`), { label: "Scratchpad (temporary)", detail: "Temporary workspace · " + scratch, current: "true" });

  await evaluate(`(() => {
    const input = document.querySelector("#onboarding-folder-path");
    input.value = ${JSON.stringify(chosen)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#onboarding-use-folder").click();
  })()`);
  await until('document.querySelector("#onboarding-status").textContent === "chosen ready." && document.querySelector("#onboarding-body .onboarding-note strong")?.textContent === "chosen"');
  assert.ok(updates.some(update => update.kind === "projectCreate" && update.project.workspace === chosen));
  assert.equal(await evaluate('document.querySelector("#onboarding-progress li[data-step=project]").dataset.done'), "true");

  await evaluate('document.querySelector(\'[data-onboarding-project="scratch"]\').click()');
  await until('document.querySelector("#onboarding-status").textContent === "Scratchpad (temporary) ready." && document.querySelector("#onboarding-body .onboarding-note strong")?.textContent === "Scratchpad (temporary)"');
  assert.equal(await evaluate('document.querySelector("#onboarding-scratch").disabled'), true);
  const chosenProject = state.projects.find(project => project.id !== "scratch");
  await evaluate(`document.querySelector('[data-onboarding-project="${chosenProject.id}"]').click()`);
  await until('document.querySelector("#onboarding-status").textContent === "chosen ready." && document.querySelector("#onboarding-body .onboarding-note strong")?.textContent === "chosen"');

  await evaluate('document.querySelector("#onboarding-next").click()');
  await until('document.querySelector("#onboarding-body h2").textContent === "Connect a provider and model"');
  assert.equal(await evaluate('document.querySelector("#onboarding-progress li[aria-current=step]").dataset.step'), "model");
  assert.equal(await evaluate('document.querySelector("#onboarding-back").hidden'), false);
  assert.equal(await evaluate('document.querySelector("#onboarding-next").textContent'), "Next: Trust & permissions");
  await evaluate('document.querySelector("#onboarding-back").click()');
  await until('document.querySelector("#onboarding-body h2").textContent === "Choose a project"');
  await evaluate('document.querySelector("#onboarding-next").click()');
  await until('document.querySelector("#onboarding-body h2").textContent === "Connect a provider and model"');

  assert.equal(await evaluate('document.querySelector("#onboarding-default-provider").value'), "profile-fixture");
  assert.deepEqual(await evaluate('[...document.querySelector("#onboarding-default-model").options].map(option => option.value)'),
    ["model-a", "model-b"]);
  await evaluate(`(() => {
    const select = document.querySelector("#onboarding-default-model");
    select.value = "model-b";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    document.querySelector("#onboarding-save-default").click();
  })()`);
  await until('document.querySelector("#onboarding-status").textContent === "Default model saved: model-b."');
  assert.ok(updates.some(update => update.kind === "defaults" && update.provider === "profile-fixture" && update.model === "model-b"));
  assert.equal(state.defaults.model, "model-b");

  await evaluate('document.querySelector("#onboarding-next").click()');
  await until('document.querySelector("#onboarding-body h2").textContent === "Trust and permissions"');
  assert.equal(await evaluate('document.querySelector("#onboarding-progress li[aria-current=step]").dataset.step'), "trust");
  assert.equal(await evaluate('document.querySelector("#onboarding-next").textContent'), "Finish setup");
  const trustState = () => evaluate(`(() => {
    const box = document.querySelector("#onboarding-trust").closest(".onboarding-provider");
    const chip = box.querySelector("header .status-chip");
    return { checked: document.querySelector("#onboarding-trust").checked, status: chip?.dataset.status, label: chip?.textContent };
  })()`);
  assert.deepEqual(await trustState(), { checked: false, status: "needs-trust", label: "Not trusted" });
  await evaluate('document.querySelector("#onboarding-trust").click()');
  await until('document.querySelector("#dialog").open && document.querySelector("#dialog-title").textContent === "Trust this folder and its subfolders?"');
  assert.equal(await evaluate('document.querySelector("#onboarding").open'), true);
  assert.equal(await evaluate('document.querySelector("#confirm").textContent'), "Trust folder");
  await uxKey(send, "Escape", "Escape", 27);
  await until('!document.querySelector("#dialog").open');
  assert.equal(await evaluate('document.querySelector("#onboarding").open'), true);
  assert.equal((await trustState()).checked, false);

  await evaluate('document.querySelector("#onboarding-trust").click()');
  await until('document.querySelector("#dialog").open');
  await evaluate('document.querySelector("#confirm").click()');
  await until('!document.querySelector("#dialog").open && document.querySelector("#onboarding-trust").checked && document.querySelector("#onboarding-trust").closest(".onboarding-provider").querySelector("header .status-chip")?.dataset.status === "active"');
  assert.equal((await trustState()).label, "Trusted");
  const trustedFile = await readFile(join(home, "trusted-projects.json"), "utf8");
  assert.ok(JSON.parse(trustedFile).folders.some(folder => folder.path === chosen));

  await evaluate('document.querySelector("#onboarding-permission-full-access").click()');
  await until('document.querySelector("#onboarding-full-access-confirm") !== null');
  assert.equal(await evaluate('document.querySelector("#onboarding-permission-full-access").checked'), true);
  assert.equal(await evaluate('document.querySelector("#onboarding-next").disabled'), true);
  assert.equal(await evaluate('document.querySelector("#onboarding-next").title'), "Confirm Full Access before continuing.");
  await evaluate('document.querySelector("#onboarding-full-access-confirm").click()');
  await until('document.querySelector("#onboarding-full-access-confirm").checked && !document.querySelector("#onboarding-next").disabled');
  assert.equal(await evaluate('document.querySelector("#onboarding-next").title'), "Save setup and start using Code Penguin");
  await evaluate('document.querySelector("#onboarding-next").click()');
  await until('!document.querySelector("#onboarding").open');
  assert.ok(updates.some(update => update.kind === "permissionPreset" && update.preset === "full-access" && update.confirmFullAccess === true));
  assert.equal(state.defaults.permissionPreset, "full-access");
  const onboarding = await api("/api/onboarding");
  assert.ok(typeof onboarding.completedAt === "string");
  for (const step of ["project", "model", "trust", "permissions"]) assert.ok(onboarding.completedSteps.includes(step), step);
  assert.equal(await evaluate('document.querySelector("#setup-card").hidden'), true);
  await until('[...document.querySelectorAll("#toasts .toast")].some(toast => toast.textContent.includes("Setup complete"))');
});

test("onboarding skip keeps a setup card and the checklist supports keyboard marking, dismiss and reopen", threadBrowser, async t => {
  const { evaluate, until, send, api } = await uxOnboardingPage(t, ({ scratch }) => {
    const state = {
      projects: [{ id: "scratch", name: "Scratch", workspace: scratch, sources: [] }],
      activeProjectId: "scratch",
      defaults: {},
    };
    return { state, preferences: {
      get: () => structuredClone(state), key: async () => undefined, keyStorage: () => false,
      mcpAuthToken: async () => undefined, save: async () => {},
    } };
  });
  await until('document.querySelector("#onboarding")?.open === true');
  await uxKey(send, "Escape", "Escape", 27);
  await until('!document.querySelector("#onboarding").open && !document.querySelector("#setup-card").hidden');
  assert.match(await evaluate('document.querySelector("#setup-card").textContent'), /Finish setting up Code Penguin/);
  assert.match(await evaluate('document.querySelector("#setup-card").textContent'), /0 of 5 steps complete/);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#setup-card button")].map(button => button.textContent)'),
    ["Continue setup", "Getting started"]);
  assert.equal(await evaluate('document.querySelector("#onboarding-checklist-open").hidden'), false);
  assert.equal(await evaluate('document.querySelector("#sidebar #onboarding-checklist-open")'), null);
  assert.equal(await evaluate('!!document.querySelector("[data-subsection=about] #onboarding-checklist-open")'), true);
  assert.equal(await evaluate('!!document.querySelector(".brand + .workspace-integrations #integrations-open")'), true);
  assert.equal(await evaluate('document.querySelector("#onboarding-progress-label").textContent'), "0/5");
  await until('[...document.querySelectorAll("#toasts .toast")].some(toast => toast.textContent.includes("Setup skipped"))');

  await evaluate('[...document.querySelectorAll("#setup-card button")].find(button => button.textContent === "Getting started").click()');
  await until('document.querySelector("#onboarding-checklist").open');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll("#onboarding-checklist-body .onboarding-step-item")].map(item => ({
    step: item.dataset.step, done: item.dataset.done, checked: item.querySelector("input").checked,
  }))`), [
    { step: "project", done: "false", checked: false },
    { step: "model", done: "false", checked: false },
    { step: "trust", done: "false", checked: false },
    { step: "permissions", done: "false", checked: false },
    { step: "first-message", done: "false", checked: false },
  ]);
  await evaluate('document.querySelector("#onboarding-step-project").focus()');
  await uxKey(send, " ", "Space", 32);
  await until('document.querySelector("#onboarding-step-project").checked && document.querySelector("#onboarding-checklist-body .onboarding-step-item[data-step=project]").dataset.done === "true"');
  await until('document.querySelector("#onboarding-progress-label").textContent === "1/5"');
  assert.match(await evaluate('document.querySelector("#setup-card").textContent'), /1 of 5 steps complete/);
  await waitFor(async () => (await api("/api/onboarding")).completedSteps.includes("project"), "project step saved");

  await uxKey(send, "Escape", "Escape", 27);
  await until('!document.querySelector("#onboarding-checklist").open');
  assert.equal(await evaluate('document.querySelector("#setup-card").hidden'), false);
  assert.match(await evaluate('document.querySelector("#setup-card").textContent'), /1 of 5 steps complete/);

  await evaluate('document.querySelector("#onboarding-checklist-open").click()');
  await until('document.querySelector("#onboarding-checklist").open');
  assert.equal(await evaluate('document.querySelector("#onboarding-step-project").checked'), true);
  await evaluate('document.querySelector("#onboarding-checklist-dismiss").click()');
  await until('!document.querySelector("#onboarding-checklist").open && document.querySelector("#setup-card").hidden === false');
  assert.match(await evaluate('document.querySelector("#setup-card").textContent'), /1 of 5 steps complete/);
  assert.equal((await api("/api/onboarding")).dismissed, true);
  await until('[...document.querySelectorAll("#toasts .toast")].some(toast => toast.textContent.includes("Checklist dismissed"))');

  await evaluate('[...document.querySelectorAll("#setup-card button")].find(button => button.textContent === "Getting started").click()');
  await until('document.querySelector("#onboarding-checklist").open && document.querySelector("#onboarding-step-project").checked');
  await evaluate('document.querySelector("#onboarding-checklist-reopen").click()');
  await until('document.querySelector("#onboarding").open && document.querySelector("#onboarding-body h2").textContent === "Connect a provider and model"');
  assert.equal(await evaluate('document.querySelector("#onboarding-checklist").open'), false);
  assert.equal(await evaluate('document.querySelector("#onboarding-next").disabled'), true);
  assert.match(await evaluate('document.querySelector("#onboarding-no-provider .state-title")?.textContent ?? ""'), /No provider configured/);
});

test("onboarding completes with keyboard only", threadBrowser, async t => {
  const { evaluate, until, send, api } = await uxOnboardingPage(t, ({ scratch }) => {
    const state = {
      projects: [{ id: "scratch", name: "Scratch", workspace: scratch, sources: [] }],
      activeProjectId: "scratch",
      providers: [{ id: "profile-fixture", label: "Fixture provider", adapter: "openai",
        baseUrl: "http://127.0.0.1:9/v1", models: ["model-a"] }],
      defaults: { provider: "profile-fixture", model: "model-a", permissionPreset: "workspace-write" },
    };
    return { state, preferences: {
      get: () => structuredClone(state), key: async () => undefined, keyStorage: () => false,
      mcpAuthToken: async () => undefined, save: async () => {},
    } };
  });
  await until('document.querySelector("#onboarding")?.open === true && document.activeElement === document.querySelector("#onboarding-body h2")');
  await uxTabTo(send, evaluate, "#onboarding-next");
  await uxKey(send, "Enter", "Enter", 13);
  await until('document.querySelector("#onboarding-body h2").textContent === "Connect a provider and model"');
  await uxTabTo(send, evaluate, "#onboarding-next");
  await uxKey(send, "Enter", "Enter", 13);
  await until('document.querySelector("#onboarding-body h2").textContent === "Trust and permissions"');
  await uxTabTo(send, evaluate, "#onboarding-next");
  await uxKey(send, "Enter", "Enter", 13);
  await until('!document.querySelector("#onboarding").open');
  await waitFor(async () => typeof (await api("/api/onboarding")).completedAt === "string", "keyboard setup completion");
  await until('[...document.querySelectorAll("#toasts .toast")].some(toast => toast.textContent.includes("Setup complete"))');
  assert.equal(await evaluate('document.querySelector("#onboarding-checklist-open").hidden'), false);
});

test("onboarding does not open while a restored run is active", threadBrowser, async t => {
  const initScript = `
    window.__restoredRunLists = 0;
    const originalFetch = window.fetch;
    window.fetch = (path, options) => {
      if (path === "/api/runs") {
        window.__restoredRunLists++;
        return Promise.resolve(Response.json({
          limit: 3, now: Date.now(), pendingApprovals: 0,
          runs: [{ id: "restored-1", kind: "chat", sessionId: null, projectId: "scratch", steering: null,
            pendingApprovals: 0, canPause: true, pauseRequested: false, startedAt: Date.now() - 2000,
            stopRequested: false, runtime: "penguin", model: { provider: "profile-fixture", model: "model-a" },
            permissionPreset: "workspace-write", phase: "responding", guidance: { mode: "queued", pending: 0, items: [] } }],
        }));
      }
      return originalFetch(path, options);
    };`;
  const { evaluate, until, api } = await uxOnboardingPage(t, ({ scratch }) => {
    const state = {
      projects: [{ id: "scratch", name: "Scratch", workspace: scratch, sources: [] }],
      activeProjectId: "scratch",
      providers: [{ id: "profile-fixture", label: "Fixture provider", adapter: "openai",
        baseUrl: "http://127.0.0.1:9/v1", models: ["model-a"] }],
      defaults: { provider: "profile-fixture", model: "model-a", permissionPreset: "workspace-write" },
    };
    return { state, initScript, preferences: {
      get: () => structuredClone(state), key: async () => undefined, keyStorage: () => false,
      mcpAuthToken: async () => undefined, save: async () => {},
    } };
  });
  await until('document.querySelector("#run-count")?.textContent === "1" && document.querySelector("#new")?.disabled === false');
  assert.equal((await api("/api/bootstrap")).firstRun, true);
  assert.equal(await evaluate('document.querySelector("#run-cockpit-open").getAttribute("aria-label")'), "Running conversations · 1");
  await delay(250);
  assert.equal(await evaluate('document.querySelector("#onboarding").open'), false);
  assert.equal(await evaluate('document.querySelector("#onboarding").hidden'), true);
  assert.ok(await evaluate('window.__restoredRunLists >= 1'));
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
});

test("transcript detail cycles through Normal, Thinking and Verbose and persists the level", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, async create => {
    const session = await create("Detail levels");
    const stamp = n => `2026-01-02T12:00:0${n}.000Z`;
    await appendSessionEvent(session, { type: "user", role: "user", content: "Explain", timestamp: stamp(0) });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "", timestamp: stamp(1),
      reasoning: "**Because** it matters.", tool_calls: [{ id: "cmd", name: "bash", args: { command: "false" } }] });
    await appendSessionEvent(session, { type: "tool", role: "tool", content: JSON.stringify({ exitCode: 0, stdout: "ok" }),
      tool_call_id: "cmd", timestamp: stamp(2) });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "Done.", timestamp: stamp(3) });
  });
  const state = () => evaluate(`(() => ({
    level: q("#transcript-detail strong").textContent,
    label: q("#transcript-detail").getAttribute("aria-label"),
    reasoning: q(".reasoning").open,
    group: q(".tool-group").open,
    tool: q(".tool-status").open,
    saved: localStorage.getItem("penguin.transcriptDetail"),
    toasts: [...document.querySelectorAll("#toasts [data-transcript]")].map(node => node.textContent),
    toastCount: document.querySelectorAll("#toasts .toast").length,
  }))()`);
  await evaluate('q(".session").click()');
  await until('q(".tool-status") && q(".reasoning")');
  assert.deepEqual(await state(), {
    level: "Normal", label: "Transcript Normal. Switch to Thinking", reasoning: false, group: false, tool: false,
    saved: null, toasts: [], toastCount: 0,
  });
  await evaluate('q("#chat-actions").open = true; q("#transcript-detail").click(); q("#chat-actions").open = false');
  await until('q("#transcript-detail strong").textContent === "Thinking"');
  assert.deepEqual(await state(), {
    level: "Thinking", label: "Transcript Thinking. Switch to Verbose", reasoning: true, group: true, tool: false,
    saved: "Thinking", toasts: ["Transcript · Thinking"], toastCount: 1,
  });
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "L", code: "KeyL", windowsVirtualKeyCode: 76, modifiers: 10 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "L", code: "KeyL", windowsVirtualKeyCode: 76, modifiers: 10 });
  await until('q("#transcript-detail strong").textContent === "Verbose"');
  assert.deepEqual(await state(), {
    level: "Verbose", label: "Transcript Verbose. Switch to Normal", reasoning: true, group: true, tool: true,
    saved: "Verbose", toasts: ["Transcript · Verbose"], toastCount: 1,
  });
  await evaluate("window.beforeReload = true");
  await send("Page.reload");
  await until('!window.beforeReload && document.querySelector(".session") && !document.querySelector("#new").disabled');
  await evaluate('window.q = selector => document.querySelector(selector); void 0');
  assert.equal(await evaluate('q("#transcript-detail strong").textContent'), "Verbose");
  await evaluate('q(".session").click()');
  await until('q(".tool-status") && q(".reasoning")');
  assert.deepEqual(await state(), {
    level: "Verbose", label: "Transcript Verbose. Switch to Normal", reasoning: true, group: true, tool: true,
    saved: "Verbose", toasts: [], toastCount: 0,
  });
  await evaluate('q("#transcript-detail").click()');
  await until('q("#transcript-detail strong").textContent === "Normal"');
  assert.ok(await evaluate(`!q(".reasoning").open && !q(".tool-group").open && !q(".tool-status").open &&
    localStorage.getItem("penguin.transcriptDetail") === "Normal" &&
    document.querySelectorAll("#toasts [data-transcript]").length === 1 &&
    q("#toasts [data-transcript]").textContent === "Transcript · Normal"`));
});

test("tool cards track lifecycle, elapsed time and separate stdout from stderr", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Live tools"); });
  await evaluate('q(".session").click()');
  await until('q("#breadcrumb").textContent === "Live tools"');
  await evaluate(`const original = window.fetch;
    window.fetch = (path, opts) => {
      if (path !== "/api/run") return original(path, opts);
      return new Response(new ReadableStream({ start(c) {
        window.emit = (type, data) => c.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
        window.finish = () => { emit("finished", { code: 0 }); c.close(); };
        emit("started", { id: "run-tools" });
        emit("turn_start", { turnId: "s:0", cause: "prompt" });
        emit("message", { turnId: "s:0", role: "user", content: "Run tools" });
        emit("message_start", { turnId: "s:0", responseId: "r1" });
      } }));
    };
    q("#prompt").value = "Run tools";
    q("#prompt").dispatchEvent(new Event("input")); void 0`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q(".pending-stage")');
  await evaluate(`const calls = [
      { id: "ok", name: "bash", args: { command: "npm test" } },
      { id: "fail", name: "bash", args: { command: "false" } },
      { id: "stop", name: "bash", args: { command: "sleep 1" } },
    ];
    emit("message", { turnId: "s:0", role: "assistant", responseId: "r1", content: "Running", toolCalls: calls })`);
  await until('document.querySelectorAll(".tool-status").length === 3');
  const state = id => evaluate(`(() => {
    const row = q('[data-call-id="${id}"]');
    const elapsed = row.querySelector(".tool-elapsed");
    const card = row.querySelector(".test-card");
    return {
      state: row.dataset.state, lifecycle: row.dataset.lifecycle, text: row.querySelector(".tool-state").textContent,
      elapsed: elapsed.textContent, ticking: "startedAt" in elapsed.dataset,
      streams: [...row.querySelectorAll(".tool-output [data-stream]")].map(node => [node.dataset.stream, node.textContent]),
      tests: row.querySelector(".test-summary").textContent,
      card: card?.dataset.result ?? null, cardTitle: card?.querySelector("strong")?.textContent ?? null,
      cardNumbers: card?.querySelector("span")?.textContent ?? null,
      cardDuration: card?.querySelector("small")?.textContent ?? null,
    };
  })()`);
  const pending = { state: "queued", lifecycle: "pending", text: "Queued", elapsed: "", ticking: false,
    streams: [], tests: "", card: null, cardTitle: null, cardNumbers: null, cardDuration: null };
  for (const id of ["ok", "fail", "stop"]) assert.deepEqual(await state(id), pending, id);
  await evaluate('emit("tool_start", { turnId: "s:0", id: "ok", name: "bash", args: { command: "npm test" } })');
  await until('q(\'[data-call-id="ok"]\').dataset.lifecycle === "running"');
  let ok = await state("ok");
  assert.equal(ok.state, "running");
  assert.equal(ok.ticking, true);
  assert.match(ok.elapsed, /^\d+ ms$/);
  await waitFor(async () => (await state("ok")).elapsed !== "0 ms", "running tool elapsed timer");
  assert.ok(await evaluate('q(\'[data-call-id="ok"] .tool-elapsed\').dataset.startedAt'));
  await evaluate(`emit("tool_end", { turnId: "s:0", id: "ok", tool: "bash", display: {
      title: "Bash", summary: "Ran tests", status: "completed", category: "command", command: "npm test",
      exitCode: 0, durationMs: 2500,
      stdout: "ℹ tests 1\\nℹ pass 1\\nℹ fail 0\\nℹ duration_ms 1200\\n",
      stderr: "warning: deprecation\\n",
    } })`);
  await until('q(\'[data-call-id="ok"]\').dataset.lifecycle === "success"');
  ok = await state("ok");
  assert.deepEqual(ok, {
    state: "completed", lifecycle: "success", text: "Completed · exit 0", elapsed: "2 s", ticking: false,
    streams: [["stdout", "ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ duration_ms 1200\n"], ["stderr", "warning: deprecation\n"]],
    tests: "1 passed · 0 failed", card: "passed", cardTitle: "Tests passed",
    cardNumbers: "1 passed · 0 failed", cardDuration: "1 s",
  });
  assert.ok(await evaluate(`!q('[data-call-id="ok"]').innerText.includes("warning: deprecation")`));
  await evaluate('emit("tool_start", { turnId: "s:0", id: "fail", name: "bash", args: { command: "false" } })');
  await until('q(\'[data-call-id="fail"]\').dataset.lifecycle === "running"');
  await evaluate('emit("tool_end", { turnId: "s:0", id: "fail", tool: "bash", result: { exitCode: 1, stdout: "partial out\\n", stderr: "boom\\n" } })');
  await until('q(\'[data-call-id="fail"]\').dataset.lifecycle === "error"');
  const fail = await state("fail");
  assert.equal(fail.state, "failed");
  assert.equal(fail.text, "Failed · exit 1");
  assert.equal(fail.ticking, false);
  assert.match(fail.elapsed, /^\d+ ms$|^\d+ s$/);
  assert.deepEqual(fail.streams, [["stdout", "partial out\n"], ["stderr", "boom\n"]]);
  assert.equal(fail.card, null);
  await evaluate('emit("tool_start", { turnId: "s:0", id: "stop", name: "bash", args: { command: "sleep 1" } })');
  await until('q(\'[data-call-id="stop"]\').dataset.lifecycle === "running"');
  await evaluate('emit("tool_end", { turnId: "s:0", id: "stop", tool: "bash", result: { exitCode: 130 } })');
  await until('q(\'[data-call-id="stop"]\').dataset.lifecycle === "cancelled"');
  const stop = await state("stop");
  assert.equal(stop.state, "stopped");
  assert.equal(stop.text, "Stopped · exit 130");
  await evaluate("finish()");
});

test("test summary cards recognize node:test, Vitest, Jest, pytest, cargo, Bun, Mocha and Playwright output", threadBrowser, async t => {
  const runners = [
    { id: "node", exitCode: 1, stdout: "ℹ tests 4\nℹ pass 2\nℹ fail 1\nℹ skipped 1\nℹ duration_ms 1234\n",
      result: "failed", title: "Tests failed", numbers: "2 passed · 1 failed · 1 skipped", duration: "1 s" },
    { id: "vitest", exitCode: 0, stdout: " Test Files  1 passed (1)\n      Tests  3 passed | 1 skipped (4)\n   Duration  1.50s (transform 10ms, setup 0ms)\n",
      result: "passed", title: "Tests passed", numbers: "3 passed · 0 failed · 1 skipped", duration: "1 s" },
    { id: "jest", exitCode: 1, stdout: "Tests:       1 failed, 2 passed, 1 skipped, 3 total\nTime:        0.75 s\n",
      result: "failed", title: "Tests failed", numbers: "2 passed · 1 failed · 1 skipped", duration: "750 ms" },
    { id: "pytest", exitCode: 1, stdout: "===== 2 failed, 5 passed, 1 skipped in 3.20s =====\n",
      result: "failed", title: "Tests failed", numbers: "5 passed · 2 failed · 1 skipped", duration: "3 s" },
    { id: "cargo", exitCode: 1, stdout: "test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.50s\n" +
      "test result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.25s\n",
      result: "failed", title: "Tests failed", numbers: "3 passed · 2 failed · 1 skipped", duration: "750 ms" },
    { id: "bun", exitCode: 1, stdout: " 4 pass\n 1 fail\n 2 skip\n",
      result: "failed", title: "Tests failed", numbers: "4 passed · 1 failed · 2 skipped", duration: null },
    { id: "mocha", exitCode: 1, stdout: "  4 passing (1.5s)\n  1 failing\n  2 pending\n",
      result: "failed", title: "Tests failed", numbers: "4 passed · 1 failed · 2 skipped", duration: "1 s" },
    { id: "playwright", exitCode: 1, stdout: "  6 passed (2.5m)\n  1 failed\n  1 skipped\n",
      result: "failed", title: "Tests failed", numbers: "6 passed · 1 failed · 1 skipped", duration: "2m 30s" },
  ];
  const { evaluate, until } = await threadPage(t, async create => {
    const session = await create("Test runners");
    await appendSessionEvent(session, { type: "user", role: "user", content: "Run all suites" });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "",
      tool_calls: runners.map(runner => ({ id: runner.id, name: "bash", args: { command: "run " + runner.id } })) });
    for (const runner of runners) {
      await appendSessionEvent(session, { type: "tool", role: "tool", tool_call_id: runner.id,
        content: JSON.stringify({ exitCode: runner.exitCode, stdout: runner.stdout }) });
    }
  });
  await evaluate('q(".session").click()');
  await until(`document.querySelectorAll(".test-card").length === ${runners.length}`);
  for (const runner of runners) {
    const card = await evaluate(`(() => {
      const row = q('[data-call-id="${runner.id}"]');
      const card = row.querySelector(".test-card");
      return { result: card.dataset.result, title: card.querySelector("strong").textContent,
        numbers: card.querySelector("span").textContent, duration: card.querySelector("small")?.textContent ?? null,
        summary: row.querySelector(".test-summary").textContent };
    })()`);
    assert.deepEqual(card, { result: runner.result, title: runner.title, numbers: runner.numbers,
      duration: runner.duration, summary: runner.numbers }, runner.id);
  }
});

test("turn summaries expand to tool activity and turn diffs review with Keep, Undo and Open in Diffs", threadBrowser, async t => {
  let sessionId;
  const { evaluate, until } = await threadPage(t, async create => {
    const session = await create("Reviewed turn");
    sessionId = session.id;
    const stamp = n => `2026-01-03T12:00:0${n}.000Z`;
    await appendSessionEvent(session, { type: "user", role: "user", content: "Update app", timestamp: stamp(0) });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "", timestamp: stamp(1),
      reasoning: "Check the change.", tool_calls: [
        { id: "edit", name: "editFile", args: { path: "src/app.js" } },
        { id: "cmd", name: "bash", args: { command: "npm test" } },
      ] });
    await appendSessionEvent(session, { type: "tool", role: "tool", content: "Done", tool_call_id: "edit", timestamp: stamp(2),
      changes: { version: 1, tool: "editFile", toolCallId: "edit", omittedFiles: 0, files: [
        { path: "src/app.js", status: "modified", patch: "--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n",
          additions: 1, deletions: 1, binary: false, omitted: null, truncated: false, redacted: false }] } });
    await appendSessionEvent(session, { type: "tool", role: "tool", tool_call_id: "cmd", timestamp: stamp(3),
      content: JSON.stringify({ exitCode: 0, stdout: "ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ duration_ms 1200\n" }) });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "Updated.", timestamp: "2026-01-03T12:00:05.500Z" });
  });
  const checkpointId = "cp-turn01-111111111111";
  const checkpoint = {
    id: checkpointId, sessionId, turnId: `${sessionId}:0`, eventIndex: 0,
    createdAt: "2026-01-03T12:00:06.000Z",
    files: [
      { path: "src/app.js", status: "modified", additions: 1, deletions: 1, restorable: true },
      { path: "assets/big.bin", status: "added", additions: 0, deletions: 0, binary: true, restorable: false, reason: "too_large" },
    ],
    totals: { files: 2, additions: 1, deletions: 1 },
  };
  const detail = { checkpoint, files: [
    { ...checkpoint.files[0], diff: "--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n" },
    { ...checkpoint.files[1], diff: "[no diff: binary file]\n", omitted: "binary" },
  ] };
  await evaluate(`(() => {
    const original = window.fetch;
    window.cpRequests = [];
    window.fetch = async (input, opts = {}) => {
      const url = typeof input === "string" ? input : input.url;
      const method = (opts.method || "GET").toUpperCase();
      if (url === "/api/sessions/${sessionId}/checkpoints" && method === "GET") {
        window.cpRequests.push(["list"]);
        return Response.json({ checkpoints: ${JSON.stringify([checkpoint])} });
      }
      const detailMatch = url.match(/^\\/api\\/checkpoints\\/([^/]+)$/);
      if (detailMatch && method === "GET") {
        window.cpRequests.push(["detail", decodeURIComponent(detailMatch[1])]);
        return Response.json(${JSON.stringify(detail)});
      }
      const restoreMatch = url.match(/^\\/api\\/checkpoints\\/([^/]+)\\/restore$/);
      if (restoreMatch && method === "POST") {
        const body = JSON.parse(opts.body);
        window.cpRequests.push(["restore", decodeURIComponent(restoreMatch[1]), body]);
        return Response.json({ restored: body.paths ?? [], skipped: [] });
      }
      return original(input, opts);
    };
  })()`);
  await evaluate('q(".session").click()');
  await until('q(".turn-summary") && q(\'.review-file[data-path="src/app.js"] .undo-change:not(:disabled)\')');
  assert.equal(await evaluate('q(".turn-summary > summary > span").textContent'),
    "1 command · 2 files changed +1 −1 · 5 s");
  assert.equal(await evaluate('q(".turn-summary").open'), false);
  await evaluate('q(".turn-summary > summary").click()');
  await until('q(".turn-summary").open && document.querySelectorAll(".turn-activity button").length === 2');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".turn-activity button")].map(button => [button.textContent, button.dataset.lifecycle])`),
    [["Edited src/app.js · 1 file · Completed", "success"], ["Ran npm test · Completed · exit 0", "success"]]);
  await evaluate('document.querySelectorAll(".turn-activity button")[1].click()');
  assert.ok(await evaluate(`q('[data-call-id="cmd"]').open && q(".tool-group").open &&
    document.activeElement === q('[data-call-id="cmd"] > summary')`));
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".turn-changes .review-file")].map(node => node.dataset.path)'),
    ["src/app.js", "assets/big.bin"]);
  const actions = await evaluate(`(() => {
    const file = q('.review-file[data-path="src/app.js"]');
    const binary = q('.review-file[data-path="assets/big.bin"]');
    return {
      keep: file.querySelector(".keep-change").textContent,
      keepPressed: file.querySelector(".keep-change").getAttribute("aria-pressed"),
      undoDisabled: file.querySelector(".undo-change").disabled,
      openDiff: Boolean(file.querySelector(".open-turn-diff")),
      binaryUndo: binary.querySelector(".undo-change").disabled,
      binaryUndoTitle: binary.querySelector(".undo-change").title,
      binaryNote: binary.querySelector(".review-actions small")?.textContent ?? "",
      binaryStatus: binary.querySelector("summary small")?.textContent ?? "",
    };
  })()`);
  assert.deepEqual(actions, {
    keep: "Keep", keepPressed: "false", undoDisabled: false, openDiff: true,
    binaryUndo: true, binaryUndoTitle: "Cannot undo · too large to save",
    binaryNote: "Cannot undo · too large to save", binaryStatus: "added",
  });
  await evaluate('q(\'.review-file[data-path="src/app.js"] .keep-change\').click()');
  assert.deepEqual(await evaluate(`(() => {
    const file = q('.review-file[data-path="src/app.js"]');
    const keep = file.querySelector(".keep-change");
    return [keep.textContent, keep.getAttribute("aria-pressed"), file.querySelector(".review-state").textContent,
      file.querySelector("summary").classList.contains("kept")];
  })()`), ["Kept", "true", "Kept", true]);
  await evaluate('q(\'.review-file[data-path="src/app.js"] .keep-change\').click()');
  assert.deepEqual(await evaluate(`(() => {
    const file = q('.review-file[data-path="src/app.js"]');
    const keep = file.querySelector(".keep-change");
    return [keep.textContent, keep.getAttribute("aria-pressed"), file.querySelector(".review-state").textContent,
      file.querySelector("summary").classList.contains("kept")];
  })()`), ["Keep", "false", "", false]);
  await evaluate('q(\'.review-file[data-path="src/app.js"] > summary\').click()');
  await until('q(\'.review-file[data-path="src/app.js"] .turn-patch .wb-patch\')');
  const patch = await evaluate('q(\'.review-file[data-path="src/app.js"] .turn-patch .wb-patch\').textContent');
  assert.match(patch, /-old/);
  assert.match(patch, /\+new/);
  assert.ok(await evaluate('cpRequests.some(request => request[0] === "detail" && request[1] === "cp-turn01-111111111111")'));
  await evaluate('q(\'.review-file[data-path="src/app.js"] .open-turn-diff\').click()');
  await until('!q("#workbench").hidden && !q("#panel-diffs").hidden && q("#panel-diffs .wb-patch")?.textContent.includes("+new")');
  assert.match(await evaluate('q("#panel-diffs .wb-path").textContent'), /^Turn diff · src\/app\.js/);
  await evaluate('q("#workbench-close").click()');
  await until('q("#workbench").hidden');
  await evaluate('q(\'.review-file[data-path="src/app.js"] .undo-change\').click()');
  await until('q("#dialog").open');
  assert.equal(await evaluate('q("#dialog-title").textContent'), "Restore files from before this turn?");
  assert.equal(await evaluate('q("#confirm").textContent'), "Restore file");
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".restore-paths li")].map(item => [item.firstChild.textContent, item.querySelector("small").textContent])'),
    [["src/app.js", "Will be reverted"]]);
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open && q(\'.review-file[data-path="src/app.js"] .undo-change\').textContent === "Undone"');
  assert.deepEqual(await evaluate(`(() => {
    const file = q('.review-file[data-path="src/app.js"]');
    const feedback = q(".turn-summary .review-feedback");
    return {
      undoDisabled: file.querySelector(".undo-change").disabled,
      undoTitle: file.querySelector(".undo-change").title,
      keepDisabled: file.querySelector(".keep-change").disabled,
      state: file.querySelector(".review-state").textContent,
      undone: file.querySelector("summary").classList.contains("undone"),
      feedback: feedback.textContent,
      severity: feedback.dataset.severity,
      restore: cpRequests.filter(request => request[0] === "restore").at(-1)[2],
    };
  })()`), {
    undoDisabled: true, undoTitle: "This file is back to how it was before the turn", keepDisabled: true,
    state: "Undone", undone: true, feedback: "Restored src/app.js", severity: "success",
    restore: { paths: ["src/app.js"], confirm: true },
  });
});

test("checkpoint history lists turns, selects files, shows nested diffs and reports skipped restore reasons", threadBrowser, async t => {
  let sessionId;
  const { evaluate, until } = await threadPage(t, async create => {
    const session = await create("Checkpoint history");
    sessionId = session.id;
    const stamp = n => `2026-01-04T12:00:0${n}.000Z`;
    await appendSessionEvent(session, { type: "user", role: "user", content: "First edit", timestamp: stamp(0) });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "", timestamp: stamp(1),
      tool_calls: [{ id: "e1", name: "editFile", args: { path: "a.txt" } }] });
    await appendSessionEvent(session, { type: "tool", role: "tool", content: "Done", tool_call_id: "e1", timestamp: stamp(2),
      changes: { version: 1, tool: "editFile", toolCallId: "e1", omittedFiles: 0, files: [
        { path: "a.txt", status: "modified", patch: "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+A\n",
          additions: 1, deletions: 1, binary: false, omitted: null, truncated: false, redacted: false }] } });
    await appendSessionEvent(session, { type: "user", role: "user", content: "Second edit", timestamp: stamp(3) });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "", timestamp: stamp(4),
      tool_calls: [{ id: "e2", name: "editFile", args: { path: "b.txt" } }] });
    await appendSessionEvent(session, { type: "tool", role: "tool", content: "Done", tool_call_id: "e2", timestamp: stamp(5),
      changes: { version: 1, tool: "editFile", toolCallId: "e2", omittedFiles: 0, files: [
        { path: "b.txt", status: "modified", patch: "--- a/b.txt\n+++ b/b.txt\n@@ -1 +1,2 @@\n-old\n+new one\n+new two\n",
          additions: 2, deletions: 1, binary: false, omitted: null, truncated: false, redacted: false }] } });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "All set.", timestamp: stamp(6) });
  });
  const firstId = "cp-first1-aaaaaaaaaaaa";
  const secondId = "cp-second-bbbbbbbbbbbb";
  const first = {
    id: firstId, sessionId, turnId: `${sessionId}:0`, eventIndex: 0, createdAt: "2026-01-04T12:00:02.000Z", superseded: true,
    files: [{ path: "a.txt", status: "modified", additions: 1, deletions: 1, restorable: true }],
    totals: { files: 1, additions: 1, deletions: 1 },
  };
  const second = {
    id: secondId, sessionId, turnId: `${sessionId}:3`, eventIndex: 3, createdAt: "2026-01-04T12:00:06.000Z",
    files: [
      { path: "b.txt", status: "modified", additions: 2, deletions: 1, restorable: true },
      { path: "c.txt", status: "added", additions: 1, deletions: 0, restorable: true },
      { path: "big.bin", status: "added", additions: 0, deletions: 0, binary: true, restorable: false, reason: "too_large" },
    ],
    totals: { files: 3, additions: 3, deletions: 1 },
  };
  const details = {
    [firstId]: { checkpoint: first, files: [
      { ...first.files[0], diff: "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+A\n" },
    ] },
    [secondId]: { checkpoint: second, files: [
      { ...second.files[0], diff: "--- a/b.txt\n+++ b/b.txt\n@@ -1 +1,2 @@\n-old\n+new one\n+new two\n" },
      { ...second.files[1], diff: "--- /dev/null\n+++ b/c.txt\n@@ -0,0 +1 @@\n+created\n" },
      { ...second.files[2], diff: "[no diff: binary file]\n", omitted: "binary" },
    ] },
  };
  await evaluate(`(() => {
    const original = window.fetch;
    window.cpRequests = [];
    window.cpRestoreQueue = [
      { status: 200, body: { restored: ["b.txt"], skipped: [{ path: "c.txt", reason: "changed_since" }] } },
    ];
    window.fetch = async (input, opts = {}) => {
      const url = typeof input === "string" ? input : input.url;
      const method = (opts.method || "GET").toUpperCase();
      if (url === "/api/sessions/${sessionId}/checkpoints" && method === "GET") {
        window.cpRequests.push(["list"]);
        return Response.json({ checkpoints: ${JSON.stringify([first, second])} });
      }
      const detailMatch = url.match(/^\\/api\\/checkpoints\\/([^/]+)$/);
      if (detailMatch && method === "GET") {
        const id = decodeURIComponent(detailMatch[1]);
        window.cpRequests.push(["detail", id]);
        return Response.json(${JSON.stringify(details)}[id]);
      }
      const restoreMatch = url.match(/^\\/api\\/checkpoints\\/([^/]+)\\/restore$/);
      if (restoreMatch && method === "POST") {
        const body = JSON.parse(opts.body);
        window.cpRequests.push(["restore", decodeURIComponent(restoreMatch[1]), body]);
        const next = window.cpRestoreQueue.shift() ?? { status: 200, body: { restored: body.paths ?? [], skipped: [] } };
        return Response.json(next.body, { status: next.status });
      }
      return original(input, opts);
    };
  })()`);
  await evaluate('q(".session").click()');
  await until('!q("#activity-toggle").hidden && document.querySelectorAll("#checkpoint-history .checkpoint").length === 2');
  await evaluate('q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-details").click()');
  await until('!q("#activity-panel").hidden && !q("#checkpoint-history").hidden');
  await evaluate('q("#checkpoint-history > summary").click()');
  await until('q("#checkpoint-history").open');
  assert.equal(await evaluate('q("#checkpoint-history > summary small").textContent'), "2");
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#checkpoint-history .checkpoint")].map(node => node.dataset.checkpointId)'),
    [secondId, firstId]);
  const headings = await evaluate(`[...document.querySelectorAll("#checkpoint-history .checkpoint")].map(node => ({
    title: node.querySelector("summary strong").textContent,
    meta: node.querySelector("summary small").textContent,
  }))`);
  assert.equal(headings[0].title, "Second edit");
  assert.match(headings[0].meta, /3 files changed \+3 −1/);
  assert.match(headings[1].meta, /Message edited since/);
  await evaluate(`q('.checkpoint[data-checkpoint-id="${secondId}"] > summary').click()`);
  await until(`document.querySelectorAll('.checkpoint[data-checkpoint-id="${secondId}"] .checkpoint-file').length === 3`);
  assert.deepEqual(await evaluate(`[...q('.checkpoint[data-checkpoint-id="${secondId}"]').querySelectorAll(".checkpoint-file")].map(row => ({
    path: row.querySelector(".review-file").dataset.path,
    disabled: row.querySelector("input").disabled,
    title: row.querySelector("input").title,
    state: row.querySelector(".review-state")?.textContent ?? "",
  }))`), [
    { path: "b.txt", disabled: false, title: "", state: "" },
    { path: "c.txt", disabled: false, title: "", state: "" },
    { path: "big.bin", disabled: true, title: "Cannot restore · too large to save", state: "Cannot restore · too large to save" },
  ]);
  await evaluate(`q('.checkpoint[data-checkpoint-id="${secondId}"] .review-file[data-path="b.txt"] > summary').click()`);
  await until(`q('.checkpoint[data-checkpoint-id="${secondId}"] .review-file[data-path="b.txt"] .turn-patch .wb-patch')`);
  assert.match(await evaluate(`q('.checkpoint[data-checkpoint-id="${secondId}"] .review-file[data-path="b.txt"] .turn-patch .wb-patch').textContent`),
    /-old[\s\S]*\+new one/);
  assert.ok(await evaluate('cpRequests.some(request => request[0] === "detail" && request[1] === "cp-second-bbbbbbbbbbbb")'));
  assert.equal(await evaluate(`q('.checkpoint[data-checkpoint-id="${secondId}"] .restore-selected').disabled`), true);
  await evaluate(`q('.checkpoint[data-checkpoint-id="${secondId}"] .select-all').click()`);
  assert.deepEqual(await evaluate(`(() => {
    const item = q('.checkpoint[data-checkpoint-id="${secondId}"]');
    return {
      boxes: [...item.querySelectorAll(".checkpoint-file input")].map(box => box.checked),
      submit: item.querySelector(".restore-selected").textContent,
      submitDisabled: item.querySelector(".restore-selected").disabled,
      all: item.querySelector(".select-all").textContent,
    };
  })()`), { boxes: [true, true, false], submit: "Restore selected (2)", submitDisabled: false, all: "Clear selection" });
  await evaluate(`q('.checkpoint[data-checkpoint-id="${secondId}"] input[aria-label="Restore c.txt"]').click()`);
  await until(`q('.checkpoint[data-checkpoint-id="${secondId}"] .restore-selected').textContent === "Restore selected (1)"`);
  await evaluate(`q('.checkpoint[data-checkpoint-id="${secondId}"] input[aria-label="Restore c.txt"]').click()`);
  await until(`q('.checkpoint[data-checkpoint-id="${secondId}"] .restore-selected').textContent === "Restore selected (2)"`);
  await evaluate(`q('.checkpoint[data-checkpoint-id="${secondId}"] .restore-selected').click()`);
  await until('q("#dialog").open');
  assert.equal(await evaluate('q("#dialog-title").textContent'), "Restore files from before this turn?");
  assert.equal(await evaluate('q("#confirm").textContent'), "Restore 2 files");
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".restore-paths li")].map(item => [item.firstChild.textContent, item.querySelector("small").textContent])'),
    [["b.txt", "Will be reverted"], ["c.txt", "Will be deleted"]]);
  await evaluate('q("#confirm").click()');
  await until(`!q("#dialog").open && q('.checkpoint[data-checkpoint-id="${secondId}"] .review-feedback')?.textContent.includes("Skipped c.txt")`);
  assert.deepEqual(await evaluate(`(() => {
    const item = q('.checkpoint[data-checkpoint-id="${secondId}"]');
    const feedback = item.querySelector(".review-feedback");
    const restored = item.querySelector('.review-file[data-path="b.txt"] > summary .review-state');
    return {
      feedback: feedback.textContent,
      severity: feedback.dataset.severity,
      restoredState: restored?.textContent ?? "",
      restore: cpRequests.filter(request => request[0] === "restore").at(-1)[2],
      toast: [...document.querySelectorAll("#toasts .toast")].some(node => node.textContent.includes("Skipped c.txt (changed since this turn)")),
    };
  })()`), {
    feedback: "Restored b.txt · Skipped c.txt (changed since this turn)", severity: "warning",
    restoredState: "Restored", restore: { paths: ["b.txt", "c.txt"], confirm: true }, toast: true,
  });
  assert.equal(await evaluate(`q('.checkpoint[data-checkpoint-id="${secondId}"] .review-file[data-path="c.txt"] > summary .review-state')`), null);
});

test("checkpoint history and review surfaces recover from 404 and 500 responses and report 409 conflicts", threadBrowser, async t => {
  let errorId, missingId;
  const { evaluate, until } = await threadPage(t, async create => {
    const errorSession = await create("Error chat");
    errorId = errorSession.id;
    await appendSessionEvent(errorSession, { type: "user", role: "user", content: "Change app" });
    await appendSessionEvent(errorSession, { type: "assistant", role: "assistant", content: "",
      tool_calls: [{ id: "edit", name: "editFile", args: { path: "src/app.js" } }] });
    await appendSessionEvent(errorSession, { type: "tool", role: "tool", content: "Done", tool_call_id: "edit",
      changes: { version: 1, tool: "editFile", toolCallId: "edit", omittedFiles: 0, files: [
        { path: "src/app.js", status: "modified", patch: "--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n",
          additions: 1, deletions: 1, binary: false, omitted: null, truncated: false, redacted: false }] } });
    await appendSessionEvent(errorSession, { type: "assistant", role: "assistant", content: "Changed." });
    const missingSession = await create("Missing chat");
    missingId = missingSession.id;
    await appendSessionEvent(missingSession, { type: "user", role: "user", content: "Gone checkpoint" });
    await appendSessionEvent(missingSession, { type: "assistant", role: "assistant", content: "",
      tool_calls: [{ id: "edit", name: "editFile", args: { path: "missing.txt" } }] });
    await appendSessionEvent(missingSession, { type: "tool", role: "tool", content: "Done", tool_call_id: "edit",
      changes: { version: 1, tool: "editFile", toolCallId: "edit", omittedFiles: 0, files: [
        { path: "missing.txt", status: "modified", patch: "--- a/missing.txt\n+++ b/missing.txt\n@@ -1 +1 @@\n-a\n+b\n",
          additions: 1, deletions: 1, binary: false, omitted: null, truncated: false, redacted: false }] } });
    await appendSessionEvent(missingSession, { type: "assistant", role: "assistant", content: "Done." });
  });
  const checkpointId = "cp-error1-cccccccccccc";
  const checkpoint = {
    id: checkpointId, sessionId: errorId, turnId: `${errorId}:0`, eventIndex: 0,
    createdAt: "2026-01-05T12:00:00.000Z",
    files: [{ path: "src/app.js", status: "modified", additions: 1, deletions: 1, restorable: true }],
    totals: { files: 1, additions: 1, deletions: 1 },
  };
  const detail = { checkpoint, files: [
    { ...checkpoint.files[0], diff: "--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n" },
  ] };
  await evaluate(`(() => {
    const original = window.fetch;
    window.cpMock = {
      listStatus: { ${JSON.stringify(errorId)}: 500, ${JSON.stringify(missingId)}: 404 },
      detailStatus: 404,
      restoreQueue: [],
      requests: [],
    };
    window.fetch = async (input, opts = {}) => {
      const url = typeof input === "string" ? input : input.url;
      const method = (opts.method || "GET").toUpperCase();
      const listMatch = url.match(/^\\/api\\/sessions\\/([^/]+)\\/checkpoints$/);
      if (listMatch && method === "GET") {
        const sessionId = decodeURIComponent(listMatch[1]);
        cpMock.requests.push(["list", sessionId]);
        const status = cpMock.listStatus[sessionId] ?? 200;
        if (status === 404) return Response.json({ code: "not_found", error: "Chat not found" }, { status });
        if (status !== 200) return Response.json({ code: "internal_error", error: "Checkpoint store unreadable" }, { status });
        return Response.json({ checkpoints: sessionId === ${JSON.stringify(errorId)} ? ${JSON.stringify([checkpoint])} : [] });
      }
      const detailMatch = url.match(/^\\/api\\/checkpoints\\/([^/]+)$/);
      if (detailMatch && method === "GET") {
        const id = decodeURIComponent(detailMatch[1]);
        cpMock.requests.push(["detail", id]);
        if (cpMock.detailStatus !== 200) {
          return Response.json({ code: "checkpoint_not_found", error: "This checkpoint does not exist or has expired." },
            { status: cpMock.detailStatus });
        }
        return Response.json(${JSON.stringify(detail)});
      }
      const restoreMatch = url.match(/^\\/api\\/checkpoints\\/([^/]+)\\/restore$/);
      if (restoreMatch && method === "POST") {
        const body = JSON.parse(opts.body);
        cpMock.requests.push(["restore", decodeURIComponent(restoreMatch[1]), body]);
        const next = cpMock.restoreQueue.shift() ?? { status: 200, body: { restored: body.paths ?? [], skipped: [] } };
        return Response.json(next.body, { status: next.status });
      }
      return original(input, opts);
    };
  })()`);
  await evaluate(`[...document.querySelectorAll("button.session")].find(button => button.querySelector("span")?.textContent === "Error chat").click()`);
  await until('!q("#checkpoint-history").hidden && q("#checkpoint-history").textContent.includes("Checkpoint history unavailable")');
  await evaluate('q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-details").click()');
  await until('!q("#activity-panel").hidden');
  assert.ok(await evaluate(`q("#checkpoint-history").textContent.includes("Checkpoint history unavailable") &&
    [...q("#checkpoint-history").querySelectorAll("button")].some(button => button.textContent === "Retry")`));
  await evaluate(`cpMock.listStatus[${JSON.stringify(errorId)}] = 200`);
  await evaluate(`[...q("#checkpoint-history").querySelectorAll("button")].find(button => button.textContent === "Retry").click()`);
  await until(`q('.checkpoint[data-checkpoint-id="${checkpointId}"]') &&
    !q('.review-file[data-path="src/app.js"] .undo-change').disabled`);
  assert.deepEqual(await evaluate('cpMock.requests.filter(request => request[0] === "list").map(request => request[1])'),
    [errorId, errorId]);
  await evaluate('q("#workbench-close").click()');
  await until('q("#workbench").hidden');
  await evaluate('q(".turn-summary > summary").click()');
  await until('q(".turn-summary").open && q(\'.review-file[data-path="src/app.js"]\')');
  await evaluate('q(\'.review-file[data-path="src/app.js"] > summary\').click()');
  await until('q(\'.review-file[data-path="src/app.js"] .turn-patch .danger\')');
  assert.equal(await evaluate('q(\'.review-file[data-path="src/app.js"] .turn-patch .danger\').textContent'),
    "This checkpoint does not exist or has expired.");
  assert.equal(await evaluate('q(\'.review-file[data-path="src/app.js"] .turn-patch .wb-action\').textContent'), "Retry");
  await evaluate('cpMock.detailStatus = 200');
  await evaluate('q(\'.review-file[data-path="src/app.js"] .turn-patch .wb-action\').click()');
  await until('q(\'.review-file[data-path="src/app.js"] .turn-patch .wb-patch\')');
  const patch = await evaluate('q(\'.review-file[data-path="src/app.js"] .turn-patch .wb-patch\').textContent');
  assert.match(patch, /-old/);
  assert.match(patch, /\+new/);
  await evaluate(`cpMock.restoreQueue.push({ status: 409, body: {
    code: "restore_conflict",
    error: "No file could be restored: the files changed since this turn or have no snapshot.",
    details: { skipped: [{ path: "src/app.js", reason: "changed_since" }] },
  } })`);
  await evaluate('q(\'.review-file[data-path="src/app.js"] .undo-change\').click()');
  await until('q("#dialog").open');
  await evaluate('q("#confirm").click()');
  await until('q("#dialog").open && !q("#dialog-error").hidden');
  assert.equal(await evaluate('q("#dialog-error").textContent'),
    "Nothing restored · Skipped src/app.js (changed since this turn)");
  assert.equal(await evaluate('q("#confirm").disabled'), false);
  assert.equal(await evaluate('q("#cancel").disabled'), false);
  await evaluate('q("#cancel").click()');
  await until('!q("#dialog").open');
  assert.deepEqual(await evaluate(`(() => {
    const feedback = q(".turn-summary .review-feedback");
    const undo = q('.review-file[data-path="src/app.js"] .undo-change');
    return { feedback: feedback.textContent, severity: feedback.dataset.severity,
      undo: undo.textContent, disabled: undo.disabled };
  })()`), {
    feedback: "Nothing restored · Skipped src/app.js (changed since this turn)", severity: "warning", undo: "Undo", disabled: false,
  });
  await evaluate(`cpMock.restoreQueue.push({ status: 500, body: {
    code: "audit_failed",
    error: "The files were restored, but the conversation could not record it.",
    details: { restored: ["src/app.js"], skipped: [] },
  } })`);
  await evaluate('q(\'.review-file[data-path="src/app.js"] .undo-change\').click()');
  await until('q("#dialog").open');
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open');
  await until('q(".turn-summary .review-feedback").textContent.includes("could not record it")');
  assert.deepEqual(await evaluate(`(() => {
    const feedback = q(".turn-summary .review-feedback");
    const undo = q('.review-file[data-path="src/app.js"] .undo-change');
    return {
      feedback: feedback.textContent, severity: feedback.dataset.severity,
      undo: undo.textContent, disabled: undo.disabled,
      toast: [...document.querySelectorAll("#toasts .toast")].some(node => node.textContent.includes("could not record it")),
    };
  })()`), {
    feedback: "Restored src/app.js · The files were restored, but the conversation could not record it.",
    severity: "warning", undo: "Undone", disabled: true, toast: true,
  });
  await evaluate(`[...document.querySelectorAll("button.session")].find(button => button.querySelector("span")?.textContent === "Missing chat").click()`);
  await until(`cpMock.requests.some(request => request[0] === "list" && request[1] === ${JSON.stringify(missingId)}) &&
    q("#breadcrumb").textContent === "Missing chat"`);
  await delay(120);
  assert.equal(await evaluate('q("#checkpoint-history").hidden'), true);
  assert.equal(await evaluate('q("#activity-panel").textContent.includes("Checkpoint history unavailable")'), false);
  assert.deepEqual(await evaluate(`(() => {
    const undo = q('.turn-summary .review-file[data-path="missing.txt"] .undo-change');
    return { disabled: undo.disabled, title: undo.title };
  })()`), { disabled: true, title: "No checkpoint for this file" });
});

test("new transcript review and checkpoint surfaces fit narrow 320, 390 and 700 layouts", threadBrowser, async t => {
  const longPath = "deeply/nested/source/directory/with-a-long-component-name/FileNameThatIsLongEnough.ts";
  let sessionId;
  const { evaluate, until, send } = await threadPage(t, async create => {
    const session = await create("Narrow review");
    sessionId = session.id;
    const stamp = n => `2026-01-06T12:00:0${n}.000Z`;
    await appendSessionEvent(session, { type: "user", role: "user", content: "Review layout", timestamp: stamp(0) });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "Checking", timestamp: stamp(1),
      reasoning: "Short reason.", tool_calls: [
        { id: "cmd", name: "bash", args: { command: "npm test -- --configuration=very-long-command-line-option-value-for-wrapping" } },
        { id: "edit", name: "editFile", args: { path: longPath } },
      ] });
    await appendSessionEvent(session, { type: "tool", role: "tool", tool_call_id: "cmd", timestamp: stamp(2),
      content: JSON.stringify({ exitCode: 0, stdout: "ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ skipped 1\nℹ duration_ms 1200\n" }) });
    await appendSessionEvent(session, { type: "tool", role: "tool", content: "Done", tool_call_id: "edit", timestamp: stamp(3),
      changes: { version: 1, tool: "editFile", toolCallId: "edit", omittedFiles: 0, files: [
        { path: longPath, status: "modified", patch: "--- a/long\n+++ b/long\n@@ -1 +1 @@\n-old-value\n+new-value\n",
          additions: 1, deletions: 1, binary: false, omitted: null, truncated: false, redacted: false }] } });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "All done.", timestamp: stamp(4) });
  });
  const checkpointId = "cp-layout-dddddddddddd";
  const checkpoint = {
    id: checkpointId, sessionId, turnId: `${sessionId}:0`, eventIndex: 0,
    createdAt: "2026-01-06T12:00:05.000Z",
    files: [
      { path: longPath, status: "modified", additions: 1, deletions: 1, restorable: true },
      { path: "other/file with spaces.txt", status: "added", additions: 1, deletions: 0, restorable: true },
    ],
    totals: { files: 2, additions: 2, deletions: 1 },
  };
  const detail = { checkpoint, files: checkpoint.files.map((file, index) => ({
    ...file, diff: index === 0
      ? "--- a/long\n+++ b/long\n@@ -1 +1 @@\n-old-value\n+new-value\n"
      : "--- /dev/null\n+++ b/spaces\n@@ -0,0 +1 @@\n+spaced\n",
  })) };
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = async (input, opts = {}) => {
      const url = typeof input === "string" ? input : input.url;
      const method = (opts.method || "GET").toUpperCase();
      if (url === "/api/sessions/${sessionId}/checkpoints" && method === "GET") {
        return Response.json({ checkpoints: ${JSON.stringify([checkpoint])} });
      }
      const detailMatch = url.match(/^\\/api\\/checkpoints\\/([^/]+)$/);
      if (detailMatch && method === "GET") return Response.json(${JSON.stringify(detail)});
      return original(input, opts);
    };
  })()`);
  await evaluate('q(".session").click()');
  await until('q(".turn-summary") && !q("#activity-toggle").hidden');
  await evaluate('q(".turn-summary > summary").click()');
  await until('q(".turn-summary").open && q(".turn-changes .review-file")');
  await evaluate('q(".turn-changes .review-file > summary").click()');
  await until('q(".turn-changes .review-file .turn-patch .wb-patch")');
  await evaluate('q("#transcript-detail").click()');
  await until('q("#transcript-detail strong").textContent === "Thinking"');
  await evaluate('q("#transcript-detail").click()');
  await until('q("#transcript-detail strong").textContent === "Verbose" && q(".tool-status[open]") && q(".test-card")');
  await evaluate('q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-details").click()');
  await until('!q("#activity-panel").hidden && !q("#checkpoint-history").hidden');
  await evaluate('q("#checkpoint-history > summary").click()');
  await until(`q("#checkpoint-history .checkpoint")`);
  await evaluate(`q('.checkpoint[data-checkpoint-id="${checkpointId}"] > summary').click()`);
  await until(`document.querySelectorAll('.checkpoint[data-checkpoint-id="${checkpointId}"] .checkpoint-file').length === 2`);
  await evaluate(`[...document.querySelectorAll('.checkpoint[data-checkpoint-id="${checkpointId}"] .checkpoint-file .review-file')]
    .find(node => node.dataset.path === ${JSON.stringify(longPath)}).querySelector("summary").click()`);
  await until(`[...document.querySelectorAll('.checkpoint[data-checkpoint-id="${checkpointId}"] .checkpoint-file .review-file')]
    .find(node => node.dataset.path === ${JSON.stringify(longPath)}).querySelector(".turn-patch .wb-patch")`);
  await evaluate('q("#workbench-close").click()');
  await until('q("#workbench").hidden');
  for (const width of [700, 390, 320]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 780, deviceScaleFactor: 1, mobile: false });
    await until(`innerWidth === ${width}`);
    await delay(60);
    const chat = await evaluate(`(() => {
      const visible = node => node.getClientRects().length > 0;
      const inView = node => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.left >= -1 && rect.right <= innerWidth + 1; };
      const selectors = [".chat-turn", ".turn-summary", ".turn-summary > summary", ".turn-summary .review-file",
        ".turn-summary .review-actions", ".review-actions .wb-action", ".tool-status", ".tool-status > summary",
        ".tool-status .tool-output", ".test-card"];
      const nodes = selectors.flatMap(selector => [...document.querySelectorAll(selector)]).filter(visible);
      return {
        docOverflow: document.documentElement.scrollWidth - innerWidth,
        scrollOverflow: q("#scroll").scrollWidth - q("#scroll").clientWidth,
        bad: nodes.filter(node => !inView(node)).map(node => (node.className || node.tagName) + ":" + Math.round(node.getBoundingClientRect().right)),
        testSummaryOrder: getComputedStyle(q(".tool-status > summary .test-summary")).order,
        testCardWidth: q(".test-card").getBoundingClientRect().width,
        overflowing: [...document.querySelectorAll(".turn-summary, .turn-summary .review-file, .tool-status, .test-card")]
          .filter(node => node.getClientRects().length && node.scrollWidth > node.clientWidth + 1)
          .map(node => [node.className, node.scrollWidth - node.clientWidth]),
      };
    })()`);
    assert.ok(chat.docOverflow <= 1, `document overflow at ${width}: ${chat.docOverflow}`);
    assert.ok(chat.scrollOverflow <= 1, `chat scroll overflow at ${width}: ${chat.scrollOverflow}`);
    assert.deepEqual(chat.bad, [], `chat elements outside viewport at ${width}`);
    assert.deepEqual(chat.overflowing, [], `new chat surfaces overflow at ${width}`);
    assert.ok(chat.testCardWidth > 0);
    if (width <= 390) assert.equal(chat.testSummaryOrder, "1", `test summary wraps at ${width}`);
    await evaluate('q("#activity-toggle").click()');
    await until('!q("#workbench").hidden');
    if (await evaluate('q("#activity-panel").hidden')) await evaluate('q("#tab-details").click()');
    await until('!q("#activity-panel").hidden');
    await delay(60);
    const details = await evaluate(`(() => {
      const panel = q("#activity-panel");
      const bounds = panel.getBoundingClientRect();
      const visible = node => node.getClientRects().length > 0;
      const inPanel = node => { const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1; };
      const selectors = [".panel-section", ".checkpoint-list", ".checkpoint", ".checkpoint-file",
        ".checkpoint-list .review-file", ".checkpoint-actions", ".checkpoint-actions .wb-action",
        ".checkpoint-list .review-actions", ".checkpoint-list .review-actions .wb-action"];
      const nodes = selectors.flatMap(selector => [...panel.querySelectorAll(selector)]).filter(visible);
      return {
        panelOverflow: panel.scrollWidth - panel.clientWidth,
        workbenchOverflow: q("#workbench").scrollWidth - q("#workbench").clientWidth,
        docOverflow: document.documentElement.scrollWidth - innerWidth,
        bad: nodes.filter(node => !inPanel(node)).map(node => (node.className || node.tagName) + ":" + Math.round(node.getBoundingClientRect().right)),
        minActionHeight: Math.min(...[...panel.querySelectorAll(".review-actions .wb-action, .checkpoint-actions .wb-action")]
          .map(node => node.getBoundingClientRect().height)),
      };
    })()`);
    assert.ok(details.panelOverflow <= 1, `details overflow at ${width}: ${details.panelOverflow}`);
    assert.ok(details.workbenchOverflow <= 1, `workbench overflow at ${width}: ${details.workbenchOverflow}`);
    assert.ok(details.docOverflow <= 1, `details document overflow at ${width}: ${details.docOverflow}`);
    assert.deepEqual(details.bad, [], `details elements outside panel at ${width}`);
    if (width <= 560) assert.ok(details.minActionHeight >= 31.5, `touch action height at ${width}: ${details.minActionHeight}`);
    await evaluate('q("#workbench-close").click()');
    await until('q("#workbench").hidden');
  }
});

test("theme import accepts T3 JSON with live preview, cancellation and light/dark slots", threadBrowser, async t => {
  const appearance = { theme: "dark", accent: "green", systemColor: "penguin", palette: {} };
  const { evaluate, until, url, send } = await threadPage(t, async create => { await create("Import"); }, {
    get: () => ({ appearance }), keyStorage: () => false, key: async () => undefined,
  });
  const api = desktopApi(url);
  await evaluate('q("[data-view=settings]").click(); q("[data-settings=interface]").click()');
  await until('q("#theme-grid .theme-card")');
  const source = JSON.stringify({
    version: 1, id: "rosewood", name: "Rosewood", appearance: "dark",
    colors: { canvas: "#101018", surface: "#1a1a28", accent: "#ff79c6" },
    variants: { light: { canvas: "#fffafd", surface: "#ffffff", accent: "#b00055" } },
    css: "body { display: none }",
  }, null, 2);
  const canvas = 'document.documentElement.style.getPropertyValue("--canvas")';
  const original = await evaluate(canvas);
  await evaluate(`window.pasteTheme = value => {
    const input = q("#dialog-body textarea");
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  q("#theme-import").click();
  pasteTheme("x".repeat(262145))`);
  assert.match(await evaluate('q(".theme-import-error").textContent'), /256 KiB/);
  await evaluate(`pasteTheme(${JSON.stringify(source)})`);
  assert.equal(await evaluate('q(".theme-import-format").textContent'), "T3 Code theme");
  assert.match(await evaluate('q(".theme-import-result ul").textContent'), /Custom CSS is not imported/);
  assert.equal(await evaluate(canvas), "#101018");
  await evaluate('const variant = q(".theme-import-facts select"); variant.selectedIndex = 1; variant.dispatchEvent(new Event("change"))');
  assert.equal(await evaluate(canvas), "#fffafd");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until(`!q("#dialog").open && ${canvas} === "${original}"`);
  assert.equal((await api("/api/themes")).themes.length, 10);

  for (const close of ["#cancel", "#dialog-x"]) {
    await evaluate(`q("#theme-import").click(); pasteTheme(${JSON.stringify(source)}); q("${close}").click()`);
    await until(`!q("#dialog").open && ${canvas} === "${original}"`);
  }

  const native = { id: "custom-dark", name: "Custom dark", appearance: "dark",
    seeds: { background: "#0b0f12", surface: "#12171b", accent: "#5fe3c6" } };
  await evaluate(`q("#theme-import").click(); pasteTheme(${JSON.stringify(JSON.stringify(native))})`);
  assert.equal(await evaluate('q(".theme-import-format").textContent'), "Penguin theme");
  await evaluate('q("#cancel").nextElementSibling.click()');
  await until(`!q("#dialog").open && ${canvas} === "${original}"`);
  assert.equal((await api("/api/themes")).themes.length, 11);
  assert.equal((await api("/api/themes")).activeThemeId, null);

  await evaluate(`q("#theme-import").click();
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([${JSON.stringify(source)}], "rosewood.json"));
    q("#dialog").dispatchEvent(new DragEvent("drop", { dataTransfer }))`);
  await until('q(".theme-import-facts select") && !q("#confirm").disabled');
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open && q("#dark-theme").value === "rosewood" && q("#light-theme").value === "rosewood-light"');
  await waitFor(async () => (await api("/api/themes")).activeThemeId === "rosewood", "dark variant active");
  assert.equal(await evaluate(canvas), "#101018");
});

test("Theme Shelf previews, applies, reverts and filters bundled themes with slots, import, export and contrast meters", threadBrowser, async t => {
  let appearance = { theme: "dark", accent: "green", systemColor: "penguin", palette: {} };
  const { evaluate, until, url } = await threadPage(t, async create => { await create("Theme shelf"); }, {
    get: () => ({ appearance }), keyStorage: () => false, key: async () => undefined,
    async save(update) {
      if (update.kind !== "appearance") return;
      appearance = { theme: update.theme, accent: update.accent, systemColor: update.systemColor, palette: update.palette };
    },
  });
  const api = desktopApi(url);
  await evaluate(`window.input = (selector, value) => {
      const field = q(selector);
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    Object.defineProperty(navigator, "clipboard", { configurable: true,
      value: { writeText: async text => { window.copiedTheme = text; } } });
    void 0`);
  await evaluate('q("[data-view=settings]").click(); q("[data-settings=interface]").click()');
  await until('q("#theme-grid").querySelectorAll(".theme-card").length === 10');

  // The ten bundled themes, each with a real preview scene drawn in its own colors.
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#theme-grid .theme-card-copy strong")].map(node => node.textContent)'),
    ["Arctic Obsidian", "Ice Shelf", "Deep Core", "Glacier Bay", "Midnight Sun", "Sastrugi", "Twilight Tundra", "Whiteout", "Boreal Moss", "Coral Dawn"]);
  assert.ok(await evaluate(`[...document.querySelectorAll("#theme-grid .theme-card")].every(card => {
    const scene = card.querySelector(".theme-card-use .theme-scene");
    return scene && scene.querySelector(".scene-rail") && scene.querySelector(".scene-main") &&
      scene.querySelector(".scene-code .scene-keyword") && scene.querySelector(".scene-composer") &&
      /^#[0-9a-f]{6}$/.test(scene.style.getPropertyValue("--canvas")) && scene.style.colorScheme;
  })`), "every theme card draws the preview scene with its own colors");
  assert.equal(await evaluate('q(\'[data-theme-id="arctic-obsidian"] .theme-card-use .theme-scene\').style.getPropertyValue("--canvas")'), "#0b0f12");
  assert.equal(await evaluate('q("#theme-stage-facts .theme-eyebrow").textContent'), "In use");
  assert.equal(await evaluate('q("#theme-stage-facts h3").textContent'), "Preset colors");
  assert.ok(await evaluate('q("#theme-stage-scene .theme-scene[data-size=large]") && q("#theme-stage-facts .contrast-meter")'));

  // Hovering a card previews it without changing the active theme.
  await evaluate('q(\'[data-theme-id="arctic-obsidian"] .theme-card-use\').dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }))');
  await until('q("#theme-stage").dataset.state === "preview"');
  assert.equal(await evaluate('q("#theme-stage-facts h3").textContent'), "Arctic Obsidian");
  assert.equal(await evaluate('q("#theme-stage-facts .theme-eyebrow").textContent'), "Preview");
  await evaluate('q("#theme-grid").dispatchEvent(new PointerEvent("pointerleave"))');
  await until('q("#theme-stage").dataset.state === "current"');

  // Apply marks the card active and stores the theme; Revert undoes it.
  await evaluate('q(\'[data-theme-id="arctic-obsidian"] .theme-card-use\').click()');
  await until('q("#theme-status").textContent.includes("is now your dark theme")');
  await until('q(\'[data-theme-id="arctic-obsidian"] .theme-card-use\').getAttribute("aria-pressed") === "true"');
  assert.ok(await evaluate('q(\'[data-theme-id="arctic-obsidian"] .theme-card-marks\').textContent.includes("In use") && !q("#theme-revert").hidden'));
  await waitFor(async () => (await api("/api/themes")).activeThemeId === "arctic-obsidian", "applied theme stored");
  assert.equal(await evaluate('q("#theme-stage-facts h3").textContent'), "Arctic Obsidian");
  assert.equal((await evaluate('getComputedStyle(document.documentElement).getPropertyValue("--canvas")')).trim(), "#0b0f12");

  // Export opens the menu and copies the theme in use as JSON.
  await evaluate('q("#theme-export").click()');
  await until('q("#setting-popover").matches(":popover-open")');
  assert.equal(await evaluate('q("#setting-popover").getAttribute("aria-label")'), "Export Arctic Obsidian");
  assert.deepEqual(await evaluate('[...q("#setting-popover").querySelectorAll(".popover-action")].map(node => node.textContent)'),
    ["Copy as JSON", "Download file"]);
  await evaluate('[...q("#setting-popover").querySelectorAll(".popover-action")].find(node => node.textContent === "Copy as JSON").click()');
  await until('window.copiedTheme');
  const exported = JSON.parse(await evaluate("window.copiedTheme"));
  assert.equal(exported.id, "arctic-obsidian");
  assert.equal(exported.name, "Arctic Obsidian");
  assert.match(await evaluate('q("#toasts").textContent'), /Arctic Obsidian copied as JSON\./);

  await evaluate('q("#theme-revert").click()');
  await until('q("#theme-revert").hidden');
  assert.equal(await evaluate('q("#theme-status").textContent'), "Reverted to the previous theme.");
  await waitFor(async () => (await api("/api/themes")).activeThemeId === null, "theme cleared");
  assert.equal(await evaluate('q("#theme-stage-facts h3").textContent'), "Preset colors");

  // The light slot is remembered while dark mode is in use and applied when the mode changes.
  await evaluate('const select = q("#light-theme"); select.value = "glacier-bay"; select.dispatchEvent(new Event("change"))');
  await until('q("#theme-status").textContent === "Glacier Bay is set for light mode."');
  assert.ok(await evaluate(`q("#light-theme").value === "glacier-bay" &&
    q('[data-setting-id="interface.dark-theme"]').hasAttribute("data-in-use") &&
    !q('[data-setting-id="interface.light-theme"]').hasAttribute("data-in-use")`));
  assert.equal(await evaluate('q("#theme-stage-facts h3").textContent'), "Preset colors");
  await evaluate('q("[name=theme][value=light]").click()');
  await until('document.documentElement.dataset.theme === "light"');
  await waitFor(async () => (await api("/api/themes")).activeThemeId === "glacier-bay", "light theme applied after mode switch");
  await until('q("#theme-stage-facts h3").textContent === "Glacier Bay"');

  // Search and filters narrow the gallery; the empty state restores it.
  await evaluate('q("#theme-search").value = "glacier"; q("#theme-search").dispatchEvent(new Event("input"))');
  await until('q("#theme-grid").querySelectorAll(".theme-card").length === 1');
  assert.equal(await evaluate('q("#theme-grid .theme-card-copy strong").textContent'), "Glacier Bay");
  await evaluate('q("#theme-search").value = "dark penguin"; q("#theme-search").dispatchEvent(new Event("input"))');
  await until('q("#theme-grid").querySelectorAll(".theme-card").length === 5');
  await evaluate('q("#theme-search").value = ""; q("#theme-search").dispatchEvent(new Event("input")); q(\'[data-theme-filter="light"]\').click()');
  await until('q("#theme-grid").querySelectorAll(".theme-card").length === 5');
  assert.deepEqual(await evaluate('[...q("#theme-grid").querySelectorAll(".theme-card-copy strong")].map(node => node.textContent)'),
    ["Ice Shelf", "Glacier Bay", "Sastrugi", "Whiteout", "Coral Dawn"]);
  await evaluate('q(\'[data-theme-filter="all"]\').click(); q("#theme-search").value = "zzz"; q("#theme-search").dispatchEvent(new Event("input"))');
  await until('q("#theme-grid .state-panel[data-state=empty]")');
  assert.match(await evaluate('q("#theme-grid .state-panel").textContent'), /No matching themes/);
  await evaluate('q("#theme-grid .state-panel .state-action").click()');
  await until('q("#theme-grid").querySelectorAll(".theme-card").length === 10');

  // Import rejects invalid JSON and an ID that is already installed.
  await evaluate('q("#theme-import").click()');
  await until('q("#dialog").open && q("#dialog-title").textContent === "Import theme"');
  await evaluate('input("#dialog-body textarea", "{not json")');
  await until('q("#dialog-body .theme-import-error")');
  assert.equal(await evaluate('q("#dialog-body .theme-import-error").textContent'), "The theme is not valid JSON.");
  const duplicate = JSON.stringify({ id: "arctic-obsidian", name: "Duplicate", appearance: "dark",
    seeds: { background: "#0b0f12", surface: "#12171b", accent: "#5fe3c6" } });
  await evaluate(`input("#dialog-body textarea", ${JSON.stringify(duplicate)})`);
  await until('q("#dialog-body .theme-import-error")?.textContent.includes("already installed")');
  await evaluate('q("#cancel").click()');
  await until('!q("#dialog").open');

  // The Advanced details edits palette roles and reports contrast for every role.
  await evaluate('q("#appearance-advanced").open = true');
  await until('q("#role-meters .role-row")');
  assert.equal(await evaluate('q("#role-meters").querySelectorAll(".role-row").length'), 13);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#role-meters .role-group h4")].map(node => node.textContent)'),
    ["Core", "Lines", "Status", "Syntax"]);
  assert.ok(await evaluate(`[...document.querySelectorAll("#role-meters .role-row")].every(row => {
    const meters = [...row.querySelectorAll(".contrast-meter")];
    return meters.length && meters.every(meter => meter.textContent.includes(":1") &&
      ["true", "false"].includes(meter.dataset.pass) && /%$/.test(meter.querySelector("i").style.getPropertyValue("--fill")));
  })`), "every role has contrast meters");
  await evaluate('q(\'[data-role="accent"] .role-name\').click()');
  assert.ok(await evaluate('q("#palette-role").value === "accent" && document.activeElement === q("#palette-hex")'));
  await evaluate('input("#palette-hex", "#123456")');
  await waitFor(() => appearance.palette?.accent === "#123456", "accent palette saved");
  assert.ok(await evaluate(`q('[data-role="accent"] .role-swatch').style.backgroundColor !== "" &&
    q("#palette-contrast").textContent.includes("Text") && q("#palette-contrast").textContent.includes(":1")`));
  await evaluate('q("#palette-reset-all").click()');
  await waitFor(() => Object.keys(appearance.palette ?? {}).length === 0, "palette reset saved");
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
    ["default", "usage", "providers", "quick-setup", "fallbacks", "runtimes", "models-danger"]);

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

test("Theme Shelf and Catalog report missing and failed libraries and retry", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Errors"); },
    { get: () => ({}), key: async () => undefined, keyStorage: () => false, save: async () => {} },
    `window.__mock = { themes: 500, catalog: 404 };
     window.__realFetch = window.fetch.bind(window);
     window.fetch = (input, init) => {
       const path = typeof input === "string" ? input : input?.url ?? String(input);
       if (path === "/api/themes" && window.__mock.themes) {
         return Promise.resolve(Response.json({ error: "Theme library failed" }, { status: window.__mock.themes }));
       }
       if (path === "/api/catalog" && window.__mock.catalog) {
         return Promise.resolve(Response.json({ error: "Catalog failed" }, { status: window.__mock.catalog }));
       }
       return window.__realFetch(input, init);
     };`);
  // A failed theme library keeps the Retry action; it recovers when the server does.
  await evaluate('q("[data-view=settings]").click(); q("[data-settings=interface]").click()');
  await until('q("#theme-grid .state-panel[data-state=error]")');
  assert.match(await evaluate('q("#theme-grid .state-panel").textContent'), /Could not load themes[\s\S]*Theme library failed/);
  await evaluate('window.__mock.themes = 0; q("#theme-grid .state-panel .state-action").click()');
  await until('q("#theme-grid").querySelectorAll(".theme-card").length === 10');

  // A 404 catalog says it is unavailable; a 500 offers Retry.
  await evaluate('q("[data-settings=catalog]").click()');
  await until('q("[data-settings-panel=catalog] .state-panel[data-state=empty]")');
  assert.match(await evaluate('q("[data-settings-panel=catalog] .state-panel").textContent'), /The catalog is not available/);
  await evaluate('window.__mock.catalog = 500; q("[data-settings=interface]").click(); q("[data-settings=catalog]").click()');
  await until('q("[data-settings-panel=catalog] .state-panel[data-state=error]")');
  assert.match(await evaluate('q("[data-settings-panel=catalog] .state-panel").textContent'), /Could not load the catalog[\s\S]*Catalog failed/);
  await evaluate('window.__mock.catalog = 0; q("[data-settings-panel=catalog] .state-panel .state-action").click()');
  await until('q("[data-settings-panel=catalog] .catalog-item")');
});

test("Sidechat history survives a page reload", threadBrowser, async t => {
  const provider = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain the request */ }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: "Remembered answer" }, finish_reason: "stop" }],
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const { evaluate, until, reload } = await threadPage(t, async (create, { home }) => {
    await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1,
      model: { name: "fixture", provider: "openai-compatible", baseUrl: `http://127.0.0.1:${provider.address().port}/v1` } }));
    await create("Reload sidechat");
  });
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]") && q("#effort-choices").ariaBusy === "false"');
  await evaluate('q("#activity-toggle").click(); q("#tab-sidechat").click()');
  await until('!q("#sidechat-input").disabled && q(".sc-empty")');
  await evaluate(`q("#sidechat-input").value = "Remember this?";
    q("#sidechat-input").dispatchEvent(new Event("input"));
    q("#sidechat-send").click()`);
  await until('q("#sidechat-history").innerText.includes("Remembered answer") && !q("#sidechat-input").disabled');
  await reload('q(".session") && !q("#thread-picker-open").disabled');
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]") && q("#effort-choices").ariaBusy === "false"');
  await evaluate('if (q("#workbench").hidden) q("#activity-toggle").click(); q("#tab-sidechat").click()');
  await until('q("#sidechat-history").innerText.includes("Remember this?") && q("#sidechat-history").innerText.includes("Remembered answer")');
});

test("Files view follows external renames and deletions and stops showing a deleted file", threadBrowser, async t => {
  const { workspace, evaluate, until } = await threadPage(t, async (create, { workspace }) => {
    await writeFile(join(workspace, "alpha.txt"), "alpha content\n");
    await writeFile(join(workspace, "beta.txt"), "beta content\n");
    await create("Files");
  });
  const row = name => `[...document.querySelectorAll("#panel-files .wb-row")].find(row => row.title === ${JSON.stringify(name)})`;
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]")');
  await evaluate('q("#activity-toggle").click(); q("#tab-files").click()');
  await until(`${row("alpha.txt")} && ${row("beta.txt")}`);
  await evaluate(`${row("beta.txt")}.click()`);
  await until('q("#panel-files .wb-content").textContent.includes("beta content")');
  await rename(join(workspace, "alpha.txt"), join(workspace, "renamed.txt"));
  await rm(join(workspace, "beta.txt"));
  await until(`${row("renamed.txt")} && !${row("alpha.txt")} && !${row("beta.txt")}`);
  await until('q("#panel-files .wb-content").textContent.includes("Could not load")');
  assert.doesNotMatch(await evaluate('q("#panel-files .wb-content").textContent'), /beta content/);
  await evaluate(`${row("renamed.txt")}.click()`);
  await until('q("#panel-files .wb-content").textContent.includes("alpha content")');
});

test("a review finding opens its file and line in the workbench", threadBrowser, async t => {
  const issue = { path: "app.js", diff: "unstaged", side: "new", startLine: 90, endLine: 91,
    severity: "high", title: "Check input", scenario: "Unexpected input", suggestedFix: "Validate it." };
  const provider = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain the request */ }
    const content = ["FINDING " + JSON.stringify(issue), 'REVIEW_COMPLETE {"summary":"Done."}'].join("\n");
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content }, finish_reason: "stop" }],
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  let file;
  const { evaluate, until } = await threadPage(t, async (create, { workspace, home }) => {
    await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1,
      model: { provider: "openai-compatible", name: "test", baseUrl: `http://127.0.0.1:${provider.address().port}/v1` } }));
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    file = join(workspace, "app.js");
    await writeFile(file, "line\n".repeat(100));
    execFileSync("git", ["add", "app.js"], { cwd: workspace });
    await writeFile(file, "first\n" + "line\n".repeat(88) + "const value = 2;\ncheck(value);\n" + "line\n".repeat(10));
    await create("Review navigation");
  });
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]")');
  await evaluate('q("#workbench-toggle").click(); q("#tab-review").click()');
  await until('!q("#review-run").disabled');
  await evaluate('q("#review-run").click()');
  await until('q(".review-location")');
  assert.match(await evaluate('q(".review-finding code").textContent'), /app\.js · unstaged · new 90–91/);
  await evaluate('q(".review-finding code").click()');
  await until('q("#tab-diffs").ariaSelected === "true" && q("#panel-diffs .wb-target")');
  assert.equal(await evaluate('q("#panel-diffs .wb-path").textContent'), "app.js");
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#panel-diffs .wb-target")].map(line => line.textContent)'),
    ["+const value = 2;\n", "+check(value);\n"]);
  await until(`(() => {
    const view = q("#panel-diffs .wb-patch").getBoundingClientRect(), line = q("#panel-diffs .wb-target").getBoundingClientRect();
    return line.top >= view.top && line.bottom <= view.bottom;
  })()`);
  await writeFile(file, "changed\n");
  await until('q("#panel-diffs .wb-patch")?.textContent.includes("+changed") && !q("#panel-diffs .wb-target")');
});

test("chat view preserves the reading position across A to B and back", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const long = await create("Long chat");
    for (let index = 0; index < 20; index++) {
      await appendSessionEvent(long, { type: "user", role: "user", content: `Question ${index}` });
      await appendSessionEvent(long, { type: "assistant", role: "assistant",
        content: `Answer ${index}.\n\n` + "A paragraph of the conversation.\n\n".repeat(6) });
    }
    const short = await create("Short chat");
    await appendSessionEvent(short, { type: "user", role: "user", content: "Only question" });
    await appendSessionEvent(short, { type: "assistant", role: "assistant", content: "Only answer" });
  });
  const open = async title => {
    await evaluate(`[...document.querySelectorAll("button.session")].find(node => node.querySelector("span").textContent === ${JSON.stringify(title)}).click()`);
    await until(`q("#breadcrumb").textContent === ${JSON.stringify(title)}`);
  };
  await open("Long chat");
  await until('document.querySelectorAll(".chat-turn").length >= 20');
  const saved = await evaluate(`(() => {
    const scroll = q("#scroll");
    scroll.scrollTop = Math.round((scroll.scrollHeight - scroll.clientHeight) * 0.4);
    scroll.dispatchEvent(new Event("scroll"));
    return scroll.scrollTop;
  })()`);
  assert.ok(saved > 0, "the long chat scrolls");
  await open("Short chat");
  await open("Long chat");
  await until('document.querySelectorAll(".chat-turn").length >= 20');
  const restored = await evaluate('q("#scroll").scrollTop');
  assert.ok(Math.abs(restored - saved) <= 4, `restored ${restored} from ${saved}`);
  assert.ok(await evaluate(`(() => {
    const scroll = q("#scroll");
    return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 32;
  })()`), "the restored view is not following the latest turn");
});

test("identical fenced blocks keep independent wrap and collapse state across a rebuild", threadBrowser, async t => {
  const fence = "```js\n" + Array.from({ length: 14 }, (_, index) => `const same${index} = ${index};`).join("\n") + "\n```";
  const { evaluate, until, reload } = await threadPage(t, async create => {
    const session = await create("Repeated fences");
    await appendSessionEvent(session, { type: "assistant", role: "assistant",
      content: "First:\n\n" + fence + "\n\nSecond:\n\n" + fence });
  });
  const open = async () => {
    await evaluate('q(".session").click()');
    await until('document.querySelectorAll(".code-block").length === 2');
  };
  const states = () => evaluate(`[...document.querySelectorAll(".code-block")].map(block =>
    [block.dataset.wrap, block.dataset.collapsed])`);
  const collapseAction = () => evaluate(`(() => {
    const control = document.querySelector('.code-block [data-code-action="collapse"]');
    return [control.title, control.getAttribute("aria-label"), control.textContent.trim(),
      control.querySelector("use").getAttribute("href"), control.getAttribute("aria-expanded")];
  })()`);
  await open();
  await evaluate(`(() => {
    const blocks = [...document.querySelectorAll(".code-block")];
    blocks[0].querySelector('[data-code-action="wrap"]').click();
    blocks[0].querySelector('[data-code-action="collapse"]').click();
  })()`);
  assert.deepEqual(await states(), [["on", "true"], ["off", "false"]]);
  assert.deepEqual(await collapseAction(), ["Expand code", "Expand code", "", "#i-down", "false"]);
  await reload('q(".session")');
  await open();
  assert.deepEqual(await states(), [["on", "true"], ["off", "false"]]);
  assert.deepEqual(await collapseAction(), ["Expand code", "Expand code", "", "#i-down", "false"]);
  await evaluate('document.querySelector(\'[data-code-action="collapse"]\').click()');
  assert.deepEqual(await collapseAction(), ["Collapse code", "Collapse code", "", "#i-up", "true"]);
});

test("a new turn keeps old code DOM and run completion keeps focus", threadBrowser, async t => {
  const gate = Promise.withResolvers();
  let started = false;
  const provider = createServer(async (req, res) => {
    for await (const chunk of req) { /* drain */ }
    started = true;
    await gate.promise;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: "Done" }, finish_reason: "stop" }],
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { gate.resolve(); provider.closeAllConnections(); provider.close(); });
  const { evaluate, until } = await threadPage(t, async (create, { home }) => {
    await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, model: { name: "fixture",
      provider: "openai-compatible", baseUrl: `http://127.0.0.1:${provider.address().port}/v1` } }));
    const session = await create("Stable transcript");
    await appendSessionEvent(session, { type: "user", role: "user", content: "Show the code" });
    await appendSessionEvent(session, { type: "assistant", role: "assistant",
      content: "~~~js\nconst stable = 1;\n~~~" });
  });
  await evaluate('q(".session").click()');
  await until('q(".chat-turn .code-block")');
  await evaluate(`window.old = { turn: q(".chat-turn"), code: q(".chat-turn .code-block"), inner: q(".chat-turn .code-block code") };
    q("#prompt").value = "Another turn";
    q("#prompt").dispatchEvent(new Event("input", { bubbles: true }));`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await waitFor(() => started, "provider request");
  await evaluate('old.code.querySelector(".code-viewport").focus()');
  assert.ok(await evaluate('document.activeElement === old.code.querySelector(".code-viewport")'));
  gate.resolve();
  // Run actions exist only after the completed transcript has rendered.
  await until(`!q("#runtime").disabled && q("#messages").textContent.includes("Done") &&
    [...document.querySelectorAll(".chat-turn")].at(-1).querySelector(".assistant-response:last-child .run-actions [data-run-action]")`);
  assert.ok(await evaluate(`old.turn === q(".chat-turn") && old.code === q(".chat-turn .code-block") &&
    old.inner === q(".chat-turn .code-block code")`), "the old turn and highlighted code survive completion");
  assert.ok(await evaluate('document.activeElement === old.code.querySelector(".code-viewport")'),
    "focus stays in the old code block when the run completes");
});

test("agent settings persist the parallel subagent limit across reload",
  { skip: (!executable || typeof WebSocket !== "function") && "Use Node 22+ and set PENGUIN_TEST_BROWSER to a Chromium executable", timeout: 35_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-delegate-limit-"));
    const workspace = join(root, "project");
    const home = join(root, "state");
    await Promise.all([mkdir(workspace), mkdir(home)]);
    const previous = process.env.PENGUIN_HOME;
    process.env.PENGUIN_HOME = home;
    t.after(async () => {
      if (previous === undefined) delete process.env.PENGUIN_HOME;
      else process.env.PENGUIN_HOME = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const { url, server } = await startDesktop({ cwd: workspace });
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    const openAgentSettings = async () => {
      await evaluate(`document.querySelector('[data-view="settings"]').click();
        document.querySelector('[data-settings="agent"]').click()`);
      await waitFor(() => evaluate(`!document.querySelector("#agent-settings fieldset").disabled`), "agent settings");
    };
    await send("Page.navigate", { url });
    await waitFor(() => evaluate(`document.querySelector("#new")?.disabled === false`), "desktop bootstrap");
    await openAgentSettings();
    assert.deepEqual(await evaluate(`[...document.querySelector('#agent-settings select[name="maxConcurrentDelegates"]').options].map(option => option.value)`),
      ["1", "2", "3", "4"]);
    assert.equal(await evaluate(`document.querySelector('#agent-settings select[name="maxConcurrentDelegates"]').value`), "4");
    await evaluate(`(() => {
      const field = document.querySelector('#agent-settings select[name="maxConcurrentDelegates"]');
      field.value = "2";
      field.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitFor(() => evaluate(`document.querySelector('#agent-settings [data-save-status]').textContent === "Saved"`), "saved subagent limit");
    assert.equal(JSON.parse(await readFile(join(home, "penguin.json"), "utf8")).agent.maxConcurrentDelegates, 2);
    await send("Page.reload");
    await waitFor(() => evaluate(`document.querySelector("#new")?.disabled === false`), "reloaded desktop");
    await openAgentSettings();
    assert.equal(await evaluate(`document.querySelector('#agent-settings select[name="maxConcurrentDelegates"]').value`), "2");
  });

test("only the finished answer gets icons, blank model text leaves no gap, and Settings hides the run status", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const chat = await create("Finished answer");
    const save = (role, content, extra) => appendSessionEvent(chat, { type: role, role, content, ...extra });
    const call = id => ({ tool_calls: [{ id, name: "bash", args: { command: "ls" } }] });
    await save("user", "Build it");
    await save("assistant", "\n\n", call("one"));
    await save("tool", JSON.stringify({ exitCode: 0, stdout: "a" }), { tool_call_id: "one" });
    await save("assistant", "Looking at the files.\n\n```js\nconst a = 1;\n```", call("two"));
    await save("tool", JSON.stringify({ exitCode: 0, stdout: "b" }), { tool_call_id: "two" });
    await save("assistant", "\n", call("three"));
    await save("tool", JSON.stringify({ exitCode: 0, stdout: "c" }), { tool_call_id: "three" });
    await save("assistant", "All done.");
    await appendSessionEvent(chat, { type: "meta", runtimeState: "completed" });
  });
  await evaluate('q(".session").click()');
  await until('q(".message.assistant .message-actions")');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".message.assistant > .assistant-response")].map(node =>
    [node.textContent.trim().slice(0, 9), !!node.querySelector(":scope > .message-actions")])`),
  [["Looking a", false], ["All done.", true]]);
  // Two activities instead of three: blank text does not split one.
  assert.equal(await evaluate('document.querySelectorAll(".message.assistant > .tool-group").length'), 2);
  assert.ok(await evaluate('q(".assistant-response .code-head button")'), "code blocks keep their own copy button");
  const shown = 'q("#run-status").checkVisibility() && q("#run-status").textContent === "Completed"';
  assert.ok(await evaluate(shown));
  await evaluate('q("[data-view=settings]").click()');
  await until('!q("#settings").hidden');
  assert.equal(await evaluate('q("#run-status").checkVisibility() || q("#run-timing").checkVisibility()'), false);
  await evaluate('q("#back-to-chat").click()');
  await until(shown);
});

test("trailing blank lines in model prose are trimmed instead of adding visual space", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const chat = await create("Trailing blanks");
    const save = (role, content) => appendSessionEvent(chat, { type: role, role, content });
    await save("user", "Answer briefly");
    await save("assistant", "One line.");
    await save("user", "Answer with trailing blanks");
    await save("assistant", "One line.\n\n\n  \n");
  });
  await evaluate('q(".session").click()');
  await until('document.querySelectorAll(".assistant-response > .chat-text").length === 2');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".assistant-response > .chat-text")].map(node => node.textContent)`),
    ["One line.", "One line."]);
  const boxes = await evaluate(`[...document.querySelectorAll(".assistant-response > .chat-text")].map(node => ({
    height: node.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(node).lineHeight) }))`);
  assert.ok(Math.abs(boxes[1].height - boxes[0].height) <= 1, `trailing blanks add height: ${JSON.stringify(boxes)}`);
  assert.ok(boxes[1].height < boxes[1].lineHeight * 1.5, `one line tall: ${JSON.stringify(boxes[1])}`);
});

test("a working subagent shows its live state and can be stopped without stopping the run", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Delegation"); });
  await evaluate('q(".session").click()');
  await until('q("#breadcrumb").textContent==="Delegation"');
  await evaluate(`const original=window.fetch; window.stops=[];
    window.fetch=(path,opts)=>path==="/api/subagent/stop" ? (stops.push(JSON.parse(opts.body)), Promise.resolve(Response.json({stopping:true})))
      : path!=="/api/run" ? original(path,opts) : Promise.resolve(new Response(new ReadableStream({start(c){
      window.emit=(type,data,at=Date.now())=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data,at})+"\\n"));
      window.finish=()=>c.close();
      emit("started",{id:"live"});emit("turn_start",{turnId:"t",cause:"prompt"});
      emit("message",{turnId:"t",role:"user",content:"Check"});
      emit("tool_start",{turnId:"t",id:"a",name:"task",display:{category:"agent",title:"task",status:"running",summary:"Delegated to explore"}});
      emit("agent_started",{id:"a",turnId:"t",name:"explore",model:"gpt-6.2-sol",effort:"high",background:true,task:"Look around",status:"running",canStop:true});
      emit("tool_start",{turnId:"t",id:"parent",name:"delegate_task",display:{title:"delegate_task",status:"running",summary:"Delegated to review"}});
      emit("agent_started",{id:"b",parentToolCallId:"parent",turnId:"t",name:"review",model:"claude-opus-4",effort:"medium",task:"Review the changes",status:"queued",canStop:true});
      emit("agent_event",{id:"a",turnId:"t",event:{type:"tool_start",data:{id:"n",name:"grep"}}},Date.now()-12000);
    }})));
    q("#prompt").value="Check";q("#prompt").dispatchEvent(new Event("input"))`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q("#run-status").textContent.startsWith("Subagent working · grep · 1")');
  assert.match(await evaluate('q("#run-status").textContent'), /^Subagent working · grep · 1[0-5]s ago$/);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".helper-worker")].map(row =>
    [row.dataset.state, row.querySelector("strong").textContent, row.querySelector(".worker-stop").ariaLabel])`),
  [["running", "explore", "Stop subagent explore"], ["queued", "review", "Stop subagent review"]]);
  assert.equal(await evaluate('q(".session-helpers").textContent'), "2 helpers");
  assert.ok(await evaluate(`q("#subagent-strip").hidden && !q("#messages .tool-status") &&
    q(".worker-background").checkVisibility() && q(".worker-target").textContent==="gpt-6.2-sol · high" &&
    q(".helper-worker .runtime-logo use").getAttribute("href")==="#i-brand-openai"`));
  const timer = await evaluate('q(".helper-worker .tool-elapsed").textContent');
  // The age keeps counting without another event.
  const age = await evaluate('q("#run-status").textContent');
  await until(`q("#run-status").textContent !== ${JSON.stringify(age)}`);
  await until(`q(".helper-worker .tool-elapsed").textContent !== ${JSON.stringify(timer)}`);
  await evaluate('emit("agent_delta",{id:"a",turnId:"t",text:"Checking the desktop renderer and its tests."})');
  await until('q(".worker-preview").textContent.startsWith("Checking")');
  await evaluate('q(".helper-worker .helper-open-chat").click()');
  await until('q("#subagent-chat").open && q("#subagent-entries").innerText.includes("Checking the desktop renderer")');
  await evaluate('q("#subagent-back").click()');
  await evaluate('emit("agent_status",{id:"a",status:"waiting_approval"})');
  await until('q("#run-status").textContent==="Subagent waiting for approval" && q(".helper-worker .worker-state").textContent==="Waiting for approval"');
  await evaluate('emit("agent_status",{id:"a",status:"running"}); q(".helper-worker .worker-stop").click()');
  assert.deepEqual(await evaluate('[stops, q(".helper-worker").dataset.state, q(".worker-stop").disabled]'), [[{ id: "live", subagentId: "a" }], "stopping", true]);
  await evaluate(`emit("agent_finished",{id:"a",turnId:"t",name:"explore",status:"stopped",error:"The user stopped this subagent before it finished.",hasTranscript:false});
    emit("agent_status",{id:"b",status:"running",activity:"starting"})`);
  await until('q(".session-helpers").textContent==="1 helper" && q("#run-status").textContent.startsWith("Subagent working · starting")');
  // The run itself still works, and the transcript keeps the reason.
  assert.ok(await evaluate('!q("#stop").hidden && !q("#stop").disabled'));
  assert.match(await evaluate(`q('[data-call-id="a"]').dataset.state + q('[data-call-id="a"] .helper-detail').textContent`), /^stopped.*user stopped this subagent/);
  await evaluate('emit("agent_finished",{id:"b",name:"review",status:"completed",durationMs:8200,summary:"All five focused tests passed.",hasTranscript:false})');
  await until('q("#subagent-strip").hidden && !q("#run-status").textContent.startsWith("Subagent working")');
  assert.ok(await evaluate(`!q(".session-helpers") && !q(".helper-worker .tool-elapsed[data-started-at]") &&
    q('[data-call-id="parent"] .tool-elapsed').textContent==="8 s" &&
    q('[data-call-id="parent"] .worker-preview').textContent==="All five focused tests passed."`));
  await evaluate('q(".helper-worker").style.width="250px"');
  assert.ok(await evaluate('q(".helper-worker").scrollWidth <= q(".helper-worker").clientWidth'));
  await evaluate('emit("finished",{code:0});finish()');
});

test("the chat minimap previews each question and jumps to it", threadBrowser, async t => {
  const { send, evaluate, until } = await threadPage(t, async create => {
    const chat = await create("Long chat");
    for (let index = 1; index <= 8; index++) {
      await appendSessionEvent(chat, { type: "user", role: "user", content: `Question ${index} with more words than one line of the card can hold` });
      await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: `**Answer ${index}.** ${"A longer explanation follows here. ".repeat(30)}` });
    }
  });
  await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate('q(".session").click()');
  await until('document.querySelectorAll(".turn-rail button").length === 8 && !q(".turn-rail").hidden && q(".turn-rail .visible")');
  const spot = await evaluate('(() => { const r = q(".turn-rail button:nth-child(3)").getBoundingClientRect(); return [r.x + 5, r.y + r.height / 2]; })()');
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot[0], y: spot[1] });
  await until('!q(".turn-preview").hidden');
  assert.match(await evaluate('q(".turn-preview strong").textContent'), /^Question 3 /);
  assert.match(await evaluate('q(".turn-preview p").textContent'), /^Answer 3\./);
  assert.ok(await evaluate(`(() => { const card = q(".turn-preview").getBoundingClientRect(), p = q(".turn-preview p"), strong = q(".turn-preview strong");
    return card.left > 0 && p.scrollHeight > p.clientHeight && strong.scrollWidth > strong.clientWidth; })()`), "long text is cut");
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", { type, x: spot[0], y: spot[1], button: "left", clickCount: 1 });
  }
  await until(`(() => { const top = document.querySelectorAll(".chat-turn")[2].getBoundingClientRect().top - q("#scroll").getBoundingClientRect().top;
    return top > -4 && top < 60 && q(".turn-rail button:nth-child(3)").classList.contains("visible"); })()`);
  assert.equal(await evaluate('document.querySelectorAll(".turn-rail [tabindex=\\"0\\"]").length'), 1);
  await send("Emulation.setDeviceMetricsOverride", { width: 700, height: 800, deviceScaleFactor: 1, mobile: false });
  await until('!q(".turn-rail").hidden && q(".turn-rail").getBoundingClientRect().right <= q(".chat-inner").getBoundingClientRect().left');
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 800, deviceScaleFactor: 1, mobile: false });
  await until('q(".turn-rail").hidden');
});

test("the chat minimap is there from the first question", threadBrowser, async t => {
  const { send, evaluate, until } = await threadPage(t, async create => {
    const chat = await create("Short chat");
    await appendSessionEvent(chat, { type: "user", role: "user", content: "Only question" });
    await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "Only answer" });
  });
  await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate('q("#new").click()');
  await until('q(".turn-rail").hidden');
  await evaluate('q(".session").click()');
  await until('!q(".turn-rail").hidden && document.querySelectorAll(".turn-rail .visible").length === 1');
});

test("a model can be removed from its card menu, and a provider keeps its last one", threadBrowser, async t => {
  const updates = [];
  const providers = [{ id: "profile-one", label: "North", models: ["alpha", "beta"], adapter: "openai", baseUrl: "http://127.0.0.1:1/v1" }];
  const { evaluate, until } = await threadPage(t, create => create("Models"), {
    get: () => ({ providers: structuredClone(providers), defaults: { provider: "profile-one", model: "alpha" } }),
    keyStorage: () => false, key: async () => "fixture-key",
    save: async update => { updates.push(update); if (update.kind === "provider") providers[0].models = update.models.split("\n"); },
  });
  await evaluate('q("[data-view=settings]").click()');
  await until('q(\'.model-card[data-model="beta"]\')');
  await evaluate('q("[data-settings=models]").click()');
  await until('!q("[data-settings-panel=models]").hidden && q(\'.model-card[data-model="beta"] [aria-haspopup]\').getBoundingClientRect().width > 0');
  // Icon-only buttons centre the glyph in the same 34px box, and a hidden one stays hidden.
  const iconBox = await evaluate(`(() => {
    const control = q('.model-card[data-model="beta"] [aria-haspopup]'), svg = control.querySelector("svg");
    const box = control.getBoundingClientRect(), glyph = svg.getBoundingClientRect();
    const hidden = document.createElement("button");
    hidden.className = "icon"; hidden.hidden = true;
    hidden.append(document.createElementNS("http://www.w3.org/2000/svg", "svg"));
    document.body.append(hidden);
    const result = { dx: Math.abs((box.left + box.right - glyph.left - glyph.right) / 2),
      dy: Math.abs((box.top + box.bottom - glyph.top - glyph.bottom) / 2),
      width: box.width, height: box.height,
      hidden: getComputedStyle(hidden).display === "none" && hidden.getClientRects().length === 0 };
    hidden.remove();
    return result;
  })()`);
  assert.ok(iconBox.dx <= 1 && iconBox.dy <= 1, "the icon is centred in its button: " + JSON.stringify(iconBox));
  assert.equal(iconBox.width, 34);
  assert.ok(iconBox.height >= 34);
  assert.equal(iconBox.hidden, true);
  const menu = model => evaluate(`q('.model-card[data-model="${model}"] [aria-haspopup]').click()`);
  const remove = '[...document.querySelectorAll(".popover-action")].find(item => item.textContent === "Remove model…")';
  await menu("beta");
  assert.ok(await evaluate(`${remove} && !${remove}.disabled`));
  await evaluate(`${remove}.click()`);
  await until('q("#dialog").open && /^Remove .*\\?$/.test(q("#dialog-title").textContent)');
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open && !q(\'.model-card[data-model="beta"]\')');
  assert.deepEqual(updates.map(({ kind, id, models, includeDisabled }) => [kind, id, models, includeDisabled]), [["provider", "profile-one", "alpha", true]]);
  await menu("alpha");
  assert.ok(await evaluate(`${remove}.disabled && /only model/.test(${remove}.title)`));
});

// Chromium's test microphone beeps once a second; a stand-in worker "transcribes" it.
async function voicePage(t, { content = "plain model", microphone = true, provider, gate } = {}) {
  const model = Buffer.from(content), vad = Buffer.from("vad");
  const asked = [];
  const host = createServer(async (request, response) => {
    asked.push(request.url);
    const body = request.url === "/vad" ? vad : model;
    response.writeHead(200);
    if (request.url !== "/vad" && gate) { response.write(body.subarray(0, 4)); await gate; response.end(body.subarray(4)); }
    else response.end(body);
  });
  await new Promise(resolve => host.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { host.close(resolve); host.closeAllConnections(); }));
  const base = `http://127.0.0.1:${host.address().port}`;
  const file = (name, data) => ({ file: name + ".gguf", url: `${base}/${name}`, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  const entry = (id, name) => ({ ...file(id, model), id, name, summary: "Test model.", languages: ["de", "en"],
    licence: { name: "CC-BY-4.0", url: "https://example.com/licence" }, source: "https://example.com/source", credit: "Model by Tests." });
  const page = await threadPage(t, create => create("Voice"), provider, undefined, undefined, {
    dictation: { supported: true, models: [entry("one", "Model One"), entry("two", "Model Two")], vad: file("vad", vad),
      workerFile: fileURLToPath(new URL("../dictation/fake-worker.mjs", import.meta.url)) },
    switches: ["--use-fake-device-for-media-stream", ...(microphone ? ["--use-fake-ui-for-media-stream"] : ["--deny-permission-prompts"])],
  });
  await page.evaluate(`window.press = (type, key, options = {}) => document.activeElement.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...options }));
    window.dictate = type => press(type, "D", { ctrlKey: true, shiftKey: true });
    window.stripButton = name => [...q("#dictation-strip").querySelectorAll("button")].find(item => item.textContent.startsWith(name));
    window.draft = value => { q("#prompt").value = value; q("#prompt").dispatchEvent(new Event("input")); q("#prompt").focus(); }; void 0`);
  const state = name => page.until(`q("#dictation").dataset.state === "${name}"`);
  return { ...page, asked, state };
}

test("the first dictation downloads the model once, then text lands in the draft and is never sent", threadBrowser, async t => {
  let open;
  const { evaluate, until, asked, state, home } = await voicePage(t, { gate: new Promise(resolve => { open = resolve; }) });
  await evaluate('draft("Please "); q("#dictation").click()');
  await state("setup");
  assert.match(await evaluate('q("#dictation-strip").innerText'), /Recordings never leave it.*Model by Tests.*CC-BY-4.0/s);
  assert.deepEqual(asked, [], "nothing downloads before the user agrees");
  await evaluate('q("#dictation-download").click()');
  await until('/Downloading Model One/.test(q("#dictation-strip").innerText)');
  // The composer keeps working during the download.
  await evaluate('stripButton("Hide").click()');
  await state("downloading");
  await evaluate('draft("Please say:")');
  open();
  await state("idle");
  await until('/Voice input is ready/.test(document.body.innerText)');
  assert.deepEqual(asked, ["/vad", "/one"]);

  await evaluate('dictate("keydown"); dictate("keyup")');
  await state("recording");
  await until('parseFloat(q("#dictation-strip meter").value) > 0');
  assert.equal(await evaluate('document.activeElement.id'), "prompt", "typing goes on while recording");
  await evaluate('draft("Please do this:")');
  await delay(600);
  await evaluate('dictate("keydown")');
  await until('q("#prompt").value === "Please do this: Öffne pen win."');
  await state("idle");
  assert.equal(await evaluate('document.querySelectorAll(".message.user").length'), 0);
  assert.deepEqual(asked, ["/vad", "/one"], "no more network traffic");
});

test("Escape discards a dictation, holding is push-to-talk and errors stay visible", threadBrowser, async t => {
  const { evaluate, until, state } = await voicePage(t, { content: "slow" });
  await evaluate('q("#dictation").click()');
  await state("setup");
  await evaluate('press("keydown", "Escape")');
  await state("idle");
  await evaluate('q("#dictation").click()');
  await state("setup");
  await evaluate('q("#dictation-download").click()');
  await state("idle");

  await evaluate('draft("Keep this"); q("#dictation").click()');
  await state("recording");
  await evaluate('draft("Keep this edit"); press("keydown", "Escape")');
  await state("idle");
  assert.equal(await evaluate('q("#prompt").value'), "Keep this edit");
  assert.equal(await evaluate('q("#dictation-strip").hidden'), true);

  // Escape also stops the transcription.
  await evaluate('q("#dictation").click()');
  await state("recording");
  await delay(600);
  await evaluate('q("#dictation").click()');
  await state("transcribing");
  await evaluate('q("#prompt").focus(); press("keydown", "Escape")');
  await state("idle");
  await delay(900);
  assert.equal(await evaluate('q("#prompt").value'), "Keep this edit");

  // Holding the shortcut records until it is released.
  await evaluate('dictate("keydown")');
  await state("recording");
  await delay(900);
  await evaluate('dictate("keyup")');
  await until('q("#prompt").value === "Keep this edit Öffne pen win."');

  // Leaving the chat ends the recording; its text waits in the draft.
  await evaluate('draft(""); q("#dictation").click()');
  await state("recording");
  await delay(600);
  await evaluate('q("[data-view=settings]").click()');
  await state("idle");
  assert.equal(await evaluate('q("#prompt").value'), "Öffne pen win.");
});

test("a blocked microphone explains itself and offers the voice settings", threadBrowser, async t => {
  const { evaluate, until, state } = await voicePage(t, { microphone: false });
  await evaluate('q("#dictation").click()');
  await state("setup");
  await evaluate('q("#dictation-download").click()');
  await state("idle");
  await evaluate('q("#dictation").click()');
  await state("error");
  assert.match(await evaluate('q("#dictation-strip [role=alert]").innerText'), /Microphone access is blocked/);
  await evaluate('stripButton("Voice settings").click()');
  await until('!q("[data-settings-panel=voice]").hidden && q("#voice-models").children.length === 2');
});

test("the Voice page manages models, words and a test recording", threadBrowser, async t => {
  const { evaluate, until } = await voicePage(t, { content: "echo" });
  await evaluate('q("[data-view=settings]").click(); q("[data-settings=voice]").click()');
  await until('q("#voice-models").children.length === 2');
  const card = id => `q('.voice-model[data-model="${id}"]')`;
  const action = (id, name) => evaluate(`[...${card(id)}.querySelectorAll("button")].find(item => item.textContent.startsWith("${name}")).click()`);
  assert.equal(await evaluate('q("#voice-test").disabled'), true);
  await action("two", "Download");
  await until(`/In use/.test(${card("two")}.innerText) && !q("#voice-test").disabled`);

  await evaluate(`{ const form = q("#voice-settings"); form.elements.language.value = "de"; form.elements.dictionary.value = "Geist";
    form.elements.projectDictionary.value = "Penguin"; form.elements.trimSilence.click(); }`);
  await until('q("#voice-settings [data-save-status]").textContent === "Saved"');
  await evaluate('q("#voice-test").click()');
  await until('!q("#voice-test-level").hidden');
  await delay(600);
  await evaluate('q("#voice-test").click()');
  await until('/took/.test(q("#voice-test-result").textContent)');
  const heard = JSON.parse((await evaluate('q("#voice-test-result").textContent')).match(/\{.*\}/)[0]);
  assert.deepEqual([heard.language, heard.vocabulary, heard.trimSilence], ["de", ["Penguin", "Geist"], false]);

  await until('!q("#voice-unload").hidden');
  await evaluate('q("#voice-unload").click()');
  await until('q("#voice-unload").hidden');
  await action("two", "Delete");
  await until(`/Download/.test(${card("two")}.innerText) && q("#voice-test").disabled`);
});

test("hook editor defaults to project scope and separates file hooks from desktop hooks", threadBrowser, async t => {
  const { evaluate, until, workspace } = await threadPage(t, async (create, { home }) => {
    await writeFile(join(home, "penguin.json"), JSON.stringify({
      version: 1, hooks: [{ event: "pre_tool", command: "echo hidden-command" }],
    }));
    await create("Hook management");
  }, { get: () => ({}), keyStorage: () => false, key: async () => undefined, save: async () => {} });
  await evaluate('q("#sidebar [data-view=integrations]").click(); q("#integration-hub [data-view=hooks]").click()');
  await until('q("#hooks-list [data-hook-scope=config]")');
  assert.ok(await evaluate('!q("#hooks-list").textContent.includes("hidden-command") && !q("#hooks-list [data-edit]")'));
  await evaluate('q("#add-hook").click()');
  await until('q("#dialog").open');
  assert.equal(await evaluate('q("#dialog [name=scope]:checked").value'), "project");
  assert.ok(await evaluate(`(() => {
    const button = q("#dialog-x").getBoundingClientRect();
    const glyph = q("#dialog-x svg").getBoundingClientRect();
    return Math.abs(button.left + button.right - glyph.left - glyph.right) < 2 &&
      Math.abs(button.top + button.bottom - glyph.top - glyph.bottom) < 2;
  })()`));
  await evaluate('q("#dialog [value=global]").click()');
  assert.match(await evaluate('q("#dialog-body").innerText'), /including untrusted folders/);
  await evaluate('q("#dialog [value=project]").click(); q("#dialog [name=command]").value = "true"; q("#confirm").click()');
  await until('!q("#dialog").open || !q("#dialog-error").hidden');
  assert.equal(await evaluate('q("#dialog-error").textContent'), "");
  await until('q("#hooks-list [data-hook-scope=project]")');
  const settings = JSON.parse(await readFile(join(workspace, ".penguin/settings.json"), "utf8"));
  assert.deepEqual(settings.hooks.map(hook => hook.command), ["true"]);
  assert.ok(await evaluate('q("#hooks-list [data-hook-scope=config]") && !q("#hooks-list [data-hook-scope=global]")'));
});

test("Add provider fetches and filters models while preserving manual IDs", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, create => create("Models"), {
    get: () => ({}), keyStorage: () => false, key: async () => undefined, save: async () => {},
  });
  await evaluate('q("[data-view=settings]").click()');
  await until('q("#add-provider")');
  await evaluate('q("#add-provider").click()');
  await until('q("#dialog").open && q(".provider-fetch")');
  assert.equal(await evaluate('q(".provider-fetch").disabled'), true);
  await evaluate(`
    window.originalFetch = window.fetch;
    window.fetch = (url, opts) => url === "/api/providers/models/discover"
      ? Response.json({ ok: true, models: ["alpha", "beta", "gamma", "delta"], names: { gamma: "Gemini" } })
      : originalFetch(url, opts);
    q("#dialog [name=models]").value = "manual\\nalpha\\nbeta";
    q("#dialog [name=baseUrl]").value = "https://example.org/v1";
    q("#dialog [name=baseUrl]").dispatchEvent(new Event("input", { bubbles: true }));
    q(".provider-fetch").click();
  `);
  await until('q(".provider-picker input[type=search]")');
  assert.equal(await evaluate('q(".provider-results input").checked'), true);
  assert.ok(await evaluate('q(".provider-results input").getBoundingClientRect().left > q(".provider-results span").getBoundingClientRect().right'));
  await evaluate(`
    q(".provider-results input").click();
    const search = q(".provider-picker input[type=search]");
    search.value = "gemini";
    search.dispatchEvent(new Event("input", { bubbles: true }));
  `);
  assert.equal(await evaluate('document.querySelectorAll(".provider-results label:not([hidden])").length'), 1);
  await evaluate('q(".provider-picker button").click()');
  assert.equal(await evaluate('q(".provider-picker button:last-child").textContent'), "Use 3 models");
  await evaluate('q(".provider-picker button:last-child").click()');
  assert.equal(await evaluate('q("#dialog [name=models]").value'), "manual\nbeta\ngamma");
});

test("a short user message keeps a bubble the size of its text", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const chat = await create("Short reply");
    await appendSessionEvent(chat, { type: "user", role: "user", content: "joo" });
    await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "Done." });
  });
  await evaluate('q(".session").click()');
  await until('[...document.querySelectorAll(".message.user .message-actions")].at(-1)?.offsetWidth > 0');
  const box = await evaluate(`(() => {
    const message = [...document.querySelectorAll(".message.user")].at(-1);
    const bubble = message.querySelector(".chat-text, .markdown").getBoundingClientRect();
    const actions = message.querySelector(".message-actions").getBoundingClientRect();
    return { bubble: bubble.width, right: Math.round(bubble.right - actions.right), actions: actions.width };
  })()`);
  assert.ok(box.bubble < 80 && box.bubble < box.actions, JSON.stringify(box));
  assert.ok(Math.abs(box.right) <= 6, "the bubble stays right-aligned with its actions: " + JSON.stringify(box));
});

test("a blank model reply says so and can be regenerated", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const chat = await create("Open the page");
    await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "" });
    await appendSessionEvent(chat, { type: "meta", runtimeState: "completed" });
  });
  await evaluate('q(".session").click()');
  await until('q(".turn-notice[data-state=empty]")?.offsetHeight > 0');
  assert.match(await evaluate('q(".turn-notice[data-state=empty]").innerText'), /sent no answer and no tool call/);
  assert.equal(await evaluate('Boolean(q(".assistant-response [data-run-action=regenerate], .assistant-response .message-actions button"))'), true);
});

test("composer vendor modes follow model capabilities and persist across reload", threadBrowser, async t => {
  const { evaluate, until, reload, send } = await threadPage(t, async create => {
    const chat = await create("Review the release");
    await appendSessionEvent(chat, { type: "meta", runtimeLink: { runtime: "claude", threadId: "fixture" },
      chatSettings: { permissionPreset: "read-only", runtimeSelection: { model: "opus", effort: "default" } } });
  }, undefined, `
    const original = window.fetch;
    window.saves = 0;
    window.fetch = async (path, options) => {
      if (path === "/api/runtimes") {
        const data = await (await original(path, options)).json();
        for (const descriptor of data.descriptors) descriptor.installed = true;
        return Response.json(data);
      }
      if (path.startsWith("/api/runtimes/claude/models")) return Response.json({ models: [
        { id: "opus", name: "Claude Opus", efforts: ["low", "medium", "high"], ultracode: true,
          fast: { note: "Billed as usage credits, not covered by your Claude plan.", unavailable: window.blocked } },
        { id: "sonnet", name: "Claude Sonnet", efforts: ["high"] }
      ] });
      if (path.startsWith("/api/runtimes/codex/models")) return Response.json({ models: [
        { id: "gpt", name: "GPT", defaultModel: true, efforts: ["high"], fast: {} }
      ] });
      if (path === "/api/run") {
        window.submission = JSON.parse(options.body);
        return Response.json({ error: "Fixture stopped" }, { status: 400 });
      }
      const response = await original(path, options);
      if (path.endsWith("/model-selection") && response.ok) saves++;
      return response;
    };
  `);
  await send("Emulation.setDeviceMetricsOverride", { width: 780, height: 850, deviceScaleFactor: 1, mobile: false });
  await evaluate('q(".session").click()');
  await until('q("#runtime").value === "claude"');
  await evaluate('q("#model-picker").open = true');
  await until('q("#picker-fast").offsetWidth > 0');
  assert.match(await evaluate('q("#fast-note").innerText'), /usage credits/);
  assert.match(await evaluate('q("#ultracode-note").innerText'), /stays off under Read Only/);
  assert.equal(await evaluate('q(".picker-mode [aria-checked=true]")'), null);
  await evaluate(`q("#picker-fast").click(); q("#picker-ultracode").click(); q('[data-effort="high"].effort-row').click()`);
  await until("saves === 3");
  await reload('q(".session")');
  await evaluate('if (q("#runtime").value !== "claude") q(".session").click()');
  await until('q("#model-picker summary").ariaLabel?.includes("Fast mode · Ultracode")');
  await evaluate('q("#model-picker").open = true');
  await until('q("#picker-fast").offsetWidth && q("#picker-fast").ariaChecked === "true"');
  assert.equal(await evaluate('q("#picker-ultracode").ariaChecked'), "true");
  assert.ok(await evaluate(`["#permission-picker", "#model-picker", "#send"].every(selector => {
    const rect = q(selector).getBoundingClientRect();
    const row = q(".composer-controls").getBoundingClientRect();
    return rect.top <= row.top + row.height / 2 && rect.bottom >= row.top + row.height / 2 && rect.right <= row.right;
  })`));
  const submit = async () => {
    await evaluate(`q("#model-picker").open = false; q("#prompt").value = "Review";
      q("#prompt").dispatchEvent(new Event("input")); window.submission = null`);
    await until('!q("#send").disabled');
    await evaluate('q("#send").click()');
    await until("window.submission");
    return evaluate("submission.runtimeSelection");
  };
  assert.deepEqual(await submit(), { model: "opus", effort: "high", fast: true, ultracode: true });
  await until('!q("#runtime").disabled');
  await reload('q(".session")');
  await evaluate('window.blocked = "Account limit reached"; if (q("#runtime").value !== "claude") q(".session").click()');
  await until('q("#model-picker summary").ariaLabel?.includes("Fast mode · Ultracode")');
  assert.deepEqual(await submit(), { model: "opus", effort: "high", ultracode: true });
  await until('!q("#runtime").disabled');
  await evaluate('q("#model-picker").open = true');
  await until('q("#picker-fast").disabled && q("#fast-note").innerText.includes("Account limit reached")');
  assert.deepEqual(await submit(), { model: "opus", effort: "high", ultracode: true });
  await until('!q("#runtime").disabled');
  await evaluate('q("#model-picker").open = true');
  await until('q(\'[data-model="sonnet"]\')?.disabled === false');
  await evaluate('q(\'[data-model="sonnet"]\').click()');
  assert.ok(await evaluate('!q("#picker-fast").offsetWidth && !q("#picker-ultracode").offsetWidth'));
  await evaluate('q(\'.runtime-tab[data-runtime="codex"]\').click()');
  await until('q("#codex-model").value === "gpt"');
  assert.ok(await evaluate('q("#picker-fast").offsetWidth && q("#picker-fast").ariaChecked === "false" && !q("#picker-ultracode").offsetWidth'));
});

test("secret answers stay masked in place and leave no copy after a decision", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, create => create("Secrets"), {
    get: () => ({ defaults: { enterToSend: true, duringRunMode: "queue", queueAfterRun: true } }),
    key: async () => undefined, keyStorage: () => false, save: async () => {},
  });
  await evaluate('q(".session").click()');
  await until('q(".session-row[aria-current]")');
  await evaluate(`const original = window.fetch;
    window.requests = []; window.run = null; window.logs = [];
    for (const level of ["log", "warn", "error"]) {
      const write = console[level];
      console[level] = (...args) => { logs.push(args.map(String).join(" ")); write(...args); };
    }
    window.stored = storage => Object.keys(storage).map(key => key + "=" + storage.getItem(key));
    window.secretTraces = value => ({
      html: document.documentElement.outerHTML.includes(value),
      attributes: [...document.querySelectorAll("*")].flatMap(node =>
        [...node.attributes].map(attribute => node.localName + "[" + attribute.name + "]=" + attribute.value))
        .filter(text => text.includes(value)),
      local: stored(localStorage).filter(text => text.includes(value)),
      session: stored(sessionStorage).filter(text => text.includes(value)),
      logs: logs.filter(text => text.includes(value)),
      draft: q("#prompt").value.includes(value),
    });
    window.emit = (type, data) => run.emit(type, data);
    window.fetch = (path, options) => {
      if (path === "/api/run") return new Response(new ReadableStream({ start(controller) {
        const write = (type, data) => controller.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
        const body = JSON.parse(options.body);
        run = { emit: write, close: () => controller.close() };
        write("started", { id: "secret-run", kind: "chat", sessionId: body.session, projectId: body.projectId, guidance: { mode: "queued" } });
        write("session", body.session);
        write("steer_ready", {});
      } }));
      if (path === "/api/approval") {
        const body = JSON.parse(options.body);
        requests.push(body);
        return new Promise(resolve => { window.releaseApproval = () => resolve(Response.json({ decided: true })); });
      }
      return original(path, options);
    };
    q("#prompt").value = "Ask for a secret";
    q("#prompt").dispatchEvent(new Event("input"));`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('Boolean(window.run)');

  const form = id => `#approval form[data-request-id="${id}"]`;
  const secret = "fixture-secret-value-42";
  const ask = id => evaluate(`emit("approval", { id: ${JSON.stringify(id)}, kind: "input", form: "secrets", tool: "Secrets for this chat",
    args: { questions: [{ id: "TOKEN", header: "TOKEN", isSecret: true, question: "API token" }] } })`);
  await ask("secret-1");
  await until(`q('${form("secret-1")} .secret-field input')`);
  await evaluate(`window.submits = 0; q('${form("secret-1")}').addEventListener("submit", () => submits++);`);
  assert.deepEqual(await evaluate(`(() => {
    const panel = q('${form("secret-1")}');
    const input = panel.querySelector(".secret-field input"), toggle = panel.querySelector(".secret-toggle");
    return { type: input.type, value: input.value, label: toggle.getAttribute("aria-label"), toggleType: toggle.type,
      labelledBy: input.labels[0]?.textContent ?? "", toggleInLabel: Boolean(input.labels[0]?.querySelector("button")),
      requests: requests.length };
  })()`), { type: "password", value: "", label: "Show value", toggleType: "button", labelledBy: "API token",
    toggleInLabel: false, requests: 0 });

  // The eye keeps the value, the focus and the selection, and the value stays out of the DOM.
  await evaluate(`(() => {
    const input = q('${form("secret-1")} .secret-field input');
    input.focus(); input.value = ${JSON.stringify(secret)}; input.setSelectionRange(2, 5, "backward");
    q('${form("secret-1")} .secret-toggle').click();
  })()`);
  const shown = await evaluate(`(() => {
    const panel = q('${form("secret-1")}'), input = panel.querySelector(".secret-field input");
    return { type: input.type, value: input.value, label: panel.querySelector(".secret-toggle").getAttribute("aria-label"),
      focused: document.activeElement === input, selection: [input.selectionStart, input.selectionEnd, input.selectionDirection],
      traces: secretTraces(${JSON.stringify(secret)}), requests: requests.length };
  })()`);
  assert.equal(shown.type, "text");
  assert.equal(shown.value, secret);
  assert.equal(shown.label, "Hide value");
  assert.equal(shown.focused, true);
  assert.deepEqual(shown.selection, [2, 5, "backward"]);
  assert.deepEqual(shown.traces, { html: false, attributes: [], local: [], session: [], logs: [], draft: false });
  assert.equal(shown.requests, 0);

  // Enter, Space and the card's D and A shortcuts on the eye never send a decision.
  const press = async (key, code, windowsVirtualKeyCode, text) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode, ...(text ? { text } : {}) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  };
  const toggleState = () => evaluate(`(() => {
    const panel = q('${form("secret-1")}'), input = panel.querySelector(".secret-field input");
    return { type: input.type, value: input.value, label: panel.querySelector(".secret-toggle").getAttribute("aria-label"), requests: requests.length };
  })()`);
  await evaluate(`q('${form("secret-1")} .secret-toggle').focus()`);
  await press("Enter", "Enter", 13, "\r");
  assert.deepEqual(await toggleState(), { type: "password", value: secret, label: "Show value", requests: 0 });
  await evaluate(`q('${form("secret-1")} .secret-toggle').focus()`);
  await press(" ", "Space", 32, " ");
  assert.deepEqual(await toggleState(), { type: "text", value: secret, label: "Hide value", requests: 0 });
  await evaluate(`q('${form("secret-1")} .secret-toggle').focus()`);
  await press("d", "KeyD", 68, "d");
  await press("a", "KeyA", 65, "a");
  assert.deepEqual(await toggleState(), { type: "text", value: secret, label: "Hide value", requests: 0 });
  assert.equal(await evaluate("submits"), 0, "the eye never submits the form");

  // Submit masks at once; the answer goes in the request and nowhere else.
  await evaluate(`q('${form("secret-1")} .primary').click()`);
  await until("requests.length === 1");
  const pending = await evaluate(`(() => {
    const panel = q('${form("secret-1")}');
    return { type: panel.querySelector(".secret-field input").type,
      label: panel.querySelector(".secret-toggle").getAttribute("aria-label"),
      toggleDisabled: panel.querySelector(".secret-toggle").disabled,
      actionsDisabled: [...panel.querySelectorAll(".row-actions button")].every(node => node.disabled),
      answers: requests[0].answers };
  })()`);
  assert.equal(pending.type, "password");
  assert.equal(pending.label, "Show value");
  assert.equal(pending.toggleDisabled, true);
  assert.equal(pending.actionsDisabled, true);
  assert.deepEqual(pending.answers, { TOKEN: [secret] });
  await evaluate("releaseApproval()");
  await until(`q('${form("secret-1")}').hidden`);
  assert.deepEqual(await evaluate(`(() => {
    const panel = q('${form("secret-1")}'), input = panel.querySelector(".secret-field input");
    return { value: input.value, type: input.type, traces: secretTraces(${JSON.stringify(secret)}) };
  })()`), { value: "", type: "password", traces: { html: false, attributes: [], local: [], session: [], logs: [], draft: false } });

  // A decline masks too and sends no answer.
  const declined = secret + "-declined";
  await ask("secret-2");
  await until(`q('${form("secret-2")} .secret-field input')`);
  await evaluate(`(() => {
    const panel = q('${form("secret-2")}'), input = panel.querySelector(".secret-field input");
    input.focus(); input.value = ${JSON.stringify(declined)};
    panel.querySelector(".secret-toggle").click();
    panel.querySelector('[data-action="deny"]').click();
  })()`);
  await until("requests.length === 2");
  assert.deepEqual(await evaluate(`(() => {
    const panel = q('${form("secret-2")}');
    return { type: panel.querySelector(".secret-field input").type,
      toggleDisabled: panel.querySelector(".secret-toggle").disabled, answers: "answers" in requests[1] };
  })()`), { type: "password", toggleDisabled: true, answers: false });
  await evaluate("releaseApproval()");
  await until(`q('${form("secret-2")}').hidden`);
  assert.deepEqual(await evaluate(`(() => {
    const input = q('${form("secret-2")} .secret-field input');
    return { value: input.value, traces: secretTraces(${JSON.stringify(declined)}) };
  })()`), { value: "", traces: { html: false, attributes: [], local: [], session: [], logs: [], draft: false } });

  // The auto-deny countdown empties and re-masks a visible value and closes the form.
  const expiring = "fixture-expiring-secret";
  await evaluate(`emit("approval", { id: "secret-3", kind: "input", form: "secrets", tool: "Secrets for this chat",
    expiresAt: Date.now() + 60000, args: { questions: [{ id: "TOKEN", header: "TOKEN", isSecret: true, question: "API token" }] } })`);
  await until(`q('${form("secret-3")} .secret-field input')`);
  await evaluate(`(() => {
    const panel = q('${form("secret-3")}'), input = panel.querySelector(".secret-field input");
    input.focus(); input.value = ${JSON.stringify(expiring)};
    panel.querySelector(".secret-toggle").click();
    panel.querySelector(".approval-countdown").dataset.expiresAt = String(Date.now() - 1);
  })()`);
  await until(`q('${form("secret-3")} .approval-countdown').textContent === "Expired"`);
  assert.deepEqual(await evaluate(`(() => {
    const panel = q('${form("secret-3")}'), input = panel.querySelector(".secret-field input");
    return { type: input.type, value: input.value, label: panel.querySelector(".secret-toggle").getAttribute("aria-label"),
      describes: q("#" + panel.querySelector(".secret-toggle").getAttribute("aria-describedby")).textContent,
      fieldDisabled: input.disabled && panel.querySelector(".secret-toggle").disabled,
      actionsDisabled: [...panel.querySelectorAll(".row-actions button")].every(node => node.disabled),
      error: panel.querySelector(".approval-error").textContent, requests: requests.length };
  })()`), { type: "password", value: "", label: "Show value", describes: "API token", fieldDisabled: true, actionsDisabled: true,
    error: "This request expired. Ask the agent to try again.", requests: 2 });
  await evaluate(`q('${form("secret-3")} .primary')?.click()`);
  assert.equal(await evaluate("requests.length"), 2);

  await evaluate('emit("finished", { code: 0 }); run.close()');
});

test("background delivery renders saved and live helper results outside user bubbles", threadBrowser, async t => {
  const content = "[Code Penguin] A background task has finished. This message is from Code Penguin, not from the user.\n{}";
  const { evaluate, until } = await threadPage(t, async create => {
    const session = await create("Review the changes");
    const save = (role, content, extra) => appendSessionEvent(session, { type: role, role, content, ...extra });
    await save("user", "Check the changes and run the tests.");
    const names = ["Review", "Tests", "Documentation"];
    await save("assistant", "", { tool_calls: names.map(name => ({ id: "call-" + name, name: "delegate_task",
      args: { title: name, task: name, target: { runtime: "codex", model: "gpt-6.2-sol", effort: "high" } } })) });
    for (const name of names) {
      await save("tool", JSON.stringify({ taskId: "id-" + name, name, status: "running", runtime: "codex", model: "gpt-6.2-sol" }),
        { tool_call_id: "call-" + name });
    }
    await save("user", content, { background: { taskIds: ["id-Review", "id-Tests"], outcomes: [
      { id: "id-Review", status: "completed", summary: "No issues found." },
      { id: "id-Tests", status: "failed", error: "Test database unavailable." },
    ] } });
    await save("assistant", "The review passed. The tests need a database connection.");
  });
  await evaluate('q(".session").click()');
  await until('q(".helper-delivery")');
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".helper-worker")].map(row => row.dataset.state)'),
    ["completed", "failed", "stopped"]);
  assert.ok(await evaluate(`q(".worker-background").checkVisibility() && q(".worker-target").textContent==="gpt-6.2-sol · high" &&
    !q(".helper-delivery").open && !q(".helper-delivery button") && !q("#messages").textContent.includes("[Code Penguin]") &&
    document.querySelectorAll("#messages .message.user").length===1`));
  assert.equal(await evaluate('q(".helper-delivery summary").textContent'), "Code Penguin delivered 2 helper results");
  await evaluate('q(".helper-delivery summary").click()');
  assert.match(await evaluate('q(".helper-delivery").innerText'), /Review · completed\s+No issues found.*Tests · failed\s+Test database unavailable/s);
  await evaluate(`const original=window.fetch;
    window.fetch=(path,opts)=>path!=="/api/run" ? original(path,opts) : Promise.resolve(new Response(new ReadableStream({start(c){
      window.emit=(type,data)=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data})+"\\n"));
      emit("started",{id:"live"}); emit("turn_start",{turnId:"t",cause:"prompt"});
      emit("message",{turnId:"t",role:"user",content:"Retry"});
      emit("agent_started",{id:"retry",turnId:"t",name:"Retry tests",status:"running",background:true,task:"Retry"});
      emit("background",{action:"waiting",running:1});
    }})));
    q("#prompt").value="Retry";q("#prompt").dispatchEvent(new Event("input"))`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q("#run-status").textContent==="Waiting for background tasks"');
  await evaluate(`emit("agent_finished",{id:"retry",status:"completed"});
    emit("background",{action:"delivered",taskIds:["retry"]})`);
  await until('q("#run-status").textContent==="Waiting for the model…"');
  await evaluate(`emit("message",{role:"user",turnId:"wake",content:${JSON.stringify(content)},
    background:{taskIds:["retry"],outcomes:[{id:"retry",status:"completed",summary:"Tests passed."}]}})`);
  await until('document.querySelectorAll(".helper-delivery").length===2');
  assert.equal(await evaluate('q("[data-turn-id=wake] summary").textContent'), "Code Penguin delivered 1 helper result");
  assert.ok(await evaluate('!q("[data-turn-id=wake] .user") && !q("#messages").textContent.includes("[Code Penguin]")'));
});

async function linkConversation(t) {
  const page = await threadPage(t, async create => {
    const session = await create("Project resources");
    const save = (role, content) => appendSessionEvent(session, { type: role, role, content });
    await save("user", "Check github.com/kingpinisroot and example.org/docs.");
    await save("assistant", "See **project resources** at https://gitlab.com/explore and developer.mozilla.org/docs.\n\nKeep `example.org` in code.\n\n```text\nexample.org\n```");
  });
  await page.evaluate('q(".session").click()');
  await page.until('q(".assistant-response .code-block")');
  return page;
}

test("link chips in messages and draft preserve text and skip code", threadBrowser, async t => {
  const { evaluate, until } = await linkConversation(t);
  const draft = "Compare github.com/kingpinisroot and npmjs.com/package/marked. `example.org`\n\n```text\nexample.org\n```";
  await evaluate(`q("#prompt").value = ${JSON.stringify(draft)}; q("#prompt").dispatchEvent(new Event("input", { bubbles: true }))`);
  await until('document.querySelectorAll("#draft-links a").length === 2');
  assert.equal(await evaluate('q("#prompt").value'), draft);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#messages .chat-link")].map(a => a.textContent)'),
    ["GitHub/kingpinisroot", "example.org/docs", "GitLab/explore", "MDN/docs"]);
  assert.ok(await evaluate(`q(".user .chat-link").title === "https://github.com/kingpinisroot" &&
    q(".user .chat-link").rel === "noopener noreferrer" && !q("code .chat-link")`));
});

test("find in chat navigates matches and clears highlights", threadBrowser, async t => {
  const { evaluate, until, send } = await linkConversation(t);
  const key = (key, options = {}) => evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown",
    { bubbles: true, cancelable: true, key: ${JSON.stringify(key)}, ...${JSON.stringify(options)} }))`);
  await evaluate('q("#prompt").value = "docs"; q("#prompt").focus()');
  await key("f", { ctrlKey: true });
  assert.ok(await evaluate('document.activeElement === q("#chat-find input")'));
  await send("Input.insertText", { text: "docs" });
  await until('q("#chat-find output").textContent === "1 of 2"');
  await key("Enter");
  assert.equal(await evaluate('q("#chat-find output").textContent'), "2 of 2");
  await key("Enter", { shiftKey: true });
  assert.equal(await evaluate('q("#chat-find output").textContent'), "1 of 2");
  await key("Escape");
  assert.ok(await evaluate('q("#chat-find").hidden && !CSS.highlights.has("chat-results") && !q("mark.chat-result")'));
  await evaluate('window.Highlight = undefined');
  await key("f", { metaKey: true });
  await send("Input.insertText", { text: "docs" });
  await until('document.querySelectorAll("mark.chat-result").length === 2');
  await key("ArrowUp");
  assert.equal(await evaluate('q("#chat-find output").textContent'), "2 of 2");
  await key("Escape");
  assert.ok(await evaluate('!q("mark.chat-result") && q(".user .chat-link:last-of-type").textContent === "example.org/docs"'));
});

async function gitPanelPage(t) {
  let git, remote;
  const page = await threadPage(t, async (create, { workspace, home }) => {
    const { setProjectTrust } = await import("../../src/config/index.ts");
    await setProjectTrust(home, workspace, true);
    git = (...args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
    remote = join(home, "origin.git");
    git("init", "-q", "-b", "feature");
    git("init", "-q", "--bare", remote);
    git("remote", "add", "origin", remote);
    git("config", "user.name", "Tester");
    git("config", "user.email", "tester@example.org");
    await writeFile(join(workspace, "README.md"), "# Penguin\n");
    await create("Update project documentation");
  });
  await page.evaluate('q("#workbench-toggle").click(); q("#tab-diffs").click()');
  await page.until('q(".wb-git-file .wb-git-index")?.ariaLabel === "Stage README.md"');
  return { ...page, git, remote };
}

async function stageReadme({ evaluate, until }) {
  await until('q(".wb-git-file .wb-git-index:enabled") && (q(".wb-git-file .wb-git-index").click(), true)');
  await until('q(".wb-git textarea:enabled") && q(".wb-git-file .wb-git-index")?.textContent === "Unstage"');
  await evaluate(`const message = q(".wb-git textarea"); message.value = "Document setup";
    message.dispatchEvent(new Event("input"))`);
}

test("Git panel stages, unstages and commits with the keyboard", threadBrowser, async t => {
  const page = await gitPanelPage(t);
  const { evaluate, until, git } = page;
  assert.ok(await evaluate('q(".wb-git textarea").disabled'));
  await evaluate('q(".wb-git-actions .wb-git-index").click()');
  await until('q(".wb-git textarea:enabled")');
  assert.equal(git("diff", "--cached", "--name-only"), "README.md");
  await until('q(".wb-git-file .wb-git-index:enabled") && (q(".wb-git-file .wb-git-index").click(), true)');
  await until('q(".wb-git-file .wb-git-index")?.textContent === "Stage"');
  await stageReadme(page);
  await evaluate('message.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }))');
  await until('q(".wb-git-feedback").textContent.startsWith("Committed ") && q(".wb-git textarea").disabled');
  assert.equal(await evaluate('message.value'), "");
  assert.equal(git("log", "-1", "--format=%s"), "Document setup");
  assert.equal(await evaluate('q(".wb-git-feedback").textContent'), "Committed " + git("rev-parse", "HEAD").slice(0, 12));
});

test("Git panel previews a push before updating the local bare remote", threadBrowser, async t => {
  const { git, remote, evaluate, until } = await gitPanelPage(t);
  git("add", "README.md");
  git("commit", "-qm", "Document setup");
  await evaluate('q(".wb-git-actions button:nth-child(2)").click()');
  await until('q("#dialog").open && q(".wb-git-commits")');
  const preview = await evaluate('q("#dialog-body").innerText');
  assert.match(preview, /feature → origin\/feature[\s\S]*upstream[\s\S]*Document setup/);
  assert.ok(preview.includes(remote));
  assert.equal(git("--git-dir", remote, "branch", "--list"), "");
  await evaluate('q("#confirm").click()');
  await until('q(".wb-git-feedback").textContent.includes("Pushed")');
  assert.equal(git("--git-dir", remote, "rev-parse", "feature"), git("rev-parse", "HEAD"));
  await until('q("#panel-diffs .wb-heading").textContent.includes("0 ahead · 0 behind")');
});

test("Git panel displays hook_failed output as text and keeps the commit draft", threadBrowser, async t => {
  const page = await gitPanelPage(t);
  await writeFile(join(page.workspace, ".git/hooks/pre-commit"), "#!/bin/sh\necho '<img src=x> blocked' >&2\nexit 1\n", { mode: 0o755 });
  await stageReadme(page);
  await page.evaluate('q(".wb-git-actions button").click()');
  await page.until('q(".wb-git-feedback details pre")');
  assert.match(await page.evaluate('q(".wb-git-feedback pre").textContent'), /<img src=x> blocked/);
  assert.ok(await page.evaluate('!q(".wb-git-feedback img") && message.value === "Document setup" && !message.disabled'));
});

test("Git panel confirms edited pull request fields and opens the comparison externally", threadBrowser, async t => {
  const { evaluate, until } = await gitPanelPage(t);
  await evaluate(`const originalFetch = window.fetch;
    window.prCalls = [];
    window.fetch = async (url, options) => {
      if (url !== "/api/git/pull-request") return originalFetch(url, options);
      const input = JSON.parse(options.body);
      prCalls.push(input);
      const preview = { via: "browser", head: "feature", base: "main", title: "Setup", body: "Instructions", needsPush: false };
      return Response.json({ projectId: input.projectId, preview,
        ...(input.confirm ? { created: false, via: "browser", url: "https://example.invalid/compare" } : {}) });
    };
    document.addEventListener("click", event => {
      const link = event.target.closest(".wb-git-feedback a");
      if (!link) return;
      event.preventDefault();
      window.comparison = [link.href, link.target, link.rel];
    }, true);
    q(".wb-git-actions button:nth-child(3)").click()`);
  await until('q("#dialog").open && q("#dialog-body [name=title]")?.value === "Setup"');
  await evaluate(`q("#dialog-body [name=base]").value = "stable";
    q("#dialog-body [name=title]").value = "Edited";
    q("#dialog-body [name=body]").value = "Updated instructions";
    q("#confirm").click()`);
  await until("window.comparison");
  assert.deepEqual(await evaluate("comparison"), ["https://example.invalid/compare", "_blank", "noopener noreferrer"]);
  assert.deepEqual(await evaluate("prCalls[1]"), { projectId: await evaluate("prCalls[0].projectId"),
    confirm: true, base: "stable", title: "Edited", body: "Updated instructions" });
});

test("Worktree creation explains restricted and non-Git projects", threadBrowser, async t => {
  const { evaluate, until, home, workspace, reload } = await threadPage(t, create => create("Regular chat"));
  assert.equal(await evaluate('q("#new-worktree").disabled && q("#new-worktree").title'), "Trust this project to create a worktree.");
  const { setProjectTrust } = await import("../../src/config/index.ts");
  await setProjectTrust(home, workspace, true);
  await reload();
  await until('q("#new-worktree").disabled && q("#new-worktree").title.includes("not a Git repository")');
  assert.equal(await evaluate('q("#new").disabled'), false);
});

test("Worktree chats follow the branch, isolate staging and require confirmation before discarding changes", threadBrowser, async t => {
  const previous = process.env.XDG_DATA_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previous;
  });
  const { root, git, evaluate, until, send } = await gitPanelPage(t);
  process.env.XDG_DATA_HOME = join(root, "data");
  git("add", "README.md");
  git("commit", "-qm", "Initial commit");
  await evaluate('q("#new-worktree").click()');
  await until('q("#dialog").open && !q("#confirm").disabled && q("#dialog-body").textContent.includes("feature")');
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open && !q("#chat-worktree").hidden && q(".session .worktree-badge")');
  const [branch, path] = await evaluate('[q("#chat-worktree").textContent, q("#chat-worktree").title]');
  assert.match(branch, /^penguin\//);
  assert.ok(path.startsWith(join(root, "data") + "/"));
  assert.equal(await evaluate('q(".session .worktree-badge").title'), path);
  await until('q("#panel-diffs .wb-heading").textContent.startsWith(q("#chat-worktree").textContent)');
  await writeFile(join(path, "README.md"), "# Worktree\n");
  await until('q(".wb-git-file .wb-git-index")?.ariaLabel === "Stage README.md"');
  await stageReadme({ evaluate, until });
  assert.equal(git("diff", "--cached", "--name-only"), "");
  assert.equal(git("-C", path, "diff", "--cached", "--name-only"), "README.md");
  await evaluate('q("#delete").click()');
  await until('q("#dialog").open && q("#dialog-body").textContent.includes("Git branches are kept")');
  await evaluate('q("#cancel").click()');
  await evaluate(`q('#chat-actions [data-chat-action="remove-worktree"]').click()`);
  await until('q("#dialog-title").textContent === "Remove worktree?"');
  await evaluate('q("#confirm").click()');
  await until('q("#confirm.thread-delete:enabled")?.textContent === "Discard changes and remove worktree"');
  assert.ok(existsSync(path));
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open && q("#chat-worktree").hidden && q("#panel-diffs .wb-heading").textContent.startsWith("feature")');
  assert.equal(existsSync(path), false);
  assert.equal(git("branch", "--list", branch), branch);
});

async function stageCScreenshots({ send, evaluate }, name, target) {
  if (!process.env.PENGUIN_STAGE_C_REPORT) return;
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
  for (const value of ["light", "dark"]) {
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
    await evaluate(`q(${JSON.stringify(target)}).scrollIntoView({block:"center", behavior:"instant"})`);
    await delay(250);
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(process.env.PENGUIN_STAGE_C_REPORT, `0.6.0-stage-c-${name}-${value}.png`), Buffer.from(data, "base64"));
  }
}

test("Stage C question choices, skip and Git approvals", threadBrowser, async t => {
  const page = await threadPage(t, async create => { await create("Release notes"); });
  const { evaluate, until } = page;
  await evaluate(`const originalFetch = window.fetch, decisions = [];
    window.fetch = (path, opts) => {
      if (path === "/api/run") return new Response(new ReadableStream({ start(c) {
        window.emit = (type, data) => c.enqueue(new TextEncoder().encode(JSON.stringify({type,data,at:Date.now()})+"\\n"));
        emit("started", {id:"run"});
        emit("turn_start", {turnId:"s:0",cause:"prompt"});
        emit("message", {turnId:"s:0",role:"user",content:"Prepare release notes"});
        emit("message_start", {turnId:"s:0",responseId:"r1"});
      }}));
      if (path === "/api/approval") {
        const decision = JSON.parse(opts.body);
        decisions.push(decision);
        emit("approval_closed", decision);
        return Response.json({});
      }
      return originalFetch(path,opts);
    };
    q("#prompt").value="Prepare release notes"; q("#composer").requestSubmit()`);
  await until('typeof emit === "function"');
  const ask = async (tool, args, extra = {}) => {
    await evaluate(`emit("approval", ${JSON.stringify({ id: tool, tool, args, canRemember: false, ...extra })})`);
    await until('q("#approval form")');
  };
  const submit = async action => {
    await evaluate(`q("#approval [data-action=${action}]").click()`);
    await until('!q("#approval form")');
  };
  const options = [{ label: "Desktop", description: "Include the workbench changes" }, { label: "CLI" }];
  await ask("Question", { questions: [
    { id: "q1", question: "Which platform comes first?", options, isOther: true },
    { id: "q2", question: "Which sections should I include?", options, multiSelect: true, isOther: true },
  ] }, { kind: "input", form: "questions" });
  assert.equal(await evaluate('q("#approval form").checkValidity()'), false);
  await evaluate(`q("#approval input[type=radio]").click(); q("#approval input[type=checkbox]").click();
    const other = q("#approval fieldset:last-of-type input[type=text]");
    other.value="Integrations"; other.dispatchEvent(new Event("input"))`);
  await stageCScreenshots(page, "questions", "#approval form");
  await submit("allow");
  assert.deepEqual(await evaluate("decisions[0].answers"), { q1: ["Desktop"], q2: ["Desktop", "Integrations"] });
  await ask("Follow-up", { questions: [{ id: "free", question: "Any other details?" }] }, { kind: "input", form: "questions" });
  assert.equal(await evaluate('q("#approval [data-action=deny]").textContent'), "Skip");
  await submit("deny");
  assert.equal(await evaluate("decisions[1].allow"), false);
  await ask("git_commit", { branch: "release", message: "Document keyboard shortcuts", files: [{ status: "M", path: "README.md" }],
    stat: { files: 1, additions: 12, deletions: 2 } });
  assert.match(await evaluate('q("#approval").innerText'), /README.md/);
  await stageCScreenshots(page, "commit", "#approval form");
  await submit("deny");
  for (const tool of ["git_push", "git_pull_request"]) {
    await ask(tool, tool === "git_push" ?
      { branch: "release", remote: "origin", url: "https://example.org/project", remoteBranch: "release", ahead: 1, behind: 0, setsUpstream: false, commits: [] } :
      { head: "release", base: "main", title: "Release notes", body: "Document keyboard shortcuts", commits: 1, via: "browser" }, { always: true });
    assert.ok(await evaluate('q("#approval .approval-warning") && !q("#approval [data-action=always-allow], #approval [data-action=allow-run]")'));
    await stageCScreenshots(page, tool.slice(4), "#approval form");
    await submit("deny");
  }
  await evaluate(`const pr={id:"pr",name:"git_pull_request",args:{},turnId:"s:0"};
    window.open=()=>{window.opened=true};
    emit("tool_start",pr);
    emit("tool_end",{...pr,tool:pr.name,result:{via:"browser",url:"https://example.org/compare/main...release"}})`);
  await until('q("[data-call-id=pr] a.activity-source")');
  assert.equal(await evaluate('q("[data-call-id=pr] a.activity-source").href'), "https://example.org/compare/main...release");
  assert.equal(await evaluate("Boolean(window.opened)"), false);
});

test("Stage C shortcut recording and wallpaper import", threadBrowser, async t => {
  const page = await threadPage(t, async (create, { home }) => {
    await create("Preferences");
    await writeFile(join(home, "shortcuts.json"), JSON.stringify({ sidebar: "Mod+j", send: "Mod+x", search: "Mod+u" }));
  });
  const { evaluate, until } = page;
  assert.ok(await evaluate('q("#menu").title.includes("Ctrl+J")'));
  assert.equal(await evaluate('q("[data-command=send] kbd").textContent'), "Enter");
  await evaluate(`const originalFetch = window.fetch, writes = [];
    const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
    const gradient = ctx.createLinearGradient(0,0,300,150);
    gradient.addColorStop(0,"#2667ad"); gradient.addColorStop(.5,"#80c9bc"); gradient.addColorStop(1,"#e49970");
    ctx.fillStyle=gradient; ctx.fillRect(0,0,300,150);
    const image = canvas.toDataURL(), theme = "body { display:none; background:url("+image+") }";
    window.fetch = (path, opts) => {
      if (path === "/api/wallpaper") writes.push(JSON.parse(opts.body || "{}"));
      return originalFetch(path,opts);
    };
    q("[data-view=settings]").click(); q("[data-settings=shortcuts]").click();
    window.recordKey = key => { const b=q("[data-command=sidebar] button"); b.click();
      b.dispatchEvent(new KeyboardEvent("keydown",{key,ctrlKey:true,bubbles:true,cancelable:true})) };
    recordKey("u")`);
  assert.match(await evaluate('q("#shortcut-status").textContent'), /already assigned/);
  assert.equal(await evaluate('q("[data-command=send] button")'), null);
  await evaluate('recordKey("g")');
  await until('q("#menu").title.includes("Ctrl+G")');
  assert.deepEqual(JSON.parse(await readFile(join(page.home, "shortcuts.json"), "utf8")), { sidebar: "Mod+g", search: "Mod+u" });
  await stageCScreenshots(page, "shortcuts", "[data-command=sidebar]");
  await evaluate('q("#shortcuts-open").click()');
  await until('q("#dialog-body .shortcut-list kbd")?.textContent === "Ctrl+G"');
  await evaluate('q("#confirm").click(); q("[data-command=sidebar] button:last-child").click()');
  await until('q("#menu").title.includes("Ctrl+B")');
  await evaluate('recordKey("g")');
  await until('q("#menu").title.includes("Ctrl+G")');
  await evaluate('q("#reset-shortcuts").click()');
  await until('q("#menu").title.includes("Ctrl+B")');
  await evaluate(`q("[data-settings=interface]").click();
    const transfer = new DataTransfer(); transfer.items.add(new File([theme],"sample.css"));
    q("#wallpaper-file").files=transfer.files; q("#wallpaper-file").dispatchEvent(new Event("change"))`);
  await until('q("#chat").classList.contains("has-wallpaper")');
  assert.ok(await evaluate('writes.at(-1).input === theme && getComputedStyle(document.body).display !== "none" && getComputedStyle(q("#chat"),"::before").backgroundImage.includes("blob:")'));
  await stageCScreenshots(page, "wallpaper", "#wallpaper-controls");
  await evaluate('q("#wallpaper-dim").value=55; q("#wallpaper-dim").dispatchEvent(new Event("change"))');
  await until('writes.at(-1).dim === 55 && !q("#wallpaper-controls").disabled');
  await evaluate('q("#wallpaper-remove").click()');
  await until('q("#wallpaper-options").hidden');
});

test("Stage C hunk selection reloads stale diffs and excludes binary patches", threadBrowser, async t => {
  const { evaluate, until } = await gitPanelPage(t);
  await evaluate(`const originalFetch = window.fetch, submissions = [];
    let reads=0;
    window.fetch = async (path,opts) => {
      if (path.startsWith("/api/git/diff?")) {
        const projectId = new URL(path,location.origin).searchParams.get("projectId");
        return Response.json({projectId,hash:"revision"+(++reads),binary:reads>2,patch:"@@ -1 +1 @@\\n-old\\n+new\\n"});
      }
      if (path === "/api/git/stage-hunks") {
        submissions.push(JSON.parse(opts.body));
        return submissions.length===1 ? Response.json({code:"diff_changed"},{status:409}) : Response.json({});
      }
      return originalFetch(path,opts);
    }; q(".wb-git-file .wb-row").click()`);
  await until('q(".wb-patch button")');
  await evaluate('q(".wb-patch .wb-plus input").click(); q(".wb-patch button").click()');
  await until('reads===2 && q(".wb-patch button")');
  assert.deepEqual(await evaluate('submissions[0].hunks'), [{ index: 0, lines: [1] }]);
  assert.equal(await evaluate('submissions[0].diffHash'), "revision1");
  await evaluate('q(".wb-patch button").click()');
  await until('reads===3 && q(".wb-patch") && !q(".wb-patch button")');
  assert.deepEqual(await evaluate('submissions[1].hunks'), [{ index: 0 }]);
});

test("Stage C Git panel stages and unstages a real hunk", threadBrowser, async t => {
  const { evaluate, until, workspace, git } = await gitPanelPage(t);
  git("add", "README.md");
  git("commit", "-qm", "Initial documentation");
  await writeFile(join(workspace, "README.md"), "# Penguin\n\nSetup\n");
  await evaluate('q("#diffs-refresh").click()');
  await until('q(".wb-git-file .wb-row")?.dataset.status === "M"');
  await evaluate('q(".wb-git-file .wb-row").click()');
  await until('q(".wb-patch button")?.textContent === "Stage hunk"');
  await evaluate('q(".wb-patch button").click()');
  await until('q(".wb-git-file .wb-git-index")?.textContent === "Unstage"');
  assert.equal(git("show", ":README.md"), "# Penguin\n\nSetup");
  await evaluate('q(".wb-git-file .wb-row").click()');
  await until('q(".wb-patch button")?.textContent === "Unstage hunk"');
  await evaluate('q(".wb-patch button").click()');
  await until('q(".wb-git-file .wb-git-index")?.textContent === "Stage"');
  assert.equal(git("show", ":README.md"), "# Penguin");
});

test("Stage C wallpaper persists an image across reload and removes it", threadBrowser, async t => {
  const { evaluate, until, reload } = await threadPage(t, async create => { await create("Wallpaper"); });
  await until('!q("#wallpaper-controls").disabled');
  await evaluate(`const transfer = new DataTransfer();
    const canvas = document.createElement("canvas");
    canvas.getContext("2d").fillRect(0,0,100,100);
    canvas.toBlob(blob => {
      transfer.items.add(new File([blob],"sample.png",{type:"image/png"}));
      q("#wallpaper-file").files=transfer.files;
      q("#wallpaper-file").dispatchEvent(new Event("change"));
    })`);
  await until('q("#chat").classList.contains("has-wallpaper") || q("#wallpaper-status").textContent');
  assert.equal(await evaluate('q("#wallpaper-status").textContent'), "");
  await evaluate('q("#wallpaper-blur").value=8; q("#wallpaper-blur").dispatchEvent(new Event("change"))');
  await until('!q("#wallpaper-controls").disabled');
  await reload('q("#chat").classList.contains("has-wallpaper")');
  assert.equal(await evaluate('q("#wallpaper-blur").value'), "8");
  await evaluate('q("#wallpaper-enabled").click()');
  await until('!q("#wallpaper-controls").disabled && !q("#chat").classList.contains("has-wallpaper")');
  await evaluate('q("#wallpaper-remove").click()');
  await until('q("#wallpaper-options").hidden');
});

async function stageDScreenshots({ send }, name) {
  if (!process.env.PENGUIN_STAGE_D_REPORT) return;
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  for (const value of ["light", "dark"]) {
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
    await delay(350);
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(process.env.PENGUIN_STAGE_D_REPORT, `0.6.0-stage-d-${name}-${value}.png`), Buffer.from(data, "base64"));
  }
}

const stageDInit = `
  window.violations = [];
  document.addEventListener("securitypolicyviolation", e => violations.push(e.violatedDirective));
  window.mod = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
    key, ctrlKey: true, cancelable: true, bubbles: true
  }));
`;

test("Stage D terminal opens, searches, reattaches and closes tabs", threadBrowser, async t => {
  const page = await threadPage(t, async create => { await create("Project shell"); }, undefined, stageDInit);
  const { evaluate, until, reload, send } = page;
  await evaluate('mod("j")');
  await until('q(".xterm-helper-textarea") || q("#panel-terminal .wb-note")?.textContent.includes("installation")');
  if (!await evaluate('!!q(".xterm-helper-textarea")')) return t.skip("Requires node-pty");
  assert.equal(await evaluate('q(".terminal-tabs button").title'), page.workspace);
  await until('document.activeElement.matches(".xterm-helper-textarea")');
  await send("Input.insertText", { text: "printf '\\033[38;2;48;146;175mpenguin-shell\\033[0m\\n'" });
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await until(`[...document.querySelectorAll(".xterm-rows span")].some(node =>
    node.style.color === "rgb(48, 146, 175)" && node.textContent.includes("penguin-shell"))`);
  await evaluate('mod("f")');
  await until('document.activeElement.matches(".terminal-find input")');
  await send("Input.insertText", { text: "penguin-shell" });
  await evaluate('q(".terminal-find button:nth-of-type(2)").click()');
  await until('q(".xterm-selection")?.children.length');
  await evaluate('q(".terminal-find button:last-child").click()');
  await stageDScreenshots(page, "terminal");
  assert.deepEqual(await evaluate("violations"), []);
  await reload();
  await evaluate('if (q("#workbench").hidden || q("#panel-terminal").hidden) mod("j")');
  await until('q(".xterm-rows")?.textContent.includes("penguin-shell")');
  await evaluate(`q('[aria-label="New terminal"]').click()`);
  await until('document.querySelectorAll(".terminal-host").length === 2');
  await evaluate(`q('[aria-label="New terminal"]').click()`);
  await until('document.querySelectorAll(".terminal-host").length === 3');
  await evaluate('q(".terminal-tabs button").click()');
  await until('q(".terminal-host:not([hidden]) .xterm-rows")?.textContent.includes("penguin-shell")');
  await evaluate('q(".terminal-tabs .icon").click()');
  await until('document.querySelectorAll(".terminal-host").length === 2');
  await evaluate('q(".terminal-tabs .icon").click()');
  await until('document.querySelectorAll(".terminal-host").length === 1');
  await evaluate('mod("j")');
  await until('q("#workbench").hidden');
});

test("Stage D editor guards unsaved work and resolves file conflicts", threadBrowser, async t => {
  const page = await threadPage(t, async (create, { workspace }) => {
    await create("Update greeting");
    await writeFile(join(workspace, "hello.ts"), 'export function greet(name: string) {\n  return "Hello, " + name;\n}\n');
  }, undefined, stageDInit);
  const { evaluate, until, workspace, send } = page;
  await evaluate('q("#activity-toggle").click(); q("#tab-files").click()');
  await until('q("#panel-files .wb-row")');
  await evaluate('q("#panel-files .wb-row").click()');
  const edit = async () => {
    await until('q("#panel-files .wb-actions button")?.textContent === "Edit"');
    await evaluate('q("#panel-files .wb-actions button").click()');
    await until('q(".cm-content") === document.activeElement');
    await send("Input.insertText", { text: "// Welcome\n" });
    await until('q("#panel-files .wb-path").textContent.includes("●")');
  };
  await edit();
  await stageDScreenshots(page, "editor");
  await evaluate('window.confirm = () => false; q("#files-close").click()');
  assert.ok(await evaluate('!!q(".cm-content")'));
  const file = join(workspace, "hello.ts");
  for (const action of ["Reload", "Overwrite"]) {
    await writeFile(file, "// disk " + action);
    await evaluate('q(".cm-content").focus(); mod("s")');
    await until('q("#dialog").open && q("#confirm").textContent === "Overwrite"');
    await evaluate(action === "Reload" ? 'press("Reload")' : 'q("#confirm").click()');
    await until('!q(".cm-content") && q("#panel-files .wb-code")');
    if (action === "Reload") await edit();
  }
  assert.equal(await readFile(file, "utf8"), "// Welcome\n// disk Reload");
  assert.deepEqual(await evaluate("violations"), []);
});

test("Stage D background settings save both flags and explain unavailable login", threadBrowser, async t => {
  const page = await threadPage(t, async create => { await create("Background"); }, undefined, stageDInit + `
    const original = window.fetch;
    let prefs = { trayAvailable: true, startAtLoginAvailable: false };
    window.fetch = async (path, opts) => {
      if (path === "/api/preferences" && opts.method === "PUT" && JSON.parse(opts.body).kind === "background") {
        window.saved = JSON.parse(opts.body);
        Object.assign(prefs, saved);
        return Response.json({});
      }
      const response = await original(path, opts);
      if (path !== "/api/bootstrap") return response;
      const data = await response.json();
      data.native = true; data.background = prefs;
      return Response.json(data);
    };
  `);
  const { evaluate, until } = page;
  await evaluate('q("[data-view=settings]").click(); q("[data-settings=background]").click()');
  await until('q("#background-settings").offsetHeight > 0');
  assert.ok(await evaluate('q("[name=startAtLogin]").disabled && !q("#login-hint").hidden'));
  await evaluate('q("[name=keepRunning]").click()');
  await until('window.saved');
  assert.deepEqual(await evaluate("saved"), { kind: "background", keepRunning: true, startAtLogin: false });
  await stageDScreenshots(page, "background");
});
