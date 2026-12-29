import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startDesktop } from "../../dist/desktop/server.mjs";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

const peer = `import process from "node:process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const acp = process.argv[2] === "acp";
const wire = { jsonrpc: "2.0" };
const emit = (message) => console.log(JSON.stringify(acp ? { ...wire, ...message } : message));
const threadId = acp ? "antigravity-1" : "codex-1";
const turnId = "turn-1";
let promptId, waiting = false, resumed = false;
let agyModel = "fixture-agy", agyEffort = "high";
function agyConfig() {
  return [
    { id:"model", category:"model", type:"select", currentValue:agyModel, options:[
      {value:"fixture-agy",name:"Fixture Antigravity"}, {value:"fixture-agy-alt",name:"Fixture Antigravity Alternate"},
    ] },
    { id:"thought_level", category:"thought_level", type:"select", currentValue:agyEffort,
      options:(agyModel === "fixture-agy" ? ["low", "high"] : ["medium"]).map(value => ({value, name:value})) },
  ];
}
function send(method, params) { emit({method, params}); }
function update(sessionUpdate, rest) { send("session/update", {sessionId:threadId, update:{sessionUpdate,...rest}}); }
function finish(id, stopped) {
  if (acp) emit({id, result:{stopReason:stopped ? "cancelled" : "end_turn"}});
  else send("turn/completed", {threadId, turn: {id:turnId, status:stopped ? "interrupted" : "completed"}});
}
const readline = createInterface({input:process.stdin});
for await (const { id, method, params, result } of (async function*() {
  for await (const line of readline) yield JSON.parse(line);
})()) {
  if (method === "initialize") {
    if (acp && !process.argv.includes("--sandbox")) process.exit(2);
    emit({id,result:acp ? {protocolVersion:1, agentCapabilities:{sessionCapabilities:{resume:{}},promptCapabilities:{image:true},mcpCapabilities:{http:true}}} : {}});
  } else if (method === "account/read") {
    emit({id,result:{requiresOpenaiAuth:true, account:process.cwd().includes("unsigned") ? null : {type:"chatgpt"}}});
  } else if (method === "model/list") {
    emit({id,result:{data:[
      {model:"fixture-codex",displayName:"Fixture Codex",isDefault:true,supportedReasoningEfforts:[{reasoningEffort:"low"}],defaultReasoningEffort:"low"},
      {model:"fixture-compact",displayName:"Fixture Compact",supportedReasoningEfforts:[]},
    ]}});
  } else if (method === "thread/start" || method === "thread/resume") {
    // Read Only and Workspace Write select Penguin's permission profile instead of a sandbox mode.
    const profile = params.permissions === "code-penguin-read-only" ? "read-only" : params.permissions === "code-penguin-workspace" ? "workspace-write" : undefined;
    if ((params.permissions ? !profile || params.sandbox : !["workspace-write", "read-only", "danger-full-access"].includes(params.sandbox)) ||
        params.approvalPolicy !== "never" ||
        params.approvalsReviewer !== "user" || process.env.OPENAI_API_KEY) process.exit(3);
    resumed = method === "thread/resume";
    if (resumed && params.threadId !== threadId) process.exit(4);
    const mode = profile ?? params.sandbox;
    emit({id,result:{thread:{id:threadId},model:"fixture-codex",sandbox:{type:mode === "read-only" ? "readOnly" : mode === "danger-full-access" ? "dangerFullAccess" : "workspaceWrite"},
      ...(profile ? {activePermissionProfile:{id:params.permissions},runtimeWorkspaceRoots:params.runtimeWorkspaceRoots} : {})}});
  } else if (method === "session/new" || method === "session/resume") {
    // A chat run's delegation server is a loopback endpoint with its own bearer token.
    const delegation = params.mcpServers.filter(({ name }) => name === "penguin_orchestrator");
    if (delegation.length) appendFileSync(".delegation-servers", method + "\\n");
    if (delegation.length > 1 || (delegation.length &&
        (!/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/api\\/internal\\/orchestrator-mcp$/.test(delegation[0].url) ||
        !/^Bearer [a-f0-9]{64}$/.test(delegation[0].headers[0]?.value)))) process.exit(12);
    const servers = params.mcpServers.filter(({ name }) => name !== "penguin_orchestrator");
    const [server] = servers;
    if (servers.length !== 1 || server.name !== "selected" || server.type !== "http" ||
        server.url !== "https://example.test/selected" || server.headers[0]?.name !== "Authorization" ||
        server.headers[0]?.value !== "Bearer fixture-mcp-secret") process.exit(5);
    resumed = method === "session/resume";
    if (resumed && params.sessionId !== threadId) process.exit(6);
    emit({id,result:{sessionId:threadId,models:{currentModelId:agyModel},configOptions:agyConfig()}});
  } else if (method === "session/set_config_option" && acp) {
    if (params.configId === "model") {
      agyModel = params.value;
      agyEffort = "medium";
    } else if (params.configId === "thought_level") agyEffort = params.value;
    emit({id,result:{configOptions:agyConfig()}});
  } else if (method === "turn/start" || method === "session/prompt") {
    const input = (acp ? params.prompt : params.input)[0].text;
    promptId = id;
    waiting = input === "Stop";
    if (acp && input === "Set reasoning" && (agyModel !== "fixture-agy" || agyEffort !== "low")) process.exit(10);
    if (!acp) {
      if (input === "Approve" && params.effort !== "low") process.exit(9);
      emit({id,result:{turn:{id:turnId}}});
      send("turn/started",{threadId,turn:{id:turnId}});
    }
    const saved = resumed ? "Resumed existing thread." : "Opened new thread.";
    if (acp) {
      update("agent_thought_chunk", {content:{type:"text",text:"Summary only."}});
      if (input === "Redact") {
        update("agent_thought_chunk", {content:{type:"text",text:" Bearer fixture-mcp-"}});
        update("agent_thought_chunk", {content:{type:"text",text:"secret"}});
      }
      update("usage_update", {used:250,size:1000});
      update("agent_message_chunk", {content:{type:"text",text:saved}});
      if (waiting) continue;
      emit({id:"agy-approval",method:"session/request_permission",params:{sessionId:threadId,toolCall:{title:"Check fixture",rawInput:{action:"fixture"}},options:[
        {optionId:"allow", kind:"allow_once"}, {optionId:"deny", kind:"reject_once"},
      ]}});
    } else {
      send("item/reasoning/summaryTextDelta",{threadId,turnId,delta:"Summary only."});
      send("thread/tokenUsage/updated", {threadId,turnId,tokenUsage:{last:{inputTokens:250,outputTokens:20,totalTokens:270},modelContextWindow:1000}});
      send("item/agentMessage/delta",{threadId,turnId,itemId:"answer",delta:saved});
      if (input === "Disconnect") process.exit(1);
      if (waiting) continue;
      if (input === "Approve") {
        send("item/started",{threadId,turnId,item:{type:"fileChange",id:"edit",changes:[{path:"draft.txt"}]}});
        emit({id:"file-approval",method:"item/fileChange/requestApproval",params:{threadId,turnId,itemId:"edit"}});
      } else {
        emit({id:"outside-approval",method:"item/commandExecution/requestApproval",params:{threadId,turnId,command:"fixture"}});
      }
    }
  } else if (method === "turn/steer") {
    if (params.threadId !== threadId || params.expectedTurnId !== turnId) process.exit(11);
    send("item/agentMessage/delta",{threadId,turnId,itemId:"steer",delta:" Steered guidance."});
    emit({id,result:{turnId}});
  } else if (method === "thread/unsubscribe") {
    emit({id,result:{status:"unsubscribed"}});
  } else if (method === "turn/interrupt" || method === "session/cancel") {
    if (!waiting) process.exit(7);
    if (!acp) emit({id,result:{}});
    finish(promptId,true);
  } else if (id === "agy-approval") {
    update("tool_call_update",{toolCallId:"checked",title:"Check fixture",status:"completed",content:[{type:"content",content:{type:"text",text:result.outcome.optionId + " Bearer fixture-mcp-secret"}}]});
    finish(promptId,false);
  } else if (id === "file-approval") {
    send("item/completed",{threadId,turnId,item:{type:"fileChange",id:"edit",status:result.decision,aggregatedOutput:"Approved file change."}});
    finish(promptId,false);
  } else if (id === "outside-approval") {
    if (result.decision !== "decline") process.exit(8);
    finish(promptId,false);
  }
}
`;

test("desktop creates, resumes, approves and cancels independent Codex and Antigravity conversations", { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "penguin-external-runtime-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const bin = join(root, "bin");
  const fixture = join(root, "peer.mjs");
  const unsigned = join(root, "unsigned");
  await Promise.all([mkdir(home), mkdir(workspace), mkdir(bin), mkdir(unsigned), writeFile(fixture, peer)]);
  const old = { PATH: process.env.PATH, PENGUIN_HOME: process.env.PENGUIN_HOME, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  Object.assign(process.env, { PATH: `${bin}:${old.PATH}`, PENGUIN_HOME: home, OPENAI_API_KEY: "fixture-private" });
  t.after(async () => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { force: true, recursive: true });
  });
  for (const command of ["codex", "agy"]) {
    await writeFile(join(bin, command), nodeLauncher(fixture), { mode: 0o700 });
  }
  const projects = [
    { id: "fixture", workspace, name: "Fixture", sources: [] },
    { id: "unsigned", workspace: unsigned, name: "Unsigned", sources: [] },
  ];
  const { url, server } = await startDesktop({ cwd: workspace, preferences: {
    get: () => ({ projects, activeProjectId: "fixture", mcp: {
      selected: { transport: "http", url: "https://example.test/selected", authType: "bearer", authToken: "encrypted-fixture", shareWithAntigravity: true },
      disabled: { transport: "http", url: "https://example.test/disabled", shareWithAntigravity: true, disabled: true },
      unassigned: { transport: "http", url: "https://example.test/unassigned" },
    } }),
    mcpAuthToken: async (name) => name === "selected" ? "fixture-mcp-secret" : undefined,
  } });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const request = (path, body) => fetch(new URL(path, url), {
    method: body === undefined ? "GET" : path.endsWith("/permission") ? "PATCH" : "POST",
    headers: { Origin: new URL(url).origin, "Content-Type": "application/json", "X-Penguin-Token": new URL(url).hash.slice(1) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const run = async (input, control) => {
    const response = await request("/api/run", { projectId: "fixture", ...input });
    assert.equal(response.status, 200, response.status === 200 ? undefined : await response.text());
    const events = [];
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line);
        events.push(event);
        await control?.(event, events);
      }
    }
    return events;
  };
  const idOf = (events) => events.find(({ type }) => type === "session")?.data;
  const runtimes = await (await request("/api/runtimes")).json();
  assert.deepEqual(runtimes.runtimes.map(({ id }) => id), ["codex", "antigravity", "opencode", "claude", "muse"]);
  assert.deepEqual(runtimes.runtimes.slice(0, 2).map(({ installed }) => installed), [true, true]);
  assert.deepEqual(runtimes.descriptors.map(({ id, label, modelSource, mcp }) => [id, label, modelSource, mcp]), [
    ["penguin", "Penguin", "provider", "local"], ["codex", "Codex", "catalog", "vendor"],
    ["antigravity", "Antigravity", "catalog", "shared-https"], ["opencode", "OpenCode", "catalog", "shared-https"],
    ["claude", "Claude Code", "catalog", "vendor"], ["muse", "Muse Code", "catalog", "shared-https"]]);
  const inventory = await (await request("/api/capabilities?runtime=antigravity&projectId=fixture")).text();
  assert.doesNotMatch(inventory, /encrypted-fixture|fixture-mcp-secret|unassigned|disabled/);
  assert.deepEqual(JSON.parse(inventory).entries.map(({ id }) => id), ["mcp:selected"]);
  const availableModels = await (await request("/api/runtimes/codex/models?projectId=fixture")).json();
  assert.deepEqual(availableModels.models.map(({ id, efforts }) => [id, efforts]), [["fixture-codex", ["low"]], ["fixture-compact", []]]);
  const invalidEffort = await run({ runtime: "codex", prompt: "Check", runtimeSelection: { model: "fixture-compact", effort: "high" } });
  assert.match(invalidEffort.find(({ type }) => type === "error").data, /does not advertise/);
  assert.equal(idOf(invalidEffort), undefined);
  const noAccount = await run({ projectId: "unsigned", runtime: "codex", prompt: "Check", permissionPreset: "read-only" });
  assert.match(noAccount.find(({ type }) => type === "error").data, /codex login/);
  assert.equal(idOf(noAccount), undefined);

  for (const [runtime, permissionPreset] of [["codex", "workspace-write"], ["antigravity", "custom"]]) {
    const runtimeSelection = runtime === "codex" ? { model: "fixture-codex", effort: "low" } : undefined;
    let runId;
    const first = await run({ prompt: "Approve", runtime, permissionPreset, runtimeSelection }, async ({ type, data }) => {
      if (type === "started") runId = data.id;
      if (type === "message_start") {
        // Steering is a Codex App Server capability; ACP has no equivalent.
        const steered = await request("/api/steer", { id: runId, text: "Focus on the failing test." });
        assert.equal(steered.status, runtime === "codex" ? 200 : 400);
      }
      if (type !== "approval") return;
      assert.equal((await request("/api/approval", { id: data.id, allow: true })).status, 200);
    });
    assert.equal(first.at(-1).data.code, 0, JSON.stringify(first));
    // Codex still asks for file-change approval; Antigravity's request is
    // answered by the selected permission preset.
    if (runtime === "codex") assert.ok(first.some(({ type }) => type === "approval"));
    assert.doesNotMatch(JSON.stringify(first), /fixture-mcp-secret/);
    const session = idOf(first);
    const reloaded = await (await request(`/api/sessions/${session}`)).json();
    assert.equal(reloaded.runtime, runtime);
    assert.deepEqual(reloaded.settings.runtimeSelection, runtimeSelection);
    assert.match(reloaded.timeline.find(({ role }) => role === "assistant").content, /Opened new thread\./);
    if (runtime === "codex") assert.match(reloaded.timeline.find(({ role }) => role === "assistant").content, /Steered guidance\./);
    assert.equal(reloaded.timeline.find(({ role }) => role === "assistant").reasoning, "Summary only.");
    assert.ok(reloaded.timeline.some(({ role }) => role === "tool"));
    assert.deepEqual(reloaded.timeline.filter(({ role }) => role !== "tool").map(({ actions }) => actions), [["copy"], ["copy"]]);
    assert.doesNotMatch(JSON.stringify(reloaded.events), /threadId/);
    if (runtime === "codex") {
      assert.equal((await request(`/api/sessions/${session}/permission`, { preset: "read-only" })).status, 200);
      assert.equal((await (await request(`/api/sessions/${session}`)).json()).settings.permissionPreset, "read-only");
    }
    const resumed = await run({ prompt: "Resume", session }, async ({ type, data }) => {
      if (type === "approval") assert.equal((await request("/api/approval", { id: data.id, allow: false })).status, 200);
    });
    assert.equal(resumed.at(-1).data.code, 0);
    assert.ok(resumed.some(({ type, data }) => type === "message" && data.content === "Resumed existing thread."));
    assert.ok(resumed.some(({ type, data }) => type === "model_usage" && data.contextTokens === 250 && data.contextWindow === 1000));
    if (runtime === "antigravity") {
      assert.deepEqual(reloaded.settings.runtimeConfiguration.efforts.map(({ id }) => id), ["low", "high"]);
      const approveIfNeeded = async ({ type, data }) => {
        if (type === "approval") await request("/api/approval", { id: data.id, allow: false });
      };
      const effort = await run({ prompt: "Set reasoning", session,
        runtimeSelection: {model:"fixture-agy",effort:"low"} }, approveIfNeeded);
      assert.equal(effort.at(-1).data.code, 0);
      const switched = await run({ prompt: "Switch model", session,
        runtimeSelection: {model:"fixture-agy-alt",effort:"default"} }, approveIfNeeded);
      assert.equal(switched.at(-1).data.code, 0);
      const settings = (await (await request(`/api/sessions/${session}`)).json()).settings;
      assert.deepEqual(settings.runtimeConfiguration.efforts.map(({ id }) => id), ["medium"]);
      assert.equal(settings.runtimeConfiguration.effort, "medium");
      const unsupported = await run({ prompt: "Unsupported effort", session, runtimeSelection: {model:"fixture-agy-alt",effort:"high"} });
      assert.equal(unsupported.at(-1).data.code, 1);
      assert.match(unsupported.find(({ type }) => type === "error").data, /does not advertise/);
      assert.equal(idOf(unsupported), undefined);
      const redacted = await run({ prompt: "Redact", session }, async ({ type, data }) => {
        if (type === "approval") await request("/api/approval", { id: data.id, allow: false });
      });
      assert.equal(redacted.at(-1).data.code, 0);
      assert.doesNotMatch(JSON.stringify(redacted), /fixture-mcp-/);
      // Streamed reasoning: `text` replaces what is shown, `delta` trims optional tail and appends.
      const streamedReasoning = redacted.filter(({ type }) => type === "message_reasoning")
        .reduce((shown, { data }) => typeof data.text === "string" ? data.text
          : (data.trim ? shown.slice(0, Math.max(0, shown.length - data.trim)) : shown) + (data.delta ?? ""), "");
      assert.match(streamedReasoning, /\[redacted\]/);
      assert.doesNotMatch(streamedReasoning, /fixture-mcp-secret/);
    }
    const stopped = await run({ prompt: "Stop", session }, async ({ type }, events) => {
      if (type === "message_delta") {
        assert.equal((await request(`/api/sessions/${session}/runtime`, { runtime: "penguin" })).status, 409);
        const { data } = events.find(({ type: name }) => name === "started");
        assert.equal((await request("/api/stop", { id: data.id })).status, 200);
      }
    });
    assert.deepEqual(stopped.at(-1).data, { code: 0, stopped: true });
    assert.equal(stopped.filter(({ type }) => type === "finished").length, 1);
    assert.ok(!stopped.some(({ type }) => type === "error"));
    assert.ok(stopped.some(({ type, data }) => type === "message" && data.reasoning === "Summary only."));
    // Continuing cannot change runtimes; a normal prompt would hand off (tested in test/desktop/handoff-run.test.mjs).
    assert.equal((await request("/api/run", { runtime: "penguin", session, continueSession: true })).status, 400);
    if (runtime === "codex") {
      const crashed = await run({ prompt: "Disconnect", session });
      assert.equal(crashed.at(-1).data.code, 1);
      const repeat = await run({ prompt: "Disconnect", session }, async ({ type, data }) => {
        if (type === "approval") await request("/api/approval", { id: data.id, allow: false });
      });
      assert.equal(repeat.at(-1).data.stopped, true);
      assert.ok(repeat.some(({ type, data }) => type === "approval" && data.tool === "Repeat interrupted request"));
      assert.equal(idOf(repeat), undefined);
      // Full Access repeats without the prompt but still shows the notice.
      const permission = `/api/sessions/${session}/permission`;
      assert.equal((await request(permission, { preset: "full-access", confirmFullAccess: true })).status, 200);
      const repeatFull = await run({ prompt: "Disconnect", session }, async ({ type, data }) => {
        assert.ok(type !== "approval", `unexpected approval: ${data?.tool}`);
      });
      assert.ok(repeatFull.some(({ type, data }) => type === "log" && /may have run before disconnecting/.test(data)));
      assert.equal(repeatFull.at(-1).data.code, 1);
      assert.equal((await request(permission, { preset: "read-only" })).status, 200);
      const recovered = await run({ prompt: "Recover", session });
      assert.equal(recovered.at(-1).data.code, 0);
      const route = `/api/sessions/${session}/runtime`;
      assert.equal((await request(route, { runtime: "penguin", permissionPreset: "full-access" })).status, 400);
      const local = await (await request(route, { runtime: "penguin", permissionPreset: "full-access", confirmFullAccess: true })).json();
      assert.equal(local.id, session);
      assert.equal(local.settings.permissionPreset, "full-access");
      assert.equal(local.settings.runtimeSelection, undefined);
      assert.equal((await request(route, { runtime: "antigravity" })).status, 400);
      const selection = { model: "fixture-agy", effort: "low" };
      const target = await (await request(route, { runtime: "antigravity", runtimeSelection: selection, permissionPreset: "read-only" })).json();
      assert.equal(target.id, session);
      assert.deepEqual(target.runtimeSegments.map(({ runtime }) => runtime), ["codex", "penguin", "antigravity"]);
      assert.deepEqual(target.runtimeSegments[0].settings.runtimeSelection, runtimeSelection);
      assert.deepEqual(target.settings.runtimeSelection, selection);
      assert.equal(target.settings.runtimeConfiguration.effort, "low");
      assert.equal(target.settings.permissionPreset, "read-only");
      assert.doesNotMatch(JSON.stringify(target), /threadId|fixture-mcp-secret/);
      const next = await run({ session, prompt: "Set reasoning" });
      assert.equal(next.find(({ type }) => type === "started").data.runtime, "antigravity");
      assert.equal(next.at(-1).data.code, 0);
      assert.ok(next.some(({ type, data }) => type === "message" && data.content === "Resumed existing thread."));
      // Antigravity chat runs reach delegation through the run's loopback MCP server.
      assert.match(await readFile(join(workspace, ".delegation-servers"), "utf8"), /session\/(new|resume)/);
    }
  }
});
