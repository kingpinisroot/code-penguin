import type { RunEnd } from "../sessions/run-end.js";
import type { ShellMode } from "./permissions.js";
import { continuationKind, type ContinuationKind } from "./request-dock-state.js";

// How far the agent of a chat is confined, and whether a chat needs its user. Both are read from structured state, never from
// texts of the interface. No DOM and no network. Contract: src/desktop/REQUEST_DOCK_CONTRACT.md.

// ---- Sandbox ----------------------------------------------------------------------

/**
 * `sandboxed`: Penguin's agent works in the workspace, its shell in the OS sandbox. `read-only`: the same without writing.
 * `off`: nothing confines the agent, whichever runtime it is. `vendor`: an external runtime applies the limits itself.
 */
export type SandboxMode = "sandboxed" | "read-only" | "off" | "vendor";

export interface SandboxInput {
  /** The chat's active run. It keeps the policy it started with, so it counts more than what is selected now. */
  run?: { policy?: string | null; runtime?: string | null } | null;
  /** What the next message uses: the shell mode of the selected preset, `permissionShell(activePermissionPreset())`. */
  permission?: { shell?: ShellMode } | null;
  /** The selected runtime, or the one of the active run. `session` is "vendor" for external runtimes. */
  runtime?: { id: string; label?: string; session?: "local" | "vendor" } | null;
  /** `sandbox` of GET /api/permissions, when it was read for this chat. It is the saved policy, not that of a run. */
  effective?: { effectiveMode?: ShellMode; effectiveNetwork?: string; enforcement?: { status: string } } | null;
  /** The project's trust. */
  trust?: { trusted: boolean; review?: unknown } | null;
}

export interface SandboxStatus {
  mode: SandboxMode;
  label: "Sandboxed" | "Read only" | "No sandbox" | "Runtime sandbox";
  /** Whether this is the policy of the active run or the one for the next message. */
  source: "run" | "next";
  /** The policy behind `mode`. For `vendor` it is what the runtime was asked to apply. */
  access: ShellMode;
  /** Name of the external runtime. */
  runtime: string | null;
  /** False when the OS sandbox is missing or incomplete here. Shell commands are then refused, not run without it. */
  available: boolean | null;
  /** Shell network. Null when it was not read, or when an external runtime decides. */
  network: "blocked" | "host" | null;
  /** The project's own settings: in use, left out, or waiting for the user's review. */
  projectSettings: "active" | "restricted" | "review" | null;
}

const LABELS = { sandboxed: "Sandboxed", "read-only": "Read only", off: "No sandbox", vendor: "Runtime sandbox" } as const satisfies
  Record<SandboxMode, SandboxStatus["label"]>;

/** The shell mode behind a run's policy. Unknown values stay unknown. */
const shellOfPolicy = (policy: string | null | undefined): ShellMode | undefined =>
  policy === "full-access" ? "off" : policy === "read-only" || policy === "workspace-write" ? policy : undefined;

/** Null when the state does not say. Show no protection then, rather than one that may not be there. */
export function resolveSandboxStatus({ run, permission, runtime, effective, trust }: SandboxInput): SandboxStatus | null {
  const access = run ? shellOfPolicy(run.policy) : effective?.effectiveMode ?? permission?.shell;
  if (!access) return null;
  const vendor = runtime?.session === "vendor";
  const mode: SandboxMode = access === "off" ? "off" : vendor ? "vendor" : access === "read-only" ? "read-only" : "sandboxed";
  const saved = run ? undefined : effective;
  const network = saved?.effectiveNetwork;
  return {
    mode, label: LABELS[mode], source: run ? "run" : "next", access,
    runtime: vendor ? runtime.label ?? runtime.id : null,
    available: access === "off" || !saved?.enforcement ? null : saved.enforcement.status === "full",
    network: access === "off" ? "host" : vendor || !network ? null : network === "host" ? "host" : "blocked",
    projectSettings: !trust ? null : trust.review ? "review" : trust.trusted ? "active" : "restricted",
  };
}

// ---- Attention --------------------------------------------------------------------

export type AttentionReason = "approval" | ContinuationKind;

export interface AttentionInput {
  /** Open requests of the chat's run. */
  pendingApprovals?: number;
  /** The chat has an active run. How an earlier one ended does not matter then. */
  running?: boolean;
  /** How the last run ended: what this window saw, otherwise `runEnd` of the chat list. */
  runEnd?: Pick<RunEnd, "state" | "reason"> | null;
}

/**
 * Why a chat belongs under "Needs you", or null. Other failures keep their own mark (`runNeedsLook`): there is nothing to
 * decide or to continue.
 */
export function sessionNeedsAttention({ pendingApprovals = 0, running = false, runEnd }: AttentionInput): AttentionReason | null {
  if (pendingApprovals > 0) return "approval";
  return running ? null : continuationKind(runEnd);
}
