import { frontmatterPaths } from "../context/rules.js";
function yamlScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed); } catch { throw new Error("Invalid quoted skill frontmatter."); }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'");
  return trimmed.replace(/\s+#.*$/, "").trim();
}

const LIST_KEYS = new Set(["tags", "paths", "globs"]);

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
      frontmatter[key] = raw.trim().slice(1, -1).split(",").map(yamlScalar).filter(Boolean);
    } else frontmatter[key] = yamlScalar(raw);
  }
  const instructions = content.slice(match?.[0].length ?? 0).trim();
  if (!instructions) throw new Error("SKILL.md instructions are empty.");
  if (instructions.length > instructionLimit) throw new Error(`Skill instructions exceed the ${instructionLimit.toLocaleString("en-US")} character limit.`);
  const name = typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : fallbackName;
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  const tags = Array.isArray(frontmatter.tags) ? frontmatter.tags.slice(0, 32).map((tag) => tag.slice(0, 50)) : [];
  const paths = frontmatterPaths(frontmatter);
  return { name: name.slice(0, 80), description: description.slice(0, 500), instructions, tags, ...(paths.length ? { paths } : {}),
    ...(frontmatter["disable-model-invocation"] === "true" ? { explicitOnly: true } : {}) };
}
