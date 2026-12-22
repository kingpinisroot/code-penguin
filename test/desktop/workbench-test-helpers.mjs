import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ArtifactStore, MemoryDraftStore, startDesktop } from "../../dist/desktop/server.mjs";
import { appendSessionEvent, createSession, loadSession, runtimeLink, runtimeSegments } from "../../src/sessions/index.ts";

export const executable = process.env.PENGUIN_TEST_BROWSER;

export async function waitFor(check, description, attempts = 160) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

export const BROWSER_FLAGS = [
  "--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
  "--disable-background-networking", "--disable-component-update", "--disable-extensions",
  "--disable-sync", "--disable-crash-reporter", "--disable-breakpad", "--no-pings",
  "--no-first-run", "--no-default-browser-check", "--renderer-process-limit=2",
  "--remote-debugging-port=0",
];

export async function connectCdp(wsUrl) {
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

export async function launchBrowser(profile, switches = []) {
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
    const port = await waitFor(async () => {
      if (exitedFlag) throw new Error("Browser exited before opening debugger");
      return (await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0];
    }, "browser debugger", 600);
    const version = await waitFor(async () => {
      if (exitedFlag) throw new Error("Browser exited before opening debugger");
      const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json().catch(() => null);
      return info?.webSocketDebuggerUrl ? info : null;
    }, "browser WebSocket endpoint", 300);
    browserCdp = await connectCdp(version.webSocketDebuggerUrl);
    return { port, send: browserCdp.send, close, child, get alive() { return !closed && !exitedFlag; } };
  } catch (error) {
    await close();
    throw error;
  }
}

let sharedBrowserState = null;

export async function getSharedBrowser() {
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

export async function browserPage(t, profile, switches = []) {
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

export const threadBrowser = { skip: (!executable || typeof WebSocket !== "function") && "Requires Chromium", timeout: 35_000 };

export async function threadPage(t, seed, preferences, initScript, pluginInstaller, { dictation, switches } = {}) {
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

export function desktopApi(url) {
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

export async function stageCScreenshots({ send, evaluate }, name, target) {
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

export async function stageDScreenshots({ send }, name) {
  if (!process.env.PENGUIN_STAGE_D_REPORT) return;
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  for (const value of ["light", "dark"]) {
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
    await delay(350);
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(process.env.PENGUIN_STAGE_D_REPORT, `0.6.0-stage-d-${name}-${value}.png`), Buffer.from(data, "base64"));
  }
}

export const stageDInit = `
  window.violations = [];
  document.addEventListener("securitypolicyviolation", e => violations.push(e.violatedDirective));
  window.mod = key => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
    key, ctrlKey: true, cancelable: true, bubbles: true
  }));
`;
