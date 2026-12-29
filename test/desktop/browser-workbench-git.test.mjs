import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ArtifactStore, MemoryDraftStore, startDesktop } from "../../dist/desktop/server.mjs";
import { updateModelPreferences } from "../../src/desktop/providers.ts";
import { appendSessionEvent, createSession, loadSession, runtimeLink, runtimeSegments } from "../../src/sessions/index.ts";
import { updateThreadMetadata } from "../../src/sessions/threads.ts";

import { browserPage, desktopApi, executable, stageCScreenshots, stageDInit, stageDScreenshots, threadBrowser, threadPage, waitFor } from "./workbench-test-helpers.mjs";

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
    // A collapsed sidebar has no visible row, so the pending search refresh would drop the preview.
    await evaluate(`if (document.querySelector(".shell").dataset.sidebar !== "expanded") document.querySelector("#menu").click()`);
    await waitFor(() => evaluate(`document.querySelector(".shell").dataset.sidebar === "expanded" && document.querySelector(".session-row .session")?.getClientRects().length > 0`), "visible chat row");
    // Let the reflow scroll event from expanding the sidebar finish before hovering or focusing a row.
    await send("Runtime.evaluate", { expression: "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))", awaitPromise: true });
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
    await evaluate(`if (document.querySelector(".shell").dataset.sidebar !== "expanded") document.querySelector("#menu").click();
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
    await evaluate(`if (document.querySelector(".shell").dataset.sidebar !== "expanded") document.querySelector("#menu").click();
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
      if (document.querySelector(".shell").dataset.sidebar === "expanded") document.querySelector("#menu").click()`);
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

test("browser tabs belong to their project, return with it and close when idle, primary included", threadBrowser, async t => {
  const projects = [];
  let activeProjectId = "alpha";
  const { send, evaluate, until } = await threadPage(t, async (_create, { workspace, home }) => {
    const other = join(home, "other");
    await mkdir(other);
    projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] }, { id: "beta", name: "Beta", workspace: other, sources: [] });
    for (const [title, projectId, folder] of [["Alpha chat", "alpha", workspace], ["Alpha notes", "alpha", workspace], ["Beta chat", "beta", other]]) {
      await createSession({ workspace: folder, penguinHome: home, model: "fixture", title, projectId });
    }
  }, {
    get: () => ({ projects, activeProjectId }), keyStorage: () => false, key: async () => undefined,
    save: async update => { if (update.kind === "projectActivate") activeProjectId = update.id; },
  }, `
    window.calls = [];
    window.blank = () => ({ id: "primary", kind: "primary", label: "Browser", sessionId: null, projectId: null, runId: null, url: "", used: false });
    window.pool = { visible: false, activeSlotId: "primary", slots: [blank()] };
    // Like the main process: the top-level fields describe the active slot.
    window.poolState = () => {
      const active = pool.slots.find(slot => slot.id === pool.activeSlotId);
      return { title: active.url, loading: false, canGoBack: Boolean(active.url), canGoForward: false, error: null,
        agent: active.runId ? { runId: active.runId, status: "running", activity: [] } : null,
        ...pool, url: active.url, slots: pool.slots.map(slot => ({ ...slot, active: slot === active, agentActive: Boolean(slot.runId) })) };
    };
    window.penguinDesktop = { browser: {
      onState(callback) { window.emitState = () => callback(poolState()); return () => {}; },
      async show() { calls.push(["show", pool.activeSlotId]); pool.visible = true; return poolState(); },
      async hide() { pool.visible = false; return poolState(); },
      async setBounds() {},
      async getState() { return poolState(); },
      async navigate(url, context) {
        calls.push(["navigate", url, context]);
        let slot = pool.slots.find(slot => slot.id === pool.activeSlotId);
        if (slot.projectId && slot.projectId !== context.projectId) {
          slot = { ...blank(), id: "tab:1", kind: "run" };
          pool.slots.push(slot);
          pool.activeSlotId = slot.id;
        }
        Object.assign(slot, { url, used: true, projectId: context.projectId, sessionId: slot.sessionId ?? context.sessionId });
        return poolState();
      },
      async select(id) { calls.push(["select", id]); pool.activeSlotId = id; return poolState(); },
      async closeSlot(id) {
        calls.push(["closeSlot", id]);
        pool.slots = pool.slots.filter(slot => slot.id !== id);
        if (id === "primary") pool.slots.unshift(blank());
        pool.activeSlotId = "primary";
        return poolState();
      }
    } };
  `);
  const open = async title => {
    await until(`[...document.querySelectorAll(".session")].some(row => row.querySelector("span").textContent === ${JSON.stringify(title)} && !row.disabled)`);
    await evaluate(`[...document.querySelectorAll(".session")].find(row => row.querySelector("span").textContent === ${JSON.stringify(title)}).click()`);
    await until(`q("#breadcrumb").textContent === ${JSON.stringify(title)} && !q("#runtime").disabled`);
  };
  const project = async (id, name) => {
    await evaluate(`q("#projects [data-project=${id}]").click()`);
    await until(`q("#workspace-name").textContent === ${JSON.stringify(name)} && !q("#runtime").disabled`);
  };
  const tabs = () => evaluate(`q("#browser-slots").hidden ? [] : [...document.querySelectorAll(".browser-slot-item")]
    .map(item => [item.dataset.slotId, item.querySelector("[role=tab]").ariaSelected, Boolean(item.querySelector(".browser-slot-close"))])`);
  const go = value => evaluate(`q("#browser-url").value = ${JSON.stringify(value)}; q("#browser-toolbar").requestSubmit()`);

  await open("Alpha chat");
  const alphaId = await evaluate('q(".session-row[aria-current]").dataset.sessionId');
  await evaluate('q("#activity-toggle").click(); q("#tab-browser").click()');
  await until("pool.visible");
  assert.deepEqual(await tabs(), [], "a single blank browser needs no tab");
  await go("https://alpha.example/");
  await until('q("#browser-url").value === "https://alpha.example/" && !q("#browser-empty")');
  assert.deepEqual(await evaluate('calls.find(([name]) => name === "navigate")'),
    ["navigate", "https://alpha.example/", { projectId: "alpha", sessionId: alphaId }]);
  assert.deepEqual(await tabs(), [["primary", "true", true]], "a single used tab can be closed");

  // A second chat's run in the same project, still working when the user leaves.
  await evaluate(`pool.slots.push({ id: "run:a2", kind: "run", label: "Alpha notes with a title far too long for one narrow tab", sessionId: "notes", projectId: "alpha",
    runId: "a2", url: "https://alpha.example/notes", used: true }); pool.slots[0].label = "Alpha chat with a title far too long for one narrow tab"; emitState()`);
  assert.deepEqual(await tabs(), [["primary", "true", true], ["run:a2", "false", false]]);
  await evaluate('q("[data-slot-id=\\"run:a2\\"] .browser-slot").click()');
  await until('!q("#browser-agent").hidden');

  await project("beta", "Beta");
  await until("!pool.visible");
  assert.deepEqual(await tabs(), []);
  assert.deepEqual(await evaluate(`[q("#browser-url").value, q("#browser-empty")?.dataset.state, q("#browser-empty")?.textContent.includes("Start browsing"),
    q("#browser-agent").hidden, q("#browser-back").disabled, q("#browser-reload").disabled, q("#browser-status").textContent, pool.slots.length]`),
    ["", "empty", true, true, true, true, "Enter an address to start browsing.", 2]);
  // Alpha's run keeps sending events; none of them reaches this project.
  await evaluate('calls.length = 0; pool.slots[1].url = "https://alpha.example/secret"; emitState()');
  await evaluate("new Promise(resolve => setTimeout(resolve, 100))");
  assert.deepEqual(await evaluate(`[pool.visible, q("#browser-url").value, q("#panel-browser").textContent.includes("alpha.example"), calls]`), [false, "", false, []]);

  await open("Beta chat");
  if (await evaluate('q("#workbench").hidden')) await evaluate('q("#activity-toggle").click(); q("#tab-browser").click()');
  await go("https://beta.example/");
  await until('pool.visible && q("#browser-url").value === "https://beta.example/"');
  assert.deepEqual((await tabs()).filter(([id]) => id !== "tab:1"), []);
  assert.equal(await evaluate('pool.slots.find(slot => slot.id === "primary").url'), "https://alpha.example/");

  // Returning restores the chat's own tab; coming back again restores beta's.
  await project("alpha", "Alpha");
  await open("Alpha chat");
  await until('pool.activeSlotId === "primary" && q("#browser-url").value === "https://alpha.example/"');
  assert.deepEqual((await tabs()).map(([id]) => id), ["primary", "run:a2"]);
  await project("beta", "Beta");
  await until('pool.activeSlotId === "tab:1" && q("#browser-url").value === "https://beta.example/"');
  await project("alpha", "Alpha");
  await open("Alpha chat");
  await until('pool.activeSlotId === "primary"');

  // Every close button stays inside its tab and inside the visible strip.
  await evaluate('pool.slots[1].runId = null; emitState()');
  if (await evaluate('q("#workbench").hidden')) await evaluate('q("#activity-toggle").click(); q("#tab-browser").click()');
  await until('document.querySelectorAll(".browser-slot-close").length === 2');
  for (const [width, mode] of [[1280, "dock"], [1000, "drawer"], [390, "sheet"]]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 760, deviceScaleFactor: 1, mobile: false });
    await until(`innerWidth === ${width} && q("#workbench").dataset.mode === "${mode}"`);
    if (await evaluate('q("#workbench").hidden')) await evaluate('q("#activity-toggle").click(); q("#tab-browser").click()');
    assert.deepEqual(await evaluate(`[...document.querySelectorAll(".browser-slot-item")].flatMap(item => {
      item.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      const close = item.lastElementChild.getBoundingClientRect(), tab = item.firstElementChild.getBoundingClientRect();
      const box = item.getBoundingClientRect(), strip = q("#browser-slots").getBoundingClientRect();
      return close.width >= 20 && close.right <= box.right && close.right <= strip.right + .5 && tab.right <= close.left + .5 && box.width <= 240.5 ? []
        : [[item.dataset.slotId, close.left, close.right, tab.right, box.right, strip.right]];
    })`), [], `${width}px window`);
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
  await until('innerWidth === 1280 && q("#workbench").dataset.mode === "dock" && !!q("#workbench").style.width');
  assert.ok(await evaluate('q("#browser-slots").scrollWidth <= q("#browser-slots").clientWidth + 1'), "two long titles fit side by side");

  await evaluate('calls.length = 0; q("[data-slot-id=\\"run:a2\\"] .browser-slot-close").click()');
  await until('document.querySelectorAll(".browser-slot-item").length === 1');
  await evaluate('q("[data-slot-id=primary] .browser-slot-close").click()');
  await until('q("#browser-slots").hidden && q("#browser-empty")?.dataset.state === "empty" && q("#browser-url").value === ""');
  assert.deepEqual(await evaluate('calls.filter(([name]) => name === "closeSlot")'), [["closeSlot", "run:a2"], ["closeSlot", "primary"]]);
  assert.equal(await evaluate('pool.slots.find(slot => slot.id === "tab:1").url'), "https://beta.example/", "the other project's tab is untouched");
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
  assert.ok(await evaluate('q("#sidebar").offsetWidth === 56 && q(".shell").dataset.sidebar === "rail" && q("#menu").ariaExpanded === "false"'));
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
      return tabs.length === 9 && visible.length === 3 &&
        new Set(tabs.map(tab => tab.querySelector("use").getAttribute("href"))).size === 9 &&
        // The keymap adds its shortcut to the Terminal tooltip.
        tabs.every(tab => tab.id === "tab-terminal"
          ? tab.ariaLabel === "Terminal" && tab.title === "Toggle terminal (Ctrl+J)"
          : tab.ariaLabel === tab.title) &&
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
    const rail=q("#tool-rail"), railBox=rail.getBoundingClientRect();
    const top=q(".wb-top").getBoundingClientRect();
    return !q("#workbench").hidden && q("#tab-details").ariaSelected === "true" && q("#workbench-scrim").hidden &&
      q("main").offsetWidth < chatWidth &&
      !rail.hidden && Math.abs(railBox.width-64)<1 && Math.abs(railBox.right-innerWidth)<2 &&
      Math.abs(workbench.right-railBox.left)<2 && rect.left>=workbench.left && rect.right<=workbench.right+1 &&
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
  await evaluate('q(".wb-git-bulk .wb-git-index").click()');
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
  assert.equal(await evaluate('q("#dialog").open'), false, "worktree chats start in one click");
  await until('!q("#chat-worktree").hidden && q(".session .worktree-badge")');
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
    if (["allow", "allow-run", "always-allow"].includes(action)) await delay(550);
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
  await until('(() => { const row = q(".wb-git-file .wb-row"); if (!row) return false; row.click(); return true; })()');
  await until('q(".wb-patch button")?.textContent === "Unstage hunk"');
  await evaluate('q(".wb-patch button").click()');
  await until('q(".wb-git-file .wb-git-index")?.textContent === "Stage"');
  assert.equal(git("show", ":README.md"), "# Penguin");
});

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
