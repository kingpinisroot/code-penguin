// PENGUIN: the repository of a project that is a linked worktree. Its Git folder lies outside the project, and the sandbox
// mounts it next to the project at its own path.
import { constants, type BigIntStats } from "node:fs";
import path from "node:path";
import { isInside as inside } from "../util/pathContainment.js";
import type { MountedPath } from "./exposed-trees.js";
import { isGitFolder } from "./git-execution.js";
import { isPrivateRuntime, type MountViews } from "./mount-views.js";
import { nativeFs as fs } from "./native-fs.js";
import { fsPath, listNames, pathText, realPath } from "./path-bytes.js";

export type DenyCheck = (absolute: string, relative: string) => boolean;
/** What a mount source was inspected as; `BindRoot` refuses anything else. */
export type Identity = Pick<BigIntStats, "dev" | "ino" | "isDirectory" | "isFile">;
export type BindRoot = (source: string, destination: string, expected: Identity, writable?: boolean, mounts?: string[]) => Promise<void>;

const SMALL_GIT_FILE = 4096;

export async function readSmall(file: string): Promise<string | undefined> {
  const handle = await fs.open(fsPath(file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > SMALL_GIT_FILE) return undefined;
    const text = pathText(await handle.readFile());
    // Keep the existing text parser. For byte paths strip only Git's trailing line endings.
    return text.isWellFormed() ? text.trim() : text.replace(/[\r\n]+$/, "");
  } finally {
    await handle.close();
  }
}

/** The repository a linked worktree belongs to, as inspected before the scan. */
export interface LinkedGit {
  common: MountedPath;
  admin: MountedPath;
  names: string[];
  /** Folders of the repository the sandbox replaces with empty ones. */
  covered: string[];
}

/**
 * When the project is a linked worktree, find its admin folder and the repository's common Git folder. Only a worktree
 * Git itself linked is accepted: the project's `.git` file, the admin folder's back link and its `commondir` must all agree.
 */
export async function findLinkedGit(workspace: string, denied: DenyCheck): Promise<LinkedGit | undefined> {
  const pointer = await readSmall(path.join(workspace, ".git"));
  const match = pointer?.match(pointer.isWellFormed() ? /^gitdir: (.+)$/ : /^gitdir: (.+)$/s);
  if (!match) return;
  const gitDir = await realPath(path.resolve(workspace, match[1]!)).catch(() => undefined);
  if (!gitDir || inside(workspace, gitDir)) return;
  const common = await readSmall(path.join(gitDir, "commondir"));
  const back = await readSmall(path.join(gitDir, "gitdir"));
  if (!common || !back) return;
  const commonDir = await realPath(path.resolve(gitDir, common)).catch(() => undefined);
  const backTarget = await realPath(path.resolve(gitDir, back)).catch(() => undefined);
  if (!commonDir || path.dirname(gitDir) !== path.join(commonDir, "worktrees") || inside(workspace, commonDir) ||
      backTarget !== path.join(workspace, ".git")) return;
  if (denied(commonDir, ".") || isPrivateRuntime(commonDir)) return;
  const [commonInfo, gitInfo] = await Promise.all([fs.lstat(fsPath(commonDir), { bigint: true }), fs.lstat(fsPath(gitDir), { bigint: true })]);
  const names = await listNames(commonDir);
  if (!commonInfo.isDirectory() || !gitInfo.isDirectory() || !isGitFolder(".git", names)) return;
  return { common: { host: commonDir, dev: commonInfo.dev, ino: commonInfo.ino }, admin: { host: gitDir, dev: gitInfo.dev, ino: gitInfo.ino }, names,
    // Other chats' worktrees and submodule repositories are not this project's business.
    covered: ["worktrees", ...(names.includes("modules") ? ["modules"] : [])].map((name) => path.join(commonDir, name)) };
}

/**
 * Mount the Git folders of a linked worktree at their own paths (writable in workspace-write, as for a Git folder inside
 * the project). Sibling worktrees and submodule folders of the repository stay hidden. Returns the folders to protect.
 */
export async function mountLinkedGit(workspace: string, { common, admin, names, covered }: LinkedGit, writable: boolean, readRoots: readonly string[],
  bindRoot: BindRoot, args: string[], views: MountViews): Promise<GitFolder[]> {
  const folder = { isDirectory: () => true, isFile: () => false };
  // Parent folders the sandbox does not have yet; a read root already holds its own.
  const parents: string[] = [];
  for (let current = path.dirname(common.host); current !== "/" && !readRoots.some((root) => inside(root, current)); current = path.dirname(current)) {
    parents.unshift(current);
  }
  for (const parent of parents) args.push("--dir", parent);
  await bindRoot(common.host, common.host, { ...common, ...folder }, writable);
  views.add(common.host, common.host);
  for (const hidden of covered) {
    args.push("--tmpfs", hidden);
    views.add(hidden);
  }
  args.push("--dir", admin.host);
  await bindRoot(admin.host, admin.host, { ...admin, ...folder }, writable);
  views.add(admin.host, admin.host);
  for (const hidden of covered) args.push("--remount-ro", hidden);
  return [
    { host: common.host, label: "the repository's Git folder", names, top: workspace, otherCheckout: true },
    { host: admin.host, label: "the worktree's Git folder", names: await listNames(admin.host), top: workspace },
  ];
}

/**
 * The places at which another mount, such as a runtime's dependency link to the Git folder, shows what the repository's
 * own mounts hide or replace. `runtimes` are the host folders mounted under another path.
 */
export function aliasesOfHidden({ common, admin, names, covered }: LinkedGit, views: MountViews, runtimes: readonly string[]): Map<string, boolean> {
  const hidden = new Map(covered.map((host) => [host, true]));
  // Its own mounts show an empty folder for the reflogs and a sanitized copy of the configuration.
  for (const [name, directory] of [["logs", true], ["config", false], ["config.worktree", false]] as const) {
    if (names.includes(name)) hidden.set(path.join(common.host, name), directory);
  }
  const places = new Map<string, boolean>();
  for (const [host, directory] of hidden) {
    if (runtimes.some((source) => source !== host && inside(host, source) && !inside(admin.host, source))) {
      throw new Error("Sandbox runtime is inside a protected directory.");
    }
    for (const visible of views.placesOf(host)) if (visible !== host) places.set(visible, directory);
  }
  return places;
}

/**
 * One Git folder to protect. Inside the project it is seen below /workspace; the common folder of a linked worktree
 * outside the project keeps its own path. `top` is the working tree a relative core.hooksPath starts from.
 */
export interface GitFolder {
  host: string; label: string; names: string[]; top?: string;
  /** The common folder of a linked worktree: its own checkout's HEAD and index belong to another working tree. */
  otherCheckout?: boolean;
}
