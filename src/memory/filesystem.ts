// PENGUIN: Memory file manager - loads/saves PENGUIN.md and AGENTS.md (M3).
import path from "path";
import fs from "fs/promises";
import { randomUUID } from "node:crypto";
import { MEMORY_DIRECTORY, MEMORY_FILES } from "./index.js";
import { readBoundedFile } from "../util/fsx.js";

const MEMORY_NAMES = new Set<string>(MEMORY_FILES);
const MAX_MEMORY_BYTES = 128 * 1024;
const BRAIN_NAME = /^[a-z0-9][a-z0-9-]{0,62}\.md$/;

export class MemoryFileManager {
  constructor(private readonly directory = MEMORY_DIRECTORY) {}

  async loadPromptFiles(projectPath: string, penguinHome?: string, readProject = true) {
    const project: Record<string, string> = {};
    const user: Record<string, string> = {};
    const home = process.env.HOME ?? process.env.USERPROFILE;
    const directory = penguinHome ?? (home ? path.join(home, ".penguin") : undefined);
    for (const name of MEMORY_FILES) {
      const projectFile = readProject ? await this.tryReadFile(path.join(projectPath, name)) : null;
      const userFile = directory ? await this.tryReadFile(path.join(directory, name)) : null;
      if (projectFile !== null) project[name] = projectFile;
      if (userFile !== null) user[name] = userFile;
    }
    return { project, user };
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
    // An unpredictable name created exclusively cannot be pre-planted as a
    // symlink that redirects the write.
    const temporary = path.join(root, `.${name}.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
      await fs.rename(temporary, filePath);
    } finally {
      await fs.unlink(temporary).catch(() => undefined);
    }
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
    const content = await fs.readFile(filePath, "utf8");
    if (Buffer.byteLength(content, "utf8") > MAX_MEMORY_BYTES) {
      throw new Error(`Memory note exceeds ${MAX_MEMORY_BYTES} bytes: ${name}`);
    }
    return content;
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
    const temporary = path.join(directory!, `.${name}.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
      await fs.rename(temporary, filePath);
    } finally {
      await fs.unlink(temporary).catch(() => undefined);
    }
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
    const temporary = path.join(directory!, `.${name}.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
      await fs.link(temporary, filePath).catch(async (error: NodeJS.ErrnoException) => {
        // File systems without hard links: exclusive create is still no-overwrite.
        if (error.code !== "EPERM" && error.code !== "ENOTSUP" && error.code !== "EOPNOTSUPP") throw error;
        await fs.writeFile(filePath, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
      });
    } finally {
      await fs.unlink(temporary).catch(() => undefined);
    }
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
    const fromWorkspace = path.relative(workspace, directory);
    if (!fromWorkspace || fromWorkspace === ".." || fromWorkspace.startsWith(`..${path.sep}`) || path.isAbsolute(fromWorkspace)) {
      throw new Error("Memory directory must stay inside the project workspace.");
    }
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
        await fs.mkdir(current, { mode: 0o755 });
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
      const { data, truncated } = await readBoundedFile(filePath, { maxBytes: MAX_MEMORY_BYTES, truncate: true });
      return data.toString("utf8") + (truncated ? "\n\n[memory truncated]\n" : "");
    } catch {
      return null;
    }
  }

}
