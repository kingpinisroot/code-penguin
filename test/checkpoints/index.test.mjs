// PENGUIN: checkpoint store tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CheckpointStore,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_MAX_FILE_COUNT,
} from "../../src/checkpoints/index.ts";

const tmpDirs = [];
function tmpDir(prefix = "penguin-ckpt-test-") {
  const d = path.join(os.tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  tmpDirs.push(d);
  return d;
}

test.after(async () => {
  for (const d of tmpDirs) {
    await fs.rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function writeFileTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  }
}

test("capture snapshots project files, excludes configs and generated directories, and includes Markdown memory", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace });

  await writeFileTree(workspace, {
    "keep.txt": "original content",
    "sub/deep.txt": "deep content",
    ".git/HEAD": "ref: refs/heads/main",
    "node_modules/pkg/index.js": "should be excluded",
    "dist/bundle.js": "should be excluded",
    ".penguin/settings.json": "{}",
    ".penguin/memory/architecture.md": "# Keep this note in snapshots",
  });
  await fs.symlink(path.join(workspace, "keep.txt"), path.join(workspace, "link.txt"));

  const meta = await store.capture("before-edit");
  assert.equal(meta.label, "before-edit");
  assert.equal(meta.workspace, path.resolve(workspace));
  assert.equal(meta.fileCount, 3);
  assert.ok(meta.totalBytes > 0);
  assert.ok(meta.totalBytes <= DEFAULT_MAX_TOTAL_BYTES);
  assert.equal(meta.maxFileCount, DEFAULT_MAX_FILE_COUNT);

  const manifest = JSON.parse(await fs.readFile(path.join(home, "checkpoints", meta.id, "manifest.json"), "utf8"));
  assert.equal(manifest.fileCount, 3);
  assert.ok(manifest.files.some((f) => f.rel === "keep.txt"));
  assert.ok(manifest.files.some((f) => f.rel === "sub/deep.txt"));
  assert.ok(!manifest.files.some((f) => f.rel.includes(".git")));
  assert.ok(!manifest.files.some((f) => f.rel.includes("node_modules")));
  assert.ok(!manifest.files.some((f) => f.rel.includes("dist")));
  assert.ok(!manifest.files.some((f) => f.rel === ".penguin/settings.json"));
  assert.ok(manifest.files.some((f) => f.rel === ".penguin/memory/architecture.md"));
  assert.ok(!manifest.files.some((f) => f.rel === "link.txt"));
});

test("list returns checkpoints newest first", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace });
  await writeFileTree(workspace, { "a.txt": "a" });
  const m1 = await store.capture("first");
  await new Promise((r) => setTimeout(r, 15));
  const m2 = await store.capture("second");

  const list = await store.list();
  assert.equal(list.length, 2);
  assert.equal(list[0].id, m2.id);
  assert.equal(list[1].id, m1.id);
});

test("rewind restores project and memory files and removes new files", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace });

  await writeFileTree(workspace, {
    "original.txt": "ORIGINAL",
    ".penguin/memory/architecture.md": "ORIGINAL KNOWLEDGE",
  });
  const cp = await store.capture("checkpoint");

  await fs.writeFile(path.join(workspace, "original.txt"), "MODIFIED");
  await fs.writeFile(path.join(workspace, "new.txt"), "NEW FILE");
  await fs.writeFile(path.join(workspace, ".penguin/memory/architecture.md"), "MODIFIED KNOWLEDGE");
  await fs.writeFile(path.join(workspace, ".penguin/memory/new.md"), "NEW KNOWLEDGE");

  await store.rewind(cp.id, cp.id);

  assert.equal(await fs.readFile(path.join(workspace, "original.txt"), "utf8"), "ORIGINAL");
  assert.equal(await fs.readFile(path.join(workspace, ".penguin/memory/architecture.md"), "utf8"), "ORIGINAL KNOWLEDGE");
  assert.equal(await fs.access(path.join(workspace, "new.txt")).then(() => true, () => false), false);
  assert.equal(await fs.access(path.join(workspace, ".penguin/memory/new.md")).then(() => true, () => false), false);
});

test("rewind requires explicit confirm matching id", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace });
  await writeFileTree(workspace, { "a.txt": "a" });
  const cp = await store.capture("c");
  await assert.rejects(store.rewind(cp.id, "wrong-confirm"), /confirm/);
});

test("rewind on unknown checkpoint throws", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace });
  await assert.rejects(store.rewind("nope-id", "nope-id"), /not found/);
});

test("keeps latest keepLast checkpoints (prune)", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace, keepLast: 3 });
  await writeFileTree(workspace, { "a.txt": "a" });
  const ids = [];
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 15));
    const m = await store.capture(`c${i}`);
    ids.push(m.id);
  }
  const list = await store.list();
  assert.equal(list.length, 3);
  assert.ok(list.map((m) => m.id).includes(ids[4]));
  assert.ok(!list.map((m) => m.id).includes(ids[0]));
});

test("configurable size cap truncates capture", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const smallCap = 10;
  const store = new CheckpointStore({ penguinHome: home, workspace, maxTotalBytes: smallCap });
  await writeFileTree(workspace, { "big.txt": "this is more than ten bytes" });
  const meta = await store.capture("small-cap");
  assert.ok(meta.totalBytes <= smallCap || meta.fileCount === 0);
  assert.equal(meta.maxTotalBytes, smallCap);
});

test("total size cap default is 25 MB", () => {
  assert.equal(DEFAULT_MAX_TOTAL_BYTES, 25 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_FILE_COUNT, 5000);
});

test("rewind rejects traversal ids and checkpoints from another workspace", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const otherWorkspace = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace });
  await writeFileTree(workspace, { "file.txt": "one" });
  const cp = await store.capture("original");

  await assert.rejects(store.rewind("../../owned", "../../owned"), /Invalid checkpoint id/);

  const manifestPath = path.join(home, "checkpoints", cp.id, "manifest.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  manifest.workspace = otherWorkspace;
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(store.rewind(cp.id, cp.id), /belongs to .*not the current workspace/);
  assert.ok(await fs.readFile(path.join(workspace, "file.txt"), "utf8") === "one");
});
