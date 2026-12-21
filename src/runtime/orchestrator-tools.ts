// Cross-runtime delegation tools offered to a top-level chat run. The same two
// tool specs reach every runtime: native Penguin as host tools, Codex as
// dynamic tools, and Antigravity, OpenCode and Claude Code through the
// desktop's loopback MCP endpoint. The implementation lives in
// src/desktop/orchestrator.ts; delegated runs never receive these tools.
import type { ToolSpec } from "../tools/types.js";

/** Reserved MCP server name. User MCP servers with this name are never shared with a runtime. */
export const ORCHESTRATOR_MCP_NAME = "penguin_orchestrator";
export const ORCHESTRATOR_TOOL_NAMES = Object.freeze(["orchestrator_capabilities", "delegate_task", "task_status", "task_cancel"] as const);
export type OrchestratorToolName = typeof ORCHESTRATOR_TOOL_NAMES[number];
/** Most delegated tasks one parent run may have in flight; agent.maxConcurrentDelegates can lower it. */
export const MAX_CONCURRENT_DELEGATES = 4;
/** Delegated tasks of one run that may wait for a free slot. */
export const MAX_QUEUED_DELEGATES = 16;

export function isReservedOrchestratorName(name: string): boolean {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "_") === ORCHESTRATOR_MCP_NAME;
}

/** Runs one delegation tool on a turn's orchestrator. */
export function callOrchestratorTool(orchestrator: { capabilities(args: Record<string, unknown>): Promise<unknown>;
  delegate(args: Record<string, unknown>, callId?: string): Promise<unknown>; taskStatus(args: Record<string, unknown>): Promise<unknown>;
  taskCancel(args: Record<string, unknown>): Promise<unknown> }, name: OrchestratorToolName, args: Record<string, unknown>,
  callId?: string): Promise<unknown> {
  return name === "delegate_task" ? orchestrator.delegate(args, callId) : name === "task_status" ? orchestrator.taskStatus(args)
    : name === "task_cancel" ? orchestrator.taskCancel(args) : orchestrator.capabilities(args);
}

/** A delegate_task result that reports a helper which did not complete. Background starts are not failures. */
export function failedDelegation(name: string, result: unknown): boolean {
  const status = result && typeof result === "object" ? (result as { status?: unknown }).status : undefined;
  return name === "delegate_task" && (status === "failed" || status === "stopped");
}

export function isOrchestratorTool(name: unknown): name is OrchestratorToolName {
  return typeof name === "string" && (ORCHESTRATOR_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * Desktop tools a top-level run may get beside delegation (src/desktop/agent-tools.ts).
 * Conversation search is read-only. Writes are limited to artifacts and drafts the
 * user must accept, and to the project through `shell`, which runs in Penguin's
 * sandbox. `request_secret` asks the user for values that only `shell` receives.
 * Offered to a turn only when its toolset names them.
 */
export const DESKTOP_TOOL_NAMES = Object.freeze(["artifactWrite", "proposeMemory", "conversationSearch", "shell", "request_secret"] as const);
export type DesktopToolName = typeof DESKTOP_TOOL_NAMES[number];

export function isDesktopTool(name: unknown): name is DesktopToolName {
  return typeof name === "string" && (DESKTOP_TOOL_NAMES as readonly string[]).includes(name);
}

/** Every tool the orchestrator server may serve. Callers also check the turn's own list. */
export function isRunTool(name: unknown): name is OrchestratorToolName | DesktopToolName {
  return isOrchestratorTool(name) || isDesktopTool(name);
}

/** Shared by the native prompt (capabilityGuidance) and the instructions of the orchestrator MCP server. */
export const MEMORY_DRAFT_GUIDANCE = "Project memory: when you learn a durable fact about this project that later conversations would need " +
  "(a convention, an architecture decision, a recurring command, a correction from the user), propose it with proposeMemory without " +
  "being asked, at most a few short notes per task. The user reviews every draft; nothing is saved to memory until they accept it. " +
  "Do not propose secrets, personal data, guesses, task progress, or facts already in project memory or the repository's instructions.";
export const ARTIFACT_GUIDANCE = "Artifacts: put a substantial standalone document (report, plan, specification) in artifactWrite instead of " +
  "a long reply, and update the same artifact when it changes.";

/**
 * Runtimes whose own shell has no working sandbox here (Claude Code, OpenCode) or asks for every command
 * (Antigravity): Penguin's `shell` tool replaces it under Read Only and Workspace Write.
 */
export const PENGUIN_SHELL_RUNTIMES: ReadonlySet<string> = new Set(["claude", "opencode", "antigravity"]);

export const SHELL_GUIDANCE = "Shell: your built-in shell is turned off in this session. Run commands with the shell tool of the " +
  "penguin_orchestrator server instead. It runs Bash in Penguin's sandbox, where the project is the working directory (/workspace) " +
  "and files outside it are not visible.";

/** The `secrets` argument of Penguin's shell tools. */
export const SECRETS_PROPERTY = Object.freeze({
  type: "array", maxItems: 8, items: { type: "string" },
  description: "Names of secrets the user entered through request_secret. Each is set as an environment variable of the " +
    "same name for this command only; use it as \"$NAME\". You never see the values, and they are removed from the output.",
});

export const SHELL_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "shell",
  description: "Run a Bash command in the project, inside Code Penguin's sandbox. The project is /workspace and the working " +
    "directory; folders outside it are not visible, and in a read-only session nothing can be written. Each call starts a " +
    "fresh shell: chain dependent steps with && in one command. Output and run time are bounded; long-running servers stop " +
    "when the command ends. Returns exitCode, stdout, stderr and timedOut.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The Bash command to run." },
      cwd: { type: "string", description: "Working directory relative to the project (default: the project root)." },
      timeoutMs: { type: "number", description: "Timeout in milliseconds (default 30000, at most 300000).", minimum: 100, maximum: 300000 },
      secrets: SECRETS_PROPERTY,
    },
    required: ["command"],
    additionalProperties: false,
  },
});

export const SECRET_GUIDANCE = "Secrets: when a command needs an API key, token or password, call request_secret instead of asking " +
  "the user to paste it in the chat. The user enters it in a private form; you get only its name. Pass the name in the secrets " +
  "argument of the shell or bash tool and use it as an environment variable, such as curl -H \"Authorization: Bearer $API_KEY\". Never " +
  "print, store or encode a secret, and never write it into project files.";

export const REQUEST_SECRET_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "request_secret",
  description: "Ask the user for secrets, such as API keys, tokens or passwords, in a private form in the chat. The values " +
    "never reach you or the transcript: the result lists the stored names. Pass a name in the secrets argument of the shell " +
    "or bash tool to set it as an environment variable for that command. Stored secrets stay available for this chat until Code Penguin " +
    "quits; reuse a name instead of asking again. If the user declines, continue without it or explain what is missing.",
  inputSchema: {
    type: "object",
    properties: {
      reason: { type: "string", description: "Why the secrets are needed, in one sentence shown to the user (up to 300 characters)." },
      secrets: {
        type: "array", minItems: 1, maxItems: 8,
        description: "The secrets to ask for.",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "Environment variable name: capital letters, digits and underscores, such as GEMINI_API_KEY." },
            label: { type: "string", description: "What to enter, shown to the user, such as Gemini API key (up to 80 characters)." },
          },
          required: ["name", "label"],
          additionalProperties: false,
        },
      },
    },
    required: ["reason", "secrets"],
    additionalProperties: false,
  },
});

/**
 * Instructions of the MCP server: the delegation hint when it serves delegation (a delegate's
 * endpoint serves Penguin's shell alone), with guidance for the desktop tools it serves.
 */
export function orchestratorInstructions(toolNames: readonly string[] = [], delegation = true): string {
  return [...(delegation ? [ORCHESTRATOR_HINT] : []),
    ...(toolNames.includes("shell") ? [`[Code Penguin] ${SHELL_GUIDANCE}`] : []),
    ...(toolNames.includes("request_secret") ? [`[Code Penguin] ${SECRET_GUIDANCE}`] : []),
    ...(toolNames.includes("proposeMemory") ? [`[Code Penguin] ${MEMORY_DRAFT_GUIDANCE}`] : []),
    ...(toolNames.includes("artifactWrite") ? [`[Code Penguin] ${ARTIFACT_GUIDANCE}`] : [])].join("\n");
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
  description: "Run one self-contained task on another model or runtime. The delegate starts fresh: it " +
    "does not see this conversation, so include every needed detail, file path and constraint in task. It works in the same " +
    "workspace with this session's permissions (never more) and cannot delegate further. Omit target to use this session's own " +
    "runtime and model. Call orchestrator_capabilities first to find exact runtime, provider and model IDs. Independent tasks may " +
    `be delegated in parallel: at most ${MAX_CONCURRENT_DELEGATES} run at a time (maxConcurrent in orchestrator_capabilities), further calls wait in order. ` +
    "With mode async (the default where the result says so) the call returns a taskId at once and the delegate works in the " +
    "background: continue other work or end your turn, and its result arrives in a later message. Do not poll task_status. " +
    "With mode wait the call returns the result when the delegate finishes.",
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
      mode: { type: "string", enum: ["async", "wait"], description: "async: return a taskId at once and deliver the result later. " +
        "wait: return the result when the delegate finishes. Default: async when this session supports background tasks, otherwise wait." },
    },
    required: ["task"],
    additionalProperties: false,
  },
});

export const TASK_STATUS_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "task_status",
  description: "Read the state of background delegated tasks of this session: queued, running, completed, failed or stopped, " +
    "with the result once one has finished. Without taskId it lists every background task. Finished results also arrive by " +
    "themselves in a later message, so use this only when you need a result early or the user asks; never call it in a loop.",
  inputSchema: {
    type: "object",
    properties: { taskId: { type: "string", description: "The taskId delegate_task returned." } },
    additionalProperties: false,
  },
});

export const TASK_CANCEL_TOOL_SPEC: ToolSpec = Object.freeze({
  name: "task_cancel",
  description: "Stop a queued or running background delegated task, for example when its work is no longer needed. Its " +
    "result is not delivered afterwards. Finished tasks are left unchanged.",
  inputSchema: {
    type: "object",
    properties: { taskId: { type: "string", description: "The taskId delegate_task returned." } },
    required: ["taskId"],
    additionalProperties: false,
  },
});

export const ORCHESTRATOR_TOOL_SPECS: readonly ToolSpec[] = Object.freeze([ORCHESTRATOR_CAPABILITIES_TOOL_SPEC, DELEGATE_TASK_TOOL_SPEC,
  TASK_STATUS_TOOL_SPEC, TASK_CANCEL_TOOL_SPEC]);

/**
 * The two-line hint an external runtime receives beside the user's message
 * when delegation is attached. It is never saved as part of the user message.
 */
export const ORCHESTRATOR_HINT = "[Code Penguin] Delegation is available: orchestrator_capabilities lists other runtimes, providers " +
  "and models; delegate_task runs a self-contained task on one of them with this session's permissions. A background task's result " +
  "arrives in a later message by itself: do not poll task_status, and stop tasks you no longer need with task_cancel.\n" +
  "[Code Penguin] Delegate only when the user asks for another model or runtime, or when independent subtasks clearly benefit; " +
  "give each delegate all needed context because it does not see this conversation.";

/**
 * The hint for a turn: the delegation lines when delegate_task is served (or no tool list is
 * given), and the shell guidance when Penguin's shell replaces the runtime's own.
 */
export function orchestratorHint(toolNames?: readonly string[]): string {
  return [...(!toolNames || toolNames.includes("delegate_task") ? [ORCHESTRATOR_HINT] : []),
    ...(toolNames?.includes("shell") ? [`[Code Penguin] ${SHELL_GUIDANCE}`] : []),
    ...(toolNames?.includes("request_secret") ? [`[Code Penguin] ${SECRET_GUIDANCE}`] : [])].join("\n");
}

