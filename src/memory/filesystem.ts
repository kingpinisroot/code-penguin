// PENGUIN: Memory file manager - loads/saves PENGUIN.md and AGENTS.md (M3).
import path from "path";
import fs from "fs/promises";
import { writeAtomic, withParent } from "../tools/fsutil.js";
import { FALLBACK_INSTRUCTION_FILES, MEMORY_DIRECTORY, MEMORY_FILES } from "./index.js";
import { readBoundedFile } from "../util/fsx.js";
import { relativeInside } from "../util/pathContainment.js";

const MEMORY_NAMES = new Set<string>(MEMORY_FILES);
const MAX_MEMORY_BYTES = 128 * 1024;
/** All project instruction files of one prompt together: the workspace's own, its parents' and nested ones. */
const MAX_PROJECT_INSTRUCTION_BYTES = 256 * 1024;
/** Nested folders with instruction files that one prompt may include. */
const MAX_NESTED_DIRECTORIES = 16;
const BRAIN_NAME = /^[a-z0-9][a-z0-9-]{0,62}\.md$/;

export class MemoryFileManager {
  constructor(private readonly directory = MEMORY_DIRECTORY) {}

  /**
   * Instruction files for the prompt. Project files come from the folders
   * between the git root and the workspace (keyed `../AGENTS.md`), the
   * workspace itself (keyed `AGENTS.md`), and the folders of `activePaths`
   * below it (keyed `src/AGENTS.md`), most general first. A folder without
   * PENGUIN.md or AGENTS.md contributes CLAUDE.md, else GEMINI.md.
   *
   * `activePaths` lists the oldest path first. When the nested folders exceed
   * a limit, those of the newest paths are kept and `omitted` is true.
   */
  async loadPromptFiles(projectPath: string, penguinHome?: string, readProject = true, readUser = true,
    activePaths: readonly string[] = [], isPathDenied?: (file: string) => boolean) {
    const project: Record<string, string> = {};
    const user: Record<string, string> = {};
    const home = process.env.HOME ?? process.env.USERPROFILE;
    const directory = penguinHome ?? (home ? path.join(home, ".penguin") : undefined);
    for (const name of MEMORY_FILES) {
      const userFile = readUser && directory ? await this.tryReadFile(path.join(directory, name)) : null;
      if (userFile !== null) user[name] = userFile;
    }
    let omitted = false;
    if (!readProject) return { project, user, omitted };
    const workspace = path.resolve(projectPath);
    let budget = MAX_PROJECT_INSTRUCTION_BYTES;
    const load = async (folder: string) => {
      const kept: Array<[string, string]> = [];
      for (const [name, text] of await this.folderInstructions(folder, isPathDenied)) {
        const size = Buffer.byteLength(text, "utf8");
        if (size > budget) { omitted = true; continue; }
        budget -= size;
        kept.push([path.relative(workspace, path.join(folder, name)).split(path.sep).join("/"), text]);
      }
      return kept;
    };
    for (const folder of [...await parentFolders(workspace), workspace]) Object.assign(project, Object.fromEntries(await load(folder)));
    const nested = new Map<string, Array<[string, string]>>();
    for (const folder of nestedFolders(workspace, activePaths)) {
      const files = await load(folder);
      if (!files.length) continue;
      if (nested.size === MAX_NESTED_DIRECTORIES) { omitted = true; break; }
      nested.set(folder, files);
    }
    const depth = (folder: string) => folder.split(path.sep).length;
    for (const [, files] of [...nested].sort(([a], [b]) => depth(a) - depth(b) || a.localeCompare(b))) {
      Object.assign(project, Object.fromEntries(files));
    }
    return { project, user, omitted };
  }

  /** The instruction files of one folder, in prompt order. */
  private async folderInstructions(folder: string, isPathDenied?: (file: string) => boolean): Promise<Array<[string, string]>> {
    const read = async (name: string) => {
      const file = path.join(folder, name);
      return isPathDenied?.(file) ? null : this.tryReadFile(file);
    };
    const found: Array<[string, string]> = [];
    for (const name of MEMORY_FILES) {
      const text = await read(name);
      if (text !== null) found.push([name, text]);
    }
    if (found.length) return found;
    for (const name of FALLBACK_INSTRUCTION_FILES) {
      const text = await read(name);
      if (text !== null) return [[name, text]];
    }
    return [];
  }

  async loadMemoryFiles(projectPath: string): Promise<Record<string, string>> {
    const { user, project } = await this.loadPromptFiles(projectPath);
    return { ...user, ...project };
  }

  async saveMemoryFile(projectPath: string, content: string, name: string): Promise<void> {
    if (!MEMORY_NAMES.has(name)) {
      throw new Error(`Unsupported memory file: ${name}`);
    }
    if (Buffer.byteLength(content, "utf8") > MAX_MEMORY_BYTES) {
      throw new Error(`Memory file exceeds ${MAX_MEMORY_BYTES} bytes: ${name}`);
    }
    const root = path.resolve(projectPath);
    const filePath = path.join(root, name);
    if (path.dirname(filePath) !== root) {
      throw new Error(`Memory path escapes the project: ${name}`);
    }
    try {
      const info = await fs.lstat(filePath);
      if (info.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite a symlinked memory file: ${filePath}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeAtomic(filePath, content, 0o644);
  }

  async listBrainFiles(projectPath: string): Promise<string[]> {
    const directory = await this.brainDirectory(projectPath, false);
    if (!directory) return [];
    const entries = await fs.readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && BRAIN_NAME.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  }

  async readBrainFile(projectPath: string, name: string): Promise<string> {
    this.assertBrainName(name);
    const directory = await this.brainDirectory(projectPath, false);
    if (!directory) throw new Error(`Memory note not found: ${name}`);
    const filePath = path.join(directory, name);
    const info = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new Error(`Memory note not found: ${name}`);
      throw error;
    });
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Memory note is not a regular file: ${name}`);
    if (info.size > MAX_MEMORY_BYTES) throw new Error(`Memory note exceeds ${MAX_MEMORY_BYTES} bytes: ${name}`);
    return (await readBoundedFile(filePath, { strictPath: true, maxBytes: MAX_MEMORY_BYTES })).data.toString("utf8");
  }

  async writeBrainFile(projectPath: string, content: string, name: string): Promise<void> {
    this.assertBrainName(name);
    if (Buffer.byteLength(content, "utf8") > MAX_MEMORY_BYTES) {
      throw new Error(`Memory note exceeds ${MAX_MEMORY_BYTES} bytes: ${name}`);
    }
    const directory = await this.brainDirectory(projectPath, true);
    const filePath = path.join(directory!, name);
    const info = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info && (!info.isFile() || info.isSymbolicLink())) {
      throw new Error(`Refusing to overwrite a non-regular memory note: ${name}`);
    }
    await writeAtomic(filePath, content, 0o644, info ?? "absent");
  }

  /**
   * Create a new note and never replace one: the note is linked into place,
   * which fails with EEXIST when the name is taken (also by a symlink).
   */
  async createBrainFile(projectPath: string, content: string, name: string): Promise<string> {
    this.assertBrainName(name);
    if (Buffer.byteLength(content, "utf8") > MAX_MEMORY_BYTES) {
      throw new Error(`Memory note exceeds ${MAX_MEMORY_BYTES} bytes: ${name}`);
    }
    const directory = await this.brainDirectory(projectPath, true);
    const filePath = path.join(directory!, name);
    await writeAtomic(filePath, content, 0o644, "absent").catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPERM" && error.code !== "ENOTSUP" && error.code !== "EOPNOTSUPP") throw error;
      await withParent(filePath, target => fs.writeFile(target, content, { encoding: "utf8", flag: "wx", mode: 0o644 }));
    });
    return filePath;
  }

  async searchBrainFiles(projectPath: string, query: string): Promise<Array<{ name: string; matches: string[] }>> {
    const files = await this.listBrainFiles(projectPath);
    const terms = query.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);
    if (!terms.length) return files.map((name) => ({ name, matches: [] }));
    const matches: Array<{ name: string; score: number; excerpts: string[] }> = [];
    for (const name of files) {
      const content = await this.readBrainFile(projectPath, name);
      const nameScore = terms.reduce((n, term) => n + Number(name.includes(term)), 0);
      const excerpts = content.split(/\r?\n/)
        .map((line) => ({ line, score: terms.reduce((n, term) => n + Number(line.toLowerCase().includes(term)), 0) }))
        .filter((line) => line.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);
      if (excerpts.length || nameScore) matches.push({
        name,
        score: nameScore + excerpts.reduce((n, line) => n + line.score, 0),
        excerpts: excerpts.map(({ line }) => line.slice(0, 400)),
      });
    }
    return matches.sort((a, b) => b.score - a.score).slice(0, 5)
      .map(({ name, excerpts }) => ({ name, matches: excerpts }));
  }

  getMemoryPath(projectPath: string, fileName: string): string {
    if (!MEMORY_NAMES.has(fileName)) {
      throw new Error(`Unsupported memory file: ${fileName}`);
    }
    return path.join(projectPath, fileName);
  }

  getBrainPath(name?: string): string {
    this.assertBrainName(name ?? "note.md");
    return path.join(this.directory, ...(name ? [name] : []));
  }

  private assertBrainName(name: string): void {
    if (!BRAIN_NAME.test(name)) throw new Error(`Invalid memory note name: ${name}`);
  }

  private async brainDirectory(projectPath: string, create: boolean): Promise<string | null> {
    const workspace = path.resolve(projectPath);
    const relative = path.normalize(this.directory);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
      throw new Error("Memory directory must stay inside the project workspace.");
    }
    const directory = path.resolve(workspace, relative);
    const fromWorkspace = relativeInside(workspace, directory);
    if (!fromWorkspace) throw new Error("Memory directory must stay inside the project workspace.");
    const components = fromWorkspace.split(path.sep);
    let current = workspace;
    for (const component of components) {
      current = path.join(current, component);
      try {
        const info = await fs.lstat(current);
        if (!info.isDirectory() || info.isSymbolicLink()) {
          throw new Error(`Refusing unsafe project memory directory: ${current}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (!create) return null;
        await withParent(current, target => fs.mkdir(target, { mode: 0o755 }));
      }
    }
    return directory;
  }

  private async tryReadFile(filePath: string): Promise<string | null> {
    try {
      const info = await fs.lstat(filePath);
      // Avoid reading instruction files linked to a different host path.
      if (!info.isFile() || info.nlink > 1) return null;
      // The bounded read re-checks the type on the open descriptor and never
      // follows a symlink, so a swap after lstat cannot redirect it.
      const { data, truncated } = await readBoundedFile(filePath, { strictPath: true, maxBytes: MAX_MEMORY_BYTES, truncate: true });
      return data.toString("utf8") + (truncated ? "\n\n[memory truncated]\n" : "");
    } catch {
      return null;
    }
  }

}

/** Folders above the workspace up to its git root, outermost first; none when the workspace is the root or not in a repository. */
async function parentFolders(workspace: string): Promise<string[]> {
  const real = await fs.realpath(workspace).catch(() => undefined);
  if (!real || real !== workspace) return [];
  const parents: string[] = [];
  for (let dir = workspace; ; dir = path.dirname(dir)) {
    if (dir !== workspace) parents.push(dir);
    if (await fs.lstat(path.join(dir, ".git")).catch(() => undefined)) return parents.reverse();
    if (dir === path.dirname(dir)) return [];
  }
}

/** Folders between the workspace (exclusive) and each active path's folder (inclusive): the newest path's first, deepest first. */
function nestedFolders(workspace: string, activePaths: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const item of [...activePaths].reverse()) {
    const relative = relativeInside(workspace, path.resolve(workspace, item));
    if (!relative) continue;
    const parts = path.dirname(relative).split(path.sep).filter((part) => part && part !== ".");
    for (let index = parts.length; index > 0; index--) folders.add(path.join(workspace, ...parts.slice(0, index)));
  }
  return [...folders];
}
