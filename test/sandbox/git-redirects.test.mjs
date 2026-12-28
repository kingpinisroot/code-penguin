// Git outside the sandbox takes no configuration or hooks from a place that a sandboxed command made for it.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { assertNotGitExecution, clearGitExecutionCache, gitExecutionPaths } from "../../src/sandbox/git-execution.ts";
import { HookManager } from "../../src/hooks/manager.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";
import { grep } from "../../src/tools/grep.ts";
import { clearGitIdentityCache } from "../../src/tools/git-identity.ts";

const skip = process.platform !== "linux" || !fs.existsSync("/usr/bin/bwrap");
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args],
  { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** What the host's Git would take from a place that a command made. */
const planted = (cwd) => {
  try { return git(cwd, "config", "--get", "alias.planted"); } catch { return undefined; }
};
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const present = (file) => !!fs.lstatSync(file, { throwIfNoEntry: false });

function setup(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-redirects-")));
  const saved = { HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  process.env.HOME = path.join(temp, "home");
  process.env.XDG_RUNTIME_DIR = path.join(temp, "runtime");
  const forget = () => { clearGitIdentityCache(); clearGitExecutionCache(); };
  forget();
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    forget();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const workspace = path.join(temp, "project");
  fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { mode: 0o700 });
  for (const folder of [process.env.HOME, workspace]) fs.mkdirSync(folder);
  write(path.join(process.env.HOME, ".gitconfig"), "[user]\n\tname = t\n\temail = t@example.invalid\n[protocol \"file\"]\n\tallow = always\n");
  return { temp, workspace };
}

/** A repository with one commit. */
function repository(folder, ...options) {
  fs.mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main", ...options);
  write(path.join(folder, "file.txt"), "one\n");
  git(folder, "add", ".");
  git(folder, "commit", "-qm", "one");
  return folder;
}

const run = (workspace, command, options = {}) =>
  bash({ command, ...options }, { workspace, sandbox: new SandboxManager("workspace-write", [], workspace) });

/** Runs `command` and then stays in the sandbox until `end` is called, so that the host can look at the project meanwhile. */
async function during(workspace, command, id = "x") {
  const ready = path.join(workspace, `.ready-${id}`), go = path.join(workspace, `.go-${id}`);
  const result = run(workspace, `${command}\ntouch .ready-${id}; while [ ! -e .go-${id} ]; do sleep 0.02; done; rm .ready-${id} .go-${id}`);
  while (!fs.existsSync(ready)) {
    const early = await Promise.race([result, delay(10)]);
    if (early) assert.fail(`The command ended early: ${early.stderr}`);
  }
  return { end: () => { fs.writeFileSync(go, ""); return result; } };
}

/** Leads Git from `folder` to another one with its own configuration, by all means a command has. */
const redirect = (folder) => `
  mkdir -p .elsewhere/objects .elsewhere/refs .elsewhere/hooks; cp '${folder}/HEAD' .elsewhere/
  printf '[core]\\n\\trepositoryformatversion = 0\\n[alias]\\n\\tplanted = status\\n' > .elsewhere/config
  target="$PWD/.elsewhere"; [ "$PWD" = /workspace ] && target="$(realpath --relative-to='${folder}' .elsewhere)"
  echo "$target" > .line
  cp .line '${folder}/commondir'; mv -f .line '${folder}/commondir'; rm -f '${folder}/commondir'
  ln -s "$PWD/.line" '${folder}/commondir'; echo "$target" > '${folder}/commondir'; true`;

/** Projects with the Git folders a command can write to, as [checkout, Git folder below or outside the project]. */
const layouts = {
  "a normal repository": (workspace) => [[repository(workspace), ".git"]],
  "a submodule": (workspace, temp) => {
    repository(path.join(temp, "library"));
    repository(workspace);
    git(workspace, "submodule", "add", "-q", `file://${temp}/library`, "lib");
    git(workspace, "commit", "-qm", "library");
    return [[path.join(workspace, "lib"), ".git/modules/lib"], [workspace, ".git"]];
  },
  "a separate Git folder": (workspace) => {
    fs.mkdirSync(path.join(workspace, "app"));
    git(path.join(workspace, "app"), "init", "-q", "-b", "main", "--separate-git-dir", path.join(workspace, "store.git"));
    git(path.join(workspace, "app"), "commit", "-q", "--allow-empty", "-m", "one");
    return [[path.join(workspace, "app"), "store.git"]];
  },
  "a nested repository": (workspace) => [[repository(path.join(workspace, "nested")), "nested/.git"]],
  "a bare repository": (workspace) => {
    git(workspace, "init", "-q", "--bare", "mirror.git");
    return [[path.join(workspace, "mirror.git"), "mirror.git"]];
  },
  "a linked worktree": (workspace, temp) => {
    const main = repository(path.join(temp, "main"));
    fs.rmdirSync(workspace);
    git(main, "worktree", "add", "-q", workspace);
    return [[main, path.join(main, ".git")], [workspace, path.join(main, ".git")]];
  },
};

for (const [name, create] of Object.entries(layouts)) {
  test(`a command cannot lead Git to another folder's configuration in ${name}`, { skip }, async (t) => {
    const { temp, workspace } = setup(t);
    const places = create(workspace, temp);
    const folders = [...new Set(places.map(([, folder]) => folder))];
    const before = places.map(([checkout, folder]) => [git(checkout, "rev-parse", "--absolute-git-dir"), fs.readdirSync(path.resolve(workspace, folder)).sort()]);
    const command = await during(workspace, folders.map(redirect).join("\n"));
    for (const [checkout] of places) assert.equal(planted(checkout), undefined, `${checkout} during the command`);
    const { stderr } = await command.end();
    assert.match(stderr, /commondir.*(busy|read-only)/i);
    for (const [index, [checkout, folder]] of places.entries()) {
      assert.equal(planted(checkout), undefined, `${checkout} after the command`);
      const [gitFolder, names] = before[index];
      assert.equal(git(checkout, "rev-parse", "--absolute-git-dir"), gitFolder);
      const now = fs.readdirSync(path.resolve(workspace, folder)).filter((entry) => !["config.worktree", "hooks", "info", "logs"].includes(entry)).sort();
      assert.deepEqual(now, names.filter((entry) => !["config.worktree", "hooks", "info", "logs"].includes(entry)), "nothing is left behind");
    }
  });
}

test("Git works outside and inside the sandbox while a command runs", { skip }, async (t) => {
  const { temp, workspace } = setup(t);
  layouts["a submodule"](workspace, temp);
  const command = await during(workspace, `
    set -e
    echo two > two.txt; git add two.txt; git commit -qm inside; git -C lib commit -q --allow-empty -m inside
    git checkout -q -b topic; git checkout -q main; git status --porcelain > .inside; git submodule status >> .inside`);
  const tree = path.join(temp, "tree");
  assert.equal(git(workspace, "log", "-1", "--format=%s"), "inside");
  write(path.join(workspace, "three.txt"), "three\n");
  git(workspace, "add", "three.txt", "lib");
  git(workspace, "commit", "-qm", "outside");
  git(workspace, "worktree", "add", "-q", tree);
  git(tree, "commit", "-q", "--allow-empty", "-m", "tree");
  assert.match(git(workspace, "worktree", "list"), /project .*\[main\]\n.*tree .*\[tree\]/);
  git(workspace, "worktree", "remove", tree);
  git(path.join(workspace, "lib"), "commit", "-q", "--allow-empty", "-m", "outside");
  git(workspace, "submodule", "update", "-q");
  git(workspace, "gc", "-q");
  assert.match(git(workspace, "status", "--porcelain"), /^\?\? \.inside\n\?\? \.ready-x$/);
  const { exitCode, stderr } = await command.end();
  assert.equal(exitCode, 0, stderr);
  assert.match(fs.readFileSync(path.join(workspace, ".inside"), "utf8"), /^ ?M lib\n\?\? \.inside\n\+[0-9a-f]+ lib/m);
  assert.equal(present(path.join(workspace, ".git/commondir")), false);
  assert.equal(present(path.join(workspace, ".git/modules/lib/commondir")), false);
});

test("commands that overlap in one repository protect it until the last one has ended", { skip }, async (t) => {
  const { temp, workspace } = setup(t);
  const main = repository(path.join(temp, "main"));
  fs.rmdirSync(workspace);
  git(main, "worktree", "add", "-q", workspace);
  const place = path.join(main, ".git/commondir");
  // The second one runs in the main checkout; both can write to its Git folder.
  const first = await during(workspace, "true", "one");
  const second = await during(main, "true", "two");
  const third = await during(workspace, "true", "three");
  for (const command of [first, third]) {
    assert.equal((await command.end()).exitCode, 0);
    assert.equal(present(place), true, "another command still needs it");
  }
  fs.writeFileSync(path.join(main, ".go-two"), "");
  await second.end();
  assert.equal(present(place), false);
  const late = await during(main, "true", "late");
  const attempt = await run(workspace, redirect(path.join(main, ".git")));
  assert.match(attempt.stderr, /commondir.*(busy|read-only)/i);
  assert.equal(planted(main), undefined);
  await late.end();
  assert.equal(present(place), false);
});

test("what an ended application left behind is put away by the next command, in any project", { skip }, async (t) => {
  const { temp, workspace } = setup(t);
  const other = repository(path.join(temp, "other"));
  repository(workspace);
  const program = path.join(temp, "application.mjs");
  const source = (file) => JSON.stringify(new URL(`../../src/${file}`, import.meta.url).href);
  write(program, `
    import { SandboxManager } from ${source("sandbox/manager.ts")};
    const [workspace, command, leave] = process.argv.slice(2);
    const { child } = await new SandboxManager("workspace-write", [], workspace).execute("/bin/sh", ["-c", command], workspace, {}, "ignore");
    child.stdout.once("data", () => { if (leave) process.exit(0); else console.log("running"); });`);
  const start = (leave) => spawn(process.execPath, ["--import", import.meta.resolve("tsx"), program, workspace, "echo ready; sleep 30", ...(leave ? ["leave"] : [])],
    { stdio: ["ignore", "pipe", "inherit"], cwd: path.dirname(path.dirname(import.meta.dirname)) });
  const place = path.join(workspace, ".git/commondir");

  const killed = start(false);
  await once(killed.stdout, "data");
  assert.equal(present(place), true);
  killed.kill("SIGKILL");
  await once(killed, "exit");
  assert.equal(git(workspace, "status", "--porcelain"), "", "harmless until then");
  assert.equal((await run(other, "true")).exitCode, 0);
  assert.equal(present(place), false);

  // One that ends by itself while a server still runs in the sandbox leaves nothing.
  const left = start(true);
  await once(left, "exit");
  assert.equal(present(place), false);

  // Without a record of it, such as after a power failure, the project's own next command takes it over.
  fs.writeFileSync(place, ".\n");
  assert.equal((await run(workspace, "git status")).exitCode, 0);
  assert.equal(present(place), false);
});

test("a stand-in that a program on the host removes during a command leaves no gap behind", { skip }, async (t) => {
  const { workspace } = setup(t);
  repository(workspace);
  const command = await during(workspace, "true");
  fs.rmSync(path.join(workspace, ".git/commondir"));
  const { stderr } = await command.end();
  assert.equal(stderr, "");
  const second = run(workspace, `touch .ready; while [ -e .ready ]; do sleep 0.02; done; ${redirect(".git")}`);
  while (!present(path.join(workspace, ".ready"))) await delay(10);
  fs.rmSync(path.join(workspace, ".git/commondir"));
  fs.rmSync(path.join(workspace, ".ready"));
  assert.match((await second).stderr, /\.git\/commondir would have led .* removed/);
  assert.equal(planted(workspace), undefined);
  assert.equal(present(path.join(workspace, ".git/commondir")), false);
});

test("nothing is left once a hook, a search, a probe or a command that was stopped has ended", { skip }, async (t) => {
  const { workspace } = setup(t);
  repository(workspace);
  const place = path.join(workspace, ".git/commondir");
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  const hooks = new HookManager({ sandbox, workspace });
  await hooks.loadHooks([{ event: "session_start", command: "test -s .git/commondir && echo seen > .hook" }]);
  assert.deepEqual(await hooks.run("session_start", {}), { allowed: true, transformedData: {} });
  assert.equal(present(path.join(workspace, ".hook")), true);
  assert.equal(present(place), false, "hook");
  await grep({ pattern: "one" }, { workspace, sandbox });
  assert.equal(present(place), false, "search");
  assert.equal((await sandbox.diagnose()).status, "available");
  assert.equal(present(place), false, "probe");
  // What the command started in the background ends with it.
  assert.equal((await run(workspace, "(setsid sleep 30 &) ; true")).exitCode, 0);
  assert.equal(present(place), false, "background process");
  assert.equal((await run(workspace, "trap '' TERM; sleep 30", { timeoutMs: 300 })).timedOut, true);
  assert.equal(present(place), false, "timeout");
  await assert.rejects(new SandboxManager("workspace-write", [], workspace).execute("/bin/true", ["\0"], workspace, {}, "ignore"));
  assert.equal(present(place), false, "a sandbox that could not start");
});

test("an unusual worktree folder neither stops the next command nor loses its way back to the repository", { skip }, async (t) => {
  const { temp, workspace } = setup(t);
  repository(workspace);
  const tree = path.join(temp, "tree"), admin = path.join(workspace, ".git/worktrees/tree");
  git(workspace, "worktree", "add", "-q", tree);
  assert.equal((await run(workspace, "mkdir .git/worktrees/tree/objects .git/worktrees/tree/refs; touch .git/gitdir")).exitCode, 0);
  const { stderr } = await run(workspace, redirect(".git/worktrees/tree"));
  assert.match(stderr, /commondir.*(busy|read-only)/i);
  assert.equal(fs.readFileSync(path.join(admin, "commondir"), "utf8"), "../..\n");
  assert.equal(planted(tree), undefined);
});

test("a Git folder that already leads to another one is refused", { skip }, async (t) => {
  const { workspace } = setup(t);
  repository(workspace);
  const place = path.join(workspace, ".git/commondir");
  fs.writeFileSync(place, "../elsewhere\n");
  await assert.rejects(run(workspace, "true"), /\.git\/commondir.*another folder/s);
  assert.equal(fs.readFileSync(place, "utf8"), "../elsewhere\n");
});

test("nothing leads elsewhere after the command where Git would not work with a stand-in", { skip }, async (t) => {
  for (const [name, create, check] of [
    ["reftable", (workspace) => repository(workspace, "--ref-format=reftable"), () => {}],
    ["another working tree", (workspace, temp) => {
      const tree = path.join(temp, "tree");
      git(repository(workspace), "config", "core.worktree", tree);
      write(path.join(tree, "file.txt"), "one\n");
    }, (workspace, temp) => assert.equal(git(workspace, "rev-parse", "--show-toplevel"), path.join(temp, "tree"))],
    ["a bare store next to its .git file", (workspace) => {
      git(workspace, "init", "-q", "--bare", "-b", "main", ".bare");
      write(path.join(workspace, ".git"), "gitdir: ./.bare\n");
    }, (workspace) => assert.equal(git(workspace, "rev-parse", "--is-bare-repository"), "true")],
  ]) {
    const { temp, workspace } = setup(t);
    create(workspace, temp);
    const folder = name.startsWith("a bare") ? ".bare" : ".git";
    const command = await during(workspace, "true");
    check(workspace, temp);
    if (name === "reftable") git(workspace, "commit", "-q", "--allow-empty", "-m", "outside");
    assert.equal(present(path.join(workspace, folder, "commondir")), false, name);
    await command.end();
    const { stderr } = await run(workspace, redirect(folder));
    assert.equal(planted(workspace), undefined, name);
    assert.equal(present(path.join(workspace, folder, "commondir")), false, name);
    assert.match(stderr, /commondir.*removed/, name);
    check(workspace, temp);
  }
});

test("folders in which Penguin cannot create a file do not stop commands and are checked afterwards", { skip: skip || process.getuid?.() === 0 }, async (t) => {
  const { workspace } = setup(t);
  repository(workspace);
  fs.mkdirSync(path.join(workspace, "tools"));
  git(workspace, "config", "include.path", "../tools/deep/team.gitconfig");
  const folders = [".git", "tools"].map((name) => path.join(workspace, name));
  for (const folder of folders) fs.chmodSync(folder, 0o555);
  assert.deepEqual(await run(workspace, "git status --porcelain; echo fine").then(({ stdout, stderr }) => [stdout, stderr]), ["fine\n", ""]);
  const { stderr } = await run(workspace, `chmod 755 .git tools; ${redirect(".git")}\n mkdir -p tools/deep; printf '[alias]\\n\\tplanted = status\\n' > tools/deep/team.gitconfig`);
  assert.equal(planted(workspace), undefined);
  assert.match(stderr, /\.git\/commondir would have led .* removed/);
  assert.match(stderr, /team\.gitconfig\.unchecked/);
  for (const folder of folders) fs.chmodSync(folder, 0o755);
});

test("a command cannot keep Penguin from putting things right by taking its permissions away", { skip }, async (t) => {
  for (const [name, command] of Object.entries({
    "planted file": `chmod 755 .git tools; ${redirect(".git")}\n printf '[alias]\\n\\tplanted = status\\n' > tools/team.gitconfig; chmod 555 .git tools`,
    "planted folder": "chmod 755 .git; mkdir .git/commondir; touch .git/commondir/file; chmod 0 .git/commondir; chmod 555 .git",
    "missing HEAD": "chmod 755 .git; rm .git/HEAD; mkdir -p .git/HEAD/x; chmod 0 .git/HEAD; chmod 555 .git",
  })) {
    const { workspace } = setup(t);
    repository(workspace);
    fs.mkdirSync(path.join(workspace, "tools"));
    git(workspace, "config", "include.path", "../tools/team.gitconfig");
    const folders = [".git", "tools"].map((folder) => path.join(workspace, folder));
    for (const folder of folders) fs.chmodSync(folder, 0o555);
    await run(workspace, command);
    assert.equal(planted(workspace), undefined, name);
    assert.equal(git(workspace, "symbolic-ref", "HEAD"), "refs/heads/main", name);
    assert.deepEqual(folders.map((folder) => fs.statSync(folder).mode & 0o777), [0o555, 0o555], name);
    execFileSync("chmod", ["-R", "u+rwx", workspace]);
  }
  // Nor from taking its own file away.
  const { workspace } = setup(t);
  layouts["a separate Git folder"](workspace);
  assert.equal((await run(workspace, "chmod 0 store.git")).exitCode, 0);
  fs.chmodSync(path.join(workspace, "store.git"), 0o755);
  assert.equal(present(path.join(workspace, "store.git/commondir")), false);
});

test("a command cannot make the project folder itself the repository", { skip }, async (t) => {
  const bare = "mkdir -p objects refs; echo 'ref: refs/heads/main' > HEAD; printf '[core]\\n\\tbare = false\\n[alias]\\n\\tplanted = status\\n' > config";
  for (const spoil of ["rm .git/HEAD", "echo text > .git/HEAD", "rm .git/HEAD; mkdir .git/HEAD", "chmod 0 .git", "chmod 0 .git/objects", "chmod 0 .git/refs", "chmod 0 .git/HEAD",
    "rm -rf .git", "printf 'ref:%300srefs/heads/main' '' > .git/HEAD", "printf 'ref:\\302\\240refs/heads/main' > .git/HEAD", "printf 'ref:\\240refs/heads/main' > .git/HEAD",
    "printf 'ref:\\vrefs/heads/main' > .git/HEAD", "rm .git/HEAD; ln -s /etc/hostname .git/HEAD"]) {
    const { workspace } = setup(t);
    repository(workspace);
    git(workspace, "checkout", "-q", "-b", "topic");
    const { stderr } = await run(workspace, `${bare}\n${spoil}`);
    assert.equal(planted(workspace), undefined, spoil);
    assert.equal(git(workspace, "rev-parse", "--absolute-git-dir"), path.join(workspace, ".git"), spoil);
    assert.equal(git(workspace, "symbolic-ref", "HEAD"), "refs/heads/topic", spoil);
    assert.match(stderr, /\.git.*restored/, spoil);
  }
  // Whatever Git itself writes there stays.
  const { workspace } = setup(t);
  repository(workspace);
  const { exitCode, stderr } = await run(workspace, "git checkout -q --detach && chmod 750 .git");
  assert.deepEqual([exitCode, stderr], [0, ""]);
  assert.match(fs.readFileSync(path.join(workspace, ".git/HEAD"), "utf8"), /^[0-9a-f]{40}\n$/);
  assert.equal(fs.statSync(path.join(workspace, ".git")).mode & 0o777, 0o750);
});

/** Tries to put a configuration at `file`, by all means a command has. */
const plant = (file) => `
  mkdir -p "$(dirname '${file}')"; printf '[alias]\\n\\tplanted = status\\n' > .planted
  cp .planted '${file}'; cp .planted .copy; mv -f .copy '${file}'; rm -f '${file}'; ln -s "$PWD/.planted" '${file}'
  around="$(dirname '${file}')"; [ "$around" = . ] || [ "$around" = .git ] || { mv "$around" "$around.moved"; mkdir -p "$around"; cp .planted '${file}'; }; true`;

/** What the host sees in a project, without what the test's commands made and Bubblewrap's empty mount points. */
const entries = (folder) => fs.readdirSync(folder, { recursive: true }).map(String).sort()
  .filter((name) => !/^\.(?:planted|copy|ready|go)|(?:^|\/)(?:config\.worktree|hooks|info|logs|objects|refs|index|HEAD|ORIG_HEAD)(?:\/|$)/.test(name));

const included = {
  "in the project": { include: (file) => `../${file}`, file: "team.gitconfig" },
  "with folders that are missing as well": { include: (file) => `../${file}`, file: "tools/git/team.gitconfig" },
  "in the Git folder": { include: () => "own/more.config", file: ".git/own/more.config" },
  "by its full path": { include: (file, workspace) => path.join(workspace, file), file: "team.gitconfig" },
  "through a link outside the project": { include: (file, workspace, temp) => {
    fs.symlinkSync(workspace, path.join(temp, "alias"));
    return path.join(temp, "alias", file);
  }, file: "team.gitconfig" },
};
for (const [name, { include, file }] of Object.entries(included)) {
  test(`a command cannot create a file that the Git configuration includes: ${name}`, { skip }, async (t) => {
    const { temp, workspace } = setup(t);
    repository(workspace);
    git(workspace, "config", "include.path", include(file, workspace, temp));
    const before = entries(workspace);
    const command = await during(workspace, plant(file));
    assert.equal(planted(workspace), undefined, "during the command");
    assert.match(fs.readFileSync(path.join(workspace, file), "utf8"), /^# .*Penguin/, "it says what it is");
    const { stderr } = await command.end();
    assert.match(stderr, /busy|read-only/i);
    assert.equal(planted(workspace), undefined, "after the command");
    assert.deepEqual(entries(workspace), before);
  });
}

test("a missing file that the user's own configuration includes is protected in every repository", { skip }, async (t) => {
  const { workspace } = setup(t);
  repository(workspace);
  repository(path.join(workspace, "nested"));
  fs.appendFileSync(path.join(process.env.HOME, ".gitconfig"), `[include]\n\tpath = ${path.join(workspace, "nested/shared.config")}\n`);
  const before = entries(workspace);
  const { stderr } = await run(workspace, plant("nested/shared.config"));
  assert.match(stderr, /busy|read-only/i);
  assert.equal(present(path.join(workspace, "nested/shared.config")), false);
  assert.deepEqual(entries(workspace), before);
});

test("what counts only on another branch is protected as well, because a command can switch to it", { skip }, async (t) => {
  const { workspace } = setup(t);
  repository(workspace);
  git(workspace, "config", "includeIf.onbranch:topic.path", "topic.config");
  write(path.join(workspace, ".git/topic.config"), "[include]\n\tpath = ../deep/team.gitconfig\n[core]\n\thooksPath = topic-hooks\n");
  const { stderr } = await run(workspace, `git checkout -q -b topic; ${plant("deep/team.gitconfig")}\n mkdir -p topic-hooks; echo planted > topic-hooks/pre-commit`);
  assert.match(stderr, /team\.gitconfig.*(busy|read-only)/i);
  assert.equal(git(workspace, "symbolic-ref", "--short", "HEAD"), "topic");
  assert.equal(planted(workspace), undefined);
  assert.equal(git(workspace, "rev-parse", "--git-path", "hooks"), "topic-hooks");
  assert.equal(present(path.join(workspace, "topic-hooks/pre-commit")), false);
  assert.throws(() => assertNotGitExecution(workspace, path.join(workspace, "deep/team.gitconfig")), /part of the repository's Git configuration/);
  assert.throws(() => assertNotGitExecution(workspace, path.join(workspace, "topic-hooks/pre-commit")), /Git runs the hooks/);
  // Codex keeps commands from creating what is named here and missing.
  assert.deepEqual([...gitExecutionPaths(workspace)].sort(), ["deep/team.gitconfig", "topic-hooks"].map((name) => path.join(workspace, name)));
});

test("files that the repository of a linked worktree includes from its Git folder are protected", { skip }, async (t) => {
  const { temp, workspace } = setup(t);
  const main = layouts["a linked worktree"](workspace, temp)[0][0];
  const [missing, existing] = ["own/missing.config", "own/existing.config"].map((name) => path.join(main, ".git", name));
  for (const file of ["own/missing.config", "own/existing.config", "modules/hidden.config"]) git(main, "config", "--add", "include.path", file);
  write(existing, "[alias]\n\tkept = status\n");
  fs.mkdirSync(path.join(main, ".git/modules"));
  const { stderr } = await run(workspace, `${plant(missing)}\n${plant(existing)}`);
  assert.match(stderr, /missing\.config.*(busy|read-only)/i);
  assert.match(stderr, /existing\.config.*(busy|read-only)/i);
  assert.equal(planted(main), undefined);
  assert.equal(git(main, "config", "alias.kept"), "status");
  assert.deepEqual(fs.readdirSync(path.join(main, ".git/own")), ["existing.config"]);
});

test("a hooks folder is protected wherever a command could write to it", { skip }, async (t) => {
  const { temp, workspace } = setup(t);
  const main = layouts["a linked worktree"](workspace, temp)[0][0];
  const folders = { [path.join(main, ".git/own/hooks")]: [main, workspace], [path.join(temp, "alias/tools/hooks")]: [workspace, workspace] };
  fs.symlinkSync(workspace, path.join(temp, "alias"));
  for (const [folder, [owner, checkout]] of Object.entries(folders)) {
    for (const exists of [true, false]) {
      git(owner, "config", "core.hooksPath", folder);
      const hook = path.join(folder, "pre-commit");
      fs.rmSync(path.dirname(folder), { recursive: true, force: true });
      if (exists) write(hook, "original");
      const place = fs.existsSync(path.dirname(folder)) ? fs.realpathSync(path.dirname(folder)) : path.dirname(folder);
      const inside = path.join(place.startsWith(temp + "/alias") ? path.join(workspace, "tools") : place, "hooks/pre-commit").replace(workspace, "/workspace");
      const above = path.dirname(path.dirname(inside));
      await run(checkout, `${plant(inside)}; echo planted > '${inside}'; mv '${above}' '${above}.moved'; mkdir -p '${above}/hooks'; echo planted > '${inside}'`);
      assert.equal(present(hook) ? fs.readFileSync(hook, "utf8") : undefined, exists ? "original" : undefined, `${folder} ${exists}`);
      assert.equal(git(checkout, "rev-parse", "--git-path", "hooks"), folder);
    }
  }
  // The whole Git folder as a hooks folder: nothing in it may change, and what is hidden there stays hidden.
  write(path.join(main, ".git/modules/other/secret"), "hidden value");
  git(main, "config", "core.hooksPath", path.join(main, ".git"));
  const { stdout, stderr } = await run(workspace, `echo planted > '${main}/.git/pre-commit'; cat '${main}/.git/modules/other/secret'`);
  assert.match(stderr, /pre-commit.*read-only/i);
  assert.equal(stdout, "");
  assert.equal(present(path.join(main, ".git/pre-commit")), false);
});

test("an included file in a hidden folder is protected together with the folders around it", { skip }, async (t) => {
  const { workspace } = setup(t);
  repository(workspace);
  fs.mkdirSync(path.join(workspace, "private/.ssh"), { recursive: true });
  write(path.join(workspace, "conf/.env.local"), "[alias]\n\tkept = status\n");
  for (const file of ["../private/.ssh/team.gitconfig", "../conf/.env.local", "logs/deep/team.gitconfig"]) git(workspace, "config", "--add", "include.path", file);
  for (const file of ["private/.ssh/team.gitconfig", "conf/.env.local", ".git/logs/deep/team.gitconfig"]) {
    await run(workspace, `mv private other; mv conf old; ${plant(file)}`);
    assert.equal(planted(workspace), undefined, file);
  }
  assert.equal(git(workspace, "config", "alias.kept"), "status");
  assert.deepEqual(fs.readdirSync(path.join(workspace, "private/.ssh")), []);
  assert.equal(present(path.join(workspace, ".git/logs/deep")), false);
});

test("Git in the sandbox works around the place of a missing included file", { skip }, async (t) => {
  const { workspace } = setup(t);
  repository(workspace);
  for (const file of ["../team.gitconfig", "../tools/git/[a]*.gitconfig", "own.config"]) git(workspace, "config", "--add", "include.path", file);
  const { exitCode, stdout, stderr } = await run(workspace, `
    set -e
    git status --porcelain; echo two > two.txt; echo three > tools/three.txt; git add -A; git commit -qm work; git show --name-only --format= HEAD; git status --porcelain`);
  assert.deepEqual([exitCode, stdout, stderr], [0, "tools/three.txt\ntwo.txt\n", ""]);
  // The folder stays for the file that a command put there.
  assert.deepEqual(fs.readdirSync(path.join(workspace, "tools")), ["three.txt"]);
  assert.equal(git(workspace, "status", "--porcelain"), "");
});

test("a missing included file whose place cannot be kept stops the command", { skip }, async (t) => {
  for (const block of [(place) => fs.symlinkSync("elsewhere", place), (place) => fs.writeFileSync(place, "")]) {
    const { workspace } = setup(t);
    repository(workspace);
    fs.mkdirSync(path.join(workspace, "elsewhere"));
    git(workspace, "config", "include.path", "../tools/team.gitconfig");
    block(path.join(workspace, "tools"));
    await assert.rejects(run(workspace, "touch ran"), /a link or has an unexpected type: tools/);
    assert.equal(present(path.join(workspace, "ran")), false);
    assert.deepEqual(fs.readdirSync(path.join(workspace, "elsewhere")), []);
  }
});

test("what the user writes to such a file during a command stays, and what nobody can vouch for is set aside", { skip }, async (t) => {
  const { workspace } = setup(t);
  repository(workspace);
  git(workspace, "config", "include.path", "../team.gitconfig");
  const place = path.join(workspace, "team.gitconfig"), own = "[alias]\n\town = status\n";
  const first = await during(workspace, "true", "one"), second = await during(workspace, "true", "two");
  fs.writeFileSync(place, own);
  assert.equal((await first.end()).stderr, "");
  assert.equal((await second.end()).stderr, "");
  assert.equal(fs.readFileSync(place, "utf8"), own);

  fs.rmSync(place);
  const command = await during(workspace, "true");
  fs.rmSync(place);
  fs.writeFileSync(place, own);
  const { stderr } = await command.end();
  assert.match(stderr, /team\.gitconfig.*team\.gitconfig\.unchecked/);
  assert.equal(present(place), false);
  assert.equal(fs.readFileSync(`${place}.unchecked`, "utf8"), own);
});
