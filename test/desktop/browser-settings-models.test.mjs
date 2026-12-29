import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ArtifactStore, MemoryDraftStore, startDesktop } from "../../dist/desktop/server.mjs";
import { contrastRatio } from "../../src/desktop/theme.ts";
import { updateModelPreferences } from "../../src/desktop/providers.ts";
import { ORCHESTRATOR_HINT } from "../../src/runtime/orchestrator-tools.ts";
import { appendSessionEvent, createSession, loadSession, runtimeLink, runtimeSegments } from "../../src/sessions/index.ts";

import { browserPage, desktopApi, executable, stageCScreenshots, stageDInit, stageDScreenshots, threadBrowser, threadPage, waitFor } from "./workbench-test-helpers.mjs";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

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
    assert.ok(await evaluate(`(() => {
      const button = document.querySelector(".new-chat-row #new"), sidebar = document.querySelector("#sidebar");
      return document.querySelector(".shell").dataset.sidebar === "rail" && sidebar.offsetWidth === 56 &&
        button.getClientRects().length > 0 && button.offsetWidth >= 32 && button.offsetWidth <= 40 &&
        document.querySelector("#workspace-directory").textContent === ${JSON.stringify(workspace)} &&
        !document.querySelector(".starters, #sidebar [data-view=agents], #sidebar [data-view=builtin]");
    })()`));
    // One dockyard entry replaces the four separate integration views; a
    // disclosure beside it links straight to each hub target.
    assert.deepEqual(await evaluate(`[...document.querySelectorAll(".workspace-integrations button[data-view]")].map((item) => item.dataset.view)`),
      ["integrations"]);
    // The toggle sits in the sidebar, which starts as a rail in this window.
    await evaluate(`if (document.querySelector(".shell").dataset.sidebar !== "expanded") document.querySelector("#menu").click()`);
    await waitFor(() => evaluate(`document.querySelector(".shell").dataset.sidebar === "expanded" &&
      document.querySelector("#integrations-toggle").getClientRects().length > 0`), "sidebar expanded for integration links");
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
    // The settings rail replaces the sidebar on integration views, so check the narrow sidebar
    // links from the chat view, where the sidebar is still the drawer.
    await evaluate('document.querySelector("#back-to-chat").click()');
    await waitFor(() => evaluate('!document.querySelector("#chat").hidden'), "chat before narrow sidebar");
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
    await evaluate(`document.querySelector(".new-chat-row #new").click()`);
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
      ["overview", "interface", "chat-input", "voice", "notifications", "background", "shortcuts", "models", "agent", "prompt",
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
        if (["opencode", "claude", "muse"].some(id => path.startsWith("/api/runtimes/" + id + "/models?"))) {
          if (window.signedOut) return Response.json({ error: "Authentication required" }, { status: 401 });
          return Response.json({ models: [
            { id: "default", name: "Default", defaultModel: true, efforts: [] },
            { id: path.includes("opencode") ? "opencode/deepseek-v3" : path.includes("muse") ? "muse-wonder-1.0" : "sonnet",
              name: "Second", efforts: ["low", "high"] },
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
      ["#i-penguin", "#i-codex", "#i-antigravity", "#i-opencode", "#i-claude", "#i-muse"]);
    for (const [runtime, model, logo, gate] of [
      ["opencode", "opencode/deepseek-v3", "#i-brand-deepseek", /OpenCode asks Penguin before each tool/],
      ["claude", "sonnet", "#i-claude", /can_use_tool/],
      ["muse", "muse-wonder-1.0", "#i-brand-meta", /Muse Code .*own permission rules first.*asks Penguin before unmatched tools/],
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
    for (const runtime of ["opencode", "claude", "muse"]) {
      await click(`#runtime-tabs [data-runtime=${runtime}]`);
      const login = runtime === "muse" ? "muse login" : `${runtime} auth login`;
      await waitFor(() => evaluate(`${get("#model-choices")}.innerText.includes("${login}")`), runtime + " login");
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
      // Allow stays locked briefly while a newly shown card settles.
      await delay(550);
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
      await writeFile(join(root, command), nodeLauncher(peer), { mode: 0o700 });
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
    ["Ctrl+J", "Toggle terminal"],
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

test("the effort buttons for this chat in model settings work again after each change", threadBrowser, async t => {
  const profile = { id: "profile-test", label: "Fixture", adapter: "openai", baseUrl: "https://example.com/v1", models: ["graded"],
    modelPreferences: { graded: { name: "Graded", discovered: { reasoning: { control: "reasoning_effort", levels: ["low", "medium", "high"] } } } } };
  const { evaluate, until } = await threadPage(t, create => create("Effort"), {
    get: () => ({ providers: [profile], defaults: { provider: "profile-test", model: "graded" } }), keyStorage: () => false, key: async () => undefined,
  });
  await evaluate('q(".session").click()');
  await until('q("#breadcrumb").textContent === "Effort" && !q("#reasoning-mode").disabled');
  await evaluate('q("[data-view=settings]").click(); q("[data-settings=models]").click()');
  const chip = mode => `q("#model-chat-strip [data-mode=${mode}]")`;
  await until(`${chip("high")} && !${chip("high")}.disabled`);
  for (const mode of ["high", "low", "default"]) {
    await evaluate(`${chip(mode)}.click()`);
    await until(`q("#reasoning-mode").value === "${mode}" && !q("#reasoning-mode").disabled && ${chip(mode)}?.ariaPressed === "true"`);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll("#model-chat-strip .mode-chip")].map(item => [item.dataset.mode, item.disabled])`),
      [["default", false], ["low", false], ["medium", false], ["high", false]], `after choosing ${mode}`);
  }
  assert.equal(await evaluate(`${chip("default")}.title`), "Use the global setting of this model");
  assert.equal(await evaluate(`${chip("high")}.hasAttribute("aria-description")`), false);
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
  assert.equal(await evaluate('getComputedStyle(document.documentElement).backgroundColor'), "rgb(23, 29, 41)");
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
  assert.equal(await evaluate('getComputedStyle(document.documentElement).backgroundColor'), "rgb(255, 255, 255)");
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
  const usageGap = await evaluate(`(() => {
    const limits = q("#settings-limits").getBoundingClientRect();
    const usage = q("#settings-usage").getBoundingClientRect();
    return usage.top - limits.bottom;
  })()`);
  assert.ok(usageGap >= 8, `Usage & Limits buttons should not touch or overlap: ${usageGap}px`);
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
  await evaluate('q("[data-atelier-view=matrix]").click()');
  await until('q(".matrix-cell[aria-pressed=\\"true\\"] svg")');
  const centering = await evaluate(`(() => {
    const btn = q(".matrix-cell[aria-pressed='true']").getBoundingClientRect();
    const svg = q(".matrix-cell[aria-pressed='true'] svg").getBoundingClientRect();
    return {
      dx: Math.abs((svg.left + svg.width / 2) - (btn.left + btn.width / 2)),
      dy: Math.abs((svg.top + svg.height / 2) - (btn.top + btn.height / 2)),
    };
  })()`);
  assert.ok(centering.dx <= 1 && centering.dy <= 1, `matrix checkmark off-center: dx=${centering.dx}, dy=${centering.dy}`);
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
  assert.ok(await evaluate(`q("#sidebar").offsetWidth === 56 && q("main").offsetLeft === 56 &&
    q("#menu").ariaExpanded === "false" && q(".shell").dataset.sidebar === "rail" &&
    localStorage.getItem("penguin-sidebar-mode") === "rail"`));
  await reload();
  await until(`q("#sidebar").offsetWidth === 56 && q(".shell").dataset.sidebar === "rail" &&
    q("#workbench").offsetWidth === 492 && localStorage.getItem("penguin-sidebar-mode") === "rail"`);
  await evaluate('q("#menu").click()');
  await until(`q("#sidebar").offsetWidth > 200 && q(".shell").dataset.sidebar === "expanded" &&
    localStorage.getItem("penguin-sidebar-mode") === "expanded"`);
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
  await until(`[...document.querySelectorAll("#dialog-body .shortcut-list kbd")].some(key =>
    key.textContent === "Ctrl+G" && key.nextElementSibling.textContent === "Toggle main sidebar")`);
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
