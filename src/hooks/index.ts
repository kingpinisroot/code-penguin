export const HOOK_EVENTS = ["session_start", "pre_tool", "post_tool", "stop", "compact",
  "agent_start", "agent_end", "tool_start", "tool_end", "approval_request"] as const;
export type HookEvent = typeof HOOK_EVENTS[number];

export interface HookDef {
  event: HookEvent;
  command: string;
  matcher?: string;
  /** The user's own label for the hook in the app; it does not change what runs. */
  name?: string;
  timeoutMs?: number;
  /** Extra environment for this hook's process (for example CLAUDE_PLUGIN_ROOT). */
  env?: Record<string, string>;
  /** Plugin that supplied this hook. */
  pluginId?: string;
  /** Original Claude Code event name; the hook then also receives Claude-style input fields. */
  claudeEvent?: string;
}
