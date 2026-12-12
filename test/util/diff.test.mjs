import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { splitLines, unifiedDiff } from "../../src/util/diff.ts";

/** Hunks from `git diff --no-index` for comparison (headers stripped). */
function gitHunks(dir, before, after) {
  try {
    execFileSync("git", ["diff", "--no-index", "--no-color", "--diff-algorithm=myers", "-U3", "--", "a", "b"], { cwd: dir, encoding: "utf8" });
    return "";
  } catch (error) {
    if (error.status !== 1) throw error;
    return error.stdout.slice(error.stdout.indexOf("@@"));
  }
}

test("splitLines keeps newlines and marks a missing final newline", () => {
  assert.deepEqual(splitLines(""), []);
  assert.deepEqual(splitLines("a\nb\n"), ["a\n", "b\n"]);
  assert.deepEqual(splitLines("a\nb"), ["a\n", "b"]);
  assert.deepEqual(splitLines("\n"), ["\n"]);
});

test("unifiedDiff matches git for edits, inserts, deletes and end-of-file changes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "penguin-diff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines = (count, prefix = "line") => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}\n`).join("");
  const cases = [
    ["", "new\nfile\n"],
    ["old\nfile\n", ""],
    ["a\nb\nc\n", "a\nB\nc\n"],
    ["a\nb\nc", "a\nb\nc\n"],
    ["a\nb\nc\n", "a\nb\nc"],
    [lines(40), lines(40).replace("line 5\n", "five\n").replace("line 30\n", "")],
    [lines(40), lines(40).replace("line 10\n", "ten\n").replace("line 13\n", "thirteen\n")],
    [lines(10), `start\n${lines(10)}end\n`],
    ["x\r\ny\r\n", "x\r\nY\r\n"],
  ];
  // Deterministic pseudo-random edits.
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let round = 0; round < 25; round++) {
    const base = Array.from({ length: 30 }, () => `v${Math.floor(random() * 6)}\n`);
    const next = base.flatMap((line) => random() < 0.15 ? [] : random() < 0.15 ? [line, `n${Math.floor(random() * 6)}\n`] : [line]);
    cases.push([base.join(""), next.join("")]);
  }
  for (const [before, after] of cases) {
    await writeFile(join(dir, "a"), before);
    await writeFile(join(dir, "b"), after);
    const ours = unifiedDiff(before, after);
    const expected = gitHunks(dir, before, after);
    // Apply our hunks with git to prove they are valid and complete.
    await writeFile(join(dir, "p.diff"), `--- a/a\n+++ b/a\n${ours.hunks}`);
    if (ours.hunks) execFileSync("git", ["apply", "--unidiff-zero", "--check", "p.diff"], { cwd: dir });
    assert.equal(ours.additions, (expected.match(/^\+/gm) ?? []).length, JSON.stringify([before, after]));
    assert.equal(ours.deletions, (expected.match(/^-/gm) ?? []).length, JSON.stringify([before, after]));
    if (!expected) assert.equal(ours.hunks, "");
  }
});

test("unifiedDiff falls back to a replaced block past the edit bound", () => {
  const before = Array.from({ length: 50 }, (_, index) => `a${index}\n`).join("");
  const after = Array.from({ length: 50 }, (_, index) => `b${index}\n`).join("");
  const result = unifiedDiff(before, after, 3, 10);
  assert.equal(result.additions, 50);
  assert.equal(result.deletions, 50);
  assert.match(result.hunks, /^@@ -1,50 \+1,50 @@\n/);
});
