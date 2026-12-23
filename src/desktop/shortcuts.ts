// Keyboard shortcut overrides: PENGUIN_HOME/shortcuts.json, a map from a command key of the renderer's keymap
// (src/desktop/commands.ts) to a combination such as "Mod+Shift+g". The server checks the shape only; the
// renderer knows the commands, the fixed keys and the clashes.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { RequestError } from "./request.js";

export const SHORTCUT_LIMITS = Object.freeze({ entries: 64 });

const COMMAND_KEY = /^[a-zA-Z][a-zA-Z0-9]{0,31}$/;
const COMBINATION = /^(?:Mod\+)?(?:Alt\+)?(?:Shift\+)?[^\s+]{1,16}$/;

export type ShortcutBindings = Record<string, string>;

/** Validate a full set of overrides; null or a missing key means the default. */
export function parseShortcuts(input: unknown): ShortcutBindings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RequestError(400, "bindings must map command keys to shortcuts.", "invalid_parameter", { parameter: "bindings" });
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > SHORTCUT_LIMITS.entries) {
    throw new RequestError(400, `Set at most ${SHORTCUT_LIMITS.entries} shortcuts.`, "invalid_parameter", { parameter: "bindings" });
  }
  const bindings: ShortcutBindings = {};
  for (const [key, value] of entries) {
    if (!COMMAND_KEY.test(key)) throw new RequestError(400, "Unknown command key.", "invalid_parameter", { parameter: "bindings" });
    if (value === null) continue;
    if (typeof value !== "string" || !COMBINATION.test(value)) {
      throw new RequestError(400, `"${String(value).slice(0, 40)}" is not a shortcut such as Mod+Shift+G.`, "invalid_parameter",
        { parameter: "bindings", key });
    }
    bindings[key] = value;
  }
  return bindings;
}

export class ShortcutStore {
  private readonly file: string;
  constructor(penguinHome: string) { this.file = path.join(penguinHome, "shortcuts.json"); }

  async get(): Promise<ShortcutBindings> {
    const raw = await fs.readFile(this.file, "utf8").catch(() => undefined);
    if (!raw) return {};
    try { return parseShortcuts(JSON.parse(raw)); } catch { return {}; }
  }

  async set(input: unknown): Promise<ShortcutBindings> {
    const bindings = parseShortcuts(input);
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomUUID()}`;
    await fs.writeFile(temporary, JSON.stringify(bindings), { mode: 0o600 });
    await fs.rename(temporary, this.file);
    return bindings;
  }
}
