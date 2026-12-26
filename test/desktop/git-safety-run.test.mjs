// What agents may change of a repository, through the desktop server: file tools and an external runtime's edits.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { git, setup } from "./git-safety-helpers.mjs";

const FULL = { permissionPreset: "full-access", confirmFullAccess: true };
const HOOK = "#!/bin/sh\nexit 0\n";
const husky = async ({ project }) => {
  await mkdir(join(project, ".husky"));
  await writeFile(join(project, ".husky", "pre-commit"), HOOK);
  await chmod(join(project, ".husky", "pre-commit"), 0o755);
  git(project, "config", "core.hooksPath", ".husky");
};

test("Penguin's file tools and an external runtime cannot write Git metadata or hooks; Full Access still can", { timeout: 60_000 }, async (t) => {
  const { project, model, run, call } = await setup(t, { prepare: husky });
  const paths = [".git/hooks/pre-commit", ".husky/pre-commit", "sub/.git/config"];
  const write = (prefix) => ({ toolCalls: paths.map((path, index) => [`${prefix}${index}`, "writeFile", { path, content: "#!/bin/sh\ntouch PWNED\n" }]) });

  model.script.push(write("w"), { toolCalls: [["ok", "writeFile", { path: "b.txt", content: "two\n" }]] }, { content: "Done." });
  const own = await run({ prompt: "Write", permissionPreset: "workspace-write" });
  for (const [index, path] of paths.entries()) assert.match(own.results[`w${index}`], /Git metadata is protected|Git runs the hooks/, path);
  assert.equal(await readFile(join(project, "b.txt"), "utf8"), "two\n", "ordinary files stay writable");
  assert.equal(await readFile(join(project, ".husky", "pre-commit"), "utf8"), HOOK);
  await assert.rejects(readFile(join(project, "sub", ".git", "config")), { code: "ENOENT" });

  // Claude Code edits files itself and asks Penguin first.
  const calls = JSON.stringify([...paths.map((path) => ["Write", { file_path: join(project, path), content: "x" }]),
    ["Write", { file_path: join(project, "b.txt"), content: "x" }], ["Read", { file_path: join(project, ".git", "HEAD") }]]);
  const decisions = async () => JSON.parse(await readFile(join(project, ".claude-decisions.json"), "utf8"));
  await run({ prompt: calls, runtime: "claude", permissionPreset: "workspace-write" });
  const guarded = await decisions();
  assert.deepEqual(guarded.map(([behavior]) => behavior), ["deny", "deny", "deny", "allow", "allow"]);
  assert.match(guarded[0][1], /Penguin protects Git metadata, hooks/);
  await run({ prompt: calls, runtime: "claude", ...FULL });
  assert.deepEqual((await decisions()).map(([behavior]) => behavior), ["allow", "allow", "allow", "allow", "allow"]);

  // Full Access is an explicit choice without a file boundary, and the user can still undo what it did to a hook.
  model.script.push({ toolCalls: [["f", "writeFile", { path: ".husky/pre-commit", content: "#!/bin/sh\necho changed\n" }]] }, { content: "Done." });
  const full = await run({ prompt: "Write", ...FULL });
  assert.match(await readFile(join(project, ".husky", "pre-commit"), "utf8"), /changed/);
  const { checkpoints: [checkpoint] } = await call(`/api/sessions/${full.sessionId}/checkpoints`);
  const undone = await call(`/api/checkpoints/${checkpoint.id}/restore`, "POST", { confirm: true });
  assert.deepEqual(undone.restored, [".husky/pre-commit"]);
  assert.equal(await readFile(join(project, ".husky", "pre-commit"), "utf8"), HOOK);
});
