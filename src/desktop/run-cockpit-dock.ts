import type { RequestFn } from "./renderer-types.js";
import { continuationOf, createRequestDock, type DockContinuation, type RequestDock } from "./request-dock-state.js";
import type { ApprovalCacheEntryView } from "./approval-run-cache.js";
import type { CockpitView } from "./run-cockpit-types.js";
import type { ApprovalCacheScope } from "./run-registry.js";

// Connects a conversation's view with its request dock (request-dock-state.ts), and reads and clears what a run may do
// without asking again. Contract: src/desktop/REQUEST_DOCK_CONTRACT.md.

/** The dock of a view, created on first use. */
export function dockOf(view: CockpitView): RequestDock {
  return view.dock ??= createRequestDock({ runId: view.id ?? null, sessionId: view.sessionId ?? null, projectId: view.projectId ?? null });
}

function continuationOfView({ running, finished, paused, loopGuard, limit, runtime, session }: CockpitView): DockContinuation | null {
  if (running && !finished) return null;
  const ranOn = limit?.runtime ?? runtime ?? session?.runtime ?? null;
  if (paused) return continuationOf({ state: "paused", turns: paused.turns }, ranOn, paused.skippedToolCalls);
  if (loopGuard) return continuationOf({ state: "failed", reason: "loop-guard" }, ranOn);
  return limit ? continuationOf({ state: "failed", reason: limit.kind, limit }, ranOn) : null;
}

/** Brings the dock's owner and continuation in line with the view, for a run that starts or ends and for a chat that is opened. */
export function syncDock(view: CockpitView): void {
  const dock = dockOf(view);
  dock.bindSession(view.sessionId ?? null, view.projectId ?? null);
  const next = continuationOfView(view);
  const { active, waiting } = dock.snapshot();
  const shown = [active, ...waiting].find(item => item && "continuation" in item);
  // The run note is drawn again for many reasons. Only a new end may redraw the dock.
  if (!next) dock.clearContinuation();
  else if (!shown || !("continuation" in shown) || JSON.stringify(shown.continuation) !== JSON.stringify(next)) dock.showContinuation(next);
}

// ---- Remembered approvals ---------------------------------------------------------

/** What to forget: one entry, or everything of a run, a chat, a project or the window. */
export type ApprovalCacheTarget = { scope: Exclude<ApprovalCacheScope, "all">; id: string } | { scope: "all" };

export interface ApprovalCacheClient {
  /** What active runs may do without asking again, oldest first. */
  list(filter?: { runId?: string; sessionId?: string; projectId?: string }): Promise<{ entries: ApprovalCacheEntryView[]; now: number }>;
  /** Makes the runs ask again. `entries` are the ones that remain in all runs. */
  clear(target: ApprovalCacheTarget): Promise<{ cleared: number; entries: ApprovalCacheEntryView[] }>;
}

export function approvalCacheClient(request: RequestFn): ApprovalCacheClient {
  return {
    list(filter = {}) {
      const params = new URLSearchParams(Object.entries(filter).filter(([, value]) => value));
      return request("/api/approvals/cache" + (params.size ? "?" + params : ""));
    },
    clear: target => request("/api/approvals/cache/clear", "POST", target),
  };
}
