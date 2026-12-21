import test from "node:test";
import assert from "node:assert/strict";
import { chatLinks } from "../../src/desktop/chat-links.js";

test("chat addresses keep paths and balanced punctuation", () => {
  const links = [...chatLinks("See github.com/kingpinisroot, (https://en.wikipedia.org/wiki/Test_(a)). example.org?q=a#b!")];
  assert.deepEqual(links.map(link => [link.label, link.path]), [
    ["GitHub", "/kingpinisroot"], ["Wikipedia", "/wiki/Test_(a)"], ["example.org", "?q=a#b"],
  ]);
  assert.equal(links[0].href, "https://github.com/kingpinisroot");
  assert.equal(links[2].logo, undefined);
});

test("chat addresses exclude files, emails, credentials and unrelated schemes", () => {
  assert.deepEqual([...chatLinks("app.js README.md index.ts me@example.com ftp://example.com https://github.com@evil.org")], []);
  assert.equal([...chatLinks("https://github.com.example.org")][0].logo, undefined);
});
