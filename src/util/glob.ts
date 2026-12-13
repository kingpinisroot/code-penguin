// PENGUIN: small, dependency-free glob matcher for workspace-relative paths.
// Supports `**` (any number of segments), `*` and `?` (within one segment),
// `{a,b}` alternation and `[...]` character classes. Patterns and paths use
// forward slashes; a pattern without a slash matches the basename anywhere,
// mirroring .gitignore and Cursor/Claude Code `paths:` conventions.
//
// Patterns often come from repositories (.gitignore, rule `paths`, review
// scopes), so matching never uses backtracking regular expressions. Braces are
// expanded up front within fixed bounds, and `*`/`**` use the greedy wildcard
// algorithm, which takes at most O(pattern length × path length) steps.

export type GlobMatcher = {
  readonly source: string;
  test(path: string): boolean;
};

export type GlobOptions = {
  /**
   * Match the whole path only: no basename matching for slash-free patterns
   * and no implicit match of everything below a matched directory.
   */
  full?: boolean;
};

const MAX_PATTERN_LENGTH = 512;
const MAX_ALTERNATIVES = 128;
const MAX_EXPANDED_LENGTH = 8192;
const MAX_CACHE_ENTRIES = 512;
const cache = new Map<string, GlobMatcher>();

type Token =
  | { kind: "text"; char: string }
  | { kind: "class"; negated: boolean; ranges: Array<[number, number]> }
  | { kind: "open" }
  | { kind: "close" }
  | { kind: "comma" };
type Atom =
  | { kind: "char"; code: number }
  | { kind: "any" }
  | { kind: "star" }
  | { kind: "class"; negated: boolean; ranges: Array<[number, number]> };
type Segment = { kind: "globstar" } | { kind: "atoms"; atoms: Atom[] };
type Node = { kind: "token"; token: Token } | { kind: "group"; alternatives: Node[][] };

export function compileGlob(pattern: string, options: GlobOptions = {}): GlobMatcher {
  const key = `${options.full ? "f" : "p"}:${pattern}`;
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  if (typeof pattern !== "string" || !pattern || pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error("Glob patterns must be non-empty strings under 512 characters.");
  }
  let source = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  const anchored = source.startsWith("/");
  if (anchored) source = source.slice(1);
  const directoryOnly = !options.full && source.endsWith("/");
  if (directoryOnly) source = source.slice(0, -1);
  // A bare name ("*.ts", "node_modules") matches at any depth.
  const basenameOnly = !options.full && !anchored && !source.includes("/");
  // A pattern that does not end in a wildcard also matches everything inside
  // the path it names, as does an explicit directory pattern.
  const descendants = !options.full && (directoryOnly || !/[*?]$/.test(source));

  const alternatives = expand(parse(lex(source), pattern));
  const compiled = alternatives.map((tokens) => {
    const segments = toSegments(tokens);
    if (basenameOnly) segments.unshift({ kind: "globstar" });
    if (descendants) segments.push({ kind: "globstar" });
    return segments;
  });
  const matcher: GlobMatcher = {
    source: pattern,
    test: (path: string) => {
      const parts = path.split("/");
      return compiled.some((segments) => matchSequence(segments.length, parts.length,
        (p) => segments[p]!.kind === "globstar", (p, s) => matchSegment(segments[p]!, parts[s]!)));
    },
  };
  cache.set(key, matcher);
  if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  return matcher;
}

/** Normalize a path to forward slashes without a leading "./" or "/". */
export function normalizeRelativePath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
}

export function matchesGlob(file: string, pattern: string): boolean {
  return compileGlob(pattern).test(normalizeRelativePath(file));
}

export function matchesAnyGlob(file: string, patterns: readonly string[]): boolean {
  const normalized = normalizeRelativePath(file);
  return patterns.some((pattern) => compileGlob(pattern).test(normalized));
}

function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let depth = 0;
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (char === "[") {
      const end = source.indexOf("]", index + 1);
      if (end < 0) {
        tokens.push({ kind: "text", char });
        continue;
      }
      tokens.push(characterClass(source.slice(index + 1, end)));
      index = end;
    } else if (char === "{") {
      depth++;
      tokens.push({ kind: "open" });
    } else if (char === "}" && depth > 0) {
      depth--;
      tokens.push({ kind: "close" });
    } else if (char === "," && depth > 0) {
      tokens.push({ kind: "comma" });
    } else {
      tokens.push({ kind: "text", char });
    }
  }
  return tokens;
}

function characterClass(body: string): Token {
  const negated = body.startsWith("!") || body.startsWith("^");
  const items = negated ? body.slice(1) : body;
  const ranges: Array<[number, number]> = [];
  for (let index = 0; index < items.length; index++) {
    const start = items.charCodeAt(index);
    if (items[index + 1] === "-" && index + 2 < items.length) {
      const end = items.charCodeAt(index + 2);
      if (end < start) throw new Error(`Invalid character range in glob: [${body}]`);
      ranges.push([start, end]);
      index += 2;
    } else {
      ranges.push([start, start]);
    }
  }
  return { kind: "class", negated, ranges };
}

function parse(tokens: Token[], pattern: string): Node[] {
  let index = 0;
  const sequence = (nested: boolean): Node[][] => {
    const alternatives: Node[][] = [[]];
    while (index < tokens.length) {
      const token = tokens[index++]!;
      if (token.kind === "open") alternatives.at(-1)!.push({ kind: "group", alternatives: sequence(true) });
      else if (token.kind === "close" && nested) return alternatives;
      else if (token.kind === "comma" && nested) alternatives.push([]);
      else alternatives.at(-1)!.push({ kind: "token", token });
    }
    if (nested) throw new Error(`Unbalanced braces in glob: ${pattern}`);
    return alternatives;
  };
  return sequence(false)[0]!;
}

/** Expands brace groups, refusing patterns that would expand beyond the bounds. */
function expand(nodes: Node[]): Token[][] {
  const count = (sequence: Node[]): number => {
    let total = 1;
    for (const node of sequence) {
      if (node.kind !== "group") continue;
      let options = 0;
      for (const alternative of node.alternatives) options += count(alternative);
      total *= options;
      if (total > MAX_ALTERNATIVES) return Infinity;
    }
    return total;
  };
  if (count(nodes) > MAX_ALTERNATIVES) throw new Error(`Glob expands to more than ${MAX_ALTERNATIVES} alternatives.`);
  const build = (sequence: Node[]): Token[][] => {
    let results: Token[][] = [[]];
    for (const node of sequence) {
      if (node.kind === "token") {
        for (const result of results) result.push(node.token);
        continue;
      }
      const options = node.alternatives.flatMap(build);
      results = results.flatMap((prefix) => options.map((option) => [...prefix, ...option]));
    }
    return results;
  };
  const expanded = build(nodes);
  if (expanded.reduce((total, tokens) => total + tokens.length, 0) > MAX_EXPANDED_LENGTH) {
    throw new Error("Glob expands to too long a pattern.");
  }
  return expanded;
}

function toSegments(tokens: Token[]): Segment[] {
  const groups: Token[][] = [[]];
  for (const token of tokens) {
    if (token.kind === "text" && token.char === "/") groups.push([]);
    else groups.at(-1)!.push(token);
  }
  const segments: Segment[] = [];
  groups.forEach((group, index) => {
    const globstar = group.length === 2 && group.every((token) => token.kind === "text" && token.char === "*");
    if (!globstar) {
      segments.push({ kind: "atoms", atoms: toAtoms(group) });
      return;
    }
    // "**/" matches zero or more directories; a trailing "**" matches
    // everything below, which takes at least one more segment.
    if (index === groups.length - 1) segments.push({ kind: "atoms", atoms: [{ kind: "star" }] });
    segments.push({ kind: "globstar" });
  });
  return segments;
}

function toAtoms(tokens: Token[]): Atom[] {
  const atoms: Atom[] = [];
  for (const token of tokens) {
    if (token.kind === "class") atoms.push(token);
    else if (token.kind !== "text") throw new Error("Unexpected brace token in glob.");
    else if (token.char === "*") {
      // Consecutive stars inside a segment behave like one.
      if (atoms.at(-1)?.kind !== "star") atoms.push({ kind: "star" });
    } else if (token.char === "?") atoms.push({ kind: "any" });
    else atoms.push({ kind: "char", code: token.char.charCodeAt(0) });
  }
  return atoms;
}

function matchSegment(segment: Segment, text: string): boolean {
  if (segment.kind !== "atoms") return false;
  const { atoms } = segment;
  return matchSequence(atoms.length, text.length, (p) => atoms[p]!.kind === "star",
    (p, s) => matchAtom(atoms[p]!, text.charCodeAt(s)));
}

function matchAtom(atom: Atom, code: number): boolean {
  if (atom.kind === "any") return true;
  if (atom.kind === "char") return atom.code === code;
  if (atom.kind !== "class") return false;
  const inside = atom.ranges.some(([start, end]) => code >= start && code <= end);
  return inside !== atom.negated;
}

/**
 * Greedy wildcard matching over indices: wildcard items match any run of
 * subject items, all others exactly one. Backtracking only resumes after the
 * most recent wildcard, so the work is bounded by pattern × subject length.
 */
function matchSequence(
  patternLength: number,
  subjectLength: number,
  wildcard: (p: number) => boolean,
  matchOne: (p: number, s: number) => boolean,
): boolean {
  let p = 0;
  let s = 0;
  let starP = -1;
  let starS = 0;
  while (s < subjectLength) {
    if (p < patternLength && wildcard(p)) {
      starP = p++;
      starS = s;
    } else if (p < patternLength && matchOne(p, s)) {
      p++;
      s++;
    } else if (starP >= 0) {
      p = starP + 1;
      s = ++starS;
    } else {
      return false;
    }
  }
  while (p < patternLength && wildcard(p)) p++;
  return p === patternLength;
}
