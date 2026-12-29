import type { ResponseMetadata, ToolApprovalRequest } from "../core/loop.js";
import type { MainOptions } from "../cli.js";
import type { SessionEvent } from "../sessions/index.js";
import type { RunEnd } from "../sessions/run-end.js";
import type { CapabilityAdapter } from "./capabilities.js";
import type { SourceReference } from "../sources.js";
import type { RuntimeActivityDetails } from "../core/tool-display.js";
import type { ToolSpec } from "../tools/types.js";

export type RuntimeId = "penguin" | "codex" | "antigravity" | "opencode" | "claude" | "muse";
export type ExternalRuntimeId = Exclude<RuntimeId, "penguin">;
/**
 * Permission scope handed to an external runtime. `full-access` removes the
 * runtime sandbox as well as approval prompts, so it must be confirmed in the
 * UI before it is selected.
 */
export type RuntimePolicy = "read-only" | "workspace-write" | "full-access";

export interface RuntimeModel {
  id: string;
  name: string;
  defaultModel: boolean;
  provider?: string;
  efforts: string[];
  defaultEffort?: string;
  inputModalities?: string[];
  /** The model offers Fast mode. `note` states its cost; `unavailable` why this account cannot use it now. */
  fast?: { note?: string; unavailable?: string };
  /** Claude Code can run Ultracode (standing workflow orchestration) with this model. */
  ultracode?: boolean;
}

export interface RuntimeSelection {
  model?: string;
  effort?: string;
  fast?: boolean;
  ultracode?: boolean;
}

export interface RuntimeConfiguration {
  model?: string;
  effort?: string;
  models: Array<{ id: string; name: string }>;
  efforts: Array<{ id: string; name: string }>;
}

export interface RuntimeSession {
  runtime: RuntimeId;
  threadId: string;
}

export interface RuntimeLink extends RuntimeSession {
  startEventIndex: number;
  label: string;
}

export interface RuntimeTerminal {
  state: "completed" | "cancelled" | "failed";
  code: number;
  error?: string;
  /** `paused`: the user safely paused the run; it completed cleanly and /continue resumes it. */
  stopReason?: "max-turns" | "truncated" | "paused";
  /** The limit that ended the run, when one did. See src/desktop/TURN_LIMIT_CONTRACT.md. */
  limit?: RunLimit;
  /** The same as recorded in the chat, once it is. */
  end?: RunEnd;
}

/**
 * A limit that ended a run. `application` limits are Penguin safety bounds and
 * can be continued; `provider` limits come from the model service or vendor
 * runtime. A context limit cannot be continued until the history shrinks.
 */
export type RunLimit =
  | { kind: "turns"; source: "application"; continuable: true; turns: number; maxTurns: number; segmentTurns: number;
    autoContinued: number; autoContinueLimit: number; skippedToolCalls: number }
  | { kind: "turns"; source: "provider"; continuable: true }
  | { kind: "output"; source: "provider"; continuable: true }
  | { kind: "context"; source: "provider"; continuable: false };
export type RuntimeInteraction = ToolApprovalRequest & {
  kind: "input" | "elicitation" | "permission";
};
export interface InteractionResponse {
  allow: boolean;
  remember?: boolean;
  answers?: Record<string, string[]>;
  content?: Record<string, unknown>;
}

export type RuntimeEvent =
  | { type: "session"; session: RuntimeSession }
  | { type: "terminal"; result: RuntimeTerminal }
  | { type: "start"; turn: number }
  | { type: "message"; event: SessionEvent; eventIndex: number; hasPreviousUser: boolean; turn?: number }
  | { type: "preview"; event: SessionEvent; turn: number }
  | { type: "status"; status: unknown }
  | { type: "notice"; name: string; data: unknown }
  | { type: "text" | "reasoning"; delta: string; turn?: number; snapshot?: boolean }
  | { type: "activity"; id: string; name: string; status: string; output?: string;
      /** Shell command text and exit code, for command activities. */
      command?: string; exitCode?: number | null;
      /** Structured item fields (web search query or opened page, MCP server/tool/arguments/result). */
      details?: RuntimeActivityDetails;
      nativeEvent?: { type: string; data: unknown } }
  /** A native tool call before its hooks run, for the turn checkpoint only. Raw arguments: never sent to a client. */
  | { type: "tool_prepare"; id: string; name: string; args: Record<string, unknown> }
  | { type: "configuration"; configuration: RuntimeConfiguration }
  | { type: "usage"; metadata: ResponseMetadata };

export interface RuntimeMcpHttpServer {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

/**
 * The desktop's loopback delegation endpoint for this turn (Streamable HTTP
 * MCP). The bearer token is per run and revoked when the run ends; adapters
 * pass it only in configuration the CLI reads, never in argv.
 */
export interface RuntimeOrchestratorMcp {
  name: string;
  url: string;
  token: string;
  toolNames: readonly string[];
}

/** Desktop tools (artifacts, memory drafts) served beside delegation; see DESKTOP_TOOL_NAMES. */
export interface RuntimeToolset {
  readonly specs: readonly ToolSpec[];
  /** `signal` stops this call only, for example when the MCP client disconnects. */
  call(name: string, args: Record<string, unknown>, callId?: string, signal?: AbortSignal): Promise<unknown>;
}

/**
 * Delegation tools served in process (Codex dynamic tools). Results are plain
 * JSON values; failures throw with a message the model may read.
 */
export interface RuntimeOrchestrator {
  capabilities(args: Record<string, unknown>): Promise<unknown>;
  delegate(args: Record<string, unknown>, callId?: string): Promise<unknown>;
  taskStatus(args: Record<string, unknown>): Promise<unknown>;
  taskCancel(args: Record<string, unknown>): Promise<unknown>;
  readonly tools?: RuntimeToolset;
}

/**
 * What a runtime asks `canEdit` about: "write" (the default) also refuses Git metadata, hooks and included Git
 * configuration; "read" only requires a place in the workspace that is not denied.
 */
export type PathAccess = "read" | "write";

export interface RuntimeTurn {
  cwd: string;
  /**
   * The user trusts this project in Penguin (projectTrust in src/config/trust.ts). Adapters only read it: without
   * `true`, the CLI must not start commands the project brings along (hooks, MCP servers, plugins), under any policy.
   */
  trusted?: boolean;
  threadId?: string;
  previousTurnId?: string;
  /** A handoff must be able to reopen this thread on the next turn. */
  requireResume?: boolean;
  onTurnId?(id: string): Promise<void>;
  native?: MainOptions;
  skills?: Array<{ name: string; instructions: string }>;
  /** Structured Agent behavior settings for a vendor runtime, never custom instructions (externalAgentPreferences). Native runs read them from configuration. */
  preferences?: string;
  interact?(request: RuntimeInteraction): Promise<InteractionResponse>;
  policy: RuntimePolicy;
  selection?: RuntimeSelection;
  prompt: string;
  attachments: SourceReference[];
  mcpServers?: RuntimeMcpHttpServer[];
  /**
   * Delegation for a top-level run only (src/desktop/orchestrator.ts). A
   * delegated run never receives either field, which bounds delegation depth
   * to one. Runtimes that load MCP servers use `orchestratorMcp`; Codex calls
   * `orchestrator` directly.
   */
  orchestratorMcp?: RuntimeOrchestratorMcp;
  orchestrator?: RuntimeOrchestrator;
  signal: AbortSignal;
  onThread(threadId: string): Promise<void>;
  onEvent(event: RuntimeEvent): void;
  canEdit(file: string, access?: PathAccess): Promise<boolean>;
  approve(request: ToolApprovalRequest): Promise<boolean>;
  /**
   * The adapter registers a mid-turn input handler when the runtime supports
   * steering, and clears it when the turn no longer accepts input.
   */
  onSteer(handler: ((text: string) => Promise<boolean>) | undefined): void;
}

/** What a model list depends on besides the folder. */
export interface RuntimeModelContext {
  /** See RuntimeTurn.trusted: listing models can start a project's commands too. */
  trusted?: boolean;
  configuration?: RuntimeConfiguration;
  providers?(): Promise<RuntimeModel[]>;
}

export interface RuntimeDescriptor {
  id: RuntimeId;
  label: string;
  command?: string;
  /** Install directories searched after PATH and ~/.local/bin (relative to the home directory). */
  searchDirectories?: readonly string[];
  loginCommand?: string;
  session: "local" | "vendor";
  modelSource: "provider" | "catalog" | "session";
  mcp: "local" | "vendor" | "shared-https";
  capabilities: CapabilityAdapter;
  /** True when the runtime accepts guidance while a turn runs (see steeringMode). */
  steering: boolean;
  /**
   * How guidance reaches the model. "immediate": the vendor injects it into the
   * running turn (Codex turn/steer). "queued": it waits for the next model-turn
   * boundary and never alters an active provider call (native Penguin). null: no
   * guidance during runs. Contract: src/desktop/RUN_TURNS_CONTRACT.md.
   */
  steeringMode: "immediate" | "queued" | null;
  features: {
    requiresWorkspace: boolean;
    localTools: boolean;
    commands: boolean;
    regenerate: boolean;
  };
  models(cwd: string, context?: RuntimeModelContext): Promise<RuntimeModel[]>;
}

/**
 * A runtime as the application calls it. Every caller has to state the project's trust, so a forgotten one does not
 * compile; an adapter that still receives none treats the project as untrusted.
 */
export interface AgentRuntime extends RuntimeDescriptor {
  models(cwd: string, context: RuntimeModelContext & { trusted: boolean }): Promise<RuntimeModel[]>;
  run(turn: RuntimeTurn & { trusted: boolean }): Promise<RuntimeTerminal>;
}

export function defineRuntime(adapter: RuntimeDescriptor & {
  run(turn: RuntimeTurn): Promise<void | RuntimeTerminal>;
}): AgentRuntime {
  return {
    ...adapter,
    async run(turn) {
      let result: RuntimeTerminal;
      try {
        turn.signal.throwIfAborted();
        if (turn.threadId !== undefined && !/^[\w.:-]{1,256}$/.test(turn.threadId)) throw new Error("Invalid saved thread ID.");
        let started = false;
        result = await adapter.run({
          ...turn,
          async onThread(threadId) {
            if (!/^[\w.:-]{1,256}$/.test(threadId) || (turn.threadId && threadId !== turn.threadId)) {
              throw new Error("The runtime returned an invalid session identifier.");
            }
            await turn.onThread(threadId);
            turn.onEvent({ type: "session", session: { runtime: adapter.id, threadId } });
          },
          onEvent(event) {
            if (event.type === "start") started = true;
            if (!started && (event.type === "text" || event.type === "reasoning")) {
              started = true;
              turn.onEvent({ type: "start", turn: event.turn ?? 1 });
            }
            turn.onEvent(event);
          },
        }) ?? { state: "completed", code: 0 };
      } catch (error) {
        result = { state: "failed", code: 1, error: error instanceof Error ? error.message : String(error) };
      }
      if (turn.signal.aborted) result = { state: "cancelled", code: 0 };
      turn.onEvent({ type: "terminal", result });
      return result;
    },
  };
}

export const EXTERNAL_RUNTIME_IDS: readonly ExternalRuntimeId[] = Object.freeze(["codex", "antigravity", "opencode", "claude", "muse"]);

export function isExternalRuntime(value: unknown): value is ExternalRuntimeId {
  return typeof value === "string" && (EXTERNAL_RUNTIME_IDS as readonly string[]).includes(value);
}
