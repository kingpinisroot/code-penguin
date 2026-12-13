import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BROWSER_SCREENSHOT_LIMITS, BROWSER_TOOL_SPECS, BrowserAgent } from "../../src/browser/agent.ts";
import { runAgentLoop } from "../../src/core/loop.ts";
import { AnthropicProvider } from "../../src/llm/anthropic.ts";
import { attachInlineImages, INLINE_IMAGES_IN_CONTEXT, inlineImages } from "../../src/llm/images.ts";
import { OpenAICompatibleProvider } from "../../src/llm/openaiCompatible.ts";

const allow = { confirm: async () => true };
const JPEG = (size, fill = 0x41) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(Math.max(0, size - 3), fill)]);

/** A page whose capture reports `size` device pixels; `bytesFor` decides the encoded size. */
function fakePage(overrides = {}) {
  const state = { url: "https://example.com/secret-path?token=abc", title: "Inbox – Secret Title", loading: false,
    canGoBack: false, canGoForward: false, visible: true, error: null, httpStatus: 200 };
  const encodes = [];
  const page = {
    state: () => ({ ...state }),
    async load() {}, history() {}, stop() {}, async evaluate() { return null; }, async click() {}, async pressEnter() {},
    blockedOrigins: () => [],
    size: { width: 2560, height: 1600 },
    bytesFor: (w, h, quality) => Math.round(w * h * quality / 4000),
    async capture() {
      return { width: page.size.width, height: page.size.height,
        encode: (w, h, quality) => { encodes.push([w, h, quality]); return JPEG(page.bytesFor(w, h, quality)); } };
    },
    ...overrides,
  };
  return { page, state, encodes };
}

test("browserScreenshot captures the visible view, scaled and encoded within the limits", async () => {
  const { page, encodes } = fakePage();
  const agent = new BrowserAgent({ page, pollMs: 1 });
  const result = await agent.bind("r1").execute("browserScreenshot", {}, allow);
  assert.deepEqual(result.screenshot, { mimeType: "image/jpeg", width: 1280, height: 800, bytes: result.screenshot.bytes, quality: 80,
    captured: { width: 2560, height: 1600 }, scaled: true });
  assert.ok(result.screenshot.bytes <= BROWSER_SCREENSHOT_LIMITS.maxBytes);
  assert.equal(result.image.mimeType, "image/jpeg");
  assert.equal(Buffer.from(result.image.data, "base64").length, result.screenshot.bytes);
  assert.deepEqual(encodes, [[1280, 800, 80]]);
  // Metadata only: no URL, title, page text or other browser state.
  const { image: _image, ...metadata } = result;
  assert.doesNotMatch(JSON.stringify(metadata), /secret|example\.com|Inbox|token/i);
  assert.equal("state" in result, false);
  const activity = agent.agentState().activity.at(-1);
  assert.equal(activity.action, "screenshot");
  assert.match(activity.detail, /^1280×800 JPEG, \d+ KB$/);
  assert.equal(BROWSER_TOOL_SPECS.find(({ name }) => name === "browserScreenshot").inputSchema.additionalProperties, false);
  await assert.rejects(agent.bind("r2").execute("browserScreenshot", { fullPage: true }, allow), /Unexpected argument: fullPage/);
});

test("browserScreenshot lowers quality, then shrinks, and fails when nothing fits", async () => {
  const { page, encodes } = fakePage();
  page.size = { width: 1000, height: 600 };
  // Fits only at quality 50 after one shrink.
  page.bytesFor = (w, _h, quality) => (w <= 750 && quality === 50 ? 1000 : BROWSER_SCREENSHOT_LIMITS.maxBytes + 1);
  const agent = new BrowserAgent({ page, pollMs: 1 });
  const result = await agent.bind("r1").execute("browserScreenshot", {}, allow);
  assert.deepEqual([result.screenshot.width, result.screenshot.height, result.screenshot.quality], [750, 450, 50]);
  assert.deepEqual(encodes, [[1000, 600, 80], [1000, 600, 65], [1000, 600, 50], [750, 450, 80], [750, 450, 65], [750, 450, 50]]);
  assert.equal(result.screenshot.scaled, true);

  page.bytesFor = () => BROWSER_SCREENSHOT_LIMITS.maxBytes + 1;
  encodes.length = 0;
  await assert.rejects(agent.bind("r2").execute("browserScreenshot", {}, allow), (error) => {
    assert.equal(error.failure.outcome, "capture_failed");
    assert.match(error.message, /larger than 768 KB/);
    return true;
  });
  assert.ok(encodes.every(([w]) => w >= BROWSER_SCREENSHOT_LIMITS.minWidth));

  // Tall pages are bounded by height as well.
  page.size = { width: 800, height: 4000 };
  page.bytesFor = () => 500;
  const tall = await agent.bind("r3").execute("browserScreenshot", {}, allow);
  assert.deepEqual([tall.screenshot.width, tall.screenshot.height], [256, 1280]);
});

test("browserScreenshot fails clearly when there is nothing usable to capture", async () => {
  const cases = [
    ["capture_unavailable", () => fakePage({ capture: undefined })],
    ["hidden", () => { const fake = fakePage(); fake.state.visible = false; return fake; }],
    ["loading", () => { const fake = fakePage(); fake.state.loading = true; return fake; }],
    ["no_page", () => { const fake = fakePage(); fake.state.url = "about:blank"; return fake; }],
    ["connection_refused", () => {
      const fake = fakePage();
      fake.state.error = { kind: "load", code: -102, description: "ERR_CONNECTION_REFUSED", url: "http://localhost:3000/" };
      return fake;
    }],
    ["capture_failed", () => fakePage({ async capture() { throw new Error("GPU process gone with secret details"); } })],
    ["capture_failed", () => fakePage({ async capture() { return { width: 0, height: 0, encode: () => JPEG(10) }; } })],
    ["capture_failed", () => fakePage({ async capture() { return { width: 10, height: 10, encode: () => Buffer.from("PNG...") }; } })],
  ];
  for (const [outcome, make] of cases) {
    const { page } = make();
    const agent = new BrowserAgent({ page, pollMs: 1 });
    await assert.rejects(agent.bind("r1").execute("browserScreenshot", {}, allow), (error) => {
      assert.equal(error.failure?.outcome, outcome, `${outcome}: ${error.message}`);
      assert.doesNotMatch(error.message, /secret details/);
      return true;
    });
  }
});

test("a capture is discarded when the page, view, project or run changes meanwhile", async () => {
  const changes = [
    ["page_changed", (fake) => { fake.state.url = "https://example.com/other"; }],
    ["page_changed", (fake) => { fake.state.loading = true; }],
    ["hidden", (fake) => { fake.state.visible = false; }],
  ];
  for (const [outcome, change] of changes) {
    const fake = fakePage();
    const capture = fake.page.capture;
    fake.page.capture = async () => { change(fake); return capture(); };
    const agent = new BrowserAgent({ page: fake.page, pollMs: 1 });
    await assert.rejects(agent.bind("r1").execute("browserScreenshot", {}, allow), (error) => error.failure?.outcome === outcome);
    assert.equal(fake.encodes.length, 0);
  }

  // The window switched to another project.
  let current = true;
  const fake = fakePage();
  const capture = fake.page.capture;
  fake.page.capture = async () => { current = false; return capture(); };
  const agent = new BrowserAgent({ page: fake.page, pollMs: 1 });
  await assert.rejects(agent.bind("r1", { isCurrent: () => current }).execute("browserScreenshot", {}, allow),
    (error) => error.failure?.outcome === "page_changed");
  await assert.rejects(agent.bind("r2", { isCurrent: () => false }).execute("browserScreenshot", {}, allow),
    (error) => error.failure?.outcome === "page_changed");

  // A newer run took the browser while the capture was in flight.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = fakePage();
  const slowCapture = slow.page.capture;
  slow.page.capture = async () => { await gate; return slowCapture(); };
  const shared = new BrowserAgent({ page: slow.page, pollMs: 1 });
  const pending = shared.bind("old").execute("browserScreenshot", {}, allow);
  await new Promise((resolve) => setImmediate(resolve));
  shared.bind("new");
  release();
  await assert.rejects(pending, (error) => error.failure?.outcome === "page_changed");
});

test("stopping the run cancels a capture in flight", async () => {
  const fake = fakePage();
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  fake.page.capture = () => { entered(); return new Promise(() => {}); };
  const agent = new BrowserAgent({ page: fake.page, pollMs: 1 });
  const abort = new AbortController();
  const pending = agent.bind("r1").execute("browserScreenshot", {}, { ...allow, signal: abort.signal });
  await started;
  abort.abort();
  await assert.rejects(pending, (error) => error.failure?.outcome === "cancelled");
  assert.equal(agent.agentState().activity.at(-1).outcome, "cancelled");
  assert.equal(fake.encodes.length, 0);
});

test("the loop sends the image to the model but never to hooks, events or the transcript", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "penguin-screenshot-loop-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const data = JPEG(64).toString("base64");
  const host = { async execute(name) {
    assert.equal(name, "browserScreenshot");
    return { ok: true, screenshot: { mimeType: "image/jpeg", width: 4, height: 4, bytes: 64, quality: 80, captured: { width: 4, height: 4 }, scaled: false },
      image: { mimeType: "image/jpeg", data } };
  } };
  const seen = [];
  let turn = 0;
  const provider = { id: "scripted", async chat(request) {
    seen.push({ tools: request.tools.map(({ name }) => name), messages: request.messages,
      images: request.messages.map((message) => inlineImages([message]).get(message)?.length ?? 0) });
    return turn++ === 0 ? { content: "", toolCalls: [{ id: "s1", name: "browserScreenshot", args: {} }], finishReason: "tool_calls" }
      : { content: "Looks fine.", toolCalls: [], finishReason: "stop" };
  } };
  const events = [];
  const saved = [];
  await runAgentLoop({ prompt: "check the page", workspace: dir, permissionMode: "default", provider, browser: host,
    ui: { onEvent: (event) => { events.push(event); } }, onMessage: (message) => { saved.push(JSON.stringify(message)); } });
  assert.ok(seen[0].tools.includes("browserScreenshot"));
  const tool = seen[1].messages.find((message) => message.role === "tool");
  assert.equal(inlineImages(seen[1].messages).get(tool)?.[0].base64, data);
  assert.doesNotMatch(tool.content, new RegExp(data.slice(0, 20)));
  assert.match(tool.content, /"width":4/);
  for (const text of [...saved, JSON.stringify(events), JSON.stringify(seen[1].messages)]) assert.ok(!text.includes(data));
  const end = events.find((event) => event.type === "tool_end");
  assert.equal(end.data.result.image, undefined);
  assert.equal(end.data.display.status, "completed");
});

test("providers send tool images in their supported formats, newest first within the limit", async () => {
  const image = { mimeType: "image/jpeg", data: JPEG(16).toString("base64") };
  const messages = [
    { role: "user", content: "look" },
    { role: "assistant", content: "", toolCalls: [{ id: "a", name: "browserScreenshot", args: {} }, { id: "b", name: "browserState", args: {} }] },
    { role: "tool", content: "{\"ok\":true}", toolCallId: "a" },
    { role: "tool", content: "{\"ok\":true,\"state\":{}}", toolCallId: "b" },
  ];
  attachInlineImages(messages[2], [image]);
  const bodies = [];
  const fetchImpl = async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    return Response.json(bodies.length === 1
      ? { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }
      : { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  };
  await new OpenAICompatibleProvider({ baseUrl: "https://example.test/v1", fetchImpl, maxRetries: 0 }).chat({ messages });
  const openai = bodies[0].messages;
  // Tool results stay contiguous; the image follows them as a user message.
  assert.deepEqual(openai.map(({ role }) => role), ["user", "assistant", "tool", "tool", "user"]);
  assert.equal(openai[2].content, "{\"ok\":true}");
  assert.deepEqual(openai[4].content, [{ type: "text", text: "Image returned by tool call a:" },
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${image.data}` } }]);

  await new AnthropicProvider({ baseUrl: "https://example.test", apiKey: "k", fetchImpl, maxRetries: 0 }).chat({ messages });
  const results = bodies[1].messages.at(-1).content;
  assert.deepEqual(results[0].content, [{ type: "text", text: "{\"ok\":true}" },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image.data } }]);
  assert.equal(results[1].content, "{\"ok\":true,\"state\":{}}");

  // Only the newest images stay attached.
  const many = Array.from({ length: INLINE_IMAGES_IN_CONTEXT + 2 }, (_, index) => {
    const message = { role: "tool", content: String(index), toolCallId: `c${index}` };
    attachInlineImages(message, [image]);
    return message;
  });
  const kept = inlineImages(many);
  assert.deepEqual([...kept.keys()].map(({ content }) => content), ["4", "3", "2"]);
});

test("the screenshot tool is offered only to runs with the workbench browser", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "penguin-screenshot-exposure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const advertised = [];
  const provider = { id: "scripted", async chat(request) {
    advertised.push((request.tools ?? []).map(({ name }) => name));
    return { content: "ok", toolCalls: [], finishReason: "stop" };
  } };
  await runAgentLoop({ prompt: "a", workspace: dir, permissionMode: "bypass", provider });
  await runAgentLoop({ prompt: "b", workspace: dir, permissionMode: "plan", provider, browser: { async execute() { return { ok: true }; } } });
  assert.equal(advertised[0].includes("browserScreenshot"), false);
  assert.equal(advertised[1].includes("browserScreenshot"), true);
});
