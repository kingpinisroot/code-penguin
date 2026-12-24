// PENGUIN: Files attached from outside the workspace, for turns of an external runtime. Its permission checks and its
// sandbox all end at the workspace, so the file comes to the agent instead: the turn gets a copy in a hidden folder of the
// workspace that Git ignores. The chat keeps the original path. deleteSession removes the copies with the chat.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { SourceReference } from "../sources.js";
import { ensureParentDir, resolveAllowedToolPath, resolveToolPath, withParent } from "../tools/fsutil.js";
import { descriptorPath } from "../util/fsx.js";
import { isInside } from "../util/pathContainment.js";

/** Copies in a workspace, as `<sessionId>/<version>/<file name>`. */
export const ATTACHMENT_COPIES_DIR = ".penguin/attachments";
const MAX_COPY_BYTES = 1024 ** 3;

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** The folder of one chat, relative to the workspace. */
function chatFolder(sessionId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/i.test(sessionId)) throw new Error("Invalid session id.");
  return path.join(ATTACHMENT_COPIES_DIR, sessionId);
}

/** Why `runtime` cannot use this attachment, for the user, or undefined. A file that is gone is no problem: the turn leaves it out. */
export async function attachmentProblem(source: SourceReference, options: {
  workspace: string; runtime: string; isDenied(file: string): boolean;
}): Promise<string | undefined> {
  const refused = `“${source.name}” is protected or a link and cannot be attached.`;
  if (isInside(await fs.realpath(options.workspace), source.path)) {
    return resolveAllowedToolPath(options.workspace, source.path, options.isDenied).then(() => undefined, () => refused);
  }
  if (options.isDenied(source.path)) return refused;
  if (source.kind === "folder") {
    return `“${source.name}” is a folder outside this project, and ${options.runtime} can only use folders inside it. Attach single files or a ZIP file instead.`;
  }
  // The home folder as a project: its .penguin is Code Penguin's own folder.
  if (options.isDenied(path.join(options.workspace, ATTACHMENT_COPIES_DIR))) {
    return `“${source.name}” is outside this project, and the project's .penguin folder is protected. Move the file into the project folder to use it here.`;
  }
  const info = await fs.lstat(source.path).catch(() => undefined);
  if (info && info.size > MAX_COPY_BYTES) return `“${source.name}” is larger than 1 GB. Move it into the project folder to use it here.`;
}

/** The attachments as the agent can open them: files from outside the workspace become copies, files that are gone are left out. */
export async function copyOutsideAttachments(options: {
  workspace: string; sessionId: string; attachments: SourceReference[]; signal?: AbortSignal;
}): Promise<SourceReference[]> {
  const workspace = await fs.realpath(options.workspace);
  const result: SourceReference[] = [];
  for (const source of options.attachments) {
    if (isInside(workspace, source.path)) {
      result.push(source);
      continue;
    }
    try {
      const copy = await copyFile(workspace, options.sessionId, source.path, options.signal);
      if (copy) result.push({ ...source, path: copy });
    } catch (error) {
      options.signal?.throwIfAborted();
      throw new Error(`Could not copy “${source.name}” into the project: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

async function copyFile(workspace: string, sessionId: string, file: string, signal?: AbortSignal): Promise<string | undefined> {
  const source = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
    if (code(error) === "ENOENT") return undefined;
    throw error;
  });
  if (!source) return undefined;
  try {
    const info = await source.stat();
    if ((await descriptorPath(source.fd) ?? await fs.realpath(file)) !== file || !info.isFile()) throw new Error("The file moved.");
    // Checked before the run too, but a protected file can be linked to this name in between.
    if (info.nlink !== 1) throw new Error("The file is a link.");
    if (info.size > MAX_COPY_BYTES) throw new Error("The file is larger than 1 GB.");
    // One folder per version of the file: later turns find their copy again, with the agent's changes, until the original changes.
    const version = createHash("sha256").update(`${file}\0${info.size}\0${info.mtimeMs}`).digest("hex").slice(0, 12);
    const target = await resolveToolPath(workspace, path.join(chatFolder(sessionId), version, path.basename(file)));
    if (await fs.lstat(target).then((existing) => existing.isFile(), () => false)) return target;
    const ignore = await resolveToolPath(workspace, path.join(ATTACHMENT_COPIES_DIR, ".gitignore"));
    await ensureParentDir(ignore);
    await withParent(ignore, (entry) => fs.writeFile(entry, "*\n", { flag: "wx" })).catch((error) => {
      if (code(error) !== "EEXIST") throw error;
    });
    await ensureParentDir(target);
    await withParent(target, async (entry) => {
      const partial = path.join(path.dirname(entry), `.${randomUUID()}.partial`);
      try {
        const output = await fs.open(partial, "wx", 0o600);
        // Never more than the checked size, also when the file is still growing.
        await pipeline(source.createReadStream({ autoClose: false, end: Math.max(0, info.size - 1) }), output.createWriteStream(), { signal });
        await fs.rename(partial, entry);
      } catch (error) {
        await fs.rm(partial, { force: true });
        throw error;
      }
    });
    return target;
  } finally { await source.close(); }
}

/** Delete the copies of one chat in a workspace. */
export async function removeAttachmentCopies(workspace: string, sessionId: string): Promise<void> {
  const folder = await resolveToolPath(workspace, chatFolder(sessionId));
  await withParent(folder, (entry) => fs.rm(entry, { recursive: true, force: true })).catch((error) => {
    if (code(error) !== "ENOENT") throw error;
  });
}
