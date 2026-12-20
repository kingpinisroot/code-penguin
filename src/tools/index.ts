// PENGUIN: tool registry and tool specification.
export type { ConversationScope, ToolSpec, ToolContext } from "./types.js";
import type { ToolContext } from "./types.js";
export { TOOL_REGISTRY } from "./types.js";

// Re-export tool functions (existing names preserved for compatibility)
export { bash, type BashArgs, type BashResult } from "./bash.js";
export { readFile, type ReadFileArgs, type ReadFileResult } from "./readFile.js";
export { writeFile, type WriteFileArgs, type WriteFileResult } from "./writeFile.js";
export { globTool, type GlobArgs, type GlobResult } from "./glob.js";
export { grep, type GrepArgs, type GrepResult } from "./grep.js";
export { listFiles, type ListFilesArgs, type ListFilesResult } from "./listFiles.js";
export { editFile, type EditFileArgs, type EditFileResult } from "./editFile.js";
export { applyPatch, type ApplyPatchArgs, type ApplyPatchResult } from "./applyPatch.js";
export { memorySearch, memoryRead, memoryWrite } from "./memory.js";
export { sourceList, sourceRead, sourceListSpec, sourceReadSpec } from "./sources.js";

// Import tool implementations to populate registry (side effect of imports)
import "./bash.js";
import "./readFile.js";
import "./writeFile.js";
import "./glob.js";
import "./grep.js";
import "./listFiles.js";
import "./editFile.js";
import "./applyPatch.js";
import "./memory.js";
import "./sources.js";
import { loadSkill } from "./skills.js";
import "./rules.js";
import { conversationSearch } from "./conversations.js";
import { loadRuleTool } from "../context/rules.js";

// Tool execution dispatcher. context.workspace defaults to process.cwd().
export async function executeTool(name: string, args: unknown, context?: ToolContext): Promise<unknown> {
  switch (name) {
    case "bash":
      return bashImpl(args as import("./bash.js").BashArgs, context);
    case "readFile":
      return readFileImpl(args as import("./readFile.js").ReadFileArgs, context);
    case "writeFile":
      return writeFileImpl(args as import("./writeFile.js").WriteFileArgs, context);
    case "glob":
      return globImpl(args as import("./glob.js").GlobArgs, context);
    case "grep":
      return grepImpl(args as import("./grep.js").GrepArgs, context);
    case "listFiles":
      return listFilesImpl(args as import("./listFiles.js").ListFilesArgs, context);
    case "editFile":
      return editFileImpl(args as import("./editFile.js").EditFileArgs, context);
    case "applyPatch":
      return applyPatchImpl(args as import("./applyPatch.js").ApplyPatchArgs, context);
    case "memorySearch":
      return memorySearchImpl(args, context ?? { workspace: process.cwd() });
    case "memoryRead":
      return memoryReadImpl(args, context ?? { workspace: process.cwd() });
    case "memoryWrite":
      return memoryWriteImpl(args, context ?? { workspace: process.cwd() });
    case "conversationSearch":
      return conversationSearch(args, context);
    case "sourceList":
      return sourceListImpl(args as import("./sources.js").SourceListArgs, context?.sources ?? [], context?.isPathDenied);
    case "loadSkill":
      return loadSkill(args, context?.skills);
    case "loadRule":
      return loadRuleTool(args, context?.rules);
    case "sourceRead":
      return sourceReadImpl(args as import("./sources.js").SourceReadArgs, context?.sources ?? [], context?.isPathDenied);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

import { bash as bashImpl } from "./bash.js";
import { readFile as readFileImpl } from "./readFile.js";
import { writeFile as writeFileImpl } from "./writeFile.js";
import { globTool as globImpl } from "./glob.js";
import { grep as grepImpl } from "./grep.js";
import { listFiles as listFilesImpl } from "./listFiles.js";
import { editFile as editFileImpl } from "./editFile.js";
import { applyPatch as applyPatchImpl } from "./applyPatch.js";
import { memorySearch as memorySearchImpl, memoryRead as memoryReadImpl, memoryWrite as memoryWriteImpl } from "./memory.js";
import { sourceList as sourceListImpl, sourceRead as sourceReadImpl } from "./sources.js";
