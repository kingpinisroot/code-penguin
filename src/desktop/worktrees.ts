// PENGUIN: Git worktrees for chats that work on their own branch.
//
// A worktree chat runs in `<data>/code-penguin/worktrees/<projectId>/<chatId>`
// on the branch `penguin/<chatId>`. The folder is derived from the two IDs and
// never taken from a client. Creation and removal run Git with the hardened
// environment of the workbench Git writes (git-write.ts), require a trusted
// project whose own config names no programs, never run hooks during the
// checkout, and never discard work silently: a worktree with changes is only
// removed when the user confirmed it.
import { realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { SessionWorktree } from "../sessions/index.js";
import { gitOutput, openCheckedRepository, runGitWrite, type GitWriteScope } from "./git-write.js";
import { WorkbenchError } from "./workbench.js";

/** Worktrees one project may have at a time. */
export const WORKTREE_LIMIT = 8;

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CHAT_ID = /^[a-z0-9][a-z0-9-]{0,127}$/;
/** A base the user may name: a branch, tag or commit, never an option. */
const BASE_NAME = /^(?!-)(?!.*(?:\.\.|@\{|\/\/))[A-Za-z0-9._\/-]{1,200}$/;

const inside = (parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** `$XDG_DATA_HOME/code-penguin/worktrees`, by default under `~/.local/share`. */
export function worktreeRoot(env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(homedir(), ".local", "share");
  return path.join(path.resolve(data), "code-penguin", "worktrees");
}

/** The worktree folder of one chat. Throws for IDs that could leave the root. */
export function worktreeFolder(projectId: string, chatId: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!PROJECT_ID.test(projectId) || !CHAT_ID.test(chatId)) throw new WorkbenchError(400, "invalid_parameter", "Invalid project or chat ID.");
  return path.join(worktreeRoot(env), projectId, chatId);
}

export const worktreeBranch = (chatId: string) => `penguin/${chatId}`;

/** Chat IDs with a worktree folder in a project, including chats that were deleted. */
export async function worktreeChats(projectId: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  if (!PROJECT_ID.test(projectId)) return [];
  const entries = await fs.readdir(path.join(worktreeRoot(env), projectId), { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && CHAT_ID.test(entry.name)).map((entry) => entry.name);
}

/** How many worktree folders a project has; with `live`, only those of chats that still exist. */
export async function worktreeCount(projectId: string, env: NodeJS.ProcessEnv = process.env,
  live?: (chatId: string) => Promise<boolean>): Promise<number> {
  const chats = await worktreeChats(projectId, env);
  if (!live) return chats.length;
  return (await Promise.all(chats.map(live))).filter(Boolean).length;
}

export interface CreateWorktreeOptions {
  /** The project folder, trusted state and deny rules. */
  scope: GitWriteScope;
  projectId: string;
  chatId: string;
  /** Branch, tag or commit to start from; the project's current branch by default. */
  base?: string;
  /** Whether a chat still exists: the folders of deleted chats do not count towards the limit. */
  live?: (chatId: string) => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/** Create the worktree of a chat. Returns the record to store in the chat's header. */
export async function createWorktree(options: CreateWorktreeOptions): Promise<SessionWorktree> {
  const { scope, projectId, chatId, signal } = options;
  const env = options.env ?? process.env;
  const folder = worktreeFolder(projectId, chatId, env);
  const repo = await openCheckedRepository(scope, signal);
  const superproject = await runGitWrite(repo.root, ["rev-parse", "--show-superproject-working-tree"], 15_000, signal);
  if (superproject.stdout.trim()) {
    throw new WorkbenchError(409, "worktree_unsupported", "Worktree chats are not available inside a submodule.");
  }
  if (await worktreeCount(projectId, env, options.live) >= WORKTREE_LIMIT) {
    throw new WorkbenchError(409, "worktree_limit",
      `This project already has ${WORKTREE_LIMIT} worktrees. Remove one from its chat first.`, { limit: WORKTREE_LIMIT });
  }
  let base = options.base;
  if (base !== undefined && (typeof base !== "string" || !BASE_NAME.test(base))) {
    throw new WorkbenchError(400, "invalid_parameter", "Choose a branch, tag or commit to start from.");
  }
  if (!base) {
    const branch = await runGitWrite(repo.root, ["symbolic-ref", "--quiet", "--short", "HEAD"], 15_000, signal);
    base = branch.code === 0 && branch.stdout.trim() ? branch.stdout.trim() : undefined;
  }
  const commit = await runGitWrite(repo.root, ["rev-parse", "--verify", "--quiet", `${base ?? "HEAD"}^{commit}`], 15_000, signal);
  if (commit.code !== 0 || !commit.stdout.trim()) {
    throw new WorkbenchError(409, "worktree_failed", options.base
      ? `There is no commit named ${base} to start from.`
      : "This repository has no commit yet. Commit once, then start a worktree chat.");
  }
  const sha = commit.stdout.trim();
  base ??= sha.slice(0, 12);
  const branch = worktreeBranch(chatId);
  const taken = await runGitWrite(repo.root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], 15_000, signal);
  if (taken.code === 0) throw new WorkbenchError(409, "worktree_failed", `The branch ${branch} already exists.`);
  if (await fs.lstat(folder).then(() => true, () => false)) {
    throw new WorkbenchError(409, "worktree_failed", "A worktree folder for this chat already exists.");
  }
  await fs.mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
  // The checkout runs no hooks (post-checkout); commits in the worktree run them as usual.
  const added = await runGitWrite(repo.root, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--lock",
    "--reason", `Code Penguin chat ${chatId}`, "-b", branch, folder, sha], 300_000, signal);
  if (added.code !== 0) {
    throw new WorkbenchError(409, "worktree_failed", "Git could not create the worktree.", { output: gitOutput(added) });
  }
  try {
    // A project in a subfolder of its repository keeps working in the same subfolder.
    const prefix = path.relative(repo.toplevel, repo.root);
    const real = await fs.realpath(folder);
    const workspace = path.join(real, prefix);
    if (!inside(real, workspace) || !(await fs.stat(workspace)).isDirectory()) {
      throw new WorkbenchError(409, "worktree_failed", "The project folder does not exist on the start commit.");
    }
    return { path: workspace, branch, base, projectWorkspace: scope.workspace, createdAt: new Date().toISOString() };
  } catch (error) {
    await discard(repo.root, folder, branch, signal);
    throw error;
  }
}

/** Undo a worktree created moments ago: nothing in it is the user's work yet. */
export async function discardNewWorktree(scope: GitWriteScope, projectId: string, chatId: string, env: NodeJS.ProcessEnv = process.env) {
  const repo = await openCheckedRepository(scope);
  await discard(repo.root, worktreeFolder(projectId, chatId, env), worktreeBranch(chatId));
  await runGitWrite(repo.root, ["worktree", "prune"], 60_000);
}

async function discard(projectRoot: string, folder: string, branch: string, signal?: AbortSignal) {
  await runGitWrite(projectRoot, ["worktree", "remove", "--force", "--force", folder], 60_000, signal).catch(() => undefined);
  await runGitWrite(projectRoot, ["branch", "-D", branch], 15_000, signal).catch(() => undefined);
}

export interface RemoveWorktreeOptions {
  scope: GitWriteScope;
  projectId: string;
  chatId: string;
  /** Remove even with uncommitted changes. Only after the user confirmed it. */
  force?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/** Remove a chat's worktree. The branch stays. Refuses uncommitted changes unless `force`. */
export async function removeWorktree(options: RemoveWorktreeOptions): Promise<{ removed: true; branch: string }> {
  const { scope, projectId, chatId, signal } = options;
  const env = options.env ?? process.env;
  const folder = worktreeFolder(projectId, chatId, env);
  const branch = worktreeBranch(chatId);
  const repo = await openCheckedRepository(scope, signal);
  const present = await fs.lstat(folder).then((info) => info.isDirectory(), () => false);
  if (present) {
    // Ignored files (.env, node_modules, build output) are deleted with the folder too, so they count.
    const status = await runGitWrite(folder, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=traditional"], 60_000, signal);
    if (status.code !== 0) throw new WorkbenchError(409, "worktree_failed", "Git could not read the worktree.", { output: gitOutput(status) });
    const entries = status.stdout.split("\0").filter((entry) => /^[ MADRCU?!]{2} /.test(entry));
    const ignored = entries.filter((entry) => entry.startsWith("!! ")).length;
    const changes = entries.length - ignored;
    if ((changes || ignored) && options.force !== true) {
      const parts = [...(changes ? [`${changes} uncommitted ${changes === 1 ? "change" : "changes"}`] : []),
        ...(ignored ? [`${ignored} ignored ${ignored === 1 ? "file or folder" : "files or folders"} (such as .env or node_modules)`] : [])];
      throw new WorkbenchError(409, "worktree_dirty",
        `The worktree has ${parts.join(" and ")}. Commit what you need, or confirm that they are deleted.`, { changes, ignored });
    }
    await runGitWrite(repo.root, ["worktree", "unlock", folder], 15_000, signal);
    const removed = await runGitWrite(repo.root, ["worktree", "remove", ...(changes || ignored ? ["--force"] : []), folder], 120_000, signal);
    if (removed.code !== 0) throw new WorkbenchError(409, "worktree_failed", "Git could not remove the worktree.", { output: gitOutput(removed) });
  }
  await runGitWrite(repo.root, ["worktree", "prune"], 60_000, signal);
  await fs.rmdir(path.dirname(folder)).catch(() => undefined);
  return { removed: true, branch };
}

/** The run folder of a chat's worktree when its record is valid and the folder exists; undefined otherwise. */
export function activeWorktreePath(session: { id: string; worktree?: SessionWorktree } | undefined, projectId: string,
  env: NodeJS.ProcessEnv = process.env): string | undefined {
  const worktree = session?.worktree;
  if (!worktree || worktree.branch !== worktreeBranch(session.id)) return undefined;
  try {
    const real = realpathSync(worktreeFolder(projectId, session.id, env));
    return inside(real, worktree.path) && statSync(worktree.path).isDirectory() ? worktree.path : undefined;
  } catch {
    return undefined;
  }
}

/** The project and chat a path inside the worktree root belongs to. */
export function worktreeOwner(target: string, env: NodeJS.ProcessEnv = process.env): { projectId: string; chatId: string } | undefined {
  const root = worktreeRoot(env);
  let realRoot = root;
  try { realRoot = realpathSync(root); } catch { /* not created yet */ }
  for (const base of new Set([root, realRoot])) {
    const relative = path.relative(base, target);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    const [projectId = "", chatId = ""] = relative.split(path.sep);
    if (PROJECT_ID.test(projectId) && CHAT_ID.test(chatId)) return { projectId, chatId };
  }
  return undefined;
}
