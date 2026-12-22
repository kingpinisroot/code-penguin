import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, shell, Tray } from "electron";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  allowsMicrophone, PASTED_IMAGE_LIMITS, PastedImageError, performFileAction, pngDimensions, savePastedImage, startDesktop,
} from "./dist/desktop/server.mjs";
import { penguinHomeFromEnv, projectNameForWorkspace, updateProjectRegistry } from "./dist/penguin.mjs";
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
    // Set once the tray exists (see below); before-quit refreshes it to disable run actions.
    let refreshTray;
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
        refreshTray?.(true);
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
    // Background, Phase 1: keep running in the tray when the window closes, and start at login through an XDG
    // autostart entry (Linux has no login-item API). Start at login needs the installed launcher.
    const autostartFile = join(process.env.XDG_CONFIG_HOME?.startsWith("/") ? process.env.XDG_CONFIG_HOME : join(homedir(), ".config"),
      "autostart", "code-penguin.desktop");
    const launcher = "/usr/bin/code-penguin-desktop";
    const startAtLoginAvailable = () => process.platform === "linux" && app.isPackaged && existsSync(launcher);
    const setStartAtLogin = async (enabled) => {
      if (!enabled) { await rm(autostartFile, { force: true }); return; }
      await mkdir(join(autostartFile, ".."), { recursive: true });
      const temp = `${autostartFile}.${randomUUID()}`;
      try {
        await writeFile(temp, ["[Desktop Entry]", "Type=Application", "Name=Code Penguin", "Comment=Start Code Penguin in the tray",
          `Exec=${launcher} --hidden`, "Icon=code-penguin", "Terminal=false", "X-GNOME-Autostart-enabled=true", "Hidden=false", ""].join("\n"),
        { mode: 0o644 });
        await rename(temp, autostartFile);
      } finally { await rm(temp, { force: true }); }
    };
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
          if (window.isDestroyed() || window.isVisible() || await trayShown()) return;
        }
        if (!window.isDestroyed()) window.show();
      })();
    });

    // OS notifications for approvals and finished runs, only while the window
    // is not focused. Bodies never contain request arguments (see
    // DesktopNotification in src/desktop/server.ts). A click focuses the window
    // and tells the renderer which run to show.
    const shownNotifications = new Set();
    const notifyRun = (note) => {
      if (!Notification.isSupported() || window.isDestroyed() || window.isFocused()) return;
      const item = new Notification({ title: String(note.title ?? "Code Penguin").slice(0, 120),
        body: String(note.body ?? "").slice(0, 240), silent: note.silent });
      // Keep a reference until the notification is gone, or a click may never arrive.
      shownNotifications.add(item);
      const forget = () => shownNotifications.delete(item);
      item.on("close", forget);
      item.on("click", () => {
        forget();
        focusRun({ kind: note.kind, runId: note.runId, sessionId: note.sessionId ?? null, projectId: note.projectId ?? null });
      });
      item.show();
      refreshTray?.();
    };

    const showWindow = () => {
      if (window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    };
    // Bring the window back and tell the renderer which run to show (preload onFocusRun).
    // `kind` is "approval", "finished" or "failed" from notifications, "run" from the tray.
    const focusRun = (target) => {
      showWindow();
      if (window.isDestroyed()) return;
      window.webContents.send("desktop:focus-run", { kind: String(target.kind ?? "run"), runId: String(target.runId ?? ""),
        sessionId: target.sessionId ?? null, projectId: target.projectId ?? null });
    };

    // Tray: open the window, see running conversations and waiting approvals,
    // stop every run, quit. Labels are run labels the server already redacted.
    // A tray is optional: where the desktop has no status area it is skipped.
    let tray;
    const runState = () => {
      try { return { active: desktop?.runs.list() ?? [], pending: desktop?.runs.pendingApprovals?.() ?? [] }; }
      catch { return { active: [], pending: [] }; }
    };
    const confirmBox = async (options) => {
      // A hidden window cannot host a modal dialog.
      const parent = !window.isDestroyed() && window.isVisible() ? window : undefined;
      const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
      return response;
    };
    const stopAllRuns = async () => {
      const { active } = runState();
      if (!active.length || quitState !== "running") return;
      // Stop exactly the runs the dialog names: a run started while it is open is not stopped unseen.
      const ids = active.map((run) => run.id);
      const count = active.length;
      const response = await confirmBox({ type: "warning", buttons: ["Cancel", count === 1 ? "Stop run" : `Stop ${count} runs`],
        defaultId: 0, cancelId: 0, noLink: true, title: "Stop conversations",
        message: count === 1 ? "Stop the running conversation?" : `Stop all ${count} running conversations?`,
        detail: "Finished work is kept in the chat history. Open requests are denied." }).catch(() => 0);
      if (response === 1 && quitState === "running") {
        try {
          if (desktop?.runs.stop) desktop.runs.stop(ids);
        } catch { /* the server is gone */ }
      }
      refreshTray?.(true);
    };
    const quitFromTray = async () => {
      const { active } = runState();
      if (active.length && quitState === "running") {
        const count = active.length;
        const response = await confirmBox({ type: "warning", buttons: ["Cancel", count === 1 ? "Stop run and quit" : "Stop runs and quit"],
          defaultId: 0, cancelId: 0, noLink: true, title: "Conversations are still running",
          message: count === 1 ? "A conversation is still running." : `${count} conversations are still running.`,
          detail: "Quitting stops them. Finished work is kept in the chat history." }).catch(() => 0);
        if (response !== 1) return;
      }
      app.quit();
    };
    let trayKey = "";
    refreshTray = (force = false) => {
      if (!tray || tray.isDestroyed()) return;
      const { active, pending } = runState();
      const key = JSON.stringify([quitState, active.map((run) => [run.id, run.label, run.status, run.pendingApprovals]),
        pending.map(({ id }) => id)]);
      if (!force && key === trayKey) return;
      trayKey = key;
      const running = quitState === "running";
      const oldest = pending[0];
      const runItems = active.slice(0, 6).map((run) => ({
        label: `${run.pendingApprovals ? "⏸ " : "• "}${String(run.label || "Untitled conversation").slice(0, 60)}`,
        click: () => focusRun({ kind: run.pendingApprovals ? "approval" : "run", runId: run.id, sessionId: run.sessionId ?? null,
          projectId: run.projectId ?? null }),
      }));
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: "Open Code Penguin", click: showWindow },
        { type: "separator" },
        { label: !running ? "Stopping conversations…" : active.length ? `${active.length} ${active.length === 1 ? "conversation" : "conversations"} running`
          : "No conversations running", enabled: false },
        ...(pending.length ? [{
          label: `${pending.length} ${pending.length === 1 ? "request waits" : "requests wait"} for approval`,
          click: () => focusRun({ kind: "approval", runId: oldest.runId, sessionId: oldest.sessionId ?? null, projectId: oldest.projectId ?? null }),
        }] : []),
        ...runItems,
        ...(active.length > runItems.length ? [{ label: `+${active.length - runItems.length} more`, enabled: false }] : []),
        { type: "separator" },
        { label: active.length === 1 ? "Stop run" : "Stop all runs", enabled: running && active.length > 0, click: () => void stopAllRuns() },
        { label: "Quit Code Penguin", enabled: running, click: () => void quitFromTray() },
      ]));
      tray.setToolTip(active.length ? `Code Penguin: ${active.length} running${pending.length ? `, ${pending.length} waiting for approval` : ""}`
        : "Code Penguin");
    };
    try {
      const image = existsSync(icon) ? nativeImage.createFromPath(icon) : undefined;
      if (image && !image.isEmpty()) {
        const size = process.platform === "darwin" ? 18 : 32;
        tray = new Tray(image.resize({ width: size, height: size, quality: "best" }));
        tray.on("click", showWindow);
        refreshTray(true);
        // Counts change with run events; a cheap poll keeps the menu current without hooks into every event.
        const trayTimer = setInterval(() => refreshTray(), 2_000);
        trayTimer.unref?.();
        app.once("will-quit", () => { clearInterval(trayTimer); if (!tray.isDestroyed()) tray.destroy(); });
      }
    } catch {
      tray = undefined;
    }

    // Whether the tray icon is actually on screen. macOS and Windows always show it; on Linux
    // it appears only when a StatusNotifier host is registered (GNOME without an AppIndicator
    // extension has none, and Electron's icon is then invisible). Unknown counts as hidden.
    const trayShown = () => {
      if (!tray || tray.isDestroyed()) return Promise.resolve(false);
      if (process.platform !== "linux") return Promise.resolve(true);
      return new Promise((resolveShown) => {
        try {
          execFile("gdbus", ["call", "--session", "--dest", "org.kde.StatusNotifierWatcher", "--object-path", "/StatusNotifierWatcher",
            "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierWatcher", "IsStatusNotifierHostRegistered"],
          { timeout: 1_500, windowsHide: true }, (error, stdout) => resolveShown(!error && /<true>/.test(String(stdout))));
        } catch { resolveShown(false); }
      });
    };
    // Settings show whether "keep running in the tray" can work on this desktop.
    const refreshTrayVisible = () => void trayShown().then((shown) => { trayVisible = shown; }, () => undefined);
    refreshTrayVisible();
    window.on("show", refreshTrayVisible);
    window.on("focus", refreshTrayVisible);

    // Closing the window stops every run. Ask first while conversations run or an edited file is not saved.
    let closeConfirmed = false;
    let closePending = false;
    const activeRuns = () => { try { return desktop?.runs.list() ?? []; } catch { return []; } };
    // Drafts can hold the page open (beforeunload), and Electron shows no dialog for that. Once the user has decided, or
    // the server has already stopped for quitting, the page must not hold the window.
    window.webContents.on("will-prevent-unload", (event) => {
      if (discardConfirmed || quitState === "ready") event.preventDefault();
      else closeConfirmed = false;
    });
    window.on("close", (event) => {
      // Once quitting has begun (or finished) the runs are already being stopped and the
      // server may be closed: never offer "Keep running" then, or quit could be cancelled.
      if (closeConfirmed || quitState !== "running") return;
      event.preventDefault();
      if (closePending) return;
      closePending = true;
      void (async () => {
        const canHide = await trayShown();
        const hide = () => {
          if (!canHide || !tray || tray.isDestroyed()) return false;
          window.hide();
          refreshTray?.(true);
          return true;
        };
        if (window.isDestroyed()) return;
        // Keep running in the background: hide to a visible tray icon without asking; without one, close as usual.
        if (getPrefs().background?.keepRunning === true && hide()) return;
        const active = activeRuns();
        if (active.length) {
          const waiting = active.reduce((sum, run) => sum + (run.pendingApprovals ?? 0), 0);
          const count = active.length;
          // With a visible tray icon, the window can hide while runs continue; the icon brings it back.
          // Without one a hidden window could not be reached again, so it is never offered.
          const { response } = await dialog.showMessageBox(window, {
            type: "warning", buttons: ["Keep running", count === 1 ? "Stop run and close" : "Stop runs and close",
              ...(canHide ? ["Hide to tray"] : [])],
            defaultId: 0, cancelId: 0, noLink: true, title: "Conversations are still running",
            message: count === 1 ? "A conversation is still running." : `${count} conversations are still running.`,
            detail: `Closing Code Penguin stops ${count === 1 ? "it" : "them"}. Finished work is kept in the chat history.` +
              (waiting ? ` ${waiting === 1 ? "One request is" : `${waiting} requests are`} waiting for your decision.` : "") +
              (canHide ? " Hide to tray keeps them running; notifications and the tray icon bring the window back." : ""),
          });
          if (window.isDestroyed()) return;
          if (response === 2) { hide(); return; }
          if (response !== 1) return;
        }
        if (!await mayDiscardEdits() || window.isDestroyed()) return;
        closeConfirmed = true;
        window.close();
      })().catch(() => undefined).finally(() => { closePending = false; });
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
        notify: (note) => notifyRun(note),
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
