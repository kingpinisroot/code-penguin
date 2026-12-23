import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse, relative } from "node:path";
import { test } from "node:test";
import { sourceList, sourceRead } from "../../src/tools/sources.ts";

test("source tools expose bounded read-only views and reject escapes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-source-"));
  const attached = join(root, "attached");
  await mkdir(join(attached, "src"), { recursive: true });
  await mkdir(join(attached, ".github"), { recursive: true });
  await writeFile(join(attached, "src", "main.ts"), "export const answer = 42;\n");
  await writeFile(join(attached, ".github", "workflows.yml"), "name: checks\n");
  await writeFile(join(attached, ".env"), "API_KEY=not-for-listing\n");
  await symlink(root, join(attached, "escape"));
  const sources = [{ id: "project-ref", name: "attached", path: attached, kind: "folder", scope: "project" }];
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.deepEqual(await sourceList({ sourceId: "project-ref" }, sources), {
    sourceId: "project-ref", entries: [".github/", ".github/workflows.yml", "src/", "src/main.ts"], truncated: false,
  });
  assert.match((await sourceRead({ sourceId: "project-ref", path: "src/main.ts" }, sources)).content, /answer = 42/);
  await assert.rejects(sourceRead({ sourceId: "project-ref", path: "../../outside.txt" }, sources), /outside source/);
  await assert.rejects(sourceRead({ sourceId: "project-ref", path: "escape/secret" }, sources), /Symlink/);
  await assert.rejects(sourceRead({ sourceId: "project-ref", path: ".env" }, sources, (file) => file.endsWith("/.env")), /deny rules/);
});

test("a source ends at its own folder, whatever its name", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-source-edge-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of ["attached/..notes", "attached-evil"]) await mkdir(join(root, folder), { recursive: true });
  await writeFile(join(root, "attached", "..notes", "todo.txt"), "inside\n");
  await writeFile(join(root, "attached-evil", "todo.txt"), "outside\n");
  const read = (path, source, isDenied) => sourceRead({ sourceId: "ref", path },
    [{ id: "ref", name: "ref", path: source, kind: "folder", scope: "project" }], isDenied);

  assert.equal((await read("..notes/todo.txt", join(root, "attached"))).content, "inside\n");
  await assert.rejects(read("../attached-evil/todo.txt", join(root, "attached")), /outside source/);
  await assert.rejects(read("..", join(root, "attached")), /outside source/);

  // The file system root can be attached like any other folder. Deny rules still apply below it.
  const top = parse(root).root;
  const file = join(root, "attached", "..notes", "todo.txt");
  assert.equal((await read(relative(top, file), top)).content, "inside\n");
  await assert.rejects(read(relative(top, file), top, (candidate) => candidate === file), /deny rules/);
});

test("a single-file source reads without a child path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-source-file-"));
  const file = join(root, "notes.md");
  await writeFile(file, "# Notes\n");
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = [{ id: "attachment-ref", name: "notes.md", path: file, kind: "file", scope: "conversation" }];

  assert.deepEqual(await sourceList({ sourceId: "attachment-ref" }, sources), {
    sourceId: "attachment-ref", entries: ["notes.md"], truncated: false,
  });
  assert.equal((await sourceRead({ sourceId: "attachment-ref" }, sources)).content, "# Notes\n");
  await assert.rejects(sourceRead({ sourceId: "attachment-ref", path: "notes.md/child" }, sources), /no child paths/);
});
