// PENGUIN: Convert imported theme input (native Penguin JSON or T3 Code theme
// JSON) into validated Penguin themes. Data only: CSS is never kept, evaluated
// or injected.
import { contrastRatio, DEFAULT_ACCENT, isThemeId, parseTheme, THEME_LIMITS, ThemeError, themeColors,
  type ThemeDefinition, type ThemeRole } from "./theme.js";

/** Raw import limit. T3 themes can carry up to 100,000 characters of CSS, which is dropped. */
export const THEME_INPUT_BYTES = 256 * 1024;

/** Raw theme input is larger than the import allows. */
export class ThemeInputTooLargeError extends Error {
  constructor(readonly limit: number, message = `A theme can be at most ${limit / 1024} KiB.`) {
    super(message);
    this.name = "ThemeInputTooLargeError";
  }
}

export interface ConvertedThemeInput {
  themes: ThemeDefinition[];
  format: "penguin" | "t3";
  notes: string[];
}

const RESERVED_IDS = new Set(["auto", "system", "light", "dark"]);
const ENCODER = new TextEncoder();

type Appearance = ThemeDefinition["appearance"];
type Rgba = { r: number; g: number; b: number; a: number };

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function byteLength(text: string): number {
  return ENCODER.encode(text).length;
}

/* ------------------------------------------------------------------ */
/* CSS colors -> #rrggbb                                               */
/* ------------------------------------------------------------------ */

function numberToken(token: string): number | null {
  const text = token.trim();
  if (!NUMBER.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function angleToken(token: string): number | null {
  const text = token.trim().toLowerCase();
  for (const [unit, scale] of [["turn", 360], ["grad", 0.9], ["deg", 1], ["rad", 180 / Math.PI]] as const) {
    if (text.endsWith(unit)) {
      const value = numberToken(text.slice(0, -unit.length));
      return value === null ? null : value * scale;
    }
  }
  return numberToken(text);
}

function channelToken(token: string): number | null {
  const text = token.trim().toLowerCase();
  if (text.endsWith("%")) {
    const value = numberToken(text.slice(0, -1));
    return value === null ? null : Math.max(0, Math.min(255, value * 255 / 100));
  }
  const value = numberToken(text);
  return value === null ? null : Math.max(0, Math.min(255, value));
}

function alphaToken(token: string): number | null {
  const text = token.trim().toLowerCase();
  if (text.endsWith("%")) {
    const value = numberToken(text.slice(0, -1));
    return value === null ? null : Math.max(0, Math.min(1, value / 100));
  }
  const value = numberToken(text);
  return value === null ? null : Math.max(0, Math.min(1, value));
}

function percentageToken(token: string): number | null {
  const text = token.trim().toLowerCase();
  if (text.endsWith("%")) {
    const value = numberToken(text.slice(0, -1));
    return value === null ? null : Math.max(0, Math.min(100, value));
  }
  const value = numberToken(text);
  return value === null ? null : Math.max(0, Math.min(100, value));
}

/** oklch lightness / oklab L: a number 0..1 or a percentage of 1. */
function fractionToken(token: string): number | null {
  const text = token.trim().toLowerCase();
  if (text.endsWith("%")) {
    const value = numberToken(text.slice(0, -1));
    return value === null ? null : value / 100;
  }
  return numberToken(text);
}

/** oklch chroma / oklab a, b: percentages are relative to 0.4 per CSS Color 4. */
function offsetToken(token: string): number | null {
  const text = token.trim().toLowerCase();
  if (text.endsWith("%")) {
    const value = numberToken(text.slice(0, -1));
    return value === null ? null : value * 0.4 / 100;
  }
  return numberToken(text);
}

function functionArgs(inner: string): { values: string[]; alpha?: string } | null {
  const text = inner.trim();
  if (!text || text.includes("(") || text.includes(")")) return null;
  if (text.includes(",")) {
    if (text.includes("/")) return null;
    const parts = text.split(",").map((part) => part.trim());
    if (parts.some((part) => !part)) return null;
    if (parts.length === 4) return { values: parts.slice(0, 3), alpha: parts[3] };
    if (parts.length === 3) return { values: parts };
    return null;
  }
  const slash = text.split("/");
  if (slash.length > 2) return null;
  const values = slash[0].trim().split(/\s+/).filter(Boolean);
  if (values.length !== 3) return null;
  const alpha = slash.length === 2 ? slash[1].trim() : undefined;
  if (slash.length === 2 && !alpha) return null;
  return { values, alpha };
}

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const h = ((hue % 360) + 360) % 360;
  const s = saturation / 100;
  const l = lightness / 100;
  const chroma = (1 - Math.abs(2 * l - 1)) * s;
  const x = chroma * (1 - Math.abs((h / 60) % 2 - 1));
  const m = l - chroma / 2;
  let rgb: [number, number, number];
  if (h < 60) rgb = [chroma, x, 0];
  else if (h < 120) rgb = [x, chroma, 0];
  else if (h < 180) rgb = [0, chroma, x];
  else if (h < 240) rgb = [0, x, chroma];
  else if (h < 300) rgb = [x, 0, chroma];
  else rgb = [chroma, 0, x];
  return [rgb[0] + m, rgb[1] + m, rgb[2] + m].map((value) => value * 255) as [number, number, number];
}

function oklabToRgb(lightness: number, a: number, b: number): [number, number, number] {
  const l_ = lightness + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = lightness - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = lightness - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
  return linear.map((value) => {
    const encoded = value <= 0.0031308 ? 12.92 * value : 1.055 * Math.max(value, 0) ** (1 / 2.4) - 0.055;
    return Math.max(0, Math.min(1, encoded)) * 255;
  }) as [number, number, number];
}

/** Parse a literal CSS color. Returns null for anything outside the supported formats. */
export function parseCssColor(value: unknown): Rgba | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  if (text.startsWith("#")) {
    const match = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text);
    if (!match) return null;
    const hex = match[1];
    if (hex.length === 3 || hex.length === 4) {
      const [r, g, b, a] = [...hex].map((digit) => parseInt(digit + digit, 16));
      return { r, g, b, a: hex.length === 4 ? a / 255 : 1 };
    }
    return {
      r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16),
      a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
    };
  }
  const match = /^([a-z]+)\(([^()]*)\)$/i.exec(text);
  if (!match) return null;
  const name = match[1].toLowerCase();
  if (!["rgb", "rgba", "hsl", "hsla", "oklch", "oklab"].includes(name)) return null;
  const args = functionArgs(match[2]);
  if (!args) return null;
  const alpha = args.alpha === undefined ? 1 : alphaToken(args.alpha);
  if (alpha === null) return null;
  if (name === "rgb" || name === "rgba") {
    const [r, g, b] = args.values.map(channelToken);
    if (r === null || g === null || b === null) return null;
    return { r, g, b, a: alpha };
  }
  if (name === "hsl" || name === "hsla") {
    const hue = angleToken(args.values[0]);
    const saturation = percentageToken(args.values[1]);
    const lightness = percentageToken(args.values[2]);
    if (hue === null || saturation === null || lightness === null) return null;
    const [r, g, b] = hslToRgb(hue, saturation, lightness);
    return { r, g, b, a: alpha };
  }
  if (name === "oklch") {
    const lightness = fractionToken(args.values[0]);
    const chroma = offsetToken(args.values[1]);
    const hue = angleToken(args.values[2]);
    if (lightness === null || chroma === null || hue === null) return null;
    const [r, g, b] = oklabToRgb(Math.max(0, Math.min(1, lightness)),
      chroma * Math.cos(hue * Math.PI / 180), chroma * Math.sin(hue * Math.PI / 180));
    return { r, g, b, a: alpha };
  }
  const lightness = fractionToken(args.values[0]);
  const axisA = offsetToken(args.values[1]);
  const axisB = offsetToken(args.values[2]);
  if (lightness === null || axisA === null || axisB === null) return null;
  const [r, g, b] = oklabToRgb(Math.max(0, Math.min(1, lightness)), axisA, axisB);
  return { r, g, b, a: alpha };
}

function hexChannels(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

/** Round to lowercase 6-digit hex, compositing alpha over `background`. */
function toHex(color: Rgba, background: string): string {
  const bg = hexChannels(background);
  const channel = (value: number, index: number) => {
    const mixed = value * color.a + bg[index] * (1 - color.a);
    return Math.max(0, Math.min(255, Math.round(mixed))).toString(16).padStart(2, "0");
  };
  return "#" + channel(color.r, 0) + channel(color.g, 1) + channel(color.b, 2);
}

function readColor(value: unknown, path: string, background: string, notes: string[]): string | null {
  const color = parseCssColor(value);
  if (!color) {
    notes.push(`Dropped ${path}: only hex, rgb(), hsl(), oklch() and oklab() colors are supported.`);
    return null;
  }
  return toHex(color, background);
}

/* ------------------------------------------------------------------ */
/* T3 Code -> Penguin                                                  */
/* ------------------------------------------------------------------ */

const T3_COLOR_ROLES = new Set([
  "canvas", "chrome", "toolbar", "toolbarForeground", "toolbarBorder", "toolbarControl",
  "toolbarControlForeground", "toolbarControlHover", "surface", "surfaceRaised", "surfaceOverlay",
  "text", "textMuted", "border", "input", "focus", "accent", "accentForeground", "secondary",
  "secondaryForeground", "muted", "mutedForeground", "placeholder", "secondaryLabel", "iconMuted",
  "error", "errorForeground", "errorSurface", "warning", "warningForeground", "warningSurface",
  "update", "updateForeground", "updateSurface", "accentSurface", "accentSurfaceForeground",
  "messageSurface", "messageForeground", "messageAction", "messageActionForeground",
  "messageActionHover", "codeBackground", "codeForeground", "searchMatchBackground",
  "searchMatchForeground", "searchMatchActiveBackground", "searchMatchActiveForeground",
  "sidebar", "sidebarForeground", "sidebarMutedForeground", "sidebarControlSurface",
  "sidebarRowHover", "sidebarRowActive", "sidebarRowSelected", "sidebarBorder",
  "terminalBackground", "terminalForeground", "terminalCursor", "terminalSelection",
  "terminalScrollbar", "terminalScrollbarHover",
]);

const T3_OVERRIDES: ReadonlyArray<readonly [string, ThemeRole]> = [
  ["sidebar", "sidebar"],
  ["surfaceRaised", "raised"],
  ["surfaceOverlay", "overlay"],
  ["border", "border"],
  ["input", "border-control"],
  ["textMuted", "text-muted"],
  ["accentSurface", "accent-surface"],
  ["messageActionHover", "accent-hover"],
  ["warningForeground", "warning"],
  ["errorForeground", "danger"],
  ["updateForeground", "info"],
];

const T3_SYNTAX: ReadonlyArray<readonly [string, ThemeRole]> = [
  ["keyword", "syntax-keyword"],
  ["string", "syntax-string"],
  ["number", "syntax-number"],
  ["function", "syntax-function"],
  ["comment", "syntax-comment"],
];

const T3_TOP_FIELDS = new Set(["version", "id", "name", "appearance", "colors", "variants", "syntax",
  "canvas", "accent", "css", "collection", "managed", "author"]);

function modeDefaults(appearance: Appearance) {
  const colors = themeColors("penguin", DEFAULT_ACCENT, appearance === "dark", {});
  return { canvas: colors.canvas, surface: colors.surface, accent: colors.accent };
}

function slugId(name: string): string {
  const base = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, THEME_LIMITS.idChars).replace(/-+$/g, "");
  let id = base || "theme";
  if (RESERVED_IDS.has(id)) id = `${id}-theme`;
  return isThemeId(id) ? id : "theme";
}

function withSuffix(id: string, suffix: string): string {
  const max = THEME_LIMITS.idChars - suffix.length;
  const base = id.slice(0, max).replace(/-+$/g, "");
  return base + suffix;
}

interface MapOptions {
  id: string;
  name: string;
  appearance: Appearance;
  /** T3 role map. For variants this is the variant object itself. */
  colors: Record<string, unknown>;
  /** T3 path prefix for notes: "colors." for the base map, "variants.light." for variants. */
  prefix: string;
  /** Top-level canvas/accent seeds (base map only). */
  seeds?: { canvas?: unknown; accent?: unknown };
  /** Syntax entry for this appearance, if any. */
  syntax?: Record<string, unknown>;
  /** Variants use Penguin's mode defaults for missing seeds instead of requiring them. */
  fallbackSeeds: boolean;
  notes: string[];
  styleNoted: { value: boolean };
}

function buildPenguinTheme(options: MapOptions): ThemeDefinition {
  const { id, name, appearance, colors, prefix, seeds, syntax, fallbackSeeds, notes, styleNoted } = options;
  const defaults = modeDefaults(appearance);
  for (const key of Object.keys(colors)) {
    if (!T3_COLOR_ROLES.has(key)) notes.push(`Unknown color role "${prefix}${key.slice(0, 40)}" was ignored.`);
  }

  const pickSeed = (sources: Array<[string, unknown]>): string | null => {
    for (const [path, value] of sources) {
      if (value === undefined) continue;
      const color = parseCssColor(value);
      if (color) return toHex(color, defaults.canvas);
      notes.push(`Dropped ${path}: only hex, rgb(), hsl(), oklch() and oklab() colors are supported.`);
    }
    return null;
  };

  const rawBackground = pickSeed([
    [`${prefix}canvas`, colors.canvas],
    ["canvas", seeds?.canvas],
    [`${prefix}chrome`, colors.chrome],
  ]);
  const background = rawBackground ?? defaults.canvas;
  if (rawBackground === null && !fallbackSeeds) {
    throw new ThemeError('Theme color "colors.canvas" is required.', "colors.canvas");
  }

  const rawSurface = colors.surface === undefined ? null
    : readColor(colors.surface, `${prefix}surface`, background, notes);
  const surface = rawSurface ?? defaults.surface;

  const pickAccent = (sources: Array<[string, unknown]>): string | null => {
    for (const [path, value] of sources) {
      if (value === undefined) continue;
      const color = parseCssColor(value);
      if (color) return toHex(color, background);
      notes.push(`Dropped ${path}: only hex, rgb(), hsl(), oklch() and oklab() colors are supported.`);
    }
    return null;
  };
  const rawAccent = pickAccent([
    [`${prefix}accent`, colors.accent],
    ["accent", seeds?.accent],
    [`${prefix}focus`, colors.focus],
  ]);
  const accent = rawAccent ?? defaults.accent;
  if (rawAccent === null && !fallbackSeeds) {
    throw new ThemeError('Theme color "colors.accent" is required.', "colors.accent");
  }

  let text: string | undefined;
  if (colors.text !== undefined) {
    const candidate = readColor(colors.text, `${prefix}text`, background, notes);
    if (candidate) {
      if (contrastRatio(candidate, background) >= 4.5) text = candidate;
      else notes.push(`Dropped ${prefix}text: it does not reach 4.5:1 on the background.`);
    }
  }

  const overrides: Partial<Record<ThemeRole, string>> = {};
  const mappedOverrides = new Map<string, ThemeRole>(T3_OVERRIDES);
  mappedOverrides.set("chrome", "window-bg");
  mappedOverrides.set("accentForeground", "accent-ink");
  for (const key of ["chrome", ...T3_OVERRIDES.map(([role]) => role), "accentForeground"] as const) {
    const value = colors[key];
    if (value === undefined) continue;
    const role = mappedOverrides.get(key);
    if (!role) continue;
    const color = readColor(value, `${prefix}${key}`, background, notes);
    if (!color) continue;
    if (key === "chrome" && color === background) continue;
    if (key === "accentForeground") {
      if (contrastRatio(color, accent) >= 4.5) overrides[role] = color;
      else notes.push(`Dropped ${prefix}${key}: it does not reach 4.5:1 on the accent.`);
      continue;
    }
    overrides[role] = color;
  }

  if (syntax) {
    const applySyntax = (token: string, role: ThemeRole): boolean => {
      const entry = syntax[token];
      if (entry === undefined) return false;
      if (!isRecord(entry)) {
        notes.push(`Dropped syntax.${token}: expected a token object.`);
        return false;
      }
      if (entry.font_style !== undefined || entry.font_weight !== undefined) {
        if (!styleNoted.value) {
          notes.push("Syntax font styles and weights are not imported.");
          styleNoted.value = true;
        }
      }
      if (entry.color === undefined) return false;
      const color = readColor(entry.color, `syntax.${token}.color`, background, notes);
      if (!color) return false;
      overrides[role] = color;
      return true;
    };
    for (const [token, role] of T3_SYNTAX) applySyntax(token, role);
    if (!applySyntax("variable", "syntax-identifier")) applySyntax("foreground", "syntax-identifier");
  }

  return parseTheme({
    id, name, appearance,
    seeds: { background, surface, accent, ...(text === undefined ? {} : { text }) },
    ...(Object.keys(overrides).length ? { overrides } : {}),
  });
}

function convertT3(t3: Record<string, unknown>, notes: string[]): ThemeDefinition[] {
  if (Object.hasOwn(t3, "version") && t3.version !== 1) {
    throw new ThemeError("T3 Code theme version must be 1.", "version");
  }
  for (const key of Object.keys(t3)) {
    if (!T3_TOP_FIELDS.has(key)) notes.push(`Unknown field "${key.slice(0, 40)}" was ignored.`);
  }
  if (Object.hasOwn(t3, "css")) notes.push("Custom CSS is not imported: Penguin themes are data only.");
  if (Object.hasOwn(t3, "collection")) notes.push("Collection metadata is not imported.");
  if (Object.hasOwn(t3, "managed")) notes.push("Managed metadata is not imported.");

  if (typeof t3.name !== "string" || !t3.name.trim()) {
    throw new ThemeError("T3 Code themes need a name.", "name");
  }
  const name = t3.name.trim();
  let id: string;
  if (typeof t3.id === "string" && isThemeId(t3.id)) id = t3.id;
  else id = slugId(name);

  if (t3.appearance !== "light" && t3.appearance !== "dark") {
    throw new ThemeError("T3 Code theme appearance must be light or dark.", "appearance");
  }
  const appearance = t3.appearance;
  if (t3.colors !== undefined && !isRecord(t3.colors)) {
    throw new ThemeError('Theme field "colors" must be a JSON object.', "colors");
  }
  const colors = (t3.colors ?? {}) as Record<string, unknown>;

  if (t3.syntax !== undefined) {
    if (!isRecord(t3.syntax)) throw new ThemeError('Theme field "syntax" must be a JSON object.', "syntax");
    for (const mode of Object.keys(t3.syntax)) {
      if (mode !== "light" && mode !== "dark") notes.push(`Unknown syntax mode "${mode.slice(0, 40)}" was ignored.`);
    }
  }
  const syntax = (t3.syntax ?? {}) as Record<string, unknown>;
  const otherMode: Appearance = appearance === "dark" ? "light" : "dark";

  let variantColors: Record<string, unknown> | undefined;
  if (t3.variants !== undefined) {
    if (!isRecord(t3.variants)) throw new ThemeError('Theme field "variants" must be a JSON object.', "variants");
    for (const mode of Object.keys(t3.variants)) {
      if (mode !== "light" && mode !== "dark") {
        notes.push(`Unknown variant "${mode.slice(0, 40)}" was ignored.`);
        continue;
      }
      if (mode === appearance) {
        notes.push(`The ${mode} variant repeats the base appearance and was ignored.`);
        continue;
      }
      const palette = t3.variants[mode];
      if (!isRecord(palette)) {
        notes.push(`The ${mode} variant must be a JSON object and was ignored.`);
        continue;
      }
      variantColors = palette;
    }
  }

  const styleNoted = { value: false };
  const baseSyntax = syntax[appearance];
  if (baseSyntax !== undefined && !isRecord(baseSyntax)) {
    throw new ThemeError(`Theme field "syntax.${appearance}" must be a JSON object.`, `syntax.${appearance}`);
  }
  const themes = [buildPenguinTheme({
    id, name, appearance, colors, prefix: "colors.", seeds: { canvas: t3.canvas, accent: t3.accent },
    syntax: baseSyntax as Record<string, unknown> | undefined, fallbackSeeds: false, notes, styleNoted,
  })];

  if (variantColors) {
    const variantSyntax = syntax[otherMode];
    if (variantSyntax !== undefined && !isRecord(variantSyntax)) {
      throw new ThemeError(`Theme field "syntax.${otherMode}" must be a JSON object.`, `syntax.${otherMode}`);
    }
    const suffix = `-${otherMode}`;
    const variantId = withSuffix(id, suffix);
    const variantName = `${name} ${otherMode === "light" ? "Light" : "Dark"}`;
    const variant = buildPenguinTheme({
      id: variantId,
      name: variantName.length > THEME_LIMITS.nameChars ? variantName.slice(0, THEME_LIMITS.nameChars).trimEnd() : variantName,
      appearance: otherMode, colors: variantColors, prefix: `variants.${otherMode}.`,
      syntax: variantSyntax as Record<string, unknown> | undefined, fallbackSeeds: true, notes, styleNoted,
    });
    themes.push(variant);
    notes.push(`The ${otherMode} variant was imported as a second theme (${variant.id}).`);
  } else if (syntax[otherMode] !== undefined) {
    notes.push(`Syntax colors for the ${otherMode} appearance are not imported.`);
  }

  // T3 ignores `author`, but themes written for both apps carry one: keep it when it fits.
  const author = typeof t3.author === "string" ? t3.author.trim() : "";
  if (author && author.length <= THEME_LIMITS.authorChars) {
    themes.splice(0, themes.length, ...themes.map((theme) => parseTheme({ ...theme, author })));
  } else if (Object.hasOwn(t3, "author")) notes.push('Field "author" was ignored: it must be text of up to 80 characters.');
  for (const theme of themes) {
    if (byteLength(JSON.stringify(theme)) > THEME_LIMITS.bytes) {
      throw new ThemeInputTooLargeError(THEME_LIMITS.bytes, `A converted theme can be at most ${THEME_LIMITS.bytes / 1024} KiB.`);
    }
  }
  return themes;
}

function looksLikeT3(value: Record<string, unknown>): boolean {
  if (Object.hasOwn(value, "seeds")) return false;
  if (Object.hasOwn(value, "colors") || Object.hasOwn(value, "version")) return true;
  if (Object.hasOwn(value, "canvas") || Object.hasOwn(value, "accent")) return true;
  return ["syntax", "variants", "collection", "managed", "css"].some((key) => Object.hasOwn(value, key));
}

/**
 * Convert pasted or parsed theme input into validated Penguin themes.
 * Native Penguin input is validated by `parseTheme` unchanged. T3 Code input
 * is mapped to seeds and overrides; CSS, publishing metadata and unknown
 * fields are dropped with notes. Two themes are returned when a T3 theme has a
 * variant for the other appearance.
 */
export function convertThemeInput(raw: unknown): ConvertedThemeInput {
  let text: string;
  try { text = typeof raw === "string" ? raw : JSON.stringify(raw) ?? ""; }
  catch { throw new ThemeError("The theme is not valid JSON.", ""); }
  if (byteLength(text) > THEME_INPUT_BYTES) throw new ThemeInputTooLargeError(THEME_INPUT_BYTES);
  let value: unknown = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); }
    catch { throw new ThemeError("The theme is not valid JSON.", ""); }
  }
  if (isRecord(value) && looksLikeT3(value)) {
    const notes: string[] = [];
    const themes = convertT3(value, notes);
    return { themes, format: "t3", notes };
  }
  if (byteLength(text) > THEME_LIMITS.bytes) throw new ThemeInputTooLargeError(THEME_LIMITS.bytes);
  return { themes: [parseTheme(value)], format: "penguin", notes: [] };
}
