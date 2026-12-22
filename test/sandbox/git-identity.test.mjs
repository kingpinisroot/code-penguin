import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";
import { clearGitIdentityCache } from "../../src/tools/git-identity.ts";

/** A repository with no identity of its own, and a HOME whose .gitconfig may hold one. */
async function setup(t, identity) {
  const temp = await mkdtemp(join(tmpdir(), "penguin-git-identity-"));
  const home = join(temp, "home");
  const workspace = join(temp, "project");
  await mkdir(home);
  await mkdir(workspace);
  if (identity) await writeFile(join(home, ".gitconfig"), `[user]\n\tname = ${identity.name}\n\temail = ${identity.email}\n`);
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  clearGitIdentityCache();
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearGitIdentityCache();
    await rm(temp, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  const diagnostic = await sandbox.diagnose();
  if (diagnostic.status !== "available") t.skip(`Bubblewrap unavailable: ${diagnostic.detail}`);
  return { workspace, sandbox };
}

const commit = "echo hi > a.txt && git add a.txt && git commit -q -m first && git log -1 --format='%an <%ae>|%cn <%ce>'";

test("a sandboxed commit uses the user's Git identity from the host", async (t) => {
  const { workspace, sandbox } = await setup(t, { name: "Pen Guin", email: "pen@example.invalid" });
  const result = await bash({ command: commit }, { workspace, sandbox });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), "Pen Guin <pen@example.invalid>|Pen Guin <pen@example.invalid>");
  // The identity reaches the command's environment, not the sandbox's own configuration.
  const env = await bash({ command: "env | grep -c '^GIT_AUTHOR_EMAIL=pen@example.invalid$'; test ! -e \"$HOME/.gitconfig\" && echo no-config" },
    { workspace, sandbox });
  assert.equal(env.stdout.trim(), "1\nno-config");
});

test("without an identity on the host, Git asks for one instead of Penguin inventing it", async (t) => {
  const { workspace, sandbox } = await setup(t);
  const result = await bash({ command: commit }, { workspace, sandbox });
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /tell me who you are|unable to auto-detect/i);
  const env = await bash({ command: "env | grep -c '^GIT_AUTHOR' || true" }, { workspace, sandbox });
  assert.equal(env.stdout.trim(), "0");
});
