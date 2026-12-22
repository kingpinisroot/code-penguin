// The main window of the Electron app (see electron.mjs): a sandboxed renderer
// that cannot navigate away, open windows or use any permission except the
// microphone on the app's own page.
import { BrowserWindow, shell } from "electron";
import { existsSync } from "node:fs";
import { allowsMicrophone } from "../dist/desktop/server.mjs";

/** `getLocalOrigin` returns the origin of the current desktop server, which changes with the workspace. */
export function createMainWindow({ icon, preload, getLocalOrigin, trayShown }) {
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
  window.webContents.session.setPermissionRequestHandler((contents, permission, done, details) =>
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
