// Background behavior of the Electron main process (see main.ts): start at
// login, OS notifications, the tray, and closing the window while conversations
// run or an edited file is not saved.
import { app, dialog, Menu, nativeImage, Notification, Tray, type BrowserWindow, type MessageBoxOptions } from "electron";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FocusRunTarget } from "../desktop/ipc-types.js";
import type { DesktopNotification, DesktopServer } from "../desktop/server.js";
import type { StoredPreferences } from "./keyring.js";

export function createAutostartController() {
  // Background, Phase 1: keep running in the tray when the window closes, and start at login through an XDG
  // autostart entry (Linux has no login-item API). Start at login needs the installed launcher.
  const autostartFile = join(process.env.XDG_CONFIG_HOME?.startsWith("/") ? process.env.XDG_CONFIG_HOME : join(homedir(), ".config"),
    "autostart", "code-penguin.desktop");
  const launcher = "/usr/bin/code-penguin-desktop";
  const startAtLoginAvailable = () => process.platform === "linux" && app.isPackaged && existsSync(launcher);
  const setStartAtLogin = async (enabled: boolean) => {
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
  return { autostartFile, startAtLoginAvailable, setStartAtLogin };
}

/** `stopping`: every run is being ended. `ready`: the app may exit. */
export type QuitState = "running" | "stopping" | "ready";

export interface BackgroundOptions {
  window: BrowserWindow;
  icon: string;
  getDesktop(): DesktopServer | undefined;
  getPrefs(): StoredPreferences;
  getQuitState(): QuitState;
  /** Whether the user has agreed to lose the unsaved edits. */
  isDiscardConfirmed(): boolean;
  /** Ask before unsaved edits are lost; true when there are none or the user agrees. */
  mayDiscardEdits(): Promise<boolean>;
  setTrayVisible(shown: boolean): void;
}

/**
 * Notifications, tray and close handling for one window. The getters read
 * values that main() replaces while the app runs.
 */
export function createBackground({
  window, icon, getDesktop, getPrefs, getQuitState, isDiscardConfirmed, mayDiscardEdits, setTrayVisible,
}: BackgroundOptions) {
  // OS notifications for approvals and finished runs, only while the window
  // is not focused. Bodies never contain request arguments (see
  // DesktopNotification in src/desktop/server.ts). A click focuses the window
  // and tells the renderer which run to show.
  const shownNotifications = new Set<Notification>();
  const notifyRun = (note: DesktopNotification) => {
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
  const focusRun = (target: FocusRunTarget) => {
    showWindow();
    if (window.isDestroyed()) return;
    const message: FocusRunTarget = { kind: String(target.kind ?? "run"), runId: String(target.runId ?? ""),
      sessionId: target.sessionId ?? null, projectId: target.projectId ?? null };
    window.webContents.send("desktop:focus-run", message);
  };

  // Tray: open the window, see running conversations and waiting approvals,
  // stop every run, quit. Labels are run labels the server already redacted.
  // A tray is optional: where the desktop has no status area it is skipped.
  let tray: Tray | undefined;
  const runState = () => {
    try { return { active: getDesktop()?.runs.list() ?? [], pending: getDesktop()?.runs.pendingApprovals?.() ?? [] }; }
    catch { return { active: [], pending: [] }; }
  };
  const confirmBox = async (options: MessageBoxOptions) => {
    // A hidden window cannot host a modal dialog.
    const parent = !window.isDestroyed() && window.isVisible() ? window : undefined;
    const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    return response;
  };
  const stopAllRuns = async () => {
    const { active } = runState();
    if (!active.length || getQuitState() !== "running") return;
    // Stop exactly the runs the dialog names: a run started while it is open is not stopped unseen.
    const ids = active.map((run) => run.id);
    const count = active.length;
    const response = await confirmBox({ type: "warning", buttons: ["Cancel", count === 1 ? "Stop run" : `Stop ${count} runs`],
      defaultId: 0, cancelId: 0, noLink: true, title: "Stop conversations",
      message: count === 1 ? "Stop the running conversation?" : `Stop all ${count} running conversations?`,
      detail: "Finished work is kept in the chat history. Open requests are denied." }).catch(() => 0);
    if (response === 1 && getQuitState() === "running") {
      try { getDesktop()?.runs.stop(ids); } catch { /* the server is gone */ }
    }
    refreshTray?.(true);
  };
  const quitFromTray = async () => {
    const { active } = runState();
    if (active.length && getQuitState() === "running") {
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
  const refreshTray = (force = false) => {
    if (!tray || tray.isDestroyed()) return;
    const { active, pending } = runState();
    const key = JSON.stringify([getQuitState(), active.map((run) => [run.id, run.label, run.status, run.pendingApprovals]),
      pending.map(({ id }) => id)]);
    if (!force && key === trayKey) return;
    trayKey = key;
    const running = getQuitState() === "running";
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
      app.once("will-quit", () => { clearInterval(trayTimer); if (tray && !tray.isDestroyed()) tray.destroy(); });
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
    return new Promise<boolean>((resolveShown) => {
      try {
        execFile("gdbus", ["call", "--session", "--dest", "org.kde.StatusNotifierWatcher", "--object-path", "/StatusNotifierWatcher",
          "--method", "org.freedesktop.DBus.Properties.Get", "org.kde.StatusNotifierWatcher", "IsStatusNotifierHostRegistered"],
        { timeout: 1_500, windowsHide: true }, (error, stdout) => resolveShown(!error && /<true>/.test(String(stdout))));
      } catch { resolveShown(false); }
    });
  };
  // Settings show whether "keep running in the tray" can work on this desktop.
  const refreshTrayVisible = () => void trayShown().then((shown) => { setTrayVisible(shown); }, () => undefined);
  refreshTrayVisible();
  window.on("show", refreshTrayVisible);
  window.on("focus", refreshTrayVisible);

  // Closing the window stops every run. Ask first while conversations run or an edited file is not saved.
  let closeConfirmed = false;
  let closePending = false;
  const activeRuns = () => { try { return getDesktop()?.runs.list() ?? []; } catch { return []; } };
  // Drafts can hold the page open (beforeunload), and Electron shows no dialog for that. Once the user has decided, or
  // the server has already stopped for quitting, the page must not hold the window.
  window.webContents.on("will-prevent-unload", (event) => {
    if (isDiscardConfirmed() || getQuitState() === "ready") event.preventDefault();
    else closeConfirmed = false;
  });
  window.on("close", (event) => {
    // Once quitting has begun (or finished) the runs are already being stopped and the
    // server may be closed: never offer "Keep running" then, or quit could be cancelled.
    if (closeConfirmed || getQuitState() !== "running") return;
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

  return { notifyRun, refreshTray, trayShown };
}
