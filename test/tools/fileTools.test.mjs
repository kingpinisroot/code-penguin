import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { SandboxFailure } from "../../src/sandbox/contract.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { readFile } from "../../src/tools/readFile.ts";
import { writeFile } from "../../src/tools/writeFile.ts";
import { editFile } from "../../src/tools/editFile.ts";
import { listFiles } from "../../src/tools/listFiles.ts";
import { glob } from "../../src/tools/glob.ts";
import { grep } from "../../src/tools/grep.ts";
import { applyPatch } from "../../src/tools/applyPatch.ts";
import { displayToolPath, resolveToolPath, MAX_OUTPUT } from "../../src/tools/fsutil.ts";

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-filetools-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function p(rel) {
  return path.join(tmpDir, rel);
}

async function expectRejects(fn, substr) {
  await assert.rejects(fn, (err) => {
    assert.match(err.message, new RegExp(substr));
    return true;
  });
}

// ---------- path safety ----------

test("resolveToolPath rejects ../ traversal", async () => {
  await expectRejects(
    () => resolveToolPath(tmpDir, "../evil"),
    /outside workspace/i,
  );
});

test("resolveToolPath rejects absolute path outside workspace", async () => {
  const outside = path.join(os.tmpdir(), "penguin-elsewhere.txt");
  await expectRejects(
    () => resolveToolPath(tmpDir, outside),
    /outside workspace/i,
  );
});

test("resolveToolPath rejects symlink escaping the workspace", async () => {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-out-"));
  const outsideFile = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(outsideFile, "secret");
  fs.symlinkSync(outsideFile, p("link.txt"));
  await expectRejects(
    () => resolveToolPath(tmpDir, "link.txt"),
    /outside workspace|symlink/i,
  );
  // Chained intermediate symlink escape.
  fs.mkdirSync(p("sub"));
  fs.symlinkSync(outsideDir, p("sub/out"));
  await expectRejects(
    () => resolveToolPath(tmpDir, "sub/out/secret.txt"),
    /outside workspace|symlink/i,
  );
  fs.rmSync(outsideDir, { recursive: true, force: true });
});

test("readFile/writeFile deny protected targets via symlink alias", async () => {
  fs.writeFileSync(p("protected.cfg"), "SECRET=1");
  fs.symlinkSync(p("protected.cfg"), p("alias.cfg"));
  const deny = (abs) => path.basename(abs) === "protected.cfg";
  await expectRejects(
    () => readFile({ path: "alias.cfg" }, { workspace: tmpDir, isPathDenied: deny }),
    /access denied to protected/i,
  );
  // Even without the symlink guard, the lexical deny check must block direct access.
  await expectRejects(
    () => readFile({ path: "protected.cfg" }, { workspace: tmpDir, isPathDenied: deny }),
    /access denied to protected/i,
  );
  await expectRejects(
    () => writeFile({ path: "protected.cfg", content: "x" }, { workspace: tmpDir, isPathDenied: deny }),
    /access denied to protected/i,
  );
});

test("resolveToolPath rejects symlink aliases even when they point inside", async () => {
  fs.writeFileSync(p("real.txt"), "inside");
  fs.symlinkSync(p("real.txt"), p("alias.txt"));
  fs.mkdirSync(p("dir"));
  fs.symlinkSync(p("dir"), p("dir-alias"));
  await expectRejects(
    () => resolveToolPath(tmpDir, "alias.txt"),
    /symlink component rejected/i,
  );
  await expectRejects(
    () => resolveToolPath(tmpDir, "dir-alias/child.txt"),
    /symlink component rejected/i,
  );
  // Reads follow a symlink to its real target; writes never do.
  assert.equal((await readFile({ path: "alias.txt" }, tmpDir)).content, "inside");
  await expectRejects(
    () => writeFile({ path: "alias.txt", content: "x" }, tmpDir),
    /symlink component rejected|read-only/i,
  );
});

test("resolveToolPath allows paths inside the workspace", async () => {
  const resolved = await resolveToolPath(tmpDir, "a/b/c.txt");
  assert.equal(resolved, p(path.join("a", "b", "c.txt")));
});

// ---------- readFile ----------

test("readFile honors offset, limit, and reports totalLines/truncation", async () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
  await writeFile({ path: "big.txt", content: lines.join("\n") + "\n" }, tmpDir);

  const full = await readFile({ path: "big.txt" }, tmpDir);
  assert.equal(full.totalLines, 50);
  assert.equal(full.truncated, false);
  assert.equal(full.content.split("\n")[0], "line 1");

  const slice = await readFile({ path: "big.txt", offset: 10, limit: 5 }, tmpDir);
  assert.equal(slice.content, "line 10\nline 11\nline 12\nline 13\nline 14");
  assert.equal(slice.truncated, true);
  assert.equal(slice.totalLines, 50);
});

test("readFile caps extremely large output", async () => {
  const huge = "x".repeat(MAX_OUTPUT + 1000);
  await writeFile({ path: "huge.txt", content: huge }, tmpDir);
  const r = await readFile({ path: "huge.txt" }, tmpDir);
  assert.equal(r.truncated, true);
  assert.ok(r.content.length <= MAX_OUTPUT);
});

// ---------- writeFile ----------

test("writeFile creates parents and reports created/bytes", async () => {
  const r = await writeFile({ path: "a/b/c.txt", content: "hello" }, tmpDir);
  assert.equal(r.created, true);
  assert.equal(r.bytes, 5);
  assert.equal(fs.readFileSync(p("a/b/c.txt"), "utf8"), "hello");

  const again = await writeFile({ path: "a/b/c.txt", content: "hello!" }, tmpDir);
  assert.equal(again.created, false);
  assert.equal(again.bytes, 6);
});

test("writeFile rejects path escaping the workspace", async () => {
  await expectRejects(
    () => writeFile({ path: "../evil.txt", content: "x" }, tmpDir),
    /outside workspace/i,
  );
  const outside = path.join(os.tmpdir(), "penguin-w-elsewhere.txt");
  await expectRejects(
    () => writeFile({ path: outside, content: "x" }, tmpDir),
    /outside workspace/i,
  );
});

// ---------- editFile ----------

test("editFile rejects ambiguous match without replaceAll", async () => {
  await writeFile({ path: "dup.txt", content: "aaa" }, tmpDir);
  await expectRejects(
    () => editFile({ path: "dup.txt", oldString: "a", newString: "b" }, tmpDir),
    /multiple times/i,
  );
});

test("editFile rejects no-op and missing oldString", async () => {
  await writeFile({ path: "e.txt", content: "hello" }, tmpDir);
  await expectRejects(
    () => editFile({ path: "e.txt", oldString: "zzz", newString: "y" }, tmpDir),
    /not found/i,
  );
  await expectRejects(
    () => editFile({ path: "e.txt", oldString: "hello", newString: "hello" }, tmpDir),
    /no-op/i,
  );
});

test("editFile performs exact replacement and replaceAll", async () => {
  await writeFile({ path: "e.txt", content: "one fish two fish" }, tmpDir);
  const r = await editFile(
    { path: "e.txt", oldString: "one fish", newString: "ONE FISH" },
    tmpDir,
  );
  assert.equal(fs.readFileSync(p("e.txt"), "utf8"), "ONE FISH two fish");
  assert.equal(r.replacements, 1);

  await writeFile({ path: "f.txt", content: "x x x" }, tmpDir);
  const r2 = await editFile(
    { path: "f.txt", oldString: "x", newString: "y", replaceAll: true },
    tmpDir,
  );
  assert.equal(fs.readFileSync(p("f.txt"), "utf8"), "y y y");
  assert.equal(r2.replacements, 3);
});

// ---------- listFiles / glob ----------

test("listFiles ignores dist/node_modules/.git and is deterministic", async () => {
  fs.mkdirSync(p("src"), { recursive: true });
  fs.mkdirSync(p("dist"), { recursive: true });
  fs.mkdirSync(p("node_modules"), { recursive: true });
  fs.mkdirSync(p(".git"), { recursive: true });
  fs.writeFileSync(p("src/b.ts"), "");
  fs.writeFileSync(p("src/a.ts"), "");
  fs.writeFileSync(p("root.ts"), "");
  fs.writeFileSync(p("dist/out.js"), "");
  fs.writeFileSync(p("node_modules/dep.js"), "");

  const r = await listFiles({ path: "." }, tmpDir);
  const ignored = r.entries.filter(
    (e) => e.includes("dist") || e.includes("node_modules") || e.includes(".git"),
  );
  assert.equal(ignored.length, 0);
  assert.ok(r.entries.includes("root.ts"));
  assert.ok(r.entries.includes("src/a.ts"));
  assert.ok(r.entries.includes("src/b.ts"));
  // Deterministic order across runs.
  const r2 = await listFiles({ path: "." }, tmpDir);
  assert.deepEqual(r.entries, r2.entries);
  assert.ok(r.entries.indexOf("src/a.ts") < r.entries.indexOf("src/b.ts"));
});

test("glob matches recursively and ignores ignored dirs", async () => {
  fs.mkdirSync(p("src/nested"), { recursive: true });
  fs.mkdirSync(p("node_modules/pkg"), { recursive: true });
  fs.writeFileSync(p("src/nested/deep.ts"), "");
  fs.writeFileSync(p("src/top.ts"), "");
  fs.writeFileSync(p("node_modules/pkg/x.ts"), "");

  const r = await glob({ pattern: "**/*.ts", path: "." }, tmpDir);
  assert.ok(r.matches.includes("src/nested/deep.ts"));
  assert.ok(r.matches.includes("src/top.ts"));
  assert.equal(r.matches.filter((m) => m.includes("node_modules")).length, 0);
  const r2 = await glob({ pattern: "**/*.ts", path: "." }, tmpDir);
  assert.deepEqual(r.matches, r2.matches);
});

test("glob reads outside the workspace while the pattern stays relative", async () => {
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-glob-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "found.ts"), "x");
    const result = await glob({ pattern: "*.ts", path: outside }, tmpDir);
    assert.ok(result.matches.includes(path.join(outside, "found.ts")));
  } finally {
    await fsp.rm(outside, { recursive: true, force: true });
  }
  await expectRejects(
    () => glob({ pattern: "../**/*.ts", path: "." }, tmpDir),
    /must not traverse outside/i,
  );
  await expectRejects(
    () => glob({ pattern: "/etc/**", path: "." }, tmpDir),
    /must be relative/i,
  );
});

// ---------- grep ----------

test("grep finds matches with regex mode", async () => {
  fs.mkdirSync(p("src"), { recursive: true });
  fs.writeFileSync(p("src/a.ts"), "const alpha = 1;\nconst beta = 2;\n");
  fs.writeFileSync(p("src/b.ts"), "nothing here\n");
  const r = await grep({ pattern: "const \\w+ = ", path: "src", regex: true }, tmpDir);
  assert.equal(r.engine, "ripgrep");
  assert.equal(r.matches.length, 2);
  assert.deepEqual(r.matches.map((m) => m.path).sort(), ["src/a.ts", "src/a.ts"]);
  assert.equal(r.matches[0].line >= 1, true);
});

test("grep literal mode escapes regex metacharacters", async () => {
  fs.writeFileSync(p("lit.txt"), "a.b*c\nabc\n");
  const r = await grep({ pattern: "a.b*c", path: ".", regex: false }, tmpDir);
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].line, 1);
  assert.equal(r.matches[0].content, "a.b*c");
});

test("grep runs ripgrep through the sandbox execution contract", async () => {
  const sandbox = new SandboxManager("off", [], tmpDir);
  const requests = [];
  sandbox.execute = async (command, args, cwd, env, stdin, signal) => {
    requests.push({ command, args, cwd, env, stdin, signal });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.end(`${JSON.stringify({
        type: "match",
        data: { path: { text: p("src/a.ts") }, line_number: 1, lines: { text: "needle\n" } },
      })}\n`);
      child.stderr.end();
      child.emit("close", 0);
    });
    return { child, enforcement: sandbox.enforcement(), completion: Promise.resolve({ status: "exited", code: 0, signal: null }) };
  };

  const result = await grep({ pattern: "needle", path: "src" }, { workspace: tmpDir, sandbox });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].command, "rg");
  assert.ok(requests[0].args.includes(p("src")));
  assert.deepEqual(result.matches, [{ path: "src/a.ts", line: 1, content: "needle" }]);
});

/** A sandboxed manager whose Bubblewrap process fails with this message. */
function failingBwrap(message, code = 1) {
  const sandbox = new SandboxManager("workspace-write", [], tmpDir);
  sandbox.execute = async () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.end();
      child.stderr.end(message);
      child.stderr.once("end", () => child.emit("close", code));
    });
    return { child, enforcement: sandbox.enforcement(), completion: Promise.resolve({ status: "exited", code: 1, signal: null }) };
  };
  return sandbox;
}

const FALLBACK_RESULT = { matches: [{ path: "note.txt", line: 2, content: "needle" }], truncated: false, engine: "fallback" };

test("grep falls back when the sandbox has no ripgrep", async () => {
  fs.writeFileSync(p("note.txt"), "hay\nneedle\n");
  const sandbox = failingBwrap("/dev/.sandbox-start: 2: exec: rg: not found\n", 127);
  assert.deepEqual(await grep({ pattern: "needle" }, { workspace: tmpDir, sandbox }), FALLBACK_RESULT);
});

test("the grep fallback searches a single file", async () => {
  fs.writeFileSync(p("note.txt"), "hay\nneedle\n");
  fs.writeFileSync(p("other.txt"), "needle\n");
  const sandbox = failingBwrap("/dev/.sandbox-start: 2: exec: rg: not found\n", 127);
  assert.deepEqual(await grep({ pattern: "needle", path: "note.txt" }, { workspace: tmpDir, sandbox }), FALLBACK_RESULT);
});

test("grep falls back when the sandbox backend is unavailable", async () => {
  fs.writeFileSync(p("note.txt"), "hay\nneedle\n");
  fs.writeFileSync(p("denied.txt"), "needle\n");
  const sandbox = new SandboxManager("workspace-write", [p("denied.txt")], tmpDir);
  sandbox.execute = async () => { throw new SandboxFailure("backend-unavailable", "Required sandbox enforcement is unavailable."); };
  // Denied files stay hidden without the sandbox.
  assert.deepEqual(await grep({ pattern: "needle" }, { workspace: tmpDir, sandbox }), FALLBACK_RESULT);
});

test("grep still reports other Bubblewrap setup failures", async () => {
  fs.writeFileSync(p("note.txt"), "hay\nneedle\n");
  const sandbox = failingBwrap("bwrap: Creating new namespace failed: Operation not permitted\n");
  await assert.rejects(grep({ pattern: "needle" }, { workspace: tmpDir, sandbox }),
    (error) => error instanceof SandboxFailure && error.kind === "setup-failed");
});

test("grep reads outside the workspace with absolute result paths", async () => {
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-grep-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "note.txt"), "needle\n");
    const sandbox = new SandboxManager("off", [], tmpDir);
    const result = await grep({ pattern: "needle", path: outside }, { workspace: tmpDir, sandbox });
    assert.ok(result.matches.some(({ path: file }) => file === path.join(outside, "note.txt")));
  } finally {
    await fsp.rm(outside, { recursive: true, force: true });
  }
});

test("a folder whose name starts with two dots is an ordinary workspace folder", async () => {
  fs.mkdirSync(p("..notes"));
  fs.writeFileSync(p("..notes/todo.txt"), "needle\n");
  fs.writeFileSync(p("..notes/private.txt"), "needle CANARY\n");
  const found = [{ path: "..notes/todo.txt", line: 1, content: "needle" }];

  assert.equal(displayToolPath(tmpDir, p("..notes/todo.txt")), "..notes/todo.txt");
  assert.deepEqual((await listFiles({ path: "..notes" }, tmpDir)).entries, ["..notes/private.txt", "..notes/todo.txt"]);
  const off = new SandboxManager("off", [p("..notes/private.txt")], tmpDir);
  assert.deepEqual((await grep({ pattern: "needle", path: "..notes" }, { workspace: tmpDir, sandbox: off })).matches, found);

  // Inside the sandbox the project is /workspace: results are mapped back before the deny rules judge them.
  const sandbox = new SandboxManager("workspace-write", [p("..notes/private.txt")], tmpDir);
  let searched;
  sandbox.execute = async (_command, args) => {
    searched = args.at(-1);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.end(["private.txt", "todo.txt"].map((name) => JSON.stringify({ type: "match",
        data: { path: { text: `/workspace/..notes/${name}` }, line_number: 1, lines: { text: "needle\n" } } })).join("\n"));
      child.stderr.end();
      child.emit("close", 0);
    });
    return { child, enforcement: sandbox.enforcement(), completion: Promise.resolve({ status: "exited", code: 0, signal: null }) };
  };
  assert.deepEqual((await grep({ pattern: "needle", path: "..notes" }, { workspace: tmpDir, sandbox })).matches, found);
  assert.equal(searched, "/workspace/..notes");
});

// ---------- applyPatch ----------

const MULTI_PATCH = `*** Begin Patch
*** Add File: new.txt
+brand new content
*** Update File: existing.txt
@@ original
-original line
+replaced line
*** Delete File: doomed.txt
*** End Patch`;

test("applyPatch applies a multi-file patch", async () => {
  fs.writeFileSync(p("existing.txt"), "original line\n");
  fs.writeFileSync(p("doomed.txt"), "bye\n");
  const r = await applyPatch({ patch: MULTI_PATCH }, tmpDir);
  assert.deepEqual(r.added, ["new.txt"]);
  assert.deepEqual(r.updated, ["existing.txt"]);
  assert.deepEqual(r.deleted, ["doomed.txt"]);
  assert.equal(fs.readFileSync(p("new.txt"), "utf8"), "brand new content\n");
  assert.equal(fs.readFileSync(p("existing.txt"), "utf8"), "replaced line\n");
  assert.equal(fs.existsSync(p("doomed.txt")), false);
});

test("applyPatch rolls back every change on unmatched hunk", async () => {
  fs.writeFileSync(p("a.txt"), "keep\n");
  fs.writeFileSync(p("b.txt"), "context\n");
  const bad = `*** Begin Patch
*** Update File: a.txt
@@ keep
-keep
+KEEP
*** Update File: b.txt
@@ context
-nonexistent
+whatever
*** End Patch`;
  await expectRejects(() => applyPatch({ patch: bad }, tmpDir), /does not match/i);
  // a.txt must be restored.
  assert.equal(fs.readFileSync(p("a.txt"), "utf8"), "keep\n");
  assert.equal(fs.readFileSync(p("b.txt"), "utf8"), "context\n");
});

test("applyPatch rejects adding an existing file", async () => {
  fs.writeFileSync(p("exists.txt"), "x");
  const patch = `*** Begin Patch
*** Add File: exists.txt
+dup
*** End Patch`;
  await expectRejects(() => applyPatch({ patch: patch }, tmpDir), /already exists/i);
});

test("applyPatch rejects deleting a missing file and rejects empty patch", async () => {
  const patch = `*** Begin Patch
*** Delete File: ghost.txt
*** End Patch`;
  await expectRejects(() => applyPatch({ patch: patch }, tmpDir), /not found/i);
  await expectRejects(() => applyPatch({ patch: "" }, tmpDir), /non-empty/i);
});

test("applyPatch supports Move to", async () => {
  fs.writeFileSync(p("old.txt"), "content\n");
  const patch = `*** Begin Patch
*** Update File: old.txt
*** Move to: renamed.txt
@@ content
 content
*** End Patch`;
  const r = await applyPatch({ patch: patch }, tmpDir);
  assert.equal(fs.existsSync(p("old.txt")), false);
  assert.equal(fs.readFileSync(p("renamed.txt"), "utf8"), "content\n");
  assert.ok(r.updated.includes("renamed.txt"));
});

test("applyPatch rejects unsafe paths inside the patch", async () => {
  const patch = `*** Begin Patch
*** Add File: ../evil.txt
+nope
*** End Patch`;
  await expectRejects(() => applyPatch({ patch: patch }, tmpDir), /outside workspace/i);
});

test("replacing or moving a file preserves its permission bits", async () => {
  fs.writeFileSync(p("script.sh"), "original\n", { mode: 0o751 });
  await writeFile({ path: "script.sh", content: "updated\n" }, tmpDir);
  assert.equal(fs.statSync(p("script.sh")).mode & 0o777, 0o751);
  await editFile({ path: "script.sh", oldString: "updated", newString: "edited" }, tmpDir);
  assert.equal(fs.statSync(p("script.sh")).mode & 0o777, 0o751);
  const patch = ["*** Begin Patch", "*** Update File: script.sh", "*** Move to: moved.sh",
    "@@ edited", "-edited", "+moved", "*** End Patch"].join("\n");
  await applyPatch({ patch }, tmpDir);
  assert.equal(fs.statSync(p("moved.sh")).mode & 0o777, 0o751);
});

test("read tools may read outside the workspace while write tools stay confined", async () => {
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-outside-"));
  try {
    const source = path.join(outside, "note.txt");
    fs.writeFileSync(source, "outside data\n");
    const sandbox = new SandboxManager("workspace-write", [], tmpDir);
    const read = await readFile({ path: source }, { workspace: tmpDir, sandbox });
    assert.equal(read.content, "outside data");
    // Process introspection stays denied even with unrestricted read paths.
    await expectRejects(() => readFile({ path: "/proc/version" }, { workspace: tmpDir, sandbox }), /access denied/);
    await expectRejects(() => writeFile({ path: path.join(outside, "new.txt"), content: "x" },
      { workspace: tmpDir, sandbox }), /outside workspace/);
    assert.equal(fs.existsSync(path.join(outside, "new.txt")), false);
  } finally {
    await fsp.rm(outside, { recursive: true, force: true });
  }
});
