import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { chatTimeline } from "../../src/desktop/chat.ts";

test("chat timelines, slash commands, streaming, and sidebar actions share session context", { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-chat-"));
  const previous = process.env.PENGUIN_HOME;
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const otherWorkspace = join(root, "other");
  process.env.PENGUIN_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    return rm(root, { force: true, recursive: true });
  });
  await Promise.all([mkdir(home), mkdir(workspace), mkdir(join(otherWorkspace, ".penguin"), { recursive: true })]);
  await writeFile(join(workspace, "note.txt"), "A tool result.");
  await writeFile(join(otherWorkspace, ".penguin/settings.json"), JSON.stringify({
    skills: [{ id: "project-review", name: "Project review", description: "Use a project skill.", instructions: "Review project changes." }],
  }));

  const requests = [];
  let alternate = 0;
  let hold = false;
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(input);
    if (!input.stream) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "Saved hand-off." } }] }));
      return;
    }
    const last = input.messages.at(-1);
    const text = alternate ? `Alternative ${alternate}.` : "Stable answer.";
    const model = alternate ? `fixture-variant-${alternate}` : "fixture-reported";
    const tool = last.role === "user" && last.content === "Inspect the note.";
    const deltas = tool
      ? [
          { reasoning_content: "The note is relevant." },
          { tool_calls: [{ index: 0, id: "call-note", function: { name: "readFile", arguments: '{"path":"note.txt"}' } }] },
        ]
      : [{ reasoning_content: "I found context. token=ex" }, { reasoning_content: "ample-private-token" },
        { content: text.slice(0, 7) }, { content: text.slice(7) }];
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const delta of deltas) response.write(`data: ${JSON.stringify({ model, choices: [{ delta }] })}\n\n`);
    if (!hold) response.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\n`);
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); }));
  await writeFile(join(home, "penguin.json"), JSON.stringify({
    version: 1, model: { provider: "openai-compatible", name: "fixture",
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1` },
  }));
  const projects = [
    { id: "one", workspace, name: "First project", sources: [] },
    { id: "two", workspace: otherWorkspace, name: "Second project", sources: [] },
  ];
  const opened = [];
  const { url, server } = await startDesktop({
    cwd: workspace, trustProject: true,
    preferences: { get: () => ({ projects, activeProjectId: "one" }), keyStorage: () => false },
    openWorkspaceFolder: async (folder) => { opened.push(folder); },
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", data) => fetch(origin + path, { method, headers, body: JSON.stringify(data) });
  const run = async (input) => {
    const response = await send("/api/run", "POST", input);
    assert.equal(response.status, 200);
    const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.at(-1).data, { code: 0, stopped: false });
    return events;
  };
  const sessionDetails = async (id) => (await send(`/api/sessions/${id}`)).json();

  const boot = await (await send("/api/bootstrap")).json();
  assert.equal(boot.capabilities.openWorkspaceFolder, true);
  const firstCatalog = await (await send("/api/commands?projectId=one")).json();
  assert.ok(firstCatalog.commands.some(({ name }) => name === "ponytail"));
  assert.ok(firstCatalog.commands.some(({ name, requiresSession }) => name === "continue" && requiresSession));
  const otherCatalog = await (await send("/api/commands?projectId=two")).json();
  assert.ok(otherCatalog.commands.some(({ name }) => name === "project-review"));
  assert.equal((await send("/api/run", "POST", { prompt: "/continue" })).status, 400);
  assert.equal((await send("/api/run", "POST", { prompt: "/project-review" })).status, 400);

  const created = await (await send("/api/sessions", "POST", { projectId: "one", title: "Test conversation" })).json();
  const id = created.id;
  const chat = `/api/sessions/${id}`;
  assert.equal((await send(`/api/commands?session=${id}&projectId=two`)).status, 409);
  assert.equal((await send("/api/commands?session=invalid%2Fsession")).status, 400);
  const events = await run({ prompt: "/ponytail Inspect the note.", session: id });
  assert.match(requests[0].messages[0].content, /explicitly invoked the ponytail skill/);
  assert.equal(requests[0].messages.at(-1).content, "Inspect the note.");
  assert.equal(requests[1].messages.at(-1).role, "tool");
  assert.doesNotMatch(JSON.stringify(requests[1]), /The note is relevant/);
  assert.doesNotMatch(JSON.stringify(events), /example-private-token/);
  const live = events.filter(({ type }) => type === "message").map(({ data }) => data);
  const [user, first, tool, final] = live;
  assert.deepEqual(user.actions, ["copy", "edit", "fork"]);
  assert.deepEqual(user.command, { name: "ponytail", skillId: "ponytail" });
  assert.equal(first.toolCalls[0].id, "call-note");
  assert.equal(tool.toolCallId, "call-note");
  assert.equal(tool.assistantEventIndex, first.eventIndex);
  assert.deepEqual(final.actions, ["copy", "fork", "regenerate"]);
  assert.equal(final.reasoning, "I found context. token=[redacted]");
  assert.equal(final.responseModel.actualModel, "fixture-reported");
  const starts = events.filter(({ type }) => type === "message_start");
  assert.deepEqual(starts.map(({ data }) => data.responseId), [first.responseId, final.responseId]);
  for (const event of events.filter(({ type }) => type === "message_delta")) assert.equal(event.data.responseId, final.responseId);
  assert.deepEqual(events.filter(({ type, data }) => type === "message_reasoning" && data.responseId === final.responseId)
    .map(({ data }) => data.text), ["I found context. token=[redacted]"]);
  assert.equal(events.filter(({ type }) => type === "delta").map(({ data }) => data).join(""), "Stable answer.");

  const saved = await sessionDetails(id);
  assert.deepEqual(live.map(({ responseId, ...message }) => message), saved.timeline);
  assert.equal(saved.workspaceFolder, workspace);
  assert.equal((await send(chat + "/open-workspace", "POST", { path: otherWorkspace })).status, 200);
  assert.deepEqual(opened, [workspace]);
  const renamed = await (await send(chat, "PATCH", { title: "Renamed" })).json();
  assert.deepEqual(renamed, { id, title: "Renamed" });
  const fork = await (await send(chat + "/fork", "POST", {})).json();
  assert.equal(fork.parentSessionId, id);
  assert.equal(fork.branchFromEventIndex, final.eventIndex);
  assert.equal(fork.projectId, "one");
  assert.match(fork.timeline[0].content, /Saved hand-off/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /I found context/);

  await run({ prompt: "/continue Clarify the result.", session: id });
  assert.equal(requests.at(-1).messages.at(-1).content, "Clarify the result.");
  await run({ prompt: "/continue", session: id });
  assert.equal(requests.at(-1).messages.at(-1).content, "Continue from where you left off.");

  const before = await sessionDetails(id);
  const count = (await (await send("/api/sessions?projectId=one")).json()).length;
  const anchor = (session) => session.timeline.find((item) => item.eventIndex === final.eventIndex);
  const regenerate = (eventIndex = final.eventIndex) => send(chat + "/regenerate", "POST", { eventIndex });
  for (const variant of [2, 3]) {
    alternate = variant;
    const regen = await regenerate();
    assert.equal(regen.status, 200);
    const generated = (await regen.text()).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(generated.some(({ type, data }) => type === "variant_committed" && data.eventIndex === final.eventIndex));
    assert.match(requests.at(-1).messages[0].content, /explicitly invoked the ponytail skill/);
    assert.equal(requests.at(-1).messages.at(-1).role, "tool");
    const savedVariant = await sessionDetails(id);
    assert.equal(savedVariant.id, id);
    assert.equal(savedVariant.parentSessionId, undefined);
    assert.equal(anchor(savedVariant).id, final.id);
    assert.equal(anchor(savedVariant).content, `Alternative ${variant}.`);
    assert.equal(anchor(savedVariant).responseModel.actualModel, `fixture-variant-${variant}`);
    assert.deepEqual(anchor(savedVariant).variants, { selected: variant, count: variant });
    assert.equal(savedVariant.timeline.filter(({ role }) => role === "user").length, 3);
  }
  assert.equal((await (await send("/api/sessions?projectId=one")).json()).length, count);
  const updatedAt = (await sessionDetails(id)).updatedAt;
  for (const variant of [2, 1, 3, 1]) {
    const selection = await send(chat + "/variants", "PATCH", { eventIndex: final.eventIndex, variant });
    assert.equal(selection.status, 200);
    const reopened = await sessionDetails(id);
    assert.deepEqual(anchor(reopened).variants, { selected: variant, count: 3 });
    assert.equal(reopened.updatedAt, updatedAt);
    assert.equal(anchor(reopened).content, variant === 1 ? final.content : `Alternative ${variant}.`);
    assert.equal(anchor(reopened).responseModel.actualModel, variant === 1 ? "fixture-reported" : `fixture-variant-${variant}`);
    assert.equal(anchor(reopened).reasoning, final.reasoning);
  }
  assert.deepEqual((await sessionDetails(id)).events.slice(0, before.events.length), before.events);
  await send(chat + "/variants", "PATCH", { eventIndex: final.eventIndex, variant: 2 });
  await run({ prompt: "Follow the selected response.", session: id });
  assert.ok(requests.at(-1).messages.some(({ content }) => content === "Alternative 2."));
  assert.ok(!requests.at(-1).messages.some(({ content }) => content === "Alternative 3."));
  assert.equal((await send(chat + "/variants", "PATCH", { eventIndex: final.eventIndex, variant: 4 })).status, 404);

  hold = true;
  const aborted = await regenerate();
  const reader = aborted.body.getReader();
  let start = "";
  while (!start.includes('"message_reasoning"')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    start += new TextDecoder().decode(value);
  }
  const activeRun = start.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find(({ type }) => type === "started");
  assert.equal((await send("/api/stop", "POST", { id: activeRun.data.id })).status, 200);
  while (!(await reader.read()).done) { /* wait for the stop to reach the provider */ }
  hold = false;
  assert.deepEqual(anchor(await sessionDetails(id)).variants, { selected: 2, count: 3 });

  const withTools = await regenerate(first.eventIndex);
  assert.equal(withTools.status, 200);
  assert.match(await withTools.text(), /variant_committed/);
  const afterTools = await sessionDetails(id);
  const toolResult = afterTools.timeline.find((item) => item.role === "tool");
  assert.ok(toolResult);
  assert.notEqual(toolResult.assistantEventIndex, first.eventIndex);
  assert.equal(afterTools.timeline.find((item) => item.eventIndex === toolResult.assistantEventIndex).actions.length, 0);
  assert.deepEqual(afterTools.timeline.find((item) => item.eventIndex === first.eventIndex).variants, { selected: 2, count: 2 });

  const empty = await (await send("/api/sessions", "POST", { projectId: "two" })).json();
  const forkedEmpty = await (await send(`/api/sessions/${empty.id}/fork`, "POST", {})).json();
  assert.equal(forkedEmpty.parentSessionId, empty.id);
  assert.deepEqual(forkedEmpty.timeline, []);
  assert.equal(forkedEmpty.workspaceFolder, otherWorkspace);

  const planning = await run({ prompt: "/plan add a regression test", options: { "permission-mode": "bypass", sandbox: "off" } });
  const planned = planning.find(({ type, data }) => type === "message" && data.role === "user").data;
  assert.equal(planned.command.name, "plan");
  assert.match(requests.at(-1).messages[0].content, /Permission mode: plan.*read-only/);
  assert.ok(requests.at(-1).tools.every(({ function: tool }) => !["bash", "writeFile", "task"].includes(tool.name)));
});

test("legacy tool results are linked to their assistant by event order", () => {
  const events = [
    { type: "user", role: "user", content: "Inspect both", timestamp: "now" },
    { type: "assistant", role: "assistant", content: "", timestamp: "now", tool_calls: [
      { name: "readFile", args: { path: "a" } }, { name: "readFile", args: { path: "b" } },
    ] },
    { type: "tool", role: "tool", content: "a", tool_call_id: "old-a", timestamp: "now" },
    { type: "tool", role: "tool", content: "b", tool_call_id: "old-b", timestamp: "now" },
  ];
  const [, assistant, ...results] = chatTimeline("legacy", events);
  assert.deepEqual(results.map(({ assistantEventIndex }) => assistantEventIndex), [1, 1]);
  assert.deepEqual(results.map(({ toolCallId }) => toolCallId), assistant.toolCalls.map(({ id }) => id));
});
