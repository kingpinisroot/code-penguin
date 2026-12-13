import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BROWSER_PARTITION, isAllowedBrowserRequest, isAllowedBrowserUrl, normalizeBrowserBounds, normalizeBrowserUrl,
} from "../../src/desktop/browser-policy.ts";

test("browser partition is an isolated in-memory session", () => {
  assert.equal(BROWSER_PARTITION, "penguin-workbench-browser");
  assert.ok(!BROWSER_PARTITION.startsWith("persist:"));
});

test("address input normalizes to http(s) URLs only", () => {
  assert.equal(normalizeBrowserUrl("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  assert.equal(normalizeBrowserUrl("  example.com/docs "), "https://example.com/docs");
  assert.equal(normalizeBrowserUrl("example.com:8080"), "https://example.com:8080/");
  assert.equal(normalizeBrowserUrl("localhost:5173"), "http://localhost:5173/");
  assert.equal(normalizeBrowserUrl("127.0.0.1:3000/app"), "http://127.0.0.1:3000/app");
  assert.equal(normalizeBrowserUrl("[::1]:8000"), "http://[::1]:8000/");
  assert.equal(normalizeBrowserUrl("localhost.example.com"), "https://localhost.example.com/");
  assert.equal(normalizeBrowserUrl("HTTP://Example.COM"), "http://example.com/");
  for (const input of ["javascript:alert(1)", "JavaScript:alert(1)", "file:///etc/passwd", "data:text/html,x", "about:blank",
    "chrome://settings", "devtools://devtools", "view-source:https://example.com", "ftp://example.com", "ws://example.com",
    "mailto:a@example.com", "https://user:pass@example.com", "https://exa mple.com", "line\nbreak.com", "", "   ",
    "x".repeat(9000), 42, null, undefined, {}]) {
    assert.throws(() => normalizeBrowserUrl(input), Error, String(input).slice(0, 40));
  }
});

test("page and request policy allows web content but never the desktop server", () => {
  const blocked = ["http://127.0.0.1:4100", "http://localhost:4100"];
  assert.equal(isAllowedBrowserUrl("https://example.com/", blocked), true);
  assert.equal(isAllowedBrowserUrl("http://127.0.0.1:4100/api/bootstrap", blocked), false);
  assert.equal(isAllowedBrowserUrl("http://localhost:4100/", blocked), false);
  assert.equal(isAllowedBrowserUrl("http://127.0.0.1:4101/", blocked), true);
  assert.equal(isAllowedBrowserUrl("file:///etc/passwd", blocked), false);
  assert.equal(isAllowedBrowserUrl("https://u:p@example.com/", blocked), false);
  assert.equal(isAllowedBrowserUrl("not a url", blocked), false);
  assert.equal(isAllowedBrowserRequest("data:image/png;base64,AAAA", blocked), true);
  assert.equal(isAllowedBrowserRequest("blob:https://example.com/1234", blocked), true);
  assert.equal(isAllowedBrowserRequest("wss://example.com/socket", blocked), true);
  assert.equal(isAllowedBrowserRequest("ws://127.0.0.1:4100/", blocked), false);
  assert.equal(isAllowedBrowserRequest("http://127.0.0.1:4100/style.css", blocked), false);
  assert.equal(isAllowedBrowserRequest("file:///etc/passwd", blocked), false);
  assert.equal(isAllowedBrowserRequest("chrome-extension://abc/x.js", blocked), false);
});

test("loopback aliases of the desktop origin are blocked, other ports are not", () => {
  const blocked = ["http://127.0.0.1:4100"];
  for (const url of [
    "http://localhost:4100/api/bootstrap", "http://localhost.:4100/", "http://LOCALHOST:4100/", "http://app.localhost:4100/",
    "http://127.1:4100/", "http://127.0.0.2:4100/", "http://0.0.0.0:4100/", "http://[::1]:4100/", "http://[::]:4100/",
    "http://[::ffff:127.0.0.1]:4100/", "http://[::ffff:7f00:1]:4100/", "http://2130706433:4100/", "http://0x7f.1:4100/",
  ]) {
    assert.equal(isAllowedBrowserUrl(url, blocked), false, url);
    assert.equal(isAllowedBrowserRequest(url, blocked), false, url);
  }
  assert.equal(isAllowedBrowserRequest("ws://localhost:4100/socket", blocked), false);
  assert.equal(isAllowedBrowserRequest("ws://[::1]:4100/socket", blocked), false);
  for (const url of ["http://localhost:4101/", "http://127.0.0.1:3000/", "https://localhost.example.com:4100/", "https://example.com:4100/"]) {
    assert.equal(isAllowedBrowserUrl(url, blocked), true, url);
  }
});

test("bounds are validated, scaled by zoom and clamped to the window content area", () => {
  const content = { width: 1200, height: 800 };
  assert.deepEqual(normalizeBrowserBounds({ x: 600.4, y: 40.6, width: 500, height: 400 }, 1, content),
    { x: 600, y: 41, width: 500, height: 400 });
  assert.deepEqual(normalizeBrowserBounds({ x: 300, y: 20, width: 200, height: 100 }, 1.5, content),
    { x: 450, y: 30, width: 300, height: 150 });
  assert.deepEqual(normalizeBrowserBounds({ x: 1000, y: 700, width: 900, height: 900 }, 1, content),
    { x: 1000, y: 700, width: 200, height: 100 });
  assert.deepEqual(normalizeBrowserBounds({ x: -50, y: -10, width: 100, height: 30 }, 1, content),
    { x: 0, y: 0, width: 50, height: 20 });
  assert.deepEqual(normalizeBrowserBounds({ x: 5000, y: 5000, width: 10, height: 10 }, 1, content),
    { x: 1200, y: 800, width: 0, height: 0 });
  assert.deepEqual(normalizeBrowserBounds({ x: 0, y: 0, width: 0, height: 0 }, 0, content),
    { x: 0, y: 0, width: 0, height: 0 });
  for (const input of [null, [], "1,2,3,4", { x: 0, y: 0, width: 1 }, { x: "1", y: 0, width: 1, height: 1 },
    { x: NaN, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: Infinity, height: 1 },
    { x: 0, y: 0, width: -1, height: 1 }, { x: 1e9, y: 0, width: 1, height: 1 }]) {
    assert.throws(() => normalizeBrowserBounds(input, 1, content), Error, JSON.stringify(input));
  }
});
