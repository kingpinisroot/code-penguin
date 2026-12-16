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
  penguin: [["#fafbfc", "#f1f3f5", "#ffffff", "#e8ecef", "#dce1e5"], ["#121315", "#0d0e10", "#1b1d20", "#26292e", "#303338"]],
  slate: [["#f6f7fb", "#eceef6", "#ffffff", "#e6e8f4", "#d6d9e8"], ["#171820", "#11121a", "#21232e", "#303343", "#393d50"]],
  ocean: [["#f3fafc", "#e6f3f6", "#fcffff", "#dceff3", "#c8dfe6"], ["#091a20", "#061319", "#10262e", "#193740", "#28434d"]],
  sand: [["#faf7f1", "#f2ede4", "#fffefa", "#eee7da", "#ded6c9"], ["#1c1916", "#141310", "#27231f", "#36312b", "#443e36"]],
};
const accents = {
  green: ["#006e86", "#71e1f7"], blue: ["#205fc2", "#86baff"], purple: ["#7041b4", "#c4a2ff"],
  orange: ["#994502", "#ffba73"], rose: ["#b52557", "#ff98b6"],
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
  const seed = palette.accent ?? (accents[accent] ?? accents.green)[mode];
  const selected = surface(mix(base, seed, .09));
  const layers = [canvas, sidebar, base, raised, selected];
  const readable = (color: string, ratio = 4.5) => towards(color, ink,
    hex => layers.every(layer => contrastRatio(hex, layer) >= ratio));
  const action = readable(seed);
  return {
    scheme: mode ? "dark" : "light",
    canvas, sidebar, surface: base, raised, overlay: base, "accent-surface": selected,
    stroke: palette.background || palette.surface ? mix(base, ink, .16) : border,
    "control-stroke": readable(border, 3),
    text: readable(palette.text ?? (mode ? "#f1f3f5" : "#181b20")),
    muted: readable(mode ? "#a2a8b1" : "#575f6b"),
    accent: action, ink: accentInk(action),
    "action-hover": readable(mix(action, ink, .14)),
    bad: readable(mode ? "#ffaeb1" : "#b42332"), warn: readable(mode ? "#f6cc92" : "#855000"),
    added: readable(mode ? "#88dba9" : "#167348"),
    keyword: readable(mode ? "#cebbf6" : "#654196"), identifier: readable(mode ? "#a5d2f8" : "#234f9e"),
  };
}
