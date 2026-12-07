import assert from "node:assert/strict";
import test from "node:test";
import { SessionSelection } from "../../tui/src/sessionSelection.ts";

test("a delayed transcript cannot undo navigation, even after reselecting the same session", async () => {
  const selection = new SessionSelection();
  const shown = [];
  const apply = (value) => shown.push(value);
  selection.select("a");
  let resolveFirst;
  const first = new Promise((resolve) => { resolveFirst = resolve; });
  const old = selection.load("a", () => first, apply, assert.fail);
  selection.select("b");
  await selection.load("b", async () => "b", apply, assert.fail);
  selection.select();
  await selection.load("b", async () => assert.fail("no selection"), apply, assert.fail);
  selection.select("a");
  await selection.load("a", async () => "current a", apply, assert.fail);
  resolveFirst("old a");
  await old;
  assert.deepEqual(shown, ["b", "current a"]);
});

test("only the latest read of the current selection may affect the UI", async () => {
  const selection = new SessionSelection();
  selection.select("a");
  let rejectFirst;
  const first = new Promise((_, reject) => { rejectFirst = reject; });
  const old = selection.load("a", () => first, assert.fail, assert.fail);
  await selection.load("a", async () => "new", (text) => assert.equal(text, "new"), assert.fail);
  rejectFirst(new Error("stale failure"));
  await old;
});
