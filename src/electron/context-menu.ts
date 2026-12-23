// Validates the renderer's context menu request (src/desktop/ipc-types.ts,
// ContextMenuOptions). No Electron imports, so the rules can be tested alone.
import type { ContextMenuEditRole, UntrustedMenuAction } from "../desktop/ipc-types.js";

/** A validated row. Custom rows keep their `id`; the caller adds the click handler. */
export type ContextMenuItem =
  | { type: "separator" }
  | { role: ContextMenuEditRole }
  | { id: string; label: string; enabled: boolean };

export const MAX_MENU_ACTIONS = 20;
const editRoles: ReadonlySet<unknown> = new Set<ContextMenuEditRole>(["cut", "copy", "paste", "selectAll"]);
const isEditRole = (role: unknown): role is ContextMenuEditRole => editRoles.has(role);

const menuLabel = (value: unknown) => typeof value !== "string" ? ""
  : [...value.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim()].slice(0, 80).join("").trimEnd();

function menuItem(action: UntrustedMenuAction): ContextMenuItem | undefined {
  if (action === null || typeof action !== "object") return;
  if (action.type === "separator") return { type: "separator" };
  if (action.role !== undefined) return isEditRole(action.role) ? { role: action.role } : undefined;
  const label = menuLabel(action.label);
  if (!label || typeof action.id !== "string" || !action.id || action.id.length > 128) return;
  return { id: action.id, label, enabled: !action.disabled };
}

/**
 * Menu rows for Menu.buildFromTemplate(), without click handlers. Invalid rows
 * are dropped, and separators only remain between two rows. Returns [] when
 * there is nothing to show or the request is not a list of 1–20 actions.
 */
export function contextMenuItems(actions: unknown): ContextMenuItem[] {
  if (!Array.isArray(actions) || actions.length > MAX_MENU_ACTIONS) return [];
  const items: ContextMenuItem[] = [];
  let separate = false;
  for (const action of actions) {
    const item = menuItem(action);
    if (!item) continue;
    if ("type" in item) {
      separate = items.length > 0;
      continue;
    }
    if (separate) items.push({ type: "separator" });
    separate = false;
    items.push(item);
  }
  return items;
}
