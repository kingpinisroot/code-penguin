// Validates the renderer's context menu request (src/desktop/ipc-types.ts,
// ContextMenuOptions). No Electron imports, so the rules can be tested alone.
export const MAX_MENU_ACTIONS = 20;
const editRoles = new Set(["cut", "copy", "paste", "selectAll"]);

const menuLabel = (value) => typeof value !== "string" ? ""
  : [...value.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim()].slice(0, 80).join("").trimEnd();

function menuItem(action) {
  if (action === null || typeof action !== "object") return;
  if (action.type === "separator") return { type: "separator" };
  if (action.role !== undefined) return editRoles.has(action.role) ? { role: action.role } : undefined;
  const label = menuLabel(action.label);
  if (!label || typeof action.id !== "string" || !action.id || action.id.length > 128) return;
  return { id: action.id, label, enabled: !action.disabled };
}

/**
 * Menu rows for Menu.buildFromTemplate(), without click handlers. Invalid rows
 * are dropped, and separators only remain between two rows. Returns [] when
 * there is nothing to show or the request is not a list of 1–20 actions.
 */
export function contextMenuItems(actions) {
  if (!Array.isArray(actions) || actions.length > MAX_MENU_ACTIONS) return [];
  const items = [];
  let separate = false;
  for (const action of actions) {
    const item = menuItem(action);
    if (!item) continue;
    if (item.type === "separator") {
      separate = items.length > 0;
      continue;
    }
    if (separate) items.push({ type: "separator" });
    separate = false;
    items.push(item);
  }
  return items;
}
