import assert from "node:assert/strict";
import test from "node:test";
import { appendSessionEvent } from "../../src/sessions/index.ts";
import { threadBrowser, threadPage } from "./workbench-test-helpers.mjs";

async function openStream(t, legacy = false) {
  let saved;
  const page = await threadPage(t, async create => { saved = await create("Streaming"); });
  await page.evaluate(`
    // Charge just the first two full answer replacements, independently of
    // browser speed. Later paints and reasoning updates use the real clock.
    const realNow = performance.now.bind(performance);
    const replace = Element.prototype.replaceChildren;
    let charged = 0;
    performance.now = () => realNow() + charged * 24;
    Element.prototype.replaceChildren = function (...nodes) {
      if (this.matches(".pending-stage") && charged < 2) charged++;
      return replace.apply(this, nodes);
    };
    const originalFetch = window.fetch;
    const run = {id:"run", phase:"responding", pendingApprovals:0};
    let seq = 0, posts = 0, resumed;
    function stream(start) {
      return new Response(new ReadableStream({ start(c) {
        window.emit = (type, data, n = ++seq) => c.enqueue(new TextEncoder().encode(JSON.stringify({type,data,seq:n})+"\\n"));
        window.disconnect = () => c.close();
        window.finish = () => { emit("finished", {code:0}); c.close(); };
        start();
      }}));
    }
    window.fetch = (path, opts) => {
      if (path === "/api/run") {
        posts++;
        return stream(() => {
          emit("started", run);
          emit("session", ${JSON.stringify(saved.id)});
          emit("turn_start", {turnId:"s:0",cause:"prompt"});
          emit("message", {turnId:"s:0",role:"user",content:"Stream"});
          if (!${legacy}) emit("message_start", {turnId:"s:0",responseId:"r1"});
        });
      }
      if (path === "/api/runs/run") return Response.json({active:true,run});
      if (path.startsWith("/api/runs/run/events?")) {
        resumed = path;
        return stream(() => emit("attached", {run,replay:{gap:false}}, seq));
      }
      return originalFetch(path, opts);
    };
    const delta = value => emit("message_delta", {responseId:"r1",delta:value});
    const viewport = q("#scroll");
    const atBottom = () => viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 2;
    const stage = () => q(".pending-stage");
    q("#prompt").value = "Stream";
    q("#composer").requestSubmit()`);
  await page.until('window.emit && q(".message.user")');
  return { ...page, saved };
}

test("adaptive preview keeps the reader, links and reasoning in place through reconnect and commit", threadBrowser, async t => {
  const { evaluate, until, saved } = await openStream(t);
  await evaluate(`
    const reasoning = "Checking a step.\\n\\n".repeat(90);
    emit("message_reasoning", {responseId:"r1",delta:reasoning});
    const rows = Array.from({length:60}, (_,i) => "**Step " + i + "** with [guide](https://example.test) and *notes*.\\n\\n").join("");
    delta(rows + "Starting")`);
  await until('stage()?.textContent.includes("Starting") && q(".reasoning-body")');
  assert.ok(await evaluate("atBottom()"));
  await evaluate(`const details = q(".reasoning"), group = details.closest(".tool-group");
    group.open = details.open = true;
    const inner = q(".reasoning-body");
    inner.scrollTop = 90;
    viewport.scrollTop = viewport.scrollHeight;
    delta(" again")`);
  await until('stage().textContent.includes("Starting again")');
  assert.ok(await evaluate("atBottom() && charged === 2"));
  // No selection or focus at the switch. Reuse must follow the measured cost.
  await evaluate(`const marker = stage().querySelectorAll("strong")[25];
    marker.scrollIntoView({block:"center"});
    const markerTop = marker.getBoundingClientRect().top;
    const link = marker.parentElement.querySelector("a");
    delta(" now")`);
  await until('stage().textContent.includes("again now")');
  assert.ok(await evaluate("marker.isConnected && Math.abs(marker.getBoundingClientRect().top - markerTop) <= 1 && !atBottom()"));
  await evaluate(`link.focus({preventScroll:true});
    getSelection().setBaseAndExtent(marker.firstChild,0,marker.firstChild,7);
    const cursor = seq;
    disconnect()`);
  await until("Boolean(resumed)");
  assert.ok(await evaluate('posts === 1 && resumed === "/api/runs/run/events?after=" + cursor'));
  await evaluate(`emit("message_delta",{responseId:"r1",delta:"duplicate"},cursor);
    emit("message_delta",{responseId:"r1",trim:3,delta:"end"});
    emit("message_reasoning",{responseId:"r1",delta:"More."})`);
  await until('stage().textContent.includes("again end") && inner.textContent.includes("More.")');
  assert.ok(await evaluate(`!stage().textContent.includes("duplicate") && getSelection().toString() === "Step 25"
    && link.isConnected && document.activeElement === link && details.open && group.open && inner.scrollTop === 90`));
  await evaluate(`const tail = "\\n\\n[blocked](javascript:private) ![alt](hidden.png)\\n\\n"
      + "\\u0060\\u0060\\u0060js\\nconst answer = 42;\\n\\u0060\\u0060\\u0060";
    delta(tail)`);
  await until('stage().querySelector(".code-block")');
  assert.ok(await evaluate(`!stage().textContent.includes("private") && !stage().textContent.includes("hidden.png")
    && getSelection().toString() === "Step 25" && !stage().querySelector("img, a[href^=javascript]")`));
  await evaluate(`emit("message", {role:"assistant",responseId:"r1",eventIndex:1,id:${JSON.stringify(saved.id + ":1")},
    content:rows+"Starting again end"+tail, reasoning:reasoning+"More."})`);
  await until('!stage() && q(".code-block[data-state=ready] .hljs-keyword")');
  assert.ok(await evaluate(`q(".code-block [data-code-action=copy]")
    && !q(".assistant-response img, .assistant-response a[href^=javascript]") && q('.assistant-response a[href^=https]').rel.includes("noopener")
    && q(".tool-group").open && q(".reasoning").open && q(".reasoning-body").scrollTop === 90`));
  assert.equal(await evaluate("getSelection().toString()"), "Step 25");
  assert.ok(await evaluate(`Math.abs(q(".assistant-response").querySelectorAll("strong")[25].getBoundingClientRect().top - markerTop) <= 1 && !atBottom()`));
  await appendSessionEvent(saved, { type: "user", role: "user", content: "Stream" });
  await appendSessionEvent(saved, { type: "assistant", role: "assistant", content: await evaluate('rows+"Starting again end"+tail'),
    reasoning: await evaluate('reasoning+"More."') });
  await evaluate("finish()");
  await until(`q('.assistant-response [aria-label="Copy message"]')`);
  assert.equal(await evaluate("getSelection().toString()"), "Step 25");
  assert.ok(await evaluate(`q(".code-block [data-code-action=copy]") && q(".reasoning-body").scrollTop === 90 &&
    Math.abs(q(".assistant-response").querySelectorAll("strong")[25].getBoundingClientRect().top - markerTop) <= 1 && !atBottom()`));
});

test("a legacy inline stream keeps its prefix, follows the bottom and commits complete Markdown", threadBrowser, async t => {
  const { evaluate, until } = await openStream(t, true);
  await evaluate('const sample = "**First** then *second* and more. ".repeat(120); emit("delta", sample)');
  await until('stage()?.querySelector("strong")');
  await evaluate('emit("delta", " plus")');
  await until('stage().textContent.includes("plus")');
  await evaluate('const first = stage().querySelector("strong"); emit("delta", " **final**")');
  await until('stage().textContent.includes("final")');
  assert.ok(await evaluate('first.isConnected && stage().querySelector("strong:last-child")?.textContent === "final" && atBottom()'));
  await evaluate('emit("message",{role:"assistant",content:sample+" plus **final**"})');
  await until('!stage() && q(".assistant-response strong:last-child")');
  assert.ok(await evaluate("atBottom()"));
  await evaluate("finish()");
});

test("later definitions, redaction snapshots and Markdown documents invalidate cached content", threadBrowser, async t => {
  const { evaluate, until } = await openStream(t);
  await evaluate('delta("**Notes** for [manual][doc]\\n\\nOne")');
  await until('stage()?.textContent.includes("One")');
  await evaluate('delta(" more")');
  await until('stage().textContent.includes("One more")');
  await evaluate('delta("\\n\\n[doc]: https://example.test/hidden")');
  await until('stage().querySelector("a")?.textContent === "manual"');
  assert.ok(await evaluate('!stage().textContent.includes("hidden")'));
  await evaluate('emit("message_delta",{responseId:"r1",text:"**Revised** [redacted]\\n\\n"}); delta("second")');
  await until('stage().textContent.includes("second")');
  assert.ok(await evaluate('!stage().textContent.includes("manual") && stage().textContent.includes("[redacted]")'));
  await evaluate('delta("\\n\\n```md\\n# Document")');
  await until('stage().querySelector(".markdown-card h1")');
  await evaluate('const card = stage().querySelector(".markdown-card"); card.querySelector("[aria-label=Raw]").click(); delta(" title")');
  await until('card.querySelector(".markdown-source").textContent.endsWith("title")');
  assert.ok(await evaluate('card.isConnected && card.querySelector(".markdown").hidden'));
  await evaluate("finish()");
});

test("the measured fallback preserves the formatted prefix and appends the literal tail", threadBrowser, async t => {
  const { evaluate, until } = await openStream(t);
  await evaluate('delta("A long walk. ".repeat(100))');
  await until('stage()?.textContent.includes("walk")');
  await evaluate('delta(" Almost")');
  await until('stage().textContent.endsWith("Almost")');
  await evaluate('const muted = getComputedStyle(stage().firstChild).color; delta(" there")');
  await until('stage().textContent.endsWith("there")');
  assert.ok(await evaluate('const literal = stage().firstChild; literal.nodeType === Node.TEXT_NODE && literal.length < 6000'));
  assert.ok(await evaluate('getComputedStyle(stage()).color === muted'));
  await evaluate('delta(" now")');
  await until('stage().textContent.endsWith("now")');
  assert.ok(await evaluate('literal.isConnected'));
  await evaluate(`emit("message_delta",{responseId:"r1",trim:literal.length,delta:""});
    delta("Corrected text")`);
  await until('stage().textContent === "Corrected text"');
  await evaluate('delta(" [source](https://example.test/private)\\n\\n")');
  await until('stage().querySelector("a")?.textContent === "source"');
  await evaluate('const source = stage().querySelector("a"); const tail = " text".repeat(8000) + " [other](https://example.test/private)"; delta(tail)');
  await until('stage().textContent.includes("other")');
  assert.ok(await evaluate('source.isConnected && stage().querySelector(".chat-text").textContent === tail && atBottom()'));
  await evaluate('emit("message_delta",{responseId:"r1",text:""});');
  await until('stage()?.querySelector(".thinking-label")?.textContent === "Thinking…"');
  await evaluate("finish()");
});

test("indentation and a selection spanning the changing tail survive incremental updates", threadBrowser, async t => {
  const { evaluate, until } = await openStream(t);
  await evaluate('delta("**Kept** paragraph.\\n\\nThe changing tail here")');
  await until('stage()?.textContent.includes("tail here")');
  await evaluate('delta(" grows")');
  await until('stage().textContent.includes("grows")');
  await evaluate(`const start = stage().querySelector("strong").firstChild;
    const end = stage().querySelector("p:last-child").firstChild;
    getSelection().setBaseAndExtent(end, 17, start, 1);
    const selected = getSelection().toString();
    delta(" again")`);
  await until('stage().textContent.includes("grows again")');
  assert.ok(await evaluate('getSelection().toString() === selected && getSelection().focusNode === start'));
  await evaluate('getSelection().removeAllRanges(); delta(" more\\n\\n  ")');
  await until('stage().textContent.includes("again more") && !stage().querySelector(".code-block")');
  await evaluate('delta("  const value = 42;")');
  await until('stage().querySelector(".code-block pre")?.textContent.includes("const value")');
  await evaluate("finish()");
});

test("compact output keeps every source character as tables, lists, paragraphs and code grow", threadBrowser, async t => {
  const { evaluate, until } = await openStream(t);
  await evaluate('delta("**Start** the")');
  await until('stage()?.textContent.trimEnd().endsWith("the")');
  await evaluate('delta(" answer")');
  await until('stage().textContent.trimEnd().endsWith("answer") && charged === 2');
  await evaluate(`const fence = "\\u0060".repeat(3);
    const mixed = "## Step\\n\\nA [guide](https://example.test/path)\\n\\n- item\\n\\n" +
      fence + "js file=demo.js\\nconst value = 42;\\n" + fence + "\\n\\n";
    const samples = {
      table: "| Name | Purpose | State |\\n|---|---|---|\\n" + "| item | does **things** for the app | ok |\\n".repeat(1200),
      linkedList: Array.from({length:1200}, (_, i) => (i+1) + ". [guide](https://example.test/doc) in R&D where x < y\\n").join(""),
      paragraph: "A sentence with [a link](https://example.test) & more. ".repeat(1000),
      json: fence + "json\\n[\\n" + '  { "name": "entry", "tags": ["first", "second"] },\\n'.repeat(1000),
      python: fence + "python\\n" + "class A:\\n    def __init__(self, items: list[int]):\\n        self.x = items[0]\\n".repeat(700),
      document: fence + "\\u0060md\\n" + mixed.repeat(1000),
      html: '<img src="x" onerror="window.injected=true"> &amp; <strong>text</strong>\\n'.repeat(800),
    };
    const snapshot = text => emit("message_delta", {responseId:"r1",text})`);
  for (const shape of await evaluate("Object.keys(samples)")) {
    await evaluate(`window.sample = samples[${JSON.stringify(shape)}]; snapshot(sample.slice(0,6000))`);
    await until('stage()?.textContent === sample.slice(0,6000)');
    assert.ok(await evaluate('window.kept = stage().firstChild; kept.nodeType === Node.TEXT_NODE && !kept.nextSibling'), shape);
    // Compare each paint against the exact prefix, including whitespace,
    // Markdown punctuation, destinations and HTML that must stay inert.
    for (const end of [8019, 12000, 40001, 48000]) {
      await evaluate(`delta(sample.slice(kept.length, ${end}))`);
      await until(`stage().textContent.length >= ${end}`);
      assert.ok(await evaluate(`kept.isConnected && !kept.nextSibling && !window.injected &&
        stage().textContent === sample.slice(0, ${end}) && stage().innerText === stage().textContent && atBottom()`), shape);
    }
  }
  await evaluate('emit("message_delta",{responseId:"r1",trim:12,delta:"[redacted]"})');
  await until('stage().textContent === sample.slice(0,47988) + "[redacted]"');
  assert.ok(await evaluate('kept.isConnected'));
  await evaluate('snapshot("**Replaced**")');
  await until('stage().querySelector("strong")?.textContent === "Replaced"');
  await evaluate("finish()");
});

test("the reading anchor follows prose after a Markdown document and a collapsing code block", threadBrowser, async t => {
  const { evaluate, until } = await openStream(t);
  await evaluate(`const fence = "\\u0060".repeat(3);
    const text = "**Intro**\\n\\n" + fence + "md\\n# Chapter\\n" + fence + "\\n\\n" + fence + "ts\\n" +
      "const value = 42;\\n".repeat(60) + fence + "\\n\\n" +
      Array.from({length:60}, (_,i) => "**Line " + i + "**\\n\\n").join("");
    const marker = () => [...document.querySelectorAll(".assistant-response strong")].find(node => node.textContent === "Line 30");
    delta(text)`);
  await until('marker() && stage().querySelector(".markdown-card")');
  await evaluate('marker().scrollIntoView({block:"center"}); const y = marker().getBoundingClientRect().top');
  await evaluate('emit("message",{role:"assistant",responseId:"r1",content:text})');
  await until('!stage() && marker()');
  assert.ok(await evaluate('Math.abs(marker().getBoundingClientRect().top - y) <= 1'));
  await evaluate("finish()");
});

test("the compact tail keeps a scrolled reader's selected paragraph and link through commit", threadBrowser, async t => {
  const { evaluate, until } = await openStream(t);
  await evaluate(`const rows = Array.from({length:140}, (_,i) =>
    "**Step " + i + "** with [guide](https://example.test/hidden) and notes.\\n\\n").join("");
    delta(rows + "Now")`);
  await until('stage()?.textContent.includes("Now")');
  await evaluate('delta(" writing")');
  await until('stage().textContent.includes("Now writing") && charged === 2');
  // The preview simplifies while the reader still follows the end.
  await evaluate('delta(" on")');
  await until('stage().querySelector(".chat-text")?.textContent.includes("writing on")');
  await evaluate(`const marker = stage().querySelectorAll("strong")[40];
    marker.scrollIntoView({block:"center"});
    const link = marker.parentElement.querySelector("a");
    const y = marker.getBoundingClientRect().top;
    link.focus({preventScroll:true});
    getSelection().setBaseAndExtent(marker.firstChild,0,marker.firstChild,7);
    delta(" more")`);
  await until('stage().querySelector(".chat-text")?.textContent.includes("writing on more")');
  assert.ok(await evaluate(`link === document.activeElement && marker.isConnected &&
    Math.abs(marker.getBoundingClientRect().top - y) <= 1 && getSelection().toString() === "Step 40"`));
  await evaluate('emit("message",{role:"assistant",responseId:"r1",content:rows+"Now writing on more"})');
  await until('!stage() && q(".assistant-response a")');
  assert.ok(await evaluate(`Math.abs(q(".assistant-response").querySelectorAll("strong")[40].getBoundingClientRect().top - y) <= 1
    && getSelection().toString() === "Step 40" && !atBottom()`));
  await evaluate("finish()");
});

test("a reader who scrolled up before the preview would simplify is not moved until they follow again", threadBrowser, async t => {
  const { evaluate, until } = await openStream(t);
  await evaluate(`const rows = Array.from({length:140}, (_,i) =>
    "**Step " + i + "** with [guide](https://example.test/hidden) and notes.\\n\\n").join("");
    delta(rows + "Now")`);
  await until('stage()?.textContent.includes("Now")');
  await evaluate('delta(" writing")');
  await until('stage().textContent.includes("Now writing") && charged === 2');
  await evaluate(`const marker = stage().querySelectorAll("strong")[40];
    marker.scrollIntoView({block:"center"});
    const y = marker.getBoundingClientRect().top;
    delta(" more")`);
  await until('stage().textContent.includes("writing more")');
  assert.ok(await evaluate(`!stage().querySelector(".chat-text") && !stage().classList.contains("stream-text") &&
    marker.isConnected && Math.abs(marker.getBoundingClientRect().top - y) <= 1`));
  await evaluate('viewport.scrollTop = viewport.scrollHeight');
  await evaluate('delta(" again")');
  await until('stage().querySelector(".chat-text")?.textContent.includes("more again")');
  assert.ok(await evaluate("atBottom()"));
  await evaluate("finish()");
});
