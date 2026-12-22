import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { saveWorkspaceFile } from "../../src/desktop/workbench.ts";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

async function project(t, content) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "penguin-save-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const file = join(workspace, "a.txt");
  await writeFile(file, content);
  const handle = await open(file);
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  return { scope: { workspace, isDenied: () => false }, file, proto };
}

test("a save that fails part-way keeps the original file", async (t) => {
  const original = "original content\n".repeat(20);
  const { scope, file, proto } = await project(t, original);
  const { write } = proto;
  let calls = 0;
  t.mock.method(proto, "write", function (data, offset, length, position) {
    calls++;
    if (calls === 1) return write.call(this, data, offset, 40, position);
    if (calls === 2) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    return write.call(this, data, offset, length, position);
  });
  await assert.rejects(saveWorkspaceFile(scope, { path: "a.txt", content: "NEW ".repeat(200), baseHash: sha256(original) }),
    (error) => error.code === "save_failed" && /unchanged/.test(error.message));
  assert.equal(await readFile(file, "utf8"), original);
});

test("a save shortens the file and refuses one that changed during the save", async (t) => {
  const { scope, file, proto } = await project(t, "a long first version\n");
  await saveWorkspaceFile(scope, { path: "a.txt", content: "short\n", baseHash: sha256("a long first version\n") });
  assert.equal(await readFile(file, "utf8"), "short\n");

  // Another program appends after the read.
  const { read } = proto;
  let once = true;
  const mock = t.mock.method(proto, "read", async function (...args) {
    const result = await read.apply(this, args);
    if (once && result.bytesRead) { once = false; await writeFile(file, "appended\n", { flag: "a" }); }
    return result;
  });
  await assert.rejects(saveWorkspaceFile(scope, { path: "a.txt", content: "mine\n", baseHash: sha256("short\n") }),
    (error) => error.code === "file_changed" && error.details.hash === sha256("short\nappended\n"));
  assert.equal(await readFile(file, "utf8"), "short\nappended\n");
  mock.mock.restore();

  // Another program replaces the file by rename while the save writes.
  const { sync } = proto;
  t.mock.method(proto, "sync", async function () {
    await writeFile(file + ".new", "theirs\n");
    await rename(file + ".new", file);
    return sync.call(this);
  });
  await assert.rejects(saveWorkspaceFile(scope, { path: "a.txt", content: "mine\n", baseHash: sha256("short\nappended\n") }),
    (error) => error.code === "file_changed" && error.details.hash === sha256("theirs\n"));
  assert.equal(await readFile(file, "utf8"), "theirs\n");
});
