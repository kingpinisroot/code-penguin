import { AsyncLocalStorage } from "node:async_hooks";

// Durations are cumulative. Concurrent calls may overlap, and sandbox setup
// during tool execution is already part of that tool's elapsed time.
export interface RunTiming {
  providerMs: number;
  toolMs: number;
  sandboxSetupMs: number;
}

export const runTiming = new AsyncLocalStorage<RunTiming>();

export async function measureSandboxSetup<T>(prepare: () => Promise<T>): Promise<T> {
  const timing = runTiming.getStore();
  if (!timing) return prepare();
  const start = performance.now();
  try { return await prepare(); }
  finally { timing.sandboxSetupMs += Math.round(performance.now() - start); }
}
