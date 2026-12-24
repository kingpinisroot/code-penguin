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
