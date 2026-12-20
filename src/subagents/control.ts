// PENGUIN: stopping one helper of a run without ending the run itself.
// Every helper registers its own abort signal here for as long as it works;
// the desktop stops it by ID (POST /api/subagent/stop).

/** Why a helper ended, as its tool result, transcript and chat row say it. */
export const SUBAGENT_STOPPED = "The user stopped this subagent before it finished.";

/** Added to the tool result of a stopped helper, so the lead does not simply start it again. */
export const SUBAGENT_STOPPED_NOTE = "Continue without this subagent. Do not start it again unless the user asks for it.";

/** Whether a helper's error means it was stopped (with the run, or alone) instead of failing. */
export function isStoppedError(error: unknown): boolean {
  return error === "Run stopped" || error === SUBAGENT_STOPPED;
}

export interface SubagentHandle {
  /** Aborts when the user stops this helper. */
  signal: AbortSignal;
  /** The helper ended; its ID can no longer be stopped. */
  dispose(): void;
}

/** The helpers of one run that can be stopped alone. */
export class SubagentControls {
  readonly #active = new Map<string, AbortController>();

  register(id: string): SubagentHandle {
    const controller = new AbortController();
    this.#active.set(id, controller);
    return { signal: controller.signal, dispose: () => { if (this.#active.get(id) === controller) this.#active.delete(id); } };
  }

  has(id: string): boolean { return this.#active.has(id); }

  isStopping(id: string): boolean { return this.#active.get(id)?.signal.aborted === true; }

  /** Stop one helper. False when it has already ended (or was never registered). Repeating it is harmless. */
  stop(id: string): boolean {
    const controller = this.#active.get(id);
    if (!controller) return false;
    controller.abort();
    return true;
  }
}

/**
 * Reports what a helper is doing at most once per interval while nothing
 * changes, so a long silent phase (reasoning, streaming a large argument)
 * still shows that the helper is alive.
 */
export function activityPulse(report: (activity: string) => void, intervalMs = 1000): (activity: string) => void {
  let last = 0;
  let previous: string | undefined;
  return (activity) => {
    const now = Date.now();
    if (activity === previous && now - last < intervalMs) return;
    last = now;
    previous = activity;
    report(activity);
  };
}
