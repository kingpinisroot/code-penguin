import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BrowserAgent, BrowserActionError, browserErrorData, classifyLoadFailure, parseBrowserCall } from "../../src/browser/agent.ts";
import { runAgentLoop } from "../../src/core/loop.ts";

const allow = { confirm: async () => true };

/**
 * A BrowserPage that behaves like the Electron driver: `fail` makes load()
 * reject with Electron's error shape and records did-fail-load as state.error.
 */
function electronPage(script = {}) {
  const calls = [];
  const page = {
    calls,
    current: { url: "", title: "", loading: false, canGoBack: false, canGoForward: false, visible: true, error: null, httpStatus: null },
    state() { return { ...page.current }; },
    async load(url) {
      calls.push(["load", url]);
      page.current.error = null;
      page.current.url = url;
      const outcome = typeof script.load === "function" ? script.load(url, page) : script.load;
      if (outcome === "hang") return new Promise(() => {});
      if (outcome?.errno !== undefined) {
        if (outcome.errno !== -3 || outcome.pageError) {
          page.current.error = outcome.pageError ?? { kind: "load", code: outcome.errno, description: outcome.code, url };
        }
        const error = new Error(`${outcome.code} (${outcome.errno}) loading '${url}'`);
        Object.assign(error, { errno: outcome.errno, code: outcome.code, url });
        throw error;
      }
      page.current.httpStatus = outcome?.httpStatus ?? 200;
      page.current.title = "Loaded";
    },
    history(direction) { calls.push(["history", direction]); },
    stop() { calls.push(["stop"]); },
    async evaluate(source) {
      calls.push(["evaluate"]);
      return source.includes("__penguinBrowserRefs = { doc") ? { text: "Hello", textTruncated: false, elements: [] } : null;
    },
    async click() {},
    async pressEnter() {},
    blockedOrigins: () => ["http://127.0.0.1:4321"],
  };
  return page;
}

async function failure(promise) {
  try { await promise; }
  catch (error) {
    assert.ok(error instanceof BrowserActionError, `expected a BrowserActionError, got ${error}`);
    return { message: error.message, data: browserErrorData(error) };
  }
  assert.fail("expected the action to fail");
}

test("ERR_CONNECTION_REFUSED is a typed failure with the browser's error, never a success", async () => {
  const page = electronPage({ load: { errno: -102, code: "ERR_CONNECTION_REFUSED" } });
  const agent = new BrowserAgent({ page, pollMs: 5 });
  const run = agent.bind("run");
  const { message, data } = await failure(run.execute("browserNavigate", { url: "localhost:5173" }, allow));
  assert.match(message, /^Navigation failed \[connection_refused\]/);
  assert.match(message, /http:\/\/localhost:5173/);
  assert.match(message, /do not report it as working/);
  assert.equal(data.outcome, "connection_refused");
  assert.equal(data.code, "ERR_CONNECTION_REFUSED");
  assert.equal(data.errno, -102);
  assert.deepEqual(data.state.error, { kind: "load", code: -102, description: "ERR_CONNECTION_REFUSED", url: "http://localhost:5173/" });
  const last = agent.agentState().activity.at(-1);
  assert.deepEqual([last.action, last.outcome, last.code], ["navigate", "error", "connection_refused"]);

  // browserState shows the same error, so the model can verify.
  const state = await run.execute("browserState", {}, allow);
  assert.equal(state.state.error.code, -102);
  assert.equal(state.navigation, undefined);
});

test("snapshots, waits and clicks refuse a failed or missing page instead of returning an empty one", async () => {
  const page = electronPage({ load: { errno: -102, code: "ERR_CONNECTION_REFUSED" } });
  const run = new BrowserAgent({ page, pollMs: 5 }).bind("run");
  const empty = await failure(run.execute("browserSnapshot", {}, allow));
  assert.equal(empty.data.outcome, "no_page");
  await failure(run.execute("browserNavigate", { url: "localhost:3000" }, allow));
  page.calls.length = 0;
  for (const [name, args] of [["browserSnapshot", {}], ["browserClick", { ref: "e1" }], ["browserWait", { for: "text", text: "Hi" }],
    ["browserWait", { for: "load", timeoutMs: 100 }]]) {
    const { message, data } = await failure(run.execute(name, args, allow));
    assert.match(message, /No page content is available.*\[connection_refused\]/, name);
    assert.equal(data.outcome, "connection_refused", name);
  }
  assert.equal(page.calls.some(([name]) => name === "evaluate"), false);
});

test("navigation outcomes cover blocked, timeout, cancellation, other failures, redirects and HTTP errors", async () => {
  // Blocked by policy before loading.
  const blockedPage = electronPage();
  const blocked = await failure(new BrowserAgent({ page: blockedPage }).bind("r").execute("browserNavigate", { url: "http://127.0.0.1:4321/api" }, allow));
  assert.equal(blocked.data.outcome, "blocked");
  assert.equal(blockedPage.calls.length, 0);
  // A redirect into a blocked origin: Electron aborts (-3) and records a blocked error.
  const redirected = electronPage({ load: (url) => ({ errno: -3, code: "ERR_ABORTED", pageError: { kind: "blocked", code: null,
    description: "This address cannot be opened in the workbench browser.", url } }) });
  assert.equal((await failure(new BrowserAgent({ page: redirected }).bind("r").execute("browserNavigate", { url: "example.com" }, allow))).data.outcome, "blocked");

  // Our time limit stops the load.
  const slow = electronPage({ load: "hang" });
  const timeout = await failure(new BrowserAgent({ page: slow, navigateTimeoutMs: 30 }).bind("r").execute("browserNavigate", { url: "example.com" }, allow));
  assert.equal(timeout.data.outcome, "timeout");
  assert.ok(slow.calls.some(([name]) => name === "stop"));
  // Chromium's own timeouts.
  const netTimeout = electronPage({ load: { errno: -118, code: "ERR_CONNECTION_TIMED_OUT" } });
  assert.equal((await failure(new BrowserAgent({ page: netTimeout }).bind("r").execute("browserNavigate", { url: "example.com" }, allow))).data.outcome, "timeout");

  // Cancellation stops the load and reports "cancelled".
  const cancelPage = electronPage({ load: "hang" });
  const agent = new BrowserAgent({ page: cancelPage });
  const controller = new AbortController();
  const pending = agent.bind("r").execute("browserNavigate", { url: "example.com" }, { ...allow, signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const cancelled = await failure(pending);
  assert.equal(cancelled.message, "Run stopped");
  assert.equal(cancelled.data.outcome, "cancelled");
  assert.ok(cancelPage.calls.some(([name]) => name === "stop"));
  assert.equal(agent.agentState().activity.at(-1).outcome, "cancelled");

  // Anything else is load_failed with Chromium's error name.
  const dns = electronPage({ load: { errno: -105, code: "ERR_NAME_NOT_RESOLVED" } });
  const other = await failure(new BrowserAgent({ page: dns }).bind("r").execute("browserNavigate", { url: "nope.invalid" }, allow));
  assert.equal(other.data.outcome, "load_failed");
  assert.equal(other.data.code, "ERR_NAME_NOT_RESOLVED");
  assert.match(other.message, /\[load_failed\].*ERR_NAME_NOT_RESOLVED/);

  // ERR_ABORTED without an error: the page moved on by itself, which is a load.
  const moved = electronPage({ load: (url, page) => { page.current.url = "https://example.com/home"; return { errno: -3, code: "ERR_ABORTED" }; } });
  const movedResult = await new BrowserAgent({ page: moved, pollMs: 5 }).bind("r").execute("browserNavigate", { url: "example.com" }, allow);
  assert.equal(movedResult.navigation.outcome, "loaded");
  assert.match(movedResult.notice, /moved on to https:\/\/example\.com\/home/);

  // An HTTP error page loads, and the status is reported.
  const missing = electronPage({ load: { httpStatus: 404 } });
  const notFound = await new BrowserAgent({ page: missing }).bind("r").execute("browserNavigate", { url: "example.com/missing" }, allow);
  assert.deepEqual(notFound.navigation, { outcome: "loaded", url: "https://example.com/missing", httpStatus: 404 });
  assert.match(notFound.notice, /HTTP 404/);
});

test("load failures are classified from Electron rejections, page errors or messages", () => {
  assert.equal(classifyLoadFailure({ errno: -102 }).outcome, "connection_refused");
  assert.equal(classifyLoadFailure(new Error("ERR_CONNECTION_REFUSED (-102) loading 'http://x/'")).outcome, "connection_refused");
  assert.equal(classifyLoadFailure(undefined, { kind: "load", code: -7, description: "ERR_TIMED_OUT", url: "" }).outcome, "timeout");
  assert.equal(classifyLoadFailure({ errno: -20, code: "ERR_BLOCKED_BY_CLIENT" }).outcome, "blocked");
  assert.equal(classifyLoadFailure(undefined, { kind: "crashed", code: null, description: "The page stopped (crashed).", url: "" }).outcome, "load_failed");
  assert.deepEqual(classifyLoadFailure({ errno: -310 }), { outcome: "load_failed", code: "ERR_TOO_MANY_REDIRECTS", errno: -310, description: "ERR_TOO_MANY_REDIRECTS" });
});

test("browserPreview validates paths and opens the URL from the preview host", async () => {
  assert.deepEqual(parseBrowserCall("browserPreview", { path: "site/index.html" }), { kind: "preview", path: "site/index.html" });
  for (const path of ["file:///etc/passwd", "/etc/passwd", "~/x.html", "", "a\u0000b", "http://localhost/"]) {
    assert.throws(() => parseBrowserCall("browserPreview", { path }), Error, JSON.stringify(path));
  }
  const page = electronPage();
  const agent = new BrowserAgent({ page });
  const without = await failure(agent.bind("r").execute("browserPreview", { path: "index.html" }, allow));
  assert.equal(without.data.outcome, "preview_unavailable");
  const requested = [];
  const run = agent.bind("r2", { preview: { async urlFor(path) {
    requested.push(path);
    if (path === "missing.html") throw new Error("missing.html does not exist.");
    return `http://127.0.0.1:9/token/${path}`;
  } } });
  const result = await run.execute("browserPreview", { path: "index.html" }, allow);
  assert.deepEqual(result.navigation, { outcome: "loaded", url: "http://127.0.0.1:9/token/index.html", httpStatus: 200 });
  const missing = await failure(run.execute("browserPreview", { path: "missing.html" }, allow));
  assert.match(missing.message, /Preview unavailable for “missing.html”: missing.html does not exist/);
  assert.deepEqual(requested, ["index.html", "missing.html"]);
  assert.equal(agent.agentState().activity.at(-2).code, "loaded");
});

test("the model receives the typed failure and browser state in the tool result", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "penguin-browser-nav-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const page = electronPage({ load: { errno: -102, code: "ERR_CONNECTION_REFUSED" } });
  const host = new BrowserAgent({ page, pollMs: 5 }).bind("run");
  let turn = 0;
  const messages = [];
  const ui = [];
  await runAgentLoop({
    prompt: "open my app", workspace: dir, browser: host, permissionMode: "bypass",
    provider: { id: "scripted", async chat() {
      return turn++ === 0 ? { content: "", toolCalls: [{ id: "n", name: "browserNavigate", args: { url: "localhost:3000" } }], finishReason: "tool_calls" }
        : { content: "It is not running.", toolCalls: [], finishReason: "stop" };
    } },
    onMessage: (message) => { messages.push(message); },
    ui: { onEvent: async (event) => { ui.push(event); } },
  });
  const content = JSON.parse(messages.find((message) => message.role === "tool").content);
  assert.match(content.error, /\[connection_refused\]/);
  assert.equal(content.details.outcome, "connection_refused");
  assert.equal(content.details.state.error.code, -102);
  const toolError = ui.find((event) => event.type === "tool_error");
  assert.equal(toolError.data.details.outcome, "connection_refused");
});
