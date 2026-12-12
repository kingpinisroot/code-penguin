// PENGUIN: small, dependency-free glob matcher for workspace-relative paths.
// Supports `**` (any number of segments), `*` and `?` (within one segment),
// `{a,b}` alternation and `[...]` character classes. Patterns and paths use
// forward slashes; a pattern without a slash matches the basename anywhere,
// mirroring .gitignore and Cursor/Claude Code `paths:` conventions.

const cache = new Map<string, RegExp>();
const MAX_PATTERN_LENGTH = 512;

export function globToRegExp(pattern: string): RegExp {
  const cached = cache.get(pattern);
  if (cached) return cached;
  if (typeof pattern !== "string" || !pattern || pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error("Glob patterns must be non-empty strings under 512 characters.");
  }
  let source = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  const anchored = source.startsWith("/");
  if (anchored) source = source.slice(1);
  const directoryOnly = source.endsWith("/");
  if (directoryOnly) source = source.slice(0, -1);
  // A bare name ("*.ts", "node_modules") matches at any depth.
  const basenameOnly = !anchored && !source.includes("/");
  let out = "";
  let braces = 0;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === "*") {
      if (source[index + 1] === "*") {
        const before = index === 0 || source[index - 1] === "/";
        const after = source[index + 2] === undefined || source[index + 2] === "/";
        if (before && after) {
          // "**/" matches zero or more directories; a trailing "**" matches everything below.
          if (source[index + 2] === "/") { out += "(?:[^/]+/)*"; index += 2; }
          else { out += ".*"; index += 1; }
          continue;
        }
        out += "[^/]*";
        index += 1;
        continue;
      }
      out += "[^/]*";
    } else if (char === "?") out += "[^/]";
    else if (char === "{") { braces++; out += "(?:"; }
    else if (char === "}" && braces > 0) { braces--; out += ")"; }
    else if (char === "," && braces > 0) out += "|";
    else if (char === "[") {
      const end = source.indexOf("]", index + 1);
      if (end < 0) { out += "\\["; continue; }
      let body = source.slice(index + 1, end).replace(/\\/g, "\\\\");
      if (body.startsWith("!")) body = "^" + body.slice(1);
      out += `[${body}]`;
      index = end;
    } else out += char.replace(/[.+^$()|\\]/g, "\\$&");
  }
  if (braces) throw new Error(`Unbalanced braces in glob: ${pattern}`);
  const prefix = basenameOnly ? "(?:^|.*/)" : "^";
  // A directory pattern also matches everything inside the directory.
  const suffix = directoryOnly || !/[*?]$/.test(source) ? "(?:/.*)?$" : "$";
  const regex = new RegExp(prefix + out + suffix);
  if (cache.size > 2048) cache.clear();
  cache.set(pattern, regex);
  return regex;
}

/** Normalize a path to forward slashes without a leading "./" or "/". */
export function normalizeRelativePath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
}

export function matchesGlob(file: string, pattern: string): boolean {
  return globToRegExp(pattern).test(normalizeRelativePath(file));
}

export function matchesAnyGlob(file: string, patterns: readonly string[]): boolean {
  const normalized = normalizeRelativePath(file);
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}
