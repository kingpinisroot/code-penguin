import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { appendSessionEvent, createSession } from "../../src/sessions/index.ts";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "penguin-threads-api-"));
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = join(root, "state");
  await mkdir(process.env.PENGUIN_HOME);
  const workspace = join(root, "project");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(join(workspace, ".penguin", "rules"), { recursive: true });
  await writeFile(join(workspace, "src", "core.ts"), "export function coreThing() {}\n");
  await writeFile(join(workspace, "src", "use.ts"), "import { coreThing } from './core.js';\nexport function user() { coreThing(); }\n");
  await writeFile(join(workspace, ".env"), "TOKEN=should-not-appear\n");
  await writeFile(join(workspace, ".penguin", "rules", "ts.md"), "---\npaths: src/**\n---\nTS rule");
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { workspace, penguinHome: process.env.PENGUIN_HOME };
}

async function desktop(t, workspace) {
  const { url, server } = await startDesktop({ cwd: workspace });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  return async (method, path, body, expected = 200) => {
    const response = await fetch(origin + path, {
      method,
      headers: { "X-Penguin-Token": hash.slice(1), ...(body === undefined ? {} : { "Content-Type": "application/json", Origin: origin }),
        ...(method !== "GET" ? { Origin: origin } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };
}

test("thread routes: page, preview, metadata, fork, revert, inject, compact, usage and delete", { timeout: 30_000 }, async (t) => {
  const { workspace, penguinHome } = await fixture(t);
  const call = await desktop(t, workspace);
  const session = await createSession({ workspace, model: "m", penguinHome, title: "API chat" });
  for (let index = 0; index < 3; index++) {
    await appendSessionEvent(session, { type: "user", role: "user", content: `question ${index}` });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: `answer ${index}` });
  }
  const page = await call("GET", "/api/threads?limit=10");
  assert.equal(page.version, 1);
  assert.equal(page.items[0].id, session.id);
  assert.equal(page.items[0].preview.firstPrompt, "question 0");
  await call("GET", "/api/threads?limit=0", undefined, 400);
  await call("GET", "/api/threads?cursor=garbage!", undefined, 400);

  const preview = await call("GET", `/api/threads/${session.id}/preview`);
  assert.deepEqual(preview.revertPoints, [0, 2, 4]);
  assert.ok(preview.forkPoints.includes(5));

  const patched = await call("PATCH", `/api/threads/${session.id}`, { pinned: true, tags: ["api"] });
  assert.deepEqual([patched.thread.pinned, patched.thread.tags], [true, ["api"]]);
  await call("PATCH", `/api/threads/${session.id}`, { owner: "x" }, 400);
  const read = await call("POST", `/api/threads/${session.id}/read`, {});
  assert.equal(read.thread.unread, false);

  const fork = await call("POST", `/api/threads/${session.id}/fork`, { eventIndex: 1, title: "Branch" }, 201);
  assert.deepEqual([fork.thread.parentSessionId, fork.thread.messageCount], [session.id, 2]);
  const reverted = await call("POST", `/api/threads/${session.id}/revert`, { eventIndex: 4 });
  assert.equal(reverted.revertedEvents, 2);
  const injected = await call("POST", `/api/threads/${session.id}/inject`, { role: "user", content: "note" }, 201);
  assert.equal(injected.eventIndex, 6);
  const compacted = await call("POST", `/api/threads/${session.id}/compact`, { force: true, keepMessages: 2 });
  assert.equal(compacted.status, "compacted");
  const usage = await call("GET", `/api/threads/${session.id}/usage`);
  assert.deepEqual([usage.runs, usage.cost.status], [[], "unknown"]);
  assert.deepEqual((await call("GET", "/api/usage/rate-limits")).providers, []);

  const map = await call("GET", "/api/context/repo-map?budget=256");
  assert.equal(map.files[0].path, "src/core.ts");
  assert.equal(JSON.stringify(map).includes("should-not-appear"), false);
  const rules = await call("GET", "/api/context/rules?path=src/core.ts");
  assert.deepEqual(rules.rules.map(({ id, active, activation }) => [id, active, activation]), [["project:ts", true, "path"]]);
  assert.equal("body" in rules.rules[0], false);

  await call("DELETE", `/api/threads/${session.id}`, undefined, 400);
  const deleted = await call("DELETE", `/api/threads/${session.id}?descendants=detach`);
  assert.deepEqual(deleted, { version: 1, deleted: [session.id], detached: [fork.thread.id] });
  await call("GET", `/api/threads/${session.id}/preview`, undefined, 404);
  // The original sessions API keeps working alongside.
  assert.equal((await call("GET", "/api/sessions")).length, 1);
});
