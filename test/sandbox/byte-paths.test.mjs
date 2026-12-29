import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { requireHostGit } from "../../src/sandbox/host-git.ts";
import { fsPath, pathText } from "../../src/sandbox/path-bytes.ts";
import { resolveRuntimeVisibility } from "../../src/sandbox/runtime.ts";
import { compare, currentOutcome, referenceOutcome, sandboxFor } from "../fixtures/scan-compare.mjs";

const supported = process.platform === "linux" && process.arch === "x64";
const bytes = (...parts) => Buffer.concat(parts.map((part) => typeof part === "number" ? Buffer.of(part) : Buffer.from(part)));

function project(t) {
  const temp = fs.mkdtempSync(join(tmpdir(), "penguin-byte-paths-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const workspace = join(temp, "project");
  fs.mkdirSync(workspace);
  return workspace;
}

function fixtures(workspace) {
  for (const suffix of [0xfe, 0xff, "�"]) {
    const folder = bytes(workspace, "/d", suffix);
    fs.mkdirSync(folder);
    fs.writeFileSync(bytes(folder, "/.env"), "dummy");
    fs.writeFileSync(bytes(folder, "/keep"), "visible");
    fs.writeFileSync(bytes(workspace, "/.env.", suffix), "dummy");
  }
}

test("the worker emits distinct masks for invalid bytes and a literal replacement character", { skip: !supported }, async (t) => {
  const workspace = project(t);
  fixtures(workspace);
  const masks = ({ args }) => args.filter((_, index) => args[index - 1] === "/dev/null");
  const old = masks(await referenceOutcome(workspace));
  const current = masks(await currentOutcome(workspace));
  assert.equal(new Set(old).size, 2, "the frozen scanner aliases three different names");
  assert.equal(new Set(current).size, 6);
  assert.equal(current.length, 6);
});

test("Bubblewrap hides protected byte paths while ordinary files remain usable", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const sandbox = sandboxFor(workspace);
  const probe = await sandbox.diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  fixtures(workspace);
  await run(sandbox, workspace, String.raw`
for suffix in (b'\xfe', b'\xff', '�'.encode()):
    folder = b'd' + suffix
    assert open(folder + b'/keep', 'rb').read() == b'visible'
    masked(folder + b'/.env')
    masked(b'.env.' + suffix)
`);
});

async function run(sandbox, cwd, check) {
  const script = String.raw`
import os
def masked(file):
    try:
        assert open(file, 'rb').read() == b''
    except PermissionError:
        pass

def protected(file):
    try:
        open(file, 'ab').close()
        raise AssertionError('unexpectedly writable')
    except OSError as error:
        assert error.errno in (13, 30)
${check}
`;
  const { child, completion } = await sandbox.execute("/usr/bin/python3", ["-c", script], cwd, {}, "ignore", AbortSignal.timeout(15_000));
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdout.resume();
  assert.equal((await completion).code, 0, stderr);
}

test("path storage round trips every byte, malformed sequences and real surrogate pairs", () => {
  const inputs = [
    ...Array.from({ length: 256 }, (_, byte) => Buffer.of(byte)),
    bytes("à/𐂀/", 0xf0, 0x9f, "🌲", 0xff, "/�"),
    Buffer.from("eda080edb280c080f4908080", "hex"),
    Buffer.from("𐂀⚡💬�"),
  ];
  for (const raw of inputs) {
    const value = pathText(raw);
    assert.deepEqual(Buffer.from(fsPath(structuredClone(value))), raw);
  }
  assert.equal(new Set(inputs.map(pathText)).size, inputs.length);
  assert.throws(() => fsPath("\ud800"), /safely encode/);
  assert.throws(() => fsPath("\udcc3\udca9"), /safely encode/, "noncanonical 'é' must not alias valid UTF-8");
});

test("caller paths cannot supply internal byte escapes that Node would open as U+FFFD", { skip: !supported }, (t) => {
  const workspace = project(t);
  fs.writeFileSync(join(workspace, ".env"), "dummy");
  fs.symlinkSync(".env", join(workspace, "x�"));
  fs.writeFileSync(bytes(workspace, "/x", 0xff), "ordinary");
  fs.symlinkSync(bytes("x", 0xff), join(workspace, "ordinary"));
  const file = join(workspace, "x\udcff");
  assert.equal(fs.readlinkSync(file), ".env");
  assert.throws(() => sandboxFor(workspace, { deny: [file] }), /non-UTF-8/);
  for (const mode of ["workspace-write", "read-only", "off"]) {
    const sandbox = sandboxFor(workspace, { mode });
    for (const bad of [file, join(workspace, "x\ud800")]) {
      assert.equal(sandbox.isPathDenied(bad), true);
      assert.equal(sandbox.isToolPathDenied(bad), true);
      assert.throws(() => sandbox.assertPathAllowed(bad), /non-UTF-8/);
      assert.throws(() => sandbox.validateReadPath(bad), /non-UTF-8/);
      assert.throws(() => sandbox.validateWritePath(bad), /non-UTF-8/);
      assert.throws(() => sandbox.validateWorkspacePath(bad), /non-UTF-8/);
    }
    const ordinary = join(workspace, "ordinary");
    assert.equal(sandbox.isToolPathDenied(ordinary), false);
    sandbox.validateReadPath(ordinary);
    assert.equal(sandbox.validateWorkspacePath(ordinary).real, file);
  }
});

test("valid Unicode, including U+FFFD, gives exactly the frozen mount plan", { skip: !supported }, async (t) => {
  const workspace = project(t);
  for (const name of ["é", "e\u0301", "𐂀", "�", "ÿ", "tab\tand\nnewline"]) {
    fs.mkdirSync(join(workspace, name));
    fs.writeFileSync(join(workspace, name, ".env.🌲"), "dummy");
    fs.writeFileSync(join(workspace, name, "特別"), "dummy");
  }
  const { args } = await compare(workspace, { deny: ["特別"] });
  assert.equal(args.filter((part) => part === "/dev/null").length, 12);
});

test("hard links, special files, denied folders and aliases use the original bytes", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const probe = await sandboxFor(workspace).diagnose();
  const external = join(workspace, "../outside");
  fs.writeFileSync(external, "dummy");
  const directory = bytes(workspace, "/d", 0xff);
  fs.mkdirSync(directory);
  execFileSync("mkfifo", [join(workspace, "fifo")]);
  fs.renameSync(join(workspace, "fifo"), bytes(directory, "/fifo", 0xff));
  fs.mkdirSync(bytes(directory, "/.ssh"));
  fs.writeFileSync(bytes(directory, "/.ssh/file"), "dummy");
  fs.writeFileSync(bytes(directory, "/.env.example"), "example");
  fs.writeFileSync(bytes(directory, "/.env.example", 0xfe), "dummy");
  fs.linkSync(bytes(directory, "/.env.example", 0xfe), join(workspace, "alias"));
  fs.linkSync(external, bytes(directory, "/external", 0xfe));
  fs.linkSync(external, bytes(directory, "/external", 0xff));
  fs.linkSync(bytes(directory, "/.env.example"), bytes(directory, "/internal", 0xff));
  fs.writeFileSync(bytes(directory, "/custom"), "dummy");
  fs.writeFileSync(bytes(directory, "/plain"), "visible");
  fs.symlinkSync(directory, join(workspace, "work"));
  fs.mkdirSync(join(workspace, "d�"));
  fs.writeFileSync(join(workspace, "d�", "plain"), "decoy");
  const deniedLink = join(workspace, "../deny");
  fs.symlinkSync(bytes(directory, "/plain"), deniedLink);
  const options = { deny: [deniedLink, "custom"] };
  const { args } = await currentOutcome(workspace, options);
  assert.ok(args.includes(pathText(bytes("/workspace/d", 0xff, "/plain"))));
  assert.ok(!args.includes("/workspace/d�/plain"));
  assert.ok(args.includes(pathText(bytes("/workspace/d", 0xff, "/fifo", 0xff))));
  const sandbox = sandboxFor(workspace, options);
  assert.equal(sandbox.validateWorkspacePath(join(workspace, "work")).real, pathText(directory));
  fs.symlinkSync(bytes("d", 0xff, "/pending"), join(workspace, "pending"));
  assert.equal(sandbox.validateWorkspacePath(join(workspace, "pending")).real, pathText(bytes(directory, "/pending")));
  if (probe.status !== "available") return t.skip(probe.detail);
  await run(sandbox, join(workspace, "work"), String.raw`
assert os.getcwdb() == b'/workspace/d\xff'
import stat
assert not stat.S_ISFIFO(os.stat(b'fifo\xff').st_mode)
assert open('../d�/plain').read() == 'decoy'
assert open('.env.example').read() == 'example'
assert open(b'internal\xff').read() == 'example'
assert not os.path.exists('.ssh/file')
for file in (b'plain', b'custom', b'../alias', b'.env.example\xfe', b'external\xfe', b'external\xff'):
    masked(file)
open(b'new\xfe', 'w').close()
`);
  assert.ok(fs.existsSync(bytes(directory, "/new", 0xfe)));
});

test("a protected symlink under a raw name refuses the command without exposing contents", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const directory = bytes(workspace, "/d", 0xff);
  fs.mkdirSync(directory);
  fs.writeFileSync(bytes(directory, "/target"), "private dummy contents");
  fs.symlinkSync("target", bytes(directory, "/.env.", 0xfe));
  const sandbox = sandboxFor(workspace);
  assert.ok((await currentOutcome(workspace)).error.isWellFormed());
  await assert.rejects(sandbox.execute("/usr/bin/touch", ["ran"], workspace, {}, "ignore"), (error) =>
    error.kind === "setup-failed" && /Protected workspace path is a symlink/.test(error.message) &&
      error.message.isWellFormed() && !error.message.includes("private dummy"));
  assert.equal(fs.existsSync(join(workspace, "ran")), false);
});

test("a local clone at a byte path hides both loose and packed external hard links", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const sandbox = sandboxFor(workspace);
  const probe = await sandbox.diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  const origin = join(workspace, "../origin");
  const git = (...args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  git("init", "-q", origin);
  for (const message of ["packed", "loose"]) {
    git("-C", origin, "-c", "user.name=Dummy", "-c", "user.email=d@example.invalid", "commit", "-qm", message, "--allow-empty");
    if (message === "packed") git("-C", origin, "gc", "--quiet");
  }
  const head = git("-C", origin, "rev-parse", "HEAD");
  const object = join(".git/objects", head.slice(0, 2), head.slice(2));
  git("clone", "-q", origin, "repo");
  assert.equal(fs.statSync(join(workspace, "repo", object)).nlink, 2);
  const packs = fs.readdirSync(join(workspace, "repo/.git/objects/pack")).filter((name) => /\.(pack|idx)$/.test(name));
  assert.ok(packs.length >= 2);
  for (const name of packs) assert.equal(fs.statSync(join(workspace, "repo/.git/objects/pack", name)).nlink, 2);
  git("clone", "-q", "--no-hardlinks", origin, "independent");
  for (const suffix of [0xff, "�"]) {
    const repo = bytes(workspace, "/repo", suffix);
    const independent = bytes(workspace, "/independent", suffix);
    fs.renameSync(join(workspace, "repo"), repo);
    fs.renameSync(join(workspace, "independent"), independent);
    for (const mode of ["workspace-write", "read-only"]) await run(sandboxFor(workspace, { mode }), workspace, String.raw`
import subprocess
suffix = ${suffix === 0xff ? "b'\\xff'" : "'�'.encode()"}
assert subprocess.check_output(['git', 'log', '--format=%s'], cwd=b'independent' + suffix) == b'loose\npacked\n'
os.chdir(b'repo' + suffix)
assert subprocess.run(['git', 'log', '--format=%s'], capture_output=True).returncode != 0
for file in ${JSON.stringify([object, ...packs.map((name) => `.git/objects/pack/${name}`)])}:
    masked(file)
    protected(file)
`);
    fs.renameSync(repo, join(workspace, "repo"));
    fs.renameSync(independent, join(workspace, "independent"));
  }
});

test("Git discovery uses bounded asynchronous children and refreshes includes on each setup", { skip: !supported }, async (t) => {
  const workspace = project(t);
  for (let i = 0; i < 10; i++) execFileSync("git", ["init", "-q", `repo${i}`], { cwd: workspace });
  const config = join(workspace, "repo9/.git/config");
  for (const name of ["first", "next"]) fs.writeFileSync(join(workspace, name), "");
  const spawn = ChildProcess.prototype.spawn;
  const { executable } = requireHostGit();
  let running = 0, peak = 0;
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    if (options.file === executable && !options.args.includes("--file")) {
      peak = Math.max(peak, ++running);
      this.once("close", () => running--);
    }
    return spawn.call(this, options);
  });
  for (const name of ["first", "next"]) {
    fs.writeFileSync(config, `[include]\npath = ../../${name}\n`);
    const { args, error } = await currentOutcome(workspace);
    assert.ok(args, error);
    assert.equal(args.includes("/workspace/first"), name === "first");
    assert.equal(args.includes("/workspace/next"), name === "next");
  }
  assert.equal(peak, 2, "one child per checkout, at most two checkouts at once");
  assert.equal(running, 0);
});

test("raw checkout, hooks, includes and Git hard links are protected on every scan", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const sandbox = sandboxFor(workspace);
  const probe = await sandbox.diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  const repo = bytes(workspace, "/repo", 0xfe);
  fs.mkdirSync(repo);
  fs.mkdirSync(bytes(repo, "/.git"));
  for (const name of ["objects", "refs", "hooks"]) fs.mkdirSync(bytes(repo, "/.git/", name));
  fs.writeFileSync(bytes(repo, "/.git/HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(bytes(repo, "/.git/objects/.env"), "dummy");
  fs.writeFileSync(bytes(repo, "/.git/refs/.env.", 0xfe), "dummy");
  for (const suffix of [0xfe, 0xff, "�"]) {
    const hooks = bytes(repo, "/hooks", suffix);
    fs.mkdirSync(hooks);
    fs.writeFileSync(bytes(hooks, "/pre-commit"), "dummy");
    fs.writeFileSync(bytes(hooks, "/.env"), "dummy");
    fs.writeFileSync(bytes(repo, "/include", suffix), "[user]\nname = Dummy\n");
  }
  for (const suffix of [0xfe, 0xff]) {
    fs.writeFileSync(bytes(repo, "/.git/config"), bytes("[core]\nhooksPath = hooks", suffix, "\n[include]\npath = ../include", suffix, "\n"));
    await run(sandbox, workspace, String.raw`
os.chdir(b'repo\xfe')
suffix = bytes([${suffix}])
protected(b'.git/config')
masked(b'.git/objects/.env')
masked(b'.git/refs/.env.\xfe')
protected(b'.git/hooks/pre-commit')
protected(b'hooks' + suffix + b'/pre-commit')
protected(b'include' + suffix)
masked(b'hooks' + suffix + b'/.env')
assert b'/workspace/repo\xfe/hooks' + suffix in open('.git/config', 'rb').read()
open('hooks�/pre-commit', 'ab').close()
open('include�', 'ab').close()
`);
  }
  fs.linkSync(bytes(repo, "/hooks", 0xff, "/pre-commit"), bytes(workspace, "/alias", 0xfe));
  assert.match((await currentOutcome(workspace)).error, /Git metadata .*multiple hard links/);
});

test("Git data mounts cannot reveal moved files, folders or aliases in objects or refs", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const sandbox = sandboxFor(workspace, { deny: ["private.ini"] });
  const probe = await sandbox.diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  for (const name of ["api", "ui"]) {
    const folder = join(workspace, "packages", name);
    fs.mkdirSync(join(folder, ".ssh"), { recursive: true });
    for (const file of [".env", ".ssh/file", "private.ini"]) fs.writeFileSync(join(folder, file), "dummy");
    fs.writeFileSync(join(folder, "ordinary"), "visible");
    fs.linkSync(join(folder, ".env"), join(folder, "alias"));
    fs.linkSync(join(folder, ".ssh/file"), bytes(folder, "/alias", 0xff));
    fs.mkdirSync(join(folder, "ab"));
    fs.linkSync(join(folder, "private.ini"), join(folder, "ab", "c".repeat(38)));
    execFileSync("mkfifo", [join(folder, "fifo")]);
  }
  // The first command can rename an allowed parent while its denied children are mount points.
  await run(sandbox, workspace, `
os.mkdir('fake')
os.chdir('fake')
open('HEAD', 'w').write('ref: refs/heads/main\\n')
open('config', 'w').close()
os.rename('../packages/api', 'objects')
os.rename('../packages/ui', 'refs')
`);
  let previous = "fake";
  for (const name of ["fake", bytes("fake", 0xff), "ordinary"]) {
    if (name !== previous) fs.renameSync(bytes(workspace, "/", previous), bytes(workspace, "/", name));
    previous = name;
    await run(sandbox, workspace, String.raw`
import stat
os.chdir(next(name for name in os.listdir(b'.') if name != b'packages'))
for folder in (b'objects', b'refs'):
    os.chdir(folder)
    assert open('ordinary').read() == 'visible'
    assert os.listdir('.ssh') == []
    assert os.statvfs('.ssh').f_flag & os.ST_RDONLY
    assert not stat.S_ISFIFO(os.stat('fifo').st_mode)
    for file in (b'.env', b'private.ini', b'alias', b'alias\xff', b'ab/' + b'c'*38):
        masked(file)
        protected(file)
    os.chdir('..')
`);
  }
});

test("conditional Git includes, hooks and sanitized config cannot replace deny masks", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const sandbox = sandboxFor(workspace, { deny: ["./private", "fake/.git/config.worktree"] });
  const probe = await sandbox.diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  fs.mkdirSync(join(workspace, "private"));
  fs.writeFileSync(join(workspace, "private/file"), "dummy");
  fs.writeFileSync(join(workspace, ".env"), "dummy");
  fs.writeFileSync(join(workspace, "ordinary"), "[user]\nname = Dummy\n");
  await run(sandbox, workspace, String.raw`
import subprocess
subprocess.check_call(['git', 'init', '-q', 'fake'])
os.chdir('fake')
for file in ('../../.env', '../../private/file', '../../ordinary'):
    subprocess.check_call(['git', 'config', '--file', '.git/config', '--add', 'includeIf.gitdir:/nonexistent/.path', file])
subprocess.check_call(['git', 'config', '--file', '.git/config', 'core.hooksPath', '../private'])
open('.git/config.worktree', 'w').write('[user]\nname = Dummy\n')
`);
  await run(sandbox, workspace, String.raw`
masked('.env')
protected('.env')
assert os.listdir('private') == []
masked('fake/.git/config.worktree')
assert 'Dummy' in open('ordinary').read()
protected('ordinary')
`);
});

test("a clone object name never authorizes an unaccounted hard link", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const sandbox = sandboxFor(workspace);
  const probe = await sandbox.diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  const origin = join(workspace, "../origin");
  execFileSync("git", ["init", "-q", origin]);
  execFileSync("git", ["init", "-q", workspace]);
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: workspace });
  const loose = ".git/objects/ab/" + "c".repeat(38);
  const pack = ".git/objects/pack/pack-" + "0".repeat(40) + ".pack";
  for (const folder of [origin, workspace]) fs.mkdirSync(join(folder, ".git/objects/ab"));
  fs.writeFileSync(join(workspace, ".env"), "dummy");
  fs.linkSync(join(workspace, ".env"), join(workspace, loose));
  fs.writeFileSync(join(origin, loose), "different inode");
  fs.writeFileSync(join(workspace, ".env.local"), "dummy");
  fs.linkSync(join(workspace, ".env.local"), join(workspace, pack));
  fs.linkSync(join(workspace, pack), join(origin, pack));
  await run(sandbox, workspace, `
for file in ('${loose}', '${pack}'):
    masked(file)
    protected(file)
`);
});

test("plugin masks and runtime package inspection walk byte names even with a UTF-8 twin", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const stateDirectory = join(workspace, "../state");
  const plugin = join(stateDirectory, "plugins", "demo");
  fs.mkdirSync(plugin, { recursive: true });
  const sandbox = sandboxFor(workspace, { stateDirectory, pluginReadRoots: [plugin] });
  const probe = await sandboxFor(workspace).diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  fixtures(plugin);
  await run(sandbox, workspace, String.raw`
os.chdir(${JSON.stringify(plugin)})
for suffix in (b'\xfe', b'\xff', '�'.encode()):
    masked(b'd' + suffix + b'/.env')
    masked(b'.env.' + suffix)
    assert open(b'd' + suffix + b'/keep').read() == 'visible'
`);
  const runtime = join(workspace, "../runtime");
  fs.mkdirSync(runtime);
  fs.mkdirSync(join(runtime, "dir�"));
  const exe = join(runtime, "tool");
  fs.writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(join(runtime, "package.json"), "{}");
  const raw = bytes(runtime, "/dir", 0xff);
  fs.mkdirSync(raw);
  const inspect = () => resolveRuntimeVisibility([exe], sandbox.policy, {}, workspace);
  assert.equal((await inspect()).mounts[0].source, runtime);
  fs.writeFileSync(bytes(raw, "/.env"), "dummy");
  await assert.rejects(inspect(), /runtime path is protected/);
});

test("the workspace itself can resolve to a byte path beside a different valid directory", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const probe = await sandboxFor(workspace).diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  const raw = bytes(workspace, 0xff);
  fs.renameSync(workspace, raw);
  fs.symlinkSync(raw, workspace);
  fs.mkdirSync(workspace + "�");
  fs.writeFileSync(join(workspace + "�", "file"), "decoy");
  fs.writeFileSync(bytes(raw, "/file"), "visible");
  fs.writeFileSync(bytes(raw, "/.env"), "dummy");
  fs.writeFileSync(bytes(raw, "/private"), "dummy");
  for (const mode of ["read-only", "workspace-write"]) {
    const sandbox = sandboxFor(workspace, { mode, deny: ["./private"] });
    assert.equal(sandbox.validateWorkspacePath(workspace).real, pathText(raw));
    await run(sandbox, workspace, `
assert open('file').read() == 'visible'
masked('.env')
masked('private')
`);
  }
});

test("folding external hard links never merges byte directories or hides the working directory", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const store = join(workspace, "../store");
  fs.writeFileSync(store, "dummy");
  for (const suffix of [0xfe, 0xff, "�"]) {
    const folder = bytes(workspace, "/d", suffix);
    fs.mkdirSync(folder);
    for (let n = 0; n < 350; n++) fs.linkSync(store, bytes(folder, "/link", String(n)));
  }
  fs.symlinkSync(bytes("d", 0xff), join(workspace, "current"));
  const { args } = await currentOutcome(workspace, { cwd: join(workspace, "current") });
  assert.ok(args.includes("/workspace/d�"));
  assert.ok(args.includes(pathText(bytes("/workspace/d", 0xfe))));
  const cwd = pathText(bytes("/workspace/d", 0xff));
  assert.equal(args.filter((part) => part.startsWith(cwd + "/link")).length, 350);
  assert.equal(args.filter((part) => part === cwd).length, 1, "only the chdir argument");
});

test("the launcher refuses an unrepresentable command before Node can substitute another name", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const sandbox = sandboxFor(workspace);
  await assert.rejects(sandbox.execute("/usr/bin/touch", ["ran", pathText(bytes(0xff))], workspace, {}, "ignore"),
    (error) => error.kind === "setup-failed" && /non-UTF-8 command or argument/.test(error.message));
  for (const value of ["\ud800", "\udcff"]) {
    await assert.rejects(sandbox.execute("/usr/bin/touch", ["ran"], workspace, {}, "ignore", undefined, { TOOL_VALUE: value }),
      (error) => error.kind === "setup-failed" && /environment/.test(error.message));
  }
  assert.deepEqual(fs.readdirSync(workspace), []);
});

test("linked worktree pointers select the actual byte-named Git folders", { skip: !supported }, async (t) => {
  const workspace = project(t);
  const sandbox = sandboxFor(workspace);
  const probe = await sandbox.diagnose();
  if (probe.status !== "available") return t.skip(probe.detail);
  const common = bytes(join(workspace, "../store"), 0xff);
  const admin = bytes(common, "/worktrees/side", 0xfe);
  fs.mkdirSync(common);
  for (const name of ["objects", "refs", "hooks", "worktrees"]) fs.mkdirSync(bytes(common, "/", name));
  fs.mkdirSync(admin);
  fs.writeFileSync(bytes(common, "/HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(bytes(common, "/config"), "[core]\nrepositoryformatversion = 0\n");
  fs.writeFileSync(bytes(admin, "/HEAD"), "ref: refs/heads/side\n");
  fs.writeFileSync(bytes(admin, "/commondir"), "../..\n");
  fs.writeFileSync(bytes(admin, "/gitdir"), join(workspace, ".git") + "\n");
  fs.writeFileSync(join(workspace, ".git"), bytes("gitdir: ", admin, "\n"));
  await run(sandbox, workspace, String.raw`
admin = open('.git', 'rb').read().rstrip().split(b' ', 1)[1]
common = os.path.dirname(os.path.dirname(admin))
assert os.path.exists(admin + b'/HEAD')
protected(b'.git')
protected(admin + b'/commondir')
protected(admin + b'/gitdir')
protected(common + b'/config')
protected(common + b'/hooks/pre-commit')
`);
});
