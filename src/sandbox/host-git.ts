// PENGUIN: what every Git command that Penguin itself starts outside the sandbox has in common.
//
// Where Git finds no valid `.git`, it looks whether the folder around it is a bare repository, and would take
// configuration and hooks from there. A sandboxed command can write to that folder, the project, and `.git/HEAD` can be
// missing for a moment. So Git may take only a folder for a bare repository that it was told to (Git 2.38 and later).
import path from "node:path";
import { nativeFsSync as fs } from "./native-fs.js";
import { fsPath } from "./path-bytes.js";

/** Environment variables with this setting and further ones. Git that gh or a hook starts follows them as well. */
export function gitSettings(further: Readonly<Record<string, string>> = {}): Record<string, string> {
  const settings = Object.entries({ "safe.bareRepository": "explicit", ...further });
  return Object.fromEntries([["GIT_CONFIG_COUNT", String(settings.length)],
    ...settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])]) as Record<string, string>;
}

/** Tells Git that the folder it starts in is the repository. */
export const THIS_FOLDER = { GIT_DIR: "." } as const;

/**
 * Whether a folder could be a bare repository that somebody opened on purpose; Git itself then has the last word. Never
 * the folder around a `.git`, whatever state that is in: commands cannot remove it. Only for questions, not for commands
 * that change something or run hooks.
 */
export function mayBeBare(folder: string): boolean {
  const has = (name: string) => {
    try { return !!fs.lstatSync(fsPath(path.join(folder, name)), { throwIfNoEntry: false }); } catch { return true; }
  };
  return !has(".git") && has("HEAD");
}
