import { createAppearanceUndo } from "./appearance-undo.js";
import type { DomQuery } from "./renderer-types.js";
import { fields, type Look, type PaletteRole, type Slots } from "./theme-shelf-ui.js";

// Manages `aside#appearance-drawer[data-settings-home="interface"]` inside `.settings-layout` and
// coordinates the drawer's live Undo/Keep bar (`appearance-undo.ts`) across display look, theme
// slots, and wallpaper slider settings.

export interface WallpaperSnapshot {
  enabled: boolean;
  dim: number;
  blur: number;
  version: string | null;
}

export interface AppearanceSnapshot {
  look: Look;
  slots: Slots;
  wallpaper: WallpaperSnapshot;
}

export interface AppearanceDrawerDeps {
  $: DomQuery;
  readLook(): Look | null;
  readSlots(): Slots;
  readWallpaper(): WallpaperSnapshot;
  restoreLook(look: Look): Promise<boolean>;
  restoreSlots(slots: Slots): Promise<boolean>;
  restoreWallpaper(wallpaper: WallpaperSnapshot): Promise<boolean>;
  announce(message: string): void;
}

// By field: a loaded look and one read from the form list the same values in another order.
function sameSnapshot(a: AppearanceSnapshot, b: AppearanceSnapshot) {
  const roles = Object.keys({ ...a.look.palette, ...b.look.palette }) as PaletteRole[];
  return fields.every(key => a.look[key] === b.look[key]) &&
    roles.every(role => a.look.palette[role] === b.look.palette[role]) &&
    a.slots.light === b.slots.light && a.slots.dark === b.slots.dark &&
    a.wallpaper.enabled === b.wallpaper.enabled && a.wallpaper.dim === b.wallpaper.dim &&
    a.wallpaper.blur === b.wallpaper.blur && a.wallpaper.version === b.wallpaper.version;
}

export function mountAppearanceDrawer(deps: AppearanceDrawerDeps) {
  const { $ } = deps;
  const layout = document.querySelector<HTMLElement>(".settings-layout")!;
  const drawer = $("appearance-drawer");
  const toggle = $<HTMLButtonElement>("appearance-drawer-toggle");
  const undoBtn = $<HTMLButtonElement>("appearance-undo");
  const keepBtn = $<HTMLButtonElement>("appearance-keep");

  const undo = createAppearanceUndo<AppearanceSnapshot>(sameSnapshot);
  let open = drawer.dataset.open !== "false";
  let onInterface = false;
  let restoring = false;

  function capture(): AppearanceSnapshot | null {
    const look = deps.readLook();
    if (!look) return null;
    return {
      look: { ...look, palette: { ...look.palette } },
      slots: { ...deps.readSlots() },
      wallpaper: { ...deps.readWallpaper() },
    };
  }

  function syncUndoBar() {
    const visible = undo.canUndo;
    const focusedInside = undoBtn === document.activeElement || keepBtn === document.activeElement;
    undoBtn.hidden = !visible;
    keepBtn.hidden = !visible;
    undoBtn.disabled = restoring;
    keepBtn.disabled = restoring;
    if (!visible && focusedInside) toggle.focus({ preventScroll: true });
  }

  function syncLayout() {
    drawer.hidden = !onInterface;
    drawer.dataset.open = String(open);
    layout.dataset.appearanceOpen = String(onInterface && open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = open ? "Hide" : "Show";
  }

  function setOpen(next: boolean) {
    open = next;
    syncLayout();
  }

  function syncSection(section: string | null | undefined) {
    onInterface = section === "interface";
    syncLayout();
  }

  toggle.onclick = () => setOpen(!open);

  // If a deep link or search focuses a control inside the collapsed drawer, reveal it.
  drawer.addEventListener("focusin", event => {
    if (!open && !(event.target as Element).closest(".appearance-drawer-head")) {
      setOpen(true);
    }
  });

  function beforeEdit() {
    if (restoring) return;
    const snap = capture();
    if (snap) undo.begin(snap);
  }

  function afterEdit() {
    if (restoring) return;
    const snap = capture();
    if (snap) undo.changed(snap);
    syncUndoBar();
  }

  function invalidate() {
    undo.invalidate();
    syncUndoBar();
  }

  undoBtn.onclick = async () => {
    const target = undo.undo();
    if (!target) return;
    restoring = true;
    syncUndoBar();
    let ok = false;
    try {
      const currentSlots = deps.readSlots();
      const slotsChanged = currentSlots.light !== target.slots.light || currentSlots.dark !== target.slots.dark;
      const currentWall = deps.readWallpaper();
      const wallChanged = currentWall.version !== null && currentWall.version === target.wallpaper.version &&
        (currentWall.enabled !== target.wallpaper.enabled || currentWall.dim !== target.wallpaper.dim || currentWall.blur !== target.wallpaper.blur);

      const lookOk = await deps.restoreLook(target.look);
      const slotsOk = slotsChanged ? await deps.restoreSlots(target.slots) : true;
      const wallOk = wallChanged ? await deps.restoreWallpaper(target.wallpaper) : true;
      ok = lookOk && slotsOk && wallOk;
    } catch {
      ok = false;
    } finally {
      restoring = false;
      undo.settled(ok);
      syncUndoBar();
      if (ok) deps.announce("Appearance changes undone.");
    }
  };

  keepBtn.onclick = () => {
    undo.keep();
    syncUndoBar();
  };

  syncLayout();
  syncUndoBar();

  return {
    syncSection,
    setOpen,
    beforeEdit,
    afterEdit,
    invalidate,
    get open() { return open; },
  };
}
