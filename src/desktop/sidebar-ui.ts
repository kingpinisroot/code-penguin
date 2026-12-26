// The sidebar: the chat list, the open chat, the projects and the drawer around them.
import { mountChats } from "./sidebar-ui-chats.js";
import { cleanPaletteRecents, mountChatList, recentItems, rowFocus, saveRecent } from "./sidebar-ui-list.js";
import { mountProjects } from "./sidebar-ui-projects.js";
import type { ChatListUi } from "./sidebar-ui-list.js";
import type { SidebarDeps } from "./sidebar-ui-types.js";

/**
 * Each part receives the parts below it and imports only from those. The list reaches the chats and
 * the projects above it through the functions passed in here.
 */
export function mountSidebar(deps: SidebarDeps) {
  const list: ChatListUi = mountChatList(deps, {
    openSession: id => chats.openSession(id),
    renderBranchOrigin: () => chats.renderBranchOrigin(),
    removeWorktree: item => projects.removeWorktree(item),
  });
  const chats = mountChats(deps, list);
  const projects = mountProjects(deps, list, chats);
  const { shell, hideSessionPreview, sessionStatus, updateBeacon, renderSessions, worktreeBadge, rememberSearch, refreshSessions } = list;
  const { renderBranchOrigin, openSession, revertMessage, editMessage, newChat, resetChat } = chats;
  const { refreshChatWorkspace, changeProject, projectEditor, renderProjects, closeSidebar, refreshBranch } = projects;

  return {
    hideSessionPreview, rowFocus, sessionStatus, updateBeacon, renderSessions, recentItems,
    saveRecent, cleanPaletteRecents, rememberSearch, refreshSessions, renderBranchOrigin,
    openSession, revertMessage, editMessage, worktreeBadge, refreshChatWorkspace, newChat,
    resetChat, changeProject, projectEditor, renderProjects, shell, closeSidebar, refreshBranch,
  };
}
