import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BrowserAgent, startDesktop } from "../../dist/desktop/server.mjs";

/** A BrowserPage that really fetches what it loads, like Chromium would. */
function fetchingPage() {
  const page = {
    loads: [],
    current: { url: "", title: "", loading: false, canGoBack: false, canGoForward: false, visible: true, error: null, httpStatus: null, body: "" },
    state() { return { ...page.current }; },
    async load(url) {
      page.loads.push(url);
      const response = await fetch(url);
      Object.assign(page.current, { url, title: "Preview", httpStatus: response.status, body: await response.text(), error: null });
    },
    history() {}, stop() {}, async click() {}, async pressEnter() {},
    async evaluate() { return { text: page.current.body, textTruncated: false, elements: [], elementsTruncated: false }; },
    blockedOrigins: () => [],
  };
  return page;
}

test("browserPreview serves the active workspace through the managed preview and stops with the desktop", { timeout: 30_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-preview-run-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(home);
  await mkdir(join(project, "site"), { recursive: true });
  await writeFile(join(project, "site", "index.html"), "<h1>Local site</h1>");
  await writeFile(join(project, ".env"), "SECRET=1");
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const script = [{ toolCalls: [["p1", "browserPreview", { path: "site" }]] }, { toolCalls: [["s1", "browserSnapshot", {}]] },
    { toolCalls: [["p2", "browserPreview", { path: ".env" }]] }, { toolCalls: [["p3", "browserPreview", { path: "missing.html" }]] },
    { content: "Previewed." }];
  const requests = [];
  const llm = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const step = script.shift() ?? { content: "Done." };
    const toolCalls = (step.toolCalls ?? []).map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } }));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{
      message: { content: step.content ?? "", tool_calls: toolCalls.length ? toolCalls : undefined }, finish_reason: toolCalls.length ? "tool_calls" : "stop",
    }] }));
  });
  llm.listen(0, "127.0.0.1");
  await once(llm, "listening");
  t.after(() => new Promise((resolve) => { llm.closeAllConnections(); llm.close(resolve); }));
  await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1, model: { provider: "openai-compatible", name: "fixture",
    baseUrl: `http://127.0.0.1:${llm.address().port}/v1` } }));
  const page = fetchingPage();
  const { url, server } = await startDesktop({ cwd: project, browser: () => new BrowserAgent({ page, pollMs: 5 }) });
  let closed = false;
  t.after(() => { if (!closed) { server.closeAllConnections(); server.close(); } });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = async (path, method = "GET", body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.text() };
  };

  assert.deepEqual(JSON.parse((await call("/api/preview")).body), { running: false });
  // browserPreview navigates, so it asks for approval like browserNavigate.
  const run = await fetch(origin + "/api/run", { method: "POST", headers, body: JSON.stringify({ prompt: "preview the site" }) });
  assert.equal(run.status, 200);
  const approvals = [];
  let buffer = "";
  for await (const chunk of run.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      if (event.type !== "approval") continue;
      approvals.push([event.data.tool, event.data.callId]);
      assert.equal((await call("/api/approval", "POST", { id: event.data.id, allow: true })).status, 200);
    }
  }
  // .env is refused by the sandbox deny list before any approval is asked.
  // Approvals name the waiting tool call, so the renderer can mark that row.
  assert.deepEqual(approvals, [["browserPreview", "p1"], ["browserPreview", "p3"]]);
  const toolMessages = requests.at(-1).messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content));
  const [opened, snapshot, denied, missing] = toolMessages;
  assert.equal(opened.navigation.outcome, "loaded");
  assert.match(opened.navigation.url, /^http:\/\/127\.0\.0\.1:\d+\/[\w-]+\/site\/$/);
  assert.notEqual(new URL(opened.navigation.url).origin, origin);
  assert.match(snapshot.page.text, /Local site/);
  assert.match(denied.error, /access denied to protected file: \.env/);
  assert.match(missing.error, /Preview unavailable for “missing\.html”: missing\.html does not exist/);
  assert.equal(missing.details.outcome, "preview_unavailable");
  assert.equal(page.loads.length, 1);
  // The system prompt told the model how to use the browser.
  assert.match(requests[0].messages[0].content, /Integrated browser/);

  const status = JSON.parse((await call("/api/preview")).body);
  assert.equal(status.running, true);
  assert.equal(status.origin, new URL(opened.navigation.url).origin);
  // The API can start a preview for a path too; it reuses the server.
  const started = JSON.parse((await call("/api/preview/start", "POST", { path: "site/index.html" })).body);
  assert.equal(started.origin, status.origin);
  assert.match(started.url, /\/site\/index\.html$/);
  assert.equal((await call("/api/preview/start", "POST", { path: "../outside" })).status, 403);
  assert.equal((await call("/api/preview/start", "POST", { path: "missing.html" })).status, 404);
  // The preview never serves the desktop API.
  assert.equal((await fetch(`${status.origin}/api/bootstrap`, { headers })).status, 404);

  assert.deepEqual(JSON.parse((await call("/api/preview/stop", "POST", {})).body), { running: false });
  await assert.rejects(fetch(started.url), /fetch failed/);
  await call("/api/preview/start", "POST", {});
  const restarted = JSON.parse((await call("/api/preview")).body);
  closed = true;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await assert.rejects(fetch(`${restarted.origin}/`), /fetch failed/);
});
