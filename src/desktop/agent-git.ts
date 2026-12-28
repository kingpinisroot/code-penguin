// PENGUIN: Git for Penguin's own agent (git_commit, git_push, git_pull_request), in this run's folder.
//
// Git runs hooks with the user's rights, and an agent decides when it commits. Unless the run has Full Access, a hook
// the project controls therefore never runs on the host unannounced:
// - every command that only reads or stages runs without the project's hooks,
// - a commit whose hooks belong to the project happens inside the run's sandbox, where they behave as in the agent's
//   own shell,
// - when that is not possible, or the agent says a hook needs more than the sandbox allows, the user is asked every
//   time, and the card names the hooks,
// - a push asks every time anyway and names the project's push hooks, because it needs the user's sign-in.
// Hooks from the user's own folder outside the project (a global core.hooksPath) are the user's: they run as always.
// The user's own writes in the Git panel do not pass here.
import { accessSync, constants, existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { HostToolContext } from "../core/tool-runner.js";
import { hookScriptsFolder, readGitExecution, realOf } from "../sandbox/git-execution.js";
import type { SandboxManager } from "../sandbox/manager.js";
import { fsPath } from "../sandbox/path-bytes.js";
import { bash } from "../tools/bash.js";
import { isInside } from "../util/pathContainment.js";
import type { AgentGit } from "./agent-tools.js";
import { GIT_WRITE_LIMITS, gitCommit, gitCommitPreview, gitPullRequest, gitPush, gitStage, openCheckedRepository, runGitWrite,
  withHooksFolder, type CommitRunner, type GitRepository, type GitWriteScope } from "./git-write.js";
import type { ActiveRun } from "./runs-api-types.js";
import { WorkbenchError } from "./workbench.js";

/** Hooks a plain `git commit` runs. */
const COMMIT_HOOKS = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "post-index-change", "reference-transaction", "pre-auto-gc"];
const PUSH_HOOKS = ["pre-push", "reference-transaction"];

interface ActiveHooks {
  /** Who decides what runs: the project (its own Git folder, configuration or files) or the user. */
  owner: "project" | "user";
  folder: string;
  names: string[];
}

/** The hooks Git would run for these events, or undefined when there are none. */
function activeHooks(repo: GitRepository, commonDir: string, events: readonly string[]): ActiveHooks | undefined {
  const { hooks } = readGitExecution(repo.root);
  if (!hooks) return undefined;
  const scripts = hookScriptsFolder(hooks.path, repo.toplevel);
  const names = events.filter((name) => {
    try { accessSync(fsPath(path.join(hooks.path, name)), constants.X_OK); } catch { return false; }
    // Husky installs a wrapper for every event; only those with a script do something.
    return scripts === hooks.path || existsSync(fsPath(path.join(scripts, name)));
  });
  if (!names.length) return undefined;
  if (!hooks.path.isWellFormed()) {
    throw new WorkbenchError(409, "git_failed", "This project's Git hooks are in a folder whose name is not valid UTF-8. Rename it, or use Git in a terminal.");
  }
  const ownScope = hooks.scope === undefined || hooks.scope === "local" || hooks.scope === "worktree";
  const inProject = [hooks.path, realOf(hooks.path)].some((folder) =>
    [repo.toplevel, repo.root, repo.gitDir, commonDir].some((place) => isInside(place, folder)));
  return { owner: ownScope || inProject ? "project" : "user", folder: hooks.path, names };
}

/** The hooks folder as a card shows it. */
function shownFolder(folder: string, toplevel: string): string {
  if (isInside(toplevel, folder)) return path.relative(toplevel, folder) || ".";
  return isInside(homedir(), folder) ? path.join("~", path.relative(homedir(), folder)) : folder;
}

interface HookPlan {
  /** For commands that only read or stage. */
  quiet: string | undefined;
  /** The project's hooks the write itself runs, for the card. */
  card?: { names: string[]; folder: string; place: "sandbox" | "host" };
  /** The project's hooks folder, for a write the user approved with these hooks. */
  folder?: string;
  sandboxFolder?: string;
}

/** The common Git folder of a linked worktree, otherwise the Git folder itself. */
async function commonFolder(gitDir: string): Promise<string> {
  const common = (await readFile(path.join(gitDir, "commondir"), "utf8").catch(() => "")).trim();
  return common ? realOf(path.resolve(gitDir, common)) : gitDir;
}

/** Decide where the project's hooks for these events may run. `sandbox` is undefined for writes that cannot use it. */
async function planHooks(scope: GitWriteScope, events: readonly string[], sandbox?: SandboxManager, signal?: AbortSignal): Promise<HookPlan> {
  const repo = await withHooksFolder(undefined, () => openCheckedRepository(scope, signal));
  const commonDir = await commonFolder(repo.gitDir);
  const hooks = activeHooks(repo, commonDir, events);
  if (hooks?.owner === "user") return { quiet: hooks.folder };
  if (!hooks) return { quiet: undefined };
  // The sandbox shows the project only, so the project must be the repository's top folder, with its Git folder inside
  // it or (linked worktree) in the repository it names.
  const linked = commonDir !== repo.gitDir && path.dirname(repo.gitDir) === path.join(commonDir, "worktrees");
  const folder = realOf(hooks.folder);
  // mountLinkedGit exposes the shared hooks at their host path. Everything in the checkout moves to /workspace.
  const sandboxFolder = isInside(repo.root, folder) ? path.join("/workspace", path.relative(repo.root, folder))
    : linked && folder === path.join(commonDir, "hooks") ? folder : undefined;
  const visible = repo.toplevel === repo.root && (isInside(repo.root, repo.gitDir) || linked) && sandboxFolder &&
    hooks.names.every((name) => {
      const file = path.join(folder, name);
      // An absolute symlink can break when the checkout moves to /workspace.
      return realOf(file) === file && !scope.isDenied(file);
    });
  const place = visible && sandbox?.canWrite() && sandbox.enforcement().status === "full" ? "sandbox" : "host";
  return { quiet: undefined, folder: hooks.folder, sandboxFolder, card: { names: hooks.names, folder: shownFolder(hooks.folder, repo.toplevel), place } };
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const NOTHING_COMMITTED = "Nothing was committed.";
const ASK_HOST = "If a hook needs more than the sandbox allows, call git_commit again with outsideSandbox: true. The user is asked first.";

/** Commits inside the run's sandbox, the way a `git commit` in the agent's shell does, with the user's time zone. */
function sandboxCommit(sandbox: SandboxManager, workspace: string, hooksFolder: string): CommitRunner {
  return async (repo, args, signal) => {
    const head = async () => (await runGitWrite(repo.root, ["rev-parse", "--verify", "--quiet", "HEAD"], 15_000, signal)).stdout.trim();
    const before = await head();
    const settings = { TZ: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", LC_ALL: "C.UTF-8", GIT_EDITOR: "true", GIT_PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0" };
    // Automatic maintenance would be cut off when the sandbox ends.
    const command = ["exec", "env", ...Object.entries(settings).map(([key, value]) => `${key}=${value}`), "git", "-c", "maintenance.auto=false",
      "-c", `core.hooksPath=${hooksFolder}`, ...args]
      .map(quote).join(" ").replace(/^'exec'/, "exec");
    const result = await bash({ command, timeoutMs: GIT_WRITE_LIMITS.localMs }, { workspace, sandbox, signal }).catch((error: unknown) => {
      throw new WorkbenchError(409, "git_failed", `The sandbox could not start, so this project's hooks did not run. ${NOTHING_COMMITTED} ${ASK_HOST}`,
        { output: error instanceof Error ? error.message : String(error) });
    });
    if (signal?.aborted) throw new WorkbenchError(409, "git_failed", "The request was cancelled.");
    if (result.timedOut) {
      throw new WorkbenchError(504, "git_timeout", `Git did not finish within ${GIT_WRITE_LIMITS.localMs / 1000} s.`, { limit: GIT_WRITE_LIMITS.localMs });
    }
    if (result.exitCode !== 0) return { stdout: result.stdout, stderr: result.stderr, code: result.exitCode };
    const after = await head();
    if (!after || after === before) throw new WorkbenchError(500, "git_failed", `Git reported success but the branch did not move. ${NOTHING_COMMITTED}`);
    await recordReflog(repo, before, after, signal);
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  };
}

/**
 * Reflogs are a scratch folder in the sandbox, so the commit is noted here as Git on the host would have done it. Git
 * before 2.51 cannot write an entry; the commit then has none, like every commit from the agent's shell.
 */
async function recordReflog(repo: GitRepository, before: string, after: string, signal?: AbortSignal): Promise<void> {
  const off = await runGitWrite(repo.root, ["config", "--type=bool", "--get", "core.logAllRefUpdates"], 15_000, signal);
  if (off.stdout.trim() === "false") return;
  const branch = (await runGitWrite(repo.root, ["symbolic-ref", "--quiet", "HEAD"], 15_000, signal)).stdout.trim();
  const subject = (await runGitWrite(repo.root, ["log", "-1", "--format=%s", after], 15_000, signal)).stdout.trim();
  for (const ref of ["HEAD", ...(branch ? [branch] : [])]) {
    await runGitWrite(repo.root, ["reflog", "write", ref, before || "0".repeat(after.length), after,
      `commit${before ? "" : " (initial)"}: ${subject}`], 15_000, signal);
  }
}

/** Git for Penguin's own agent, in this run's folder; consequential steps ask through the loop (confirm). */
export function createAgentGit({ ctx, plan, slot }: ActiveRun): AgentGit | undefined {
  const { workbenchContext, trustFor, serialGitWrite } = ctx;
  const { project, projectId, runWorkspace } = plan;
  if (!project.workspace) return undefined;
  const gitScope = async (): Promise<GitWriteScope> => {
    const { scope } = await workbenchContext(projectId, false, slot.sessionId);
    const [current, run] = await Promise.all([realpath(scope.workspace).catch(() => scope.workspace), realpath(runWorkspace).catch(() => runWorkspace)]);
    if (current !== run) throw new WorkbenchError(409, "workspace_changed", "This chat's folder changed during the run. Send a new message to continue there.");
    return { ...scope, trusted: await trustFor(scope.workspace) };
  };
  /** The sandbox of the run's own shell; undefined with Full Access, where a command has the user's rights already. */
  const confined = ({ parent }: HostToolContext) => !parent || parent.sandboxManager.getMode() !== "off";
  const declined = (what: string) => ({ done: false, note: `The user declined this ${what}. Do not retry it unless they ask.` });
  const moved = (what: string) => new WorkbenchError(409, "preview_changed", `The ${what} changed while the approval was open. Call the tool again.`);

  const commit = async (scope: GitWriteScope, args: Record<string, unknown>, message: string, context: HostToolContext, hooks?: HookPlan) => {
    const { signal, confirm, parent } = context;
    const { paths } = args;
    const preview = await gitCommitPreview(scope, { paths }, signal);
    if (!preview.stat.files) throw new WorkbenchError(409, "nothing_to_commit", "Nothing to commit: pass the changed files in paths, or stage them first.");
    const card = hooks?.card;
    const host = card?.place === "host";
    if (!await confirm?.({ ...(host ? { always: true } : {}),
      reason: host ? "Commit these changes and run this project's Git hooks outside the sandbox?" : "Commit these changes?",
      args: { message, branch: preview.branch, files: preview.files, stat: preview.stat, ...(card ? { hooks: card } : {}) } })) {
      return declined("commit");
    }
    return serialGitWrite(scope.workspace, async () => {
      // The user approved these files: refuse when they changed while the card was open.
      const now = await gitCommitPreview(scope, { paths }, signal);
      if (JSON.stringify(now) !== JSON.stringify(preview)) {
        throw new WorkbenchError(409, "preview_changed", "The changes moved while the approval was open. Call git_commit again.");
      }
      if (hooks && JSON.stringify(await planCommit(scope, args, context)) !== JSON.stringify(hooks)) throw moved("project's Git hooks");
      if (paths !== undefined) await gitStage(scope, { paths }, signal);
      if (!card) return gitCommit(scope, { message }, signal);
      if (host) return withHooksFolder(hooks.folder, () => gitCommit(scope, { message }, signal));
      return gitCommit(scope, { message }, signal, sandboxCommit(parent!.sandboxManager, parent!.workspace, hooks.sandboxFolder!)).catch((error: unknown) => {
        if (!(error instanceof WorkbenchError) || error.code !== "hook_failed") throw error;
        throw new WorkbenchError(409, "hook_failed", `The commit was rejected. This project's hooks ran in the sandbox, without the user's home ` +
          `folder. Git's output is below. Fix what the hook reports. ${ASK_HOST}`, error.details as Record<string, unknown> | undefined);
      });
    });
  };
  const planCommit = (scope: GitWriteScope, args: Record<string, unknown>, { parent, signal }: HostToolContext) =>
    planHooks(scope, COMMIT_HOOKS, args.outsideSandbox === true ? undefined : parent?.sandboxManager, signal);

  return {
    async commit(args, context) {
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!message) throw new WorkbenchError(400, "invalid_parameter", "Write a commit message.", { parameter: "message" });
      const scope = await gitScope();
      if (!confined(context)) return commit(scope, args, message, context);
      const hooks = await planCommit(scope, args, context);
      return withHooksFolder(hooks.quiet, () => commit(scope, args, message, context, hooks));
    },
    async push(_args, context) {
      const { signal, confirm } = context;
      const scope = await gitScope();
      const hooks = confined(context) ? await planHooks(scope, PUSH_HOOKS, undefined, signal) : undefined;
      const quiet = <T>(action: () => Promise<T>) => hooks ? withHooksFolder(hooks.quiet, action) : action();
      const { preview } = await quiet(() => gitPush(scope, {}, signal)) as { preview: { remote: string; url: string; branch: string;
        remoteBranch: string; setsUpstream: boolean; sha: string; ahead: number; behind: number; commits: unknown[] } };
      if (!preview.ahead && !preview.setsUpstream) return { pushed: false, note: "The remote already has every commit of this branch." };
      const { sha, ...shown } = preview;
      if (!await confirm?.({ always: true, reason: "Push this branch? This sends your commits to the remote.",
        args: { ...shown, ...(hooks?.card ? { hooks: hooks.card } : {}) } })) return declined("push");
      return serialGitWrite(scope.workspace, async () => {
        if (hooks && JSON.stringify(await planHooks(scope, PUSH_HOOKS, undefined, signal)) !== JSON.stringify(hooks)) throw moved("project's Git hooks");
        const push = () => gitPush(scope, { confirm: true, sha, remote: preview.remote, remoteBranch: preview.remoteBranch }, signal);
        return hooks ? withHooksFolder(hooks.folder ?? hooks.quiet, push) : push();
      });
    },
    async pullRequest(args, context) {
      const { signal, confirm } = context;
      const scope = await gitScope();
      const hooks = confined(context) ? await planHooks(scope, COMMIT_HOOKS, undefined, signal) : undefined;
      const quiet = <T>(action: () => Promise<T>) => hooks ? withHooksFolder(hooks.quiet, action) : action();
      const input = { title: args.title, body: args.body, base: args.base };
      const { preview } = await quiet(() => gitPullRequest(scope, input, signal)) as { preview: { via: string; base: string; head: string;
        sha: string; title: string; body: string; needsPush: boolean; commits: number; compareUrl?: string } };
      if (preview.needsPush) throw new WorkbenchError(409, "push_first", "Push this branch first (git_push), then open the pull request.");
      const { sha, needsPush: _needsPush, ...shown } = preview;
      if (!await confirm?.({ always: true, reason: "Open this pull request?", args: shown })) return declined("pull request");
      return serialGitWrite(scope.workspace, () => quiet(() => gitPullRequest(scope,
        { confirm: true, sha, title: preview.title, body: preview.body, base: preview.base, via: preview.via }, signal)));
    },
  };
}
