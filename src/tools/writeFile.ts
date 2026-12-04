// PENGUIN: writeFile tool - writes a file to disk.
import { promises as fs } from "node:fs";
import { TOOL_REGISTRY, ToolSpec } from "./types.js";

export interface WriteFileArgs {
  path: string;
  content: string;
}

export interface WriteFileResult {
  ok: boolean;
}

export async function writeFile(args: WriteFileArgs): Promise<WriteFileResult> {
  await fs.mkdir(new URL(".", `file://${args.path}`).href.slice(7), { recursive: true });
  await fs.writeFile(args.path, args.content, "utf8");
  return { ok: true };
}

TOOL_REGISTRY.set("writeFile", {
  name: "writeFile",
  description: "Write content to a file",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the file to write" },
      content: { type: "string", description: "Content to write" },
    },
    required: ["path", "content"],
  },
} as ToolSpec);