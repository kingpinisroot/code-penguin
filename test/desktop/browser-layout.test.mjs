import assert from "node:assert/strict";
import { test } from "node:test";

import {
  acceptsLayout, createLayoutClock, parseLayoutToken, reprojectBounds,
} from "../../src/desktop/browser-layout.ts";

const token = (epoch, seq, width = 1200, height = 760) => ({ epoch, seq, viewport: { width, height } });

test("createLayoutClock issues a monotonic sequence per epoch and resets to a new one", () => {
  const clock = createLayoutClock("epoch-a");
  const first = clock.next({ width: 1200, height: 760 });
  assert.deepEqual(first, { epoch: "epoch-a", seq: 1, viewport: { width: 1200, height: 760 } });
  const second = clock.next({ width: 1000, height: 700 });
  assert.deepEqual(second, { epoch: "epoch-a", seq: 2, viewport: { width: 1000, height: 700 } });
  const third = clock.next({ width: 1200, height: 760 });
  assert.equal(third.seq, 3);
  assert.ok(second.seq > first.seq && third.seq > second.seq);

  // Tokens copy the viewport: later mutation of the input does not change them.
  const viewport = { width: 800, height: 600 };
  const copied = clock.next(viewport);
  viewport.width = 1;
  assert.deepEqual(copied.viewport, { width: 800, height: 600 });

  // reset() starts another epoch at seq 1.
  clock.reset("epoch-b");
  assert.deepEqual(clock.next({ width: 500, height: 400 }), {
    epoch: "epoch-b", seq: 1, viewport: { width: 500, height: 400 },
  });
  // A reset without an argument picks a fresh non-empty epoch.
  clock.reset();
  const generated = clock.next({ width: 500, height: 400 });
  assert.equal(generated.seq, 1);
  assert.notEqual(generated.epoch, "epoch-b");
  assert.ok(generated.epoch.length > 0 && generated.epoch.length <= 64);
  // The default clock also starts at seq 1 with a generated epoch.
  const standalone = createLayoutClock();
  const defaultToken = standalone.next({ width: 640, height: 480 });
  assert.equal(defaultToken.seq, 1);
  assert.ok(defaultToken.epoch.length > 0 && defaultToken.epoch.length <= 64);
});

test("acceptsLayout drops stale sequences of the same epoch and accepts new epochs or missing tokens", () => {
  const last = token("epoch-a", 5);
  // Missing tokens always count.
  assert.equal(acceptsLayout(null, token("epoch-a", 1)), true);
  assert.equal(acceptsLayout(undefined, token("epoch-a", 1)), true);
  assert.equal(acceptsLayout(last, null), true);
  assert.equal(acceptsLayout(last, undefined), true);
  assert.equal(acceptsLayout(null, null), true);
  assert.equal(acceptsLayout(undefined, undefined), true);

  // Same epoch: only a strictly higher seq counts.
  assert.equal(acceptsLayout(last, token("epoch-a", 6)), true);
  assert.equal(acceptsLayout(last, token("epoch-a", 5)), false);
  assert.equal(acceptsLayout(last, token("epoch-a", 4)), false);
  assert.equal(acceptsLayout(last, token("epoch-a", 0)), false);
  assert.equal(acceptsLayout(last, token("epoch-a", -1)), false);

  // A new epoch restarts the sequence, so any seq counts.
  assert.equal(acceptsLayout(last, token("epoch-b", 1)), true);
  assert.equal(acceptsLayout(last, token("epoch-b", 0)), true);
  assert.equal(acceptsLayout(token("epoch-a", 1), token("epoch-b", 1)), true);
  // Viewport size does not affect ordering.
  assert.equal(acceptsLayout(token("epoch-a", 2, 800, 600), token("epoch-a", 3, 1200, 760)), true);
  assert.equal(acceptsLayout(token("epoch-a", 2, 800, 600), token("epoch-a", 2, 1200, 760)), false);
});

test("parseLayoutToken rejects malformed values and keeps only the documented fields", () => {
  assert.equal(parseLayoutToken(undefined), undefined);
  assert.equal(parseLayoutToken(null), undefined);

  const valid = token("epoch-a", 1, 0, 100_000);
  const parsed = parseLayoutToken({ ...valid, extra: "dropped" });
  assert.deepEqual(parsed, valid);
  assert.notEqual(parsed, valid);
  assert.notEqual(parsed.viewport, valid.viewport);
  assert.deepEqual(Object.keys(parsed), ["epoch", "seq", "viewport"]);
  assert.deepEqual(Object.keys(parsed.viewport), ["width", "height"]);
  // Boundary values are accepted.
  assert.deepEqual(parseLayoutToken(token("x".repeat(64), Number.MAX_SAFE_INTEGER, 100_000, 0)), {
    epoch: "x".repeat(64), seq: Number.MAX_SAFE_INTEGER, viewport: { width: 100_000, height: 0 },
  });

  const invalid = [
    "token", 42, true, [],
    token("", 1), token("x".repeat(65), 1), token(42, 1), token(null, 1),
    token("epoch-a", 0), token("epoch-a", -1), token("epoch-a", 1.5), token("epoch-a", NaN),
    token("epoch-a", Infinity), token("epoch-a", "1"), token("epoch-a", null),
    { epoch: "epoch-a", seq: 1 },
    { epoch: "epoch-a", seq: 1, viewport: null },
    { epoch: "epoch-a", seq: 1, viewport: [] },
    { epoch: "epoch-a", seq: 1, viewport: { width: 100 } },
    { epoch: "epoch-a", seq: 1, viewport: { width: 100, height: "200" } },
    token("epoch-a", 1, -1, 100), token("epoch-a", 1, 100, -1),
    token("epoch-a", 1, 100_001, 100), token("epoch-a", 1, 100, 100_001),
    token("epoch-a", 1, NaN, 100), token("epoch-a", 1, 100, Infinity),
    token("epoch-a", 1, "100", 100), token("epoch-a", 1, 100, null),
  ];
  for (const value of invalid) {
    assert.throws(() => parseLayoutToken(value), { message: "Invalid browser layout token." }, JSON.stringify(value));
  }
});

test("reprojectBounds keeps the right and bottom insets and the top on a window resize", () => {
  const rightInset = (bounds, viewport) => viewport.width - (bounds.x + bounds.width);
  const bottomInset = (bounds, viewport) => viewport.height - (bounds.y + bounds.height);

  // Enlarging the window moves the right and bottom edges out, keeping the insets and the top.
  const enlargedFrom = { width: 1200, height: 760 };
  const enlargedTo = { width: 1600, height: 900 };
  const original = { x: 400, y: 100, width: 600, height: 300 };
  const enlarged = reprojectBounds(original, enlargedFrom, enlargedTo);
  assert.deepEqual(enlarged, { x: 800, y: 100, width: 600, height: 440 });
  assert.equal(enlarged.y, original.y);
  assert.equal(rightInset(enlarged, enlargedTo), rightInset(original, enlargedFrom));
  assert.equal(bottomInset(enlarged, enlargedTo), bottomInset(original, enlargedFrom));

  // Shrinking the window keeps the same insets when the view still fits.
  const shrunk = reprojectBounds(enlarged, enlargedTo, enlargedFrom);
  assert.deepEqual(shrunk, original);
  assert.equal(rightInset(shrunk, enlargedFrom), rightInset(enlarged, enlargedTo));
  assert.equal(bottomInset(shrunk, enlargedFrom), bottomInset(enlarged, enlargedTo));

  // Shrinking past the left edge clamps x at 0 and cuts the width, so the right edge stays put.
  const squeezed = reprojectBounds(
    { x: 100, y: 50, width: 600, height: 200 },
    { width: 1200, height: 800 },
    { width: 800, height: 600 },
  );
  assert.deepEqual(squeezed, { x: 0, y: 50, width: 300, height: 0 });
  assert.equal(squeezed.x, 0);
  assert.equal(rightInset(squeezed, { width: 800 }), rightInset({ x: 100, width: 600 }, { width: 1200 }));
  assert.equal(bottomInset(squeezed, { height: 600 }), bottomInset({ y: 50, height: 200 }, { height: 800 }));

  // A view that no longer fits below its top shrinks to zero height, never overlapping the lower slot.
  const flattened = reprojectBounds(
    { x: 100, y: 200, width: 300, height: 400 },
    { width: 1000, height: 800 },
    { width: 1000, height: 300 },
  );
  assert.deepEqual(flattened, { x: 100, y: 200, width: 300, height: 0 });

  // Growing never shrinks the width or the height, and the top never moves.
  const grown = reprojectBounds(
    { x: 0, y: 40, width: 200, height: 50 },
    { width: 600, height: 400 },
    { width: 1000, height: 800 },
  );
  assert.deepEqual(grown, { x: 400, y: 40, width: 200, height: 450 });

  // Invalid viewports leave the bounds untouched.
  const bounds = { x: 10, y: 20, width: 300, height: 200 };
  for (const [from, to] of [
    [{ width: 0, height: 760 }, { width: 1200, height: 760 }],
    [{ width: 1200, height: -1 }, { width: 1200, height: 760 }],
    [{ width: 1200, height: 760 }, { width: NaN, height: 760 }],
    [{ width: 1200, height: 760 }, { width: 1200, height: Infinity }],
    [{ width: 1200, height: 760 }, { width: 0, height: 760 }],
  ]) {
    const result = reprojectBounds(bounds, from, to);
    assert.deepEqual(result, bounds);
  }

  // It returns a fresh object and never mutates its input.
  const input = { x: 10, y: 20, width: 300, height: 200 };
  const output = reprojectBounds(input, { width: 500, height: 500 }, { width: 600, height: 600 });
  assert.notEqual(output, input);
  assert.deepEqual(input, { x: 10, y: 20, width: 300, height: 200 });
});
