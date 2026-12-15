// Cross-runtime delegation tools offered to a top-level chat run. The same two
// tool specs reach every runtime: native Penguin as host tools, Codex as
// dynamic tools, and Antigravity, OpenCode and Claude Code through the
// desktop's loopback MCP endpoint. The implementation lives in
// src/desktop/orchestrator.ts; delegated runs never receive these tools.
import type { ToolSpec } from "../tools/types.js";

/** Reserved MCP server name. User MCP servers with this name are never shared with a runtime. */
export const ORCHESTRATOR_MCP_NAME = "penguin_orchestrator";
export const ORCHESTRATOR_TOOL_NAMES = Object.freeze(["orchestrator_capabilities", "delegate_task"] as const);
export type OrchestratorToolName = typeof ORCHESTRATOR_TOOL_NAMES[number];
/** Delegated tasks one parent run may have in flight. */
export const MAX_CONCURRENT_DELEGATES = 4;

export function isReservedOrchestratorName(name: string): boolean {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "_") === ORCHESTRATOR_MCP_NAME;
}

export function isOrchestratorTool(name: unknown): name is OrchestratorToolName {
  return typeof name === "string" && (ORCHESTRATOR_TOOL_NAMES as readonly string[]).includes(name);
}

const RUNTIMES = ["penguin", "codex", "antigravity", "opencode", "claude"];

export const ORCHESTRATOR_CAPABILITIES_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "orchestrator_capabilities",
  description: "List the targets delegate_task can use in this workspace: Penguin API providers with their models and reasoning " +
    "levels, Penguin helper agents, and the installed external runtimes (Codex, Antigravity, OpenCode, Claude Code) with their " +
    "models. Unavailable or signed-out runtimes are reported with a reason. Use search to filter by runtime, provider or model.",
  inputSchema: {
    type: "object",
    properties: {
      search: { type: "string", description: "Optional case-insensitive filter on runtime, provider, model ID or model name." },
    },
    additionalProperties: false,
  },
});

export const DELEGATE_TASK_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "delegate_task",
  description: "Run one self-contained task on another model or runtime and wait for its result. The delegate starts fresh: it " +
    "does not see this conversation, so include every needed detail, file path and constraint in task. It works in the same " +
    "workspace with this session's permissions (never more) and cannot delegate further. Omit target to use this session's own " +
    "runtime and model. Call orchestrator_capabilities first to find exact runtime, provider and model IDs. Independent tasks may " +
    `be delegated in parallel, at most ${MAX_CONCURRENT_DELEGATES} at a time.`,
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "Complete, self-contained instructions and context for the delegate." },
      target: {
        type: "object",
        description: "Where to run the task. Omit for this session's own runtime and model.",
        properties: {
          runtime: { type: "string", enum: RUNTIMES, description: "Runtime ID from orchestrator_capabilities." },
          provider: { type: "string", description: "Penguin provider ID or name (runtime penguin), or a runtime's model provider." },
          model: { type: "string", description: "Exact model ID from orchestrator_capabilities. A unique model ID alone also selects its runtime." },
          effort: { type: "string", description: "Reasoning level advertised for the model, such as low or high." },
        },
        additionalProperties: false,
      },
      agent: { type: "string", description: "Penguin helper agent name (runtime penguin only), such as explore or general." },
      title: { type: "string", description: "Short label shown to the user for this delegated task." },
    },
    required: ["task"],
    additionalProperties: false,
  },
});

export const ORCHESTRATOR_TOOL_SPECS: readonly ToolSpec[] = Object.freeze([ORCHESTRATOR_CAPABILITIES_TOOL_SPEC, DELEGATE_TASK_TOOL_SPEC]);

/**
 * The two-line hint an external runtime receives beside the user's message
 * when delegation is attached. It is never saved as part of the user message.
 */
export const ORCHESTRATOR_HINT = "[Code Penguin] Delegation is available: orchestrator_capabilities lists other runtimes, providers " +
  "and models; delegate_task runs a self-contained task on one of them with this session's permissions and returns its result.\n" +
  "[Code Penguin] Delegate only when the user asks for another model or runtime, or when independent subtasks clearly benefit; " +
  "give each delegate all needed context because it does not see this conversation.";
