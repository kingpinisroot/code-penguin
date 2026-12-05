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

test("oversized files are skipped and a partial rewind leaves all uncaptured files alone", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace, maxTotalBytes: 10 });
  await writeFileTree(workspace, { "a-big.txt": "this is more than ten bytes", "z-small.txt": "original" });
  const meta = await store.capture("small-cap");
  assert.equal(meta.truncated, true);
  assert.equal(meta.fileCount, 1);
  assert.equal(meta.totalBytes, 8);
  assert.equal(JSON.parse(await fs.readFile(path.join(home, "checkpoints", meta.id, "manifest.json"))).truncated, true);

  await writeFileTree(workspace, { "a-big.txt": "still here", "z-small.txt": "changed", "new.txt": "new" });
  await store.rewind(meta.id, meta.id);
  for (const [file, contents] of Object.entries({ "a-big.txt": "still here", "z-small.txt": "original", "new.txt": "new" })) {
    assert.equal(await fs.readFile(path.join(workspace, file), "utf8"), contents);
  }
});

test("a file count cap persists incompleteness and prevents rewind deletion", async () => {
  const workspace = tmpDir();
  const store = new CheckpointStore({ penguinHome: tmpDir(), workspace, maxFileCount: 1 });
  await writeFileTree(workspace, { "a.txt": "a", "b.txt": "b" });
  const meta = await store.capture("count cap");
  assert.equal(meta.truncated, true);
  assert.equal((await store.list())[0].truncated, true);
  await store.rewind(meta.id, meta.id);
  assert.deepEqual((await fs.readdir(workspace)).sort(), ["a.txt", "b.txt"]);
});

test("empty checkpoints and legacy checkpoints never authorize deletion", async () => {
  const workspace = tmpDir();
  const home = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace });
  await fs.mkdir(workspace);
  const empty = await store.capture("empty");
  assert.equal(empty.truncated, false);
  await writeFileTree(workspace, { "before.txt": "old" });
  await store.rewind(empty.id, empty.id);
  const legacy = await store.capture("legacy");
  const manifestPath = path.join(home, "checkpoints", legacy.id, "manifest.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath));
  delete manifest.truncated;
  await fs.writeFile(manifestPath, JSON.stringify(manifest));

  await writeFileTree(workspace, { "before.txt": "changed", "new.txt": "keep" });
  await store.rewind(legacy.id, legacy.id);
  assert.equal(await fs.readFile(path.join(workspace, "before.txt"), "utf8"), "old");
  assert.equal(await fs.readFile(path.join(workspace, "new.txt"), "utf8"), "keep");
});

test("secret paths stay out of private storage and stay untouched when the policy changes", async () => {
  const workspace = tmpDir();
  const home = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace, denyPaths: ["private/data", "vault"] });
  await writeFileTree(workspace, {
    "nested/.env": "secret", "private/data/key": "secret", "sub/vault/key": "secret",
    "nested/script": "old", "nested/.env.example": "public",
  });
  await fs.chmod(path.join(workspace, "nested/script"), 0o751);
  const meta = await store.capture("private");
  const root = path.join(home, "checkpoints");
  const base = path.join(root, meta.id);
  const files = path.join(base, "files");
  for (const dir of [root, base, files, path.join(files, "nested")]) {
    assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  }
  for (const file of [path.join(base, "manifest.json"), path.join(files, "nested/script")]) {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  }
  assert.deepEqual((await fs.readdir(files)).sort(), ["nested"]);
  assert.deepEqual((await fs.readdir(path.join(files, "nested"))).sort(), [".env.example", "script"]);
  await fs.chmod(path.join(workspace, "nested/script"), 0o644);
  await writeFileTree(workspace, { "nested/.env": "changed", "private/data/key": "changed", "sub/vault/key": "changed" });
  await new CheckpointStore({ penguinHome: home, workspace }).rewind(meta.id, meta.id);
  for (const rel of ["nested/.env", "private/data/key", "sub/vault/key"]) {
    assert.equal(await fs.readFile(path.join(workspace, rel), "utf8"), "changed");
  }
  assert.equal((await fs.stat(path.join(workspace, "nested/script"))).mode & 0o777, 0o751);
});

test("rewind refuses symlinked destination parents and leaves other files alone", async () => {
  const workspace = tmpDir();
  const outside = tmpDir();
  const store = new CheckpointStore({ penguinHome: tmpDir(), workspace });
  await writeFileTree(workspace, { "nested/a.txt": "snapshot" });
  await writeFileTree(outside, { "a.txt": "outside" });
  const meta = await store.capture("before symlink");
  await fs.rm(path.join(workspace, "nested"), { recursive: true });
  await fs.symlink(outside, path.join(workspace, "nested"));
  await writeFileTree(workspace, { "new.txt": "keep" });

  await assert.rejects(store.rewind(meta.id, meta.id), /Symlink component rejected/);
  assert.equal(await fs.readFile(path.join(outside, "a.txt"), "utf8"), "outside");
  assert.equal(await fs.readFile(path.join(workspace, "new.txt"), "utf8"), "keep");
});

test("an incomplete manifest or missing snapshot file cannot authorize deletion", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const store = new CheckpointStore({ penguinHome: home, workspace });
  await writeFileTree(workspace, { "a.txt": "a", "b.txt": "b" });
  const meta = await store.capture("before missing data");
  const base = path.join(home, "checkpoints", meta.id);
  const manifestPath = path.join(base, "manifest.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath));
  await writeFileTree(workspace, { "new.txt": "keep" });
  await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, files: manifest.files.slice(0, 1) }));
  await store.rewind(meta.id, meta.id);
  assert.equal(await fs.readFile(path.join(workspace, "b.txt"), "utf8"), "b");
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  await fs.unlink(path.join(base, "files", "b.txt"));
  await assert.rejects(store.rewind(meta.id, meta.id), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(workspace, "new.txt"), "utf8"), "keep");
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
