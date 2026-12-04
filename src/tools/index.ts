// PENGUIN: tool registry and tool specification.
export type { ToolSpec } from "./types.js";
export { TOOL_REGISTRY } from "./types.js";

// Re-export tool functions
export { bash, type BashArgs, type BashResult } from "./bash.js";
export { readFile, type ReadFileArgs, type ReadFileResult } from "./readFile.js";
export { writeFile, type WriteFileArgs, type WriteFileResult } from "./writeFile.js";
export { globTool, type GlobArgs, type GlobResult } from "./glob.js";
export { grep, type GrepArgs, type GrepResult } from "./grep.js";

// Import tool implementations to populate registry (side effect of imports)
import "./bash.js";
import "./readFile.js";
import "./writeFile.js";
import "./glob.js";
import "./grep.js";

// Tool execution dispatcher
import { bash as bashImpl } from "./bash.js";
import { readFile as readFileImpl } from "./readFile.js";
import { writeFile as writeFileImpl } from "./writeFile.js";
import { globTool as globImpl } from "./glob.js";
import { grep as grepImpl } from "./grep.js";

export async function executeTool(name: string, args: unknown): Promise<unknown> {
  switch (name) {
    case "bash":
      return bashImpl(args as import("./bash.js").BashArgs);
    case "readFile":
      return readFileImpl(args as import("./readFile.js").ReadFileArgs);
    case "writeFile":
      return writeFileImpl(args as import("./writeFile.js").WriteFileArgs);
    case "glob":
      return globImpl(args as import("./glob.js").GlobArgs);
    case "grep":
      return grepImpl(args as import("./grep.js").GrepArgs);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}