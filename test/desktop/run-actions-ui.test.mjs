import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDesktop } from "../../dist/desktop/server.mjs";

const executable = process.env.PENGUIN_TEST_BROWSER;
const skip = (!executable || typeof WebSocket !== "function") && "Use Node 22+ and set PENGUIN_TEST_BROWSER to a Chromium executable";

async function waitFor(check, description) {
  for (let attempt = 0; attempt < 200; attempt++) {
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

async function browserPage(t, profile) {
  const detached = process.platform !== "win32";
  const child = spawn(executable, [
    ...BROWSER_FLAGS, `--user-data-dir=${profile}`, "--window-size=1300,800", "about:blank",
  ], { stdio: "ignore", detached });
  let exitedFlag = false;
  const exited = once(child, "exit").then(() => { exitedFlag = true; });
  const killGroup = (signal) => {
    if (!child.pid) return;
    if (detached) {
      try { process.kill(-child.pid, signal); } catch { /* ESRCH */ }
    }
    try { child.kill(signal); } catch { /* already gone */ }
  };
  const onProcessExit = () => killGroup("SIGKILL");
  process.once("exit", onProcessExit);
  let browserSocket = null;
  t.after(async () => {
    process.off("exit", onProcessExit);
    if (browserSocket?.readyState === WebSocket.OPEN) {
      browserSocket.send(JSON.stringify({ id: 9999, method: "Browser.close" }));
      await Promise.race([exited, delay(1500)]);
      browserSocket.close();
    }
    if (!exitedFlag) {
      killGroup("SIGTERM");
      await Promise.race([exited, delay(1500)]);
    }
    killGroup("SIGKILL");
    await Promise.race([exited, delay(500)]);
  });
  const port = await waitFor(async () => (await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0], "debugger");
  const version = await waitFor(async () => {
    const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json().catch(() => null);
    return info?.webSocketDebuggerUrl ? info : null;
  }, "browser WebSocket endpoint");
  browserSocket = new WebSocket(version.webSocketDebuggerUrl);
  await once(browserSocket, "open");
  const target = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .find((item) => item.type === "page" && item.webSocketDebuggerUrl), "page target");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, "open");
  t.after(() => socket.close());
  let next = 0;
  const calls = new Map();
  socket.addEventListener("message", ({ data }) => {
    const event = JSON.parse(data);
    const pending = calls.get(event.id);
    if (!pending) return;
    calls.delete(event.id);
    if (event.error) pending.reject(new Error(event.error.message));
    else pending.resolve(event.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    calls.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(result.description ?? exceptionDetails.text);
    return result.value;
  };
  return { send, evaluate };
}

test("the workbench shows agent browser control and chat actions stay safe during a run", { skip, timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-run-actions-ui-"));
  const home = join(root, "home");
  const workspace = join(root, "project");
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(home);
  await mkdir(workspace);
  // The model never answers, so the run stays active until it is stopped.
  const provider = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    await once(response, "close");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, model: { name: "fixture", provider: "openai-compatible",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1` } }));
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { send, evaluate } = await browserPage(t, join(root, "browser"));
  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.q = (selector) => document.querySelector(selector);
    window.snapshot = { visible: false, url: "", title: "", loading: false, canGoBack: false, canGoForward: false, error: null, agent: null };
    window.penguinDesktop = { browser: {
      onState(callback) { window.emitState = callback; return () => {}; },
      async show() { snapshot.visible = true; return snapshot; },
      async hide() { snapshot.visible = false; return snapshot; },
      async setBounds() {},
      async getState() { return snapshot; },
      async navigate() { return snapshot; },
      async back() {}, async forward() {}, async reload() {},
    } };
  ` });
  await send("Page.navigate", { url });
  const until = (expression) => waitFor(() => evaluate(expression), expression);
  await until(`window.q && q("#new")?.disabled === false`);

  // Agent control opens the Browser tab and renders page-derived text as text.
  await evaluate(`window.stops = []; const fetch0 = window.fetch; window.fetch = (input, init) => {
    if (String(input).endsWith("/api/stop")) { stops.push(JSON.parse(init.body)); return Promise.resolve(new Response("{}", { status: 409, headers: { "content-type": "application/json" } })); }
    return fetch0(input, init);
  };`);
  // Like the main process, every bridge result and event carries the same state.
  await evaluate(`Object.assign(snapshot, { url: "https://example.com/", agent: { runId: "run-7", since: Date.now(), status: "confirming",
    action: "Submit a form on https://example.com: “Pay”", activity: [
      { at: 1, action: "navigate", detail: "https://example.com/", outcome: "ok" },
      { at: 2, action: "click", detail: "<img src=x onerror=alert(1)>", outcome: "declined" }] } }); emitState({ ...snapshot })`);
  await until(`!q("#workbench").hidden && !q("#panel-browser").hidden && !q("#browser-agent").hidden`);
  assert.equal(await evaluate(`q("#tab-browser").ariaSelected`), "true");
  assert.match(await evaluate(`q("#browser-agent-action").textContent`), /^Waiting for your confirmation · Submit a form/);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll("#browser-agent-activity li")].map((item) => [item.textContent, item.dataset.outcome])`),
    [["Clicked · <img src=x onerror=alert(1)> · declined", "declined"], ["Opened · https://example.com/", "ok"]]);
  assert.equal(await evaluate(`q("#browser-agent img")`), null);
  assert.ok(await evaluate('q("#browser-agent-log").open'));
  await evaluate(`snapshot.agent.activity.push({at:3,action:"navigate",detail:"localhost",outcome:"error",code:"connection_refused"});
    emitState(snapshot)`);
  await until('q("#browser-agent-activity li").innerText.includes("connection_refused")');
  await evaluate(`snapshot.agent.activity.push({at:4,action:"screenshot",detail:"1280×800 JPEG, 210 KB",outcome:"ok"});
    emitState(snapshot)`);
  await until('q("#browser-agent-activity li").innerText.includes("Browser screenshot · 1280×800 JPEG, 210 KB")');
  await evaluate(`q("#browser-agent-stop").click()`);
  await until(`stops.length === 1`);
  assert.deepEqual(await evaluate(`stops[0]`), { id: "run-7" });
  await evaluate(`snapshot.agent = null; emitState({ ...snapshot })`);
  await until(`q("#browser-agent").hidden`);
  await evaluate(`window.fetch = fetch0`);

  // Start a run that keeps going.
  await evaluate(`q("#prompt").value = "Long task"; q("#prompt").dispatchEvent(new Event("input")); q("#composer").requestSubmit()`);
  await until(`!q("#stop").hidden && q(".session-row.running")`);
  const id = await evaluate(`q(".session-row.running").dataset.sessionId`);

  // Configuration changes during a run say they apply to the next run.
  await evaluate(`q('[data-view="settings"]').click()`);
  await until(`!q("#run-config-banner").hidden`);
  assert.equal(await evaluate(`q("#run-config-banner").children[1].textContent`), "A run is active. Changes apply to the next run.");
  await evaluate(`q("#run-config-banner button").click()`);
  await until(`!q("#chat").hidden`);
  await evaluate(`q('[data-view="settings"]').click(); q('[data-settings="agent"]').click()`);
  await until(`!q("#agent-settings fieldset").disabled`);
  await evaluate(`(() => { const field = q("#autonomy"); field.value = field.value === "85" ? "60" : "85";
    field.dispatchEvent(new Event("input", { bubbles: true })); q("#agent-settings").requestSubmit(); })()`);
  await until(`!q("#next-run-note").hidden && q("#next-run-note").textContent.includes("Applies to the next run")`);
  assert.match(await evaluate(`q("#next-run-note").textContent`),
    /Configuration saved · Applies to the next run\. Active runs keep their earlier settings\./);
  await evaluate(`q('[data-view="chat"]').click()`);

  // Safe actions and new chats stay available during this run.
  assert.deepEqual(await evaluate(`["rename", "export", "delete", "thread-manage", "new"].map((key) => q("#" + key).disabled)`),
    [false, false, false, false, false]);
  assert.equal(await evaluate(`q("#delete").textContent.trim()`), "Stop and delete chat…");
  assert.equal(await evaluate(`[...q(".session-row.running").querySelectorAll(".action-menu button")].find((item) => item.textContent.includes("Rename")).disabled`), false);

  // Rename the running chat; the transcript stays.
  await evaluate(`q("#rename").click()`);
  await until(`q("#dialog").open`);
  await evaluate(`q("#dialog-form").elements.title.value = "Live rename"; q("#confirm").click()`);
  await until(`!q("#dialog").open && q("#breadcrumb").textContent === "Live rename"`);
  assert.ok(await evaluate(`[...document.querySelectorAll(".message.user")].some((item) => item.textContent.includes("Long task"))`));
  assert.equal(await evaluate(`!q("#stop").hidden`), true);
  const header = JSON.parse((await readFile(join(home, "sessions", `${id}.jsonl`), "utf8")).split("\n")[0]);
  assert.equal(header.title, "Live rename");

  // Details show disabled history actions with a reason, and Stop and delete.
  await evaluate(`q("#thread-manage").click()`);
  await until(`[...document.querySelectorAll("#dialog button")].some((item) => item.textContent === "Stop and delete…")`);
  assert.deepEqual(await evaluate(`["Fork…", "Revert…", "Inject message…", "Compact…", "Archive…"].map((label) =>
    [...document.querySelectorAll("#dialog button")].find((item) => item.textContent === label)?.disabled)`), [true, true, true, true, true]);
  assert.match(await evaluate(`q("#dialog").textContent`), /This chat is running\. Stop the run to fork, revert, inject, compact or archive it\./);
  await evaluate(`[...document.querySelectorAll("#dialog button")].find((item) => item.textContent === "Stop and delete…").click()`);
  await until(`q("#confirm").textContent === "Stop and delete chat"`);
  assert.match(await evaluate(`q("#dialog").textContent`), /stops the running turn, waits for its tools to finish/);
  await evaluate(`q("#confirm").click()`);
  await until(`!q("#dialog").open && q("#stop").hidden && !q(".session-row[data-session-id='${id}']")`);
  assert.equal(existsSync(join(home, "sessions", `${id}.jsonl`)), false);
  assert.equal(await evaluate(`q("#new").disabled`), false);
  assert.equal(await evaluate(`q("#alert").hidden || !/not found/i.test(q("#alert").textContent)`), true);
});
