import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { SkillConfig } from "../config/index.js";
import { parseSkillMarkdown } from "../plugins/markdown.js";

export interface CodexSkill extends SkillConfig {
  sourcePath: string;
  allowImplicit: boolean;
  /** False for project skills discovered without explicit project trust. */
  trusted: boolean;
}

interface DiscoveryOptions {
  workspace: string;
  trustProject?: boolean;
  isPathDenied?: (file: string) => boolean;
  env?: Readonly<Record<string, string | undefined>>;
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
    [".agents", ".codex"].map((kind) => ({ directory: path.join(dir, kind, "skills"), root, trusted })));
  // Trusted project skills win over user skills; untrusted project skills are
  // still listed but can never shadow a trusted ID or be invoked.
  const paths = [
    ...(options.trustProject ? projectPaths(true) : []),
    ...[
      path.join(home, ".agents", "skills"), path.join(env.CODEX_HOME || path.join(home, ".codex"), "skills"), "/etc/codex/skills",
    ].map((directory) => ({ directory, root: undefined, trusted: true })),
    ...(options.trustProject ? [] : projectPaths(false)),
  ];
  const directories = new Set<string>();
  const manifests = new Set<string>();
  const names = new Set(nativeIds);
  const skills: CodexSkill[] = [];
  for (const { directory, root: repoRoot, trusted } of paths) {
    const canonical = await realpath(directory).catch(() => undefined);
    if (!canonical || directories.has(canonical) || (repoRoot && !inside(repoRoot, canonical))) continue;
    directories.add(canonical);
    const entries = await readdir(canonical, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const id = entry.name;
      if ((!entry.isDirectory() && !entry.isSymbolicLink()) || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 63 || names.has(id)) continue;
      const folder = await realpath(path.join(canonical, id)).catch(() => undefined);
      if (!folder || (repoRoot && !inside(repoRoot, folder))) continue;
      const sourcePath = path.join(folder, "SKILL.md");
      if (manifests.has(sourcePath) || options.isPathDenied?.(sourcePath)) continue;
      try {
        const content = await readManifest(sourcePath, 48 * 1024);
        if (!content) continue;
        const { explicitOnly, ...metadata } = parseSkillMarkdown(content, id, true, 32_000);
        if (!metadata.description) continue;
        const policyPath = path.join(folder, "agents", "openai.yaml");
        const policy = options.isPathDenied?.(policyPath) ? undefined
          : await lstat(path.dirname(policyPath)).then((info) => info.isDirectory()
            ? readManifest(policyPath, 16 * 1024) : undefined).catch(() => undefined);
        const allowImplicit = trusted && !explicitOnly &&
          !/^policy:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+allow_implicit_invocation:\s*false\s*(?:#.*)?$/m.test(policy ?? "");
        skills.push({ ...metadata, name: metadata.name || id, id, sourcePath, allowImplicit, trusted });
        names.add(id);
        manifests.add(sourcePath);
      } catch { /* An incomplete or malformed skill does not block the rest of the catalog. */ }
      if (skills.length >= 100) return skills;
    }
  }
  return skills;
}
