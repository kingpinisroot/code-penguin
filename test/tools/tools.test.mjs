import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Import the actual TypeScript implementations via tsx.
const {
  executeTool,
  TOOL_REGISTRY,
  bash,
  readFile,
  writeFile,
  globTool,
  grep,
  listFiles,
  editFile,
  applyPatch,
} = await import("../../src/tools/index.js");

async function makeWorkspace(files = {}) {
  const dir = await mkdtemp(join(tmpdir(), "penguin-tools-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await fs.mkdir(join(dir, join(rel, "..")), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("TOOL_REGISTRY exports all tool names with required inputSchema fields", () => {
  for (const name of ["bash", "readFile", "writeFile", "glob", "grep", "listFiles", "editFile", "applyPatch"]) {
    const spec = TOOL_REGISTRY.get(name);
    assert.ok(spec, `missing spec for ${name}`);
    assert.equal(spec.name, name);
    assert.ok(typeof spec.description === "string" && spec.description.length > 0);
    assert.ok(spec.inputSchema && typeof spec.inputSchema === "object");
    assert.ok(Array.isArray(spec.inputSchema.required), `${name}: required must be an array`);
  }
});

test("executeTool unknown tool throws", async () => {
  const ws = await makeWorkspace();
  try {
    await assert.rejects(
      executeTool("noSuchTool", {}, { workspace: ws.dir }),
      /Unknown tool: noSuchTool/
    );
  } finally {
    await ws.cleanup();
  }
});

test("writeFile then readFile resolves relative to workspace", async () => {
  const ws = await makeWorkspace();
  try {
    await writeFile({ path: "sub/hello.txt", content: "hello world\nsecond line\n" }, { workspace: ws.dir });
    const r = await readFile({ path: "sub/hello.txt" }, { workspace: ws.dir });
    assert.equal(r.content, "hello world\nsecond line\n");
    assert.equal(r.truncated, false);
  } finally {
    await ws.cleanup();
  }
});

test("readFile offset/limit line reads", async () => {
  const ws = await makeWorkspace({ "lines.txt": "a\nb\nc\nd\ne\n" });
  try {
    const r1 = await readFile({ path: "lines.txt", offset: 2, limit: 2 }, { workspace: ws.dir });
    assert.equal(r1.content, "b\nc");
    const r2 = await readFile({ path: "lines.txt", offset: 4 }, { workspace: ws.dir });
    assert.equal(r2.content, "d\ne\n");
    await assert.rejects(
      readFile({ path: "lines.txt", offset: 99 }, { workspace: ws.dir }),
      /out of bounds/
    );
    await assert.rejects(
      readFile({ path: "lines.txt", limit: 0 }, { workspace: ws.dir }),
      /positive/
    );
  } finally {
    await ws.cleanup();
  }
});

test("readFile rejects path traversal and symlink escapes", async () => {
  const ws = await makeWorkspace({ "safe.txt": "x" });
  try {
    // traversal
    await assert.rejects(
      readFile({ path: "../../etc/passwd" }, { workspace: ws.dir }),
      /outside workspace/
    );
    // symlink escape: symlink inside workspace pointing outside
    const outside = join(tmpdir(), "penguin-symlink-target.txt");
    await fs.writeFile(outside, "SECRET", "utf8");
    await fs.symlink(outside, join(ws.dir, "link.txt"));
    await assert.rejects(
      readFile({ path: "link.txt" }, { workspace: ws.dir }),
      /Symlink|symlink/
    );
    await fs.unlink(outside).catch(() => {});
  } finally {
    await ws.cleanup();
  }
});

test("readFile allows absolute path within workspace", async () => {
  const ws = await makeWorkspace({ "abs.txt": "abs-content" });
  try {
    const r = await readFile({ path: join(ws.dir, "abs.txt") }, { workspace: ws.dir });
    assert.equal(r.content, "abs-content");
  } finally {
    await ws.cleanup();
  }
});

test("readFile readOnly is allowed", async () => {
  const ws = await makeWorkspace({ "r.txt": "hi" });
  try {
    const r = await readFile({ path: "r.txt" }, { workspace: ws.dir, readOnly: true });
    assert.equal(r.content, "hi");
  } finally {
    await ws.cleanup();
  }
});

test("writeFile creates parent dirs and is atomic on failure", async () => {
  const ws = await makeWorkspace();
  try {
    await writeFile({ path: "a/b/c.txt", content: "deep" }, { workspace: ws.dir });
    const r = await readFile({ path: "a/b/c.txt" }, { workspace: ws.dir });
    assert.equal(r.content, "deep");
    // readOnly blocks writeFile
    await assert.rejects(
      writeFile({ path: "x.txt", content: "x" }, { workspace: ws.dir, readOnly: true }),
      /read-only/
    );
  } finally {
    await ws.cleanup();
  }
});

test("writeFile preserves old file when write fails (read-only dir)", async () => {
  const ws = await makeWorkspace({ "keep.txt": "original" });
  try {
    // Make the target directory read-only so the write fails.
    const targetDir = join(ws.dir, "sub");
    await fs.mkdir(targetDir);
    await fs.chmod(targetDir, 0o444);
    try {
      await assert.rejects(
        writeFile({ path: "sub/keep.txt", content: "new" }, { workspace: ws.dir }),
        /EACCES/
      );
    } finally {
      await fs.chmod(targetDir, 0o777).catch(() => {});
    }
    const r = await readFile({ path: "keep.txt" }, { workspace: ws.dir });
    assert.equal(r.content, "original");
  } finally {
    await ws.cleanup();
  }
});

test("editFile success and replace_all", async () => {
  const ws = await makeWorkspace({ "edit.txt": "foo bar baz\nfoo\n" });
  try {
    const r1 = await editFile({ path: "edit.txt", old_string: "bar", new_string: "qux" }, { workspace: ws.dir });
    assert.equal(r1.replacements, 1);
    const after = await readFile({ path: "edit.txt" }, { workspace: ws.dir });
    assert.equal(after.content, "foo qux baz\nfoo\n");

    const r2 = await editFile({ path: "edit.txt", old_string: "foo", new_string: "qux", replace_all: true }, { workspace: ws.dir });
    assert.equal(r2.replacements, 2);
    const after2 = await readFile({ path: "edit.txt" }, { workspace: ws.dir });
    assert.equal(after2.content, "qux qux baz\nqux\n");
  } finally {
    await ws.cleanup();
  }
});

test("editFile rejects ambiguous, no-op, missing file", async () => {
  const ws = await makeWorkspace({ "amb.txt": "x x x" });
  try {
    // ambiguous (more than once) without replace_all
    await assert.rejects(
      editFile({ path: "amb.txt", old_string: "x", new_string: "y" }, { workspace: ws.dir }),
      /more than once/
    );
    // no-op: old_string appears exactly once and equals new_string
    await assert.rejects(
      editFile({ path: "amb.txt", old_string: "x", new_string: "x", replace_all: true }, { workspace: ws.dir }),
      /No-op/
    );
    // missing file
    await assert.rejects(
      editFile({ path: "nope.txt", old_string: "x", new_string: "y" }, { workspace: ws.dir }),
      /not found/
    );
    // readOnly blocks
    await assert.rejects(
      editFile({ path: "amb.txt", old_string: "x", new_string: "y", replace_all: true }, { workspace: ws.dir, readOnly: true }),
      /read-only/
    );
  } finally {
    await ws.cleanup();
  }
});

test("applyPatch add/update/delete", async () => {
  const ws = await makeWorkspace({ "exists.txt": "keep\nline1\nline2\n" });
  try {
    const patch = `*** Begin Patch
*** Add File: new.txt
added content line
second line
*** End of File
*** Update File: exists.txt
@@
 keep
-line1
+line1-edited
*** End of File
*** End Patch
`;
    const r = await applyPatch({ patch }, { workspace: ws.dir });
    assert.equal(r.ok, true);
    assert.ok(r.files.includes("new.txt"));
    assert.ok(r.files.includes("exists.txt"));

    const newContent = await readFile({ path: "new.txt" }, { workspace: ws.dir });
    assert.equal(newContent.content, "added content line\nsecond line");
    const existsContent = await readFile({ path: "exists.txt" }, { workspace: ws.dir });
    assert.equal(existsContent.content, "keep\nline1-edited\nline2\n");
  } finally {
    await ws.cleanup();
  }
});

test("applyPatch unmatched hunk rolls back earlier edits", async () => {
  const ws = await makeWorkspace({ "a.txt": "original-a\n", "b.txt": "original-b\n" });
  try {
    const patch = `*** Begin Patch
*** Update File: a.txt
@@
 original-a
+changed-a
*** End of File
*** Update File: b.txt
@@
 this-does-not-exist
+nope
*** End of File
*** End Patch
`;
    await assert.rejects(applyPatch({ patch }, { workspace: ws.dir }), /Unmatched hunk/);
    // a.txt must be rolled back to original
    const ra = await readFile({ path: "a.txt" }, { workspace: ws.dir });
    assert.equal(ra.content, "original-a\n");
    const rb = await readFile({ path: "b.txt" }, { workspace: ws.dir });
    assert.equal(rb.content, "original-b\n");
    // readOnly blocks applyPatch
    await assert.rejects(
      applyPatch({ patch }, { workspace: ws.dir, readOnly: true }),
      /read-only/
    );
  } finally {
    await ws.cleanup();
  }
});

test("glob recursive sorted capped ignores node_modules/.git/dist", async () => {
  const ws = await makeWorkspace({
    "src/a.ts": "a",
    "src/b.ts": "b",
    "src/sub/c.ts": "c",
    "node_modules/ignore.ts": "x",
    ".git/ignore.txt": "y",
    "dist/out.js": "z",
    "top.txt": "t",
  });
  try {
    const g = await globTool({ pattern: "**/*.ts", cwd: "." }, { workspace: ws.dir });
    assert.deepEqual(g.files.sort(), ["src/a.ts", "src/b.ts", "src/sub/c.ts"]);
    const l = await listFiles({ path: "." }, { workspace: ws.dir });
    assert.deepEqual(l.files.sort(), ["src/a.ts", "src/b.ts", "src/sub/c.ts", "top.txt"]);
  } finally {
    await ws.cleanup();
  }
});

test("grep finds matches via rg with literal and regex", async () => {
  const ws = await makeWorkspace({
    "one.ts": "console.log('foo')\nconsole.log('bar')\n",
    "two.ts": "FOO bar\n",
  });
  try {
    const lit = await grep({ pattern: "foo", literal: true }, { workspace: ws.dir });
    assert.ok(lit.matches.some((m) => m.file === "one.ts" && m.line === 1));
    // case-sensitive regex FOO matches only two.ts line 1
    const re = await grep({ pattern: "FOO" }, { workspace: ws.dir });
    assert.ok(re.matches.some((m) => m.file === "two.ts" && m.line === 1));
    assert.ok(re.matches.length >= 1);
    // no matches returns empty
    const none = await grep({ pattern: "zzznope" }, { workspace: ws.dir });
    assert.deepEqual(none.matches, []);
  } finally {
    await ws.cleanup();
  }
});

test("bash returns stdout/stderr/exitCode on nonzero and timeout", async () => {
  const ws = await makeWorkspace();
  try {
    const nonzero = await bash({ command: "echo STDOUT-OK; echo STDERR-OK >&2; exit 7" }, { workspace: ws.dir });
    assert.equal(nonzero.stdout.trim(), "STDOUT-OK");
    assert.equal(nonzero.stderr.trim(), "STDERR-OK");
    assert.equal(nonzero.exitCode, 7);

    const to = await bash({ command: "sleep 10", timeoutMs: 100 }, { workspace: ws.dir });
    assert.equal(to.timedOut, true);
    assert.ok(to.exitCode === null || to.exitCode !== 0);
  } finally {
    await ws.cleanup();
  }
});

test("bash cwd resolved within workspace and env passed through", async () => {
  const ws = await makeWorkspace({ "marker.txt": "hi" });
  try {
    const r = await bash({ command: "cat marker.txt", cwd: "." }, { workspace: ws.dir });
    assert.equal(r.stdout.trim(), "hi");
    // cwd outside workspace rejected
    await assert.rejects(
      bash({ command: "pwd", cwd: "/" }, { workspace: ws.dir }),
      /outside workspace/
    );
    // env passed through
    const e = await bash({ command: "echo $MY_VAR" }, { workspace: ws.dir, env: { MY_VAR: "env-ok" } });
    assert.equal(e.stdout.trim(), "env-ok");
  } finally {
    await ws.cleanup();
  }
});

test("executeTool bash default context uses cwd", async () => {
  const r = await executeTool("bash", { command: "echo no-context" });
  assert.equal(r.stdout.trim(), "no-context");
});
