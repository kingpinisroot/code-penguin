// IPC handlers of the Electron main process (see main.ts and preload.ts):
// file actions, clipboard, project and source pickers, and the context menu.
// The workbench browser registers its own channels in browser-view.ts. Handlers
// answer what PenguinDesktopBridge (src/desktop/ipc-types.ts) promises the
// renderer; their arguments stay unknown until a check narrows them.
import { clipboard, dialog, ipcMain, Menu, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type { FileActionResult } from "../desktop/file-actions.js";
import type { ClipboardImageResult, ContextMenuOptions, Untrusted } from "../desktop/ipc-types.js";
import {
  PASTED_IMAGE_LIMITS, PastedImageError, performFileAction, pngDimensions, savePastedImage, type DesktopServer,
} from "../desktop/server.js";
import { contextMenuItems } from "./context-menu.js";
import type { StoredPreferences } from "./keyring.js";

/** Whether an event may use the app's IPC. */
export type SenderCheck = (event: IpcMainInvokeEvent) => boolean;

/** Accepts only events from the main frame of the app's own page. */
export const createSenderCheck = ({ window, getLocalOrigin }: {
  window: BrowserWindow;
  getLocalOrigin(): string | undefined;
}): SenderCheck => (event) => event.sender === window.webContents &&
  event.senderFrame === window.webContents.mainFrame &&
  new URL(event.senderFrame.url).origin === getLocalOrigin();

export interface IpcOptions {
  window: BrowserWindow;
  fromWindow: SenderCheck;
  getDesktop(): DesktopServer | undefined;
  getPrefs(): StoredPreferences;
  /** Show a workspace in the window. `register` also adds it to the project list and activates it. */
  open(workspace: string, register?: boolean): Promise<void>;
}

/** Every handler refuses events that `fromWindow` (see createSenderCheck) does not accept. */
export function registerIpcHandlers({ window, fromWindow, getDesktop, getPrefs, open }: IpcOptions): void {
  // Reveal/open a workspace file. The renderer sends { projectId, path } only;
  // the desktop server re-validates both against the active project before
  // any shell call, and launcher/executable files are never opened.
  for (const action of ["reveal", "open"]) {
    ipcMain.handle(`workbench:${action}-file`, async (event, request: unknown): Promise<FileActionResult> => {
      if (!fromWindow(event)) return { ok: false, code: "untrusted_sender", error: "Untrusted sender." };
      return performFileAction({
        async resolve(kind, input) {
          const desktop = getDesktop();
          if (!desktop) throw new Error("The desktop server is not running.");
          return desktop.workbench.resolveFileAction(kind, input);
        },
        reveal: (absolute) => shell.showItemInFolder(absolute),
        open: (absolute) => shell.openPath(absolute),
      }, action, request);
    });
  }
  ipcMain.handle("copy-code", (event, text: unknown): void => {
    if (fromWindow(event) && typeof text === "string" && text.length <= 8 * 1024 * 1024) clipboard.writeText(text);
  });
  // Paste a screenshot: the clipboard's PNG is stored as a new private file
  // (src/desktop/pasted-images.ts), which checks its size and pixel count from
  // the header. The renderer gets an attachment for POST /api/run, never raw
  // bytes or a path of its choosing. getType() may decode the image on this
  // thread and reports no size beforehand, so one read runs at a time with a
  // pause after it: holding Ctrl+V cannot keep the main process busy.
  let clipboardReading = false;
  let clipboardReadyAt = 0;
  ipcMain.handle("clipboard:read-image", async (event): Promise<ClipboardImageResult> => {
    if (!fromWindow(event)) return { ok: false, code: "untrusted_sender", error: "Untrusted sender." };
    if (clipboardReading || performance.now() < clipboardReadyAt) {
      return { ok: false, code: "busy", error: "Still adding the previous image. Try again in a moment." };
    }
    clipboardReading = true;
    try {
      const item = (await clipboard.read()).find(({ types }) => types.includes("image/png"));
      if (!item) return { ok: false, code: "empty", error: "The clipboard has no image." };
      const blob = await item.getType("image/png");
      if (blob.size > PASTED_IMAGE_LIMITS.maxBytes) {
        return { ok: false, code: "too_large", error: "Pasted images can be up to 10 MiB." };
      }
      const bytes = Buffer.from(await blob.arrayBuffer());
      const stored = await savePastedImage(bytes);
      return { ok: true, attachment: { name: stored.name, path: stored.path, kind: "file" }, mimeType: stored.mimeType,
        size: stored.size, ...pngDimensions(bytes) };
    } catch (error) {
      if (error instanceof PastedImageError) return { ok: false, code: error.code, error: error.message };
      return { ok: false, code: "storage", error: "The pasted image could not be stored." };
    } finally {
      clipboardReading = false;
      clipboardReadyAt = performance.now() + 500;
    }
  });
  ipcMain.handle("clipboard:has-image", async (event): Promise<boolean> => fromWindow(event) && clipboard.has("image/png"));
  ipcMain.handle("choose-workspace", async (event): Promise<string | undefined> => {
    if (!fromWindow(event)) return;
    const selection = await dialog.showOpenDialog(window, {
      title: "Open a project folder", properties: ["openDirectory"], defaultPath: getPrefs().workspace,
    });
    if (!selection.canceled) {
      await open(selection.filePaths[0], true);
      return selection.filePaths[0];
    }
  });
  ipcMain.handle("choose-sources", async (event, kind: unknown, multiple: unknown = true, defaultPath?: unknown): Promise<string[]> => {
    if (!fromWindow(event)) return [];
    if (kind !== "file" && kind !== "folder") return [];
    const selection = await dialog.showOpenDialog(window, {
      title: kind === "file" ? "Select files" : "Select folders",
      // Start from the active project, not the launcher's scratch workspace.
      defaultPath: typeof defaultPath === "string" && defaultPath.startsWith("/") ? defaultPath : getPrefs().workspace,
      properties: multiple === false ? [kind === "file" ? "openFile" : "openDirectory"]
        : [kind === "file" ? "openFile" : "openDirectory", "multiSelections"],
    });
    return selection.canceled ? [] : selection.filePaths;
  });
  ipcMain.handle("open-workspace", async (event, workspace: unknown): Promise<void> => {
    if (!fromWindow(event)) return;
    if (typeof workspace !== "string" || !getPrefs().projects?.some((project) => project.workspace === workspace)) {
      throw new Error("Choose a project from the saved project list.");
    }
    await open(workspace);
  });
  ipcMain.handle("show-context-menu", async (event, options: Untrusted<ContextMenuOptions>): Promise<void> => {
    if (!fromWindow(event)) return;
    const { x, y, actions } = options ?? {};
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const items = contextMenuItems(actions);
    if (!items.length) return;
    const popup = Menu.buildFromTemplate(items.map((row) => {
      if (!("id" in row)) return row;
      const { id, ...item } = row;
      return { ...item, click: () => { if (!event.sender.isDestroyed()) event.sender.send("context-menu-action", id); } };
    }));
    // The renderer hides the embedded browser until this resolves, so wait for the menu to close.
    await new Promise<void>((resolve) => popup.popup({ window, x: Math.round(x), y: Math.round(y), callback: resolve }));
  });
}
