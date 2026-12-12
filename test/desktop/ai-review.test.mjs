import assert from "node:assert/strict";
import { test } from "node:test";
import { patchExcerpt } from "../../src/desktop/review-findings.js";
import { changeset } from "../../src/desktop/workbench-ai-review.js";

test("AI Review anchors old, new and combined lines only within the selected hunk", () => {
  const patch = "@@ -8,3 +9,3 @@\n before\n-deleted\n+added\n after\n\\ No newline at end of file\n@@ -42 +43 @@\n next";
  const hits = (side, startLine, endLine, source = patch) =>
    patchExcerpt(source, { side, startLine, endLine }).filter(row => row.hit).map(row => row.text);
  assert.deepEqual(hits("old", 9, 10), ["-deleted", " after"]);
  assert.deepEqual(hits("new", 10, 11), ["+added", " after"]);
  assert.deepEqual(hits("new", 43, 43), [" next"]);
  assert.deepEqual(hits("old", 10, 42), []);
  assert.deepEqual(hits("new", 7, 8, "@@@ -4,2 -6,2 +7,2 @@@\n- gone\n +left\n -gone\n++right"), [" +left", "++right"]);
});

test("AI Review follows the fingerprint across short pages and discards inconsistent pages", async () => {
  const urls = [];
  const pages = [0, 1].map(offset => ({ projectId: "demo", offset, fingerprint: "a".repeat(64), totalFiles: 2,
    nextCursor: offset ? null : "opaque+1", files: [{ entry: { path: String(offset) }, staged: { patch: "left" }, unstaged: { patch: "right" } }] }));
  const load = () => changeset(async path => {
    const query = new URL(path, "http://localhost").searchParams;
    urls.push(query);
    return pages[query.has("cursor") ? 1 : 0];
  }, "demo", new Set(), new AbortController().signal);
  const snapshot = await load();
  assert.equal(urls[1].get("cursor"), "opaque+1");
  assert.equal(urls[1].get("fingerprint"), pages[0].fingerprint);
  assert.equal(snapshot.files.get("1").staged.patch, "left");
  assert.equal(snapshot.files.get("1").unstaged.patch, "right");
  pages[1].fingerprint = "b".repeat(64);
  await assert.rejects(load, { code: "changeset_changed" });
});
