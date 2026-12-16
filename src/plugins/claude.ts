import { readTextFile } from "../util/fsx.js";
import fs from "node:fs/promises";
import path from "node:path";
import { parseSkillMarkdown } from "./markdown.js";
import type { SkillConfig } from "../config/index.js";
import type { SubagentDef } from "../subagents/index.js";

const COMPONENT_NAME = /^[a-z][a-z0-9-]{0,62}$/;

async function optionalInfo(file: string) {
  return fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function directoryFiles(directory: string) {
  const info = await optionalInfo(directory);
  if (!info) return [];
  if (!info.isDirectory()) throw new Error("Claude plugin components must use regular directories.");
  return (await fs.readdir(directory)).sort();
}

export async function claudeComponents(directory: string, id: string, manifest: Record<string, unknown>) {
  const skills: SkillConfig[] = [];
  const agents: SubagentDef[] = [];
  const ignored: string[] = [];
  const read = async (file: string, name: string, requireFrontmatter = false) => {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.nlink > 1 || info.size > 256 * 1024) throw new Error("Claude plugin Markdown must be a regular, singly linked file.");
    return parseSkillMarkdown(await readTextFile(file, { strictPath: true, maxBytes: 256 * 1024 }), name, requireFrontmatter);
  };
  const append = (name: string, item: Omit<SkillConfig, "id">) => {
    if (skills.some((skill) => skill.id === name)) return;
    skills.push({ ...item, id: name, enabled: true });
  };
  const skillDir = path.join(directory, "skills");
  for (const name of await directoryFiles(skillDir)) {
    if (!COMPONENT_NAME.test(name)) continue;
    const folder = path.join(skillDir, name);
    if (!(await fs.lstat(folder)).isDirectory()) continue;
    const file = path.join(folder, "SKILL.md");
    if (await optionalInfo(file)) append(`${id}:${name}`, await read(file, name, true));
  }
  const rootSkill = path.join(directory, "SKILL.md");
  if (!skills.length && await optionalInfo(rootSkill)) append(`${id}:${id}`, await read(rootSkill, id, true));
  for (const component of ["commands", "agents"] as const) {
    const folder = path.join(directory, component);
    for (const filename of await directoryFiles(folder)) {
      const name = filename.slice(0, -3);
      if (!filename.endsWith(".md") || !COMPONENT_NAME.test(name)) continue;
      const item = await read(path.join(folder, filename), name);
      if (component === "commands") append(`${id}:${name}`, item);
      else agents.push({ name: `${id}:${name}`, prompt: item.instructions, description: item.description || item.name });
    }
  }
  if (skills.length > 32 || agents.length > 16) throw new Error("Claude plugins support up to 32 skills and commands and 16 agents.");
  for (const key of ["skills", "commands", "agents", "hooks", "mcpServers", "lspServers", "monitors"]) {
    if (Object.hasOwn(manifest, key)) ignored.push(`manifest.${key}`);
  }
  for (const entry of ["hooks", ".mcp.json", ".lsp.json"]) {
    if (await optionalInfo(path.join(directory, entry))) ignored.push(entry);
  }
  return { skills, agents, ignored };
}
