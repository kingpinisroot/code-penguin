// Compact, renderer-ready description of a tool call: one canonical command
// string, a status, an exit code and separate output streams, plus a category,
// a one-line summary, safe input fields, bounded output, validated web sources
// and helper-agent details. It is added to tool events and history items next
// to the existing raw `args`/`result`, which stay unchanged for compatibility.
// Contracts: src/desktop/TOOL_EVENTS_CONTRACT.md, src/desktop/ACTIVITY_CONTRACT.md.
import { isStoppedError } from "../subagents/control.js";
import { redactSecretsInString } from "../sessions/index.js";
import { isRunTool, ORCHESTRATOR_MCP_NAME } from "../runtime/orchestrator-tools.js";
import { browserResultSources, makeSource, mcpResultSources, redactUrlForDisplay, revalidateSources, uniqueSources,
  type ToolSource } from "./tool-sources.js";

export const TOOL_DISPLAY_VERSION = 1;

export const TOOL_DISPLAY_LIMITS = Object.freeze({
  command: 8 * 1024,
  output: 16 * 1024,
  /** Result text of non-command tools: a preview; the raw result keeps the rest. */
  resultOutput: 4 * 1024,
  error: 1000,
  cwd: 1024,
  summary: 200,
  fields: 8,
  fieldValue: 2000,
  /** Objects and arrays in MCP arguments, serialized. */
  fieldJson: 500,
  subagentTask: 16_000,
  subagentSummary: 32_000,
  subagentTools: 20,
});

export type ToolDisplayStatus = "running" | "completed" | "failed" | "stopped";

/**
 * Presentation group of a call, for headers such as "Ran commands, searched
 * the web". A hint derived from the tool name, never from results.
 */
export type ToolActivityCategory =
  | "command" | "read" | "search" | "edit" | "web" | "browser" | "mcp" | "agent" | "memory" | "other";

export interface ToolDisplayOutput {
  text: string;
  /** UTF-8 size of the full stream as the tool reported it. */
  bytes: number;
  /** True when `text` is shorter than the stream (the raw result may hold more). */
  truncated: boolean;
}

/** One input value worth showing: a query, path, URL or safe MCP argument. */
export interface ToolDisplayField {
  /** Argument name, e.g. "query" or "path". */
  name: string;
  /** Human label, e.g. "Query". */
  label: string;
  value: string;
  truncated?: boolean;
}

export interface SubagentDisplay {
  /**
   * Stable helper ID when it differs from the row's tool call ID: the
   * `delegate_task` subagentId, or an external runtime's child ID. Equals the
   * live agent_* event `id` and the saved transcript's ID.
   */
  id?: string;
  /** Helper name, e.g. "explore". */
  name: string;
  /** The delegated task, bounded. */
  task?: string;
  taskTruncated?: boolean;
  status: ToolDisplayStatus;
  /** The helper's final answer, bounded. */
  summary?: string;
  summaryTruncated?: boolean;
  turns?: number;
  toolsUsed?: string[];
  durationMs?: number;
  error?: string;
  /** Runtime that ran the helper, e.g. "penguin", "codex", "opencode" or "claude". */
  runtime?: string;
  runtimeLabel?: string;
  model?: string;
  provider?: string;
  /** True for cross-runtime `delegate_task` helpers. */
  delegated?: boolean;
  /** Reasoning level the helper was asked to use. */
  effort?: string;
  /** A `delegate_task` helper that ran in the background: its outcome is saved with the message that delivered it. */
  background?: boolean;
}

export interface ToolDisplay {
  version: typeof TOOL_DISPLAY_VERSION;
  /** "command" for shell commands (Penguin bash, Codex commandExecution); "tool" for everything else. */
  kind: "command" | "tool";
  /** Short label such as "Bash" or the tool name. Unchanged for compatibility; use `summary` for a sentence. */
  title: string;
  status: ToolDisplayStatus;
  category: ToolActivityCategory;
  /** One line, e.g. "Read src/app.ts" or "Searched brave-search for “rust async”". */
  summary: string;
  /** MCP server and tool, for calls to MCP tools. */
  mcp?: { server: string; tool: string };
  /** The command exactly as run. Only for kind "command". */
  command?: string;
  commandTruncated?: boolean;
  cwd?: string;
  /** Safe input values; secrets, file contents and typed form values are never included. */
  input?: ToolDisplayField[];
  /** Arguments left out because they look secret or exceed the field limit. */
  inputOmitted?: number;
  exitCode?: number | null;
  timedOut?: boolean;
  stdout?: ToolDisplayOutput;
  stderr?: ToolDisplayOutput;
  /** Combined output: runtimes that do not separate streams (Codex), and result text of non-command tools. */
  output?: ToolDisplayOutput;
  /** Web sources this call returned (validated public http(s) URLs). Absent when there are none. */
  sources?: ToolSource[];
  /** Helper-agent details for the `task` and `delegate_task` tools and external runtime helpers. */
  subagent?: SubagentDisplay;
  /** Error message for failed or stopped calls. */
  error?: string;
  /** Typed failure outcome when the tool reports one, e.g. connection_refused. */
  outcome?: string;
  durationMs?: number;
}

const COMMAND_TOOLS = new Set(["bash"]);
const MCP_NAME = /^mcp__([A-Za-z0-9_-]+?)__([A-Za-z0-9_-]+)$/;
const SECRET_ARG = /token|secret|passw|pwd|auth|credential|cookie|session|private|api[-_]?key|^key$|signature/i;
const QUERY_ARGS = ["query", "q", "search", "searchTerm", "search_term", "term", "keywords"];
const URL_ARGS = ["url", "uri", "href", "link"];
const WEB_SERVER = /web|brave|tavily|exa\b|serp|bing|duckduckgo|kagi|perplexity|search/i;
const FETCH_TOOL = /(^|[_-])(fetch|scrape|crawl|browse|read[_-]?url|open[_-]?url)([_-]|$)/i;

const LABELS: Record<string, string> = {
  path: "Path", pattern: "Pattern", offset: "From line", limit: "Lines", include: "Include", glob: "Files",
  query: "Query", name: "Note", title: "Title", reason: "Reason", format: "Format", id: "ID", url: "URL",
  history: "Action", ref: "Element", submit: "Submit", for: "Wait for", text: "Text", agent: "Helper",
  prompt: "Task", files: "Files", runtime: "Runtime", provider: "Provider", model: "Model", task: "Task",
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function clip(text: string, max: number) {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

function oneLine(text: string, max = 120) {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

function stream(value: unknown, max: number = TOOL_DISPLAY_LIMITS.output): ToolDisplayOutput | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const marked = value.endsWith("[output truncated]");
  // Redact a slightly longer prefix, so a secret crossing the cut is still recognized.
  const { text, truncated } = clip(redactSecretsInString(value.slice(0, max + 256)), max);
  return { text, bytes: Buffer.byteLength(value), truncated: truncated || value.length > max + 256 || marked };
}

function str(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Parses `mcp__<server>__<tool>`. Server names containing "__" split at the first separator. */
export function mcpToolName(name: string): { server: string; tool: string } | undefined {
  const match = MCP_NAME.exec(name);
  return match ? { server: match[1], tool: match[2] } : undefined;
}

function mcpCategory(server: string, tool: string): ToolActivityCategory {
  if (FETCH_TOOL.test(tool)) return "web";
  if (/search/i.test(tool) && WEB_SERVER.test(`${server} ${tool.replace(/search/gi, " ")}`)) return "web";
  return "mcp";
}

function field(name: string, raw: string, max: number = TOOL_DISPLAY_LIMITS.fieldValue, label = LABELS[name]): ToolDisplayField {
  const value = /^(url|uri|href|link)$/i.test(name) ? redactUrlForDisplay(raw) : redactSecretsInString(raw);
  const { text, truncated } = clip(value, max);
  return { name, label: label ?? name, value: text, ...(truncated ? { truncated: true } : {}) };
}

/** Named string or number arguments, in order, when present. */
function pick(input: Record<string, unknown>, names: string[]): ToolDisplayField[] {
  return names.flatMap((name) => {
    const value = input[name];
    if (typeof value === "string" && value) return [field(name, value)];
    if (typeof value === "number" || typeof value === "boolean") return [field(name, String(value))];
    return [];
  });
}

function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[…]";
  if (typeof value === "string") return redactSecretsInString(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactDeep(item, depth + 1));
  const item = object(value);
  if (!item) return value;
  return Object.fromEntries(Object.entries(item).slice(0, 50).map(([key, child]) =>
    [key, SECRET_ARG.test(key) ? "[redacted]" : redactDeep(child, depth + 1)]));
}

/** MCP arguments: secret-looking names are omitted, values are redacted and bounded. */
function genericFields(input: Record<string, unknown>): { fields: ToolDisplayField[]; omitted: number } {
  const fields: ToolDisplayField[] = [];
  let omitted = 0;
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (SECRET_ARG.test(name) || fields.length >= TOOL_DISPLAY_LIMITS.fields) { omitted++; continue; }
    const label = name.slice(0, 60);
    if (typeof value === "string") fields.push(field(name.slice(0, 60), value, TOOL_DISPLAY_LIMITS.fieldValue, LABELS[name] ?? label));
    else if (typeof value === "number" || typeof value === "boolean") fields.push(field(label, String(value), 100, LABELS[name] ?? label));
    else {
      let json = "";
      try { json = JSON.stringify(redactDeep(value)) ?? ""; } catch { json = ""; }
      if (json) fields.push(field(label, json, TOOL_DISPLAY_LIMITS.fieldJson, LABELS[name] ?? label));
      else omitted++;
    }
  }
  return { fields, omitted };
}

function patchFiles(patch: unknown): string[] {
  if (typeof patch !== "string") return [];
  const files = new Set<string>();
  for (const line of patch.split("\n")) {
    const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line) ?? /^\*\*\* Move to: (.+)$/.exec(line);
    if (match) files.add(match[1].trim());
    if (files.size >= 50) break;
  }
  return [...files];
}

interface Description {
  category: ToolActivityCategory;
  summary: string;
  input?: ToolDisplayField[];
  inputOmitted?: number;
  mcp?: { server: string; tool: string };
}

/** Category, summary and safe input of a call, from its name and arguments only. */
function describeCall(name: string, args: unknown): Description {
  const input = object(args) ?? {};
  const path = str(input, "path");
  const quoted = (text: string) => `“${oneLine(redactSecretsInString(text), 80)}”`;
  const shown = (text: string) => oneLine(redactSecretsInString(text), 100);
  switch (name) {
    case "bash":
    case "shell": return { category: "command", summary: str(input, "command") ? `Ran ${shown(str(input, "command")!)}` : "Ran a command" };
    case "readFile": return { category: "read", summary: path ? `Read ${shown(path)}` : "Read a file", input: pick(input, ["path", "offset", "limit"]) };
    case "listFiles": return { category: "read", summary: `Listed ${shown(path ?? ".")}`, input: pick(input, ["path"]) };
    case "sourceList": return { category: "read", summary: "Listed an attached source", input: pick(input, ["path"]) };
    case "sourceRead": return { category: "read", summary: path ? `Read ${shown(path)} from an attached source` : "Read an attached source", input: pick(input, ["path"]) };
    case "glob": return { category: "search", summary: str(input, "pattern") ? `Found files matching ${shown(str(input, "pattern")!)}` : "Found files",
      input: pick(input, ["pattern", "path"]) };
    case "grep": return { category: "search",
      summary: (str(input, "pattern") ? `Searched for ${quoted(str(input, "pattern")!)}` : "Searched files") + (path ? ` in ${shown(path)}` : ""),
      input: pick(input, ["pattern", "path", "include", "glob"]) };
    case "writeFile": return { category: "edit", summary: path ? `Wrote ${shown(path)}` : "Wrote a file", input: pick(input, ["path"]) };
    case "editFile": return { category: "edit", summary: path ? `Edited ${shown(path)}` : "Edited a file", input: pick(input, ["path"]) };
    case "applyPatch": {
      const files = patchFiles(input.patch);
      return { category: "edit", summary: files.length === 1 ? `Edited ${shown(files[0])}` : files.length ? `Edited ${files.length} files` : "Applied a patch",
        input: files.length ? [field("files", files.join("\n"))] : [] };
    }
    case "memorySearch": return { category: "memory", summary: str(input, "query") ? `Searched memory for ${quoted(str(input, "query")!)}` : "Listed memory notes",
      input: pick(input, ["query"]) };
    case "memoryRead": return { category: "memory", summary: str(input, "name") ? `Read memory note ${shown(str(input, "name")!)}` : "Read a memory note", input: pick(input, ["name"]) };
    case "memoryWrite": return { category: "memory", summary: str(input, "name") ? `Saved memory note ${shown(str(input, "name")!)}` : "Saved a memory note", input: pick(input, ["name"]) };
    case "conversationSearch": return { category: "memory",
      summary: str(input, "query") ? `Searched earlier conversations for ${quoted(str(input, "query")!)}` : "Searched earlier conversations", input: pick(input, ["query"]) };
    case "proposeMemory": return { category: "memory", summary: str(input, "title") ? `Proposed memory ${quoted(str(input, "title")!)}` : "Proposed a memory",
      input: pick(input, ["title", "reason"]) };
    case "artifactWrite": return { category: "edit",
      summary: `${str(input, "artifactId") ? "Updated" : "Created"} artifact${str(input, "title") ? " " + quoted(str(input, "title")!) : ""}`,
      input: pick(input, ["title", "format"]) };
    case "loadSkill": return { category: "other", summary: str(input, "id") ? `Loaded skill ${shown(str(input, "id")!)}` : "Loaded a skill", input: pick(input, ["id"]) };
    case "loadRule": return { category: "other", summary: str(input, "id") ? `Loaded rule ${shown(str(input, "id")!)}` : "Loaded a rule", input: pick(input, ["id"]) };
    case "browserNavigate": {
      const url = str(input, "url");
      const history = str(input, "history");
      const summary = url ? `Opened ${oneLine(redactUrlForDisplay(url), 100)}`
        : history === "back" ? "Went back" : history === "forward" ? "Went forward" : history === "reload" ? "Reloaded the page" : "Navigated";
      return { category: "browser", summary, input: pick(input, ["url", "history"]) };
    }
    case "browserPreview": return { category: "browser", summary: path ? `Previewed ${shown(path)}` : "Opened a preview", input: pick(input, ["path"]) };
    case "browserSnapshot": return { category: "browser", summary: "Read the page" };
    case "browserScreenshot": return { category: "browser", summary: "Took a screenshot" };
    case "browserState": return { category: "browser", summary: "Checked the browser" };
    case "browserClick": return { category: "browser", summary: "Clicked an element", input: pick(input, ["ref"]) };
    // Typed values can be credentials the user provided for a form: never shown.
    case "browserFill": return { category: "browser", summary: "Filled a field", input: pick(input, ["ref", "submit"]) };
    case "browserWait": return { category: "browser", summary: str(input, "for") === "text" && str(input, "text") ? `Waited for ${quoted(str(input, "text")!)}` : "Waited",
      input: pick(input, ["for", "text"]) };
    case "orchestrator_capabilities": return { category: "agent",
      summary: str(input, "search") ? `Looked up agents and models for ${quoted(str(input, "search")!)}` : "Checked available agents and models",
      input: pick(input, ["search"]) };
    // Names and the reason only: the values never reach the call.
    case "request_secret": return { category: "other", summary: "Asked for a secret", input: pick(input, ["reason"]) };
    case "task": {
      const agent = str(input, "agent");
      const prompt = str(input, "prompt");
      return { category: "agent", summary: agent ? `Delegated to ${shown(agent)}` : "Delegated a task",
        input: [...pick(input, ["agent"]), ...(prompt ? [field("prompt", prompt, TOOL_DISPLAY_LIMITS.subagentTask)] : [])] };
    }
    case "delegate_task": {
      const target = object(input.target) ?? {};
      const task = str(input, "task");
      const to = str(target, "model") ?? str(input, "agent") ?? str(target, "runtime");
      return { category: "agent", summary: `Delegated to ${to ? shown(to) : "helper"}`,
        input: [...pick(target, ["runtime", "provider", "model"]), ...pick(input, ["agent", "title"]),
          ...(task ? [field("task", task, TOOL_DISPLAY_LIMITS.subagentTask)] : [])] };
    }
  }
  const mcp = mcpToolName(name);
  if (mcp?.server === ORCHESTRATOR_MCP_NAME && isRunTool(mcp.tool)) return describeCall(mcp.tool, args);
  if (mcp) {
    const { fields, omitted } = genericFields(input);
    const query = QUERY_ARGS.map((key) => str(input, key)).find(Boolean);
    const url = URL_ARGS.map((key) => str(input, key)).find(Boolean);
    const category = mcpCategory(mcp.server, mcp.tool);
    const summary = query ? `Searched ${mcp.server} for ${quoted(query)}`
      : url && category === "web" ? `Fetched ${oneLine(redactUrlForDisplay(url), 100)}`
        : `Called ${mcp.tool} on ${mcp.server}`;
    return { category, summary, mcp, input: fields, ...(omitted ? { inputOmitted: omitted } : {}) };
  }
  return { category: "other", summary: `Used ${oneLine(name, 80)}` };
}

function base(name: string, args: unknown, status: ToolDisplayStatus): ToolDisplay {
  const input = object(args) ?? {};
  const { category, summary, input: fields, inputOmitted, mcp } = describeCall(name, args);
  const common = { category, summary: oneLine(summary, TOOL_DISPLAY_LIMITS.summary), ...(mcp ? { mcp } : {}),
    ...(fields?.length ? { input: fields } : {}), ...(inputOmitted ? { inputOmitted } : {}) };
  if (COMMAND_TOOLS.has(name) && typeof input.command === "string") {
    const { text, truncated } = clip(redactSecretsInString(input.command), TOOL_DISPLAY_LIMITS.command);
    return {
      version: TOOL_DISPLAY_VERSION, kind: "command", title: "Bash", status, ...common, command: text,
      ...(truncated ? { commandTruncated: true } : {}),
      ...(typeof input.cwd === "string" && input.cwd ? { cwd: input.cwd.slice(0, TOOL_DISPLAY_LIMITS.cwd) } : {}),
    };
  }
  const display: ToolDisplay = { version: TOOL_DISPLAY_VERSION, kind: "tool", title: name, status, ...common };
  if (name === "task") {
    const prompt = str(input, "prompt");
    const task = prompt ? clip(redactSecretsInString(prompt), TOOL_DISPLAY_LIMITS.subagentTask) : undefined;
    display.subagent = { name: str(input, "agent") ?? "helper", status,
      ...(task ? { task: task.text, ...(task.truncated ? { taskTruncated: true } : {}) } : {}) };
  } else if (name === "delegate_task") {
    const target = object(input.target) ?? {};
    const prompt = str(input, "task");
    const task = prompt ? clip(redactSecretsInString(prompt), TOOL_DISPLAY_LIMITS.subagentTask) : undefined;
    const label = (key: string, max: number) => {
      const value = str(target, key);
      return value ? oneLine(redactSecretsInString(value), max) : undefined;
    };
    const runtime = label("runtime", 40);
    const provider = label("provider", 200);
    const model = label("model", 200);
    const effort = label("effort", 40);
    const helper = str(input, "title") ?? str(input, "agent") ?? str(target, "model") ?? str(target, "runtime");
    display.subagent = { name: helper ? oneLine(redactSecretsInString(helper), 80) : "delegate", status,
      ...(task ? { task: task.text, ...(task.truncated ? { taskTruncated: true } : {}) } : {}),
      ...(runtime ? { runtime } : {}), ...(model ? { model } : {}), ...(provider ? { provider } : {}),
      ...(effort ? { effort } : {}), delegated: true };
  }
  return display;
}

/** Display text of a non-command result: MCP text blocks, a plain string, or JSON. */
function resultText(value: unknown): string {
  if (typeof value === "string") return value;
  const data = object(value);
  if (data && Array.isArray(data.content)) {
    return data.content.map(object).flatMap((block) => {
      if (!block) return [];
      if (block.type === "text" && typeof block.text === "string") return [block.text];
      if (block.type === "resource_link" || block.type === "resource") {
        const uri = block.uri ?? object(block.resource)?.uri;
        return typeof uri === "string" ? [`[resource] ${redactUrlForDisplay(uri)}`] : ["[resource]"];
      }
      return [`[${String(block.type ?? "content")}]`];
    }).join("\n\n");
  }
  try { return JSON.stringify(value, null, 2) ?? ""; } catch { return ""; }
}

function subagentResult(display: ToolDisplay, data: Record<string, unknown> | undefined, raw: unknown) {
  const agent = display.subagent ?? { name: "helper", status: display.status };
  if (!data) {
    // Older transcripts can hold a plain-text helper answer.
    const text = typeof raw === "string" ? raw : "";
    const summary = text ? clip(redactSecretsInString(text), TOOL_DISPLAY_LIMITS.subagentSummary) : undefined;
    display.subagent = { ...agent, status: display.status,
      ...(summary ? { summary: summary.text, ...(summary.truncated ? { summaryTruncated: true } : {}) } : {}) };
    return;
  }
  const error = typeof data.error === "string" ? data.error : undefined;
  const status: ToolDisplayStatus = data.success === false
    ? isStoppedError(error) ? "stopped" : "failed" : "completed";
  const output = typeof data.output === "string" && data.output.trim()
    ? clip(redactSecretsInString(data.output), TOOL_DISPLAY_LIMITS.subagentSummary) : undefined;
  const tools = Array.isArray(data.toolsUsed)
    ? data.toolsUsed.filter((item): item is string => typeof item === "string" && item.length > 0)
      .slice(0, TOOL_DISPLAY_LIMITS.subagentTools).map((item) => redactSecretsInString(item).slice(0, 80))
    : undefined;
  display.status = status;
  display.subagent = {
    ...agent, name: typeof data.agent === "string" && data.agent ? data.agent.slice(0, 80) : agent.name, status,
    ...(output ? { summary: output.text, ...(output.truncated ? { summaryTruncated: true } : {}) } : {}),
    ...(Number.isSafeInteger(data.turns) && (data.turns as number) >= 0 ? { turns: data.turns as number } : {}),
    ...(tools ? { toolsUsed: tools } : {}),
    ...(typeof data.durationMs === "number" && Number.isFinite(data.durationMs) && data.durationMs >= 0
      ? { durationMs: Math.round(data.durationMs) } : {}),
    ...(error ? { error: redactSecretsInString(error).slice(0, TOOL_DISPLAY_LIMITS.error) } : {}),
  };
  if (error && status !== "completed") display.error = display.subagent.error;
}

const DELEGATE_STATUSES = new Set(["completed", "failed", "stopped"]);

/** A delegate_task result (DelegateResult in src/desktop/orchestrator.ts): its helper ID, outcome and target. */
function delegateResult(display: ToolDisplay, data: Record<string, unknown> | undefined, raw: unknown) {
  if (!data) {
    subagentResult(display, data, raw);
    return;
  }
  const agent = display.subagent ?? { name: "delegate", status: display.status, delegated: true };
  const taskId = str(data, "taskId");
  if (taskId && (data.status === "running" || data.status === "queued")) {
    // A background start (BackgroundStart): the call succeeded, the helper's outcome comes later.
    const name = str(data, "name");
    display.status = "completed";
    display.subagent = { ...agent, ...(name ? { name: oneLine(redactSecretsInString(name), 80) } : {}), status: "running",
      background: true, delegated: true, ...(taskId.length <= 256 && !/[\u0000-\u001f\u007f]/.test(taskId) ? { id: taskId } : {}) };
    return;
  }
  const error = typeof data.error === "string" && data.error ? data.error : undefined;
  const status: ToolDisplayStatus = DELEGATE_STATUSES.has(data.status as string) ? data.status as ToolDisplayStatus
    : error ? isStoppedError(error) ? "stopped" : "failed" : "completed";
  const answer = str(data, "output") ?? str(data, "summary");
  const output = answer ? clip(redactSecretsInString(answer), TOOL_DISPLAY_LIMITS.subagentSummary) : undefined;
  const tools = Array.isArray(data.toolsUsed)
    ? data.toolsUsed.filter((item): item is string => typeof item === "string" && item.length > 0)
      .slice(0, TOOL_DISPLAY_LIMITS.subagentTools).map((item) => redactSecretsInString(item).slice(0, 80))
    : undefined;
  const id = str(data, "subagentId");
  const label = (key: string, max: number) => {
    const value = str(data, key);
    return value ? oneLine(redactSecretsInString(value), max) : undefined;
  };
  const runtime = label("runtime", 40);
  const runtimeLabel = label("runtimeLabel", 80);
  const model = label("model", 200);
  const provider = label("provider", 200);
  const name = label("name", 80);
  display.status = status;
  display.subagent = {
    ...agent, ...(name ? { name } : {}), status, delegated: true,
    ...(id && id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(id) ? { id } : {}),
    ...(output ? { summary: output.text, ...(output.truncated ? { summaryTruncated: true } : {}) } : {}),
    ...(Number.isSafeInteger(data.turns) && (data.turns as number) >= 0 ? { turns: data.turns as number } : {}),
    ...(tools ? { toolsUsed: tools } : {}),
    ...(typeof data.durationMs === "number" && Number.isFinite(data.durationMs) && data.durationMs >= 0
      ? { durationMs: Math.round(data.durationMs) } : {}),
    ...(error ? { error: redactSecretsInString(error).slice(0, TOOL_DISPLAY_LIMITS.error) } : {}),
    ...(runtime ? { runtime } : {}), ...(runtimeLabel ? { runtimeLabel } : {}),
    ...(model ? { model } : {}), ...(provider ? { provider } : {}),
  };
  if (error && status !== "completed") display.error = display.subagent.error;
}

/** Display for tool_start. */
export function toolStartDisplay(name: string, args: unknown): ToolDisplay {
  return base(name, args, "running");
}

/** Display for tool_end, from the tool's result (object or JSON text). */
export function toolEndDisplay(name: string, args: unknown, result: unknown, durationMs?: number): ToolDisplay {
  let value = result;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { /* plain text result */ }
  }
  const data = object(value);
  if (data && typeof data.error === "string" && !("exitCode" in data) && !(name === "task" && "success" in data)
    && !(name === "delegate_task" && ("status" in data || "subagentId" in data))) {
    return toolErrorDisplay(name, args, data.error, data.details, durationMs);
  }
  const display = base(name, args, "completed");
  if (durationMs !== undefined) display.durationMs = durationMs;
  if (display.kind === "command") {
    if (!data) return display;
    const exitCode = Number.isInteger(data.exitCode) ? data.exitCode as number : null;
    const timedOut = data.timedOut === true || exitCode === 124;
    display.exitCode = exitCode;
    if (timedOut) display.timedOut = true;
    display.status = exitCode === 0 ? "completed" : exitCode === 130 && !timedOut ? "stopped" : "failed";
    const stdout = stream(data.stdout);
    const stderr = stream(data.stderr);
    if (stdout) display.stdout = stdout;
    if (stderr) display.stderr = stderr;
    return display;
  }
  if (name === "task") {
    subagentResult(display, data, value);
    return display;
  }
  if (name === "delegate_task") {
    delegateResult(display, data, value);
    return display;
  }
  if (display.mcp && data?.isError === true) display.status = "failed";
  if (name !== "browserScreenshot") {
    const output = stream(resultText(value), TOOL_DISPLAY_LIMITS.resultOutput);
    if (output) display.output = output;
  }
  const sources = display.mcp ? mcpResultSources(value, display.mcp.server) : browserResultSources(name, value);
  if (sources.length) display.sources = sources;
  return display;
}

/** Display for tool_error. */
export function toolErrorDisplay(name: string, args: unknown, error: unknown, details?: unknown, durationMs?: number): ToolDisplay {
  const message = typeof error === "string" ? error : "Tool failed";
  const outcome = object(details)?.outcome;
  const stopped = message === "Run stopped" || outcome === "cancelled";
  const display: ToolDisplay = {
    ...base(name, args, stopped ? "stopped" : "failed"),
    error: redactSecretsInString(message).slice(0, TOOL_DISPLAY_LIMITS.error),
    ...(typeof outcome === "string" ? { outcome: outcome.slice(0, 40) } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
  if (display.subagent) display.subagent = { ...display.subagent, status: display.status, error: display.error };
  return display;
}

/** Display for a saved tool result paired with its call. Works for transcripts written before displays existed. */
export function historyToolDisplay(name: string | undefined, args: unknown, content: string | undefined): ToolDisplay | undefined {
  if (!name) return undefined;
  return toolEndDisplay(name, args, content ?? "");
}

/** Structured fields an external runtime reports for one activity item (Codex). */
export interface RuntimeActivityDetails {
  /** Item type, e.g. "webSearch", "mcpToolCall", "fileChange". */
  kind?: string;
  /** Web search query. */
  query?: string;
  /** Page a web search action opened. */
  url?: string;
  server?: string;
  tool?: string;
  arguments?: unknown;
  /** MCP tools/call result as the runtime reported it. */
  result?: unknown;
  /** Files a fileChange (edit) activity touched, as the runtime reported them. */
  paths?: string[];
  /** The parent tool call of a nested (subagent) activity. */
  parentToolUseId?: string;
  /** The subagent that ran a nested activity, or that a subagent activity started. */
  agent?: string;
  /**
   * Helper details for a subagent activity (external runtime children and
   * cross-runtime delegates), kept as `display.subagent`.
   */
  subagent?: SubagentDisplay;
}

/** Display for an external runtime's activity (Codex items). */
export function runtimeActivityDisplay(activity: { name: string; status: string; output?: string; command?: string;
  exitCode?: number | null; details?: RuntimeActivityDetails }): ToolDisplay {
  const raw = activity.status.toLowerCase();
  let status: ToolDisplayStatus = /progress|running|started|pending/.test(raw) ? "running"
    : /declin|cancel|interrupt|stop/.test(raw) ? "stopped"
      : /fail|error/.test(raw) ? "failed" : "completed";
  const exitCode = Number.isInteger(activity.exitCode) ? activity.exitCode as number : undefined;
  if (status === "completed" && exitCode !== undefined && exitCode !== 0) status = "failed";
  const command = typeof activity.command === "string" && activity.command
    ? clip(redactSecretsInString(activity.command), TOOL_DISPLAY_LIMITS.command) : undefined;
  const output = stream(activity.output);
  const details = activity.details ?? {};
  let description: Description = command
    ? { category: "command", summary: `Ran ${oneLine(command.text, 100)}` }
    : { category: "other", summary: `Used ${oneLine(activity.name, 80)}` };
  let sources: ToolSource[] = [];
  if (!command && details.kind === "webSearch") {
    const query = typeof details.query === "string" && details.query.trim() ? details.query : undefined;
    const url = typeof details.url === "string" && details.url ? details.url : undefined;
    description = { category: "web",
      summary: query ? `Searched the web for “${oneLine(redactSecretsInString(query), 80)}”`
        : url ? `Opened ${oneLine(redactUrlForDisplay(url), 100)}` : "Searched the web",
      input: [...(query ? [field("query", query)] : []), ...(url ? [field("url", url)] : [])] };
    // Codex reports the pages it opened, not its search results.
    if (url && status === "completed") sources = uniqueSources([makeSource({ url, kind: "page", origin: "codex" })]);
  } else if (!command && (details.kind === "mcpToolCall" ? details.server === ORCHESTRATOR_MCP_NAME && isRunTool(details.tool)
    : !details.kind && isRunTool(activity.name))) {
    // Penguin's own tools read the same in every agent. Codex calls them without a server.
    description = describeCall(details.tool ?? activity.name, details.arguments);
  } else if (!command && details.kind === "mcpToolCall" && details.server && details.tool) {
    const server = oneLine(details.server, 80);
    const tool = oneLine(details.tool, 80);
    const { fields, omitted } = genericFields(object(details.arguments) ?? {});
    const query = QUERY_ARGS.map((key) => str(object(details.arguments) ?? {}, key)).find(Boolean);
    description = { category: mcpCategory(server, tool), mcp: { server, tool }, input: fields, ...(omitted ? { inputOmitted: omitted } : {}),
      summary: query ? `Searched ${server} for “${oneLine(redactSecretsInString(query), 80)}”` : `Called ${tool} on ${server}` };
    if (status === "completed") sources = mcpResultSources(details.result, server);
  } else if (!command && details.kind === "fileChange") {
    const paths = Array.isArray(details.paths)
      ? [...new Set(details.paths.filter((item): item is string => typeof item === "string" && item.length > 0))] : [];
    const first = paths[0] ? oneLine(redactSecretsInString(paths[0]), 100) : undefined;
    description = { category: "edit",
      summary: !first ? "Edited files" : paths.length === 1 ? `Edited ${first}` : `Edited ${first} and ${paths.length - 1} more`,
      input: paths.slice(0, TOOL_DISPLAY_LIMITS.fields).map((item, index) => field(index ? `path${index + 1}` : "path", item)) };
  } else if (!command && details.kind === "subagent") {
    const agent = typeof details.agent === "string" && details.agent.trim() ? oneLine(redactSecretsInString(details.agent), 80) : undefined;
    description = { category: "agent", summary: agent ? `Ran subagent ${agent}` : `Ran ${oneLine(activity.name, 80)}` };
  } else if (!command && (details.kind === "read" || details.kind === "search")) {
    const paths = Array.isArray(details.paths) ? details.paths.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
    const query = typeof details.query === "string" && details.query ? details.query : undefined;
    description = { category: details.kind,
      summary: details.kind === "read" && paths[0] ? `Read ${oneLine(redactSecretsInString(paths[0]), 100)}`
        : query ? `Searched for “${oneLine(redactSecretsInString(query), 80)}”` : `Used ${oneLine(activity.name, 80)}`,
      input: [...(query ? [field("query", query)] : []), ...paths.slice(0, 4).map((item, index) => field(index ? `path${index + 1}` : "path", item))] };
  }
  const subagent = !command && (details.subagent || details.kind === "subagent")
    ? storedSubagent({ name: typeof details.agent === "string" && details.agent.trim() ? details.agent : activity.name, status,
      ...object(details.subagent) }) : undefined;
  return {
    version: TOOL_DISPLAY_VERSION, kind: command ? "command" : "tool", title: command ? "Command" : activity.name, status,
    category: description.category, summary: oneLine(description.summary, TOOL_DISPLAY_LIMITS.summary),
    ...(description.mcp ? { mcp: description.mcp } : {}),
    ...(command ? { command: command.text, ...(command.truncated ? { commandTruncated: true } : {}) } : {}),
    ...(description.input?.length ? { input: description.input } : {}),
    ...(description.inputOmitted ? { inputOmitted: description.inputOmitted } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(output ? { output } : {}),
    ...(sources.length ? { sources } : {}),
    ...(subagent ? { subagent } : {}),
  };
}

export const STORED_ACTIVITY_LIMITS = Object.freeze({ items: 100, id: 200 });

const STATUSES = new Set<ToolDisplayStatus>(["running", "completed", "failed", "stopped"]);
const CATEGORIES = new Set<ToolActivityCategory>(["command", "read", "search", "edit", "web", "browser", "mcp", "agent", "memory", "other"]);

function storedText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value ? redactSecretsInString(value).slice(0, max) : undefined;
}

function storedLine(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = redactSecretsInString(value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean ? oneLine(clean, max) : undefined;
}

/**
 * Helper details as saved with a transcript or activity row, and as read back:
 * a fixed set of fields, each redacted and bounded. Undefined when invalid.
 */
function storedSubagent(value: unknown): SubagentDisplay | undefined {
  const agent = object(value);
  if (!agent || !STATUSES.has(agent.status as ToolDisplayStatus)) return undefined;
  const name = storedLine(agent.name, 80) ?? "helper";
  const id = typeof agent.id === "string" && agent.id && agent.id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(agent.id)
    ? agent.id : undefined;
  const bounded = (raw: unknown, max: number) => {
    if (typeof raw !== "string" || !raw) return undefined;
    const text = redactSecretsInString(raw);
    return { text: text.slice(0, max), truncated: text.length > max };
  };
  const task = bounded(agent.task, TOOL_DISPLAY_LIMITS.subagentTask);
  const summary = bounded(agent.summary, TOOL_DISPLAY_LIMITS.subagentSummary);
  const error = storedText(agent.error, TOOL_DISPLAY_LIMITS.error);
  const tools = Array.isArray(agent.toolsUsed)
    ? agent.toolsUsed.filter((item): item is string => typeof item === "string" && item.length > 0)
      .slice(0, TOOL_DISPLAY_LIMITS.subagentTools).map((item) => redactSecretsInString(item).slice(0, 80))
    : undefined;
  const runtime = storedLine(agent.runtime, 40);
  const runtimeLabel = storedLine(agent.runtimeLabel, 80);
  const model = storedLine(agent.model, 200);
  const provider = storedLine(agent.provider, 200);
  return {
    ...(id ? { id } : {}), name, status: agent.status as ToolDisplayStatus,
    ...(task ? { task: task.text, ...(task.truncated || agent.taskTruncated === true ? { taskTruncated: true } : {}) } : {}),
    ...(summary ? { summary: summary.text, ...(summary.truncated || agent.summaryTruncated === true ? { summaryTruncated: true } : {}) } : {}),
    ...(Number.isSafeInteger(agent.turns) && (agent.turns as number) >= 0 ? { turns: agent.turns as number } : {}),
    ...(tools?.length ? { toolsUsed: tools } : {}),
    ...(typeof agent.durationMs === "number" && Number.isFinite(agent.durationMs) && agent.durationMs >= 0
      ? { durationMs: Math.round(agent.durationMs) } : {}),
    ...(error ? { error } : {}),
    ...(runtime ? { runtime } : {}), ...(runtimeLabel ? { runtimeLabel } : {}),
    ...(model ? { model } : {}), ...(provider ? { provider } : {}),
    ...(agent.delegated === true ? { delegated: true } : {}),
    ...(storedLine(agent.effort, 40) ? { effort: storedLine(agent.effort, 40) } : {}),
    ...(agent.background === true ? { background: true } : {}),
  };
}

function storedStream(value: unknown, max: number): ToolDisplayOutput | undefined {
  const stream = object(value);
  if (!stream || typeof stream.text !== "string") return undefined;
  const text = redactSecretsInString(stream.text);
  const bytes = typeof stream.bytes === "number" && Number.isSafeInteger(stream.bytes) && stream.bytes >= 0
    ? stream.bytes : Buffer.byteLength(text);
  return { text: text.slice(0, max), bytes, truncated: stream.truncated === true || text.length > max };
}

/**
 * A full display read back from storage (helper transcripts): the same fields
 * the live event carries, each redacted and bounded again, output streams cut
 * to `outputChars`, sources revalidated, helper details left out. Undefined
 * when the value is not a display.
 */
export function storedToolDisplay(value: unknown, outputChars: number = TOOL_DISPLAY_LIMITS.output): ToolDisplay | undefined {
  const display = object(value);
  const title = storedText(display?.title, 200);
  if (!display || !title || display.version !== TOOL_DISPLAY_VERSION || !STATUSES.has(display.status as ToolDisplayStatus)) return undefined;
  const [base] = storedActivities([{ id: "stored", display }]);
  if (!base) return undefined;
  const result: ToolDisplay = { ...base.display };
  delete result.subagent;
  if (display.commandTruncated === true && result.command) result.commandTruncated = true;
  const cwd = storedText(display.cwd, TOOL_DISPLAY_LIMITS.cwd);
  if (cwd && result.kind === "command") result.cwd = cwd;
  if (Number.isSafeInteger(display.inputOmitted) && (display.inputOmitted as number) > 0) result.inputOmitted = display.inputOmitted as number;
  if (display.exitCode === null && result.kind === "command") result.exitCode = null;
  if (display.timedOut === true) result.timedOut = true;
  for (const key of ["stdout", "stderr", "output"] as const) {
    const stream = storedStream(display[key], Math.min(outputChars, TOOL_DISPLAY_LIMITS.output));
    if (stream) result[key] = stream;
  }
  const error = storedText(display.error, TOOL_DISPLAY_LIMITS.error);
  if (error) result.error = error;
  const outcome = storedText(display.outcome, 40);
  if (outcome) result.outcome = outcome;
  if (typeof display.durationMs === "number" && Number.isFinite(display.durationMs) && display.durationMs >= 0) {
    result.durationMs = Math.round(display.durationMs);
  }
  return result;
}

/**
 * External-runtime activity displays as saved with a transcript, and as read
 * back from it: a fixed set of fields, bounded, outputs left out (the event's
 * text keeps them), sources revalidated and helper details (`subagent`)
 * re-bounded. Invalid entries are dropped.
 */
export function storedActivities(value: unknown): Array<{ id: string; display: ToolDisplay }> {
  if (!Array.isArray(value)) return [];
  return value.slice(0, STORED_ACTIVITY_LIMITS.items).flatMap((entry) => {
    const item = object(entry);
    const display = object(item?.display);
    const id = storedText(item?.id, STORED_ACTIVITY_LIMITS.id);
    const title = storedText(display?.title, 200);
    if (!id || !display || !title || display.version !== TOOL_DISPLAY_VERSION || !STATUSES.has(display.status as ToolDisplayStatus)) return [];
    const kind = display.kind === "command" ? "command" : "tool";
    const mcp = object(display.mcp);
    const command = kind === "command" ? storedText(display.command, TOOL_DISPLAY_LIMITS.command) : undefined;
    const input = Array.isArray(display.input) ? display.input.slice(0, TOOL_DISPLAY_LIMITS.fields).flatMap((raw) => {
      const fieldValue = object(raw);
      const name = storedText(fieldValue?.name, 60);
      const text = storedText(fieldValue?.value, TOOL_DISPLAY_LIMITS.fieldValue);
      return name && text ? [{ name, label: storedText(fieldValue?.label, 60) ?? name, value: text,
        ...(fieldValue?.truncated === true ? { truncated: true } : {}) }] : [];
    }) : [];
    const sources = revalidateSources(display.sources);
    const subagent = storedSubagent(display.subagent);
    const result: ToolDisplay = {
      version: TOOL_DISPLAY_VERSION, kind, title, status: display.status as ToolDisplayStatus,
      category: CATEGORIES.has(display.category as ToolActivityCategory) ? display.category as ToolActivityCategory : "other",
      summary: storedText(display.summary, TOOL_DISPLAY_LIMITS.summary) ?? title,
      ...(mcp && storedText(mcp.server, 80) && storedText(mcp.tool, 80)
        ? { mcp: { server: storedText(mcp.server, 80)!, tool: storedText(mcp.tool, 80)! } } : {}),
      ...(command ? { command } : {}),
      ...(input.length ? { input } : {}),
      ...(Number.isInteger(display.exitCode) ? { exitCode: display.exitCode as number } : {}),
      ...(sources.length ? { sources } : {}),
      ...(subagent ? { subagent } : {}),
    };
    return [{ id, display: result }];
  });
}
