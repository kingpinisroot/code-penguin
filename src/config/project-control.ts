// PENGUIN: the project files that decide what a trusted project may run, and a fingerprint of their content.
//
// Trust lets a project start hooks and MCP servers and set permissions, for Penguin and for the CLIs it starts. Those
// files can change after the decision: an agent's shell writes them, or a pull brings them. trust-review.ts compares
// this fingerprint with the one the user approved. Instructions such as AGENTS.md or CLAUDE.md are not part of it: they
// tell an agent what to do but start nothing themselves.
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { redactSecretsInString } from "../sessions/index.js";
import { isInside } from "../util/pathContainment.js";
import { trustedProjectSettings } from "./index.js";
import type { PenguinConfig } from "./types.js";

const ANTIGRAVITY_ROOTS = [".agents", ".agent", "_agents", "_agent"];

/**
 * Files and folders in each control root, as each program reads them itself. A folder counts with everything below it.
 * Left out on purpose: files the CLIs write while they run (Claude Code's worktrees, scheduled tasks and agent memory,
 * Antigravity's teamwork folder), so that a run does not ask for a review of its own bookkeeping.
 */
const CONTROL_FILES = [
  ".mcp.json", ".claude/settings.json", ".claude/settings.local.json",
  "opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc", ".opencode/package.json",
  ".gemini/settings.json", ".muse/settings.json",
  ...ANTIGRAVITY_ROOTS.flatMap((root) => ["agents", "hooks", "mcp_config", "plugins", "rules", "skills", "workflows"]
    .map((name) => `${root}/${name}.json`)),
];
const CONTROL_FOLDERS = [
  ".claude/agents", ".claude/commands", ".claude/hooks", ".claude/skills", ".claude/workflows",
  ".codex",
  ".muse/agents", ".muse/hooks", ".muse/plugins", ".muse/skills",
  ...["agent", "agents", "command", "commands", "mode", "modes", "plugin", "plugins", "tool", "tools", "skill", "skills"]
    .map((name) => `.opencode/${name}`),
  ...ANTIGRAVITY_ROOTS.flatMap((root) => ["agents", "hooks", "plugins", "skills", "workflows"].map((name) => `${root}/${name}`)),
];
/** Installed packages and caches below a control folder. */
const SKIPPED = new Set(["node_modules", ".git", ".venv", "venv", "__pycache__", ".DS_Store"]);

export const CONTROL_LIMITS = Object.freeze({
  /** Files and folders inspected per project. A project with more cannot be compared and stays held back. */
  entries: 20_000,
  depth: 12,
  /** Content is hashed up to this size; a larger file counts by its identity, size and change time. */
  fileBytes: 4 * 1024 * 1024,
  /** Text kept per file and in total, so that a later review can show what changed. */
  textBytes: 64 * 1024,
  totalTextBytes: 1024 * 1024,
});

export interface ControlEntry {
  /** Content hash, including a link's target and whether the file is executable. */
  hash: string;
  /** Redacted text for the review; undefined for binary, large or skipped files. */
  text?: string;
}

export interface ControlSnapshot {
  /** The project folder's real path. */
  workspace: string;
  /** Entries by path relative to the project folder, with "/" ("../.mcp.json" for a folder above it). Sorted. */
  entries: Map<string, ControlEntry>;
  fingerprint: string;
  /** Latest inode change time of any entry or the settings folder it lies in (ms). An agent cannot set it back. */
  changedAt: number;
}

/** Thrown when the project has more control files than can be compared. */
export class ControlLimitError extends Error {}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function fingerprintOf(entries: ReadonlyMap<string, Pick<ControlEntry, "hash">>): string {
  return sha256([...entries].map(([file, { hash }]) => `${file}\0${hash}\n`).sort().join(""));
}

/**
 * The folders whose control files count: the project folder and those above it up to the repository's top folder or the
 * trusted folder, whichever is further out. The CLIs look there too. The home folder and folders above it never count:
 * their settings are the user's own.
 */
async function controlRoots(workspace: string, trustedFolder?: string | null): Promise<string[]> {
  const home = await realpath(homedir()).catch(() => homedir());
  const above: string[] = [];
  let repository: string | undefined;
  for (let folder = workspace; !isInside(folder, home) || folder === workspace; folder = path.dirname(folder)) {
    above.push(folder);
    if (!repository && await lstat(path.join(folder, ".git")).then(() => true, () => false)) repository = folder;
    if (folder === path.dirname(folder)) break;
  }
  const counts = (folder: string) => folder === workspace || [repository, trustedFolder].some((top) => top && isInside(top, folder));
  return above.filter(counts);
}

/** Hashes by file identity, size and change time, so an unchanged file is read once. */
const hashes = new Map<string, ControlEntry | undefined>();

/** What of a file's content counts, or undefined when nothing does. Lets a program's own bookkeeping pass. */
function relevantText(name: string, text: string): string | undefined {
  try {
    if (name === ".penguin/settings.json") {
      const settings = trustedProjectSettings(JSON.parse(text) as Partial<PenguinConfig>);
      return Object.keys(settings).length ? JSON.stringify(settings, null, 2) + "\n" : undefined;
    }
    if (name === ".opencode/package.json") {
      // OpenCode adds its own plugin package here when it starts.
      const { dependencies, ...rest } = JSON.parse(text) as { dependencies?: Record<string, unknown> };
      const others = { ...dependencies };
      const plugin = others["@opencode-ai/plugin"];
      if (typeof plugin === "string" && /^\d+\.\d+\.\d+$/.test(plugin)) delete others["@opencode-ai/plugin"];
      const kept = { ...rest, ...(Object.keys(others).length ? { dependencies: others } : {}) };
      return Object.keys(kept).length ? JSON.stringify(kept, null, 2) + "\n" : undefined;
    }
  } catch { return text; }
  // OpenCode adds a schema reference to its configuration when it starts.
  return /(?:^|\/)opencode\.jsonc?$/.test(name) ? text.replace(/\s*"\$schema"\s*:\s*"[^"\\]*"\s*,?/, "") : text;
}

/** Compare the app's settings input or output with the scanner's ordinary, non-executable file entry. */
export function settingsHash(content: string | undefined): string | undefined {
  const text = content === undefined ? undefined : relevantText(".penguin/settings.json", content);
  return text === undefined ? undefined : sha256(`-\0${text}`);
}

async function readEntry(file: string, name: string, info: BigIntStats): Promise<ControlEntry | undefined> {
  const executable = info.mode & 0o111n ? "x" : "-";
  const identity = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  if (info.size > BigInt(CONTROL_LIMITS.fileBytes)) return { hash: sha256(`large\0${executable}\0${identity}`) };
  const key = `${name}\0${executable}\0${identity}`;
  if (hashes.has(key)) return hashes.get(key);
  // Never waits for a pipe; a file replaced since lstat gets a different identity and is read again next time.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  if (!handle) return { hash: sha256(`unreadable\0${identity}`) };
  let entry: ControlEntry | undefined;
  try {
    const now = await handle.stat({ bigint: true });
    if (!now.isFile() || now.size > BigInt(CONTROL_LIMITS.fileBytes)) return { hash: sha256(`replaced\0${identity}`) };
    const data = await handle.readFile();
    const binary = data.includes(0);
    const text = binary ? undefined : relevantText(name, data.toString("utf8"));
    if (binary) entry = { hash: sha256(Buffer.concat([Buffer.from(`${executable}\0`), data])) };
    else if (text !== undefined) {
      const shown = Buffer.byteLength(text) <= CONTROL_LIMITS.textBytes ? redactSecretsInString(text) : undefined;
      entry = { hash: sha256(`${executable}\0${text}`), ...(shown === undefined ? {} : { text: shown }) };
    }
    // A second change within the clock's resolution would look like the first one: only settled files are remembered.
    if (now.ino !== info.ino || now.ctimeNs !== info.ctimeNs || Date.now() - Number(now.ctimeNs / 1_000_000n) < 2000) return entry;
  } finally {
    await handle.close();
  }
  if (hashes.size >= 2 * CONTROL_LIMITS.entries) hashes.clear();
  hashes.set(key, entry);
  return entry;
}

/** Read the control files of a project folder. Links are followed and count with their target; other file types count as such. */
export async function scanProjectControl(folder: string, trustedFolder?: string | null): Promise<ControlSnapshot> {
  const workspace = await realpath(folder);
  const found = new Map<string, ControlEntry>();
  const files: { file: string; name: string; label: string; link: string; info: BigIntStats }[] = [];
  let inspected = 0;
  let changedAt = 0;
  const touched = (info: BigIntStats) => { changedAt = Math.max(changedAt, Number(info.ctimeNs / 1_000_000n) + 1); };
  const visit = async (root: string, name: string, depth: number, through: readonly string[]): Promise<void> => {
    const file = path.join(root, name);
    const label = path.relative(workspace, file).split(path.sep).join("/");
    const own = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    if (!own) return;
    if (++inspected > CONTROL_LIMITS.entries || depth > CONTROL_LIMITS.depth) {
      throw new ControlLimitError("This project has more hooks, skills and settings files than Penguin can compare.");
    }
    touched(own);
    // A settings folder moved into place keeps the times of the files in it.
    if (!depth && name.includes("/")) touched(await lstat(path.join(root, name.split("/")[0]!), { bigint: true }));
    let info: BigIntStats | undefined = own;
    let link = "";
    if (own.isSymbolicLink()) {
      link = await readlink(file);
      info = await stat(file, { bigint: true }).catch(() => undefined);
      if (info) touched(info);
    }
    if (info?.isDirectory()) {
      const identity = `${info.dev}:${info.ino}`;
      if (link) found.set(label, { hash: sha256(`link\0${link}\0folder`), text: `Link to ${link}\n` });
      if (through.includes(identity)) return;
      const children = await readdir(file).catch(() => undefined);
      if (!children) found.set(label, { hash: sha256(`unreadable\0${identity}`) });
      await Promise.all((children ?? []).filter((child) => !SKIPPED.has(child))
        .map((child) => visit(root, `${name}/${child}`, depth + 1, [...through, identity])));
      return;
    }
    if (info?.isFile()) files.push({ file, name, label, link, info });
    else found.set(label, { hash: sha256(info ? `special\0${info.mode}` : `link\0${link}\0broken`), text: link ? `Link to ${link}\n` : undefined });
  };
  // Penguin reads its own settings only here, not from the folders above.
  await visit(workspace, ".penguin/settings.json", 0, []);
  // A control file reached through a linked parent (.claude → elsewhere) has the linked content; that is what is hashed.
  await Promise.all((await controlRoots(workspace, trustedFolder)).flatMap((root) =>
    [...CONTROL_FILES, ...CONTROL_FOLDERS].map((name) => visit(root, name, 0, []))));
  // In groups, so that a project with thousands of skills does not run out of file handles.
  for (let index = 0; index < files.length; index += 32) {
    await Promise.all(files.slice(index, index + 32).map(async ({ file, name, label, link, info }) => {
      const entry = await readEntry(file, name, info);
      if (!entry) return;
      found.set(label, link ? { hash: sha256(`link\0${link}\0${entry.hash}`), text: `Link to ${link}\n${entry.text ?? ""}` } : entry);
    }));
  }
  const entries = new Map([...found].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { workspace, entries, fingerprint: fingerprintOf(entries), changedAt };
}
