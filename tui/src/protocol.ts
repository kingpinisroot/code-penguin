export interface TuiResponse {
  id?: string;
  type: "result" | "error" | "event";
  event?: string;
  data?: unknown;
  error?: string;
  version?: number;
}

export interface RunStartResult {
  runId: string;
  sessionId: string;
  status: string;
  alreadyRunning?: boolean;
  duplicate?: boolean;
}

export function runStartOutcome(started: Pick<RunStartResult, "alreadyRunning" | "duplicate">): "busy" | "handled" | "started" {
  return started.alreadyRunning ? "busy" : started.duplicate ? "handled" : "started";
}
