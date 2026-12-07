export const PALETTE_ROLES = ["background", "surface", "text", "accent"] as const;
export type ThemePalette = Partial<Record<typeof PALETTE_ROLES[number], string>>;

export function normalizePalette(input: unknown): ThemePalette {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Choose a valid theme palette.");
  for (const [role, color] of Object.entries(input)) {
    if (!PALETTE_ROLES.some((key) => key === role) || typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) {
      throw new Error("Theme colors must be six-digit HEX values.");
    }
  }
  return Object.fromEntries(PALETTE_ROLES.flatMap((role) => {
    const color = (input as ThemePalette)[role];
    return color ? [[role, color.toLowerCase()]] : [];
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

export function accentInk(hex: string) {
  const [red, green, blue] = channels(hex).map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return red * 0.2126 + green * 0.7152 + blue * 0.0722 > 0.179 ? "#000000" : "#ffffff";
}
