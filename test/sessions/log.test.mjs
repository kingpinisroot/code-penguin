// PENGUIN: incremental appends, crash recovery and history segments of the session store.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  appendResponseVariant, appendSessionEvent, createSession, createSessionBranch, deleteSession, editSessionMessage, exportSessionMarkdown, listSessions,
  loadSession, renameSession, revertSessionTurn, selectResponseVariant, writeSessionEvents,
} from "../../src/sessions/index.ts";
import { cachedLogBytes, MAX_EVENTS_PER_SESSION, MAX_SESSION_BYTES } from "../../src/sessions/log.ts";
import { readThreadSummaries, revertThread, updateThreadMetadata } from "../../src/sessions/threads.ts";
import { killableEnv } from "../fixtures/childProcess.mjs";

const run = promisify(execFile);

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-session-log-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const session = await createSession({ workspace: "/tmp/project", model: "m", penguinHome: home, title: "Log" });
  return { home, session, load: () => loadSession({ id: session.id, penguinHome: home }),
    summary: async () => (await readThreadSummaries({ penguinHome: home })).find(({ id }) => id === session.id) };
}

const user = (content) => ({ type: "user", role: "user", content });
const assistant = (content) => ({ type: "assistant", role: "assistant", content });
const at = (event, index = 0) => ({ ...event, timestamp: new Date(Date.UTC(2026, 0, 1) + index).toISOString() });
const sibling = (session, suffix) => session.filePath.replace(/\.jsonl$/, suffix);
const contents = (events) => events.filter(({ type }) => type !== "meta").map(({ content }) => content);
const segments = (session) => fs.readdir(sibling(session, ".history")).catch(() => []);
/** One event short of the line limit, so the next one moves everything before it to history. */
const fill = (session, count = MAX_EVENTS_PER_SESSION - 1, offset = 0) => writeSessionEvents(session, () =>
  Array.from({ length: count }, (_, index) => at((index % 2 ? assistant : user)(`${index % 2 ? "a" : "q"}${offset + index}`), offset + index)));

test("an append only adds its line; readers still get a current header", async (t) => {
  const { home, session, load, summary } = await setup(t);
  await appendSessionEvent(session, user("first"));
  const { ino } = await fs.stat(session.filePath);
  const before = await fs.readFile(session.filePath, "utf8");
  const saved = await appendSessionEvent(session, assistant("second"));
  const after = await fs.readFile(session.filePath, "utf8");
  assert.equal(after, before + JSON.stringify(saved.event) + "\n");
  assert.equal((await fs.stat(session.filePath)).ino, ino);

  const loaded = await load();
  assert.deepEqual(contents(loaded.events), ["first", "second"]);
  assert.equal(loaded.updatedAt, saved.event.timestamp);
  assert.deepEqual(session.messages, loaded.messages);
  assert.deepEqual(session.usage, loaded.usage);
  const [listed] = await listSessions({ penguinHome: home });
  assert.equal(listed.messageCount, 2);
  assert.equal(listed.updatedAt, saved.event.timestamp);
  assert.deepEqual((await summary()).preview, { firstPrompt: "first", lastMessage: "second", lastRole: "assistant" });
});

test("a lost or outdated index is rebuilt from the events", async (t) => {
  const { session, load, summary } = await setup(t);
  await appendSessionEvent(session, at(user("hello"), 1));
  await appendSessionEvent(session, at(assistant("one"), 2));
  const outdated = await fs.readFile(sibling(session, ".index.json"), "utf8");
  await appendSessionEvent(session, at(assistant("two"), 3));
  // Maintenance records never move the thread up the list.
  await appendSessionEvent(session, at({ type: "meta", compaction: { version: 1, mode: "manual", boundaryEventIndex: 0, droppedMessages: 0 } }, 4));
  const expected = await summary();
  for (const index of [outdated, "", undefined]) {
    if (index === undefined) await fs.rm(sibling(session, ".index.json"));
    else await fs.writeFile(sibling(session, ".index.json"), index);
    assert.deepEqual(await summary(), expected);
  }
  assert.equal(expected.messageCount, 3);
  assert.equal(expected.updatedAt, at({}, 3).timestamp);
  assert.equal((await load()).updatedAt, at({}, 3).timestamp);
});

test("header changes keep appended state, and appends keep header changes", async (t) => {
  const { session, load, summary } = await setup(t);
  await appendSessionEvent(session, user("hello"));
  await appendSessionEvent(session, assistant("answer"));
  const returned = await updateThreadMetadata(session, { pinned: true, tags: ["x"] });
  assert.ok(!("log" in returned));
  await renameSession(session, "Renamed");
  await appendSessionEvent(session, user("again"));
  const current = await summary();
  assert.equal(current.title, "Renamed");
  assert.equal(current.pinned, true);
  assert.equal(current.messageCount, 3);
  assert.equal(current.preview.lastMessage, "again");
  assert.deepEqual(contents((await load()).events), ["hello", "answer", "again"]);
});

test("an interrupted append is ignored by readers and cleaned up by the next write", async (t) => {
  const { session, load, summary } = await setup(t);
  await appendSessionEvent(session, user("kept"));
  await fs.appendFile(session.filePath, '{"type":"assistant","role":"assistant","content":"lo');
  assert.deepEqual(contents((await load()).events), ["kept"]);
  assert.equal((await summary()).messageCount, 1);
  await renameSession(session, "Still fine");
  await fs.appendFile(session.filePath, '{"type":');
  const { eventIndex } = await appendSessionEvent(session, assistant("next"));
  assert.equal(eventIndex, 1);
  const raw = await fs.readFile(session.filePath, "utf8");
  assert.ok(raw.endsWith("\n"));
  assert.equal(raw.trimEnd().split("\n").map((line) => JSON.parse(line)).length, 3);
  // Damage anywhere else is still reported.
  await fs.writeFile(session.filePath, raw.replace('{"type":"user"', '{"type'));
  await assert.rejects(load(), /Malformed JSONL at .*:2/);
});

test("only an uncommitted tail is dropped; damaged saved lines stay an error", async (t) => {
  const { session, load } = await setup(t);
  await appendSessionEvent(session, user("one"));
  // Complete JSON without its newline was not reported as saved either.
  await fs.appendFile(session.filePath, JSON.stringify(at(assistant("never saved"))));
  assert.deepEqual(contents((await load()).events), ["one"]);
  await appendSessionEvent(session, assistant("two"));
  assert.deepEqual(contents((await load()).events), ["one", "two"]);
  // After a rewrite both events are covered by the stamp: cutting into them is damage.
  await renameSession(session, "Stamped");
  const raw = await fs.readFile(session.filePath, "utf8");
  await fs.writeFile(session.filePath, raw.slice(0, -10));
  await assert.rejects(load(), /Malformed JSONL at .*:3/);
  await assert.rejects(appendSessionEvent(session, user("x")), /Malformed JSONL/);
  assert.equal(await fs.readFile(session.filePath, "utf8"), raw.slice(0, -10));
  // Files without a stamp (older versions) keep rejecting an unfinished line.
  await fs.writeFile(session.filePath, `${JSON.stringify({ type: "meta", id: session.id })}\n{"type":"us`);
  await assert.rejects(load(), /Malformed JSONL at .*:2/);
});

test("nothing is written or deleted through links", { timeout: 60_000 }, async (t) => {
  const { home, session, load } = await setup(t);
  await appendSessionEvent(session, user("one"));
  const outside = path.join(home, "outside");
  await fs.mkdir(outside);

  // A linked session file is replaced, as by a rename; the file behind the link stays as it was.
  for (const [kind, link] of [["symbolic", fs.symlink], ["hard", fs.link]]) {
    const target = path.join(outside, `${kind}.jsonl`);
    await fs.rename(session.filePath, target);
    const before = await fs.readFile(target, "utf8");
    await link(target, session.filePath);
    await appendSessionEvent(session, assistant(kind));
    assert.equal(await fs.readFile(target, "utf8"), before);
    const stat = await fs.lstat(session.filePath);
    assert.ok(stat.isFile() && stat.nlink === 1);
  }
  assert.deepEqual(contents((await load()).events), ["one", "symbolic", "hard"]);

  // A linked index is neither trusted nor written through.
  const index = sibling(session, ".index.json");
  const note = path.join(outside, "note.json");
  await fs.writeFile(note, "{}");
  await fs.rm(index, { force: true });
  await fs.symlink(note, index);
  await appendSessionEvent(session, user("two"));
  assert.equal(await fs.readFile(note, "utf8"), "{}");
  assert.ok((await fs.lstat(index)).isFile());

  // Nor is a linked history folder: the write fails and the session is unchanged.
  await fill(session, MAX_EVENTS_PER_SESSION - 5);
  await fs.symlink(outside, sibling(session, ".history"));
  const listed = await fs.readdir(outside);
  await assert.rejects(appendSessionEvent(session, user("full")), /not a folder/);
  assert.deepEqual(await fs.readdir(outside), listed);
  assert.equal((await load()).events.length, MAX_EVENTS_PER_SESSION - 1);
  await fs.rm(sibling(session, ".history"));
  await appendSessionEvent(session, user("full"));
  assert.equal((await load()).events.length, MAX_EVENTS_PER_SESSION);

  // A segment replaced by a link is refused; deleting removes links, not what they point to.
  const [name] = await segments(session);
  const segment = path.join(sibling(session, ".history"), name);
  await fs.rename(segment, path.join(outside, name));
  await fs.symlink(path.join(outside, name), segment);
  await assert.rejects(load(), { code: "ELOOP" });
  await deleteSession({ id: session.id, penguinHome: home });
  assert.ok((await fs.stat(path.join(outside, name))).size > 0);
});

test("the writer cache is bounded, and a larger session still appends without being read again", { timeout: 60_000 }, async (t) => {
  const { session, load } = await setup(t);
  const text = "x ".repeat(30_000);
  for (let batch = 0; batch < 3; batch++) {
    await writeSessionEvents(session, () => Array.from({ length: 400 }, (_, index) => at(assistant(`${batch}:${index} ${text}`))));
  }
  const { ino } = await fs.stat(session.filePath);
  await appendSessionEvent(session, user("small"));
  assert.ok(cachedLogBytes().reduce((sum, bytes) => sum + bytes, 0) <= 64 * 1024 * 1024);
  const read = fs.readFile;
  fs.readFile = async (file, ...rest) => {
    assert.ok(!String(file).endsWith(".jsonl"), "the session is not read for an append");
    return read(file, ...rest);
  };
  try { await appendSessionEvent(session, assistant("appended")); }
  finally { fs.readFile = read; }
  assert.equal((await fs.stat(session.filePath)).ino, ino);
  assert.equal((await load()).events.length, 1202);
});

test("files written by older versions or by hand are read as they are and upgraded by the next append", async (t) => {
  const { session, load, summary } = await setup(t);
  const header = { type: "meta", id: session.id, workspace: "/tmp/project", model: "m", title: "Old", createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-02T00:00:00.000Z", messageCount: 7, preview: { firstPrompt: "stored" } };
  await fs.writeFile(session.filePath, [header, at(user("old"))].map((line) => JSON.stringify(line)).join("\n"));
  assert.equal((await summary()).messageCount, 7);
  assert.equal((await load()).updatedAt, header.updatedAt);
  await appendSessionEvent(session, assistant("new"));
  assert.deepEqual(contents((await load()).events), ["old", "new"]);
  assert.equal((await summary()).messageCount, 2);

  // An older version reads the header and rewrites the whole file, leaving our stamp in place.
  await appendSessionEvent(session, assistant("more"));
  const lines = (await fs.readFile(session.filePath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
  await fs.writeFile(session.filePath, [{ ...lines[0], updatedAt: "2031-01-01T00:00:00.000Z", messageCount: 4 }, ...lines.slice(1), at(user("older app"))]
    .map((line) => JSON.stringify(line) + "\n").join(""));
  assert.equal((await summary()).updatedAt, "2031-01-01T00:00:00.000Z");
  assert.equal((await summary()).messageCount, 4);
  const { eventIndex } = await appendSessionEvent(session, assistant("last"));
  assert.equal(eventIndex, 4);
  assert.deepEqual(contents((await load()).events), ["old", "new", "more", "older app", "last"]);
});

test("a failed append leaves nothing behind and can be retried", async (t) => {
  const { session, load } = await setup(t);
  await appendSessionEvent(session, user("one"));
  const before = await fs.readFile(session.filePath, "utf8");
  const handle = await fs.open(session.filePath, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const { datasync } = prototype;
  prototype.datasync = async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
  try { await assert.rejects(appendSessionEvent(session, assistant("two")), /disk full/); }
  finally { prototype.datasync = datasync; }
  assert.equal(await fs.readFile(session.filePath, "utf8"), before);
  assert.deepEqual(contents(session.events), ["one"]);
  await appendSessionEvent(session, assistant("two"));
  assert.deepEqual(contents((await load()).events), ["one", "two"]);
});

test("writers in two processes see each other's appends", async (t) => {
  const { home, session, load } = await setup(t);
  await appendSessionEvent(session, user("here 0"));
  const worker = `const { loadSession, appendSessionEvent } = await import(${JSON.stringify(new URL("../../src/sessions/index.ts", import.meta.url).href)});
    const session = await loadSession({ id: process.argv[1], penguinHome: process.argv[2] });
    for (let i = 0; i < 10; i++) await appendSessionEvent(session, { type: "user", role: "user", content: "there " + i });`;
  const other = run(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", worker, session.id, home],
    { env: killableEnv(), timeout: 30_000 });
  let done = false;
  other.finally(() => { done = true; }).catch(() => undefined);
  let mine = 1;
  while (!done || mine < 10) {
    const { eventIndex } = await appendSessionEvent(session, user(`here ${mine++}`));
    const loaded = await load();
    assert.equal(loaded.events[eventIndex].content, `here ${mine - 1}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await other;
  const all = contents((await load()).events);
  assert.deepEqual(all.filter((text) => text.startsWith("there")), Array.from({ length: 10 }, (_, index) => `there ${index}`));
  assert.deepEqual(all.filter((text) => text.startsWith("here")), Array.from({ length: mine }, (_, index) => `here ${index}`));
});

test("past the event limit older events move to history and indexes, undo, variants and edits keep working", { timeout: 60_000 }, async (t) => {
  const { home, session, load, summary } = await setup(t);
  await fill(session);
  assert.deepEqual(await segments(session), []);
  const next = await appendSessionEvent(session, user("after the limit"));
  assert.equal(next.eventIndex, MAX_EVENTS_PER_SESSION - 1);
  const archived = await segments(session);
  assert.equal(archived.length, 1);
  const { size } = await fs.stat(session.filePath);
  await appendSessionEvent(session, assistant("reply"));
  assert.ok(size < 4096, "the active file starts over");

  let loaded = await load();
  assert.equal(loaded.events.length, MAX_EVENTS_PER_SESSION + 1);
  assert.equal(loaded.events[0].content, "q0");
  assert.deepEqual(loaded.events, session.events.slice(1));
  assert.equal(loaded.messages.length, MAX_EVENTS_PER_SESSION + 1);
  assert.equal((await summary()).messageCount, MAX_EVENTS_PER_SESSION + 1);
  assert.equal((await summary()).preview.firstPrompt, "q0");
  // The desktop's onboarding check scans the head of the file for a user event.
  assert.ok((await fs.readFile(session.filePath, "utf8")).split("\n")[0].includes('"type":"user"'));

  // Exports contain the whole conversation, not just the active file.
  const markdown = exportSessionMarkdown(loaded);
  for (const text of ["q0", "a1", "after the limit", "reply"]) assert.ok(markdown.includes(`\n${text}\n`), text);

  // A variant of an answer that is in history.
  await appendResponseVariant(session, 1, [at(assistant("better"))], at({ type: "meta" }));
  assert.equal((await load()).messages[1].content, "better");
  assert.ok(await selectResponseVariant(session, 1, 1));
  assert.equal((await load()).messages[1].content, "a1");
  assert.deepEqual(await segments(session), archived, "appends and variants leave history untouched");

  // Undo and redo inside the active file, then a revert that reaches into history.
  await revertSessionTurn(session, "undo");
  assert.equal((await load()).events[next.eventIndex].reverted, "undo");
  assert.deepEqual(await segments(session), archived);
  await revertSessionTurn(session, "redo");
  await revertThread(session, 9000);
  loaded = await load();
  assert.equal(loaded.events[8999].reverted, undefined);
  assert.equal(loaded.events[9000].reverted, "undo");
  assert.equal(loaded.events[next.eventIndex].reverted, "undo");
  const replaced = await segments(session);
  assert.equal(replaced.length, 1);
  assert.notDeepEqual(replaced, archived);
  // A new message discards the redo stack, in history too.
  await appendSessionEvent(session, user("new direction"));
  assert.equal((await load()).events[9000].reverted, "discarded");

  await renameSession(session, "Long");
  const branch = await createSessionBranch({ source: await load(), eventCount: 4, branchType: "fork", branchFromEventIndex: 3, penguinHome: home });
  assert.deepEqual(contents(branch.events), ["q0", "a1", "q2", "a3"]);

  // Editing a message in history drops what followed it, files included.
  await editSessionMessage(session, 2, "edited");
  loaded = await load();
  assert.deepEqual(contents(loaded.events), ["q0", "a1", "edited", "better"]);
  assert.equal(loaded.title, "Long");
  assert.deepEqual(await segments(session), []);
});

test("past the size limit nothing is dropped, and deleting a session removes its history", { timeout: 60_000 }, async (t) => {
  const { home, session, load } = await setup(t);
  const reasoning = "plan the next step ".repeat(3000);
  const events = Array.from({ length: 600 }, (_, index) => at({ ...assistant(`answer ${index}`), reasoning }, index));
  await writeSessionEvents(session, () => events.slice(0, 440));
  for (const event of events.slice(440)) await appendSessionEvent(session, event);
  const files = [session.filePath, ...(await segments(session)).map((name) => path.join(sibling(session, ".history"), name))];
  assert.equal(files.length, 2);
  for (const file of files) assert.ok((await fs.stat(file)).size <= MAX_SESSION_BYTES);
  const loaded = await load();
  assert.equal(loaded.events.length, 600);
  assert.ok(loaded.events.every((event, index) => event.content === `answer ${index}` && event.reasoning === reasoning));

  // Missing history is an error, never a silently shorter chat.
  const segment = files[1];
  await fs.rename(segment, `${segment}.away`);
  await assert.rejects(load(), { code: "ENOENT" });
  await fs.rename(`${segment}.away`, segment);

  await deleteSession({ id: session.id, penguinHome: home });
  assert.deepEqual(await fs.readdir(path.join(home, "sessions")), []);
});

test("segments left by an interrupted move are ignored and removed; a damaged list is rejected", { timeout: 60_000 }, async (t) => {
  const { session, load } = await setup(t);
  await fs.mkdir(sibling(session, ".history"));
  const orphan = path.join(sibling(session, ".history"), "000001-aaaaaaaaaaaa.jsonl");
  await fs.writeFile(orphan, "{}\n");
  await fill(session);
  assert.equal((await load()).events.length, MAX_EVENTS_PER_SESSION - 1);
  await appendSessionEvent(session, user("next"));
  assert.equal((await segments(session)).length, 1);
  await assert.rejects(fs.access(orphan));

  const [head, ...rest] = (await fs.readFile(session.filePath, "utf8")).split("\n");
  const header = JSON.parse(head);
  header.history.segments[0].file = "../../../etc/passwd";
  await fs.writeFile(session.filePath, [JSON.stringify(header), ...rest].join("\n"));
  await assert.rejects(load(), /Invalid session history list/);
});

test("readers without the lock always see a complete session while it is written, moved and reverted", { timeout: 60_000 }, async (t) => {
  const { session, load } = await setup(t);
  await fill(session);
  let writing = true;
  const reader = (async () => {
    let reads = 0;
    let last = 0;
    while (writing) {
      const { events } = await load();
      assert.ok(events.length >= last && events.every((event, index) => event.content === `${index % 2 ? "a" : "q"}${index}`));
      last = events.length;
      reads++;
    }
    return reads;
  })();
  try {
    for (let index = MAX_EVENTS_PER_SESSION - 1; index < MAX_EVENTS_PER_SESSION + 20; index++) {
      await appendSessionEvent(session, (index % 2 ? assistant : user)(`${index % 2 ? "a" : "q"}${index}`));
      if (index % 4 === 0) { await revertThread(session, 5000); await revertAll(session); }
    }
  } finally { writing = false; }
  assert.ok(await reader > 0);
});

/** Restore every hidden event, so history segments are replaced again. */
const revertAll = (session) => writeSessionEvents(session, () => [], false, (events) =>
  events.map((event) => event.reverted ? { ...event, reverted: undefined } : event));
