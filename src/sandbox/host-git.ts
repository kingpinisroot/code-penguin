// PENGUIN: what every Git command that Penguin itself starts outside the sandbox has in common.
//
// Where Git finds no valid `.git`, it looks whether the folder around it is a bare repository, and would take
// configuration and hooks from there. A sandboxed command can write to that folder, the project, and `.git/HEAD` can be
// missing for a moment. So Git may take only a folder for a bare repository that it was told to (Git 2.38 and later).
import { spawnSync } from "node:child_process";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { nativeFsSync as fs } from "./native-fs.js";
import { fsPath } from "./path-bytes.js";

function configEnvironment(further: Readonly<Record<string, string>> = {}): Record<string, string> {
  const settings = Object.entries({ ...further, "safe.bareRepository": "explicit" });
  return Object.fromEntries([["GIT_CONFIG_COUNT", String(settings.length)],
    ...settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])]) as Record<string, string>;
}

const requirement = "Install Git 2.38 or newer with safe.bareRepository support on PATH.";
let verified: { key: string; version: string } | undefined;

/** Git accepts unknown settings. Check the actual refusal in a private, config-free bare repository. */
function probeGit(executable: string, PATH: string): string {
  const env = { PATH, LC_ALL: "C", GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", ...configEnvironment() };
  const options = { env, encoding: "utf8", timeout: 3000, killSignal: "SIGKILL", maxBuffer: 8192, windowsHide: true } as const;
  const result = spawnSync(executable, ["--version"], { ...options, cwd: "/" });
  const version = result.stdout?.trim().match(/^git version ((\d+)\.(\d+)\.\d+)\b/);
  if (result.error || result.status !== 0 || !version) throw new Error(`Could not verify the Git version. ${requirement}`);
  const major = Number(version[2]), minor = Number(version[3]);
  if (major < 2 || major === 2 && minor < 38) throw new Error(`Found Git ${version[1]}. ${requirement}`);

  const cwd = fs.mkdtempSync(path.join(tmpdir(), "penguin-git-probe-"));
  try {
    fs.mkdirSync(path.join(cwd, "objects"));
    fs.mkdirSync(path.join(cwd, "refs"));
    fs.writeFileSync(path.join(cwd, "HEAD"), "ref: refs/heads/main\n");
    const check = spawnSync(executable, ["rev-parse", "--git-dir"], { ...options, cwd });
    if (check.error || check.status !== 128 || !check.stderr.includes("safe.bareRepository is 'explicit'")) {
      throw new Error(`Git ${version[1]} did not confirm that it blocks implicit bare repositories. ${requirement}`);
    }
    return version[1]!;
  } finally {
    fs.rmSync(cwd, { force: true, recursive: true });
  }
}

/** Only absolute search paths select the same Git in the probe, the workspace and children such as gh. */
export function requireHostGit(searchPath = process.env.PATH ?? "/usr/bin:/bin"): { PATH: string; version: string } {
  const directories = searchPath.split(path.delimiter).filter(path.isAbsolute);
  const PATH = directories.join(path.delimiter);
  for (const directory of directories) {
    const executable = `${directory}/git`;
    let info;
    try { info = fs.statSync(executable, { bigint: true, throwIfNoEntry: false }); }
    catch (error) {
      if (["EACCES", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    if (!info?.isFile()) continue;
    try { fs.accessSync(executable, fs.constants.X_OK); } catch { continue; }
    // Recheck after upgrades, replacements and PATH changes, without spawning probes for every Git command.
    const key = JSON.stringify([PATH, executable, String(info.dev), String(info.ino), String(info.ctimeNs)]);
    if (verified?.key !== key) verified = { key, version: probeGit(executable, PATH) };
    return { PATH, version: verified.version };
  }
  throw new Error(`Git was not found. ${requirement}`);
}

/** Environment variables with this setting and further ones. Git that gh or a hook starts follows them as well. */
export function gitSettings(further?: Readonly<Record<string, string>>): Record<string, string> {
  return { PATH: requireHostGit().PATH, ...configEnvironment(further) };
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
