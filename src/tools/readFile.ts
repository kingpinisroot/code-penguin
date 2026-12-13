import type { ToolSpec } from "./types.js";
import { TOOL_REGISTRY } from "./types.js";
import {
  resolveReadableToolPath,
  readCapped,
  MAX_OUTPUT,
  type WorkspaceArg,
  resolveWorkspace,
  getPathDenyPredicate,
} from "./fsutil.js";

export interface ReadFileArgs {
  path: string;
  /** 1-based line to start reading from. Defaults to 1. */
  offset?: number;
  /** Maximum number of lines to return. */
  limit?: number;
}

export interface ReadFileResult {
  path: string;
  content: string;
  truncated: boolean;
  totalLines: number;
}

export const readFileSpec: ToolSpec = {
  name: "readFile",
  description:
    "Read a text file, optionally starting at a 1-based offset and limiting the number of lines. Relative paths resolve against the workspace; absolute paths outside it are allowed unless protected by the sandbox deny list. Output is capped.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the workspace or absolute." },
      offset: { type: "integer", minimum: 1, description: "1-based starting line." },
      limit: { type: "integer", minimum: 1, description: "Maximum lines to return." },
    },
    required: ["path"],
  },
};

export async function readFile(args: ReadFileArgs, ctx?: WorkspaceArg): Promise<ReadFileResult> {
  const ws = resolveWorkspace(ctx);
  if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 1)) {
    throw new Error("readFile: offset must be an integer >= 1");
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1)) {
    throw new Error("readFile: limit must be a positive integer");
  }
  const isPathDenied = getPathDenyPredicate(ctx);
  const target = await resolveReadableToolPath(ws, args.path, isPathDenied);
  const { content, truncated: capped } = await readCapped(target, undefined, undefined, { isPathDenied });

  const allLines = content.split("\n");
  // A trailing newline produces an empty final element that is not a line.
  if (allLines.length > 0 && allLines[allLines.length - 1] === "") allLines.pop();
  const totalLines = allLines.length;

  const startLine = args.offset ?? 1;
  if (startLine > totalLines && totalLines > 0 && !capped) {
    throw new Error(
      `readFile: offset ${startLine} is out of bounds (file has ${totalLines} lines)`,
    );
  }
  const startIndex = startLine - 1;
  let slice = allLines.slice(startIndex);
  let truncated = capped || startIndex + slice.length < totalLines;

  if (args.limit !== undefined) {
    const limit = args.limit;
    if (slice.length > limit) {
      slice = slice.slice(0, limit);
      truncated = true;
    }
  }

  let text = slice.join("\n");
  if (text.length > MAX_OUTPUT) {
    text = text.slice(0, MAX_OUTPUT);
    truncated = true;
  }

  return { path: args.path, content: text, truncated, totalLines };
}

TOOL_REGISTRY.set(readFileSpec.name, readFileSpec);
