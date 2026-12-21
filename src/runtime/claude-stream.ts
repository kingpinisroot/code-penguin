// Maps Claude Code stream-json frames to runtime events.
//
// Main-thread text streams through `stream_event` partials; full `assistant`
// frames repeat each block and are deduplicated against what streamed for the
// same message. Frames with a `parent_tool_use_id` come from a subagent: their
// tool calls appear as nested activities and their text never joins the answer.
// Task/Agent calls also report helper lifecycle events (agent_started,
// agent_delta, agent_event, agent_finished) for the live activity view.
import type { ResponseMetadata } from "../core/loop.js";
import type { RuntimeActivityDetails } from "../core/tool-display.js";
import { mcpToolName, runtimeActivityDisplay } from "../core/tool-display.js";
import { redactSecretsInString } from "../sessions/index.js";
import type { RuntimeEvent, RuntimeTerminal } from "./agent.js";
import { array, count, object, string, type RpcObject } from "./rpc.js";

export const CLAUDE_SIGN_IN = "Sign in with claude auth login.";
const AUTH_FAILURE = /not logged in|please run \/login|invalid api key|authentication[_ ]?(?:error|failed|required)|oauth token (?:has )?expired|claude auth login/i;

type Activity = Extract<RuntimeEvent, { type: "activity" }>;

/** Display fields for a Claude Code tool call. */
export function claudeToolDetails(name: string, input: RpcObject, nested: { parentToolUseId?: string; agent?: string } = {}): {
  command?: string; details?: RuntimeActivityDetails;
} {
  const extra = { ...(nested.parentToolUseId ? { parentToolUseId: nested.parentToolUseId } : {}), ...(nested.agent ? { agent: nested.agent } : {}) };
  const file = string(input.file_path) || string(input.notebook_path);
  switch (name) {
    case "Bash": return { command: string(input.command) || undefined, ...(Object.keys(extra).length ? { details: extra } : {}) };
    case "Read": return { details: { kind: "read", ...(file ? { paths: [file] } : {}), ...extra } };
    case "Write": case "Edit": case "MultiEdit": case "NotebookEdit":
      return { details: { kind: "fileChange", ...(file ? { paths: [file] } : {}), ...extra } };
    case "Glob": case "Grep": {
      const query = string(input.pattern);
      const where = string(input.path);
      return { details: { kind: "search", ...(query ? { query } : {}), ...(where ? { paths: [where] } : {}), ...extra } };
    }
    case "WebFetch": return { details: { kind: "webSearch", ...(string(input.url) ? { url: string(input.url) } : {}), ...extra } };
    case "WebSearch": return { details: { kind: "webSearch", ...(string(input.query) ? { query: string(input.query) } : {}), ...extra } };
    case "Task": case "Agent":
      return { details: { ...extra, kind: "subagent", agent: string(input.subagent_type) || string(input.description) || "subagent" } };
    default: {
      const mcp = mcpToolName(name);
      if (mcp) return { details: { kind: "mcpToolCall", server: mcp.server, tool: mcp.tool, arguments: input, ...extra } };
      return Object.keys(extra).length ? { details: extra } : {};
    }
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  return array(content).map(object).flatMap((block) => block.type === "text" ? [string(block.text)] : []).join("\n");
}

/** Reported usage of a `result` frame, with the model's context window. */
export function claudeUsage(result: RpcObject, model: string | undefined, context: number | undefined): ResponseMetadata | undefined {
  const usage = object(result.usage);
  const input = count(usage.input_tokens);
  if (input === undefined) return undefined;
  const read = count(usage.cache_read_input_tokens);
  const write = count(usage.cache_creation_input_tokens);
  const output = count(usage.output_tokens);
  const thinking = count(object(usage.output_tokens_details).thinking_tokens);
  const models = object(result.modelUsage);
  const entry = object((model && models[model]) ?? Object.values(models).map(object).find((item) => count(item.contextWindow)));
  return {
    providerId: "claude", providerName: "Claude Code", requestedModel: model, modelSource: "requested",
    contextTokens: context ?? input + (read ?? 0) + (write ?? 0), contextTokensSource: "reported",
    contextWindow: count(entry.contextWindow),
    usage: { reported: { promptTokens: input, completionTokens: output, cachedInputTokens: read, cacheCreationInputTokens: write,
      reasoningOutputTokens: thinking, totalTokens: input + (read ?? 0) + (write ?? 0) + (output ?? 0) }, estimated: {} },
    cache: { ...(read !== undefined ? { readTokens: read } : {}), ...(write !== undefined ? { writeTokens: write } : {}), promptIncludesCache: false },
  };
}

/**
 * The terminal state a `result` frame describes. Error text is redacted; a
 * missing sign-in maps to the login hint.
 */
export function claudeTerminal(result: RpcObject): RuntimeTerminal {
  const subtype = string(result.subtype);
  const errors = array(result.errors).map(string).filter(Boolean).join(" ");
  const detail = redactSecretsInString(`${errors || string(result.result)}`).replace(/[\x00-\x1f]+/g, " ").trim().slice(0, 1000);
  if (subtype === "success" && result.is_error !== true) {
    if (string(result.stop_reason) === "max_tokens") {
      return { state: "failed", code: 1, stopReason: "truncated", limit: { kind: "output", source: "provider", continuable: true } };
    }
    return { state: "completed", code: 0 };
  }
  if (subtype === "error_max_turns") {
    return { state: "failed", code: 1, stopReason: "max-turns", limit: { kind: "turns", source: "provider", continuable: true } };
  }
  if (AUTH_FAILURE.test(detail)) return { state: "failed", code: 1, error: CLAUDE_SIGN_IN };
  if (/prompt is too long|context (?:window|length)/i.test(detail)) {
    return { state: "failed", code: 1, error: detail || "Claude Code reached its context limit.",
      limit: { kind: "context", source: "provider", continuable: false } };
  }
  return { state: "failed", code: 1, error: detail ? `Claude Code could not complete the turn: ${detail}` : "Claude Code could not complete the turn." };
}

interface StreamedBlock { index?: number; type: string; text: string }

interface HelperAgent { name: string; started: number; output: string; tools: Set<string>; finished: boolean }
const HELPER_TOOLS = new Set(["Task", "Agent"]);
const MAX_HELPERS = 64;

/**
 * Stateful frame mapper for one turn. Returns the `system/init` frame for the
 * caller to verify, the `result` frame when the turn ends, and how many
 * workflows and background agents run when that number changes.
 */
export function claudeStream(onEvent: (event: RuntimeEvent) => void) {
  const streamed = new Map<string, StreamedBlock[]>();
  const blocks = new Map<number, { type: string; id?: string; name?: string; json: string }>();
  const tools = new Map<string, { name: string; input: RpcObject; parent?: string; agent?: string }>();
  const agents = new Map<string, string>();
  const helpers = new Map<string, HelperAgent>();
  const helperText = new Map<string, number>();
  let message = "";
  let context: number | undefined;
  let model: string | undefined;
  let answered = false;
  let running = 0;
  let separate = false;

  /** Answer text. A follow-up turn after background work starts a new paragraph. */
  function text(delta: string) {
    if (!delta) return;
    onEvent({ type: "text", delta: separate ? `\n\n${delta}` : delta });
    separate = false;
  }

  /** Workflows and background agents only: a background shell command, such as a dev server, may never end. */
  function backgroundTasks(frame: RpcObject): number {
    running = array(frame.tasks).map(object).filter((task) => /^local_(?:workflow|agent)$/.test(string(task.task_type))).length;
    return running;
  }

  /** A workflow shows as one helper: its phases as progress, its summary as the result. */
  function workflow(frame: RpcObject) {
    const id = string(frame.tool_use_id);
    if (!id) return;
    const key = `${id}:workflow`;
    if (frame.subtype === "task_started" && frame.task_type === "local_workflow") {
      if (helpers.has(key) || helpers.size >= MAX_HELPERS) return;
      const name = redactSecretsInString(string(frame.workflow_name)).slice(0, 100) || "workflow";
      helpers.set(key, { name, started: Date.now(), output: "", tools: new Set(), finished: false });
      lifecycle("agent_started", key, { name, task: redactSecretsInString(string(frame.description)).slice(0, 2000), status: "running",
        startedAt: new Date().toISOString(), runtime: "claude", runtimeLabel: "Claude Code" });
      return;
    }
    const helper = helpers.get(key);
    if (!helper || helper.finished) return;
    if (frame.subtype === "task_progress") {
      const step = redactSecretsInString(string(frame.description)).slice(0, 200);
      if (!step || helper.output.split("\n").includes(step)) return;
      helper.output = `${helper.output}${step}\n`.slice(-16_384);
      lifecycle("agent_delta", key, { text: `${step}\n` });
    } else if (frame.subtype === "task_notification") {
      helper.output = string(frame.summary) || helper.output;
      const status = string(frame.status);
      finishHelper(key, status === "completed" ? "completed" : status === "failed" ? "failed" : "stopped");
    }
  }

  function lifecycle(type: "agent_started" | "agent_delta" | "agent_event" | "agent_finished", id: string, data: RpcObject) {
    // Keyed apart from the Task activity row itself; the event data carries the tool-use ID.
    onEvent({ type: "activity", id: `${id}:agent`, name: type, status: type === "agent_finished" ? string(data.status) || "completed" : "in progress",
      nativeEvent: { type, data: { id, ...data } } });
  }

  function finishHelper(id: string, status: "completed" | "failed" | "stopped", error?: string) {
    const helper = helpers.get(id);
    if (!helper || helper.finished) return;
    helper.finished = true;
    const finished = Date.now();
    lifecycle("agent_finished", id, { name: helper.name, status, summary: redactSecretsInString(helper.output.trim()).slice(0, 4000),
      ...(error ? { error } : {}), toolsUsed: [...helper.tools].slice(0, 20), durationMs: finished - helper.started, hasTranscript: false,
      startedAt: new Date(helper.started).toISOString(), finishedAt: new Date(finished).toISOString(),
      runtime: "claude", runtimeLabel: "Claude Code" });
  }

  function tool(id: string, name: string, input: RpcObject, status: string, parent?: string, extra: Partial<Activity> = {}) {
    const previous = tools.get(id);
    const call = { name: name || previous?.name || "Tool", input: Object.keys(input).length ? input : previous?.input ?? {},
      parent: parent ?? previous?.parent, agent: parent ? agents.get(parent) : previous?.agent };
    tools.set(id, call);
    if (call.name === "Task" || call.name === "Agent") {
      agents.set(id, string(call.input.subagent_type) || string(call.input.description) || "subagent");
    }
    const { command, details } = claudeToolDetails(call.name, call.input, { parentToolUseId: call.parent, agent: call.agent });
    onEvent({ type: "activity", id, name: call.name, status, ...(command ? { command } : {}), ...(details ? { details } : {}), ...extra });
    if (HELPER_TOOLS.has(call.name) && !call.parent) {
      if (!helpers.has(id) && helpers.size < MAX_HELPERS && status === "in progress" && Object.keys(call.input).length) {
        const task = redactSecretsInString(string(call.input.description) || string(call.input.prompt));
        helpers.set(id, { name: agents.get(id) ?? "subagent", started: Date.now(), output: "", tools: new Set(), finished: false });
        lifecycle("agent_started", id, { name: agents.get(id) ?? "subagent", task: task.slice(0, 2000),
          ...(task.length > 2000 ? { taskTruncated: true } : {}), status: "running", startedAt: new Date().toISOString(),
          runtime: "claude", runtimeLabel: "Claude Code" });
      } else if (status !== "in progress") {
        const helper = helpers.get(id);
        if (helper && extra.output && !helper.output) helper.output = extra.output;
        finishHelper(id, status === "completed" ? "completed" : status === "failed" ? "failed" : "stopped",
          status === "completed" ? undefined : status === "declined" ? "The helper agent was declined."
            : extra.output ? redactSecretsInString(extra.output).slice(0, 1000) : undefined);
      }
    } else if (call.parent) {
      const helper = helpers.get(call.parent);
      if (helper && !helper.finished) {
        helper.tools.add(call.name);
        const display = runtimeActivityDisplay({ name: call.name, status, output: extra.output, command, exitCode: extra.exitCode, details });
        lifecycle("agent_event", call.parent, { event: { type: display.status === "running" ? "tool_start"
          : display.status === "completed" ? "tool_end" : "tool_error", data: { id, name: call.name, tool: call.name, display } } });
      }
    }
  }

  function usageFrom(value: unknown) {
    const usage = object(value);
    const input = count(usage.input_tokens);
    if (input !== undefined) {
      context = input + (count(usage.cache_read_input_tokens) ?? 0) + (count(usage.cache_creation_input_tokens) ?? 0);
    }
  }

  function streamEvent(event: RpcObject) {
    const type = string(event.type);
    if (type === "message_start") {
      const started = object(event.message);
      message = string(started.id);
      model = string(started.model) || model;
      blocks.clear();
      usageFrom(started.usage);
    } else if (type === "content_block_start") {
      const index = count(event.index) ?? 0;
      const block = object(event.content_block);
      const kind = string(block.type);
      blocks.set(index, { type: kind, id: string(block.id) || undefined, name: string(block.name) || undefined, json: "" });
      if (kind === "tool_use" && string(block.id)) tool(string(block.id), string(block.name), {}, "in progress");
      if ((kind === "text" || kind === "thinking") && message) {
        const list = streamed.get(message) ?? [];
        list.push({ index, type: kind, text: "" });
        streamed.set(message, list);
      }
    } else if (type === "content_block_delta") {
      const delta = object(event.delta);
      const index = count(event.index) ?? 0;
      const block = blocks.get(index);
      const deltaType = string(delta.type);
      const list = message ? streamed.get(message) : undefined;
      let current: StreamedBlock | undefined;
      for (let i = (list?.length ?? 0) - 1; i >= 0; i--) {
        if (list![i].index === index) { current = list![i]; break; }
      }
      if (deltaType === "text_delta") {
        const value = string(delta.text);
        if (message && !current) {
          const nextList = list ?? [];
          current = { index, type: "text", text: "" };
          nextList.push(current);
          streamed.set(message, nextList);
        }
        if (current?.type === "text") current.text += value;
        answered ||= Boolean(value);
        text(value);
      } else if (deltaType === "thinking_delta") {
        const text = string(delta.thinking);
        if (message && !current) {
          const nextList = list ?? [];
          current = { index, type: "thinking", text: "" };
          nextList.push(current);
          streamed.set(message, nextList);
        }
        if (current?.type === "thinking") current.text += text;
        onEvent({ type: "reasoning", delta: text });
      } else if (deltaType === "input_json_delta" && block) {
        block.json = (block.json + string(delta.partial_json)).slice(0, 1_000_000);
      }
    } else if (type === "content_block_stop") {
      const block = blocks.get(count(event.index) ?? 0);
      if (block?.type === "tool_use" && block.id && block.json) {
        let input: RpcObject = {};
        try { input = object(JSON.parse(block.json)); } catch { /* The full assistant frame carries the input. */ }
        tool(block.id, block.name ?? "", input, "in progress");
      }
    } else if (type === "message_delta") {
      usageFrom(event.usage);
    }
  }

  function assistant(frame: RpcObject, parent: string | undefined) {
    const body = object(frame.message);
    const id = string(body.id);
    const list = id ? (streamed.get(id) ?? []) : [];
    if (id && !streamed.has(id)) streamed.set(id, list);
    const used = new Set<StreamedBlock>();
    for (const [index, block] of array(body.content).map(object).entries()) {
      const kind = string(block.type);
      if (kind === "tool_use" && string(block.id)) {
        tool(string(block.id), string(block.name), object(block.input), "in progress", parent);
      } else if (parent && kind === "text") {
        // A helper's text is its own transcript: forward only what this message block has not sent yet.
        const helper = helpers.get(parent);
        const key = `${parent}:${id}:${index}`;
        const sent = helperText.get(key) ?? 0;
        const value = string(block.text);
        if (!helper || helper.finished || value.length <= sent) continue;
        helperText.set(key, value.length);
        helper.output = (helper.output + value.slice(sent)).slice(-16_384);
        lifecycle("agent_delta", parent, { text: redactSecretsInString(value.slice(sent)) });
      } else if (!parent && (kind === "text" || kind === "thinking")) {
        const full = kind === "text" ? string(block.text) : string(block.thinking);
        if (!full) continue;
        // Message and per-block history: skip what this message already emitted across snapshots.
        const match = list.find((item) => !used.has(item) && item.type === kind
          && (full.startsWith(item.text) || item.text.startsWith(full)));
        let rest = full;
        if (match) {
          used.add(match);
          rest = full.startsWith(match.text) ? full.slice(match.text.length) : "";
          if (full.length > match.text.length) match.text = full;
        } else if (id) {
          const entry: StreamedBlock = { type: kind, text: full };
          list.push(entry);
          used.add(entry);
        }
        if (!rest) continue;
        if (kind === "text") {
          answered = true;
          text(rest);
        } else onEvent({ type: "reasoning", delta: rest });
      }
    }
    if (!parent) {
      usageFrom(body.usage);
      model = string(body.model) || model;
    }
  }

  function user(frame: RpcObject, parent: string | undefined) {
    const meta = new Map(array(frame.tool_result_meta).map(object).map((item) => [string(item.id), object(item.permission_decision)]));
    const extra = object(frame.tool_use_result);
    for (const block of array(object(frame.message).content).map(object)) {
      if (block.type !== "tool_result") continue;
      const id = string(block.tool_use_id);
      if (!id) continue;
      const declined = string(meta.get(id)?.decision) === "reject";
      const previous = tools.get(id);
      const output = resultText(block.content).slice(0, 65_536) || undefined;
      const exit = extra.exitCode ?? extra.exit_code ?? extra.code;
      const details = previous && claudeToolDetails(previous.name, previous.input, { parentToolUseId: previous.parent, agent: previous.agent }).details;
      tool(id, previous?.name ?? "Tool", {}, declined ? "declined" : block.is_error === true ? "failed" : "completed", parent, {
        output,
        ...(previous?.name === "Bash" && Number.isInteger(exit) ? { exitCode: exit as number } : {}),
        ...(details?.kind === "mcpToolCall" && output && block.is_error !== true
          ? { details: { ...details, result: { content: [{ type: "text", text: output }] } } } : {}),
      });
    }
  }

  return {
    /** Handle one frame. Returns the init or result frame when one arrives. */
    frame(frame: RpcObject): { init?: RpcObject; result?: RpcObject; background?: number } {
      const type = string(frame.type);
      const parent = string(frame.parent_tool_use_id) || undefined;
      if (type === "system" && frame.subtype === "init") {
        model = string(frame.model) || model;
        return { init: frame };
      }
      if (type === "system" && frame.subtype === "background_tasks_changed") return { background: backgroundTasks(frame) };
      if (type === "system" && ["task_started", "task_progress", "task_notification"].includes(string(frame.subtype))) {
        workflow(frame);
        return {};
      }
      if (type === "stream_event") {
        if (!parent) streamEvent(object(frame.event));
      } else if (type === "assistant") assistant(frame, parent);
      else if (type === "user") user(frame, parent);
      else if (type === "result") {
        const usage = claudeUsage(frame, model, context);
        if (usage) onEvent({ type: "usage", metadata: usage });
        const answer = string(frame.result);
        if (!answered && answer && frame.subtype === "success" && frame.is_error !== true) {
          answered = true;
          text(answer);
        }
        separate = answered && running > 0;
        return { result: frame };
      }
      return {};
    },
    /** Report every helper still running when the turn ends, with the reason. */
    end(stopped: boolean, reason?: string) {
      for (const [id, helper] of helpers) {
        if (!helper.finished) finishHelper(id, stopped ? "stopped" : "failed", stopped
          ? "The run was stopped before this helper agent finished."
          : reason ?? "Claude Code ended the turn while this helper agent was still running.");
      }
    },
    get model() { return model; },
  };
}
