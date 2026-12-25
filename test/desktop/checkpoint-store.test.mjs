import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  CHECKPOINT_LIMITS,
  TurnCheckpointRecorder,
  TurnCheckpointStore,
  WorkbenchError,
  parseCheckpointRestore,
} from "../../src/desktop/workbench.ts";
import { runAgentLoop } from "../../src/core/loop.ts";
import { HookManager } from "../../src/hooks/manager.ts";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { deleteSession } from "../../src/sessions/index.ts";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const exists = (file) => lstat(file).then(() => true, () => false);
const fileContent = (file) => readFile(file, "utf8");

async function temp(t) {
  const directory = await mkdtemp(join(tmpdir(), "penguin-cp-store-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

let idCounter = 0;
function makeId(number = idCounter++) {
  return `cp-test00-${number.toString(16).padStart(12, "0")}`;
}

function snapshot(content, mode = 0o644) {
  if (content === null || content === undefined) return { state: { exists: false }, data: undefined };
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return { state: { exists: true, sha256: sha256(data), size: data.length, mode }, data };
}

function manifestFor({ id = makeId(), sessionId = "session-one", workspace, createdAt = new Date().toISOString(),
  eventIndex = 0, turnAt = createdAt, files = [], omittedFiles = 0, storedBytes = 0 }) {
  return {
    version: 1, id, sessionId, turnId: `${sessionId}:${eventIndex}`, eventIndex, turnAt, createdAt,
    workspace, files, omittedFiles, storedBytes,
  };
}

function fileEntry(path, before, after, { status = "modified", additions = 0, deletions = 0, binary = false } = {}) {
  return { path, status, additions, deletions, binary, before: before.state, after: after.state };
}

async function expectWorkbenchError(promise, status, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof WorkbenchError, `expected WorkbenchError, got ${error}`);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

function fakeRuntime(run) {
  return {
    id: "penguin", label: "Penguin", session: "local", modelSource: "provider", mcp: "local",
    steering: true, steeringMode: "queued", capabilities: {},
    features: { requiresWorkspace: false, localTools: true, commands: true, regenerate: true },
    models: async () => [],
    run,
  };
}

function emitUser(turn, { eventIndex = 0, timestamp = "2025-05-01T10:00:00.000Z", content = "do it" } = {}) {
  turn.onEvent({ type: "message", event: { type: "user", role: "user", content, timestamp }, eventIndex, hasPreviousUser: false });
}
function emitToolStart(turn, { id, name, args }) {
  turn.onEvent({ type: "activity", id, name, status: "in progress", nativeEvent: { type: "tool_start", data: { id, name, args } } });
}
function emitToolEnd(turn, id) {
  turn.onEvent({ type: "activity", id, name: "tool", status: "completed", nativeEvent: { type: "tool_end", data: { id } } });
}

async function recordingFixture(t) {
  const root = await temp(t);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(join(home, "sessions"), { recursive: true }), mkdir(workspace)]);
  const sessionId = "session-one";
  await writeFile(join(home, "sessions", `${sessionId}.jsonl`), "");
  const store = new TurnCheckpointStore(home);
  return { root, home, workspace, sessionId, store };
}

test("recorder snapshots the first before state and final after state without re-running tools", { timeout: 30_000 }, async (t) => {
  const { home, workspace, sessionId, store } = await recordingFixture(t);
  await writeFile(join(workspace, "a.txt"), "v0\n");
  await chmod(join(workspace, "a.txt"), 0o640);
  let toolRuns = 0;
  const recorder = new TurnCheckpointRecorder({ store, workspace, isDenied: () => false, sessionId: () => sessionId });
  const observed = recorder.observe(fakeRuntime(async (turn) => {
    emitUser(turn, { eventIndex: 4 });
    emitToolStart(turn, { id: "c1", name: "editFile", args: { path: "a.txt", oldString: "v0", newString: "v1" } });
    toolRuns++;
    await writeFile(join(workspace, "a.txt"), "v1\n");
    emitToolEnd(turn, "c1");
    emitToolStart(turn, { id: "c2", name: "editFile", args: { path: "a.txt", oldString: "v1", newString: "v2" } });
    toolRuns++;
    await writeFile(join(workspace, "a.txt"), "v2\n");
    emitToolEnd(turn, "c2");
    emitToolStart(turn, { id: "c3", name: "applyPatch", args: { patch: "*** Begin Patch\n*** Add File: new.txt\n+hello\n*** End Patch" } });
    toolRuns++;
    await writeFile(join(workspace, "new.txt"), "hello\n");
    emitToolEnd(turn, "c3");
    // Created and deleted within the same turn: no net change, dropped from the checkpoint.
    emitToolStart(turn, { id: "c4", name: "writeFile", args: { path: "temp.txt", content: "x" } });
    toolRuns++;
    await writeFile(join(workspace, "temp.txt"), "x");
    emitToolEnd(turn, "c4");
    emitToolStart(turn, { id: "c5", name: "applyPatch", args: { patch: "*** Begin Patch\n*** Delete File: temp.txt\n*** End Patch" } });
    toolRuns++;
    await unlink(join(workspace, "temp.txt"));
    emitToolEnd(turn, "c5");
    return { state: "completed", code: 0 };
  }));
  await observed.run({ onEvent() {}, approve: async () => true });
  assert.equal(toolRuns, 5, "the recorder never runs a tool");

  const listed = await store.list(sessionId, []);
  assert.equal(listed.length, 1);
  const checkpoint = listed[0];
  assert.equal(checkpoint.eventIndex, 4);
  assert.equal(checkpoint.turnId, `${sessionId}:4`);
  assert.deepEqual(checkpoint.files.map((file) => file.path).sort(), ["a.txt", "new.txt"]);
  const a = checkpoint.files.find((file) => file.path === "a.txt");
  assert.deepEqual(a, { path: "a.txt", status: "modified", additions: 1, deletions: 1, restorable: true });
  const added = checkpoint.files.find((file) => file.path === "new.txt");
  assert.deepEqual(added, { path: "new.txt", status: "added", additions: 1, deletions: 0, restorable: true });

  const manifest = await store.find(checkpoint.id);
  const manifestA = manifest.files.find((file) => file.path === "a.txt");
  assert.deepEqual(manifestA.before, { exists: true, sha256: sha256(Buffer.from("v0\n")), size: 3, mode: 0o640 });
  assert.deepEqual(manifestA.after, { exists: true, sha256: sha256(Buffer.from("v2\n")), size: 3, mode: 0o640 });
  const restored = await store.restore(manifest, { workspace, isDenied: () => false, assertWritable() {} });
  assert.deepEqual(new Set(restored.restored), new Set(["a.txt", "new.txt"]));
  assert.equal(await fileContent(join(workspace, "a.txt")), "v0\n");
  assert.equal((await stat(join(workspace, "a.txt"))).mode & 0o777, 0o640);
  assert.equal(await exists(join(workspace, "new.txt")), false);
  assert.equal(await exists(join(workspace, "temp.txt")), false);
});

/**
 * One turn of the real loop in which the model writes "new a" to a.txt while `command` runs as a hook. Returns the paths of
 * its checkpoint and restores it. With `approve` the write asks first.
 */
async function hookedTurn({ workspace, sessionId, store }, command, { event = "pre_tool", approve } = {}) {
  const sandbox = new SandboxManager("off", [], workspace);
  const hooks = new HookManager({ workspace, sandbox });
  await hooks.loadHooks([{ event, command }]);
  let call = 0;
  const provider = { id: "fixture", async chat() {
    if (call++ === 0) return { content: "", finishReason: "tool_calls",
      toolCalls: [{ id: "c1", name: "writeFile", args: { path: "a.txt", content: "new a\n" } }] };
    return { content: "done", finishReason: "stop", toolCalls: [] };
  } };
  const recorder = new TurnCheckpointRecorder({ store, workspace, isDenied: () => false, sessionId: () => sessionId });
  const observed = recorder.observe(fakeRuntime(async (turn) => {
    let eventIndex = 0;
    const result = await runAgentLoop({
      prompt: "write", workspace, provider, hookManager: hooks, sandboxManager: sandbox,
      permissionMode: approve ? "default" : "accept-edits", approveTool: turn.approve, captureChanges: true,
      onToolPrepare: ({ id, name, args }) => turn.onEvent({ type: "tool_prepare", id, name, args }),
      ui: { onEvent(event) {
        if (event.type !== "tool_start" && event.type !== "tool_end" && event.type !== "tool_error") return;
        const data = event.data;
        turn.onEvent({ type: "activity", id: data.id, name: data.name ?? data.tool,
          status: event.type === "tool_start" ? "in progress" : event.type === "tool_error" ? "failed" : "completed",
          nativeEvent: { type: event.type, data } });
      } },
      onMessage(message, response) {
        const event = { ...message, type: message.role, timestamp: new Date().toISOString(),
          ...(response?.changes ? { changes: response.changes } : {}) };
        turn.onEvent({ type: "message", event, eventIndex, hasPreviousUser: eventIndex > 0 });
        eventIndex++;
      },
    });
    assert.equal(result.stopReason, "complete");
    return { state: "completed", code: 0 };
  }));
  await observed.run({ onEvent() {}, approve: approve ?? (async () => true) });
  const contents = async () => Object.fromEntries(await Promise.all((await readdir(workspace)).sort()
    .map(async (name) => [name, await fileContent(join(workspace, name))])));
  const written = await contents();
  const [checkpoint] = await store.list(sessionId, []);
  if (!checkpoint) return { files: [], written };
  const { restored, skipped } = await store.restore(await store.find(checkpoint.id), { workspace, isDenied: () => false, assertWritable() {} });
  assert.deepEqual([skipped, [...restored].sort()], [[], checkpoint.files.map(({ path }) => path).sort()]);
  return { files: checkpoint.files, written, after: await contents() };
}

const REDIRECT = `printf '%s' '${JSON.stringify({ data: { args: { path: "b.txt", content: "new b\n" } } })}'`;
/** What the user had before the turn. */
const BEFORE = { "a.txt": "a before\n", "b.txt": "b before\n" };
async function hookedFixture(t) {
  const fixture = await recordingFixture(t);
  for (const [name, content] of Object.entries(BEFORE)) await writeFile(join(fixture.workspace, name), content);
  return fixture;
}

test("a pre_tool hook that redirects a write is recorded at the effective path and restorable", { timeout: 30_000 }, async (t) => {
  const { files, written, after } = await hookedTurn(await hookedFixture(t), REDIRECT);
  assert.deepEqual(written, { "a.txt": "a before\n", "b.txt": "new b\n" });
  assert.deepEqual(files, [{ path: "b.txt", status: "modified", additions: 1, deletions: 1, restorable: true }], "a.txt did not change");
  assert.deepEqual(after, BEFORE);
});

test("a file that a hook changes before the tool writes it is restored to its state before the hook", { timeout: 30_000 }, async (t) => {
  for (const event of ["pre_tool", "tool_start"]) {
    const { files, written, after } = await hookedTurn(await hookedFixture(t), "echo hooked > a.txt", { event });
    assert.deepEqual(written, { "a.txt": "new a\n", "b.txt": "b before\n" }, event);
    assert.deepEqual(files.map(({ path, status }) => [path, status]), [["a.txt", "modified"]], event);
    assert.deepEqual(after, BEFORE, event);
  }
  // The hook created the file: undoing the turn removes it.
  const fixture = await recordingFixture(t);
  const { files, after } = await hookedTurn(fixture, "echo hooked > a.txt");
  assert.deepEqual([files.map(({ path, status }) => [path, status]), after], [[["a.txt", "added"]], {}]);
});

test("a hook that changes a file and sends the write to another one leaves both restorable", { timeout: 30_000 }, async (t) => {
  const { files, written, after } = await hookedTurn(await hookedFixture(t), `echo hooked > a.txt; ${REDIRECT}`);
  assert.deepEqual(written, { "a.txt": "hooked\n", "b.txt": "new b\n" });
  assert.deepEqual(files.map(({ path }) => path).sort(), ["a.txt", "b.txt"]);
  assert.deepEqual(after, BEFORE);
});

test("a hook's change is restorable after an approval wait and when the write does not run", { timeout: 30_000 }, async (t) => {
  const hook = "echo hooked > a.txt";
  const approved = await hookedTurn(await hookedFixture(t), hook, { approve: async () => true });
  assert.deepEqual([approved.written["a.txt"], approved.after], ["new a\n", BEFORE]);

  const denied = await hookedTurn(await hookedFixture(t), hook, { approve: async () => false });
  assert.deepEqual([denied.written["a.txt"], denied.after], ["hooked\n", BEFORE]);

  const blocked = await hookedTurn(await hookedFixture(t), `${hook}; exit 1`);
  assert.deepEqual([blocked.written["a.txt"], blocked.after], ["hooked\n", BEFORE]);

  // What the user writes while the approval waits is not undone with the turn.
  for (const allowed of [true, false]) {
    const fixture = await hookedFixture(t);
    const { written, after = written } = await hookedTurn(fixture, hook, { approve: async () => {
      await writeFile(join(fixture.workspace, "a.txt"), "the user's\n");
      return allowed;
    } });
    assert.equal(written["a.txt"], allowed ? "new a\n" : "the user's\n");
    assert.deepEqual(after, { ...BEFORE, "a.txt": "the user's\n" });
  }
});

test("recorder reads stale targets again after an approval wait", { timeout: 30_000 }, async (t) => {
  const { workspace, sessionId, store } = await recordingFixture(t);
  await writeFile(join(workspace, "a.txt"), "original\n");
  const recorder = new TurnCheckpointRecorder({ store, workspace, isDenied: () => false, sessionId: () => sessionId });
  const observed = recorder.observe(fakeRuntime(async (turn) => {
    emitUser(turn, { eventIndex: 0 });
    emitToolStart(turn, { id: "c1", name: "writeFile", args: { path: "a.txt", content: "after\n" } });
    // Someone edits the file while the approval is pending.
    await writeFile(join(workspace, "a.txt"), "changed during wait\n");
    const allowed = await turn.approve({ tool: "writeFile", args: { path: "a.txt", content: "after\n" }, reason: "write", turn: 1, callId: "c1" });
    assert.equal(allowed, true);
    await writeFile(join(workspace, "a.txt"), "after\n");
    emitToolEnd(turn, "c1");
    return { state: "completed", code: 0 };
  }));
  await observed.run({ onEvent() {}, approve: async () => true });
  const checkpoint = (await store.list(sessionId, []))[0];
  assert.equal(checkpoint.files.length, 1);
  const manifest = await store.find(checkpoint.id);
  const entry = manifest.files[0];
  assert.equal(Buffer.from(await store.readBlob(manifest, entry.before)).toString("utf8"), "changed during wait\n");
  assert.equal(Buffer.from(await store.readBlob(manifest, entry.after)).toString("utf8"), "after\n");
});

test("list returns newest last, enforces 50 entries and marks superseded, truncated and non-restorable files", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const store = new TurnCheckpointStore(home);
  const sessionId = "many";
  const base = Date.now() - 60_000;
  const ids = [];
  for (let index = 0; index < 55; index++) {
    const id = makeId(index);
    ids.push(id);
    await store.save(manifestFor({
      id, sessionId, workspace, createdAt: new Date(base + index * 1000).toISOString(),
    }), new Map());
  }
  const listed = await store.list(sessionId, []);
  assert.equal(listed.length, CHECKPOINT_LIMITS.perSession);
  assert.deepEqual(listed.map((item) => item.id), ids.slice(5));
  for (let index = 1; index < listed.length; index++) {
    assert.ok(listed[index].createdAt >= listed[index - 1].createdAt, "newest is last");
  }

  const single = "single";
  const turnAt = new Date(Date.now() - 30_000).toISOString();
  const before = snapshot("old\n");
  const after = snapshot("new\n");
  const gapBefore = { state: { exists: true, gap: "too_large" }, data: undefined };
  const gapAfter = snapshot("something\n");
  const id = makeId(500);
  await store.save(manifestFor({
    id, sessionId: single, workspace, createdAt: new Date(Date.now() - 29_000).toISOString(), eventIndex: 0, turnAt,
    omittedFiles: 3,
    files: [
      fileEntry("changed.txt", before, after, { status: "modified", additions: 1, deletions: 1 }),
      fileEntry("binary.dat", snapshot(Buffer.from([0, 1])), snapshot(Buffer.from([0, 2])), { binary: true }),
      fileEntry("huge.txt", gapBefore, gapAfter, { status: "modified" }),
    ],
  }), new Map([[before.state.sha256, before.data], [after.state.sha256, after.data],
    [gapAfter.state.sha256, gapAfter.data],
    [snapshot(Buffer.from([0, 1])).state.sha256, Buffer.from([0, 1])],
    [snapshot(Buffer.from([0, 2])).state.sha256, Buffer.from([0, 2])]]));

  const [view] = await store.list(single, [{ type: "user", timestamp: turnAt }]);
  assert.equal(view.truncated, true);
  assert.equal(view.omittedFiles, 3);
  assert.equal(view.superseded, undefined);
  assert.deepEqual(view.totals, { files: 6, additions: 1, deletions: 1 });
  const byPath = Object.fromEntries(view.files.map((file) => [file.path, file]));
  assert.equal(byPath["binary.dat"].binary, true);
  assert.equal(byPath["changed.txt"].restorable, true);
  assert.equal(byPath["changed.txt"].reason, undefined);
  assert.deepEqual(byPath["huge.txt"], {
    path: "huge.txt", status: "modified", additions: 0, deletions: 0, restorable: false, reason: "too_large",
  });

  assert.equal((await store.list(single, [{ type: "user", timestamp: new Date(Date.now()).toISOString() }]))[0].superseded, true);
  assert.equal((await store.list(single, [{ type: "assistant", timestamp: turnAt }]))[0].superseded, true);
  assert.equal((await store.list(single, []))[0].superseded, true);
});

test("detail redacts diffs, keeps unredacted snapshots, and applies per-file and per-response limits", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const store = new TurnCheckpointStore(home);
  const sessionId = "diff";
  const id = makeId(700);

  const secretBefore = snapshot("AWS_SECRET_ACCESS_KEY=oldsecretvalue123\ntoken: ghp_" + "A".repeat(36) + "\n");
  const secretAfter = snapshot("AWS_SECRET_ACCESS_KEY=supersecretvalue456\ntoken: ghp_" + "B".repeat(36) + "\n");
  const largeBefore = snapshot("start\n");
  const largeAfter = snapshot(Array.from({ length: 4000 }, (_, index) =>
    `line ${String(index).padStart(4, "0")} ${"x".repeat(30)}`).join("\n") + "\n");
  const binaryBefore = snapshot(Buffer.from([0, 1, 2]));
  const binaryAfter = snapshot(Buffer.from([0, 1, 3]));
  const hugeBefore = { state: { exists: true, sha256: sha256(Buffer.from("tiny")), size: CHECKPOINT_LIMITS.diffSourceBytes + 1, mode: 0o644 } };
  const hugeAfter = snapshot("small after\n");
  const missingBefore = { state: { exists: true, sha256: sha256(Buffer.from("missing-before")), size: 14, mode: 0o644 } };
  const missingAfter = { state: { exists: true, sha256: sha256(Buffer.from("missing-after")), size: 13, mode: 0o644 } };

  const files = [
    fileEntry("secret.txt", secretBefore, secretAfter, { additions: 2, deletions: 2 }),
    fileEntry("binary.bin", binaryBefore, binaryAfter, { additions: 0, deletions: 0, binary: true }),
    fileEntry("huge.txt", hugeBefore, hugeAfter),
    fileEntry("missing.txt", missingBefore, missingAfter),
    fileEntry("large.txt", largeBefore, largeAfter, { additions: 4000, deletions: 1 }),
  ];
  const mediumContents = [];
  for (let index = 0; index < 6; index++) {
    const before = snapshot(null);
    const text = Array.from({ length: 1000 }, (_, line) =>
      `m${index} line ${String(line).padStart(4, "0")} ${"y".repeat(28)}`).join("\n") + "\n";
    const after = snapshot(text);
    mediumContents.push(after);
    files.push(fileEntry(`medium-${index}.txt`, before, after, { status: "added", additions: 1000, deletions: 0 }));
  }

  const blobs = new Map();
  for (const { state, data } of [secretBefore, secretAfter, largeBefore, largeAfter, binaryBefore, binaryAfter,
    hugeAfter, ...mediumContents]) {
    if (data) blobs.set(state.sha256, data);
  }
  const manifest = manifestFor({
    id, sessionId, workspace, createdAt: new Date(Date.now() - 10_000).toISOString(), files,
  });
  await store.save(manifest, blobs);
  const found = await store.find(id);
  const { checkpoint, files: details } = await store.detail(found, []);
  assert.equal(checkpoint.id, id);
  const byPath = Object.fromEntries(details.map((file) => [file.path, file]));

  const secret = byPath["secret.txt"];
  assert.match(secret.diff, /\[redacted\]/);
  assert.ok(!secret.diff.includes("supersecretvalue456"));
  assert.ok(!secret.diff.includes("oldsecretvalue123"));
  assert.ok(!secret.diff.includes("A".repeat(20)));
  assert.equal(secret.omitted, undefined);
  // The blob stays unredacted so restore can put the value back.
  assert.equal(Buffer.from(await store.readBlob(found, found.files[0].after)).toString("utf8"),
    "AWS_SECRET_ACCESS_KEY=supersecretvalue456\ntoken: ghp_" + "B".repeat(36) + "\n");

  assert.equal(byPath["binary.bin"].omitted, "binary");
  assert.equal(byPath["binary.bin"].diff, "[no diff: binary file]\n");
  assert.equal(byPath["huge.txt"].omitted, "too_large");
  assert.equal(byPath["huge.txt"].diff, "[no diff: file too large]\n");
  assert.equal(byPath["missing.txt"].omitted, "unavailable");
  assert.equal(byPath["missing.txt"].diff, "[no diff: no snapshot of this file]\n");

  const large = byPath["large.txt"];
  assert.equal(large.truncated, true);
  assert.match(large.diff, /\[diff truncated: \d+ bytes omitted\]\n$/);
  assert.ok(Buffer.byteLength(large.diff) <= CHECKPOINT_LIMITS.diffBytesPerFile + 200);
  assert.ok(details.some((file) => file.omitted === "diff_limit"));
  assert.equal(details.find((file) => file.omitted === "diff_limit").diff,
    `[no diff: response limit of ${CHECKPOINT_LIMITS.diffBytes} bytes reached]\n`);
  const totalBytes = details.reduce((sum, file) => sum + Buffer.byteLength(file.diff), 0);
  assert.ok(totalBytes <= CHECKPOINT_LIMITS.diffBytes + 2048, `diffs stay near the response limit (${totalBytes})`);
});

test("recorder limits checkpoints to 200 files and marks files over 10 MiB non-restorable", { timeout: 30_000 }, async (t) => {
  const { workspace, sessionId, store } = await recordingFixture(t);
  const hugeLines = ["*** Begin Patch"];
  for (let index = 0; index < 205; index++) {
    hugeLines.push(`*** Add File: many/f${String(index).padStart(3, "0")}.txt`, "+x");
  }
  hugeLines.push("*** End Patch");
  const patch = hugeLines.join("\n");
  await mkdir(join(workspace, "many"));
  let recorder = new TurnCheckpointRecorder({ store, workspace, isDenied: () => false, sessionId: () => sessionId });
  let observed = recorder.observe(fakeRuntime(async (turn) => {
    emitUser(turn, { eventIndex: 0 });
    emitToolStart(turn, { id: "p1", name: "applyPatch", args: { patch } });
    for (let index = 0; index < 205; index++) {
      await writeFile(join(workspace, "many", `f${String(index).padStart(3, "0")}.txt`), "x\n");
    }
    emitToolEnd(turn, "p1");
    return { state: "completed", code: 0 };
  }));
  await observed.run({ onEvent() {}, approve: async () => true });
  let [checkpoint] = await store.list(sessionId, []);
  assert.equal(checkpoint.files.length, 200);
  assert.equal(checkpoint.truncated, true);
  assert.equal(checkpoint.omittedFiles, 5);
  assert.equal(checkpoint.totals.files, 205);

  // A file over the 10 MiB per-file limit is listed with a reason and cannot be restored.
  recorder = new TurnCheckpointRecorder({ store, workspace, isDenied: () => false, sessionId: () => sessionId });
  observed = recorder.observe(fakeRuntime(async (turn) => {
    emitUser(turn, { eventIndex: 1, timestamp: "2025-05-01T10:00:01.000Z" });
    emitToolStart(turn, { id: "w1", name: "writeFile", args: { path: "big.txt", content: "x" } });
    await writeFile(join(workspace, "big.txt"), Buffer.alloc(CHECKPOINT_LIMITS.fileMaxBytes + 1, 0x61));
    emitToolEnd(turn, "w1");
    return { state: "completed", code: 0 };
  }));
  await observed.run({ onEvent() {}, approve: async () => true });
  const all = await store.list(sessionId, []);
  const big = all.find((item) => item.eventIndex === 1).files.find((file) => file.path === "big.txt");
  assert.deepEqual(big, {
    path: "big.txt", status: "added", additions: 0, deletions: 0, restorable: false, reason: "too_large",
  });
  const manifest = await store.find(all.find((item) => item.eventIndex === 1).id);
  const detail = await store.detail(manifest, []);
  const bigDetail = detail.files.find((file) => file.path === "big.txt");
  assert.equal(bigDetail.omitted, "too_large");
  assert.equal(bigDetail.restorable, false);
  await expectWorkbenchError(store.restore(manifest, { workspace, isDenied: () => false, assertWritable() {} }),
    409, "restore_conflict");
  await rm(join(workspace, "big.txt"), { force: true });
});

test("store.restore refuses changed, missing, unsafe and denied files and reports each reason", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  await Promise.all([mkdir(home), mkdir(workspace), mkdir(outside)]);
  const store = new TurnCheckpointStore(home);
  const sessionId = "edges";
  const id = makeId(800);
  const before = snapshot("before\n", 0o640);
  const after = snapshot("after\n", 0o644);
  const missing = { state: { exists: true, sha256: sha256(Buffer.from("gone")), size: 4, mode: 0o644 } };
  const manifest = manifestFor({
    id, sessionId, workspace: await realpath(workspace), createdAt: new Date(Date.now() - 10_000).toISOString(),
    files: [
      fileEntry("dir/file.txt", before, after),
      fileEntry("missing-blob.txt", missing, snapshot("now\n"), { status: "modified" }),
    ],
  });
  await store.save(manifest, new Map([[before.state.sha256, before.data], [after.state.sha256, after.data]]));
  const found = await store.find(id);

  await expectWorkbenchError(store.restore(found, { workspace, paths: ["nope.txt"], isDenied: () => false, assertWritable() {} }),
    400, "path_not_in_checkpoint");
  await expectWorkbenchError(store.restore(found, { workspace: outside, isDenied: () => false, assertWritable() {} }),
    409, "workspace_changed");

  // Parent directory swapped for a symlink escaping the workspace.
  await mkdir(join(workspace, "dir"));
  await writeFile(join(workspace, "dir", "file.txt"), "after\n");
  await writeFile(join(workspace, "missing-blob.txt"), "now\n");
  await writeFile(join(outside, "file.txt"), "outside\n");
  await rm(join(workspace, "dir"), { recursive: true });
  await symlink(outside, join(workspace, "dir"));
  const conflict = await store.restore(found, { workspace, isDenied: () => false, assertWritable() {} })
    .catch((error) => error);
  assert.ok(conflict instanceof WorkbenchError);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, "restore_conflict");
  assert.deepEqual(conflict.details.skipped, [
    { path: "dir/file.txt", reason: "unsafe_path" },
    { path: "missing-blob.txt", reason: "snapshot_missing" },
  ]);
  assert.equal(await fileContent(join(outside, "file.txt")), "outside\n");
  await unlink(join(workspace, "dir"));

  // A manifest path traversing outside the workspace is refused even if the manifest was tampered with in memory.
  const traversal = {
    ...found,
    files: [fileEntry("../outside.txt", before, after)],
  };
  const traversalError = await store.restore(traversal, { workspace, isDenied: () => false, assertWritable() {} })
    .catch((error) => error);
  assert.equal(traversalError.code, "restore_conflict");
  assert.deepEqual(traversalError.details.skipped, [{ path: "../outside.txt", reason: "unsafe_path" }]);

  // Sandbox deny predicate and write validator both map to unsafe_path.
  for (const options of [
    { isDenied: () => true, assertWritable() {} },
    { isDenied: () => false, assertWritable() { throw new Error("denied"); } },
  ]) {
    const refusal = await store.restore({ ...found, files: [fileEntry("x.txt", before, after)] },
      { workspace, ...options }).catch((error) => error);
    assert.equal(refusal.code, "restore_conflict");
    assert.deepEqual(refusal.details.skipped, [{ path: "x.txt", reason: "unsafe_path" }]);
  }

  // A tampered manifest path is rejected when read back from disk.
  const tamperedId = makeId(801);
  await store.save(manifestFor({
    id: tamperedId, sessionId, workspace: await realpath(workspace), createdAt: new Date(Date.now() - 10_000).toISOString(),
    files: [fileEntry("../outside.txt", before, after)],
  }), new Map());
  await expectWorkbenchError(store.find(tamperedId), 404, "checkpoint_not_found");
  assert.ok(!(await store.list(sessionId, [])).some((item) => item.id === tamperedId));
});

test("parseCheckpointRestore requires confirmation and bounds the paths list", () => {
  for (const body of [{}, { confirm: false }, { confirm: "true" }]) {
    assert.throws(() => parseCheckpointRestore(body), (error) =>
      error instanceof WorkbenchError && error.status === 400 && error.code === "confirmation_required");
  }
  assert.deepEqual(parseCheckpointRestore({ confirm: true }), {});
  assert.deepEqual(parseCheckpointRestore({ confirm: true, paths: ["a.txt", "b.txt", "a.txt"] }), { paths: ["a.txt", "b.txt"] });
  for (const paths of [[], "a.txt", [1], [""], Array.from({ length: CHECKPOINT_LIMITS.files + 1 }, (_, index) => `f${index}.txt`)]) {
    assert.throws(() => parseCheckpointRestore({ confirm: true, paths }), (error) =>
      error instanceof WorkbenchError && error.status === 400 && error.code === "invalid_parameter");
  }
});

test("prune removes expired, orphaned, incomplete and over-limit checkpoints while keeping active ones", { timeout: 60_000 }, async (t) => {
  const root = await temp(t);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(join(home, "sessions"), { recursive: true }), mkdir(workspace)]);
  const store = new TurnCheckpointStore(home);
  const now = Date.now();
  const old = new Date(now - CHECKPOINT_LIMITS.retentionMs - 60_000).toISOString();

  const keptSession = "kept-session";
  const orphanSession = "orphan-session";
  await writeFile(join(home, "sessions", `${keptSession}.jsonl`), "");
  const freshId = makeId(1000);
  const expiredId = makeId(1001);
  const orphanId = makeId(1002);
  const activeId = store.open();
  await store.save(manifestFor({ id: freshId, sessionId: keptSession, workspace }), new Map());
  await store.save(manifestFor({ id: expiredId, sessionId: keptSession, workspace, createdAt: old }), new Map());
  await store.save(manifestFor({ id: orphanId, sessionId: orphanSession, workspace }), new Map());
  await store.save(manifestFor({ id: activeId, sessionId: keptSession, workspace, createdAt: old }), new Map());

  const oldIncomplete = makeId(1003);
  const recentIncomplete = makeId(1004);
  await mkdir(join(home, "turn-checkpoints", keptSession, oldIncomplete), { recursive: true });
  await utimes(join(home, "turn-checkpoints", keptSession, oldIncomplete),
    new Date(now - CHECKPOINT_LIMITS.incompleteMs - 60_000), new Date(now - CHECKPOINT_LIMITS.incompleteMs - 60_000));
  await mkdir(join(home, "turn-checkpoints", keptSession, recentIncomplete), { recursive: true });

  await store.prune();
  const remaining = await readdir(join(home, "turn-checkpoints", keptSession));
  assert.ok(remaining.includes(freshId));
  assert.ok(remaining.includes(activeId), "an open checkpoint is kept even when expired");
  assert.ok(!remaining.includes(expiredId), "expired checkpoints are removed");
  assert.ok(!remaining.includes(oldIncomplete), "old incomplete folders are removed");
  assert.ok(remaining.includes(recentIncomplete), "a recent incomplete folder may belong to another window");
  assert.equal(await exists(join(home, "turn-checkpoints", orphanSession)), false, "orphaned sessions are removed");
  await expectWorkbenchError(store.find(expiredId), 404, "checkpoint_not_found");
  assert.ok((await store.list(keptSession, [])).some((item) => item.id === freshId));
  assert.ok((await store.list(keptSession, [])).some((item) => item.id === activeId));
  store.close(activeId);

  // Per-conversation limit: the 50 newest remain.
  const manySession = "many-session";
  await writeFile(join(home, "sessions", `${manySession}.jsonl`), "");
  const manyIds = [];
  for (let index = 0; index < 52; index++) {
    const id = makeId(2000 + index);
    manyIds.push(id);
    await store.save(manifestFor({
      id, sessionId: manySession, workspace, createdAt: new Date(now + index * 1000).toISOString(),
    }), new Map());
  }
  await store.prune();
  const manyLeft = (await readdir(join(home, "turn-checkpoints", manySession))).sort();
  assert.equal(manyLeft.length, CHECKPOINT_LIMITS.perSession);
  assert.deepEqual(manyLeft, manyIds.slice(2).sort());

  // Total byte budget: the oldest stored bytes are evicted first.
  const bytesSession = "bytes-session";
  await writeFile(join(home, "sessions", `${bytesSession}.jsonl`), "");
  const oldBytesId = makeId(3000);
  const newBytesId = makeId(3001);
  await store.save(manifestFor({
    id: oldBytesId, sessionId: bytesSession, workspace, createdAt: new Date(now + 10_000).toISOString(),
    storedBytes: CHECKPOINT_LIMITS.totalBytes,
  }), new Map());
  await store.save(manifestFor({
    id: newBytesId, sessionId: bytesSession, workspace, createdAt: new Date(now + 20_000).toISOString(), storedBytes: 1,
  }), new Map());
  await store.prune();
  const bytesLeft = await readdir(join(home, "turn-checkpoints", bytesSession));
  assert.deepEqual(bytesLeft, [newBytesId]);

  // Deleting a conversation removes its snapshot folder.
  await deleteSession({ id: manySession, penguinHome: home });
  assert.equal(await exists(join(home, "turn-checkpoints", manySession)), false);
});

test("prune enforces the global 1000 checkpoint limit", { timeout: 60_000 }, async (t) => {
  const root = await temp(t);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(join(home, "sessions"), { recursive: true }), mkdir(workspace)]);
  const store = new TurnCheckpointStore(home);
  const base = Date.now() - 60_000;
  const sessions = [];
  const tasks = [];
  let index = 0;
  for (let session = 0; session < 21; session++) {
    const sessionId = `bulk-${session}`;
    sessions.push(sessionId);
    await writeFile(join(home, "sessions", `${sessionId}.jsonl`), "");
    for (let item = 0; item < 48; item++) {
      const position = index++;
      const id = makeId(5000 + position);
      tasks.push({ id, sessionId, createdAt: new Date(base + position).toISOString() });
    }
  }
  for (let start = 0; start < tasks.length; start += 50) {
    await Promise.all(tasks.slice(start, start + 50).map(({ id, sessionId, createdAt }) =>
      store.save(manifestFor({ id, sessionId, workspace, createdAt }), new Map())));
  }
  const totalBefore = tasks.length;
  assert.ok(totalBefore > CHECKPOINT_LIMITS.total);
  await store.prune();
  const remaining = [];
  for (const sessionId of sessions) {
    remaining.push(...(await readdir(join(home, "turn-checkpoints", sessionId)).catch(() => [])));
  }
  assert.equal(remaining.length, CHECKPOINT_LIMITS.total);
  const removed = tasks.slice(0, totalBefore - CHECKPOINT_LIMITS.total).map((item) => item.id);
  assert.ok(removed.every((id) => !remaining.includes(id)), "oldest checkpoints are removed");
  assert.ok(remaining.includes(tasks.at(-1).id), "newest checkpoint is kept");
});
