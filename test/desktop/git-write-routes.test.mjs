import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

test("Git write routes need a trusted project and report the project", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-git-routes-"));
  const saved = { home: process.env.PENGUIN_HOME, trust: process.env.PENGUIN_TRUST_PROJECT };
  process.env.PENGUIN_HOME = join(root, "state");
  delete process.env.PENGUIN_TRUST_PROJECT;
  t.after(async () => {
    for (const [key, value] of [["PENGUIN_HOME", saved.home], ["PENGUIN_TRUST_PROJECT", saved.trust]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const workspace = join(root, "project");
  await mkdir(process.env.PENGUIN_HOME);
  await mkdir(workspace);
  sh(workspace, "init", "-q", "-b", "main");
  sh(workspace, "config", "user.name", "Penguin Test");
  sh(workspace, "config", "user.email", "penguin@example.invalid");
  await writeFile(join(workspace, "a.txt"), "one\n");

  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const call = async (path, method, body, expected) => {
    const response = await fetch(origin + path, {
      method, headers: { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };

  const refused = await call("/api/git/stage", "POST", { paths: ["a.txt"] }, 403);
  assert.equal(refused.code, "not_trusted");
  assert.equal(sh(workspace, "diff", "--cached", "--name-only"), "");

  await call("/api/trust", "PATCH", { path: workspace, trusted: true, confirm: true }, 200);
  const { projectId } = await call("/api/bootstrap", "GET", undefined, 200);
  const staged = await call("/api/git/stage", "POST", { projectId, paths: ["a.txt"] }, 200);
  assert.equal(staged.projectId, projectId);
  assert.deepEqual(staged.staged, ["a.txt"]);
  const committed = await call("/api/git/commit", "POST", { projectId, message: "add a" }, 200);
  assert.equal(committed.commit.subject, "add a");
  assert.equal(sh(workspace, "log", "--format=%s"), "add a");

  assert.equal((await call("/api/git/commit", "POST", { message: "again" }, 409)).code, "nothing_to_commit");
  assert.equal((await call("/api/git/push", "POST", {}, 409)).code, "no_remote");
  assert.equal((await call("/api/git/stage", "POST", { paths: ["../x"] }, 403)).code, "outside_workspace");
});
