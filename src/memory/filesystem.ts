// PENGUIN: Memory file manager - loads/saves PENGUIN.md and AGENTS.md (M3).
import path from "path";
import fs from "fs/promises";
import { MEMORY_FILES } from "./index.js";

const MEMORY_NAMES = new Set<string>(MEMORY_FILES);
const MAX_MEMORY_BYTES = 128 * 1024;

export class MemoryFileManager {
  async loadMemoryFiles(projectPath: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? "";

    for (const fileName of MEMORY_FILES) {
      // Try project-level first
      const projectFile = path.join(projectPath, fileName);
      const content = await this.tryReadFile(projectFile);
      if (content !== null) {
        result[fileName] = content;
        continue;
      }

      // Fallback to user-level (~/.penguin/PENGUIN.md)
      if (homeDir) {
        const userFile = path.join(homeDir, ".penguin", fileName);
        const userContent = await this.tryReadFile(userFile);
        if (userContent !== null) {
          result[fileName] = userContent;
        }
      }
    }

    return result;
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
    const temporary = path.join(root, `.${name}.${process.pid}.${Date.now()}.tmp`);
    await fs.writeFile(temporary, content, { encoding: "utf8", mode: 0o644 });
    await fs.rename(temporary, filePath);
  }

  getMemoryPath(projectPath: string, fileName: string): string {
    if (!MEMORY_NAMES.has(fileName)) {
      throw new Error(`Unsupported memory file: ${fileName}`);
    }
    return path.join(projectPath, fileName);
  }

  private async tryReadFile(filePath: string): Promise<string | null> {
    let handle: fs.FileHandle | undefined;
    try {
      const info = await fs.lstat(filePath);
      // A memory symlink can point at an unrelated host file. Project memory
      // must be an ordinary file no larger than the prompt budget.
      if (!info.isFile() || info.isSymbolicLink()) return null;
      if (info.size > MAX_MEMORY_BYTES) {
        handle = await fs.open(filePath, "r");
        const buffer = Buffer.alloc(MAX_MEMORY_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, MAX_MEMORY_BYTES, 0);
        return buffer.subarray(0, bytesRead).toString("utf8") + "\n\n[memory truncated]\n";
      }
      return await fs.readFile(filePath, "utf8");
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}
