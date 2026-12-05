export const HOOK_EVENTS = ["session_start", "pre_tool", "post_tool", "stop", "compact",
  "agent_start", "agent_end", "tool_start", "tool_end", "approval_request"] as const;
export type HookEvent = typeof HOOK_EVENTS[number];

export interface HookDef {
  event: HookEvent;
  command: string;
  matcher?: string;
  timeoutMs?: number;
}
