// PENGUIN: Git's configuration read file by file, for when Git itself refuses to use it.
//
// An include that names a folder, or a file with a mistake, makes every Git command on the host fail. Hooks do not run
// until the user corrects it, but then they do: what decides about them has to be protected all the same.
import { homedir } from "node:os";
import path from "node:path";
import { nativeFsSync as fs } from "./native-fs.js";
import { fsPath, pathText } from "./path-bytes.js";

/** One question for the host's Git. With `input` it only parses that text: neither configuration nor repository counts. */
export interface GitQuestion {
  args: string[];
  input?: Buffer;
  /** The folder itself is the repository, or there is none. */
  bare?: boolean;
}

/** What Git wrote before it ended, with an error code or without; undefined when Git is not installed. */
export type GitAnswer = { text: string; failed: boolean } | undefined;

export interface ConfigEntry {
  scope: string;
  /** The file that holds it; Git names one in the repository relative to the working tree. */
  file?: string;
  key: string;
  setting: string;
}

const MAX_CONFIG_FILES = 100;
const MAX_CONFIG_BYTES = 1024 * 1024;

export const expandHome = (value: string) => value === "~" || value.startsWith("~/") ? path.join(homedir(), value.slice(1)) : value;

/** The file or folder an entry includes, whether or not its condition is met. */
export function includedPath({ key, setting }: ConfigEntry, from: string): string | undefined {
  return setting && (key === "include.path" || /^includeif\..*\.path$/s.test(key)) ? path.resolve(from, expandHome(setting)) : undefined;
}

/** "key\nvalue" as `git config --null` writes it. */
export function configEntry(scope: string, file: string | undefined, text: string): ConfigEntry {
  const split = text.indexOf("\n");
  return { scope, ...(file === undefined ? {} : { file }), key: split < 0 ? text : text.slice(0, split), setting: split < 0 ? "" : text.slice(split + 1) };
}

const unknownHooks = (file: string, reason: string) => new Error("Git cannot use its configuration, so the folder with this project's hooks is unknown and " +
  `cannot be protected: ${JSON.stringify(file)} ${reason}. Correct the configuration outside the sandbox (git config --list shows the first mistake) and try again.`);

/** A regular file's content. Undefined when nothing or something else is there: Git takes no configuration from a folder. */
export function readConfigFile(file: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(fsPath(file), fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const info = fs.fstatSync(fd);
    if (!info.isFile()) return undefined;
    if (info.size <= MAX_CONFIG_BYTES) return fs.readFileSync(fd);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
    throw unknownHooks(file, "cannot be read");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  throw unknownHooks(file, "is too large");
}

/** The entries of `file` and of all files it includes, whether or not a condition is met, for `readConfiguration`. */
class ConfigFiles {
  readonly entries: ConfigEntry[] = [];
  private count = 0;

  /** With `strict`, refuse what leaves open which hooks folder counts. */
  constructor(private readonly strict: boolean) {}

  *read(scope: string, file: string, conditional = false, around: readonly string[] = []): Generator<GitQuestion, void, GitAnswer> {
    const input = around.includes(file) ? undefined : readConfigFile(file);
    if (!input?.length) return;
    if (++this.count > MAX_CONFIG_FILES) throw unknownHooks(file, "is one of too many included files");
    const answer = yield { args: ["config", "--file", "-", "--no-includes", "--null", "--list"], input };
    if (!answer || answer.failed) {
      // Without these words nothing in the file can name a hooks folder.
      if (this.strict && /hookspath|include/i.test(input.toString("latin1"))) throw unknownHooks(file, "has a mistake");
      return;
    }
    for (const text of answer.text.split("\0").filter(Boolean)) {
      const entry = configEntry(scope, file, text);
      if (this.strict && conditional && entry.key === "core.hookspath") throw unknownHooks(file, "sets core.hooksPath and is included under a condition");
      this.entries.push(entry);
      const included = includedPath(entry, path.dirname(file));
      if (included) yield* this.read(scope, included, conditional || entry.key !== "include.path", [...around, file]);
    }
  }
}

/**
 * What the configuration would add on another branch: Git's own answer leaves these files out, but any command can
 * switch branches. The other conditions depend on the place of the repository and on its protected configuration.
 */
export function* readOnOtherBranches(entries: readonly ConfigEntry[], top: string): Generator<GitQuestion, ConfigEntry[], GitAnswer> {
  const files = new ConfigFiles(false);
  for (const entry of entries) {
    if (!/^includeif\.onbranch:.*\.path$/s.test(entry.key)) continue;
    const included = includedPath(entry, entry.file ? path.dirname(entry.file) : top);
    // A file with a mistake stops Git on that branch, so nothing in it counts.
    if (included) yield* files.read(entry.scope, included, true);
  }
  return files.entries;
}

/**
 * All entries of the system, the user and `repository`, in Git's order. Refuses when the files leave open which hooks
 * folder counts: Git alone knows whether the condition of an include is met.
 */
export function* readConfiguration(repository: { git: string; common: string } | undefined): Generator<GitQuestion, ConfigEntry[], GitAnswer> {
  const files = new ConfigFiles(true), { entries } = files;
  // Every installation has its own place for the system's file.
  const system = yield { args: ["config", "--system", "--no-includes", "--null", "--show-origin", "--list"], input: Buffer.alloc(0) };
  yield* files.read("system", /^file:([^\0]+)\0/.exec(system?.text ?? "")?.[1] ?? "/etc/gitconfig");
  yield* files.read("global", path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "git", "config"));
  yield* files.read("global", path.join(homedir(), ".gitconfig"));
  if (!repository) return entries;
  yield* files.read("local", path.join(repository.common, "config"));
  const own = entries.findLast(({ key }) => key === "extensions.worktreeconfig");
  if (own && !/^(?:false|no|off|0)$/i.test(own.setting)) yield* files.read("worktree", path.join(repository.git, "config.worktree"));
  return entries;
}

/** The first line of a file such as `.git` or `commondir`. */
export const firstLine = (file: string) => {
  const content = readConfigFile(file);
  return content && pathText(content).split(/\r?\n/)[0];
};
