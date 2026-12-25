// How the last run of a chat ended: what is written, what is read back from new and old chats, and the words for it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chatRunEnd, listedRunEnd } from "../../src/application/runEnds.ts";
import { claimSessionRun } from "../../src/application/sessionRunLease.ts";
import {
  appendResponseVariant, appendSessionEvent, createSession, createSessionBranch, editSessionMessage, loadSession, readSessionHeader,
  revertSessionTurn, selectResponseVariant,
} from "../../src/sessions/index.ts";
import {
  describeRunEnd, lastRun, nativeRunEnd, readRunEnd, readRunEndSummary, runEndFields, runNeedsLook, runStartFields, terminalRunEnd,
} from "../../src/sessions/run-end.ts";
import { revertThread } from "../../src/sessions/threads.ts";

const turnLimit = { segmentTurns: 5, maxTurns: 10, autoContinued: 1, autoContinueLimit: 1, reached: true, skippedToolCalls: 2 };
const turns = { kind: "turns", source: "application", continuable: true, turns: 10, maxTurns: 10, segmentTurns: 5, autoContinued: 1,
  autoContinueLimit: 1, skippedToolCalls: 2 };
const output = { kind: "output", source: "provider", continuable: true };
const context = { kind: "context", source: "provider", continuable: false };

async function home(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "penguin-run-end-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const user = (id) => ({ type: "user", role: "user", content: "Question", ...(id ? runStartFields(id) : {}) });
const answer = { type: "assistant", role: "assistant", content: "Answer" };
const endOf = (events, id = "chat") => lastRun(events, id)?.end;

test("every stop reason of the native loop becomes one end, and the state older versions read stays the same", () => {
  for (const [result, end, runtimeState] of [
    [{ stopReason: "complete", turns: 2 }, { state: "completed" }, "completed"],
    [{ stopReason: "paused", turns: 3 }, { state: "paused", turns: 3 }, "completed"],
    [{ stopReason: "aborted" }, { state: "cancelled" }, "cancelled"],
    [{ stopReason: "max-turns", turns: 10, turnLimit }, { state: "failed", reason: "turns", limit: turns }, "failed"],
    [{ stopReason: "truncated" }, { state: "failed", reason: "output", limit: output }, "failed"],
    [{ stopReason: "loop-guard" }, { state: "failed", reason: "loop-guard" }, "failed"],
  ]) {
    assert.deepEqual(nativeRunEnd(result), end);
    assert.deepEqual(runEndFields(end), { runtimeState, runEnd: end });
    // The file keeps it as JSON.
    assert.deepEqual(readRunEnd(JSON.parse(JSON.stringify(end))), end);
  }
});

test("what an external runtime reports becomes the same end, with a short error and no credential in it", () => {
  assert.deepEqual(terminalRunEnd({ state: "completed" }), { state: "completed" });
  assert.deepEqual(terminalRunEnd({ state: "cancelled", error: "aborted" }), { state: "cancelled" });
  assert.deepEqual(terminalRunEnd({ state: "failed", stopReason: "truncated", limit: output }), { state: "failed", reason: "output", limit: output });
  assert.deepEqual(terminalRunEnd({ state: "failed", limit: context, error: "too long" }),
    { state: "failed", reason: "context", limit: context, error: "too long" });
  const { error, ...end } = terminalRunEnd({ state: "failed", error: `Key sk-abcdefghijklmnopqrstuvwx was refused\n${"x".repeat(2000)}` });
  assert.deepEqual(end, { state: "failed", reason: "error" });
  assert.equal(error.length, 500);
  assert.doesNotMatch(error, /sk-abc|\n/);
});

test("a failed provider request keeps its cause and says it in one sentence", () => {
  const body = JSON.stringify({ error: { message: "Key sk-abcdefghijklmnopqrstuvwx is wrong", type: "x" } });
  const end = terminalRunEnd({ state: "failed", error: `Provider returned HTTP 401: ${body}` }, { kind: "key" });
  assert.deepEqual({ ...end, error: "" }, { state: "failed", reason: "error", failure: { kind: "key" }, error: "" });
  assert.match(end.error, /^Provider returned HTTP 401: Key .* is wrong$/);
  assert.doesNotMatch(end.error, /sk-abc|[{}]/);
  assert.deepEqual(readRunEnd(JSON.parse(JSON.stringify(end))), end);
  // A full context explains itself.
  assert.equal(terminalRunEnd({ state: "failed", limit: context, error: "too long" }, { kind: "rate" }).failure, undefined);

  const now = new Date(2026, 5, 1, 13, 0).getTime();
  const at = (...time) => new Date(2026, 5, ...time).toISOString();
  const text = (failure) => describeRunEnd({ state: "failed", reason: "error", failure, error: "Technical" }, undefined, now).text;
  assert.match(text({ kind: "key" }), /^The provider rejected the API key\. Check the key under Models & Providers/);
  assert.match(text({ kind: "access" }), /^The provider denied access\..*Models & Providers/);
  assert.match(text({ kind: "credit" }), /no credit left/);
  assert.match(text({ kind: "unavailable" }), /^The provider has problems right now\. Try again later\.$/);
  assert.match(text({ kind: "network" }), /^The provider could not be reached/);
  // In the format of the system, as everywhere in the app.
  const shown = (date, options) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", ...options }).format(new Date(date));
  assert.equal(text({ kind: "rate", retryAt: at(1, 14, 5) }), `The provider’s rate limit is reached. It resets at ${shown(at(1, 14, 5))}.`);
  assert.equal(text({ kind: "rate", retryAt: at(3, 9, 0) }),
    `The provider’s rate limit is reached. It resets at ${shown(at(3, 9, 0), { month: "short", day: "numeric" })}.`);
  for (const retryAt of [undefined, at(1, 13, 0, 5), at(1, 12, 0)]) assert.match(text({ kind: "rate", retryAt }), /reached\. Wait a moment, then retry\.$/);

  // Everything else says what the provider or runtime said.
  const other = (error) => describeRunEnd({ state: "failed", reason: "error", error }).text;
  assert.equal(other("Provider returned HTTP 404: model not found"), "Turn failed. Provider returned HTTP 404: model not found.");
  assert.equal(other("Usage limit reached. It resets at 14:00."), "Turn failed. Usage limit reached. It resets at 14:00.");
});

test("a damaged record is not trusted", () => {
  for (const value of [undefined, null, "failed", [], {}, { state: "done" }, { state: 1 }]) assert.equal(readRunEnd(value), undefined);
  assert.deepEqual(readRunEnd({ state: "failed", reason: "moon", limit: { kind: "moon" }, failure: { kind: "moon" }, turns: "3", error: {}, extra: 1 }),
    { state: "failed" });
  assert.deepEqual(readRunEnd({ state: "failed", failure: { kind: "rate", retryAt: "soon" } }), { state: "failed", failure: { kind: "rate" } });
  assert.deepEqual(readRunEnd({ state: "failed", reason: "turns", limit: { kind: "turns", source: "application", maxTurns: "9" } }).limit.maxTurns, 0);
  // The state every version writes still counts.
  assert.deepEqual(endOf([user("chat"), { type: "meta", runtimeState: "failed", runEnd: "?" }]), { state: "failed" });
});

test("chats of older versions keep the end that their fields describe", () => {
  const cases = [
    [{ runtimeState: "completed" }, { state: "completed" }],
    [{ runtimeState: "completed", stopReason: "complete" }, { state: "completed" }],
    [{ runtimeState: "completed", stopReason: "paused", turns: 4 }, { state: "paused", turns: 4 }],
    [{ runtimeState: "cancelled", stopReason: "aborted" }, { state: "cancelled" }],
    [{ runtimeState: "failed" }, { state: "failed" }],
    [{ runtimeState: "failed", stopReason: "error" }, { state: "failed" }],
    [{ runtimeState: "failed", stopReason: "loop-guard" }, { state: "failed", reason: "loop-guard" }],
    [{ runtimeState: "failed", stopReason: "truncated" }, { state: "failed", reason: "output", limit: output }],
    [{ runtimeState: "failed", stopReason: "max-turns", turns: 10, turnLimit }, { state: "failed", reason: "turns", limit: turns }],
  ];
  for (const [fields, end] of cases) {
    assert.deepEqual(lastRun([user(), answer, { type: "meta", ...fields }], "chat"), { end, legacy: true });
  }
  // No end, no start: a chat of the plain terminal, or a fork. Nothing is claimed about it.
  assert.equal(lastRun([user(), answer], "chat"), undefined);
  assert.equal(lastRun([user()], "chat"), undefined);
  // External runtimes have always marked their start.
  assert.deepEqual(lastRun([{ ...user(), runtimeState: "running" }, { type: "meta", runtimeState: "running", vendorTurnId: "t" }], "chat"),
    { startedAt: 0, legacy: true });
});

test("only the last run of the current runtime counts", () => {
  const failed = { type: "meta", ...runEndFields({ state: "failed", reason: "error" }) };
  const done = { type: "meta", ...runEndFields({ state: "completed" }) };
  assert.deepEqual(endOf([user("chat"), failed, user("chat"), answer, done]), { state: "completed" });
  assert.deepEqual(lastRun([user("chat"), failed, user("chat"), answer], "chat"), { startedAt: 2, legacy: false });
  // A run that continues without a new message is a run too.
  assert.deepEqual(lastRun([user("chat"), failed, { type: "meta", ...runStartFields("chat") }, answer], "chat"), { startedAt: 2, legacy: false });
  // Events after the end, such as settings, change nothing.
  assert.deepEqual(endOf([user("chat"), failed, { type: "meta", chatSettings: { goal: "x" } }]), { state: "failed", reason: "error" });
  assert.equal(lastRun([user("chat"), failed, { type: "system" }, { type: "meta" }], "chat", 2), undefined);
  // An undone message takes its run with it.
  assert.deepEqual(endOf([user("chat"), done, { ...user("chat"), reverted: "undo" }]), { state: "completed" });
});

test("every end has its words, and only failures and interruptions ask for a look", () => {
  const words = (end, runtime) => { const { status, text } = describeRunEnd(end, runtime); return [status, text]; };
  assert.deepEqual(words({ state: "completed" }), ["Completed", ""]);
  assert.deepEqual(words({ state: "paused" }), ["Paused safely", ""]);
  assert.deepEqual(words({ state: "cancelled" }), ["Cancelled", "Turn cancelled."]);
  assert.match(words({ state: "interrupted" }).join(), /^Interrupted,Turn interrupted\. Code Penguin closed before the answer was complete/);
  assert.match(words({ state: "interrupted" }, { external: true }).join(), /^Interrupted,Connection interrupted\./);
  assert.match(words({ state: "failed", reason: "context", limit: context }).join(), /^Context limit reached,.*too long for the model’s context window/);
  assert.match(words({ state: "failed", reason: "turns", limit: turns }).join(), /^Turn limit reached,Reached the Penguin turn limit \(10 turns\)/);
  assert.match(words({ state: "failed", reason: "turns", limit: { kind: "turns", source: "provider", continuable: true } },
    { external: true, label: "Claude Code" }).join(), /Claude Code reached its own turn limit/);
  assert.match(words({ state: "failed", reason: "output", limit: output }).join(), /^Response truncated,/);
  assert.match(words({ state: "failed", reason: "loop-guard" }).join(), /^Repeated tool errors,/);
  assert.deepEqual(words({ state: "failed", reason: "error" }), ["Run failed", "Turn failed. Check the last result before retrying."]);
  // Without a recorded reason the chat is of an older version and keeps its word.
  assert.equal(describeRunEnd({ state: "failed" }).status, "Failed");
  assert.deepEqual(["completed", "paused", "cancelled", "failed", "interrupted"].filter((state) => runNeedsLook({ state })), ["failed", "interrupted"]);
  assert.equal(runNeedsLook(undefined), false);
});

test("an open run is interrupted once nobody holds its chat, and never while another process works in it", async (t) => {
  const penguinHome = await home(t);
  const session = await createSession({ penguinHome, workspace: penguinHome, model: "test" });
  await appendSessionEvent(session, user(session.id));
  const look = async () => [await chatRunEnd(penguinHome, await loadSession({ id: session.id, penguinHome })), await listedRunEnd(penguinHome, session.id)];

  // Another process holds the chat, as a second window or a terminal would.
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { claimSessionRun } from ${JSON.stringify(path.resolve("src/application/sessionRunLease.ts"))};
    await claimSessionRun(${JSON.stringify(penguinHome)}, ${JSON.stringify(session.id)}, "elsewhere");
    console.log("held"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve, reject) => { child.stdout.once("data", resolve); child.once("exit", reject); });
  assert.deepEqual(await look(), [undefined, undefined]);

  // Really killed: no cleanup runs, the lease file stays behind.
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  assert.match(await readFile(path.join(penguinHome, "runs", `${session.id}.json`), "utf8"), /elsewhere/);
  assert.deepEqual(await look(), [{ state: "interrupted" }, { state: "interrupted" }]);
  // Reading changes nothing in the chat.
  assert.equal((await loadSession({ id: session.id, penguinHome })).events.length, 1);

  // The next run takes over, and its end replaces the interruption.
  const lease = await claimSessionRun(penguinHome, session.id, "next");
  assert.equal(lease.acquired, true);
  await appendSessionEvent(session, user(session.id));
  assert.deepEqual(await look(), [undefined, undefined]);
  await appendSessionEvent(session, { type: "meta", ...runEndFields({ state: "failed", reason: "context", limit: context, error: "too long" }) });
  await lease.release();
  assert.deepEqual(await look(), [{ state: "failed", reason: "context", limit: context, error: "too long" }, { state: "failed", reason: "context" }]);
});

test("a run that ends while its owner is looked up is not called interrupted", async (t) => {
  const penguinHome = await home(t);
  const session = await createSession({ penguinHome, workspace: penguinHome, model: "test" });
  await appendSessionEvent(session, user(session.id));
  const stale = await loadSession({ id: session.id, penguinHome });
  await appendSessionEvent(session, { type: "meta", ...runEndFields({ state: "completed" }) });
  assert.deepEqual(await chatRunEnd(penguinHome, stale), { state: "completed" });
});

test("forks and edited messages do not inherit a run", async (t) => {
  const penguinHome = await home(t);
  const session = await createSession({ penguinHome, workspace: penguinHome, model: "test" });
  await appendSessionEvent(session, user(session.id));
  await appendSessionEvent(session, answer);
  await appendSessionEvent(session, { type: "meta", ...runEndFields({ state: "completed" }) });
  const source = await loadSession({ id: session.id, penguinHome });
  const branch = await createSessionBranch({ source, eventCount: 2, branchType: "fork", branchFromEventIndex: 1, penguinHome });
  assert.equal(await chatRunEnd(penguinHome, branch), undefined);
  assert.equal(await listedRunEnd(penguinHome, branch.id), undefined);

  await editSessionMessage(session, 0, "Changed");
  assert.equal(await chatRunEnd(penguinHome, await loadSession({ id: session.id, penguinHome })), undefined);

  // Undoing the interrupted turn also takes back the interruption.
  await appendSessionEvent(session, user(session.id));
  assert.deepEqual(await listedRunEnd(penguinHome, session.id), { state: "interrupted" });
  await revertThread(session, 1);
  assert.equal(await listedRunEnd(penguinHome, session.id), undefined);
});

test("undoing a turn reverts its run-end and continue start markers without hiding chat settings", async (t) => {
  const penguinHome = await home(t);
  const session = await createSession({ penguinHome, workspace: penguinHome, model: "test" });
  await appendSessionEvent(session, user(session.id));
  await appendSessionEvent(session, answer);
  await appendSessionEvent(session, { type: "meta", ...runEndFields({ state: "completed" }) });
  await appendSessionEvent(session, user(session.id));
  await appendSessionEvent(session, { type: "meta", chatSettings: { permissionMode: "read-only" } });
  await appendSessionEvent(session, { type: "meta", ...runEndFields({ state: "failed", reason: "error", error: "bad" }) });

  const reverted = await revertThread(session, 3);
  assert.equal(reverted.revertedEvents, 1);
  assert.deepEqual(await chatRunEnd(penguinHome, await loadSession({ id: session.id, penguinHome })), { state: "completed" });
  assert.deepEqual(await listedRunEnd(penguinHome, session.id), { state: "completed" });
  const afterUndo = (await loadSession({ id: session.id, penguinHome })).events;
  assert.equal(afterUndo.find((event) => event.chatSettings)?.reverted, undefined);

  // Redo restores the failed run end, and reverting a /continue meta(runStart) clears the interruption.
  await revertSessionTurn(session, "redo");
  assert.equal((await chatRunEnd(penguinHome, await loadSession({ id: session.id, penguinHome })))?.state, "failed");
  await revertSessionTurn(session, "undo");
  assert.deepEqual(await listedRunEnd(penguinHome, session.id), { state: "completed" });

  await appendSessionEvent(session, user(session.id));
  await appendSessionEvent(session, answer);
  await appendSessionEvent(session, { type: "meta", ...runEndFields({ state: "completed" }) });
  await appendSessionEvent(session, { type: "meta", ...runStartFields(session.id) });
  assert.deepEqual(await listedRunEnd(penguinHome, session.id), { state: "interrupted" });
  await revertThread(session, (await loadSession({ id: session.id, penguinHome })).events.length - 4);
  assert.deepEqual(await listedRunEnd(penguinHome, session.id), { state: "completed" });
});

test("a regenerated answer counts as the end of the last run only while it is that run's shown answer", async (t) => {
  const penguinHome = await home(t);
  const session = await createSession({ penguinHome, workspace: penguinHome, model: "test" });
  const ended = (end) => ({ type: "meta", timestamp: new Date().toISOString(), ...runEndFields(end) });
  const regenerate = (index, end = { state: "completed" }) =>
    appendResponseVariant(session, index, [{ ...answer, timestamp: new Date().toISOString() }], ended(end));
  const look = async () => {
    const [chat, listed] = [await chatRunEnd(penguinHome, await loadSession({ id: session.id, penguinHome })), await listedRunEnd(penguinHome, session.id)];
    assert.deepEqual(listed, chat && { state: chat.state, ...(chat.reason ? { reason: chat.reason } : {}) }, "the list says the same");
    return chat;
  };
  const cut = { state: "failed", reason: "output", limit: output };
  const done = { state: "completed" };
  // Turn 1 completed. Turn 2 was cut off in its second answer, after a tool call.
  for (const event of [user(session.id), answer, ended(done), user(session.id), answer, { type: "tool", role: "tool", content: "ok" }, answer, ended(cut)]) {
    await appendSessionEvent(session, event);
  }
  assert.deepEqual(await look(), cut);

  await regenerate(1);
  assert.deepEqual(await look(), cut, "the older turn was answered again");
  await regenerate(4);
  assert.deepEqual(await look(), cut, "the cut-off answer is still the last one shown");

  await regenerate(6);
  assert.deepEqual(await look(), done, "the last answer was replaced by a complete one");
  assert.equal(await selectResponseVariant(session, 6, 1), true);
  assert.deepEqual(await look(), cut, "back to the original");
  assert.equal(await selectResponseVariant(session, 6, 2), true);
  assert.deepEqual(await look(), done, "and to the complete one again");
  // An older turn does not matter here either, whichever answer it shows.
  assert.equal(await selectResponseVariant(session, 1, 1), true);
  assert.deepEqual(await look(), done);

  // A failed alternative keeps its own end, and undoing the turn takes all of them back.
  const { limit: _limit, ...stuck } = { ...cut, reason: "loop-guard" };
  await regenerate(6, stuck);
  assert.deepEqual(await look(), stuck);
  await selectResponseVariant(session, 6, 2);
  assert.deepEqual(await look(), done);
  await selectResponseVariant(session, 6, 3);
  assert.deepEqual(await look(), stuck);
  await revertSessionTurn(session, "undo");
  assert.deepEqual(await look(), done);
  await revertSessionTurn(session, "redo");
  assert.deepEqual(await look(), stuck);

  // A new run is the last one, also while it is cut off and when it failed before it answered.
  await appendSessionEvent(session, { type: "meta", ...runStartFields(session.id) });
  assert.deepEqual(await look(), { state: "interrupted" });
  await regenerate(1);
  assert.deepEqual(await look(), { state: "interrupted" });
  await appendSessionEvent(session, ended({ state: "failed", reason: "context", limit: context }));
  assert.deepEqual(await look(), { state: "failed", reason: "context", limit: context });
  await selectResponseVariant(session, 6, 2);
  assert.deepEqual(await look(), { state: "failed", reason: "context", limit: context });
});

test("the list ignores a record that an older version has overtaken, and old chats have none", async (t) => {
  const penguinHome = await home(t);
  const session = await createSession({ penguinHome, workspace: penguinHome, model: "test" });
  await appendSessionEvent(session, user());
  await appendSessionEvent(session, { type: "meta", runtimeState: "failed" });
  assert.equal(await listedRunEnd(penguinHome, session.id), undefined);
  assert.deepEqual(await chatRunEnd(penguinHome, session), { state: "failed" });
  assert.equal(await listedRunEnd(penguinHome, "missing"), undefined);

  assert.deepEqual(readRunEndSummary({ messageCount: 4, lastRun: { messageCount: 4, end: { state: "failed", reason: "error" } } }),
    { messageCount: 4, end: { state: "failed", reason: "error" } });
  // Older versions copy unknown header fields and count the messages they add.
  assert.equal(readRunEndSummary({ messageCount: 6, lastRun: { messageCount: 4, end: { state: "failed" } } }), undefined);
  assert.equal(readRunEndSummary({ messageCount: 6 }), undefined);
});

test("the header keeps no error text, and a chat rebuilt from its events has the same record", async (t) => {
  const penguinHome = await home(t);
  const session = await createSession({ penguinHome, workspace: penguinHome, model: "test" });
  await appendSessionEvent(session, user(session.id));
  await appendSessionEvent(session, { type: "meta", ...runEndFields({ state: "failed", reason: "error", error: "Something long" }) });
  const { header } = await readSessionHeader(session.filePath);
  assert.deepEqual(header.lastRun, { messageCount: 1, end: { state: "failed", reason: "error" } });
  // An interrupted write leaves the event without its index entry.
  const [first, ...rest] = (await readFile(session.filePath, "utf8")).trimEnd().split("\n");
  await rm(`${session.filePath}.index`, { force: true });
  await writeFile(session.filePath, [first, ...rest, JSON.stringify({ type: "user", role: "user", content: "More", timestamp: "2030-01-01T00:00:00.000Z",
    ...runStartFields(session.id) })].join("\n") + "\n");
  assert.deepEqual(await listedRunEnd(penguinHome, session.id), { state: "interrupted" });
});
