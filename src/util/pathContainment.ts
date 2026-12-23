// PENGUIN: what "inside a folder" means, for every boundary that compares two paths.
import path from "node:path";

/**
 * `target` relative to `root`: "" for the root itself, "src/a.ts" below it, undefined outside it.
 *
 * Lexical, with the semantics of path.resolve: "." and ".." segments and trailing separators are normalized, and
 * relative input counts from the current directory. Symbolic links are not followed, so a boundary that a link could
 * cross must pass real paths or check every component, as its callers do.
 *
 * Only a whole ".." segment leaves the root: "/repo-evil" is outside "/repo", while "/repo/..notes" is inside it.
 */
export function relativeInside(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  // On Windows a target on another drive has no relative form and stays absolute.
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? undefined : relative;
}

/** Whether `target` is `root` itself or lies below it. Lexical, see `relativeInside`. */
export function isInside(root: string, target: string): boolean {
  return relativeInside(root, target) !== undefined;
}
