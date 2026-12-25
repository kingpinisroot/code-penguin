// How a chat's last turn ended, in the sidebar, the title bar and the header: after a message that was discarded, a new
// turn, a deleted chat and a run this window lost. Set PENGUIN_TEST_BROWSER to a Chromium-compatible browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { appendSessionEvent } from "../../src/sessions/index.ts";
import { threadBrowser, threadPage } from "./workbench-test-helpers.mjs";

/** `fake()` answers the next runs itself: nothing they do is saved. */
const stub = `window.runRequests = 0;
  const originalFetch = window.fetch;
  window.fetch = (path, options) => {
    if (window.lost && path === "/api/runs") return Response.json({ runs: lost.active ? [lost.run] : [], limit: 3, now: Date.now(), pendingApprovals: 0 });
    if (window.lost && path === "/api/runs/lost") {
      const answer = () => Response.json({ active: lost.active, run: { ...lost.run, outcome: lost.outcome } });
      return lost.active || !lost.hold ? answer() : new Promise(resolve => { lost.release = () => resolve(answer()); });
    }
    if (path !== "/api/run") return originalFetch(path, options);
    if (window.lost) return Promise.reject(new TypeError("Failed to fetch"));
    runRequests++;
    if (window.refuse) return Response.json({ error: refuse }, { status: 400 });
    return new Response(new ReadableStream({ start(controller) {
      window.emitRun = (type, data) => controller.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
      window.closeRun = () => controller.close();
    } }));
  };
  window.chat = title => [...document.querySelectorAll(".session-row")].find(row => row.textContent.includes(title));
  window.act = (text, label) => [...document.querySelectorAll(".send-failure")].find(node => node.textContent.includes(text))
    .querySelectorAll(".row-actions button").forEach(button => { if (button.textContent === label) button.click(); });
  window.look = title => ({ row: chat(title).dataset.status ?? "", beacon: q(".titlebar").dataset.beacon,
    status: q("#run-status").textContent, alert: !q("#alert").hidden }); void 0`;

async function open(t, states) {
  const page = await threadPage(t, async create => {
    for (const [title, runtimeState] of Object.entries(states)) {
      const session = await create(title);
      await appendSessionEvent(session, { type: "user", role: "user", content: "Question" });
      await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "Answer" });
      await appendSessionEvent(session, { type: "meta", runtimeState });
    }
  });
  const { evaluate, until } = page;
  await evaluate(stub);
  const show = async title => {
    await evaluate(`chat("${title}").querySelector(".session").click()`);
    // An opened chat is marked as read a moment later.
    await until(`q("#breadcrumb").textContent === "${title}" && !q("#runtime").disabled && q("#effort-choices").ariaBusy === "false" &&
      chat("${title}").dataset.status !== "unread"`);
  };
  const send = async text => {
    const before = await evaluate("runRequests");
    await evaluate(`q("#prompt").value = ${JSON.stringify(text)}; q("#prompt").dispatchEvent(new Event("input")); q("#composer").requestSubmit()`);
    await until(`runRequests === ${before + 1}`);
  };
  const failSend = async text => {
    await evaluate('window.refuse = "Cannot attach this file"');
    await send(text);
    await until(`[...document.querySelectorAll(".send-failure")].some(node => node.textContent.includes(${JSON.stringify(text)})) && !q("#runtime").disabled`);
    await evaluate("window.refuse = undefined");
  };
  /** A turn that arrives and ends with `finished`; `events` come before its end. */
  const turn = async (text, finished, events = "") => {
    await send(text);
    await evaluate(`emitRun("started", { id: crypto.randomUUID() }); emitRun("message", { role: "user", content: ${JSON.stringify(text)} });
      ${events}; emitRun("finished", ${JSON.stringify(finished)}); closeRun()`);
    await until('!q("#runtime").disabled && !q(".session-row.running")');
  };
  return { ...page, show, failSend, turn, look: title => evaluate(`look(${JSON.stringify(title)})`) };
}

test("discarding a message that was not sent brings back the state of the last turn", threadBrowser, async t => {
  const { evaluate, until, show, failSend, turn, look } = await open(t, { Done: "completed", Other: "completed" });
  await show("Done");
  assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Completed", alert: false });

  await failSend("First try");
  assert.deepEqual(await look("Done"), { row: "error", beacon: "error", status: "Run interrupted", alert: true });
  await evaluate('act("First try", "Discard")');
  assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Completed", alert: false });
  assert.match(await evaluate('q("#messages").innerText'), /Question[\s\S]*Answer/);

  // It stays that way after visiting another chat.
  await show("Other");
  await show("Done");
  assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Completed", alert: false });

  // Edit takes the message back into the composer, so nothing is left of the failure either.
  await failSend("Second try");
  await evaluate('act("Second try", "Edit")');
  assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Completed", alert: false });
  assert.equal(await evaluate('q("#prompt").value'), "Second try");

  // Two failures: the mark stays until the newest one is gone, in either order.
  for (const order of [["A", "B"], ["B", "A"]]) {
    await failSend("Message A");
    await failSend("Message B");
    await evaluate(`act("Message ${order[0]}", "Discard")`);
    assert.equal((await look("Done")).row, "error");
    await evaluate(`act("Message ${order[1]}", "Discard")`);
    assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Completed", alert: false });
  }

  // A turn that really failed keeps its mark when a later failure is discarded, and vice versa.
  await turn("Fail once", { code: 1, stopped: false });
  assert.equal((await look("Done")).row, "error");
  await failSend("Too late");
  await evaluate('act("Too late", "Discard")');
  assert.deepEqual(await look("Done"), { row: "error", beacon: "error", status: "Run failed", alert: false });
  await failSend("Left over");
  await turn("Fail again", { code: 1, stopped: false });
  await evaluate('act("Left over", "Discard")');
  assert.deepEqual(await look("Done"), { row: "error", beacon: "error", status: "Run failed", alert: false });

  // Stopping a turn is the user's own choice, not a failure.
  await turn("Stop me", { code: 1, stopped: true });
  assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Cancelled", alert: false });
  await until('!q(".send-failure")');
});

test("a completed turn replaces every earlier failure mark", threadBrowser, async t => {
  const { evaluate, show, failSend, turn, look } = await open(t, { Done: "completed", Other: "completed" });
  await show("Done");
  const good = { code: 0, stopped: false };
  await failSend("Not sent");
  await turn("Next", good);
  assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Completed", alert: false });

  await turn("Fail", { code: 1, stopped: false });
  assert.deepEqual(await look("Done"), { row: "error", beacon: "error", status: "Run failed", alert: false });
  await turn("Again", good);
  assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Completed", alert: false });

  // A warning during the turn is shown, but the turn did not fail.
  await turn("With an expired approval", good, 'emitRun("approval_closed", { id: "gone", allow: false, reason: "expired" })');
  assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Completed", alert: true });
  await show("Other");
  await show("Done");
  assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Completed", alert: false });
  assert.equal(await evaluate('document.querySelectorAll(".session-row[data-status=error]").length'), 0);
});

test("a failed message in a new chat leaves nothing behind when discarded", threadBrowser, async t => {
  const { evaluate, until, failSend } = await open(t, { Done: "completed" });
  await until('!q(".session-row[aria-current]") && !q("#runtime").disabled && q("#effort-choices").ariaBusy === "false"');
  await failSend("Hello");
  assert.equal(await evaluate('q("#run-status").textContent + "|" + q(".titlebar").dataset.beacon'), "Run interrupted|error");
  await evaluate('act("Hello", "Discard")');
  assert.equal(await evaluate('q("#run-status").textContent + "|" + q(".titlebar").dataset.beacon'), "|idle");
});

test("deleting a chat with a failure clears the title bar", threadBrowser, async t => {
  const { evaluate, until, show, turn, look, browse, submit } = await open(t, { Done: "completed", Other: "completed" });
  await show("Done");
  await turn("Fail", { code: 1, stopped: false });
  await show("Other");
  assert.equal((await look("Other")).beacon, "error");
  await browse("Done");
  await evaluate('press("Delete…")');
  await submit("Delete chat?");
  await until('!chat("Done")');
  assert.deepEqual(await look("Other"), { row: "", beacon: "idle", status: "Completed", alert: false });
});

test("a run this window lost is judged by how it really ended", threadBrowser, async t => {
  const { evaluate, until, show, failSend, turn, look } = await open(t, { Done: "completed", Other: "completed" });
  await show("Done");
  const lose = async (outcome, hold = false) => {
    await evaluate(`window.lost = { active: true, hold: ${hold}, outcome: ${JSON.stringify(outcome)}, run: { id: "lost", kind: "chat", runtime: "penguin",
        sessionId: chat("Done").dataset.sessionId, startedAt: Date.now(), pendingApprovals: 0 } };
      q("#prompt").value = "Connection drops"; q("#prompt").dispatchEvent(new Event("input")); q("#composer").requestSubmit()`);
    await until('chat("Done").dataset.status === "running" && q(".send-failure")');
    await evaluate("lost.active = false; window.dispatchEvent(new Event('focus'))");
  };
  for (const [outcome, row] of [[{ code: 0, stopped: false }, ""], [{ code: 1, stopped: false }, "error"]]) {
    await lose(outcome);
    await until('chat("Done").dataset.status !== "running" && !q("#runtime").disabled');
    assert.equal((await look("Done")).row, row);
    await evaluate('window.lost = undefined; act("Connection drops", "Discard")');
    assert.equal((await look("Done")).row, "");
  }

  // Until the window knows how the run ended, the chat counts as running. Nothing can bring the old mark back later.
  await evaluate("window.lost = undefined");
  await turn("Fail", { code: 1, stopped: false });
  assert.equal((await look("Done")).row, "error");
  await lose({ code: 0, stopped: false }, true);
  await until("lost.release");
  await evaluate('act("Connection drops", "Discard")');
  assert.equal(await evaluate('Boolean(q(".send-failure")) && q("#runtime").disabled && chat("Done").dataset.status === "running"'), true);
  await evaluate("lost.release()");
  await until('chat("Done").dataset.status !== "running" && !q("#runtime").disabled');
  assert.equal((await look("Done")).row, "");
  await evaluate("window.lost = undefined");
  await failSend("Fails later");
  assert.equal((await look("Done")).row, "error");
  for (const text of ["Fails later", "Connection drops"]) {
    await evaluate(`act("${text}", "Discard")`);
    assert.deepEqual(await look("Done"), { row: "", beacon: "idle", status: "Completed", alert: false });
  }
});
