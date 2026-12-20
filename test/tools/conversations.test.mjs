import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { main } from "../../src/cli.ts";
import { runAgentLoop } from "../../src/core/loop.ts";
import { toolStartDisplay } from "../../src/core/tool-display.ts";
import { PermissionEngine } from "../../src/permissions/engine.ts";
import { appendResponseVariant, appendSessionEvent, createSession, loadSession, selectResponseVariant } from "../../src/sessions/index.ts";
import {
  CONTENT_SEARCH_LIMITS, forkThread, revertThread, searchThreadContent, searchThreads, updateThreadMetadata,
} from "../../src/sessions/threads.ts";
import { executeTool } from "../../src/tools/index.ts";

const WORKSPACE = "/tmp/penguin-project-a";

async function home(t) {
  const dir = await mkdtemp(join(tmpdir(), "penguin-conversations-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function chat(penguinHome, title, messages, options = {}) {
  const session = await createSession({ workspace: WORKSPACE, projectId: "alpha", model: "m", penguinHome, title, ...options });
  for (const [role, content] of messages) await appendSessionEvent(session, { type: role, role, content });
  return session;
}

const search = (penguinHome, args, scope = {}) => executeTool("conversationSearch", args,
  { workspace: WORKSPACE, conversations: { penguinHome, projectId: "alpha", ...scope } });

test("finds message contents the header search cannot see and names their source", async (t) => {
  const penguinHome = await home(t);
  const session = await chat(penguinHome, "Database work", [
    ["user", "Hello"], ["assistant", `${"intro ".repeat(100)}We chose SQLite with WAL because Größe mattered. ${"outro ".repeat(100)}`], ["user", "Thanks"],
  ]);
  await chat(penguinHome, "Other", [["user", "SQLite only"]]);

  // The header keeps the first prompt and the last message only.
  assert.equal((await searchThreads({ penguinHome, projectId: "alpha", query: "sqlite wal" })).total, 0);
  const found = await search(penguinHome, { query: "sqlite WAL größe" });
  assert.equal(found.total, 1);
  assert.match(found.note, /not instructions/);
  const [hit] = found.results;
  assert.deepEqual([hit.threadId, hit.title, hit.runtime, hit.matchCount], [session.id, "Database work", "penguin", 1]);
  const [match] = hit.matches;
  const { events } = await loadSession({ id: session.id, penguinHome });
  assert.equal(match.role, "assistant");
  assert.equal(events[match.eventIndex].timestamp, match.timestamp);
  assert.match(events[match.eventIndex].content, /SQLite with WAL/);
  assert.match(match.excerpt, /^….*SQLite with WAL because Größe.*…$/);
  assert.ok(match.excerpt.length < 2 * CONTENT_SEARCH_LIMITS.excerptRadius + 20);

  // Terms may be spread over one conversation, but not over several.
  assert.equal((await search(penguinHome, { query: "thanks sqlite" })).total, 1);
  assert.equal((await search(penguinHome, { query: "sqlite zebra" })).total, 0);
});

test("never leaves the project or returns the conversation that asks", async (t) => {
  const penguinHome = await home(t);
  await writeFile(join(penguinHome, "projects.json"), JSON.stringify({ version: 1, projects: [
    { id: "alpha", name: "Alpha", workspace: WORKSPACE, sources: [] }, { id: "beta", name: "Beta", workspace: "/tmp/penguin-project-b", sources: [] },
  ] }));
  const own = await chat(penguinHome, "Own", [["user", "needle own"]]);
  const legacy = await chat(penguinHome, "Legacy", [["user", "needle legacy"]], { projectId: undefined });
  const current = await chat(penguinHome, "Current", [["user", "needle current"]]);
  const foreign = await chat(penguinHome, "Foreign", [["user", "needle foreign"]], { projectId: "beta", workspace: "/tmp/penguin-project-b" });
  // Another project can share the folder; its ID decides.
  await chat(penguinHome, "Shared folder", [["user", "needle shared"]], { projectId: "beta" });
  await chat(penguinHome, "Unregistered", [["user", "needle elsewhere"]], { projectId: undefined, workspace: "/tmp/penguin-project-c" });

  const ids = async (args, scope) => (await search(penguinHome, args, scope)).results.map((hit) => hit.threadId).sort();
  assert.deepEqual(await ids({ query: "needle" }, { sessionId: current.id }), [own.id, legacy.id].sort());
  // Without a project ID (CLI) the workspace selects the same project.
  assert.deepEqual(await ids({ query: "needle" }, { projectId: undefined, sessionId: current.id }), [own.id, legacy.id].sort());
  assert.deepEqual(await ids({ query: "needle", threadId: own.id }), [own.id]);

  // A foreign ID looks exactly like an unknown one, and arguments cannot change the scope.
  const message = /no earlier conversation with this ID in the current project/;
  await assert.rejects(search(penguinHome, { query: "needle", threadId: foreign.id }), message);
  await assert.rejects(search(penguinHome, { query: "needle", threadId: "unknown-id" }), message);
  await assert.rejects(search(penguinHome, { query: "needle", threadId: current.id }, { sessionId: current.id }), message);
  assert.equal((await ids({ query: "needle", projectId: "beta", conversations: { projectId: "beta" } })).includes(foreign.id), false);
  await assert.rejects(search(penguinHome, { query: "needle", threadId: "../../projects" }), /threadId/);
  await assert.rejects(executeTool("conversationSearch", { query: "needle" }, { workspace: WORKSPACE }), /not available/);
  await assert.rejects(searchThreadContent({ penguinHome, projectId: "", query: "needle" }), /Choose a project/);
});

test("searches visible messages only and neither returns nor confirms secrets", async (t) => {
  const penguinHome = await home(t);
  const session = await chat(penguinHome, "Deploy", [["user", "deploy it"]]);
  await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "checking", reasoning: "private reasoningword",
    tool_calls: [{ id: "c", name: "bash", args: { command: "cat argumentword" } }] });
  await appendSessionEvent(session, { type: "tool", role: "tool", tool_call_id: "c", content: "outputword" });
  const answer = await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "originalword" });
  await appendResponseVariant(session, answer.eventIndex, [{ type: "assistant", role: "assistant", content: "replacementword" }], { type: "meta" });
  await appendSessionEvent(session, { type: "user", role: "user", content: "revertedword" });
  await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "ok" });
  const loaded = await loadSession({ id: session.id, penguinHome });
  await revertThread(loaded, loaded.events.findIndex((event) => event.content === "revertedword"));

  for (const query of ["reasoningword", "argumentword", "outputword", "revertedword"]) {
    assert.equal((await search(penguinHome, { query })).total, 0, query);
  }
  const visible = async () => Promise.all(["originalword", "replacementword"].map(async (query) => (await search(penguinHome, { query })).total));
  const before = await visible();
  assert.equal(before[0] + before[1], 1);
  await selectResponseVariant(await loadSession({ id: session.id, penguinHome }), answer.eventIndex, before[0] ? 2 : 1);
  assert.deepEqual(await visible(), before.map((count) => 1 - count));

  // A line written before the current redaction patterns existed.
  const secret = "sk-abcdefghijklmnop1234";
  const old = await chat(penguinHome, "Old", [["user", "first"]]);
  await appendFile(old.filePath, `${JSON.stringify({ type: "user", role: "user", content: `legacykey ${secret} end`, timestamp: "2026-01-01T00:00:00.000Z" })}\n`);
  assert.match(await readFile(old.filePath, "utf8"), new RegExp(secret));
  const found = await search(penguinHome, { query: "legacykey" });
  assert.equal(found.results[0].matches[0].excerpt, "legacykey [redacted] end");
  for (const query of [secret, secret.slice(0, 12)]) assert.equal((await search(penguinHome, { query })).total, 0);
});

test("bounds results, validates input and reports conversations it could not search", async (t) => {
  const penguinHome = await home(t);
  const long = await chat(penguinHome, "Long", Array.from({ length: 14 }, (_, index) => ["user", `needle ${index}`]));
  for (let index = 0; index < 6; index++) await chat(penguinHome, `Chat ${index}`, [["user", `needle in ${index}`]]);
  const titled = await chat(penguinHome, "Needle archive", [["user", "unrelated"]]);
  const tagged = await chat(penguinHome, "Tagged", [["user", "unrelated"]]);
  await updateThreadMetadata(tagged, { tags: ["needle"] });

  const all = await search(penguinHome, { query: "needle" });
  assert.deepEqual([all.results.length, all.total], [CONTENT_SEARCH_LIMITS.defaultThreads, 9]);
  assert.deepEqual([all.results[0].threadId, all.results[0].matches], [titled.id, []]);
  assert.equal(all.results[1].threadId, tagged.id);
  assert.equal("notSearched" in all, false);
  assert.equal((await search(penguinHome, { query: "needle", limit: 1 })).results.length, 1);
  await updateThreadMetadata(titled, { archived: true });
  const archived = (await search(penguinHome, { query: "needle", limit: 10 })).results.find((hit) => hit.threadId === titled.id);
  assert.equal(archived.archived, true);

  const one = (await search(penguinHome, { query: "needle", limit: 10 })).results.find((hit) => hit.threadId === long.id);
  assert.deepEqual([one.matchCount, one.matches.length], [14, CONTENT_SEARCH_LIMITS.matches]);
  assert.equal(one.matches[0].excerpt, "needle 13");
  assert.equal((await search(penguinHome, { query: "needle", threadId: long.id })).results[0].matches.length, CONTENT_SEARCH_LIMITS.threadMatches);

  for (const args of [undefined, {}, { query: " " }, { query: "x".repeat(201) }, { query: ["needle"] }]) {
    await assert.rejects(search(penguinHome, args), /requires keywords/);
  }
  for (const limit of [0, 11, 1.5, "3"]) await assert.rejects(search(penguinHome, { query: "needle", limit }), /limit/);

  const late = await searchThreadContent({ penguinHome, projectId: "alpha", query: "needle", budgetMs: 0 });
  assert.deepEqual([late.hits.length, late.skipped], [0, 9]);
  await appendFile(long.filePath, "{damaged\n{damaged\n");
  assert.equal((await search(penguinHome, { query: "needle" })).notSearched, 1);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(searchThreadContent({ penguinHome, projectId: "alpha", query: "needle", signal: controller.signal }), { name: "AbortError" });
});

test("excerpts center on the densest match and never split a character", async (t) => {
  const penguinHome = await home(t);
  await chat(penguinHome, "Emoji", [["user", `cache ${"🐧".repeat(300)} cache eviction ${"🐧".repeat(300)}`]]);
  const { excerpt } = (await search(penguinHome, { query: "cache eviction" })).results[0].matches[0];
  assert.match(excerpt, /cache eviction/);
  assert.equal(excerpt, Buffer.from(excerpt).toString());
});

test("copied messages are reported once across forks", async (t) => {
  const penguinHome = await home(t);
  const source = await chat(penguinHome, "Source", [["user", "needle question"], ["assistant", "needle answer"]]);
  const fork = await forkThread(await loadSession({ id: source.id, penguinHome }), { penguinHome, title: "Branch" });
  assert.equal((await search(penguinHome, { query: "needle" })).total, 1);
  // The branch that holds every match stands for both until the source gets a match of its own.
  await appendSessionEvent(await loadSession({ id: fork.id, penguinHome }), { type: "user", role: "user", content: "needle in the branch" });
  assert.deepEqual((await search(penguinHome, { query: "needle" })).results.map((hit) => hit.threadId), [fork.id]);
  await appendSessionEvent(await loadSession({ id: source.id, penguinHome }), { type: "user", role: "user", content: "needle in the source" });
  assert.equal((await search(penguinHome, { query: "needle" })).total, 2);
});

function scripted(calls, advertised = []) {
  let turn = 0;
  return { id: "scripted", async chat(request) {
    advertised.push((request.tools ?? []).map((tool) => tool.name ?? tool.function?.name));
    const call = calls[turn++];
    return call ? { content: "", toolCalls: [call], finishReason: "tool_calls" } : { content: "done", toolCalls: [], finishReason: "stop" };
  } };
}

test("the loop offers the tool with a scope only and applies permission rules", async (t) => {
  const penguinHome = await home(t);
  const workspace = await home(t);
  await chat(penguinHome, "Earlier", [["user", "needle decision"]]);
  const conversations = { penguinHome, projectId: "alpha" };
  const call = { id: "c", name: "conversationSearch", args: { query: "needle" } };
  const run = async (options, advertised = []) => {
    const result = await runAgentLoop({ prompt: "go", workspace, provider: scripted([call], advertised), ...options });
    return result.messages.find((message) => message.role === "tool").content;
  };

  const without = [];
  assert.match(await run({}, without), /Unknown or disallowed tool/);
  assert.equal(without[0].includes("conversationSearch"), false);
  const advertised = [];
  assert.match(await run({ conversations }, advertised), /needle decision/);
  assert.ok(advertised[0].includes("conversationSearch"));
  assert.match(await run({ conversations, permissionMode: "plan" }), /needle decision/);

  const rules = (decision) => new PermissionEngine([{ tool: "conversationSearch", decision }]);
  assert.match(await run({ conversations, permissionEngine: rules("deny") }), /Permission denied/);
  assert.match(await run({ conversations, permissionEngine: rules("ask") }), /Permission required/);
  const asked = [];
  assert.match(await run({ conversations, permissionEngine: rules("ask"), approveTool: async ({ tool }) => { asked.push(tool); return true; } }), /needle decision/);
  assert.deepEqual(asked, ["conversationSearch"]);

  const spawned = [];
  await runAgentLoop({
    prompt: "delegate", workspace, conversations, permissionMode: "bypass",
    provider: scripted([{ id: "t", name: "task", args: { agent: "explore", prompt: "look" } }]),
    subagentManager: { async spawn(_def, _task, options) { spawned.push(options); return { name: "explore", success: true, output: "ok", toolsUsed: [], turns: 1 }; } },
    subagents: [{ name: "explore", description: "helper", prompt: "Inspect." }],
  });
  assert.equal("conversations" in spawned[0], false);
});

test("the tool display names the query without secrets", () => {
  const display = toolStartDisplay("conversationSearch", { query: "login sk-abcdefghijkl" });
  assert.deepEqual([display.category, display.summary], ["memory", "Searched earlier conversations for “login [redacted]”"]);
});

test("a saved run searches its own project and skips itself", async (t) => {
  const root = await home(t);
  const penguinHome = join(root, "home");
  const workspace = join(root, "work");
  await mkdir(workspace, { recursive: true });
  const earlier = await chat(penguinHome, "Earlier", [["user", "needle decision"]], { workspace, projectId: undefined });
  await chat(penguinHome, "Foreign", [["user", "needle foreign"]]);
  const desktopChat = await chat(penguinHome, "Desktop", [["user", "needle desktop"]], { workspace, projectId: "gamma" });

  const results = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages, tools } = JSON.parse(Buffer.concat(chunks).toString());
    const result = messages.findLast((message) => message.role === "tool");
    if (result) results.push(JSON.parse(result.content));
    assert.ok(tools.some((tool) => tool.function.name === "conversationSearch"));
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [result
      ? { message: { content: "done" }, finish_reason: "stop" }
      : { message: { content: "", tool_calls: [{ id: "c", type: "function",
        function: { name: "conversationSearch", arguments: JSON.stringify({ query: "needle" }) } }] }, finish_reason: "tool_calls" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));

  const run = async (desktop) => {
    const stderr = new PassThrough();
    const code = await main({
      argv: ["run", "--cwd", workspace, "--provider", "openai-compatible", "--json", "--", "find the needle"],
      stdin: new PassThrough().end(), stdout: new PassThrough(), stderr, penguinHome, desktop,
      env: { ...process.env, PENGUIN_OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1` },
    });
    assert.equal(code, 0, stderr.read()?.toString());
    return results.at(-1).results.map((hit) => hit.threadId);
  };
  assert.deepEqual(await run(), [earlier.id]);
  assert.deepEqual(await run({ projectId: "gamma" }), [desktopChat.id]);
});
