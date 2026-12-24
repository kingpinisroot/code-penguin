import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDesktop } from "../../dist/desktop/server.mjs";
import { appendSessionEvent, createSession } from "../../src/sessions/index.ts";

const executable = process.env.PENGUIN_TEST_BROWSER;
const skip = (!executable || typeof WebSocket !== "function") && "Use Node 22+ and set PENGUIN_TEST_BROWSER to a Chromium executable";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO5sAAAAASUVORK5CYII=";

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

const defaultPreferences = () => ({
  get: () => ({ defaults: { permissionPreset: "read-only", enterToSend: true, duringRunMode: "queue", queueAfterRun: true } }),
  keyStorage: () => false,
  key: async () => undefined,
  save: async () => {},
});

async function openDesktop(t, { seed, initScript, preferences, files = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), "penguin-composer-ux-"));
  const home = join(root, "home");
  const workspace = join(root, "project");
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await Promise.all([mkdir(home), mkdir(workspace)]);
  for (const [name, content] of Object.entries(files)) {
    const target = join(workspace, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  if (seed) await seed({ home, workspace });
  const { url, server } = await startDesktop({ cwd: workspace, preferences: preferences ?? defaultPreferences() });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const { send, evaluate } = await browserPage(t, join(root, "browser"));
  if (initScript) {
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: initScript });
  }
  await send("Page.navigate", { url });
  const until = expression => waitFor(() => evaluate(expression), expression);
  await until('document.querySelector(".session") && !document.querySelector("#thread-picker-open").disabled');
  await evaluate(`window.q = selector => document.querySelector(selector);
    window.$$ = selector => [...document.querySelectorAll(selector)];
    window.openChat = title => {
      const row = [...document.querySelectorAll("button.session")].find(node => node.querySelector("span")?.textContent === title);
      if (!row) throw new Error("Missing chat " + title);
      row.click();
    };
    window.setPrompt = value => {
      const input = q("#prompt");
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    void 0`);
  return { root, home, workspace, url, send, evaluate, until };
}

const makeSession = async ({ workspace, home }, title) =>
  createSession({ workspace, penguinHome: home, model: "fixture", title });

test("composer adds and removes inline chips, accepts dropped and clipboard images, and auto-opens the code composer",
  { skip, timeout: 45_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-composer-ux-files-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const fileRoot = root;
    await mkdir(fileRoot, { recursive: true });
    const notePath = join(fileRoot, "note.txt");
    const dropPath = join(fileRoot, "drop.txt");
    const clipPath = join(fileRoot, "clip.png");
    await Promise.all([
      writeFile(notePath, "A note."),
      writeFile(dropPath, "Dropped file."),
      writeFile(clipPath, Buffer.from(PNG, "base64")),
    ]);
    const initScript = `window.clipboardCalls = 0;
      window.penguinDesktop = {
        chooseSources: async () => [],
        readClipboardImage: async () => {
          window.clipboardCalls++;
          return { ok: true, attachment: { name: "clip.png", path: ${JSON.stringify(clipPath)}, kind: "file" },
            mimeType: "image/png", size: 68, width: 1, height: 1 };
        },
        getPathForFile: file => file?.__fixturePath || "",
        getPathsForFiles: files => [...(files || [])].map(file => file?.__fixturePath).filter(Boolean),
      };`;
    const { evaluate, until } = await openDesktop(t, {
      initScript,
      files: { "note.txt": "Workspace note." },
      seed: async context => { await makeSession(context, "Composer"); },
    });
    await evaluate('openChat("Composer")');
    await until('q("#breadcrumb").textContent === "Composer" && !q("#runtime").disabled');

    // Mentioning a file renders a removable inline context chip.
    await evaluate(`setPrompt("Check @note")`);
    await until('q("#mention-palette [aria-selected=true]")?.textContent.includes("note.txt")');
    await evaluate(`q("#prompt").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`);
    await until('!q("#pending-attachments").hidden && q("#pending-attachments .attachment-chip") && q("#prompt").hidden');
    assert.deepEqual(await evaluate(`[...$$("#pending-attachments .attachment-name")].map(node => node.textContent)`), ["note.txt"]);
    assert.equal(await evaluate(`q("#prompt").value`), "Check @note.txt ");
    assert.equal(await evaluate(`q("#pending-attachments").getAttribute("role")`), "group");
    assert.deepEqual(await evaluate(`(() => {
      const node = q('#pending-attachments .attachment-chip button[aria-label="Remove note.txt"]');
      return node ? {
        tag: node.tagName,
        label: node.getAttribute("aria-label"),
        hidden: node.hidden || node.closest("[hidden]") !== null,
        disabled: node.disabled,
      } : null;
    })()`), { tag: "BUTTON", label: "Remove note.txt", hidden: false, disabled: false });
    await evaluate(`q('#pending-attachments button[aria-label="Remove note.txt"]').click()`);
    await until('q("#pending-attachments").hidden && !q("#prompt").hidden');
    assert.equal(await evaluate(`q("#prompt").value.includes("@note.txt")`), false);
    assert.deepEqual(await evaluate(`$$("#pending-attachments .attachment-chip").length`), 0);

    // Drag-over highlights the composer and dropping a stubbed local file attaches it.
    await evaluate(`(() => {
      const file = new File(["Dropped"], "drop.txt", { type: "text/plain" });
      file.__fixturePath = ${JSON.stringify(dropPath)};
      const data = new DataTransfer();
      data.items.add(file);
      window.dropData = data;
      window.overEvent = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: data });
      q("#composer").dispatchEvent(window.overEvent);
    })()`);
    assert.equal(await evaluate(`q("#composer").classList.contains("drag-over") && window.overEvent.defaultPrevented`), true);
    await evaluate(`q("#composer").dispatchEvent(new DragEvent("dragleave", { bubbles: true, relatedTarget: document.body }))`);
    assert.equal(await evaluate(`q("#composer").classList.contains("drag-over")`), false);
    await evaluate(`(() => {
      q("#composer").dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: window.dropData }));
      q("#composer").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: window.dropData }));
    })()`);
    await until('$$("#pending-attachments .attachment-name").map(node => node.textContent).includes("drop.txt")');
    assert.equal(await evaluate(`q("#composer").classList.contains("drag-over")`), false);
    await until('q("#toasts .toast")?.textContent.includes("Attached drop.txt · 1/16")');
    await evaluate(`q('#pending-attachments button[aria-label="Remove drop.txt"]').click()`);
    await until('q("#pending-attachments").hidden');

    // The Paste image menu and an image paste both use preload's readClipboardImage().
    await evaluate('q("#attachment-menu").open = true; q("#attach-image").click()');
    await until('$$("#pending-attachments .attachment-name").map(node => node.textContent).includes("clip.png")');
    assert.equal(await evaluate("window.clipboardCalls"), 1);
    await evaluate(`q('#pending-attachments button[aria-label="Remove clip.png"]').click()`);
    await until('q("#pending-attachments").hidden');
    await evaluate(`(() => {
      const file = new File([new Uint8Array([137, 80, 78, 71])], "pasted.png", { type: "image/png" });
      const data = new DataTransfer();
      data.items.add(file);
      const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
      q("#prompt").dispatchEvent(event);
    })()`);
    await until('q("#pending-attachments").textContent.includes("clip.png") && window.clipboardCalls === 2');
    await evaluate(`q('#pending-attachments button[aria-label="Remove clip.png"]').click()`);
    await until('q("#pending-attachments").hidden && !q("#prompt").hidden');

    // Pasting multiline code opens the code composer instead of filling the prompt.
    const code = "export function add(a, b) {\n  return a + b;\n}\n";
    await evaluate(`(() => {
      const data = new DataTransfer();
      data.setData("text/plain", ${JSON.stringify(code)});
      window.codePaste = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
      q("#prompt").dispatchEvent(window.codePaste);
    })()`);
    await until('!q("#code-composer").hidden');
    assert.equal(await evaluate("window.codePaste.defaultPrevented"), true);
    assert.equal(await evaluate(`q("#code-composer-input").value`), code);
    assert.equal(await evaluate(`document.activeElement === q("#code-composer-input")`), true);
    assert.equal(await evaluate(`q("#insert-code").getAttribute("aria-expanded")`), "true");
    await evaluate(`q("#code-composer-lang").value = "js"; q("#code-composer-insert").click()`);
    await until('q("#code-composer").hidden');
    assert.match(await evaluate(`q("#prompt").value`), /```js\nexport function add\(a, b\) \{\n  return a \+ b;\n\}\n```/);
    assert.equal(await evaluate(`q("#insert-code").getAttribute("aria-expanded")`), "false");

    // Plain prose pastes do not open the code composer.
    await evaluate(`setPrompt("")`);
    await evaluate(`(() => {
      const data = new DataTransfer();
      data.setData("text/plain", "Just a sentence.\\nAnd another sentence.");
      q("#prompt").dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    })()`);
    assert.equal(await evaluate(`q("#code-composer").hidden`), true);
  });

test("composer counter tracks the 48000-character limit and enforces the 16-item attachment cap",
  { skip, timeout: 45_000 }, async (t) => {
    const files = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`file-${index}.txt`, `File ${index}`]));
    const initScript = `window.nextPaths = [];
      window.penguinDesktop = { chooseSources: async () => window.nextPaths };`;
    const { workspace, evaluate, until } = await openDesktop(t, {
      initScript,
      files,
      seed: async context => { await makeSession(context, "Limits"); },
    });
    await evaluate('openChat("Limits")');
    await until('q("#breadcrumb").textContent === "Limits" && !q("#runtime").disabled');

    assert.equal(await evaluate(`q("#prompt-count").textContent`), "0 / 48000");
    await evaluate('setPrompt("abc")');
    assert.equal(await evaluate(`q("#prompt-count").textContent`), "3 / 48000");
    assert.equal(await evaluate(`q("#prompt-count").classList.contains("near-limit")`), false);
    await evaluate(`setPrompt("a".repeat(43199))`);
    assert.equal(await evaluate(`q("#prompt-count").textContent`), "43199 / 48000");
    assert.equal(await evaluate(`q("#prompt-count").classList.contains("near-limit")`), false);
    await evaluate(`setPrompt("a".repeat(43200))`);
    assert.equal(await evaluate(`q("#prompt-count").textContent`), "43200 / 48000");
    assert.equal(await evaluate(`q("#prompt-count").classList.contains("near-limit")`), true);
    await evaluate(`setPrompt("a".repeat(48001))`);
    assert.equal(await evaluate(`q("#prompt-count").textContent`), "48001 / 48000");
    assert.equal(await evaluate(`q("#send").disabled`), true);
    assert.equal(await evaluate(`!q("#send-reason").hidden && /Shorten your message to 48000 characters/.test(q("#send-reason").textContent)`), true);
    await evaluate('setPrompt("short")');
    assert.equal(await evaluate(`q("#prompt-count").textContent`), "5 / 48000");
    assert.equal(await evaluate(`q("#send-reason").textContent.includes("Shorten your message")`), false);

    await evaluate('setPrompt("")');
    const paths = Array.from({ length: 17 }, (_, index) => join(workspace, `file-${index}.txt`));
    await evaluate(`window.nextPaths = ${JSON.stringify(paths)}`);
    await evaluate('q("#attach").click()');
    await until('q("#alert span").textContent.includes("Attach up to 16 files or folders per message.")');
    assert.equal(await evaluate(`$$("#pending-attachments .attachment-chip").length`), 0);

    await evaluate(`window.nextPaths = ${JSON.stringify(paths.slice(0, 16))}`);
    await evaluate('q("#attach").click()');
    await until('$$("#pending-attachments .attachment-chip").length === 16');
    await until('q("#toasts").textContent.includes("Attached 16 items · 16/16")');
    assert.equal(await evaluate(`q("#pending-attachments").hidden`), false);
    assert.equal(await evaluate(`q("#prompt").hidden`), true);

    await evaluate(`window.nextPaths = ${JSON.stringify([paths[16]])}`);
    await evaluate('q("#attach").click()');
    await until('q("#alert span").textContent.includes("Attach up to 16 files or folders per message.")');
    assert.equal(await evaluate(`$$("#pending-attachments .attachment-chip").length`), 16);

    // Removing a chip frees a slot for another attachment.
    await evaluate(`q('#pending-attachments button[aria-label="Remove file-0.txt"]').click()`);
    await until('$$("#pending-attachments .attachment-chip").length === 15');
    await evaluate('q("#attach").click()');
    await until('$$("#pending-attachments .attachment-chip").length === 16 && $$("#pending-attachments .attachment-name").some(node => node.textContent === "file-16.txt")');
  });

test("attachments survive chat switches, queued follow-ups, cancellation and failed sends",
  { skip, timeout: 50_000 }, async (t) => {
    const initScript = `window.nextPaths = [];
      window.penguinDesktop = { chooseSources: async () => window.nextPaths };`;
    const { workspace, evaluate, until } = await openDesktop(t, {
      initScript,
      files: { "switch.txt": "Switch", "queue.txt": "Queue", "fail.txt": "Fail" },
      seed: async context => {
        await makeSession(context, "Primary");
        await makeSession(context, "Other");
      },
    });
    const paths = {
      switch: join(workspace, "switch.txt"),
      queue: join(workspace, "queue.txt"),
      fail: join(workspace, "fail.txt"),
    };
    await evaluate('openChat("Primary")');
    await until('q("#breadcrumb").textContent === "Primary" && !q("#runtime").disabled');

    // An attachment draft stays with its chat.
    await evaluate(`window.nextPaths = ${JSON.stringify([paths.switch])}; q("#attach").click()`);
    await until('$$("#pending-attachments .attachment-name").map(node => node.textContent).includes("switch.txt")');
    await evaluate('openChat("Other")');
    await until('q("#breadcrumb").textContent === "Other" && q("#pending-attachments").hidden && !q("#prompt").hidden');
    assert.deepEqual(await evaluate(`$$("#pending-attachments .attachment-chip").length`), 0);
    await evaluate('openChat("Primary")');
    await until('q("#breadcrumb").textContent === "Primary" && q("#pending-attachments").textContent.includes("switch.txt")');
    await evaluate(`q('#pending-attachments button[aria-label="Remove switch.txt"]').click()`);
    await until('q("#pending-attachments").hidden');

    // Deterministic run stream: the first run stays active until the test emits events.
    await evaluate(`window.runs = []; window.steerCalls = []; window.stopCalls = [];
      const originalFetch = window.fetch;
      window.emitRun = (index, type, data) => runs[index].emit(type, data);
      window.closeRun = index => runs[index].close();
      window.fetch = (path, options) => {
        if (path === "/api/run") {
          const body = JSON.parse(options.body);
          return new Response(new ReadableStream({ start(controller) {
            const write = (type, data) => controller.enqueue(new TextEncoder().encode(
              JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
            const index = runs.length;
            runs.push({ body, emit: write, close: () => controller.close() });
            write("started", { id: "run-" + index, kind: "chat", sessionId: body.session, projectId: body.projectId,
              guidance: { mode: "queued" } });
            write("steer_ready", { id: "run-" + index });
          } }));
        }
        if (path === "/api/steer") {
          steerCalls.push(JSON.parse(options.body));
          return Response.json({ error: "Guidance is text only" }, { status: 400 });
        }
        if (path === "/api/stop") {
          stopCalls.push(JSON.parse(options.body));
          return Response.json({ ok: true });
        }
        return originalFetch(path, options);
      };`);
    await evaluate('setPrompt("Active run")');
    // An opened chat accepts messages once its model settings are loaded.
    await until('!q("#send").disabled');
    await evaluate('q("#composer").requestSubmit()');
    await until('runs.length === 1 && q(".session-row.running") && q("#send-hint").innerText.includes("Steer")');

    // A draft with an attachment queues for after the run instead of steering.
    await evaluate(`window.nextPaths = ${JSON.stringify([paths.queue])}; q("#attach").click()`);
    await until('$$("#pending-attachments .attachment-name").map(node => node.textContent).includes("queue.txt")');
    await evaluate('setPrompt("Cancel note")');
    await until('q("#send-label").textContent === "Queue after run"');
    assert.equal(await evaluate(`q("#send-hint").innerText.includes("Queue after run")`), false);
    await evaluate('q("#composer").requestSubmit()');
    await until('q("#guidance [data-guidance-id^=after-]")?.textContent.includes("Cancel note") && q("#guidance").textContent.includes("queue.txt")');
    assert.match(await evaluate(`q("#guidance").innerText`), /Queued for after this run/);
    assert.equal(await evaluate(`q("#prompt").value === "" && q("#pending-attachments").hidden`), true);
    assert.equal(await evaluate("steerCalls.length"), 0);

    // Cancelling keeps the text and attachment; the run ends and "Use as message" restores them.
    await evaluate(`[...$$("#guidance button")].find(node => node.textContent === "Cancel").click()`);
    await until('q("#guidance [data-status=cancelled]")?.textContent.includes("queue.txt")');
    await evaluate('emitRun(0, "finished", { code: 0, stopped: false }); closeRun(0)');
    await until('!q(".session-row.running") && !q("#runtime").disabled');
    await until('!$$("#guidance [data-status=cancelled] button").find(node => node.textContent === "Use as message").disabled');
    await evaluate(`[...$$("#guidance button")].find(node => node.textContent === "Use as message").click()`);
    await until('!q("#guidance [data-guidance-id^=after-]") && q("#prompt").value === "Cancel note" && q("#pending-attachments").textContent.includes("queue.txt")');
    assert.deepEqual(await evaluate(`$$("#pending-attachments .attachment-name").map(node => node.textContent)`), ["queue.txt"]);

    // Sending that restored draft starts a new run with its attachment.
    await evaluate('q("#composer").requestSubmit()');
    await until('runs.length === 2 && q(".session-row.running")');
    assert.equal(await evaluate(`runs[1].body.prompt`), "Cancel note");
    assert.equal(await evaluate(`runs[1].body.attachments?.[0]?.path`), paths.queue);
    assert.match(await evaluate(`runs[1].body.attachments?.[0]?.name`), /queue\.txt/);
    assert.equal(await evaluate(`q("#pending-attachments").hidden`), true);

    // A queued follow-up with an attachment starts its own run after the active one completes.
    await evaluate(`window.nextPaths = ${JSON.stringify([paths.queue])}; q("#attach").click()`);
    await until('q("#pending-attachments").textContent.includes("queue.txt")');
    await evaluate('setPrompt("Queued note")');
    await until('q("#send-label").textContent === "Queue after run"');
    await evaluate('q("#composer").requestSubmit()');
    await until('q("#guidance [data-status=queued]")?.textContent.includes("Queued note") && q("#guidance").textContent.includes("queue.txt")');
    await evaluate('emitRun(1, "finished", { code: 0, stopped: false }); closeRun(1)');
    await until('runs.length === 3');
    assert.equal(await evaluate(`runs[2].body.prompt`), "Queued note");
    assert.equal(await evaluate(`runs[2].body.attachments?.[0]?.path`), paths.queue);
    assert.match(await evaluate(`runs[2].body.attachments?.[0]?.name`), /queue\.txt/);
    await evaluate('emitRun(2, "finished", { code: 0, stopped: false }); closeRun(2)');
    await until('!q("#runtime").disabled && !q(".session-row.running") && q("#pending-attachments").hidden');

    // A failed send keeps the attachment with the draft and on the failure card.
    await evaluate(`window.nextPaths = ${JSON.stringify([paths.fail])}; q("#attach").click()`);
    await until('q("#pending-attachments").textContent.includes("fail.txt")');
    await evaluate('setPrompt("Will fail"); q("#composer").requestSubmit()');
    await until('runs.length === 4');
    await evaluate('emitRun(3, "error", "Provider down"); emitRun(3, "finished", { code: 1, stopped: false }); closeRun(3)');
    await until('q(".message.user.send-failure")?.textContent.includes("fail.txt") && !q("#runtime").disabled');
    assert.match(await evaluate(`q(".message.user.send-failure").textContent`), /Will fail/);
    assert.match(await evaluate(`q(".message.user.send-failure").textContent`), /Provider down/);
    await until('q("#prompt").value === "Will fail" && q("#pending-attachments").textContent.includes("fail.txt")');
    assert.deepEqual(await evaluate(`$$("#pending-attachments .attachment-name").map(node => node.textContent)`), ["fail.txt"]);
  });

test("composer keyboard shortcuts cycle permissions, stop with a double Escape, stash drafts and search prompt history",
  { skip, timeout: 50_000 }, async (t) => {
    const keydown = (key, options = {}) => `q(${JSON.stringify(options.selector ?? "#prompt")}).dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true, ...${JSON.stringify(options)} }))`;
    const { evaluate, until, send } = await openDesktop(t, {
      seed: async context => {
        const chat = await makeSession(context, "Keys");
        await appendSessionEvent(chat, { type: "user", role: "user", content: "First prompt" });
        await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "Answer one" });
        await appendSessionEvent(chat, { type: "user", role: "user", content: "Attached prompt",
          attachments: [{ id: "note", name: "note.txt", path: join(context.workspace, "note.txt"), kind: "file" }] });
        await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "Answer two" });
        await appendSessionEvent(chat, { type: "user", role: "user", content: "Latest prompt" });
        await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "Answer three" });
      },
      files: { "note.txt": "History note." },
    });
    await evaluate('openChat("Keys")');
    await until('q("#breadcrumb").textContent === "Keys" && !q("#runtime").disabled');
    const shiftTab = (selector = "#prompt") => evaluate(keydown("Tab", { shiftKey: true, selector }));
    assert.equal(await evaluate(`q("#permission-label").textContent`), "Read Only");
    assert.match(await evaluate(`q("#permission-picker summary").getAttribute("aria-keyshortcuts")`), /Shift\+Tab/);

    await evaluate('q("#prompt").focus()');
    await shiftTab();
    await until('q("#permission-label").textContent === "Workspace Write"');
    await shiftTab();
    await until('q("#dialog").open && q("#dialog-title").textContent === "Enable Full Access?"');
    assert.match(await evaluate(`q("#dialog-body").textContent`), /sandbox|isolation/i);
    await evaluate('q("#cancel").click()');
    await until('!q("#dialog").open');
    assert.equal(await evaluate(`q("#permission-label").textContent`), "Workspace Write");
    await evaluate(`q("#prompt").focus()`);
    await shiftTab();
    await until('q("#dialog").open && q("#dialog-title").textContent === "Enable Full Access?"');
    await evaluate('q("#confirm").click()');
    await until('!q("#dialog").open && q("#permission-label").textContent === "Full Access" && q("#permission-picker").dataset.fullAccess === "true"');
    await until('document.activeElement === q("#prompt")');
    await shiftTab();
    await until('q("#permission-label").textContent === "Custom"');

    // ArrowUp/ArrowDown recall saved prompts, including attachment context.
    await evaluate('setPrompt(""); q("#prompt").focus()');
    const arrow = (key) => evaluate(`(() => {
      const editor = q("#pending-attachments").hidden ? q("#prompt") : q("#pending-attachments");
      editor.focus();
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
    })()`);
    await arrow("ArrowUp");
    await until('q("#prompt").value === "Latest prompt"');
    await arrow("ArrowUp");
    await until('q("#prompt").value === "Attached prompt" && !q("#pending-attachments").hidden && q("#pending-attachments").textContent.includes("note.txt")');
    await arrow("ArrowDown");
    await until('q("#prompt").value === "Latest prompt" && q("#pending-attachments").hidden && !q("#prompt").hidden');
    await arrow("ArrowDown");
    await until('q("#prompt").value === ""');

    // Ctrl+S stashes a draft and restores it from an empty composer.
    await evaluate('setPrompt("Stashed draft")');
    await evaluate(keydown("s", { ctrlKey: true }));
    await until('q("#prompt").value === "" && q("#toasts").textContent.includes("Draft stashed")');
    await evaluate(keydown("s", { ctrlKey: true }));
    await until('q("#prompt").value === "Stashed draft"');
    await evaluate('setPrompt("Unsaved draft")');

    // Ctrl+R opens searchable history; restoring stashes the current draft.
    await evaluate(keydown("r", { ctrlKey: true }));
    await until('q("#dialog").open && q("#dialog-title").textContent === "Prompt history" && q("#prompt-history-search") && q("#prompt-history-list")');
    await evaluate(`(() => {
      const search = q("#prompt-history-search");
      search.value = "attached";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await until('q("#prompt-history-list").options.length === 1 && q("#prompt-history-list").options[0].textContent.includes("Attached prompt")');
    assert.match(await evaluate(`q(".prompt-preview").textContent`), /Attached prompt/);
    assert.match(await evaluate(`q(".prompt-preview").textContent`), /note\.txt/);
    await evaluate('q("#confirm").click()');
    await until('!q("#dialog").open && q("#prompt").value === "Attached prompt" && q("#pending-attachments").textContent.includes("note.txt")');
    await evaluate(`q('#pending-attachments button[aria-label="Remove note.txt"]').click()`);
    await until('q("#pending-attachments").hidden');
    await evaluate('setPrompt("")');

    // The History button lists the stashed draft, and Ctrl+S restores it.
    await evaluate('q("#prompt-history").click()');
    await until('q("#dialog").open && q("#prompt-history-list").options.length > 0');
    await evaluate(`(() => {
      const search = q("#prompt-history-search");
      search.value = "unsaved";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await until('q("#prompt-history-list").options.length === 1 && q("#prompt-history-list").options[0].textContent.includes("Stashed · Unsaved draft")');
    await evaluate('q("#cancel").click()');
    await until('!q("#dialog").open');
    await evaluate(keydown("s", { ctrlKey: true }));
    await until('q("#prompt").value === "Unsaved draft"');

    // Escape stops a composer-focused run only on a second press within 600 ms.
    await evaluate(`window.runs = []; window.stopCalls = [];
      const originalFetch = window.fetch;
      window.emitRun = (index, type, data) => runs[index].emit(type, data);
      window.closeRun = index => runs[index].close();
      window.fetch = (path, options) => {
        if (path === "/api/run") {
          const body = JSON.parse(options.body);
          return new Response(new ReadableStream({ start(controller) {
            const write = (type, data) => controller.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
            const index = runs.length;
            runs.push({ body, emit: write, close: () => controller.close() });
            write("started", { id: "escape-run-" + index, kind: "chat", sessionId: body.session, projectId: body.projectId,
              guidance: { mode: "queued" } });
            write("steer_ready", { id: "escape-run-" + index });
          } }));
        }
        if (path === "/api/stop") {
          stopCalls.push(JSON.parse(options.body));
          return Response.json({ ok: true });
        }
        return originalFetch(path, options);
      };`);
    const escape = () => evaluate(`q("#prompt").focus(); q("#prompt").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
    const finishRun = async index => {
      await evaluate(`emitRun(${index}, "finished", { code: 0, stopped: true }); closeRun(${index})`);
      await until('!q(".session-row.running") && !q("#runtime").disabled');
    };
    await evaluate('setPrompt("Run one"); q("#composer").requestSubmit()');
    await until('runs.length === 1 && q(".session-row.running")');
    await escape();
    await delay(150);
    assert.equal(await evaluate("stopCalls.length"), 0, "one Escape only arms the stop");
    await escape();
    await until('stopCalls.length === 1');
    assert.deepEqual(await evaluate("stopCalls[0]"), { id: "escape-run-0" });
    await finishRun(0);

    // A pause longer than 600 ms starts over, and another key cancels the armed press.
    await evaluate('setPrompt("Run two"); q("#composer").requestSubmit()');
    await until('runs.length === 2 && q(".session-row.running")');
    await escape();
    await delay(650);
    await escape();
    await delay(100);
    assert.equal(await evaluate("stopCalls.length"), 1, "a slow second Escape does not stop");
    await evaluate(`q("#prompt").dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }))`);
    await escape();
    await delay(100);
    assert.equal(await evaluate("stopCalls.length"), 1, "another key cancels the armed Escape");
    await escape();
    await until('stopCalls.length === 2');
    assert.deepEqual(await evaluate("stopCalls[1]"), { id: "escape-run-1" });
    await finishRun(1);

    // The preference defaults on, can be turned off, and round-trips through reload.
    await evaluate(`q('[data-view="settings"]').click(); q('[data-settings="interface"]').click()`);
    assert.equal(await evaluate(`q("#escape-interrupt").checked`), true);
    assert.equal(await evaluate(`localStorage.getItem("penguin.escapeInterrupt")`), null);
    await evaluate('q("#escape-interrupt").click()');
    assert.equal(await evaluate(`localStorage.getItem("penguin.escapeInterrupt")`), "false");
    await evaluate(`q('[data-view="chat"]').click()`);
    await evaluate('setPrompt("Run three"); q("#composer").requestSubmit()');
    await until('runs.length === 3 && q(".session-row.running")');
    await escape();
    await escape();
    await delay(150);
    assert.equal(await evaluate("stopCalls.length"), 2, "the disabled preference ignores both presses");
    await finishRun(2);
    await evaluate(`q('[data-view="settings"]').click(); q('[data-settings="interface"]').click(); q("#escape-interrupt").click()`);
    assert.equal(await evaluate(`localStorage.getItem("penguin.escapeInterrupt")`), "true");

    await evaluate("window.beforeReload = true");
    await send("Page.reload");
    await until('!window.beforeReload && document.querySelector("#new")?.disabled === false');
    await until('document.querySelector("#escape-interrupt")?.checked && localStorage.getItem("penguin.escapeInterrupt") === "true"');
  });

test("composer starts on one row, grows within min(40vh, 360px) and hides the empty send reason",
  { skip, timeout: 45_000 }, async (t) => {
    const { evaluate, until, send } = await openDesktop(t, {
      files: { "note.txt": "Attachment note." },
      seed: async context => { await makeSession(context, "Composer size"); },
    });
    await evaluate('openChat("Composer size")');
    await until('q("#breadcrumb").textContent === "Composer size" && !q("#runtime").disabled');
    await evaluate(`window.promptBox = selector => {
      const input = q(selector);
      const style = getComputedStyle(input);
      return { rows: input.rows, height: input.getBoundingClientRect().height,
        maxHeight: style.maxHeight, scrollHeight: input.scrollHeight, clientHeight: input.clientHeight,
        viewport: innerHeight };
    };`);

    const initial = await evaluate('promptBox("#prompt")');
    assert.equal(initial.rows, 1);
    assert.ok(initial.height >= 40 && initial.height <= 46, `one-row height ${initial.height}`);
    assert.equal(await evaluate('q("#send").disabled'), true);
    assert.equal(await evaluate('q("#send-reason").hidden'), true);
    assert.equal(await evaluate('q("#send-reason").textContent'), "Enter a message or attach a file.");

    // Whitespace alone is still an empty composer; a valid line keeps the reason hidden.
    await evaluate('setPrompt("   \\n  ")');
    assert.equal(await evaluate('q("#send-reason").hidden'), true);
    await evaluate('setPrompt("One line")');
    const single = await evaluate('promptBox("#prompt")');
    assert.ok(Math.abs(single.height - initial.height) <= 1, `single-line height ${single.height}`);
    assert.equal(await evaluate('q("#send-reason").hidden'), true);

    await evaluate('setPrompt("one\\ntwo\\nthree\\nfour\\nfive")');
    const multiline = await evaluate('promptBox("#prompt")');
    assert.ok(multiline.height > initial.height + 10, `multiline height ${multiline.height} > ${initial.height}`);
    const longText = 'Array.from({ length: 80 }, (_, index) => "line " + index).join("\\n")';
    await evaluate(`setPrompt(${longText})`);
    const capped = await evaluate('promptBox("#prompt")');
    const defaultCap = Math.min(capped.viewport * 0.4, 360);
    assert.ok(Math.abs(capped.height - defaultCap) <= 1.5, `capped height ${capped.height} ~ ${defaultCap}`);
    assert.ok(capped.scrollHeight > capped.clientHeight, "overflow scrolls inside the capped composer");

    // The inline context editor shares the same cap as the textarea.
    await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 1000, deviceScaleFactor: 1, mobile: false });
    await until('Math.abs(innerHeight - 1000) <= 1');
    const tallText = await evaluate('promptBox("#prompt")');
    assert.ok(Math.abs(tallText.height - 360) <= 1.5, `tall cap ${tallText.height}`);
    await evaluate('setPrompt("")');
    await until('!q("#prompt").hidden && q("#pending-attachments").hidden');
    await evaluate('setPrompt("@note")');
    await until('!q("#mention-palette").hidden && [...document.querySelectorAll("#mention-palette .mention-item span")].some(node => node.textContent === "note.txt")');
    await evaluate('q("#prompt").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))');
    await until('q("#prompt").hidden && !q("#pending-attachments").hidden && q("#pending-attachments").textContent.includes("note.txt")');
    const inlineInitial = await evaluate('promptBox("#pending-attachments")');
    await evaluate(`setPrompt("@note.txt " + ${longText})`);
    await until('!q("#pending-attachments").hidden && q("#pending-attachments").getBoundingClientRect().height >= 358');
    const inlineTall = await evaluate('promptBox("#pending-attachments")');
    assert.ok(inlineTall.height > inlineInitial.height + 10 && Math.abs(inlineTall.height - 360) <= 1.5,
      `inline tall height ${inlineTall.height} (from ${inlineInitial.height})`);
    assert.ok(inlineTall.scrollHeight > inlineTall.clientHeight, "long inline context scrolls inside the capped editor");
    await evaluate('setPrompt("")');
    await until('!q("#prompt").hidden && q("#pending-attachments").hidden');

    await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 500, deviceScaleFactor: 1, mobile: false });
    await until('Math.abs(innerHeight - 500) <= 1');
    await evaluate(`setPrompt(${longText})`);
    const shortText = await evaluate('promptBox("#prompt")');
    assert.ok(Math.abs(shortText.height - 200) <= 1.5, `short viewport cap ${shortText.height}`);

    await evaluate('setPrompt("")');
    const cleared = await evaluate('promptBox("#prompt")');
    assert.ok(Math.abs(cleared.height - initial.height) <= 1, `cleared height ${cleared.height}`);
    assert.equal(await evaluate('q("#send-reason").hidden'), true);

    // A real draft limit error stays visible.
    await evaluate('setPrompt("a".repeat(48001))');
    assert.equal(await evaluate('q("#send").disabled'), true);
    assert.equal(await evaluate('q("#send-reason").hidden'), false);
    assert.match(await evaluate('q("#send-reason").textContent'), /Shorten your message to 48000 characters/);

    // Whitespace over the limit still disables Send, so its explanation must stay visible.
    await evaluate('setPrompt(" ".repeat(48001))');
    assert.equal(await evaluate('q("#send").disabled'), true);
    assert.match(await evaluate('q("#send-reason").textContent'), /Shorten your message to 48000 characters/);
    assert.equal(await evaluate('q("#send-reason").hidden'), false, "over-limit whitespace still explains the disabled Send");
  });

test("response comparison renders a line diff, keeps the chosen variant and offers Undo",
  { skip, timeout: 35_000 }, async (t) => {
    const { workspace, evaluate, until } = await openDesktop(t, {
      seed: async context => {
        const chat = await makeSession(context, "Variants");
        await appendSessionEvent(chat, { type: "user", role: "user", content: "Question" });
        const original = await appendSessionEvent(chat, {
          type: "assistant", role: "assistant", content: "Alpha line\nShared middle\nOmega line",
        });
        await appendSessionEvent(chat, {
          type: "assistant", role: "assistant", content: "Beta line\nShared middle\nFinal line",
          responseVariant: { eventIndex: original.eventIndex, id: "alt-1" },
        });
      },
    });
    await evaluate('openChat("Variants")');
    await until('q("#breadcrumb").textContent === "Variants" && !q("#runtime").disabled && q(".response-variants")?.textContent.includes("A1 / 2")');
    assert.equal(await evaluate(`q("[data-variant-compare]").disabled`), false);
    assert.equal(await evaluate(`q("[data-variant-undo]")`), null);

    await evaluate('q("[data-variant-compare]").click()');
    await until('q("#dialog").open && q("#dialog-title").textContent === "Compare responses" && q("#variant-diff")');
    assert.equal(await evaluate(`q("#dialog [name=from]").value`), "1");
    assert.equal(await evaluate(`q("#dialog [name=to]").value`), "2");
    assert.equal(await evaluate(`q("#confirm").textContent`), "Keep A2");
    assert.match(await evaluate(`q("#dialog [role=status]").textContent`), /A1 → A2 · 2 lines added · 2 removed/);
    assert.match(await evaluate(`$$("#variant-diff .added").map(node => node.textContent).join("\\n")`), /Beta line/);
    assert.match(await evaluate(`$$("#variant-diff .added").map(node => node.textContent).join("\\n")`), /Final line/);
    assert.match(await evaluate(`$$("#variant-diff .removed").map(node => node.textContent).join("\\n")`), /Alpha line/);
    assert.match(await evaluate(`$$("#variant-diff .removed").map(node => node.textContent).join("\\n")`), /Omega line/);
    assert.match(await evaluate(`q("#variant-diff").textContent`), /Shared middle/);

    await evaluate(`q("#dialog [name=to]").value = "1"; q("#dialog [name=to]").dispatchEvent(new Event("change", { bubbles: true }))`);
    await until('q("#dialog [role=status]").textContent === "Identical response text" && q("#confirm").textContent === "Keep A1"');
    await evaluate(`q("#dialog [name=to]").value = "2"; q("#dialog [name=to]").dispatchEvent(new Event("change", { bubbles: true }))`);
    await until('q("#dialog [role=status]").textContent.includes("A1 → A2") && q("#confirm").textContent === "Keep A2"');

    await evaluate('q("#confirm").click()');
    await until('!q("#dialog").open && q(".response-variants").textContent.includes("A2 / 2") && q("#messages").textContent.includes("Beta line")');
    assert.equal(await evaluate(`q("[data-variant-undo]").title`), "Return to A1");
    await until('document.activeElement === q("[data-variant-undo]")');
    await evaluate('q("[data-variant-undo]").click()');
    await until('q(".response-variants").textContent.includes("A1 / 2") && q("#messages").textContent.includes("Alpha line") && !q("[data-variant-undo]")');
  });
