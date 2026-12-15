// Per-conversation activity for the desktop side panel: the web sources tool
// calls returned and the helper agents a conversation ran. Derived from the
// chat timeline on every load, so nothing is stored twice and live events
// (tool_end, runtime_activity, agent_*) carry the same identities.
// Contract: src/desktop/ACTIVITY_CONTRACT.md.
import type { SessionEvent } from "../sessions/index.js";
import type { SubagentDisplay, ToolDisplay } from "../core/tool-display.js";
import type { ToolSource } from "../core/tool-sources.js";

export const ACTIVITY_VERSION = 1;
export const ACTIVITY_LIMITS = Object.freeze({ sources: 200, subagents: 100 });

export interface ActivitySource extends ToolSource {
  /** Tool call (native) or runtime item (Codex) that returned it first. */
  toolCallId: string;
  /** Timeline message holding that call's result. */
  messageId: string;
  turnId?: string;
  /** When that result was saved. */
  at: string;
}

export interface ActivitySubagent extends Omit<SubagentDisplay, "status"> {
  /** The `task` tool call ID; equals `id` in the live agent_started/agent_finished events. */
  id: string;
  messageId: string;
  turnId?: string;
  status: Exclude<SubagentDisplay["status"], "running">;
  /** Derived: finishedAt minus durationMs, or the time the delegating message was saved for older transcripts. */
  startedAt?: string;
  finishedAt: string;
  /** A saved transcript exists: `GET /api/sessions/:id/subagents/:subagentId` returns its entries. */
  hasTranscript: boolean;
}

export interface ConversationActivity {
  version: typeof ACTIVITY_VERSION;
  /** Unique by URL, in the order they were first returned. */
  sources: ActivitySource[];
  /** Oldest first. Only finished helpers: running ones exist only in the live stream. */
  subagents: ActivitySubagent[];
  truncated: { sources: boolean; subagents: boolean };
  limits: typeof ACTIVITY_LIMITS;
}

interface TimelineItem {
  id: string;
  role: string;
  timestamp: string;
  toolCallId?: string;
  turnId?: string;
  assistantEventIndex?: number;
  display?: ToolDisplay;
  activities?: Array<{ id: string; display: ToolDisplay }>;
}

export function conversationActivity(timeline: readonly TimelineItem[], events: readonly SessionEvent[],
  hasTranscript: (id: string) => boolean = () => false): ConversationActivity {
  const sources = new Map<string, ActivitySource>();
  const subagents: ActivitySubagent[] = [];
  const truncated = { sources: false, subagents: false };
  const addSources = (list: ToolSource[] | undefined, toolCallId: string, item: TimelineItem) => {
    for (const source of list ?? []) {
      if (sources.has(source.url)) continue;
      if (sources.size >= ACTIVITY_LIMITS.sources) { truncated.sources = true; return; }
      sources.set(source.url, { ...source, toolCallId, messageId: item.id, ...(item.turnId ? { turnId: item.turnId } : {}), at: item.timestamp });
    }
  };
  for (const item of timeline) {
    if (item.role !== "tool") continue;
    if (item.display && item.toolCallId) {
      addSources(item.display.sources, item.toolCallId, item);
      const agent = item.display.subagent;
      if (agent && item.display.title === "task") {
        if (subagents.length >= ACTIVITY_LIMITS.subagents) truncated.subagents = true;
        else {
          const finished = Date.parse(item.timestamp);
          const delegated = item.assistantEventIndex !== undefined ? events[item.assistantEventIndex]?.timestamp : undefined;
          const startedAt = agent.durationMs !== undefined && Number.isFinite(finished)
            ? new Date(finished - agent.durationMs).toISOString() : delegated;
          subagents.push({ ...agent, status: agent.status === "running" ? "stopped" : agent.status, id: item.toolCallId,
            messageId: item.id, ...(item.turnId ? { turnId: item.turnId } : {}),
            ...(startedAt ? { startedAt } : {}), finishedAt: item.timestamp, hasTranscript: hasTranscript(item.toolCallId) });
        }
      }
    }
    for (const activity of item.activities ?? []) addSources(activity.display.sources, activity.id, item);
  }
  return { version: ACTIVITY_VERSION, sources: [...sources.values()], subagents, truncated, limits: ACTIVITY_LIMITS };
}
