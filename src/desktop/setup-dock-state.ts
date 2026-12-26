import type { DockItem, DockSetup, DockSnapshot } from "./request-dock-state.js";
import type { OnboardingState } from "./ui-state.js";

// The setup item of the request dock: what is missing before a message can be sent. Its three steps are not the five of the
// "Getting started" checklist, which also counts trust, permissions and the first message ("N of 5 steps complete").
// State only, no DOM and no network. Contract: src/desktop/REQUEST_DOCK_CONTRACT.md.

export interface SetupInput {
  /** The open project. The Scratchpad counts: messages can be sent there. */
  projectId: string | null;
  /** The selected runtime gets its models from the provider profiles, as Penguin does. */
  usesProviders: boolean;
  hasModel: boolean;
  /** Whether the selected runtime is installed and signed in. Null while that is not known, which is no reason to ask. */
  runtimeReady: boolean | null;
  /** The stored checklist, or null until it has loaded. */
  onboarding: Pick<OnboardingState, "dismissed" | "completedAt"> | null;
}

export interface SetupProgress {
  needs: DockSetup["needs"];
  /** The step to do now, counted from 1. */
  step: number;
  total: 3;
  /** The setup dialog was closed before its end and can go on. */
  canResume: boolean;
}

const STEPS: readonly DockSetup["needs"][] = ["project", "provider", "runtime"];

/** The first missing step, or null when a message can be sent. */
export function setupProgress({ projectId, usesProviders, hasModel, runtimeReady, onboarding }: SetupInput): SetupProgress | null {
  const missing: Record<DockSetup["needs"], boolean> = {
    project: projectId === null, provider: usesProviders && !hasModel, runtime: runtimeReady === false,
  };
  const at = STEPS.findIndex(step => missing[step]);
  if (at < 0) return null;
  return { needs: STEPS[at], step: at + 1, total: 3, canResume: Boolean(onboarding?.dismissed && !onboarding.completedAt) };
}

/** The value for `setSetup` of a dock. */
export function setupDockOf(input: SetupInput): DockSetup | null {
  const progress = setupProgress(input);
  return progress && { needs: progress.needs };
}

/** The setup item of a dock, also while something else is shown: in an untrusted project the trust item comes first. */
export function setupItem({ active, waiting }: DockSnapshot): Extract<DockItem, { kind: "setup" }> | null {
  return [active, ...waiting].find(item => item?.kind === "setup") ?? null;
}
