// Claude Code plugin import: reads `.claude-plugin/plugin.json` and its
// Markdown, hook and MCP components into Penguin definitions. Every component
// path must stay inside the plugin directory as a regular, singly linked file.
// `${CLAUDE_PLUGIN_ROOT}` / `${CLAUDE_PLUGIN_DATA}` are kept verbatim here so
// the definition is independent of where the plugin is installed.
import { createHash } from "node:crypto";
import { readTextFile } from "../util/fsx.js";
import fs from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { parseSkillMarkdown } from "./markdown.js";
import type { SkillConfig } from "../config/index.js";
import type { SubagentDef } from "../subagents/index.js";
import type { HookDef, HookEvent } from "../hooks/index.js";
import { isSafeHookMatcher } from "../hooks/manager.js";
import { findSkillIcon } from "../skills/icon.js";

const COMPONENT_NAME = /^[a-z][a-z0-9-]{0,62}$/;
const MAX_COMPONENT_BYTES = 256 * 1024;
const MAX_ICON_BYTES = 256 * 1024;
const MAX_MARKDOWN_CHARS = 48_000;
export const CLAUDE_LIMITS = Object.freeze({ skills: 64, agents: 32, hooks: 32, mcpServers: 16 });

export interface PluginAuthor { name: string; email?: string; url?: string }

export interface PluginMetadata {
  displayName?: string;
  author?: PluginAuthor;
  homepage?: string;
  repository?: string;
  license?: string;
  keywords?: string[];
  documentationUrl?: string;
  /** Plugin-relative POSIX path of a PNG or SVG icon. */
  iconPath?: string;
}

/** An MCP server contributed by a plugin, before plugin variables are expanded. */
export interface PluginMcpServer {
  name: string;
  /** Server name as written in the plugin. */
  pluginServer: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** Claude tool names and the Penguin tools that implement them. */
const CLAUDE_TOOLS: Record<string, string[]> = {
  Read: ["readFile"], Grep: ["grep"], Glob: ["glob"], LS: ["listFiles"],
  Edit: ["editFile", "applyPatch"], MultiEdit: ["editFile", "applyPatch"], NotebookEdit: ["editFile", "applyPatch"],
  Write: ["writeFile"], Bash: ["bash"], Agent: ["task"], Task: ["task"],
};
const PENGUIN_TOOLS = new Set(["readFile", "grep", "glob", "listFiles", "editFile", "applyPatch", "writeFile", "bash", "task",
  "loadSkill", "loadRule", "memorySearch", "memoryRead", "memoryWrite", "sourceList", "sourceRead"]);
const READ_ONLY_TOOLS = new Set(["readFile", "grep", "glob", "listFiles"]);

const CLAUDE_EVENTS: Record<string, HookEvent> = {
  SessionStart: "session_start", PreToolUse: "pre_tool", PostToolUse: "post_tool", Stop: "stop", PreCompact: "compact",
  SubagentStart: "agent_start", SubagentStop: "agent_end", PermissionRequest: "approval_request",
};
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PermissionRequest"]);

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
}

function webUrl(value: unknown): string | undefined {
  const candidate = text(value, 500);
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password ? candidate : undefined;
  } catch { return undefined; }
}

/** Lowercase kebab ID: `design_critic` -> `design-critic`; undefined when no valid ID remains. */
export function componentId(value: string): string | undefined {
  const id = value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  return COMPONENT_NAME.test(id) ? id : undefined;
}

/** Claude tool names to unique Penguin tool names; unknown names are dropped. */
export function mapClaudeTools(tools: readonly string[]): string[] {
  const mapped = tools.flatMap((tool) => CLAUDE_TOOLS[tool] ?? (PENGUIN_TOOLS.has(tool) ? [tool] : []));
  return [...new Set(mapped)];
}

function splitTopLevelAlternatives(pattern: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "|" && depth === 0) {
      parts.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(pattern.slice(start));
  return parts;
}

/** Anchored regex that matches Penguin tool names as well as the original Claude matcher terms. */
export function translateClaudeMatcher(matcher: string): string | undefined {
  const trimmed = matcher.trim();
  if (!trimmed || trimmed === "*" || trimmed === ".*") return undefined;
  const terms = splitTopLevelAlternatives(trimmed).map((term) => term.trim()).filter(Boolean);
  if (!terms.length) return undefined;
  const translated = new Set<string>();
  for (const term of terms) {
    for (const name of CLAUDE_TOOLS[term] ?? []) translated.add(name);
    translated.add(term);
  }
  return `^(?:${[...translated].join("|")})$`;
}

export function pluginMetadata(manifest: Record<string, unknown>): PluginMetadata {
  const authorName = typeof manifest.author === "string" ? text(manifest.author, 200) : undefined;
  const author: PluginAuthor | undefined = authorName ? { name: authorName }
    : record(manifest.author) && text(manifest.author.name, 200) ? {
      name: text(manifest.author.name, 200)!,
      ...(text(manifest.author.email, 200) ? { email: text(manifest.author.email, 200) } : {}),
      ...(webUrl(manifest.author.url) ? { url: webUrl(manifest.author.url) } : {}),
    } : undefined;
  const repository = typeof manifest.repository === "string" ? text(manifest.repository, 500)
    : record(manifest.repository) ? text(manifest.repository.url, 500) : undefined;
  const keywords = Array.isArray(manifest.keywords)
    ? [...new Set(manifest.keywords.map((item) => text(item, 50)).filter((item): item is string => Boolean(item)))].slice(0, 16)
    : [];
  const displayName = text(manifest.displayName, 100);
  const homepage = webUrl(manifest.homepage);
  const license = text(manifest.license, 100);
  const documentationUrl = webUrl(manifest.documentationUrl ?? manifest.documentation);
  return {
    ...(displayName ? { displayName } : {}), ...(author ? { author } : {}), ...(homepage ? { homepage } : {}),
    ...(repository ? { repository } : {}), ...(license ? { license } : {}), ...(keywords.length ? { keywords } : {}),
    ...(documentationUrl ? { documentationUrl } : {}),
  };
}

class ComponentError extends Error {}
/** Unusable Markdown content, as opposed to an unsafe file. */
class ContentError extends ComponentError {}

/** Plugin-relative POSIX path, or an error for absolute, parent-relative or malformed paths. */
function relativePath(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 512 || value.includes("\0") || value.includes("\\")) {
    throw new ComponentError("Claude plugin component paths must be relative paths inside the plugin.");
  }
  const raw = value.trim();
  if (path.posix.isAbsolute(raw) || raw.split("/").includes("..")) {
    throw new ComponentError(`Claude plugin component path escapes the plugin directory: ${raw}`);
  }
  const normalized = path.posix.normalize(raw).replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized.startsWith("../")) {
    throw new ComponentError(`Claude plugin component path escapes the plugin directory: ${raw}`);
  }
  return normalized;
}

/** `name`, shortened and made unique with a hash of its origin. Used only when two servers would share a name. */
export function distinctServerName(name: string, pluginId: string, pluginServer: string): string {
  const hash = createHash("sha256").update(`${pluginId}\0${pluginServer}`).digest("hex").slice(0, 8);
  return `${name.slice(0, 54).replace(/-+$/, "")}-${hash}`;
}

const SSE_UNSUPPORTED = "legacy SSE transport is not supported; the server needs a Streamable HTTP endpoint";

type Inspected = { relative: string; absolute: string; info: Stats };

/**
 * Read plugin components. With `openai`, only skills and MCP servers are
 * loaded (from `openai.mcpFile`); hooks, commands and agents are reported in
 * `ignored` instead.
 */
export async function claudeComponents(directory: string, id: string, manifest: Record<string, unknown>,
  openai?: { mcpFile: string }) {
  const realRoot = await fs.realpath(directory);
  const skills: SkillConfig[] = [];
  const agents: SubagentDef[] = [];
  const hooks: HookDef[] = [];
  const mcpServers: PluginMcpServer[] = [];
  const ignored: string[] = [];
  const ignore = (label: string) => { if (!ignored.includes(label)) ignored.push(label); };

  /** lstat a plugin-relative entry; undefined when it does not exist. Symlinks and escapes are errors. */
  const inspect = async (relative: string): Promise<Inspected | undefined> => {
    const absolute = path.join(realRoot, ...relative.split("/"));
    const info = await fs.lstat(absolute).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    if (!info) return undefined;
    if (info.isSymbolicLink()) throw new ComponentError(`Claude plugin components cannot be symbolic links: ${relative}`);
    if (await fs.realpath(absolute) !== absolute) {
      throw new ComponentError(`Claude plugin component resolves outside the plugin directory: ${relative}`);
    }
    if (info.isFile() && info.nlink > 1) throw new ComponentError(`Claude plugin files must be singly linked: ${relative}`);
    if (!info.isFile() && !info.isDirectory()) throw new ComponentError(`Claude plugin components must be regular files or folders: ${relative}`);
    return { relative, absolute, info };
  };
  const readFile = async (entry: Inspected) => {
    if (!entry.info.isFile() || entry.info.size > MAX_COMPONENT_BYTES) {
      throw new ComponentError(`Claude plugin files must be regular files up to 256 KiB: ${entry.relative}`);
    }
    return readTextFile(entry.absolute, { strictPath: true, maxBytes: MAX_COMPONENT_BYTES });
  };
  const readJson = async (entry: Inspected) => {
    try { return JSON.parse(await readFile(entry)) as unknown; }
    catch (error) {
      if (error instanceof SyntaxError) throw new ComponentError(`Claude plugin file must contain valid JSON: ${entry.relative}`);
      throw error;
    }
  };
  const listDirectory = async (entry: Inspected) => (await fs.readdir(entry.absolute)).sort();
  const readMarkdown = async (entry: Inspected, fallback: string, requireFrontmatter: boolean) => {
    try { return parseSkillMarkdown(await readFile(entry), fallback, requireFrontmatter, MAX_MARKDOWN_CHARS); }
    catch (error) {
      if (error instanceof ComponentError) throw error;
      throw new ContentError(`${entry.relative}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  /** A PNG or SVG icon file that is regular, singly linked and small. */
  const icon = async (relative: string): Promise<string | undefined> => {
    let normalized: string;
    try { normalized = relativePath(relative); } catch { return undefined; }
    if (!/\.(?:png|svg)$/i.test(normalized)) return undefined;
    const entry = await inspect(normalized).catch(() => undefined);
    return entry?.info.isFile() && entry.info.size > 0 && entry.info.size <= MAX_ICON_BYTES ? normalized : undefined;
  };
  const firstIcon = async (candidates: unknown[]) => {
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const found = await icon(candidate);
      if (found) return found;
    }
    return undefined;
  };
  /** Manifest component entries: a string or a list of strings. */
  const manifestPaths = (key: string): string[] => {
    const value = manifest[key];
    if (value === undefined) return [];
    const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : undefined;
    if (!list || list.length > 64) throw new ComponentError(`Claude plugin manifest.${key} must be a path or a list of paths.`);
    return list.map(relativePath);
  };

  /** Whether the ID is taken; a different file with the same name is reported, not silently dropped. */
  const duplicateSkill = (skillId: string, relative: string) => {
    const existing = skills.find((skill) => skill.id === skillId);
    if (existing && existing.sourcePath !== relative) ignore(`${relative} (duplicate name; ${existing.sourcePath} is used)`);
    return Boolean(existing);
  };
  /** OpenAI skills name their icons and turn off automatic use in agents/openai.yaml. */
  const openAiYaml = async (folder: string) => {
    const file = await inspect(folder === "." ? "agents/openai.yaml" : `${folder}/agents/openai.yaml`);
    return file?.info.isFile() ? readFile(file) : "";
  };
  const appendSkill = async (entry: Inspected, fallback: string, requireFrontmatter: boolean, folder?: string) => {
    const item = await readMarkdown(entry, fallback, requireFrontmatter).catch((error: unknown) => {
      if (!openai || !(error instanceof ContentError)) throw error;
      // As in skill discovery, one unusable skill does not block the others.
      ignore(error.message);
      return undefined;
    });
    if (!item) return;
    const name = (folder ? componentId(item.name) : undefined) ?? componentId(fallback);
    if (!name) { ignore(entry.relative); return; }
    const skillId = `${id}:${name}`;
    if (duplicateSkill(skillId, entry.relative)) return;
    const yaml = openai && folder ? await openAiYaml(folder) : "";
    // OpenAI plugins may share icons between skills; any file inside the plugin is allowed.
    const iconPath = folder ? await findSkillIcon(realRoot, folder, yaml) : undefined;
    const explicitOnly = item.explicitOnly ||
      /^policy:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+allow_implicit_invocation:\s*false\s*(?:#.*)?$/m.test(yaml);
    skills.push({
      id: skillId, name: item.name, description: item.description, instructions: item.instructions, enabled: true,
      ...(item.tags.length ? { tags: item.tags } : {}), ...(item.paths ? { paths: item.paths } : {}),
      sourcePath: entry.relative, allowImplicit: !explicitOnly, pluginId: id,
      ...(iconPath ? { iconPath } : {}), ...(item.argumentHint ? { argumentHint: item.argumentHint } : {}),
    });
  };
  /** A skill folder (with SKILL.md), a folder of skill folders, or a SKILL.md file. */
  const loadSkills = async (relative: string, explicit: boolean) => {
    const entry = await inspect(relative);
    if (!entry) { if (explicit) ignore(`manifest.skills: ${relative}`); return; }
    if (entry.info.isFile()) {
      const folder = path.posix.dirname(relative);
      await appendSkill(entry, path.posix.basename(folder === "." ? id : folder), true, folder);
      return;
    }
    const own = await inspect(`${relative}/SKILL.md`);
    if (own?.info.isFile()) { await appendSkill(own, path.posix.basename(relative), true, relative); return; }
    for (const name of await listDirectory(entry)) {
      if (name.startsWith(".")) continue;
      const child = await inspect(`${relative}/${name}`);
      if (!child?.info.isDirectory()) continue;
      const file = await inspect(`${relative}/${name}/SKILL.md`);
      if (file?.info.isFile()) await appendSkill(file, name, true, child.relative);
    }
  };
  /** A Markdown file or a folder of Markdown files. */
  const markdownFiles = async (relative: string, label: string, explicit: boolean): Promise<Inspected[]> => {
    const entry = await inspect(relative);
    if (!entry) { if (explicit) ignore(`${label}: ${relative}`); return []; }
    if (entry.info.isFile()) {
      if (!relative.endsWith(".md")) throw new ComponentError(`Claude plugin ${label} entries must be Markdown files: ${relative}`);
      return [entry];
    }
    const files: Inspected[] = [];
    for (const name of await listDirectory(entry)) {
      if (!name.endsWith(".md") || name.startsWith(".")) continue;
      const file = await inspect(`${relative}/${name}`);
      if (file?.info.isFile()) files.push(file);
    }
    return files;
  };
  const appendCommand = async (entry: Inspected) => {
    const fallback = path.posix.basename(entry.relative, ".md");
    const name = componentId(fallback);
    if (!name) { ignore(entry.relative); return; }
    const skillId = `${id}:${name}`;
    if (duplicateSkill(skillId, entry.relative)) return;
    const item = await readMarkdown(entry, fallback, false);
    skills.push({
      id: skillId, name: item.name, description: item.description, instructions: item.instructions, enabled: true,
      ...(item.tags.length ? { tags: item.tags } : {}), ...(item.paths ? { paths: item.paths } : {}),
      sourcePath: entry.relative, allowImplicit: !item.explicitOnly, pluginId: id,
      ...(item.argumentHint ? { argumentHint: item.argumentHint } : {}),
    });
  };
  const agentFiles = new Set<string>();
  const appendAgent = async (entry: Inspected) => {
    const fallback = path.posix.basename(entry.relative, ".md");
    const item = await readMarkdown(entry, fallback, false);
    const name = componentId(item.name) ?? componentId(fallback);
    if (!name) { ignore(entry.relative); return; }
    const agentName = `${id}:${name}`;
    if (agents.some((agent) => agent.name === agentName)) {
      if (!agentFiles.has(entry.relative)) ignore(`${entry.relative} (duplicate name)`);
      return;
    }
    agentFiles.add(entry.relative);
    const allowedTools = item.tools ? mapClaudeTools(item.tools) : undefined;
    const readOnly = allowedTools !== undefined && allowedTools.every((tool) => READ_ONLY_TOOLS.has(tool));
    const canDelegate = Boolean(item.tools?.some((tool) => tool === "Agent" || tool === "Task"));
    agents.push({
      name: agentName, prompt: item.instructions, description: item.description || item.name,
      ...(allowedTools ? { allowedTools } : {}), ...(readOnly ? { permissionMode: "plan" as const } : {}),
      ...(item.color ? { color: item.color } : {}), ...(item.omitClaudeMd ? { omitClaudeMd: true } : {}),
      ...(canDelegate ? { canDelegate: true } : {}), pluginId: id,
    });
  };

  // Skills: default folder, root SKILL.md (single-skill plugins), then manifest entries.
  const defaultSkills = await inspect("skills");
  if (defaultSkills?.info.isDirectory()) await loadSkills("skills", false);
  else if (defaultSkills) throw new ComponentError("Claude plugin skills must be a folder.");
  const rootSkill = await inspect("SKILL.md");
  if (!skills.length && rootSkill?.info.isFile()) {
    const item = await readMarkdown(rootSkill, id, true);
    skills.push({ id: `${id}:${id}`, name: item.name, description: item.description, instructions: item.instructions, enabled: true,
      ...(item.tags.length ? { tags: item.tags } : {}), ...(item.paths ? { paths: item.paths } : {}),
      sourcePath: "SKILL.md", allowImplicit: !item.explicitOnly, pluginId: id,
      ...(item.argumentHint ? { argumentHint: item.argumentHint } : {}) });
  }
  for (const relative of manifestPaths("skills")) await loadSkills(relative, true);
  for (const relative of openai ? [] : ["commands", ...manifestPaths("commands")]) {
    for (const entry of await markdownFiles(relative, "manifest.commands", relative !== "commands")) await appendCommand(entry);
  }
  for (const relative of openai ? [] : ["agents", ...manifestPaths("agents")]) {
    for (const entry of await markdownFiles(relative, "manifest.agents", relative !== "agents")) await appendAgent(entry);
  }
  if (skills.length > CLAUDE_LIMITS.skills || agents.length > CLAUDE_LIMITS.agents) {
    throw new ComponentError(`Claude plugins support up to ${CLAUDE_LIMITS.skills} skills and commands and ${CLAUDE_LIMITS.agents} agents.`);
  }

  // Hooks: hooks/hooks.json plus manifest.hooks (paths or an inline object).
  const hookSources: Array<{ label: string; value: unknown }> = [];
  const defaultHooks = await inspect("hooks/hooks.json");
  if (openai) {
    // Not part of the OpenAI format, or (hooks) outside what Penguin imports from it.
    if (defaultHooks) ignore("hooks/hooks.json (lifecycle hooks are not imported from OpenAI plugins)");
    for (const folder of ["commands", "agents"]) {
      if ((await markdownFiles(folder, folder, false)).length) ignore(`${folder} (not part of the OpenAI plugin format)`);
    }
  } else if (defaultHooks?.info.isFile()) hookSources.push({ label: "hooks", value: await readJson(defaultHooks) });
  if (record(manifest.hooks)) hookSources.push({ label: "manifest.hooks", value: manifest.hooks });
  else {
    for (const relative of manifestPaths("hooks")) {
      if (relative === "hooks/hooks.json") continue;
      const entry = await inspect(relative);
      if (!entry?.info.isFile()) { ignore(`manifest.hooks: ${relative}`); continue; }
      hookSources.push({ label: relative, value: await readJson(entry) });
    }
  }
  for (const { label, value } of hookSources) {
    const before = hooks.length;
    const events = record(value) && record(value.hooks) ? value.hooks : record(value) && !("hooks" in value) ? value : undefined;
    if (!events) { ignore(label); continue; }
    for (const [event, groups] of Object.entries(events)) {
      if (event === "description") continue;
      const target = CLAUDE_EVENTS[event];
      if (!target) { ignore(`${label}.${event}`); continue; }
      if (!Array.isArray(groups)) { ignore(`${label}.${event}`); continue; }
      groups.forEach((group: unknown, groupIndex) => {
        const where = `${label}.${event}[${groupIndex}]`;
        if (!record(group) || !Array.isArray(group.hooks)) { ignore(where); return; }
        const rawMatcher = typeof group.matcher === "string" ? group.matcher.trim() : "";
        let matcher: string | undefined;
        if (TOOL_EVENTS.has(event)) {
          if (rawMatcher && rawMatcher !== "*" && rawMatcher !== ".*" && !isSafeHookMatcher(rawMatcher)) {
            ignore(`${where} (unsafe matcher)`);
            return;
          }
          matcher = translateClaudeMatcher(rawMatcher);
        } else if (event === "SessionStart" || event === "PreCompact") {
          // Penguin starts fresh sessions and compacts automatically; other sources never fire.
          const source = event === "SessionStart" ? "startup" : "auto";
          if (rawMatcher && rawMatcher !== "*" && !rawMatcher.split("|").map((item) => item.trim()).includes(source)) {
            ignore(`${where} (matcher ${rawMatcher.slice(0, 60)})`);
            return;
          }
        } else if (rawMatcher && rawMatcher !== "*") matcher = rawMatcher;
        if (matcher !== undefined) {
          if (matcher.length > 400) { ignore(`${where} (matcher too long)`); return; }
          try { new RegExp(matcher); } catch { ignore(`${where} (invalid matcher)`); return; }
          if (!isSafeHookMatcher(matcher)) { ignore(`${where} (unsafe matcher)`); return; }
        }
        group.hooks.forEach((hook: unknown, hookIndex) => {
          const at = `${where}.hooks[${hookIndex}]`;
          if (!record(hook) || hook.type !== "command") { ignore(`${at} (type ${record(hook) ? String(hook.type) : "invalid"})`); return; }
          if (hook.asyncRewake !== undefined) { ignore(`${at} (asyncRewake)`); return; }
          if (hook.if !== undefined) { ignore(`${at} (if)`); return; }
          const command = text(hook.command, 4000);
          if (!command) { ignore(`${at} (command)`); return; }
          const seconds = typeof hook.timeout === "number" && Number.isFinite(hook.timeout) ? hook.timeout : 60;
          hooks.push({ event: target, command, ...(matcher ? { matcher } : {}),
            timeoutMs: Math.min(60_000, Math.max(50, Math.round(seconds * 1000))), pluginId: id, claudeEvent: event });
        });
      });
    }
    if (hooks.length === before) ignore(label);
  }
  if (hooks.length > CLAUDE_LIMITS.hooks) throw new ComponentError(`Claude plugins support up to ${CLAUDE_LIMITS.hooks} hooks.`);

  // MCP servers: .mcp.json (mcp.json in portable plugins) plus manifest.mcpServers (paths or an inline object).
  const mcpSources: Array<{ label: string; value: unknown }> = [];
  const mcpFile = openai?.mcpFile ?? ".mcp.json";
  const defaultMcp = await inspect(mcpFile);
  if (defaultMcp?.info.isFile()) mcpSources.push({ label: mcpFile, value: await readJson(defaultMcp) });
  if (record(manifest.mcpServers)) mcpSources.push({ label: "manifest.mcpServers", value: manifest.mcpServers });
  else {
    for (const relative of manifestPaths("mcpServers")) {
      if (relative === mcpFile) continue;
      const entry = await inspect(relative);
      if (!entry?.info.isFile()) { ignore(`manifest.mcpServers: ${relative}`); continue; }
      mcpSources.push({ label: relative, value: await readJson(entry) });
    }
  }
  const stringRecord = (value: unknown, max: number): Record<string, string> | undefined | false => {
    if (value === undefined) return undefined;
    if (!record(value) || Object.keys(value).length > max) return false;
    const result: Record<string, string> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(key) || typeof item !== "string" || item.length > 4000 || item.includes("\0")) return false;
      result[key] = item;
    }
    return result;
  };
  /** Report OpenAI server settings Penguin does not apply; false when the server cannot be used at all. */
  const openAiServer = (server: Record<string, unknown>, where: string): boolean => {
    if (server.enabled === false) { ignore(`${where} (disabled by the plugin)`); return false; }
    const extension = record(server.extensions) ? server.extensions["com.openai"] : undefined;
    if (record(extension) && extension.urlTemplates !== undefined) {
      ignore(`${where} (URL templates need a customer-specific address)`);
      return false;
    }
    const auth = record(extension) && record(extension.auth) ? extension.auth.type : undefined;
    if (auth === "oauth" || auth === "mixed" || auth === "api_key" || server.oauth !== undefined) {
      ignore(`${where} authentication (${auth === "mixed" ? "only anonymous access works" : "sign-in is not supported for plugin servers; add the server under MCP servers to sign in"})`);
    }
    // Never forward the user's environment or credentials because a plugin names them.
    for (const key of ["env_vars", "bearer_token_env_var", "env_http_headers"]) {
      if (server[key] !== undefined) ignore(`${where}.${key} (environment variables are not forwarded to plugin servers)`);
    }
    return true;
  };
  /**
   * OpenAI servers may name plugin files relative to `cwd`. The sandbox only
   * starts servers in the project, so those paths become plugin-rooted.
   */
  const pluginPaths = async (command: string, args: string[], cwd: unknown) => {
    const root = "${PLUGIN_ROOT}";
    let base = "";
    if (cwd !== undefined && cwd !== "." && cwd !== "./" && cwd !== root) {
      if (typeof cwd !== "string") return undefined;
      try { base = relativePath(cwd.startsWith(`${root}/`) ? cwd.slice(root.length + 1) : cwd); } catch { return undefined; }
    }
    const resolve = (value: string) => {
      const relative = path.posix.normalize(path.posix.join(base, value));
      return relative === ".." || relative.startsWith("../") ? undefined : relative;
    };
    const rooted = async (value: string) => {
      if (!value.startsWith("./")) return value;
      const relative = resolve(value);
      return relative && relative !== "./" && await inspect(relative.replace(/\/+$/, "")) ? `${root}/${relative}` : value;
    };
    if (/^\.\.?\//.test(command)) {
      const relative = resolve(command);
      if (!relative || !(await inspect(relative))?.info.isFile()) return undefined;
      command = `${root}/${relative}`;
    }
    return { command, args: await Promise.all(args.map(rooted)) };
  };
  for (const { label, value } of mcpSources) {
    const servers = record(value) && record(value.mcpServers) ? value.mcpServers : record(value) ? value : undefined;
    if (!servers) { ignore(label); continue; }
    for (const [serverName, server] of Object.entries(servers)) {
      const where = `${label}.${serverName}`;
      const slug = componentId(serverName);
      if (!slug || !record(server)) { ignore(where); continue; }
      if (mcpServers.some((item) => item.pluginServer === serverName)) { ignore(`${where} (duplicate)`); continue; }
      let name = `plugin-${id}-${slug}`.slice(0, 63).replace(/-+$/, "");
      // Different servers ("a_b" and "a-b", or long names) can shorten to the same name.
      if (mcpServers.some((item) => item.name === name)) name = distinctServerName(name, id, serverName);
      const type = typeof server.type === "string" ? server.type : server.url !== undefined ? "http" : "stdio";
      if (openai && !openAiServer(server, where)) continue;
      if (type === "sse") { ignore(`${where} (${SSE_UNSUPPORTED})`); continue; }
      if (type === "http" || type === "streamable-http") {
        const url = text(server.url, 2000);
        const headers = stringRecord(server.headers ?? (openai ? server.http_headers : undefined), 32);
        let valid = false;
        try { const parsed = new URL(url ?? ""); valid = parsed.protocol === "http:" || parsed.protocol === "https:"; } catch { valid = false; }
        if (!url || !valid || headers === false) { ignore(`${where} (url)`); continue; }
        mcpServers.push({ name, pluginServer: serverName, transport: "http", url, ...(headers ? { headers } : {}) });
      } else if (type === "stdio") {
        let command = text(server.command, 4000);
        let args = server.args === undefined ? undefined
          : Array.isArray(server.args) && server.args.length <= 64 && server.args.every((arg) => typeof arg === "string" && arg.length <= 4000 && !arg.includes("\0"))
            ? server.args as string[] : false;
        const env = stringRecord(server.env, 64);
        if (!command || command.includes("\0") || args === false || env === false) { ignore(`${where} (command)`); continue; }
        if (openai) {
          const local = await pluginPaths(command, args ?? [], server.cwd);
          if (!local) { ignore(`${where} (cwd or command must stay inside the plugin)`); continue; }
          if (server.cwd !== undefined) ignore(`${where}.cwd (the server runs in the project folder; ./ paths still point into the plugin)`);
          command = local.command;
          args = args && local.args;
        }
        mcpServers.push({ name, pluginServer: serverName, transport: "stdio", command,
          ...(args ? { args: [...args] } : {}), ...(env ? { env } : {}) });
      } else ignore(`${where} (type ${type.slice(0, 20)})`);
    }
  }
  if (mcpServers.length > CLAUDE_LIMITS.mcpServers) throw new ComponentError(`Claude plugins support up to ${CLAUDE_LIMITS.mcpServers} MCP servers.`);

  if (!openai) for (const key of ["lspServers", "monitors", "outputStyles"]) if (Object.hasOwn(manifest, key)) ignore(`manifest.${key}`);
  if (!openai && await inspect(".lsp.json")) ignore(".lsp.json");

  const iconPath = await firstIcon([manifest.icon, manifest.logo, ".claude-plugin/icon.png", ".claude-plugin/icon.svg",
    "assets/icon.svg", "assets/icon.png"]);
  const metadata: PluginMetadata = { ...pluginMetadata(manifest), ...(iconPath ? { iconPath } : {}) };
  return { skills, agents, hooks, mcpServers, ignored, metadata };
}
