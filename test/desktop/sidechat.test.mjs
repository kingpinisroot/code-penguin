import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ProviderHttpError } from "../../src/llm/errors.ts";
import { ConfigError } from "../../src/llm/provider.ts";
import { createSession, deleteSession, appendSessionEvent, loadSession } from "../../src/sessions/index.ts";
import {
  buildSidechatSnapshot, runSidechatResponse, SIDECHAT_LIMITS, SIDECHAT_SYSTEM_PROMPT, sidechatContext, sidechatError,
  SidechatManager, SidechatStore,
} from "../../src/desktop/sidechat.ts";
import { handleSidechatRoute } from "../../src/desktop/sidechat-api.ts";
import { Readable } from "node:stream";

const at = "2026-12-13T00:00:00.000Z";
const session = (events, title = "Fix the login page") => ({ id: "s1", title, events });
const user = (content, extra = {}) => ({ type: "user", role: "user", content, timestamp: at, ...extra });
const agent = (content, tool_calls) => ({ type: "assistant", role: "assistant", content, timestamp: at, ...(tool_calls ? { tool_calls } : {}) });
const tool = (id, content) => ({ type: "tool", role: "tool", tool_call_id: id, content, timestamp: at });

async function home(t) {
  const dir = await mkdtemp(join(tmpdir(), "penguin-sidechat-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("the snapshot covers the conversation up to the requested event, redacted and without reasoning", () => {
  const events = [
    user("Fix the login page. My key is sk-abcdefghijklmnop.", { attachments: [{ kind: "file", name: "spec.md", path: "/w/spec.md" }] }),
    { ...agent("I will run the tests.", [{ id: "c1", name: "bash", args: { command: "npm test -- --token=supersecret123" } }]), reasoning: "PRIVATE-REASONING" },
    tool("c1", JSON.stringify({ stdout: "ok", exitCode: 0 })),
    { type: "meta", chatSettings: { goal: "Ship the login fix" }, timestamp: at },
    agent("Tests pass."),
    { ...user("reverted question"), reverted: "undo" },
    user("Now deploy it."),
  ];
  const full = buildSidechatSnapshot({ session: session(events), projectName: "Shop", mainRunActive: true });
  assert.equal(full.info.throughEventIndex, 6);
  assert.equal(full.info.eventCount, 7);
  assert.equal(full.info.mainRunActive, true);
  assert.match(full.text, /^Conversation: Fix the login page\nProject: Shop\nGoal: Ship the login fix\nMain run: in progress/);
  assert.match(full.text, /User: Fix the login page/);
  assert.match(full.text, /\[Attached: spec\.md\]/);
  assert.match(full.text, /\[Called bash: npm test -- --token=\[redacted\]\]/);
  assert.match(full.text, /\[Result of bash: \{"stdout":"ok","exitCode":0\}\]/);
  assert.match(full.text, /User: Now deploy it\./);
  for (const hidden of [/sk-abcdefghijklmnop/, /supersecret123/, /PRIVATE-REASONING/, /reverted question/, /\/w\/spec\.md/]) {
    assert.doesNotMatch(full.text, hidden);
  }
  assert.equal(full.info.messages, 5);

  // A fixed point excludes everything after it, including the goal set later.
  const early = buildSidechatSnapshot({ session: session(events), mainRunActive: false, throughEventIndex: 1 });
  assert.equal(early.info.throughEventIndex, 1);
  assert.equal(early.info.messages, 2);
  assert.doesNotMatch(early.text, /Tests pass|deploy|Goal:/);
  assert.match(early.text, /Main run: not running/);

  const empty = buildSidechatSnapshot({ session: session([]), mainRunActive: false });
  assert.deepEqual([empty.info.throughEventIndex, empty.info.firstEventIndex, empty.info.messages], [-1, null, 0]);
  for (const point of [7, -2, 1.5]) {
    assert.throws(() => buildSidechatSnapshot({ session: session(events), mainRunActive: false, throughEventIndex: point }),
      (error) => error.code === "invalid_snapshot_point" && error.status === 400);
  }
});

test("large conversations keep the newest messages and the original request within the byte limit", () => {
  const events = [user("ORIGINAL TASK " + "x".repeat(10_000))];
  for (let index = 0; index < 120; index++) events.push(agent(`step ${index} ` + "y".repeat(2_000)));
  const limits = { ...SIDECHAT_LIMITS, snapshotBytes: 32 * 1024 };
  const { text, info } = buildSidechatSnapshot({ session: session(events), mainRunActive: false, limits });
  assert.ok(Buffer.byteLength(text) <= limits.snapshotBytes, `${Buffer.byteLength(text)} bytes`);
  assert.equal(info.bytes, Buffer.byteLength(text));
  assert.equal(info.truncated, true);
  assert.equal(info.messages + info.omittedMessages, 121);
  assert.ok(info.omittedMessages > 100);
  assert.equal(info.firstEventIndex, 121 - info.messages);
  assert.match(text, /step 119 /);
  assert.doesNotMatch(text, /step 0 /);
  assert.match(text, /\[Original request, shortened\]\nUser: ORIGINAL TASK/);
  assert.match(text, new RegExp(`\\[${info.omittedMessages} earlier messages omitted`));
  // Single long messages are clipped in the middle.
  const long = buildSidechatSnapshot({ session: session([user("a".repeat(9_000) + "END")]), mainRunActive: false });
  assert.match(long.text, /characters omitted/);
  assert.match(long.text, /END/);
});

test("the store keeps a bounded, separate record per conversation and is removed with it", async (t) => {
  const penguinHome = await home(t);
  const limits = { ...SIDECHAT_LIMITS, historyMessages: 4, historyBytes: 4096, records: 2 };
  const store = new SidechatStore(penguinHome, limits);
  const chat = await createSession({ workspace: penguinHome, penguinHome, title: "Main" });
  const before = await readFile(chat.filePath, "utf8");
  const opened = await store.open(chat.id);
  assert.equal(opened.created, true);
  assert.match(opened.record.id, /^sc_[0-9a-f]{24}$/);
  assert.equal((await store.open(chat.id)).created, false);
  const message = (role, content, runId = "scr_1") => ({ id: `${role}-${content.length}`, role, content, at, runId });
  for (let index = 0; index < 3; index++) {
    await store.append(chat.id, [message("user", `q${index}`), message("assistant", `a${index}`)], { responses: 1, promptTokens: 10, completionTokens: 2 });
  }
  let saved = await store.read(chat.id);
  assert.deepEqual(saved.messages.map(({ content }) => content), ["q1", "a1", "q2", "a2"]);
  assert.equal(saved.droppedMessages, 2);
  assert.deepEqual(saved.usage, { responses: 3, failed: 0, cancelled: 0, promptTokens: 30, completionTokens: 6 });
  await store.append(chat.id, [message("user", "big"), message("assistant", "z".repeat(3_000))], {});
  saved = await store.read(chat.id);
  assert.ok(Buffer.byteLength(JSON.stringify(saved)) <= limits.historyBytes);
  // Owner-only file in its own folder; the transcript is untouched.
  const file = join(penguinHome, "sidechats", `${chat.id}.json`);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await readFile(chat.filePath, "utf8"), before);
  assert.equal((await loadSession({ id: chat.id, penguinHome })).events.length, 0);

  // Retention across conversations.
  for (const id of ["other-1", "other-2"]) { await store.open(id); await new Promise((resolve) => setTimeout(resolve, 15)); }
  const names = (await readdir(join(penguinHome, "sidechats"))).filter((name) => name.endsWith(".json")).sort();
  assert.equal(names.length, 2);
  assert.ok(names.includes("other-2.json"));

  // Deleting the conversation deletes its sidechat.
  await store.open(chat.id);
  await deleteSession({ id: chat.id, penguinHome });
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.equal(await store.read(chat.id), null);
  assert.equal(await store.clear("missing"), false);
  await assert.rejects(store.read("../escape"), /Invalid session ID/);

  // A corrupt record reads as empty and is replaced by the next write.
  await mkdir(join(penguinHome, "sidechats"), { recursive: true });
  await writeFile(join(penguinHome, "sidechats", "broken.json"), "{not json");
  assert.equal(await store.read("broken"), null);
  assert.equal((await store.append("broken", [message("user", "hi")], {})).messages.length, 1);
});

test("the manager enforces per-conversation and global limits and stops responses", async () => {
  const manager = new SidechatManager({ activeRuns: 2, activeRunsPerConversation: 1, stopWaitMs: 200 });
  const a = manager.begin("a");
  assert.match(a.runId, /^scr_[0-9a-f]{24}$/);
  assert.throws(() => manager.begin("a"), (error) => error.code === "sidechat_busy" && error.status === 409);
  const b = manager.begin("b");
  assert.throws(() => manager.begin("c"), (error) => error.code === "sidechat_limit" && error.status === 429);
  assert.deepEqual(manager.active("a"), { runId: a.runId, startedAt: a.startedAt });
  assert.equal(manager.stop("a", "scr_000000000000000000000000"), false);
  assert.equal(manager.stop("a", a.runId), true);
  assert.equal(a.signal.aborted, true);
  assert.equal(a.reason(), "user");
  a.end();
  a.end();
  assert.equal(manager.active("a"), null);

  // Deletion stops the conversation's responses, waits for them and blocks new ones until released.
  setTimeout(() => b.end(), 20);
  const release = await manager.closeSessions(["b"]);
  assert.equal(b.reason(), "conversation_deleted");
  assert.equal(manager.active("b"), null);
  assert.throws(() => manager.begin("b"), (error) => error.code === "conversation_closing");
  manager.begin("c").end();
  release();
  manager.begin("b").end();

  const c = manager.begin("c");
  await manager.shutdown();
  assert.equal(c.reason(), "shutdown");
  assert.throws(() => manager.begin("d"), (error) => error.code === "conversation_closing");
});

test("responses are text only, use earlier answered exchanges and report failures without fallback", async () => {
  const requests = [];
  const provider = (answer) => ({ id: "fake", async chat(request) {
    requests.push(request);
    if (answer instanceof Error) throw answer;
    request.onDelta?.("Partial ");
    request.onDelta?.("answer");
    return { content: answer, toolCalls: [{ id: "x", name: "bash", args: { command: "rm -rf /" } }], model: "fake-1", usage: { promptTokens: 7, completionTokens: 3 } };
  } });
  const history = [
    { id: "1", role: "user", content: "first?", at, runId: "r1" },
    { id: "2", role: "assistant", content: "first answer", at, runId: "r1", status: "completed" },
    { id: "3", role: "user", content: "failed?", at, runId: "r2" },
    { id: "4", role: "assistant", content: "", at, runId: "r2", status: "failed" },
  ];
  const texts = [];
  const outcome = await runSidechatResponse({ provider: provider("Partial answer with api_key=abcdef12345"), model: "m", snapshot: "SNAPSHOT",
    history, text: "what next?", signal: new AbortController().signal, onText: (text) => texts.push(text) });
  assert.deepEqual(outcome, { status: "completed", content: "Partial answer with api_key=[redacted]", truncated: false,
    usage: { promptTokens: 7, completionTokens: 3 }, responseModel: "fake-1" });
  assert.deepEqual(texts, ["Partial ", "Partial answer"]);
  const request = requests[0];
  assert.equal(request.tools, undefined);
  assert.equal(request.model, "m");
  assert.deepEqual(request.messages.map(({ role, content }) => [role, content]), [
    ["system", SIDECHAT_SYSTEM_PROMPT], ["user", "SNAPSHOT"], ["user", "first?"], ["assistant", "first answer"], ["user", "what next?"],
  ]);
  assert.ok(request.messages.every((message) => !message.attachments && !message.toolCalls));
  assert.match(SIDECHAT_SYSTEM_PROMPT, /no tools/);

  const failed = await runSidechatResponse({ provider: provider(new ProviderHttpError(400, "bad request sk-abcdefghijklmnop")), model: "m",
    snapshot: "S", history: [], text: "q", signal: new AbortController().signal, onText() {} });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "provider_error");
  assert.doesNotMatch(failed.error.message, /sk-abcdefghijklmnop/);
  assert.equal(sidechatError(new ConfigError("missing key")).code, "provider_unavailable");
  const empty = await runSidechatResponse({ provider: provider("  "), model: "m", snapshot: "S", history: [], text: "q",
    signal: new AbortController().signal, onText() {} });
  assert.equal(empty.error.code, "empty_response");

  // Stopping keeps the partial answer.
  const abort = new AbortController();
  const stopped = await runSidechatResponse({ model: "m", snapshot: "S", history: [], text: "q", signal: abort.signal, onText() {},
    provider: { id: "slow", chat: (request) => new Promise((_resolve, reject) => {
      request.onDelta("Half");
      request.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      abort.abort();
    }) } });
  assert.deepEqual([stopped.status, stopped.content], ["cancelled", "Half"]);

  const many = Array.from({ length: 30 }, (_, index) => [
    { id: `u${index}`, role: "user", content: `q${index}`, at, runId: `r${index}` },
    { id: `a${index}`, role: "assistant", content: `a${index}`, at, runId: `r${index}`, status: "completed" },
  ]).flat();
  const context = sidechatContext(many);
  assert.equal(context.length, SIDECHAT_LIMITS.contextHistoryMessages);
  assert.equal(context.at(-1).content, "a29");
});

test("sidechat_status emits request and retry only and ignores tool_args progress", async (t) => {
  const penguinHome = await home(t);
  const store = new SidechatStore(penguinHome);
  const manager = new SidechatManager();
  const chat = await createSession({ workspace: penguinHome, penguinHome, title: "Sidechat status" });
  let output = "";
  const request = Readable.from([]);
  request.method = "POST";
  const response = {
    destroyed: false, writableEnded: false,
    on() {},
    writeHead() {},
    write(chunk) { output += chunk; },
    end() {},
  };
  await handleSidechatRoute(request, response, new URL(`http://127.0.0.1/api/sessions/${chat.id}/sidechat/messages`), {
    store, manager,
    sessionById: async () => chat,
    body: async () => ({ text: "Hello?" }),
    json() {},
    projectName: () => "Shop",
    mainRunActive: async () => false,
    describeModel: async () => ({ provider: "p", providerLabel: "P", model: "m", displayName: "M" }),
    resolveModel: async () => ({
      model: "m",
      provider: {
        id: "p",
        async chat(req) {
          req.onStatus?.({ phase: "request", attempt: 1, maxAttempts: 2 });
          req.onStatus?.({ phase: "tool_args", attempt: 1, maxAttempts: 2, toolName: "writeFile", bytes: 1024 });
          req.onStatus?.({ phase: "retry", attempt: 1, maxAttempts: 2, delayMs: 10 });
          return { content: "Ok", toolCalls: [] };
        },
      },
    }),
  });
  const events = output.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events.filter(({ type }) => type === "sidechat_status").map(({ data }) => data.phase), ["request", "retry"]);
});
