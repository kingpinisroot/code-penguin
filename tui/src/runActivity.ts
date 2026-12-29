/** The run's activity line. Several subagents can work at once, so the end of one does not clear it. */
export class RunActivity {
  private readonly subagents = new Set<string>();

  /** The line after this event of the run; undefined leaves it as it is. */
  update(kind: string | undefined, data: unknown): string | undefined {
    const { id, name } = (data && typeof data === "object" ? data : {}) as { id?: unknown; name?: unknown };
    if (kind === "tool_start") return "Running " + (typeof name === "string" ? name : "tool") + "…";
    if (kind === "agent_started" && typeof id === "string") this.subagents.add(id);
    if (kind === "agent_finished" && typeof id === "string") this.subagents.delete(id);
    if (kind === "agent_finished" || kind === "tool_end" || kind === "tool_error") {
      const count = this.subagents.size;
      return count ? `${count} subagent${count === 1 ? "" : "s"} running` : "";
    }
    return kind?.startsWith("agent_") ? kind.replace("agent_", "Subagent: ") : undefined;
  }

  /** The run ended: nothing works any more. */
  clear(): void {
    this.subagents.clear();
  }
}
