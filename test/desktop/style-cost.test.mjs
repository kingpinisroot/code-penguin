import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

// Chromium restyles everything below an element with a :has() rule whenever
// something is added inside it. Around the messages that means the whole chat
// for each streamed token, so long runs froze the window for many seconds.
test("no :has() rule sits on an element that contains the messages", async () => {
  const stylesDir = new URL("../../src/desktop/styles/", import.meta.url);
  const files = (await readdir(stylesDir)).filter((name) => name.endsWith(".css")).sort();
  assert.ok(files.length > 0, "expected CSS partials under src/desktop/styles/");
  const sources = await Promise.all([
    readFile(new URL("../../src/desktop/style.css", import.meta.url), "utf8"),
    ...files.map((name) => readFile(new URL(name, stylesDir), "utf8")),
  ]);
  const css = sources.join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\.chat-scroll\b/);
  const around = /(?:html|body|main|:root|\.shell|\.chat|#chat|\.chat-scroll|#scroll|\.chat-inner|#messages|\.chat-turn|\.message\.assistant|\.tool-group)(?![\w-])(?:[.#:[][^\s,{>+~]*?)?:has\(/;
  assert.equal(css.match(around)?.[0], undefined);
  assert.match(".chat:has(.empty)", around);
  assert.match(".tool-group:not(:has(p))", around);
});
