// PENGUIN: shared path-safety helpers for file tools.
// Every file tool resolves paths against the workspace and rejects escapes
// (including symlink escapes). Writes never follow symlinks.

import * as path from "node:path";
import { promises as fs } from "node:fs";
import type { Stats } from "node:fs";

export interface SafePathOptions {
  allowAbsoluteWithinWorkspace?: boolean; // default false
  requireFile?: boolean;                 // default false
}

function normalizeWorkspace(workspace: string): string {
  return path.resolve(workspace);
}

// Resolve args.path against workspace. Rejects anything outside the workspace
// and any symlink escapes. Returns the absolute real path.
export async function resolveSafePath(
  workspace: string,
  filePath: string,
  options: SafePathOptions = {},
): Promise<string> {
  const ws = normalizeWorkspace(workspace);
  const allowAbs = options.allowAbsoluteWithinWorkspace ?? false;

  let resolved: string;
  if (path.isAbsolute(filePath)) {
    if (!allowAbs) {
      throw new Error(`Absolute paths are not allowed: ${filePath}`);
    }
    resolved = path.resolve(filePath);
  } else {
    resolved = path.resolve(ws, filePath);
  }

  // Must be within the workspace (lexical check on the resolved path).
  const within = resolved === ws || resolved.startsWith(ws + path.sep);
  if (!within) {
    throw new Error(`Path outside workspace: ${filePath}`);
  }

  // Reject any symlink component anywhere in the chain (intermediate or final):
  // an ancestor symlink could resolve outside the workspace, and a final
  // symlink could alias a protected file. Never follow symlinks here.
  let cur = ws;
  const rel = path.relative(ws, resolved);
  for (const part of rel === "" ? [] : rel.split(path.sep)) {
    cur = path.join(cur, part);
    let stat: Stats;
    try {
      stat = await fs.lstat(cur);
    } catch {
      // Missing component (e.g. a not-yet-created file): nothing to follow.
      continue;
    }
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(cur).catch(() => "?");
      throw new Error(`Symlink component rejected: ${filePath} (${cur} -> ${target})`);
    }
  }

  return validatedWithin(resolved, ws);
}

function validatedWithin(resolved: string, ws: string): string {
  const within = resolved === ws || resolved.startsWith(ws + path.sep);
  if (!within) {
    throw new Error(`Path outside workspace: ${resolved}`);
  }
  return resolved;
}

// Ensure the parent directory of a file path exists and is within workspace.
export async function ensureParentWithinWorkspace(
  workspace: string,
  filePath: string,
): Promise<string> {
  const resolved = await resolveSafePath(workspace, filePath);
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true });
  return resolved;
}

// Reject any symlink in the ancestor chain of `filePath` (for writes: never
// follow symlinks). Returns the real path of the parent directory.
export async function resolveWriteParent(workspace: string, filePath: string): Promise<string> {
  const ws = normalizeWorkspace(workspace);
  let resolved = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(ws, filePath);
  // Walk up from the file to the workspace root, rejecting symlinks in the
  // chain (except the final file itself may be new).
  let cur: string = resolved;
  while (true) {
    const within = cur === ws || cur.startsWith(ws + path.sep);
    if (!within) {
      throw new Error(`Path outside workspace: ${filePath}`);
    }
    if (cur === ws) break;
    try {
      const st = await fs.lstat(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink in path rejected: ${cur}`);
      }
    } catch {
      // Not existing yet is fine; parent must exist.
    }
    cur = path.dirname(cur);
    if (cur.length <= ws.length) break;
  }
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true });
  return resolved;
}
