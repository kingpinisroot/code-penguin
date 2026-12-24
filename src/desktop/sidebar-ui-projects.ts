import { worktreeMessage } from "./sidebar-ui-chats.js";
import { rowFocus } from "./sidebar-ui-list.js";
import type { GitStatusResponse } from "./git-read.js";
import type { HttpMethod, RequestFailure } from "./renderer-types.js";
import type { ChatsUi } from "./sidebar-ui-chats.js";
import type { ChatListUi } from "./sidebar-ui-list.js";
import type { Project, SavedSession, SessionItem, SidebarDeps } from "./sidebar-ui-types.js";

// Projects and their worktrees, and the sidebar itself: expanded, a rail, a drawer or hidden.

export function mountProjects(deps: SidebarDeps, { shell, refreshSessions, clearSessions }: ChatListUi, { newChat, resetChat }: ChatsUi) {
  const {
    $, request, sendRequest, state, el, button, notice, cancelRouteRestore, updateRoute, restoreRoute, activeProject, composerKey, modal, field,
    browsePath, refreshMemory, reloadBoot, syncModalBackground,
  } = deps;

  // ---- Worktrees -----------------------------------------------------------
  async function prepareWorktree() {
    const projectId = activeProject()?.id;
    if (!projectId || deps.navigationLocked()) return;
    const status = el("p", "Checking the project branch…", "muted");
    modal("New chat in worktree", "Create chat", async () => {
      if (activeProject()?.id !== projectId) throw new Error("The project changed. Start again.");
      await newChat(true, true);
    }, [status]);
    $<HTMLButtonElement>("confirm").disabled = true;
    try {
      // The base always comes from the main checkout, even inside another worktree.
      const git = await sendRequest<GitStatusResponse>("/api/git/status?" + new URLSearchParams({ projectId }));
      if (!status.isConnected || !$<HTMLDialogElement>("dialog").open) return;
      if (!git.repository) status.textContent = "This project is not a Git repository.";
      else if (!git.branch?.oid) status.textContent = "Make the first commit in this project before creating a worktree.";
      else {
        status.textContent = "Start from " + (git.branch.head || git.branch.oid.slice(0, 12)) +
          " in a separate folder. Uncommitted changes stay in the project folder.";
        $<HTMLButtonElement>("confirm").disabled = false;
      }
    } catch (error) { status.textContent = worktreeMessage(error as RequestFailure); }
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
  }

  // ---- Drawer and rail -----------------------------------------------------
  $("breadcrumb-project").onclick = event => {
    event.stopPropagation();
    if (shell.dataset.sidebar !== "expanded") openSidebar(event);
    $<HTMLDetailsElement>("project-shelf").open = true;
    $<HTMLDetailsElement>("project-picker").open = true;
    $("workspace").focus();
  };

  const wideSidebar = matchMedia("(min-width: 1280px)");
  const drawerSidebar = matchMedia("(max-width: 1024px)");
  let sidebarOpener: HTMLElement | null | undefined;

  let sidebarHidden = false;
  try { sidebarHidden = localStorage.getItem("penguin-sidebar-hidden") === "true"; } catch { /* Optional preference. */ }
  let preferRail = false;
  try { preferRail = localStorage.getItem("penguin-sidebar-mode") === "rail"; } catch { /* Optional preference. */ }
  function closeSidebar() {
    const sidebar = $("sidebar");
    const expanded = !sidebarHidden && wideSidebar.matches && !preferRail;
    const focused = document.activeElement;
    const wasOpen = sidebar.classList.contains("open");
    shell.dataset.sidebar = sidebarHidden ? "hidden" : expanded ? "expanded" : drawerSidebar.matches ? "drawer" : "rail";
    $("menu").ariaExpanded = String(expanded);
    if (wasOpen) {
      sidebar.classList.remove("open");
      sidebar.removeAttribute("role");
      sidebar.removeAttribute("aria-modal");
      $<HTMLDetailsElement>("project-picker").open = false;
      $("sidebar-scrim").hidden = true;
      syncModalBackground();
    }
    const lostSplitter = focused === $("sidebar-splitter") && !expanded;
    const lostDrawer = wasOpen && (sidebar.contains(focused) || focused === document.body);
    if ((lostSplitter || lostDrawer || (sidebarHidden && sidebar.contains(focused))) && $("workbench").ariaModal !== "true") {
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
    if (drawerSidebar.matches) {
      $("sidebar-scrim").hidden = false;
      sidebar.setAttribute("role", "dialog");
      sidebar.ariaModal = "true";
      syncModalBackground();
    }
    $("search").focus();
  }
  $("menu").onclick = event => {
    if ($("sidebar").classList.contains("open")) return closeSidebar();
    if (!wideSidebar.matches && !sidebarHidden) return openSidebar(event);
    sidebarHidden = !sidebarHidden;
    try { localStorage.setItem("penguin-sidebar-hidden", String(sidebarHidden)); } catch { /* Optional preference. */ }
    for (const menu of $("sidebar").querySelectorAll<HTMLDetailsElement>("details[open]")) {
      if (menu !== $("project-shelf")) menu.open = false;
    }
    closeSidebar();
    if (!wideSidebar.matches) openSidebar(event);
    deps.workbench.resize();
  };
  wideSidebar.addEventListener("change", closeSidebar);
  drawerSidebar.addEventListener("change", closeSidebar);

  $("sidebar-scrim").onclick = closeSidebar;
  $("rail-chats").onclick = openSidebar;
  $("rail-project").onclick = $("breadcrumb-project").onclick;

  $("new-worktree").onclick = prepareWorktree;
  $("add-project").onclick = $("empty-add-project").onclick = () => projectEditor();
  $("rename-project").onclick = () => projectEditor(activeProject());
  $("delete-project").onclick = () => {
    const project = activeProject()!;
    modal("Delete project?", "Delete project", () => changeProject(`/api/projects/${project.id}`, "DELETE"), [],
      `Remove “${project.name}” from the project list. Its source files, notes and conversations remain on disk.`);
  };

  return { refreshChatWorkspace, removeWorktree, changeProject, projectEditor, renderProjects, closeSidebar };
}
