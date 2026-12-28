// PENGUIN: which files of a project decide what Git runs on the host.
//
// Git executes hooks, and programs named in its configuration, with the user's own rights as soon as anyone commits,
// pulls or pushes on the host. A file an agent writes there would leave the sandbox. The sandboxed shell mounts these
// places read-only (linux.ts); this module names them for file tools and for the edits of external runtimes.
import { execFile, spawnSync } from "node:child_process";
import path from "node:path";
import { isInside } from "../util/pathContainment.js";
import { configEntry, expandHome, firstLine, includedPath, readConfiguration, readOnOtherBranches, type ConfigEntry, type GitAnswer, type GitQuestion } from "./git-config-files.js";
import { gitSettings, mayBeBare, THIS_FOLDER } from "./host-git.js";
import { nativeFs, nativeFsSync } from "./native-fs.js";
import { fsPath, pathText, realPathSync } from "./path-bytes.js";

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = nativeFsSync.constants;

export interface GitHooksFolder {
  /** Absolute path of the folder Git takes hooks from. It may not exist. */
  path: string;
  /** The working tree it belongs to; the queried directory in a bare repository. */
  top: string;
  /** Where `core.hooksPath` comes from ("system", "global", "local", "worktree"); undefined for the repository's own hooks folder. */
  scope?: string;
}

export interface GitExecution {
  /** Undefined outside a repository and when Git is not installed. */
  hooks?: GitHooksFolder;
  /** Hooks folders that count on another branch. */
  branchHooks?: GitHooksFolder[];
  /** A relative `core.hooksPath` from user or system configuration: every repository then has its own such folder. */
  sharedHooksPath?: string;
  /** What the repository or user configuration includes, by path. It may not exist, or be a folder by mistake. */
  includes: string[];
}

/** How long an answer is reused. Agents cannot change Git's configuration; the user can, in a terminal. */
const CACHE_MS = 5000;
const CACHE_ENTRIES = 256;
type Cache<T> = Map<string, { until: number; value: T }>;
const cache: Cache<GitExecution> = new Map();
const pathsCache: Cache<readonly string[]> = new Map();

/** For tests that change a repository's configuration between two checks. */
export function clearGitExecutionCache(): void {
  cache.clear();
  pathsCache.clear();
}

function remembered<T>(answers: Cache<T>, directory: string, read: () => T): T {
  const cached = answers.get(directory);
  if (cached && cached.until > Date.now()) return cached.value;
  const value = read();
  answers.delete(directory);
  if (answers.size >= CACHE_ENTRIES) answers.delete(answers.keys().next().value!);
  answers.set(directory, { until: Date.now() + CACHE_MS, value });
  return value;
}

/** The user's environment without variables that point Git at another repository or configuration. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  return { ...env, ...gitSettings(), LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
}

/** As many as Linux follows in one path. */
const MAX_LINKS = 40;

const HOOKS = ["rev-parse", "--path-format=absolute", "--git-path", "hooks"];
const TOP = ["rev-parse", "--show-toplevel"];
const CONFIG = ["config", "--null", "--show-scope", "--show-origin", "--list"];
const GIT_OPTIONS = { encoding: "buffer", timeout: 3000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, windowsHide: true } as const;

const BYTE_PATH_ERROR = "Cannot inspect Git protections in a non-UTF-8 directory.";

/** Text for Git to parse must not meet a configuration that Git refuses, nor a repository around the current folder. */
function gitCall(directory: string, { input, bare }: GitQuestion): { target: string | Buffer; env: NodeJS.ProcessEnv } {
  return input ? { target: "/", env: { ...gitEnvironment(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }
    : { target: fsPath(directory), env: { ...gitEnvironment(), ...(bare ? THIS_FOLDER : {}) } };
}

/**
 * Ask the host's Git. Undefined when it is missing; an unanswered question must not pass for "no hooks".
 * Node converts a spawn cwd to UTF-8 even for a Buffer, so the child enters any other directory through procfs.
 */
function askGit(directory: string, question: GitQuestion): GitAnswer {
  const { target, env } = gitCall(directory, question);
  const fd = typeof target === "string" ? undefined : nativeFsSync.openSync(target, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const cwd = typeof target === "string" ? target : `/proc/${process.pid}/fd/${fd}`;
    const { input } = question;
    const result = spawnSync("git", question.args, { ...GIT_OPTIONS, cwd, env, stdio: [input ? "pipe" : "ignore", "pipe", "ignore"], ...(input ? { input } : {}) });
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
    // ENOENT could mean that the child could not enter the procfs directory.
    if (code === "ENOENT" && fd !== undefined) throw new Error(BYTE_PATH_ERROR);
    if (code === "ENOENT") return undefined;
    if (result.error || result.signal) throw new Error("Git did not say which hooks this project uses.");
    return { text: pathText(result.stdout), failed: result.status !== 0 };
  } finally {
    if (fd !== undefined) nativeFsSync.closeSync(fd);
  }
}

/**
 * The hooks folder and included configuration files Git uses in `directory`, as Git itself resolves them there: user and
 * system configuration count too. Nothing is executed; both commands only read configuration.
 */
export function gitExecution(directory: string): GitExecution {
  return remembered(cache, directory, () => readGitExecution(directory));
}

/**
 * The folder with the scripts behind a hooks folder. Husky points Git at generated wrappers in `<folder>/_`, which run
 * the project's own scripts one level up, so that level decides what runs.
 */
export function hookScriptsFolder(hooks: string, top: string): string {
  const parent = path.dirname(hooks);
  return path.basename(hooks) === "_" && parent !== top && isInside(top, parent) ? parent : hooks;
}

/** The same without the cache, for a caller that is about to run Git with the answer. */
export function readGitExecution(directory: string): GitExecution {
  const questions = inspectGitExecution(directory);
  let step = questions.next();
  while (!step.done) step = questions.next(askGit(directory, step.value));
  return step.value;
}

/** A mount plan needs fresh Git paths, including those from user configuration and includes. */
export async function sandboxGitExecution(directory: string, signal?: AbortSignal): Promise<GitExecution> {
  const byteDirectory = fsPath(directory);
  const handle = typeof byteDirectory === "string" ? undefined : await nativeFs.open(byteDirectory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const ask = (question: GitQuestion) => new Promise<GitAnswer>((resolve, reject) => {
      signal?.throwIfAborted();
      const { target, env } = gitCall(directory, question);
      const cwd = typeof target === "string" ? target : `/proc/${process.pid}/fd/${handle!.fd}`;
      const child = execFile("git", question.args, { ...GIT_OPTIONS, cwd, env, signal }, (error, stdout) => {
        if (signal?.aborted) return reject(signal.reason);
        if (!error) return resolve({ text: pathText(stdout), failed: false });
        if (error.code === "ENOENT") {
          if (typeof target !== "string") return reject(new Error(BYTE_PATH_ERROR));
          return resolve(undefined);
        }
        // Git exits nonzero outside a checkout, or for --show-toplevel in a bare repo.
        if (typeof error.code === "number" && error.code > 0 && !error.killed && !error.signal) return resolve({ text: pathText(stdout), failed: true });
        reject(new Error("Git did not say which hooks this project uses."));
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(question.input);
    });
    const questions = inspectGitExecution(directory);
    let step = questions.next();
    while (!step.done) step = questions.next(await ask(step.value));
    return step.value;
  } finally {
    await handle?.close();
  }
}

/** What to ask Git about `directory`, and what follows from its answers. */
function* inspectGitExecution(directory: string): Generator<GitQuestion, GitExecution, GitAnswer> {
  let hooks = yield { args: HOOKS };
  const bare = !!hooks?.failed && mayBeBare(directory);
  if (bare) hooks = yield { args: HOOKS, bare };
  if (!hooks) return { includes: [] };
  const root = yield { args: TOP, bare };
  const config = yield { args: CONFIG, bare };
  if (config?.failed) return yield* inspectConfigFiles(directory);
  // Text loses all space at its end. For byte paths remove only Git's delimiter, never part of the name.
  const lines = (answer: GitAnswer) => !answer || answer.failed ? "" : answer.text.isWellFormed() ? answer.text.trimEnd() : answer.text.replace(/\n$/, "");
  const top = lines(root) || directory;
  // Git before 2.31 does not know --path-format, repeats it as a line of output and answers relative to the directory.
  const location = hooks.text.isWellFormed() ? lines(hooks).split("\n").at(-1) : lines(hooks).replace(/^--path-format=absolute\n/, "");
  const entries: ConfigEntry[] = [];
  // Three fields per entry: scope, origin ("file:<path>") and "key\nvalue".
  const fields = (config?.text ?? "").split("\0");
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [scope, origin, entry] = fields.slice(index, index + 3) as [string, string, string];
    entries.push(configEntry(scope, origin.startsWith("file:") ? path.resolve(top, origin.slice(5)) : undefined, entry));
  }
  const execution = executionOf(location ? { path: path.resolve(directory, location), top } : undefined, top, entries);
  const elsewhere = yield* readOnOtherBranches(entries, top);
  if (!elsewhere.length) return execution;
  const folders = elsewhere.filter(({ key, setting }) => setting && key === "core.hookspath");
  return { ...execution, includes: [...execution.includes, ...executionOf(undefined, top, elsewhere).includes],
    branchHooks: folders.map(({ scope, setting }) => ({ path: path.resolve(top, expandHome(setting)), top, scope })) };
}

/** The folders whose contents decide what Git runs, now or on another branch, as they lie in or outside `workspace`. */
export function hookFolders({ hooks, branchHooks = [] }: GitExecution, workspace: string): string[] {
  return [...(hooks ? [hooks] : []), ...branchHooks].map(({ path: folder, top }) => hookScriptsFolder(placeOf(workspace, folder), top));
}

/**
 * Where a path from the configuration really lies, also if nothing is there yet. A command cannot change a link outside
 * the project. One inside it stays in the path, so that the caller can refuse it.
 */
export function placeOf(workspace: string, file: string, links = 0): string {
  if (isInside(workspace, file) || path.dirname(file) === file) return file;
  const place = path.join(placeOf(workspace, path.dirname(file), links), path.basename(file));
  if (isInside(workspace, place) || links > MAX_LINKS) return place;
  let target;
  try { target = pathText(nativeFsSync.readlinkSync(fsPath(place), { encoding: "buffer" })); } catch { return place; }
  return placeOf(workspace, path.resolve(path.dirname(place), target), links + 1);
}

/** The same without Git's help: it answers nothing about a repository while it cannot use a part of the configuration. */
function* inspectConfigFiles(directory: string): Generator<GitQuestion, GitExecution, GitAnswer> {
  const repository = repositoryAround(directory);
  const entries = yield* readConfiguration(repository);
  const top = repository?.top ?? directory;
  const configured = entries.findLast(({ key }) => key === "core.hookspath")?.setting;
  return executionOf(repository && { path: configured ? path.resolve(top, expandHome(configured)) : path.join(repository.common, "hooks"), top }, top, entries);
}

/** The Git folder in use in `directory` and the one with its hooks and configuration, which differ in a linked worktree. */
function repositoryAround(directory: string): { git: string; common: string; top: string } | undefined {
  for (let folder = directory; ; folder = path.dirname(folder)) {
    const entry = path.join(folder, ".git");
    const link = firstLine(entry);
    const candidates = [link?.startsWith("gitdir: ") ? path.resolve(folder, link.slice("gitdir: ".length)) : entry, ...(mayBeBare(folder) ? [folder] : [])];
    const git = candidates.find((candidate) => isGitFolder(candidate, (name) => exists(path.join(candidate, name))));
    if (git) {
      const common = firstLine(path.join(git, "commondir"));
      return { git, common: common ? path.resolve(git, common) : git, top: git === folder ? directory : folder };
    }
    if (path.dirname(folder) === folder) return undefined;
  }
}

function executionOf(hooks: GitHooksFolder | undefined, top: string, entries: readonly ConfigEntry[]): GitExecution {
  let sharedHooksPath: string | undefined;
  const includes: string[] = [];
  for (const entry of entries) {
    const { scope, file, key, setting } = entry;
    // The last entry wins, as in Git.
    if (key === "core.hookspath") {
      if (hooks) hooks.scope = scope;
      if (scope !== "local" && scope !== "worktree") {
        sharedHooksPath = setting && !path.isAbsolute(expandHome(setting)) ? setting : undefined;
      }
    }
    // Relative to the file that includes it.
    const included = includedPath(entry, file ? path.dirname(file) : top);
    if (included) includes.push(included);
  }
  return { ...(hooks ? { hooks } : {}), ...(sharedHooksPath ? { sharedHooksPath } : {}), includes };
}

/** A repository folder: a .git folder, a bare or separate repository, or a linked worktree's admin folder. */
export function isGitFolder(relative: string, names: string[] | ((name: string) => boolean)) {
  const has = typeof names === "function" ? names : (name: string) => names.includes(name);
  if (!has("HEAD")) return false;
  if (has("commondir") && has("gitdir")) return true;
  return has("objects") && has("refs") && (has("config") || relative.split(path.sep).includes(".git"));
}

/**
 * Every folder is listed, dependencies too: a repository can lie in any of them. A million entries take about a second, and
 * large monorepos have that many, so this only stops a scan that would hold up the app for long.
 */
const MAX_EXECUTION_SCAN_ENTRIES = 3_000_000;

/** What a .git folder stores by name or hash, often more entries than the project itself has. No repository lies in there. */
const GIT_DATA_FOLDERS: ReadonlySet<string> = new Set(["objects", "refs", "logs"]);

/**
 * Places inside `workspace` that Git takes hooks or configuration from, besides its own metadata folders: for a runtime
 * whose sandbox protects .git itself but does not read `core.hooksPath` or includes. A turn keeps the answer it started with
 * for much longer than the cache does. The runtime takes text, so a name that is not valid UTF-8 is protected with the
 * folder around it.
 */
export function gitExecutionPaths(workspace: string): readonly string[] {
  const root = realOf(workspace);
  return remembered(pathsCache, root, () => readGitExecutionPaths(root));
}

function readGitExecutionPaths(root: string): string[] {
  // A .git file identifies the checkout of a submodule or separate Git directory. Query both the
  // checkout and the metadata folder so Git can resolve worktree-relative paths in their own context.
  const repositories = new Set([root]);
  const pending = [root];
  let entriesScanned = 0;
  while (pending.length) {
    const folder = pending.pop()!;
    let entries;
    try {
      entries = nativeFsSync.readdirSync(fsPath(folder), { withFileTypes: true, encoding: "buffer" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (folder !== root && (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM")) continue;
      throw error;
    }
    entriesScanned += entries.length;
    if (entriesScanned > MAX_EXECUTION_SCAN_ENTRIES) throw new Error("Workspace exceeds the sandbox inspection limit.");
    const names = entries.map(({ name }) => pathText(name));
    if (names.includes(".git")) repositories.add(folder);
    const relative = path.relative(root, folder);
    const gitFolder = isGitFolder(relative, names);
    if (gitFolder) repositories.add(path.basename(folder) === ".git" ? path.dirname(folder) : folder);
    // Only below .git: elsewhere an agent could complete such a layout around a folder of real repositories to hide them.
    const holdsGitData = gitFolder && relative.split(path.sep).includes(".git");
    for (const [index, name] of names.entries()) {
      if (entries[index]!.isDirectory() && !(holdsGitData && GIT_DATA_FOLDERS.has(name))) pending.push(path.join(folder, name));
    }
  }
  if (repositories.size > 257) throw new Error("Too many Git checkouts to protect.");
  const paths = [...repositories].flatMap((repository) => {
    const execution = gitExecution(repository), { includes } = execution;
    // When the workspace itself lies in a hooks folder (e.g. core.hooksPath = . or ..), protect the whole workspace.
    const hookTargets = hookFolders(execution, root).map(realOf).map((scripts) => isInside(scripts, root) ? root : scripts);
    // A folder counts as well: a file in its place would become configuration. So does a file that does not exist: Codex
    // keeps its place empty. Nothing can replace the workspace itself.
    return [...hookTargets, ...includes.map((file) => realOf(placeOf(root, file))).filter((file) => file !== root)];
  });
  return [...new Set(paths.filter((file) => isInside(root, file) && path.relative(root, file).split(path.sep)[0] !== ".git")
    .map((file) => textFolder(root, file)))];
}

/** `file`, or the closest folder around it whose path is text. */
function textFolder(root: string, file: string): string {
  let folder = file;
  while (!folder.isWellFormed()) folder = path.dirname(folder);
  if (folder === file || folder !== root && isInside(root, folder)) return folder;
  throw new Error("Git takes hooks or configuration for this project from a path that is not valid UTF-8, and this runtime " +
    `can only protect it by making the whole project read-only: ${JSON.stringify(file)}. Rename it and try again.`);
}

const exists = (target: string) => {
  try { nativeFsSync.lstatSync(fsPath(target)); return true; } catch { return false; }
};

/**
 * Whether Git takes `folder` for a repository: a .git folder, a bare or separate repository, a submodule's or a linked
 * worktree's admin folder. `adding` is an entry the caller is about to create in it.
 */
function isRepositoryFolder(folder: string, adding: string | undefined): boolean {
  const has = (name: string) => name === adding || exists(path.join(folder, name));
  if (isGitFolder(folder, has)) return true;
  // A partial layout can be a fixture. Allow ordinary files, but never let a write complete the
  // repository or plant executable metadata in a configless bare repository.
  if (!has("HEAD") || !(has("commondir") || has("objects") && has("refs"))) return false;
  return !adding || ["HEAD", "objects", "refs", "commondir", "gitdir", "config", "config.worktree", "hooks", "info"].includes(adding) ||
    gitExecution(folder).hooks?.top === folder;
}

/** The real path, or the path itself when it does not exist. */
export const realOf = (target: string) => {
  try { return realPathSync(target); } catch { return target; }
};

/**
 * Throw when writing `target` could change what Git runs on the host. Both paths are absolute and `target` lies in
 * `workspace`; the caller passes the path as named and again as resolved through links.
 */
export function assertNotGitExecution(workspace: string, target: string): void {
  const parts = path.relative(workspace, target).split(path.sep).filter(Boolean);
  // Case-insensitive filesystems open .git under any spelling. Git itself refuses all of them in a tree.
  if (parts.some((part) => part.toLowerCase() === ".git")) throw new Error(`Sandbox: Git metadata is protected: ${target.toWellFormed()}`);
  const repositories = [workspace];
  let folder = workspace;
  for (let index = 0; index <= parts.length; index++) {
    if (isRepositoryFolder(folder, parts[index])) throw new Error(`Sandbox: Git metadata is protected: ${target.toWellFormed()}`);
    if (index > 0 && index < parts.length && exists(path.join(folder, ".git"))) repositories.push(folder);
    if (index < parts.length) folder = path.join(folder, parts[index]!);
  }
  for (const repository of repositories) {
    const execution = gitExecution(repository), { includes } = execution;
    if (hookFolders(execution, workspace).some((scripts) => isInside(scripts, target) || isInside(realOf(scripts), target))) {
      throw new Error(`Sandbox: Git runs the hooks in this folder outside the sandbox, so only the user can change them: ${target.toWellFormed()}`);
    }
    if (includes.some((file) => file === target || realOf(placeOf(workspace, file)) === target)) {
      throw new Error(`Sandbox: this file is part of the repository's Git configuration, so only the user can change it: ${target.toWellFormed()}`);
    }
  }
}
