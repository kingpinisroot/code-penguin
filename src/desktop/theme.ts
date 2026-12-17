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
  penguin: [["#f6f8f9", "#edf1f3", "#ffffff", "#e9eef1", "#d5dee3"], ["#0b0f12", "#080b0d", "#12171b", "#1a2126", "#26323a"]],
  slate: [["#f6f7fb", "#eceef6", "#ffffff", "#e6e8f4", "#d6d9e8"], ["#171820", "#11121a", "#21232e", "#303343", "#393d50"]],
  ocean: [["#f3fafc", "#e6f3f6", "#fcffff", "#dceff3", "#c8dfe6"], ["#091a20", "#061319", "#10262e", "#193740", "#28434d"]],
  sand: [["#faf7f1", "#f2ede4", "#fffefa", "#eee7da", "#ded6c9"], ["#1c1916", "#141310", "#27231f", "#36312b", "#443e36"]],
};
// Persisted preference keys stay stable. Light ink is white for all five presets.
const accents = {
  green:  { light: "#007568", dark: "#5fe3c6", darkInk: "#04211b" }, // Aurora
  blue:   { light: "#0b6a8a", dark: "#7fd4f0", darkInk: "#06222a" }, // Glacier
  purple: { light: "#5c3fb8", dark: "#b9a4ff", darkInk: "#1e1433" }, // Twilight
  orange: { light: "#9a5200", dark: "#ffc072", darkInk: "#2e1a02" }, // Ember
  rose:   { light: "#b02a55", dark: "#ffa1b8", darkInk: "#331019" },
};

export function themeColors(systemColor: keyof typeof surfaces, accent: keyof typeof accents, dark: boolean, palette: ThemePalette) {
  const ramp = surfaces[systemColor] ?? surfaces.penguin;
  const canvas = palette.background ?? ramp[Number(dark)][0];
  const ink = accentInk(canvas);
  const mode = Number(ink === "#ffffff");
  const [, rail, panel, hover, border] = ramp[mode];
  const surface = (color: string) => towards(color, canvas, hex => contrastRatio(hex, ink) >= 4.5);
  const base = surface(palette.surface ?? panel);
  const raised = surface(palette.surface ? mix(base, ink, .06) : hover);
  const sidebar = surface(palette.background ? mix(canvas, "#000000", mode ? .22 : .04) : rail);
  const standard = ramp === surfaces.penguin && !palette.background && !palette.surface;
  const overlay = standard && mode ? "#1f272d" : base;
  const scheme = mode ? "dark" : "light";
  const preset = accents[accent] ?? accents.green;
  const seed = palette.accent ?? preset[scheme];
  const selected = surface(mix(base, seed, .12));
  const layers = [canvas, sidebar, base, raised, overlay, selected];
  const readable = (color: string, ratio = 4.5) => towards(color, ink,
    hex => layers.every(layer => contrastRatio(hex, layer) >= ratio));
  const action = readable(seed);
  const hoverAction = readable(mix(action, ink, .12));
  const presetInk = mode ? preset.darkInk : "#ffffff";
  const actionInk = !palette.accent && contrastRatio(presetInk, action) >= 4.5 &&
    contrastRatio(presetInk, hoverAction) >= 4.5 ? presetInk : accentInk(action);
  const divider = palette.background || palette.surface ? mix(base, ink, .16) : border;
  // The dark control edge also has to clear 3:1 on overlays and selected rows.
  const control = readable(mode ? "#687984" : "#74848e", 3);
  const text = readable(palette.text ?? (mode ? "#e9eff3" : "#0d1418"));
  const muted = readable(mode ? "#9aabb5" : "#4e606b");
  const success = readable(mode ? "#86d9a7" : "#0e6e45");
  const warning = readable(mode ? "#f0c97e" : "#7a5200");
  const danger = readable(mode ? "#ff9c96" : "#ab2430");
  const keyword = readable(accents.purple[scheme]);
  const functionName = readable(accents.blue[scheme]);
  // Reduce the tint when a custom surface leaves too little contrast for the text.
  const tint = (color: string, amount: number, foreground = color) =>
    towards(mix(base, color, amount), base, bg => contrastRatio(foreground, bg) >= 4.5);

  return {
    scheme, canvas, sidebar, surface: base, raised, overlay,
    "window-bg": ramp === surfaces.penguin && !palette.background ? (mode ? "#121315" : "#fafbfc") : canvas,
    border: divider, "border-control": control,
    "border-strong": standard ? (mode ? "#3a4953" : "#a9b8c0") : mix(base, ink, .28),
    text, "text-muted": muted, "text-faint": readable(mode ? "#6b7c86" : "#6e808b", 3),
    accent: action, "accent-ink": actionInk, "accent-hover": hoverAction, "accent-surface": selected,
    "selection-bg": tint(action, .28, text),
    success, warning, danger, info: readable(mode ? "#7cc8ff" : "#1b5fa8"),
    "syntax-keyword": keyword, "syntax-function": functionName,
    "diff-add-bg": tint(success, .14), "diff-add-word": tint(success, .28),
    "diff-del-bg": tint(danger, .14), "diff-del-word": tint(danger, .28),

    // Also expose the original hex-valued API to the palette editor and its consumers.
    stroke: divider, "control-stroke": control, muted, ink: actionInk, "action-hover": hoverAction,
    bad: danger, warn: warning, added: success, keyword, identifier: text,
  };
}
