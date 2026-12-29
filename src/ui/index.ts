// PENGUIN: typed UI event stream shared by TTY, JSON and headless UIs.
export type UiEventType =
  | "log"
  | "tool_start"
  | "tool_end"
  | "tool_error"
  | "agent_thought"
  | "agent_started"
  | "agent_status"
  | "agent_event"
  | "agent_delta"
  | "agent_finished"
  | "diff"
  | "spin"
  | "stop"
  /** Context changes: rule activation, compaction and invariant reloads. Never carries file contents. */
  | "context"
  /** The run reached its model turn limit: automatic continuation or stop. */
  | "turn_limit"
  /** Self-healing recovery: context overflow, truncation, provider backoff or loop guard. */
  | "recovery"
  /** The run stopped at a safe boundary because the user paused it. */
  | "run_paused"
  /** Background delegated tasks: the run waits for them, or delivered their results to the model. */
  | "background";

export interface ToolStartData {
  name: string;
  args?: Record<string, unknown>;
}

export interface ToolEndData {
  tool: string;
  result?: unknown;
  durationMs?: number;
}

export interface ToolErrorData {
  tool: string;
  error: unknown;
}

export interface DiffData {
  path?: string;
  before?: string;
  after?: string;
}

export interface StopData {
  reason: string;
}

export type UiEventData =
  | string
  | ToolStartData
  | ToolEndData
  | ToolErrorData
  | DiffData
  | StopData
  | Record<string, unknown>;

export interface UiEvent {
  type: UiEventType;
  data?: UiEventData;
  ts?: number;
  /** The helper this event comes from, for renderers that print nested events in one stream. */
  agent?: { id: string; name: string };
}

export interface Ui {
  onEvent(ev: UiEvent): Promise<void>;
}

export class NullUI implements Ui {
  async onEvent(_ev: UiEvent): Promise<void> {
    // Intentionally silent; used by --json/headless modes and tests.
  }
}
