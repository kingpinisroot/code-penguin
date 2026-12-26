// PENGUIN: path-scoped instruction rules.
// Rules are Markdown files with optional YAML frontmatter, loaded from
//   <workspace>/.penguin/rules/*.md   (project, only when project instruction
//                                      files are enabled)
//   <penguinHome>/rules/*.md          (user)
// Activation modes:
//   always  - always in the system prompt (default without `paths`)
//   path    - in the prompt once a touched file matches `paths` (default with `paths`)
//   agent   - only the description is listed; the model reads the body with loadRule
//   manual  - only when explicitly requested by ID (for example `/rule <id>`)
// Cursor-style `globs` and `alwaysApply` keys are accepted as aliases.

import { readTextFile } from "../util/fsx.js";
import fs from "node:fs/promises";
import path from "node:path";
import type { ChatMessage } from "../llm/provider.js";
import { matchesAnyGlob, compileGlob, normalizeRelativePath } from "../util/glob.js";

export type RuleActivation = "always" | "path" | "agent" | "manual";
export const RULE_ACTIVATIONS: readonly RuleActivation[] = ["always", "path", "agent", "manual"];

export interface InstructionRule {
  /** Stable ID: "<scope>:<file stem>". */
  id: string;
  name: string;
  description: string;
  activation: RuleActivation;
  paths: string[];
  body: string;
  scope: "project" | "user";
  /** Display label relative to its root, never an absolute host path. */
  source: string;
}

export interface LoadRulesOptions {
  workspace: string;
  penguinHome?: string;
  /** Project rules follow the same switch as AGENTS.md/PENGUIN.md. */
  readProject?: boolean;
  isPathDenied?: (absolutePath: string) => boolean;
}

export const RULE_LIMITS = { files: 64, fileBytes: 32 * 1024, inlineBytes: 64 * 1024 } as const;

const STEM = /^[a-z0-9][a-z0-9._-]{0,62}$/i;

function scalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try { return JSON.parse(trimmed); } catch { return trimmed.slice(1, -1); }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) return trimmed.slice(1, -1).replace(/''/g, "'");
  return trimmed.replace(/\s+#.*$/, "").trim();
}

/** Parse the small YAML subset rules and skills use: scalars, inline lists and block lists. */
export function parseFrontmatter(content: string): { data: Record<string, string | string[]>; body: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/);
  const data: Record<string, string | string[]> = Object.create(null);
  if (!match) return { data, body: content.trim() };
  const lines = match[1].split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const entry = lines[index].match(/^([A-Za-z][\w-]*):(?:\s*(.*))?$/);
    if (!entry) continue;
    const [, key, raw = ""] = entry;
    const value = raw.trim();
    if (!value) {
      const items: string[] = [];
      while (index + 1 < lines.length && /^\s+-\s*/.test(lines[index + 1])) items.push(scalar(lines[++index].replace(/^\s+-\s*/, "")));
      data[key] = items;
    } else if (value.startsWith("[") && value.endsWith("]")) {
      data[key] = value.slice(1, -1).split(",").map(scalar).filter(Boolean);
    } else data[key] = scalar(value);
  }
  return { data, body: content.slice(match[0].length).trim() };
}

/** Normalize `paths`/`globs` frontmatter into validated glob strings. */
export function frontmatterPaths(data: Record<string, string | string[]>): string[] {
  const raw = data.paths ?? data.globs;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const paths: string[] = [];
  for (const item of list.map((entry) => entry.trim()).filter(Boolean).slice(0, 32)) {
    try { compileGlob(item); paths.push(item); } catch { /* Skip invalid patterns rather than widening the scope. */ }
  }
  return paths;
}

export function parseRule(content: string, stem: string, scope: InstructionRule["scope"], source: string): InstructionRule {
  const { data, body } = parseFrontmatter(content);
  const paths = frontmatterPaths(data);
  const requested = typeof data.activation === "string" ? data.activation.trim().toLowerCase() : undefined;
  let activation: RuleActivation;
  if (requested && (RULE_ACTIVATIONS as readonly string[]).includes(requested)) activation = requested as RuleActivation;
  else if (data.alwaysApply === "true") activation = "always";
  else activation = paths.length ? "path" : "always";
  // A path rule without patterns could never activate; treat it as manual rather than always.
  if (activation === "path" && !paths.length) activation = "manual";
  const description = typeof data.description === "string" ? data.description.trim().slice(0, 500) : "";
  if (activation === "agent" && !description) activation = "manual";
  const name = typeof data.name === "string" && data.name.trim() ? data.name.trim().slice(0, 80) : stem;
  return { id: `${scope}:${stem}`, name, description, activation, paths, body, scope, source };
}

async function readBounded(file: string): Promise<string | undefined> {
  const info = await fs.lstat(file).catch(() => undefined);
  // Hard links and symlinks could expose files from elsewhere on the host.
  if (!info?.isFile() || info.nlink > 1 || info.size > RULE_LIMITS.fileBytes) return undefined;
  return readTextFile(file, { strictPath: true, maxBytes: RULE_LIMITS.fileBytes }).catch(() => undefined);
}

async function rulesIn(directory: string, scope: InstructionRule["scope"], label: string, options: LoadRulesOptions) {
  const info = await fs.lstat(directory).catch(() => undefined);
  if (!info?.isDirectory() || info.isSymbolicLink()) return [];
  const names = (await fs.readdir(directory).catch(() => [] as string[])).filter((name) => name.endsWith(".md")).sort();
  const rules: InstructionRule[] = [];
  for (const name of names.slice(0, RULE_LIMITS.files)) {
    const stem = name.slice(0, -3);
    const file = path.join(directory, name);
    if (!STEM.test(stem) || options.isPathDenied?.(file)) continue;
    const content = await readBounded(file);
    if (content === undefined) continue;
    const rule = parseRule(content, stem, scope, `${label}/${name}`);
    if (rule.body) rules.push(rule);
  }
  return rules;
}

/** Load rules from their current source on disk. Called at run start and after compaction. */
export async function loadRules(options: LoadRulesOptions): Promise<InstructionRule[]> {
  const project = options.readProject === false ? []
    : await rulesIn(path.join(options.workspace, ".penguin", "rules"), "project", ".penguin/rules", options);
  const user = options.penguinHome ? await rulesIn(path.join(options.penguinHome, "rules"), "user", "~penguin/rules", options) : [];
  return [...project, ...user];
}

export interface RuleSelection {
  /** Rules whose body is placed in the system prompt, in load order. */
  inline: InstructionRule[];
  /** Agent-requested rules: listed by description, readable through loadRule. */
  requestable: InstructionRule[];
  /** Inline rules dropped because the inline byte budget was exhausted. */
  omitted: string[];
}

export function workspaceRelative(workspace: string, file: string): string | undefined {
  const relative = path.isAbsolute(file) ? path.relative(workspace, file) : file;
  const normalized = normalizeRelativePath(relative);
  if (!normalized || normalized === ".." || normalized.startsWith("../")) return undefined;
  return normalized;
}

/**
 * Choose the rules for the prompt. `activePaths` lists the touched files, oldest first: when the active rules exceed the inline
 * budget, rules for every request stay first, then those of the files touched last.
 */
export function selectRules(
  rules: readonly InstructionRule[],
  activePaths: Iterable<string>,
  manual: readonly string[] = [],
): RuleSelection {
  const touched = [...activePaths].map(normalizeRelativePath);
  // Compiled once per rule: a long chat has touched many files.
  const lastMatch = (patterns: readonly string[]) => {
    const globs = patterns.map((pattern) => compileGlob(pattern));
    return touched.findLastIndex((file) => globs.some((glob) => glob.test(file)));
  };
  const requested = new Set(manual);
  const active: Array<{ rule: InstructionRule; touchedAt: number }> = [];
  const requestable: InstructionRule[] = [];
  for (const rule of rules) {
    const touchedAt = requested.has(rule.id) || rule.activation === "always" ? touched.length
      : rule.activation === "path" ? lastMatch(rule.paths) : -1;
    if (touchedAt >= 0) active.push({ rule, touchedAt });
    else if (rule.activation === "agent") requestable.push(rule);
  }
  const omitted = new Set<string>();
  let bytes = 0;
  for (const { rule } of [...active].sort((a, b) => b.touchedAt - a.touchedAt)) {
    const size = Buffer.byteLength(rule.body);
    if (bytes + size > RULE_LIMITS.inlineBytes) omitted.add(rule.id);
    else bytes += size;
  }
  return { inline: active.map(({ rule }) => rule).filter(({ id }) => !omitted.has(id)), requestable, omitted: [...omitted] };
}

/** True when a path-scoped skill or rule applies to any touched path. Unscoped entries always apply. */
export function pathScopeMatches(paths: readonly string[] | undefined, activePaths: Iterable<string>): boolean {
  if (!paths?.length) return true;
  for (const file of activePaths) if (matchesAnyGlob(file, paths)) return true;
  return false;
}

export function loadRuleTool(args: unknown, rules: readonly InstructionRule[] = []) {
  const id = args && typeof args === "object" ? (args as { id?: unknown }).id : undefined;
  const rule = rules.find((item) => item.id === id && item.activation === "agent");
  if (!rule) throw new Error("Choose an agent-requested rule ID from the system prompt.");
  return { id: rule.id, name: rule.name, source: rule.source, instructions: rule.body };
}

/** Collect workspace-relative paths a tool call touches (inputs only, never results). */
export function touchedPaths(tool: string, args: Record<string, unknown>, workspace: string): string[] {
  const found: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== "string" || !value || value.length > 4096) return;
    const relative = workspaceRelative(workspace, value);
    if (relative) found.push(relative);
  };
  if (["readFile", "writeFile", "editFile", "listFiles", "glob", "grep"].includes(tool)) add(args.path);
  if (tool === "applyPatch" && typeof args.patch === "string") {
    for (const match of args.patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) add(match[1].trim());
  }
  return found;
}

/**
 * Workspace paths that earlier messages of a chat worked on, oldest first: attached files and the paths of successful calls.
 * A continued chat starts with them, so its system prompt keeps the instructions its last request had.
 */
export function historyPaths(messages: readonly ChatMessage[], workspace: string): string[] {
  const paths = new Set<string>();
  const note = (files: readonly string[]) => { for (const file of files) { paths.delete(file); paths.add(file); } };
  let calls = new Map<string, string[]>();
  for (const message of messages) {
    if (message.role === "assistant") {
      calls = new Map(message.toolCalls?.map((call) => [call.id, touchedPaths(call.name, call.args, workspace)]));
    } else if (message.role === "tool") {
      // Failed, skipped and interrupted calls are stored as {"error":…}; they activate nothing in a run either.
      if (!message.content.startsWith('{"error":')) note(calls.get(message.toolCallId ?? "") ?? []);
    } else note((message.attachments ?? []).flatMap((source) => workspaceRelative(workspace, source.path) ?? []));
  }
  return [...paths];
}
