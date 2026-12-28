// Per-conversation activity for the desktop side panel: the web sources tool
// calls returned and the helper agents a conversation ran. Derived from the
// chat timeline on every load, so nothing is stored twice and live events
// (tool_end, runtime_activity, agent_*) carry the same identities.
// Contract: src/desktop/ACTIVITY_CONTRACT.md.
import { redactSecretsInString, type SessionEvent } from "../sessions/index.js";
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

export interface ActivitySubagent extends Omit<SubagentDisplay, "status" | "id"> {
  /**
   * Equals `id` in the live agent_started/agent_finished events: the `task`
   * tool call ID, the `delegate_task` subagentId, or an external runtime's child ID.
   */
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
  /** When the call ended, if its result was saved later. */
  completedAt?: string;
  toolCallId?: string;
  turnId?: string;
  assistantEventIndex?: number;
  display?: ToolDisplay;
  activities?: Array<{ id: string; display: ToolDisplay }>;
}

/** Copies one field unless the target already has it. */
function fillIn<K extends keyof SubagentDisplay>(target: Pick<SubagentDisplay, K>, source: Pick<SubagentDisplay, K>, key: K) {
  if (target[key] === undefined && source[key] !== undefined) target[key] = source[key];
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
  const seen = new Map<string, number>();
  const addSubagent = (agent: SubagentDisplay, id: string, item: TimelineItem) => {
    const known = seen.get(id);
    if (known !== undefined) {
      // The same helper reported twice (a runtime row and its lifecycle): keep the first, fill in what it lacks.
      const first = subagents[known];
      for (const key of ["runtime", "runtimeLabel", "model", "provider", "delegated", "summary", "error", "task"] as const) {
        fillIn(first, agent, key);
      }
      return;
    }
    if (subagents.length >= ACTIVITY_LIMITS.subagents) { truncated.subagents = true; return; }
    // Damaged data may hold a time no start can be derived from. The next best one is used then.
    const startOf = (end: string) => {
      const start = new Date(Date.parse(end) - (agent.durationMs ?? 0));
      return Number.isNaN(start.getTime()) ? undefined : start.toISOString();
    };
    const finishedAt = item.completedAt && startOf(item.completedAt) ? item.completedAt : item.timestamp;
    const delegated = item.assistantEventIndex !== undefined ? events[item.assistantEventIndex]?.timestamp : undefined;
    const startedAt = agent.durationMs !== undefined ? startOf(finishedAt) ?? delegated : delegated;
    const { id: _id, ...details } = agent;
    seen.set(id, subagents.length);
    subagents.push({ ...details, status: agent.status === "running" ? "stopped" : agent.status, id,
      messageId: item.id, ...(item.turnId ? { turnId: item.turnId } : {}),
      ...(startedAt ? { startedAt } : {}), finishedAt, hasTranscript: hasTranscript(id) });
  };
  for (const item of timeline) {
    if (item.role !== "tool") continue;
    if (item.display && item.toolCallId) {
      addSources(item.display.sources, item.toolCallId, item);
      const agent = item.display.subagent;
      // Native helpers (`task`) and cross-runtime delegates (`delegate_task`, keyed by their subagentId).
      if (agent && (item.display.title === "task" || item.display.title === "delegate_task")) {
        addSubagent(agent, agent.id ?? item.toolCallId, item);
      }
    }
    for (const activity of item.activities ?? []) {
      addSources(activity.display.sources, activity.id, item);
      // External runtime helpers (OpenCode child sessions, Claude Code Task/Agent) and their delegates.
      const agent = activity.display.subagent;
      if (agent) addSubagent(agent, agent.id ?? activity.id, item);
    }
  }
  // A background helper's outcome is saved with the message that delivered it, or with the task_status result
  // that read it; one never delivered counts as stopped.
  const statusOutcome = (event: SessionEvent) => {
    if (event.type !== "tool" || typeof event.content !== "string" || !event.content.startsWith("{") || !event.content.includes("\"taskId\"")) return [];
    try {
      const result = JSON.parse(event.content) as Record<string, unknown>;
      return typeof result.taskId === "string" && "output" in result
        ? [{ id: result.taskId, status: result.status, summary: result.output, error: result.error, durationMs: result.durationMs }] : [];
    } catch { return []; }
  };
  for (const event of events) {
    const outcomes = event.type === "user" && Array.isArray(event.background?.outcomes) ? event.background.outcomes : statusOutcome(event);
    for (const outcome of outcomes as Array<Record<string, unknown> | undefined>) {
      const known = typeof outcome?.id === "string" ? seen.get(outcome.id) : undefined;
      if (known === undefined || typeof outcome?.status !== "string" || !["completed", "failed", "stopped"].includes(outcome.status)) continue;
      const agent = subagents[known];
      agent.status = outcome.status as typeof agent.status;
      if (typeof outcome.summary === "string") agent.summary = redactSecretsInString(outcome.summary).slice(0, 4000);
      if (typeof outcome.error === "string") agent.error = redactSecretsInString(outcome.error).slice(0, 1000);
      if (typeof outcome.durationMs === "number" && Number.isFinite(outcome.durationMs) && outcome.durationMs >= 0) {
        agent.durationMs = Math.round(outcome.durationMs);
      }
      if (typeof event.timestamp === "string") agent.finishedAt = event.timestamp;
    }
  }
  return { version: ACTIVITY_VERSION, sources: [...sources.values()], subagents, truncated, limits: ACTIVITY_LIMITS };
}
