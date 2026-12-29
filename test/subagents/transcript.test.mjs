// Helper-agent transcripts: capture (src/subagents/manager.ts), bounds and
// redaction (src/subagents/transcript.ts), storage, and the loop wiring
// (agent_finished.hasTranscript, safe agent_event payloads).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SubagentManager } from "../../src/subagents/manager.ts";
import {
  SUBAGENT_TRANSCRIPT_LIMITS, SubagentTranscriptStore, sanitizeTranscript, transcriptEntries, transcriptFileName,
} from "../../src/subagents/transcript.ts";
import { runAgentLoop } from "../../src/core/loop.ts";
import { deleteSession, createSession } from "../../src/sessions/index.ts";

const SECRET = "sk-transcriptSECRET0001";

async function tempdir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-transcript-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function scripted(steps) {
  let call = 0;
  return { id: "fake", async chat() {
    const step = steps[Math.min(call++, steps.length - 1)];
    return { content: step.content ?? "", toolCalls: step.toolCalls ?? [], finishReason: "stop", reasoning: step.reasoning };
  } };
}

function record(overrides = {}) {
  return {
    id: "call-1", name: "explore", status: "completed", task: "Map it", taskTruncated: false,
    summary: "Done", summaryTruncated: false, error: null, turns: 2, toolsUsed: ["readFile"], durationMs: 10,
    startedAt: "2026-12-15T10:00:00.000Z", finishedAt: "2026-12-15T10:00:00.010Z", truncated: false,
    entries: [{ kind: "task", text: "Map it" }], ...overrides,
  };
}

test("transcript entries pair tool calls with displays and never keep raw file contents or secrets", () => {
  const messages = [
    { message: { role: "user", content: "the task" } },
    { message: { role: "assistant", content: `Writing with ${SECRET}`, toolCalls: [
      { id: "w1", name: "writeFile", args: { path: "out.txt", content: "PRIVATE FILE BODY" } },
      { id: "e1", name: "editFile", args: { path: "a.ts", oldString: "OLD BODY", newString: "NEW BODY" } },
      { id: "b1", name: "bash", args: { command: `echo token=${SECRET}` } },
    ] }, reasoning: `thinking about Bearer ${SECRET}` },
    { message: { role: "tool", toolCallId: "w1", content: JSON.stringify({ path: "out.txt", bytes: 17 }) } },
    { message: { role: "tool", toolCallId: "b1", content: JSON.stringify({ stdout: "x".repeat(10_000), stderr: "", exitCode: 0 }) } },
    { message: { role: "user", content: "guidance" } },
    { message: { role: "assistant", content: "Final answer" } },
  ];
  const { entries, truncated } = transcriptEntries(`task with ${SECRET}`, messages);
  assert.equal(truncated, false);
  assert.deepEqual(entries.map(({ kind }) => kind), ["task", "assistant", "tool", "tool", "tool", "user", "assistant"]);
  const serialized = JSON.stringify(entries);
  assert.doesNotMatch(serialized, /transcriptSECRET|PRIVATE FILE BODY|OLD BODY|NEW BODY/);
  const [write, edit, bash] = entries.filter(({ kind }) => kind === "tool");
  assert.equal(write.display.status, "completed");
  assert.equal(write.display.summary.length > 0, true);
  // The edit never returned: shown as stopped.
  assert.equal(edit.display.status, "stopped");
  assert.equal(bash.display.stdout.text.length, SUBAGENT_TRANSCRIPT_LIMITS.output);
  assert.equal(bash.display.stdout.truncated, true);
  assert.match(entries[1].reasoning, /\[redacted\]/);
});

test("transcripts keep the task and the most recent entries within the entry and byte limits", () => {
  const many = Array.from({ length: 150 }, (_, index) => ({ message: { role: "assistant", content: `step ${index}` } }));
  const { entries, truncated } = transcriptEntries("task", [{ message: { role: "user", content: "task" } }, ...many]);
  assert.equal(truncated, true);
  assert.equal(entries.length, SUBAGENT_TRANSCRIPT_LIMITS.entries);
  assert.equal(entries[0].kind, "task");
  assert.equal(entries.at(-1).text, "step 149");

  const big = Array.from({ length: 99 }, () => ({ kind: "assistant", text: "y".repeat(SUBAGENT_TRANSCRIPT_LIMITS.text) }));
  const fitted = sanitizeTranscript(record({ entries: [{ kind: "task", text: "t" }, ...big] }));
  assert.equal(fitted.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= SUBAGENT_TRANSCRIPT_LIMITS.bytes);
  assert.equal(fitted.entries[0].kind, "task");

  const clipped = transcriptEntries("t".repeat(SUBAGENT_TRANSCRIPT_LIMITS.text + 5), []);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.entries[0].truncated, true);
});

test("the manager captures the helper's conversation, including after a provider failure", async (t) => {
  const ws = await tempdir(t);
  await fs.writeFile(path.join(ws, "note.txt"), "hello\n");
  const provider = scripted([
    { content: "Reading", reasoning: "Plan: read the note", toolCalls: [{ id: "r1", name: "readFile", args: { path: "note.txt" } }] },
    { content: "The note says hello" },
  ]);
  const result = await new SubagentManager().spawn({ name: "reader", description: "Reads." }, "Read note.txt",
    { provider, workspace: ws, permissionMode: "bypass", maxTurns: 4 });
  assert.equal(result.success, true);
  assert.deepEqual(result.transcript.entries.map(({ kind }) => kind), ["task", "assistant", "tool", "assistant"]);
  assert.equal(result.transcript.entries[0].text, "Read note.txt");
  assert.equal(result.transcript.entries[1].reasoning, "Plan: read the note");
  assert.equal(result.transcript.entries[2].display.summary, "Read note.txt");

  let calls = 0;
  const failing = { id: "fail", async chat() {
    if (calls++ === 0) return { content: "Trying", toolCalls: [{ id: "r1", name: "readFile", args: { path: "note.txt" } }], finishReason: "stop" };
    throw new Error("provider down");
  } };
  const failed = await new SubagentManager().spawn({ name: "reader", description: "Reads." }, "Read note.txt",
    { provider: failing, workspace: ws, permissionMode: "bypass", maxTurns: 4 });
  assert.equal(failed.success, false);
  assert.deepEqual(failed.transcript.entries.map(({ kind }) => kind), ["task", "assistant", "tool"]);
});

test("saves at the same time respect the limit of a conversation, across stores", async (t) => {
  const home = await tempdir(t);
  const directory = path.join(home, "subagent-transcripts", "session-1");
  const limit = SUBAGENT_TRANSCRIPT_LIMITS.perConversation;
  await fs.mkdir(directory, { recursive: true });
  await Promise.all(Array.from({ length: limit - 2 }, (_, index) => fs.writeFile(path.join(directory, `${index}.json`), "{}")));
  const stores = [new SubagentTranscriptStore(home), new SubagentTranscriptStore(home)];
  const saved = await Promise.all(["a", "b", "c", "d"].map((id, index) => stores[index % 2].save("session-1", record({ id }))));
  assert.deepEqual(saved, [true, true, false, false]);
  assert.equal((await fs.readdir(directory)).length, limit);
  // A full conversation can still replace a record, and holds up no other one.
  assert.deepEqual(await Promise.all([stores[0].save("session-1", record({ id: "a" })), stores[1].save("session-2", record())]), [true, true]);
});

test("the store writes private atomic files, revalidates on read and refuses symlinks", async (t) => {
  const home = await tempdir(t);
  const store = new SubagentTranscriptStore(home);
  assert.equal(await store.save("session-1", record({ entries: [{ kind: "task", text: "Map it" },
    { kind: "assistant", text: "ok" }] })), true);
  const directory = path.join(home, "subagent-transcripts", "session-1");
  const file = path.join(directory, transcriptFileName("call-1"));
  assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.deepEqual((await fs.readdir(directory)).filter((name) => name.endsWith(".tmp")), []);
  const read = await store.read("session-1", "call-1");
  assert.equal(read.summary, "Done");
  assert.equal(read.entries.length, 2);
  assert.equal(store.presence("session-1")("call-1"), true);
  assert.equal(store.presence("session-1")("call-2"), false);
  assert.equal(await store.read("session-1", "call-2"), undefined);
  assert.equal(await store.read("other-session", "call-1"), undefined);
  await assert.rejects(store.read("../escape", "call-1"));
  assert.equal(await store.save("../escape", record()), false);

  // A tampered file is redacted and bounded again on read; a moved one is refused.
  const stored = JSON.parse(await fs.readFile(file, "utf8"));
  stored.entries.push({ kind: "assistant", text: `leaked ${SECRET}` },
    { kind: "tool", toolCallId: "x", name: "bash", display: { version: 1, kind: "command", title: "Bash", status: "completed",
      category: "command", summary: "Ran", command: `curl -H "Authorization: Bearer ${SECRET}"`, raw: "ignored" } });
  await fs.writeFile(file, JSON.stringify(stored));
  const revalidated = await store.read("session-1", "call-1");
  assert.doesNotMatch(JSON.stringify(revalidated), /transcriptSECRET|ignored/);
  stored.sessionId = "session-2";
  await fs.writeFile(file, JSON.stringify(stored));
  assert.equal(await store.read("session-1", "call-1"), undefined);

  // Symlinked transcript folders and files are refused.
  const outside = path.join(home, "outside");
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(home, "subagent-transcripts", "session-3"));
  assert.equal(await store.save("session-3", record()), false);
  assert.deepEqual(await fs.readdir(outside), []);
  await fs.writeFile(path.join(outside, "real.json"), JSON.stringify({ version: 1, sessionId: "session-1", ...record({ id: "call-9" }) }));
  await fs.symlink(path.join(outside, "real.json"), path.join(directory, transcriptFileName("call-9")));
  assert.equal(await store.read("session-1", "call-9"), undefined);
  assert.equal(await store.save("session-1", record({ id: "call-9" })), false);
});

test("deleting a conversation removes its helper transcripts", async (t) => {
  const home = await tempdir(t);
  const session = await createSession({ workspace: home, penguinHome: home, model: "test" });
  const store = new SubagentTranscriptStore(home);
  assert.equal(await store.save(session.id, record()), true);
  await deleteSession({ id: session.id, penguinHome: home });
  await assert.rejects(fs.stat(path.join(home, "subagent-transcripts", session.id)), { code: "ENOENT" });
});

test("the loop saves the transcript, reports hasTranscript and forwards only safe nested tool events", async (t) => {
  const ws = await tempdir(t);
  const events = [];
  const saved = [];
  const parent = scripted([
    { toolCalls: [{ id: "task-1", name: "task", args: { agent: "explore", prompt: `Write the file ${SECRET}` } }] },
    { content: "Parent done." },
  ]);
  const helperProvider = scripted([
    { content: "Writing", toolCalls: [{ id: "w1", name: "writeFile", args: { path: "out.txt", content: "RAW CONTENT" } }] },
    { content: "Wrote out.txt" },
  ]);
  const manager = new SubagentManager();
  const result = await runAgentLoop({
    prompt: "delegate", workspace: ws, provider: parent, permissionMode: "bypass", approveTool: async () => true, maxTurns: 3,
    subagentManager: { spawn: (def, task, options) => manager.spawn(def, task, { ...options, provider: helperProvider }) },
    subagents: [{ name: "explore", description: "Writes." }],
    trackAgents: true,
    ui: { async onEvent(event) { events.push(event); } },
    onSubagentTranscript: async (transcript) => { saved.push(transcript); return true; },
  });
  assert.equal(result.stopReason, "complete");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, "task-1");
  assert.equal(saved[0].status, "completed");
  assert.deepEqual(saved[0].entries.map(({ kind }) => kind), ["task", "assistant", "tool", "assistant"]);
  assert.doesNotMatch(JSON.stringify(saved), /transcriptSECRET|RAW CONTENT/);
  const finished = events.find(({ type }) => type === "agent_finished");
  assert.equal(finished.data.hasTranscript, true);
  const nested = events.filter(({ type, data }) => type === "agent_event" && data.event.type.startsWith("tool_"));
  assert.deepEqual(nested.map(({ data }) => data.event.type), ["tool_start", "tool_end"]);
  for (const { data } of nested) {
    assert.equal(data.id, "task-1");
    assert.equal(data.event.data.id, "w1");
    assert.equal(data.event.data.name, "writeFile");
    assert.equal(data.event.data.display.title, "writeFile");
    assert.equal(data.event.data.args, undefined);
    assert.equal(data.event.data.result, undefined);
  }
  assert.doesNotMatch(JSON.stringify(nested), /RAW CONTENT/);

  // Without a store (or when saving fails) the flag is false.
  const second = [];
  await runAgentLoop({
    prompt: "delegate", workspace: ws, provider: scripted([
      { toolCalls: [{ id: "task-2", name: "task", args: { agent: "explore", prompt: "x" } }] }, { content: "done" }]),
    permissionMode: "bypass", approveTool: async () => true, maxTurns: 3,
    subagentManager: { spawn: (def, task, options) => manager.spawn(def, task, { ...options, provider: scripted([{ content: "ok" }]) }) },
    subagents: [{ name: "explore", description: "Writes." }], trackAgents: true,
    ui: { async onEvent(event) { second.push(event); } },
    onSubagentTranscript: async () => { throw new Error("disk full"); },
  });
  assert.equal(second.find(({ type }) => type === "agent_finished").data.hasTranscript, false);
});
