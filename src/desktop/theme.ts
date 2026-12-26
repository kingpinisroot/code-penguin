export const PALETTE_ROLES = ["background", "surface", "text", "accent"] as const;
export type ThemePalette = Partial<Record<typeof PALETTE_ROLES[number], string>>;

export function normalizePalette(input: unknown): ThemePalette {
  // Preferences can outlive a release. Recover each recognized role independently.
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  return Object.fromEntries(PALETTE_ROLES.flatMap((role) => {
    const color = (input as ThemePalette)[role];
    return typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color) ? [[role, color.toLowerCase()]] : [];
  }));
}

/**
 * A theme file: one appearance, seed colors and optional semantic overrides.
 * This is the only theme schema; bundled, catalog and imported themes all use
 * it. Themes are data: there is no CSS field, and unknown fields are refused.
 */
export interface ThemeDefinition {
  id: string;
  name: string;
  appearance: "light" | "dark";
  author?: string;
  /** Same roles as the custom palette. `text` defaults to the appearance's neutral text. */
  seeds: { background: string; surface: string; accent: string; text?: string };
  overrides?: Partial<Record<ThemeRole, string>>;
}

/** Semantic roles a theme may set itself. Every other role is derived; component tokens are not accepted. */
export const THEME_ROLES = ["sidebar", "raised", "overlay", "window-bg", "border", "border-strong", "border-control",
  "text-muted", "text-faint", "accent-ink", "accent-hover", "accent-surface", "selection-bg",
  "success", "warning", "danger", "info", "syntax-keyword", "syntax-string", "syntax-number", "syntax-function",
  "syntax-comment", "syntax-identifier"] as const;
export type ThemeRole = typeof THEME_ROLES[number];

export const THEME_LIMITS = Object.freeze({
  idChars: 63, nameChars: 60, authorChars: 80,
  /** One theme as JSON, in an import and on disk. */
  bytes: 16 * 1024,
  /** Imported themes kept in PENGUIN_HOME/themes. */
  installed: 64,
});

/** Preference values that can never be theme IDs. */
const RESERVED_THEME_IDS = new Set(["auto", "system", "light", "dark"]);

/** A theme that does not match the schema; `field` is the path of the offending value. */
export class ThemeError extends Error {
  constructor(message: string, readonly field: string) { super(message); }
}

export function isThemeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(value) && !RESERVED_THEME_IDS.has(value);
}

function fields(value: unknown, allowed: readonly string[], path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ThemeError(`${path || "The theme"} must be a JSON object.`, path);
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    const name = unknown.slice(0, 64);
    throw new ThemeError(`Unknown theme field "${path ? `${path}.` : ""}${name}".`, path ? `${path}.${name}` : name);
  }
  return value as Record<string, unknown>;
}

function label(value: unknown, field: string, limit: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > limit || /[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(text)) {
    throw new ThemeError(`Theme ${field} must be 1 to ${limit} printable characters.`, field);
  }
  return text;
}

function colorMap(input: Record<string, unknown>, roles: readonly string[], path: string): Record<string, string> {
  const colors: Record<string, string> = {};
  for (const role of roles) {
    if (!Object.hasOwn(input, role)) continue;
    const color = input[role];
    if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) {
      throw new ThemeError(`Theme color "${path}.${role}" must be a six-digit HEX color.`, `${path}.${role}`);
    }
    colors[role] = color.toLowerCase();
  }
  return colors;
}

/**
 * Validate a theme and return its normalized form (known fields only, lower
 * case colors, stable key order). Text on the background and ink on the accent
 * must reach WCAG AA as written; weaker pairs are repaired by `themeColors`
 * and reported by `auditTheme`.
 */
export function parseTheme(input: unknown): ThemeDefinition {
  const theme = fields(input, ["id", "name", "appearance", "author", "seeds", "overrides"], "");
  if (!isThemeId(theme.id)) {
    throw new ThemeError("Theme id must be 1 to 63 lowercase letters, digits or hyphens, and not auto, system, light or dark.", "id");
  }
  if (theme.appearance !== "light" && theme.appearance !== "dark") throw new ThemeError("Theme appearance must be light or dark.", "appearance");
  const seeds = colorMap(fields(theme.seeds, PALETTE_ROLES, "seeds"), PALETTE_ROLES, "seeds") as ThemeDefinition["seeds"];
  for (const role of ["background", "surface", "accent"] as const) {
    if (!seeds[role]) throw new ThemeError(`Theme color "seeds.${role}" is required.`, `seeds.${role}`);
  }
  const overrides = theme.overrides === undefined ? {} : colorMap(fields(theme.overrides, THEME_ROLES, "overrides"), THEME_ROLES, "overrides");
  // The resolver picks light or dark text from the background, so the two must agree.
  if ((accentInk(seeds.background) === "#ffffff") !== (theme.appearance === "dark")) {
    throw new ThemeError(`The background does not suit a ${theme.appearance} theme.`, "seeds.background");
  }
  if (seeds.text && contrastRatio(seeds.text, seeds.background) < 4.5) {
    throw new ThemeError("Theme text needs a contrast of at least 4.5:1 on the background.", "seeds.text");
  }
  if (overrides["accent-ink"] && contrastRatio(overrides["accent-ink"], seeds.accent) < 4.5) {
    throw new ThemeError("Theme accent ink needs a contrast of at least 4.5:1 on the accent.", "overrides.accent-ink");
  }
  return {
    id: theme.id, name: label(theme.name, "name", THEME_LIMITS.nameChars), appearance: theme.appearance,
    ...(theme.author === undefined ? {} : { author: label(theme.author, "author", THEME_LIMITS.authorChars) }),
    seeds, ...(Object.keys(overrides).length ? { overrides } : {}),
  };
}

function channels(hex: string): number[] {
  return [1, 3, 5].map((position) => parseInt(hex.slice(position, position + 2), 16) / 255);
}

export function hexToHsb(hex: string) {
  const [red, green, blue] = channels(hex);
  const maximum = Math.max(red, green, blue);
  const range = maximum - Math.min(red, green, blue);
  const hue = range === 0 ? 0 : maximum === red ? (green - blue) / range
    : maximum === green ? 2 + (blue - red) / range : 4 + (red - green) / range;
  return [Math.round((hue * 60 + 360) % 360) % 360, Math.round(maximum ? range / maximum * 100 : 0), Math.round(maximum * 100)];
}

export function hsbToHex(hue: number, saturation: number, brightness: number) {
  const value = brightness / 100;
  return "#" + [5, 3, 1].map((offset) => {
    const sector = (offset + hue / 60) % 6;
    const channel = value * (1 - saturation / 100 * Math.max(0, Math.min(sector, 4 - sector, 1)));
    return Math.round(channel * 255).toString(16).padStart(2, "0");
  }).join("");
}

function luminance(hex: string) {
  const [red, green, blue] = channels(hex).map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

export function contrastRatio(a: string, b: string) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

export function accentInk(hex: string) {
  return contrastRatio(hex, "#000000") >= contrastRatio(hex, "#ffffff") ? "#000000" : "#ffffff";
}

function mix(from: string, to: string, amount: number) {
  const target = channels(to);
  return "#" + channels(from).map((value, i) =>
    Math.round(255 * (value + (target[i] - value) * amount)).toString(16).padStart(2, "0")).join("");
}

// Keep the requested hue as far as the weakest pairing permits. The endpoint
// always passes because every surface is constrained to the same ink family.
function towards(color: string, endpoint: string, passes: (hex: string) => boolean) {
  if (passes(color)) return color;
  for (let step = 1; step < 100; step++) {
    const candidate = mix(color, endpoint, step / 100);
    if (passes(candidate)) return candidate;
  }
  return endpoint;
}

const surfaces = {
  // Canvas, sidebar, panel, hover, divider. Each pair is light then dark.
  penguin: [["#ffffff", "#f3f5f9", "#ffffff", "#ebeef5", "#dce1ea"], ["#171d29", "#101622", "#1c2332", "#232c3f", "#2d384f"]],
  slate: [["#f6f7fb", "#eceef6", "#ffffff", "#e6e8f4", "#d6d9e8"], ["#171820", "#11121a", "#21232e", "#303343", "#393d50"]],
  ocean: [["#f3fafc", "#e6f3f6", "#fcffff", "#dceff3", "#c8dfe6"], ["#091a20", "#061319", "#10262e", "#193740", "#28434d"]],
  grove: [["#f3f8f2", "#e7f0e5", "#fcfffa", "#deebdd", "#cfdecc"], ["#101a14", "#0b140e", "#19261d", "#28372a", "#35513d"]],
  clay: [["#fff5f0", "#f8e9df", "#fffdfb", "#f7e5df", "#e4d1cb"], ["#211819", "#180f11", "#2c2021", "#3b2b2c", "#50383a"]],
  sand: [["#faf7f1", "#f2ede4", "#fffefa", "#eee7da", "#ded6c9"], ["#1c1916", "#141310", "#27231f", "#36312b", "#443e36"]],
};
/** The accent of a profile that has not chosen one. `data-accent` in index.html and tokens.css start with the same. */
export const DEFAULT_ACCENT = "blue" as const;

// Persisted preference keys stay stable. Light ink is white for all presets.
const accents = {
  green:  { light: "#006454", dark: "#65e2c6", darkInk: "#101622" }, // Aurora
  blue:   { light: "#284bca", dark: "#98b6ff", darkInk: "#101622" }, // Glacier
  purple: { light: "#6837b4", dark: "#c5adff", darkInk: "#101622" }, // Twilight
  orange: { light: "#8a4708", dark: "#ee8a4f", darkInk: "#101622" }, // Ember
  lime:   { light: "#45610d", dark: "#b9e878", darkInk: "#101622" },
  coral:  { light: "#a33127", dark: "#ffab91", darkInk: "#101622" },
  rose:   { light: "#a32559", dark: "#ffa1bd", darkInk: "#101622" },
};

/** Theme overrides that only make sense with the theme's own color for a palette role. */
const DEPENDENT_ROLES: Record<keyof ThemePalette, readonly ThemeRole[]> = {
  background: ["sidebar", "window-bg"],
  surface: ["raised", "overlay", "border", "border-strong", "accent-surface", "selection-bg"],
  text: ["syntax-identifier"],
  accent: ["accent-ink", "accent-hover", "accent-surface", "selection-bg"],
};

/**
 * Resolve every semantic color. Precedence, strongest first:
 * 1. `custom`: the user's own palette roles;
 * 2. `applied`: the applied theme's seeds and overrides. It also decides light or dark,
 *    and is ignored when a custom background belongs to the opposite mode;
 * 3. the `systemColor` and `accent` presets in the `dark` or light mode.
 * Contrast repair applies last, whatever the source.
 *
 * The four `--patch*` tokens of tokens.css (the signal color of the signature) are not here on purpose:
 * no theme or palette may change them, so they are neither a theme role nor part of this result.
 */
export function themeColors(systemColor: keyof typeof surfaces, accent: keyof typeof accents, dark: boolean, custom: ThemePalette,
  applied?: ThemeDefinition | null) {
  // Surfaces and text of a dark theme are no use on a custom light background, and the reverse.
  const theme = applied && custom.background && (accentInk(custom.background) === "#ffffff") !== (applied.appearance === "dark")
    ? undefined : applied;
  const ramp = surfaces[systemColor] ?? surfaces.penguin;
  const palette: ThemePalette = { ...theme?.seeds, ...custom };
  const set: ThemeDefinition["overrides"] = { ...theme?.overrides };
  for (const role of PALETTE_ROLES) if (custom[role]) for (const dependent of DEPENDENT_ROLES[role]) delete set[dependent];
  const canvas = palette.background ?? ramp[Number(dark)][0];
  const ink = accentInk(canvas);
  const mode = Number(ink === "#ffffff");
  const [, rail, panel, hover, border] = ramp[mode];
  const surface = (color: string) => towards(color, canvas, hex => contrastRatio(hex, ink) >= 4.5);
  const base = surface(palette.surface ?? panel);
  const raised = surface(set.raised ?? (palette.surface ? mix(base, ink, .06) : hover));
  const sidebar = surface(set.sidebar ?? (palette.background ? mix(canvas, "#000000", mode ? .22 : .04) : rail));
  const standard = ramp === surfaces.penguin && !palette.background && !palette.surface;
  const overlay = surface(set.overlay ?? (standard && mode ? "#252f44" : base));
  const windowBackground = surface(set["window-bg"] ??
    (ramp === surfaces.penguin && !palette.background ? (mode ? "#171d29" : "#ffffff") : canvas));
  const scheme = mode ? "dark" : "light";
  const preset = accents[accent] ?? accents[DEFAULT_ACCENT];
  const seed = palette.accent ?? preset[scheme];
  // The default colors are exact design values; every other combination is derived.
  const glacier = standard && preset === accents.blue && !palette.accent;
  const selected = surface(set["accent-surface"] ?? (glacier ? (mode ? "#253658" : "#e9efff") : mix(base, seed, .12)));
  const well = surface(standard ? (mode ? "#121825" : "#f4f6fa") : mix(canvas, "#000000", mode ? .18 : .03));
  const layers = [canvas, sidebar, base, raised, overlay, well, selected, ...(set["window-bg"] ? [windowBackground] : [])];
  const readable = (color: string, ratio = 4.5) => towards(color, ink,
    hex => layers.every(layer => contrastRatio(hex, layer) >= ratio));
  const action = readable(seed);
  const hoverAction = readable(set["accent-hover"] ?? mix(action, ink, .12));
  const presetInk = set["accent-ink"] ?? (mode ? preset.darkInk : "#ffffff");
  const actionInk = (set["accent-ink"] || !palette.accent) && contrastRatio(presetInk, action) >= 4.5 &&
    contrastRatio(presetInk, hoverAction) >= 4.5 ? presetInk : accentInk(action);
  const divider = set.border ?? (palette.background || palette.surface ? mix(base, ink, .16) : border);
  // The dark control edge also has to clear 3:1 on overlays and selected rows.
  const control = readable(set["border-control"] ?? (mode ? "#7384a0" : "#68768d"), 3);
  const text = readable(palette.text ?? (mode ? "#edf2ff" : "#151f33"));
  const muted = readable(set["text-muted"] ?? (mode ? "#a3b1c9" : "#515f76"));
  const success = readable(set.success ?? (mode ? "#72ddba" : "#086344"));
  const warning = readable(set.warning ?? (mode ? "#f5d485" : "#795509"));
  const danger = readable(set.danger ?? (mode ? "#ffa0ac" : "#a32743"));
  const keyword = readable(set["syntax-keyword"] ?? (mode ? "#d5a5ff" : "#7138a2"));
  const functionName = readable(set["syntax-function"] ?? accents.blue[scheme]);
  const identifier = set["syntax-identifier"] ? readable(set["syntax-identifier"]) : text;
  // Reduce the tint when a custom surface leaves too little contrast for the text.
  const legible = (background: string, foreground: string) =>
    towards(background, base, bg => contrastRatio(foreground, bg) >= 4.5);
  const tint = (color: string, amount: number, foreground = color) =>
    legible(mix(base, color, amount), foreground);

  return {
    scheme, canvas, sidebar, surface: base, raised, overlay, well,
    // The chosen project's row on the sidebar.
    project: legible(standard ? (mode ? "#1c2942" : "#e5ebf6") : mix(sidebar, action, .08), muted),
    "window-bg": windowBackground,
    border: divider, "border-control": control,
    "border-strong": set["border-strong"] ?? (standard ? (mode ? "#435270" : "#b4bfd1") : mix(base, ink, .28)),
    text, "text-muted": muted, "text-faint": readable(set["text-faint"] ?? (mode ? "#7f8fa9" : "#67758d"), 3),
    accent: action, "accent-ink": actionInk, "accent-hover": hoverAction, "accent-surface": selected,
    "selection-bg": set["selection-bg"] ? legible(set["selection-bg"], text) : tint(action, .28, text),
    success, warning, danger, info: readable(set.info ?? (mode ? "#8ac7ff" : "#1859a3")),
    "syntax-keyword": keyword, "syntax-function": functionName,
    "syntax-string": set["syntax-string"] ? readable(set["syntax-string"]) : success,
    "syntax-number": set["syntax-number"] ? readable(set["syntax-number"]) : warning,
    "syntax-comment": set["syntax-comment"] ? readable(set["syntax-comment"]) : muted,
    "syntax-identifier": identifier,
    "diff-add-bg": standard ? legible(mode ? "#173932" : "#e4f6ef", success) : tint(success, .14),
    "diff-add-word": tint(success, .22),
    "diff-del-bg": standard ? legible(mode ? "#422635" : "#fce8ed", danger) : tint(danger, .14),
    "diff-del-word": tint(danger, .22),

    // Also expose the original hex-valued API to the palette editor and its consumers.
    stroke: divider, "control-stroke": control, muted, ink: actionInk, "action-hover": hoverAction,
    bad: danger, warn: warning, added: success, keyword, identifier,
  };
}

export interface ThemeAudit {
  /** WCAG AA pairs of the colors as displayed. */
  pairs: Array<{ role: string; on: string; ratio: number; required: number; pass: boolean }>;
  /** Every pair passes. */
  aa: boolean;
  /** Seeds and overrides shown in a repaired color because the written one was too weak. */
  adjusted: string[];
}

/** Contrast of text, muted text, accent and accent ink for a theme without user customization. */
export function auditTheme(theme: ThemeDefinition): ThemeAudit {
  const colors = themeColors("penguin", DEFAULT_ACCENT, theme.appearance === "dark", {}, theme);
  const shown = colors as Record<string, string>;
  const pair = (role: string, on: string) => {
    const ratio = contrastRatio(shown[role], shown[on]);
    return { role, on, ratio: Math.floor(ratio * 100) / 100, required: 4.5, pass: ratio >= 4.5 };
  };
  const pairs = [...["text", "text-muted", "accent"].flatMap((role) => ["canvas", "sidebar", "surface", "raised"].map((on) => pair(role, on))),
    pair("accent-ink", "accent"), pair("accent-ink", "accent-hover")];
  const adjusted = [
    ...Object.entries(theme.seeds).filter(([role, color]) => shown[role === "background" ? "canvas" : role] !== color).map(([role]) => `seeds.${role}`),
    ...Object.entries(theme.overrides ?? {}).filter(([role, color]) => shown[role] !== color).map(([role]) => `overrides.${role}`),
  ];
  return { pairs, aa: pairs.every(({ pass }) => pass), adjusted };
}
