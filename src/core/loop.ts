// PENGUIN: agent loop orchestration placeholder.
export interface AgentLoopOptions {
  prompt: string;
  model?: string;
  workspace: string;
}

export async function runAgentLoop(
  _opts: AgentLoopOptions,
): Promise<void> {
  throw new Error("not implemented: core/loop");
}
