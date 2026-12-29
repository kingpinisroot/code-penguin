// PENGUIN: the user's Git identity for sandboxed shell commands.
//
// The sandbox replaces HOME, so Git inside it cannot see ~/.gitconfig and an
// agent that commits has no name or email; models then invent one. The host
// reads user.name and user.email the way a terminal in the workspace would and
// hands them to the sandboxed command as GIT_AUTHOR_* / GIT_COMMITTER_*.
// The email is the user's: it goes into that environment only, never into
// logs, events or messages.
import { execFile } from "node:child_process";
import { gitSettings, mayBeBare, THIS_FOLDER } from "../sandbox/host-git.js";

export type GitIdentityEnvironment = Record<"GIT_AUTHOR_NAME" | "GIT_AUTHOR_EMAIL" | "GIT_COMMITTER_NAME" | "GIT_COMMITTER_EMAIL", string>;

const TTL_MS = 30_000;
const MAX_CHARS = 200;
const cache = new Map<string, { at: number; value: Promise<GitIdentityEnvironment | undefined> }>();

async function configValue(workspace: string, key: string): Promise<string> {
  return mayBeBare(workspace) && await askGit(workspace, key, THIS_FOLDER) || askGit(workspace, key);
}

function askGit(workspace: string, key: string, repository: Partial<typeof THIS_FOLDER> = {}): Promise<string> {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
  const { executable, env: settings } = gitSettings();
  Object.assign(env, settings, repository, { GIT_TERMINAL_PROMPT: "0" });
  return new Promise((resolve) => {
    // `git config --get` reads configuration only: no hooks, filters or helpers run.
    execFile(executable, ["-C", workspace, "config", "--get", key], { env, timeout: 5000, maxBuffer: 16 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? "" : String(stdout).trim()));
  });
}

const usable = (value: string) => value.length > 0 && value.length <= MAX_CHARS && !/[\u0000-\u001f\u007f<>]/.test(value);

async function read(workspace: string): Promise<GitIdentityEnvironment | undefined> {
  const [name, email] = await Promise.all([configValue(workspace, "user.name"), configValue(workspace, "user.email")]);
  if (!usable(name) || !usable(email)) return undefined;
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

/** The identity Git would use in `workspace` on the host, or undefined when none is set. Cached briefly per folder. */
export function gitIdentity(workspace: string): Promise<GitIdentityEnvironment | undefined> {
  const now = Date.now();
  const hit = cache.get(workspace);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const value = read(workspace).catch(() => undefined);
  cache.set(workspace, { at: now, value });
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
  return value;
}

/** Test hook: forget cached identities. */
export function clearGitIdentityCache(): void {
  cache.clear();
}
