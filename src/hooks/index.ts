// PENGUIN: lifecycle hook definitions placeholder.
export type HookEvent =
  | "session_start"
  | "pre_tool"
  | "post_tool"
  | "stop"
  | "compact"
  | "agent_start"
  | "agent_end"
  | "tool_start"
  | "tool_end"
  | "approval_request";

export interface HookDef {
  event: HookEvent;
  command: string;
  matcher?: string;
  timeoutMs?: number;
}
