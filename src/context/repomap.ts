// PENGUIN: ranked, token-budgeted repository map.
// A deterministic outline of the most important definitions in a workspace,
// fitted to a token budget (Aider-style). Files are discovered with a bounded,
// symlink-free walk that skips build output, VCS data, dependency folders,
// secret-looking files, sandbox-denied paths and simple .gitignore entries.
// Definitions are extracted with per-language patterns; a file-reference graph
// is ranked with personalized PageRank (fixed iteration count, stable tie
// breaks) so the same inputs always render the same map.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { compileGlob, normalizeRelativePath, type GlobMatcher } from "../util/glob.js";
import { readBoundedFile } from "../util/fsx.js";
import { redactSecretsInString } from "../sessions/index.js";

export const REPO_MAP_VERSION = 1;
export const DEFAULT_REPO_MAP_TOKENS = 1024;
export const MAX_REPO_MAP_TOKENS = 16_384;

/** Directories that never contribute to the map. Hidden directories are skipped as well. */
export const REPO_MAP_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  "node_modules", "dist", "build", "out", "target", "vendor", "coverage", "__pycache__", "venv", "env",
  "bower_components", "jspm_packages", "Pods", "DerivedData", "bin", "obj", "tmp", "temp", "logs",
]);

/** Basename patterns for files that may hold credentials or private data. */
const SECRET_FILE_PATTERNS = [
  /^\.env(?:\..*)?$/i, /\.pem$/i, /\.key$/i, /\.p12$/i, /\.pfx$/i, /\.keystore$/i, /\.jks$/i, /^id_(?:rsa|dsa|ecdsa|ed25519)/i,
  /credential/i, /secret/i, /\.kdbx$/i, /^\.netrc$/i, /^\.npmrc$/i, /^\.pypirc$/i, /\.sqlite3?$/i, /\.db$/i,
];

type Language = "ts" | "py" | "go" | "rs" | "java" | "c" | "rb" | "sh" | "php";

const LANGUAGES: Record<string, Language> = {
  ".ts": "ts", ".tsx": "ts", ".mts": "ts", ".cts": "ts", ".js": "ts", ".jsx": "ts", ".mjs": "ts", ".cjs": "ts",
  ".py": "py", ".go": "go", ".rs": "rs", ".java": "java", ".kt": "java", ".kts": "java", ".scala": "java", ".cs": "java",
  ".swift": "java", ".c": "c", ".h": "c", ".cc": "c", ".cpp": "c", ".hpp": "c", ".cxx": "c", ".rb": "rb",
  ".sh": "sh", ".bash": "sh", ".php": "php",
};

const DEFINITION_PATTERNS: Record<Language, RegExp[]> = {
  ts: [
    /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,
  ],
  py: [/^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/, /^ {4}(?:async\s+)?def\s+([A-Za-z_]\w*)/],
  go: [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, /^type\s+([A-Za-z_]\w*)/],
  rs: [/^\s{0,4}(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|mod|union)\s+([A-Za-z_]\w*)/],
  java: [/^\s{0,4}(?:(?:public|private|protected|internal|abstract|final|static|sealed|data|open|override|suspend|partial)\s+)*(?:class|interface|enum|record|object|struct|protocol|fun|func)\s+([A-Za-z_]\w*)/],
  c: [/^(?:typedef\s+)?(?:struct|class|enum|union)\s+([A-Za-z_]\w*)/, /^#define\s+([A-Za-z_]\w*)/,
    /^[A-Za-z_][\w\s*&:<>,]*?\b([A-Za-z_]\w*)\s*\([^;]*\)\s*\{?\s*$/],
  rb: [/^\s{0,2}(?:class|module|def)\s+(?:self\.)?([A-Za-z_][\w?!]*)/],
  sh: [/^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)/],
  php: [/^\s{0,4}(?:(?:public|private|protected|static|abstract|final)\s+)*(?:function|class|interface|trait|enum)\s+([A-Za-z_]\w*)/],
};

const C_KEYWORDS = new Set(["if", "for", "while", "switch", "return", "sizeof", "else"]);
const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]{2,}/g;
const MAX_IDENTIFIERS_PER_FILE = 4000;
const MAX_DEFINITIONS_PER_FILE = 200;
const MAX_SYMBOLS_RENDERED = 12;
const MAX_LINE_CHARS = 160;

export interface RepoMapOptions {
  workspace: string;
  /** Approximate token budget for the rendered map (chars / 4). */
  tokenBudget?: number;
  /** Paths (workspace-relative or absolute) the current task touches; they personalize the ranking. */
  focusPaths?: readonly string[];
  /** Identifiers mentioned by the user; definitions of these rank higher. */
  mentionedIdentifiers?: readonly string[];
  /** Sandbox deny check for absolute paths. Denied files and folders are never read. */
  isPathDenied?: (absolutePath: string) => boolean;
  /** Extra workspace-relative glob exclusions. */
  exclude?: readonly string[];
  maxFiles?: number;
  maxFileBytes?: number;
  cache?: RepoMapCache;
  signal?: AbortSignal;
}

export interface RepoMapSymbol { name: string; line: number; text: string }

export interface RepoMapFile {
  path: string;
  rank: number;
  symbols: RepoMapSymbol[];
}

export interface RepoMap {
  version: number;
  text: string;
  /** Estimated tokens of `text`. */
  tokens: number;
  tokenBudget: number;
  /** Files included in the rendered map, highest rank first. */
  files: RepoMapFile[];
  /** Source files considered for ranking. */
  totalFiles: number;
  /** True when ranked files were left out to respect the budget or file limit. */
  truncated: boolean;
  /** Stable hash of the discovered files (path, size, mtime, ctime) and the options that affect output. */
  fingerprint: string;
  cached: boolean;
}

interface FileEntry {
  mtimeMs: number;
  /** Changes on every write, even one that restores the old mtime. */
  ctimeMs: number;
  size: number;
  definitions: RepoMapSymbol[];
  identifiers: string[];
}

/** Workspaces whose file analyses stay cached; the least recently used is dropped first. */
const MAX_CACHED_WORKSPACES = 4;
const MAX_CACHED_RENDERS = 16;

/**
 * Per-workspace cache. File analyses are reused while (mtime, ctime, size) are
 * unchanged; rendered maps are reused while the fingerprint is unchanged.
 * Callers that write files should call `invalidate` with the written paths,
 * because two writes inside one clock tick with an equal size cannot be told
 * apart from metadata alone.
 */
export class RepoMapCache {
  private readonly files = new Map<string, Map<string, FileEntry>>();
  private readonly renders = new Map<string, RepoMap>();

  entries(workspace: string): Map<string, FileEntry> {
    const map = this.files.get(workspace) ?? new Map<string, FileEntry>();
    this.files.delete(workspace);
    this.files.set(workspace, map);
    while (this.files.size > MAX_CACHED_WORKSPACES) this.files.delete(this.files.keys().next().value!);
    return map;
  }

  render(key: string): RepoMap | undefined {
    const map = this.renders.get(key);
    if (map) this.remember(key, map);
    return map;
  }

  remember(key: string, map: RepoMap): void {
    this.renders.delete(key);
    this.renders.set(key, map);
    while (this.renders.size > MAX_CACHED_RENDERS) this.renders.delete(this.renders.keys().next().value!);
  }

  /** Drop cached analyses for specific workspace-relative or absolute paths, or for the whole workspace. */
  invalidate(workspace: string, paths?: readonly string[]): void {
    // Entries are keyed by the real path, as in buildRepoMap.
    let root = workspace;
    try { root = realpathSync(workspace); } catch { /* A removed workspace keeps its given path. */ }
    for (const key of [...this.renders.keys()]) if (key.startsWith(`${root}\0`)) this.renders.delete(key);
    if (!paths) { this.files.delete(root); return; }
    const entries = this.files.get(root);
    if (!entries) return;
    for (const file of paths) {
      entries.delete(relativeTo(workspace, file));
      entries.delete(relativeTo(root, file));
    }
  }
}

export const defaultRepoMapCache = new RepoMapCache();

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function relativeTo(workspace: string, file: string): string {
  return normalizeRelativePath(path.isAbsolute(file) ? path.relative(workspace, file) : file);
}

function isSecretFile(name: string): boolean {
  return SECRET_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

async function gitignorePatterns(workspace: string): Promise<GlobMatcher[]> {
  // .gitignore is repository content: never follow it elsewhere or read an
  // unbounded amount (only the first 500 lines are used).
  const content = await readBoundedFile(path.join(workspace, ".gitignore"), { strictPath: true, maxBytes: 256 * 1024, truncate: true })
    .then((result) => result.data.toString("utf8"), () => "");
  const patterns: GlobMatcher[] = [];
  for (const raw of content.split(/\r?\n/).slice(0, 500)) {
    const line = raw.trim();
    // Negations cannot re-include anything here: exclusion is the safe default.
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    try { patterns.push(compileGlob(line)); } catch { /* Ignore patterns this matcher cannot express. */ }
  }
  return patterns;
}

interface Discovered { relative: string; absolute: string; mtimeMs: number; ctimeMs: number; size: number; language: Language }

async function discover(options: Required<Pick<RepoMapOptions, "maxFiles" | "maxFileBytes">> & RepoMapOptions, root: string) {
  const ignore = [...await gitignorePatterns(root), ...(options.exclude ?? []).map((pattern) => compileGlob(pattern))];
  const ignored = (relative: string) => ignore.some((pattern) => pattern.test(relative));
  const found: Discovered[] = [];
  let truncated = false;
  const queue: string[] = [""];
  while (queue.length) {
    options.signal?.throwIfAborted();
    const directory = queue.shift()!;
    const absoluteDirectory = path.join(root, directory);
    const entries = await fs.readdir(absoluteDirectory, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      // Symlinks can point outside the workspace or into denied locations.
      if (entry.isSymbolicLink()) continue;
      const relative = directory ? `${directory}/${entry.name}` : entry.name;
      const absolute = path.join(root, relative);
      if (options.isPathDenied?.(absolute)) continue;
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || REPO_MAP_EXCLUDED_DIRS.has(entry.name) || ignored(relative)) continue;
        queue.push(relative);
        continue;
      }
      if (!entry.isFile() || entry.name.startsWith(".") || isSecretFile(entry.name) || ignored(relative)) continue;
      const language = LANGUAGES[path.extname(entry.name).toLowerCase()];
      if (!language || /\.min\.[cm]?js$/i.test(entry.name) || /\.d\.ts$/i.test(entry.name)) continue;
      const info = await fs.lstat(absolute).catch(() => undefined);
      if (!info?.isFile() || info.size > options.maxFileBytes || info.nlink > 1) continue;
      if (found.length >= options.maxFiles) { truncated = true; queue.length = 0; break; }
      found.push({ relative, absolute, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, language });
    }
  }
  found.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  return { found, truncated };
}

function definitionText(line: string): string {
  let text = line.trim().replace(/\s+/g, " ");
  // Never render initializers: constants can hold literal credentials.
  const assignment = text.match(/^((?:export\s+)?(?:declare\s+)?(?:const|let|var|static|#define)\s+[A-Za-z_$][\w$]*)/);
  if (assignment && /^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\b/.test(text)) text = assignment[1];
  else if (text.startsWith("#define")) text = text.split(" ").slice(0, 2).join(" ");
  text = text.replace(/\s*\{\s*$/, "").replace(/\s*=>\s*$/, " =>");
  text = redactSecretsInString(text);
  return text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS - 1)}…` : text;
}

export function extractDefinitions(content: string, language: Language): RepoMapSymbol[] {
  const definitions: RepoMapSymbol[] = [];
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length && definitions.length < MAX_DEFINITIONS_PER_FILE; index++) {
    const line = lines[index];
    if (line.length > 1000) continue;
    for (const pattern of DEFINITION_PATTERNS[language]) {
      const match = line.match(pattern);
      if (!match) continue;
      const name = match[1];
      if (language === "c" && C_KEYWORDS.has(name)) break;
      definitions.push({ name, line: index + 1, text: definitionText(line) });
      break;
    }
  }
  return definitions;
}

function extractIdentifiers(content: string): string[] {
  const seen = new Set<string>();
  for (const match of content.matchAll(IDENTIFIER)) {
    seen.add(match[0]);
    if (seen.size >= MAX_IDENTIFIERS_PER_FILE) break;
  }
  return [...seen].sort();
}

async function analyze(file: Discovered, cache: Map<string, FileEntry>): Promise<FileEntry | undefined> {
  const previous = cache.get(file.relative);
  if (previous && previous.mtimeMs === file.mtimeMs && previous.ctimeMs === file.ctimeMs && previous.size === file.size) return previous;
  const buffer = await readBoundedFile(file.absolute, { strictPath: true, maxBytes: file.size }).then(result => result.data).catch(() => undefined);
  if (!buffer || buffer.includes(0)) { cache.delete(file.relative); return undefined; }
  const content = buffer.toString("utf8");
  const entry: FileEntry = {
    mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, size: file.size,
    definitions: extractDefinitions(content, file.language),
    identifiers: extractIdentifiers(content),
  };
  cache.set(file.relative, entry);
  return entry;
}

/** Personalized PageRank with a fixed iteration count; deterministic for identical inputs. */
export function rankFiles(
  nodes: readonly string[],
  edges: ReadonlyMap<string, ReadonlyMap<string, number>>,
  personalization: ReadonlyMap<string, number>,
  iterations = 40,
  damping = 0.85,
): Map<string, number> {
  const count = nodes.length;
  const ranks = new Map<string, number>();
  if (!count) return ranks;
  const personalTotal = [...personalization.values()].reduce((sum, value) => sum + value, 0);
  const base = (node: string) => personalTotal > 0 ? (personalization.get(node) ?? 0) / personalTotal : 1 / count;
  for (const node of nodes) ranks.set(node, 1 / count);
  const outWeight = new Map<string, number>();
  for (const node of nodes) {
    let total = 0;
    for (const weight of edges.get(node)?.values() ?? []) total += weight;
    outWeight.set(node, total);
  }
  for (let step = 0; step < iterations; step++) {
    let dangling = 0;
    for (const node of nodes) if (!outWeight.get(node)) dangling += ranks.get(node)!;
    const next = new Map<string, number>();
    for (const node of nodes) next.set(node, (1 - damping) * base(node) + damping * dangling * base(node));
    for (const node of nodes) {
      const total = outWeight.get(node)!;
      if (!total) continue;
      const share = damping * ranks.get(node)! / total;
      for (const [target, weight] of edges.get(node)!) next.set(target, next.get(target)! + share * weight);
    }
    for (const node of nodes) ranks.set(node, next.get(node)!);
  }
  // Round so floating-point noise can never reorder equal ranks between runs.
  for (const [node, rank] of ranks) ranks.set(node, Math.round(rank * 1e9) / 1e9);
  return ranks;
}

function renderFile(file: string, symbols: RepoMapSymbol[]): string {
  return [`${file}:`, ...symbols.map((symbol) => `│ ${symbol.text}`)].join("\n");
}

export async function buildRepoMap(options: RepoMapOptions): Promise<RepoMap> {
  const tokenBudget = Math.max(64, Math.min(MAX_REPO_MAP_TOKENS, Math.floor(options.tokenBudget ?? DEFAULT_REPO_MAP_TOKENS)));
  const maxFiles = Math.max(1, Math.min(20_000, Math.floor(options.maxFiles ?? 5000)));
  const maxFileBytes = Math.max(1024, Math.min(2 * 1024 * 1024, Math.floor(options.maxFileBytes ?? 256 * 1024)));
  const root = await fs.realpath(options.workspace);
  const cache = options.cache ?? defaultRepoMapCache;
  const { found, truncated: fileLimitReached } = await discover({ ...options, maxFiles, maxFileBytes }, root);
  const focus = [...new Set((options.focusPaths ?? []).map((file) => relativeTo(root, file)))].sort();
  const mentioned = [...new Set(options.mentionedIdentifiers ?? [])].filter((name) => /^[A-Za-z_$][\w$]{1,127}$/.test(name)).sort();
  const fingerprint = createHash("sha256").update(JSON.stringify({
    v: REPO_MAP_VERSION, tokenBudget, maxFiles, maxFileBytes, focus, mentioned, exclude: options.exclude ?? [],
    fileLimitReached,
    files: found.map(({ relative, mtimeMs, ctimeMs, size }) => [relative, mtimeMs, ctimeMs, size]),
  })).digest("hex");
  const rendered = cache.render(`${root}\0${fingerprint}`);
  if (rendered) return { ...rendered, cached: true };

  const entries = cache.entries(root);
  const live = new Set(found.map(({ relative }) => relative));
  for (const key of [...entries.keys()]) if (!live.has(key)) entries.delete(key);
  const analyses = new Map<string, FileEntry>();
  for (const file of found) {
    options.signal?.throwIfAborted();
    const entry = await analyze(file, entries);
    if (entry) analyses.set(file.relative, entry);
  }
  const nodes = [...analyses.keys()];
  const definers = new Map<string, string[]>();
  for (const [file, entry] of analyses) {
    for (const name of new Set(entry.definitions.map((definition) => definition.name))) {
      const list = definers.get(name) ?? [];
      list.push(file);
      definers.set(name, list);
    }
  }
  const mentionedSet = new Set(mentioned);
  const edges = new Map<string, Map<string, number>>();
  const referenceCounts = new Map<string, number>();
  for (const [file, entry] of analyses) {
    for (const name of entry.identifiers) {
      const targets = definers.get(name);
      if (!targets) continue;
      for (const target of targets) {
        if (target === file) continue;
        referenceCounts.set(name, (referenceCounts.get(name) ?? 0) + 1);
        let weight = 1 / targets.length;
        if (mentionedSet.has(name)) weight *= 10;
        if (name.startsWith("_")) weight *= 0.1;
        const out = edges.get(file) ?? new Map<string, number>();
        out.set(target, (out.get(target) ?? 0) + weight);
        edges.set(file, out);
      }
    }
  }
  const personalization = new Map<string, number>();
  for (const file of focus) if (analyses.has(file)) personalization.set(file, 100);
  for (const name of mentioned) for (const file of definers.get(name) ?? []) personalization.set(file, (personalization.get(file) ?? 0) + 10);
  if (personalization.size) for (const node of nodes) if (!personalization.has(node)) personalization.set(node, 1);
  const ranks = rankFiles(nodes, edges, personalization);
  const ordered = nodes
    .filter((file) => analyses.get(file)!.definitions.length > 0)
    .sort((a, b) => ranks.get(b)! - ranks.get(a)! || (a < b ? -1 : a > b ? 1 : 0));

  const header = (count: number) => `Repository map (${count} of ${ordered.length} files with definitions, ranked by references; read files before relying on details):`;
  const blocks: string[] = [];
  const files: RepoMapFile[] = [];
  let used = estimateTokens(header(ordered.length)) + 1;
  let truncated = fileLimitReached;
  for (const file of ordered) {
    const definitions = analyses.get(file)!.definitions;
    const chosen = [...definitions]
      .sort((a, b) => (mentionedSet.has(b.name) ? 1 : 0) - (mentionedSet.has(a.name) ? 1 : 0) ||
        (referenceCounts.get(b.name) ?? 0) - (referenceCounts.get(a.name) ?? 0) || a.line - b.line)
      .slice(0, MAX_SYMBOLS_RENDERED)
      .sort((a, b) => a.line - b.line);
    let symbols = chosen;
    let block = renderFile(file, symbols);
    if (used + estimateTokens(block) + 1 > tokenBudget) {
      symbols = [];
      block = renderFile(file, symbols);
      truncated = true;
      if (used + estimateTokens(block) + 1 > tokenBudget) break;
    }
    blocks.push(block);
    files.push({ path: file, rank: ranks.get(file)!, symbols });
    used += estimateTokens(block) + 1;
  }
  if (files.length < ordered.length) truncated = true;
  const text = files.length ? [header(files.length), ...blocks].join("\n") : "";
  const map: RepoMap = {
    version: REPO_MAP_VERSION, text, tokens: estimateTokens(text), tokenBudget, files,
    totalFiles: nodes.length, truncated, fingerprint, cached: false,
  };
  cache.remember(`${root}\0${fingerprint}`, map);
  return map;
}

/** Extract identifier-like words from a request to personalize the ranking. */
export function identifiersFromText(text: string, limit = 32): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/\b[A-Za-z_$][\w$]{2,}\b/g)) {
    const word = match[0];
    // Only code-shaped words: camelCase, PascalCase, snake_case or with digits.
    if (/[a-z][A-Z]|^[A-Z][a-z]+[A-Z]|_|\d/.test(word)) names.add(word);
    if (names.size >= limit) break;
  }
  return [...names];
}
