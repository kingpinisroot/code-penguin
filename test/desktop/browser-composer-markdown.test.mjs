import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { threadBrowser, threadPage } from "./workbench-test-helpers.mjs";

const preferences = {
  get: () => ({ defaults: { permissionPreset: "read-only", enterToSend: true, duringRunMode: "queue", queueAfterRun: true } }),
  keyStorage: () => false,
  key: async () => undefined,
  save: async () => {},
};

/** Open the "Draft" chat with a run API that records prompts and runs until finishRun(). */
async function openComposer(t, chosen = preferences) {
  const page = await threadPage(t, async (create, { workspace }) => {
    await writeFile(join(workspace, "note.txt"), "Workspace note.");
    await create("Other");
    await create("Draft");
  }, chosen);
  const { send, evaluate, until } = page;
  async function openChat(title) {
    await until(`[...document.querySelectorAll("button.session span")].some(node => node.textContent === ${JSON.stringify(title)})`);
    await evaluate(`[...document.querySelectorAll("button.session")]
      .find(node => node.querySelector("span")?.textContent === ${JSON.stringify(title)}).click()`);
    await until(`q("#breadcrumb").textContent === ${JSON.stringify(title)} && !q("#runtime").disabled`);
  }
  await openChat("Draft");
  await evaluate(`window.sent = [];
    const original = window.fetch;
    window.fetch = (path, options) => {
      if (path !== "/api/run") return original(path, options);
      const body = JSON.parse(options.body);
      sent.push(body.prompt);
      return Promise.resolve(new Response(new ReadableStream({ start(controller) {
        const emit = (type, data) => controller.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
        emit("started", { id: "run-" + sent.length, kind: "chat", sessionId: body.session, projectId: body.projectId });
        emit("message", { role: "user", content: body.prompt });
        window.finishRun = () => { emit("finished", { code: 0 }); controller.close(); };
      } })));
    };
    window.rich = () => q("#composer-markdown");
    window.prompt = () => q("#prompt");
    q("#prompt").focus(); void 0`);

  const codes = { Enter: 13, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, Escape: 27 };
  const modifiers = { alt: 1, ctrl: 2, shift: 8 };
  async function press(key, ...held) {
    const mask = held.reduce((sum, name) => sum + modifiers[name], 0);
    const letter = key.length === 1;
    const text = key === "Enter" ? "\r" : letter && !(mask & 3) ? key : undefined;
    const event = { key, code: letter && /[a-z]/i.test(key) ? "Key" + key.toUpperCase() : letter ? "" : key, modifiers: mask,
      windowsVirtualKeyCode: codes[key] ?? key.toUpperCase().charCodeAt(0) };
    await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...event, text });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  }
  // A newline is Shift+Enter, because Enter sends.
  async function type(text) {
    for (const char of text) {
      if (char === "\n") await press("Enter", "shift");
      else await send("Input.dispatchKeyEvent", { type: "char", text: char, key: char });
    }
  }
  const paste = text => evaluate(`(() => {
    const data = new DataTransfer();
    data.setData("text/plain", ${JSON.stringify(text)});
    document.activeElement.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  })()`);
  const value = () => evaluate("prompt().value");
  const html = () => evaluate(`(() => {
    const copy = rich().cloneNode(true);
    for (const node of copy.querySelectorAll("*")) for (const { name } of [...node.attributes]) if (name !== "href" && name !== "start") node.removeAttribute(name);
    return copy.innerHTML;
  })()`);
  const state = () => evaluate(`({ prompt: !prompt().hidden, context: !q("#pending-attachments").hidden, rich: !rich().hidden,
    toggle: !q("#markdown-toggle").hidden, focus: document.activeElement.id })`);
  async function clear() {
    await evaluate(`document.querySelector(":is(#prompt, #pending-attachments, #composer-markdown):not([hidden])").focus()`);
    await press("a", "ctrl");
    await press("Backspace");
    await until('prompt().value === "" && !prompt().hidden');
  }
  /** Place the caret at an offset in the first text node that contains `text`. */
  const caretIn = (text, offset) => evaluate(`(() => {
    const walker = document.createTreeWalker(rich(), NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) if (walker.currentNode.data.includes(${JSON.stringify(text)})) {
      rich().focus();
      getSelection().collapse(walker.currentNode, ${offset});
      return;
    }
    throw new Error("Missing text " + ${JSON.stringify(text)});
  })()`);
  return { ...page, openChat, press, type, paste, value, html, state, clear, caretIn };
}

const PLAIN = { prompt: true, context: false, rich: false, toggle: false, focus: "prompt" };
const RICH = { prompt: false, context: false, rich: true, toggle: true, focus: "composer-markdown" };

test("composer Markdown: plain text and arithmetic stay in the textarea", threadBrowser, async t => {
  const { type, paste, value, state, clear, evaluate } = await openComposer(t);
  assert.deepEqual(await state(), PLAIN);
  for (const text of ["Just a sentence.\nAnd another one.", "2 * 3 * 4 = 24, 2*3*4", "a snake_case_name and __init__.py",
    "#hashtag, -flag and 1.5", "src/**/*.ts and lib/**/*.js", "x > y and *.md", "\\*not emphasis\\*", "`unclosed and [label](nowhere)"]) {
    await type(text);
    assert.equal(await value(), text);
    assert.deepEqual(await state(), PLAIN, text);
    await clear();
  }
  await paste("Just a sentence.\nAnd another sentence.");
  assert.deepEqual(await state(), PLAIN);
  // Text that the app inserts waits for the user before it is formatted.
  await evaluate('prompt().value = "> Quoted\\n\\n"; prompt().setSelectionRange(10, 10); prompt().dispatchEvent(new Event("input"))');
  assert.deepEqual(await state(), { ...PLAIN, toggle: true });
  await type("Why?");
  assert.deepEqual(await state(), RICH);
  assert.equal(await value(), "> Quoted\n\nWhy?");
});

test("composer Markdown: a typed heading is formatted at once and sent as Markdown", threadBrowser, async t => {
  const { type, press, value, html, state, until, evaluate } = await openComposer(t);
  await type("### ");
  assert.deepEqual(await state(), RICH);
  assert.equal(await html(), "<h3><br></h3>");
  await type("Heading");
  assert.equal(await html(), "<h3>Heading</h3>");
  assert.equal(await value(), "### Heading");
  await press("Enter");
  await until('sent.length === 1 && q(".message.user .markdown h3")?.textContent === "Heading"');
  assert.deepEqual(await evaluate("sent"), ["### Heading"]);
  await evaluate("finishRun()");
  await until('prompt().value === "" && !prompt().hidden && rich().hidden');
  assert.equal(await evaluate("document.activeElement === prompt()"), true);
  assert.equal(await evaluate(`(() => {
    const message = document.createElement("div");
    message.className = "markdown";
    q("#messages").append(message);
    const sizes = [2, 3, 4, 5, 6].map(level => {
      const node = document.createElement("h" + level);
      message.append(node);
      return parseFloat(getComputedStyle(node).fontSize);
    });
    message.remove();
    return sizes.every((size, index) => !index || size < sizes[index - 1]);
  })()`), true, "every heading level in a message is smaller than the one above");
});

test("composer Markdown: typed blocks and inline formats become canonical Markdown", threadBrowser, async t => {
  const { type, value, html, clear } = await openComposer(t);
  const cases = [
    ["# One\n###### Six", "<h1>One</h1><h6>Six</h6>"],
    ["Some **bold** text", "<p>Some <strong>bold</strong> text</p>"],
    ["Some *italic* text", "<p>Some <em>italic</em> text</p>"],
    ["***both*** and ~~strike~~", "<p><strong><em>both</em></strong> and <del>strike</del></p>"],
    ["Run `npm **test**` now", "<p>Run <code>npm **test**</code> now</p>"],
    ["See [link](https://example.com/a_(b)) now", '<p>See <a href="https://example.com/a_(b)">link</a> now</p>'],
    ["- list item\nnext", "<ul><li>list item</li><li>next</li></ul>", "- list item\n- next"],
    ["* star item", "<ul><li>star item</li></ul>", "- star item"],
    ["1. ordered item\nsecond", '<ol start="1"><li>ordered item</li><li>second</li></ol>', "1. ordered item\n2. second"],
    ["> quote\nmore", "<blockquote><p>quote</p><p>more</p></blockquote>", "> quote\n> more"],
    ["---\nafter", "<hr><p>after</p>"],
    ["above\n---\nafter", "<p>above</p><hr><p>after</p>", "above\n\n---\nafter"],
    ["**2 * 3** is 2 * 3", "<p><strong>2 * 3</strong> is 2 * 3</p>"],
    ["- a\n\nplain", "<ul><li>a</li></ul><p>plain</p>", "- a\n\nplain"],
    ["> a\n\nplain", "<blockquote><p>a</p></blockquote><p>plain</p>", "> a\n\nplain"],
    ["## Fix **the *whole* thing**", "<h2>Fix <strong>the <em>whole</em> thing</strong></h2>"],
  ];
  for (const [input, expected, markdown = input] of cases) {
    await type(input);
    assert.equal(await html(), expected, input);
    assert.equal(await value(), markdown, input);
    await clear();
  }
});

test("composer Markdown: pasted documents are formatted and hostile markup stays text", threadBrowser, async t => {
  const { paste, type, press, value, html, state, clear, evaluate, until } = await openComposer(t);
  const text = ["# Title", "", "Intro with **bold**, *italic*, ~~old~~ and `code`.", "", "- one", "  - nested", "- two", "", "1. first", "2. second",
    "", "> quoted", "", "```js", "const a = 1;", "* not a list", "```", "", '<img src=x onerror="window.__xss=1">', "<script>window.__xss=1</script>",
    "[bad](javascript:alert(1)) [data](data:text/html,x) [good](https://example.com)", "![image](https://example.com/x.png)"].join("\n");
  await paste(text);
  assert.deepEqual(await state(), RICH);
  assert.equal(await value(), text);
  assert.equal(await html(), "<h1>Title</h1><p><br></p><p>Intro with <strong>bold</strong>, <em>italic</em>, <del>old</del> and <code>code</code>.</p><p><br></p>" +
    '<ul><li>one</li></ul><ul><li>nested</li></ul><ul><li>two</li></ul><p><br></p><ol start="1"><li>first</li><li>second</li></ol><p><br></p>' +
    "<blockquote><p>quoted</p></blockquote><p><br></p><pre><code>const a = 1;\n* not a list</code></pre><p><br></p>" +
    '<p>&lt;img src=x onerror="window.__xss=1"&gt;</p><p>&lt;script&gt;window.__xss=1&lt;/script&gt;</p>' +
    '<p>[bad](javascript:alert(1)) [data](data:text/html,x) <a href="https://example.com">good</a></p><p>![image](https://example.com/x.png)</p>');
  await delay(100);
  assert.deepEqual(await evaluate(`({ xss: window.__xss ?? null, active: rich().querySelectorAll("img, script, iframe").length,
    links: [...rich().querySelectorAll("a")].map(node => node.href) })`), { xss: null, active: 0, links: ["https://example.com/"] });

  // A second paste goes to the caret, and rich clipboard content is ignored.
  await clear();
  await type("- ");
  await evaluate(`(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "- a\\n- b");
    data.setData("text/html", "<img src=x onerror='window.__xss=2'>");
    document.activeElement.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  })()`);
  assert.equal(await value(), "- a\n- b");
  assert.equal(await html(), "<ul><li>a</li><li>b</li></ul>");
  assert.equal(await evaluate("window.__xss ?? null"), null);
  await clear();

  // One fenced block is formatted, one bare snippet still opens the code composer.
  await paste("```py\nprint(1)\n```");
  assert.equal(await html(), "<pre><code>print(1)</code></pre>");
  await clear();
  await paste("# setup\nconst a = 1;\nconst b = 2;");
  await until('!q("#code-composer").hidden');
  await press("Escape");

  // The limit rejects a paste that does not fit and keeps the draft.
  await paste("x".repeat(47990));
  await clear();
  await paste("# " + "x".repeat(47990));
  assert.equal((await value()).length, 47992);
  await paste("more than eight");
  assert.equal((await value()).length, 47992);
  await until('q("#toasts").textContent.includes("48000 character")');
  assert.equal(await evaluate('q("#prompt-count").textContent'), "47992 / 48000");
});

test("composer Markdown: Backspace, Enter, Delete and undo edit whole blocks", threadBrowser, async t => {
  const { type, press, paste, value, html, state, clear, caretIn } = await openComposer(t);
  for (const [source, expected] of [["### Heading", "<p>Heading</p>"], ["- Item", "<p>Item</p>"], ["1. Item", "<p>Item</p>"], ["> Quote", "<p>Quote</p>"]]) {
    await type(source);
    await press("Home");
    await press("Backspace");
    assert.equal(await html(), expected, source);
    assert.equal(await value(), source.replace(/^\S+ /, ""));
    assert.deepEqual(await state(), RICH);
    await type("x");
    assert.equal(await value(), "x" + source.replace(/^\S+ /, ""), "the caret stays at the start");
    await clear();
  }

  // Only the line with the caret leaves its list, and a merge keeps the formats.
  await paste("- a\n- b **c**\n- d");
  await caretIn("b ", 0);
  await press("Backspace");
  assert.equal(await value(), "- a\n\nb **c**\n- d");
  await press("Backspace");
  assert.equal(await value(), "- ab **c**\n- d");
  await press("z", "ctrl");
  await press("z", "ctrl");
  assert.equal(await value(), "- a\n- b **c**\n- d");
  await press("z", "ctrl", "shift");
  assert.equal(await value(), "- a\n\nb **c**\n- d");
  await clear();

  // Splitting a format closes it on both lines. Delete joins them again.
  await type("- **bold**");
  await caretIn("bold", 2);
  await press("Enter", "shift");
  assert.equal(await value(), "- **bo**\n- **ld**");
  await type("x");
  assert.equal(await value(), "- **bo**\n- **xld**");
  await caretIn("bo", 2);
  await press("Delete");
  assert.equal(await value(), "- **bo****xld**");
  await clear();

  // An empty item leaves the list, and typing after a format stays outside it.
  await type("1. a\n\n**b**c d");
  assert.equal(await value(), "1. a\n\n**b**c d");
  assert.equal(await html(), '<ol start="1"><li>a</li></ol><p><strong>b</strong>c d</p>');
  await press("Backspace", "ctrl");
  assert.equal(await value(), "1. a\n\n**b**c ");
  await clear();

  // The last character of an item leaves the item in place.
  await type("- a\nb");
  await press("Backspace");
  assert.equal(await value(), "- a\n- ");
  await clear();

  // A selection across blocks joins what is left of them.
  await paste("# Title\n\nSome **bold** end");
  await caretIn("Title", 2);
  await press("End", "ctrl", "shift");
  await press("ArrowLeft", "ctrl", "shift");
  await press("Backspace");
  assert.equal(await value(), "# Tiend");
});

test("composer Markdown: the toggle switches between formatted and raw text", threadBrowser, async t => {
  const { type, value, html, state, evaluate, clear } = await openComposer(t);
  await type("## Plan\n- one\ntwo");
  const markdown = "## Plan\n- one\n- two";
  const formatted = await html();
  assert.equal(await evaluate('q("#markdown-toggle").ariaLabel'), "Show raw Markdown");
  await evaluate('q("#markdown-toggle").click()');
  assert.deepEqual(await state(), { ...PLAIN, toggle: true });
  assert.equal(await value(), markdown);
  await type(" **more**");
  assert.deepEqual(await state(), { ...PLAIN, toggle: true }, "raw stays raw while typing");
  await evaluate('q("#markdown-toggle").click()');
  assert.deepEqual(await state(), RICH);
  assert.equal(await value(), markdown + " **more**");
  assert.equal(await html(), formatted.replace("two", "two <strong>more</strong>"));
  await type("!");
  assert.equal(await value(), markdown + " **more**!");
  await evaluate('q("#markdown-toggle").click()');
  await clear();
  assert.deepEqual(await state(), PLAIN);
  await type("# ");
  assert.deepEqual(await state(), RICH, "a new draft starts formatted again");
});

test("composer Markdown: an emptied draft returns to the textarea with focus", threadBrowser, async t => {
  const { type, press, state, value, evaluate } = await openComposer(t);
  await type("# ab");
  for (let index = 0; index < 3; index++) await press("Backspace");
  assert.equal(await value(), "");
  assert.deepEqual(await state(), PLAIN);
  await type("**bold**");
  await press("a", "ctrl");
  await press("Delete");
  assert.deepEqual(await state(), PLAIN);
  await type("plain again");
  assert.equal(await value(), "plain again");
  await evaluate('prompt().value = "- x"; prompt().dispatchEvent(new Event("input")); q("#markdown-toggle").click()');
  assert.deepEqual(await state(), RICH);
  await evaluate('prompt().value = ""; prompt().dispatchEvent(new Event("input"))');
  assert.deepEqual(await state(), PLAIN);
});

test("composer Markdown: mentions, commands, code, drafts and history keep working", { ...threadBrowser, timeout: 60_000 }, async t => {
  const { type, press, value, html, state, clear, evaluate, until, openChat, reload, caretIn } = await openComposer(t);
  await type("## Read @note");
  await until('q("#mention-palette [aria-selected=true]")?.textContent.includes("note.txt")');
  assert.equal(await evaluate('rich().getAttribute("aria-activedescendant")'), "mention-option-0");
  await press("Enter");
  await until('rich().querySelector("h2 .attachment-chip") && !q("#send").disabled');
  assert.equal(await value(), "## Read @note.txt ");
  await type("**now**");
  assert.equal(await value(), "## Read @note.txt **now**");
  assert.equal(await evaluate('rich().querySelector(".attachment-chip").contentEditable'), "false");
  await evaluate('q("#markdown-toggle").click()');
  assert.deepEqual(await evaluate(`({ context: !q("#pending-attachments").hidden, rich: !rich().hidden,
    chips: q("#pending-attachments").querySelectorAll(".attachment-chip").length })`), { context: true, rich: false, chips: 1 });
  await evaluate('q("#markdown-toggle").click()');
  assert.equal(await value(), "## Read @note.txt **now**");
  await caretIn("Read", 0);
  await type("Do ");
  assert.equal(await value(), "## Do Read @note.txt **now**");
  await evaluate(`rich().querySelector('button[aria-label="Remove note.txt"]').click()`);
  assert.equal(await value(), "## Do Read  **now**");
  assert.deepEqual(await state(), RICH);
  await clear();

  // Backspace removes a chip as one unit.
  await type("- @note");
  await until('q("#mention-palette [aria-selected=true]")?.textContent.includes("note.txt")');
  await press("Enter");
  await until('rich().querySelector("li .attachment-chip")');
  await press("Backspace");
  await press("Backspace");
  assert.equal(await value(), "- ");
  assert.equal(await evaluate('rich().querySelectorAll(".attachment-chip").length'), 0);
  await clear();

  // Three backticks open the code composer. Its block is formatted in place.
  await type("# Code\n```");
  await until('!q("#code-composer").hidden && document.activeElement === q("#code-composer-input")');
  await evaluate('q("#code-composer-lang").value = "js"; q("#code-composer-input").value = "* a\\n# b"; q("#code-composer-insert").click()');
  assert.equal(await html(), "<h1>Code</h1><pre><code>* a\n# b</code></pre><p><br></p>");
  assert.equal(await value(), "# Code\n```js\n* a\n# b\n```\n");
  assert.deepEqual(await state(), RICH);
  await type("done");
  assert.equal(await value(), "# Code\n```js\n* a\n# b\n```\ndone");
  await clear();

  // A slash command works, also with Markdown below it.
  await type("/comp");
  await until('!q("#slash-palette").hidden');
  await press("Enter");
  assert.match(await value(), /^\/compact\s$/);
  assert.equal(await evaluate("prompt().hidden"), false);
  await type("\n- keep this");
  assert.deepEqual(await state(), RICH);
  assert.match(await value(), /^\/compact \n- keep this$/);
  await press("Home", "ctrl");
  await evaluate(`rich().dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }))`);
  await until('prompt().value === "" && q("#toasts").textContent.includes("Draft stashed")');
  assert.equal((await state()).focus, "prompt");
  await press("s", "ctrl");
  assert.match(await value(), /- keep this$/);
  assert.deepEqual(await state(), RICH);
  await clear();

  // Drafts keep their format across chats, a reload and the prompt history.
  await type("### Draft\n- item");
  await openChat("Other");
  assert.deepEqual(await evaluate("({ prompt: !prompt().hidden, value: prompt().value })"), { prompt: true, value: "" });
  await openChat("Draft");
  await until('prompt().value === "### Draft\\n- item" && !rich().hidden');
  await delay(500);
  await reload();
  await evaluate('window.rich = () => q("#composer-markdown"); window.prompt = () => q("#prompt"); void 0');
  await openChat("Draft");
  await until('prompt().value === "### Draft\\n- item" && !rich().hidden');
  assert.equal(await html(), "<h3>Draft</h3><ul><li>item</li></ul>");
});

test("composer Markdown: Enter preference, history recall and input methods", threadBrowser, async t => {
  const { type, paste, press, value, html, state, clear, send, evaluate, until } = await openComposer(t, {
    ...preferences, get: () => ({ defaults: { ...preferences.get().defaults, enterToSend: false } }),
  });
  await type("- one");
  await press("Enter");
  await type("two");
  assert.equal(await value(), "- one\n- two");
  await press("Enter", "ctrl");
  await until("sent.length === 1 && prompt().value === ''");
  await evaluate("finishRun()");
  await until("!q('#runtime').disabled");
  assert.deepEqual(await evaluate("sent"), ["- one\n- two"]);
  await evaluate("prompt().focus()");
  await type("# Stashed");
  await press("s", "ctrl");
  await until('prompt().value === ""');
  await press("ArrowUp");
  assert.equal(await value(), "# Stashed");
  assert.deepEqual(await state(), RICH);
  await press("ArrowDown");
  assert.equal(await value(), "");
  assert.deepEqual(await state(), PLAIN);

  // Composed text is left alone until it is finished, and lands outside a closed format.
  await type("**fett**");
  await send("Input.imeSetComposition", { text: "´", selectionStart: 1, selectionEnd: 1 });
  assert.equal(await value(), "**fett**´");
  await send("Input.insertText", { text: "é" });
  assert.equal(await value(), "**fett**é");
  assert.equal(await html(), "<p><strong>fett</strong>é</p>");
  await type("s");
  assert.equal(await value(), "**fett**és");
  await clear();

  // Copied text is complete Markdown.
  await type("- **bold** text");
  await press("Home");
  await press("ArrowRight", "shift");
  await press("ArrowRight", "shift");
  const copied = await evaluate(`(() => {
    const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: new DataTransfer() });
    rich().dispatchEvent(event);
    return event.clipboardData.getData("text/plain");
  })()`);
  assert.equal(copied, "**bo**");
  await press("i", "ctrl");
  assert.equal(await value(), "- ***bo*ld** text");
  await clear();

  // Multi-line paste over a nested format selection keeps surrounding markers intact.
  await type("*a **b** c*");
  await evaluate(`(() => {
    const em = rich().querySelector("em");
    const strong = em.querySelector("strong");
    const range = document.createRange();
    range.selectNodeContents(strong);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  })()`);
  await paste("x\ny");
  assert.equal(await value(), "*a* x\ny *c*");
});

test("composer Markdown: both themes and a narrow window stay readable without overflow", threadBrowser, async t => {
  const { paste, send, evaluate } = await openComposer(t);
  await paste(["# Heading one", "## Heading two", "### Heading three", "#### Heading four", "##### Heading five", "###### Heading six",
    "**Bold**, *italic*, ~~struck~~, `code` and a [link](https://example.com)", "- item", "  - nested", "1. step", "> quote", "", "---",
    "```js", "const long = \"" + "x".repeat(300) + "\";", "```", "y".repeat(300)].join("\n"));
  const seen = new Set();
  for (const theme of ["light", "dark"]) {
    for (const width of [1200, 420]) {
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
      await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await delay(200);
      const view = await evaluate(`(() => {
        const luminance = color => {
          const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
          canvas.fillStyle = color;
          canvas.fillRect(0, 0, 1, 1);
          const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map(part => part / 255)
            .map(part => part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4);
          return .2126 * r + .7152 * g + .0722 * b;
        };
        const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + .05) / (Math.min(luminance(a), luminance(b)) + .05);
        const background = getComputedStyle(q("#composer")).backgroundColor;
        const composer = q("#composer").getBoundingClientRect();
        const toggle = q("#markdown-toggle").getBoundingClientRect();
        return { background, sideways: rich().scrollWidth - rich().clientWidth, page: document.documentElement.scrollWidth - innerWidth,
          height: rich().getBoundingClientRect().height,
          sizes: [1, 2, 3, 4, 5, 6].map(level => parseFloat(getComputedStyle(rich().querySelector("h" + level)).fontSize)),
          contrast: Math.min(...["h1", "h3", "h6", "p", "a", "del", "blockquote", "pre code"].map(name =>
            contrast(getComputedStyle(rich().querySelector(name)).color, background))),
          inside: toggle.width >= 24 && toggle.right <= composer.right && toggle.top >= composer.top,
          clear: toggle.bottom <= q(".composer-controls").getBoundingClientRect().top };
      })()`);
      seen.add(view.background);
      assert.ok(view.sideways <= 0 && view.page <= 0, `${theme} ${width} overflow ${JSON.stringify(view)}`);
      assert.ok(view.height <= 361, `${theme} ${width} height ${view.height}`);
      assert.ok(view.sizes.every((size, index) => !index || size < view.sizes[index - 1]), `${theme} ${width} sizes ${view.sizes}`);
      assert.ok(view.contrast >= 4.5, `${theme} ${width} contrast ${view.contrast}`);
      assert.ok(view.inside && view.clear, `${theme} ${width} toggle`);
      if (process.env.PENGUIN_COMPOSER_REPORT) {
        await evaluate("rich().scrollTop = 0");
        const { data } = await send("Page.captureScreenshot", { format: "png" });
        await writeFile(join(process.env.PENGUIN_COMPOSER_REPORT, `composer-${theme}-${width}.png`), Buffer.from(data, "base64"));
      }
    }
  }
  assert.equal(seen.size, 2, "the themes use different surfaces");
});
