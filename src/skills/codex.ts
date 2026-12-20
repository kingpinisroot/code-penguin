import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { SkillConfig } from "../config/index.js";
import { parseSkillMarkdown } from "../plugins/markdown.js";
import { findSkillIcon } from "./icon.js";

/**
 * Where a discovered skill lives:
 * - `project`: `.agents/skills` or `.codex/skills` inside the repository;
 * - `agents`: `~/.agents/skills`;
 * - `codex`: `$CODEX_HOME/skills` (default `~/.codex/skills`);
 * - `codex-system`: `$CODEX_HOME/skills/.system`, skills bundled with Codex;
 * - `system`: `/etc/codex/skills`.
 */
export type SkillLocation = "project" | "agents" | "codex" | "codex-system" | "system";

export interface CodexSkill extends SkillConfig {
  sourcePath: string;
  allowImplicit: boolean;
  /** False for project skills discovered without explicit project trust. */
  trusted: boolean;
  location: SkillLocation;
  /** The skill's own PNG or SVG icon, relative to its folder. Never set for untrusted skills. */
  iconPath?: string;
}

/** A discovered definition hidden by a higher-precedence skill with the same ID. */
export interface ShadowedSkill {
  id: string;
  name: string;
  sourcePath: string;
  location: SkillLocation;
}

interface DiscoveryOptions {
  workspace: string;
  trustProject?: boolean;
  isPathDenied?: (file: string) => boolean;
  env?: Readonly<Record<string, string | undefined>>;
  /** Receives definitions skipped because an earlier source already supplied the ID. */
  shadowed?: ShadowedSkill[];
}

async function projectDirectories(workspace: string) {
  const cwd = await realpath(workspace).catch(() => undefined);
  if (!cwd) return [];
  const parents: string[] = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    parents.push(dir);
    if (await lstat(path.join(dir, ".git")).catch(() => undefined)) return parents;
    if (dir === path.dirname(dir)) return [cwd];
  }
}

async function readManifest(file: string, limit: number) {
  const entry = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await entry.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return;
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await entry.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) return;
    return buffer.toString("utf8", 0, bytesRead);
  } finally { await entry.close(); }
}

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export async function discoverCodexSkills(options: DiscoveryOptions, nativeIds: readonly string[] = []): Promise<CodexSkill[]> {
  const env = options.env ?? process.env;
  const home = env.HOME || homedir();
  const project = await projectDirectories(options.workspace);
  const root = project.at(-1);
  const projectPaths = (trusted: boolean) => project.flatMap((dir) =>
    [".agents", ".codex"].map((kind) => ({ directory: path.join(dir, kind, "skills"), root, trusted, location: "project" as const })));
  const codexSkills = path.join(env.CODEX_HOME || path.join(home, ".codex"), "skills");
  // Trusted project skills win over user skills; untrusted project skills are
  // still listed but can never shadow a trusted ID or be invoked. A user's own
  // Codex skill wins over the copy bundled with Codex (`.system`).
  const paths: Array<{ directory: string; root?: string; trusted: boolean; location: SkillLocation }> = [
    ...(options.trustProject ? projectPaths(true) : []),
    { directory: path.join(home, ".agents", "skills"), trusted: true, location: "agents" },
    { directory: codexSkills, trusted: true, location: "codex" },
    { directory: path.join(codexSkills, ".system"), trusted: true, location: "codex-system" },
    { directory: "/etc/codex/skills", trusted: true, location: "system" },
    ...(options.trustProject ? [] : projectPaths(false)),
  ];
  const directories = new Set<string>();
  const manifests = new Set<string>();
  const names = new Set(nativeIds);
  const skills: CodexSkill[] = [];
  for (const { directory, root: repoRoot, trusted, location } of paths) {
    const canonical = await realpath(directory).catch(() => undefined);
    if (!canonical || directories.has(canonical) || (repoRoot && !inside(repoRoot, canonical))) continue;
    directories.add(canonical);
    const entries = await readdir(canonical, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const id = entry.name;
      if ((!entry.isDirectory() && !entry.isSymbolicLink()) || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 63) continue;
      const taken = names.has(id);
      if (taken && !options.shadowed) continue;
      const folder = await realpath(path.join(canonical, id)).catch(() => undefined);
      if (!folder || (repoRoot && !inside(repoRoot, folder))) continue;
      const sourcePath = path.join(folder, "SKILL.md");
      if (manifests.has(sourcePath) || options.isPathDenied?.(sourcePath)) continue;
      try {
        const content = await readManifest(sourcePath, 48 * 1024);
        if (!content) continue;
        const { explicitOnly, ...metadata } = parseSkillMarkdown(content, id, true, 32_000);
        if (!metadata.description) continue;
        if (taken) {
          // Reported, never loaded: the earlier definition keeps the ID.
          if (options.shadowed!.length < 100) {
            options.shadowed!.push({ id, name: metadata.name || id, sourcePath, location });
          }
          continue;
        }
        const policyPath = path.join(folder, "agents", "openai.yaml");
        const policy = options.isPathDenied?.(policyPath) ? undefined
          : await lstat(path.dirname(policyPath)).then((info) => info.isDirectory()
            ? readManifest(policyPath, 16 * 1024) : undefined).catch(() => undefined);
        const allowImplicit = trusted && !explicitOnly &&
          !/^policy:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+allow_implicit_invocation:\s*false\s*(?:#.*)?$/m.test(policy ?? "");
        const iconPath = trusted ? await findSkillIcon(folder, ".", policy, options.isPathDenied) : undefined;
        skills.push({ ...metadata, name: metadata.name || id, id, sourcePath, allowImplicit, trusted, location,
          ...(iconPath ? { iconPath } : {}) });
        names.add(id);
        manifests.add(sourcePath);
      } catch { /* An incomplete or malformed skill does not block the rest of the catalog. */ }
      if (skills.length >= 100) return skills;
    }
  }
  return skills;
}
