// PENGUIN: ways in which a sandboxed command could lead the host's Git from a protected repository to another
// configuration.
//
// 1. A `commondir` file in the Git folder. Git then takes configuration, hooks and everything else from the folder it
//    names. A complete repository has none, so a stand-in keeps the place: `.` names the same folder again, with which
//    Git works as before (`git rev-parse --git-common-dir` prints an absolute path). In a few repositories it would make
//    a difference; there a file the command made is removed as soon as the command has ended.
// 2. A file that the configuration includes, or would include on another branch, and that does not exist. A stand-in
//    without any settings keeps the place.
// 3. A Git folder that Git does not recognize any more. It then looks whether the folder around it is a repository
//    itself, and that is the project. The command has to be able to replace HEAD, for `git checkout`, so this is put
//    right after the command as well.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isInside } from "../util/pathContainment.js";
import { firstLine } from "./git-config-files.js";
import type { RepositoryLayout } from "./git-metadata.js";
import { nativeFsSync as fs } from "./native-fs.js";
import { fsPath, realPathSync } from "./path-bytes.js";
import { changeIn, isStandIn, O_PATH, StandIns } from "./stand-ins.js";

/** A complete repository: a Git folder that is not a linked worktree's. */
export interface Repository {
  /** Host path of the Git folder. */
  folder: string;
  /** What messages call it. */
  label: string;
  layout: RepositoryLayout;
}

/** A Git folder as it was before the command. */
interface Known {
  dev: number;
  ino: number;
  /** Open while the command runs, so that nothing else can take its place. */
  fd?: number;
  label: string;
  /** Whether a stand-in keeps the command from creating `commondir`. */
  occupied: boolean;
  /** What makes Git recognize it: permissions by path in the folder, from the outside in, and the content of HEAD. */
  modes: Map<string, number>;
  head?: Buffer;
}

const SAME_FOLDER = ".\n";
const NO_SETTINGS = `# Placeholder of Code Penguin, only here while a command runs in the sandbox. Git includes this file in its
# configuration, so the command must not create it. It disappears when the command ends.
`;
const OWNER = 0o700;
/** Git looks at the first 255 bytes only, and these four characters are all it takes for space. */
const VALID_HEAD = /^(?:ref:[ \t\r\n]*refs\/|[0-9a-f]{40}(?:[0-9a-f]{24})?(?:[ \t\r\n]|$))/;
const HEAD_BYTES = 255;
const MAX_HEAD_BYTES = 4096;
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;

const infoOf = (file: string) => fs.lstatSync(fsPath(file), { throwIfNoEntry: false });
const realOf = (file: string) => {
  try { return realPathSync(file); } catch { return undefined; }
};

/** Whether the `.git` file in `checkout` names this Git folder. */
function isNamedIn(checkout: string, folder: string): boolean {
  const link = firstLine(path.join(checkout, ".git"));
  return !!link?.startsWith("gitdir: ") && realOf(path.resolve(checkout, link.slice("gitdir: ".length))) === folder;
}

/**
 * Whether Git works in this repository as before while `commondir` names the folder itself. It then ignores `core.bare`
 * and `core.worktree`, unless each worktree has its own configuration, and cannot commit with other reference storages.
 */
function worksWithStandIn({ folder, layout: { bare, worktree, refStorage, worktreeConfig } }: Repository): boolean {
  if (refStorage !== undefined && refStorage !== "files") return false;
  if (worktreeConfig) return true;
  const isDotGit = path.basename(folder) === ".git", around = path.dirname(folder);
  if (bare && (isDotGit || isNamedIn(around, folder))) return false;
  if (worktree === undefined) return true;
  const tree = realOf(path.resolve(folder, worktree));
  return !!tree && (isDotGit && tree === around || isNamedIn(tree, folder));
}

/** The content of a HEAD that Git accepts. */
function validHead(folder: string): Buffer | undefined {
  let fd: number;
  try { fd = fs.openSync(fsPath(path.join(folder, "HEAD")), O_RDONLY | O_NOFOLLOW | O_NONBLOCK); } catch { return undefined; }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > MAX_HEAD_BYTES) return undefined;
    const content = fs.readFileSync(fd);
    return VALID_HEAD.test(content.toString("latin1", 0, HEAD_BYTES)) ? content : undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** Give back what the owner could do before. Never follows a link that a further command might put there. */
function restoreMode(place: string, mode: number): boolean {
  let fd: number;
  try { fd = fs.openSync(fsPath(place), O_PATH | O_NOFOLLOW); } catch { return false; }
  try {
    const now = fs.fstatSync(fd);
    if (now.isSymbolicLink() || !(mode & OWNER & ~now.mode)) return false;
    fs.chmodSync(`/proc/self/fd/${fd}`, mode);
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether nothing but a placeholder, perhaps another sandbox's, is at the place of an included file. */
export const isPlaceholder = (file: string): boolean => isStandIn({ path: file, content: NO_SETTINGS });

/** Lines for a gitignore file that hide these files in the checkouts around them. */
export function ignoreLines(files: Iterable<string>, checkouts: readonly string[]): string {
  const lines = new Set<string>();
  for (const file of files) for (const checkout of checkouts) {
    if (!isInside(checkout, file)) continue;
    const relative = path.relative(checkout, file);
    if (relative.split(path.sep)[0] !== ".git" && !relative.includes("\n")) lines.add(`/${relative.replace(/[\\*?[\]]|\s$/g, "\\$&")}\n`);
  }
  return [...lines].join("");
}

/** Whether a file can be created here, perhaps in folders that are still missing. If not, a command could still change permissions. */
function isWritable(folder: string): boolean {
  try {
    fs.accessSync(fsPath(folder), fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" && isWritable(path.dirname(folder));
  }
}

/** Remove what a command put at a place. The contents of a folder can resist, but not its name. */
function discard(file: string): void {
  if (!infoOf(file)?.isDirectory()) return fs.rmSync(fsPath(file), { force: true });
  const aside = `${file}.${randomUUID()}.lock`;
  fs.renameSync(fsPath(file), fsPath(aside));
  try { fs.rmSync(fsPath(aside), { recursive: true, force: true }); } catch { /* it leads nowhere under this name */ }
}

/** What one sandbox has to do about these ways before, and after, its command. */
export class GitRedirects {
  private readonly standIns = new StandIns();
  private readonly known = new Map<string, Known>();
  /** Included files that did not exist before the command: what messages call them, and whether a stand-in keeps their place. */
  private readonly included = new Map<string, { label: string; occupied: boolean }>();

  /** Where a file was put for this sandbox. */
  get paths(): string[] { return this.standIns.paths; }

  /** By place, the files to mount read-only there. Can be repeated when the sandbox is prepared again. */
  async prepare(repositories: readonly Repository[]): Promise<Map<string, string>> {
    const wanted = [];
    for (const repository of repositories) {
      const { folder, label } = repository;
      const standIn = { path: path.join(folder, "commondir"), content: SAME_FOLDER };
      const occupied = worksWithStandIn(repository) && isWritable(folder);
      if (isStandIn(standIn)) {
        // From an application that ended early, before the repository was changed.
        if (!occupied) changeIn(folder, () => discard(standIn.path));
      } else if (infoOf(standIn.path)) {
        throw new Error(`${path.join(label, "commondir")} leads Git to another folder, although ${label || "the project"} is a complete repository. ` +
          "Git would take configuration and hooks from there. A command may have created the file: remove it unless you know what it is for, and try again.");
      }
      if (occupied) wanted.push(standIn);
      this.remember(repository, occupied);
    }
    return this.standIns.claim(wanted);
  }

  /** The same for included files that do not exist. `missing` maps their host paths to what messages call them. */
  async prepareIncluded(missing: ReadonlyMap<string, string>): Promise<Map<string, string>> {
    const wanted = [];
    for (const [file, label] of missing) {
      const occupied = isWritable(path.dirname(file));
      this.included.set(file, { label, occupied });
      if (occupied) wanted.push({ path: file, content: NO_SETTINGS });
    }
    return this.standIns.claim(wanted);
  }

  private remember({ folder, label }: Repository, occupied: boolean): void {
    const { dev, ino } = fs.lstatSync(fsPath(folder));
    const known: Known = { dev, ino, label, occupied, modes: new Map() };
    this.known.set(folder, known);
    // Git looks at the folder around it only if it has found a folder, not a file, with this name.
    const head = path.basename(folder) === ".git" ? validHead(folder) : undefined;
    if (!head) return;
    known.head = head;
    for (const name of [".", "objects", "refs", "HEAD"]) {
      const info = infoOf(path.join(folder, name));
      if (info) known.modes.set(name, info.mode & 0o7777);
    }
  }

  /** Right before the command starts. By then the descriptors for the mounts are closed. Returns a folder that was replaced. */
  hold(): string | undefined {
    for (const [folder, known] of this.known) {
      const fd = fs.openSync(fsPath(folder), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      known.fd = fd;
      const { dev, ino } = fs.fstatSync(fd);
      if (dev === known.dev && ino === known.ino) continue;
      this.close();
      return folder;
    }
    return undefined;
  }

  /** The command never ran. */
  async release(): Promise<void> {
    this.close();
    await this.standIns.release();
  }

  /** Once no process of the sandbox is left. Returns what the user should know. */
  async restore(): Promise<string[]> {
    try {
      const messages = this.repair();
      return [...messages, ...this.remove(await this.standIns.release())];
    } finally { this.close(); }
  }

  /** The same at the end of the application. */
  restoreSync(): void {
    this.repair();
    this.remove(this.standIns.releaseSync());
  }

  private close(): void {
    for (const { fd } of this.known.values()) if (fd !== undefined) fs.closeSync(fd);
    this.known.clear();
  }

  private repair(): string[] {
    const messages: string[] = [];
    for (const { fd, label, modes, head } of this.known.values()) {
      if (!head || fd === undefined) continue;
      const folder = `/proc/self/fd/${fd}`;
      let repaired = false;
      for (const [name, mode] of modes) {
        if (name !== ".") repaired = restoreMode(path.join(folder, name), mode) || repaired;
        else if (mode & OWNER & ~fs.fstatSync(fd).mode) {
          fs.fchmodSync(fd, mode);
          repaired = true;
        }
      }
      if (!validHead(folder)) {
        const file = path.join(folder, "HEAD"), draft = `${file}.${randomUUID()}.lock`;
        changeIn(folder, () => {
          fs.writeFileSync(draft, head, { flag: "wx" });
          if (infoOf(file)?.isDirectory()) discard(file);
          fs.renameSync(draft, file);
        });
        repaired = true;
      }
      if (repaired) messages.push(`After this command Git no longer recognized ${label}, and outside the sandbox it would have taken the folder around it for the repository. HEAD and permissions were restored.`);
    }
    return messages;
  }

  /** Where nothing kept the command from creating `commondir`: from the start, or because a program on the host removed the stand-in. */
  private remove(replaced: readonly string[]): string[] {
    const messages: string[] = [];
    for (const [folder, { fd, label, occupied }] of this.known) {
      if (fd === undefined || occupied && !replaced.includes(path.join(folder, "commondir"))) continue;
      const place = `/proc/self/fd/${fd}`, file = `${place}/commondir`;
      changeIn(place, () => {
        if (!infoOf(file)) return;
        discard(file);
        messages.push(`${path.join(label, "commondir")} would have led Git outside the sandbox to another configuration, so it was removed.`);
      });
    }
    for (const [file, { label, occupied }] of this.included) {
      if (occupied ? !replaced.includes(file) : !infoOf(file) || isPlaceholder(file)) continue;
      // It can also be the user's own, so its content is kept.
      const aside = [".unchecked", `.unchecked-${randomUUID()}`].find((end) => !infoOf(file + end))!;
      changeIn(path.dirname(file), () => fs.renameSync(fsPath(file), fsPath(file + aside)));
      messages.push(`Git includes ${label} in its configuration, so commands must not create it. It appeared while the command ran, without Penguin's placeholder in its place. ` +
        `It is now called ${label + aside}: check it, and rename it if it is yours.`);
    }
    return messages;
  }
}
