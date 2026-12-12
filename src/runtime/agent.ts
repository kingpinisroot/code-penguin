import type { ResponseMetadata, ToolApprovalRequest } from "../core/loop.js";
import type { SourceReference } from "../sources.js";

export type RuntimeId = "penguin" | "codex" | "antigravity";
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
  efforts: string[];
  defaultEffort?: string;
}

export interface RuntimeSelection {
  model?: string;
  effort?: string;
}

export interface RuntimeConfiguration {
  model?: string;
  effort?: string;
  models: Array<{ id: string; name: string }>;
  efforts: Array<{ id: string; name: string }>;
}

export interface RuntimeLink {
  runtime: ExternalRuntimeId;
  threadId: string;
}

export type RuntimeEvent =
  | { type: "text" | "reasoning"; delta: string }
  | { type: "activity"; id: string; name: string; status: string; output?: string }
  | { type: "configuration"; configuration: RuntimeConfiguration }
  | { type: "usage"; metadata: ResponseMetadata };

export interface RuntimeMcpHttpServer {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface RuntimeTurn {
  cwd: string;
  threadId?: string;
  policy: RuntimePolicy;
  selection?: RuntimeSelection;
  prompt: string;
  attachments: SourceReference[];
  mcpServers?: RuntimeMcpHttpServer[];
  signal: AbortSignal;
  onThread(threadId: string): Promise<void>;
  onEvent(event: RuntimeEvent): void;
  canEdit(file: string): Promise<boolean>;
  approve(request: ToolApprovalRequest): Promise<boolean>;
  /**
   * The adapter registers a mid-turn input handler when the runtime supports
   * steering, and clears it when the turn no longer accepts input.
   */
  onSteer(handler: ((text: string) => Promise<boolean>) | undefined): void;
}

export interface AgentRuntime {
  id: ExternalRuntimeId;
  label: string;
  command: string;
  loginCommand: string;
  models?(cwd: string): Promise<RuntimeModel[]>;
  run(turn: RuntimeTurn): Promise<void>;
}

export function isExternalRuntime(value: unknown): value is ExternalRuntimeId {
  return value === "codex" || value === "antigravity";
}
