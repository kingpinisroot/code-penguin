// Bubblewrap accepts 9,000 options. However many files a project hides, at however many places, a command either
// starts with all of them hidden or is refused with a reason.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { MountBudget } from "../../src/sandbox/mount-budget.ts";
import { bash } from "../../src/tools/bash.ts";

const skip = process.platform !== "linux" || process.arch !== "x64";
const HIDDEN = "private placeholder";

/** A project in a folder that also is the read root; every object of its repositories is shared with a file elsewhere. */
async function setup(t, stores, objects) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-budget-")));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const home = path.join(temp, "home"), workspace = path.join(home, "project");
  fs.mkdirSync(workspace, { recursive: true });
  const probe = await new SandboxManager("workspace-write", [], workspace).diagnose();
  if (probe.status !== "available") t.skip(probe.detail);
  for (let store = 0; store < stores; store++) {
    const outside = path.join(temp, `object-${store}`);
    fs.writeFileSync(outside, HIDDEN);
    const git = path.join(workspace, `r${store}`, ".git");
    fs.mkdirSync(path.join(git, "objects", "ab"), { recursive: true });
    fs.mkdirSync(path.join(git, "refs"));
    fs.writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(git, "config"), "");
    fs.writeFileSync(path.join(git, "description"), "ordinary");
    for (let object = 0; object < objects; object++) fs.linkSync(outside, path.join(git, "objects", "ab", object.toString(16).padStart(38, "0")));
  }
  return { home, workspace };
}

const sandboxFor = (workspace, read) => new SandboxManager("workspace-write", [], workspace, [], "blocked", undefined, true, [], [read]);

test("91 Git stores with 1,000 shared objects each are hidden at every place a read root shows them", { skip }, async (t) => {
  const { home, workspace } = await setup(t, 91, 1_000);
  // One start: Bubblewrap needs seconds for so many mounts.
  const result = await bash({ command: `for root in /workspace '${workspace}'; do
    grep -rls '${HIDDEN}' "$root" | wc -l; cat "$root"/r*/.git/description | grep -o ordinary | wc -l; done`, timeout: 60_000 },
  { workspace, sandbox: sandboxFor(workspace, home) });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\s+/).map(Number), [0, 91, 0, 91]);
});

test("a project that needs too many masks is refused with a reason", { skip }, async (t) => {
  const { home, workspace } = await setup(t, 1, 1);
  for (let index = 0; index < 1_600; index++) {
    fs.mkdirSync(path.join(workspace, "sub", `${index}`), { recursive: true });
    fs.writeFileSync(path.join(workspace, "sub", `${index}`, ".env"), HIDDEN);
  }
  const outcome = await bash({ command: "echo started" }, { workspace, sandbox: sandboxFor(workspace, home) })
    .then(({ stdout, stderr }) => `${stdout}${stderr}`, (error) => error.message);
  assert.match(outcome, /needs more protection than one command can have: \d{4,} Bubblewrap options.*sandbox\.readPaths/s);
});

test("the number of single masks follows the options left and the places to cover", () => {
  assert.equal(new MountBudget().singles(1), 1_000);
  const budget = new MountBudget({ options: 6_300, projectViews: 2, exposedViews: 3 });
  assert.equal(budget.singles(1), 1_000);
  assert.equal(budget.singles(2), 1_000);
  assert.equal(budget.singles(3), 700);
  assert.equal(budget.singles(3, 100), 566);
  budget.spendGitFolders(100);
  assert.equal(budget.singles(2), 466);
  assert.equal(budget.masks(2), 350);
  budget.spendMask(false, 2, 400);
  budget.spendMask(true, 2);
  assert.equal(budget.singles(2), 65);
  budget.spendMask(true, 2, 1_000);
  assert.equal(budget.singles(2), 0);
  assert.equal(budget.masks(2), 0);
});
