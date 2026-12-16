import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SandboxManager, resolveRealPath } from "../../src/sandbox/manager.ts";
import { executeTool } from "../../src/tools/index.ts";
import { ensureParentDir, writeAtomic, readCapped } from "../../src/tools/fsutil.ts";
import { readBoundedFile, readTextFile } from "../../src/util/fsx.ts";
import { sourceRead } from "../../src/tools/sources.ts";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "penguin-path-boundaries-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(workspace, ".env"), "TOKEN=CANARY_ENV\n");
  await writeFile(join(workspace, "src", "app.ts"), "export const ok = 1;\n");
  await writeFile(join(outside, "secret.txt"), "CANARY_OUTSIDE\n");
  const sandbox = new SandboxManager("workspace-write", [join(outside, "secret.txt")], workspace);
  const context = { workspace, sandbox };
  return { root, workspace, outside, sandbox, context };
}

function mkfifo(target) {
  execFileSync("mkfifo", [target]);
}

test("sandbox write validation follows symlinks to their real target", async (t) => {
  const { workspace, outside, sandbox } = await fixture(t);
  await symlink(outside, join(workspace, "escape-dir"));
  await symlink(join(outside, "new.txt"), join(workspace, "dangling"));
  await symlink(join(workspace, "src", "app.ts"), join(workspace, "inside-link"));
  await symlink(join(workspace, "src"), join(workspace, "src-link"));

  for (const target of ["escape-dir/new.txt", "escape-dir", "dangling", "escape-dir/deep/missing/file"]) {
    assert.throws(() => sandbox.validateWritePath(join(workspace, target)), /outside workspace|denied/, target);
  }
  // Intentional symlinks that stay inside the workspace remain usable.
  sandbox.validateWritePath(join(workspace, "inside-link"));
  sandbox.validateWritePath(join(workspace, "src-link", "new.ts"));
  sandbox.validateWritePath(join(workspace, "src", "fresh", "file.ts"));
});

test("symlink and real-path aliases cannot bypass deny rules", async (t) => {
  const { root, workspace, outside, sandbox } = await fixture(t);
  await symlink(join(workspace, ".env"), join(workspace, "config.txt"));
  await symlink(join(outside, "secret.txt"), join(workspace, "notes.md"));
  await symlink(outside, join(workspace, "linked"));

  for (const alias of ["config.txt", "notes.md", "linked/secret.txt"]) {
    const absolute = join(workspace, alias);
    assert.equal(sandbox.isToolPathDenied(absolute), true, alias);
    assert.throws(() => sandbox.validateReadPath(absolute), /denied/, alias);
    assert.throws(() => sandbox.validateWritePath(absolute), /denied|outside/, alias);
  }
  assert.equal(sandbox.isToolPathDenied(join(workspace, "src", "app.ts")), false);

  // A deny rule written through a symlinked directory also covers the real location.
  const realHome = join(root, "real-home");
  await mkdir(join(realHome, ".ssh"), { recursive: true });
  await writeFile(join(realHome, ".ssh", "id_rsa"), "CANARY_KEY\n");
  await symlink(realHome, join(root, "home-link"));
  const aliased = new SandboxManager("workspace-write", [join(root, "home-link", ".ssh")], workspace);
  assert.equal(aliased.isPathDenied(join(realHome, ".ssh", "id_rsa")), true);
  assert.throws(() => aliased.validateReadPath(join(realHome, ".ssh", "id_rsa")), /denied/);

  // Full Access keeps deny rules for aliases too.
  const off = new SandboxManager("off", [], workspace);
  assert.throws(() => off.validateReadPath(join(workspace, "config.txt")), /denied/);
});

test("real-path resolution handles dangling links and loops", async (t) => {
  const { workspace, outside } = await fixture(t);
  await symlink(join(outside, "a", "b"), join(workspace, "dangling"));
  assert.equal(resolveRealPath(join(workspace, "dangling", "c")), join(outside, "a", "b", "c"));
  await symlink(join(workspace, "loop-b"), join(workspace, "loop-a"));
  await symlink(join(workspace, "loop-a"), join(workspace, "loop-b"));
  assert.throws(() => resolveRealPath(join(workspace, "loop-a")));
});

test("direct file tools refuse symlinked targets and parents", async (t) => {
  const { workspace, outside, context } = await fixture(t);
  await symlink(outside, join(workspace, "out"));
  await symlink(join(outside, "secret.txt"), join(workspace, "secret-link.txt"));

  await assert.rejects(executeTool("writeFile", { path: "out/new.txt", content: "x" }, context), /Symlink/);
  await assert.rejects(executeTool("writeFile", { path: "secret-link.txt", content: "x" }, context), /Symlink/);
  await assert.rejects(executeTool("editFile", { path: "secret-link.txt", oldString: "CANARY", newString: "X" }, context), /Symlink/);
  await assert.rejects(executeTool("applyPatch", {
    patch: "*** Begin Patch\n*** Add File: out/added.txt\n+x\n*** End Patch",
  }, context), /Symlink/);
  await writeFile(join(workspace, "move-me.txt"), "hello\n");
  await assert.rejects(executeTool("applyPatch", {
    patch: "*** Begin Patch\n*** Update File: move-me.txt\n*** Move to: out/moved.txt\n@@ -1,1 +1,1 @@\n-hello\n+bye\n*** End Patch",
  }, context), /Symlink/);
  // Reads follow a symlink only when its real target is not denied.
  await assert.rejects(executeTool("readFile", { path: "secret-link.txt" }, context), /denied/);
  await symlink(join(workspace, "src", "app.ts"), join(workspace, "app-link.ts"));
  assert.match((await executeTool("readFile", { path: "app-link.ts" }, context)).content, /ok = 1/);

  assert.deepEqual(await readdir(outside), ["secret.txt"]);
  assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "CANARY_OUTSIDE\n");
  assert.equal(await readFile(join(workspace, "move-me.txt"), "utf8"), "hello\n");
});

test("directory creation and atomic writes refuse a parent swapped for a symlink", async (t) => {
  const { workspace, outside } = await fixture(t);
  await symlink(outside, join(workspace, "swapped"));
  await assert.rejects(ensureParentDir(join(workspace, "swapped", "a", "b", "file.txt")), /Symlink/);
  await assert.rejects(writeAtomic(join(workspace, "swapped", "file.txt"), "x"), /outside its validated directory/);
  assert.deepEqual(await readdir(outside), ["secret.txt"]);
  // Ordinary nested creation still works.
  await ensureParentDir(join(workspace, "fresh", "a", "b", "file.txt"));
  assert.ok((await stat(join(workspace, "fresh", "a", "b"))).isDirectory());
});

test("FIFOs and other non-regular files are rejected without blocking", { timeout: 10_000 }, async (t) => {
  const { workspace, context } = await fixture(t);
  mkfifo(join(workspace, "pipe"));
  await assert.rejects(executeTool("readFile", { path: "pipe" }, context), /denied|Not a regular file/);
  await assert.rejects(readCapped(join(workspace, "pipe")), /Not a regular file/);
  await assert.rejects(readBoundedFile(join(workspace, "pipe")), { code: "not_regular" });
  await assert.rejects(readTextFile(join(workspace, "src")), { code: "not_regular" });

  const source = { id: "src", kind: "folder", name: "workspace", path: workspace };
  await assert.rejects(sourceRead({ sourceId: "src", path: "pipe" }, [source]), /regular file/);
  assert.match((await sourceRead({ sourceId: "src", path: "src/app.ts" }, [source])).content, /ok = 1/);
});

test("bounded reads enforce size limits, refuse symlinks, and verify the real path", async (t) => {
  const { workspace, outside } = await fixture(t);
  const big = join(workspace, "big.bin");
  await writeFile(big, Buffer.alloc(4096, 97));
  await assert.rejects(readBoundedFile(big, { maxBytes: 1024 }), { code: "too_large" });
  const partial = await readBoundedFile(big, { maxBytes: 1024, truncate: true });
  assert.equal(partial.data.length, 1024);
  assert.equal(partial.truncated, true);
  assert.equal((await readBoundedFile(big, { maxBytes: 4096 })).truncated, false);

  await symlink(join(outside, "secret.txt"), join(workspace, "alias.txt"));
  await assert.rejects(readBoundedFile(join(workspace, "alias.txt")), { code: "symlink" });
  const followed = await readBoundedFile(join(workspace, "alias.txt"), { followSymlinks: true });
  assert.equal(followed.data.toString(), "CANARY_OUTSIDE\n");

  const seen = [];
  await readBoundedFile(join(workspace, "alias.txt"), { followSymlinks: true, verify: (real) => seen.push(real) });
  if (process.platform === "linux") assert.deepEqual(seen, [join(outside, "secret.txt")]);
  await assert.rejects(readBoundedFile(join(workspace, "alias.txt"), {
    followSymlinks: true,
    verify: () => { throw new Error("denied by verifier"); },
  }), /denied by verifier/);
});

function move(destination, tail = "") {
  return { patch: `*** Begin Patch
*** Update File: start.txt
*** Move to: ${destination}
@@ body
-original
+changed
${tail}*** End Patch` };
}

test("patch moves reject occupied, identical, denied and symlink targets before any change", async t => {
  const { workspace, outside, context } = await fixture(t);
  const source = join(workspace, "start.txt");
  await writeFile(source, "original\n");
  await writeFile(join(workspace, "occupied"), "keep");
  await symlink(join(outside, "missing"), join(workspace, "dangling"));
  await symlink(join(workspace, "occupied"), join(workspace, "alias"));
  for (const dest of ["occupied", "src", "./start.txt", "alias", "dangling", "../outside/secret.txt"]) {
    await assert.rejects(executeTool("applyPatch", move(dest), context), /exists|Symlink|outside|denied/);
    assert.equal(await readFile(source, "utf8"), "original\n");
  }
  await assert.rejects(executeTool("applyPatch", move("safe.txt"), { workspace, isPathDenied: p => p.endsWith("/safe.txt") }), /denied/);
  assert.equal(await readFile(join(workspace, "occupied"), "utf8"), "keep");
  const next = join(workspace, "START.txt");
  if (await stat(next).catch(() => undefined)) await assert.rejects(executeTool("applyPatch", move("START.txt"), context), /exists/);
  else {
    await executeTool("applyPatch", move("START.txt"), context);
    assert.equal(await readFile(next, "utf8"), "changed\n");
    await assert.rejects(stat(source), { code: "ENOENT" });
  }
});

test("patch no-clobber publication handles late arrivals and rolls back a previous move", async t => {
  const { workspace, context } = await fixture(t);
  const fs = (await import("node:fs/promises")).default;
  const source = join(workspace, "start.txt");
  await writeFile(source, "original\n");
  const link = fs.link;
  t.mock.method(fs, "link", async (temp, target) => {
    if (target.endsWith("/late.txt")) await writeFile(join(workspace, "late.txt"), "arrived");
    return link(temp, target);
  });
  await assert.rejects(executeTool("applyPatch", move("late.txt"), context), /EEXIST/);
  assert.equal(await readFile(source, "utf8"), "original\n");
  assert.equal(await readFile(join(workspace, "late.txt"), "utf8"), "arrived");
  await fs.unlink(join(workspace, "late.txt"));
  await assert.rejects(executeTool("applyPatch", move("moved.txt", "*** Add File: late.txt\n+later\n"), context), /EEXIST/);
  assert.equal(await readFile(source, "utf8"), "original\n");
  assert.equal(await readFile(join(workspace, "late.txt"), "utf8"), "arrived");
  await assert.rejects(stat(join(workspace, "moved.txt")), { code: "ENOENT" });
});

test("descriptor anchored mutation resists an ancestor swap during publication", async t => {
  const { workspace, outside } = await fixture(t);
  const fs = (await import("node:fs/promises")).default;
  const src = join(workspace, "src");
  const rename = fs.rename;
  await writeFile(join(outside, "app.ts"), "untouched");
  t.mock.method(fs, "rename", async (temp, target) => {
    await rename(src, join(workspace, "old"));
    await symlink(outside, src);
    return rename(temp, target);
  });
  if (process.platform === "linux") {
    await writeAtomic(join(src, "app.ts"), "updated");
    assert.equal(await readFile(join(workspace, "old", "app.ts"), "utf8"), "updated");
  } else await assert.rejects(writeAtomic(join(src, "app.ts"), "updated"));
  assert.equal(await readFile(join(outside, "app.ts"), "utf8"), "untouched");
});

test("source and context reads reject ancestor aliases and hard links on the opened descriptor", async t => {
  const { workspace, outside } = await fixture(t);
  const fs = (await import("node:fs/promises")).default;
  const source = { id: "local", kind: "folder", name: "work", path: workspace };
  const attached = join(workspace, "src", "app.ts");
  await fs.link(join(outside, "secret.txt"), join(workspace, "alias"));
  await assert.rejects(sourceRead({ sourceId: "local", path: "alias" }, [source]), /regular file/);
  await fs.rename(join(workspace, "src"), join(workspace, "original"));
  await symlink(outside, join(workspace, "src"));
  await writeFile(join(outside, "app.ts"), "private");
  await assert.rejects(readBoundedFile(attached, { strictPath: true }), { code: "denied" });
  await assert.rejects(readCapped(attached, 100, 100, { noFollow: true }), /moved|Symlink/);
});

test("patch move rolls back the destination when source removal fails", async t => {
  const { workspace, context } = await fixture(t);
  const fs = (await import("node:fs/promises")).default;
  await writeFile(join(workspace, "start.txt"), "original\n");
  const unlink = fs.unlink;
  t.mock.method(fs, "unlink", async file => {
    if (file.endsWith("/start.txt")) throw new Error("simulated source removal failure");
    await unlink(file);
  });
  await assert.rejects(executeTool("applyPatch", move("out.txt"), context), /simulated source removal/);
  assert.equal(await readFile(join(workspace, "start.txt"), "utf8"), "original\n");
  await assert.rejects(stat(join(workspace, "out.txt")), { code: "ENOENT" });
});
