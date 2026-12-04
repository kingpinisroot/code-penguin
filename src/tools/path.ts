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

  // Reject symlink escapes: lstat the target; if it's a symlink, readlink and
  // validate the link target resolves inside the workspace too.
  let stat: Stats;
  try {
    stat = await fs.lstat(resolved);
  } catch {
    // If it doesn't exist yet, the parent directory chain must be safe.
    return validatedWithin(resolved, ws);
  }

  if (stat.isSymbolicLink()) {
    const target = await fs.readlink(resolved);
    const linkResolved = path.resolve(path.dirname(resolved), target);
    const linkWithin = linkResolved === ws || linkResolved.startsWith(ws + path.sep);
    if (!linkWithin) {
      throw new Error(`Symlink escape rejected: ${filePath} -> ${target}`);
    }
    // Follow the symlink for the real path used by readers.
    const real = await fs.realpath(resolved);
    const realWithin = real === ws || real.startsWith(ws + path.sep);
    if (!realWithin) {
      throw new Error(`Symlink target outside workspace: ${filePath}`);
    }
    return real;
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
