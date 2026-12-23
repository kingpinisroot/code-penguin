import { app, dialog, shell } from "electron";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startDesktop } from "./dist/desktop/server.mjs";
import { penguinHomeFromEnv, projectNameForWorkspace, updateProjectRegistry } from "./dist/penguin.mjs";
import { createAutostartController, createBackground } from "./electron/background.mjs";
import { createWorkbenchBrowser } from "./electron/browser-view.mjs";
import { createSenderCheck, registerIpcHandlers } from "./electron/ipc.mjs";
import { createPreferencesStore } from "./electron/keyring.mjs";
import { createMainWindow } from "./electron/window.mjs";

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
    const preload = fileURLToPath(new URL("./dist/electron/preload.cjs", import.meta.url));
    let localOrigin;
    window = createMainWindow({ icon, preload, getLocalOrigin: () => localOrigin, trayShown: () => background.trayShown() });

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
    const fromWindow = createSenderCheck({ window, getLocalOrigin: () => localOrigin });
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
    registerIpcHandlers({ window, fromWindow, getDesktop: () => desktop, getPrefs, open });
  }

  main().catch((error) => {
    dialog.showErrorBox("Code Penguin could not start", error.message);
    app.quit();
  });
}
