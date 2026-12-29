import { mountRunRegistry } from "./run-cockpit-registry.js";
import { mountRunSender, sameAttachments } from "./run-cockpit-send.js";
import { endNote, helpersOf, mountRunStatus } from "./run-cockpit-status.js";
import type { RunRegistryUi } from "./run-cockpit-registry.js";
import type { RunStatusUi } from "./run-cockpit-status.js";
import type { RunCockpitDeps } from "./run-cockpit-types.js";

export { dockOf } from "./run-cockpit-dock.js";
export type { ApprovalCacheClient, ApprovalCacheTarget } from "./run-cockpit-dock.js";
export type { ActivityModel, CockpitLimit, CockpitView, FailedSend, RunOutcomeRecord } from "./run-cockpit-types.js";

/**
 * Starts, follows and lists the runs of this window. Each part imports only parts below it. The
 * status and the registry reach the sender above them through the two functions passed in here.
 */
export function mountRunCockpit(deps: RunCockpitDeps) {
  const status: RunStatusUi = mountRunStatus(deps, text => sender.runCommand(text));
  const registry: RunRegistryUi = mountRunRegistry(deps, status, view => sender.runFollowUp(view));
  const sender = mountRunSender(deps, status, registry);
  const { serverNow, renderHelperStrip, stopHelper, restoredStatus, runPhase, updateTimers, renderRunNote } = status;
  const { runTitle, focusRun, updateRunCount, restoreRuns, refreshLane, reattachRun, approvalCache } = registry;
  const { failedSends, removeFailure, runChat, runFollowUp, runCommand } = sender;

  return {
    serverNow, helpersOf, renderHelperStrip, stopHelper, restoredStatus, runTitle, focusRun,
    runPhase, updateTimers, updateRunCount, restoreRuns, refreshLane, endNote, runCommand, renderRunNote,
    reattachRun, approvalCache, failedSends, sameAttachments, removeFailure, runChat, runFollowUp,
  };
}
