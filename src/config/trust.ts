import { randomUUID } from "node:crypto";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { homedir, tmpdir } from "node:os";
import { ConfigError } from "./validate.js";
import { isInside } from "../util/pathContainment.js";

/* ------------------------------------------------------------------ */
/* project trust                                                      */
/* ------------------------------------------------------------------ */

/** Owner-only file in PENGUIN_HOME that lists the folders the user trusts. */
export const TRUSTED_PROJECTS_FILE_NAME = "trusted-projects.json";

export const TRUST_LIMITS = Object.freeze({
  /** Most folders the trust list keeps. */
  folders: 256,
  /** Longest accepted folder path. */
  pathLength: 4096,
});

export interface TrustedFolder {
  /** Canonical (real) absolute folder path. */
  path: string;
  /** ISO time of the trust decision. */
  trustedAt: string;
}

/**
 * Where a workspace's trust comes from: `environment` (PENGUIN_TRUST_PROJECT or
 * the launcher's `--trust-project`, which applies to every workspace and cannot
 * be revoked from the app), `folder` (the workspace itself is on the trust list)
 * or `parent` (a trusted folder contains it).
 */
export type ProjectTrustSource = "environment" | "folder" | "parent";

export interface ProjectTrustState {
  workspace: string;
  trusted: boolean;
  source: ProjectTrustSource | null;
  /** The trusted folder that grants trust (`folder`/`parent` only). */
  folder: string | null;
  /** When that folder was trusted (ISO time, `folder`/`parent` only). */
  trustedAt: string | null;
  /** True when trust is forced for every workspace by the environment or launcher. */
  environment: boolean;
  /** False when trust comes from the environment: revoking a folder changes nothing. */
  canRevoke: boolean;
}

/** PENGUIN_TRUST_PROJECT=1|true|yes trusts every project, as before. */
export function trustFromEnvironment(env: Record<string, string | undefined> = process.env): boolean {
  return /^(?:1|true|yes)$/i.test(env.PENGUIN_TRUST_PROJECT ?? "");
}

function trustedProjectsFile(penguinHome: string): string {
  return path.join(penguinHome, TRUSTED_PROJECTS_FILE_NAME);
}

function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]+/).includes("..");
}

/**
 * Validate a folder for the trust list. Paths must be absolute, without `..`
 * segments or NUL bytes. With `mustExist`, the folder is resolved to its real
 * path and must be a directory other than the file system root or the home
 * folder. Without it (revocation), the lexical path is returned.
 */
export async function normalizeTrustFolder(input: unknown, mustExist = true): Promise<string> {
  if (typeof input !== "string" || !input || input.length > TRUST_LIMITS.pathLength || input.includes("\0")) {
    throw new ConfigError("Choose a folder path.", "trust");
  }
  if (!path.isAbsolute(input)) throw new ConfigError("Folder paths must be absolute.", "trust");
  if (hasParentSegment(input)) throw new ConfigError("Folder paths must not contain '..' segments.", "trust");
  const lexical = path.resolve(input);
  if (!mustExist) return lexical;
  let real: string;
  try { real = await fsPromises.realpath(lexical); }
  catch { throw new ConfigError("The folder does not exist.", "trust"); }
  const info = await fsPromises.stat(real);
  if (!info.isDirectory()) throw new ConfigError("Choose a folder, not a file.", "trust");
  if (await isUnsafeTrustFolder(real)) {
    throw new ConfigError("Trust a project folder, not the file system root, your home folder, a folder that contains it, or the temporary folder.", "trust");
  }
  return real;
}

/** Real and lexical spellings of a folder, so symlinked homes and temp folders match either way. */
async function folderSpellings(folder: string): Promise<string[]> {
  const lexical = path.resolve(folder);
  const real = await fsPromises.realpath(lexical).catch(() => lexical);
  return [...new Set([lexical, real])];
}

/**
 * Shared temporary folders, whatever TMPDIR / TEMP say: `tmpdir()` follows the
 * environment, so the system ones are listed as well.
 */
function systemTempFolders(): string[] {
  const folders = [tmpdir()];
  if (process.platform === "win32") {
    for (const base of [process.env.SystemRoot, process.env.windir, process.env.LOCALAPPDATA]) {
      if (base && path.isAbsolute(base)) folders.push(path.join(base, "Temp"));
    }
    for (const value of [process.env.TEMP, process.env.TMP]) if (value && path.isAbsolute(value)) folders.push(value);
  } else {
    folders.push("/tmp", "/var/tmp", "/dev/shm", "/private/tmp", "/private/var/tmp");
  }
  return folders;
}

/**
 * A folder too broad to trust: the file system root, the user's home folder or
 * any folder that contains it, and a shared temporary folder itself (the OS
 * temporary folder, `/tmp`, `/var/tmp`, `/dev/shm`).
 */
async function isUnsafeTrustFolder(folder: string): Promise<boolean> {
  const candidate = path.resolve(folder);
  if (candidate === path.parse(candidate).root) return true;
  const homes = await folderSpellings(homedir());
  if (process.env.HOME && path.isAbsolute(process.env.HOME)) homes.push(...await folderSpellings(process.env.HOME));
  if (homes.some((home) => isInside(candidate, home))) return true;
  const temps = (await Promise.all(systemTempFolders().map((folder) => folderSpellings(folder)))).flat();
  return temps.includes(candidate);
}

function parseTrustedFolders(raw: string): TrustedFolder[] {
  const parsed = JSON.parse(raw) as { folders?: unknown };
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.folders)) return [];
  const seen = new Set<string>();
  const folders: TrustedFolder[] = [];
  for (const item of parsed.folders.slice(0, TRUST_LIMITS.folders)) {
    const entry = item as Partial<TrustedFolder> | null;
    if (!entry || typeof entry.path !== "string" || !path.isAbsolute(entry.path) || hasParentSegment(entry.path) ||
        entry.path.length > TRUST_LIMITS.pathLength || entry.path.includes("\0") || seen.has(entry.path)) continue;
    seen.add(entry.path);
    folders.push({ path: entry.path, trustedAt: typeof entry.trustedAt === "string" ? entry.trustedAt : "" });
  }
  return folders;
}

/**
 * The persistent trust list. A missing or unreadable file trusts nothing, so
 * damage to it can only remove trust, never grant it.
 */
export async function readTrustedProjects(penguinHome: string): Promise<TrustedFolder[]> {
  const raw = await fsPromises.readFile(trustedProjectsFile(penguinHome), "utf8").catch(() => undefined);
  if (raw === undefined) return [];
  try { return parseTrustedFolders(raw); }
  catch { return []; }
}

/**
 * Whether a workspace is trusted. `forced` (the launcher's trust option) and the
 * environment variable trust every workspace; otherwise the workspace's real
 * path must be a trusted folder or lie inside one.
 */
export async function projectTrust(penguinHome: string, workspace: string,
  options: { forced?: boolean; env?: Record<string, string | undefined> } = {}): Promise<ProjectTrustState> {
  const environment = Boolean(options.forced) || trustFromEnvironment(options.env);
  const real = await fsPromises.realpath(workspace).catch(() => path.resolve(workspace));
  // Entries written before the broad-folder checks (root, home, its parents, temp) grant nothing.
  const listed = await readTrustedProjects(penguinHome);
  const unsafe = await Promise.all(listed.map((item) => isUnsafeTrustFolder(item.path)));
  const folders = listed.filter((_, index) => !unsafe[index]);
  const exact = folders.find((item) => item.path === real);
  const parent = exact ? undefined : folders.filter((item) => isInside(item.path, real))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const match = exact ?? parent;
  return {
    workspace: real, trusted: environment || Boolean(match),
    source: environment ? "environment" : exact ? "folder" : parent ? "parent" : null,
    folder: match?.path ?? null, trustedAt: match?.trustedAt ?? null, environment, canRevoke: !environment && Boolean(match),
  };
}

let trustWrites: Promise<unknown> = Promise.resolve();

/**
 * Add (`trusted: true`) or remove a folder from the trust list. Granting
 * requires an existing folder (see normalizeTrustFolder). A folder that is
 * trusted already, by itself or through a parent, keeps the time of that
 * decision: files changed since then still need a review. Revoking removes the
 * folder by its real path when it still exists, else by its lexical path.
 * Writes are serialized in this process and replace the file atomically with
 * owner-only permissions. Returns the new list.
 */
export async function setProjectTrust(penguinHome: string, folder: unknown, trusted: boolean,
  now: () => Date = () => new Date()): Promise<TrustedFolder[]> {
  const target = trusted ? await normalizeTrustFolder(folder, true)
    : await normalizeTrustFolder(folder, true).catch(() => normalizeTrustFolder(folder, false));
  const write = trustWrites.then(async () => {
    const current = await readTrustedProjects(penguinHome);
    const lexical = await normalizeTrustFolder(folder, false);
    let next = current.filter((item) => item.path !== target && item.path !== lexical);
    if (trusted) {
      if (next.length >= TRUST_LIMITS.folders) throw new ConfigError(`Trust at most ${TRUST_LIMITS.folders} folders.`, "trust");
      const { trustedAt } = await projectTrust(penguinHome, target, { env: {} });
      next = [...next, { path: target, trustedAt: trustedAt ?? now().toISOString() }];
    }
    if (next.length === current.length && !trusted) return current;
    await fsPromises.mkdir(penguinHome, { recursive: true, mode: 0o700 });
    const file = trustedProjectsFile(penguinHome);
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await fsPromises.writeFile(tmp, JSON.stringify({ version: 1, folders: next }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await fsPromises.chmod(tmp, 0o600);
    await fsPromises.rename(tmp, file);
    return next;
  });
  trustWrites = write.catch(() => undefined);
  return write;
}
