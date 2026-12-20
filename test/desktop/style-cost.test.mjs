import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

// Chromium restyles everything below an element with a :has() rule whenever
// something is added inside it. Around the messages that means the whole chat
// for each streamed token, so long runs froze the window for many seconds.
test("no :has() rule sits on an element that contains the messages", async () => {
  const css = (await readFile(new URL("../../src/desktop/style.css", import.meta.url), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
  const around = /(?:html|body|main|:root|\.shell|\.chat|#chat|\.chat-scroll|#scroll|\.chat-inner|#messages|\.chat-turn|\.message\.assistant|\.tool-group)(?![\w-])(?:[.#:[][^\s,{>+~]*?)?:has\(/;
  assert.equal(css.match(around)?.[0], undefined);
  assert.match(".chat:has(.empty)", around);
  assert.match(".tool-group:not(:has(p))", around);
});
