// PENGUIN: reviewer definitions and folder-scoped REVIEW.md instructions.
//
// Reviewer definitions: <workspace>/.penguin/reviewers/<name>.md (project)
// and <penguinHome>/reviewers/<name>.md (user), Markdown with frontmatter.
// REVIEW.md: <penguinHome>/REVIEW.md, then <workspace>/REVIEW.md and
// <workspace>/<dir>/REVIEW.md for the folders of reviewed files, shallow to
// deep. Every file is read without following symlinks, bounded and checked
// against the sandbox deny list (project files) before use.
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { parseFrontmatter } from "../context/rules.js";
import { globToRegExp, matchesAnyGlob } from "../util/glob.js";
import { REVIEW_LIMITS } from "./findings.js";

export const REVIEW_TOOLS = ["readFile", "glob", "grep", "listFiles"] as const;
export type ReviewTool = typeof REVIEW_TOOLS[number];

export const INSTRUCTION_LIMITS = Object.freeze({
  fileBytes: 32 * 1024,
  bodyBytes: 16 * 1024,
  definitionsPerScope: 32,
  maxTurns: 40,
  reviewFiles: 16,
  reviewBytes: 64 * 1024,
  directories: 512,
});

export interface ReviewerDefinition {
  id: string;
  name: string;
  description: string;
  scope: "builtin" | "project" | "user";
  /** Display label; never an absolute host path. */
  source: string | null;
  paths: string[];
  tools: ReviewTool[];
  maxTurns: number;
  instructions: string;
}

export interface InvalidReviewer { id: string | null; source: string; error: string }

export const DEFAULT_REVIEWER: ReviewerDefinition = Object.freeze({
  id: "default",
  name: "Code review",
  description: "Correctness, security, data loss, concurrency, error handling and regressions in the changed code",
  scope: "builtin",
  source: null,
  paths: [],
  tools: [...REVIEW_TOOLS],
  maxTurns: REVIEW_LIMITS.maxTurns,
  instructions: [
    "Look for defects the changes introduce or expose: wrong logic, unhandled errors and edge cases, broken invariants,",
    "security weaknesses (injection, path traversal, missing authorization, secret leaks, unsafe deserialization),",
    "data loss, races and resource leaks, and regressions in existing callers. Read surrounding code and callers when",
    "you need them to confirm a problem. Prefer a few well-supported findings over speculation; skip style nits.",
  ].join(" "),
}) as ReviewerDefinition;

const STEM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** Read a small regular file without following symlinks; undefined with a reason when unusable. */
async function readSafe(file: string, limit: number): Promise<{ text: string } | { error: string }> {
  const info = await fs.lstat(file).catch(() => undefined);
  if (!info) return { error: "The file cannot be read." };
  if (info.isSymbolicLink()) return { error: "Symlinks are not allowed." };
  if (!info.isFile()) return { error: "Not a regular file." };
  if (info.nlink > 1) return { error: "Files with multiple hard links are not allowed." };
  if (info.size > limit) return { error: `The file is larger than ${limit} bytes.` };
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== info.ino || opened.size > limit) return { error: "The file changed while it was read." };
    const bytes = await handle.readFile();
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, "") };
  } catch (error) {
    return { error: error instanceof TypeError ? "The file is not valid UTF-8." : "The file cannot be read." };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** True when every component from `root` down to `directory` is a real directory (no symlinks). */
async function realDirectoryChain(root: string, directory: string): Promise<boolean> {
  const relative = path.relative(root, directory);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  let current = root;
  const rootInfo = await fs.lstat(root).catch(() => undefined);
  if (!rootInfo?.isDirectory()) return false;
  for (const part of relative ? relative.split(path.sep) : []) {
    current = path.join(current, part);
    const info = await fs.lstat(current).catch(() => undefined);
    if (!info?.isDirectory() || info.isSymbolicLink()) return false;
  }
  return true;
}

function listOf(value: string | string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return (Array.isArray(value) ? value : value.split(",")).map((item) => item.trim()).filter(Boolean);
}

/** Parse and validate one reviewer definition file. */
export function parseReviewerDefinition(content: string, stem: string, scope: "project" | "user", source: string):
  ReviewerDefinition | InvalidReviewer {
  const id = `${scope}:${stem}`;
  const invalid = (error: string): InvalidReviewer => ({ id, source, error });
  const { data, body } = parseFrontmatter(content);
  const name = data.name === undefined ? stem : typeof data.name === "string" ? data.name.trim() : "";
  if (!name || name.length > 80) return invalid("name must be 1 to 80 characters.");
  const description = data.description === undefined ? "" : typeof data.description === "string" ? data.description.trim() : null;
  if (description === null || description.length > 500) return invalid("description must be at most 500 characters.");
  const paths = listOf(data.paths ?? data.globs) ?? [];
  if (paths.length > 32) return invalid("paths may list at most 32 globs.");
  for (const pattern of paths) {
    try { globToRegExp(pattern); } catch { return invalid(`Invalid glob in paths: ${pattern.slice(0, 80)}`); }
  }
  const tools = listOf(data.tools) ?? [...REVIEW_TOOLS];
  if (!tools.length) return invalid("tools must list at least one tool.");
  const unknown = tools.find((tool) => !(REVIEW_TOOLS as readonly string[]).includes(tool));
  if (unknown) return invalid(`Reviewers can only use ${REVIEW_TOOLS.join(", ")}; ${unknown.slice(0, 40)} is not allowed.`);
  let maxTurns: number = REVIEW_LIMITS.maxTurns;
  if (data.maxTurns !== undefined) {
    const value = typeof data.maxTurns === "string" && /^\d{1,3}$/.test(data.maxTurns) ? Number(data.maxTurns) : NaN;
    if (!Number.isInteger(value) || value < 1 || value > INSTRUCTION_LIMITS.maxTurns) {
      return invalid(`maxTurns must be an integer from 1 to ${INSTRUCTION_LIMITS.maxTurns}.`);
    }
    maxTurns = value;
  }
  if (!body) return invalid("The definition needs instructions after the frontmatter.");
  if (Buffer.byteLength(body) > INSTRUCTION_LIMITS.bodyBytes) return invalid(`Instructions must be at most ${INSTRUCTION_LIMITS.bodyBytes} bytes.`);
  return { id, name, description, scope, source, paths, tools: [...new Set(tools)] as ReviewTool[], maxTurns, instructions: body };
}

async function definitionsIn(directory: string, root: string, scope: "project" | "user", label: string,
  isDenied: ((file: string) => boolean) | undefined) {
  const reviewers: ReviewerDefinition[] = [];
  const invalid: InvalidReviewer[] = [];
  if (!await realDirectoryChain(root, directory)) return { reviewers, invalid };
  const names = (await fs.readdir(directory).catch(() => [] as string[])).filter((name) => name.endsWith(".md")).sort();
  for (const [index, name] of names.entries()) {
    const stem = name.slice(0, -3);
    const source = `${label}/${name}`;
    if (!STEM.test(stem)) { invalid.push({ id: null, source, error: "The file name must be a letter or digit followed by letters, digits, '.', '_' or '-'." }); continue; }
    if (index >= INSTRUCTION_LIMITS.definitionsPerScope) {
      invalid.push({ id: `${scope}:${stem}`, source, error: `Only ${INSTRUCTION_LIMITS.definitionsPerScope} reviewer definitions are read per scope.` });
      continue;
    }
    const file = path.join(directory, name);
    if (isDenied?.(file)) { invalid.push({ id: `${scope}:${stem}`, source, error: "This path is protected." }); continue; }
    const read = await readSafe(file, INSTRUCTION_LIMITS.fileBytes);
    if ("error" in read) { invalid.push({ id: `${scope}:${stem}`, source, error: read.error }); continue; }
    const parsed = parseReviewerDefinition(read.text, stem, scope, source);
    if ("error" in parsed) invalid.push(parsed);
    else reviewers.push(parsed);
  }
  return { reviewers, invalid };
}

export interface ReviewSourceOptions {
  workspace: string;
  penguinHome?: string;
  /** Project instruction files (AGENTS.md, rules) are enabled. */
  readProject: boolean;
  isDenied: (absolutePath: string) => boolean;
}

/** Built-in, project and user reviewers, plus definitions that failed validation. */
export async function discoverReviewers(options: ReviewSourceOptions): Promise<{ reviewers: ReviewerDefinition[]; invalid: InvalidReviewer[] }> {
  const root = await fs.realpath(options.workspace).catch(() => options.workspace);
  const project = options.readProject
    ? await definitionsIn(path.join(root, ".penguin", "reviewers"), root, "project", ".penguin/reviewers", options.isDenied)
    : { reviewers: [], invalid: [] };
  // The Penguin home is the user's own configuration; the workspace deny list does not apply to it.
  const user = options.penguinHome
    ? await definitionsIn(path.join(options.penguinHome, "reviewers"), options.penguinHome, "user", "~penguin/reviewers", undefined)
    : { reviewers: [], invalid: [] };
  return { reviewers: [DEFAULT_REVIEWER, ...project.reviewers, ...user.reviewers], invalid: [...project.invalid, ...user.invalid] };
}

export interface ReviewInstruction {
  source: string;
  /** Reviewed files it applies to. */
  files: number;
  body: string;
}

const EXCLUDED_FOR_INSTRUCTIONS = (segment: string, excluded: ReadonlySet<string>) => segment === ".git" || excluded.has(segment);

/**
 * REVIEW.md files that apply to the reviewed paths, in precedence order:
 * user file, then workspace files by depth (root first) and path.
 */
export async function loadReviewInstructions(options: ReviewSourceOptions & {
  files: readonly string[];
  excludedDirectories: ReadonlySet<string>;
}): Promise<{ instructions: ReviewInstruction[]; omitted: number }> {
  const candidates: Array<{ source: string; absolute: string; directory: string; depth: number; user: boolean }> = [];
  if (options.penguinHome) {
    candidates.push({ source: "~penguin/REVIEW.md", absolute: path.join(options.penguinHome, "REVIEW.md"), directory: "", depth: -1, user: true });
  }
  const root = await fs.realpath(options.workspace).catch(() => undefined);
  if (options.readProject && root) {
    const directories = new Set<string>();
    for (const file of options.files) {
      const parts = file.split("/").slice(0, -1);
      for (let depth = 0; depth <= parts.length && directories.size < INSTRUCTION_LIMITS.directories; depth++) {
        directories.add(parts.slice(0, depth).join("/"));
      }
    }
    for (const directory of directories) {
      if (directory.split("/").some((segment) => segment && EXCLUDED_FOR_INSTRUCTIONS(segment, options.excludedDirectories))) continue;
      const source = directory ? `${directory}/REVIEW.md` : "REVIEW.md";
      candidates.push({ source, absolute: path.join(root, ...source.split("/")), directory,
        depth: directory ? directory.split("/").length : 0, user: false });
    }
  }
  candidates.sort((a, b) => a.depth - b.depth || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  const instructions: ReviewInstruction[] = [];
  let bytes = 0;
  let omitted = 0;
  for (const candidate of candidates) {
    if (!candidate.user) {
      if (options.isDenied(candidate.absolute)) continue;
      if (!await realDirectoryChain(root!, path.dirname(candidate.absolute))) continue;
    }
    const read = await readSafe(candidate.absolute, INSTRUCTION_LIMITS.fileBytes);
    if ("error" in read) continue;
    const { data, body } = parseFrontmatter(read.text);
    if (!body) continue;
    const scoped = listOf(data.paths ?? data.globs)?.filter((pattern) => {
      try { globToRegExp(pattern); return true; } catch { return false; }
    }) ?? [];
    const prefix = candidate.directory ? `${candidate.directory}/` : "";
    const applies = options.files.filter((file) => (candidate.user || file.startsWith(prefix)) &&
      (!scoped.length || matchesAnyGlob(file.slice(candidate.user ? 0 : prefix.length), scoped)));
    if (!applies.length) continue;
    const size = Buffer.byteLength(body);
    if (instructions.length >= INSTRUCTION_LIMITS.reviewFiles || bytes + size > INSTRUCTION_LIMITS.reviewBytes) { omitted++; continue; }
    bytes += size;
    instructions.push({ source: candidate.source, files: applies.length, body });
  }
  return { instructions, omitted };
}
