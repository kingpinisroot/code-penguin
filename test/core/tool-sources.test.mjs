import assert from "node:assert/strict";
import { test } from "node:test";

import {
  browserResultSources, makeSource, mcpResultSources, revalidateSources, safeSourceTitle, safeSourceUrl, sourceId,
  TOOL_SOURCE_LIMITS,
} from "../../src/core/tool-sources.ts";

test("only public http(s) URLs become sources", () => {
  assert.equal(safeSourceUrl("https://example.com/docs?q=rust#intro"), "https://example.com/docs?q=rust");
  assert.equal(safeSourceUrl("  http://Example.COM/a  "), "http://example.com/a");
  for (const url of [
    "javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "ftp://example.com/x", "chrome://settings",
    "http://localhost:3000", "http://127.0.0.1/", "http://127.9.9.9/", "http://[::1]/", "http://0.0.0.0/",
    "http://10.0.0.2/", "http://172.16.4.1/", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1/", "http://[fd00::1]/", "http://[fe80::1]/", "http://[::ffff:127.0.0.1]/",
    "http://intranet/", "http://printer.local/", "http://svc.internal/", "http://app.localhost/",
    "https://user:pass@example.com/", "https://token@example.com/",
    "https://example.com/a b", "https://example.com/‮evil", "not a url", "", 42, null,
    "https://example.com/" + "a".repeat(TOOL_SOURCE_LIMITS.url),
  ]) {
    assert.equal(safeSourceUrl(url), undefined, String(url).slice(0, 60));
  }
});

test("credential-bearing query parameters are removed from source URLs", () => {
  const url = safeSourceUrl("https://cdn.example.com/f.pdf?X-Amz-Signature=abc&X-Amz-Credential=c&access_token=t&api_key=k&sig=s&code=1&page=2");
  assert.equal(url, "https://cdn.example.com/f.pdf?page=2");
});

test("titles are plain, single-line, bounded and redacted", () => {
  assert.equal(safeSourceTitle("  Rust\n\tAsync ‮Book\u0000 "), "Rust Async Book");
  assert.equal(safeSourceTitle("Authorization: Bearer abcdefghijklmnop"), "Authorization: Bearer [redacted]");
  assert.equal(safeSourceTitle("x".repeat(500)).length, TOOL_SOURCE_LIMITS.title);
  assert.equal(safeSourceTitle(" \n "), undefined);
  assert.equal(safeSourceTitle({}), undefined);
});

test("source IDs are stable per URL", () => {
  const a = makeSource({ url: "https://example.com/", kind: "page", origin: "browser" });
  const b = makeSource({ url: "https://example.com/", title: "Example", kind: "search_result", origin: "mcp", server: "brave" });
  assert.equal(a.id, b.id);
  assert.equal(a.id, sourceId("https://example.com/"));
  assert.match(a.id, /^src_[0-9a-f]{16}$/);
  assert.equal(a.host, "example.com");
  assert.equal("server" in a, false);
  assert.equal(b.server, "brave");
});

test("MCP results yield sources only from structured fields", () => {
  const result = {
    content: [
      { type: "text", text: JSON.stringify({ web: { results: [
        { title: "Tokio tutorial", url: "https://tokio.rs/tokio/tutorial", description: "..." },
        { title: "Local thing", url: "http://localhost:8080/" },
        { title: "Duplicate", url: "https://tokio.rs/tokio/tutorial#x" },
      ] } }) },
      { type: "text", text: "Title: Async book\nDescription: The async book\nURL: https://rust-lang.github.io/async-book/\n\nTitle: Bad\nURL: javascript:alert(1)" },
      { type: "resource_link", uri: "https://docs.rs/tokio", name: "tokio docs" },
      { type: "resource", resource: { uri: "https://example.org/spec", text: "..." } },
      { type: "resource_link", uri: "file:///home/user/.ssh/id_rsa", name: "key" },
      // Links inside prose are never treated as sources.
      { type: "text", text: "You may also like https://unrelated.example.com/page and [this](https://other.example.com)." },
    ],
    structuredContent: { items: [{ name: "Crate", html_url: "https://github.com/tokio-rs/tokio", url: "https://api.github.com/repos/tokio-rs/tokio" }] },
  };
  const sources = mcpResultSources(result, "brave-search");
  assert.deepEqual(sources.map(({ url, title, kind }) => [url, title, kind]), [
    ["https://tokio.rs/tokio/tutorial", "Tokio tutorial", "search_result"],
    ["https://rust-lang.github.io/async-book/", "Async book", "search_result"],
    ["https://docs.rs/tokio", "tokio docs", "resource"],
    ["https://example.org/spec", undefined, "resource"],
    ["https://github.com/tokio-rs/tokio", "Crate", "search_result"],
  ]);
  assert.ok(sources.every((source) => source.origin === "mcp" && source.server === "brave-search"));
  // Saved history holds the same result as JSON text.
  assert.deepEqual(mcpResultSources(JSON.stringify(result), "brave-search"), sources);
});

test("errors, prose and oversized lists do not fabricate sources", () => {
  assert.deepEqual(mcpResultSources({ isError: true, content: [{ type: "resource_link", uri: "https://example.com/" }] }), []);
  assert.deepEqual(mcpResultSources({ error: "Denied by user", tool: "mcp__x__y" }), []);
  assert.deepEqual(mcpResultSources({ content: [{ type: "text", text: "See https://example.com for details. URL is https://x.example.com" }] }), []);
  assert.deepEqual(mcpResultSources("plain text https://example.com"), []);
  assert.deepEqual(mcpResultSources(undefined), []);
  const many = { content: [{ type: "text", text: JSON.stringify(Array.from({ length: 60 }, (_, index) =>
    ({ title: `r${index}`, url: `https://example.com/${index}` }))) }] };
  assert.equal(mcpResultSources(many).length, TOOL_SOURCE_LIMITS.perCall);
});

test("browser sources are loaded public pages only", () => {
  const loaded = (url, title = "Docs") => ({ ok: true, state: { url, title }, navigation: { outcome: "loaded", url, httpStatus: 200 } });
  assert.deepEqual(browserResultSources("browserNavigate", loaded("https://developer.mozilla.org/en-US/")).map(({ url, title, kind, origin }) =>
    [url, title, kind, origin]), [["https://developer.mozilla.org/en-US/", "Docs", "page", "browser"]]);
  assert.deepEqual(browserResultSources("browserNavigate", JSON.stringify(loaded("https://example.com/"))).length, 1);
  assert.deepEqual(browserResultSources("browserNavigate", loaded("http://127.0.0.1:4173/index.html")), []);
  assert.deepEqual(browserResultSources("browserPreview", loaded("https://example.com/")), []);
  assert.deepEqual(browserResultSources("browserSnapshot", loaded("https://example.com/")), []);
  assert.deepEqual(browserResultSources("browserNavigate", { ok: false, navigation: { outcome: "timeout", url: "https://example.com/" } }), []);
});

test("stored sources are revalidated on load", () => {
  const good = makeSource({ url: "https://example.com/a", title: "A", kind: "page", origin: "codex" });
  const tampered = [good, { ...good, url: "http://localhost/x" }, { url: "https://example.com/b", kind: "bogus", origin: "mcp" },
    { url: "https://example.com/c", title: "C‮", kind: "resource", origin: "mcp", server: "s", extra: "dropped" }, "x", null];
  const sources = revalidateSources(tampered);
  assert.deepEqual(sources.map(({ url, title }) => [url, title]), [["https://example.com/a", "A"], ["https://example.com/c", "C"]]);
  assert.equal("extra" in sources[1], false);
  assert.deepEqual(revalidateSources("nope"), []);
});
