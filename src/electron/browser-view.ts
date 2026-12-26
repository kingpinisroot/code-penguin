// The workbench's embedded browser for the Electron main process (see
// main.ts): the pool's WebContentsViews, their shared session behind the
// filtering proxy, and the browser IPC channels.
import { dialog, ipcMain, session, WebContentsView, type BrowserWindow } from "electron";
import type { BrowserPage, BrowserPageError } from "../browser/agent.js";
import type { BrowserLayoutToken, BrowserViewport } from "../desktop/browser-layout.js";
import type { BrowserBounds } from "../desktop/browser-policy.js";
import type { BrowserViewState } from "../desktop/ipc-types.js";
import {
  acceptsLayout, BROWSER_PARTITION, BrowserPool, browserNavigationContext, browserProxy, isAllowedBrowserRequest, isAllowedBrowserUrl,
  normalizeBrowserBounds, normalizeBrowserUrl, parseLayoutToken, reprojectBounds,
  type BrowserPoolState, type BrowserSlotAdapter, type BrowserSlotContext,
} from "../desktop/server.js";
import type { SenderCheck } from "./ipc.js";

const BROWSER_CHANNEL = "workbench-browser";
// Isolated world for the agent's fixed page scripts (src/browser/agent.ts).
// Page scripts cannot read or replace anything defined there.
const AGENT_WORLD_ID = 1717;
// CSS-pixel size given to a view the renderer has not laid out yet, so pages
// the agent opens before the Browser tab is shown still have a viewport.
const AGENT_DEFAULT_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 };

export interface WorkbenchBrowserOptions {
  window: BrowserWindow;
  /** Whether an event may drive the browser (see createSenderCheck in ipc.ts). */
  isTrusted: SenderCheck;
  /** Origins no page may reach: the desktop's own API server. */
  blockedOrigins(): string[];
  /** The origin of the desktop's preview server, which pages may reach. */
  previewOrigin(): string | undefined;
}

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
export async function createWorkbenchBrowser({ window, isTrusted, blockedOrigins, previewOrigin }: WorkbenchBrowserOptions) {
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
  const refuseDownload = (event: { preventDefault(): void }) => event.preventDefault();
  browserSession.on("will-download", refuseDownload);
  // The request hook is session-wide: a blocked main-frame load is reported to
  // the slot whose WebContents made it, never to whichever slot is shown.
  const slotsByWebContentsId = new Map<number, (url: string) => void>();
  browserSession.webRequest.onBeforeRequest((details, done) => {
    if (!isAllowedBrowserRequest(details.url, blockedOrigins())) return done({ cancel: true });
    void proxy.network.allowsRequest(new URL(details.url)).then(allowed => {
      if (!allowed && details.resourceType === "mainFrame" && details.webContentsId !== undefined) {
        slotsByWebContentsId.get(details.webContentsId)?.(details.url);
      }
      done({ cancel: !allowed });
    }, () => done({ cancel: true }));
  });

  // The last validated bounds, CSS px relative to the renderer viewport, and the viewport they belong to.
  let requested: { bounds: BrowserBounds; viewport: BrowserViewport } | undefined;
  // The newest layout call of the current renderer. An older show or set-bounds must not undo it.
  let accepted: BrowserLayoutToken | undefined;
  // The renderer's viewport as the running call measured it; absent without a token.
  let measuredIn: BrowserViewport | undefined;
  /** The window content area in the renderer's CSS px. */
  const contentViewport = (): BrowserViewport => {
    const zoom = window.webContents.getZoomFactor() || 1;
    const [width, height] = window.getContentSize();
    return { width: width / zoom, height: height / zoom };
  };
  /**
   * The requested bounds for the window's present size. The window resizes before the renderer lays
   * out again; until then the view keeps its right and bottom insets, so it never covers the lower slot.
   */
  const currentBounds = ({ bounds, viewport }: NonNullable<typeof requested>): BrowserBounds => {
    const now = contentViewport();
    // Zoomed sizes are fractional here and whole numbers in the renderer.
    const same = Math.abs(now.width - viewport.width) <= 1 && Math.abs(now.height - viewport.height) <= 1;
    return same ? bounds : reprojectBounds(bounds, viewport, now);
  };
  const allowed = (url: string) => isAllowedBrowserUrl(url, blockedOrigins());

  /** One slot's view, created lazily, with the same isolation for every slot. */
  const createSlot = ({ id, onChange, isVisible, isActive }: BrowserSlotContext): BrowserSlotAdapter => {
    let view: WebContentsView | undefined;
    let lastError: BrowserPageError | null = null;
    let httpStatus: number | null = null; // HTTP status of the last committed main-frame navigation
    let contentsId: number | undefined;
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
      if (!requested || !isActive() || !isVisible()) { view.setBounds(AGENT_DEFAULT_BOUNDS); return; }
      const [width, height] = window.getContentSize();
      view.setBounds(normalizeBrowserBounds(currentBounds(requested), window.webContents.getZoomFactor(), { width, height }));
    };
    const blocked = (url: string) => {
      lastError = { kind: "blocked", code: null, description: "Address blocked. To allow a local development server, enter its URL in the Browser address bar.", url: String(url).slice(0, 2048) };
      onChange();
    };
    const ensureView = () => {
      if (destroyed || window.isDestroyed()) throw new Error("The workbench browser was closed.");
      const current = web();
      if (current) return current;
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
      contents.on("did-start-loading", onChange);
      contents.on("did-stop-loading", onChange);
      contents.on("did-navigate", onChange);
      contents.on("did-navigate-in-page", onChange);
      contents.on("page-title-updated", onChange);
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
    const page: BrowserPage = {
      state: () => ({ ...slotState(), visible: isVisible() && Boolean(requested) }),
      load(url) {
        const contents = ensureView();
        lastError = null;
        httpStatus = null;
        onChange();
        // Rejects with { errno, code } on failure (e.g. -102 ERR_CONNECTION_REFUSED);
        // did-fail-load records the same failure as lastError for browserState.
        return contents.loadURL(url).catch((error: NodeJS.ErrnoException) => {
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

  const withToken = (state: BrowserPoolState): BrowserViewState => accepted ? { ...state, layoutToken: accepted } : state;
  const emit = () => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(`${BROWSER_CHANNEL}:state`, withToken(pool.getState()));
  };
  const pool: BrowserPool = new BrowserPool({
    createSlot,
    onChange: emit,
    setBounds(bounds) {
      // Validate now so bad input fails the call, then keep the CSS-pixel value
      // so zoom and window size are re-applied on every layout.
      normalizeBrowserBounds(bounds, 1, { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER });
      const { x, y, width, height } = bounds as BrowserBounds;
      // The token tells the size the renderer measured in, which a resize may already have replaced.
      // Docked developer tools make that viewport smaller than the content area for good, so then
      // only later changes of the content area count.
      const viewport = measuredIn && !window.webContents.isDevToolsOpened() ? measuredIn : contentViewport();
      requested = { bounds: { x, y, width, height }, viewport };
    },
    hasBounds: () => Boolean(requested),
  });
  const slotId = (value: unknown) => {
    if (typeof value !== "string" || value.length === 0 || value.length > 128) throw new Error("Choose a browser session.");
    return value;
  };
  /** Takes note of a layout call, or returns false when a newer one already ran. */
  const accept = (token: BrowserLayoutToken | undefined) => {
    if (!acceptsLayout(accepted, token)) return false;
    accepted = token ?? accepted;
    measuredIn = token?.viewport;
    return true;
  };
  const handlers: Record<string, (first?: unknown, second?: unknown) => BrowserPoolState | Promise<BrowserPoolState> | void> = {
    show: (bounds, token) => accept(parseLayoutToken(token)) ? pool.show(bounds) : pool.getState(),
    hide(token) {
      // A view that stays up covers the app, so hiding depends on neither the order nor a valid token.
      try { accept(parseLayoutToken(token)); } catch { /* Hidden below. */ }
      return pool.hide();
    },
    "set-bounds"(bounds, token) { if (accept(parseLayoutToken(token))) pool.setBounds(bounds); },
    navigate(input, context) {
      const from = browserNavigationContext(context);
      if (typeof input !== "string") throw new Error("Enter a web address.");
      return pool.navigate(input, from);
    },
    back: () => pool.back(),
    forward: () => pool.forward(),
    reload: () => pool.reload(),
    "get-state": () => pool.getState(),
    select: (value) => pool.selectSlot(slotId(value)),
    "close-slot": (value) => pool.closeSlot(slotId(value)),
  };
  const channels = Object.keys(handlers).map((name) => `${BROWSER_CHANNEL}:${name}`);
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`${BROWSER_CHANNEL}:${name}`, async (event, first: unknown, second: unknown) => {
      if (!isTrusted(event)) throw new Error("Untrusted sender.");
      const state = await handler(first, second);
      return state && withToken(state);
    });
  }
  const layout = () => pool.layout();
  window.on("resize", layout);
  window.on("maximize", layout);
  window.on("unmaximize", layout);
  window.on("enter-full-screen", layout);
  window.on("leave-full-screen", layout);
  // A renderer reload or workspace switch removes the container the view was
  // aligned to; hide it until the new renderer shows it again. That one counts its layout calls anew.
  const hide = () => {
    accepted = undefined;
    pool.hide();
  };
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
