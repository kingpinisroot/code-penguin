// The main window of the Electron app (see main.ts): a sandboxed renderer
// that cannot navigate away, open windows or use any permission except the
// microphone on the app's own page.
import { BrowserWindow, shell, type MediaAccessPermissionRequest } from "electron";
import { existsSync } from "node:fs";
import { allowsMicrophone } from "../desktop/server.js";

export interface MainWindowOptions {
  icon: string;
  preload: string;
  /** The origin of the current desktop server, which changes with the workspace; undefined until it runs. */
  getLocalOrigin(): string | undefined;
  /** Whether the tray icon is on screen (see background.ts). */
  trayShown(): Promise<boolean>;
}

export function createMainWindow({ icon, preload, getLocalOrigin, trayShown }: MainWindowOptions): BrowserWindow {
  const window = new BrowserWindow({
    width: 1360, height: 900, minWidth: 520, minHeight: 540,
    show: false, backgroundColor: "#141d27", title: "Code Penguin",
    ...(existsSync(icon) ? { icon } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload,
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      spellcheck: false, webviewTag: false,
    },
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("will-redirect", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && new URL(url).origin !== getLocalOrigin()) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  // The app's own page may use the microphone for voice input. Everything
  // else, the camera included, stays refused.
  // `details` carries the media fields only for "media", the one permission allowsMicrophone() can grant.
  window.webContents.session.setPermissionRequestHandler((contents, permission, done, details: MediaAccessPermissionRequest) =>
    done(allowsMicrophone({ permission, own: contents === window.webContents, origin: getLocalOrigin(),
      url: details.securityOrigin || details.requestingUrl, isMainFrame: details.isMainFrame, mediaTypes: details.mediaTypes })));
  window.webContents.session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    allowsMicrophone({ permission, own: contents === window.webContents, origin: getLocalOrigin(),
      url: details.securityOrigin || requestingOrigin, isMainFrame: details.isMainFrame, mediaTypes: [details.mediaType] }));
  // --hidden (start at login) starts in the tray, but only where the tray icon can bring the window back.
  window.once("ready-to-show", () => {
    if (!process.argv.includes("--hidden")) { window.show(); return; }
    // At login the desktop may register its tray a little later than this app starts.
    void (async () => {
      for (let attempt = 0; attempt < 6; attempt++) {
        if (attempt) await new Promise((next) => setTimeout(next, 2_000));
        if (window.isDestroyed() || window.isVisible() || await trayShown()) return;
      }
      if (!window.isDestroyed()) window.show();
    })();
  });
  return window;
}
