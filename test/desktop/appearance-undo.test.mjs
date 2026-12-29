import assert from "node:assert/strict";
import { test } from "node:test";

import { createAppearanceUndo } from "../../src/desktop/appearance-undo.ts";

const look = (value, extra = {}) => ({ theme: "dark", accent: "blue", value, ...extra });
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

test("createAppearanceUndo remembers the first look and reports when there is something to undo", () => {
  const undo = createAppearanceUndo(equal);
  assert.equal(undo.canUndo, false);
  assert.equal(undo.undo(), null);

  const first = look(1);
  undo.begin(first);
  assert.equal(undo.canUndo, false, "no change yet");
  const changed = look(2);
  undo.changed(changed);
  assert.equal(undo.canUndo, true);

  // A second begin before the change is settled keeps the first look.
  undo.begin(look(3));
  assert.equal(undo.canUndo, true);
  assert.deepEqual(undo.undo(), first);

  // Going back to the first look by hand leaves nothing to undo.
  const undo2 = createAppearanceUndo(equal);
  undo2.begin(first);
  undo2.changed(look(2));
  assert.equal(undo2.canUndo, true);
  undo2.changed(look(1));
  assert.equal(undo2.canUndo, false);
  assert.equal(undo2.undo(), null);
});

test("undo() restores the first look and allows no parallel writes until settled", () => {
  const undo = createAppearanceUndo(equal);
  const first = look(1);
  undo.begin(first);
  undo.changed(look(2));

  const restored = undo.undo();
  assert.deepEqual(restored, first);
  assert.equal(undo.canUndo, false, "no second undo while the restore is being saved");
  assert.equal(undo.undo(), null, "a parallel restore is refused");
  assert.equal(undo.undo(), null);

  // A failed write brings the changed look back and lets the user retry.
  undo.settled(false);
  assert.equal(undo.canUndo, true);
  assert.deepEqual(undo.undo(), first);
  // A successful write settles the edit and clears the undo state.
  undo.settled(true);
  assert.equal(undo.canUndo, false);
  assert.equal(undo.undo(), null);
});

test("settled(true) keeps an edit made while the restore was saving, settled(false) restores it", () => {
  const undo = createAppearanceUndo(equal);
  const first = look(1);
  undo.begin(first);
  undo.changed(look(2));
  assert.deepEqual(undo.undo(), first);

  // The user edits again before the restore has settled.
  const meanwhile = look(9);
  undo.changed(meanwhile);
  undo.settled(true);
  assert.equal(undo.canUndo, true, "the newer edit can still be taken back to the first look");
  assert.deepEqual(undo.undo(), first);

  const undo2 = createAppearanceUndo(equal);
  undo2.begin(first);
  undo2.changed(look(2));
  undo2.undo();
  undo2.settled(false);
  assert.equal(undo2.canUndo, true);
  assert.deepEqual(undo2.undo(), first);
});

test("keep() and invalidate() clear the remembered look", () => {
  const kept = createAppearanceUndo(equal);
  kept.begin(look(1));
  kept.changed(look(2));
  assert.equal(kept.canUndo, true);
  kept.keep();
  assert.equal(kept.canUndo, false);
  assert.equal(kept.undo(), null);
  // After keeping, the next edit starts a new undo history.
  kept.changed(look(3));
  assert.equal(kept.canUndo, false, "changed does nothing without a begin");
  kept.begin(look(3));
  kept.changed(look(4));
  assert.equal(kept.canUndo, true);
  assert.deepEqual(kept.undo(), look(3));

  const invalidated = createAppearanceUndo(equal);
  invalidated.begin(look(1));
  invalidated.changed(look(2));
  assert.equal(invalidated.canUndo, true);
  invalidated.invalidate();
  assert.equal(invalidated.canUndo, false);
  assert.equal(invalidated.undo(), null);
  // settled after invalidate is a no-op.
  invalidated.settled(false);
  assert.equal(invalidated.canUndo, false);
});

test("begin after a completed undo cycle starts from the new look", () => {
  const undo = createAppearanceUndo(equal);
  undo.begin(look(1));
  undo.changed(look(2));
  undo.undo();
  undo.settled(true);
  assert.equal(undo.canUndo, false);
  undo.begin(look(2));
  undo.changed(look(3));
  assert.equal(undo.canUndo, true);
  assert.deepEqual(undo.undo(), look(2));
});
