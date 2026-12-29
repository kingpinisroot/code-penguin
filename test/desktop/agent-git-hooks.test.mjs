// Where a project's Git hooks run when Penguin's agent commits or pushes. A hook that runs in the sandbox cannot write
// next to the project and sees the project as /workspace; one that runs on the host can and does not.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, appendFile, chmod, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { git, sandboxProblem, setup } from "./git-safety-helpers.mjs";

const WRITE = { permissionPreset: "workspace-write" };
const FULL = { permissionPreset: "full-access", confirmFullAccess: true };
const exists = (file) => access(file).then(() => true, () => false);

/** A hook that notes its working folder in the project and tries to leave a file next to the project. */
async function hook(folder, name, extra = "") {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, name), `#!/bin/sh\npwd >> .hook-${name}\ntouch ../escaped-${name} 2>/dev/null\n${extra}\nexit 0\n`);
  await chmod(join(folder, name), 0o755);
}
const commitStep = (id, args) => ({ toolCalls: [[id, "git_commit", args]] });
const needsSandbox = async (t, project) => {
  const problem = await sandboxProblem(project);
  if (problem) t.skip(`Bubblewrap unavailable: ${problem}`);
  return !problem;
};

test("a commit runs the project's hooks in the sandbox, and reading for the card runs none", { timeout: 60_000 }, async (t) => {
  const { root, project, model, run } = await setup(t, { prepare: async ({ project }) => {
    for (const name of ["pre-commit", "post-index-change", "post-commit"]) await hook(join(project, ".git", "hooks"), name);
  } });
  if (!await needsSandbox(t, project)) return;
  await writeFile(join(project, "b.txt"), "two\n");
  model.script.push(commitStep("c1", { message: "feat: add b\n\nIt's \"quoted\" $HOME `x`", paths: ["b.txt"] }), { content: "Done." });
  // A preset that asks shows where the hooks run.
  const { cards, results } = await run({ prompt: "Commit", permissionPreset: "custom" }, async () => {
    assert.equal(await exists(join(project, ".hook-post-index-change")), false, "no hook ran before the card");
    return true;
  });
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].args.hooks, { names: ["pre-commit", "post-commit", "post-index-change"], folder: ".git/hooks", place: "sandbox" });
  assert.equal(cards[0].always ?? false, false);
  assert.match(results.c1, /feat: add b/);
  assert.equal(git(project, "log", "-1", "--format=%an <%ae>|%B"), "Pen Guin <pen@example.invalid>|feat: add b\n\nIt's \"quoted\" $HOME `x`");
  for (const name of ["pre-commit", "post-commit", "post-index-change"]) {
    assert.match(await readFile(join(project, `.hook-${name}`), "utf8"), /^(?:\/workspace\n)+$/, `${name} ran in the sandbox only`);
    assert.equal(await exists(join(root, `escaped-${name}`)), false, name);
  }
  // As on the host: the user's time zone, and an entry in the reflog when Git can write one.
  assert.equal(git(project, "log", "-1", "--format=%ad", "--date=format:%z"), execFileSync("date", ["+%z"], { encoding: "utf8" }).trim());
  const version = git(project, "version").match(/(\d+)\.(\d+)/).slice(1).map(Number);
  if (version[0] > 2 || version[1] >= 51) {
    for (const ref of ["HEAD", "main"]) assert.match(git(project, "reflog", "-1", ref), /commit: feat: add b$/, ref);
  }
  assert.equal(git(project, "status", "--porcelain"), "");
});

test("a rejected commit can only leave the sandbox after a separate approval", { timeout: 60_000 }, async (t) => {
  const { root, project, model, run } = await setup(t, { prepare: async ({ project }) => {
    await hook(join(project, ".husky"), "pre-commit", "case $(pwd) in /workspace) echo 'eslint: missing tool' >&2; exit 1;; esac");
    git(project, "config", "core.hooksPath", ".husky");
  } });
  if (!await needsSandbox(t, project)) return;
  await writeFile(join(project, "b.txt"), "two\n");
  const first = git(project, "rev-parse", "HEAD");
  const ask = (id, extra) => commitStep(id, { message: "feat: add b", paths: ["b.txt"], ...extra });
  model.script.push(ask("c1"), ask("c2", { outsideSandbox: true }), { content: "Done." });
  const declined = await run({ prompt: "Commit", ...WRITE }, () => false);
  assert.match(declined.results.c1, /hook_failed: .*sandbox.*outsideSandbox: true[\s\S]*eslint: missing tool/);
  assert.match(declined.results.c2, /declined/);
  // Workspace Write never prompts for commands; leaving the sandbox does.
  assert.equal(declined.cards.length, 1);
  assert.deepEqual(declined.cards[0].args.hooks, { names: ["pre-commit"], folder: ".husky", place: "host" });
  assert.match(declined.cards[0].reason, /outside the sandbox/);
  assert.equal(declined.cards[0].canRemember, false);
  assert.equal(git(project, "rev-parse", "HEAD"), first);
  assert.equal(await exists(join(root, "escaped-pre-commit")), false);

  model.script.push(ask("c3", { outsideSandbox: true }), { content: "Done." });
  const approved = await run({ prompt: "Commit", ...WRITE });
  assert.equal(approved.cards.length, 1);
  assert.match(approved.results.c3, /feat: add b/);
  assert.equal(await exists(join(root, "escaped-pre-commit")), true, "the approved hook ran on the host");
});

test("hooks in a folder whose name is not valid UTF-8 never run on the host unasked", { timeout: 60_000 }, async (t) => {
  const { root, project, model, run } = await setup(t, { prepare: async ({ project }) => {
    await hook(join(project, "hooks"), "pre-commit");
    await rename(join(project, "hooks"), Buffer.concat([Buffer.from(join(project, "hooks")), Buffer.of(0xff)]));
    await appendFile(join(project, ".git", "config"), Buffer.concat([Buffer.from("[core]\n\thooksPath = hooks"), Buffer.of(0xff, 0x0a)]));
  } });
  await writeFile(join(project, "b.txt"), "two\n");
  model.script.push(commitStep("c1", { message: "feat: add b", paths: ["b.txt"] }), { content: "Done." });
  const { cards, results } = await run({ prompt: "Commit", ...WRITE });
  assert.deepEqual(cards, []);
  assert.match(results.c1, /hooks are in a folder whose name is not valid UTF-8/);
  assert.equal(await exists(join(project, ".hook-pre-commit")), false);
  assert.equal(await exists(join(root, "escaped-pre-commit")), false);
  assert.equal(git(project, "log", "--format=%s"), "first");
});

test("a deny rule also refuses the way out of the sandbox", { timeout: 60_000 }, async (t) => {
  const { root, project, model, run } = await setup(t, { config: { permissions: { default: "ask", rules: [{ tool: "git_commit", decision: "deny" }] } },
    prepare: ({ project }) => hook(join(project, ".git", "hooks"), "pre-commit") });
  await writeFile(join(project, "b.txt"), "two\n");
  model.script.push(commitStep("c1", { message: "x", paths: ["b.txt"], outsideSandbox: true }), { content: "Done." });
  const { cards, results } = await run({ prompt: "Commit", permissionPreset: "custom" });
  assert.deepEqual(cards, []);
  assert.match(results.c1, /Permission denied/);
  assert.equal(await exists(join(root, "escaped-pre-commit")), false);
  assert.equal(git(project, "log", "--format=%s"), "first");
});

test("the user's own global hooks run as always; the project's folder and Full Access keep their rules", { timeout: 60_000 }, async (t) => {
  const { root, project, home, model, run } = await setup(t, { userConfig: "[core]\n\thooksPath = $HOME/hooks\n",
    prepare: async ({ project, home }) => {
      await hook(join(home, "hooks"), "pre-commit");
      // Git ignores these while the global folder is set.
      await hook(join(project, ".git", "hooks"), "commit-msg");
    } });
  await writeFile(join(project, "b.txt"), "two\n");
  model.script.push(commitStep("c1", { message: "feat: add b", paths: ["b.txt"] }), { content: "Done." });
  const own = await run({ prompt: "Commit", ...WRITE });
  assert.match(own.results.c1, /feat: add b/);
  assert.deepEqual(own.cards, [], "the user's own hooks need no question");
  assert.equal((await readFile(join(project, ".hook-pre-commit"), "utf8")).trim(), project, "the user's hook ran on the host");
  assert.equal(await exists(join(root, "escaped-commit-msg")), false);

  // Pointing the global folder into the project makes it the project's.
  await rm(join(home, "hooks"), { recursive: true });
  await hook(join(project, "tools"), "commit-msg");
  await symlink(join(project, "tools"), join(home, "hooks"));
  await writeFile(join(project, "c.txt"), "three\n");
  if (!await sandboxProblem(project)) {
    model.script.push(commitStep("c2", { message: "feat: add c", paths: ["c.txt"] }), { content: "Done." });
    assert.match((await run({ prompt: "Commit", ...WRITE })).results.c2, /feat: add c|outsideSandbox/);
    assert.equal(await readFile(join(project, ".hook-commit-msg"), "utf8"), "/workspace\n");
    assert.equal(await exists(join(root, "escaped-commit-msg")), false, "never on the host without asking");
  }

  // Full Access has no sandbox to leave: hooks run as in a terminal.
  await writeFile(join(project, "d.txt"), "four\n");
  model.script.push(commitStep("c3", { message: "feat: add d", paths: ["d.txt"] }), { content: "Done." });
  const full = await run({ prompt: "Commit", ...FULL });
  assert.match(full.results.c3, /feat: add d/);
  assert.deepEqual(full.cards, []);
  assert.equal(await exists(join(root, "escaped-commit-msg")), true);
});

test("a linked worktree runs the hooks in its sandbox; a project inside a repository asks first", { timeout: 60_000 }, async (t) => {
  await t.test("linked worktree", async (t) => {
    const { root, project, model, run } = await setup(t, { open: "side", prepare: async ({ project, root }) => {
      await hook(join(project, ".git", "hooks"), "pre-commit");
      git(project, "worktree", "add", "-q", "-b", "side", join(root, "side"));
    } });
    if (!await needsSandbox(t, project)) return;
    await writeFile(join(root, "side", "b.txt"), "two\n");
    model.script.push(commitStep("c1", { message: "feat: add b", paths: ["b.txt"] }), { content: "Done." });
    const { cards, results } = await run({ prompt: "Commit", ...WRITE });
    assert.match(results.c1, /feat: add b/);
    assert.deepEqual(cards, []);
    assert.equal(git(project, "log", "-1", "--format=%s", "side"), "feat: add b");
    assert.equal(await readFile(join(root, "side", ".hook-pre-commit"), "utf8"), "/workspace\n");
    assert.equal(await exists(join(root, "escaped-pre-commit")), false);
  });
  await t.test("folder of a repository", async (t) => {
    const { root, project, model, run } = await setup(t, { open: "project/packages/a", prepare: async ({ project }) => {
      await mkdir(join(project, "packages", "a"), { recursive: true });
      await hook(join(project, ".git", "hooks"), "pre-commit");
    } });
    await writeFile(join(project, "packages", "a", "b.txt"), "two\n");
    const step = (id) => commitStep(id, { message: "feat: add b", paths: ["b.txt"] });
    model.script.push(step("c1"), { content: "Done." });
    const declined = await run({ prompt: "Commit", ...WRITE }, () => false);
    assert.equal(declined.cards[0].args.hooks.place, "host");
    assert.equal(await exists(join(root, "escaped-pre-commit")), false);
    model.script.push(step("c2"), { content: "Done." });
    assert.match((await run({ prompt: "Commit", ...WRITE })).results.c2, /feat: add b/);
    assert.equal(await exists(join(root, "escaped-pre-commit")), true);
  });
});

test("without hooks nothing changes, and hooks from the repository's configuration are refused", { timeout: 60_000 }, async (t) => {
  const { root, project, model, run } = await setup(t, { prepare: async ({ project }) => {
    await writeFile(join(project, ".git", "hooks", "pre-commit"), "#!/bin/sh\ntouch ../escaped-pre-commit\n", { mode: 0o644 });
  } });
  await writeFile(join(project, "b.txt"), "two\n");
  model.script.push(commitStep("c1", { message: "feat: add b", paths: ["b.txt"] }), { content: "Done." });
  const plain = await run({ prompt: "Commit", ...WRITE });
  assert.match(plain.results.c1, /feat: add b/, "a file that is not executable is no hook");
  assert.deepEqual(plain.cards, []);

  // Git 2.54 and later take hooks from the configuration too.
  await chmod(join(project, ".git", "hooks", "pre-commit"), 0o755);
  git(project, "config", "hook.lint.command", "touch ../escaped-config");
  await writeFile(join(project, "c.txt"), "three\n");
  model.script.push(commitStep("c2", { message: "feat: add c", paths: ["c.txt"] }), { content: "Done." });
  const configured = await run({ prompt: "Commit", ...WRITE });
  assert.match(configured.results.c2, /unsafe_repository_config.*hook\.lint\.command/, "hooks from the repository's configuration are refused");
  assert.equal(await exists(join(root, "escaped-pre-commit")), false);
});

test("a push names the project's push hooks on its card and runs only those the user saw", { timeout: 60_000 }, async (t) => {
  const { root, project, model, run } = await setup(t, { prepare: async ({ project, root }) => {
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(root, "remote.git")]);
    git(project, "remote", "add", "origin", join(root, "remote.git"));
    await hook(join(project, ".git", "hooks"), "pre-push");
    await hook(join(project, ".git", "hooks"), "post-index-change");
  } });
  model.script.push({ toolCalls: [["p1", "git_push", {}]] }, { content: "Done." });
  const declined = await run({ prompt: "Push", ...WRITE }, () => false);
  assert.deepEqual(declined.cards[0].args.hooks, { names: ["pre-push"], folder: ".git/hooks", place: "host" });
  assert.equal(await exists(join(root, "escaped-pre-push")), false);

  // A hook that changes while the card is open was not approved.
  model.script.push({ toolCalls: [["p2", "git_push", {}]] }, { content: "Done." });
  const changed = await run({ prompt: "Push", ...WRITE }, async () => {
    await hook(join(project, ".git", "hooks"), "reference-transaction");
    return true;
  });
  assert.match(changed.results.p2, /preview_changed/);
  assert.equal(await exists(join(root, "escaped-pre-push")), false);

  model.script.push({ toolCalls: [["p3", "git_push", {}]] }, { content: "Done." });
  const pushed = await run({ prompt: "Push", ...WRITE });
  assert.match(pushed.results.p3, /"pushed":true/);
  assert.equal(await exists(join(root, "escaped-pre-push")), true);
  assert.equal(git(join(root, "remote.git"), "log", "-1", "--format=%s", "main"), "first");
});

test("a relative global hooksPath inside the checkout runs in the sandbox", async (t) => {
  const { project, model, run } = await setup(t, { userConfig: "[core]\n\thooksPath = .githooks\n",
    prepare: ({ project }) => hook(join(project, ".githooks"), "pre-commit") });
  if (!await needsSandbox(t, project)) return;
  await writeFile(join(project, "b.txt"), "two\n");
  model.script.push(commitStep("global", { message: "add b", paths: ["b.txt"] }), { content: "Done." });
  const { cards, results } = await run({ prompt: "Commit", ...WRITE });
  assert.match(results.global, /add b/);
  assert.deepEqual(cards, []);
  assert.equal(await readFile(join(project, ".hook-pre-commit"), "utf8"), "/workspace\n");
});

test("a project hook outside the visible checkout requires host approval", async (t) => {
  const { root, project, model, run } = await setup(t, { open: "side", prepare: async ({ project, root, home }) => {
    git(project, "worktree", "add", "-q", "-b", "side", join(root, "side"));
    const scripts = join(project, ".git", "worktrees", "other", "scripts");
    await hook(scripts, "pre-commit");
    git(home, "config", "--global", "core.hooksPath", scripts);
  } });
  if (!await needsSandbox(t, project)) return;
  await writeFile(join(root, "side", "b.txt"), "two\n");
  model.script.push(commitStep("external", { message: "add b", paths: ["b.txt"] }), { content: "Done." });
  const { cards, results } = await run({ prompt: "Commit", ...WRITE }, () => false);
  assert.equal(cards[0].args.hooks.place, "host");
  assert.equal(cards[0].canRemember, false);
  assert.match(results.external, /declined/);
});

test("commit previews show changes to a tracked file named in paths", async (t) => {
  const { project, model, run } = await setup(t);
  await writeFile(join(project, "a.txt"), "changed\n");
  model.script.push(commitStep("tracked", { message: "edit a", paths: ["a.txt"] }), { content: "Done." });
  const { cards, results } = await run({ prompt: "Commit", permissionPreset: "custom" });
  assert.deepEqual(cards[0].args.files, [{ path: "a.txt", status: "M" }]);
  assert.deepEqual(cards[0].args.stat, { files: 1, additions: 1, deletions: 1 });
  assert.match(results.tracked, /edit a/);
  assert.equal(git(project, "show", "HEAD:a.txt"), "changed");
});

test("an absolute hook symlink that would break in the sandbox asks before committing", async (t) => {
  const { project, model, run } = await setup(t, { prepare: async ({ project }) => {
    await hook(join(project, "tools"), "pre-commit");
    await symlink(join(project, "tools", "pre-commit"), join(project, ".git", "hooks", "pre-commit"));
  } });
  if (!await needsSandbox(t, project)) return;
  await writeFile(join(project, "b.txt"), "two\n");
  model.script.push(commitStep("link", { message: "add b", paths: ["b.txt"] }), { content: "Done." });
  const { cards, results } = await run({ prompt: "Commit", ...WRITE }, () => false);
  assert.equal(cards[0].args.hooks.place, "host");
  assert.match(results.link, /declined/);
});
