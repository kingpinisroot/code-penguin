// The desktop's preferences.json on disk (see keyring.ts, which owns its content).
// It holds API keys and tokens, encrypted with the system keyring: nothing here
// may log its content, not even through the JSON parser's message, which quotes it.
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { StoredPreferences } from "./keyring.js";

/** A settings file that was not intact at the start. */
export interface DamagedPreferences {
  /** Where the untouched original is now. */
  file: string;
  /** Some API keys or MCP sign-ins could not be read and are only in the original. */
  keysLost: boolean;
}

type Shape = (value: unknown) => unknown;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
// Each returns what is usable of a stored value; undefined when it has another shape.
const text: Shape = (value) => typeof value === "string" ? value : undefined;
const object: Shape = (value) => isObject(value) ? value : undefined;
const list: Shape = (value) => Array.isArray(value) ? value.filter(isObject) : undefined;
const record = (entry: Shape): Shape => (value) => isObject(value)
  ? Object.fromEntries(Object.entries(value).filter(([, item]) => entry(item) !== undefined).map(([name, item]) => [name, entry(item)])) : undefined;

/** Fields with stored credentials, encrypted. */
const CREDENTIALS = { providers: list, mcpServers: record(object), mcpServerOAuth: record(object), mcp: record(record(object)), mcpOAuth: record(record(object)) };
const FIELDS: { [Name in keyof StoredPreferences]-?: Shape } = {
  ...CREDENTIALS, workspace: text, activeProjectId: text, projects: list, skills: list, hooks: list,
  defaults: object, appearance: object, background: object, mcpMigration: object, skillsMigration: object,
};

function parse(raw: string): unknown {
  try { return JSON.parse(raw); }
  catch { return undefined; } // The parser's message quotes the file.
}

/**
 * Read the file; `{}` when there is none. A damaged one, which includes valid JSON of the wrong shape, is replaced by
 * its readable parts and moved aside, never deleted. Errors of the file system are thrown.
 */
export async function readPreferences(file: string): Promise<{ stored: Partial<StoredPreferences>; damaged?: DamagedPreferences }> {
  let raw: string;
  try { raw = await readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { stored: {} };
    throw error;
  }
  const whole = parse(raw);
  let intact = isObject(whole);
  // Overlapping saves of earlier versions left a complete document with the end of a longer one behind it.
  const found = whole === undefined ? parse(raw.slice(0, raw.indexOf("\n}") + 2)) : whole;
  const stored: Record<string, unknown> = isObject(found) ? { ...found } : {};
  let keysLost = !isObject(found);
  for (const [name, shape] of Object.entries(FIELDS)) {
    const value = stored[name];
    if (value === undefined) continue;
    const usable = value === null ? undefined : shape(value);
    if (usable === undefined) delete stored[name];
    else stored[name] = usable;
    if (value === null || JSON.stringify(usable) === JSON.stringify(value)) continue;
    intact = false;
    if (name in CREDENTIALS) keysLost = true;
  }
  if (intact) return { stored };
  const aside = `${file}.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  // The replacement is complete before the original moves, so a full disk leaves everything as it was.
  const replacement = await stage(file, stored);
  await rename(file, aside);
  await rename(replacement, file);
  console.warn(`preferences.json was damaged. The original is now ${aside}`);
  return { stored, damaged: { file: aside, keysLost } };
}

/** Replace the file in one step, readable only by its owner. */
export async function writePreferences(file: string, value: StoredPreferences): Promise<void> {
  await rename(await stage(file, value), file);
}

/** Writes `value` to a new file beside `file` and flushes it to disk. */
async function stage(file: string, value: unknown): Promise<string> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value, null, 2));
    await handle.sync();
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  } finally { await handle.close(); }
  return temp;
}

/** What the app tells the user, once, after it started with a damaged file. */
export function damagedPreferencesNotice({ file, keysLost }: DamagedPreferences) {
  return {
    title: "Settings were damaged",
    message: "The Code Penguin settings file was damaged. Settings that could not be read are back to their defaults.",
    detail: `${keysLost
      ? "Saved API keys or MCP sign-ins could not all be read. Add the missing ones again in Settings. The old file may still hold them, encrypted."
      : "Your saved API keys and MCP sign-ins were kept."} Chats and project folders are not affected.\n\nThe old file was moved to:\n${file}`,
  };
}
