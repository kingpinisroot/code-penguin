// PENGUIN: applyPatch tool - applies a Codex-like unified patch atomically.
//
// Format:
//   *** Begin Patch
//   *** Add File: path
//   <content lines>
//   *** End of File
//   *** Update File: path
//   @@
//    context line
//   -removed line
//   +added line
//   *** End of File
//   *** Delete File: path
//   *** End Patch
//
// Hunks use `@@` to start, then lines prefixed with ` ` (context), `-` (remove),
// `+` (add). Leading prefix char is stripped. Unmatched hunks cause a rollback of
// all earlier edits in the patch.

import { promises as fs } from "node:fs";
import { TOOL_REGISTRY, ToolSpec, ToolContext } from "./types.js";
import { resolveSafePath } from "./path.js";

const MAX_PATCH_FILES = 50;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;

type PatchOp = { kind: "add"; path: string; content: string }
  | { kind: "update"; path: string; hunks: Hunk[] }
  | { kind: "delete"; path: string };

type Hunk = { startLine: number | null; lines: Array<{ type: "ctx" | "del" | "add"; text: string }> };

export interface ApplyPatchArgs {
  patch: string;
}

export interface ApplyPatchResult {
  ok: boolean;
  files: string[];
}

function parsePatch(patch: string): PatchOp[] {
  const lines = patch.split("\n");
  const ops: PatchOp[] = [];
  let i = 0;

  const expect = (line: string, what: string) => {
    if (i >= lines.length || lines[i] !== line) {
      throw new Error(`Expected "${line}" (${what}) at line ${i + 1}, got "${lines[i] ?? "<EOF>"}"`);
    }
    i++;
  };

  expect("*** Begin Patch", "patch opener");

  while (i < lines.length) {
    const l = lines[i];
    if (l === "*** End Patch") {
      i++;
      break;
    }
    if (l.startsWith("*** Add File:")) {
      const m = /^\*\*\* Add File: (.+)$/.exec(l);
      if (!m) throw new Error(`Malformed Add File directive at line ${i + 1}`);
      const path = m[1];
      i++;
      const contentLines: string[] = [];
      while (i < lines.length && lines[i] !== "*** End of File") {
        contentLines.push(lines[i]);
        i++;
      }
      if (i >= lines.length) throw new Error(`Missing *** End of File for add ${path}`);
      i++; // consume *** End of File
      ops.push({ kind: "add", path, content: contentLines.join("\n") });
    } else if (l.startsWith("*** Delete File:")) {
      const m = /^\*\*\* Delete File: (.+)$/.exec(l);
      if (!m) throw new Error(`Malformed Delete File directive at line ${i + 1}`);
      const path = m[1];
      i++;
      // Delete has no content and no trailing *** End of File.
      ops.push({ kind: "delete", path });
    } else if (l.startsWith("*** Update File:")) {
      const m = /^\*\*\* Update File: (.+)$/.exec(l);
      if (!m) throw new Error(`Malformed Update File directive at line ${i + 1}`);
      const path = m[1];
      i++;
      const hunks: Hunk[] = [];
      while (i < lines.length && lines[i] !== "*** End of File") {
        const hunk = parseHunk(lines, i);
        i = hunk.next;
        hunks.push(hunk.hunk);
      }
      if (i >= lines.length) throw new Error(`Missing *** End of File for update ${path}`);
      i++; // consume *** End of File
      ops.push({ kind: "update", path, hunks });
    } else {
      throw new Error(`Unknown directive at line ${i + 1}: "${l}"`);
    }
    if (ops.length > MAX_PATCH_FILES) throw new Error(`Too many files in patch (max ${MAX_PATCH_FILES})`);
  }

  return ops;
}

function parseHunk(lines: string[], start: number): { hunk: Hunk; next: number } {
  // Hunk header: `@@` optionally followed by range info.
  const header = lines[start];
  if (!/^@@/.test(header)) {
    throw new Error(`Expected hunk header '@@' at line ${start + 1}, got "${header}"`);
  }
  const hunkLines: Array<{ type: "ctx" | "del" | "add"; text: string }> = [];
  let i = start + 1;
  while (i < lines.length) {
    const l = lines[i];
    if (l === "*** End of File") break;
    if (l.startsWith("*** ")) throw new Error(`Unexpected directive inside hunk at line ${i + 1}: "${l}"`);
    if (l.startsWith("+")) {
      hunkLines.push({ type: "add", text: l.slice(1) });
    } else if (l.startsWith("-")) {
      hunkLines.push({ type: "del", text: l.slice(1) });
    } else if (l.startsWith(" ")) {
      hunkLines.push({ type: "ctx", text: l.slice(1) });
    } else if (l === "") {
      hunkLines.push({ type: "ctx", text: "" });
    } else {
      throw new Error(`Invalid hunk line at line ${i + 1}: "${l}"`);
    }
    i++;
  }
  return { hunk: { startLine: null, lines: hunkLines }, next: i };
}

function applyHunksToText(text: string, hunks: Hunk[]): { result: string; matched: boolean } {
  let result = text;
  let matched = true;
  // Apply hunks in order; each hunk is matched against the current result text.
  for (const hunk of hunks) {
    const { result: r, ok } = applyOneHunk(result, hunk);
    if (!ok) { matched = false; break; }
    result = r;
  }
  return { result, matched };
}

function applyOneHunk(text: string, hunk: Hunk): { result: string; ok: boolean } {
  const lines = text.split("\n");
  // Build a searchable needle from context+del lines; added lines are insertions.
  const ctxDel = hunk.lines.filter(l => l.type === "ctx" || l.type === "del").map(l => l.text);
  const addTexts = hunk.lines.filter(l => l.type === "add").map(l => l.text);

  if (ctxDel.length === 0) {
    // Pure insertion hunk: insert at start (or after previous hunk position handled by order).
    // Insert at line 0.
    return { result: [...addTexts, ...lines].join("\n"), ok: true };
  }

  // Find the position of the ctxDel sequence in lines, allowing del lines to be
  // present and ctx lines to match exactly.
  let pos = -1;
  outer: for (let s = 0; s <= lines.length - ctxDel.length; s++) {
    let li = s;
    let d = 0;
    for (; d < ctxDel.length; d++) {
      const wanted = ctxDel[d];
      const hunkType = hunk.lines[d].type;
      if (hunkType === "del") {
        // del line must match current line at li
        if (lines[li] !== wanted) continue outer;
        li++;
      } else {
        // ctx line must match
        if (lines[li] !== wanted) continue outer;
        li++;
      }
    }
    pos = s;
    break;
  }

  if (pos === -1) return { result: text, ok: false };

  // Reconstruct: walk the hunk, consuming lines from `lines` starting at pos.
  const out: string[] = [];
  let li = pos;
  let di = 0;
  // prefix before hunk
  out.push(...lines.slice(0, pos));
  while (di < hunk.lines.length) {
    const h = hunk.lines[di];
    if (h.type === "ctx") {
      out.push(h.text);
      li++;
      di++;
    } else if (h.type === "del") {
      // skip the removed line (already matched at lines[li])
      li++;
      di++;
    } else { // add
      out.push(h.text);
      di++;
    }
  }
  // append the rest after consumed lines
  out.push(...lines.slice(li));
  return { result: out.join("\n"), ok: true };
}

export async function applyPatch(args: ApplyPatchArgs, context?: ToolContext): Promise<ApplyPatchResult> {
  if (context?.readOnly) {
    throw new Error("applyPatch is not allowed in read-only context");
  }
  const workspace = context?.workspace ?? process.cwd();
  const { patch } = args;
  if (!patch || patch.trim().length === 0) {
    throw new Error("patch is required");
  }
  if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) {
    throw new Error(`Patch too large`);
  }

  let ops: PatchOp[];
  try {
    ops = parsePatch(patch);
  } catch (e) {
    throw new Error(`Invalid patch: ${(e as Error).message}`);
  }

  // Validate every file path within the workspace before applying anything.
  const resolvedOps: Array<PatchOp & { resolved: string }> = [];
  for (const op of ops) {
    const resolved = await resolveSafePath(workspace, op.path, { allowAbsoluteWithinWorkspace: true });
    resolvedOps.push({ ...op, resolved });
  }

  // Back up originals so we can rollback if a later step fails.
  const backups = new Map<string, { existed: boolean; path: string }>();
  const applied: string[] = [];
  const tmpDir = pathJoin(workspace, ".penguin-patch-backups");
  await fs.mkdir(tmpDir, { recursive: true });
  let backupCounter = 0;
  function backupPathFor(resolved: string): string {
    backupCounter++;
    return pathJoin(tmpDir, `bak-${process.pid}-${Date.now()}-${backupCounter}`);
  }

  try {
    for (const op of resolvedOps) {
      if (op.kind === "add") {
        if (await fileExists(op.resolved)) {
          throw new Error(`File already exists (add): ${op.path}`);
        }
        await fs.mkdir(pathDirname(op.resolved), { recursive: true });
        await fs.writeFile(op.resolved, op.content, "utf8");
        applied.push(op.path);
      } else if (op.kind === "delete") {
        if (!(await fileExists(op.resolved))) {
          throw new Error(`File not found (delete): ${op.path}`);
        }
        backups.set(op.resolved, { existed: true, path: backupPathFor(op.resolved) });
        await fs.copyFile(op.resolved, backupPathFor(op.resolved));
        await fs.unlink(op.resolved);
        applied.push(op.path);
      } else { // update
        if (!(await fileExists(op.resolved))) {
          throw new Error(`File not found (update): ${op.path}`);
        }
        const orig = (await fs.readFile(op.resolved)).toString("utf8");
        const bp = backupPathFor(op.resolved);
        backups.set(op.resolved, { existed: true, path: bp });
        await fs.copyFile(op.resolved, bp);
        const { result, matched } = applyHunksToText(orig, op.hunks);
        if (!matched) {
          throw new Error(`Unmatched hunk in update: ${op.path}`);
        }
        await fs.writeFile(op.resolved, result, "utf8");
        applied.push(op.path);
      }
    }
    return { ok: true, files: applied };
  } catch (e) {
    // Rollback everything applied so far, in reverse order.
    for (const p of applied.slice().reverse()) {
      try {
        const op = resolvedOps.find(o => o.path === p);
        if (!op) continue;
        if (op.kind === "add") {
          await fs.unlink(op.resolved).catch(() => {});
        } else if (op.kind === "delete") {
          const b = backups.get(op.resolved);
          if (b?.existed) {
            await fs.copyFile(b.path, op.resolved).catch(() => {});
            await fs.unlink(b.path).catch(() => {});
          }
        } else { // update
          const b = backups.get(op.resolved);
          if (b?.existed) {
            await fs.copyFile(b.path, op.resolved).catch(() => {});
            await fs.unlink(b.path).catch(() => {});
          }
        }
      } catch {
        // best effort rollback
      }
    }
    throw e;
  } finally {
    try {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    } catch {
      // ignore
    }
  }
}

function fileExists(p: string): Promise<boolean> {
  return fs.access(p, fs.constants.F_OK).then(() => true, () => false);
}

function pathDirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? "." : p.slice(0, i);
}

function pathJoin(a: string, b: string): string {
  return a + "/" + b;
}

function baseName(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}

TOOL_REGISTRY.set("applyPatch", {
  name: "applyPatch",
  description: "Apply a Codex-like patch (add/update/delete files) atomically with rollback. Hunks use @@ with space/-/+ lines. Unmatched hunks roll back earlier edits.",
  inputSchema: {
    type: "object",
    properties: {
      patch: { type: "string", description: "Patch text in the Codex-like custom format" },
    },
    required: ["patch"],
  },
} as ToolSpec);
