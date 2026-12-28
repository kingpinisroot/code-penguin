// PENGUIN: finds what must stay hidden in the host folders a sandboxed command sees next to its project: the Git
// folders of a linked worktree, approved read roots and runtime packages. Runs in the scan worker only.
//
// The rules are the project's own: denied names and paths, special files, and files with a hard link the walk did not
// find. A file hidden under one name is hidden under every other name as well.
import path from "node:path";
import type { BigIntStats } from "node:fs";
import { isInside } from "../util/pathContainment.js";
import { treeRules } from "./deny-rules.js";
import type { FolderRecord } from "./launch-check.js";
import { maskExposedLinks, type HardlinkGroups, type ProjectLinks } from "./link-masks.js";
import type { MountBudget } from "./mount-budget.js";
import { identity, type ProtectedFiles } from "./protected-files.js";
import { walkTree } from "./tree-walk.js";
import type { ScanEvent, ScanRequest } from "./workspace-scan.js";

/** A mounted host file or folder with the identity it was inspected with. */
export interface MountedPath { host: string; dev: bigint; ino: bigint }

export interface ExposedTrees {
  /** Mounted read-only. None lies in another one, in the project or in the linked repository. */
  readOnly: MountedPath[];
  /** The Git folders of the repository a linked worktree belongs to: its common folder, and the worktree's own. */
  git?: { common: MountedPath; admin: MountedPath };
  /** Folders of the linked repository that no mount shows. */
  covered: string[];
  /** Files mounted because the owner named exactly them. */
  files: MountedPath[];
  /** Every other mounted folder in those trees; the walk must meet the folder that was mounted. */
  nested: MountedPath[];
}

interface Walked { host: string; hardlinks: HardlinkGroups }

/** `protectedFiles` holds what the project's own walk hid by name. */
export function scanExposedTrees(request: ScanRequest, trees: ExposedTrees, project: ProjectLinks,
  protectedFiles: ProtectedFiles, budget: MountBudget, events: ScanEvent[], walked?: FolderRecord) {
  const { workspace, rules, home } = request;
  const rulesFor = treeRules(rules, home);
  const sizes = new Map<string, number>();
  const covered = new Set(trees.covered);
  const mounted = new Map([{ host: workspace, dev: request.dev, ino: request.ino }, ...trees.readOnly, ...trees.nested,
    ...(trees.git ? [trees.git.common, trees.git.admin] : [])].map((place) => [place.host, place]));
  // Walked on their own, whatever encloses them.
  const separate = new Set([workspace, ...(trees.git ? [trees.git.common.host, trees.git.admin.host] : [])]);
  const limit = request.maxExposedEntries ?? 0;
  let entries = 0;

  const count = (more: number) => {
    entries += more;
    if (entries > limit) {
      throw new Error(`The folders shown next to the project hold more than ${limit} entries, too many to look for ` +
        "protected files before a command. Narrow sandbox.readPaths or sandbox.runtimeExecutables.");
    }
  };

  function walkRoot({ host: root, dev, ino }: MountedPath, hardlinks: Map<string, { links: number; paths: string[] }>) {
    const at = (relative: string) => relative ? path.join(root, relative) : root;
    walkTree({ root, dev, ino, count,
      replaced: `A folder below ${root} was replaced during sandbox setup. Retry when it is stable.`,
      open: ({ relative, info, names }) => {
        const folder = at(relative);
        walked?.add(folder, info);
        sizes.set(folder, names.length);
        return { folder, denied: rulesFor(folder) };
      },
      entry: (_, { folder, denied }, name, _relative, info) => {
        const host = path.join(folder, name);
        const hidden = denied(name);
        if (info.isSymbolicLink()) {
          if (hidden) throw new Error(`Protected path is a symlink, so the sandbox cannot hide what it leads to: ${host}`);
          return false;
        }
        if (info.isDirectory()) {
          if (!hidden) return enters(host, info);
          protectedFiles.addFolder(host);
          return hide(host, true);
        }
        if (hidden || !info.isFile()) {
          protectedFiles.addFile(info);
          return hide(host, false);
        }
        if (info.nlink > 1n) {
          const key = identity(info);
          const group = hardlinks.get(key) ?? { links: Number(info.nlink), paths: [] };
          group.paths.push(host);
          hardlinks.set(key, group);
        }
        return false;
      },
      // Nothing in there can be inspected, and little of it could be read.
      unreadable: (relative) => { hide(at(relative), true); },
    });
  }

  function enters(host: string, info: BigIntStats): boolean {
    if (covered.has(host)) return false;
    const place = mounted.get(host);
    if (place && identity(place) !== identity(info)) throw new Error(`A mounted folder was replaced during sandbox setup: ${host}`);
    return !separate.has(host);
  }

  function hide(host: string, directory: boolean): false {
    events.push({ kind: "hide", host, directory });
    budget.spendMask(directory, budget.exposedViews);
    return false;
  }

  const readOnly: Walked[] = trees.readOnly.map((place) => {
    const hardlinks = new Map<string, { links: number; paths: string[] }>();
    walkRoot(place, hardlinks);
    return { host: place.host, hardlinks };
  });
  let git: Walked | undefined;
  if (trees.git) {
    const hardlinks = new Map<string, { links: number; paths: string[] }>();
    walkRoot(trees.git.common, hardlinks);
    walkRoot(trees.git.admin, hardlinks);
    git = { host: trees.git.common.host, hardlinks };
  }

  // The project and the linked repository can be changed by the command, so all names of a file must lie in the same
  // one of them. Among folders that are only read, a file may have its names in several.
  const own: Walked = { host: workspace, hardlinks: project.hardlinks };
  const writable = git ? [git, own] : [own];
  const names = (within: Walked[], key: string) => within.reduce((sum, { hardlinks }) => sum + (hardlinks.get(key)?.paths.length ?? 0), 0);
  const inside = (outer: Walked[]) => writable.filter((tree) => !outer.includes(tree) && outer.some(({ host }) => isInside(host, tree.host)));
  const hidden = new Set([...readOnly, ...writable].flatMap(({ hardlinks }) => [...hardlinks.keys()].filter((key) => protectedFiles.isNamed(key))));
  for (const group of [[own], ...(git ? [[git]] : []), readOnly]) {
    const all = [...group, ...inside(group)];
    for (const { hardlinks } of group) {
      for (const [key, { links }] of hardlinks) if (names(all, key) !== links) hidden.add(key);
    }
  }
  for (const { hardlinks } of writable) walked?.addLinked(hardlinks, hidden);
  for (const { host, ...place } of trees.files) {
    if (protectedFiles.isNamed(identity(place))) throw new Error(`An approved file is another name of a protected file: ${host}`);
  }
  const granted = new Set(trees.files.map(({ host }) => host));
  const files = new Map<string, string[]>();
  for (const { host, hardlinks } of [...readOnly, ...(git ? [git] : [])]) {
    const found: string[] = [];
    for (const [key, { paths }] of hardlinks) {
      if (hidden.has(key)) found.push(...(protectedFiles.isNamed(key) ? paths : paths.filter((file) => !granted.has(file))));
    }
    if (found.length) files.set(host, found);
  }
  maskExposedLinks({ files, sizes, ...(trees.git ? { objects: path.join(trees.git.common.host, "objects") } : {}),
    anchors: [...mounted.keys(), ...granted] }, project, budget, events);
}
