// PENGUIN: glob tool - finds files matching a pattern.
import { promises as fs } from "node:fs";
import { glob } from "node:fs/promises";
import { TOOL_REGISTRY, ToolSpec } from "./types.js";

export interface GlobArgs {
  pattern: string;
  cwd?: string;
}

export interface GlobResult {
  files: string[];
}

export async function globTool(args: GlobArgs): Promise<GlobResult> {
  const cwd = args.cwd ?? process.cwd();
  const files: string[] = [];
  for await (const file of glob(args.pattern, { cwd })) {
    files.push(file);
  }
  return { files };
}

TOOL_REGISTRY.set("glob", {
  name: "glob",
  description: "Find files matching a glob pattern",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern (e.g., **/*.ts)" },
      cwd: { type: "string", description: "Working directory for the search" },
    },
    required: ["pattern"],
  },
} as ToolSpec);