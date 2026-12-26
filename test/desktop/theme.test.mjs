import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_ACCENT, accentInk, contrastRatio, normalizePalette, themeColors } from "../../src/desktop/theme.ts";

test("stored palettes recover valid roles without accepting malformed CSS", () => {
  for (const invalid of [null, 42, "red", ["#aabbcc"]]) assert.deepEqual(normalizePalette(invalid), {});
  assert.deepEqual(normalizePalette({ background: "#ABCDEF", text: "#fff", surface: 1, accent: "var(--bad)", other: "#123456" }),
    { background: "#abcdef" });
  assert.equal(contrastRatio("#000000", "#ffffff"), 21);
  assert.equal(accentInk("#777777"), "#000000");
  assert.equal(accentInk("#757575"), "#ffffff");
});

test("text, status, selection and control contrast hold across all opaque layers", () => {
  function verify(colors) {
    for (const layer of ["canvas", "sidebar", "surface", "raised", "overlay", "accent-surface"]) {
      for (const role of ["text", "muted", "accent", "warn", "bad", "added", "keyword", "identifier", "action-hover", "control-stroke"]) {
        const ratio = contrastRatio(colors[role], colors[layer]);
        assert.ok(ratio >= (role === "control-stroke" ? 3 : 4.5), role + " on " + layer + " " + ratio);
      }
    }
    assert.ok(contrastRatio(colors.ink, colors.accent) >= 4.5);
    assert.ok(contrastRatio(colors.ink, colors["action-hover"]) >= 4.5);
  }
  for (const dark of [true, false]) {
    for (const ramp of ["penguin", "slate", "sand", "ocean", "grove", "clay"]) {
      for (const accent of ["green", "purple", "orange", "blue", "rose", "lime", "coral"]) verify(themeColors(ramp, accent, dark, {}));
    }
    for (const background of ["#000000", "#ffffff", "#777777", "#757575", "#124255", "#00ff00", "#dd0055"]) {
      const colors = themeColors("penguin", "green", dark, { background, surface: "#ffffff", text: background, accent: background });
      assert.equal(colors.canvas, background);
      verify(colors);
    }
  }
});

test("Glacier stays the default blue palette and Dark Ember keeps its ember accent", () => {
  assert.equal(DEFAULT_ACCENT, "blue");
  const glacierLight = themeColors("penguin", "blue", false, {});
  const glacierDark = themeColors("penguin", "blue", true, {});
  assert.deepEqual(
    [glacierLight.canvas, glacierDark.canvas, glacierLight.well, glacierDark.well, glacierLight.project, glacierDark.project],
    ["#ffffff", "#171d29", "#f4f6fa", "#121825", "#e5ebf6", "#1c2942"],
  );
  assert.equal(glacierLight.accent, "#284bca");
  assert.equal(glacierDark.accent, "#98b6ff");
  assert.equal(themeColors("penguin", "orange", false, {}).accent, "#8a4708");
  assert.equal(themeColors("penguin", "orange", true, {}).accent, "#ee8a4f");
  assert.equal(themeColors("penguin", DEFAULT_ACCENT, false, {}).accent, glacierLight.accent);
  assert.equal(themeColors("penguin", DEFAULT_ACCENT, true, {}).accent, glacierDark.accent);
});
