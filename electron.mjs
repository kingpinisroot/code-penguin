import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell } from "electron";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  allowsMicrophone, PASTED_IMAGE_LIMITS, PastedImageError, performFileAction, pngDimensions, savePastedImage, startDesktop,
} from "./dist/desktop/server.mjs";
import { penguinHomeFromEnv, projectNameForWorkspace, updateProjectRegistry } from "./dist/penguin.mjs";
import { createAutostartController, createBackground } from "./electron/background.mjs";
import { createWorkbenchBrowser } from "./electron/browser-view.mjs";
import { createPreferencesStore } from "./electron/keyring.mjs";

app.setName("Code Penguin");
app.setDesktopName("code-penguin.desktop");
app.commandLine.appendSwitch("class", "code-penguin");
// On Wayland with NVIDIA, Chromium can show a tile before the GPU has painted it.
// The tile then holds old or empty content, so parts of the window repeat or go
// missing while scrolling, mostly when other programs share the GPU. Painting
// tiles on the CPU avoids this (the GPU still composites), and drawing whole
// frames keeps every buffer complete. Only the pair was measured as clean.
if (process.platform === "linux" && process.env.WAYLAND_DISPLAY) {
  app.commandLine.appendSwitch("disable-gpu-rasterization");
  app.commandLine.appendSwitch("ui-disable-partial-swap");
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  let window;
  // A second launch also brings back a window hidden to the tray.
  app.on("second-instance", () => { if (window?.isMinimized()) window.restore(); window?.show(); window?.focus(); });
  app.on("window-all-closed", () => app.quit());

  async function main() {
    await app.whenReady();
    let desktop;
    // Quitting stops every run first: abort, wait (bounded) for each run's
    // cleanup to end its host commands and MCP servers, then quit for real.
    // Without this, detached process groups and stdio MCP children outlive the app.
    let quitState = "running";
    // Set once the window exists (see below); before-quit refreshes its tray to disable run actions.
    let background;
    // An unsaved file in the editor: ask before closing or quitting loses it. A page that does not answer never blocks.
    let quitAsking = false;
    let discardConfirmed = false;
    const mayDiscardEdits = async () => {
      if (!window || window.isDestroyed() || window.webContents.isCrashed()) return true;
      const file = await Promise.race([
        window.webContents.executeJavaScript("window.penguinUnsavedFile?.() ?? null").catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 1_500, null)),
      ]);
      if (typeof file !== "string" || window.isDestroyed()) return true;
      window.show();
      const { response } = await dialog.showMessageBox(window, {
        type: "warning", buttons: ["Keep editing", "Discard and close"], defaultId: 0, cancelId: 0, noLink: true,
        title: "Unsaved changes", message: `${file.slice(0, 300)} has unsaved changes.`, detail: "Closing Code Penguin discards them.",
      });
      discardConfirmed = response === 1;
      return discardConfirmed;
    };
    app.on("before-quit", (event) => {
      if (quitState === "ready") return;
      event.preventDefault();
      if (quitState !== "running" || quitAsking) return;
      quitAsking = true;
      void mayDiscardEdits().catch(() => true).then((discard) => {
        quitAsking = false;
        if (!discard) return;
        quitState = "stopping";
        background?.refreshTray(true);
        const current = desktop;
        // Hard cap in case shutdown itself hangs: the app always quits.
        const deadline = new Promise((resolve) => setTimeout(resolve, 15_000));
        void Promise.race([current?.shutdown?.(10_000).catch(() => undefined), deadline]).finally(() => {
          quitState = "ready";
          app.quit();
        });
      });
    });
    const penguinHome = penguinHomeFromEnv();
    const { autostartFile, startAtLoginAvailable, setStartAtLogin } = createAutostartController();
    let trayVisible = false;
    const { getPrefs, persist, refreshProjectPrefs, projectIdForWorkspace, projectsConfigured, preferences } = await createPreferencesStore({
      penguinHome, autostartFile, startAtLoginAvailable, setStartAtLogin, isTrayVisible: () => trayVisible,
    });
    const icon = fileURLToPath(new URL("./dist/desktop/256.png", import.meta.url));
    window = new BrowserWindow({
      width: 1360, height: 900, minWidth: 520, minHeight: 540,
      show: false, backgroundColor: "#141d27", title: "Code Penguin",
      ...(existsSync(icon) ? { icon } : {}),
      autoHideMenuBar: true,
      webPreferences: {
        preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        spellcheck: false, webviewTag: false,
      },
    });
    let localOrigin;
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.on("will-redirect", (event) => event.preventDefault());
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url) && new URL(url).origin !== localOrigin) {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });
    // The app's own page may use the microphone for voice input. Everything
    // else, the camera included, stays refused.
    window.webContents.session.setPermissionRequestHandler((contents, permission, done, details) =>
      done(allowsMicrophone({ permission, own: contents === window.webContents, origin: localOrigin,
        url: details.securityOrigin || details.requestingUrl, isMainFrame: details.isMainFrame, mediaTypes: details.mediaTypes })));
    window.webContents.session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
      allowsMicrophone({ permission, own: contents === window.webContents, origin: localOrigin,
        url: details.securityOrigin || requestingOrigin, isMainFrame: details.isMainFrame, mediaTypes: [details.mediaType] }));
    // --hidden (start at login) starts in the tray, but only where the tray icon can bring the window back.
    window.once("ready-to-show", () => {
      if (!process.argv.includes("--hidden")) { window.show(); return; }
      // At login the desktop may register its tray a little later than this app starts.
      void (async () => {
        for (let attempt = 0; attempt < 6; attempt++) {
          if (attempt) await new Promise((next) => setTimeout(next, 2_000));
          if (window.isDestroyed() || window.isVisible() || await background.trayShown()) return;
        }
        if (!window.isDestroyed()) window.show();
      })();
    });

    background = createBackground({
      window, icon, getDesktop: () => desktop, getPrefs, getQuitState: () => quitState,
      isDiscardConfirmed: () => discardConfirmed, mayDiscardEdits, setTrayVisible: (shown) => { trayVisible = shown; },
    });

    let workbenchBrowser;
    // Opened when no project was chosen. It stays a usable project; the server
    // reports `firstRun` in /api/bootstrap so the UI can offer setup instead.
    const scratch = join(homedir(), ".local", "share", "code-penguin", "workspaces", "scratch");
    const open = async (workspace, register = false) => {
      refreshProjectPrefs();
      const previous = desktop;
      desktop = await startDesktop({
        cwd: workspace,
        scratchWorkspace: scratch,
        preferences,
        notify: (note) => background.notifyRun(note),
        // Native runs drive the workbench browser through this pool, one slot per concurrent run.
        browser: () => workbenchBrowser?.pool,
        async openWorkspaceFolder(directory) {
          const error = await shell.openPath(directory);
          if (error) throw new Error(error);
        },
        async openExternal(url) {
          const parsed = new URL(url);
          if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))) {
            throw new Error("Refusing to open an insecure authorization URL.");
          }
          await shell.openExternal(parsed.href);
        },
      });
      const projects = [...(getPrefs().projects ?? [])];
      let project = projects.find((item) => item.workspace === workspace);
      if (!project && (!projectsConfigured || register)) {
        project = { id: projectIdForWorkspace(workspace), workspace, name: projectNameForWorkspace(workspace), sources: [] };
        projects.push(project);
      }
      const activeProjectId = !register && projects.some(({ id }) => id === getPrefs().activeProjectId)
        ? getPrefs().activeProjectId : project?.id;
      const shared = await updateProjectRegistry(penguinHome, (current) => {
        for (const item of projects) if (!current.projects.some((candidate) => candidate.id === item.id)) current.projects.push(item);
        if (activeProjectId && current.projects.some((item) => item.id === activeProjectId)) current.activeProjectId = activeProjectId;
      });
      try { await persist({ ...getPrefs(), workspace, projects: shared.registry.projects, activeProjectId: shared.registry.activeProjectId }); }
      catch (error) { desktop.server.close(); desktop = previous; throw error; }
      localOrigin = new URL(desktop.url).origin;
      await window.loadURL(desktop.url);
      previous?.server.closeAllConnections();
      previous?.server.close();
    };
    const flag = process.argv.indexOf("--workspace");
    const openScratch = async () => {
      await mkdir(scratch, { recursive: true, mode: 0o700 });
      await open(scratch, !getPrefs().projects.some((item) => item.workspace === scratch) ||
        getPrefs().projects.some((item) => item.id === getPrefs().activeProjectId && item.workspace === homedir()));
    };
    const workspace = flag >= 0 && process.argv[flag + 1] ? resolve(process.argv[flag + 1]) : getPrefs().workspace;
    try {
      if (!workspace || (flag < 0 && workspace === homedir())) await openScratch();
      else await open(workspace, flag >= 0);
    }
    catch (error) {
      if (error.code !== "ENOENT" || !workspace) throw error;
      await openScratch();
    }
    const fromWindow = (event) => event.sender === window.webContents &&
      event.senderFrame === window.webContents.mainFrame &&
      new URL(event.senderFrame.url).origin === localOrigin;
    workbenchBrowser = await createWorkbenchBrowser({
      previewOrigin: () => desktop?.workbench.previewOrigin(),
      window, isTrusted: fromWindow,
      // The embedded browser must never load the desktop's own API server.
      blockedOrigins: () => {
        if (!localOrigin) return [];
        const { port } = new URL(localOrigin);
        return [localOrigin, `http://localhost:${port}`, `http://[::1]:${port}`];
      },
    });
    // Reveal/open a workspace file. The renderer sends { projectId, path } only;
    // the desktop server re-validates both against the active project before
    // any shell call, and launcher/executable files are never opened.
    for (const action of ["reveal", "open"]) {
      ipcMain.handle(`workbench:${action}-file`, (event, request) => {
        if (!fromWindow(event)) return { ok: false, code: "untrusted_sender", error: "Untrusted sender." };
        return performFileAction({
          resolve: (kind, input) => desktop.workbench.resolveFileAction(kind, input),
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
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Array.isArray(actions) || !actions.length || actions.length > 8) return;
      const editRoles = new Set(["cut", "copy", "paste", "selectAll"]);
      const menu = actions.map((action, index) => editRoles.has(action.role) ? { role: action.role } : ({
        label: String(action.label ?? ""),
        click: () => {
          event.sender.send("context-menu-action", action.id ?? index);
        },
        enabled: !action.disabled,
      }));
      const popup = Menu.buildFromTemplate(menu);
      popup.popup({ window, x: Math.round(x), y: Math.round(y) });
    });
  }

  main().catch((error) => {
    dialog.showErrorBox("Code Penguin could not start", error.message);
    app.quit();
  });
}
