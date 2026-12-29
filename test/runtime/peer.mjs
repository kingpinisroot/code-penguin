import { createInterface } from "node:readline";
import { appendFileSync, existsSync } from "node:fs";
import assert from "node:assert/strict";

const acp = process.argv[2] === "acp";
const send = (payload) => console.log(JSON.stringify(acp ? { jsonrpc: "2.0", ...payload } : payload));
const threadId = "thread";
const turnId = "current";
const emit = (method, params) => send({ method, params: { threadId, turnId, ...params } });
const update = (sessionUpdate, data) => emit("session/update", { sessionId: threadId, update: { sessionUpdate, ...data } });
let promptId;
const toolCalls = {};
// Delegation tool calls: the active turn, a namespaced call, an unknown tool and a stale turn.
const TOOL_CALLS = {
  capabilities: { tool: "orchestrator_capabilities", arguments: { search: "fixture" } },
  delegate: { tool: "delegate_task", arguments: { task: "Summarize a.txt" } },
  failed: { tool: "delegate_task", arguments: { task: "fail" } },
  namespaced: { tool: "delegate_task", namespace: "other", arguments: { task: "x" } },
  unknown: { tool: "run_shell", arguments: { command: "true" } },
  stale: { tool: "delegate_task", turnId: "stale", arguments: { task: "x" } },
};
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id, result } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (!acp && method === "initialize" && params.capabilities) appendFileSync("initialize.jsonl", JSON.stringify(params) + "\n");
  if (!acp && method === "thread/start" && params.dynamicTools) appendFileSync("thread-start.jsonl", JSON.stringify(params) + "\n");
  if (method === "initialize") reply(acp ? { protocolVersion: 1, agentCapabilities: {
    sessionCapabilities: { resume: {}, close: {} }, mcpCapabilities: { http: true },
  } } : {});
  else if (method === "account/read" || method === "thread/unsubscribe") reply({});
  else if (method === "model/list") reply({ data: [{ model: "fixture", isDefault: true, inputModalities: ["text"] },
    { model: "fixture-fast", inputModalities: ["text"], serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }] }] });
  else if (method === "thread/start" || method === "thread/resume") {
    assert.equal(params.threadId ?? threadId, threadId);
    if (!acp) appendFileSync("thread-options.jsonl", JSON.stringify({ method, ...params, dynamicTools: undefined, tmpdir: process.env.TMPDIR }) + "\n");
    if (params.permissions) {
      // A permission profile, as Codex reports it. An `old-codex` file imitates a Codex that ignores the field,
      // an `other-root` file one that reports a different workspace root.
      assert.equal(params.sandbox, undefined, "a profile cannot be combined with sandbox");
      const definition = params.config?.permissions?.[params.permissions];
      assert.ok(definition, "the profile is defined in the thread config");
      reply({ thread: { id: threadId }, ...(existsSync("old-codex") ? {} : {
        activePermissionProfile: { id: params.permissions, extends: definition.extends } }),
      runtimeWorkspaceRoots: existsSync("other-root") ? ["/"] : params.runtimeWorkspaceRoots ?? [],
      sandbox: { type: definition.extends === ":read-only" ? "readOnly" : "workspaceWrite", writableRoots: [] } });
    } else reply({ thread: { id: threadId }, sandbox: { type: { "read-only": "readOnly", "workspace-write": "workspaceWrite",
      "danger-full-access": "dangerFullAccess" }[params.sandbox] } });
  } else if (method === "session/new" || method === "session/resume") {
    assert.equal(params.sessionId ?? threadId, threadId);
    const currentModeId = process.argv.includes("--disable-sandbox") ? "allowAll" : "promptUnmatched";
    const modes = process.env.MUSE_LOGIN === "0" ? { currentModeId, availableModes: [{ id: currentModeId }] } : undefined;
    reply({ sessionId: threadId, modes });
  } else if (method === "session/close") {
    appendFileSync("closed", "closed\n");
    reply({});
  } else if (method === "turn/start" || method === "session/prompt") {
    const input = acp ? params.prompt : params.input;
    const prompt = input[0].text;
    if (prompt.startsWith("Runtime handoff.")) {
      appendFileSync("handoffs.jsonl", JSON.stringify({ acp, input }) + "\n");
      if (prompt.includes("reject-handoff")) process.exit(2);
    }
    promptId = id;
    if (!acp) {
      if (prompt === "schema") appendFileSync("turn.json", JSON.stringify(params));
      for (const item of input) assert.deepEqual(item.text_elements, []);
      emit("turn/started", { turn: { id: "stale" } });
      emit("turn/completed", { turn: { id: "stale", status: "failed" } });
      reply({ turn: { id: turnId } });
      emit("item/agentMessage/delta", { turnId: "stale", delta: "WRONG" });
      emit("item/reasoning/textDelta", { itemId: "r", delta: "thinking" });
      emit("thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 10, outputTokens: 6,
        cachedInputTokens: 4, reasoningOutputTokens: 2, totalTokens: 16 } } });
      emit("item/agentMessage/delta", { itemId: "m", delta: input[1]?.text || "answer" });
    } else {
      update("agent_thought_chunk", { content: { type: "text", text: "thinking" } });
      update("usage_update", { used: 10, size: 20 });
      update("agent_message_chunk", { content: { type: "text", text: "answer" } });
    }
    if (prompt === "disconnect") {
      console.error("fixture disconnected password=private-diagnostic");
      console.error("x".repeat(9000));
      process.exit(2);
    }
    if (prompt === "wait") continue;
    if (!acp && prompt === "orchestrator") {
      appendFileSync("orchestrator-input.jsonl", JSON.stringify(input) + "\n");
      for (const [name, call] of Object.entries(TOOL_CALLS)) {
        send({ id: `tool:${name}`, method: "item/tool/call", params: { threadId, turnId, callId: `call-${name}`, ...call } });
      }
      continue;
    }
    if (prompt === "interactive") {
      send({ id: "ask", method: "item/tool/requestUserInput", params: { threadId, turnId,
        questions: [{ id: "q", question: "Which?", header: "Choice", options: null }] } });
      send({ id: "form", method: "mcpServer/elicitation/request", params: { threadId, turnId: null,
        serverName: "fixture", mode: "form", message: "Proceed?", requestedSchema: { type: "object" } } });
      continue;
    }
    if (prompt === "always" || prompt === "remember") {
      send({ id: prompt, method: "session/request_permission", params: { sessionId: threadId,
        toolCall: { kind: "edit", locations: [{ path: "/outside" }] },
        options: [{ kind: "allow_always", optionId: "allow" }, { kind: "reject_always", optionId: "deny" }] } });
      continue;
    }
    if (acp) reply({ stopReason: prompt === "fail" ? "refusal" : "end_turn" });
    else emit("turn/completed", { turn: { id: turnId, status: prompt === "fail" ? "failed" : "completed",
      error: prompt === "fail" ? { message: "fixture error token=secret-error-value" } : null } });
  } else if (method === "turn/interrupt") {
    reply({});
    emit("turn/completed", { turn: { id: turnId, status: "interrupted" } });
  } else if (method === "session/cancel") send({ id: promptId, result: { stopReason: "cancelled" } });
  else if (id === "always" || id === "remember") {
    assert.equal(result.outcome.optionId, id === "remember" ? "allow" : "deny");
    send({ id: promptId, result: { stopReason: "end_turn" } });
  } else if (typeof id === "string" && id.startsWith("tool:")) {
    toolCalls[id.slice(5)] = result;
    if (Object.keys(toolCalls).length === Object.keys(TOOL_CALLS).length) {
      appendFileSync("tool-calls.json", JSON.stringify(toolCalls));
      emit("turn/completed", { turn: { id: turnId, status: "completed" } });
    }
  } else if (id === "ask") assert.deepEqual(result, { answers: { q: { answers: ["blue"] } } });
  else if (id === "form") {
    assert.deepEqual(result, { action: "accept", content: { yes: true }, _meta: null });
    emit("turn/completed", { turn: { id: turnId, status: "completed" } });
  }
}
