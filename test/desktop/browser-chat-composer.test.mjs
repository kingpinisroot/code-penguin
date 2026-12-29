import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ArtifactStore, MemoryDraftStore, startDesktop } from "../../dist/desktop/server.mjs";
import { appendSessionEvent, createSession, loadSession, runtimeLink, runtimeSegments } from "../../src/sessions/index.ts";

import { browserPage, executable, threadBrowser, threadPage, waitFor } from "./workbench-test-helpers.mjs";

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
        "opencode-model", "opencode-effort", "claude-model", "claude-effort", "muse-model", "muse-effort", "provider", "model", "reasoning-mode"]);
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
      ["penguin", "codex", "antigravity", "opencode", "claude", "muse"]);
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
    await click(".new-chat-row #new");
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
    await click(".new-chat-row #new");
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Full Access");
    assert.equal(await evaluate(`${get(".permission-note")}.textContent`),
      "No OS sandbox or routine approval prompts. Sensitive path denials, env scrubbing, dangerous-command blocks, and browser confirmations for sensitive actions stay active.");
    await open("First chat");
    assert.equal(await evaluate(`${get("#permission-label")}.textContent`), "Workspace Write");
    await click("#chat-actions summary");
    await click("#usage-open");
    assert.equal(await evaluate(`document.querySelector("#dialog-title").textContent`), "Chat usage");
  });

test("Full Access confirmation belongs to the draft or saved chat that requested it", threadBrowser, async t => {
  const { evaluate, until, submit } = await threadPage(t, create => create("Saved chat"), {
    get: () => ({ defaults: { permissionPreset: "read-only", sandbox: "off" } }),
    keyStorage: () => false, key: async () => undefined, save: async () => {},
  }, `(() => {
    const original = window.fetch;
    window.fetch = async (path, options) => {
      if (path === "/api/runtimes") {
        const data = await (await original(path, options)).json();
        const codex = data.descriptors?.find(item => item.id === "codex");
        if (codex) codex.installed = true;
        return Response.json(data);
      }
      return original(path, options);
    };
  })();`);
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
  await until('q("[data-call-id=read] .tool-output .storage-note")');
  await evaluate('emit("message", {role:"assistant",responseId:"r2",content:"…[tool arguments truncated to fit the session event limit]"})');
  await until('!q(".pending-stage")');
  assert.equal(await evaluate('document.querySelectorAll(".turn-notice[data-state=truncated]").length'), 0);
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
  await until('q("#approval form") && tool("shell").innerText.includes("Waiting for approval")');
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
  assert.ok(["flex-end", "flow-end"].includes(codeActions.justify), codeActions.justify);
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
  await evaluate('if (q(".shell").dataset.sidebar !== "expanded") q("#menu").click()');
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
  // Allow stays locked briefly while a newly shown card settles.
  await delay(550);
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
  for (const [kind, label] of [["turns","Penguin reached its own turn limit"],["output","truncated"],["context","context window"]]) {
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
    const shortcut = node => [node.querySelector("span")?.textContent ?? node.textContent,
      node.querySelector("kbd")?.textContent ?? null, node.getAttribute("aria-keyshortcuts")];
    return {
      title: panel.querySelector(".inbox-title").textContent,
      owner: panel.querySelector(".inbox-owner").textContent,
      batch: panel.querySelector(".approval-batch").textContent,
      countdown: panel.querySelector(".approval-countdown").textContent,
      risk: panel.querySelector(".approval-risk").textContent,
      level: panel.querySelector(".approval-risk").dataset.level,
      command: panel.querySelector("pre").textContent,
      small: [...panel.querySelectorAll("small.muted")].map(node => node.textContent),
      instruction: panel.querySelector(".approval-instruction")?.placeholder,
      nav: [...panel.querySelectorAll(".shortcut-pair-nav button")].map(shortcut),
      shortcuts: [...panel.querySelectorAll(".shortcut-pair-decide button[data-action]")].map(shortcut),
      jump: panel.querySelector(".inbox-jump")?.textContent,
      links: [...panel.querySelectorAll(".approval-links button")].map(node => node.textContent),
    };
  })()`);
  assert.equal(firstPanel.title, "First chat");
  assert.equal(firstPanel.owner, "Other chat", "no chat is open yet in this test");
  assert.equal(firstPanel.batch.trim(), "1 of 3");
  assert.match(firstPanel.countdown, /^Auto-deny in \d+:\d{2}$/);
  assert.equal(firstPanel.risk, "High risk · Delete build directory");
  assert.equal(firstPanel.level, "high");
  assert.equal(firstPanel.command, "/workspace\n$ rm -rf build");
  assert.ok(firstPanel.small.includes("Sensitive values are redacted."));
  assert.equal(firstPanel.instruction, "Deny with instruction (optional)");
  assert.deepEqual(firstPanel.nav, [["Skip", "S", "s"], ["Next", "N", "n"]]);
  assert.deepEqual(firstPanel.shortcuts, [["Deny", "D", "d"], ["Allow for this run", "Shift+A", "Shift+A"], ["Allow", "A", "a"]]);
  assert.equal(firstPanel.jump, "Jump to chat");
  assert.deepEqual(firstPanel.links, ["Change permissions for this chat"]);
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
  assert.equal(await evaluate('q(\'[data-request-id="approval-d"] .inbox-jump\').disabled'), false,
    "an expired approval still allows jumping to its chat");
  await evaluate('q(\'[data-request-id="approval-d"] .inbox-jump\').click()');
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
  await evaluate('q("#new").click()');
  await until('q("#stop").hidden');
  await evaluate(`const replace = Element.prototype.replaceChildren;
    let restoredDraws = 0;
    Element.prototype.replaceChildren = function (...children) {
      if (this.matches(".restored-response")) restoredDraws++;
      return replace.apply(this, children);
    };
    emitRecovered("message_delta", { delta: "Working" }, 5);
    setTimeout(() => { window.afterPaint = true; }, 160)`);
  await until('window.afterPaint');
  assert.equal(await evaluate('restoredDraws'), 0);
  await evaluate('Element.prototype.replaceChildren = replace; q(".session").click()');
  await until('q(".restored-response")?.textContent === "Working"');
  // There was no message_start or cumulative snapshot. The first fence
  // could be the end of code that started before the replay cursor.
  await evaluate('emitRecovered("message_delta", { delta: " on it\\n```\\n\\nRead **more**" }, 6)');
  await until('q(".restored-response")?.textContent === "Working on it\\n```\\n\\nRead **more**"');
  assert.ok(await evaluate(`q(".restored-response").textContent.startsWith("Working on it")
    && !q(".restored-response .code-block, .restored-response strong")`));
  await evaluate('emitRecovered("message_delta", { text: " " }, 7)');
  await until('!q(".restored-response")');
  const content = "**Reading** [guide](https://example.test/hidden) ![alt](private.png)\n\n" +
    Array.from({ length: 60 }, (_, i) => "**Line " + i + "**\n\n").join("") + "Committed while reloaded";
  await evaluate(`const recoveredAnswer = ${JSON.stringify(content)};
    emitRecovered("message_delta", { text: recoveredAnswer }, 8)`);
  await until('q(".restored-response strong")?.textContent === "Reading"');
  assert.ok(await evaluate(`q(".restored-response a")?.rel.includes("noopener") &&
    !/hidden|private/.test(q(".restored-response").textContent) && !q(".restored-response img")`));
  await evaluate(`const line = q(".restored-response").querySelectorAll("strong")[25];
    line.scrollIntoView({block:"center"});
    const readingTop = line.getBoundingClientRect().top;
    getSelection().setBaseAndExtent(line.firstChild, 0, line.firstChild, 7)`);
  await appendSessionEvent(saved, { type: "assistant", role: "assistant", content });
  await evaluate('emitRecovered("message", { role: "assistant", content: recoveredAnswer }, 9)');
  await until('!q(".restored-response") && q("#messages").innerText.includes("Committed while reloaded") && !q("#stop").hidden');
  const keptPosition = `Math.abs(q(".assistant-response").querySelectorAll("strong")[25].getBoundingClientRect().top - readingTop) <= 1
    && getSelection().toString() === "Line 24"`;
  assert.ok(await evaluate(keptPosition));
  // A lost stream reconnects from the last cursor instead of submitting the prompt again.
  await evaluate("closeRecovered()");
  await until('eventPaths.length === 2 && q("#run-status").textContent === "Reconnecting…"');
  assert.equal(await evaluate("eventPaths[1]"), "/api/runs/recovered-run/events?after=9");
  assert.equal(await evaluate("Boolean(window.reloadedRunPost)"), false);
  await evaluate(`emitRecovered("attached", { run: { id: "recovered-run", steering: "queued", pendingApprovals: 0,
    phase: "responding", stopRequested: false, pauseRequested: false }, replay: { from: 10, to: 9, gap: false } })`);
  await until('q("#run-status").textContent === "Responding"');
  await evaluate(`window.active = false;
    emitRecovered("finished", { code: 0, stopped: false }, 10);
    closeRecovered();`);
  await until('!q(".session-row.running") && q("#stop").hidden');
  assert.equal(await evaluate("Boolean(window.reloadedRunPost)"), false);
  assert.ok(await evaluate(keptPosition));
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
  // Calls that ran side by side are saved one by one: the model's turn comes after the last of them.
  await evaluate(`emit("message", { turnId: "s:0", role: "assistant", responseId: "r2", content: "", toolCalls:
      ["a", "b"].map(id => ({ id, name: "task", args: { prompt: "Look at " + id } })) });
    for (const id of ["a", "b"]) emit("tool_start", { turnId: "s:0", id, name: "task", args: { prompt: "Look at " + id } });
    emit("tool_end", { turnId: "s:0", id: "a", tool: "task", result: { result: "Found a" } });
    emit("message", { turnId: "s:0", role: "tool", toolCallId: "a", name: "task", content: "Found a" })`);
  await until('q(\'[data-call-id="a"]\').dataset.lifecycle === "success"');
  assert.equal(await evaluate('q(\'[data-call-id="b"]\').dataset.lifecycle'), "running");
  assert.notEqual(await evaluate('q("#run-status").textContent'), "Waiting for the model…");
  await evaluate(`emit("tool_end", { turnId: "s:0", id: "b", tool: "task", result: { result: "Found b" } });
    emit("message", { turnId: "s:0", role: "tool", toolCallId: "b", name: "task", content: "Found b" })`);
  await until('q("#run-status").textContent === "Waiting for the model…"');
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
  assert.deepEqual(await evaluate(`(() => {
    const viewport = q(".shard pre.code-viewport"), style = getComputedStyle(viewport);
    return [style.overscrollBehaviorX, style.overscrollBehaviorY];
  })()`), ["contain", "auto"], "vertical wheel scrolling chains to the chat at either end of a code block");
  assert.deepEqual(await evaluate(`(() => {
    const viewport = q(".shard pre.code-viewport");
    const outer = q("#scroll");
    const spacer = document.createElement("div");
    spacer.style.height = "1200px";
    outer.append(spacer);
    const prevHeight = viewport.style.height;
    const prevCode = viewport.firstElementChild?.innerHTML;
    const prevWhiteSpace = viewport.firstElementChild.style.whiteSpace;
    viewport.style.height = "64px";
    viewport.firstElementChild.style.whiteSpace = "pre";
    viewport.firstElementChild.textContent = Array.from({ length: 20 }, (_, i) => "line " + i).join("\\n");
    viewport.scrollTop = 0;
    outer.scrollTop = 0;
    const innerEvent = new WheelEvent("wheel", { deltaY: 120, cancelable: true, bubbles: true });
    viewport.dispatchEvent(innerEvent);
    const innerResult = [innerEvent.defaultPrevented, outer.scrollTop];
    viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
    const edgeEvent = new WheelEvent("wheel", { deltaY: 120, cancelable: true, bubbles: true });
    viewport.dispatchEvent(edgeEvent);
    const edgeResult = [edgeEvent.defaultPrevented, outer.scrollTop];
    viewport.style.height = prevHeight;
    viewport.firstElementChild.style.whiteSpace = prevWhiteSpace;
    if (prevCode !== undefined) viewport.firstElementChild.innerHTML = prevCode;
    spacer.remove();
    return { innerResult, edgeResult };
  })()`), { innerResult: [false, 0], edgeResult: [true, 120] }, "wheel events chain to the outer chat immediately at the code block boundary");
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

test("the model picker stays inside its box and clear of Send, Steer, Queue and Stop at every composer width", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, create => create("Narrow composer"), {
    get: () => ({ defaults: { enterToSend: true, duringRunMode: "steer", queueAfterRun: true } }),
    key: async () => undefined, keyStorage: () => false, save: async () => {},
  });
  await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 850, deviceScaleFactor: 1, mobile: false });
  await evaluate(`q(".session").click();
    const original = window.fetch;
    window.fetch = (path, options) => path !== "/api/run" ? original(path, options)
      : new Response(new ReadableStream({ start(controller) {
        const emit = (type, data) => controller.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
        window.finishRun = () => { emit("finished", { code: 0, stopped: true }); controller.close(); };
        emit("started", { id: "narrow-run", guidance: { mode: "queued" } });
        emit("steer_ready", {});
        emit("message", { role: "user", content: "Hold the run" });
      } }));
    // Every composer width a split pane can produce, for each action label.
    window.layoutProblems = (labels, stopping = false) => {
      const problems = [], composer = q("#composer"), summary = q("#model-picker > summary"), effort = summary.dataset.effort ?? "";
      const texts = ["#send-label", "#model-label", "#provider-label"].map(id => [q(id), q(id).textContent]);
      const marks = ["#fast-mark", "#ultracode-mark"].map(id => [q(id), q(id).hasAttribute("hidden")]);
      const visible = node => node.checkVisibility() && node.getBoundingClientRect().width > 0;
      const overlap = (a, b) => a.left < b.right - .5 && a.right > b.left + .5 && a.top < b.bottom - .5 && a.bottom > b.top + .5;
      q("#stop-label").hidden = !stopping;
      for (const model of ["GPT", "Claude Opus with an unusually long model name"]) for (const modes of [false, true]) {
        q("#model-label").textContent = model;
        q("#provider-label").textContent = "Claude Code";
        for (const [node] of marks) node.toggleAttribute("hidden", !modes);
        if (modes) summary.dataset.effort = "Extra high";
        for (const label of labels) for (let width = 290; width <= 900; width += width < 580 ? 15 : 80) {
          q("#send-label").textContent = label;
          composer.style.width = width + "px";
          const at = [width, label, model, modes].join(" | ");
          const box = summary.getBoundingClientRect(), outer = composer.getBoundingClientRect();
          for (const child of summary.children) {
            if (!visible(child)) continue;
            const rect = child.getBoundingClientRect();
            if (rect.left < box.left - .5 || rect.right > box.right + .5) problems.push(at + ": " + (child.id || child.className.baseVal || "chevron") + " leaves the picker");
          }
          for (const id of ["#send", "#stop"]) {
            if (!visible(q(id))) continue;
            const rect = q(id).getBoundingClientRect();
            if (rect.right > outer.right) problems.push(at + ": " + id + " leaves the composer");
            for (const node of [q("#model-picker"), summary, ...summary.children]) {
              if (visible(node) && overlap(node.getBoundingClientRect(), rect)) problems.push(at + ": picker overlaps " + id);
            }
          }
          if (q("#model-label").getBoundingClientRect().width < 20) problems.push(at + ": no room for the model name");
        }
      }
      composer.style.width = "";
      summary.dataset.effort = effort;
      q("#stop-label").hidden = true;
      for (const [node, text] of texts) node.textContent = text;
      for (const [node, hidden] of marks) node.toggleAttribute("hidden", hidden);
      return problems;
    }; void 0`);
  await until('q("#breadcrumb").textContent === "Narrow composer" && !q("#runtime").disabled && q("#effort-choices").ariaBusy === "false"');
  assert.ok(await evaluate('q("#stop").hidden'));
  assert.deepEqual(await evaluate('layoutProblems(["Send"])'), []);

  await evaluate('q("#prompt").value = "Hold the run"; q("#prompt").dispatchEvent(new Event("input")); q("#composer").requestSubmit()');
  await until('q("#send-label").textContent === "Steer" && !q("#stop").hidden');
  assert.deepEqual(await evaluate('layoutProblems(["Steer", "Queue", "Queue after run"])'), []);
  assert.deepEqual(await evaluate('layoutProblems(["Steer"], true)'), [], "Stopping… takes more room than the Stop icon");

  // The real split pane: the workbench narrows the chat while the window stays wide.
  await evaluate('q("#activity-toggle").click()');
  for (const width of [1100, 1280, 1440]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 850, deviceScaleFactor: 1, mobile: false });
    await until(`innerWidth === ${width} && !q("#workbench").hidden`);
    assert.ok(await evaluate(`(() => {
      const picker = q("#model-picker > summary").getBoundingClientRect();
      const chevron = q("#model-picker > summary > span:last-child").getBoundingClientRect();
      return chevron.right <= picker.right && ["#send", "#stop"].every(id => {
        const rect = q(id).getBoundingClientRect();
        return rect.width > 0 && (picker.right <= rect.left || picker.bottom <= rect.top);
      });
    })()`), `${width}px window`);
  }
  await evaluate("finishRun()");
  await until('q("#stop").hidden && !q("#runtime").disabled');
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
  await delay(550);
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
