// Outside the sandbox: file tools and the Git discovery never take another name for one that is not valid UTF-8.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clearGitExecutionCache, gitExecution, gitExecutionPaths } from "../../src/sandbox/git-execution.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { pathText } from "../../src/sandbox/path-bytes.ts";
import { readFile } from "../../src/tools/readFile.ts";
import { glob } from "../../src/tools/glob.ts";
import { grep } from "../../src/tools/grep.ts";
import { listFiles } from "../../src/tools/listFiles.ts";
import { normalizeSources } from "../../src/desktop/projects-api-projects.ts";
import { sourceList, sourceRead } from "../../src/tools/sources.ts";
import { ensureParentDir, resolveToolPath } from "../../src/tools/fsutil.ts";
import { descriptorPath } from "../../src/util/fsx.ts";

const skip = process.platform !== "linux";
const bytes = (...parts) => Buffer.concat(parts.map((part) => typeof part === "number" ? Buffer.of(part) : Buffer.from(part)));
const TWIN = "�";

function project(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "penguin-byte-tools-")));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  clearGitExecutionCache();
  const workspace = join(temp, "project");
  fs.mkdirSync(workspace);
  return workspace;
}

/** A repository without a working `git init`, so its folder can have any name. */
function repository(folder, config = "") {
  for (const name of ["", "/objects", "/refs", "/hooks"]) fs.mkdirSync(bytes(folder, name), { recursive: true });
  fs.writeFileSync(bytes(folder, "/HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(bytes(folder, "/config"), config);
}

test("Codex gets a protected folder for hooks and includes with names it cannot be told", { skip }, (t) => {
  const workspace = project(t);
  fs.mkdirSync(join(workspace, "packages"));
  fs.mkdirSync(join(workspace, "tools/deep"), { recursive: true });
  repository(bytes(workspace, "/packages/repo", 0xff, "/.git"), bytes("[core]\nhooksPath = scripts", 0xfe, "\n[include]\npath = ../../../tools/deep/team", 0xfe, "\n"));
  fs.mkdirSync(bytes(workspace, "/packages/repo", 0xff, "/scripts", 0xfe));
  fs.writeFileSync(bytes(workspace, "/tools/deep/team", 0xfe), "[user]\nname = Dummy\n");
  // Names Node would read all of them as.
  fs.mkdirSync(join(workspace, `packages/repo${TWIN}/scripts${TWIN}`), { recursive: true });
  assert.deepEqual([...gitExecutionPaths(workspace)].sort(), [join(workspace, "packages"), join(workspace, "tools/deep")]);
});

test("Codex is refused when only the whole project could be protected", { skip }, (t) => {
  const workspace = project(t);
  repository(join(workspace, ".git"), bytes("[core]\nhooksPath = hooks", 0xff, "\n"));
  fs.mkdirSync(bytes(workspace, "/hooks", 0xff));
  assert.throws(() => gitExecutionPaths(workspace), /hooks or configuration.*not valid UTF-8.*hooks\\udcff.*Rename/s);
  // A valid name that looks the same is no reason to refuse.
  fs.writeFileSync(join(workspace, ".git/config"), `[core]\nhooksPath = hooks${TWIN}\n`);
  clearGitExecutionCache();
  assert.deepEqual(gitExecutionPaths(workspace), [join(workspace, `hooks${TWIN}`)]);
});

test("Git is asked in the folder itself, not in one with a similar name", { skip }, (t) => {
  const workspace = project(t);
  const folder = bytes(workspace, "/repo", 0xff);
  repository(bytes(folder, "/.git"), "[core]\nhooksPath = ours\n");
  repository(join(workspace, `repo${TWIN}/.git`), "[core]\nhooksPath = theirs\n");
  assert.equal(gitExecution(pathText(folder)).hooks.path, pathText(bytes(folder, "/ours")));
  assert.equal(gitExecution(join(workspace, `repo${TWIN}`)).hooks.path, join(workspace, `repo${TWIN}/theirs`));
  assert.throws(() => gitExecution(pathText(bytes(workspace, "/missing", 0xff))));
});

test("an edit through a link cannot reach a repository, its hooks or its configuration under a byte name", { skip }, (t) => {
  const workspace = project(t);
  repository(join(workspace, ".git"), bytes("[core]\nhooksPath = hooks", 0xff, "\n[include]\npath = ../team", 0xff, "\n"));
  fs.mkdirSync(bytes(workspace, "/hooks", 0xff));
  fs.writeFileSync(bytes(workspace, "/team", 0xff), "[user]\nname = Dummy\n");
  repository(bytes(workspace, "/bare", 0xff));
  repository(bytes(workspace, "/checkout", 0xff, "/.git"), "[core]\nhooksPath = own\n");
  fs.mkdirSync(bytes(workspace, "/checkout", 0xff, "/own"));
  fs.mkdirSync(bytes(workspace, "/plain", 0xff));
  for (const name of ["hooks", "team", "bare", "checkout", "plain"]) fs.symlinkSync(bytes(name, 0xff), join(workspace, `to-${name}`));
  const sandbox = new SandboxManager("workspace-write", [], workspace);
  const refused = ["to-hooks/pre-commit", "to-team", "to-bare/hooks/post-merge", "to-bare/config", "to-checkout/own/pre-push"];
  for (const file of refused) assert.throws(() => sandbox.validateWritePath(join(workspace, file)), /Git/, file);
  sandbox.validateWritePath(join(workspace, "to-plain/notes"));
  sandbox.validateWritePath(join(workspace, "to-checkout/notes"));
});

test("listing and search tools leave out names they cannot pass on", { skip }, async (t) => {
  const workspace = project(t);
  for (const name of ["plain", bytes("folder", 0xff), bytes("folder", 0xfe)]) {
    fs.mkdirSync(bytes(workspace, "/", name));
    fs.writeFileSync(bytes(workspace, "/", name, "/needle.txt"), "needle\n");
  }
  fs.writeFileSync(bytes(workspace, "/file", 0xff, ".txt"), "needle\n");
  const search = async () => {
    const ctx = { workspace, sandbox: new SandboxManager("off", [], workspace), env: { PATH: "/nonexistent" } };
    const found = await grep({ pattern: "needle" }, ctx);
    assert.equal(found.engine, "fallback");
    return {
      list: (await listFiles({}, ctx)).entries, glob: (await glob({ pattern: "**/*.txt" }, ctx)).matches, grep: found.matches.map(({ path }) => path),
      source: (await sourceList({ sourceId: "s" }, [{ id: "s", name: "s", kind: "folder", path: workspace }])).entries,
    };
  };
  assert.deepEqual(await search(), { list: ["plain/", "plain/needle.txt"], glob: ["plain/needle.txt"], grep: ["plain/needle.txt"], source: ["plain/", "plain/needle.txt"] });
  // A valid name with a real replacement character is found once.
  fs.mkdirSync(join(workspace, `folder${TWIN}`));
  fs.writeFileSync(join(workspace, `folder${TWIN}/needle.txt`), "needle\n");
  const files = [`folder${TWIN}/needle.txt`, "plain/needle.txt"], entries = [`folder${TWIN}/`, "plain/"];
  const both = await search();
  assert.deepEqual([both.glob, both.grep], [files, files]);
  assert.deepEqual([both.list, [...both.source].sort()], [[...entries, ...files], [entries[0], files[0], entries[1], files[1]]]);
});

test("reading through a link never opens a file with a similar name", { skip }, async (t) => {
  const workspace = project(t);
  for (const [name, text] of [[bytes("folder", 0xff), "linked"], [`folder${TWIN}`, "another"]]) {
    fs.mkdirSync(bytes(workspace, "/", name));
    fs.writeFileSync(bytes(workspace, "/", name, "/file"), text);
  }
  fs.symlinkSync(bytes("folder", 0xff), join(workspace, "link"));
  for (const mode of ["workspace-write", "off"]) {
    const ctx = { workspace, sandbox: new SandboxManager(mode, [], workspace) };
    await assert.rejects(readFile({ path: "link/file" }, ctx), /not valid UTF-8/);
    for (const args of [{ path: "link" }, { path: "link", pattern: "x" }]) {
      await assert.rejects((args.pattern ? grep : listFiles)(args, ctx), /not valid UTF-8/);
    }
    assert.equal((await readFile({ path: `folder${TWIN}/file` }, ctx)).content, "another");
  }
  // Without a sandbox to check it, a path with a byte escape would open the file with the replacement character.
  for (const input of ["folder\udcff/file", "folder\ud800/file"]) {
    await assert.rejects(readFile({ path: input }, workspace), /not valid UTF-8/);
    await assert.rejects(resolveToolPath(workspace, input), /not valid UTF-8/);
  }
});

test("a source is never taken from a folder with a similar name", { skip }, async (t) => {
  const workspace = project(t);
  for (const [name, text] of [[bytes("folder", 0xff), "chosen"], [`folder${TWIN}`, "another"]]) {
    fs.mkdirSync(bytes(workspace, "/", name));
    fs.writeFileSync(bytes(workspace, "/", name, "/file"), text);
  }
  const chosen = pathText(bytes(workspace, "/folder", 0xff));
  for (const [kind, target] of [["folder", chosen], ["file", `${chosen}/file`]]) {
    const sources = [{ id: "s", name: "s", kind, path: target }];
    await assert.rejects(sourceList({ sourceId: "s" }, sources), /not valid UTF-8/, kind);
    await assert.rejects(sourceRead({ sourceId: "s", ...(kind === "folder" ? { path: "file" } : {}) }, sources), /not valid UTF-8/, kind);
    await assert.rejects(normalizeSources([{ path: target }]), /valid UTF-8/, kind);
  }
  // Attaching follows a link to the folder it names.
  fs.symlinkSync(bytes("folder", 0xff), join(workspace, "link"));
  await assert.rejects(normalizeSources([{ path: join(workspace, "link") }]), /valid UTF-8/);
  const [source] = await normalizeSources([{ path: join(workspace, `folder${TWIN}`) }]);
  assert.equal((await sourceRead({ sourceId: source.id, path: "file" }, [source])).content, "another");
});

test("a folder swapped for a link to a similar name is noticed", { skip }, async (t) => {
  const workspace = project(t);
  fs.mkdirSync(bytes(workspace, "/folder", 0xff, "/sub"), { recursive: true });
  fs.symlinkSync(bytes("folder", 0xff), join(workspace, `folder${TWIN}`));
  await assert.rejects(ensureParentDir(join(workspace, `folder${TWIN}/sub/new/file`)), /Symlink component rejected/);
  const fd = fs.openSync(bytes(workspace, "/folder", 0xff), "r");
  t.after(() => fs.closeSync(fd));
  assert.equal(await descriptorPath(fd), pathText(bytes(workspace, "/folder", 0xff)));
});
