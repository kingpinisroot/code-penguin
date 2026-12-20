// What the helpers of one run are doing right now, built from the run's own
// event stream. GET /api/runs reports it, so a window that reloads (and the
// run cockpit) shows the same states as the live chat.
// Contract: src/desktop/ACTIVITY_CONTRACT.md, "Live state and stopping".
import { SubagentControls } from "../subagents/control.js";

export type SubagentState = "queued" | "running" | "waiting_approval" | "stopping";

export interface LiveSubagent {
  id: string;
  name: string;
  status: SubagentState;
  /** Tool or phase, for example "Grep", "thinking" or "writing". */
  activity: string | null;
  startedAt: number;
  /** When the helper last did anything (epoch milliseconds). */
  lastActivityAt: number;
  canStop: boolean;
}

const MAX_LIVE = 100;
const text = (value: unknown, limit: number) => typeof value === "string" && value ? value.slice(0, limit) : undefined;
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export class RunSubagents {
  readonly controls = new SubagentControls();
  readonly #live = new Map<string, LiveSubagent>();
  readonly #approvals = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Follow one event of the run's stream. Other events are ignored. */
  track(type: string, raw: unknown): void {
    if (!type.startsWith("agent_")) return;
    const data = record(raw);
    const id = text(data.id, 256);
    if (!id) return;
    if (type === "agent_finished") {
      this.#live.delete(id);
      this.#approvals.delete(id);
      return;
    }
    const at = this.now();
    if (type === "agent_started") {
      if (this.#live.size >= MAX_LIVE) return;
      const queued = data.status === "queued";
      this.#live.set(id, { id, name: text(data.name, 200) ?? "Subagent", status: queued ? "queued" : "running",
        activity: queued ? null : "starting", startedAt: at, lastActivityAt: at, canStop: data.canStop === true });
      return;
    }
    const agent = this.#live.get(id);
    if (!agent) return;
    agent.lastActivityAt = at;
    if (type === "agent_delta") agent.activity = "writing";
    else if (type === "agent_status") {
      if (data.status === "running" && agent.status === "queued") agent.startedAt = at;
      const status = data.status as SubagentState | undefined;
      if (status && agent.status !== "stopping") agent.status = status;
      agent.activity = text(data.activity, 120) ?? agent.activity;
    } else if (type === "agent_event") {
      const event = record(data.event);
      if (event.type === "tool_start") agent.activity = text(record(event.data).name, 120) ?? "tool";
      else if (event.type === "tool_end" || event.type === "tool_error") agent.activity = "thinking";
    }
  }

  get(id: unknown): LiveSubagent | undefined {
    return typeof id === "string" ? this.#live.get(id) : undefined;
  }

  list(): LiveSubagent[] {
    return [...this.#live.values()].map((agent) => ({ ...agent }));
  }

  /** The helper opened (+1) or settled (-1) an approval. Returns the state to announce, if it changed. */
  approval(id: string, change: 1 | -1): SubagentState | undefined {
    const before = this.#approvals.get(id) ?? 0;
    const open = Math.max(0, before + change);
    if (!this.#live.has(id)) return undefined;
    if (open) this.#approvals.set(id, open);
    else this.#approvals.delete(id);
    if (Boolean(before) === Boolean(open) || this.#live.get(id)!.status === "stopping") return undefined;
    return open ? "waiting_approval" : "running";
  }
}
