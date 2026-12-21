import assert from "node:assert/strict";
import { test } from "node:test";

import { convertThemeInput, parseCssColor, THEME_INPUT_BYTES, ThemeInputTooLargeError } from "../../src/desktop/theme-convert.ts";
import { parseTheme, THEME_LIMITS } from "../../src/desktop/theme.ts";

test("minimal T3 themes map seeds, derive ids and accept top-level canvas/accent seeds", () => {
  const result = convertThemeInput({
    version: 1, name: "Rosewood", appearance: "dark",
    colors: { canvas: "#12121a", surface: "#1c1c28", text: "#f5f5fa", accent: "#ff79c6" },
  });
  assert.equal(result.format, "t3");
  assert.deepEqual(result.notes, []);
  assert.equal(result.themes.length, 1);
  assert.deepEqual(result.themes[0], {
    id: "rosewood", name: "Rosewood", appearance: "dark",
    seeds: { background: "#12121a", surface: "#1c1c28", text: "#f5f5fa", accent: "#ff79c6" },
  });

  // The published minimal format uses top-level canvas/accent seeds and no colors object.
  const minimal = convertThemeInput({ version: 1, name: "Light", appearance: "light", canvas: "#ffffff", accent: "#0055aa" });
  assert.deepEqual(minimal.themes, [{
    id: "light-theme", name: "Light", appearance: "light",
    seeds: { background: "#ffffff", surface: "#ffffff", accent: "#0055aa" },
  }]);
  assert.deepEqual(minimal.notes, []);

  // JSON text is accepted as well as an object; ids are safe slugs, truncated to the id limit.
  const parsed = convertThemeInput(JSON.stringify({ version: 1, name: "Rose & Thorn 2!", appearance: "light",
    colors: { canvas: "#fafafa", accent: "#0b6a8a" } }));
  assert.equal(parsed.themes[0].id, "rose-thorn-2");
  const long = convertThemeInput({ version: 1, name: "A".repeat(60), appearance: "light",
    colors: { canvas: "#fafafa", accent: "#0b6a8a" } });
  assert.equal(long.themes[0].id.length, 60);
  assert.ok(long.themes[0].id.length <= THEME_LIMITS.idChars);

  // Invalid or reserved T3 ids fall back to the name.
  const reserved = convertThemeInput({ version: 1, id: "system", name: "My Theme", appearance: "dark",
    colors: { canvas: "#101018", accent: "#ff79c6" } });
  assert.equal(reserved.themes[0].id, "my-theme");
});

test("every supported CSS color syntax becomes six-digit hex with alpha flattened over the background", () => {
  const result = convertThemeInput({
    version: 1, name: "Syntax", appearance: "dark",
    colors: {
      canvas: "#000000", surface: "#111111", text: "#ffffff", accent: "#ff0000",
      sidebar: "#abc",
      surfaceRaised: "#112233",
      surfaceOverlay: "#11223380",
      border: "rgb(255, 0, 128)",
      input: "rgba(255, 255, 255, 0.5)",
      textMuted: "hsl(120, 100%, 50%)",
      messageActionHover: "hsla(240, 100%, 50%, 0.5)",
      accentSurface: "oklch(1 0 0)",
      warningForeground: "oklab(1 0 0)",
      errorForeground: "oklch(0 0 0)",
      updateForeground: "rgb(100% 50% 0%)",
      chrome: "#000000",
    },
    syntax: { dark: {
      string: { color: "oklch(0.65 0.1 120)" },
      number: { color: "oklab(0.65 -0.05 0.08660254037844386)" },
      keyword: { color: "#ff000080" },
    } },
  });
  assert.deepEqual(result.notes, []);
  const theme = result.themes[0];
  assert.deepEqual(theme.seeds, { background: "#000000", surface: "#111111", text: "#ffffff", accent: "#ff0000" });
  assert.deepEqual(theme.overrides, {
    sidebar: "#aabbcc",
    raised: "#112233",
    overlay: "#09111a",
    border: "#ff0080",
    "border-control": "#808080",
    "text-muted": "#00ff00",
    "accent-surface": "#ffffff",
    "accent-hover": "#000080",
    warning: "#ffffff",
    danger: "#000000",
    info: "#ff8000",
    "syntax-keyword": "#800000",
    "syntax-string": theme.overrides["syntax-string"],
    "syntax-number": theme.overrides["syntax-number"],
  });
  // oklch in polar form and the equivalent oklab pair produce the same hex; chrome equals canvas so it is skipped.
  assert.equal(theme.overrides["syntax-string"], theme.overrides["syntax-number"]);
  assert.equal(theme.overrides["window-bg"], undefined);

  assert.deepEqual(parseCssColor("#abcd"), { r: 170, g: 187, b: 204, a: 221 / 255 });
  assert.deepEqual(parseCssColor("hsl(0.5turn 100% 50%)"), { r: 0, g: 255, b: 255, a: 1 });
  assert.deepEqual(parseCssColor("rgba(255, 0, 0, 50%)"), { r: 255, g: 0, b: 0, a: 0.5 });
  const white = parseCssColor("oklch(100% 0 0)");
  assert.ok(white && white.a === 1 && [white.r, white.g, white.b].every((value) => Math.abs(value - 255) < 1e-6));
  const black = parseCssColor("oklab(0% 0 0)");
  assert.ok(black && black.a === 1 && [black.r, black.g, black.b].every((value) => Math.abs(value) < 1e-6));
});

test("invalid and unsupported colors are dropped with notes instead of being evaluated", () => {
  for (const bad of ["var(--sidebar)", "rebeccapurple", "url(https://example.invalid/x)", "rgb(1, 2)", "rgb(var(--x))", "gold", "color-mix(in srgb, red, blue)"]) {
    assert.equal(parseCssColor(bad), null, bad);
  }
  const result = convertThemeInput({
    version: 1, name: "Bad Colors", appearance: "dark",
    colors: {
      canvas: "#101018", accent: "#ff79c6",
      sidebar: "var(--sidebar)", border: "rebeccapurple", input: "url(https://example.invalid/x)",
      surfaceRaised: "rgb(1, 2)",
    },
  });
  assert.equal(result.themes.length, 1);
  assert.equal(result.themes[0].overrides, undefined);
  for (const path of ["colors.sidebar", "colors.border", "colors.input", "colors.surfaceRaised"]) {
    assert.ok(result.notes.some((note) => note.includes(path)), path);
  }
  assert.ok(result.notes.every((note) => !note.includes("url(") && !note.includes("var(")), "raw CSS is not echoed");

  // Required seeds cannot be dropped silently.
  assert.throws(() => convertThemeInput({ version: 1, name: "No Canvas", appearance: "dark",
    colors: { canvas: "var(--canvas)", accent: "#ff79c6" } }), /colors\.canvas/);
  assert.throws(() => convertThemeInput({ version: 1, name: "No Accent", appearance: "dark",
    colors: { canvas: "#101018", accent: "red" } }), /colors\.accent/);
});

test("full T3 themes map overrides and syntax, drop CSS and metadata, and split variants into two themes", () => {
  const input = {
    version: 1, name: "Rosewood", appearance: "dark",
    colors: {
      canvas: "#101018", surface: "#1a1a28", text: "#f2f2fa", accent: "#ff79c6",
      sidebar: "#0c0c14", surfaceRaised: "#222236", surfaceOverlay: "#2c2c44",
      chrome: "#080810", border: "#33334d", input: "#55557a", textMuted: "#a0a0bc",
      accentForeground: "#220011", accentSurface: "#3a1a33", messageActionHover: "#ff99d4",
      warningForeground: "#ffd479", errorForeground: "#ff6b6b", updateForeground: "#74c7ec",
      terminalBackground: "#000000",
    },
    syntax: {
      dark: {
        keyword: { color: "#ff79c6", font_style: "italic", font_weight: 700 },
        string: { color: "#f1fa8c" }, number: { color: "#bd93f9" }, function: { color: "#50fa7b" },
        comment: { color: "#6272a4" }, foreground: { color: "#f8f8f2" },
      },
      light: { keyword: { color: "#aa0066" } },
    },
    variants: {
      light: {
        canvas: "#fffafd", surface: "#ffffff", text: "#22121c", accent: "#b00055",
        border: "#ddc8d4", sidebar: "#f5e9f0", terminalForeground: "#000000",
      },
    },
    css: "body { background: url(https://evil.example) }",
    collection: { id: "rosewood", label: "Rosewood" },
    managed: true,
    author: "Someone",
  };
  const result = convertThemeInput(input);
  assert.equal(result.format, "t3");
  assert.equal(result.themes.length, 2);
  const [dark, light] = result.themes;
  assert.equal(dark.id, "rosewood");
  assert.equal(dark.appearance, "dark");
  assert.deepEqual(dark.seeds, { background: "#101018", surface: "#1a1a28", text: "#f2f2fa", accent: "#ff79c6" });
  assert.deepEqual(dark.overrides, {
    sidebar: "#0c0c14", raised: "#222236", overlay: "#2c2c44", "window-bg": "#080810",
    border: "#33334d", "border-control": "#55557a", "text-muted": "#a0a0bc",
    "accent-ink": "#220011", "accent-surface": "#3a1a33", "accent-hover": "#ff99d4",
    warning: "#ffd479", danger: "#ff6b6b", info: "#74c7ec",
    "syntax-keyword": "#ff79c6", "syntax-string": "#f1fa8c", "syntax-number": "#bd93f9",
    "syntax-function": "#50fa7b", "syntax-comment": "#6272a4", "syntax-identifier": "#f8f8f2",
  });
  assert.equal(light.id, "rosewood-light");
  assert.equal(light.name, "Rosewood Light");
  assert.equal(light.appearance, "light");
  assert.deepEqual(light.seeds, {
    background: "#fffafd", surface: "#ffffff", text: "#22121c", accent: "#b00055",
  });
  assert.deepEqual(light.overrides, { sidebar: "#f5e9f0", border: "#ddc8d4", "syntax-keyword": "#aa0066" });

  assert.ok(result.notes.includes("Custom CSS is not imported: Penguin themes are data only."));
  assert.ok(result.notes.includes("Collection metadata is not imported."));
  assert.ok(result.notes.includes("Managed metadata is not imported."));
  assert.deepEqual([dark.author, light.author], ["Someone", "Someone"], "a T3 author is kept");
  assert.ok(!result.notes.some((note) => note.includes('"author"')));
  assert.ok(result.notes.includes("Syntax font styles and weights are not imported."));
  assert.ok(result.notes.some((note) => note.includes("light variant") && note.includes("rosewood-light")));
  assert.ok(!JSON.stringify(result).includes("evil.example"));
  assert.ok(!JSON.stringify(result).includes("terminalBackground"));
  for (const theme of result.themes) {
    assert.deepEqual(parseTheme(JSON.parse(JSON.stringify(theme))), theme);
    assert.ok(Buffer.byteLength(JSON.stringify(theme)) <= THEME_LIMITS.bytes);
  }
});

test("weak text and accent ink are omitted with notes so the result always validates", () => {
  const result = convertThemeInput({
    version: 1, name: "Weak", appearance: "dark",
    colors: { canvas: "#101018", accent: "#f0e0ff", text: "#303040", accentForeground: "#ffffff" },
  });
  const [theme] = result.themes;
  assert.equal(theme.seeds.text, undefined);
  assert.equal(theme.overrides, undefined);
  assert.ok(result.notes.some((note) => note.includes("colors.text") && note.includes("4.5:1")));
  assert.ok(result.notes.some((note) => note.includes("colors.accentForeground") && note.includes("4.5:1")));
  assert.doesNotThrow(() => parseTheme(JSON.parse(JSON.stringify(theme))));

  // A background that does not suit the stated appearance still fails Penguin's own validation.
  assert.throws(() => convertThemeInput({ version: 1, name: "Mismatch", appearance: "dark",
    colors: { canvas: "#ffffff", accent: "#ff79c6" } }), /background does not suit a dark theme/);
});

test("syntax variable falls back to foreground and other-appearance syntax is noted when unused", () => {
  const result = convertThemeInput({
    version: 1, name: "Syntax Fallback", appearance: "light",
    colors: { canvas: "#ffffff", accent: "#0055aa" },
    syntax: {
      light: { variable: { font_style: "italic" }, foreground: { color: "#334455" } },
      dark: { keyword: { color: "#ff79c6" } },
    },
  });
  assert.equal(result.themes[0].overrides["syntax-identifier"], "#334455");
  assert.ok(result.notes.includes("Syntax font styles and weights are not imported."));
  assert.ok(result.notes.some((note) => note.includes("dark appearance") && note.includes("not imported")));
});

test("variant ids stay valid at the id limit and base-mode variants are ignored with a note", () => {
  const longId = "a".repeat(THEME_LIMITS.idChars);
  const result = convertThemeInput({
    version: 1, id: longId, name: "Long", appearance: "dark",
    colors: { canvas: "#101018", accent: "#ff79c6" },
    variants: {
      dark: { canvas: "#000000", accent: "#ff0000" },
      light: { canvas: "#ffffff", accent: "#0055aa" },
    },
  });
  assert.equal(result.themes.length, 2);
  assert.equal(result.themes[1].id.length, THEME_LIMITS.idChars);
  assert.ok(result.themes[1].id.endsWith("-light"));
  assert.ok(result.notes.some((note) => note.includes("dark variant repeats the base appearance")));
});

test("raw input over 256 KiB is rejected, while T3 CSS within the limit is dropped and sizes of Penguin input stay 16 KiB", () => {
  const huge = { version: 1, name: "Huge", appearance: "dark",
    colors: { canvas: "#101018", accent: "#ff79c6" }, css: "a".repeat(THEME_INPUT_BYTES) };
  assert.throws(() => convertThemeInput(JSON.stringify(huge)), (error) => {
    assert.ok(error instanceof ThemeInputTooLargeError);
    assert.equal(error.limit, THEME_INPUT_BYTES);
    assert.match(error.message, /256 KiB/);
    assert.match(error.message, /at most/);
    return true;
  });

  // 100,000 characters of CSS (T3's own limit) is within the 256 KiB raw input limit.
  const largeCss = { version: 1, name: "Large CSS", appearance: "dark",
    colors: { canvas: "#101018", accent: "#ff79c6" }, css: "x".repeat(100_000) };
  const converted = convertThemeInput(largeCss);
  assert.equal(converted.themes.length, 1);
  assert.ok(converted.notes.includes("Custom CSS is not imported: Penguin themes are data only."));
  assert.ok(Buffer.byteLength(JSON.stringify(converted.themes[0])) <= THEME_LIMITS.bytes);

  const penguin = { id: "native", name: "Native", appearance: "dark",
    seeds: { background: "#101018", surface: "#1a1a28", accent: "#ff79c6" } };
  assert.throws(() => convertThemeInput({ ...penguin, author: "A".repeat(THEME_LIMITS.bytes) }), (error) => {
    assert.ok(error instanceof ThemeInputTooLargeError);
    assert.equal(error.limit, THEME_LIMITS.bytes);
    return true;
  });
});

test("Penguin native input passes through parseTheme unchanged and keeps refusing unknown fields", () => {
  const native = {
    id: "native-theme", name: "Native Theme", appearance: "dark", author: "Someone",
    seeds: { background: "#101018", surface: "#1a1a28", text: "#f2f2fa", accent: "#ff79c6" },
    overrides: { sidebar: "#0c0c14", "accent-ink": "#220011" },
  };
  const expected = parseTheme(native);
  for (const input of [native, JSON.stringify(native), structuredClone(native)]) {
    const result = convertThemeInput(input);
    assert.equal(result.format, "penguin");
    assert.deepEqual(result.notes, []);
    assert.deepEqual(result.themes, [expected]);
  }
  assert.throws(() => convertThemeInput({ ...native, css: "body{}" }), /Unknown theme field "css"/);
  assert.throws(() => convertThemeInput("not json"), /not valid JSON/);
  assert.throws(() => convertThemeInput("{not json"), /not valid JSON/);
});

test("T3 version and appearance rules are enforced", () => {
  assert.throws(() => convertThemeInput({ version: 2, name: "V2", appearance: "dark", colors: { canvas: "#101018", accent: "#ff79c6" } }),
    /version must be 1/);
  assert.throws(() => convertThemeInput({ version: 1, appearance: "dark", colors: { canvas: "#101018", accent: "#ff79c6" } }),
    /need a name/);
  assert.throws(() => convertThemeInput({ version: 1, name: "No Mode", appearance: "blue", colors: { canvas: "#101018", accent: "#ff79c6" } }),
    /appearance must be light or dark/);
});
