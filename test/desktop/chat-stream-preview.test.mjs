import assert from "node:assert/strict";
import test from "node:test";
import { AnswerPreview } from "../../src/desktop/chat-stream-preview.js";
import { applyStreamUpdate } from "../../src/desktop/run-cockpit-transcript.js";

test("the preview budget requires consecutive slow paints and latches per response", () => {
  const preview = new AnswerPreview();
  for (const ms of [3, 110, 16, 20, 1, 17]) {
    preview.recordPaint(ms);
    assert.equal(preview.incremental, false);
  }
  preview.recordPaint(17);
  assert.equal(preview.incremental, true);
  for (const ms of [0, 3, 10, 4]) preview.recordPaint(ms);
  assert.equal(preview.incremental, true);
  assert.equal(new AnswerPreview().incremental, false);
});

test("the early plain prose shortcut keeps links and Markdown on the formatted path", () => {
  const preview = new AnswerPreview();
  const prose = "A quick walk in the park. ".repeat(320);
  assert.equal(preview.literal(prose), true);
  assert.equal(preview.literal(prose.slice(0, 8000) + "**emphasis**"), false);
  for (const source of ["[guide](https://example.test/hidden)", "![alt](private.png)", "[id]: private",
    "~~~md title\nbody", "a | b\n---|---\nx|y|hidden", "example.test", "<https://example.test>", "&amp;"]) {
    assert.equal(preview.literal(prose + source), false, source);
  }
});

test("same-length corrections and snapshots invalidate previously rendered text", () => {
  assert.deepEqual(applyStreamUpdate("First draft", { trim: 5, delta: "reply" }),
    { value: "First reply", dirtyFrom: 6, replaced: false });
  assert.deepEqual(applyStreamUpdate("First reply", { text: "Next answer" }),
    { value: "Next answer", dirtyFrom: undefined, replaced: true });
});

test("small list markers, rules and indented code do not become literal prose after a slow paint", () => {
  const preview = new AnswerPreview();
  preview.recordPaint(20);
  preview.recordPaint(20);
  assert.equal(preview.literal("Plain words."), true);
  for (const text of ["- a list item", "  3. a list item", "    indented", "---", "  ---"]) {
    assert.equal(preview.literal(text), false, text);
  }
});
