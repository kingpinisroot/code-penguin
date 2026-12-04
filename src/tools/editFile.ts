// PENGUIN: editFile tool - strict string replacement in a file.
import { promises as fs } from "node:fs";
import { TOOL_REGISTRY, ToolSpec, ToolContext } from "./types.js";
import { resolveSafePath } from "./path.js";

const MAX_EDIT_BYTES = 2 * 1024 * 1024; // 2 MiB cap

export interface EditFileArgs {
  path: string;
  old_string: string;
  new_string?: string;
  replace_all?: boolean;
}

export interface EditFileResult {
  ok: boolean;
  replacements: number;
}

export async function editFile(args: EditFileArgs, context?: ToolContext): Promise<EditFileResult> {
  if (context?.readOnly) {
    throw new Error("editFile is not allowed in read-only context");
  }
  const workspace = context?.workspace ?? process.cwd();
  const { path: filePath, old_string, new_string = "", replace_all = false } = args;
  if (old_string === undefined) {
    throw new Error("old_string is required");
  }

  const fullPath = await resolveSafePath(workspace, filePath, { allowAbsoluteWithinWorkspace: true });
  let data: Buffer;
  try {
    data = await fs.readFile(fullPath);
  } catch {
    throw new Error(`File not found: ${filePath}`);
  }
  if (data.byteLength > MAX_EDIT_BYTES) {
    throw new Error(`File too large to edit: ${data.byteLength} bytes`);
  }
  const text = data.toString("utf8");

  let replacements = 0;
  let result: string;
  if (replace_all) {
    const parts = text.split(old_string);
    if (parts.length <= 1) {
      throw new Error(`old_string not found in file: ${filePath}`);
    }
    replacements = parts.length - 1;
    result = parts.join(new_string);
  } else {
    const first = text.indexOf(old_string);
    const last = text.lastIndexOf(old_string);
    if (first === -1) {
      throw new Error(`old_string not found in file: ${filePath}`);
    }
    if (first !== last) {
      throw new Error(`old_string appears more than once; set replace_all=true to replace all`);
    }
    replacements = 1;
    result = text.slice(0, first) + new_string + text.slice(first + old_string.length);
  }

  if (result === text) {
    throw new Error("No-op edit: old_string equals new_string");
  }

  await fs.writeFile(fullPath, result, "utf8");
  return { ok: true, replacements };
}

TOOL_REGISTRY.set("editFile", {
  name: "editFile",
  description: "Replace old_string with new_string in a file. old_string must appear exactly once unless replace_all is true. Refuses no-op edits and missing files.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the file (relative to workspace)" },
      old_string: { type: "string", description: "String to search for" },
      new_string: { type: "string", description: "Replacement string (default empty)" },
      replace_all: { type: "boolean", description: "Replace all occurrences instead of requiring exactly one" },
    },
    required: ["path", "old_string"],
  },
} as ToolSpec);
