import type { ToolSpec } from "./types.js";
import { TOOL_REGISTRY } from "./types.js";
import {
  resolveToolPath,
  readCapped,
  writeAtomic,
  MAX_WRITE_BYTES,
  type WorkspaceArg,
  resolveWorkspace,
  isReadOnly,
  getPathDenyPredicate,
  assertPathAllowed,
} from "./fsutil.js";

export interface EditFileArgs {
  path: string;
  oldString: string;
  newString: string;
  /** Replace every occurrence. Defaults to false. */
  replaceAll?: boolean;
}

export interface EditFileResult {
  path: string;
  replacements: number;
}

export const editFileSpec: ToolSpec = {
  name: "editFile",
  description:
    "Replace an exact substring in a workspace file. The match must be unique unless replaceAll is set. The write is atomic.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the workspace." },
      oldString: { type: "string", description: "Exact text to find." },
      newString: { type: "string", description: "Replacement text." },
      replaceAll: { type: "boolean", description: "Replace every occurrence (default false)." },
    },
    required: ["path", "oldString", "newString"],
  },
};

export async function editFile(
  args: EditFileArgs,
  ctx?: WorkspaceArg,
): Promise<EditFileResult> {
  if (isReadOnly(ctx)) throw new Error("editFile: denied by read-only context");
  const ws = resolveWorkspace(ctx);
  const target = await resolveToolPath(ws, args.path);
  const isPathDenied = getPathDenyPredicate(ctx);
  assertPathAllowed(target, isPathDenied);

  if (args.oldString.length === 0) {
    throw new Error("editFile: oldString must be non-empty");
  }

  const { content, truncated, identity } = await readCapped(
    target,
    MAX_WRITE_BYTES,
    MAX_WRITE_BYTES,
    { noFollow: true, isPathDenied },
  );
  if (truncated) {
    throw new Error(
      `editFile: ${args.path} exceeds the ${MAX_WRITE_BYTES}-byte edit limit`,
    );
  }
  let replacements = 0;
  let updated: string;

  if (args.replaceAll === true) {
    const parts = content.split(args.oldString);
    replacements = parts.length - 1;
    if (replacements === 0) {
      throw new Error(
        `editFile: oldString not found in ${args.path}: ${JSON.stringify(args.oldString)}`,
      );
    }
    updated = parts.join(args.newString);
  } else {
    const first = content.indexOf(args.oldString);
    if (first === -1) {
      throw new Error(
        `editFile: oldString not found in ${args.path}: ${JSON.stringify(args.oldString)}`,
      );
    }
    const second = content.indexOf(args.oldString, first + args.oldString.length);
    if (second !== -1) {
      throw new Error(
        `editFile: oldString matches multiple times in ${args.path}; pass replaceAll=true or provide a longer, unique oldString`,
      );
    }
    updated = content.slice(0, first) + args.newString + content.slice(first + args.oldString.length);
    replacements = 1;
  }

  if (updated === content) {
    throw new Error(
      `editFile: no-op edit for ${args.path} (newString equals oldString or replacement is identical)`,
    );
  }

  await writeAtomic(target, updated, undefined, identity);
  return { path: args.path, replacements };
}

TOOL_REGISTRY.set(editFileSpec.name, editFileSpec);
