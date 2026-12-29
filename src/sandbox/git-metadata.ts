// PENGUIN: what a sandboxed shell sees of a repository's own Git configuration.
//
// An agent may change Git data (index, objects, refs, HEAD) but not what Git
// executes or where it connects: those live in the repository's config and
// hooks, and a hook or helper written by an agent would later run on the host
// when the user commits or pushes. The sandbox therefore mounts a sanitized,
// read-only copy of each config file and the hooks folder read-only. Reads,
// commits and hook execution behave as in a terminal.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { gitSettings } from "./host-git.js";
import { pathText } from "./path-bytes.js";

/** Git LFS installs these locally; they are kept with their standard values only. */
export const LFS_FILTER: Readonly<Record<string, string>> = Object.freeze({
  "filter.lfs.clean": "git-lfs clean -- %f",
  "filter.lfs.smudge": "git-lfs smudge -- %f",
  "filter.lfs.process": "git-lfs filter-process",
  "filter.lfs.required": "true",
});

/** Keys copied into the sandbox's view of a config file. Everything else is left out. */
const KEPT = [
  /^core\.(?:repositoryformatversion|filemode|logallrefupdates|ignorecase|autocrlf|eol|symlinks|precomposeunicode|safecrlf|quotepath)$/,
  /^extensions\.[a-z0-9]+$/,
  /^remote\.[^\n]+\.(?:url|pushurl|fetch|tagopt|prune|promisor|partialclonefilter)$/,
  /^branch\.[^\n]+\.(?:remote|merge|rebase|pushremote)$/,
  /^(?:pull\.(?:rebase|ff)|push\.default|init\.defaultbranch|user\.(?:name|email)|lfs\.repositoryformatversion)$/,
  /^submodule\.[^\n]+\.(?:url|active|branch|path)$/,
];

export interface SanitizedConfig {
  /** Allowed entries, in file order. */
  entries: Array<[string, string]>;
  /** `core.hooksPath` as written, when set: the caller protects the folder it names. */
  hooksPath?: string;
  layout: RepositoryLayout;
}

/** What a repository's own config file says about the repository as a whole. */
export interface RepositoryLayout {
  bare?: boolean;
  /** `core.worktree` as written, relative to the Git folder. */
  worktree?: string;
  /** How references are stored; Git's default is "files". */
  refStorage?: string;
  /** Whether each worktree has its own config file. */
  worktreeConfig?: boolean;
}

const isTrue = (value: string | undefined) => value !== undefined && /^(?:true|yes|on|0*1)$/i.test(value.trim());

function layoutOf(entries: ReadonlyArray<readonly [string, string]>): RepositoryLayout {
  const last = (key: string) => entries.findLast(([name]) => name === key)?.[1];
  const worktree = last("core.worktree"), refStorage = last("extensions.refstorage");
  return { bare: isTrue(last("core.bare")), worktreeConfig: isTrue(last("extensions.worktreeconfig")),
    ...(worktree === undefined ? {} : { worktree }), ...(refStorage === undefined ? {} : { refStorage }) };
}

const withoutCredentials = (value: string) => value.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1");

function keep(key: string, value: string): string | undefined {
  if (LFS_FILTER[key] !== undefined) return LFS_FILTER[key] === value.trim() ? value : undefined;
  if (key === "core.bare") return value.trim().toLowerCase() === "false" ? value : undefined;
  if (!KEPT.some((pattern) => pattern.test(key))) return undefined;
  // A URL keeps its place (fetching a public repository still works) but never its credentials.
  return /\.(?:url|pushurl)$/.test(key) ? withoutCredentials(value) : value;
}

const quote = (value: string) => '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t") + '"';

/** INI text for `git config` entries, in their original order. */
export function serializeConfig(entries: ReadonlyArray<readonly [string, string]>): string {
  const sections = new Map<string, string[]>();
  for (const [key, value] of entries) {
    const first = key.indexOf(".");
    const last = key.lastIndexOf(".");
    if (first <= 0 || last === key.length - 1) continue;
    const section = key.slice(0, first);
    const subsection = first === last ? undefined : key.slice(first + 1, last);
    const header = subsection === undefined ? `[${section}]` : `[${section} ${quote(subsection)}]`;
    const lines = sections.get(header) ?? [];
    lines.push(`\t${key.slice(last + 1)} = ${quote(value)}`);
    sections.set(header, lines);
  }
  return [...sections].map(([header, lines]) => [header, ...lines].join("\n")).join("\n") + "\n";
}

/** Parse `git config --null --list` output into key/value pairs (keys lowercase as Git prints them). */
export function parseConfigList(output: string): Array<[string, string]> {
  return output.split("\0").filter(Boolean).map((entry) => {
    const split = entry.indexOf("\n");
    return split < 0 ? [entry, "true"] as [string, string] : [entry.slice(0, split), entry.slice(split + 1)] as [string, string];
  });
}

/** Read one config file with Git itself (includes are not followed for --file) and keep the allowed keys. */
const sanitizedCache = new Map<string, SanitizedConfig>();

/**
 * The sanitized form of config text the caller read itself (no path is reopened). Results are cached by content,
 * so a project with many repositories costs one Git process per distinct config.
 */
export async function sanitizedGitConfig(content: Buffer, signal?: AbortSignal): Promise<SanitizedConfig> {
  const key = createHash("sha256").update(content).digest("hex");
  const cached = sanitizedCache.get(key);
  if (cached) return cached;
  const result = await parseSanitized(content, signal);
  if (sanitizedCache.size >= 256) sanitizedCache.delete(sanitizedCache.keys().next().value!);
  sanitizedCache.set(key, result);
  return result;
}

function parseSanitized(content: Buffer, signal?: AbortSignal): Promise<SanitizedConfig> {
  const { executable, env: settings } = gitSettings();
  const env: NodeJS.ProcessEnv = { LANG: "C", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", HOME: "/nonexistent", ...settings };
  return new Promise((resolve, reject) => {
    const child = execFile(executable, ["config", "--file", "-", "--no-includes", "--null", "--list"],
      // Git reads the configuration around its working directory first and fails when that has a mistake.
      { cwd: "/", env, encoding: "buffer", timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true, ...(signal ? { signal } : {}) },
      (error, stdout) => {
        // An empty or unreadable file yields an empty config: Git inside the sandbox then sees no settings.
        if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
          reject(new Error("Git is needed to prepare the sandbox for this repository."));
          return;
        }
        const entries = error ? [] : parseConfigList(pathText(stdout));
        const kept: Array<[string, string]> = [];
        let hooksPath: string | undefined;
        for (const [key, value] of entries) {
          if (key === "core.hookspath") { hooksPath = value; continue; }
          const allowed = keep(key, value);
          if (allowed !== undefined) kept.push([key, allowed]);
        }
        resolve(Object.freeze({ entries: Object.freeze(kept) as Array<[string, string]>, ...(hooksPath ? { hooksPath } : {}), layout: layoutOf(entries) }));
      });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(content);
  });
}
