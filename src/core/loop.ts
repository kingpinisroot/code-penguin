// PENGUIN: core agent loop - drives LLM <-> tool execution (M2).
export interface AgentLoopOptions {
  prompt: string;
  model?: string;
  workspace: string;
  maxTurns?: number;
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<void> {
  void opts;
  throw new Error("not implemented: core/loop (M2)");
}
