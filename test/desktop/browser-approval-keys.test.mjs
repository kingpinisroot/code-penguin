// Reaching a waiting approval with the keyboard. Set PENGUIN_TEST_BROWSER to a Chromium-compatible browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopApi, threadBrowser, threadPage } from "./workbench-test-helpers.mjs";

const codes = { Tab: 9, Enter: 13, a: 65, d: 68, g: 71, k: 75 };
const [ctrl, shift] = [2, 8];

/** An open chat with a run whose events the test sends itself. `ask()` adds a waiting approval. */
async function open(t, bindings) {
  const page = await threadPage(t, async create => { await create("Approvals"); });
  const { send, evaluate, until } = page;
  if (bindings) {
    await desktopApi(page.url)("/api/shortcuts", "PUT", { bindings });
    await page.reload('q(".session") && !q("#thread-picker-open").disabled');
  }
  await evaluate(`window.decisions = [];
    const originalFetch = window.fetch;
    window.fetch = (path, options) => {
      if (path === "/api/run") return new Response(new ReadableStream({ start(controller) {
        window.emit = (type, data) => controller.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
        window.finish = () => { emit("finished", { code: 0, stopped: false }); controller.close(); };
        emit("started", { id: "run", guidance: { mode: "queued" } });
        emit("turn_start", { turnId: "s:0", cause: "prompt" });
        emit("message", { turnId: "s:0", role: "user", content: "Build it" });
      } }));
      if (path === "/api/approvals") return Response.json({ approvals: window.waiting ?? [], now: Date.now() });
      if (path === "/api/approval") {
        const decision = JSON.parse(options.body);
        decisions.push([decision.id, decision.allow]);
        emit("approval_closed", { id: decision.id, allow: decision.allow });
        return Response.json({ decided: true });
      }
      return originalFetch(path, options);
    };
    window.ask = id => {
      const request = { id, runId: "run", tool: "bash", args: { command: "npm test " + id }, canRemember: true,
        createdAt: Date.now(), expiresAt: Date.now() + 300000 };
      window.waiting = [...window.waiting ?? [], { ...request, sessionId: q(".session-row").dataset.sessionId }];
      emit("approval", request);
    };
    window.focused = () => {
      const node = document.activeElement;
      return node === q("#prompt") ? "composer" : [node.closest(".approval")?.dataset.requestId, node.dataset.action].join(" ");
    };
    q(".session").click()`);
  await until('q("#breadcrumb").textContent === "Approvals" && !q("#runtime").disabled');
  const press = async (key, modifiers = 0, autoRepeat = false) => {
    const event = { key, code: codes[key] > 64 ? "Key" + key.toUpperCase() : key, windowsVirtualKeyCode: codes[key], modifiers, autoRepeat,
      ...(key === "Enter" ? { text: "\r" } : codes[key] > 64 && !modifiers ? { text: key } : {}) };
    await send("Input.dispatchKeyEvent", { type: event.text ? "keyDown" : "rawKeyDown", ...event });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  };
  await evaluate('q("#prompt").value = "Build it"; q("#prompt").dispatchEvent(new Event("input", { bubbles: true }))');
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q("#messages").textContent.includes("Build it") && !q("#stop").hidden');
  await evaluate('q("#prompt").focus()');
  return { ...page, press, focused: () => evaluate("focused()"), decisions: () => evaluate("decisions") };
}

test("Shift+Tab in the composer leads to a waiting approval and never allows it by accident", threadBrowser, async t => {
  const { evaluate, until, press, focused, decisions } = await open(t);
  // Nothing waits: the key keeps its meaning.
  await press("Tab", shift);
  await until('document.body.textContent.includes("Permissions are locked until the run ends.")');
  assert.equal(await focused(), "composer");

  await evaluate('ask("one"); ask("two")');
  await until('document.querySelectorAll("#request-dock .approval").length === 2');
  assert.equal(await focused(), "composer", "a new request does not take the focus");

  // The clock stands still, so a slow machine cannot run out the guard.
  await evaluate("window.clock = performance.now(); performance.now = () => clock; void 0");
  await press("Tab", shift);
  assert.equal(await focused(), "one deny", "the oldest request, on the button that comes first");
  const described = await evaluate(`(() => {
    const id = document.activeElement.getAttribute("aria-describedby");
    return id ? document.getElementById(id)?.textContent ?? "" : "";
  })()`);
  assert.match(described, /bash/);
  assert.match(described, /npm test one/);
  assert.match(await evaluate('q("#request-dock .approval > small:last-of-type").textContent'), /^From the composer · Shift\+Tab/);
  // A key still meant for the composer allows nothing.
  await press("a");
  assert.deepEqual(await decisions(), []);
  await press("Enter");
  await until('decisions.length === 1 && !q(\'[data-request-id="one"]\') && focused() === "composer"');
  assert.deepEqual(await decisions(), [["one", false]], "Enter there denies");
  assert.equal(await focused(), "composer", "an answer returns to the composer");

  await press("Tab", shift);
  assert.equal(await focused(), "two deny");
  await evaluate("clock += 501");
  await press("a");
  await until("decisions.length === 2");
  assert.deepEqual((await decisions())[1], ["two", true], "the shortcuts of the card work once the user is there");

  await until('!q("#request-dock .approval") && document.activeElement === q("#prompt")');
  await press("Tab", shift);
  assert.equal(await focused(), "composer");
  await evaluate("finish()");
});

test("the way to an approval follows a changed shortcut and the command palette lists it", threadBrowser, async t => {
  const { evaluate, until, press, focused, decisions } = await open(t, { cycle: "Mod+g" });
  await evaluate('ask("one")');
  await until('q("#request-dock .approval")');
  await press("g", ctrl);
  assert.equal(await focused(), "one deny");
  assert.match(await evaluate('q("#request-dock .approval > small:last-of-type").textContent'), /^From the composer · (Ctrl\+|⌘\+)G/);
  // Holding the key down answers nothing.
  await press("g", ctrl, true);
  assert.deepEqual([await focused(), await decisions()], ["one deny", []]);

  await until('q("#approval-count").textContent === "1"');
  await evaluate('q("#prompt").focus()');
  await press("k", ctrl);
  await until('q("#command-palette").open');
  const search = text => evaluate(`q("#command-query").value = "${text}"; q("#command-query").dispatchEvent(new Event("input"));
    [...document.querySelectorAll("#command-results [role=group]")].map(group => group.getAttribute("aria-label"))`);
  // Unprefixed search ranks chat titles first; the approval is in the live group.
  const approvalGroups = await search("approv");
  assert.equal(approvalGroups[0], "Chats");
  assert.ok(approvalGroups.includes("Runs and approvals"), JSON.stringify(approvalGroups));
  assert.match(await evaluate('q("#command-results [aria-selected=true]").dataset.id'), /^chat:/);
  assert.equal((await search("settings"))[0], "Commands", "commands stay on top of a search that finds no approval");
  // A query that matches only the live approval row selects it and Enter focuses its deny button.
  assert.equal((await search("bash"))[0], "Runs and approvals");
  assert.equal(await evaluate('q("#command-results [aria-selected=true]").dataset.id'), "approval:one");
  await press("Enter");
  await until('!q("#command-palette").open && focused() === "one deny"');
  assert.deepEqual(await decisions(), []);
  await evaluate("finish()");
});
