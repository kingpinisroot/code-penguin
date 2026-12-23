// PENGUIN: damaged session files next to healthy ones.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSession, listSessions } from "../../src/sessions/index.ts";

const SECRET = `sk-ant-api03-${"A1b2C3d4".repeat(10)}`;
const PRIVATE = "PRIVATE-CONVERSATION-TEXT";

/** A home with two healthy sessions; `warnings` collects the arguments of every console.warn call. */
async function sessionsHome(t) {
  const home = await fs.mkdtemp(path.join(tmpdir(), "penguin-corrupt-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  for (const title of ["first", "second"]) await createSession({ penguinHome: home, workspace: "/repo", model: "mock", title });
  const warnings = [];
  t.mock.method(console, "warn", (...args) => { warnings.push(args); });
  const folder = path.join(home, "sessions");
  return { home, folder, warnings, damage: (name, data = "{") => fs.writeFile(path.join(folder, name), data) };
}

const warningFor = (name, reason = "invalid JSON on line 1") => [`warning: skipped session file ${name}: ${reason}`];

test("damaged files never hide healthy sessions and are reported without their contents", async (t) => {
  const { home, folder, warnings, damage } = await sessionsHome(t);
  const healthy = await listSessions({ penguinHome: home });
  assert.deepEqual(healthy.map((session) => session.title).sort(), ["first", "second"]);
  assert.deepEqual(warnings, [], "healthy sessions are nothing to warn about");

  const expected = {};
  for (const [id, data, reason] of [
    ["cut-off", `{"title":"${PRIVATE}","token":"${SECRET}"`, "invalid JSON on line 1"],
    ["plain-text", `${SECRET} ${PRIVATE}\n`, "invalid JSON on line 1"],
    ["empty", "", "header is missing"],
    ["blank-first-line", `\n{"title":"${PRIVATE}"}\n`, "header is missing"],
    ["array", `["${SECRET}"]\n`, "header is not a JSON object"],
    ["odd-values", `{"createdAt":{"toString":"${SECRET}","valueOf":"${PRIVATE}"}}\n`, "header has invalid values"],
    ["endless-line", PRIVATE.repeat(4 * 1024 * 1024 / PRIVATE.length + 1), "header is too long"],
  ]) {
    await damage(`${id}.jsonl`, data);
    expected[id] = reason;
  }
  await fs.mkdir(path.join(folder, "folder.jsonl"));
  expected.folder = "not a regular file";
  await fs.symlink(path.join(home, PRIVATE), path.join(folder, "dangling.jsonl"));
  expected.dangling = "cannot be read (ENOENT)";
  // Permission bits stop neither root nor Windows.
  if (process.getuid?.()) {
    await damage("locked.jsonl", PRIVATE);
    await fs.chmod(path.join(folder, "locked.jsonl"), 0);
    expected.locked = "cannot be read (EACCES)";
  }

  const reported = [];
  assert.deepEqual(await listSessions({ penguinHome: home, onCorrupt: (entry) => { reported.push(entry); } }), healthy);
  const byId = (a, b) => a.id.localeCompare(b.id);
  assert.deepEqual(reported.sort(byId), Object.entries(expected)
    .map(([id, reason]) => ({ id, file: path.join(folder, `${id}.jsonl`), reason })).sort(byId));
  // Exact lines, so nothing else can be in them: no contents, no secret, no folder.
  assert.deepEqual(warnings.sort(), Object.entries(expected).map(([id, reason]) => warningFor(`${id}.jsonl`, reason)).sort());
  assert.doesNotMatch(JSON.stringify([reported, warnings]), new RegExp(`${SECRET.slice(0, 12)}|${PRIVATE}`));
});

test("one warning per file and process, one callback per listing", async (t) => {
  const { home, warnings, damage } = await sessionsHome(t);
  await damage("one.jsonl");
  const ids = [];
  const list = (options) => listSessions({ penguinHome: home, onCorrupt: ({ id }) => { ids.push(id); }, ...options });

  await list({ warnCorrupt: false });
  assert.deepEqual([ids.splice(0), warnings], [["one"], []], "the warning can be off while the callback still reports");
  await Promise.all([list(), list()]);
  await list();
  assert.deepEqual([ids.splice(0), warnings], [["one", "one", "one"], [warningFor("one.jsonl")]]);

  await damage("two.jsonl");
  assert.equal((await listSessions({ penguinHome: home })).length, 2, "the callback is optional");
  assert.deepEqual(warnings, [warningFor("one.jsonl"), warningFor("two.jsonl")]);
  // Nobody can say which project a damaged file belongs to, so no filter hides it.
  assert.deepEqual(await list({ projectId: "another-project" }), []);
  assert.deepEqual(await list({ workspace: "/another" }), []);
  assert.deepEqual(ids.sort(), ["one", "one", "two", "two"]);
});

test("a file name cannot carry control characters or a secret into the warning", async (t) => {
  const { home, warnings, damage } = await sessionsHome(t);
  await damage(`a\u001b[2Jb\nc\u0007 ${SECRET}.jsonl`);
  await listSessions({ penguinHome: home });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0][0], /^warning: skipped session file ab c \[redacted\][ -~]*: invalid JSON on line 1$/);
  assert.doesNotMatch(warnings[0][0], /A1b2C3d4/);
});

test("a session deleted while the listing runs is not damaged", async (t) => {
  const { home, warnings } = await sessionsHome(t);
  const { readdir } = fs;
  t.mock.method(fs, "readdir", async (...args) => [...await readdir(...args), "deleted-meanwhile.jsonl"]);
  const reported = [];
  assert.equal((await listSessions({ penguinHome: home, onCorrupt: (entry) => { reported.push(entry); } })).length, 2);
  assert.deepEqual([reported, warnings], [[], []]);
});
