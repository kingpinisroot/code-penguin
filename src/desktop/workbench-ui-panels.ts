import { mountBrowser } from "./workbench-browser-ui.js";
import { mountTerminals } from "./workbench-terminal.js";
import { destinations } from "./commands.js";
import { workspaceFileActions } from "./workbench-file-actions.js";
import { mountActivityPanel } from "./activity-panel.js";
import { mountDocuments } from "./workbench-documents.js";
import { mountSidechat } from "./workbench-sidechat.js";
import { quickOpen, watchWorkspace } from "./workbench-live.js";
import { mountAIReview } from "./workbench-ai-review.js";
import { reviewViews } from "./workbench-review.js";
import { mountExplorers, mountViewers } from "./workbench-ui-explorer.js";
import type { PanelActivity } from "./activity-panel.js";
import type { WorkbenchTabs } from "./workbench-ui-tabs.js";
import type { BrowserHost, LiveEvent, StageActions, TabViews, WorkbenchDeps, WorkbenchState } from "./workbench-ui-types.js";

// What the tabs show. This module mounts every panel, connects the panels with each other, and
// tells them when the chat or the files of the project change.

export type WorkbenchPanels = ReturnType<typeof mountWorkbenchPanels>;

export function mountWorkbenchPanels(deps: WorkbenchDeps, state: WorkbenchState, { names, lastTab }: WorkbenchTabs, actions: StageActions,
  changesCounted: (count: number) => void) {
  const {
    $, el, button, icon, request, notice, markdown, transientMenus, chat, documents, browserHost, syncProject, repositoryChanged,
    formatDuration, serverNow, stopHelper,
  } = deps;
  const { reveal, openFile, setOpen, closeDetails } = actions;
  const panel = $("workbench");
  let chatId: string | undefined, worktreePath: string | undefined, stopWatch: (() => void) | undefined;
  const viewers = mountViewers(deps, state, actions);
  const { workbenchState, loadInto, patch } = viewers;

  // ---- Browser ----------------------------------------------------------------
  // Internal host contract: tab names must be registered workbench tabs.
  // Independent docks can supply reveal(), visible() and fullscreen() hooks.
  const viewport = browserHost?.element instanceof Element ? browserHost.element : $("browser-viewport");
  const browserTab = names.includes(browserHost?.tab!) ? browserHost!.tab! : "browser";
  const ownerTab = $("tab-" + browserTab);
  const tools = $(destinations.Tools.button);
  function markBrowserPending(pending: boolean) {
    tools.classList.toggle("browser-running", pending);
    ownerTab.classList.toggle("browser-running", pending);
    tools.title = pending ? "Show running browser" : destinations.Tools.label;
    if (pending) tools.setAttribute("aria-description", tools.title);
    else tools.removeAttribute("aria-description");
  }
  const host: BrowserHost = {
    element: viewport,
    tab: browserTab,
    visible: typeof browserHost?.visible === "function" ? () => browserHost.visible!()
      : () => viewport.isConnected && viewport.checkVisibility({ visibilityProperty: true }),
    fullscreen: () => state.fullscreen || (typeof browserHost?.fullscreen === "function" && browserHost.fullscreen()),
    reveal() {
      if (typeof browserHost?.reveal === "function") return browserHost.reveal();
      if (!panel.contains(viewport)) return viewport.scrollIntoView({ block: "nearest" });
      if (state.suspended) return markBrowserPending(true);
      setOpen(true, { name: browserTab });
    },
  };
  const browser = mountBrowser($, transientMenus, {
    el, button, request, workbenchState, host, markBrowserPending,
    overlay: state.overlay,
  });

  // ---- Reviews, chat and files ------------------------------------------------
  const review = reviewViews({ el, button, patch, loadInto, openFile });
  const ai = mountAIReview({ $, el, button, request, chat, projectId: () => state.project?.id,
    visible: () => !panel.hidden && state.layout.upper === "review", close: () => setOpen(false),
    reviewsChanged: () => views.diffs.annotate(),
    openFinding(finding) {
      reveal("diffs");
      views.diffs.navigate({ kind: "diff", path: finding.path, staged: finding.diff === "staged", finding });
      $("diffs-expand").focus({ preventScroll: true });
    } });
  const activity = mountActivityPanel({ $, el, button, icon, request, repositoryChanged, changesCounted, formatDuration, markdown, reveal, closeDetails, serverNow, stopHelper,
    toolActivity: chat.toolActivity, reasoningBlock: chat.reasoningBlock, helperLogo: chat.helperLogo,
    notice, modal: documents.modal, patch, canRestore: chat.canRestore,
    restored(session) {
      chat.restored(session);
      void activity.git(state.project);
      for (const name of ["files", "diffs"] as const) {
        if (state.layout.upper === name && !panel.hidden) views[name].refresh();
        else views[name].invalidate();
      }
    },
    openDiff(path, patches) {
      reveal("diffs");
      views.diffs.navigate({ kind: "turn", path, patches });
      $("diffs-expand").focus({ preventScroll: true });
    },
  });
  const sidechat = mountSidechat({ $, el, button, request, markdown, chat, presence: activity.sidechat });
  const docs = mountDocuments({ $, el, button, icon, request, markdown, notice, reveal, ...documents });
  const fileActions = workspaceFileActions({ notice, context: () => ({ projectId: state.project!.id, ...(chatId ? { session: chatId } : {}) }) });
  const views: TabViews = { ...mountExplorers(deps, state, viewers, { activity, ai, review, fileActions, lastTab }, actions), review: ai };
  const terminals = mountTerminals({ $, el, button, request, notice, context: () => ({ projectId: state.project?.id, session: chatId }) });
  const closeQuickOpen = quickOpen({ $, el, request, choose: openFile, currentProject: () => state.project });

  // ---- Live updates -----------------------------------------------------------
  const stopWatching = () => stopWatch?.();
  function watch() {
    stopWatching();
    stopWatch = undefined;
    void activity.git(state.project);
    if (state.project) {
      stopWatch = watchWorkspace({ projectId: state.project.id, request, status: $("wb-watch"),
        syncProject: changed => syncProject(changed).catch((error: unknown) => notice((error as Error).message)),
        refresh(event?: LiveEvent) {
          if (event?.type === "session_title_changed") {
            const detail = event as { sessionId?: string; title?: string; titleSource?: "auto" | "default" | "user" };
            if (detail.sessionId && detail.title && detail.titleSource) deps.sessionTitleChanged?.(detail.sessionId, detail.title, detail.titleSource);
            return;
          }
          if (event?.type === "artifact_changed" || event?.type === "memory_draft_changed") return docs.event(event.type, event);
          void activity.git(state.project);
          if (!event) docs.refresh();
          for (const [name, view] of Object.entries(views)) {
            if (!panel.hidden && state.layout.upper === name) view.refresh(event);
            else view.invalidate();
          }
        },
      });
    }
  }
  function syncChat(id: string | undefined, locked: boolean, conversation: PanelActivity, path: string | undefined) {
    const previousId = chatId;
    const folderChanged = path !== worktreePath;
    if (id !== chatId || folderChanged) {
      chatId = id;
      worktreePath = path;
      closeQuickOpen();
      if (folderChanged) {
        review.reset();
        for (const view of Object.values(views)) view.reset();
        const { upper } = state.layout;
        if (!panel.hidden && upper && (upper !== "review" || chatId === previousId)) views[upper]?.load();
      }
      watch();
    }
    browser.syncChat(id);
    activity.sync(id, conversation);
    docs.session(id);
    ai.syncChat(id, locked);
    sidechat.sync(id);
  }

  return {
    browser, browserTab, revealBrowser: host.reveal, markBrowserPending, review, ai, activity, sidechat, docs, views, fileActions, terminals,
    closeQuickOpen, watch, stopWatching, syncChat,
  };
}
