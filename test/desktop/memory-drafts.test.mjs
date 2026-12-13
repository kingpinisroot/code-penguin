import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { MEMORY_DRAFT_LIMITS, MemoryDraftStore, startDesktop } from "../../dist/desktop/server.mjs";

/** A desktop profile with two projects. */
function profile(store) {
  return {
    get: () => ({ projects: structuredClone(store.projects), activeProjectId: store.activeProjectId }),
    save: async (update) => {
      if (update.kind === "projectDelete") store.projects = store.projects.filter(({ id }) => id !== update.id);
      if (update.kind === "projectUpdate") store.projects = store.projects.map((item) => item.id === update.project.id ? update.project : item);
    },
    key: async () => undefined,
    keyStorage: () => true,
  };
}

async function fixture(t, withProfile = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-memory-drafts-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const one = join(root, "one");
  const two = join(root, "two");
  const three = join(root, "three");
  await Promise.all([mkdir(home), mkdir(one), mkdir(two), mkdir(three)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_HOME; else process.env.PENGUIN_HOME = previous; });
  const store = { activeProjectId: "alpha", projects: [
    { id: "alpha", name: "Alpha", workspace: one, sources: [] }, { id: "beta", name: "Beta", workspace: two, sources: [] },
  ] };
  const { url, server } = await startDesktop({ cwd: one, ...(withProfile ? { preferences: profile(store) } : {}) });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const call = async (path, method = "GET", body) => {
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { home, one, two, three, store, call, drafts: new MemoryDraftStore(home) };
}

const note = { title: "Test command", content: "Run `npm test` before committing.", reason: "Used in every change." };

test("proposing never writes memory; accepting writes one new note inside the project's memory folder", { timeout: 30_000 }, async (t) => {
  const { one, two, call, drafts } = await fixture(t);
  const { draft } = await drafts.propose("alpha", one, note, { sessionId: "s1", runId: "r1" });
  await drafts.propose("beta", two, { ...note, title: "Beta fact" }, {});
  assert.equal(await stat(join(one, ".penguin")).catch(() => null), null, "a proposal does not touch project memory");
  assert.equal(await stat(join(two, ".penguin")).catch(() => null), null);

  const listed = await call("/api/memory/drafts");
  assert.deepEqual([listed.body.version, listed.body.projectId, listed.body.pending], [1, "alpha", 1]);
  assert.deepEqual(listed.body.counts, { pending: 1, accepted: 0, dismissed: 0 });
  assert.deepEqual(listed.body.drafts.map(({ id, status, stale, reason }) => [id, status, stale, reason]),
    [[draft.id, "pending", false, "Used in every change."]]);
  assert.equal((await call(`/api/memory/drafts/${draft.id}`)).body.draft.content, "Run `npm test` before committing.\n");

  // Names are validated and existing notes are never replaced.
  for (const name of ["../escape.md", ".penguin/memory/x.md", "Upper.md", "notes.txt"]) {
    const result = await call(`/api/memory/drafts/${draft.id}/accept`, "POST", { name });
    assert.deepEqual([result.status, result.body.code], [400, "invalid_note_name"], name);
  }
  await mkdir(join(one, ".penguin", "memory"), { recursive: true });
  await writeFile(join(one, ".penguin", "memory", "test-command.md"), "original\n");
  const conflict = await call(`/api/memory/drafts/${draft.id}/accept`, "POST", {});
  assert.deepEqual([conflict.status, conflict.body.code, conflict.body.details], [409, "memory_conflict", { name: "test-command.md", suggestion: "test-command-2.md" }]);
  assert.equal(await readFile(join(one, ".penguin", "memory", "test-command.md"), "utf8"), "original\n");
  assert.equal((await call(`/api/memory/drafts/${draft.id}`)).body.draft.status, "pending", "a failed accept leaves the draft pending");

  const accepted = await call(`/api/memory/drafts/${draft.id}/accept`, "POST", { name: "test-command-2.md", content: "Run `npm test` first.\n" });
  assert.equal(accepted.status, 200);
  assert.deepEqual([accepted.body.draft.status, accepted.body.note.name], ["accepted", "test-command-2.md"]);
  assert.equal(accepted.body.note.path, join(one, ".penguin", "memory", "test-command-2.md"));
  assert.equal(await readFile(accepted.body.note.path, "utf8"), "Run `npm test` first.\n");
  assert.deepEqual((await readdir(join(one, ".penguin", "memory"))).sort(), ["test-command-2.md", "test-command.md"]);
  assert.equal(await stat(join(two, ".penguin")).catch(() => null), null, "no other project is written");

  // Accepted drafts cannot be accepted or dismissed again, and the same note is not proposed again.
  assert.equal((await call(`/api/memory/drafts/${draft.id}/accept`, "POST", { name: "again.md" })).body.code, "already_accepted");
  assert.equal((await call(`/api/memory/drafts/${draft.id}/dismiss`, "POST", {})).body.code, "already_accepted");
  await assert.rejects(drafts.propose("alpha", one, note, {}), { code: "already_accepted" });
});

test("dismissing is safe, remembered and idempotent; drafts stay within their project", { timeout: 30_000 }, async (t) => {
  const { one, two, three, store, home, call, drafts } = await fixture(t);
  const alpha = (await drafts.propose("alpha", one, note, {})).draft;
  const beta = (await drafts.propose("beta", two, { ...note, title: "Beta fact" }, {})).draft;

  // Project separation: another project's draft is not found through this one.
  assert.deepEqual((await call("/api/memory/drafts?projectId=beta")).body.drafts.map(({ id }) => id), [beta.id]);
  for (const action of ["accept", "dismiss"]) {
    const result = await call(`/api/memory/drafts/${beta.id}/${action}`, "POST", { projectId: "alpha" });
    assert.deepEqual([result.status, result.body.code], [404, "draft_not_found"], action);
  }
  assert.equal((await call("/api/memory/drafts?projectId=nope")).status, 404);
  // A project folder that disappeared is reported, and nothing is recreated in its place.
  await rm(two, { recursive: true });
  const missing = await call(`/api/memory/drafts/${beta.id}/accept`, "POST", { projectId: "beta" });
  assert.deepEqual([missing.status, missing.body.code], [409, "workspace_missing"]);
  assert.equal(await stat(two).catch(() => null), null);
  await mkdir(two);

  const dismissed = await call(`/api/memory/drafts/${alpha.id}/dismiss`, "POST", {});
  assert.deepEqual([dismissed.status, dismissed.body.draft.status], [200, "dismissed"]);
  assert.equal((await call(`/api/memory/drafts/${alpha.id}/dismiss`, "POST", {})).status, 200, "idempotent");
  assert.equal((await call(`/api/memory/drafts/${alpha.id}/accept`, "POST", {})).body.code, "draft_dismissed");
  assert.equal(await stat(join(one, ".penguin")).catch(() => null), null, "dismissing writes nothing");
  // The same suggestion, even reformatted, is not proposed again.
  await assert.rejects(drafts.propose("alpha", one, { ...note, title: "  test COMMAND " }, {}), { code: "recently_dismissed" });
  assert.deepEqual((await call("/api/memory/drafts?status=dismissed")).body.drafts.map(({ id }) => id), [alpha.id]);
  // Counts cover every status, whatever the filter, so empty history sections can stay hidden.
  assert.deepEqual((await call("/api/memory/drafts?status=pending")).body.counts, { pending: 0, accepted: 0, dismissed: 1 });
  assert.equal((await call("/api/memory/drafts?status=gone")).body.code, "invalid_parameter");

  // Repeats return the pending draft; bounds are enforced.
  assert.equal((await drafts.propose("beta", two, { ...note, title: "Beta fact" }, {})).duplicate, true);
  for (let index = 1; index < MEMORY_DRAFT_LIMITS.pending; index++) {
    await drafts.propose("beta", two, { title: `Fact ${index}`, content: `Fact ${index}.`, reason: "r" }, {});
  }
  await assert.rejects(drafts.propose("beta", two, { title: "One more", content: "x", reason: "r" }, {}), { code: "draft_limit" });
  await assert.rejects(drafts.propose("alpha", one, { title: "Big", content: "x".repeat(MEMORY_DRAFT_LIMITS.contentBytes + 1), reason: "r" }, {}),
    { code: "content_too_large" });
  await assert.rejects(drafts.propose("alpha", one, { title: "x".repeat(121), content: "x", reason: "r" }, {}), { code: "title_too_long" });
  await assert.rejects(drafts.propose("../alpha", one, note, {}), { code: "invalid_parameter" });

  // A draft proposed for an earlier folder of the project is stale and cannot be accepted.
  store.projects = store.projects.map((item) => item.id === "beta" ? { ...item, workspace: three } : item);
  const stale = (await call("/api/memory/drafts?projectId=beta&status=pending")).body.drafts.find(({ id }) => id === beta.id);
  assert.deepEqual([stale.stale, stale.staleReason], [true, "workspace_changed"]);
  const refused = await call(`/api/memory/drafts/${beta.id}/accept`, "POST", { projectId: "beta" });
  assert.deepEqual([refused.status, refused.body.code], [409, "workspace_changed"]);
  assert.equal(await stat(join(three, ".penguin")).catch(() => null), null);
  assert.equal((await call(`/api/memory/drafts/${beta.id}/dismiss`, "POST", { projectId: "beta" })).status, 200);

  // Deleting a project removes its drafts, not its notes.
  assert.ok(await stat(join(home, "memory-drafts", "beta.json")));
  assert.equal((await call("/api/projects/beta", "DELETE")).status, 200);
  assert.equal(await stat(join(home, "memory-drafts", "beta.json")).catch(() => null), null);
  assert.ok(await stat(join(home, "memory-drafts", "alpha.json")));
});

test("without the installed desktop app drafts can be read and dismissed but not accepted", { timeout: 30_000 }, async (t) => {
  const { one, call, drafts } = await fixture(t, false);
  const projectId = (await call("/api/memory/drafts")).body.projectId;
  const { draft } = await drafts.propose(projectId, one, note, {});
  const accept = await call(`/api/memory/drafts/${draft.id}/accept`, "POST", {});
  assert.deepEqual([accept.status, accept.body.code], [409, "desktop_required"]);
  assert.equal(await stat(join(one, ".penguin")).catch(() => null), null);
  assert.equal((await call(`/api/memory/drafts/${draft.id}/dismiss`, "POST", {})).body.draft.status, "dismissed");
});
