// What the window says about a run that a crash cut off, a full context or a rejected key ended or the user stopped, also after a reload.
// Set PENGUIN_TEST_BROWSER to a Chromium-compatible browser.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { appendSessionEvent } from "../../src/sessions/index.ts";
import { runEndFields, runStartFields, terminalRunEnd } from "../../src/sessions/run-end.ts";
import { desktopApi, threadBrowser, threadPage } from "./workbench-test-helpers.mjs";

/** A model that answers by the last user message. A SLOW answer starts and never ends. */
async function fakeModel(t) {
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const asked = JSON.parse(raw).messages.findLast(({ role }) => role === "user").content;
    const refuse = (status, code, message) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { code, message } }));
    if (asked.includes("CONTEXT")) return refuse(400, "context_length_exceeded", "maximum context length is 1000 tokens");
    if (asked.includes("KEY")) return refuse(401, "invalid_api_key", "Incorrect API key provided: sk-inven********3456.");
    if (asked.includes("MODEL")) return refuse(404, "model_not_found", "The model m1 does not exist");
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: asked.includes("SLOW") ? "Working on it" : "All good" } }] })}\n\n`);
    if (!asked.includes("SLOW")) response.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (workspace) => ({
    projects: [{ id: "one", name: "Demo", workspace, sources: [] }], activeProjectId: "one", defaults: { provider: "p1", model: "m1" },
    providers: [{ id: "p1", label: "Fixture", adapter: "openai", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, models: ["m1"] }],
  });
}

const store = (saved) => ({ get: () => saved, key: async () => "invented", keyStorage: () => false, save: async () => {} });

/** Another window of the app, in its own process, with a chat whose answer has started. */
async function busyWindow(t, preferences, workspace, prompt) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { startDesktop } from ${JSON.stringify(new URL("../../dist/desktop/server.mjs", import.meta.url).href)};
    const store = ${store};
    console.log((await startDesktop({ cwd: ${JSON.stringify(workspace)}, preferences: store(${JSON.stringify(preferences)}) })).url);`],
  { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  const url = new URL(String((await once(child.stdout, "data"))[0]).trim());
  const response = await fetch(`${url.origin}/api/run`, { method: "POST", body: JSON.stringify({ prompt }),
    headers: { "X-Penguin-Token": url.hash.slice(1), Origin: url.origin, "Content-Type": "application/json" } });
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of response.body) if ((text += decoder.decode(chunk, { stream: true })).includes("Working on it")) break;
  return async () => {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  };
}

const look = `(() => {
  const row = q(".session-row[aria-current]");
  return { status: q("#run-status").textContent, row: row.dataset.status ?? "", label: row.querySelector(".session").getAttribute("aria-label") ?? "",
    notice: [...document.querySelectorAll("#messages > .turn-notice")].map(node => node.firstChild.nextSibling.textContent).join("|"),
    actions: [...document.querySelectorAll("#messages > .turn-notice button, #run-note button")].map(node => node.textContent.trim()),
    note: q("#run-note").innerText.trim() };
})()`;
const helpers = `window.chat = title => [...document.querySelectorAll(".session-row")].find(row => row.textContent.includes(title)); void 0`;

async function open(t, seed = async () => {}) {
  const preferences = await fakeModel(t);
  const saved = {};
  const page = await threadPage(t, async (create, { workspace }) => {
    Object.assign(saved, preferences(workspace));
    await create("Empty chat");
    await seed(saved, workspace, create);
  }, store(saved));
  const { evaluate, until } = page;
  await evaluate(helpers);
  const show = async (title) => {
    await until(`Boolean(chat(${JSON.stringify(title)}))`);
    await evaluate(`chat(${JSON.stringify(title)}).querySelector(".session").click()`);
    // An opened chat is marked as read a moment later.
    await until(`q("#breadcrumb").textContent === ${JSON.stringify(title)} && !q("#runtime").disabled && chat(${JSON.stringify(title)}).dataset.status !== "unread"`);
    return evaluate(look);
  };
  /** A window that remembers nothing, as after a restart. */
  const reopen = async (title) => {
    await page.reload();
    await evaluate(helpers);
    return show(title);
  };
  const send = async (text) => {
    await evaluate(`q("#prompt").value = ${JSON.stringify(text)}; q("#prompt").dispatchEvent(new Event("input"))`);
    await until('!q("#send").disabled');
    await evaluate('q("#composer").requestSubmit()');
  };
  return { ...page, show, reopen, send };
}

test("a chat that a crash cut off says so, and one that runs in another window does not", threadBrowser, async t => {
  const { show, evaluate, url } = await open(t, async (preferences, workspace) => {
    const kill = await busyWindow(t, preferences, workspace, "SLOW crashed");
    await kill();
    await busyWindow(t, preferences, workspace, "SLOW elsewhere");
  });
  // The list shows it before the chat is opened.
  assert.equal(await evaluate('chat("SLOW crashed").dataset.status'), "error");
  const crashed = await show("SLOW crashed");
  assert.equal(crashed.status, "Interrupted");
  assert.equal(crashed.row, "error");
  assert.match(crashed.label, /^Interrupted · /);
  assert.equal(crashed.notice, "Turn interrupted. Code Penguin closed before the answer was complete, and the last action may already have run.");
  assert.deepEqual(crashed.actions, ["Continue", "Compact", "Fork", "Copy error"]);

  const elsewhere = await show("SLOW elsewhere");
  assert.deepEqual([elsewhere.status, elsewhere.row, elsewhere.notice], ["", "", ""]);
  const { items } = await desktopApi(url)("/api/threads");
  assert.deepEqual(Object.fromEntries(items.map(({ title, runEnd }) => [title, runEnd])),
    { "SLOW crashed": { state: "interrupted" }, "SLOW elsewhere": undefined, "Empty chat": undefined });
});

test("a full context keeps its reason when the chat is opened again", threadBrowser, async t => {
  const { evaluate, until, reopen, send } = await open(t);
  await send("CONTEXT please");
  await until('q("#run-status").textContent === "Context limit reached" && !q("#runtime").disabled && chat("CONTEXT please")?.dataset.status === "error"');
  const live = await evaluate(look);
  assert.match(live.note, /too long for the model’s context window/);
  assert.equal(live.notice, "");
  assert.deepEqual(live.actions, ["Compact", "Fork", "New chat"]);
  assert.match(live.label, /^Context limit reached · /);
  assert.deepEqual(await reopen("CONTEXT please"), live);
});

test("a rejected key says so with a way to Models & Providers, and any other refusal in the provider's words", threadBrowser, async t => {
  const { evaluate, until, reopen, send } = await open(t);
  await evaluate(`window.seen = new Set(); new MutationObserver(() => {
    for (const text of document.body.innerText.matchAll(/.*(?:invalid_api_key|model_not_found|"error"|sk-inven).*/g)) seen.add(text[0]);
  }).observe(document.body, { subtree: true, childList: true, characterData: true }); void 0`);
  const ask = async (text) => {
    await send(text);
    await until(`q("#run-status").textContent === "Run failed" && !q("#runtime").disabled && chat(${JSON.stringify(text)})?.dataset.status === "error" && q("#messages > .turn-notice")`);
    return evaluate(look);
  };
  const key = await ask("KEY please");
  assert.equal(key.notice, "The provider rejected the API key. Check the key under Models & Providers, then retry.");
  assert.deepEqual(key.actions, ["Models & Providers", "Retry", "Compact", "Fork", "Copy error"]);
  await evaluate('q("#new").click()');
  await until('!q("#messages").childElementCount && !q("#runtime").disabled');
  const model = await ask("MODEL please");
  assert.equal(model.notice, "Turn failed. Provider returned HTTP 404: The model m1 does not exist.");
  assert.deepEqual(model.actions, ["Retry", "Compact", "Fork", "Copy error"]);
  // Not even for a moment.
  assert.deepEqual(await evaluate("[...seen]"), []);

  assert.deepEqual(await reopen("MODEL please"), model);
  assert.deepEqual(await reopen("KEY please"), key);
  await evaluate('[...document.querySelectorAll("#messages > .turn-notice button")][0].click()');
  await until('!q("#settings").hidden && q("[data-settings=models]").getAttribute("aria-current")');
});

test("a reopened chat of another runtime says how to sign in again, without a way to the providers of Code Penguin", threadBrowser, async t => {
  const { show } = await open(t, async (_preferences, _workspace, create) => {
    const chat = await create("Signed out");
    await appendSessionEvent(chat, { type: "meta", runtimeLink: { runtime: "claude", threadId: "fixture" } });
    await appendSessionEvent(chat, { type: "user", role: "user", content: "Hello", runtimeState: "running", ...runStartFields(chat.id) });
    await appendSessionEvent(chat, { type: "meta", ...runEndFields(terminalRunEnd({ state: "failed",
      error: 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' })) });
  });
  const { notice, actions, row } = await show("Signed out");
  assert.equal(notice, "Turn failed. API Error: 401 invalid x-api-key. Run claude auth login, then retry.");
  assert.deepEqual([row, actions], ["error", ["Continue", "Copy error"]]);
});

test("a stopped run is not marked as an error, before or after a reload", threadBrowser, async t => {
  const { evaluate, until, reopen, send } = await open(t);
  await send("SLOW please");
  await until('q("#messages").textContent.includes("Working on it") && !q("#stop").hidden');
  await evaluate('q("#stop").click()');
  await until('q("#run-status").textContent === "Cancelled" && !q("#runtime").disabled && q("#messages > .turn-notice")');
  const live = await evaluate(look);
  assert.deepEqual([live.row, live.notice, live.note], ["", "Turn cancelled.", ""]);
  assert.equal(await evaluate('q(".titlebar").dataset.beacon'), "idle");
  assert.deepEqual(await reopen("SLOW please"), live);
});
