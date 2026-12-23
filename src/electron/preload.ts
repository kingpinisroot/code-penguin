// The preload of the main window. build.js bundles it to dist/electron/preload.cjs,
// one CommonJS file: a sandboxed preload cannot load other files or ES modules.
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import type { BrowserPoolState } from "../browser/pool.js";
import type { BrowserBounds } from "../desktop/browser-policy.js";
import type {
  BrowserNavigationContext, ContextMenuOptions, FocusRunTarget, PenguinDesktopBridge, WorkspaceFileRequest,
} from "../desktop/ipc-types.js";

// The bridge's types do not hold at run time: page scripts can pass any value.
// Fields stay unknown until a check below narrows them.
type Untrusted<T> = { readonly [Key in keyof T]?: unknown } | null | undefined;
type UntrustedMenuAction = Untrusted<{ type: unknown; role: unknown; id: unknown; label: unknown; disabled: unknown }>;

// Only the four numeric fields cross to the main process. Pass a plain object:
// a DOMRect reaches this isolated world without its fields.
const plainBounds = (bounds: Untrusted<BrowserBounds>) => bounds === undefined ? undefined
  : { x: bounds?.x, y: bounds?.y, width: bounds?.width, height: bounds?.height };
const plainId = (id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 128 ? id : null;
const navigationContext = (context: Untrusted<BrowserNavigationContext>) => context === null || typeof context !== "object" ? undefined : {
  projectId: plainId(context.projectId), sessionId: plainId(context.sessionId),
  ...(typeof context.label === "string" ? { label: context.label.slice(0, 300) } : {}),
};
const fileRequest = (request: Untrusted<WorkspaceFileRequest>) => ({
  projectId: typeof request?.projectId === "string" ? request.projectId : "",
  path: typeof request?.path === "string" ? request.path : "",
  // A worktree chat's files live in its worktree; the server resolves the folder from the chat ID.
  ...(typeof request?.session === "string" && /^[a-z0-9][a-z0-9-]{0,127}$/i.test(request.session) ? { session: request.session } : {}),
});
// Only the documented fields of a menu row cross. electron/context-menu.mjs validates them again.
const menuAction = (action: UntrustedMenuAction) => action?.type === "separator" ? { type: "separator" }
  : typeof action?.role === "string" ? { role: action.role }
  : plainId(action?.id) && typeof action?.label === "string"
    ? { id: action.id, label: action.label.slice(0, 300), disabled: Boolean(action.disabled) } : null;
const menuOptions = (options: Untrusted<ContextMenuOptions>) => ({
  x: options?.x, y: options?.y,
  actions: Array.isArray(options?.actions) ? options.actions.slice(0, 20).map(menuAction).filter(Boolean) : [],
});
const bridge: PenguinDesktopBridge = {
  chooseWorkspace: () => ipcRenderer.invoke("choose-workspace"),
  chooseSources: (kind, multiple, defaultPath) => ipcRenderer.invoke("choose-sources", kind, multiple, defaultPath),
  openWorkspace: (workspace) => ipcRenderer.invoke("open-workspace", workspace),
  copyCode: (text) => ipcRenderer.invoke("copy-code", text),
  // Composer attachments. readClipboardImage() stores the clipboard image as a
  // PNG (up to 10 MiB) and resolves to { ok: true, attachment: { name, path,
  // kind: "file" }, mimeType, size, width, height } or { ok: false, code, error }
  // with code "empty" | "too_large" | "unsupported_type" | "storage" | "busy" |
  // "untrusted_sender". "busy" answers a call during or just after another one.
  readClipboardImage: () => ipcRenderer.invoke("clipboard:read-image"),
  hasClipboardImage: () => ipcRenderer.invoke("clipboard:has-image"),
  // The real path of a dropped File (Electron webUtils), or "" for a File that
  // is not on disk. Check it with POST /api/attachments before attaching.
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ""; } catch { return ""; }
  },
  // Pass an array ([...dataTransfer.files]); at most 16 paths are returned.
  getPathsForFiles: (files) => {
    const paths: string[] = [];
    for (const file of Array.from(files ?? []).slice(0, 16)) {
      try {
        const path = webUtils.getPathForFile(file);
        if (path) paths.push(path);
      } catch { /* Not a File backed by the filesystem. */ }
    }
    return paths;
  },
  // Resolves once the menu has closed.
  showContextMenu: (options) => ipcRenderer.invoke("show-context-menu", menuOptions(options)),
  // The `id` of the chosen custom row. Returns an unsubscribe function.
  onContextMenuAction: (callback) => {
    const listener = (_event: IpcRendererEvent, actionId: string) => callback(actionId);
    ipcRenderer.on("context-menu-action", listener);
    return () => ipcRenderer.removeListener("context-menu-action", listener);
  },
  // A click on an OS notification (approval needed, run finished or failed):
  // { kind, runId, sessionId, projectId }. Returns an unsubscribe function.
  onFocusRun: (callback) => {
    const listener = (_event: IpcRendererEvent, target: Untrusted<FocusRunTarget>) => callback({
      kind: typeof target?.kind === "string" ? target.kind : "",
      runId: typeof target?.runId === "string" ? target.runId : "",
      sessionId: typeof target?.sessionId === "string" ? target.sessionId : null,
      projectId: typeof target?.projectId === "string" ? target.projectId : null,
    });
    ipcRenderer.on("desktop:focus-run", listener);
    return () => ipcRenderer.removeListener("desktop:focus-run", listener);
  },
  // Workbench file actions (src/desktop/WORKBENCH_CONTRACT.md). Only a
  // project ID and a workspace-relative path cross to the main process.
  workbench: {
    revealFile: (request) => ipcRenderer.invoke("workbench:reveal-file", fileRequest(request)),
    openFile: (request) => ipcRenderer.invoke("workbench:open-file", fileRequest(request)),
  },
  // Workbench browser (src/desktop/WORKBENCH_CONTRACT.md). Bounds are CSS
  // pixels relative to the renderer viewport, as getBoundingClientRect() reports.
  browser: {
    show: (bounds) => ipcRenderer.invoke("workbench-browser:show", plainBounds(bounds)),
    hide: () => ipcRenderer.invoke("workbench-browser:hide"),
    setBounds: (bounds) => ipcRenderer.invoke("workbench-browser:set-bounds", plainBounds(bounds)),
    navigate: (url, context) => ipcRenderer.invoke("workbench-browser:navigate",
      typeof url === "string" ? url : "", navigationContext(context)),
    back: () => ipcRenderer.invoke("workbench-browser:back"),
    forward: () => ipcRenderer.invoke("workbench-browser:forward"),
    reload: () => ipcRenderer.invoke("workbench-browser:reload"),
    getState: () => ipcRenderer.invoke("workbench-browser:get-state"),
    select: (slotId) => ipcRenderer.invoke("workbench-browser:select", typeof slotId === "string" ? slotId : ""),
    closeSlot: (slotId) => ipcRenderer.invoke("workbench-browser:close-slot", typeof slotId === "string" ? slotId : ""),
    onState: (callback) => {
      const listener = (_event: IpcRendererEvent, state: BrowserPoolState) => callback(state);
      ipcRenderer.on("workbench-browser:state", listener);
      return () => ipcRenderer.removeListener("workbench-browser:state", listener);
    },
  },
};

contextBridge.exposeInMainWorld("penguinDesktop", bridge);
