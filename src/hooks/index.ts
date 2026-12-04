// PENGUIN: lifecycle hooks (M3).
export type HookEvent = "session_start" | "pre_tool" | "post_tool" | "stop" | "compact";

export interface HookDef {
  event: HookEvent;
  command: string;
  matcher?: string;
  timeoutMs?: number;
}
