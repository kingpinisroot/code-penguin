// Global skill activation: one enabled/disabled choice per skill ID for the
// user profile, shared by every workspace and runtime. Project-scoped skills
// (discovered inside a repository) keep their per-workspace choice instead.
// Contract: src/desktop/SKILLS_CONTRACT.md.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "../util/fileLock.js";

export const SKILL_ACTIVATION_VERSION = 1;
/** Skill IDs follow the catalog rule shared by configured and discovered skills. */
export const SKILL_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_ENTRIES = 2000;

export interface SkillActivationEntry {
  enabled: boolean;
  /**
   * Definition revision the user enabled. Runtimes that inject skills into a
   * vendor agent (Codex) require it to match the current definition.
   */
  revision?: string;
  updatedAt: string;
}

export interface SkillActivation {
  version: typeof SKILL_ACTIVATION_VERSION;
  /** Set once legacy per-workspace choices were folded in. */
  migrated?: boolean;
  /** Keyed by capability ID, `skill:<id>`. */
  skills: Record<string, SkillActivationEntry>;
}

const file = (home: string) => path.join(home, "skills", "activation.json");

function valid(value: unknown): value is SkillActivation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  if (data.version !== SKILL_ACTIVATION_VERSION || !data.skills || typeof data.skills !== "object" || Array.isArray(data.skills)) return false;
  return Object.entries(data.skills as Record<string, unknown>).every(([key, entry]) => {
    const item = entry as Record<string, unknown> | null;
    return key.startsWith("skill:") && SKILL_ID.test(key.slice(6)) && Boolean(item) && typeof item === "object" &&
      typeof item!.enabled === "boolean" && typeof item!.updatedAt === "string" &&
      (item!.revision === undefined || (typeof item!.revision === "string" && item!.revision.length <= 128));
  });
}

export async function readSkillActivation(home: string): Promise<SkillActivation> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file(home), "utf8"));
    if (!valid(parsed)) throw new Error("Invalid skill activation settings.");
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: SKILL_ACTIVATION_VERSION, skills: {} };
    throw error;
  }
}

async function update<T>(home: string, change: (data: SkillActivation) => T): Promise<T> {
  const target = file(home);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  return withFileLock(target + ".lock", async () => {
    const data = await readSkillActivation(home);
    const result = change(data);
    if (Object.keys(data.skills).length > MAX_ENTRIES) throw new Error("Too many saved skill choices.");
    const temp = `${target}.${randomUUID()}`;
    await writeFile(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    try { await rename(temp, target); }
    finally { await rm(temp, { force: true }); }
    return result;
  });
}

export function setSkillActivation(home: string, id: string, enabled: boolean, revision?: string) {
  if (!SKILL_ID.test(id)) throw new Error("Invalid skill ID.");
  return update(home, (data) => {
    data.skills[`skill:${id}`] = { enabled, ...(enabled && revision ? { revision } : {}), updatedAt: new Date().toISOString() };
    return data.skills[`skill:${id}`];
  });
}

export function clearSkillActivation(home: string, id: string) {
  if (!SKILL_ID.test(id)) throw new Error("Invalid skill ID.");
  return update(home, (data) => { delete data.skills[`skill:${id}`]; });
}

/**
 * Fold legacy choices into the global store once:
 * - per-workspace runtime choices (`<home>/capabilities/*.json`): a skill
 *   disabled in any workspace stays disabled, because loading fewer
 *   instructions is the safe direction; a Codex opt-in revision is kept when
 *   no workspace disabled the skill;
 * - `disabled`: IDs the desktop profile had turned off or removed.
 * Existing global entries are never overwritten. Idempotent.
 */
export async function migrateSkillActivation(home: string, disabled: readonly string[] = []) {
  const current = await readSkillActivation(home);
  if (current.migrated && !disabled.some((id) => !current.skills[`skill:${id}`])) return { changed: false, disabled: [] as string[] };
  const legacy = new Map<string, boolean | string>();
  if (!current.migrated) {
    const directory = path.join(home, "capabilities");
    const names = await readdir(directory).catch(() => [] as string[]);
    for (const name of names.filter((item) => item.endsWith(".json")).sort()) {
      let choices: unknown;
      try { choices = JSON.parse(await readFile(path.join(directory, name), "utf8")); } catch { continue; }
      if (!choices || typeof choices !== "object" || Array.isArray(choices)) continue;
      for (const [key, value] of Object.entries(choices as Record<string, unknown>)) {
        if (!key.startsWith("skill:") || !SKILL_ID.test(key.slice(6))) continue;
        if (value === false) legacy.set(key, false);
        else if (typeof value === "string" && legacy.get(key) !== false) legacy.set(key, value);
      }
    }
  }
  for (const id of disabled) if (SKILL_ID.test(id)) legacy.set(`skill:${id}`, false);
  const changed: string[] = [];
  await update(home, (data) => {
    const now = new Date().toISOString();
    for (const [key, value] of legacy) {
      if (data.skills[key]) continue;
      data.skills[key] = value === false ? { enabled: false, updatedAt: now }
        : { enabled: true, ...(typeof value === "string" ? { revision: value.slice(0, 128) } : {}), updatedAt: now };
      if (value === false) changed.push(key.slice(6));
    }
    data.migrated = true;
  });
  return { changed: true, disabled: changed };
}
