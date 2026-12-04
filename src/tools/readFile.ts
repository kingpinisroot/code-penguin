// PENGUIN: readFile tool - reads a file from disk.
import { promises as fs } from "node:fs";
import { TOOL_REGISTRY, ToolSpec } from "./types.js";

export interface ReadFileArgs {
  path: string;
}

export interface ReadFileResult {
  content: string;
}

export async function readFile(args: ReadFileArgs): Promise<ReadFileResult> {
  const content = await fs.readFile(args.path, "utf8");
  return { content };
}

TOOL_REGISTRY.set("readFile", {
  name: "readFile",
  description: "Read the contents of a file",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the file to read" },
    },
    required: ["path"],
  },
} as ToolSpec);