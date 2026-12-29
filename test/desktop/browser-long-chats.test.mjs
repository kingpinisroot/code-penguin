// Chats with many turns. Set PENGUIN_TEST_BROWSER to a Chromium-compatible browser.
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { writeSessionEvents } from "../../src/sessions/store.ts";
import { threadBrowser, threadPage, waitFor } from "./workbench-test-helpers.mjs";

/** A model server that answers with `replies` in turn. The last one waits for `release()`. */
async function model(t, replies) {
  const gate = Promise.withResolvers();
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const chunk of req) { /* drain */ }
    const message = replies[Math.min(requests++, replies.length - 1)];
    if (requests >= replies.length) await gate.promise;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { gate.resolve(); server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/v1`, release: gate.resolve, get requests() { return requests; } };
}

const useModel = (home, url) => writeFile(join(home, "penguin.json"),
  JSON.stringify({ version: 1, model: { name: "fixture", provider: "openai-compatible", baseUrl: url } }));

const thought = "First I read the module, then I compare it with its test.\n\n".repeat(30);

test("the end of a turn leaves 100 closed thinking blocks alone and keeps the open ones", threadBrowser, async t => {
  const provider = await model(t, [
    { content: "", reasoning_content: thought, tool_calls: [{ id: "live", type: "function", function: { name: "listFiles", arguments: "{}" } }] },
    { content: "All done" },
  ]);
  const { evaluate, until } = await threadPage(t, async (create, { home }) => {
    await useModel(home, provider.url);
    const session = await create("Many thoughts");
    await writeSessionEvents(session, () => Array.from({ length: 20 }, (_, turn) => [
      { type: "user", role: "user", content: "Question " + turn },
      ...Array.from({ length: 5 }, (_, step) => [
        { type: "assistant", role: "assistant", content: "", reasoning: thought, tool_calls: [{ id: `c${turn}-${step}`, name: "readFile", args: { path: "a.ts" } }] },
        { type: "tool", role: "tool", tool_call_id: `c${turn}-${step}`, content: JSON.stringify({ path: "a.ts", content: "1\n", truncated: false }) },
      ]).flat(),
      { type: "assistant", role: "assistant", content: "Answer " + turn },
    ]).flat());
  });
  await evaluate('q(".session").click()');
  await until('document.querySelectorAll("#messages .reasoning").length === 100');
  await evaluate(`q("#prompt").value = "Once more";
    q("#prompt").dispatchEvent(new Event("input", { bubbles: true }));`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await waitFor(() => provider.requests === 2, "second model request");
  await until('document.querySelectorAll("#messages .reasoning").length === 101');

  // One block of an old turn and the one of the running turn are open and scrolled. The latter also has the focus.
  await evaluate(`window.show = (block, top) => {
      block.closest(".tool-group").open = block.open = true;
      block.lastElementChild.scrollTop = top;
    };
    window.blocks = () => [...document.querySelectorAll("#messages .reasoning")];
    window.look = block => [block.closest(".tool-group").open, block.open, block.lastElementChild.scrollTop, block.firstElementChild === document.activeElement];
    show(blocks()[40], 30);
    show(blocks().at(-1), 50);
    window.live = blocks().at(-1);
    live.firstElementChild.focus();
    window.hiddenReads = 0;
    const { get, set } = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    const watch = node => { if (node.parentElement?.closest("details:not([open])")) hiddenReads++; };
    Object.defineProperty(Element.prototype, "scrollTop", {
      configurable: true, get() { watch(this); return get.call(this); }, set(value) { watch(this); set.call(this, value); },
    }); void 0`);
  assert.deepEqual(await evaluate("[look(blocks()[40]), look(live)]"), [[true, true, 30, false], [true, true, 50, true]]);
  provider.release();
  await until('q("#messages").textContent.includes("All done") && !q("#runtime").disabled && !live.isConnected');
  // Each access lays out the hidden text again. With 100 blocks that froze the window for more than a second.
  assert.equal(await evaluate("hiddenReads"), 0, "no scroll position inside a closed block is read or written");
  assert.deepEqual(await evaluate("[blocks().length, look(blocks()[40]), look(blocks().at(-1))]"),
    [101, [true, true, 30, false], [true, true, 50, true]], "open blocks keep their state, scroll position and focus");
});

const TURNS = 120;
/** One question and one answer per turn. The question of turn n has event index 2n - 2. */
const longChat = async create => writeSessionEvents(await create("Long chat"), () => Array.from({ length: TURNS }, (_, index) => [
  { type: "user", role: "user", content: `Question **${index + 1}**` },
  { type: "assistant", role: "assistant", content: `Answer ${index + 1}. ` + (index === 2 ? "Zanzibar. " : "") + "A longer explanation follows here. ".repeat(20) },
]).flat());
const DRAWN = 'document.querySelectorAll("#messages .chat-turn").length';
const BELOW = '(({ scrollHeight, clientHeight, scrollTop }) => Math.round(scrollHeight - clientHeight - scrollTop))(q("#scroll"))';
const ORDERED = `[...document.querySelectorAll("#messages .message.user")].map(node => Number(node.dataset.eventIndex))
  .every((index, position, all) => !position || index > all[position - 1])`;
/** Opens the chat and adds `climb(top)`, which scrolls up, waits for older turns and reports how far the text moved. */
async function openLongChat({ evaluate, until }) {
  await evaluate(`window.openChat = title => [...document.querySelectorAll(".session")].find(row => row.textContent.includes(title)).click();
    window.offset = index => Math.round(q('#messages [data-event-index="' + index + '"]').getBoundingClientRect().top - q("#scroll").getBoundingClientRect().top);
    window.climb = top => {
      window.climbed = undefined;
      const first = q("#messages .chat-turn");
      const drawn = ${DRAWN};
      q("#scroll").scrollTop = top;
      const y = first.getBoundingClientRect().top;
      let worst = 0, frames = 0;
      (function step() {
        worst = Math.max(worst, Math.abs(first.getBoundingClientRect().top - y));
        if (${DRAWN} === drawn || ++frames < 5) return void requestAnimationFrame(step);
        climbed = { added: ${DRAWN} - drawn, still: worst <= 1 };
      })();
    };
    openChat("Long chat")`);
  await until(`${DRAWN} && ${BELOW} === 0`);
}

test("a long chat opens with its latest turns and adds older ones above a view that stands still", threadBrowser, async t => {
  const page = await threadPage(t, longChat);
  const { evaluate, until } = page;
  await openLongChat(page);
  assert.equal(await evaluate(DRAWN), 50);
  assert.ok(await evaluate(`q("#messages .message.user").dataset.eventIndex === "${2 * (TURNS - 50)}" && !q("#earlier-messages").hidden`));
  // One pixel below the top the button is the first thing on the screen. The browser must not hold on to that.
  for (const top of [1, 0]) {
    await evaluate(`climb(${top})`);
    await until("window.climbed");
    assert.deepEqual(await evaluate("climbed"), { added: 10, still: true }, "from " + top);
  }
  // The keyboard reaches the rest without scrolling, and does not lose its place with the button.
  await evaluate('q("#earlier-messages").focus(); q("#earlier-messages").click()');
  assert.deepEqual(await evaluate(`[${DRAWN}, document.activeElement.id]`), [95, "earlier-messages"]);
  await evaluate('q("#earlier-messages").click()');
  assert.deepEqual(await evaluate(`[${DRAWN}, q("#earlier-messages").hidden, document.activeElement.dataset.eventIndex, q("#action-announcement").textContent]`),
    [TURNS, true, String(2 * (TURNS - 95)), "The whole chat is shown."]);
  assert.ok(await evaluate(ORDERED), "in the order of the chat");
  assert.equal(await evaluate('document.querySelectorAll("#messages .chat-turn > .turn-receipt").length'), TURNS);
  assert.equal(await evaluate(`[...document.querySelectorAll('#messages .message.assistant [data-run-action="fork"]')].length`), TURNS);
  await evaluate('q("#jump-latest").click()');
  assert.equal(await evaluate(BELOW), 0);
});

test("jumps, search and the reading position reach turns that are not drawn yet", threadBrowser, async t => {
  const page = await threadPage(t, async create => {
    await longChat(create);
    await writeSessionEvents(await create("Other chat"), () => [{ type: "user", role: "user", content: "Something else" }]);
  });
  const { send, evaluate, until } = page;
  await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 800, deviceScaleFactor: 1, mobile: false });
  await until('innerWidth === 1500 && q(".shell").dataset.sidebar === "expanded"');
  const switchChat = async () => {
    await evaluate('openChat("Other chat")');
    await until('q("#messages").textContent.includes("Something else")');
    await evaluate('openChat("Long chat")');
    await until('q("#messages").textContent.includes("Question 120")');
  };
  await openLongChat(page);

  // The rail has a dash for every question. The one of turn 30 previews its text and draws the chat back to it.
  const dash = 'q(".turn-rail button:nth-child(30)")';
  await until(`!q(".turn-rail").hidden && ${dash}`);
  assert.equal(await evaluate('document.querySelectorAll(".turn-rail button").length'), TURNS);
  await evaluate(`${dash}.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))`);
  assert.deepEqual(await evaluate('[q(".turn-preview strong").textContent, q(".turn-preview p").textContent.slice(0, 11)]'), ["Question 30", "Answer 30. "]);
  assert.equal(await evaluate(DRAWN), 50, "a preview draws nothing");
  await evaluate(`window.jumpDone = false;
    q("#scroll").addEventListener("scrollend", () => { if (offset(58) > -4 && offset(58) < 60) jumpDone = true; });
    ${dash}.focus(); ${dash}.click()`);
  await until(`jumpDone && offset(58) > -4 && offset(58) < 60 && ${dash}.classList.contains("visible")`);
  assert.deepEqual(await evaluate(`[${DRAWN}, document.activeElement.ariaLabel]`), [TURNS - 4, "Go to: Question 30"], "with some turns above it");

  // Coming back to the chat shows the same text in the same place.
  await evaluate('q("#scroll").scrollTop += 37');
  const place = await evaluate("offset(58)");
  await switchChat();
  assert.equal(await evaluate("offset(58)"), place);

  // A chat that was left at its end starts small again, and finding text still covers all of it.
  await evaluate('q("#jump-latest").click()');
  await until(`${BELOW} === 0`);
  await switchChat();
  assert.deepEqual(await evaluate(`[${DRAWN}, ${BELOW}]`), [50, 0]);
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }))');
  await send("Input.insertText", { text: "Answer 7." });
  await until('q("#chat-find output").textContent === "1 of 1"');
  await until('offset(13) >= 0 && offset(13) < q("#scroll").clientHeight');
  await evaluate('q("#chat-find button:last-child").click(); q("#jump-latest").click()');
  await until(`${BELOW} === 0`);
  await switchChat();

  // A hit of the search over all chats opens at its message.
  await evaluate(`q("#command-open").click(); q("#command-query").value = "Zanzibar"; q("#command-query").dispatchEvent(new Event("input"))`);
  const hit = `q('#command-results [data-kind="message"]')`;
  await until(hit);
  await evaluate(`${hit}.click()`);
  await until('q("#chat-find output").textContent === "1 of 1"');
  assert.ok(await evaluate('offset(5) >= 0 && offset(5) < q("#scroll").clientHeight'));
});

test("older turns can be read while a run writes", threadBrowser, async t => {
  const provider = await model(t, [
    { content: "Looking", tool_calls: [{ id: "live", type: "function", function: { name: "listFiles", arguments: "{}" } }] },
    { content: "All done" },
  ]);
  const page = await threadPage(t, async (create, { home }) => {
    await useModel(home, provider.url);
    await longChat(create);
  });
  const { evaluate, until } = page;
  await openLongChat(page);
  await evaluate('q("#prompt").value = "Once more"; q("#prompt").dispatchEvent(new Event("input", { bubbles: true }))');
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await waitFor(() => provider.requests === 2, "second model request");
  await until('q("#messages .chat-turn:last-of-type .tool-group")');
  await evaluate('window.live = q("#messages .chat-turn:last-of-type"); climb(1)');
  await until("window.climbed");
  assert.deepEqual(await evaluate("climbed"), { added: 10, still: true });
  assert.ok(await evaluate('live.isConnected && live === q("#messages .chat-turn:last-of-type") && live.textContent.includes("Once more")'),
    "the running turn is left alone");
  const first = await evaluate("window.top0 = q('#messages .chat-turn'); top0.getBoundingClientRect().top");
  provider.release();
  await until('q("#messages").textContent.includes("All done") && !q("#runtime").disabled');
  assert.deepEqual(await evaluate(`[${DRAWN}, top0.isConnected, top0.getBoundingClientRect().top, ${ORDERED}]`), [61, true, first, true]);
});
