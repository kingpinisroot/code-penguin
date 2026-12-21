// A Claude Code stream-json peer for tests: `claude -p --input-format stream-json ...`.
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const flag = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const sessionId = flag("--session-id") ?? flag("--resume");
const send = (frame) => console.log(JSON.stringify(frame));
const mcpConfig = flag("--mcp-config");
appendFileSync(".claude-peer.jsonl", JSON.stringify({ args, cwd: process.cwd(),
  env: Object.keys(process.env).filter((name) => /^(ANTHROPIC|OPENCODE|CLAUDE_CODE|OPENAI|AWS|PENGUIN)_/.test(name)),
  ...(mcpConfig ? { mcp: { file: mcpConfig, mode: statSync(mcpConfig).mode & 0o777, directoryMode: statSync(dirname(mcpConfig)).mode & 0o777,
    content: JSON.parse(readFileSync(mcpConfig, "utf8")) } } : {}) }) + "\n");
const base = { session_id: sessionId, parent_tool_use_id: null };
const usage = { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: 6, output_tokens_details: { thinking_tokens: 2 } };
const result = (extra) => send({ type: "result", subtype: "success", is_error: false, session_id: sessionId, stop_reason: "end_turn",
  usage, modelUsage: { "fixture-claude": { contextWindow: 200000 } }, ...extra });
let waiting = false;
let initialized = 0;
const pending = new Map();

function stream(event) { send({ type: "stream_event", event, ...base }); }
function answer(prompt) {
  stream({ type: "message_start", message: { id: "m1", model: "fixture-claude", usage } });
  stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
  stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "thinking" } });
  send({ type: "assistant", message: { id: "m1", model: "fixture-claude", content: [{ type: "thinking", thinking: "thinking" }] }, ...base });
  stream({ type: "content_block_stop", index: 0 });
  stream({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
  stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ans" } });
  stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "wer" } });
  // The full frame repeats the streamed block and must not duplicate it.
  send({ type: "assistant", message: { id: "m1", model: "fixture-claude", content: [{ type: "text", text: "answer" }] }, ...base });
  stream({ type: "content_block_stop", index: 1 });
  stream({ type: "message_delta", usage });
}

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") {
    if (frame.request.subtype === "initialize") {
      if (process.cwd().endsWith("unsigned")) {
        send({ type: "control_response", response: { subtype: "error", request_id: frame.request_id, error: "Not logged in. Run claude auth login" } });
      } else {
        send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {
          // The credit check ends after the first answer, as in the real CLI.
          ...(process.cwd().endsWith("credits") ? initialized++ ? { fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" }
            : { fast_mode_state: "on" } : {}), models: [
          { value: "default", resolvedModel: "fixture-opus", displayName: "Default (recommended)", supportedEffortLevels: ["low", "high"] },
          { value: "opus", resolvedModel: "fixture-opus", displayName: "Fixture Opus", supportedEffortLevels: ["low", "high"], supportsFastMode: true },
          { value: "haiku", resolvedModel: "fixture-haiku", displayName: "Fixture Haiku" },
        ], account: { email: "private@example.test" } } } });
      }
    } else if (frame.request.subtype === "interrupt") {
      send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {} } });
      if (waiting) result({ subtype: "error_during_execution", is_error: true });
    }
    continue;
  }
  if (frame.type === "control_response") {
    const id = frame.response.request_id;
    const resolve = pending.get(id);
    pending.delete(id);
    resolve?.(frame.response);
    continue;
  }
  if (frame.type !== "user") continue;
  appendFileSync(".claude-messages.jsonl", JSON.stringify(frame.message.content.map(({ text }) => text)) + "\n");
  // Answer asynchronously so control responses can still be read.
  void turn(frame.message.content[0].text);
}

async function turn(prompt) {
  send({ type: "system", subtype: "init", cwd: process.cwd(), session_id: sessionId, model: "fixture-claude" });
  if (prompt === "disconnect") {
    console.error("fixture disconnected password=private-diagnostic");
    console.error("x".repeat(9000));
    process.exit(2);
  }
  answer(prompt);
  if (prompt === "wait") { waiting = true; return; }
  if (prompt === "fail") { result({ subtype: "error_during_execution", is_error: true, errors: ["fixture error token=secret-error-value"] }); return; }
  if (prompt === "unsigned") { result({ subtype: "success", is_error: true, result: "Not logged in · Please run /login" }); return; }
  if (prompt === "tools") {
    const ask = (id, request) => new Promise((resolve) => {
      pending.set(id, resolve);
      send({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", ...request } });
    });
    send({ type: "assistant", message: { id: "m2", content: [
      { type: "tool_use", id: "t-edit", name: "Edit", input: { file_path: `${process.cwd()}/a.txt` } },
      { type: "tool_use", id: "t-bash", name: "Bash", input: { command: "ls" } },
      { type: "tool_use", id: "t-sub", name: "Task", input: { subagent_type: "explorer" } },
    ] }, ...base });
    send({ type: "assistant", message: { id: "s1", content: [{ type: "text", text: "SUBAGENT TEXT" },
      { type: "tool_use", id: "t-nested", name: "Read", input: { file_path: `${process.cwd()}/b.txt` } }] },
      session_id: sessionId, parent_tool_use_id: "t-sub" });
    const decisions = await Promise.all([
      ask("p-edit", { tool_name: "Edit", input: { file_path: `${process.cwd()}/a.txt` }, tool_use_id: "t-edit" }),
      ask("p-outside", { tool_name: "Edit", input: { file_path: "/etc/passwd" }, tool_use_id: "t-outside" }),
      ask("p-bash", { tool_name: "Bash", input: { command: "ls" }, blocked_path: process.cwd(), tool_use_id: "t-bash" }),
    ]);
    appendFileSync("decisions.jsonl", JSON.stringify(decisions.map((item) => item.response?.behavior ?? item.subtype)) + "\n");
    send({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "t-edit", content: "edited" },
      { type: "tool_result", tool_use_id: "t-bash", content: [{ type: "text", text: "denied" }], is_error: true },
    ] }, tool_result_meta: [{ id: "t-bash", permission_decision: { decision: "reject" } }], ...base });
    send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t-nested", content: "nested" }] },
      session_id: sessionId, parent_tool_use_id: "t-sub" });
    send({ type: "control_request", request_id: "unknown", request: { subtype: "mystery" } });
  }
  if (prompt === "workflow" || prompt === "workflow-quiet") {
    // As Claude Code 2.1.353 reports it: the turn ends while the workflow runs, its outcome starts another turn.
    const task = { task_id: "w1", tool_use_id: "t-flow" };
    send({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "w1", task_type: "local_workflow" },
      { task_id: "b1", task_type: "local_bash" }] });
    send({ type: "system", subtype: "task_started", ...task, task_type: "local_workflow", workflow_name: "review-all", description: "Review every file" });
    result({ result: "answer" });
    setTimeout(() => {
      send({ type: "system", subtype: "task_progress", ...task, description: "Review: a.txt" });
      send({ type: "system", subtype: "task_progress", ...task, description: "Review: a.txt" });
      send({ type: "control_request", request_id: "p-agent", request: { subtype: "can_use_tool", tool_name: "Write",
        input: { file_path: "/etc/passwd" }, agent_id: "agent-1" } });
      pending.set("p-agent", (reply) => {
        appendFileSync("decisions.jsonl", JSON.stringify([reply.response?.behavior]) + "\n");
        send({ type: "system", subtype: "task_notification", ...task, status: "completed", summary: "2 agents finished" });
        // A shell command that keeps running, such as a dev server, does not hold the turn.
        send({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash" }] });
        if (prompt === "workflow-quiet") return;
        send({ type: "system", subtype: "init", cwd: process.cwd(), session_id: sessionId, model: "fixture-claude" });
        send({ type: "assistant", message: { id: "m9", content: [{ type: "text", text: "All reviewed." }] }, ...base });
        result({ result: "All reviewed." });
      });
    }, 30);
    return;
  }
  if (prompt === "helper") {
    send({ type: "assistant", message: { id: "m3", content: [
      { type: "tool_use", id: "t-helper", name: "Agent", input: { subagent_type: "reviewer", description: "Review a.txt", prompt: "Review it" } },
    ] }, ...base });
    send({ type: "assistant", message: { id: "h1", content: [{ type: "text", text: "HELPER " },
      { type: "tool_use", id: "t-helper-read", name: "Read", input: { file_path: `${process.cwd()}/a.txt` } }] },
      session_id: sessionId, parent_tool_use_id: "t-helper" });
    // A cumulative snapshot of the same helper message must not repeat its text.
    send({ type: "assistant", message: { id: "h1", content: [{ type: "text", text: "HELPER DONE" }] },
      session_id: sessionId, parent_tool_use_id: "t-helper" });
    send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t-helper-read", content: "contents" }] },
      session_id: sessionId, parent_tool_use_id: "t-helper" });
    send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t-helper", content: "Looks good." }] }, ...base });
  }
  result({});
}
