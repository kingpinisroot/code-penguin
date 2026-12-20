// A skill's own icon: the one OpenAI skills declare in `agents/openai.yaml`
// (`interface.icon_small` / `icon_large`), else a conventional file in the
// skill folder. Only local PNG/SVG files that stay inside the given root and
// pass readPluginIcon (no links, 256 KiB, content check) are ever reported.
import { createHash } from "node:crypto";
import path from "node:path";
import { readPluginIcon } from "../plugins/icon.js";

const CONVENTIONAL = ["assets/icon.svg", "assets/icon.png", "icon.svg", "icon.png"];

/**
 * Icon paths from the `interface:` block of agents/openai.yaml, as written.
 * The large icon comes first: it is the colored logo, while the small one is
 * usually a single dark color that disappears on dark themes.
 */
export function declaredSkillIcons(yaml: string): string[] {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => /^interface:\s*(?:#.*)?$/.test(line));
  if (start < 0) return [];
  let indent: string | undefined;
  let small: string | undefined;
  let large: string | undefined;
  for (const line of lines.slice(start + 1)) {
    // Overlong lines hold no usable path and would make the patterns below slow.
    if (!line.trim() || line.length > 1024 || /^\s*#/.test(line)) continue;
    const spaces = /^ */.exec(line)![0];
    if (!spaces) break;
    indent ??= spaces;
    if (spaces !== indent) continue;
    const entry = /^ +icon_(small|large):\s+(?:"([^"\\]*)"|'([^']*)'|([^\s"'#].*?))\s*(?:\s#.*)?$/.exec(line);
    const value = entry && (entry[2] ?? entry[3] ?? entry[4]).trim();
    if (!value) continue;
    if (entry[1] === "small") small ??= value;
    else large ??= value;
  }
  return [large, small].filter((item): item is string => item !== undefined);
}

/** `value` relative to `folder`, as a path inside the root; undefined for URLs, absolute paths, escapes and other file types. */
function resolveIcon(folder: string, value: string): string | undefined {
  if (value.length > 512 || /[\\\0]|^[a-z][a-z0-9+.-]*:/i.test(value) || path.posix.isAbsolute(value)) return undefined;
  const relative = path.posix.join(folder, value);
  return relative.startsWith("../") || !/\.(?:png|svg)$/i.test(relative) ? undefined : relative;
}

/**
 * The first usable icon of the skill in `folder` (POSIX path relative to
 * `root`, "." for the root itself), relative to `root`. Undefined when the
 * skill has none, so callers fall back to the plugin icon or initials.
 */
export async function findSkillIcon(root: string, folder: string, openAiYaml = "",
  isPathDenied?: (file: string) => boolean): Promise<string | undefined> {
  for (const value of [...declaredSkillIcons(openAiYaml), ...CONVENTIONAL]) {
    const relative = resolveIcon(folder, value);
    if (!relative || isPathDenied?.(path.join(root, ...relative.split("/")))) continue;
    if (await readPluginIcon(root, relative)) return relative;
  }
  return undefined;
}

/** Identifies one icon file, so a cached URL never shows another skill with the same ID. */
export function skillIconVersion(sourcePath: string, iconPath: string): string {
  return createHash("sha256").update(`${sourcePath}\0${iconPath}`).digest("hex").slice(0, 16);
}

/** Desktop URL of a discovered skill's own icon (served by /api/skills/:id/icon). */
export function skillIconUrl(skill: { id: string; sourcePath?: string; iconPath?: string }, projectId?: string): string | undefined {
  if (!skill.sourcePath || !skill.iconPath) return undefined;
  const query = new URLSearchParams({ v: skillIconVersion(skill.sourcePath, skill.iconPath), ...(projectId ? { projectId } : {}) });
  return `/api/skills/${encodeURIComponent(skill.id)}/icon?${query}`;
}
