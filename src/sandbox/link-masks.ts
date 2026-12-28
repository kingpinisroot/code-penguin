// PENGUIN: which files with several hard links the sandbox hides. Runs in the scan worker only.
//
// A hard link is another name of the same file. When not every name of a file was found, the missing one may be a
// protected file, so the known ones are hidden. No name, folder layout or configuration can exempt a link.
import { constants } from "node:fs";
import path from "node:path";
import { isInside } from "../util/pathContainment.js";
import { isGitFolder } from "./git-execution.js";
import { linkInstaller, type LinkInstaller } from "./link-warnings.js";
import type { MountBudget } from "./mount-budget.js";
import { nativeFsSync as fs } from "./native-fs.js";
import { fsPath, pathText } from "./path-bytes.js";
import type { ProtectedFiles } from "./protected-files.js";
import type { ScanEvent } from "./workspace-scan.js";

/** Files with several hard links, by inode: how many links exist, and which of them lie in the walked tree. */
export type HardlinkGroups = ReadonlyMap<string, { links: number; paths: string[] }>;

// Only for reporting and widening a mask to the entire object store. No name can exempt a hard link.
const OBJECT_PATH = /(?:^|\/)objects\/(?:[a-f0-9]{2}\/[a-f0-9]{38}(?:[a-f0-9]{24})?|pack\/pack-[a-f0-9]{40}(?:[a-f0-9]{24})?\.(?:pack|idx|rev|bitmap))$/;

type Listings = ReadonlyMap<string, string[]>;

export interface ProjectLinks {
  workspace: string;
  cwd: string;
  hardlinks: HardlinkGroups;
  /** Names in every folder that was walked, each folder after the ones below it. */
  listings: Listings;
}

/** The nearest checkout and the Git store holding its objects. Only words the recovery hint: no mount depends on it. */
function currentCheckout(workspace: string, cwd: string, listings: Listings) {
  for (let folder = cwd; ; folder = path.dirname(folder)) {
    const relative = path.relative(workspace, folder);
    const names = listings.get(relative);
    if (names?.includes(".git")) {
      const git = path.join(relative, ".git");
      return { checkout: relative, store: listings.has(git) ? git : linkedStore(workspace, folder, listings) };
    }
    if (names && isGitFolder(relative, names)) return { checkout: relative, store: relative };
    if (folder === workspace || folder === "/") return;
  }
}

/** Follow a `.git` file (submodule, worktree, separate Git folder) to a store the walk has listed. */
function linkedStore(workspace: string, checkout: string, listings: Listings): string | undefined {
  const link = smallText(path.join(checkout, ".git"));
  if (!link?.startsWith("gitdir: ")) return;
  const admin = path.resolve(checkout, link.slice("gitdir: ".length));
  const relative = path.relative(workspace, admin);
  if (!listings.get(relative)?.includes("commondir")) return relative;
  const common = smallText(path.join(admin, "commondir"));
  return common === undefined ? undefined : path.relative(workspace, path.resolve(admin, common));
}

/** The first line of a small regular file, or undefined. Never follows a link or waits on a pipe. */
function smallText(target: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(fsPath(target), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return;
    const buffer = Buffer.alloc(4_096);
    return pathText(buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0))).split(/\r?\n/)[0];
  } catch {
    return;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Mask the project's files with a hard link outside the project (or in a place the walk masks). Above the budget masks
 * are grouped: dependency folders together, and Git stores as a whole.
 */
export function maskProjectLinks({ workspace, cwd, hardlinks, listings }: ProjectLinks, protectedFiles: ProtectedFiles, budget: MountBudget,
  events: ScanEvent[]) {
  const masks = new Map<string, boolean>();
  /** Other names of files with a protected name: it is no surprise that these are hidden. */
  const aliases = new Set<string>();
  for (const [key, { links, paths }] of hardlinks) {
    if (links === paths.length) continue;
    for (const relative of paths) {
      masks.set(relative, false);
      if (protectedFiles.isNamed(key)) aliases.add(relative);
    }
  }
  // Mixed fanouts (a local clone with new objects) cannot be folded by the all-children rule below.
  // Only the shared objects of this store count toward masking the entire directory.
  const gitMasks = new Map<string, string[]>();
  for (const relative of masks.keys()) {
    const object = OBJECT_PATH.exec(relative);
    if (!object) continue;
    const git = relative.slice(0, object.index);
    let files = gitMasks.get(git);
    if (!files) {
      const names = listings.get(git);
      if (!names || !isGitFolder(git, names)) continue;
      files = [];
      gitMasks.set(git, files);
    }
    files.push(relative);
    masks.delete(relative);
  }
  const unexplained = new Map<LinkInstaller | undefined, { files: number; example: string }>();
  for (const relative of masks.keys()) {
    if (aliases.has(relative)) continue;
    const installer = linkInstaller(relative);
    const group = unexplained.get(installer);
    if (group) group.files++;
    else unexplained.set(installer, { files: 1, example: relative });
  }
  for (const [installer, group] of unexplained) events.push({ kind: "project-links-warning", ...group, installer });
  if (masks.size > budget.singles(budget.projectViews, gitMasks.size)) {
    // Per-file mounts are costly in dependency stores full of external hard links.
    for (const [folder, names] of listings) {
      if (!folder || !names.length || isInside(path.join(workspace, folder), cwd) ||
          !names.every((name) => masks.has(`${folder}/${name}`))) continue;
      for (const name of names) masks.delete(`${folder}/${name}`);
      masks.set(folder, true);
    }
  }
  for (const [relative, directory] of masks) {
    events.push({ kind: "mask", relative, directory });
    budget.spendMask(directory, budget.projectViews);
  }
  if (!gitMasks.size) return;
  // All stores share one budget of single masks.
  // The smallest stores keep their other objects readable; the rest are hidden as a whole.
  const folded = new Set<string>();
  const limit = budget.singles(budget.projectViews, gitMasks.size);
  let single = 0;
  for (const [git, files] of [...gitMasks].sort(([, a], [, b]) => a.length - b.length)) {
    if (single + files.length > limit) folded.add(git);
    else single += files.length;
  }
  budget.spendMask(false, budget.projectViews, single);
  budget.spendMask(true, budget.projectViews, folded.size);
  const current = currentCheckout(workspace, cwd, listings);
  // Keep enclosing store masks last, even if a repository is nested inside another object store.
  for (const [git, files] of [...gitMasks].sort(([a], [b]) => b.length - a.length)) {
    const wholeStore = folded.has(git);
    if (wholeStore) {
      events.push({ kind: "mask", relative: path.join(git, "objects"), directory: true, gitObjects: true });
    } else {
      for (const relative of files) events.push({ kind: "mask", relative, directory: false });
    }
    if (git === current?.store) events.push({ kind: "git-history-warning", checkout: current.checkout, wholeStore });
  }
}

/** The host folders next to the project, as walked. All paths are absolute. */
export interface ExposedLinks {
  /** Files to hide because of a hard link, by the tree they were found in. */
  files: ReadonlyMap<string, string[]>;
  /** The Git folder of the repository a linked worktree belongs to: one of these trees. */
  repository?: string;
  /** How many entries each walked folder has. */
  sizes: ReadonlyMap<string, number>;
  /** Mounted places that must not disappear below a folder's mask. */
  anchors: readonly string[];
}

/**
 * Mask files outside the project. Few are hidden one by one. Many are hidden with the folder they lie in: the linked
 * repository's object store as a whole, elsewhere first folders without any other entry, then those with the most links.
 */
export function maskExposedLinks({ files, repository, sizes, anchors }: ExposedLinks, project: ProjectLinks, protectedFiles: ProtectedFiles,
  budget: MountBudget, events: ScanEvent[]) {
  const objects = repository === undefined ? undefined : path.join(repository, "objects");
  const limit = budget.masks(budget.exposedViews);
  const masks = new Map<string, boolean>();
  const approved = { files: 0, folders: [] as string[] };
  for (const [tree, found] of files) {
    const shared = objects ? found.filter((host) => isInside(objects, host)) : [];
    const others = shared.length ? found.filter((host) => !isInside(objects!, host)) : found;
    for (const host of others) masks.set(host, false);
    if (tree === repository) {
      if (others.length) events.push({ kind: "repository-links-warning", files: others.length, folder: tree });
    } else {
      approved.files += others.length;
      approved.folders.push(tree);
    }
    if (!shared.length) continue;
    const wholeStore = shared.length > limit;
    if (wholeStore) masks.set(objects!, true);
    else for (const host of shared) masks.set(host, false);
    // The project itself is the linked worktree, unless the command runs in another repository inside it.
    const current = currentCheckout(project.workspace, project.cwd, project.listings);
    if (current?.checkout === "") events.push({ kind: "git-history-warning", checkout: "", wholeStore });
  }
  if (approved.files) events.push({ kind: "approved-links-warning", ...approved, unsearched: protectedFiles.unsearched });
  const kept = new Set<string>();
  for (const anchor of anchors) for (let host = anchor; !kept.has(host); host = path.dirname(host)) kept.add(host);
  for (const complete of [true, false]) {
    while (masks.size > limit) {
      const groups = new Map<string, string[]>();
      for (const host of masks.keys()) {
        const folder = path.dirname(host);
        if (kept.has(folder) || !sizes.has(folder)) continue;
        const group = groups.get(folder);
        if (group) group.push(host);
        else groups.set(folder, [host]);
      }
      const foldable = [...groups].filter(([folder, hosts]) => complete ? hosts.length === sizes.get(folder) : hosts.length > 1)
        .sort(([, a], [, b]) => b.length - a.length);
      if (!foldable.length) break;
      for (const [folder, hosts] of foldable) {
        if (masks.size <= limit) break;
        for (const host of hosts) masks.delete(host);
        masks.set(folder, true);
      }
    }
  }
  if (masks.size > limit) {
    throw new Error(`The folders ${[...files.keys()].join(", ")} hold too many further names of protected files for the sandbox to hide. ` +
      "Remove them from sandbox.readPaths and sandbox.runtimeExecutables, or install their contents as copies.");
  }
  for (const [host, directory] of masks) events.push({ kind: "hide", host, directory });
}
