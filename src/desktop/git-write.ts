// PENGUIN: Git writes from the workbench (stage, unstage, commit, push, pull request).
//
// The user starts every write; agents keep using their sandboxed shell. Writes
// touch the real index, HEAD and refs, so they cannot use the config-free Git
// directory of the read-only workbench. Instead they:
// - require a trusted project,
// - drop every inherited GIT_* variable and never prompt (no terminal, no askpass),
// - refuse repositories whose own config names programs Git would run
//   (ssh command, credential helper, filters, fsmonitor, includes, ...),
//   because an agent can write .git/config,
// - run hooks like a terminal would and never pass --no-verify,
// - refuse signed commits (a pinentry would hang), detached HEAD and
//   unfinished merges, rebases, cherry-picks and reverts,
// - never force-push, and push only the current branch to its own name,
// - bound time and output and return classified messages; Git's own text is
//   returned only as a redacted tail (hook output the user needs to see).
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { redactSecretsInString } from "../sessions/index.js";
import { normalizeRelativePath, workspaceRoot, WorkbenchError, type WorkbenchErrorCode, type WorkbenchScope } from "./workbench.js";

export const GIT_WRITE_LIMITS = Object.freeze({
  paths: 500,
  message: 10_000,
  title: 256,
  body: 20_000,
  /** Commits listed in a push or pull request preview. */
  previewCommits: 20,
  /** Characters of Git's own output shown with a failure (hook output). */
  outputTail: 4000,
  outputBytes: 256 * 1024,
  localMs: 120_000,
  networkMs: 120_000,
});

export interface GitWriteScope extends WorkbenchScope {
  /** The project is trusted: its hooks may run. Every write is refused otherwise. */
  trusted: boolean;
}

interface Result { stdout: string; stderr: string; code: number | null }

/** Repository config keys that make Git run a program or reach another place. */
const UNSAFE_LOCAL_CONFIG = /^(?:core\.(?:sshcommand|fsmonitor|askpass|gitproxy|pager|editor|attributesfile|excludesfile|alternaterefscommand)|credential\..*|url\..*\.(?:insteadof|pushinsteadof)|gpg\..*|commit\.gpgsign|tag\.gpgsign|filter\..*|diff\..*\.(?:command|textconv)|diff\.external|merge\..*\.driver|protocol\..*|http\..*|remote\..*\.(?:receivepack|uploadpack|proxy|vcs|mirror)|include\..*|includeif\..*|uploadpack\..*|receive\..*|sequence\.editor|interactive\..*|alias\..*)$/i;
/** Git LFS installs these locally; they are allowed with their standard values only. */
const LFS_FILTER: Record<string, string> = {
  "filter.lfs.clean": "git-lfs clean -- %f",
  "filter.lfs.smudge": "git-lfs smudge -- %f",
  "filter.lfs.process": "git-lfs filter-process",
  "filter.lfs.required": "true",
};

function writeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // GH_REPO / GH_HOST would point gh at another repository than the one previewed.
    if (!key.startsWith("GIT_") && key !== "SSH_ASKPASS" && key !== "GH_REPO" && key !== "GH_HOST") env[key] = value;
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "false",
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "never",
    GIT_EDITOR: "true",
    GIT_SEQUENCE_EDITOR: "true",
    GIT_PAGER: "cat",
    GIT_LITERAL_PATHSPECS: "1",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1",
    NO_COLOR: "1",
    LC_ALL: "C",
  };
}

const SAFETY = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.quotePath=false",
  "-c", "color.ui=false", "-c", "core.pager=cat", "-c", "protocol.ext.allow=never", "-c", "submodule.recurse=false",
  // A push sends the current branch only: no submodule pushes (their config is unchecked), no tags, no signing prompt.
  "-c", "push.recurseSubmodules=no", "-c", "push.followTags=false", "-c", "push.gpgSign=false"];

/** Run a program with an argument array (no shell), bounded in time and output. Never rejects for a non-zero exit. */
function run(command: string, cwd: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<Result> {
  const name = command === "git" ? "Git" : "gh";
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new WorkbenchError(409, "git_failed", "The request was cancelled.")); return; }
    const child = spawn(command, command === "git" ? [...SAFETY, ...args] : args, {
      cwd, env: writeEnvironment(), stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true, detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let size = 0;
    let stopped: "timeout" | "cancelled" | "output" | undefined;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const ended = (code: number | null) => finish(() => {
      if (stopped === "timeout") {
        reject(new WorkbenchError(504, "git_timeout", `${name} did not finish within ${Math.round(timeoutMs / 1000)} s.`, { limit: timeoutMs }));
      } else if (stopped === "cancelled") {
        reject(new WorkbenchError(409, "git_failed", "The request was cancelled."));
      } else resolve({ stdout, stderr, code });
    });
    // Kill the whole group: a hook can start its own children. A child in its own session can keep
    // the pipes open after that, so settle anyway once a short grace period has passed.
    const kill = (reason: NonNullable<typeof stopped>) => {
      stopped ??= reason;
      try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); }
      catch { child.kill("SIGKILL"); }
      grace ??= setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        ended(null);
      }, 2000);
    };
    const timer = setTimeout(() => kill("timeout"), timeoutMs);
    const onAbort = () => kill("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    const take = (chunk: Buffer, into: "stdout" | "stderr") => {
      size += chunk.length;
      if (size > GIT_WRITE_LIMITS.outputBytes) { kill("output"); return; }
      if (into === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => take(chunk, "stdout"));
    child.stderr.on("data", (chunk: Buffer) => take(chunk, "stderr"));
    child.on("error", (error: NodeJS.ErrnoException) => finish(() => reject(error.code === "ENOENT"
      ? new WorkbenchError(503, command === "git" ? "git_unavailable" : "gh_unavailable",
        command === "git" ? "Git is not installed or not on PATH." : "The GitHub CLI (gh) is not installed.")
      : new WorkbenchError(500, "git_failed", `${name} could not be started.`))));
    child.on("close", (code) => ended(code));
  });
}

const git = (cwd: string, args: string[], timeoutMs: number = GIT_WRITE_LIMITS.localMs, signal?: AbortSignal) =>
  run("git", cwd, args, timeoutMs, signal);

/** A redacted tail of Git's output for the user: hook messages, rejection reasons. Credentials in URLs are removed. */
export function gitOutput(result: Pick<Result, "stdout" | "stderr">): string {
  const text = `${result.stderr}\n${result.stdout}`.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trim();
  const clean = redactSecretsInString(redactUrlCredentials(text));
  return clean.length > GIT_WRITE_LIMITS.outputTail ? "…" + clean.slice(-GIT_WRITE_LIMITS.outputTail) : clean;
}

/** `https://user:token@host/…` → `https://host/…`, for messages and previews. */
export function redactUrlCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1");
}

function failure(status: number, code: WorkbenchErrorCode, message: string, result?: Pick<Result, "stdout" | "stderr">,
  details: Record<string, unknown> = {}): WorkbenchError {
  const output = result ? gitOutput(result) : "";
  return new WorkbenchError(status, code, message, { ...details, ...(output ? { output } : {}) });
}

interface Repo {
  /** Real workspace path (the command cwd). */
  root: string;
  toplevel: string;
  gitDir: string;
}

const inside = (parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};
const real = (file: string) => fs.realpath(file).catch(() => path.resolve(file));
const redirected = () => new WorkbenchError(409, "unsafe_repository_config",
  "This workspace's Git folder points to another repository or working tree. Review .git and .git/config, or use a terminal.",
  { keys: ["core.worktree"] });

async function openRepo(scope: GitWriteScope, signal?: AbortSignal): Promise<Repo> {
  if (!scope.trusted) {
    throw new WorkbenchError(403, "not_trusted", "Trust this project before Code Penguin changes its repository.");
  }
  const root = await workspaceRoot(scope);
  const found = await git(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir"], 15_000, signal);
  if (found.code !== 0) {
    if (/not a git repository/i.test(found.stderr)) throw new WorkbenchError(409, "not_a_git_repository", "This workspace is not a Git repository.");
    if (/dubious ownership/i.test(found.stderr)) {
      throw new WorkbenchError(500, "git_failed", "Git refuses this repository because another user owns it (see git safe.directory).");
    }
    throw failure(500, "git_failed", "Git could not open this repository.", found);
  }
  const [rawTop = "", rawGitDir = ""] = found.stdout.split("\n");
  if (!path.isAbsolute(rawTop) || !path.isAbsolute(rawGitDir)) throw new WorkbenchError(500, "git_failed", "Git could not open this repository.");
  const [toplevel, gitDir] = await Promise.all([real(rawTop), real(rawGitDir)]);
  // core.worktree can move the working tree anywhere: it must contain the workspace.
  if (!inside(toplevel, root)) throw redirected();
  // A .git file can name any Git folder. Accept the repository's own .git, a linked worktree whose
  // Git folder points back here, or a submodule whose Git folder names this working tree.
  if (gitDir !== await real(path.join(toplevel, ".git"))) {
    const back = (await fs.readFile(path.join(gitDir, "gitdir"), "utf8").catch(() => "")).trim();
    const worktree = (await git(toplevel, ["config", "--file", path.join(gitDir, "config"), "--get", "core.worktree"], 15_000, signal)).stdout.trim();
    const linked = back !== "" && await real(path.resolve(gitDir, back)) === await real(path.join(toplevel, ".git"));
    const submodule = worktree !== "" && await real(path.resolve(gitDir, worktree)) === toplevel;
    if (!linked && !submodule) throw redirected();
  }
  return { root, toplevel, gitDir };
}

/** Refuse a repository whose own config names programs Git would run or redirects where it connects. */
async function assertSafeConfig(repo: Repo, signal?: AbortSignal): Promise<void> {
  const listed = await git(repo.root, ["config", "--local", "--null", "--list"], 15_000, signal);
  if (listed.code !== 0) throw failure(500, "git_failed", "Git could not read this repository's settings.", listed);
  const worktree = await git(repo.root, ["config", "--worktree", "--null", "--list"], 15_000, signal).catch(() => undefined);
  const entries = [listed, ...(worktree?.code === 0 ? [worktree] : [])].flatMap((result) =>
    result.code === 0 ? result.stdout.split("\0").filter(Boolean) : []);
  const unsafe = new Set<string>();
  for (const entry of entries) {
    const split = entry.indexOf("\n");
    const key = (split < 0 ? entry : entry.slice(0, split)).toLowerCase();
    const value = split < 0 ? "" : entry.slice(split + 1);
    if (LFS_FILTER[key] !== undefined) {
      if (LFS_FILTER[key] !== value.trim()) unsafe.add(key);
      continue;
    }
    if (key === "core.hookspath") {
      // A hooks folder inside the repository (husky) runs like .git/hooks; anything else is refused.
      // `~user/...` is refused outright: Git expands it to another user's home.
      const resolved = path.resolve(repo.toplevel, value.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
      if (!value || value.startsWith("~") && !/^~(?:\/|$)/.test(value) || !inside(repo.toplevel, resolved)) unsafe.add(key);
      continue;
    }
    if (key === "core.bare") {
      if (value.trim().toLowerCase() !== "false") unsafe.add(key);
      continue;
    }
    if (key === "core.worktree") {
      // Submodules record their own working tree here; openRepo checked that it is this one.
      if (await real(path.resolve(repo.gitDir, value)) !== repo.toplevel) unsafe.add(key);
      continue;
    }
    if (UNSAFE_LOCAL_CONFIG.test(key)) unsafe.add(key);
  }
  if (unsafe.size) {
    const keys = [...unsafe].sort().slice(0, 10);
    throw new WorkbenchError(409, "unsafe_repository_config",
      `This repository's own Git settings name programs or redirect connections (${keys.join(", ")}). Review .git/config, or use a terminal.`,
      { keys });
  }
}

async function exists(file: string): Promise<boolean> {
  return Boolean(await fs.lstat(file).catch(() => undefined));
}

/** Refuse while a merge, rebase, cherry-pick or revert is unfinished, or the index is locked. */
async function assertIdle(repo: Repo): Promise<void> {
  const markers: Array<[string, string]> = [["MERGE_HEAD", "a merge"], ["rebase-merge", "a rebase"], ["rebase-apply", "a rebase"],
    ["CHERRY_PICK_HEAD", "a cherry-pick"], ["REVERT_HEAD", "a revert"], ["BISECT_LOG", "a bisect"]];
  for (const [name, label] of markers) {
    if (await exists(path.join(repo.gitDir, name))) {
      throw new WorkbenchError(409, "operation_in_progress", `Finish ${label} in a terminal first.`, { operation: name });
    }
  }
  if (await exists(path.join(repo.gitDir, "index.lock"))) {
    throw new WorkbenchError(409, "index_locked", "Another Git command is changing this repository. Try again when it is done.");
  }
}

async function currentBranch(repo: Repo, signal?: AbortSignal): Promise<string> {
  const head = await git(repo.root, ["symbolic-ref", "--quiet", "--short", "HEAD"], 15_000, signal);
  const branch = head.stdout.trim();
  if (head.code !== 0 || !branch) throw new WorkbenchError(409, "detached_head", "Check out a branch first: HEAD is detached.");
  return branch;
}

async function hasCommits(repo: Repo, signal?: AbortSignal): Promise<boolean> {
  return (await git(repo.root, ["rev-parse", "--verify", "--quiet", "HEAD"], 15_000, signal)).code === 0;
}

/** Validate workspace-relative paths for stage and unstage; they never name .git internals or protected files. */
function writePaths(scope: GitWriteScope, root: string, input: unknown): string[] {
  if (!Array.isArray(input) || !input.length) throw new WorkbenchError(400, "invalid_parameter", "Choose files.", { parameter: "paths" });
  if (input.length > GIT_WRITE_LIMITS.paths) {
    throw new WorkbenchError(400, "invalid_parameter", `Choose up to ${GIT_WRITE_LIMITS.paths} files at once.`, { parameter: "paths" });
  }
  const paths = new Set<string>();
  for (const item of input) {
    if (process.platform === "win32" && typeof item === "string" && item.includes("\\")) {
      throw new WorkbenchError(400, "invalid_path", "Use / between folder names.", { parameter: "paths" });
    }
    const relative = normalizeRelativePath(item, true);
    if (relative === ".git" || relative.startsWith(".git/") || relative.split("/").includes(".git")) {
      throw new WorkbenchError(403, "denied", "Git internals cannot be staged.");
    }
    if (scope.isDenied(path.join(root, relative))) throw new WorkbenchError(403, "denied", "This path is protected.", { path: relative });
    paths.add(relative);
  }
  return [...paths];
}

export async function gitStage(scope: GitWriteScope, input: { paths?: unknown }, signal?: AbortSignal) {
  const repo = await openRepo(scope, signal);
  const paths = writePaths(scope, repo.root, input.paths);
  await assertSafeConfig(repo, signal);
  await assertIdle(repo);
  // -A stages deletions too; --ignore-errors is not used, so a failing path fails the whole call.
  const result = await git(repo.root, ["add", "-A", "--", ...paths], GIT_WRITE_LIMITS.localMs, signal);
  if (result.code !== 0) throw failure(409, "git_failed", "Git could not stage these files.", result);
  // A folder stages everything below it: take protected files back out of the index.
  const listed = await git(repo.root, ["diff", "--cached", "--name-only", "--relative", "--no-renames", "-z", "--", ...paths], 30_000, signal);
  if (listed.code !== 0) throw failure(500, "git_failed", "Git could not check the staged files.", listed);
  const denied = listed.stdout.split("\0").filter((file) => file && scope.isDenied(path.join(repo.root, file)));
  if (denied.length) {
    const undo = await hasCommits(repo, signal)
      ? ["restore", "--staged", "--", ...denied]
      : ["rm", "--cached", "-q", "--ignore-unmatch", "--", ...denied];
    const undone = await git(repo.root, undo, GIT_WRITE_LIMITS.localMs, signal);
    if (undone.code !== 0) throw failure(500, "git_failed", "Git staged a protected file and could not unstage it. Check the staged files.", undone);
    throw new WorkbenchError(403, "denied", "These folders contain protected files. Stage the other files one by one.",
      { paths: denied.slice(0, 20) });
  }
  return { staged: paths };
}

export async function gitUnstage(scope: GitWriteScope, input: { paths?: unknown }, signal?: AbortSignal) {
  const repo = await openRepo(scope, signal);
  const paths = writePaths(scope, repo.root, input.paths);
  await assertSafeConfig(repo, signal);
  await assertIdle(repo);
  // Before the first commit there is no HEAD to restore from: remove the entries from the index instead.
  const args = await hasCommits(repo, signal)
    ? ["restore", "--staged", "--", ...paths]
    : ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...paths];
  const result = await git(repo.root, args, GIT_WRITE_LIMITS.localMs, signal);
  if (result.code !== 0) throw failure(409, "git_failed", "Git could not unstage these files.", result);
  return { unstaged: paths };
}

export async function gitCommit(scope: GitWriteScope, input: { message?: unknown }, signal?: AbortSignal) {
  const message = typeof input.message === "string" ? input.message.replace(/\r\n?/g, "\n").trim() : "";
  if (!message) throw new WorkbenchError(400, "invalid_parameter", "Write a commit message.", { parameter: "message" });
  if (message.length > GIT_WRITE_LIMITS.message || /[\u0000]/.test(message)) {
    throw new WorkbenchError(400, "invalid_parameter", `Keep the commit message under ${GIT_WRITE_LIMITS.message} characters.`, { parameter: "message" });
  }
  const repo = await openRepo(scope, signal);
  await assertSafeConfig(repo, signal);
  await assertIdle(repo);
  const branch = await currentBranch(repo, signal);
  const signing = await git(repo.root, ["config", "--type=bool", "--get", "commit.gpgsign"], 15_000, signal);
  if (signing.stdout.trim() === "true") {
    throw new WorkbenchError(409, "signing_required", "This repository signs commits. Commit in a terminal, where your key can be unlocked.");
  }
  const staged = await git(repo.root, ["diff", "--cached", "--quiet", "--no-ext-diff"], 30_000, signal);
  if (staged.code === 0) throw new WorkbenchError(409, "nothing_to_commit", "Stage changes before committing.");
  if (staged.code !== 1) throw failure(500, "git_failed", "Git could not read the staged changes.", staged);
  const result = await git(repo.root, ["commit", "--quiet", "--cleanup=whitespace", "-m", message], GIT_WRITE_LIMITS.localMs, signal);
  if (result.code !== 0) {
    if (/please tell me who you are|unable to auto-detect email|empty ident/i.test(result.stderr)) {
      throw new WorkbenchError(409, "identity_missing", "Set your Git name and email first (git config --global user.name / user.email).");
    }
    // A hook that rejects the commit: its output is what the user needs.
    if (/index\.lock|unable to create .*lock/i.test(result.stderr)) {
      throw new WorkbenchError(409, "index_locked", "Another Git command is changing this repository. Try again when it is done.");
    }
    if (result.stdout.trim() || result.stderr.trim()) {
      throw failure(409, "hook_failed", "The commit was rejected. Git's output is below.", result);
    }
    throw failure(500, "git_failed", "Git could not create the commit.", result);
  }
  const head = await git(repo.root, ["log", "-1", "--format=%H%x00%s"], 15_000, signal);
  const [sha = "", subject = ""] = head.stdout.trim().split("\0");
  return { commit: { sha, shortSha: sha.slice(0, 12), subject: redactSecretsInString(subject), branch } };
}

const BRANCH_NAME = /^(?!\/|.*(?:\/\/|\.\.|@\{|\/$|\.lock$|\.$))[A-Za-z0-9._\/-]{1,200}$/;

interface PushTarget {
  repo: Repo;
  branch: string;
  remote: string;
  /** Branch name on the remote. */
  remoteBranch: string;
  hasUpstream: boolean;
  url: string;
  /** HEAD commit: a confirm must name the commit its preview showed. */
  sha: string;
  ahead: number;
  behind: number;
  commits: Array<{ sha: string; subject: string }>;
}

async function remoteNames(repo: Repo, signal?: AbortSignal): Promise<string[]> {
  const result = await git(repo.root, ["remote"], 15_000, signal);
  return result.code === 0 ? result.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [];
}

async function configValue(repo: Repo, key: string, signal?: AbortSignal): Promise<string> {
  const result = await git(repo.root, ["config", "--get", key], 15_000, signal);
  return result.code === 0 ? result.stdout.trim() : "";
}

async function pushTarget(scope: GitWriteScope, signal?: AbortSignal): Promise<PushTarget> {
  const repo = await openRepo(scope, signal);
  await assertSafeConfig(repo, signal);
  await assertIdle(repo);
  const branch = await currentBranch(repo, signal);
  if (!await hasCommits(repo, signal)) throw new WorkbenchError(409, "nothing_to_push", "Commit something before pushing.");
  const remotes = await remoteNames(repo, signal);
  const upstreamRemote = await configValue(repo, `branch.${branch}.remote`, signal);
  const upstreamMerge = await configValue(repo, `branch.${branch}.merge`, signal);
  const hasUpstream = Boolean(upstreamRemote && upstreamRemote !== "." && upstreamMerge.startsWith("refs/heads/") && remotes.includes(upstreamRemote));
  const remote = hasUpstream ? upstreamRemote
    : [await configValue(repo, `branch.${branch}.pushRemote`, signal), await configValue(repo, "remote.pushDefault", signal),
      remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0]! : ""].find((name) => name && remotes.includes(name)) ?? "";
  if (!remote) throw new WorkbenchError(409, "no_remote", "This repository has no remote to push to. Add one in a terminal.");
  const remoteBranch = hasUpstream ? upstreamMerge.slice("refs/heads/".length) : branch;
  if (!BRANCH_NAME.test(remoteBranch) || !/^[A-Za-z0-9._-]{1,100}$/.test(remote)) {
    throw new WorkbenchError(409, "git_failed", "This branch or remote name is not supported here. Push it in a terminal.");
  }
  const url = redactUrlCredentials(await configValue(repo, `remote.${remote}.pushurl`, signal) || await configValue(repo, `remote.${remote}.url`, signal));
  const sha = (await git(repo.root, ["rev-parse", "--verify", "HEAD"], 15_000, signal)).stdout.trim();
  const tracking = `refs/remotes/${remote}/${remoteBranch}`;
  const known = (await git(repo.root, ["rev-parse", "--verify", "--quiet", tracking], 15_000, signal)).code === 0;
  let ahead = 0;
  let behind = 0;
  let range: string[];
  if (known) {
    const counts = await git(repo.root, ["rev-list", "--left-right", "--count", `${tracking}...HEAD`], 30_000, signal);
    [behind = 0, ahead = 0] = counts.stdout.trim().split(/\s+/).map(Number);
    range = [`${tracking}..HEAD`];
  } else {
    const count = await git(repo.root, ["rev-list", "--count", "HEAD", "--not", `--remotes=${remote}`], 30_000, signal);
    ahead = Number(count.stdout.trim()) || 0;
    range = ["HEAD", "--not", `--remotes=${remote}`];
  }
  const log = await git(repo.root, ["log", `-${GIT_WRITE_LIMITS.previewCommits}`, "--format=%h%x00%s", ...range], 30_000, signal);
  const commits = log.code === 0 ? log.stdout.split("\n").filter(Boolean).map((line) => {
    const [sha = "", subject = ""] = line.split("\0");
    return { sha, subject: redactSecretsInString(subject).slice(0, 200) };
  }) : [];
  return { repo, branch, remote, remoteBranch, hasUpstream, url, sha, ahead, behind, commits };
}

const pushPreview = (target: PushTarget) => ({
  remote: target.remote, url: target.url, branch: target.branch, remoteBranch: target.remoteBranch,
  setsUpstream: !target.hasUpstream, sha: target.sha, ahead: target.ahead, behind: target.behind, commits: target.commits,
});

/** A confirm that names a commit must match HEAD now: the branch moved since its preview. */
function assertPreviewed(target: PushTarget, input: { sha?: unknown }) {
  if (input.sha !== undefined && input.sha !== target.sha) {
    throw new WorkbenchError(409, "preview_changed", "The branch changed since this preview. Review it again.", { sha: target.sha });
  }
}

/** Without `confirm: true`, describes the push; with it, pushes the current branch. Never forces. */
export async function gitPush(scope: GitWriteScope, input: { confirm?: unknown; sha?: unknown }, signal?: AbortSignal) {
  const target = await pushTarget(scope, signal);
  if (input.confirm !== true) return { preview: pushPreview(target) };
  assertPreviewed(target, input);
  if (!target.ahead && target.hasUpstream) return { pushed: false, preview: pushPreview(target) };
  const args = ["push", "--porcelain", ...(target.hasUpstream ? [] : ["--set-upstream"]), "--",
    target.remote, `HEAD:refs/heads/${target.remoteBranch}`];
  const result = await git(target.repo.root, args, GIT_WRITE_LIMITS.networkMs, signal);
  if (result.code !== 0) {
    const text = `${result.stderr}\n${result.stdout}`;
    if (/\[rejected\]|non-fast-forward|fetch first|stale info/i.test(text)) {
      throw failure(409, "push_rejected", "The remote has newer commits. Pull them in a terminal, then push again.", result);
    }
    if (/authentication failed|could not read username|permission denied|terminal prompts disabled|403|could not read from remote/i.test(text)) {
      throw failure(401, "auth_required", "Git could not sign in to the remote. Set up your Git credentials (SSH key or credential helper) in a terminal.", result);
    }
    if (/hook/i.test(text)) throw failure(409, "hook_failed", "A pre-push hook rejected the push. Git's output is below.", result);
    throw failure(502, "push_failed", "The push failed. Git's output is below.", result);
  }
  return { pushed: true, preview: pushPreview(target) };
}

/** `owner/repo` and the web base of a GitHub or GitLab remote URL, or undefined. */
export function remoteWeb(url: string): { host: string; web: string; kind: "github" | "gitlab" } | undefined {
  const clean = redactUrlCredentials(url.trim());
  const match = /^(?:https?:\/\/|ssh:\/\/(?:[^@/]+@)?|git@)([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/i.exec(clean);
  if (!match) return undefined;
  const host = match[1]!.toLowerCase();
  const repo = match[2]!;
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/.test(repo)) return undefined;
  // Only github.com goes through gh; a self-hosted GitLab only gets a compare link to open.
  const kind = host === "github.com" ? "github" : host === "gitlab.com" || host.startsWith("gitlab.") ? "gitlab" : undefined;
  return kind ? { host, web: `https://${host}/${repo}`, kind } : undefined;
}

async function ghReady(cwd: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const status = await run("gh", cwd, ["auth", "status", "--hostname", "github.com"], 20_000, signal);
    return status.code === 0;
  } catch { return false; }
}

async function defaultBase(repo: Repo, remote: string, signal?: AbortSignal): Promise<string> {
  const head = await git(repo.root, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`], 15_000, signal);
  const name = head.stdout.trim();
  if (head.code === 0 && name.startsWith(`${remote}/`)) return name.slice(remote.length + 1);
  for (const candidate of ["main", "master"]) {
    if ((await git(repo.root, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${candidate}`], 15_000, signal)).code === 0) return candidate;
  }
  return "main";
}

/**
 * Without `confirm: true`, describes the pull request (title and body from the commits). With it, creates it with
 * `gh` when that is installed and signed in, or returns the host's compare page to open in the browser.
 */
export async function gitPullRequest(scope: GitWriteScope,
  input: { confirm?: unknown; title?: unknown; body?: unknown; base?: unknown; sha?: unknown },
  signal?: AbortSignal) {
  const target = await pushTarget(scope, signal);
  const web = remoteWeb(target.url);
  const base = typeof input.base === "string" && input.base.trim() ? input.base.trim() : await defaultBase(target.repo, target.remote, signal);
  if (!BRANCH_NAME.test(base)) throw new WorkbenchError(400, "invalid_parameter", "Choose a valid base branch.", { parameter: "base" });
  if (base === target.remoteBranch) {
    throw new WorkbenchError(409, "same_branch", `This branch is ${base} itself. Create a branch for the change first.`);
  }
  const via = web?.kind === "github" && await ghReady(target.repo.root, signal) ? "gh" as const : web ? "browser" as const : undefined;
  if (!via) throw new WorkbenchError(409, "pr_unavailable", "Pull requests can be opened for GitHub and GitLab remotes only.");
  const commits = (await git(target.repo.root, ["log", `-${GIT_WRITE_LIMITS.previewCommits}`, "--format=%s%x00%b%x01",
    `refs/remotes/${target.remote}/${base}..HEAD`], 30_000, signal).catch(() => undefined))?.stdout.split("\u0001")
    .map((entry) => entry.trim()).filter(Boolean).map((entry) => {
      const [subject = "", body = ""] = entry.split("\0");
      return { subject: redactSecretsInString(subject).trim(), body: redactSecretsInString(body).trim() };
    }) ?? [];
  const suggestedTitle = commits.length === 1 ? commits[0]!.subject : target.branch.replace(/^.*\//, "").replace(/[-_]+/g, " ");
  const suggestedBody = commits.length === 1 ? commits[0]!.body : commits.map(({ subject }) => `- ${subject}`).join("\n");
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : suggestedTitle;
  const body = typeof input.body === "string" ? input.body.trim() : suggestedBody;
  const compareUrl = web ? (web.kind === "github"
    ? `${web.web}/compare/${encodeURIComponent(base)}...${encodeURIComponent(target.remoteBranch)}?expand=1`
    : `${web.web}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(target.remoteBranch)}&merge_request%5Btarget_branch%5D=${encodeURIComponent(base)}`)
    : undefined;
  const preview = { via, base, head: target.remoteBranch, sha: target.sha, title: title.slice(0, GIT_WRITE_LIMITS.title), body: body.slice(0, GIT_WRITE_LIMITS.body),
    needsPush: !target.hasUpstream || target.ahead > 0, commits: commits.length, ...(compareUrl ? { compareUrl } : {}) };
  if (input.confirm !== true) return { preview };
  assertPreviewed(target, input);
  if (!title || title.length > GIT_WRITE_LIMITS.title) {
    throw new WorkbenchError(400, "invalid_parameter", `Write a title of up to ${GIT_WRITE_LIMITS.title} characters.`, { parameter: "title" });
  }
  if (body.length > GIT_WRITE_LIMITS.body) {
    throw new WorkbenchError(400, "invalid_parameter", `Keep the description under ${GIT_WRITE_LIMITS.body} characters.`, { parameter: "body" });
  }
  if (preview.needsPush) throw new WorkbenchError(409, "push_first", "Push this branch first, then open the pull request.");
  if (via === "browser") return { created: false, via, url: compareUrl!, preview };
  const result = await run("gh", target.repo.root, ["pr", "create", "--title", title, "--body", body, "--base", base,
    "--head", target.remoteBranch], GIT_WRITE_LIMITS.networkMs, signal);
  const url = /https:\/\/\S+\/pull\/\d+/.exec(`${result.stdout}\n${result.stderr}`)?.[0];
  if (result.code !== 0) {
    if (/already exists/i.test(result.stderr) && url) return { created: false, existing: true, via, url, preview };
    throw failure(502, "pr_failed", "gh could not create the pull request. Its output is below.", result);
  }
  return { created: true, via, url: url ?? compareUrl!, preview };
}
