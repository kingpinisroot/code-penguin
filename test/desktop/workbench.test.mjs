import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDesktop } from "../../dist/desktop/server.mjs";
import { appendSessionEvent, createSession } from "../../src/sessions/index.ts";

const executable = process.env.PENGUIN_TEST_BROWSER;

async function waitFor(check, description) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function browserPage(t, profile) {
  const child = spawn(executable, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
    "--disable-background-networking", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "--window-size=1200,760", "about:blank"], { stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  const port = await waitFor(async () => (await readFile(join(profile, "DevToolsActivePort"), "utf8")
    .catch(() => "")).split("\n")[0], "browser debugger");
  const [page] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, "open");
  t.after(() => socket.close());
  let next = 0;
  const calls = new Map();
  socket.addEventListener("message", ({ data }) => {
    const event = JSON.parse(data);
    if (!calls.has(event.id)) return;
    const { resolve, reject } = calls.get(event.id);
    calls.delete(event.id);
    if (event.error) reject(new Error(event.error.message));
    else resolve(event.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    calls.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(result.description ?? exceptionDetails.text);
    return result.value;
  };
  return { send, evaluate };
}

test("workbench scrolls without chrome and keeps live reasoning on navigable response variants",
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
    const provider = createServer(async (request, response) => {
      for await (const _chunk of request) { /* allow the provider request body to finish */ }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ model: "fixture-alternative", choices: [{ delta, finish_reason }] })}\n\n`;
      response.write(chunk({ reasoning_content: "First thought" }));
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
      return new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); });
    });
    await mkdir(home);
    await writeFile(join(home, "penguin.json"), JSON.stringify({
      model: { provider: "openai-compatible", name: "fixture", baseUrl: `http://127.0.0.1:${provider.address().port}/v1` },
    }));
    const projectId = "workbench";
    const projects = Array.from({ length: 14 }, (_, index) => ({
      id: index ? `project-${index}` : projectId, name: `Project ${index}`, workspace, sources: [],
    }));
    for (let index = 0; index < 24; index++) {
      await createSession({ workspace, penguinHome: home, projectId, model: "fixture", title: `Saved conversation ${index}` });
    }
    const session = await createSession({ workspace, penguinHome: home, projectId, model: "fixture", title: "Workbench fixture" });
    await appendSessionEvent(session, { type: "user", role: "user", content: "Short user message." });
    await appendSessionEvent(session, {
      type: "assistant", role: "assistant",
      content: "Original answer.\n\n" + "A long paragraph in the conversation.\n\n".repeat(55) +
        "\n```js\nconst wide = \"" + "x".repeat(400) + "\";\n```",
      reasoning: "Original reasoning.",
      responseModel: { actualModel: "fixture-original", modelSource: "reported" },
    });

    let appearance;
    const { url, server } = await startDesktop({ cwd: workspace,
      preferences: { get: () => ({ projects, activeProjectId: projectId, appearance }), keyStorage: () => false,
        async save(update) {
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
    };
    await openChat();
    await evaluate(`document.querySelector("#project-picker").open = true`);
    for (const selector of ["#scroll", "#sessions", "#project-menu"]) {
      const scroll = await evaluate(`(() => {
        const node = document.querySelector("${selector}");
        node.scrollTop = 90;
        return [getComputedStyle(node).scrollbarWidth, node.scrollHeight > node.clientHeight, node.scrollTop];
      })()`);
      assert.equal(scroll[0], "none", selector);
      assert.equal(scroll[1], true, selector);
      assert.ok(scroll[2] > 0, selector);
    }
    await evaluate(`document.querySelector("#project-picker").open = false; document.querySelector("#scroll").scrollTop = 0`);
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
      copy: document.querySelector(".code-head button").textContent,
    })`);
    assert.equal(layout.rootHeight, layout.viewportHeight, "the app fills a single viewport");
    assert.ok(layout.assistantWidth > layout.userWidth, "assistant content is wider than the user bubble");
    assert.equal(layout.author, "Code Penguin");
    assert.equal(layout.language, "js");
    assert.equal(layout.copy, "Copy");
    assert.deepEqual(await evaluate(`(() => {
      const code = document.querySelector(".code-block pre");
      code.scrollLeft = 100;
      return [getComputedStyle(code).scrollbarWidth, code.scrollLeft > 0];
    })()`), ["none", true]);

    await evaluate(`document.querySelector('[aria-label="Regenerate this response"]').click()`);
    await waitFor(() => evaluate(`document.querySelector(".pending .reasoning-body")?.textContent === "First thought"`), "early reasoning");
    await evaluate(`document.querySelector(".pending .reasoning summary").click()`);
    continueReasoning.resolve();
    await waitFor(() => evaluate(`document.querySelector(".pending .reasoning").open &&
      document.querySelector(".pending .reasoning-body").textContent === "First thought with a second thought"`), "updated expanded reasoning");
    finish.resolve();
    await waitFor(() => evaluate(`!!document.querySelector('[aria-label="Previous response"]:enabled')`), "committed alternative");
    assert.ok(await evaluate(`document.querySelector(".response-variants").textContent.includes("A2") &&
      document.querySelector(".message.assistant .reasoning").open &&
      document.querySelectorAll(".message.assistant").length === 1`));
    await evaluate(`document.querySelector('[aria-label="Previous response"]').click()`);
    await waitFor(() => evaluate(`document.querySelector(".response-variants")?.textContent.includes("A1")`), "previous alternative");
    assert.equal(await evaluate(`document.querySelector(".reasoning-body").textContent`), "Original reasoning.");
    assert.match(await evaluate(`document.querySelector(".response-model").textContent`), /fixture-original/);
    await evaluate(`document.querySelector('[aria-label="Next response"]').click()`);
    await waitFor(() => evaluate(`document.querySelector('[aria-label="Previous response"]:enabled')`), "next alternative");
    await evaluate(`window.previousPage = true`);
    await send("Page.reload");
    await waitFor(() => evaluate(`!window.previousPage`), "page reload");
    await openChat();
    assert.ok(await evaluate(`document.querySelector(".response-variants").textContent.includes("A2") &&
      document.querySelector(".message.assistant .markdown").textContent.includes("Alternative answer.")`));
    await evaluate(`document.querySelector('[data-view="settings"]').click()`);
    await evaluate(`document.querySelector('[data-settings="agent"]').click()`);
    await waitFor(() => evaluate(`!document.querySelector("#agent-settings fieldset").disabled`), "agent settings");
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#agent-settings input[type="checkbox"]'), input => input.checked)`),
      [false, true, true, true, true]);
    assert.ok(await evaluate(`document.querySelector('[data-settings-panel="general"]').hidden &&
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
    assert.match(await evaluate(`document.querySelector("#core-prompt").textContent`), /Permissions and isolation are enforced by the runtime/);
    await evaluate(`document.querySelector('[data-settings="security"]').click(); document.querySelector("#probe-sandbox").click()`);
    await waitFor(() => evaluate(`document.querySelector("#sandbox-diagnostic").textContent.includes('"available"')`), "sandbox diagnostic");
    await evaluate(`document.querySelector('[data-settings="general"]').click();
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
    await evaluate(`document.querySelector("#appearance").requestSubmit()`);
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
    await evaluate(`document.querySelector("#dialog-form").requestSubmit()`);
    await waitFor(() => evaluate(`!Array.from(document.querySelectorAll(".session")).some(node => node.textContent.includes("Saved conversation 3"))`), "deleted sidebar chat");
    assert.ok(await evaluate(`document.querySelector(".message.assistant .markdown").textContent.includes("Alternative answer.")`));
    await evaluate(`document.querySelector('[data-view="chat"]').click()`);
    await send("Emulation.setDeviceMetricsOverride", { width: 420, height: 460, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => evaluate("innerWidth === 420"), "narrow viewport");
    assert.ok(await evaluate(`document.documentElement.scrollHeight === innerHeight &&
      document.querySelector(".composer-wrap").getBoundingClientRect().bottom <= innerHeight`));
  });
