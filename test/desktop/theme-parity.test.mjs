import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  DEFAULT_ACCENT,
  THEME_ROLES,
  ThemeError,
  contrastRatio,
  parseTheme,
  themeColors,
} from "../../src/desktop/theme.ts";

const cssSource = (await readFile(new URL("../../src/desktop/styles/tokens.css", import.meta.url), "utf8"))
  .replace(/\/\*[\s\S]*?\*\//g, "");

const ACCENTS = ["green", "blue", "purple", "orange", "lime", "coral", "rose"];
const MODES = [false, true];
const modeName = (dark) => (dark ? "dark" : "light");

function splitTop(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

function parseRules(css) {
  const rules = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = pattern.exec(css))) {
    const selectorText = match[1].trim();
    if (selectorText.startsWith("@")) continue;
    const declarations = {};
    for (const declaration of match[2].split(";")) {
      const colon = declaration.indexOf(":");
      if (colon < 0) continue;
      const property = declaration.slice(0, colon).trim();
      const value = declaration.slice(colon + 1).trim();
      if (property.startsWith("--")) declarations[property] = value;
    }
    if (Object.keys(declarations).length) {
      rules.push({ selectors: splitTop(selectorText), declarations });
    }
  }
  return rules;
}

const rules = parseRules(cssSource);

function variablesFor(accent) {
  const variables = {};
  for (const rule of rules) {
    const root = rule.selectors.includes(":root");
    const attribute = accent !== null && rule.selectors.some(
      (selector) => selector === `[data-accent="${accent}"]` || selector === "[data-accent]",
    );
    if (root || attribute) Object.assign(variables, rule.declarations);
  }
  return variables;
}

const hexToChannels = (hex) => [1, 3, 5].map((position) => parseInt(hex.slice(position, position + 2), 16) / 255);
const channelsToHex = (channels) => "#" + channels.map((value) => Math.round(value * 255).toString(16).padStart(2, "0")).join("");

function mix(from, to, amount) {
  const a = hexToChannels(from);
  const b = hexToChannels(to);
  return channelsToHex(a.map((value, index) => value + (b[index] - value) * amount));
}

function resolveColor(value, variables, dark, depth = 0) {
  if (depth > 20) throw new Error(`token nesting too deep at ${value}`);
  const trimmed = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  if (trimmed.startsWith("var(") && trimmed.endsWith(")")) {
    const name = trimmed.slice(4, -1).trim();
    if (!(name in variables)) throw new Error(`missing custom property ${name}`);
    return resolveColor(variables[name], variables, dark, depth + 1);
  }
  if (trimmed.startsWith("light-dark(") && trimmed.endsWith(")")) {
    const [light, darkValue] = splitTop(trimmed.slice(11, -1));
    return resolveColor(dark ? darkValue : light, variables, dark, depth + 1);
  }
  if (trimmed.startsWith("color-mix(") && trimmed.endsWith(")")) {
    const parts = splitTop(trimmed.slice(10, -1));
    if (parts[0] !== "in srgb" || parts.length !== 3) throw new Error(`unsupported color mix ${trimmed}`);
    const stop = (part) => {
      const match = /^(.*?)\s+(\d+(?:\.\d+)?)%$/.exec(part);
      if (match) return { color: resolveColor(match[1], variables, dark, depth + 1), percent: Number(match[2]) };
      return { color: resolveColor(part, variables, dark, depth + 1), percent: undefined };
    };
    const first = stop(parts[1]);
    const second = stop(parts[2]);
    let firstPercent = first.percent;
    let secondPercent = second.percent;
    if (firstPercent === undefined && secondPercent === undefined) {
      firstPercent = 50;
      secondPercent = 50;
    } else if (firstPercent === undefined) {
      firstPercent = 100 - secondPercent;
    } else if (secondPercent === undefined) {
      secondPercent = 100 - firstPercent;
    }
    if (Math.abs(firstPercent + secondPercent - 100) > 0.001) throw new Error(`color mix must total 100%: ${trimmed}`);
    return mix(second.color, first.color, firstPercent / 100);
  }
  throw new Error(`unsupported color value ${trimmed}`);
}

function resolvedVariables(accent, dark) {
  const variables = variablesFor(accent);
  const resolved = {};
  for (const name of Object.keys(variables)) {
    if (/^#[0-9a-f]{6}$/i.test(variables[name].trim())
      || /^(?:var|light-dark|color-mix)\(/.test(variables[name].trim())) {
      try {
        resolved[name] = resolveColor(variables[name], variables, dark);
      } catch {
        // Non-color time/type variables are resolved separately by the browser.
      }
    }
  }
  return resolved;
}

// Every semantic color token that mirrors themeColors(), including the legacy bridge names.
const TOKENS = {
  "--canvas": "canvas",
  "--sidebar": "sidebar",
  "--surface": "surface",
  "--raised": "raised",
  "--overlay": "overlay",
  "--well": "well",
  "--project": "project",
  "--window-bg": "window-bg",
  "--border": "border",
  "--border-strong": "border-strong",
  "--border-control": "border-control",
  "--text": "text",
  "--text-muted": "text-muted",
  "--text-faint": "text-faint",
  "--accent": "accent",
  "--accent-ink": "accent-ink",
  "--accent-hover": "accent-hover",
  "--accent-surface": "accent-surface",
  "--selection-bg": "selection-bg",
  "--success": "success",
  "--warning": "warning",
  "--danger": "danger",
  "--info": "info",
  "--syntax-keyword": "syntax-keyword",
  "--syntax-string": "syntax-string",
  "--syntax-number": "syntax-number",
  "--syntax-function": "syntax-function",
  "--syntax-comment": "syntax-comment",
  "--syntax-identifier": "syntax-identifier",
  "--diff-add-bg": "diff-add-bg",
  "--diff-add-word": "diff-add-word",
  "--diff-del-bg": "diff-del-bg",
  "--diff-del-word": "diff-del-word",
  "--stroke": "stroke",
  "--control-stroke": "control-stroke",
  "--muted": "muted",
  "--ink": "ink",
  "--action-hover": "action-hover",
  "--bad": "bad",
  "--warn": "warn",
  "--added": "added",
  "--keyword": "keyword",
  "--identifier": "identifier",
  // Bridge aliases in tokens.css that share a theme role.
  "--ok": "success",
  "--neutral": "text-muted",
  "--removed": "bad",
  "--diff-add-text": "added",
  "--diff-del-text": "bad",
};

const EXPECTED_ACCENTS = {
  green: { light: "#006454", dark: "#65e2c6" },
  blue: { light: "#284bca", dark: "#98b6ff" },
  purple: { light: "#6837b4", dark: "#c5adff" },
  orange: { light: "#8a4708", dark: "#ee8a4f" },
  lime: { light: "#45610d", dark: "#b9e878" },
  coral: { light: "#a33127", dark: "#ffab91" },
  rose: { light: "#a32559", dark: "#ffa1bd" },
};

test("every semantic token in tokens.css matches themeColors for all accents and appearances", () => {
  const roleSet = new Set(Object.values(TOKENS));
  const failures = [];
  for (const accent of ACCENTS) {
    for (const dark of MODES) {
      const colors = themeColors("penguin", accent, dark, {});
      const themeRoles = Object.keys(colors).filter((role) => role !== "scheme").sort();
      assert.deepEqual([...roleSet].sort(), themeRoles, `token map must cover every themeColors role (${accent} ${modeName(dark)})`);
      assert.equal(colors.scheme, modeName(dark));

      const variables = variablesFor(accent);
      for (const [token, role] of Object.entries(TOKENS)) {
        if (!(token in variables)) {
          failures.push(`${accent}/${modeName(dark)} ${token}: missing from tokens.css`);
          continue;
        }
        let cssColor;
        try {
          cssColor = resolveColor(variables[token], variables, dark);
        } catch (error) {
          failures.push(`${accent}/${modeName(dark)} ${token}: ${error.message} (raw ${variables[token]})`);
          continue;
        }
        if (cssColor !== colors[role]) {
          failures.push(`${accent}/${modeName(dark)} ${token}: css ${cssColor} !== themeColors.${role} ${colors[role]} (raw ${variables[token]})`);
        }
      }
    }
  }
  assert.deepEqual(failures, []);
});

test(":root and Glacier resolve to the documented defaults and Dark Ember keeps its ember accent", () => {
  assert.equal(DEFAULT_ACCENT, "blue");
  const rootVariables = variablesFor(null);
  assert.equal(resolveColor(rootVariables["--accent"], rootVariables, false), "#284bca");
  assert.equal(resolveColor(rootVariables["--accent"], rootVariables, true), "#98b6ff");

  for (const accent of ACCENTS) {
    for (const dark of MODES) {
      const resolved = resolvedVariables(accent, dark);
      assert.equal(resolved["--accent"], EXPECTED_ACCENTS[accent][modeName(dark)], `${accent}/${modeName(dark)} --accent`);
      assert.equal(themeColors("penguin", accent, dark, {}).accent, EXPECTED_ACCENTS[accent][modeName(dark)], `${accent}/${modeName(dark)} themeColors.accent`);
    }
  }

  const blueLight = resolvedVariables("blue", false);
  const rootLight = resolvedVariables(null, false);
  const blueDark = resolvedVariables("blue", true);
  const rootDark = resolvedVariables(null, true);
  for (const token of Object.keys(TOKENS)) {
    if (token === "--ink") {
      // --ink is only bridged by [data-accent], which the app root always sets; it maps to --accent-ink.
      assert.equal(rootLight[token], undefined);
      continue;
    }
    assert.equal(rootLight[token], blueLight[token], `light ${token} without data-accent must resolve like Glacier`);
    assert.equal(rootDark[token], blueDark[token], `dark ${token} without data-accent must resolve like Glacier`);
  }

  const glacierLight = resolvedVariables("blue", false);
  const glacierDark = resolvedVariables("blue", true);
  assert.deepEqual(
    {
      canvas: [glacierLight["--canvas"], glacierDark["--canvas"]],
      well: [glacierLight["--well"], glacierDark["--well"]],
      project: [glacierLight["--project"], glacierDark["--project"]],
      windowBg: [glacierLight["--window-bg"], glacierDark["--window-bg"]],
      diffAddBg: [glacierLight["--diff-add-bg"], glacierDark["--diff-add-bg"]],
      diffDelBg: [glacierLight["--diff-del-bg"], glacierDark["--diff-del-bg"]],
      syntaxKeyword: [glacierLight["--syntax-keyword"], glacierDark["--syntax-keyword"]],
    },
    {
      canvas: ["#ffffff", "#171d29"],
      well: ["#f4f6fa", "#121825"],
      project: ["#e5ebf6", "#1c2942"],
      windowBg: ["#ffffff", "#171d29"],
      diffAddBg: ["#e4f6ef", "#173932"],
      diffDelBg: ["#fce8ed", "#422635"],
      syntaxKeyword: ["#7138a2", "#d5a5ff"],
    },
  );

  const emberLight = themeColors("penguin", "orange", false, {});
  const emberDark = themeColors("penguin", "orange", true, {});
  assert.equal(emberLight.accent, "#8a4708");
  assert.equal(emberDark.accent, "#ee8a4f");
  assert.equal(glacierLight["--accent"], themeColors("penguin", "blue", false, {}).accent);
  assert.equal(glacierDark["--accent"], themeColors("penguin", "blue", true, {}).accent);
});

test("WCAG AA contrast holds for CSS tokens across layers, with 3:1 for controls", () => {
  const layers = ["canvas", "sidebar", "surface", "raised", "overlay", "well", "accent-surface"];
  const textRoles = [
    "text", "text-muted", "accent", "warning", "danger", "success",
    "syntax-keyword", "syntax-identifier", "accent-hover",
  ];
  const failures = [];
  for (const accent of ACCENTS) {
    for (const dark of MODES) {
      const variables = resolvedVariables(accent, dark);
      const label = `${accent}/${modeName(dark)}`;
      for (const layer of layers) {
        const background = variables[`--${layer}`];
        for (const role of textRoles) {
          const ratio = contrastRatio(variables[`--${role}`], background);
          if (!(ratio >= 4.5)) {
            failures.push(`${label} --${role} on --${layer}: ${ratio.toFixed(3)}:1 < 4.5:1 (${variables[`--${role}`]} on ${background})`);
          }
        }
        const controlRatio = contrastRatio(variables["--border-control"], background);
        if (!(controlRatio >= 3)) {
          failures.push(`${label} --border-control on --${layer}: ${controlRatio.toFixed(3)}:1 < 3:1 (${variables["--border-control"]} on ${background})`);
        }
      }
      for (const background of ["accent", "accent-hover"]) {
        const ratio = contrastRatio(variables["--accent-ink"], variables[`--${background}`]);
        if (!(ratio >= 4.5)) {
          failures.push(`${label} --accent-ink on --${background}: ${ratio.toFixed(3)}:1 < 4.5:1 (${variables["--accent-ink"]} on ${variables[`--${background}`]})`);
        }
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("the signature patch tokens are constants outside accent selectors and theme roles", () => {
  for (const role of THEME_ROLES) assert.equal(role.includes("patch"), false, `THEME_ROLES must not expose ${role}`);
  for (const accent of ACCENTS) {
    for (const dark of MODES) {
      const colors = themeColors("penguin", accent, dark, {});
      for (const role of Object.keys(colors)) assert.equal(role.includes("patch"), false, `${accent}/${modeName(dark)} exposes ${role}`);
    }
  }

  const patchDeclarations = [];
  for (const rule of rules) {
    for (const property of Object.keys(rule.declarations)) {
      if (property === "--patch" || property.startsWith("--patch-")) {
        patchDeclarations.push({ selectors: rule.selectors, property });
        for (const selector of rule.selectors) {
          assert.equal(selector.includes("[data-accent"), false, `${property} must not be declared under ${selector}`);
        }
      }
    }
  }
  assert.deepEqual(
    patchDeclarations.map(({ property }) => property).sort(),
    ["--patch", "--patch-ink", "--patch-soft", "--patch-text"],
  );

  const expected = {
    "--patch": { light: "#ffa641", dark: "#ffb258" },
    "--patch-soft": { light: "#fff2e1", dark: "#392b20" },
    "--patch-ink": { light: "#301b07", dark: "#301b07" },
    "--patch-text": { light: "#813c06", dark: "#ffcc91" },
  };
  for (const dark of MODES) {
    const root = resolvedVariables(null, dark);
    const blue = resolvedVariables("blue", dark);
    for (const [token, values] of Object.entries(expected)) {
      assert.equal(root[token], values[modeName(dark)], `:root ${token} ${modeName(dark)}`);
      assert.equal(blue[token], values[modeName(dark)], `Glacier ${token} ${modeName(dark)}`);
      for (const accent of ACCENTS) {
        const resolved = resolvedVariables(accent, dark);
        assert.equal(resolved[token], values[modeName(dark)], `${accent}/${modeName(dark)} ${token} must ignore accent`);
      }
    }
  }
});

test("parseTheme rejects any attempt to override patch tokens", () => {
  const valid = {
    id: "valid",
    name: "Valid",
    appearance: "light",
    seeds: { background: "#ffffff", surface: "#f4f4f4", accent: "#284bca", text: "#151f33" },
  };
  const parsed = parseTheme(valid);
  assert.equal(parsed.id, "valid");
  assert.equal(parsed.overrides, undefined);

  for (const name of ["patch", "patch-soft", "patch-ink", "patch-text", "--patch", "--patch-soft", "--patch-ink", "--patch-text"]) {
    assert.throws(
      () => parseTheme({ ...valid, overrides: { [name]: "#ff0000" } }),
      (error) => {
        assert.ok(error instanceof ThemeError, `expected ThemeError for overrides.${name}`);
        assert.equal(error.field, `overrides.${name}`);
        assert.match(error.message, /Unknown theme field/);
        return true;
      },
    );
  }
  assert.equal(THEME_ROLES.includes("patch"), false);
});
