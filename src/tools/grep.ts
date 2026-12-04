// PENGUIN: grep tool - searches file contents.
import { promises as fs } from "node:fs";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { TOOL_REGISTRY, ToolSpec } from "./types.js";

const execAsync = promisify(exec);

export interface GrepArgs {
  pattern: string;
  path?: string;
  include?: string;
}

export interface GrepResult {
  matches: Array<{ file: string; line: number; content: string }>;
}

export async function grep(args: GrepArgs): Promise<GrepResult> {
  const { pattern, path = ".", include } = args;
  const includeFlag = include ? `--include=${include}` : "";
  const command = `grep -r -n ${includeFlag} "${pattern}" ${path} 2>/dev/null || true`;
  const { stdout } = await execAsync(command, { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 });
  const matches: GrepResult["matches"] = [];
  for (const line of stdout.trim().split("\n")) {
    if (!line) continue;
    const [file, lineNum, ...rest] = line.split(":");
    matches.push({ file, line: Number(lineNum), content: rest.join(":") });
  }
  return { matches };
}

TOOL_REGISTRY.set("grep", {
  name: "grep",
  description: "Search for a pattern in files (uses ripgrep if available, falls back to grep)",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Pattern to search for" },
      path: { type: "string", description: "Directory to search in", default: "." },
      include: { type: "string", description: "Glob pattern to filter files (e.g., *.ts)" },
    },
    required: ["pattern"],
  },
} as ToolSpec);