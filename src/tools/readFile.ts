// PENGUIN: readFile tool - reads a file from disk with path safety.
import { promises as fs } from "node:fs";
import { TOOL_REGISTRY, ToolSpec, ToolContext } from "./types.js";
import { resolveSafePath } from "./path.js";

const MAX_READ_BYTES = 200 * 1024; // 200 KiB cap
const MAX_LINES = 5000;

export interface ReadFileArgs {
  path: string;
  offset?: number; // 1-based line offset
  limit?: number;  // max lines to read
}

export interface ReadFileResult {
  content: string;
  truncated: boolean;
}

export async function readFile(args: ReadFileArgs, context?: ToolContext): Promise<ReadFileResult> {
  const workspace = context?.workspace ?? process.cwd();
  const fullPath = await resolveSafePath(workspace, args.path, { allowAbsoluteWithinWorkspace: true });
  const stat = await fs.stat(fullPath);
  if (!stat.isFile()) {
    throw new Error(`Not a file: ${args.path}`);
  }
  const data = await fs.readFile(fullPath);
  let text = data.toString("utf8");

  const truncated = data.byteLength > MAX_READ_BYTES;
  if (truncated) {
    text = data.slice(0, MAX_READ_BYTES).toString("utf8");
  }

  if (args.offset !== undefined || args.limit !== undefined) {
    const lines = text.split("\n");
    const start = Math.max(0, (args.offset ?? 1) - 1);
    const end = args.limit !== undefined ? start + args.limit : lines.length;
    if (start >= lines.length) {
      throw new Error(`Line range out of bounds: offset ${args.offset} exceeds ${lines.length} lines`);
    }
    if (args.limit !== undefined && args.limit <= 0) {
      throw new Error(`limit must be positive, got ${args.limit}`);
    }
    text = lines.slice(start, end).join("\n");
  }

  return { content: text, truncated };
}

TOOL_REGISTRY.set("readFile", {
  name: "readFile",
  description: "Read the contents of a file. Paths are resolved against the tool workspace; paths outside the workspace or symlink escapes are rejected. Optional offset/limit select a line range (1-based). Output is capped at 200 KiB and truncation is reported.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the file to read (relative to workspace, or absolute within workspace)" },
      offset: { type: "number", description: "1-based line offset to start reading from", minimum: 1 },
      limit: { type: "number", description: "Maximum number of lines to read", minimum: 1 },
    },
    required: ["path"],
  },
} as ToolSpec);
