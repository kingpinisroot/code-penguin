// PENGUIN: the sandbox's deny rules as plain data, so the workspace scan can apply them in its worker thread.
import { homedir } from "node:os";
import path from "node:path";
import { isInside } from "../util/pathContainment.js";

export interface DenyRules {
  /** The project folder as configured (it may lead through links). Relative inputs count from here. */
  readonly workspaceRoot: string;
  /** Names denied at any depth. `.env.*` except `.env.example` is always denied. */
  readonly basenames: ReadonlySet<string>;
  /** Absolute paths denied with everything below them. */
  readonly paths: readonly string[];
  /** Those of `paths` that come from the state directory; only these yield to `pluginRoots`. */
  readonly statePaths: ReadonlySet<string>;
  /** Verified active plugin directories, as given and as real paths. */
  readonly pluginRoots: readonly string[];
}

export function deniedName(rules: DenyRules, name: string): boolean {
  return rules.basenames.has(name) || (name.startsWith(".env.") && name !== ".env.example");
}

/** True inside a verified active plugin directory (read-only for tools and shells). */
export function inPluginRoot(rules: DenyRules, target: string): boolean {
  return rules.pluginRoots.some((root) => isInside(root, target));
}

/** Whether an absolute, `~` or workspace-relative path is protected. The one place that decides it. */
export function isDenied(rules: DenyRules, input: string, home = homedir()): boolean {
  if (typeof input !== "string" || input.length === 0) return false;
  const resolved = input.startsWith("~")
    ? path.resolve(home, input.slice(1).replace(/^[/\\]+/, ""))
    : path.resolve(rules.workspaceRoot, input);

  // A denied basename protects that file at any depth, and a directory whose
  // name is denied protects everything below it as well.
  if (resolved.split(path.sep).some((part) => deniedName(rules, part))) return true;
  for (const denied of rules.paths) {
    if (resolved === denied || resolved.startsWith(denied.endsWith(path.sep) ? denied : denied + path.sep)) {
      // Only the state-directory rule yields, and only inside an active plugin directory.
      if (rules.statePaths.has(denied) && inPluginRoot(rules, resolved)) continue;
      return true;
    }
  }
  return false;
}

/** Whether one entry of a folder is protected; `relative` is its path from the workspace. */
export type EntryRule = (name: string, relative: string) => boolean;

/**
 * `isDenied` for the entries of a walk through `workspace` (its real path), judged by both the real and the configured
 * location. The walk never enters a denied folder, so below an allowed folder only an entry's own name or a deny path
 * for exactly this entry can add a denial: a longer prefix would have denied the folder already. Every entry that
 * could match goes through `isDenied` itself; the others skip building and splitting two paths each.
 */
export function entryRules(rules: DenyRules, workspace: string, home: string): (folder: string) => EntryRule {
  const byFolder = new Map<string, Set<string>>();
  for (const denied of rules.paths) {
    const names = byFolder.get(path.dirname(denied)) ?? new Set<string>();
    byFolder.set(path.dirname(denied), names.add(path.basename(denied)));
  }
  return (folder) => {
    const real = byFolder.get(path.join(workspace, folder));
    const configured = byFolder.get(path.join(rules.workspaceRoot, folder));
    return (name, relative) =>
      // A project entry whose path starts with "~" is read as a home path by `isDenied`, so it always takes the full check.
      (deniedName(rules, name) || relative.startsWith("~") || !!real?.has(name) || !!configured?.has(name)) &&
      (isDenied(rules, `${workspace}/${relative}`, home) || isDenied(rules, relative, home));
  };
}

/** `isDenied` for the entries of a walk outside the project, by their absolute path only. */
export function treeRules(rules: DenyRules, home: string): (folder: string) => (name: string) => boolean {
  const byFolder = new Map<string, Set<string>>();
  for (const denied of rules.paths) {
    const names = byFolder.get(path.dirname(denied)) ?? new Set<string>();
    byFolder.set(path.dirname(denied), names.add(path.basename(denied)));
  }
  return (folder) => {
    const paths = byFolder.get(folder);
    return (name) => (deniedName(rules, name) || !!paths?.has(name)) && isDenied(rules, path.join(folder, name), home);
  };
}
