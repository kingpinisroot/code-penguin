import path from "node:path";
import fsp from "node:fs/promises";
import type { ToolSpec } from "./types.js";
import { TOOL_REGISTRY } from "./types.js";
import {
  resolveAllowedToolPath,
  getPathDenyPredicate,
  readCapped,
  writeAtomic,
  ensureParentDir,
  MAX_WRITE_BYTES,
  type WorkspaceArg,
  type PathDenyPredicate,
  resolveWorkspace,
  isReadOnly,
} from "./fsutil.js";

async function readForPatch(target: string, label: string, isPathDenied?: PathDenyPredicate): Promise<PatchSnapshot> {
  const { content, truncated, mode } = await readCapped(
    target,
    MAX_WRITE_BYTES,
    MAX_WRITE_BYTES,
    { noFollow: true, isPathDenied },
  );
  if (truncated) {
    throw new Error(
      `applyPatch: ${label} exceeds the ${MAX_WRITE_BYTES}-byte edit limit`,
    );
  }
  return { content, mode };
}

export interface ApplyPatchArgs {
  patch: string;
}

export interface ApplyPatchResult {
  added: string[];
  updated: string[];
  deleted: string[];
}

export const applyPatchSpec: ToolSpec = {
  name: "applyPatch",
  description:
    "Apply a Codex-style patch (*** Begin Patch ... *** End Patch) to workspace files. On a validation or write error, earlier changes are rolled back; this is not crash-atomic across multiple files.",
  inputSchema: {
    type: "object",
    properties: {
      patch: { type: "string", description: "The full patch text." },
    },
    required: ["patch"],
  },
};

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ADD = "*** Add File: ";
const UPDATE = "*** Update File: ";
const DELETE = "*** Delete File: ";
const MOVE = "*** Move to: ";
const HUNK = "@@ ";
const EOF_MARKER = "*** End of File";

type Hunk = {
  header: string;
  lines: Array<{ type: "ctx" | "del" | "add"; text: string }>;
};

type PatchOp =
  | { kind: "add"; path: string; content: string[] }
  | { kind: "delete"; path: string }
  | {
      kind: "update";
      path: string;
      moveTo?: string;
      hunks: Hunk[];
    };

interface ParsedPatch {
  ops: PatchOp[];
}

interface PatchSnapshot {
  content: string;
  mode: number;
}

interface RawChange {
  op: PatchOp;
  before: PatchSnapshot | null; // null => file did not exist
  after: string | null; // null => file should not exist after
  finalPath: string; // resolved path after move (or original)
}

function isOpHeader(line: string): boolean {
  return (
    line === BEGIN ||
    line === END ||
    line.startsWith(ADD) ||
    line.startsWith(UPDATE) ||
    line.startsWith(DELETE) ||
    line.startsWith(MOVE) ||
    line.startsWith(HUNK) ||
    line === EOF_MARKER
  );
}

function parsePatch(patch: string): ParsedPatch {
  const lines = patch.split("\n");
  let i = 0;
  if (lines[0] !== BEGIN) {
    throw new Error("applyPatch: patch must start with '*** Begin Patch'");
  }
  i = 1;
  const ops: PatchOp[] = [];

  while (i < lines.length) {
    const line = lines[i];
    if (line === END) break;
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    // Codex's optional end-of-file anchor is a marker, not an operation.
    // Hunk application works on arrays, so the anchor does not alter matching.
    if (line === EOF_MARKER) {
      i += 1;
      continue;
    }
    if (line.startsWith(ADD)) {
      const p = line.slice(ADD.length).trim();
      if (!p) throw new Error("applyPatch: Add File requires a path");
      i += 1;
      const content: string[] = [];
      while (i < lines.length && lines[i] !== END && !isOpHeader(lines[i])) {
        content.push(lines[i].replace(/^\+/, ""));
        i += 1;
      }
      ops.push({ kind: "add", path: p, content });
      continue;
    }
    if (line.startsWith(DELETE)) {
      const p = line.slice(DELETE.length).trim();
      if (!p) throw new Error("applyPatch: Delete File requires a path");
      ops.push({ kind: "delete", path: p });
      i += 1;
      continue;
    }
    if (line.startsWith(UPDATE)) {
      const p = line.slice(UPDATE.length).trim();
      if (!p) throw new Error("applyPatch: Update File requires a path");
      i += 1;
      let moveTo: string | undefined;
      if (i < lines.length && lines[i].startsWith(MOVE)) {
        moveTo = lines[i].slice(MOVE.length).trim();
        if (!moveTo) throw new Error("applyPatch: Move to requires a path");
        i += 1;
      }
      const hunks: Hunk[] = [];
      while (i < lines.length && lines[i].startsWith(HUNK)) {
        const header = lines[i];
        i += 1;
        const hunkLines: Array<{ type: "ctx" | "del" | "add"; text: string }> = [];
        while (
          i < lines.length &&
          lines[i] !== END &&
          lines[i] !== EOF_MARKER &&
          !lines[i].startsWith(HUNK) &&
          !isOpHeader(lines[i])
        ) {
          const raw = lines[i];
          if (raw.startsWith("+")) hunkLines.push({ type: "add", text: raw.slice(1) });
          else if (raw.startsWith("-")) hunkLines.push({ type: "del", text: raw.slice(1) });
          else if (raw.startsWith(" ")) hunkLines.push({ type: "ctx", text: raw.slice(1) });
          else if (raw === "") hunkLines.push({ type: "ctx", text: "" });
          else throw new Error(`applyPatch: invalid hunk line: ${JSON.stringify(raw)}`);
          i += 1;
        }
        if (hunkLines.length === 0) {
          throw new Error(`applyPatch: empty hunk in ${p}`);
        }
        hunks.push({ header, lines: hunkLines });
      }
      if (hunks.length === 0) {
        throw new Error(`applyPatch: Update File '${p}' has no hunks`);
      }
      ops.push({ kind: "update", path: p, moveTo, hunks });
      continue;
    }
    throw new Error(`applyPatch: unrecognized line in patch: ${JSON.stringify(line)}`);
  }

  if (ops.length === 0) {
    throw new Error("applyPatch: patch contains no file operations");
  }
  return { ops };
}

/** Apply hunks sequentially to the given text. Throws on any mismatch. */
function applyHunks(original: string, hunks: Hunk[], filePath: string): string {
  const lines = original.split("\n");
  const out: string[] = [];
  let consumed = 0; // lines of `lines` consumed so far
  let cursor = 0;

  for (const hunk of hunks) {
    // Advance through untouched context lines until we find the first removal/add.
    // Build the hunk's context+removal sequence to match against the file.
    const before: string[] = [];
    const after: string[] = [];
    let sawChange = false;
    for (const l of hunk.lines) {
      if (l.type === "ctx") {
        before.push(l.text);
        after.push(l.text);
      } else if (l.type === "del") {
        before.push(l.text);
        sawChange = true;
      } else {
        after.push(l.text);
        sawChange = true;
      }
    }

    if (!sawChange) {
      // Pure-context hunk: anchor must still match.
    }

    // Try to match `before` starting at cursor.
    let matchAt = -1;
    for (let start = cursor; start <= lines.length; start++) {
      let ok = true;
      for (let k = 0; k < before.length; k++) {
        if (lines[start + k] !== before[k]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matchAt = start;
        break;
      }
    }
    if (matchAt === -1) {
      throw new Error(
        `applyPatch: Unmatched hunk ${JSON.stringify(hunk.header)} in ${filePath}: patch does not match (context/removal lines not found)`,
      );
    }
    // Copy untouched lines up to the match.
    for (let k = consumed; k < matchAt; k++) out.push(lines[k]);
    // Emit the "after" side.
    out.push(...after);
    consumed = matchAt + before.length;
    cursor = consumed;
  }
  for (let k = consumed; k < lines.length; k++) out.push(lines[k]);
  return out.join("\n");
}

export async function applyPatch(
  args: ApplyPatchArgs,
  ctx?: WorkspaceArg,
): Promise<ApplyPatchResult> {
  if (isReadOnly(ctx)) throw new Error("applyPatch: denied by read-only context");
  const ws = resolveWorkspace(ctx);
  const isPathDenied = getPathDenyPredicate(ctx);
  // Every source and destination (including '*** Move to:') is checked before
  // any write happens, so a denied target refuses the whole patch.
  const resolve = (input: string) => resolveAllowedToolPath(ws, input, isPathDenied);
  const patch = args.patch;
  if (typeof patch !== "string" || patch.trim().length === 0) {
    throw new Error("applyPatch: patch must be a non-empty string");
  }
  const parsed = parsePatch(patch);

  // Resolve every path first and detect conflicts between operations.
  const resolvedPaths = new Map<string, string>();
  for (const op of parsed.ops) {
    const target = op.kind === "update" && op.moveTo ? op.moveTo : op.path;
    const abs = await resolve(target);
    const source = await resolve(op.path);
    if (resolvedPaths.has(abs) || resolvedPaths.has(source)) {
      throw new Error(`applyPatch: duplicate operation for path '${target}'`);
    }
    resolvedPaths.set(abs, abs);
    resolvedPaths.set(source, source);
  }

  // Read current state of every touched path into memory before writing.
  const rawChanges: RawChange[] = [];
  const deletedTargets = new Set<string>();
  for (const op of parsed.ops) {
    if (op.kind === "add") {
      let exists: boolean;
      try {
        await fsp.access(await resolve(op.path));
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) {
        throw new Error(`applyPatch: Add File failed for ${op.path}: file already exists`);
      }
      const target = await resolve(op.path);
      rawChanges.push({
        op,
        before: null,
        after: op.content.join("\n") + (op.content.length > 0 ? "\n" : ""),
        finalPath: target,
      });
    } else if (op.kind === "delete") {
      const target = await resolve(op.path);
      let before: PatchSnapshot;
      try {
        before = await readForPatch(target, op.path, isPathDenied);
      } catch {
        throw new Error(`applyPatch: Delete File failed for ${op.path}: file not found`);
      }
      deletedTargets.add(target);
      rawChanges.push({ op, before, after: null, finalPath: target });
    } else {
      const source = await resolve(op.path);
      let before: PatchSnapshot;
      try {
        before = await readForPatch(source, op.path, isPathDenied);
      } catch {
        throw new Error(`applyPatch: Update File failed for ${op.path}: file not found`);
      }
      const after = applyHunks(before.content, op.hunks, op.path);
      const finalPath = op.moveTo ? await resolve(op.moveTo) : source;
      rawChanges.push({ op, before, after, finalPath });
    }
  }

  // Detect add-vs-delete/update collisions on the same path.
  for (const c of rawChanges) {
    if (c.op.kind === "add" && deletedTargets.has(c.finalPath)) {
      throw new Error(
        `applyPatch: conflicting operations target the same path '${c.op.path}'`,
      );
    }
  }

  // Apply changes, recording what we touched so we can restore on failure.
  const touched = new Map<string, PatchSnapshot | null>();
  const added: string[] = [];
  const updated: string[] = [];
  const deleted: string[] = [];

  const rollback = async (): Promise<Error[]> => {
    const failures: Error[] = [];
    for (const [absPath, snap] of touched.entries()) {
      try {
        if (snap === null) {
          await fsp.unlink(absPath).catch((err) => {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          });
        } else {
          await ensureParentDir(absPath);
          await writeAtomic(absPath, snap.content, snap.mode);
        }
      } catch (rollbackError) {
        failures.push(
          new Error(
            `failed to restore ${absPath}: ${
              rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
            }`,
          ),
        );
      }
    }
    return failures;
  };

  try {
    for (const c of rawChanges) {
      const source = await resolve(c.op.path);

      if (!touched.has(source)) {
        touched.set(source, c.before);
      }
      if (c.finalPath !== source && !touched.has(c.finalPath)) {
        let existed: PatchSnapshot | null = null;
        try {
          existed = await readForPatch(c.finalPath, c.op.path, isPathDenied);
        } catch {
          existed = null;
        }
        touched.set(c.finalPath, existed);
      }

      if (c.after === null) {
        await fsp.unlink(source);
        deleted.push(c.op.path);
      } else {
        await ensureParentDir(c.finalPath);
        await writeAtomic(c.finalPath, c.after, c.before?.mode);
        if (c.finalPath !== source) {
          await fsp.unlink(source);
        }
        if (c.op.kind === "add") added.push(c.op.path);
        else if (c.op.kind === "update") updated.push(c.op.moveTo ?? c.op.path);
        else if (c.op.kind === "delete") deleted.push(c.op.path);
      }
    }
  } catch (err) {
    const rollbackErrors = await rollback();
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [err, ...rollbackErrors],
        `applyPatch failed and ${rollbackErrors.length} file(s) could not be restored`,
      );
    }
    throw err;
  }

  return { added, updated, deleted };
}

TOOL_REGISTRY.set(applyPatchSpec.name, applyPatchSpec);
