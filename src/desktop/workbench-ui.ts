// The workbench beside the chat: Git, files, browser, terminal and the other tools, one per tab.
import { emptyLayout } from "./workbench-layout.js";
import { mountToolRail } from "./workbench-rail.js";
import { mountWorkbenchPanels } from "./workbench-ui-panels.js";
import { mountWorkbenchStage } from "./workbench-ui-stage.js";
import { mountWorkbenchTabs } from "./workbench-ui-tabs.js";
import type { StageActions, Workbench, WorkbenchDeps, WorkbenchState } from "./workbench-ui-types.js";

export type { Workbench, WorkbenchRoute } from "./workbench-ui-types.js";

/**
 * Mounts the tabs and the tool rail, then the panels they show, then the stage that opens and sizes
 * them. Each part imports only parts below it. The others reach the stage through the functions passed in here.
 */
export function mountWorkbench(deps: WorkbenchDeps): Workbench {
  const state: WorkbenchState = {
    overlay: matchMedia("(max-width: 1024px)"), project: undefined, active: "files", layout: emptyLayout(), destination: undefined, fullscreen: false, suspended: false,
  };
  const actions: StageActions = {
    activate: name => stage.activate(name),
    reveal: name => stage.reveal(name),
    openFile: (path, deleted) => stage.openFile(path, deleted),
    setOpen: (open, options) => stage.setOpen(open, options),
    closeDetails: () => stage.closeDetails(),
    dismissOverlay: () => stage.dismissOverlay(),
    notifyNavigation: push => stage.notifyNavigation(push),
  };
  const tabs = mountWorkbenchTabs(deps, state, actions);
  const rail = mountToolRail(deps, tool => stage.toggle(tool));
  const panels = mountWorkbenchPanels(deps, state, tabs, actions, rail.changes);
  const stage = mountWorkbenchStage(deps, state, tabs, panels, rail);
  const { activity, ai, browser, docs, fileActions, review, sidechat, syncChat, views } = panels;
  const { toggleTerminal, reveal, openFile, dismissOverlay, resize, suspend, restore, setProject, layoutFor, exitBrowserFullscreen } = stage;

  return {
    leaveEditor: views.files.leaveEditor,
    toggleTerminal, reveal, openFile, fileActions, dismissOverlay, resize, suspend,
    get route() { return stage.route(); },
    restore, setProject, layoutFor, activity, syncChat, docs,
    syncSideModel: sidechat.controls,
    refreshReview: ai.refresh,
    artifact: review.artifact,
    withMenu: browser.withMenu,
    browserRun: browser.runStarted,
    exitBrowserFullscreen,
  };
}
