// IPC handlers of the Electron main process (see electron.mjs and src/electron/preload.ts):
// file actions, clipboard, project and source pickers, and the context menu.
// The workbench browser registers its own channels in browser-view.mjs.
import { clipboard, dialog, ipcMain, Menu, shell } from "electron";
import {
  PASTED_IMAGE_LIMITS, PastedImageError, performFileAction, pngDimensions, savePastedImage,
} from "../dist/desktop/server.mjs";
import { contextMenuItems } from "./context-menu.mjs";

/** Accepts only events from the main frame of the app's own page. */
export const createSenderCheck = ({ window, getLocalOrigin }) => (event) => event.sender === window.webContents &&
  event.senderFrame === window.webContents.mainFrame &&
  new URL(event.senderFrame.url).origin === getLocalOrigin();

/** Every handler refuses events that `fromWindow` (see createSenderCheck) does not accept. */
export function registerIpcHandlers({ window, fromWindow, getDesktop, getPrefs, open }) {
  // Reveal/open a workspace file. The renderer sends { projectId, path } only;
  // the desktop server re-validates both against the active project before
  // any shell call, and launcher/executable files are never opened.
  for (const action of ["reveal", "open"]) {
    ipcMain.handle(`workbench:${action}-file`, (event, request) => {
      if (!fromWindow(event)) return { ok: false, code: "untrusted_sender", error: "Untrusted sender." };
      return performFileAction({
        resolve: (kind, input) => getDesktop().workbench.resolveFileAction(kind, input),
        reveal: (absolute) => shell.showItemInFolder(absolute),
        open: (absolute) => shell.openPath(absolute),
      }, action, request);
    });
  }
  ipcMain.handle("copy-code", (event, text) => {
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
  ipcMain.handle("clipboard:read-image", async (event) => {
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
  ipcMain.handle("clipboard:has-image", (event) => fromWindow(event) && clipboard.has("image/png"));
  ipcMain.handle("choose-workspace", async (event) => {
    if (!fromWindow(event)) return;
    const selection = await dialog.showOpenDialog(window, {
      title: "Open a project folder", properties: ["openDirectory"], defaultPath: getPrefs().workspace,
    });
    if (!selection.canceled) {
      await open(selection.filePaths[0], true);
      return selection.filePaths[0];
    }
  });
  ipcMain.handle("choose-sources", async (event, kind, multiple = true, defaultPath) => {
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
  ipcMain.handle("open-workspace", async (event, workspace) => {
    if (!fromWindow(event)) return;
    if (typeof workspace !== "string" || !getPrefs().projects?.some((project) => project.workspace === workspace)) {
      throw new Error("Choose a project from the saved project list.");
    }
    await open(workspace);
  });
  ipcMain.handle("show-context-menu", async (event, options) => {
    if (!fromWindow(event)) return;
    const { x, y, actions } = options ?? {};
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const items = contextMenuItems(actions);
    if (!items.length) return;
    const popup = Menu.buildFromTemplate(items.map(({ id, ...item }) => id === undefined ? item : {
      ...item,
      click: () => { if (!event.sender.isDestroyed()) event.sender.send("context-menu-action", id); },
    }));
    // The renderer hides the embedded browser until this resolves, so wait for the menu to close.
    await new Promise((resolve) => popup.popup({ window, x: Math.round(x), y: Math.round(y), callback: resolve }));
  });
}
