import assert from "node:assert/strict";
import { test } from "node:test";

import { cacheRows, clearTarget, createInboxNav } from "../../src/desktop/approval-inbox-nav.ts";

const entry = (key, extra = {}) => ({
  type: "request", key, kind: "approval", runId: "run-" + key, approval: { id: key },
  summary: `summary ${key}`, createdAt: 1, expiresAt: 10_000, ...extra,
});

test("createInboxNav walks entries cyclically and reports a 0-based position or -1 when empty", (t) => {
  const nav = createInboxNav();
  assert.deepEqual(nav.position, { index: -1, total: 0 });
  assert.equal(nav.current, null);
  assert.equal(nav.next(), null);
  assert.equal(nav.skip(), null);
  assert.deepEqual(nav.position, { index: -1, total: 0 });

  const a = entry("a"), b = entry("b"), c = entry("c");
  nav.sync([a, b, c]);
  assert.deepEqual(nav.position, { index: 0, total: 3 });
  assert.equal(nav.current, a);

  assert.equal(nav.next(), b);
  assert.deepEqual(nav.position, { index: 1, total: 3 });
  assert.equal(nav.current, b);
  assert.equal(nav.next(), c);
  assert.deepEqual(nav.position, { index: 2, total: 3 });
  assert.equal(nav.next(), a, "next wraps from the last entry to the first");
  assert.deepEqual(nav.position, { index: 0, total: 3 });
  assert.equal(nav.next(), b);
  assert.equal(nav.next(), c);
  assert.equal(nav.next(), a);
  assert.equal(nav.next(), b);
  assert.equal(nav.next(), c);
  assert.deepEqual(nav.position, { index: 2, total: 3 });

  nav.sync([]);
  assert.deepEqual(nav.position, { index: -1, total: 0 });
  assert.equal(nav.current, null);
});

test("skip moves the current entry to the end locally without touching the network", (t) => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (...args) => {
    calls.push(args);
    throw new Error("inbox navigation must not call the server");
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const a = entry("a"), b = entry("b"), c = entry("c");
  const nav = createInboxNav();
  nav.sync([a, b, c]);
  assert.equal(nav.current, a);

  assert.equal(nav.skip(), b);
  assert.deepEqual(nav.position, { index: 0, total: 3 });
  assert.equal(nav.current, b);
  // Cycle: b -> c -> a (skipped entry is last) -> b.
  assert.equal(nav.next(), c);
  assert.equal(nav.next(), a);
  assert.deepEqual(nav.position, { index: 2, total: 3 });
  assert.equal(nav.next(), b);

  // Skipping another entry keeps both skipped entries at the end, in skip order.
  assert.equal(nav.skip(), c);
  assert.equal(nav.next(), a);
  assert.equal(nav.next(), b);
  assert.deepEqual(nav.position, { index: 2, total: 3 });
  assert.equal(nav.next(), c);
  assert.equal(calls.length, 0, "no fetch was issued by skip/next");

  // Entries that arrive later come before skipped ones, and the cursor stays on its entry.
  const d = entry("d");
  nav.sync([d, a, b, c]);
  assert.equal(nav.current, c);
  assert.deepEqual(nav.position, { index: 1, total: 4 }, "new entries come before skipped ones, cursor stays on c");
  assert.equal(nav.next(), a);
  assert.equal(nav.next(), b);
  assert.equal(nav.next(), d);
  assert.equal(nav.next(), c);
});

test("sync keeps the cursor on its key, falls back to the following entry and drops removed skipped keys", () => {
  const a = entry("a"), b = entry("b"), c = entry("c"), d = entry("d");
  const nav = createInboxNav();
  nav.sync([a, b, c]);
  nav.next(); // b
  nav.sync([a, b, c, d]);
  assert.equal(nav.current, b);
  assert.deepEqual(nav.position, { index: 1, total: 4 });

  // Current entry is gone: the cursor moves to the entry that followed it.
  nav.sync([a, c, d]);
  assert.equal(nav.current, c);
  assert.deepEqual(nav.position, { index: 1, total: 3 });

  // Current entry and everything after it are gone: falls back to the first entry.
  nav.next(); // d
  nav.sync([a]);
  assert.equal(nav.current, a);
  assert.deepEqual(nav.position, { index: 0, total: 1 });

  // A skipped entry that disappears is dropped from the skipped order.
  const nav2 = createInboxNav();
  nav2.sync([a, b, c]);
  nav2.skip(); // a skipped, current b
  nav2.sync([b, c]);
  assert.equal(nav2.current, b);
  assert.equal(nav2.next(), c);
  assert.equal(nav2.next(), b);
  assert.equal(nav2.next(), c);

  // Fully empty inbox.
  nav.sync([]);
  assert.equal(nav.current, null);
  assert.deepEqual(nav.position, { index: -1, total: 0 });
});

test("cacheRows keeps only entries of the requested run", () => {
  const rows = [
    { id: "e1", runId: "run-1", label: "one" },
    { id: "e2", runId: "run-2", label: "two" },
    { id: "e3", runId: "run-1", label: "three" },
    { id: "e4", runId: "", label: "empty" },
    { id: "e5", label: "missing" },
  ];
  const filtered = cacheRows(rows, "run-1");
  assert.deepEqual(filtered.map(row => row.id), ["e1", "e3"]);
  assert.equal(filtered[0], rows[0]);
  assert.equal(filtered[1], rows[2]);
  assert.deepEqual(cacheRows(rows, "run-2").map(row => row.id), ["e2"]);
  assert.deepEqual(cacheRows(rows, "run-3"), []);
  // A prefix/substring match is not a match of the run.
  assert.deepEqual(cacheRows(rows, "run"), []);
  // The input list is not changed.
  assert.equal(rows.length, 5);
});

test("clearTarget names one entry or one run and never falls back to all", () => {
  assert.deepEqual(clearTarget({ runId: "run-1" }), { scope: "run", id: "run-1" });
  assert.deepEqual(clearTarget({ entryId: "entry-7" }), { scope: "entry", id: "entry-7" });
  // Extra fields cannot widen the target to every run.
  assert.deepEqual(clearTarget({ runId: "run-1", scope: "all", all: true }), { scope: "run", id: "run-1" });
  assert.deepEqual(clearTarget({ entryId: "entry-7", scope: "all", id: "*" }), { scope: "entry", id: "entry-7" });
  const target = clearTarget({ runId: "run-1" });
  assert.notEqual(target.scope, "all");
  assert.notEqual(target.id, "*");
});
