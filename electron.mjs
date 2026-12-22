import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, safeStorage, session, shell, Tray,
  WebContentsView } from "electron";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  allowsMicrophone, BROWSER_PARTITION, BrowserPool, browserProxy, cleanProviderSelections, desktopMcpServers, grantMcpServers, isAllowedBrowserRequest, isAllowedBrowserUrl,
  isReservedOrchestratorName, mcpServerScope, migrateMcpPreferences, migrateProviderPreferences, migrateSkillActivation, migrateSkillPreferences,
  storedMcpOAuth, normalizeBrowserBounds, normalizeBrowserUrl, normalizePalette, PASTED_IMAGE_LIMITS, PastedImageError, performFileAction,
  pngDimensions, savePastedImage, startDesktop, updateGlobalHooks, updateModelPreferences, updateProviderProfile,
} from "./dist/desktop/server.mjs";
import { importDesktopProjects, penguinHomeFromEnv, projectNameForWorkspace, updateProjectRegistry } from "./dist/penguin.mjs";

const BROWSER_CHANNEL = "workbench-browser";
// Isolated world for the agent's fixed page scripts (src/browser/agent.ts).
// Page scripts cannot read or replace anything defined there.
const AGENT_WORLD_ID = 1717;
// CSS-pixel size given to a view the renderer has not laid out yet, so pages
// the agent opens before the Browser tab is shown still have a viewport.
const AGENT_DEFAULT_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 };

/**
 * The workbench's embedded browser: a BrowserPool of WebContentsViews layered
 * over the app renderer, all in one in-memory session behind one proxy, with
 * no Node integration and no app preload. Only the active slot is ever
 * visible. The renderer drives it only through the validated IPC handlers
 * registered here. See src/desktop/WORKBENCH_CONTRACT.md.
 *
 * Native Penguin runs drive a slot each through the returned BrowserPool
 * (src/desktop/BROWSER_AGENT_CONTRACT.md). They never get arbitrary script
 * execution or the app's IPC.
 */
async function createWorkbenchBrowser({ window, isTrusted, blockedOrigins, previewOrigin }) {
  const browserSession = session.fromPartition(BROWSER_PARTITION);
  const proxy = await browserProxy({ blockedOrigins, previewOrigin });
  window.once("closed", () => proxy.close());
  // Apply before creating any view, including the first sign-in page. Keep
  // cookies and storage in the same partition and drop old pooled sockets.
  await browserSession.setProxy({ mode: "fixed_servers", proxyRules: `socks5://127.0.0.1:${proxy.port}`, proxyBypassRules: "<-loopback>" });
  await browserSession.closeAllConnections();
  browserSession.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.setDevicePermissionHandler(() => false);
  const refuseDownload = (event) => event.preventDefault();
  browserSession.on("will-download", refuseDownload);
  // The request hook is session-wide: a blocked main-frame load is reported to
  // the slot whose WebContents made it, never to whichever slot is shown.
  const slotsByWebContentsId = new Map();
  browserSession.webRequest.onBeforeRequest((details, done) => {
    if (!isAllowedBrowserRequest(details.url, blockedOrigins())) return done({ cancel: true });
    void proxy.network.allowsRequest(new URL(details.url)).then(allowed => {
      if (!allowed && details.resourceType === "mainFrame") slotsByWebContentsId.get(details.webContentsId)?.(details.url);
      done({ cancel: !allowed });
    }, () => done({ cancel: true }));
  });

  let requested; // last validated bounds, CSS px relative to the renderer viewport
  const allowed = (url) => isAllowedBrowserUrl(url, blockedOrigins());

  /** One slot's view, created lazily, with the same isolation for every slot. */
  const createSlot = ({ id, onChange, isVisible, isActive }) => {
    let view;
    let lastError = null;
    let httpStatus = null; // HTTP status of the last committed main-frame navigation
    let contentsId;
    let destroyed = false;
    const web = () => (view && !view.webContents.isDestroyed() ? view.webContents : undefined);
    const slotState = () => {
      const contents = web();
      return {
        url: contents?.getURL() ?? "",
        title: contents?.getTitle() ?? "",
        loading: contents?.isLoading() ?? false,
        canGoBack: contents?.navigationHistory.canGoBack() ?? false,
        canGoForward: contents?.navigationHistory.canGoForward() ?? false,
        error: lastError,
        httpStatus,
      };
    };
    // The active slot follows the renderer's bounds; background slots keep a
    // default viewport so their pages still lay out for the agent.
    const layout = () => {
      if (!view || window.isDestroyed()) return;
      if (!requested || !isActive()) { view.setBounds(AGENT_DEFAULT_BOUNDS); return; }
      const [width, height] = window.getContentSize();
      view.setBounds(normalizeBrowserBounds(requested, window.webContents.getZoomFactor(), { width, height }));
    };
    const blocked = (url) => {
      lastError = { kind: "blocked", code: null, description: "Address blocked. To allow a local development server, enter its URL in the Browser address bar.", url: String(url).slice(0, 2048) };
      onChange();
    };
    const ensureView = () => {
      if (destroyed || window.isDestroyed()) throw new Error("The workbench browser was closed.");
      if (web()) return web();
      if (view) {
        if (contentsId !== undefined) {
          slotsByWebContentsId.delete(contentsId);
          contentsId = undefined;
        }
        window.contentView.removeChildView(view);
        view = undefined;
      }
      view = new WebContentsView({
        webPreferences: {
          partition: BROWSER_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false,
          nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false, webSecurity: true,
          allowRunningInsecureContent: false, experimentalFeatures: false, navigateOnDragDrop: false,
          safeDialogs: true, spellcheck: false,
        },
      });
      view.setBackgroundColor("#ffffff");
      view.setVisible(isVisible());
      window.contentView.addChildView(view);
      const contents = view.webContents;
      const registeredId = contents.id;
      contentsId = registeredId;
      slotsByWebContentsId.set(registeredId, blocked);
      contents.once("destroyed", () => {
        if (slotsByWebContentsId.get(registeredId) === blocked) slotsByWebContentsId.delete(registeredId);
      });
      contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      // Popups and target=_blank links never create windows; allowed URLs open
      // in this view and nothing can reach the app renderer.
      contents.setWindowOpenHandler(({ url }) => {
        if (allowed(url)) { lastError = null; contents.loadURL(url).catch(() => {}); }
        else blocked(url);
        return { action: "deny" };
      });
      contents.on("will-navigate", (event) => { if (!allowed(event.url)) { event.preventDefault(); blocked(event.url); } });
      contents.on("will-redirect", (event) => { if (event.isMainFrame && !allowed(event.url)) { event.preventDefault(); blocked(event.url); } });
      contents.on("will-prevent-unload", (event) => event.preventDefault());
      contents.on("did-start-navigation", (event) => {
        if (!event.isMainFrame) return;
        if (!event.isSameDocument) { lastError = null; httpStatus = null; }
        onChange();
      });
      contents.on("did-navigate", (_event, _url, code) => { httpStatus = Number.isInteger(code) && code > 0 ? code : null; });
      for (const name of ["did-start-loading", "did-stop-loading", "did-navigate", "did-navigate-in-page", "page-title-updated"]) {
        contents.on(name, onChange);
      }
      contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
        if (!isMainFrame || code === -3) return; // -3: aborted by a newer navigation
        if (code === -20 && lastError?.kind === "blocked") return;
        lastError = { kind: "load", code, description, url };
        onChange();
      });
      contents.on("render-process-gone", (_event, details) => {
        lastError = { kind: "crashed", code: null, description: `The page stopped (${details.reason}).`, url: contents.getURL() };
        onChange();
      });
      layout();
      return contents;
    };
    const page = {
      state: () => ({ ...slotState(), visible: isVisible() && Boolean(requested) }),
      load(url) {
        const contents = ensureView();
        lastError = null;
        httpStatus = null;
        onChange();
        // Rejects with { errno, code } on failure (e.g. -102 ERR_CONNECTION_REFUSED);
        // did-fail-load records the same failure as lastError for browserState.
        return contents.loadURL(url).catch((error) => {
          if (!lastError && typeof error?.errno === "number" && error.errno !== -3) {
            lastError = { kind: "load", code: error.errno, description: String(error.code ?? "Load failed"), url: String(url).slice(0, 2048) };
            onChange();
          }
          throw error;
        });
      },
      history(direction) {
        const contents = ensureView();
        if (direction === "reload") { if (contents.getURL()) { lastError = null; contents.reload(); } }
        else if (direction === "back" && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        else if (direction === "forward" && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
      },
      stop() { web()?.stop(); },
      async evaluate(source) {
        const contents = web();
        if (!contents || !contents.getURL()) throw new Error("The browser has no page yet. Use browserNavigate first.");
        return contents.executeJavaScriptInIsolatedWorld(AGENT_WORLD_ID, [{ code: source }], false);
      },
      async click(x, y) {
        const contents = web();
        if (!contents) throw new Error("The browser has no page yet.");
        const point = { x: Math.round(x), y: Math.round(y) };
        contents.sendInputEvent({ type: "mouseMove", ...point });
        contents.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
        contents.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
      },
      async pressEnter() {
        const contents = web();
        if (!contents) throw new Error("The browser has no page yet.");
        contents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
        contents.sendInputEvent({ type: "char", keyCode: "\r" });
        contents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
      },
      blockedOrigins: () => blockedOrigins(),
      // Pixels of the view the user sees; never a second browser or an offscreen copy.
      async capture() {
        const contents = web();
        if (!contents || !contents.getURL()) throw new Error("The browser has no page yet.");
        const image = await contents.capturePage();
        if (image.isEmpty()) throw new Error("The browser returned an empty capture.");
        const { width, height } = image.getSize();
        return {
          width, height,
          encode: (w, h, quality) => (w === width && h === height ? image : image.resize({ width: w, height: h, quality: "good" }))
            .toJPEG(quality),
        };
      },
    };
    return {
      id,
      page,
      getState: slotState,
      ensureView() { ensureView(); },
      setVisible(value) { view?.setVisible(Boolean(value)); },
      layout,
      async navigate(input) {
        const url = normalizeBrowserUrl(input);
        if (!allowed(url)) throw new Error("This address cannot be opened in the workbench browser.");
        await proxy.network.userNavigation(new URL(url), async ({ host, address, port }) => {
          if (port === proxy.port || destroyed || window.isDestroyed()) return false;
          const { response } = await dialog.showMessageBox(window, {
            type: "warning", buttons: ["Cancel", "Allow for this window"], defaultId: 0, cancelId: 0,
            message: "Allow this local development target?",
            detail: `Host: ${host}\nAddress: ${address}\nPort: ${port}\n\nPages and the agent in this browser can contact this exact target until the window closes. Only allow a service you trust.`,
          });
          return response === 1;
        });
        if (destroyed || window.isDestroyed()) return;
        const contents = ensureView();
        lastError = null;
        contents.loadURL(url).catch(() => {}); // failures arrive as did-fail-load
      },
      back() {
        const contents = web();
        if (contents?.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
      },
      forward() {
        const contents = web();
        if (contents?.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
      },
      reload() {
        const contents = web();
        if (contents?.getURL()) { lastError = null; contents.reload(); }
      },
      destroy() {
        destroyed = true;
        if (contentsId !== undefined) {
          slotsByWebContentsId.delete(contentsId);
          contentsId = undefined;
        }
        const current = view;
        view = undefined;
        if (!current) return;
        if (!window.isDestroyed()) window.contentView.removeChildView(current);
        if (!current.webContents.isDestroyed()) current.webContents.close();
      },
    };
  };

  let pool;
  const emit = () => {
    if (pool && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(`${BROWSER_CHANNEL}:state`, pool.getState());
  };
  pool = new BrowserPool({
    createSlot,
    onChange: emit,
    setBounds(bounds) {
      // Validate now so bad input fails the call, then keep the CSS-pixel value
      // so zoom and window size are re-applied on every layout.
      normalizeBrowserBounds(bounds, 1, { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER });
      requested = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    },
    hasBounds: () => Boolean(requested),
  });
  const slotId = (value) => {
    if (typeof value !== "string" || value.length === 0 || value.length > 128) throw new Error("Choose a browser session.");
    return value;
  };
  const handlers = {
    show: (bounds) => pool.show(bounds),
    hide: () => pool.hide(),
    "set-bounds"(bounds) { pool.setBounds(bounds); },
    navigate: (input) => pool.navigate(input),
    back: () => pool.back(),
    forward: () => pool.forward(),
    reload: () => pool.reload(),
    "get-state": () => pool.getState(),
    select: (value) => pool.selectSlot(slotId(value)),
    "close-slot": (value) => pool.closeSlot(slotId(value)),
  };
  const channels = Object.keys(handlers).map((name) => `${BROWSER_CHANNEL}:${name}`);
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`${BROWSER_CHANNEL}:${name}`, (event, ...args) => {
      if (!isTrusted(event)) throw new Error("Untrusted sender.");
      return handler(...args.slice(0, 1));
    });
  }
  const layout = () => pool.layout();
  for (const name of ["resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"]) window.on(name, layout);
  // A renderer reload or workspace switch removes the container the view was
  // aligned to; hide it until the new renderer shows it again.
  const hide = () => pool.hide();
  window.webContents.on("did-start-navigation", (event) => { if (event.isMainFrame && !event.isSameDocument) hide(); });
  window.webContents.on("render-process-gone", hide);
  window.once("closed", () => {
    for (const channel of channels) ipcMain.removeHandler(channel);
    browserSession.removeListener("will-download", refuseDownload);
    browserSession.webRequest.onBeforeRequest(null);
    pool.destroyAll();
    slotsByWebContentsId.clear();
  });
  return { pool };
}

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
    const store = join(app.getPath("userData"), "preferences.json");
    const penguinHome = penguinHomeFromEnv();
    let prefs;
    try { prefs = JSON.parse(await readFile(store, "utf8")); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      prefs = {};
    }
    let projectsConfigured = Array.isArray(prefs.projects);
    const projectIdForWorkspace = (workspace) => `workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 20)}`;
    prefs.projects = (prefs.projects ?? []).map((project) => {
      const workspace = project.workspace ?? project.path ?? null;
      return {
        id: project.id ?? (workspace ? projectIdForWorkspace(workspace) : randomUUID()),
        name: project.name ?? projectNameForWorkspace(workspace ?? ""),
        workspace,
        sources: project.sources ?? [],
      };
    });
    const sharedProjects = await importDesktopProjects(penguinHome, prefs.projects, prefs.activeProjectId);
    prefs.projects = sharedProjects.projects;
    prefs.activeProjectId = sharedProjects.activeProjectId;
    projectsConfigured ||= sharedProjects.projects.length > 0;

    function refreshProjectPrefs() {
      try {
        const shared = JSON.parse(readFileSync(join(penguinHome, "projects.json"), "utf8"));
        if (Array.isArray(shared.projects)) prefs.projects = shared.projects;
        prefs.activeProjectId = shared.activeProjectId;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }

    async function persist(value) {
      await mkdir(app.getPath("userData"), { recursive: true, mode: 0o700 });
      const temp = store + ".tmp";
      await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
      await rename(temp, store);
      prefs = value;
    }
    if (migrateProviderPreferences(prefs)) await persist(prefs);
    {
      // MCP servers are user-level: move workspace-bound entries to the profile.
      // Grants first, so a failed write only repeats an idempotent migration.
      const migrated = structuredClone(prefs);
      const result = migrateMcpPreferences(migrated);
      if (result.changed) {
        await grantMcpServers(penguinHome, result.grants);
        await persist(migrated);
      }
    }
    {
      // Desktop skills no longer replace the configured list, and activation
      // is global. Record disabled and removed skills first, so a failed write
      // only repeats an idempotent migration.
      const migrated = structuredClone(prefs);
      const result = migrateSkillPreferences(migrated);
      if (result.changed) {
        await migrateSkillActivation(penguinHome, result.disabled);
        await persist(migrated);
      }
    }
    const keyStorage = () => safeStorage.isEncryptionAvailable() &&
      !["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend());
    const identifier = /^[a-z0-9][a-z0-9_-]{0,62}$/i;
    const field = (value, limit = 1000) => {
      if (typeof value !== "string" || value.length > limit) throw new Error("A setting is missing or too long.");
      return value.trim();
    };
    function endpoint(value, required = false) {
      const text = field(value);
      if (!text && !required) return "";
      const parsed = new URL(text);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error("Enter an HTTP or HTTPS address without credentials, a query or a fragment.");
      }
      return text;
    }
    async function normalizeSources(value) {
      if (!Array.isArray(value) || value.length > 64) throw new Error("Choose up to 64 sources.");
      const sources = [];
      const paths = new Set();
      for (const raw of value) {
        if (!raw || typeof raw !== "object" || typeof raw.path !== "string" || !raw.path.startsWith("/")) {
          throw new Error("Each source needs an absolute file or folder path.");
        }
        const sourcePath = await realpath(raw.path);
        const info = await stat(sourcePath);
        const kind = info.isDirectory() ? "folder" : info.isFile() ? "file" : undefined;
        if (!kind || kind !== raw.kind || typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(raw.id) || typeof raw.name !== "string") {
          throw new Error("Sources must be named regular files or folders.");
        }
        if (paths.has(sourcePath)) throw new Error("A source was selected more than once.");
        paths.add(sourcePath);
        sources.push({ id: field(raw.id, 63), name: field(raw.name, 100), path: sourcePath, kind });
      }
      return sources;
    }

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

    const preferences = {
      get(workspace = prefs.workspace) {
        refreshProjectPrefs();
        return {
          providers: (prefs.providers ?? []).map(({ encrypted, ...item }) => ({ ...item, hasKey: Boolean(encrypted) })),
          defaults: prefs.defaults,
          appearance: {
            theme: prefs.appearance?.theme ?? "system",
            accent: prefs.appearance?.accent ?? "green",
            systemColor: prefs.appearance?.systemColor ?? "penguin",
            density: prefs.appearance?.density === "compact" ? "compact" : "normal",
            palette: normalizePalette(prefs.appearance?.palette),
          },
          background: { keepRunning: prefs.background?.keepRunning === true, startAtLogin: prefs.background?.startAtLogin === true && existsSync(autostartFile),
            startAtLoginAvailable: startAtLoginAvailable(), trayAvailable: trayVisible },
          ...(() => {
            const { servers, scopes } = desktopMcpServers(prefs, workspace);
            return Object.keys(servers).length ? { mcp: servers, mcpScopes: scopes } : {};
          })(),
          skills: prefs.skills,
          hooks: prefs.hooks,
          activeProjectId: prefs.activeProjectId,
          projects: structuredClone(prefs.projects ?? []),
        };
      },
      keyStorage,
      async key(id) {
        const encrypted = prefs.providers?.find((item) => item.id === id)?.encrypted;
        if (!encrypted) return undefined;
        if (!keyStorage()) throw new Error("Unlock the desktop keyring to use the saved API key.");
        return safeStorage.decryptString(Buffer.from(encrypted, "base64"));
      },
      async mcpAuthToken(serverName, workspace = prefs.workspace) {
        const scope = mcpServerScope(prefs, serverName, workspace);
        const server = scope === "project" ? prefs.mcp[workspace][serverName] : scope ? prefs.mcpServers[serverName] : undefined;
        if (!server?.authToken) return undefined;
        if (!keyStorage()) throw new Error("Unlock the desktop keyring to use the saved MCP auth token.");
        return safeStorage.decryptString(Buffer.from(server.authToken, "base64"));
      },
      async mcpOAuth(serverName, workspace = prefs.workspace) {
        // Credentials follow the server's definition: the user profile for global servers.
        const saved = storedMcpOAuth(prefs, serverName, workspace);
        if (!saved?.encrypted) return undefined;
        if (!keyStorage()) throw new Error("Unlock the desktop keyring to use the saved OAuth token.");
        let secrets;
        try { secrets = JSON.parse(safeStorage.decryptString(Buffer.from(saved.encrypted, "base64"))); }
        catch { throw new Error("Could not read the saved OAuth token."); }
        return { ...saved, ...secrets };
      },
      async saveMcpOAuth(serverName, tokens, workspace = prefs.workspace) {
        const name = field(serverName, 63);
        const next = structuredClone(prefs);
        // Legacy workspace-bound servers keep their credential there; all others are user-level.
        const projectScoped = mcpServerScope(next, name, workspace) === "project";
        const servers = projectScoped ? next.mcpOAuth?.[workspace] ?? {} : next.mcpServerOAuth ?? {};
        const store = () => {
          if (projectScoped) {
            next.mcpOAuth ??= {};
            if (Object.keys(servers).length) next.mcpOAuth[workspace] = servers;
            else delete next.mcpOAuth[workspace];
            if (!Object.keys(next.mcpOAuth).length) delete next.mcpOAuth;
          } else if (Object.keys(servers).length) next.mcpServerOAuth = servers;
          else delete next.mcpServerOAuth;
        };
        if (tokens === null) {
          delete servers[name];
          store();
          await persist(next);
          return;
        }
        if (!keyStorage()) throw new Error("Unlock the desktop keyring to save the OAuth token.");
        const tokenEndpoint = endpoint(tokens.tokenEndpoint, true);
        const clientId = field(tokens.clientId, 200);
        const expiresAt = tokens.expiresAt === undefined ? undefined : Number(tokens.expiresAt);
        if (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt < 0)) throw new Error("Invalid OAuth expiry.");
        const secrets = JSON.stringify({
          accessToken: field(tokens.accessToken, 20_000),
          ...(tokens.refreshToken ? { refreshToken: field(tokens.refreshToken, 20_000) } : {}),
          ...(tokens.clientSecret ? { clientSecret: field(tokens.clientSecret, 2_000) } : {}),
        });
        servers[name] = {
          encrypted: safeStorage.encryptString(secrets).toString("base64"),
          ...(expiresAt !== undefined ? { expiresAt } : {}), tokenEndpoint, clientId,
          ...(tokens.scope ? { scope: field(tokens.scope, 2_000) } : {}),
          ...(tokens.resource ? { resource: field(tokens.resource, 2_000) } : {}),
          ...(tokens.authorizationServer ? { authorizationServer: field(tokens.authorizationServer, 2_000) } : {}),
        };
        store();
        await persist(next);
      },
      async save(update, workspace, config) {
        refreshProjectPrefs();
        const next = structuredClone(prefs);
        if (update.kind === "background") {
          for (const key of ["keepRunning", "startAtLogin"]) {
            if (update[key] !== undefined && typeof update[key] !== "boolean") throw new Error("Background settings must be on or off.");
          }
          const keepRunning = update.keepRunning ?? next.background?.keepRunning ?? false;
          // An entry deleted elsewhere counts as switched off.
          const startAtLogin = update.startAtLogin ?? (next.background?.startAtLogin === true && existsSync(autostartFile));
          if (update.startAtLogin && !startAtLoginAvailable()) throw new Error("Start at login needs the installed Code Penguin package.");
          next.background = { keepRunning, startAtLogin };
          if (update.startAtLogin !== undefined) {
            const before = existsSync(autostartFile);
            await setStartAtLogin(startAtLogin);
            try { await persist(next); }
            catch (error) { await setStartAtLogin(before).catch(() => undefined); throw error; }
            return;
          }
        } else if (update.kind === "appearance") {
          const previous = next.appearance ?? { theme: "system", accent: "green", systemColor: "penguin" };
          const theme = update.theme === undefined ? previous.theme : field(update.theme);
          const accent = update.accent === undefined ? previous.accent : field(update.accent);
          const systemColor = update.systemColor === undefined ? previous.systemColor ?? "penguin" : field(update.systemColor);
          if (!["system", "light", "dark"].includes(theme) || !["green", "blue", "purple", "orange", "rose", "lime", "coral"].includes(accent) ||
              !["penguin", "slate", "ocean", "sand", "grove", "clay"].includes(systemColor)) throw new Error("Choose supported appearance settings.");
          const density = update.density ?? previous.density ?? "normal";
          if (!["normal", "compact"].includes(density)) throw new Error("Choose a supported density.");
          const palette = normalizePalette(update.palette ?? previous.palette);
          if (update.palette !== undefined && (!update.palette || typeof update.palette !== "object" ||
              Array.isArray(update.palette) || Object.keys(update.palette).length !== Object.keys(palette).length)) {
            throw new Error("Use six-digit HEX colors for the custom palette.");
          }
          next.appearance = { theme, accent, systemColor, density, palette };
        } else if (["projectCreate", "projectUpdate", "projectDelete", "projectSources", "projectActivate"].includes(update.kind)) {
          next.projects ??= [];
          if (update.kind === "projectCreate" || update.kind === "projectUpdate") {
            const project = update.project;
            if (!project || typeof project !== "object" || typeof project.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(project.id)) {
              throw new Error("Invalid project.");
            }
            const name = field(project.name, 80);
            if (!name) throw new Error("Enter a project name.");
            const index = next.projects.findIndex((item) => item.id === project.id);
            if (update.kind === "projectCreate" && index >= 0) throw new Error("This project already exists.");
            if (update.kind === "projectUpdate" && index < 0) throw new Error("This project no longer exists.");
            let projectWorkspace = project.workspace ?? null;
            if (projectWorkspace !== null && next.projects[index]?.workspace !== projectWorkspace) {
              projectWorkspace = await realpath(field(projectWorkspace, 4096));
              if (!(await stat(projectWorkspace)).isDirectory()) throw new Error("Project workspace must be a directory.");
            }
            const sources = update.kind === "projectCreate" ? await normalizeSources(project.sources ?? []) : next.projects[index].sources;
            const entry = { id: project.id, name, workspace: projectWorkspace, sources };
            if (index >= 0) next.projects[index] = entry;
            else next.projects.push(entry);
            if (update.kind === "projectCreate") next.activeProjectId = entry.id;
          } else if (update.kind === "projectSources") {
            const id = field(update.id, 63);
            const project = next.projects.find((item) => item.id === id);
            if (!project) throw new Error("This project no longer exists.");
            project.sources = await normalizeSources(update.sources);
          } else if (update.kind === "projectActivate") {
            const id = field(update.id, 63);
            if (!next.projects.some((item) => item.id === id)) throw new Error("This project no longer exists.");
            next.activeProjectId = id;
          } else {
            const id = field(update.id, 63);
            if (!next.projects.some((item) => item.id === id)) throw new Error("This project no longer exists.");
            next.projects = next.projects.filter((item) => item.id !== id);
            if (next.activeProjectId === id) next.activeProjectId = next.projects[0]?.id;
          }
        } else if (update.kind === "defaults") {
          // The approval mode is now owned by the composer preset; keep a
          // legacy value untouched when the form does not send one.
          const permission = update.permission === undefined ? next.defaults?.permission ?? "" : field(update.permission);
          const maxTurns = field(update.maxTurns);
          // Automatic continuations at the turn limit; absent keeps the saved value.
          const autoContinue = update.autoContinue === undefined ? next.defaults?.autoContinue ?? "" : field(update.autoContinue);
          const provider = field(update.provider);
          const model = field(update.model);
          if (!["", "default", "plan", "accept-edits", "bypass"].includes(permission) ||
              (maxTurns && (!/^\d+$/.test(maxTurns) || +maxTurns < 1 || +maxTurns > 500)) ||
              (autoContinue && (!/^\d+$/.test(autoContinue) || +autoContinue > 10))) {
            throw new Error("Choose a supported permission mode and turn limit.");
          }
          if (provider && !prefs.providers?.some((item) => item.id === provider && item.models.includes(model))) {
            throw new Error("Choose a saved provider and model.");
          }
          next.defaults = { ...next.defaults, provider, model: provider ? model : "", maxTurns, autoContinue,
            ...(update.permission === undefined ? {} : { permission }) };
        } else if (update.kind === "permissionPreset") {
          const preset = field(update.preset);
          if (!["read-only", "workspace-write", "full-access", "custom"].includes(preset)) {
            throw new Error("Choose a supported permission preset.");
          }
          next.defaults = { ...next.defaults, permissionPreset: preset };
        } else if (update.kind === "desktopSandbox") {
          const sandbox = field(update.sandbox);
          if (!["", "off", "read-only", "workspace-write"].includes(sandbox)) throw new Error("Choose a supported shell isolation mode.");
          next.defaults = { ...next.defaults, sandbox };
        } else if (update.kind === "notifications") {
          const { notifyApprovals, notifyFinishedRuns, approvalSound } = update;
          if (![notifyApprovals, notifyFinishedRuns, approvalSound].every((value) => typeof value === "boolean")) {
            throw new Error("Choose on or off for each desktop notification.");
          }
          next.defaults = { ...next.defaults, notifyApprovals, notifyFinishedRuns, approvalSound };
        } else if (update.kind === "composer") {
          if (!["true", "false"].includes(update.enterToSend)) throw new Error("Choose a send shortcut.");
          const patch = { enterToSend: update.enterToSend === "true" };
          if (update.duringRunMode !== undefined) {
            if (!["queue", "steer"].includes(update.duringRunMode)) throw new Error("Choose queue or steer mode.");
            patch.duringRunMode = update.duringRunMode;
          }
          if (update.queueAfterRun !== undefined) {
            if (!["true", "false", true, false].includes(update.queueAfterRun)) {
              throw new Error("Invalid after-run queue setting.");
            }
            patch.queueAfterRun = update.queueAfterRun === true || update.queueAfterRun === "true";
          }
          next.defaults = { ...next.defaults, ...patch };
        } else if (update.kind === "providerFallbacks") {
          if (!Array.isArray(update.fallbacks) || update.fallbacks.length > 10) throw new Error("Choose up to 10 fallback models.");
          const seen = new Set();
          const fallbacks = update.fallbacks.map((target) => {
            const provider = field(target?.provider, 63);
            const model = field(target?.model, 200);
            const key = JSON.stringify([provider, model]);
            if (seen.has(key) || !prefs.providers?.some((item) => item.id === provider && item.models.includes(model))) {
              throw new Error("Choose a different saved model for each fallback.");
            }
            seen.add(key);
            return { provider, model };
          });
          next.defaults = { ...next.defaults, fallbacks };
        } else if (["provider", "removeProvider", "providerModelList", "providerModelSettings"].includes(update.kind)) {
          const id = field(update.id, 63);
          if (!/^profile-[a-z0-9-]+$/.test(id)) throw new Error("Invalid provider ID.");
          const list = next.providers ?? [];
          const index = list.findIndex((item) => item.id === id);
          if (update.kind === "removeProvider") {
            if (index >= 0) list.splice(index, 1);
          } else if (update.kind === "providerModelList") {
            if (index < 0 || !Array.isArray(update.models) || update.models.some((name) => !field(name, 200))) {
              throw new Error("Choose a saved provider and valid model list.");
            }
            list[index] = { ...list[index], models: update.models, modelPreferences: update.modelPreferences };
          } else if (update.kind === "providerModelSettings") {
            if (index < 0) throw new Error("Choose a saved provider.");
            const secret = update.name ? await this.key(id) : undefined;
            list[index] = { ...list[index], modelPreferences: updateModelPreferences(list[index], update, secret) };
          } else {
            const entry = updateProviderProfile(update, list[index], {
              encrypt(apiKey) {
                if (!keyStorage()) throw new Error("Unlock a system keyring to save an API key.");
                return safeStorage.encryptString(apiKey).toString("base64");
              },
              decrypt(encrypted) {
                if (!keyStorage()) throw new Error("Unlock the desktop keyring to edit this provider.");
                try { return safeStorage.decryptString(Buffer.from(encrypted, "base64")); }
                catch { throw new Error("Could not read the saved API key."); }
              },
            });
            if (index >= 0) list[index] = entry;
            else list.push(entry);
          }
          next.providers = list;
          cleanProviderSelections(next.defaults, list);
        } else if (["mcp", "removeMcp", "toggleMcp"].includes(update.kind)) {
          const name = field(update.name, 63);
          if (!identifier.test(name) || ["constructor", "prototype"].includes(name)) throw new Error("Use letters, numbers, underscores or hyphens for the server name.");
          // New servers are user-level; a legacy workspace-bound entry is edited in place.
          const projectScoped = mcpServerScope(next, name, workspace) === "project";
          const servers = projectScoped ? next.mcp[workspace] : (next.mcpServers ??= {});
          if (update.kind === "removeMcp") {
            delete servers[name];
            if (projectScoped && !Object.keys(servers).length) delete next.mcp[workspace];
            if (next.mcp && !Object.keys(next.mcp).length) delete next.mcp;
          }
          else if (update.kind === "toggleMcp") {
            if (!Object.hasOwn(servers, name)) throw new Error("This server is managed by the harness configuration.");
            servers[name].disabled = !servers[name].disabled;
          } else {
            const transport = field(update.transport);
            if (!["http", "stdio"].includes(transport)) throw new Error("Choose a transport.");
            const command = transport === "stdio" ? field(update.command) : undefined;
            if (transport === "stdio" && !command) throw new Error("Enter the server executable.");
            const args = transport === "stdio" ? field(update.args, 8000).split("\n").filter(Boolean) : undefined;
            const url = transport === "http" ? endpoint(update.url, true) : undefined;
            const serverConfig = transport === "http"
              ? { transport, url, disabled: update.disabled === true }
              // A global stdio server starts in the workspace of the run that uses it.
              : { transport, command, args, ...(projectScoped ? { cwd: workspace } : servers[name]?.cwd ? { cwd: servers[name].cwd } : {}),
                disabled: update.disabled === true };
            if (transport === "http") {
              const oauthProvided = Object.hasOwn(update, "oauthClientId") || Object.hasOwn(update, "oauthScopes");
              const clientId = field(update.oauthClientId ?? "", 200);
              const scopeInput = field(update.oauthScopes ?? "", 4000);
              const scopes = [...new Set(scopeInput.split(/\s+/).filter(Boolean))];
              if (scopes.length > 32 || scopes.some((scope) => scope.length > 200)) {
                throw new Error("Use up to 32 OAuth scopes, each no longer than 200 characters.");
              }
              const oauth = oauthProvided
                ? { ...(clientId ? { clientId } : {}), ...(scopes.length ? { scopes } : {}) }
                : servers[name]?.oauth;
              if (oauth && Object.keys(oauth).length) serverConfig.oauth = oauth;
            }
            const catalogId = update.catalogId === undefined ? servers[name]?.catalogId : field(update.catalogId, 63);
            if (catalogId && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(catalogId)) throw new Error("Choose a valid MCP catalog ID.");
            if (catalogId) serverConfig.catalogId = catalogId;
            // Shared ACP runtimes: an explicit `shareWithRuntimes` list wins; otherwise the
            // per-runtime checkboxes, keeping an earlier OpenCode choice the form did not show.
            const shareable = ["antigravity", "opencode"];
            const requested = update.shareWithRuntimes !== undefined
              ? (Array.isArray(update.shareWithRuntimes) ? update.shareWithRuntimes : String(update.shareWithRuntimes).split(","))
                .map((item) => String(item).trim()).filter(Boolean)
              : [
                ...(update.shareWithAntigravity === "on" ? ["antigravity"] : []),
                ...(update.shareWithOpenCode === "on" || (update.shareWithOpenCode === undefined &&
                  servers[name]?.shareWithRuntimes?.includes?.("opencode") && (transport === "stdio"
                    ? servers[name]?.transport === "stdio" && servers[name]?.command === command
                    : servers[name]?.url === url)) ? ["opencode"] : []),
              ];
            if (requested.some((item) => !shareable.includes(item))) throw new Error("Choose Antigravity or OpenCode to share this server with.");
            const shareWith = shareable.filter((item) => requested.includes(item));
            if (shareWith.length) {
              if (isReservedOrchestratorName(name)) {
                throw new Error("This server name is reserved and cannot be shared with another runtime.");
              }
              // Remote servers must use HTTPS; local (stdio) servers are reached
              // through the desktop's per-run loopback proxy (src/desktop/stdio-mcp-proxy.ts).
              const shareableLocal = transport === "stdio" && Boolean(command?.trim());
              if (!shareableLocal && (transport !== "http" || new URL(url).protocol !== "https:")) {
                throw new Error(shareWith.length === 1 && shareWith[0] === "antigravity"
                  ? "Sharing with Antigravity requires an HTTPS MCP endpoint or a local MCP server."
                  : "Sharing with another runtime requires an HTTPS MCP endpoint or a local MCP server.");
              }
              if (shareWith.includes("antigravity")) serverConfig.shareWithAntigravity = true;
              serverConfig.shareWithRuntimes = shareWith;
            }
            const authType = transport === "http" ? field(update.authType) : "";
            const authHeaderName = authType === "header" ? field(update.authHeaderName, 100) : "";
            const authEnv = transport === "stdio" ? field(update.authEnv, 100) : "";
            const authToken = field(update.authToken ?? "", 4000);
            if (authType && !["bearer", "basic", "api-key", "header"].includes(authType)) throw new Error("Choose Bearer, Basic, API key or custom header authentication.");
            if (authType === "header" && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(authHeaderName)) throw new Error("Enter a valid authentication header name.");
            if (authEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(authEnv)) throw new Error("Enter a valid environment variable name.");
            if (authType === "basic" && authToken && !/^[^:\r\n]+:[^\r\n]+$/.test(authToken)) {
              throw new Error("Enter the Basic credential in username:password format.");
            }
            if ((authType || authEnv) && authToken) {
              if (!keyStorage()) throw new Error("Unlock a system keyring to save an MCP credential.");
              serverConfig.authToken = safeStorage.encryptString(authToken).toString("base64");
            } else if (authType || authEnv) {
              const previous = servers[name];
              const sameEndpoint = transport === "http"
                ? previous?.url === url && previous?.authType === authType && previous?.authHeaderName === (authHeaderName || undefined)
                : previous?.command === command && JSON.stringify(previous?.args ?? []) === JSON.stringify(args ?? []) && previous?.authEnv === authEnv;
              if (!previous?.authToken || previous.transport !== transport || !sameEndpoint) {
                throw new Error("Enter a credential for this server and authentication method.");
              }
              serverConfig.authToken = previous.authToken;
            } else if (authToken) throw new Error("Choose an authentication method for this credential.");
            if (authType) {
              serverConfig.authType = authType;
              if (authType === "header") serverConfig.authHeaderName = authHeaderName;
            }
            if (authEnv) serverConfig.authEnv = authEnv;
            servers[name] = serverConfig;
          }
        } else if (["skill", "removeSkill", "toggleSkill"].includes(update.kind)) {
          const id = field(update.id, 63);
          if (!/^[a-z0-9-]+$/.test(id)) throw new Error("Skill ID must be lowercase letters, numbers, and hyphens only.");
          // The profile holds only the user's own skills; configured and built-in ones stay where they are.
          next.skills ??= [];
          const skills = next.skills;
          const index = skills.findIndex((item) => item.id === id);
          if (update.kind === "removeSkill") {
            if (index >= 0) skills.splice(index, 1);
            if (!skills.length) delete next.skills;
          } else if (update.kind === "toggleSkill") {
            if (index >= 0) skills[index].enabled = skills[index].enabled === false;
          } else {
            const name = field(update.name, 80);
            const description = field(update.description, 500);
            const instructions = field(update.instructions, 10000);
            if (!name || !instructions) throw new Error("Enter a skill name and instructions.");
            const tags = Array.isArray(update.tags) ? update.tags.map((t) => field(t, 50)).filter(Boolean) :
              field(update.tags, 500).split(",").map((t) => t.trim()).filter(Boolean);
            const enabled = update.enabled === "on" || update.enabled === "true";
            const entry = { id, name, description, instructions, tags, enabled };
            if (index >= 0) skills[index] = entry;
            else skills.push(entry);
          }
        } else if (["hook", "removeHook"].includes(update.kind)) {
          next.hooks = updateGlobalHooks(next.hooks, update);
          if (!next.hooks.length) delete next.hooks;
        } else throw new Error("Unknown settings change.");
        if (["projectCreate", "projectUpdate", "projectDelete", "projectSources", "projectActivate"].includes(update.kind)) {
          const shared = await updateProjectRegistry(penguinHome, (current) => {
            if (update.kind === "projectCreate") {
              const entry = next.projects.find((item) => item.id === update.project.id);
              if (!entry || current.projects.some((item) => item.id === entry.id)) throw new Error("This project already exists.");
              current.projects.push(entry);
              current.activeProjectId = entry.id;
            } else if (update.kind === "projectUpdate") {
              const index = current.projects.findIndex((item) => item.id === update.project.id);
              if (index < 0) throw new Error("This project no longer exists.");
              current.projects[index] = next.projects.find((item) => item.id === update.project.id);
            } else if (update.kind === "projectSources") {
              const project = current.projects.find((item) => item.id === update.id);
              if (!project) throw new Error("This project no longer exists.");
              project.sources = next.projects.find((item) => item.id === update.id).sources;
            } else if (update.kind === "projectActivate") {
              const id = field(update.id, 63);
              if (!current.projects.some((item) => item.id === id)) throw new Error("This project no longer exists.");
              current.activeProjectId = id;
            } else {
              const id = field(update.id, 63);
              if (!current.projects.some((item) => item.id === id)) throw new Error("This project no longer exists.");
              current.projects = current.projects.filter((item) => item.id !== id);
              if (current.activeProjectId === id) current.activeProjectId = current.projects[0]?.id;
            }
          });
          next.projects = shared.registry.projects;
          next.activeProjectId = shared.registry.activeProjectId;
        }
        await persist(next);
      },
    };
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
        if (prefs.background?.keepRunning === true && hide()) return;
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
      const projects = [...(prefs.projects ?? [])];
      let project = projects.find((item) => item.workspace === workspace);
      if (!project && (!projectsConfigured || register)) {
        project = { id: projectIdForWorkspace(workspace), workspace, name: projectNameForWorkspace(workspace), sources: [] };
        projects.push(project);
      }
      const activeProjectId = !register && projects.some(({ id }) => id === prefs.activeProjectId)
        ? prefs.activeProjectId : project?.id;
      const shared = await updateProjectRegistry(penguinHome, (current) => {
        for (const item of projects) if (!current.projects.some((candidate) => candidate.id === item.id)) current.projects.push(item);
        if (activeProjectId && current.projects.some((item) => item.id === activeProjectId)) current.activeProjectId = activeProjectId;
      });
      try { await persist({ ...prefs, workspace, projects: shared.registry.projects, activeProjectId: shared.registry.activeProjectId }); }
      catch (error) { desktop.server.close(); desktop = previous; throw error; }
      localOrigin = new URL(desktop.url).origin;
      await window.loadURL(desktop.url);
      previous?.server.closeAllConnections();
      previous?.server.close();
    };
    const flag = process.argv.indexOf("--workspace");
    const openScratch = async () => {
      await mkdir(scratch, { recursive: true, mode: 0o700 });
      await open(scratch, !prefs.projects.some((item) => item.workspace === scratch) ||
        prefs.projects.some((item) => item.id === prefs.activeProjectId && item.workspace === homedir()));
    };
    const workspace = flag >= 0 && process.argv[flag + 1] ? resolve(process.argv[flag + 1]) : prefs.workspace;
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
        title: "Open a project folder", properties: ["openDirectory"], defaultPath: prefs.workspace,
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
        defaultPath: typeof defaultPath === "string" && defaultPath.startsWith("/") ? defaultPath : prefs.workspace,
        properties: multiple === false ? [kind === "file" ? "openFile" : "openDirectory"]
          : [kind === "file" ? "openFile" : "openDirectory", "multiSelections"],
      });
      return selection.canceled ? [] : selection.filePaths;
    });
    ipcMain.handle("open-workspace", async (event, workspace) => {
      if (!fromWindow(event)) return;
      if (typeof workspace !== "string" || !prefs.projects?.some((project) => project.workspace === workspace)) {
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
