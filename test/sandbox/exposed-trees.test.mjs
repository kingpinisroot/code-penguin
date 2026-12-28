// What the project hides stays hidden in every other host folder a sandboxed command can see.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { bash } from "../../src/tools/bash.ts";

const skip = process.platform !== "linux" || process.arch !== "x64";
const hostEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const host = (cwd, ...args) => execFileSync("git", args, { cwd, env: hostEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (cwd, message = "base") =>
  host(cwd, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", message);
const HIDDEN = "private placeholder";
const SHOWN = "ordinary";

/** Create files from `path: text`; `{ link }` is a hard link to another path of the same folder or to an absolute one. */
function write(root, tree) {
  for (const [name, entry] of Object.entries(tree)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (typeof entry === "string") fs.writeFileSync(file, entry);
    else if (entry.link) fs.linkSync(path.resolve(root, entry.link), file);
    else fs.symlinkSync(entry.symlink, file);
  }
}

async function setup(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-exposed-")));
  // The rules also protect folders in the account's home.
  const saved = process.env.HOME;
  process.env.HOME = path.join(temp, "account");
  fs.mkdirSync(process.env.HOME);
  t.after(() => {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    execFileSync("chmod", ["-R", "u+rwX", temp]);
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const workspace = path.join(temp, "home", "project");
  fs.mkdirSync(workspace, { recursive: true });
  const probe = await new SandboxManager("workspace-write", [], workspace).diagnose();
  if (probe.status !== "available") t.skip(probe.detail);
  return { temp, home: path.dirname(workspace), workspace };
}

const sandboxFor = (workspace, { mode = "workspace-write", deny = [], read = [], runtimes = [] } = {}) =>
  new SandboxManager(mode, deny, workspace, [], "blocked", undefined, true, runtimes, read);

/** Those of `files` whose contents a command can read. */
async function readable(sandbox, workspace, files) {
  const result = await bash({ command: `for file in ${files.map((file) => `'${file}'`).join(" ")}; do test -n "$(cat "$file" 2>/dev/null)" && echo "$file"; done; true` },
    { workspace, sandbox });
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout.split("\n").filter(Boolean);
}

test("protected names and hard-linked aliases stay hidden in approved read roots", { skip }, async (t) => {
  const { temp, home, workspace } = await setup(t);
  const shared = path.join(temp, "shared"), second = path.join(temp, "second");
  write(temp, { "elsewhere/file": SHOWN, "account/.ssh/id": HIDDEN, "account/.config/tool/sign-in": HIDDEN });
  write(workspace, { ".env": HIDDEN, "both": SHOWN, "linked-out": { link: path.join(temp, "elsewhere/file") }, ".aws/key": HIDDEN });
  write(shared, {
    "notes": SHOWN, ".env.example": SHOWN, ".env": HIDDEN, "deep/er/.env.local": HIDDEN, "deep/.ssh/id": HIDDEN, "custom.conf": HIDDEN,
    "alias-own": { link: ".env" }, "alias-folder": { link: "deep/.ssh/id" }, "alias-project": { link: path.join(workspace, ".env") },
    "alias-project-folder": { link: path.join(workspace, ".aws/key") }, "alias-account": { link: path.join(temp, "account/.ssh/id") },
    "alias-config": { link: path.join(temp, "account/.config/tool/sign-in") },
    "from-store": { link: path.join(temp, "elsewhere/file") }, "one": SHOWN, "two": { link: "one" }, "across": SHOWN,
  });
  write(second, { "across": { link: path.join(shared, "across") } });
  execFileSync("mkfifo", [path.join(shared, "pipe")]);
  const names = ["notes", ".env.example", "one", "two", "across", "from-store", ".env", "deep/er/.env.local", "deep/.ssh/id", "custom.conf",
    "alias-own", "alias-folder", "alias-project", "alias-project-folder", "alias-account", "alias-config"].map((name) => path.join(shared, name));
  for (const mode of ["workspace-write", "read-only"]) {
    const sandbox = sandboxFor(workspace, { mode, deny: ["custom.conf"], read: [shared, second] });
    assert.deepEqual(await readable(sandbox, workspace, [...names, path.join(second, "across")]),
      [...names.slice(0, 6), path.join(second, "across")]);
    const pipe = await bash({ command: `test ! -p '${shared}/pipe'` }, { workspace, sandbox });
    assert.equal(pipe.exitCode, 0, pipe.stderr);
  }
  // A read root around the project shows the project a second time, and further names of what the project hides.
  write(home, { "neighbour/.env": HIDDEN, "neighbour/file": SHOWN, "copy-of-project-secret": { link: path.join(workspace, ".env") },
    "project-link": { link: path.join(workspace, "both") } });
  const around = sandboxFor(workspace, { read: [home] });
  const all = ["both", ".env", "linked-out"].flatMap((name) => [path.join(workspace, name), name]);
  assert.deepEqual(await readable(around, workspace, [...all, `${home}/neighbour/.env`, `${home}/neighbour/file`,
    `${home}/copy-of-project-secret`, `${home}/project-link`]), [`${home}/neighbour/file`, `${home}/project-link`],
  "a link that leads out of the project hides the file in the project, wherever the project shows, but not the approved name next to it");
});

test("packages that pnpm, Bun or uv linked from a store work as read roots and runtimes, also with the project's own links to it", { skip }, async (t) => {
  const { temp, workspace } = await setup(t);
  // The store is approved nowhere. The project uses it as well, where the stricter rule for the project stays.
  write(temp, { "store/index": SHOWN, "store/python": "#!/bin/sh\necho started\n", "store/lib": SHOWN });
  fs.chmodSync(path.join(temp, "store/python"), 0o755);
  write(temp, { "venv/bin/python": { link: "store/python" }, "venv/lib/site.py": { link: "store/lib" }, "server/package.json": "{}",
    "server/tool": { link: "store/python" }, "server/index.js": { link: "store/index" } });
  write(workspace, { "node_modules/package/index.js": { link: path.join(temp, "store/index") } });
  const files = ["venv/lib/site.py", "server/index.js"].map((name) => path.join(temp, name));
  const sandbox = sandboxFor(workspace, { read: [path.join(temp, "venv")], runtimes: [path.join(temp, "server/tool")] });
  assert.deepEqual(await readable(sandbox, workspace, [...files, "node_modules/package/index.js"]), files);
  const run = await bash({ command: `tool && '${temp}/venv/bin/python'` }, { workspace, sandbox });
  assert.deepEqual([run.stdout, run.stderr], ["started\nstarted\n", ""]);
  // A protected folder that cannot be looked through could hold a further name of any of these files.
  if (process.getuid() === 0) return;
  write(temp, { "venv/.ssh/id": HIDDEN, "venv/alias": { link: "venv/.ssh/id" } });
  fs.chmodSync(path.join(temp, "venv/.ssh"), 0o000);
  assert.deepEqual(await readable(sandbox, workspace, [...files, path.join(temp, "venv/alias")]), []);
});

test("the Git folders of a linked worktree hide protected names and aliases, and keep working", { skip }, async (t) => {
  const { temp, workspace: main } = await setup(t);
  host(main, "init", "-q", "-b", "main");
  commit(main);
  const workspace = path.join(temp, "chat");
  host(main, "worktree", "add", "-q", "-b", "chat", workspace);
  write(workspace, { ".env": HIDDEN });
  write(temp, { "elsewhere/file": HIDDEN });
  const common = path.join(main, ".git"), admin = path.join(common, "worktrees/chat");
  write(common, { ".env": HIDDEN, "deep/.npmrc": HIDDEN, "alias": { link: path.join(workspace, ".env") }, "own-alias": { link: ".env" },
    "outside": { link: path.join(temp, "elsewhere/file") }, "note": SHOWN });
  write(admin, { ".env.local": HIDDEN, "alias": { link: path.join(common, "deep/.npmrc") }, "note": SHOWN });
  const files = [".env", "deep/.npmrc", "alias", "own-alias", "outside", "worktrees/chat/.env.local", "worktrees/chat/alias", "note", "worktrees/chat/note"]
    .map((name) => path.join(common, name));
  for (const mode of ["workspace-write", "read-only"]) {
    const sandbox = sandboxFor(workspace, { mode });
    assert.deepEqual(await readable(sandbox, workspace, files), files.slice(-2), mode);
    const log = await bash({ command: "git log -1 --format=%s" }, { workspace, sandbox });
    assert.equal(log.stdout.trim(), "base", log.stderr);
    assert.equal(log.stderr, "");
  }
  // Names in the object store follow the same rules: no layout makes a link harmless.
  const object = path.join(common, "objects/ab", "c".repeat(38));
  write(common, { [path.relative(common, object)]: { link: path.join(workspace, ".env") } });
  const sandbox = sandboxFor(workspace);
  assert.deepEqual(await readable(sandbox, workspace, [object]), []);
  const failed = await bash({ command: "exit 3" }, { workspace, sandbox });
  assert.match(failed.stderr, /Git history in "\/workspace" may be unavailable/);
});

test("runtime packages hide aliases at every destination and are refused with protected names", { skip }, async (t) => {
  const { temp, workspace } = await setup(t);
  write(temp, { "elsewhere/file": SHOWN, "account/.ssh/id": HIDDEN });
  write(workspace, { ".env": HIDDEN });
  // A dependency linked from elsewhere is mounted under a second name.
  const tool = path.join(temp, "pack/tool");
  write(temp, { "pack/tool": "#!/bin/sh\n", "pack/package.json": '{"dependencies":{"dep":"1"}}', "pack/alias": { link: path.join(workspace, ".env") },
    "store/dep/package.json": "{}", "store/dep/index.js": SHOWN, "store/dep/alias": { link: path.join(temp, "account/.ssh/id") },
    "store/dep/linked": { link: path.join(temp, "elsewhere/file") }, "store/dep/one": SHOWN, "store/dep/two": { link: "store/dep/one" } });
  fs.mkdirSync(path.join(temp, "pack/node_modules"));
  fs.symlinkSync(path.join(temp, "store/dep"), path.join(temp, "pack/node_modules/dep"));
  fs.chmodSync(tool, 0o755);
  const files = ["store/dep/index.js", "store/dep/two", "store/dep/linked", "pack/node_modules/dep/index.js", "pack/node_modules/dep/one", "pack/alias", "store/dep/alias",
    "pack/node_modules/dep/alias"].map((name) => path.join(temp, name));
  const sandbox = sandboxFor(workspace, { runtimes: [tool] });
  assert.deepEqual(await readable(sandbox, workspace, files), files.slice(0, 5));
  const failed = await bash({ command: "exit 3" }, { workspace, sandbox });
  assert.match(failed.stderr, /2 files below ".*" are hidden because they are other names \(hard links\) of protected files/);
  write(temp, { "store/dep/.env": HIDDEN });
  await assert.rejects(bash({ command: "true" }, { workspace, sandbox }), /runtime path is protected/);
  // The owner names this file itself, so its further names do not matter unless one of them is protected.
  const single = path.join(temp, "bin/proxy"), secret = path.join(temp, "bin/secret");
  write(temp, { "bin/proxy": "#!/bin/sh\necho granted\n", "other/proxy": { link: single }, "bin/secret": { link: path.join(workspace, ".env") } });
  fs.chmodSync(single, 0o755);
  const run = await bash({ command: "proxy" }, { workspace, sandbox: sandboxFor(workspace, { runtimes: [single] }) });
  assert.equal(run.stdout.trim(), "granted", run.stderr);
  fs.chmodSync(secret, 0o755);
  await assert.rejects(bash({ command: "true" }, { workspace, sandbox: sandboxFor(workspace, { runtimes: [secret] }) }),
    /approved file is another name of a protected file/);
});

test("a runtime package around the repository does not show again what the Git mounts hide", { skip }, async (t) => {
  const { temp, workspace: main } = await setup(t);
  host(main, "init", "-q", "-b", "main");
  host(main, "remote", "add", "origin", "https://someone:placeholder@example.invalid/o/r.git");
  write(main, { "package.json": "{}", "tool": "#!/bin/sh\necho granted\n" });
  fs.chmodSync(path.join(main, "tool"), 0o755);
  commit(main);
  const workspace = path.join(temp, "chat");
  host(main, "worktree", "add", "-q", "-b", "chat", workspace);
  host(main, "worktree", "add", "-q", "-b", "other", path.join(temp, "other"));
  const result = await bash({ command: `tool; cat '${main}/.git/config'; ls '${main}/.git/worktrees'; git -c user.name=t -c user.email=t@e commit -q --allow-empty -m next && git log -1 --format=%s` },
    { workspace, sandbox: sandboxFor(workspace, { runtimes: [path.join(main, "tool")] }) });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /placeholder/, "the configuration stays the sanitized copy");
  assert.deepEqual(result.stdout.split("\n").filter((line) => ["granted", "chat", "other", "next"].includes(line)), ["granted", "chat", "next"]);
});

test("a dependency link to the repository's Git folder shows nothing its own mount hides", { skip }, async (t) => {
  const { temp, workspace: main } = await setup(t);
  host(main, "init", "-q", "-b", "main");
  host(main, "remote", "add", "origin", `https://someone:${HIDDEN.replace(" ", "-")}@example.invalid/o/r.git`);
  commit(main);
  const workspace = path.join(temp, "chat"), common = path.join(main, ".git"), alias = path.join(main, "node_modules/dep");
  host(main, "worktree", "add", "-q", "-b", "chat", workspace);
  host(main, "worktree", "add", "-q", "-b", "other", path.join(temp, "other"));
  write(common, { "worktrees/other/note": HIDDEN, "modules/library/note": HIDDEN, "note": SHOWN });
  write(main, { "tools/pack/package.json": '{"dependencies":{"dep":"1"}}', "tools/pack/tool": "#!/bin/sh\necho granted\n", "node_modules/plain": SHOWN });
  fs.chmodSync(path.join(main, "tools/pack/tool"), 0o755);
  fs.symlinkSync("../.git", alias);
  const hidden = ["worktrees/other/note", "worktrees/other/HEAD", "worktrees/chat/HEAD", "modules/library/note", "logs/HEAD", "config"];
  for (const mode of ["workspace-write", "read-only"]) {
    const sandbox = sandboxFor(workspace, { mode, runtimes: [path.join(main, "tools/pack/tool")] });
    assert.deepEqual(await readable(sandbox, workspace, [...hidden, "note", "HEAD"].map((name) => path.join(alias, name))),
      ["note", "HEAD"].map((name) => path.join(alias, name)), mode);
    assert.deepEqual(await readable(sandbox, workspace, ["worktrees/other/note", "worktrees/chat/HEAD", "modules/library/note", "note"].map((name) => path.join(common, name))),
      ["worktrees/chat/HEAD", "note"].map((name) => path.join(common, name)), mode);
    const used = await bash({ command: "tool && git log -1 --format=%s" }, { workspace, sandbox });
    assert.equal(used.stdout, "granted\nbase\n", used.stderr);
  }
  // A link to another worktree's own folder has nothing left to show.
  fs.rmSync(alias);
  for (const [target, expected] of [["../.git/worktrees", ""], ["../.git/worktrees/other", undefined]]) {
    fs.symlinkSync(target, alias);
    const attempt = bash({ command: `cat '${alias}'/note '${alias}'/other/note 2>/dev/null; true` }, { workspace, sandbox: sandboxFor(workspace, { runtimes: [path.join(main, "tools/pack/tool")] }) });
    if (expected === undefined) await assert.rejects(attempt, /runtime is inside a protected directory/);
    else assert.equal((await attempt).stdout, expected);
    fs.rmSync(alias);
  }
});

test("a protected symlink or an unreadable folder next to the project is refused or hidden", { skip }, async (t) => {
  const { temp, workspace } = await setup(t);
  const shared = path.join(temp, "shared");
  write(shared, { "notes": SHOWN, "closed/.env": HIDDEN, "closed/file": SHOWN });
  const files = ["notes", "closed/.env", "closed/file"].map((name) => path.join(shared, name));
  const sandbox = sandboxFor(workspace, { read: [shared] });
  if (process.getuid() !== 0) {
    // Its names cannot be listed, but a file with a known name could be opened.
    for (const mode of [0o100, 0o000, 0o400]) {
      fs.chmodSync(path.join(shared, "closed"), mode);
      assert.deepEqual(await readable(sandbox, workspace, files), files.slice(0, 1), mode.toString(8));
    }
    fs.chmodSync(path.join(shared, "closed"), 0o700);
  }
  write(shared, { ".npmrc": { symlink: "notes" } });
  await assert.rejects(bash({ command: "true" }, { workspace, sandbox }), (error) =>
    error.kind === "setup-failed" && error.message.includes(`Protected path is a symlink, so the sandbox cannot hide what it leads to: ${shared}/.npmrc`));
});

test("an approved file is refused when another of its names lies in a protected folder, wherever that is", { skip }, async (t) => {
  const { temp, workspace } = await setup(t);
  const bin = path.join(temp, "bin"), shared = path.join(temp, "shared");
  write(temp, { "account/.ssh/id": HIDDEN, "store/tool": "#!/bin/sh\necho granted\n", "shared/note": SHOWN });
  // The account's own folders are walked by nobody; the store is an ordinary folder nobody approved.
  write(bin, { "notes": { link: path.join(temp, "account/.ssh/id") }, "tool": { link: path.join(temp, "store/tool") },
    "single": SHOWN, "first": SHOWN, "second": { link: "first" } });
  fs.chmodSync(path.join(bin, "tool"), 0o755);
  fs.chmodSync(path.join(bin, "notes"), 0o755);
  const [notes, tool, single, first] = ["notes", "tool", "single", "first"].map((name) => path.join(bin, name));
  for (const mode of ["workspace-write", "read-only"]) {
    for (const grant of [{ read: [notes] }, { runtimes: [notes] }, { read: [shared, notes] }]) {
      await assert.rejects(bash({ command: "true" }, { workspace, sandbox: sandboxFor(workspace, { mode, ...grant }) }), (error) =>
        error.kind === "setup-failed" && error.message.includes(`An approved file is another name of a protected file: ${notes}`), `${mode} ${JSON.stringify(grant)}`);
    }
    const run = await bash({ command: "tool" }, { workspace, sandbox: sandboxFor(workspace, { mode, read: [single, first], runtimes: [tool] }) });
    assert.equal(run.stdout, "granted\n", run.stderr);
  }
  if (process.getuid() === 0) return;
  // Next to a folder nobody can look through, only a file whose every name is known is safe.
  write(shared, { "closed/file": SHOWN });
  fs.chmodSync(path.join(shared, "closed"), 0o000);
  write(shared, { "third": { link: path.join(bin, "single") } });
  assert.deepEqual(await readable(sandboxFor(workspace, { read: [shared, single] }), workspace, [single]), [single]);
  for (const grant of [{ read: [shared, first] }, { read: [shared], runtimes: [tool] }]) {
    await assert.rejects(bash({ command: "true" }, { workspace, sandbox: sandboxFor(workspace, grant) }), (error) =>
      error.kind === "setup-failed" && error.message.includes(`${shared}/closed`) && error.message.includes(grant.runtimes ? tool : first));
  }
});

test("files of other worktrees and of submodules stay hidden under another name in a read root", { skip }, async (t) => {
  const { temp, workspace: main } = await setup(t);
  host(main, "init", "-q", "-b", "main");
  commit(main);
  const workspace = path.join(temp, "chat"), shared = path.join(temp, "shared"), common = path.join(main, ".git");
  host(main, "worktree", "add", "-q", "-b", "chat", workspace);
  host(main, "worktree", "add", "-q", "-b", "other", path.join(temp, "other"));
  write(temp, { "store/lib": SHOWN });
  write(common, { "worktrees/other/note": HIDDEN, "modules/library/note": HIDDEN, "modules/library/deep/er/note": HIDDEN });
  write(shared, { "other": { link: path.join(common, "worktrees/other/note") }, "module": { link: path.join(common, "modules/library/note") },
    "module-deep": { link: path.join(common, "modules/library/deep/er/note") }, "package/lib": { link: path.join(temp, "store/lib") }, "note": SHOWN });
  const files = ["other", "module", "module-deep", "package/lib", "note"].map((name) => path.join(shared, name));
  for (const mode of ["workspace-write", "read-only"]) {
    assert.deepEqual(await readable(sandboxFor(workspace, { mode, read: [shared] }), workspace, files), files.slice(-2), mode);
    for (const file of files.slice(0, 2)) {
      await assert.rejects(bash({ command: "true" }, { workspace, sandbox: sandboxFor(workspace, { mode, read: [file] }) }),
        /approved file is another name of a protected file/, `${mode} ${file}`);
    }
    // The worktree's own folder lies next to the hidden ones and is not one of them.
    const log = await bash({ command: "git log -1 --format=%s && git status --short" }, { workspace, sandbox: sandboxFor(workspace, { mode, read: [shared] }) });
    assert.equal(log.stdout, "base\n", log.stderr);
  }
  if (process.getuid() === 0) return;
  // The same for a folder of the repository that nobody can look through; a package might lie in it as well.
  write(common, { "closed/note": HIDDEN });
  write(shared, { "closed": { link: path.join(common, "closed/note") } });
  fs.chmodSync(path.join(common, "closed"), 0o000);
  assert.deepEqual(await readable(sandboxFor(workspace, { read: [shared] }), workspace, [...files, path.join(shared, "closed")]), files.slice(-1));
});

test("a file in a folder that cannot be read stays hidden under another name in a second read root", { skip: skip || process.getuid() === 0 }, async (t) => {
  const { temp, workspace } = await setup(t);
  const first = path.join(temp, "first"), second = path.join(temp, "second");
  write(temp, { "store/lib": SHOWN });
  write(first, { "closed/file": HIDDEN, "note": SHOWN });
  write(second, { "alias": { link: path.join(first, "closed/file") }, "package/lib": { link: path.join(temp, "store/lib") },
    "one": SHOWN, "two": { link: "one" }, "note": SHOWN });
  const files = ["alias", "package/lib", "one", "two", "note"].map((name) => path.join(second, name));
  // Without the closed folder in view nothing speaks against a package linked from a store.
  assert.deepEqual(await readable(sandboxFor(workspace, { read: [second] }), workspace, files), files);
  const sandbox = sandboxFor(workspace, { read: [first, second] });
  for (const mode of [0o000, 0o100, 0o400]) {
    fs.chmodSync(path.join(first, "closed"), mode);
    assert.deepEqual(await readable(sandbox, workspace, files), files.slice(2), mode.toString(8));
  }
  const failed = await bash({ command: "exit 3" }, { workspace, sandbox });
  assert.match(failed.stderr, /2 files below ".*second" are hidden because .*first\/closed" could not be looked through/);
  fs.chmodSync(path.join(first, "closed"), 0o700);
  assert.deepEqual(await readable(sandbox, workspace, files), files, "a folder that can be read again hides nothing");
});

test("thousands of further names of a protected file next to the project are hidden with few mounts", { skip }, async (t) => {
  const { temp, workspace } = await setup(t);
  const shared = path.join(temp, "shared");
  write(temp, { "account/.ssh/id": HIDDEN });
  write(shared, { "keep": SHOWN });
  // Folders holding only such links, as a package manager's cache creates them, and folders that hold other files too.
  for (let folder = 0; folder < 40; folder++) {
    const at = path.join(shared, folder % 2 ? "full" : "mixed", String(folder));
    fs.mkdirSync(at, { recursive: true });
    if (folder % 2 === 0) fs.writeFileSync(path.join(at, "local"), SHOWN);
    for (let file = 0; file < 60; file++) fs.linkSync(path.join(temp, "account/.ssh/id"), path.join(at, String(file)));
  }
  const sandbox = sandboxFor(workspace, { read: [shared] });
  const result = await bash({ command: `cat '${shared}/keep'; find '${shared}' -type f -size +0 -exec grep -l private {} + ; true` }, { workspace, sandbox });
  assert.equal(result.stdout, SHOWN, result.stderr);
});
