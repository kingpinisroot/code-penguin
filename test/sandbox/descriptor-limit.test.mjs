import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SandboxManager } from "../../src/sandbox/manager.ts";

const skip = process.platform !== "linux" || process.arch !== "x64";

// A missing spawn error listener kills Node. Run the real launcher in a separate process with
// both limits set, since Node raises the soft limit to the hard one at startup.
test("a low file limit permits 100 checkouts and fails closed on spawn exhaustion", { skip }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "penguin-fd-limit-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const workspace = join(temp, "workspace");
  mkdirSync(workspace);
  const diagnostic = await new SandboxManager("workspace-write", [], workspace).diagnose();
  if (diagnostic.status !== "available") return t.skip(diagnostic.detail);

  const env = { ...process.env, HOME: temp, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const template = join(temp, "repo");
  execFileSync("git", ["init", "-q", template], { env });
  writeFileSync(join(template, ".env"), "hidden");
  for (let i = 0; i < 100; i++) {
    cpSync(template, join(workspace, String(i)), { recursive: true });
    // Include the empty placeholders that a previous launch would have left behind.
    if (i % 2) writeFileSync(join(workspace, String(i), ".git/config.worktree"), "");
  }

  const run = (limit, command) => {
    const script = `
      import { bash } from "./src/tools/bash.ts";
      const [workspace, command] = process.argv.slice(1);
      try {
        const { exitCode, stderr } = await bash({ command, cwd: "0" }, { workspace });
        console.log(JSON.stringify({ exitCode, stderr }));
      } catch (error) {
        console.log(JSON.stringify({ kind: error.kind, message: error.message }));
      }
    `;
    const result = spawnSync("/bin/bash", ["-c", 'ulimit -n "$1" && shift && exec "$@"', "limit", String(limit),
      process.execPath, "--import", "tsx", "-e", script, workspace, command], {
      env, cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", timeout: 60_000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return JSON.parse(result.stdout);
  };

  const failed = run(750, "touch ran");
  assert.equal(failed.kind, "setup-failed", JSON.stringify(failed));
  assert.match(failed.message, /Sandbox setup failed: .*open files.*EMFILE/i);
  assert.equal(existsSync(join(workspace, "0/ran")), false);

  const status = run(1024, `
    set -eu
    git status --porcelain
    for repo in . ../99; do
      test ! -s "$repo/.env"
      test -f "$repo/.git/config.worktree"
      test ! -s "$repo/.git/config.worktree"
      test ! -w "$repo/.git/config.worktree"
      test ! -w "$repo/.git/config"
      test ! -w "$repo/.git/hooks"
    done
  `);
  assert.deepEqual(status, { exitCode: 0, stderr: "" });
});
