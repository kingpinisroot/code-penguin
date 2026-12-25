// What the window says about a run that a crash cut off, a full context ended or the user stopped, also after a reload.
// Set PENGUIN_TEST_BROWSER to a Chromium-compatible browser.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { desktopApi, threadBrowser, threadPage } from "./workbench-test-helpers.mjs";

/** A model that answers by the last user message. A SLOW answer starts and never ends. */
async function fakeModel(t) {
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const asked = JSON.parse(raw).messages.findLast(({ role }) => role === "user").content;
    if (asked.includes("CONTEXT")) {
      return response.writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length is 1000 tokens" } }));
    }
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
const helpers = `window.chat = title => [...document.querySelectorAll(".session-row")].find(row => row.textContent.includes(title));
  window.ask = text => { q("#prompt").value = text; q("#prompt").dispatchEvent(new Event("input")); q("#composer").requestSubmit(); }; void 0`;

async function open(t, seed = async () => {}) {
  const preferences = await fakeModel(t);
  const saved = {};
  const page = await threadPage(t, async (create, { workspace }) => {
    Object.assign(saved, preferences(workspace));
    await create("Empty chat");
    await seed(saved, workspace);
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
  return { ...page, show, reopen };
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
  const { evaluate, until, reopen } = await open(t);
  await evaluate('ask("CONTEXT please")');
  await until('q("#run-status").textContent === "Context limit reached" && !q("#runtime").disabled && chat("CONTEXT please")?.dataset.status === "error"');
  const live = await evaluate(look);
  assert.match(live.note, /too long for the model’s context window/);
  assert.equal(live.notice, "");
  assert.deepEqual(live.actions, ["Compact", "Fork", "New chat"]);
  assert.match(live.label, /^Context limit reached · /);
  assert.deepEqual(await reopen("CONTEXT please"), live);
});

test("a stopped run is not marked as an error, before or after a reload", threadBrowser, async t => {
  const { evaluate, until, reopen } = await open(t);
  await evaluate('ask("SLOW please")');
  await until('q("#messages").textContent.includes("Working on it") && !q("#stop").hidden');
  await evaluate('q("#stop").click()');
  await until('q("#run-status").textContent === "Cancelled" && !q("#runtime").disabled && q("#messages > .turn-notice")');
  const live = await evaluate(look);
  assert.deepEqual([live.row, live.notice, live.note], ["", "Turn cancelled.", ""]);
  assert.equal(await evaluate('q(".titlebar").dataset.beacon'), "idle");
  assert.deepEqual(await reopen("SLOW please"), live);
});
