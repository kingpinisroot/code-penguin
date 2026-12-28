import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { entryRules } from "../../src/sandbox/deny-rules.ts";
import { scanWorkspace } from "../../src/sandbox/workspace-scan.ts";
import { inlineScanner } from "../fixtures/inline-scanner.mjs";
import { referenceDenied } from "../fixtures/reference-linux-sandbox.ts";
import { compare, currentOutcome, referenceOutcome, sandboxFor } from "../fixtures/scan-compare.mjs";

const supported = process.platform === "linux" && process.arch === "x64";
const root = process.getuid?.() === 0;
let base, outside, server;
let projects = 0;

before(async () => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "penguin-scan-")));
  outside = path.join(base, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "file"), "outside");
  execFileSync("mkfifo", [path.join(outside, "fifo")]);
  server = createServer();
  await new Promise((resolve) => server.listen(path.join(outside, "socket"), resolve));
});
after(() => {
  server.close();
  execFileSync("chmod", ["-R", "u+rwX", base], { stdio: "ignore" });
  fs.rmSync(base, { recursive: true, force: true });
});

function project() {
  const workspace = path.join(base, `project-${projects++}`);
  fs.mkdirSync(workspace);
  return workspace;
}
const outsideFile = (name) => path.join(outside, name);

/**
 * Create entries from a description: a string is a file's text, `{ dir }` a folder, `{ link }` a symbolic link, `{ hard }`
 * a hard link (absolute, or to an earlier entry), `{ mode }` changes permissions afterwards.
 */
function build(workspace, tree) {
  const modes = [];
  for (const [name, entry] of Object.entries(tree)) {
    const target = path.join(workspace, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (typeof entry === "string") fs.writeFileSync(target, entry);
    else if (entry.link !== undefined) fs.symlinkSync(entry.link, target);
    else if (entry.hard) fs.linkSync(path.resolve(workspace, entry.hard), target);
    else fs.mkdirSync(target, { recursive: true });
    if (entry.mode !== undefined) modes.push([target, entry.mode]);
  }
  for (const [target, mode] of modes) fs.chmodSync(target, mode);
}
const dir = { dir: true };
const repository = (folder, { config = "[core]\n\trepositoryformatversion = 0\n" } = {}) => ({
  [`${folder}/HEAD`]: "ref: refs/heads/main\n", [`${folder}/objects`]: dir, [`${folder}/refs`]: dir,
  ...(config === undefined ? {} : { [`${folder}/config`]: config }),
});

const secrets = Object.fromEntries(["", "a/", "a/b/c/d/", "node_modules/pkg/", ".git/objects/ab/"].flatMap((folder) => [
  [`${folder}.env`, "secret"], [`${folder}.env.local`, "secret"], [`${folder}.env.example`, "visible"], [`${folder}.environment`, "visible"],
  [`${folder}.ssh/id`, "secret"], [`${folder}.npmrc`, "secret"], [`${folder}custom.conf`, "secret"], [`${folder}plain.txt`, "visible"],
]));

/** Name, tree, options, and what the outcome must contain: a mount argument or, for a refusal, the error. */
const cases = [
  ["an empty project", {}, {}, { mounts: "/workspace" }],
  ["protected names at several depths", secrets, { deny: ["custom.conf"] }, { mounts: "/workspace/a/b/c/d/custom.conf" }],
  ["protected paths, absolute and relative", { "a/secret/x": "1", "a/other": "1", "b/secret": "1" }, { deny: ["a/secret", "./b/secret"] },
    { mounts: "/workspace/b/secret" }],
  ["names that start with a tilde", { "~/.ssh/id": "1", "~/plain": "1", "~x/.config/y": "1", "~.config": "1", "a/~/z": "1" }, {}, { mounts: "/workspace/~/.ssh" }],
  ["ordinary and dangling symbolic links", { file: "1", one: { link: "file" }, two: { link: "/nowhere" }, three: { link: ".." } }, {}, { mounts: "/workspace" }],
  ["a protected symbolic link", { "a/.env": { link: "plain" } }, {}, { error: "Protected workspace path is a symlink: a/.env" }],
  ["a linked .git", { "sub/.git": { link: "../elsewhere" } }, {}, { error: "Git metadata in the project is a link" }],
  ["a linked .git, read-only", { "sub/.git": { link: "../elsewhere" } }, { mode: "read-only" }, { mounts: "/workspace" }],
  ["hard links that stay inside", { "a/one": "1", two: { hard: "a/one" }, "b/three": { hard: "a/one" } }, {}, { mounts: "/workspace" }],
  ["hard links that reach outside", { "a/one": { hard: () => outsideFile("file") }, two: "2" }, {}, { mounts: "/workspace/a/one" }],
  ["a hard link to a masked file", { ".env": "1", alias: { hard: ".env" } }, {}, { mounts: "/workspace/alias" }],
  ["a FIFO and a socket", { "a/pipe": { hard: () => outsideFile("fifo") }, sock: { hard: () => outsideFile("socket") } }, {}, { mounts: "/workspace/a/pipe" }],
  ["a repository", { ...repository(".git"), file: "1" }, {}, { mounts: "/workspace/.git" }],
  ["a repository, read-only", repository(".git"), { mode: "read-only" }, { mounts: "/workspace" }],
  ["nested, bare and worktree repositories", { ...repository(".git"), ...repository("a/b/.git"), ...repository("bare.git"), ...repository("hidden", { config: undefined }),
    ".git/worktrees/w/HEAD": "x", ".git/worktrees/w/commondir": "../..\n", ".git/worktrees/w/gitdir": "/nowhere/.git\n" }, {}, { mounts: "/workspace/.git/worktrees/w" }],
  ["the project is a bare repository", { HEAD: "ref: refs/heads/main\n", objects: dir, refs: dir, config: "" }, {}, { mounts: "/workspace/config" }],
  ["a .git file", { "sub/.git": "gitdir: ../nowhere\n" }, {}, { mounts: "/workspace/sub/.git" }],
  // Git itself has to answer here: only it knows the hooks folder of a checkout whose Git folder lies elsewhere.
  ["a .git file of a repository outside the project with its own hooks folder", { ...repository("../store-hooks", { config: "[core]\n\trepositoryformatversion = 0\n\thooksPath = myhooks\n" }),
    "x/.git": "gitdir: ../../store-hooks\n", "x/myhooks/pre-commit": "x", "x/file": "1" }, {}, { mounts: "/workspace/x/myhooks" }],
  ["a .git file with two links", { "sub/.git": "gitdir: ../nowhere\n", other: { hard: "sub/.git" } }, {}, { error: "Git metadata in the project has multiple hard links." }],
  ["a .git that is a FIFO", { "sub/.git": { hard: () => outsideFile("fifo") } }, {}, { mounts: "/workspace/sub/.git" }],
  ["a denied .git file", { "sub/.git": "gitdir: ../nowhere\n" }, { deny: [".git"] }, { mounts: "/workspace/sub/.git" }],
  ["a hard link into a hooks folder", { ...repository(".git"), ".git/hooks/pre-commit": "x", copy: { hard: ".git/hooks/pre-commit" } }, {}, { error: "Git metadata in the project has multiple hard links." }],
  ["the working directory is masked", { ".ssh/work/file": "1" }, { cwd: ".ssh/work" }, { error: "The command working directory is protected." }],
  ["a working directory next to a mask", { "a/work/file": "1", "a/.env": "1" }, { cwd: "a/work" }, { mounts: "/workspace/a/work" }],
  ["128 repositories", Object.assign({}, ...Array.from({ length: 128 }, (_, index) => repository(`r${index}`))), { mode: "read-only" }, { mounts: "/workspace" }],
  ["more than 128 repositories", Object.assign({}, ...Array.from({ length: 129 }, (_, index) => repository(`r${index}`))), {}, { error: "more than 128 Git repositories" }],
  ["the state directory in the project", { ".penguin/plugins/demo/x": "1", ".penguin/sessions/y": "1", z: "1" }, { state: ".penguin", plugins: [".penguin/plugins/demo"] },
    { mounts: "/workspace/.penguin" }],
  // The first error in the walk's order decides.
  ["two reasons to refuse", { "a/.env": { link: "x" }, "b/.git": { link: "x" } }, {}, { error: "a/.env" }],
  ["a masked working directory before another error", { ".ssh/x": "1", "z/.env": { link: "x" } }, { cwd: ".ssh" }, { error: "The command working directory is protected." }],
  ["another error before a masked working directory", { ".env": { link: "x" }, "z.conf/x": "1" }, { cwd: "z.conf", deny: ["z.conf"] }, { error: "is a symlink: .env" }],
  ...(root ? [] : [
    ["an unreadable folder", { "a/closed": { dir: true, mode: 0o000 }, b: "1" }, {}, { error: "EACCES: permission denied, open" }],
    ["a folder that can be entered but not listed", { "a/closed": { dir: true, mode: 0o100 } }, {}, { error: "EACCES: permission denied, open" }],
    ["a folder that can be listed but not entered", { "a/closed/x": "1", "a/closed": { dir: true, mode: 0o400 } }, {}, { error: "EACCES: permission denied, lstat" }],
    ["an unreadable masked folder", { ".ssh": { dir: true, mode: 0o000 }, ".env": "1" }, {}, { mounts: "/workspace/.ssh" }],
    ["an unreadable .git file before another error", { "a/.git": "gitdir: x\n", "a/.env.x": "1", "b/.env": { link: "x" }, "a": { dir: true, mode: 0o755 }, unreadable: "a/.git" }, {}, { error: "EACCES: permission denied, open" }],
  ]),
];

for (const [name, tree, options, expected] of cases) {
  test(`same setup as before: ${name}`, { skip: !supported }, async () => {
    const workspace = project();
    const { unreadable, ...entries } = tree;
    build(workspace, Object.fromEntries(Object.entries(entries).map(([key, entry]) =>
      [key, typeof entry.hard === "function" ? { ...entry, hard: entry.hard() } : entry])));
    if (unreadable) fs.chmodSync(path.join(workspace, unreadable), 0o000);
    const inProject = (value) => value && path.join(workspace, value);
    const result = await compare(workspace, { mode: options.mode, deny: options.deny, cwd: inProject(options.cwd),
      stateDirectory: inProject(options.state), pluginReadRoots: options.plugins?.map(inProject) });
    if (expected.error) assert.ok(result.error?.includes(expected.error), `${result.error}`);
    else assert.ok(result.args?.includes(expected.mounts), result.error ?? result.args.join(" "));
    execFileSync("chmod", ["-R", "u+rwX", workspace]);
  });
}

test("same setup as before: a project reached through a link", { skip: !supported }, async () => {
  const workspace = project();
  build(workspace, { "a/secret": "1", "a/plain": "1", "b/.env": "1" });
  const alias = path.join(base, "alias");
  fs.symlinkSync(workspace, alias);
  const { args } = await compare(alias, { deny: ["a/secret"] });
  assert.ok(args.includes("/workspace/a/secret") && args.includes("/workspace/b/.env"));
});

test("workspace masks are the final mounts, including hard link groups and denied Git metadata", { skip: !supported }, async () => {
  const workspace = project();
  build(workspace, { ...repository("nested/.git"), ".env": "dummy", "nested/.git/objects/a": { hard: ".env" },
    "nested/.git/refs/.ssh/file": "dummy", "nested/.git/hooks/.env.local": "dummy",
    "nested/.git/objects/b": { hard: outsideFile("file") } });
  const { args } = await compare(workspace, { deny: ["nested/.git/config"] });
  const hide = (relative) => ["--ro-bind", "/dev/null", `/workspace/${relative}`];
  const folder = "/workspace/nested/.git/refs/.ssh";
  const end = [
    ...hide(".env"), ...hide("nested/.git/config"), ...hide("nested/.git/hooks/.env.local"),
    "--tmpfs", folder, "--remount-ro", folder,
    ...hide("nested/.git/objects/a"), ...hide("nested/.git/objects/b"),
    "--remount-ro", "/", "--chdir", "/workspace", "--",
  ];
  assert.deepEqual(args.slice(-end.length), end);
});

test("the shared-object threshold is independent for each Git store", { skip: !supported }, async () => {
  const workspace = project();
  for (const [name, count] of [["one", 500], ["two", 499], ["large", 1001]]) {
    build(workspace, { ...repository(`${name}/.git`), [`${name}/.git/objects/ab`]: dir });
    for (let i = 0; i < count; i++) {
      fs.linkSync(outsideFile("file"), path.join(workspace, `${name}/.git/objects/ab`, i.toString(16).padStart(38, "0")));
    }
  }
  const { args } = await currentOutcome(workspace, { mode: "read-only" });
  const folders = args.filter((_, i) => args[i - 1] === "--tmpfs" && args[i].endsWith("/objects"));
  assert.deepEqual(folders, ["/workspace/large/.git/objects"]);
  assert.equal(args.filter((_, i) => args[i - 1] === "/dev/null" && args[i].includes("/objects/ab/")).length, 999);
});

test("Git stores share one mask budget, so bubblewrap's argument limit is never reached", { skip: !supported }, async () => {
  const workspace = project();
  for (const name of ["one", "two", "three", "four"]) {
    build(workspace, { ...repository(`${name}/.git`), [`${name}/.git/objects/ab`]: dir });
    for (let i = 0; i < 992; i++) {
      fs.linkSync(outsideFile("file"), path.join(workspace, `${name}/.git/objects/ab`, i.toString(16).padStart(38, "0")));
    }
  }
  const { args } = await currentOutcome(workspace, { mode: "read-only" });
  assert.equal(args.filter((_, i) => args[i - 1] === "--tmpfs" && args[i].endsWith("/objects")).length, 3);
  assert.equal(args.filter((_, i) => args[i - 1] === "/dev/null" && args[i].includes("/objects/ab/")).length, 992);
  assert.ok(args.length < 9_000, `${args.length} arguments`);
});

test("same setup as before: folders full of external hard links are masked as a whole", { skip: !supported }, async () => {
  const workspace = project();
  const file = path.join(outside, "store");
  fs.writeFileSync(file, "1");
  build(workspace, { "store/a/keep": dir, "store/b": dir, "store/c/deep": dir, "work/w": dir });
  for (let index = 0; index < 1100; index++) fs.linkSync(file, path.join(workspace, ["store/a", "store/b", "store/c/deep", "work/w"][index % 4], `l${index}`));
  const { args } = await compare(workspace, { cwd: path.join(workspace, "work/w") });
  // An empty folder in store/a and the working directory keep their neighbours visible.
  assert.ok(args.includes("/workspace/store/b") && args.includes("/workspace/store/c") && !args.includes("/workspace/store/a"));
  assert.ok(args.includes("/workspace/work/w/l3") && !args.includes("/workspace/work"));
});

test("same setup as before: the limit of 150,000 entries", { skip: !supported }, async () => {
  const workspace = project();
  // Links are cheaper than files. Every link of a file is in the project, so none is masked. ext4 allows 65,000 per file.
  let previous;
  for (let index = 0; index < 149_996; index++) {
    const name = path.join(workspace, `d${index % 4}`, `f${index}`);
    if (index < 4) fs.mkdirSync(path.dirname(name));
    if (index % 50_000) fs.linkSync(previous, name);
    else fs.writeFileSync(previous = name, "");
  }
  assert.ok((await compare(workspace, { mode: "read-only" })).args);
  fs.writeFileSync(path.join(workspace, "one-more"), "");
  assert.equal((await compare(workspace, { mode: "read-only" })).error, "Workspace exceeds the sandbox inspection limit.");
});

test("a deeply nested project does not exhaust the call stack", { skip: !supported }, () => {
  const workspace = project();
  // Beyond PATH_MAX: every level is created from the one above it.
  const start = process.cwd();
  try {
    process.chdir(workspace);
    for (let depth = 0; depth < 3000; depth++) { fs.mkdirSync("d"); process.chdir("d"); }
    fs.writeFileSync(".env", "secret");
  } finally { process.chdir(start); }
  const { dev, ino } = fs.statSync(workspace, { bigint: true });
  const held = [];
  const { events, failure } = scanWorkspace({ workspace, dev, ino, cwd: workspace, rules: sandboxFor(workspace).denyRules, home: homedir(),
    protectGit: true, maxEntries: 10_000, maxGitFolders: 1 }, held);
  execFileSync("rm", ["-rf", workspace]);
  assert.equal(failure, undefined);
  assert.deepEqual(events, [{ kind: "mask", relative: `${"d/".repeat(3000)}.env`, directory: false }]);
});

/** A small, fast generator, so a failing tree can be built again from its number. */
function random(seed) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const below = (limit) => Math.floor(next() * limit);
  return { below, chance: (share) => next() < share, pick: (list) => list[below(list.length)] };
}

const NAMES = ["a", "b", "src", "node_modules", "file.txt", "HEAD", "config", "objects", "refs", "hooks", "~", "~x", "ü ñ", "with space", "[x]*", "-n", ".envrc", ".env.example"];
const PROTECTED = [".env", ".env.local", ".env.", ".ssh", ".npmrc", ".aws", "custom.conf"];

function randomTree(workspace, { below, chance, pick }, faults) {
  const folders = [""], files = [];
  const place = (names) => {
    const relative = path.join(pick(folders), pick(names));
    return fs.lstatSync(path.join(workspace, relative), { throwIfNoEntry: false }) ? undefined : relative;
  };
  for (let count = 10 + below(60); count > 0; count--) {
    const relative = place(chance(0.15) ? PROTECTED : NAMES);
    if (!relative) continue;
    const target = path.join(workspace, relative);
    const kind = below(100);
    if (kind < 40) { fs.mkdirSync(target); folders.push(relative); }
    else if (kind < 70) { fs.writeFileSync(target, relative); files.push(relative); }
    else if (kind < 80 && files.length) fs.linkSync(path.join(workspace, pick(files)), target);
    else if (kind < 88) fs.linkSync(outsideFile(pick(["file", "fifo", "socket"])), target);
    else if (!PROTECTED.includes(path.basename(relative)) || faults) fs.symlinkSync(pick(["/etc/passwd", "a", "..", "nowhere"]), target);
  }
  for (let count = below(4); count > 0; count--) {
    const folder = place([".git", "bare.git", "module"]);
    if (!folder || folder.split("/").includes("HEAD")) continue;
    if (chance(0.3)) fs.writeFileSync(path.join(workspace, folder), "gitdir: ../nowhere\n");
    else if (faults && chance(0.2)) fs.symlinkSync("nowhere", path.join(workspace, folder));
    else build(workspace, repository(folder, chance(0.3) ? { config: undefined } : {}));
  }
  if (faults && !root && folders.length > 1) {
    const closed = Array.from({ length: below(3) }, () => pick(chance(0.7) || !files.length ? folders.slice(1) : files));
    // The deepest first: nothing below a closed folder can be changed any more.
    for (const relative of closed.sort((a, b) => b.length - a.length)) fs.chmodSync(path.join(workspace, relative), pick([0o000, 0o100, 0o400]));
  }
  return folders;
}

test("same setup as before on random trees", { skip: !supported }, async () => {
  const outcomes = new Map();
  const seeds = process.env.PENGUIN_SCAN_SEEDS ? process.env.PENGUIN_SCAN_SEEDS.split("-").map(Number) : [1, 60];
  for (let seed = seeds[0]; seed <= seeds[1]; seed++) {
    const source = random(seed);
    const workspace = project();
    const folders = randomTree(workspace, source, seed % 2 === 0);
    const deny = ["custom.conf", ...(source.chance(0.5) ? [source.pick(folders) || "none", "src/file.txt"].map((entry) => `./${entry}`) : [])];
    const cwd = source.chance(0.3) ? path.join(workspace, source.pick(folders)) : workspace;
    let location = workspace;
    if (source.chance(0.2)) fs.symlinkSync(workspace, location = path.join(base, `link-${seed}`));
    const result = await compare(location, { cwd, deny, mode: source.chance(0.7) ? "workspace-write" : "read-only" }, `seed ${seed}`);
    const kind = result.error?.replace(/:.*|'.*/s, "") ?? (result.args.length > 90 ? "many mounts" : "mounts");
    outcomes.set(kind, (outcomes.get(kind) ?? 0) + 1);
    execFileSync("chmod", ["-R", "u+rwX", workspace], { stdio: "ignore" });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
  if (process.env.PENGUIN_SCAN_SEEDS) console.log(outcomes);
  else {
    // The trees must reach both results and several reasons to refuse, or the comparison proves little.
    const accepted = (outcomes.get("mounts") ?? 0) + (outcomes.get("many mounts") ?? 0);
    assert.ok(accepted > 15 && 60 - accepted > 15 && outcomes.size >= 5, JSON.stringify([...outcomes]));
  }
});

/** Run `action` once, right before or after a file system call of either walk on a path. Both read the same tree. */
function interleave(t, call, matches, action, { before: early = false } = {}) {
  let done = false;
  const run = (target) => {
    if (done || !matches(target)) return;
    done = true;
    action();
  };
  const synchronous = fs[`${call}Sync`], asynchronous = fs.promises[call];
  const mocks = [t.mock.method(fs, `${call}Sync`, (target, ...rest) => {
    if (early) run(target);
    const result = synchronous(target, ...rest);
    if (!early) run(target);
    return result;
  }), t.mock.method(fs.promises, call, async (target, ...rest) => {
    if (early) run(target);
    const result = await asynchronous(target, ...rest);
    if (!early) run(target);
    return result;
  })];
  return { get done() { return done; }, restore: () => mocks.forEach(({ mock }) => mock.restore()) };
}

/** The real path behind a call's argument; the walk uses `/proc/self/fd/<number>/<name>`. */
function located(target) {
  const parts = /^(\/proc\/self\/fd\/\d+)(\/.*)?$/.exec(String(target));
  if (!parts) return String(target);
  try { return `${fs.readlinkSync(parts[1])}${parts[2] ?? ""}`; } catch { return ""; }
}

/** `000` is a folder, followed by enough files for more than one batch. */
const batches = Object.assign({ "000/x": "1" }, ...Array.from({ length: 299 }, (_, index) => ({ [String(index + 1).padStart(3, "0")]: "1" })));

const races = {
  "entries vanish while the first folder of their batch is walked": {
    // Entries are inspected 128 at a time before any of them is acted on: 127 was, 128 was not yet.
    tree: batches, deny: ["127", "128", "299"], call: "readdir", at: "000",
    act: (at) => { for (const name of ["127", "128"]) fs.rmSync(path.join(path.dirname(at), name)); },
    expect: ({ args }) => args.includes("/workspace/127") && !args.includes("/workspace/128") && args.includes("/workspace/299"),
  },
  "an entry vanishes after the folder was listed": {
    tree: { "a/x": "1", "a/.env": "1", b: "1" }, call: "readdir", at: "a", act: (at) => fs.rmSync(path.join(at, ".env")),
    expect: ({ args }) => !args.includes("/workspace/a/.env"),
  },
  "a protected entry becomes a link after the folder was listed": {
    tree: { "a/x": "1", "a/.env": "1" }, call: "readdir", at: "a",
    act: (at) => { fs.rmSync(path.join(at, ".env")); fs.symlinkSync("x", path.join(at, ".env")); },
    expect: ({ error }) => error.includes("is a symlink: a/.env"),
  },
  "a folder vanishes before it is opened": {
    tree: { "a/x/y": "1", b: "1" }, call: "open", at: "a", early: true, act: (at) => fs.rmSync(at, { recursive: true }),
    expect: ({ args }) => args.includes("/workspace"),
  },
  "a folder is replaced by another one before it is opened": {
    tree: { "a/x": "1", "other/.env": "1" }, call: "open", at: "a", early: true,
    act: (at) => { fs.renameSync(at, `${at}-old`); fs.mkdirSync(at); },
    expect: ({ error }) => error.startsWith("A project directory was replaced during sandbox setup."),
  },
  "a folder is replaced by a link before it is opened": {
    tree: { "a/x": "1" }, call: "open", at: "a", early: true, act: (at) => { fs.renameSync(at, `${at}-old`); fs.symlinkSync("/etc", at); },
    expect: ({ code }) => ["ELOOP", "ENOTDIR"].includes(code),
  },
  "a folder is replaced by a file before it is opened": {
    tree: { "a/x": "1" }, call: "open", at: "a", early: true, act: (at) => { fs.rmSync(at, { recursive: true }); fs.writeFileSync(at, ""); },
    expect: ({ code }) => code === "ENOTDIR",
  },
  "an opened folder is renamed: the walk stays in it": {
    tree: { "a/s/.env": "1", "decoy/s": "1" }, call: "readdir", at: "a",
    act: (at) => { fs.renameSync(at, `${at}-old`); fs.symlinkSync("decoy", at); },
    expect: ({ args }) => args.includes("/workspace/a/s/.env"),
  },
  "a folder above is replaced: the walk stays in the opened one": {
    tree: { "a/b/c/.env": "1", "a/b/c/d/.ssh/x": "1" }, call: "readdir", at: "a/b/c",
    act: (at) => { const top = path.dirname(path.dirname(at)); fs.renameSync(top, `${top}-old`); fs.mkdirSync(path.join(top, "b/c"), { recursive: true }); },
    expect: ({ args }) => args.includes("/workspace/a/b/c/.env") && args.includes("/workspace/a/b/c/d/.ssh"),
  },
  "the project itself is replaced": {
    tree: { "a/x": "1" }, call: "readdir", at: "a", mode: "read-only",
    act: (at) => { const top = path.dirname(at); fs.renameSync(top, `${top}-old`); fs.mkdirSync(top); },
    expect: ({ error }) => error.startsWith("The project directory was replaced during sandbox setup."),
  },
  "a Git folder is replaced before it is mounted": {
    tree: repository("a/.git"), call: "readdir", at: "a/.git",
    act: (at) => { fs.renameSync(at, `${at}-old`); fs.mkdirSync(at); },
    expect: ({ error }) => error === "Sandbox mount changed during setup.",
  },
  "a folder can no longer be read": {
    tree: { "a/x": "1", "b/y": "1" }, call: "open", at: "b", early: true, act: (at) => fs.chmodSync(at, 0o000), skip: root,
    expect: ({ code }) => code === "EACCES",
  },
};

for (const [name, { tree, call, at, early, act, mode, deny, expect, skip }] of Object.entries(races)) {
  test(`same setup as before when ${name}`, { skip: !supported || skip }, async (t) => {
    const results = [];
    for (const setup of [referenceOutcome, currentOutcome]) {
      const workspace = project();
      build(workspace, tree);
      const target = path.join(workspace, at);
      const race = interleave(t, call, (value) => located(value) === target, () => act(target), { before: early });
      const result = await setup(workspace, { mode, deny, scanner: setup === currentOutcome ? inlineScanner() : undefined });
      race.restore();
      assert.ok(race.done, "the change happened during the scan");
      assert.ok(expect(result), JSON.stringify(result));
      // Two trees, so the pinned files differ; everything else is the same.
      results.push({ ...result, pinned: result.pinned?.length });
    }
    assert.deepEqual(results[1], results[0]);
  });
}

test("the per-entry deny check agrees with the full one", () => {
  const { below, chance, pick } = random(7);
  const parts = ["a", "b", "~", "~a", ".env", ".env.x", ".env.example", "c", ".ssh", "plugins", "demo", "state"];
  const some = (limit) => Array.from({ length: 1 + below(limit) }, () => pick(parts)).join("/");
  let checked = 0, denials = 0;
  for (let round = 0; round < 3000; round++) {
    const workspace = `/w/${some(2)}`, workspaceRoot = chance(0.5) ? workspace : `/link/${some(2)}`;
    const home = pick(["/home/u", workspace, `${workspace}/a`, "/w"]);
    const at = () => path.join(pick([workspace, workspaceRoot, home, "/w", "/"]), chance(0.8) ? some(3) : "");
    const paths = Array.from({ length: below(5) }, at);
    const rules = { workspaceRoot, basenames: new Set(chance(0.5) ? [".env", ".ssh"] : ["c"]), paths,
      statePaths: new Set(paths.filter(() => chance(0.5))), pluginRoots: Array.from({ length: below(3) }, at) };
    // The walk starts at an allowed project and only enters allowed folders.
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      const denied = referenceDenied(rules);
      if (denied(workspace, ".")) continue;
      const rulesFor = entryRules(rules, workspace, home);
      for (let walk = 0, folder = ""; walk < 6; walk++) {
        const names = parts.map((name) => [name, folder ? `${folder}/${name}` : name]);
        for (const [name, relative] of names) {
          const expected = denied(`${workspace}/${relative}`, relative);
          assert.equal(rulesFor(folder)(name, relative), expected, JSON.stringify({ round, workspace, home, relative, ...rules }));
          checked++;
          if (expected) denials++;
        }
        const open = names.filter(([, relative]) => !denied(`${workspace}/${relative}`, relative));
        if (!open.length) break;
        folder = pick(open)[1];
      }
    } finally { process.env.HOME = previous; }
  }
  assert.ok(checked > 50_000 && denials > 5_000, `${checked} checked, ${denials} denied`);
});
