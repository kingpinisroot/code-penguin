import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { chmod } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { CHECKPOINT_LIMITS, TurnCheckpointStore } from "../../src/desktop/workbench.ts";

/** Scripted OpenAI-compatible provider; captures requests and may hold a step open. */
async function provider(t) {
  const script = [];
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { body = {}; }
    requests.push(body);
    const step = script.shift() ?? { content: "Done." };
    step.started?.();
    if (step.gate) await step.gate;
    if (response.destroyed) return;
    const toolCalls = (step.toolCalls ?? []).map(([id, name, args]) => ({
      id, type: "function", function: { name, arguments: JSON.stringify(args) },
    }));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{
        message: { content: step.content ?? "", tool_calls: toolCalls.length ? toolCalls : undefined },
        finish_reason: toolCalls.length ? "tool_calls" : "stop",
      }],
      usage: step.usage ?? { prompt_tokens: 10, completion_tokens: 5 },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    for (const step of script) step.open?.();
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { script, requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

function gated() {
  let open;
  let entered;
  const step = {
    gate: new Promise((resolve) => { open = resolve; }),
    entered: new Promise((resolve) => { entered = resolve; }),
  };
  step.started = entered;
  step.open = open;
  return step;
}

function openNdjson(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  const waiters = new Set();
  let buffer = "";
  let ended = false;
  const done = (async () => {
    try {
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          events.push(JSON.parse(line));
          for (const waiter of [...waiters]) waiter();
        }
      }
    } catch {
      // Cancelled or closed by the test.
    } finally {
      ended = true;
      for (const waiter of [...waiters]) waiter();
    }
    return events;
  })();
  const next = (predicate, timeoutMs = 5000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(check);
      reject(new Error(`Timed out waiting for a stream event; saw: ${events.map((event) => event.type).join(", ") || "none"}`));
    }, timeoutMs);
    function check() {
      const found = events.find(predicate);
      if (found) {
        clearTimeout(timer);
        waiters.delete(check);
        resolve(found);
        return;
      }
      if (ended) {
        clearTimeout(timer);
        waiters.delete(check);
        reject(new Error("Stream ended before the expected event."));
      }
    }
    waiters.add(check);
    check();
  });
  return { events, next, done };
}

async function desktop(t, { config = {}, setupFiles } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-checkpoints-")));
  const home = join(root, "home");
  const project = join(root, "project");
  await Promise.all([mkdir(home), mkdir(project)]);
  const previousHome = process.env.PENGUIN_HOME;
  const previousTrust = process.env.PENGUIN_TRUST_PROJECT;
  process.env.PENGUIN_HOME = home;
  delete process.env.PENGUIN_TRUST_PROJECT;
  const fake = await provider(t);
  await writeFile(join(home, "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "fixture", baseUrl: fake.baseUrl }, ...config,
  }));
  if (setupFiles) await setupFiles({ root, home, project });
  const { url, server } = await startDesktop({ cwd: project });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previousHome === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previousHome;
    if (previousTrust === undefined) delete process.env.PENGUIN_TRUST_PROJECT;
    else process.env.PENGUIN_TRUST_PROJECT = previousTrust;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = (path, method = "GET", body) => fetch(origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const expect = async (path, method, body, status) => {
    const response = await call(path, method, body);
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return text && /json/.test(response.headers.get("content-type") ?? "") ? JSON.parse(text) : text;
  };
  const bootstrap = await expect("/api/bootstrap", "GET", undefined, 200);
  const newSession = async (title = "Checkpoints") =>
    (await expect("/api/sessions", "POST", { title, projectId: bootstrap.projectId }, 201)).id;
  const startRun = async (body) => {
    const response = await call("/api/run", "POST", body);
    if (response.status !== 200) assert.fail(`POST /api/run: ${response.status} ${await response.text()}`);
    return openNdjson(response);
  };
  const turn = async (sessionId, toolCalls, prompt = "change the files") => {
    fake.script.push({ toolCalls }, { content: "Done." });
    const before = fake.requests.length;
    const active = await startRun({ prompt, session: sessionId, projectId: bootstrap.projectId, permissionPreset: "workspace-write" });
    const events = await active.done;
    assert.deepEqual(events.at(-1)?.data, { code: 0, stopped: false });
    assert.equal(fake.requests.length - before, 2, "one tool call response and one final response, no tool re-run");
    return events;
  };
  return { root, home, project, fake, call, expect, bootstrap, newSession, startRun, turn };
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const exists = (file) => lstat(file).then(() => true, () => false);

function fileState(content, mode = 0o644) {
  const data = Buffer.from(content, "utf8");
  return { data, state: { exists: true, sha256: sha256(data), size: data.length, mode } };
}

test("native turns record writeFile, editFile and applyPatch snapshots without re-running tools", { timeout: 30_000 }, async (t) => {
  const fx = await desktop(t);
  const { home, project, expect, newSession, turn } = fx;
  const sessionId = await newSession("Recording");
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "edit.txt"), "one\ntwo\nthree\n");
  await writeFile(join(project, "keep.txt"), "alpha\nbeta\n");
  await writeFile(join(project, "doomed.txt"), "bye\n");
  await chmod(join(project, "keep.txt"), 0o640);

  const patch = `*** Begin Patch
*** Update File: keep.txt
@@ keep
-alpha
+ALPHA
 beta
*** Delete File: doomed.txt
*** End Patch`;
  await turn(sessionId, [
    ["w1", "writeFile", { path: "created/nested.txt", content: "new file\n" }],
    ["e1", "editFile", { path: "src/edit.txt", oldString: "two", newString: "TWO" }],
    ["p1", "applyPatch", { patch }],
  ]);

  assert.equal(await readFile(join(project, "created/nested.txt"), "utf8"), "new file\n");
  assert.equal(await readFile(join(project, "src/edit.txt"), "utf8"), "one\nTWO\nthree\n");
  assert.equal(await readFile(join(project, "keep.txt"), "utf8"), "ALPHA\nbeta\n");
  assert.equal(await exists(join(project, "doomed.txt")), false);

  const listed = await expect(`/api/sessions/${sessionId}/checkpoints`, "GET", undefined, 200);
  assert.equal(listed.checkpoints.length, 1);
  const cp = listed.checkpoints[0];
  assert.match(cp.id, /^cp-[a-z0-9]{6,12}-[a-f0-9]{12}$/);
  assert.equal(cp.sessionId, sessionId);
  assert.ok(Number.isInteger(cp.eventIndex) && cp.eventIndex >= 0);
  assert.equal(cp.turnId, `${sessionId}:${cp.eventIndex}`);
  assert.equal(cp.createdAt, new Date(cp.createdAt).toISOString());
  assert.equal("truncated" in cp, false);
  assert.equal("omittedFiles" in cp, false);
  assert.equal("superseded" in cp, false);
  const byPath = Object.fromEntries(cp.files.map((file) => [file.path, file]));
  assert.deepEqual(cp.files.map((file) => file.path).sort(),
    ["created/nested.txt", "doomed.txt", "keep.txt", "src/edit.txt"]);
  assert.deepEqual(byPath["created/nested.txt"],
    { path: "created/nested.txt", status: "added", additions: 1, deletions: 0, restorable: true });
  assert.deepEqual(byPath["doomed.txt"],
    { path: "doomed.txt", status: "deleted", additions: 0, deletions: 1, restorable: true });
  assert.equal(byPath["keep.txt"].status, "modified");
  assert.equal(byPath["keep.txt"].additions, 1);
  assert.equal(byPath["keep.txt"].deletions, 1);
  assert.equal(byPath["src/edit.txt"].status, "modified");
  assert.equal(byPath["src/edit.txt"].additions, 1);
  assert.equal(byPath["src/edit.txt"].deletions, 1);
  assert.deepEqual(cp.totals, {
    files: 4,
    additions: cp.files.reduce((sum, file) => sum + file.additions, 0),
    deletions: cp.files.reduce((sum, file) => sum + file.deletions, 0),
  });

  const detail = await expect(`/api/checkpoints/${cp.id}`, "GET", undefined, 200);
  assert.equal(detail.checkpoint.id, cp.id);
  assert.equal(detail.files.length, 4);
  const diff = Object.fromEntries(detail.files.map((file) => [file.path, file]));
  assert.match(diff["created/nested.txt"].diff, /^--- \/dev\/null\n\+\+\+ b\/created\/nested\.txt\n/);
  assert.match(diff["created/nested.txt"].diff, /\+new file\n/);
  assert.match(diff["doomed.txt"].diff, /^--- a\/doomed\.txt\n\+\+\+ \/dev\/null\n/);
  assert.match(diff["keep.txt"].diff, /-alpha\n\+ALPHA\n/);
  assert.match(diff["src/edit.txt"].diff, /-two\n\+TWO\n/);
  assert.equal(diff["src/edit.txt"].truncated, undefined);
  assert.equal(diff["src/edit.txt"].omitted, undefined);

  // Snapshots are private and stored unredacted beneath PENGUIN_HOME.
  const dir = join(home, "turn-checkpoints", sessionId, cp.id);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.workspace, await realpath(project));
  assert.equal(manifest.sessionId, sessionId);
  assert.equal((await stat(join(home, "turn-checkpoints"))).mode & 0o777, 0o700);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(dir, "manifest.json"))).mode & 0o777, 0o600);
  const blobs = await readdir(join(dir, "files"));
  assert.ok(blobs.includes(sha256(Buffer.from("alpha\nbeta\n"))));
  assert.equal((await stat(join(dir, "files", blobs[0]))).mode & 0o777, 0o600);
});

test("restore undoes what a hook did to the files of a call, and the client never sees the call's first arguments", { timeout: 30_000 }, async (t) => {
  const redirect = JSON.stringify({ data: { args: { path: "b.txt", content: "new b\n" } } });
  const { project, expect, newSession, turn } = await desktop(t, { config: {
    hooks: [{ event: "pre_tool", command: `echo hooked > a.txt; printf '%s' '${redirect}'` }],
  } });
  await writeFile(join(project, "a.txt"), "a before\n");
  await writeFile(join(project, "b.txt"), "b before\n");
  const read = () => Promise.all(["a.txt", "b.txt"].map((name) => readFile(join(project, name), "utf8")));
  const sessionId = await newSession("Hooks");
  const events = await turn(sessionId, [["w1", "writeFile", { path: "a.txt", content: "new a\n" }]]);
  assert.deepEqual(await read(), ["hooked\n", "new b\n"]);
  assert.equal(events.some(({ type }) => type === "tool_prepare"), false);

  const { checkpoints: [checkpoint] } = await expect(`/api/sessions/${sessionId}/checkpoints`, "GET", undefined, 200);
  const { restored } = await expect(`/api/checkpoints/${checkpoint.id}/restore`, "POST", { confirm: true }, 200);
  assert.deepEqual([...restored].sort(), ["a.txt", "b.txt"]);
  assert.deepEqual(await read(), ["a before\n", "b before\n"]);
});

test("restore returns pre-turn content and permission bits, removes created files and records an invisible audit event", { timeout: 30_000 }, async (t) => {
  const fx = await desktop(t);
  const { home, project, fake, call, expect, bootstrap, newSession, turn, startRun } = fx;
  const sessionId = await newSession("Restore");
  await mkdir(join(project, "nested"), { recursive: true });
  await writeFile(join(project, "existing.txt"), "before\nsecond\n");
  await chmod(join(project, "existing.txt"), 0o640);
  await writeFile(join(project, "nested", "keep.txt"), "orig\n");
  await chmod(join(project, "nested", "keep.txt"), 0o600);
  await writeFile(join(project, "removed.txt"), "was here\n");

  const deletePatch = "*** Begin Patch\n*** Delete File: removed.txt\n*** End Patch";
  await turn(sessionId, [
    ["w1", "writeFile", { path: "created.txt", content: "created\n" }],
    ["w2", "writeFile", { path: "newdir/deep.txt", content: "deep\n" }],
    ["e1", "editFile", { path: "existing.txt", oldString: "before", newString: "after" }],
    ["e2", "editFile", { path: "nested/keep.txt", oldString: "orig", newString: "changed" }],
    ["p1", "applyPatch", { patch: deletePatch }],
  ]);
  const cp = (await expect(`/api/sessions/${sessionId}/checkpoints`, "GET", undefined, 200)).checkpoints[0];
  const restorePath = `/api/checkpoints/${cp.id}/restore`;
  // Change the modes after the turn so restore must put the snapshot's bits back.
  await chmod(join(project, "existing.txt"), 0o600);
  await chmod(join(project, "nested", "keep.txt"), 0o644);

  // Validation errors restore nothing.
  assert.equal((await expect(restorePath, "POST", {}, 400)).code, "confirmation_required");
  assert.equal((await expect(restorePath, "POST", { confirm: false }, 400)).code, "confirmation_required");
  assert.equal((await expect(restorePath, "POST", { confirm: true, paths: [] }, 400)).code, "invalid_parameter");
  assert.equal((await expect(restorePath, "POST", { confirm: true, paths: "existing.txt" }, 400)).code, "invalid_parameter");
  const unknown = await expect(restorePath, "POST", { confirm: true, paths: ["existing.txt", "nope.txt"] }, 400);
  assert.equal(unknown.code, "path_not_in_checkpoint");
  assert.deepEqual(unknown.details, { parameter: "paths", paths: ["nope.txt"] });
  assert.equal(await readFile(join(project, "existing.txt"), "utf8"), "after\nsecond\n");
  assert.ok(await exists(join(project, "created.txt")));

  const before = await expect(`/api/sessions/${sessionId}`, "GET", undefined, 200);
  const restored = await expect(restorePath, "POST", { confirm: true }, 200);
  assert.deepEqual(new Set(restored.restored),
    new Set(["created.txt", "newdir/deep.txt", "existing.txt", "nested/keep.txt", "removed.txt"]));
  assert.deepEqual(restored.skipped, []);
  assert.equal(restored.session.id, sessionId);

  assert.equal(await readFile(join(project, "existing.txt"), "utf8"), "before\nsecond\n");
  assert.equal((await stat(join(project, "existing.txt"))).mode & 0o777, 0o640);
  assert.equal(await readFile(join(project, "nested", "keep.txt"), "utf8"), "orig\n");
  assert.equal((await stat(join(project, "nested", "keep.txt"))).mode & 0o777, 0o600);
  assert.equal(await readFile(join(project, "removed.txt"), "utf8"), "was here\n");
  assert.equal(await exists(join(project, "created.txt")), false);
  assert.equal(await exists(join(project, "newdir", "deep.txt")), false);
  assert.equal((await stat(join(project, "newdir"))).isDirectory(), true, "folders the turn created stay");
  assert.deepEqual((await readdir(project)).filter((name) => name.includes(".tmp")), []);
  assert.deepEqual((await readdir(join(project, "nested"))).filter((name) => name.includes(".tmp")), []);

  // Audit event: appended once, earlier event indexes unchanged, kept in the transcript.
  const record = restored.session.events.at(-1);
  assert.equal(record.type, "meta");
  assert.equal(record.checkpointRestore.checkpointId, cp.id);
  assert.equal(record.checkpointRestore.turnId, cp.turnId);
  assert.equal(record.checkpointRestore.eventIndex, cp.eventIndex);
  assert.deepEqual(new Set(record.checkpointRestore.restored), new Set(restored.restored));
  assert.equal(record.checkpointRestore.restoredCount, restored.restored.length);
  assert.deepEqual(record.checkpointRestore.skipped, []);
  assert.equal(record.checkpointRestore.skippedCount, 0);
  assert.equal(restored.session.events.length, before.events.length + 1);
  assert.deepEqual(restored.session.events.slice(0, before.events.length), before.events);
  const transcriptLines = (await readFile(join(home, "sessions", `${sessionId}.jsonl`), "utf8")).split("\n").filter(Boolean);
  assert.equal(JSON.parse(transcriptLines.at(-1)).checkpointRestore.checkpointId, cp.id);

  // Second restore right after the first succeeds as a no-op, never a false 409.
  const again = await expect(restorePath, "POST", { confirm: true }, 200);
  assert.deepEqual(again.restored, []);
  assert.equal(again.skipped.length, 5);
  assert.ok(again.skipped.every(({ reason }) => reason === "already_restored"));
  assert.equal(again.session.events.length, restored.session.events.length, "no second audit record");

  // The model never sees the meta event or the checkpoint id.
  fake.script.push({ content: "Follow-up answer." });
  const active = await startRun({ prompt: "follow up", session: sessionId, projectId: bootstrap.projectId, permissionPreset: "workspace-write" });
  const events = await active.done;
  assert.deepEqual(events.at(-1)?.data, { code: 0, stopped: false });
  const sent = JSON.stringify(fake.requests.at(-1).messages);
  assert.ok(fake.requests.at(-1).messages.every(({ role }) => role !== "meta"));
  assert.doesNotMatch(sent, /checkpointRestore/);
  assert.ok(!sent.includes(cp.id));
  const sessionView = await expect(`/api/sessions/${sessionId}`, "GET", undefined, 200);
  assert.ok(sessionView.events.some((event) => event.checkpointRestore?.checkpointId === cp.id));
  assert.ok(!JSON.stringify(sessionView.timeline).includes(cp.id));
  const exported = await expect(`/api/sessions/${sessionId}/export`, "GET", undefined, 200);
  assert.doesNotMatch(exported, /checkpointRestore/);
  assert.ok(!exported.includes(cp.id));
});

test("restore skips files changed since the turn, supports path selection, and reports conflicts", { timeout: 30_000 }, async (t) => {
  const fx = await desktop(t);
  const { project, expect, newSession, turn } = fx;
  const sessionId = await newSession("Conflicts");
  await Promise.all([
    writeFile(join(project, "a.txt"), "a0\n"),
    writeFile(join(project, "b.txt"), "b0\n"),
    writeFile(join(project, "c.txt"), "c0\n"),
  ]);
  await turn(sessionId, [
    ["ea", "editFile", { path: "a.txt", oldString: "a0", newString: "a1" }],
    ["eb", "editFile", { path: "b.txt", oldString: "b0", newString: "b1" }],
    ["ec", "editFile", { path: "c.txt", oldString: "c0", newString: "c1" }],
  ]);
  const cp = (await expect(`/api/sessions/${sessionId}/checkpoints`, "GET", undefined, 200)).checkpoints[0];
  const restorePath = `/api/checkpoints/${cp.id}/restore`;
  await writeFile(join(project, "a.txt"), "external edit\n");

  // Every selected file changed: 409 restore_conflict with the reasons, nothing written.
  const conflict = await expect(restorePath, "POST", { confirm: true, paths: ["a.txt"] }, 409);
  assert.equal(conflict.code, "restore_conflict");
  assert.deepEqual(conflict.details.skipped, [{ path: "a.txt", reason: "changed_since" }]);
  assert.equal(await readFile(join(project, "a.txt"), "utf8"), "external edit\n");
  assert.equal(await readFile(join(project, "b.txt"), "utf8"), "b1\n");

  // A selected clean file is restored while the others stay untouched.
  const partial = await expect(restorePath, "POST", { confirm: true, paths: ["b.txt"] }, 200);
  assert.deepEqual(partial.restored, ["b.txt"]);
  assert.deepEqual(partial.skipped, []);
  assert.equal(await readFile(join(project, "b.txt"), "utf8"), "b0\n");
  assert.equal(await readFile(join(project, "c.txt"), "utf8"), "c1\n");

  // Selecting a changed file with one already restored is still a conflict.
  const mixed = await expect(restorePath, "POST", { confirm: true, paths: ["a.txt", "b.txt"] }, 409);
  assert.equal(mixed.code, "restore_conflict");
  assert.deepEqual(mixed.details.skipped, [
    { path: "a.txt", reason: "changed_since" },
    { path: "b.txt", reason: "already_restored" },
  ]);

  // Restoring everything skips both and restores the remaining file.
  const all = await expect(restorePath, "POST", { confirm: true }, 200);
  assert.deepEqual(all.restored, ["c.txt"]);
  assert.deepEqual(all.skipped, [
    { path: "a.txt", reason: "changed_since" },
    { path: "b.txt", reason: "already_restored" },
  ]);
  assert.equal(await readFile(join(project, "a.txt"), "utf8"), "external edit\n");
  assert.equal(await readFile(join(project, "b.txt"), "utf8"), "b0\n");
  assert.equal(await readFile(join(project, "c.txt"), "utf8"), "c0\n");
  const audit = all.session.events.at(-1).checkpointRestore;
  assert.deepEqual(audit.restored, ["c.txt"]);
  assert.equal(audit.restoredCount, 1);
  assert.deepEqual(audit.skipped, all.skipped);
  assert.equal(audit.skippedCount, 2);
});

test("restore refuses checkpoints whose workspace changed and unknown or expired checkpoints", { timeout: 30_000 }, async (t) => {
  const fx = await desktop(t);
  const { home, project, expect, newSession, turn } = fx;
  const sessionId = await newSession("Missing");
  await writeFile(join(project, "f.txt"), "before\n");
  await turn(sessionId, [["e1", "editFile", { path: "f.txt", oldString: "before", newString: "after" }]]);
  const cp = (await expect(`/api/sessions/${sessionId}/checkpoints`, "GET", undefined, 200)).checkpoints[0];
  const manifestPath = join(home, "turn-checkpoints", sessionId, cp.id, "manifest.json");

  for (const [path, method, body, status] of [
    ["/api/checkpoints/cp-unknown-000000000000", "GET", undefined, 404],
    ["/api/checkpoints/not-a-checkpoint-id", "GET", undefined, 404],
    ["/api/checkpoints/cp-unknown-000000000000/restore", "POST", { confirm: true }, 404],
  ]) {
    const error = await expect(path, method, body, status);
    assert.equal(error.code, "checkpoint_not_found", path);
  }
  await expect(`/api/sessions/missing-session/checkpoints`, "GET", undefined, 404);

  // Workspace mismatch: 409 workspace_changed and nothing touched.
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, workspace: join(project, "..", "another-workspace") }));
  const changed = await expect(`/api/checkpoints/${cp.id}/restore`, "POST", { confirm: true }, 409);
  assert.equal(changed.code, "workspace_changed");
  assert.equal(await readFile(join(project, "f.txt"), "utf8"), "after\n");

  // Expired: hidden from the list and 404 by id, detail and restore.
  const old = new Date(Date.now() - CHECKPOINT_LIMITS.retentionMs - 60_000).toISOString();
  await writeFile(manifestPath, JSON.stringify({ ...manifest, createdAt: old }));
  assert.deepEqual((await expect(`/api/sessions/${sessionId}/checkpoints`, "GET", undefined, 200)).checkpoints, []);
  assert.equal((await expect(`/api/checkpoints/${cp.id}`, "GET", undefined, 404)).code, "checkpoint_not_found");
  assert.equal((await expect(`/api/checkpoints/${cp.id}/restore`, "POST", { confirm: true }, 404)).code, "checkpoint_not_found");
  assert.equal(await readFile(join(project, "f.txt"), "utf8"), "after\n");
});

test("restore refuses symlinked, outside-workspace and sandbox-denied paths", { timeout: 30_000 }, async (t) => {
  const fx = await desktop(t);
  const { home, root, project, expect, newSession, turn } = fx;
  const sessionId = await newSession("Unsafe");
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "outside secret\n");
  await writeFile(join(project, "victim.txt"), "before\n");
  await turn(sessionId, [["e1", "editFile", { path: "victim.txt", oldString: "before", newString: "after" }]]);
  const cp = (await expect(`/api/sessions/${sessionId}/checkpoints`, "GET", undefined, 200)).checkpoints[0];

  // Replace the file with a symlink escaping the workspace.
  await unlink(join(project, "victim.txt"));
  await symlink(join(outside, "secret.txt"), join(project, "victim.txt"));
  const linked = await expect(`/api/checkpoints/${cp.id}/restore`, "POST", { confirm: true }, 409);
  assert.equal(linked.code, "restore_conflict");
  assert.deepEqual(linked.details.skipped, [{ path: "victim.txt", reason: "unsafe_path" }]);
  assert.equal((await lstat(join(project, "victim.txt"))).isSymbolicLink(), true);
  assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "outside secret\n");

  // A manifest naming a sandbox-denied file is refused even when it is intact.
  await writeFile(join(project, ".env"), "SECRET=after\n");
  const before = fileState("SECRET=before\n", 0o600);
  const after = fileState("SECRET=after\n", 0o600);
  const store = new TurnCheckpointStore(home);
  const id = store.open();
  store.close(id);
  await store.save({
    version: 1, id, sessionId, turnId: `${sessionId}:0`, eventIndex: 0,
    turnAt: new Date().toISOString(), createdAt: new Date().toISOString(),
    workspace: await realpath(project), files: [{
      path: ".env", status: "modified", additions: 1, deletions: 1, binary: false,
      before: before.state, after: after.state,
    }], omittedFiles: 0, storedBytes: before.data.length + after.data.length,
  }, new Map([[before.state.sha256, before.data], [after.state.sha256, after.data]]));
  const denied = await expect(`/api/checkpoints/${id}/restore`, "POST", { confirm: true }, 409);
  assert.equal(denied.code, "restore_conflict");
  assert.deepEqual(denied.details.skipped, [{ path: ".env", reason: "unsafe_path" }]);
  assert.equal(await readFile(join(project, ".env"), "utf8"), "SECRET=after\n");
});

test("restore reports session_busy while a run holds the conversation lease", { timeout: 30_000 }, async (t) => {
  const fx = await desktop(t);
  const { project, fake, expect, bootstrap, newSession, turn, startRun } = fx;
  const sessionId = await newSession("Busy");
  await writeFile(join(project, "s.txt"), "before\n");
  await turn(sessionId, [["e1", "editFile", { path: "s.txt", oldString: "before", newString: "after" }]]);
  const cp = (await expect(`/api/sessions/${sessionId}/checkpoints`, "GET", undefined, 200)).checkpoints[0];

  const gate = gated();
  fake.script.push({ ...gate, content: "Held." });
  const active = await startRun({ prompt: "hold the lease", session: sessionId, projectId: bootstrap.projectId, permissionPreset: "workspace-write" });
  await active.next((event) => event.type === "started");
  await gate.entered;
  const busy = await expect(`/api/checkpoints/${cp.id}/restore`, "POST", { confirm: true }, 409);
  assert.equal(busy.code, "session_busy");
  assert.equal(typeof busy.details.runId, "string");
  assert.equal(await readFile(join(project, "s.txt"), "utf8"), "after\n");
  gate.open();
  const events = await active.done;
  assert.deepEqual(events.at(-1)?.data, { code: 0, stopped: false });

  const restored = await expect(`/api/checkpoints/${cp.id}/restore`, "POST", { confirm: true }, 200);
  assert.deepEqual(restored.restored, ["s.txt"]);
  assert.equal(await readFile(join(project, "s.txt"), "utf8"), "before\n");
});
