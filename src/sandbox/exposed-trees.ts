// PENGUIN: finds what must stay hidden in the host folders a sandboxed command sees next to its project: the Git
// folders of a linked worktree, approved read roots and runtime packages. Runs in the scan worker only.
//
// The rules are the project's own: denied names and paths, special files, and every further name of a protected file. In
// the project and its repository a file is also hidden when the walk did not find all of its names. Folders that are only
// read are the owner's choice, and no command can create a link there: pnpm, Bun and uv fill them with links to a store.
import path from "node:path";
import type { BigIntStats } from "node:fs";
import { isInside } from "../util/pathContainment.js";
import { treeRules } from "./deny-rules.js";
import type { FolderRecord } from "./launch-check.js";
import { maskExposedLinks, type HardlinkGroups, type ProjectLinks } from "./link-masks.js";
import type { MountBudget } from "./mount-budget.js";
import { nativeFsSync as fs } from "./native-fs.js";
import { fsPath } from "./path-bytes.js";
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
  for (const host of covered) protectedFiles.addFolder(host);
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
      // Nothing in there can be inspected, and little of it could be read. Any file might have a further name in it.
      unreadable: (relative) => {
        protectedFiles.addFolder(at(relative));
        hide(at(relative), true);
      },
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

  /** A file the owner named stays visible unless another of its names is protected, or might be. */
  function checkFile({ host, ...place }: MountedPath) {
    const key = identity(place);
    const info = fs.lstatSync(fsPath(host), { bigint: true, throwIfNoEntry: false });
    if (!info || identity(info) !== key) throw new Error(`An approved file was replaced during sandbox setup: ${host}. Retry when it is stable.`);
    if (!protectedFiles.isNamed(key)) {
      const known = new Set([host]);
      for (const tree of [...writable, ...readOnly]) for (const file of tree.hardlinks.get(key)?.paths ?? []) known.add(path.resolve(tree.host, file));
      if (BigInt(known.size) === info.nlink || !protectedFiles.hasName(key)) return;
      if (protectedFiles.unsearched !== undefined) {
        throw new Error(`An approved file may be another name of a protected file: ${host}. It has names that were not found, and the folder ` +
          `${protectedFiles.unsearched} could not be looked through for them. Make that folder readable for your account, leave it out of the ` +
          "approved folders, or replace the file with a copy.");
      }
    }
    throw new Error(`An approved file is another name of a protected file: ${host}`);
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

  // The project and the linked repository can be changed by the command, so all names of a file must lie in one of them.
  const own: Walked = { host: workspace, hardlinks: project.hardlinks };
  const writable = git ? [git, own] : [own];
  const names = (within: readonly Walked[], key: string) => within.reduce((sum, { hardlinks }) => sum + (hardlinks.get(key)?.paths.length ?? 0), 0);
  const inside = (outer: Walked[]) => writable.filter((tree) => !outer.includes(tree) && outer.some(({ host }) => isInside(host, tree.host)));
  const hidden = new Set<string>();
  for (const tree of writable) {
    const all = [tree, ...inside([tree])];
    for (const [key, { links }] of tree.hardlinks) if (protectedFiles.isNamed(key) || names(all, key) !== links) hidden.add(key);
  }
  const found = new Map<string, number>();
  for (const { hardlinks } of [...writable, ...readOnly]) for (const [key, { paths }] of hardlinks) found.set(key, (found.get(key) ?? 0) + paths.length);
  for (const { hardlinks } of writable) walked?.addLinked(hardlinks, hidden);
  const granted = new Set(trees.files.map(({ host }) => host));
  for (const place of trees.files) checkFile(place);
  const files = new Map<string, string[]>();
  for (const tree of [...readOnly, ...(git ? [git] : [])]) {
    const aliases: string[] = [];
    for (const [key, { links, paths }] of tree.hardlinks) {
      if (protectedFiles.isNamed(key)) aliases.push(...paths);
      // When every name of a file was found, none lies in a protected folder.
      else if (tree === git ? hidden.has(key) : found.get(key) !== links && protectedFiles.hasName(key)) aliases.push(...paths.filter((file) => !granted.has(file)));
    }
    if (aliases.length) files.set(tree.host, aliases);
  }
  maskExposedLinks({ files, repository: git?.host, sizes, anchors: [...mounted.keys(), ...granted] }, project, protectedFiles, budget, events);
}
