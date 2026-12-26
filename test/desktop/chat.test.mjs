import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { chatTimeline, parsePluginMention } from "../../src/desktop/chat.ts";
import { appendSessionEvent, createSession, loadSession } from "../../src/sessions/index.ts";
import { sessionHistory } from "../../src/cli.ts";

async function writeFiles(base, entries) {
  for (const [relative, content] of Object.entries(entries)) {
    const file = join(base, relative);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  }
}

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

  const projectSkills = join(workspace, ".agents/skills");
  for (const [id, instructions, frontmatter] of [
    ["fixture-codex-guide", "Only the provider tool should retrieve this guide.", ""],
    ["fixture-codex-manual", "The slash command loads this manual.", "disable-model-invocation: true\n"],
  ]) {
    const skill = join(projectSkills, id);
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"),
      `---\nname: ${id}\ndescription: A Codex skill for the fixture.\n${frontmatter}---\n\n${instructions}\n`);
  }

  const requests = [];
  const modelKeys = [];
  const savedKey = "fixture-secret-for-model-refresh";
  let alternate = 0;
  let hold = false;
  const provider = createServer(async (request, response) => {
    if (request.url === "/v1/models") {
      modelKeys.push(request.headers.authorization);
      response.setHeader("Content-Type", "application/json");
      if (request.headers.authorization === "Bearer bad-key") {
        response.writeHead(401);
        response.end(JSON.stringify({ error: "Rejected bad-key" }));
      } else {
        response.end(JSON.stringify({ data: [{ id: "discovered" }, { id: request.headers.authorization.slice(7) }] }));
      }
      return;
    }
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
    const skill = last.role === "user" && last.content === "Load the fixture guide.";
    const tool = skill || (last.role === "user" && last.content === "Inspect the note.");
    const deltas = skill
      ? [{ tool_calls: [{ index: 0, id: "call-skill", function: { name: "loadSkill", arguments: '{"id":"fixture-codex-guide"}' } }] }]
      : tool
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
    mcpServers: { bravo: { catalogId: "brave-search", transport: "stdio", command: "unavailable-fixture", disabled: true } },
  }));
  const projects = [
    { id: "one", workspace, name: "First project", sources: [] },
    { id: "two", workspace: otherWorkspace, name: "Second project", sources: [] },
  ];
  const opened = [];
  const profile = { id: "profile-fixture", label: "Fixture", adapter: "openai", models: ["manual", "o3-mini", "old-model"],
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1` };
  const defaults = { fallbacks: [{ provider: profile.id, model: "old-model" }] };
  let credential = savedKey;
  const { url, server } = await startDesktop({
    cwd: workspace, trustProject: true,
    preferences: {
      get: () => ({ projects, activeProjectId: "one", providers: [profile], defaults }),
      key: async () => credential, keyStorage: () => false,
      async save({ kind, models }) {
        assert.equal(kind, "providerModelList");
        profile.models = models;
      },
    },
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
  assert.deepEqual(boot.preferences.providers[0].reasoningByModel, {
    manual: { control: null, modes: ["default"], source: "heuristic" },
    "o3-mini": { control: "reasoning_effort", modes: ["default", "low", "medium", "high"], reasoningSupported: true, source: "heuristic" },
    "old-model": { control: null, modes: ["default"], source: "heuristic" },
  });
  const firstCatalog = await (await send("/api/commands?projectId=one")).json();
  assert.ok(firstCatalog.commands.some(({ name }) => name === "ponytail"));
  assert.ok(firstCatalog.commands.some(({ name }) => name === "fixture-codex-manual"));
  assert.ok(firstCatalog.commands.some(({ name }) => name === "fixture-codex-guide"));
  assert.ok(firstCatalog.commands.some(({ name, requiresSession }) => name === "continue" && requiresSession));
  const nativeNames = firstCatalog.commands.filter(({ kind }) => kind === "native").map(({ name }) => name);
  assert.deepEqual(nativeNames, ["compact", "fork", "model", "subagent", "mcp", "plugins", "save", "goal", "reasoning"]);
  const otherCatalog = await (await send("/api/commands?projectId=two")).json();
  assert.ok(otherCatalog.commands.some(({ name }) => name === "project-review"));
  assert.ok(!otherCatalog.commands.some(({ name }) => name === "fixture-codex-guide"));
  assert.equal(boot.skills.find(({ id }) => id === "fixture-codex-guide").instructions, undefined);
  assert.equal((await send("/api/run", "POST", { prompt: "/continue" })).status, 400);
  assert.equal((await send("/api/run", "POST", { prompt: "/project-review" })).status, 400);

  const created = await (await send("/api/sessions", "POST", { projectId: "one", title: "Test conversation" })).json();
  const id = created.id;
  const chat = `/api/sessions/${id}`;
  await appendSessionEvent(await loadSession({ id, penguinHome: home }), {
    type: "meta", chatSettings: { model: { provider: "profile-retired", model: "mock" } },
  });
  assert.equal((await sessionDetails(id)).settings.model, null);
  assert.equal((await send(`/api/commands?session=${id}&projectId=two`)).status, 409);
  assert.equal((await send("/api/commands?session=invalid%2Fsession")).status, 400);
  const events = await run({ prompt: "/ponytail Inspect the note.", session: id });
  assert.match(requests[0].messages[0].content, /explicitly invoked the ponytail skill/);
  assert.equal(requests[0].messages.at(-1).content, "Inspect the note.");
  assert.equal(requests[1].messages.at(-1).role, "tool");
  // Reasoning is replayed within the current task (checked against later tasks at the end of this test).
  assert.equal(requests[1].messages.find(({ role }) => role === "assistant").reasoning_content, "The note is relevant.");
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
  assert.deepEqual(renamed, { id, title: "Renamed", titleSource: "user" });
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

  const laterUser = afterTools.timeline.find(({ content }) => content === "Follow the selected response.");
  const edit = await send(chat + "/edit", "POST", { eventIndex: laterUser.eventIndex, content: "Edit this continuation." });
  assert.equal(edit.status, 200);
  const sameChat = await edit.json();
  assert.equal(sameChat.id, id);
  assert.deepEqual(anchor(sameChat).variants, { selected: 2, count: 3 });
  assert.equal(sameChat.timeline.at(-1).eventIndex, laterUser.eventIndex);
  assert.ok(sameChat.timeline.some(({ role, assistantEventIndex }) => role === "tool" && assistantEventIndex !== undefined));
  await run({ prompt: "", session: id, continueSession: true });
  assert.equal(requests.at(-1).messages.at(-1).content, "Edit this continuation.");

  const empty = await (await send("/api/sessions", "POST", { projectId: "two" })).json();
  const forkedEmpty = await (await send(`/api/sessions/${empty.id}/fork`, "POST", {})).json();
  assert.equal(forkedEmpty.parentSessionId, empty.id);
  assert.deepEqual(forkedEmpty.timeline, []);
  assert.equal(forkedEmpty.workspaceFolder, otherWorkspace);

  // Run options may narrow the chat's preset but never widen it.
  for (const options of [{ "permission-mode": "bypass" }, { sandbox: "off" }, { "base-url": "http://127.0.0.1:9/v1" }]) {
    const widened = await send("/api/run", "POST", { prompt: "widen", options });
    assert.equal(widened.status, 400, JSON.stringify(options));
    assert.equal((await widened.json()).code, "forbidden_option");
  }
  const fullAccess = await send("/api/run", "POST", { prompt: "widen", permissionPreset: "full-access" });
  assert.equal(fullAccess.status, 400);
  assert.equal((await fullAccess.json()).code, "full_access_unconfirmed");
  // Plan mode still wins over a permissive preset chosen for the run.
  const planning = await run({ prompt: "/plan add a regression test", permissionPreset: "workspace-write", options: { sandbox: "read-only" } });
  const planned = planning.find(({ type, data }) => type === "message" && data.role === "user").data;
  assert.equal(planned.command.name, "plan");
  assert.match(requests.at(-1).messages[0].content, /Permission mode: plan.*read-only/);
  assert.ok(requests.at(-1).tools.every(({ function: tool }) => !["bash", "writeFile", "task"].includes(tool.name)));

  const invoke = async (prompt, settings = {}) => {
    const events = await run({ prompt, session: id, ...settings });
    return events.find(({ type }) => type === "command_result").data;
  };
  const beforeNative = requests.length;
  assert.deepEqual((await invoke("/mcp")).servers, [{ name: "bravo", transport: "stdio", disabled: true }]);
  const catalog = await (await send("/api/mcp/catalog?projectId=one")).json();
  assert.deepEqual(catalog.entries.map(({ id }) => id), ["brave-search", "github", "filesystem", "postgresql", "playwright", "slack", "google-drive", "chrome-devtools", "linear", "notion", "sentry", "memory", "sequential-thinking",
    "higgsfield", "elevenlabs", "figma", "cloudflare", "vercel", "firecrawl", "exa", "tavily", "context7", "stripe", "posthog",
    "supabase", "neon", "huggingface", "atlassian"]);
  assert.deepEqual(catalog.entries.filter(({ authentication }) => authentication.type === "oauth").map(({ id }) => id), ["github", "slack", "google-drive", "linear", "notion", "sentry",
    "higgsfield", "elevenlabs", "figma", "cloudflare", "vercel", "tavily", "context7", "stripe", "posthog", "supabase", "neon", "huggingface", "atlassian"]);
  assert.deepEqual(catalog.categories.map(({ id }) => id), ["search", "development", "data", "collaboration", "media", "design", "cloud"]);
  assert.equal(catalog.entries.find(({ id }) => id === "figma").installationStatus, "not-configured");
  assert.match(catalog.entries.find(({ id }) => id === "github").authentication.detail, /Browser sign-in.*client ID.*GitHub OAuth app.*personal access token/);
  assert.deepEqual((await invoke("/mcp catalog")).catalog, catalog);
  assert.equal(catalog.entries[0].installationStatus, "disabled");
  assert.equal(catalog.entries[0].compatibility.runtimeStatus, "unchecked");
  assert.equal(catalog.entries[0].configurations[0].transportSupported, true);
  assert.equal(catalog.entries[0].authentication.environmentVariable, "BRAVE_API_KEY");
  assert.deepEqual((await invoke("/plugins")).plugins, []);
  assert.equal((await invoke("/save")).exportSessionId, id);
  assert.ok((await (await send(chat + "/export")).text()).includes("Edit this continuation."));
  assert.deepEqual((await invoke("/subagent")).agents.map(({ name }) => name), ["explore", "general"]);
  assert.equal((await invoke("/goal Preserve the fixture.")).settings.goal, "Preserve the fixture.");
  assert.equal((await invoke("/goal")).goal, "Preserve the fixture.");
  const historyFixture = await loadSession({ id, penguinHome: home });
  for (let turn = 0; turn < 17; turn++) {
    await appendSessionEvent(historyFixture, { type: "user", role: "user", content: `Older fixture question ${turn}.` });
    await appendSessionEvent(historyFixture, { type: "assistant", role: "assistant", content: `Older fixture answer ${turn}.` });
  }
  assert.equal((await invoke("/compact")).settings.compact, true);
  assert.equal((await invoke("/model")).selection.model, "fixture");
  await invoke("/model profile-fixture o3-mini");
  const capability = await (await send(`/api/reasoning?session=${id}`)).json();
  assert.deepEqual(capability.modes, ["default", "low", "medium", "high"]);
  assert.equal((await invoke("/reasoning")).selected, "default");
  assert.equal((await invoke("/reasoning high")).settings.reasoning, "high");
  assert.equal(requests.length, beforeNative);
  await run({ prompt: "Check saved runtime controls.", session: id });
  assert.equal(requests.at(-1).reasoning_effort, "high");
  assert.match(requests.at(-1).messages[0].content, /Preserve the fixture/);
  assert.ok(requests.at(-1).messages.some(({ content }) => /messages were compacted/.test(content)));
  assert.ok((await sessionDetails(id)).timeline.some(({ content }) => content === "Older fixture question 0."));
  await run({ prompt: "Override effort for one run.", session: id, reasoning: "low" });
  assert.equal(requests.at(-1).reasoning_effort, "low");
  assert.equal((await sessionDetails(id)).settings.reasoning, "high");
  await run({ prompt: "/subagent explore Inspect the fixture.", session: id, permissionPreset: "workspace-write" });
  const delegated = (await sessionDetails(id)).timeline;
  const call = delegated.findLast(({ toolCalls }) => toolCalls?.some(({ name }) => name === "task"));
  const result = delegated.find(({ toolCallId }) => toolCallId === call.toolCalls[0].id);
  assert.equal(JSON.parse(result.content).agent, "explore");
  assert.equal(result.assistantEventIndex, call.eventIndex);
  assert.ok(requests.some(({ messages }) => messages[0].content.includes('Penguin helper agent named "explore"')));
  const forkResult = await invoke("/fork Command fork");
  assert.notEqual(forkResult.session.id, id);
  assert.equal((await sessionDetails(forkResult.session.id)).parentSessionId, id);
  assert.equal((await invoke("/goal clear")).settings.goal, null);
  assert.equal((await invoke("/compact off")).settings.compact, false);
  assert.equal((await invoke("/model default")).settings.model, null);
  const reset = await (await send(`/api/reasoning?session=${id}`)).json();
  assert.deepEqual(reset.modes, ["default"]);
  assert.equal(reset.selected, "high");
  assert.equal(reset.effective, "default");

  const refresh = `/api/providers/${profile.id}/models/refresh`;
  const refreshed = await send(refresh, "POST");
  assert.equal(refreshed.status, 200);
  const list = await refreshed.json();
  assert.deepEqual(list.models, ["manual", "o3-mini", "old-model", "discovered"]);
  assert.equal(modelKeys.at(-1), "Bearer " + savedKey);
  assert.ok(!JSON.stringify(list).includes(savedKey));
  credential = "bad-key";
  const failed = await send(refresh, "POST");
  assert.equal(failed.status, 502);
  assert.doesNotMatch(await failed.text(), /bad-key/);
  assert.deepEqual(profile.models, list.models);

  const skillStart = requests.length;
  await run({ projectId: "one", prompt: "Load the fixture guide." });
  const [discovery, loaded] = requests.slice(skillStart);
  assert.match(discovery.messages[0].content, /fixture-codex-guide/);
  assert.doesNotMatch(discovery.messages[0].content, /Only the provider tool|fixture-codex-manual/);
  assert.ok(discovery.tools.some(({ function: call }) => call.name === "loadSkill"));
  assert.equal(loaded.messages.at(-1).role, "tool");
  assert.match(loaded.messages.at(-1).content, /Only the provider tool should retrieve this guide/);
  await run({ projectId: "one", prompt: "/fixture-codex-manual Use the manual." });
  assert.match(requests.at(-1).messages[0].content, /The slash command loads this manual/);
  // Once a later user message starts a new task, the earlier reasoning is never sent back.
  const laterTasks = requests.filter(({ messages }) => {
    const call = messages.findIndex(({ tool_calls: calls }) => calls?.some(({ function: fn }) => fn.arguments.includes("note.txt")));
    return call >= 0 && messages.slice(call + 1).some(({ role }) => role === "user");
  });
  assert.ok(laterTasks.length > 0);
  for (const request of laterTasks) assert.doesNotMatch(JSON.stringify(request), /The note is relevant/);
});

test("resuming pairs tool results by saved call ID and keeps legacy positional pairing", () => {
  const history = sessionHistory([
    { role: "user", content: "Inspect both files." },
    { role: "assistant", content: "", tool_calls: [
      { id: "one", name: "readFile", args: { path: "one" } },
      { id: "two", name: "readFile", args: { path: "two" } },
    ] },
    { role: "tool", content: "orphan", tool_call_id: "missing" },
    { role: "tool", content: "two result", tool_call_id: "two" },
    { role: "tool", content: "one result", tool_call_id: "one" },
    { role: "assistant", content: "", tool_calls: [{ name: "readFile", args: { path: "legacy" } }] },
    { role: "tool", content: "legacy result" },
  ]);
  assert.deepEqual(history.filter(({ role }) => role === "tool").map(({ content, toolCallId }) => [content, toolCallId]), [
    ["two result", history[1].toolCalls[1].id], ["one result", history[1].toolCalls[0].id],
    ["legacy result", history[4].toolCalls[0].id],
  ]);
});

test("an interrupted tool batch keeps its call and gets an explicit interrupted result", () => {
  const history = sessionHistory([
    { role: "user", content: "Run both." },
    { role: "assistant", content: "", tool_calls: [
      { id: "done", name: "writeFile", args: { path: "a" } },
      { id: "lost", name: "writeFile", args: { path: "b" } },
    ] },
    { role: "tool", content: "{\"ok\":true}", tool_call_id: "done" },
    { role: "user", content: "Carry on." },
    { role: "assistant", content: "", tool_calls: [{ id: "tail", name: "writeFile", args: { path: "c" } }] },
  ]);
  const assistants = history.filter(({ role }) => role === "assistant");
  const results = history.filter(({ role }) => role === "tool");
  assert.equal(results.length, 3);
  assert.equal(results[0].toolCallId, assistants[0].toolCalls[0].id);
  assert.equal(results[1].toolCallId, assistants[0].toolCalls[1].id);
  assert.equal(JSON.parse(results[1].content).interrupted, true);
  // The interrupted assistant turn is retained instead of being replayed blindly.
  assert.equal(assistants.length, 2);
  assert.equal(results[2].toolCallId, assistants[1].toolCalls[0].id);
  assert.equal(JSON.parse(results[2].content).interrupted, true);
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

test("model selection routes, explicit run models and /model default persist per session", { timeout: 20_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-model-selection-"));
  const previous = process.env.PENGUIN_HOME;
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  process.env.PENGUIN_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    return rm(root, { force: true, recursive: true });
  });
  await Promise.all([mkdir(home), mkdir(workspace)]);

  const requests = [];
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(input);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      choices: [{ message: { content: "Model reply." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); }));
  const profile = { id: "profile-fixture", label: "Fixture", adapter: "openai",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: ["alpha", "beta", "gamma"] };
  const projects = [{ id: "one", workspace, name: "Fixture project", sources: [] }];
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => ({ projects, activeProjectId: "one", providers: [profile],
        defaults: { provider: profile.id, model: "alpha" } }),
      key: async () => "fixture-key", keyStorage: () => false, save: async () => {},
    },
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = async (path, method = "GET", data) => {
    for (;;) {
      const response = await fetch(origin + path, { method, headers, body: JSON.stringify(data) });
      if (response.status !== 409) return response;
      const failure = await response.clone().json().catch(() => ({}));
      if (failure.code !== "busy") return response;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const details = async (id) => (await send(`/api/sessions/${id}`)).json();
  const run = async (input) => {
    const response = await send("/api/run", "POST", input);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const events = text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual(events.at(-1).data, { code: 0, stopped: false });
    return events;
  };
  const runSession = (events) => events.find(({ type }) => type === "session").data;

  const created = await (await send("/api/sessions", "POST", { projectId: "one", title: "Penguin chat" })).json();
  const penguinId = created.id;
  const selection = `/api/sessions/${penguinId}/model-selection`;
  let updated = await send(selection, "PATCH", { provider: "profile-fixture", model: "beta" });
  assert.equal(updated.status, 200);
  assert.deepEqual(await updated.json(), { model: { provider: "profile-fixture", model: "beta" } });
  assert.deepEqual((await details(penguinId)).settings.model, { provider: "profile-fixture", model: "beta" });

  const wrongShape = await send(selection, "PATCH", { runtimeSelection: { model: "gpt-fixture", effort: "low" } });
  assert.equal(wrongShape.status, 400);
  assert.match((await wrongShape.json()).error, /Choose a model from the active runtime/);

  const cleared = await send(selection, "DELETE");
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { model: null });
  assert.equal((await details(penguinId)).settings.model, null);

  updated = await send(selection, "PATCH", { provider: "profile-fixture", model: "gamma" });
  assert.equal(updated.status, 200);
  assert.deepEqual((await details(penguinId)).settings.model, { provider: "profile-fixture", model: "gamma" });
  await run({ prompt: "/model default", session: penguinId });
  assert.equal((await details(penguinId)).settings.model, null);

  const vendor = await createSession({ workspace, penguinHome: home, title: "Vendor target" });
  await appendSessionEvent(vendor, { type: "meta", runtimeLink: { runtime: "codex", threadId: "fixture" } });
  const vendorSelection = `/api/sessions/${vendor.id}/model-selection`;
  let vendorUpdated = await send(vendorSelection, "PATCH", { runtimeSelection: { model: "gpt-fixture", effort: "high" } });
  assert.equal(vendorUpdated.status, 200);
  assert.deepEqual(await vendorUpdated.json(), { runtimeSelection: { model: "gpt-fixture", effort: "high" } });
  assert.deepEqual((await details(vendor.id)).settings.runtimeSelection, { model: "gpt-fixture", effort: "high" });

  const modes = await send(vendorSelection, "PATCH", { runtimeSelection: { model: "gpt-fixture", effort: "high", fast: true, ultracode: false } });
  assert.deepEqual(await modes.json(), { runtimeSelection: { model: "gpt-fixture", effort: "high", fast: true } });
  assert.deepEqual((await details(vendor.id)).settings.runtimeSelection, { model: "gpt-fixture", effort: "high", fast: true });
  assert.equal((await send(vendorSelection, "PATCH", { runtimeSelection: { model: "gpt-fixture", effort: "high", fast: "yes" } })).status, 400);

  const wrongVendor = await send(vendorSelection, "PATCH", { provider: "profile-fixture", model: "beta" });
  assert.equal(wrongVendor.status, 400);
  assert.match((await wrongVendor.json()).error, /Choose a model from the active runtime/);
  const controlCharVendor = await send(vendorSelection, "PATCH", { runtimeSelection: { model: "bad\n--inject\x00", effort: "high" } });
  assert.equal(controlCharVendor.status, 400);
  assert.match((await controlCharVendor.json()).error, /Choose a valid runtime model and reasoning effort/);
  const vendorCleared = await send(vendorSelection, "DELETE");
  assert.equal(vendorCleared.status, 200);
  assert.deepEqual(await vendorCleared.json(), { runtimeSelection: null });
  assert.equal((await details(vendor.id)).settings.runtimeSelection, null);

  const first = await run({ prompt: "Use beta", options: { provider: "profile-fixture", model: "beta" } });
  const firstId = runSession(first);
  assert.equal(requests.at(-1).model, "beta");
  assert.deepEqual((await details(firstId)).settings.model, { provider: "profile-fixture", model: "beta" });

  const second = await run({ prompt: "Use gamma", options: { provider: "profile-fixture", model: "gamma" } });
  const secondId = runSession(second);
  assert.equal(requests.at(-1).model, "gamma");
  assert.deepEqual((await details(secondId)).settings.model, { provider: "profile-fixture", model: "gamma" });
  assert.deepEqual((await details(firstId)).settings.model, { provider: "profile-fixture", model: "beta" });

  const existing = await (await send("/api/sessions", "POST", { projectId: "one", title: "Existing chat" })).json();
  let existingUpdated = await send(`/api/sessions/${existing.id}/model-selection`, "PATCH", { provider: "profile-fixture", model: "alpha" });
  assert.equal(existingUpdated.status, 200);
  assert.deepEqual((await details(existing.id)).settings.model, { provider: "profile-fixture", model: "alpha" });
  await run({ prompt: "Switch existing", session: existing.id, options: { provider: "profile-fixture", model: "beta" } });
  assert.equal(requests.at(-1).model, "beta");
  assert.deepEqual((await details(existing.id)).settings.model, { provider: "profile-fixture", model: "beta" });
  assert.deepEqual((await details(firstId)).settings.model, { provider: "profile-fixture", model: "beta" });
  assert.deepEqual((await details(secondId)).settings.model, { provider: "profile-fixture", model: "gamma" });

  // Back-to-back serialized PATCH calls must never hit a 409 deleting-lock race.
  for (const model of ["alpha", "beta", "gamma", "alpha", "gamma"]) {
    const immediate = await fetch(origin + `/api/sessions/${existing.id}/model-selection`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ provider: "profile-fixture", model }),
    });
    assert.equal(immediate.status, 200);
    assert.deepEqual(await immediate.json(), { model: { provider: "profile-fixture", model } });
  }
  assert.deepEqual((await details(existing.id)).settings.model, { provider: "profile-fixture", model: "gamma" });
});

test("desktop runs send a declared thinking switch as thinking.type", { timeout: 20_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-deepseek-toggle-"));
  const previous = process.env.PENGUIN_HOME;
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  process.env.PENGUIN_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    return rm(root, { force: true, recursive: true });
  });
  await Promise.all([mkdir(home), mkdir(workspace)]);

  const bodies = [];
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    bodies.push(input);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      choices: [{ message: { content: "Toggle reply." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); }));
  const profile = { id: "profile-deepseek", label: "DeepSeek",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: ["deepseek-chat", "toggle-chat"],
    modelPreferences: { "toggle-chat": { reasoning: { control: "thinking.type", levels: ["none", "on"] } } } };
  const projects = [{ id: "one", workspace, name: "DeepSeek project", sources: [] }];
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => ({ projects, activeProjectId: "one", providers: [profile],
        defaults: { provider: profile.id, model: "toggle-chat" } }),
      key: async () => "fixture-key", keyStorage: () => false, save: async () => {},
    },
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (path, method = "GET", data) => fetch(origin + path, { method, headers, body: JSON.stringify(data) });

  const boot = await (await send("/api/bootstrap")).json();
  assert.deepEqual(boot.preferences.providers[0].reasoningByModel, {
    // A deepseek name alone is no longer a guess.
    "deepseek-chat": { control: null, modes: ["default"], source: "heuristic" },
    // A declared switch still works.
    "toggle-chat": { control: "thinking.type", modes: ["default", "none", "on"], reasoningSupported: true, source: "manual" },
  });
  const created = await (await send("/api/sessions", "POST", { projectId: "one", title: "DeepSeek toggle" })).json();
  const run = async (input) => {
    const response = await send("/api/run", "POST", { session: created.id, ...input });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const events = text.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.at(-1).data, { code: 0, stopped: false });
    return events;
  };

  await run({ prompt: "Think off.", reasoning: "none" });
  assert.deepEqual(bodies.at(-1).thinking, { type: "disabled" });
  assert.ok(!Object.hasOwn(bodies.at(-1), "reasoning_effort"));
  await run({ prompt: "Think on.", reasoning: "on" });
  assert.deepEqual(bodies.at(-1).thinking, { type: "enabled" });
  assert.ok(!Object.hasOwn(bodies.at(-1), "reasoning_effort"));
});

test("resuming keeps saved assistant reasoning for providers that replay it", () => {
  const history = sessionHistory([
    { role: "user", content: "Read it." },
    { role: "assistant", content: "", reasoning: "Look at the file.", tool_calls: [{ id: "r", name: "readFile", args: { path: "a" } }] },
    { role: "tool", content: "a", tool_call_id: "r" },
    { role: "assistant", content: "Done.", reasoning: "" },
  ]);
  assert.equal(history[1].reasoning, "Look at the file.");
  assert.ok(!Object.hasOwn(history[3], "reasoning"));
});

test("desktop plugin hooks and MCP servers require all grants and block then allow writeFile", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-plugin-guard-")));
  const home = join(root, "home");
  const userHome = join(root, "user");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(home), mkdir(userHome), mkdir(workspace)]);
  const previous = { PENGUIN_HOME: process.env.PENGUIN_HOME, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.PENGUIN_HOME = home;
  process.env.HOME = userHome;
  delete process.env.CODEX_HOME;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return rm(root, { force: true, recursive: true });
  });

  const source = join(root, "guard-source");
  const node = JSON.stringify(process.execPath);
  await writeFiles(source, {
    ".claude-plugin/plugin.json": { name: "guard", version: "1.0.0", description: "Guards writes." },
    "hooks/hooks.json": { hooks: {
      PreToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command",
        command: `${node} "\${CLAUDE_PLUGIN_ROOT}/hooks/deny.mjs"`, timeout: 5 }] }],
    } },
    "hooks/deny.mjs": [
      "let raw = ''; for await (const chunk of process.stdin) raw += chunk;",
      "const input = JSON.parse(raw);",
      "const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;",
      "const projectDir = process.env.CLAUDE_PROJECT_DIR;",
      "if (!pluginRoot || !projectDir) {",
      "  process.stdout.write(JSON.stringify({ continue: false, stopReason: 'missing hook env' }));",
      "} else {",
      "  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name,",
      "    permissionDecision: 'deny', permissionDecisionReason: 'Blocked by plugin' } }));",
      "}",
    ].join("\n"),
    ".mcp.json": { mcpServers: {
      local: { command: "/bin/false", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"], env: { GUARD_API_KEY: "mcp-stdio-secret" } },
      remote: { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer mcp-http-secret" } },
    } },
  });

  const requests = [];
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(input);
    const last = input.messages.at(-1);
    const message = last?.role === "user"
      ? { role: "assistant", content: "", tool_calls: [{ id: `write-${last.content}`,
          type: "function", function: { name: "writeFile",
            arguments: JSON.stringify({ path: /^Write (\S+)$/.exec(last.content)?.[1] ?? "fallback.txt",
              content: `content for ${/^Write (\S+)$/.exec(last.content)?.[1] ?? "fallback.txt"}` }) } }] }
      : { role: "assistant", content: "Finished." };
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      choices: [{ message, finish_reason: message.tool_calls?.length ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const profile = { id: "profile-fixture", label: "Fixture", adapter: "openai",
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: ["fixture-model"] };
  const projects = [{ id: "one", workspace, name: "Guard project", sources: [] }];
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => ({ projects, activeProjectId: "one", providers: [profile],
        defaults: { provider: profile.id, model: "fixture-model", permissionPreset: "workspace-write" } }),
      key: async () => "fixture-key", keyStorage: () => false, save: async () => {},
    },
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  t.after(() => new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); }));
  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (route, method = "GET", data) => fetch(origin + route, { method, headers,
    body: data === undefined ? undefined : JSON.stringify(data) });
  const body = async (route, method = "GET", data) => (await send(route, method, data)).json();

  const installedResponse = await send("/api/plugins/install", "POST", { path: source });
  assert.equal(installedResponse.status, 201);
  const installed = (await installedResponse.json()).plugin;
  assert.deepEqual([...installed.permissions].sort(), ["hooks.register", "mcp.register", "network", "shell.execute"]);
  assert.deepEqual([...installed.contributes].sort(), ["hooks", "mcp"]);

  const plugin = (await body("/api/plugins/guard")).plugin;
  assert.equal(plugin.hooks[0].timeoutMs, 5000, "hook timeout is seconds converted to milliseconds");
  assert.ok(new RegExp(plugin.hooks[0].matcher).test("writeFile"));
  assert.ok(new RegExp(plugin.hooks[0].matcher).test("Write"));
  assert.deepEqual(plugin.mcpServers, [
    { name: "plugin-guard-local", pluginServer: "local", transport: "stdio", command: "/bin/false" },
    { name: "plugin-guard-remote", pluginServer: "remote", transport: "http", url: "http://127.0.0.1:1/mcp" },
  ]);
  for (const payload of [plugin, ...(await body("/api/plugins"))]) {
    assert.ok(!JSON.stringify(payload).includes("mcp-stdio-secret"), "stdio env secrets are stripped");
    assert.ok(!JSON.stringify(payload).includes("mcp-http-secret"), "HTTP header secrets are stripped");
  }

  for (const missing of [...installed.permissions].sort()) {
    const granted = installed.permissions.filter((permission) => permission !== missing);
    assert.equal((await send("/api/plugins/guard/permissions", "PUT", { granted })).status, 200);
    const denied = await send("/api/plugins/guard", "PATCH", { enabled: true });
    assert.equal(denied.status, 409, `missing ${missing}`);
    assert.match((await denied.json()).error, /Grant every requested plugin permission/);
    assert.equal((await body("/api/plugins/guard")).plugin.enabled, false);
  }
  assert.equal((await send("/api/plugins/guard/permissions", "PUT", { granted: installed.permissions })).status, 200);
  const enabled = await send("/api/plugins/guard", "PATCH", { enabled: true });
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json()).plugin.enabled, true);

  const runPrompt = async (session, prompt) => {
    const response = await send("/api/run", "POST", { session, prompt });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const events = text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(events.at(-1).type, "finished");
    assert.deepEqual(events.at(-1).data, { code: 0, stopped: false });
    return events;
  };

  const blockedSession = await (await send("/api/sessions", "POST", { projectId: "one", title: "Blocked write" })).json();
  const blockedStart = requests.length;
  await runPrompt(blockedSession.id, "Write blocked.txt");
  const blockedRequests = requests.slice(blockedStart);
  assert.equal(blockedRequests.length, 2);
  const blockedTool = blockedRequests[1].messages.find((message) => message.role === "tool");
  assert.match(blockedTool.content, /Blocked by plugin/);
  await assert.rejects(readFile(join(workspace, "blocked.txt")), /ENOENT/);

  assert.equal((await send("/api/plugins/guard", "PATCH", { enabled: false })).status, 200);
  const allowedSession = await (await send("/api/sessions", "POST", { projectId: "one", title: "Allowed write" })).json();
  const allowedStart = requests.length;
  await runPrompt(allowedSession.id, "Write allowed.txt");
  const allowedRequests = requests.slice(allowedStart);
  assert.equal(allowedRequests.length, 2);
  const allowedTool = allowedRequests[1].messages.find((message) => message.role === "tool");
  assert.doesNotMatch(allowedTool.content, /Blocked by plugin/);
  assert.equal(JSON.parse(allowedTool.content).path, "allowed.txt");
  assert.equal(await readFile(join(workspace, "allowed.txt"), "utf8"), "content for allowed.txt");
});

test("leading @plugin mentions activate the plugin primary skill while inline or unknown mentions stay plain text", async (t) => {
  assert.deepEqual(parsePluginMention("@egm check this"), { id: "egm", args: "check this" });
  assert.deepEqual(parsePluginMention("  @Code-Review  "), { id: "code-review", args: "" });
  assert.deepEqual(parsePluginMention("@123 ok"), { id: "123", args: "ok" });
  assert.equal(parsePluginMention("@"), null);
  assert.equal(parsePluginMention("@-x"), null);
  assert.equal(parsePluginMention("   "), null);
  assert.equal(parsePluginMention("@note.txt check"), null);
  assert.equal(parsePluginMention("please ask @egm later"), null);

  const root = await mkdtemp(join(tmpdir(), "penguin-plugin-mention-"));
  const previous = process.env.PENGUIN_HOME;
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const pluginSrc = join(root, "plugin-src");
  const soloPluginSrc = join(root, "solo-plugin");
  process.env.PENGUIN_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    return rm(root, { force: true, recursive: true });
  });
  await writeFiles(pluginSrc, {
    ".claude-plugin/plugin.json": { name: "egm", version: "1.0.0" },
    "skills/egm/SKILL.md": "---\nname: egm\ndescription: Primary plugin skill\n---\nAlways verify carefully.\n",
  });
  await writeFiles(soloPluginSrc, {
    ".claude-plugin/plugin.json": { name: "solo", version: "1.0.0" },
    "skills/helper/SKILL.md": "---\nname: helper\ndescription: Sole plugin skill\n---\nUse solo helper mode.\n",
  });
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const requests = [];
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "Handled." }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const profile = { id: "p1", label: "Fixture", adapter: "openai", baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: ["m1"] };
  const { url, server } = await startDesktop({
    cwd: workspace,
    preferences: {
      get: () => ({ projects: [{ id: "one", workspace, name: "Mention project", sources: [] }], activeProjectId: "one",
        providers: [profile], defaults: { provider: profile.id, model: "m1", permissionPreset: "read-only" } }),
      key: async () => "k", keyStorage: () => false, save: async () => {},
    },
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  t.after(() => new Promise((resolve) => { provider.close(resolve); provider.closeAllConnections(); }));

  const { origin, hash } = new URL(url);
  const headers = { "X-Penguin-Token": hash.slice(1), Origin: origin, "Content-Type": "application/json" };
  const send = (route, method = "GET", data) => fetch(origin + route, { method, headers,
    body: data === undefined ? undefined : JSON.stringify(data) });

  const installed = (await (await send("/api/plugins/install", "POST", { path: pluginSrc })).json()).plugin;
  assert.equal((await send("/api/plugins/egm/permissions", "PUT", { granted: installed.permissions })).status, 200);
  assert.equal((await send("/api/plugins/egm", "PATCH", { enabled: true })).status, 200);
  const soloInstalled = (await (await send("/api/plugins/install", "POST", { path: soloPluginSrc })).json()).plugin;
  assert.equal((await send("/api/plugins/solo/permissions", "PUT", { granted: soloInstalled.permissions })).status, 200);
  assert.equal((await send("/api/plugins/solo", "PATCH", { enabled: true })).status, 200);
  const session = await (await send("/api/sessions", "POST", { projectId: "one", title: "Mentions" })).json();

  const resPlugin = await send("/api/run", "POST", { session: session.id, prompt: "@egm focus on edge cases" });
  assert.equal(resPlugin.status, 200);
  const pluginEvents = (await resPlugin.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(pluginEvents.at(-1).type, "finished");
  assert.match(JSON.stringify(requests.at(-1).messages), /Always verify carefully/);
  assert.equal(requests.at(-1).messages.at(-1).content, "focus on edge cases");

  const resSolo = await send("/api/run", "POST", { session: session.id, prompt: "@solo inspect" });
  assert.equal(resSolo.status, 200);
  await resSolo.text();
  assert.match(JSON.stringify(requests.at(-1).messages), /Use solo helper mode/);
  assert.equal(requests.at(-1).messages.at(-1).content, "inspect");

  const resPlain = await send("/api/run", "POST", { session: session.id, prompt: "@nobody hello" });
  assert.equal(resPlain.status, 200);
  await resPlain.text();
  assert.equal(requests.at(-1).messages.at(-1).content, "@nobody hello");
});

test("history keeps portable IDs stable and pairs deterministic replacements without collisions", () => {
  const ids = ["history-0-1", "invalid.id", "same", "same", "a".repeat(65), "ok_-9"];
  const messages = [
    { role: "assistant", content: "", tool_calls: ids.map(id => ({ id, name: "readFile", args: {} })) },
    ...ids.map(id => ({ role: "tool", content: "ok", tool_call_id: id })),
  ];
  const [assistant, ...results] = sessionHistory(messages);
  const sent = assistant.toolCalls.map(call => call.id);
  assert.equal(new Set(sent).size, ids.length);
  assert.ok(sent.every(id => /^[A-Za-z0-9_-]{1,64}$/.test(id)));
  assert.deepEqual([sent[0], sent[2], sent[5]], [ids[0], ids[2], ids[5]]);
  assert.deepEqual(results.map(result => result.toolCallId), sent);
  assert.deepEqual(sessionHistory(messages), [assistant, ...results]);
});
