import assert from "node:assert/strict";
import test from "node:test";
import { applyDictionary, parseDictionary, removeFillers } from "../../src/dictation/text.ts";
import { MAX_AUDIO_BYTES, planChunks, SAMPLE_RATE } from "../../src/dictation/audio.ts";

test("hesitation sounds go away without touching real words", () => {
  assert.equal(removeFillers("Ähm, ich möchte die Datei öffnen."), "Ich möchte die Datei öffnen.");
  assert.equal(removeFillers("Das ist, äh, ein Test."), "Das ist, ein Test.");
  assert.equal(removeFillers("Es geht um die Tests. Komm um acht."), "Es geht um die Tests. Komm um acht.");
  assert.equal(removeFillers("Um, open the file."), "Open the file.");
  assert.equal(removeFillers("Open um the file", "en"), "Open the file");
  assert.equal(removeFillers("Uh-huh, that works. Hmm. Run uhm the tests..."), "Uh-huh, that works. Run the tests...");
  assert.equal(removeFillers("The sheriff and the uhlan"), "The sheriff and the uhlan");
  assert.equal(removeFillers("npm ist klein"), "npm ist klein");
  assert.equal(removeFillers("Äh."), "");
});

test("the dictionary biases the model and replaces known mistakes", () => {
  const entries = parseDictionary("Penguin\n\npen win => Penguin\n => nothing\nc++ => C++\n" + "x".repeat(90));
  assert.deepEqual(entries, [{ term: "Penguin" }, { term: "Penguin", heard: "pen win" }, { term: "C++", heard: "c++" }]);
  assert.equal(parseDictionary("geist => Geist\ngeist => Ghost")[0].term, "Geist", "a project's word comes first and wins");
  assert.equal(applyDictionary("Start Pen  Win and c++, not open windows.", entries), "Start Penguin and C++, not open windows.");
  assert.equal(applyDictionary("a", [{ heard: "a", term: "$&$1" }]), "$&$1");
  assert.equal(parseDictionary(Array.from({ length: 500 }, (_, i) => "w" + i).join("\n")).length, 200);
});

test("chunks cut at pauses, skip long silence and never exceed what a model reads", () => {
  const second = SAMPLE_RATE;
  assert.deepEqual(planChunks([], 10 * second), []);
  const speech = [{ start: second, end: 3 * second }, { start: 4 * second, end: 6 * second }, { start: 60 * second, end: 62 * second }];
  const trimmed = planChunks(speech, 70 * second);
  assert.deepEqual(trimmed.map(({ start, end }) => [start / second, end / second]), [[.8, 6.2], [59.8, 62.2]]);
  const whole = planChunks(speech, 70 * second, false);
  assert.equal(whole[0].start, 0);
  assert.equal(whole.at(-1).end, 70 * second);
  for (const [index, chunk] of whole.entries()) if (index) assert.equal(chunk.start, whole[index - 1].end);
  const long = planChunks([{ start: 0, end: 300 * second }], 300 * second);
  assert.ok(long.every(({ start, end }) => end - start <= 28 * second));
  assert.equal(long.reduce((sum, { start, end }) => sum + end - start, 0), 300 * second);
  assert.equal(MAX_AUDIO_BYTES, 301 * 32_000);
});
