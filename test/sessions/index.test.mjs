// PENGUIN: JSONL session store tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createSession,
  createSessionBranch,
  appendSessionEvent,
  loadSession,
  listSessions,
  exportSessionMarkdown,
  updateSessionAttachments,
  summarizeTokenUsage,
  boundedToolCalls,
  redactSecretsInString,
  redactPayload,
  redactPayloadDetailed,
  REDACTED_PAYLOAD_LIMITS,
  PAYLOAD_TRUNCATED_MARKER,
  PAYLOAD_OMITTED_KEY,
  redactStreamingReasoning,
  StreamingRedactor,
  messagesFromEvents,
  writeSessionEvents,
} from "../../src/sessions/index.ts";

const tmpDirs = [];
function tmpDir(prefix = "penguin-session-test-") {
  const d = path.join(os.tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  tmpDirs.push(d);
  return d;
}

test.after(async () => {
  for (const d of tmpDirs) {
    await fs.rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeSession(penguinHome, workspace) {
  return createSession({ workspace, model: "mock", penguinHome, title: "Test Session" });
}

test("createSession writes meta line and returns session shape", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const session = await makeSession(home, workspace);
  assert.equal(typeof session.id, "string");
  assert.equal(session.id.length > 0, true);
  assert.equal(session.workspace, workspace);
  assert.equal(session.model, "mock");
  assert.equal(session.title, "Test Session");
  assert.equal(session.createdAt, session.updatedAt);
  assert.deepEqual(session.messages, []);
  assert.equal(session.events.length, 1);
  assert.equal(session.events[0].type, "meta");
  const file = path.join(home, "sessions", `${session.id}.jsonl`);
  assert.equal(await fs.access(file).then(() => true, () => false), true);
});

test("appendSessionEvent appends event and loadSession reconstructs messages", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const session = await makeSession(home, workspace);

  await appendSessionEvent(session, { type: "user", role: "user", content: "hello" });
  await appendSessionEvent(session, {
    type: "assistant",
    role: "assistant",
    content: "hi there",
    tool_calls: [{ name: "bash", args: { cmd: "echo hi" } }],
  });
  await appendSessionEvent(session, {
    type: "tool",
    role: "tool",
    content: "hi",
    tool_call_id: "tc-1",
  });

  assert.equal(session.events.length, 4);
  assert.equal(session.usage.messageCount, 3);
  assert.equal(session.usage.toolCallCount, 1);
  assert.notEqual(session.updatedAt, session.createdAt);

  const loaded = await loadSession({ id: session.id, penguinHome: home });
  assert.equal(loaded.messages.length, 3);
  assert.equal(loaded.messages[0].role, "user");
  assert.equal(loaded.messages[0].content, "hello");
  assert.equal(loaded.messages[1].role, "assistant");
  assert.deepEqual(loaded.messages[1].tool_calls, [{ name: "bash", args: { cmd: "echo hi" } }]);
  assert.equal(loaded.messages[2].role, "tool");
  assert.equal(loaded.messages[2].tool_call_id, "tc-1");
});

test("conversation attachments persist in session metadata and remain editable", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const attachments = [{ id: "source-1", name: "shared", path: tmpDir(), kind: "folder" }];
  const session = await createSession({ workspace, model: "mock", penguinHome: home, attachments });
  assert.deepEqual((await loadSession({ id: session.id, penguinHome: home })).attachments, attachments);
  assert.equal((await listSessions({ penguinHome: home }))[0].attachmentCount, 1);

  await updateSessionAttachments(session, []);
  const updated = await loadSession({ id: session.id, penguinHome: home });
  assert.deepEqual(updated.attachments, []);
  assert.equal((await listSessions({ penguinHome: home }))[0].attachmentCount, 0);
});

test("project chats are filterable and keep conversation attachments separate", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const source = { id: "chat-only", name: "note", path: tmpDir(), kind: "file" };
  const first = await createSession({ workspace, model: "mock", penguinHome: home, projectId: "project-one", attachments: [source] });
  const second = await createSession({ workspace, model: "mock", penguinHome: home, projectId: "project-two" });

  assert.equal((await loadSession({ id: first.id, penguinHome: home })).projectId, "project-one");
  assert.deepEqual((await loadSession({ id: first.id, penguinHome: home })).attachments, [source]);
  assert.deepEqual((await loadSession({ id: second.id, penguinHome: home })).attachments, []);
  assert.deepEqual((await listSessions({ penguinHome: home, projectId: "project-one" })).map(({ id }) => id), [first.id]);
  assert.deepEqual((await listSessions({ penguinHome: home, projectId: "project-two" })).map(({ id }) => id), [second.id]);
});

test("session branches copy only a selected prefix and preserve parent metadata", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const source = await createSession({ workspace, model: "mock", penguinHome: home, projectId: "project-one", title: "Parent" });
  await appendSessionEvent(source, { type: "user", role: "user", content: "First prompt" });
  await appendSessionEvent(source, { type: "assistant", role: "assistant", content: "First answer" });
  await appendSessionEvent(source, { type: "user", role: "user", content: "Original second prompt" });
  await appendSessionEvent(source, { type: "assistant", role: "assistant", content: "Original second answer" });

  const branch = await createSessionBranch({ source, eventCount: 2, branchType: "edit", branchFromEventIndex: 2, penguinHome: home });
  await appendSessionEvent(branch, { type: "user", role: "user", content: "Edited second prompt" });
  const saved = await loadSession({ id: branch.id, penguinHome: home });
  assert.deepEqual(saved.messages.map(({ content }) => content), ["First prompt", "First answer", "Edited second prompt"]);
  assert.equal(saved.parentSessionId, source.id);
  assert.equal(saved.branchType, "edit");
  assert.equal(saved.branchFromEventIndex, 2);
  assert.deepEqual((await listSessions({ penguinHome: home })).find(({ id }) => id === branch.id).parentSessionId, source.id);
  assert.deepEqual((await loadSession({ id: source.id, penguinHome: home })).messages.map(({ content }) => content), [
    "First prompt", "First answer", "Original second prompt", "Original second answer",
  ]);
  await assert.rejects(createSessionBranch({ source, eventCount: 99, branchType: "fork", branchFromEventIndex: 2, penguinHome: home }), /Invalid session branch position/);
});

test("token usage keeps historical provenance unknown and reports unavailable separately", () => {
  assert.deepEqual(summarizeTokenUsage([
    { type: "meta", timestamp: "2026-01-01", runUsage: { promptTokens: 7, completionTokens: 2 } },
    { type: "meta", timestamp: "2026-01-02", runUsageDetails: {
      reported: { promptTokens: 11 }, estimated: { completionTokens: 3 },
    } },
  ]), {
    reported: { promptTokens: 11 }, estimated: { completionTokens: 3 }, legacy: { promptTokens: 7, completionTokens: 2 }, availability: "available",
  });
  assert.deepEqual(summarizeTokenUsage([{ type: "user", timestamp: "2026-01-01", content: "hi" }]), {
    reported: {}, estimated: {}, legacy: {}, availability: "unavailable",
  });
});

test("listSessions returns metas sorted by updatedAt", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const s1 = await createSession({ workspace, model: "m1", penguinHome: home, title: "first" });
  const s2 = await createSession({ workspace, model: "m2", penguinHome: home, title: "second" });
  const timestamp = new Date(Date.parse(s2.createdAt) + 1_000).toISOString();
  await appendSessionEvent(s2, { type: "user", role: "user", content: "later", timestamp });

  const metas = await listSessions({ penguinHome: home });
  assert.equal(metas.length, 2);
  assert.equal(metas[0].id, s2.id); // most recently updated first
  assert.equal(metas[0].title, "second");
  assert.equal(metas[0].messageCount, 1);
  assert.ok(metas[0].updatedAt > metas[0].createdAt);
  assert.equal(metas[1].id, s1.id);
  assert.equal(metas[1].messageCount, 0);

  const wsMetas = await listSessions({ penguinHome: home, workspace });
  assert.equal(wsMetas.length, 2);
});

test("exportSessionMarkdown contains session details and redacted content", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const session = await makeSession(home, workspace);
  await appendSessionEvent(session, {
    type: "user",
    role: "user",
    content: "my key is sk-1234567890abcdef",
  });

  const md = exportSessionMarkdown(session);
  assert.ok(md.includes(session.id));
  assert.ok(md.includes(workspace));
  assert.ok(md.includes("mock"));
  assert.ok(md.includes("[redacted]"));
  assert.ok(!md.includes("sk-1234567890abcdef"));
});

test("session storage redacts bearer tokens and secret-bearing tool arguments", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const session = await makeSession(home, workspace);
  const secret = "SUPERSECRET_ABC1234567890";
  await appendSessionEvent(session, {
    type: "assistant",
    role: "assistant",
    content: `Authorization: Bearer ${secret}\ntoken=another-secret-value`,
    tool_calls: [
      {
        name: "bash",
        args: {
          command: `curl -H 'Authorization: Bearer ${secret}' https://example.test`,
          nested: { password: "nested-password-value" },
        },
      },
    ],
  });

  const file = path.join(home, "sessions", `${session.id}.jsonl`);
  const raw = await fs.readFile(file, "utf8");
  assert.ok(!raw.includes(secret));
  assert.ok(!raw.includes("another-secret-value"));
  assert.ok(!raw.includes("nested-password-value"));
  assert.ok(raw.includes("[redacted]"));
  const mode = (await fs.stat(file)).mode & 0o777;
  assert.equal(mode, 0o600);

  const loaded = await loadSession({ id: session.id, penguinHome: home });
  const md = exportSessionMarkdown(loaded);
  assert.ok(!md.includes(secret));
  assert.ok(md.includes("[redacted]"));
});

test("loadSession resumes prior provider-compatible messages", async () => {
  const home = tmpDir();
  const workspace = tmpDir();
  const session = await makeSession(home, workspace);
  await appendSessionEvent(session, {
    type: "user",
    role: "user",
    content: "remember this",
  });
  await appendSessionEvent(session, {
    type: "assistant",
    role: "assistant",
    content: "I remember",
  });

  const resumed = await loadSession({ id: session.id, penguinHome: home });
  const msgs = resumed.messages;
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, "user");
  assert.equal(msgs[1].role, "assistant");
});

test("session file path is safe filename (no slashes)", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  assert.ok(!session.id.includes("/"));
  assert.ok(!session.id.includes(path.sep));
});

test("loadSession rejects ids that could escape the sessions directory", async () => {
  const home = tmpDir();
  await assert.rejects(
    loadSession({ id: "../../outside", penguinHome: home }),
    /Invalid session id/,
  );
  await assert.rejects(
    loadSession({ id: "..", penguinHome: home }),
    /Invalid session id/,
  );
});

test("committed event positions match disk across handles and optional reasoning respects the event limit", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  const secondHandle = await loadSession({ id: session.id, penguinHome: home });
  const first = await appendSessionEvent(session, { type: "user", role: "user", content: "Hello" });
  const second = await appendSessionEvent(secondHandle, {
    type: "assistant", role: "assistant", content: "x".repeat(60 * 1024), reasoning: "\n".repeat(8000),
  });
  const saved = await loadSession({ id: session.id, penguinHome: home });
  assert.equal(first.eventIndex, 0);
  assert.equal(second.eventIndex, 1);
  // Reasoning is bounded but never dropped silently: the transcript carries a marker.
  assert.match(second.event.reasoning, /reasoning truncated to fit the session event limit/);
  assert.ok(Buffer.byteLength(JSON.stringify(second.event)) <= 64 * 1024);
  assert.deepEqual(saved.events[second.eventIndex], second.event);
});

const EVENT_LIMIT = 64 * 1024;
const TOOL_ARGS_MARKER = "\n…[tool arguments truncated to fit the session event limit]";

test("an oversized writeFile call is bounded without dropping reasoning or mutating the live call", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  const payload = "x".repeat(100 * 1024);
  const call = { id: "call-big", name: "writeFile", args: { path: "src/big.txt", content: payload } };
  const reasoning = "Plan the file. ".repeat(1300);
  const { event: saved } = await appendSessionEvent(session, {
    type: "assistant", role: "assistant", content: "Writing the file.", reasoning, tool_calls: [call],
  });
  assert.ok(Buffer.byteLength(JSON.stringify(saved)) <= EVENT_LIMIT);
  assert.equal(saved.reasoning, reasoning);
  assert.equal(saved.content, "Writing the file.");
  assert.equal(saved.tool_calls[0].id, "call-big");
  assert.equal(saved.tool_calls[0].name, "writeFile");
  assert.equal(saved.tool_calls[0].args.path, "src/big.txt");
  assert.ok(saved.tool_calls[0].args.content.endsWith(TOOL_ARGS_MARKER));
  assert.deepEqual(Object.keys(saved.tool_calls[0].args), ["path", "content"]);
  // The caller's call keeps the full payload.
  assert.equal(call.args.content, payload);
  const loaded = await loadSession({ id: session.id, penguinHome: home });
  assert.deepEqual(loaded.events.at(-1), saved);
});

test("without reasoning an oversized call keeps as many argument bytes as fit", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  const { event: saved } = await appendSessionEvent(session, {
    type: "assistant", role: "assistant", content: "",
    tool_calls: [{ id: "call-1", name: "writeFile", args: { path: "a.txt", content: "y".repeat(90 * 1024) } }],
  });
  const size = Buffer.byteLength(JSON.stringify(saved));
  assert.ok(size <= EVENT_LIMIT);
  assert.ok(size > EVENT_LIMIT - 1024, `expected the call to use the free room, got ${size} bytes`);
  assert.equal(saved.tool_calls[0].args.path, "a.txt");
});

test("large nested tool arguments collapse to a visible placeholder and keep identifying fields", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  const { event: saved } = await appendSessionEvent(session, {
    type: "assistant", role: "assistant", content: "",
    tool_calls: [{ id: "call-n", name: "mcp__store__put", args: { path: "data.json", values: Array(40000).fill(7) } }],
  });
  assert.ok(Buffer.byteLength(JSON.stringify(saved)) <= EVENT_LIMIT);
  assert.equal(saved.tool_calls[0].args.path, "data.json");
  assert.equal(saved.tool_calls[0].args.values, "[tool arguments truncated to fit the session event limit]");
});

test("boundedToolCalls reduces arguments that cannot fit to a path and a marker as a last resort", () => {
  const args = { path: "dir/file.txt", ...Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`k${index}`, index])) };
  const calls = [{ id: "c1", name: "editFile", args }];
  const bounded = boundedToolCalls(calls, (candidate) => JSON.stringify(candidate).length <= 300);
  assert.deepEqual(bounded, [{ id: "c1", name: "editFile", args: { path: "dir/file.txt", _truncated: TOOL_ARGS_MARKER.trim() } }]);
  assert.equal(Object.keys(args).length, 201);
  // Calls that already fit are returned untouched.
  assert.equal(boundedToolCalls(calls, () => true), calls);
});

test("completed oversized answers and tool outputs are truncated with visible markers", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  const answer = await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "a".repeat(80 * 1024) });
  assert.ok(Buffer.byteLength(JSON.stringify(answer.event)) <= EVENT_LIMIT);
  assert.match(answer.event.content, /response truncated to fit the session event limit\]$/);
  const output = await appendSessionEvent(session, {
    type: "tool", role: "tool", tool_call_id: "call-1", name: "bash", content: "o".repeat(80 * 1024),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(output.event)) <= EVENT_LIMIT);
  assert.match(output.event.content, /tool output truncated to fit the session event limit\]$/);
  const external = await appendSessionEvent(session, {
    type: "tool", role: "tool", name: "Codex", content: "o".repeat(80 * 1024), runtimeInterrupted: false,
  });
  assert.match(external.event.content, /tool output truncated to fit the session event limit\]$/);
  const loaded = await loadSession({ id: session.id, penguinHome: home });
  assert.equal(loaded.events.length, 3);
});

test("oversized user and metadata events are still rejected", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  await assert.rejects(appendSessionEvent(session, { type: "user", role: "user", content: "u".repeat(70 * 1024) }), /exceeds 65536 bytes/);
  await assert.rejects(appendSessionEvent(session, { type: "meta", note: "m".repeat(70 * 1024) }), /exceeds 65536 bytes/);
});

/** Apply streamed updates: `text` replaces what is shown, `delta` trims optional tail and appends. */
function shown(updates) {
  return updates.reduce((text, update) => {
    if (update === null) return text;
    if (typeof update.text === "string") return update.text;
    const base = update.trim ? text.slice(0, Math.max(0, text.length - update.trim)) : text;
    return base + update.delta;
  }, "");
}

/** The desktop's streaming redaction: known secrets plus pattern redaction, withholding a partial secret at the end. */
function streamingRedact(secrets) {
  return (text) => {
    let redacted = secrets.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text);
    let withheld = 0;
    for (const secret of secrets) {
      for (let length = Math.min(redacted.length, secret.length - 1); length > withheld; length--) {
        if (redacted.endsWith(secret.slice(0, length))) { withheld = length; break; }
      }
    }
    redacted = redacted.slice(0, redacted.length - withheld);
    return redactStreamingReasoning(redacted);
  };
}

test("StreamingRedactor redacts long streams in linear work and starts with a text update", () => {
  let work = 0;
  const redact = streamingRedact(["SECRET-VALUE-0123456789"]);
  const redactor = new StreamingRedactor({ redact: (text) => { work += text.length; return redact(text); } });
  const chunks = [];
  for (let index = 0; index < 20000; index++) chunks.push(`word${index % 97} `.padEnd(50, "."));
  const updates = chunks.map((chunk) => redactor.push(chunk));
  const full = chunks.join("");
  assert.equal(typeof updates[0].text, "string");
  assert.ok(updates.slice(1).every((update) => update === null || typeof update.delta === "string"));
  assert.equal(shown(updates), redact(full));
  assert.ok(work < full.length * 100, `redaction work ${work} is not linear in ${full.length}`);
});

test("StreamingRedactor never shows a secret split across chunks or window cuts", () => {
  const secret = "SECRET-VALUE-0123456789";
  const redact = streamingRedact([secret]);
  const text = `${"filler text ".repeat(60)}key ${secret} and Bearer abcdefghijklmnop then ${"more words ".repeat(60)}`;
  for (const size of [1, 3, 7, 50, 333]) {
    const redactor = new StreamingRedactor({ redact });
    const updates = [];
    for (let index = 0; index < text.length; index += size) {
      updates.push(redactor.push(text.slice(index, index + size)));
      const visible = shown(updates);
      assert.ok(!visible.includes("SECRET-VALUE"), `chunk size ${size} leaked the secret`);
      assert.ok(!/abcdefgh/.test(visible), `chunk size ${size} leaked the bearer token`);
    }
    assert.equal(shown(updates), redact(text));
  }
});

test("StreamingRedactor waits for visible text, replaces retroactively and handles snapshots", () => {
  const redactor = new StreamingRedactor({ redact: streamingRedact(["SECRET-VALUE"]) });
  assert.equal(redactor.push(""), null);
  assert.equal(redactor.push("SECRET"), null);
  assert.deepEqual(redactor.push("-VALUE is hidden"), { text: "[redacted] is hidden" });
  const retro = new StreamingRedactor({ redact: redactStreamingReasoning });
  assert.deepEqual(retro.push("Use Bearer ab"), { text: "Use Bearer [redacted]" });
  // A short value turns out not to be a credential once the word ends.
  assert.deepEqual(retro.push("c next"), { text: "Use Bearer abc next" });
  const snapshots = new StreamingRedactor({ redact: redactStreamingReasoning });
  assert.deepEqual(snapshots.pushSnapshot("First"), { text: "First" });
  assert.equal(snapshots.pushSnapshot("First"), null);
  assert.deepEqual(snapshots.pushSnapshot("First step"), { delta: " step" });
  assert.deepEqual(snapshots.pushSnapshot("Other"), { text: "Other" });
  snapshots.reset();
  assert.deepEqual(snapshots.push("Fresh"), { text: "Fresh" });
});

test("StreamingRedactor keeps an unbroken credential hidden without unbounded re-redaction", () => {
  let work = 0;
  const redactor = new StreamingRedactor({ redact: (text) => { work += text.length; return redactStreamingReasoning(text); } });
  const text = `Header Bearer ${"A".repeat(200_000)} after`;
  const updates = [];
  for (let index = 0; index < text.length; index += 100) updates.push(redactor.push(text.slice(index, index + 100)));
  assert.equal(shown(updates), "Header Bearer [redacted] after");
  assert.ok(work < text.length * 100, `redaction work ${work} is not linear in ${text.length}`);
});

test("StreamingRedactor handles punctuation-delimited tokens, tail-trim patches, long sk- tails, bounded spaces and surrogates", async () => {
  // 1. Punctuation-delimited long runs stay linear in work.
  let punctWork = 0;
  const punct = new StreamingRedactor({ redact: (text) => { punctWork += text.length; return redactStreamingReasoning(text); } });
  const punctText = Array.from({ length: 40 }, (_, i) => i % 2 === 0 ? `sk-${"a".repeat(1900)}!` : `token=${"b".repeat(1900)};`).join("");
  const punctUpdates = [];
  for (let i = 0; i < punctText.length; i += 1904) punctUpdates.push(punct.push(punctText.slice(i, i + 1904)));
  assert.equal(shown(punctUpdates), redactStreamingReasoning(punctText));
  assert.ok(punctWork < punctText.length * 100, `punctuation redaction work ${punctWork} exceeded linear bound`);

  // 2. Repeated benign "token=x " after a committed prefix emits bounded tail patches, not full resends.
  const redactor = new StreamingRedactor({ redact: redactStreamingReasoning });
  const prefix = `${"word ".repeat(12_000)}`;
  const updates = [redactor.push(prefix)];
  for (let i = 0; i < 100; i++) {
    for (const part of ["token", "=", "x", " "]) updates.push(redactor.push(part));
  }
  const full = prefix + "token=x ".repeat(100);
  assert.equal(shown(updates), redactStreamingReasoning(full));
  assert.ok(updates.slice(1).every((u) => u === null || u.text === undefined), "expected no full-text resends after prefix commit");
  const wireBytes = updates.slice(1).reduce((sum, u) => sum + (u ? JSON.stringify(u).length : 0), 0);
  assert.ok(wireBytes < 20_000, `expected bounded tail patches, got ${wireBytes} bytes`);

  // 3. Long unbroken sk- suppression resumes immediately at non-token punctuation.
  const skRedactor = new StreamingRedactor({ redact: redactStreamingReasoning });
  const skText = `prefix sk-${"Z".repeat(3000)}).important_json_without_spaces\nend`;
  const skUpdates = [];
  for (let i = 0; i < skText.length; i += 97) skUpdates.push(skRedactor.push(skText.slice(i, i + 97)));
  assert.equal(shown(skUpdates), "prefix [redacted]).important_json_without_spaces\nend");

  // 4. Bounded whitespace keeps short multi-space assignments redacted without cross-window ambiguity.
  const shortSpace = new StreamingRedactor({ redact: redactStreamingReasoning });
  const shortSpaceText = `${"a ".repeat(200)}password${" ".repeat(20)}=SUPERSECRET999 done`;
  const shortUpdates = [];
  for (let i = 0; i < shortSpaceText.length; i += 17) {
    shortUpdates.push(shortSpace.push(shortSpaceText.slice(i, i + 17)));
    assert.ok(!shown(shortUpdates).includes("SUPERSECRET"));
  }
  assert.equal(shown(shortUpdates), `${"a ".repeat(200)}password${" ".repeat(20)}=[redacted] done`);
  const wideSpace = new StreamingRedactor({ redact: redactStreamingReasoning });
  const wideSpaceText = `password${" ".repeat(260)}=SUPERSECRET999 `;
  for (let i = 0; i < wideSpaceText.length; i += 250) wideSpace.push(wideSpaceText.slice(i, i + 250));
  assert.ok(wideSpace.text().length > 0);

  // 5. UTF-16 surrogate pairs straddling slide cuts never produce lone surrogates.
  const emoji = new StreamingRedactor({ redact: redactStreamingReasoning });
  const emojiText = "😀".repeat(600);
  const emojiUpdates = [];
  for (let i = 0; i < emojiText.length; i += 3) emojiUpdates.push(emoji.push(emojiText.slice(i, i + 3)));
  const emojiShown = shown(emojiUpdates);
  assert.equal(emojiShown, emojiText);
  assert.ok(!/[\uD800-\uDFFF]/.test(emojiShown.replace(/\p{Emoji_Presentation}|\p{Extended_Pictographic}|[\u{1F000}-\u{1FFFF}]/gu, "")));
});

test("boundedToolCalls preserves short fields, scales to 250+ parallel calls, handles toJSON=>undefined, __proto__, and redacts before slicing", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());

  // 1,200 short fields + 1 oversized string should keep all short fields intact.
  const manyFields = {
    path: "dir/file.txt",
    ...Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`k${i}`, `v${i}`])),
    payload: "x".repeat(70_000),
  };
  const { event: savedMany } = await appendSessionEvent(session, {
    type: "assistant", role: "assistant", content: "", tool_calls: [{ id: "m1", name: "editFile", args: manyFields }],
  });
  assert.ok(Buffer.byteLength(JSON.stringify(savedMany)) <= EVENT_LIMIT);
  assert.equal(savedMany.tool_calls[0].args.k0, "v0");
  assert.equal(savedMany.tool_calls[0].args.k1199, "v1199");
  assert.ok(savedMany.tool_calls[0].args.payload.endsWith(TOOL_ARGS_MARKER));

  // 250 parallel tool calls with 240-char path values still fit inside MAX_EVENT_BYTES.
  const parallel = Array.from({ length: 250 }, (_, i) => ({
    id: `c${i}`, name: "readFile", args: { path: `${"d/".repeat(115)}f${i}.ts` },
  }));
  const { event: savedParallel } = await appendSessionEvent(session, {
    type: "assistant", role: "assistant", content: "", tool_calls: parallel,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(savedParallel)) <= EVENT_LIMIT);
  assert.equal(savedParallel.tool_calls.length, 250);

  // toJSON => undefined and __proto__ keys are safe.
  const protoArgs = JSON.parse('{"__proto__":{"polluted":"nope"},"payload":"' + "z".repeat(70_000) + '"}');
  const weirdCalls = [{ id: "w1", name: "custom", args: { ...protoArgs, special: { toJSON: () => undefined } } }];
  const boundedWeird = boundedToolCalls(weirdCalls, (candidate) => Buffer.byteLength(JSON.stringify(candidate)) <= 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(boundedWeird)) <= 4096);
  assert.equal(({}).polluted, undefined);

  // Redaction happens BEFORE truncation across content, reasoning, and tool_calls cut points.
  const cutSecret = "sk-cutsecret1234567890abcdef";
  const secretEvent = await appendSessionEvent(session, {
    type: "assistant", role: "assistant",
    content: `${"a ".repeat(12_500)}${cutSecret} ${"a".repeat(50_000)}`,
    reasoning: `${"b ".repeat(5_000)}${cutSecret} ${"b".repeat(30_000)}`,
    tool_calls: [{ id: "s1", name: "writeFile", args: { path: "s.txt", content: `${"c ".repeat(5_000)}${cutSecret} ${"c".repeat(70_000)}` } }],
  });
  const serialized = JSON.stringify(secretEvent.event);
  assert.ok(Buffer.byteLength(serialized) <= EVENT_LIMIT);
  assert.doesNotMatch(serialized, /sk-cutsecret/);
});

const OMITTED_REASONING = "[reasoning omitted: session size limit]";

test("assistant reasoning is restored into session messages, except the omission marker", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  await appendSessionEvent(session, { type: "user", role: "user", content: "Read it" });
  await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "", reasoning: "Check the file first.",
    tool_calls: [{ id: "c1", name: "readFile", args: { path: "a" } }] });
  await appendSessionEvent(session, { type: "tool", role: "tool", content: "a", tool_call_id: "c1" });
  await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "Done", reasoning: OMITTED_REASONING });
  await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "Also", reasoning: "" });
  const loaded = await loadSession({ id: session.id, penguinHome: home });
  const assistants = loaded.messages.filter(({ role }) => role === "assistant");
  assert.equal(assistants[0].reasoning, "Check the file first.");
  assert.ok(!Object.hasOwn(assistants[1], "reasoning"));
  assert.ok(!Object.hasOwn(assistants[2], "reasoning"));
  assert.ok(messagesFromEvents([{ type: "user", role: "user", content: "x", reasoning: "not for users" }]).every((m) => !m.reasoning));
});

/** Distinct, secret-free filler so redaction never rewrites it. */
const filler = (seed, bytes) => {
  const unit = `Step ${seed}: consider the plan. `;
  return unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
};

/** Use up every history segment with one small event each, so the per-file limits are final. */
async function fillHistory(session) {
  const folder = session.filePath.replace(/\.jsonl$/, ".history");
  await fs.mkdir(folder);
  const line = JSON.stringify({ type: "system", role: "system", content: "archived", timestamp: "2026-01-01T00:00:00.000Z" }) + "\n";
  const segments = Array.from({ length: 16 }, (_, index) => ({
    file: `${String(index + 1).padStart(6, "0")}-00000000000${index.toString(16)}.jsonl`, events: 1, bytes: Buffer.byteLength(line) }));
  for (const { file } of segments) await fs.writeFile(path.join(folder, file), line);
  const header = JSON.parse((await fs.readFile(session.filePath, "utf8")).split("\n")[0]);
  await fs.writeFile(session.filePath, JSON.stringify({ ...header, history: { segments } }) + "\n");
}

test("over the session size limit with no history left, older reasoning is pruned first and the active turn keeps its reasoning", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  await fillHistory(session);
  // About 24.5 MiB of older reasoning in one batch write.
  await writeSessionEvents(session, () => Array.from({ length: 420 }, (_, index) => ({
    type: "assistant", role: "assistant", content: `answer ${index}`, reasoning: filler(index, 60 * 1024), timestamp: new Date().toISOString(),
  })));
  const active = filler("active", 60 * 1024);
  const saved = await writeSessionEvents(session, () => Array.from({ length: 12 }, (_, index) => ({
    type: "assistant", role: "assistant", content: `current ${index}`, reasoning: `${active}${index}`, timestamp: new Date().toISOString(),
  })));
  assert.ok(saved.every(({ event }, index) => event.reasoning === `${active}${index}`));
  const loaded = await loadSession({ id: session.id, penguinHome: home });
  const reasoning = loaded.events.filter(({ type }) => type === "assistant").map(({ reasoning: text }) => text);
  const pruned = reasoning.filter((text) => text === OMITTED_REASONING).length;
  assert.ok(pruned > 0 && pruned < 420, `pruned ${pruned}`);
  // Oldest first: the pruned events are exactly the leading ones.
  assert.ok(reasoning.slice(0, pruned).every((text) => text === OMITTED_REASONING));
  assert.ok(reasoning.slice(pruned).every((text) => text !== OMITTED_REASONING));
  assert.equal(reasoning.at(-1), `${active}11`);
  assert.deepEqual(loaded.events.slice(-12).map(({ reasoning: text }) => text), saved.map(({ event }) => event.reasoning));
  assert.equal(session.events.filter(({ reasoning: text }) => text === OMITTED_REASONING).length, pruned);
  const { size } = await fs.stat(session.filePath);
  assert.ok(size <= 25 * 1024 * 1024);
});

test("with no history left, the new events' reasoning is pruned only when older events cannot free enough room", async () => {
  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  await fillHistory(session);
  // Older answers without reasoning fill the session almost to the limit.
  await writeSessionEvents(session, () => Array.from({ length: 405 }, (_, index) => ({
    type: "assistant", role: "assistant", content: filler(index, 63 * 1024), timestamp: new Date().toISOString(),
  })));
  const saved = await writeSessionEvents(session, () => [
    { type: "assistant", role: "assistant", content: "now", reasoning: filler("new", 60 * 1024), timestamp: new Date().toISOString() },
  ]);
  assert.equal(saved[0].event.reasoning, OMITTED_REASONING);
  await assert.rejects(writeSessionEvents(session, () => Array.from({ length: 5 }, (_, index) => ({
    type: "assistant", role: "assistant", content: filler(index, 63 * 1024), timestamp: new Date().toISOString(),
  }))), /exceeds 26214400 bytes/);
});

test("redactSecretsInString redacts JSON-quoted keys cleanly and short reasoning is skipped during size pruning", async () => {
  const jsonInput = JSON.stringify({ api_key: "my-secret-key-12345", password: "pw-secret-value-1", ok: true });
  const redacted = redactSecretsInString(jsonInput);
  assert.doesNotMatch(redacted, /my-secret-key-12345|pw-secret-value-1/);
  assert.deepEqual(JSON.parse(redacted), { api_key: "[redacted]", password: "[redacted]", ok: true });

  const home = tmpDir();
  const session = await makeSession(home, tmpDir());
  await fillHistory(session);
  // Leading event has tiny reasoning shorter than OMITTED_REASONING; second event has big reasoning.
  await writeSessionEvents(session, () => [
    { type: "assistant", role: "assistant", content: "tiny", reasoning: "ok", timestamp: new Date().toISOString() },
    ...Array.from({ length: 420 }, (_, index) => ({
      type: "assistant", role: "assistant", content: `answer ${index}`, reasoning: filler(index, 60 * 1024), timestamp: new Date().toISOString(),
    })),
  ]);
  await writeSessionEvents(session, () => Array.from({ length: 12 }, (_, index) => ({
    type: "assistant", role: "assistant", content: `current ${index}`, reasoning: filler(`active-${index}`, 60 * 1024), timestamp: new Date().toISOString(),
  })));
  const loaded = await loadSession({ id: session.id, penguinHome: home });
  const assistants = loaded.events.filter(({ type }) => type === "assistant");
  assert.equal(assistants[0].reasoning, "ok", "tiny reasoning shorter than marker is preserved instead of growing the line");
  assert.equal(assistants[1].reasoning, OMITTED_REASONING, "larger older reasoning is pruned first");
});

test("redactPayload drops secret-looking keys, environment and header values and known run secrets", () => {
  const result = redactPayload({
    path: "a.txt",
    content: "ok",
    apiKey: "raw-secret",
    Authorization: "Bearer raw-token",
    password: "pw",
    env: { HOME: "/home/me", API_TOKEN: "t" },
    headers: { "X-Test": "1", Cookie: "c=1" },
    cookies: { session: "cookie-value" },
    secrets: ["literal"],
    nested: { token: "tok", note: "keep", command: "uses run-secret-token now" },
    note: "prefix run-secret-token suffix and sk-1234567890abcdef",
    list: [{ apiKey: "z", safe: "yes" }],
  }, ["run-secret-token"]);

  assert.deepEqual(result, {
    path: "a.txt",
    content: "ok",
    apiKey: "[redacted]",
    Authorization: "[redacted]",
    password: "[redacted]",
    env: { HOME: "[redacted]", API_TOKEN: "[redacted]" },
    headers: { "X-Test": "[redacted]", Cookie: "[redacted]" },
    cookies: { session: "[redacted]" },
    secrets: ["[redacted]"],
    nested: { token: "[redacted]", note: "keep", command: "uses [redacted] now" },
    note: "prefix [redacted] suffix and [redacted]",
    list: [{ apiKey: "[redacted]", safe: "yes" }],
  });
  assert.deepEqual(redactPayload({
    headers: [{ name: "Authorization", value: "Bearer hidden" }],
    pairs: [{ key: "X-Test", value: "secret" }],
  }, []), {
    headers: [{ name: "Authorization", value: "[redacted]" }],
    pairs: [{ key: "X-Test", value: "secret" }],
  });
  const headerMap = redactPayload({ headers: [{ name: "Authorization", value: "Bearer hidden" }, "raw"] }, []);
  assert.deepEqual(headerMap, { headers: [{ name: "Authorization", value: "[redacted]" }, "[redacted]"] });
  assert.doesNotMatch(JSON.stringify(result), /raw-secret|raw-token|cookie-value|run-secret-token|sk-1234567890abcdef/);
});

test("redactPayload bounds strings, entries, depth and total size", () => {
  const long = "x".repeat(REDACTED_PAYLOAD_LIMITS.stringChars + 50);
  const longResult = redactPayloadDetailed({ long });
  const truncated = longResult.value.long;
  assert.equal(longResult.truncated, true);
  assert.ok(truncated.endsWith(PAYLOAD_TRUNCATED_MARKER));
  assert.equal(truncated.length, REDACTED_PAYLOAD_LIMITS.stringChars + PAYLOAD_TRUNCATED_MARKER.length);

  const omitted = 25 + 1;
  const many = Object.fromEntries(Array.from({ length: REDACTED_PAYLOAD_LIMITS.entries + 25 }, (_, index) => [`k${index}`, index]));
  const boundedObject = redactPayload(many);
  assert.equal(Object.keys(boundedObject).length, REDACTED_PAYLOAD_LIMITS.entries);
  assert.equal(boundedObject[PAYLOAD_OMITTED_KEY], `[${omitted} more keys omitted]`);
  const manyResult = redactPayloadDetailed(Array.from({ length: REDACTED_PAYLOAD_LIMITS.entries + 25 }, (_, index) => index));
  assert.equal(manyResult.truncated, true);
  assert.equal(manyResult.value.length, REDACTED_PAYLOAD_LIMITS.entries);
  assert.equal(manyResult.value.at(-1), `[${omitted} more entries omitted]`);
  assert.equal(redactPayload(Array.from({ length: REDACTED_PAYLOAD_LIMITS.entries + 25 }, (_, index) => index)).length,
    REDACTED_PAYLOAD_LIMITS.entries);

  let deep = { leaf: "kept" };
  for (let index = 0; index < REDACTED_PAYLOAD_LIMITS.depth + 2; index++) deep = { child: deep };
  const out = redactPayload(deep);
  assert.ok(JSON.stringify(out).includes("[nested value omitted]"));

  const huge = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`field${index}`, "y".repeat(2000)]));
  const bounded = redactPayload(huge);
  assert.equal(bounded.truncated, true);
  assert.equal(typeof bounded.preview, "string");
  assert.ok(bounded.preview.length <= REDACTED_PAYLOAD_LIMITS.stringChars);
  assert.ok(bounded.preview.endsWith(PAYLOAD_TRUNCATED_MARKER));
});

test("redactPayload removes secret-looking keys whatever their value type while keeping token counts and prose", () => {
  const out = redactPayload({
    apiKey: 987654321,
    dbPassword: 42,
    token: { value: "hidden-token-value" },
    password: ["hidden-password-value"],
    maxTokens: 4096,
    input_tokens: 1234,
    note: "Password: Use a strong one",
  });
  const text = JSON.stringify(out);
  assert.doesNotMatch(text, /987654321|hidden-token-value|hidden-password-value/);
  assert.equal(out.apiKey, "[redacted]");
  assert.equal(out.dbPassword, "[redacted]");
  assert.equal(out.token, "[redacted]");
  assert.equal(out.password, "[redacted]");
  assert.equal(out.maxTokens, 4096);
  assert.equal(out.input_tokens, 1234);
  assert.equal(out.note, "Password: Use a strong one");
});

test("redactPayload redacts specific secret key spellings, value maps and name/value pairs", () => {
  const out = redactPayload({
    "x-api-key": "x-api-key-secret",
    dbPassword: "db-password-secret",
    private_key: "private-key-secret",
    cookie: "cookie-secret-value",
    envVars: { API_TOKEN: "env-token-value", PATH: "/usr/bin" },
    request_headers: { Authorization: "Bearer header-secret", "X-Trace": "trace-value" },
    config: { name: "Authorization", value: "Basic dXNlcjpwYXNz" },
    other: { name: "X-Test", value: "plain" },
  });
  assert.deepEqual(out, {
    "x-api-key": "[redacted]",
    dbPassword: "[redacted]",
    private_key: "[redacted]",
    cookie: "[redacted]",
    envVars: { API_TOKEN: "[redacted]", PATH: "[redacted]" },
    request_headers: { Authorization: "[redacted]", "X-Trace": "[redacted]" },
    config: { name: "Authorization", value: "[redacted]" },
    other: { name: "X-Test", value: "plain" },
  });
});

test("redactSecretsInString and redactPayload scrub credential patterns in command strings", () => {
  const command = [
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "Authorization: Basic dXNlcjpwYXNz",
    "https://user:pass@host/api",
    "--password x",
    "ghp_1234567890abcdefghijklmnopqrstuvwxyz",
  ].join(" ");
  const redacted = redactSecretsInString(command);
  assert.doesNotMatch(redacted, /wJalrXUtnFEMI|dXNlcjpwYXNz|user:pass|--password x|ghp_1234567890/);
  assert.match(redacted, /AWS_SECRET_ACCESS_KEY=\[redacted\]/);
  assert.match(redacted, /Authorization: Basic \[redacted\]/);
  assert.match(redacted, /https:\/\/user:\[redacted\]@host\/api/);
  assert.match(redacted, /--password \[redacted\]/);
  assert.equal(redactPayload({ command }).command, redacted);
  assert.equal(redactSecretsInString("Password: Use a strong one"), "Password: Use a strong one");
  assert.equal(redactPayload({ note: "Password: Use a strong one" }).note, "Password: Use a strong one");
});

test("a worktree record survives a reload, shows in listings, moves the chat and never passes to a fork", async () => {
  const { setSessionWorktree, sessionWorktree } = await import("../../src/sessions/index.ts");
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-worktree-session-"));
  try {
    const session = await createSession({ workspace: "/repo", model: "m", penguinHome: home, projectId: "p1" });
    const worktree = { path: "/data/wt/p1/x", branch: `penguin/${session.id}`, base: "main", projectWorkspace: "/repo", createdAt: "2026-12-22T00:00:00.000Z" };
    await setSessionWorktree(session, worktree);
    const loaded = await loadSession({ id: session.id, penguinHome: home });
    assert.deepEqual([loaded.workspace, loaded.worktree], ["/data/wt/p1/x", worktree]);
    const listed = await listSessions({ penguinHome: home, workspace: "/repo" });
    assert.deepEqual(listed.map(({ id, worktree: item }) => [id, item?.branch]), [[session.id, worktree.branch]], "the project folder still lists it");
    const fork = await createSessionBranch({ source: loaded, eventCount: 0, branchType: "fork", penguinHome: home });
    assert.deepEqual([fork.workspace, fork.worktree], ["/repo", undefined]);
    await setSessionWorktree(loaded, undefined);
    const back = await loadSession({ id: session.id, penguinHome: home });
    assert.deepEqual([back.workspace, back.worktree], ["/repo", undefined]);
    for (const bad of [null, { path: "rel", branch: "b", base: "m", projectWorkspace: "/r", createdAt: "t" }, { path: "/a" }]) {
      assert.equal(sessionWorktree(bad), undefined);
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("provider tokens in prose and incomplete reasoning are redacted, names with the same prefix are not", () => {
  for (const [prefix, length] of [["xai-", 80], ["gsk_", 52], ["hf_", 34]]) {
    const sample = prefix + "aB3".repeat(30).slice(0, length);
    assert.equal(redactSecretsInString("before " + sample + " after"), "before [redacted] after");
    assert.equal(redactStreamingReasoning("before " + sample.slice(0, 24)), "before [redacted]");
  }
  for (const name of ["hf_hub_download", "hf_hub_download_with_cache_helper", "hf_model_cache_directory_index.ts", "hf_transformers", "HF_HOME",
    "gsk_function_name_with_many_characters", "gsk_helper", "xai-client-configuration-options"]) {
    assert.equal(redactSecretsInString("use " + name + " here"), "use " + name + " here");
    assert.equal(redactStreamingReasoning("use " + name), "use " + name);
  }
});
