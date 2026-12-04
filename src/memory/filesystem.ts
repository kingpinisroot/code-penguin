// PENGUIN: Memory file manager - loads/saves PENGUIN.md and AGENTS.md (M3).
import path from "path";
import fs from "fs/promises";
import { MEMORY_FILES } from "./index.js";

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
    const filePath = path.join(projectPath, name);
    await fs.writeFile(filePath, content, "utf8");
  }

  getMemoryPath(projectPath: string, fileName: string): string {
    return path.join(projectPath, fileName);
  }

  private async tryReadFile(filePath: string): Promise<string | null> {
    try {
      await fs.access(filePath);
      return await fs.readFile(filePath, "utf8");
    } catch {
      return null;
    }
  }
}
