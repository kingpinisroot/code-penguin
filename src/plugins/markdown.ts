import { frontmatterPaths } from "../context/rules.js";
function yamlScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed); } catch { throw new Error("Invalid quoted skill frontmatter."); }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'");
  return trimmed.replace(/\s+#.*$/, "").trim();
}

const LIST_KEYS = new Set(["tags", "paths", "globs", "tools"]);
const MAX_TOOLS = 32;

/** A bounded, trimmed string frontmatter value, or undefined when absent or blank. */
function boundedString(value: string | string[] | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Claude `tools`: a YAML list, a flow list `[Read, Grep]`, or a comma-separated string. */
function toolList(value: string | string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const items = (Array.isArray(value) ? value : value.split(","))
    .map((item) => item.trim()).filter((item) => /^[A-Za-z][\w:.*-]{0,79}$/.test(item));
  return [...new Set(items)].slice(0, MAX_TOOLS);
}

export function parseSkillMarkdown(content: string, fallbackName: string, requireFrontmatter = true, instructionLimit = 10_000) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/);
  if (!match && requireFrontmatter) throw new Error("SKILL.md needs YAML frontmatter between --- lines.");
  const lines = (match?.[1] ?? "").split(/\r?\n/);
  const frontmatter: Record<string, string | string[]> = Object.create(null);
  for (let i = 0; i < lines.length; i++) {
    const entry = lines[i].match(/^([A-Za-z][\w-]*):(?:\s*(.*))?$/);
    if (!entry) continue;
    const [, key, raw = ""] = entry;
    if (raw === "|" || raw === "|-" || raw === ">" || raw === ">-") {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i].trim());
      frontmatter[key] = raw.startsWith(">") ? block.join(" ").trim() : block.join("\n").trim();
    } else if (LIST_KEYS.has(key) && raw === "") {
      const items: string[] = [];
      while (i + 1 < lines.length && /^\s+-\s*/.test(lines[i + 1])) items.push(yamlScalar(lines[++i].replace(/^\s+-\s*/, "")));
      frontmatter[key] = items;
    } else if (LIST_KEYS.has(key) && raw.trim().startsWith("[")) {
      frontmatter[key] = raw.trim().replace(/^\[/, "").replace(/\]$/, "").split(",").map(yamlScalar).filter(Boolean);
    } else frontmatter[key] = yamlScalar(raw);
  }
  const instructions = content.slice(match?.[0].length ?? 0).trim();
  if (!instructions) throw new Error("SKILL.md instructions are empty.");
  if (instructions.length > instructionLimit) throw new Error(`Skill instructions exceed the ${instructionLimit.toLocaleString("en-US")} character limit.`);
  const name = typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : fallbackName;
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  const tags = Array.isArray(frontmatter.tags) ? frontmatter.tags.slice(0, 32).map((tag) => tag.slice(0, 50)) : [];
  const paths = frontmatterPaths(frontmatter);
  const tools = toolList(frontmatter.tools);
  const model = boundedString(frontmatter.model, 100);
  const color = boundedString(frontmatter.color, 40);
  const argumentHint = boundedString(frontmatter["argument-hint"] ?? frontmatter.argumentHint, 200);
  const omitClaudeMd = typeof frontmatter.omitClaudeMd === "string" && frontmatter.omitClaudeMd.trim().toLowerCase() === "true";
  return { name: name.slice(0, 80), description: description.slice(0, 500), instructions, tags, ...(paths.length ? { paths } : {}),
    ...(frontmatter["disable-model-invocation"] === "true" ? { explicitOnly: true } : {}),
    ...(tools ? { tools } : {}), ...(model ? { model } : {}), ...(color ? { color } : {}),
    ...(argumentHint ? { argumentHint } : {}), ...(omitClaudeMd ? { omitClaudeMd: true } : {}) };
}

/**
 * Replace `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}` literally. `replaceAll`
 * with a string pattern and a function replacement never interprets `$` sequences
 * in the substituted path.
 */
export function expandClaudePluginVars(text: string, vars: { pluginRoot: string; pluginData: string }): string {
  return text
    .replaceAll("${CLAUDE_PLUGIN_ROOT}", () => vars.pluginRoot)
    .replaceAll("${CLAUDE_PLUGIN_DATA}", () => vars.pluginData);
}

/** The same for OpenAI plugins, which use `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` and accept the Claude names. */
export function expandOpenAiPluginVars(text: string, vars: { pluginRoot: string; pluginData: string }): string {
  return expandClaudePluginVars(text, vars)
    .replaceAll("${PLUGIN_ROOT}", () => vars.pluginRoot)
    .replaceAll("${PLUGIN_DATA}", () => vars.pluginData);
}

/**
 * Substitute slash-command arguments: `$ARGUMENTS` receives the whole argument
 * string and `$1`..`$9` its whitespace-separated words. Without arguments, or
 * when the instructions use no placeholder, the text is returned unchanged.
 */
export function expandSkillArguments(instructions: string, args: string): string {
  const value = args.trim();
  if (!value || !/\$(?:ARGUMENTS\b|[1-9](?!\d))/.test(instructions)) return instructions;
  const words = value.split(/\s+/);
  return instructions.replace(/\$(?:ARGUMENTS\b|([1-9])(?!\d))/g, (_match, index: string | undefined) =>
    index ? words[Number(index) - 1] ?? "" : value);
}
