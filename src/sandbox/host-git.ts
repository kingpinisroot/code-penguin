// PENGUIN: what every Git command that Penguin itself starts outside the sandbox has in common.
//
// Where Git finds no valid `.git`, it looks whether the folder around it is a bare repository, and would take
// configuration and hooks from there. A sandboxed command can write to that folder, the project, and `.git/HEAD` can be
// missing for a moment. So Git may take only a folder for a bare repository that it was told to (Git 2.38 and later).
import { spawnSync } from "node:child_process";
import { devNull, homedir, tmpdir } from "node:os";
import path from "node:path";
import { isInside } from "../util/pathContainment.js";
import { nativeFsSync as fs } from "./native-fs.js";
import { fsPath, realPathSync } from "./path-bytes.js";

function configEnvironment(further: Readonly<Record<string, string>> = {}): Record<string, string> {
  const settings = Object.entries({ ...further, "safe.bareRepository": "explicit" });
  return Object.fromEntries([["GIT_CONFIG_COUNT", String(settings.length)],
    ...settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])]) as Record<string, string>;
}

const requirement = "Install Git 2.38 or newer with safe.bareRepository support as a regular file on PATH " +
  "in /usr/bin, /bin, /usr/local/bin, ~/bin or ~/.local/bin (no links).";
let verified: { key: string; version: string } | undefined;

/** Git accepts unknown settings. Check the actual refusal in a private, config-free bare repository. */
function probeGit(executable: string, PATH: string, checkSelection: () => void): string {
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
    checkSelection();
    const check = spawnSync(executable, ["rev-parse", "--git-dir"], { ...options, cwd });
    if (check.error || check.status !== 128 || !check.stderr.includes("safe.bareRepository is 'explicit'")) {
      throw new Error(`Git ${version[1]} did not confirm that it blocks implicit bare repositories. ${requirement}`);
    }
    return version[1]!;
  } finally {
    fs.rmSync(cwd, { force: true, recursive: true });
  }
}

// The probe itself executes code. Trust only installation directories that no sandbox can replace,
// including when another project is open or a caller (e.g. plugin installation) has no workspace.
function installationDirs(): string[] {
  const home = homedir();
  return ["/usr/bin", "/bin", "/usr/local/bin", path.join(home, "bin"), path.join(home, ".local/bin")];
}

/** Reserve even missing directories: a writable parent could plant an executable for a future launch. */
export function assertOutsideHostBins(root: string): void {
  if (installationDirs().some((dir) => isInside(root, dir))) {
    throw new Error("Choose a project and Git directory outside the host Git installation directories.");
  }
}

function executableInfo(file: string) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o002n)) throw new Error("Unsafe executable");
  fs.accessSync(file, fs.constants.X_OK);
  return [String(info.dev), String(info.ino), String(info.ctimeNs)];
}

function selectGit(searchPath: string) {
  const allowed = installationDirs();
  const directories = new Set<string>();
  let selected;
  for (const entry of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(entry) || !allowed.includes(entry) || directories.has(entry)) continue;
    try {
      const directory = realPathSync(entry);
      // On merged-/usr systems /bin is an alias. Never pass the alias itself to a child.
      if (directory !== entry && !(entry === "/bin" && directory === "/usr/bin")) continue;
      const info = fs.lstatSync(directory);
      if (!info.isDirectory() || (info.mode & 0o002)) continue;
      const executable = `${directory}/git`;
      const identity = executableInfo(executable);
      executableInfo(`${directory}/gh`);
      directories.add(directory);
      if (identity) selected ??= { executable, identity };
    } catch {
      // Drop the entire entry: gh and hooks also search PATH, even when the probe used a different Git.
    }
  }
  if (!selected) throw new Error(`Git was not found in a safe installation directory. ${requirement}`);
  const PATH = [...directories].join(path.delimiter);
  return { PATH, executable: selected.executable, key: JSON.stringify([PATH, selected]) };
}

export function requireHostGit(searchPath = process.env.PATH ?? "/usr/bin:/bin") {
  const { executable, PATH, key } = selectGit(searchPath);
  if (verified?.key !== key) {
    const checkSelection = () => {
      if (selectGit(searchPath).key !== key) throw new Error("Git changed during verification. Try again.");
    };
    const version = probeGit(executable, PATH, checkSelection);
    checkSelection();
    verified = { key, version };
  }
  return { executable, PATH, version: verified.version };
}

/** Environment variables with this setting and further ones. Git that gh or a hook starts follows them as well. */
export function gitSettings(further?: Readonly<Record<string, string>>) {
  const { executable, PATH } = requireHostGit();
  return { executable, env: { PATH, ...configEnvironment(further) } };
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
