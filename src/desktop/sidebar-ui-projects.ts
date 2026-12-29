import { rowFocus } from "./sidebar-ui-list.js";
import type { GitStatusResponse } from "./git-read.js";
import type { HttpMethod, RequestFailure } from "./renderer-types.js";
import type { ChatsUi } from "./sidebar-ui-chats.js";
import type { ChatListUi } from "./sidebar-ui-list.js";
import type { Project, SavedSession, SessionItem, SidebarDeps } from "./sidebar-ui-types.js";

// Projects and their worktrees, and the sidebar itself: expanded, a rail, a drawer or hidden.

export function mountProjects(deps: SidebarDeps, { shell, refreshSessions, clearSessions }: ChatListUi, { newChat, resetChat }: ChatsUi) {
  const {
    $, request, sendRequest, state, el, button, icon, notice, cancelRouteRestore, updateRoute, restoreRoute, activeProject, composerKey, modal, field,
    browsePath, refreshMemory, reloadBoot, syncModalBackground,
  } = deps;

  // ---- Worktrees -----------------------------------------------------------
  const WORKTREE_TITLE = "New chat in worktree — uncommitted changes stay in the project folder";
  const worktreeButton = $<HTMLButtonElement>("new-worktree");
  let creatingWorktree = false;
  // The runtime picker sets this button's state and title on every sync. Hold the lock and keep the longer enabled title.
  new MutationObserver(() => {
    if (creatingWorktree && !worktreeButton.disabled) worktreeButton.disabled = true;
    if (!worktreeButton.disabled && worktreeButton.title !== WORKTREE_TITLE) worktreeButton.title = WORKTREE_TITLE;
  }).observe(worktreeButton, { attributeFilter: ["disabled", "title"] });

  async function createWorktreeChat() {
    if (creatingWorktree) return;
    creatingWorktree = true;
    worktreeButton.disabled = true;
    const before = state.session?.id;
    try {
      await newChat(true, true);
      if (state.session?.worktree && state.session.id !== before) {
        notice("Chat created in a new worktree. Uncommitted changes stay in the project folder.", "success");
      }
    } catch (error) { notice((error as Error).message); }
    finally {
      creatingWorktree = false;
      deps.syncControls();
    }
  }

  // ---- Branch --------------------------------------------------------------
  let branchKey = "";
  let branchRead = 0;
  /** Read when a project is loaded or switched, and again on `reread`. Git status is never polled. */
  async function syncProjectBranch(project: Project | undefined, reread = false) {
    const key = project && project.workspace !== null ? project.id + "\n" + project.workspace : "";
    if (key === branchKey && !reread) return;
    const node = $("project-card").querySelector<HTMLElement>(".project-branch")!;
    // A re-read of the same folder keeps the badge until the answer is here.
    if (key !== branchKey) {
      node.hidden = true;
      node.replaceChildren();
    }
    branchKey = key;
    if (!project || !key) return;
    const read = ++branchRead;
    try {
      // Not `request`: that adds the open chat, and with it the branch of its worktree.
      const { branch } = await sendRequest<GitStatusResponse>("/api/git/status?" + new URLSearchParams({ projectId: project.id }));
      const name = branch && (branch.head ?? branch.oid?.slice(0, 12));
      if (read !== branchRead || branchKey !== key) return;
      node.hidden = !name;
      if (!name) return;
      node.replaceChildren(icon("fork"), name);
      node.title = "Branch of the project folder: " + name;
    } catch { /* The branch is a hint. A folder that cannot be read shows none. */ }
  }

  async function refreshChatWorkspace(id: string) {
    if (state.session?.id === id) {
      const session = await request<SavedSession>("/api/sessions/" + encodeURIComponent(id));
      if (state.session?.id === id) {
        state.session.worktree = session.worktree;
        state.session.workspaceFolder = session.workspaceFolder;
        deps.syncControls();
      }
    }
    await refreshSessions();
  }

  function removeWorktree(item: SessionItem, dirtyMessage?: string) {
    const force = dirtyMessage !== undefined;
    const { path, branch } = item.worktree!;
    modal(force ? "Permanently delete worktree contents?" : "Remove worktree?",
      force ? "Discard changes and remove worktree" : "Remove worktree", async () => {
        try {
          await request("/api/sessions/" + encodeURIComponent(item.id) + "/worktree/remove", "POST", force ? { force: true } : {});
        } catch (error) {
          if (force || (error as RequestFailure).status !== 409 || (error as RequestFailure).code !== "worktree_dirty") throw error;
          if ($<HTMLDialogElement>("dialog").open) removeWorktree(item, (error as RequestFailure).message);
          return false;
        }
        await refreshChatWorkspace(item.id).catch(error => notice((error as RequestFailure).message));
      }, [el("code", path)], (force ? dirtyMessage + " " : "Delete this folder. ") + "The branch " + branch + " stays. This chat will use the project folder.");
    if (force) $("confirm").classList.add("thread-delete");
  }

  // ---- Projects ------------------------------------------------------------
  async function changeProject(path?: string | null, method?: HttpMethod, data?: object, { fromRestore = false } = {}) {
    if (deps.navigationLocked() || !state.boot?.native || !deps.workbench.leaveEditor()) return;
    if (!fromRestore) {
      cancelRouteRestore();
      deps.routeSaveHold = true;
    }
    state.tracking++;
    state.operation = true;
    deps.syncControls();
    let changed = false;
    let result: unknown;
    try {
      if (path) result = await request(path, method, data);
      const previous = activeProject()?.id;
      const previousDraft = composerKey();
      await reloadBoot();
      if (activeProject()?.id !== previous) {
        changed = true;
        clearSessions();
        state.agents.clear();
        state.agentHistory = [];
        $("mcp-result").replaceChildren();
        $("memory-count").textContent = "";
        $("memory-directory").textContent = "";
        $("memory-files").replaceChildren();
        resetChat(previousDraft);
        await Promise.all([refreshSessions(), refreshMemory()]);
      }
    } catch (error) {
      if (!fromRestore) deps.routeSaveHold = false;
      throw error;
    } finally {
      $<HTMLDetailsElement>("project-picker").open = false;
      state.operation = false;
      deps.syncControls();
    }
    if (fromRestore) return;
    if (!changed) {
      deps.routeSaveHold = false;
      updateRoute();
      return result;
    }
    const saved = state.boot?.viewState;
    if (saved?.view && saved.projectId === activeProject()?.id) {
      // restoreRoute holds saves synchronously before its first await.
      deps.routeSaveHold = false;
      await restoreRoute(saved);
    } else {
      deps.routeSaveHold = false;
      updateRoute();
    }
    return result;
  }

  function projectEditor(project?: Project) {
    const name = field("Project name", "name", project?.name, { required: true });
    name.lastElementChild.maxLength = 80;
    const fields: HTMLElement[] = [name];
    if (!project) {
      const workspace = field("Working folder (optional)", "workspace", "", { placeholder: "Use the desktop working folder" });
      fields.push(workspace, ...browsePath(workspace.lastElementChild, [["folder", "Choose folder…"]]));
    }
    modal(project ? "Rename project" : "New project", project ? "Save name" : "Create project", (form) =>
      changeProject(project ? `/api/projects/${project.id}` : "/api/projects", project ? "PATCH" : "POST", Object.fromEntries(form)), fields);
  }

  function renderProjects(projects: Project[]) {
    const restore = rowFocus($("projects"), "data-project");
    $("projects").replaceChildren(...projects.map((project) => {
      const item = button(project.name, async () => {
        try {
          if (!project.active) await changeProject("/api/projects/active", "PUT", { id: project.id });
        } catch (error) { notice((error as RequestFailure).message); }
        finally {
          $<HTMLDetailsElement>("project-picker").open = false;
          $("workspace").focus();
        }
      }, "quiet-button project-option");
      if (project.workspace) {
        item.title = project.workspace;
        item.append(el("small", project.workspace));
      }
      item.dataset.project = project.id;
      item.append(el("small", "", "project-running"));
      if (project.active) item.setAttribute("aria-current", "true");
      return item;
    }));
    restore();
    void syncProjectBranch(projects.find(project => project.active));
  }

  // ---- Drawer and rail -----------------------------------------------------
  $("breadcrumb-project").onclick = event => {
    event.stopPropagation();
    if (shell.dataset.sidebar !== "expanded") openSidebar(event);
    $<HTMLDetailsElement>("project-picker").open = true;
    $("workspace").focus();
  };

  const wideSidebar = matchMedia("(min-width: 1280px)");
  const desktopSidebar = matchMedia("(min-width: 1024px)");
  let sidebarOpener: HTMLElement | null | undefined;

  /** The user's choice for desktop widths. Without one, the window width decides. */
  let sidebarMode: "expanded" | "rail" | undefined;
  try {
    const stored = localStorage.getItem("penguin-sidebar-mode");
    if (stored === "expanded" || stored === "rail") sidebarMode = stored;
    // Older versions could hide the sidebar entirely. The rail is what replaces that.
    const hidden = localStorage.getItem("penguin-sidebar-hidden");
    if (hidden !== null) {
      if (hidden === "true") {
        sidebarMode = "rail";
        localStorage.setItem("penguin-sidebar-mode", sidebarMode);
      }
      localStorage.removeItem("penguin-sidebar-hidden");
    }
  } catch { /* Optional preference. */ }

  function closeSidebar() {
    const sidebar = $("sidebar");
    const mode = desktopSidebar.matches ? sidebarMode ?? (wideSidebar.matches ? "expanded" : "rail") : "drawer";
    const focused = document.activeElement;
    const wasOpen = sidebar.classList.contains("open");
    shell.dataset.sidebar = mode;
    $("menu").ariaExpanded = String(mode === "expanded");
    if (wasOpen) {
      sidebar.classList.remove("open");
      sidebar.removeAttribute("role");
      sidebar.removeAttribute("aria-modal");
      $<HTMLDetailsElement>("project-picker").open = false;
      $("sidebar-scrim").hidden = true;
      syncModalBackground();
    }
    const lostSplitter = focused === $("sidebar-splitter") && mode !== "expanded";
    const lostDrawer = wasOpen && (sidebar.contains(focused) || focused === document.body);
    // The rail and the closed drawer both hide controls that may hold the focus.
    const lostControl = focused !== null && sidebar.contains(focused) && !focused.checkVisibility();
    if ((lostSplitter || lostDrawer || lostControl) && $("workbench").ariaModal !== "true") {
      const target = sidebarOpener?.checkVisibility() ? sidebarOpener : $("menu");
      target.focus({ preventScroll: true });
    }
    sidebarOpener = null;
  }
  function openSidebar(event: Event) {
    const dismissingWorkbench = $("workbench").ariaModal === "true";
    deps.workbench.dismissOverlay({ navigate: false });
    if (dismissingWorkbench) updateRoute();
    const sidebar = $("sidebar");
    sidebarOpener = event.currentTarget as HTMLElement;
    sidebar.classList.add("open");
    $("menu").ariaExpanded = "true";
    if (!desktopSidebar.matches) {
      $("sidebar-scrim").hidden = false;
      sidebar.setAttribute("role", "dialog");
      sidebar.ariaModal = "true";
      syncModalBackground();
    }
    $("search").focus();
  }
  $("menu").onclick = event => {
    if ($("sidebar").classList.contains("open")) return closeSidebar();
    if (!desktopSidebar.matches) return openSidebar(event);
    sidebarMode = shell.dataset.sidebar === "expanded" ? "rail" : "expanded";
    try { localStorage.setItem("penguin-sidebar-mode", sidebarMode); } catch { /* Optional preference. */ }
    for (const menu of $("sidebar").querySelectorAll<HTMLDetailsElement>("#project-picker[open], .session-menu[open]")) menu.open = false;
    closeSidebar();
    deps.workbench.resize();
  };
  wideSidebar.addEventListener("change", closeSidebar);
  desktopSidebar.addEventListener("change", closeSidebar);

  $("sidebar-scrim").onclick = closeSidebar;
  $("rail-chats").onclick = openSidebar;
  $("rail-project").onclick = $("breadcrumb-project").onclick;

  // ---- Rail counts ---------------------------------------------------------
  // The title bar owns both counts. The rail repeats them while they are not zero.
  for (const [sourceId, mirrorId, openerId, label] of [
    ["run-count", "rail-runs", "run-cockpit-open", "Running conversations"],
    ["approval-count", "rail-approvals", "approval-inbox-open", "Approval inbox"],
  ] as const) {
    const source = $(sourceId);
    const mirror = $<HTMLButtonElement>(mirrorId);
    const sync = () => {
      const count = Number(source.textContent) || 0;
      mirror.hidden = !count;
      mirror.querySelector("span")!.textContent = String(count);
      mirror.ariaLabel = mirror.title = label + " \u00b7 " + count;
    };
    new MutationObserver(sync).observe(source, { childList: true, characterData: true, subtree: true });
    mirror.onclick = () => $(openerId).click();
    sync();
  }

  $("new-worktree").onclick = () => void createWorktreeChat();
  $("add-project").onclick = $("empty-add-project").onclick = () => projectEditor();
  $("rename-project").onclick = () => projectEditor(activeProject());
  $("delete-project").onclick = () => {
    const project = activeProject()!;
    modal("Delete project?", "Delete project", () => changeProject(`/api/projects/${project.id}`, "DELETE"), [],
      `Remove “${project.name}” from the project list. Its source files, notes and conversations remain on disk.`);
  };

  const refreshBranch = () => syncProjectBranch(activeProject(), true);

  return { refreshChatWorkspace, removeWorktree, changeProject, projectEditor, renderProjects, closeSidebar, refreshBranch };
}
